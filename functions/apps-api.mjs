// アプリ管理（/apps/）の API。instance.json の appsDashboard が true のインスタンスだけで応える。
//
//   GET  /api/apps      … 本人の画面。集めた写しからタイルを組み立てて返す
//   POST /api/apps/mac  … Mac の app-status-push（端末トークン）。Mac の状態と、台帳から読んだタイルの定義を受け取る
//
// 表はインボックスと同じで、pk を APPS に分ける。sk は CATALOG・MAC#<company|personal>（ここが書く）と
// AWS#<alarms|http|metrics|counts|cost>（apps-collector.mjs が書く）。どれも最新の1件だけを上書きで持つ
import { buildView } from './apps-view.mjs';

export const APPS_PK = 'APPS';
const MAX_CHARS = 100_000;

const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
const isObject = (v) => v && typeof v === 'object' && !Array.isArray(v);

function checkPayload(body) {
  if (!['company', 'personal'].includes(body.mac)) throw bad('mac が不正です');
  if (!Number.isInteger(body.catalogAt)) throw bad('catalogAt が不正です');
  if (!isObject(body.catalog) || !Array.isArray(body.catalog.apps) || !body.catalog.apps.length) throw bad('catalog が不正です');
  if (!Number.isFinite(body.catalog.rate)) throw bad('catalog.rate が不正です');
  if (![undefined, 'personal', 'work'].includes(body.catalog.ledger)) throw bad('catalog.ledger が不正です');
  for (const app of body.catalog.apps) {
    if (typeof app?.name !== 'string' || !['web', 'app', 'aws', 'claude', 'mac', 'back'].includes(app.group)) throw bad('catalog の項目が不正です');
    const urls = [...(app.link ?? []).map((l) => l.url), ...(app.http ?? []), ...(app.internal ?? [])];
    if ([app.icon, app.shot].some((f) => f != null && !/^[\w.-]{1,60}$/.test(f))) throw bad('catalog の画像名が不正です');
    if (app.when != null && (typeof app.when !== 'string' || app.when.length > 40)) throw bad('catalog の when が不正です');
    if (urls.some((u) => typeof u !== 'string' || !u.startsWith('https://'))) throw bad('catalog のURLが不正です');
  }
  for (const key of ['jobs', 'logs', 'apps']) if (!isObject(body[key])) throw bad(`${key} が不正です`);
  if (!Array.isArray(body.unregistered)) throw bad('unregistered が不正です');
  if (JSON.stringify(body).length > MAX_CHARS) throw Object.assign(new Error('大きすぎます'), { statusCode: 413 });
}

export async function handleAppsRequest({
  method, pathname, body, timestamp, ddb, tableName, commands, enabled, isOwner, getDevice, json,
}) {
  if (!enabled) return json(404, { error: 'APIが見つかりません' });
  const { PutCommand, QueryCommand } = commands;

  if (pathname === '/api/apps' && method === 'GET') {
    if (!(await isOwner())) return json(401, { error: 'ログインが必要です' });
    const { Items = [] } = await ddb.send(new QueryCommand({
      TableName: tableName, KeyConditionExpression: 'pk = :pk', ExpressionAttributeValues: { ':pk': APPS_PK },
    }));
    const by = Object.fromEntries(Items.map((item) => [item.sk, item]));
    return json(200, buildView({
      catalog: by.CATALOG?.catalog, unregistered: by.CATALOG?.unregistered,
      alarms: by['AWS#alarms'], http: by['AWS#http'], metrics: by['AWS#metrics'], counts: by['AWS#counts'], cost: by['AWS#cost'],
      macs: Items.filter((item) => item.sk.startsWith('MAC#')), now: timestamp * 1000,
    }));
  }

  if (pathname === '/api/apps/mac' && method === 'POST') {
    if (!(await getDevice())) return json(401, { error: '認証できませんでした' });
    checkPayload(body);
    const receivedAt = new Date(timestamp * 1000).toISOString();
    await ddb.send(new PutCommand({
      TableName: tableName,
      Item: { pk: APPS_PK, sk: `MAC#${body.mac}`, mac: body.mac, receivedAt, jobs: body.jobs, logs: body.logs, apps: body.apps },
    }));
    // 台帳が古いままの Mac が、新しい定義を巻き戻さない
    let catalogSaved = true;
    try {
      await ddb.send(new PutCommand({
        TableName: tableName,
        Item: { pk: APPS_PK, sk: 'CATALOG', catalog: body.catalog, unregistered: body.unregistered, catalogAt: body.catalogAt, receivedAt },
        ConditionExpression: 'attribute_not_exists(pk) OR catalogAt <= :at',
        ExpressionAttributeValues: { ':at': body.catalogAt },
      }));
    } catch (error) {
      if (error?.name !== 'ConditionalCheckFailedException') throw error;
      catalogSaved = false;
    }
    return json(200, { receivedAt, catalogSaved });
  }
  return json(404, { error: 'APIが見つかりません' });
}
