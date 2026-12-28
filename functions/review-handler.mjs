import { createHash, createHmac, randomBytes, timingSafeEqual, randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  DeleteObjectsCommand, GetObjectCommand, CopyObjectCommand, HeadObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { handleAppsRequest } from './apps-api.mjs';
import { handleMemoRequest } from './memo-api.mjs';
import { queryAll } from './query-all.mjs';
import { attachableBatch, handleUploadsRequest, linkBatchToTask } from './uploads-api.mjs';

const documentClient = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const ssm = new SSMClient({});

/** 画像の一時置き場（UPLOAD_BUCKET_NAME）を触る小さな窓口。テストでは偽物に差し替える */
function defaultUploadStore() {
  const bucket = () => required('UPLOAD_BUCKET_NAME');
  let client;
  const s3 = () => (client ??= new S3Client({}));
  return {
    async presignPost({ key, maxBytes, expiresIn, contentType = 'image/jpeg' }) {
      const { url, fields } = await createPresignedPost(s3(), {
        Bucket: bucket(),
        Key: key,
        Conditions: [['content-length-range', 1, maxBytes], ['eq', '$Content-Type', contentType]],
        Fields: { 'Content-Type': contentType },
        Expires: expiresIn,
      });
      return { url, fields };
    },
    async exists(key) {
      try {
        await s3().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
        return true;
      } catch (error) {
        if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) return false;
        throw error;
      }
    },
    presignGet({ key, expiresIn }) {
      return getSignedUrl(s3(), new GetObjectCommand({ Bucket: bucket(), Key: key }), { expiresIn });
    },
    /** 同じバケットの中で写す（一時置き場の「残す」で memo/ と keep/ の間を移すとき） */
    async copy(from, to) {
      await s3().send(new CopyObjectCommand({
        Bucket: bucket(), Key: to, CopySource: `${bucket()}/${from.split('/').map(encodeURIComponent).join('/')}`,
      }));
    },
    async remove(keys) {
      if (keys.length === 0) return;
      await s3().send(new DeleteObjectsCommand({
        Bucket: bucket(),
        Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true },
      }));
    },
  };
}
const TASK_TTL_SECONDS = 90 * 24 * 60 * 60;
const PAIRING_TTL_SECONDS = 10 * 60;
const TASK_PK = 'TASK';
const PREFERENCES_KEY = { pk: 'OWNER', sk: 'PREFERENCES' };
// 個人アドレスでログインしたときの表示設定。既読・削除済み・最近見たページだけを持つ。
// スター・押しピン・棚から下ろした印は仕事と共通で、仕事の項目（PREFERENCES_KEY）にだけ置く
const PERSONAL_PREFERENCES_KEY = { pk: 'PERSONAL', sk: 'PREFERENCES' };
/** スターと押しピンの付け外しの記録（pinLog）を残す件数。週1回の見直し（scripts/pins.mjs）が読む */
const PIN_LOG_MAX = 300;

/**
 * 画面が最後に受け取った値（base）と送ってきた値（sent）の差＝その画面での付け外しだけを、いまの値へ当てる。
 * 丸ごと上書きすると、開きっぱなしの画面が既読を保存しただけで、ほかで付け外ししたピンが古い状態へ戻る。
 */
export function mergeSharedList(current, base, sent) {
  const removed = new Set(base.filter((value) => !sent.includes(value)));
  const added = sent.filter((value) => !base.includes(value) && !current.includes(value));
  const list = [...current.filter((value) => !removed.has(value)), ...added];
  const ops = [
    ...added.map((value) => ({ value, on: true })),
    ...current.filter((value) => removed.has(value)).map((value) => ({ value, on: false })),
  ];
  return { list, ops };
}
// DynamoDB の1項目は400KBまで。ページの進捗は数十KBに収まる想定で、余裕を残して切る
const PAGE_STATE_MAX_CHARS = 200_000;
// 本人がスマホから起票した依頼の持ち主。特定のMacに紐づけないので、
// どのMacからでも取り込んで完了にできる（端末トークンはMac単位で発行されるため、
// 投稿した時点ではどのMacが拾うか決まっていない）。
const OWNER_DEVICE_ID = 'OWNER';
const MEMBER_DEVICE_ID = 'MEMBER';
// 本人起票の依頼が入る、セッションに属さない箱。Claudeが送るカードは
// セッションIDごとに宛先が分かれるが、こちらは宛先を持たない。
const INBOX_SESSION_ID = 'inbox';
let signingKeyPromise;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

async function defaultSigningKey() {
  if (!signingKeyPromise) {
    signingKeyPromise = ssm.send(new GetParameterCommand({
      Name: required('SESSION_SIGNING_PARAMETER_NAME'),
      WithDecryption: true,
    })).then((result) => {
      const value = result.Parameter?.Value?.trim();
      if (!value) throw new Error('Session signing key is empty');
      return value;
    });
  }
  return signingKeyPromise;
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    body: JSON.stringify(body),
  };
}

function cookieMap(event) {
  const result = {};
  for (const cookie of event.cookies ?? []) {
    const index = cookie.indexOf('=');
    if (index > 0) result[cookie.slice(0, index)] = cookie.slice(index + 1);
  }
  return result;
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest('hex');
}

function equalsHex(left, right) {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function verifySessionCookie(prefix, value, key, now) {
  const match = String(value ?? '').match(/^v1\.([0-9]{10})\.([a-f0-9]{64})$/);
  if (!match || Number(match[1]) <= now) return false;
  return equalsHex(match[2], hmac(key, `${prefix}:v1:${match[1]}`));
}

export function verifyOwnerCookie(value, key, now = Math.floor(Date.now() / 1000)) {
  return verifySessionCookie('owner', value, key, now);
}

/** 個人アドレスでログインしたときの Cookie（mb_me）。auth-handler.mjs の createSession('me') と対 */
export function verifyMeCookie(value, key, now = Math.floor(Date.now() / 1000)) {
  return verifySessionCookie('me', value, key, now);
}

function tokenHash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function normalizePairingCode(value) {
  return String(value ?? '').replace(/[^A-Z2-9]/gi, '').toUpperCase();
}

function pairingCode(bytes) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const chars = [];
  for (const byte of bytes) chars.push(alphabet[byte % alphabet.length]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4, 8).join('')}`;
}

function parseBody(event) {
  if (!event.body) return {};
  const source = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  try {
    return JSON.parse(source);
  } catch {
    throw Object.assign(new Error('JSONの形式が不正です'), { statusCode: 400 });
  }
}

function cleanText(value, name, max, { required: isRequired = false } = {}) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (isRequired && !text) {
    throw Object.assign(new Error(`${name}は必須です`), { statusCode: 400 });
  }
  if (text.length > max) {
    throw Object.assign(new Error(`${name}は${max}文字以内にしてください`), { statusCode: 400 });
  }
  return text;
}

const CARD_KINDS = new Set(['', 'run', 'todo']);

function cardKind(value) {
  const kind = typeof value === 'string' ? value.trim() : '';
  if (!CARD_KINDS.has(kind)) {
    throw Object.assign(new Error('種類は run か todo にしてください'), { statusCode: 400 });
  }
  return kind;
}

// スマホからの依頼は本文1つだけを打たせるので、一覧に出す見出しは本文から作る。
// 打つ項目を増やすと、思いついた依頼をその場で投げる速さが落ちる。
function titleFromBody(text) {
  const firstLine = String(text ?? '').split('\n').find((line) => line.trim()) ?? '';
  const trimmed = firstLine.trim();
  return trimmed.length > 28 ? `${trimmed.slice(0, 28)}…` : trimmed;
}

const cleanIso = (value, name) => {
  const text = cleanText(value, name, 40);
  return text && !Number.isNaN(Date.parse(text)) ? text : null;
};

// 既読印は { ページの source: 印 } のマップ。印は
// { v: そのとき開いた版の更新日時, at: そう決めた時刻 } で、v を持つので
// 同じページが再更新されると自動的に未読へ戻る。v が null なら
// 「手で未読へ戻した」印で、端末どうしのマージは at の新しいほうを採る。
// 旧形式（更新日時のISO文字列そのもの）も受け付ける。
function cleanReadMark(value) {
  const legacy = typeof value === 'string' ? cleanIso(value, '既読日時') : null;
  if (legacy) return { v: legacy, at: legacy };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const at = cleanIso(value.at, '既読日時');
  return at ? { v: cleanIso(value.v, '既読の版'), at } : null;
}

function cleanReadMarks(value, maxItems) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw Object.assign(new Error('既読状態の形式が不正です'), { statusCode: 400 });
  }
  const marks = {};
  let count = 0;
  for (const [source, mark] of Object.entries(value)) {
    const key = cleanText(source, '既読状態', 500);
    const cleaned = cleanReadMark(mark);
    if (!key || !cleaned) continue;
    marks[key] = cleaned;
    if (++count >= maxItems) break;
  }
  return marks;
}

function cleanSourceList(value, name, maxItems) {
  if (!Array.isArray(value)) {
    throw Object.assign(new Error(`${name}の形式が不正です`), { statusCode: 400 });
  }
  const items = [];
  const seen = new Set();
  for (const source of value) {
    const text = cleanText(source, name, 500);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    items.push(text);
    if (items.length >= maxItems) break;
  }
  return items;
}

// 端末から端末へ渡すカード。立てた端末と受け取る端末が違うので、登録済みのどの端末からも読めて閉じられるようにする
const HANDOFF_SESSIONS = new Set([
  'routine-handoff', 'routine-handoff-auto', 'handoff-recipe', 'handoff-recipe-failed', 'personal-sign', 'handoff-stop',
]);
// 端末のトークンの期限。長く使わない端末や、控えが漏れたトークンをいつまでも通さない
const DEVICE_TTL_DAYS = 180;
// 新しい端末が登録されたことの知らせ。登録した端末自身が、本人の見る前に閉じられないようにする
const DEVICE_NOTICE_SESSION = 'routine-device-added';

function deviceExpiry(item) {
  return Math.floor(Date.parse(item.createdAt) / 1000) + DEVICE_TTL_DAYS * 24 * 60 * 60;
}

function visibleTo(device, task) {
  return task.deviceId === device.id || task.deviceId === OWNER_DEVICE_ID || task.deviceId === MEMBER_DEVICE_ID
    || HANDOFF_SESSIONS.has(task.sessionId);
}

function publicTask(item) {
  if (!item) return null;
  const {
    pk: _pk,
    sk: _sk,
    deviceId: _deviceId,
    expiresAt: _expiresAt,
    ...task
  } = item;
  return task;
}

// 本人の回答のうち、取り消して「確認待ち」へ戻してよいもの（/reopen の判定。画面のボタンも同じ条件で出す）
export function canReopen(task) {
  if (!task || task.source === 'owner' || !task.responseKind) return false;
  if (task.status === 'answered') return true;
  if (task.status !== 'completed') return false;
  const doneSignal = task.responseKind === 'skip' || task.responseText === 'スルー'
    || (task.kind === 'todo' && task.responseKind === 'approve')
    || /^\[[^\]]+\]\s*【迷った件】/.test(String(task.title ?? ''));
  return doneSignal;
}

function methodOf(event) {
  return event.requestContext?.http?.method ?? event.httpMethod ?? 'GET';
}

function pathOf(event) {
  return event.rawPath ?? event.requestContext?.http?.path ?? '';
}

// 本人の入口は独自ドメインのほかに別入口（ALT_ORIGINS：旧ドメイン・CloudFront の生ドメイン）がある。
// ホーム画面に追加した Web アプリは追加したときのドメインで開き続けるので、別入口からの操作も通す
function originIsValid(event, allowed) {
  return allowed.includes(String(event.headers?.origin ?? ''));
}

function envAltOrigins() {
  try {
    const value = JSON.parse(process.env.ALT_ORIGINS || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function createReviewHandler({
  ddb = documentClient,
  getSigningKey = defaultSigningKey,
  now = () => Math.floor(Date.now() / 1000),
  uuid = randomUUID,
  random = randomBytes,
  tableName = () => required('REVIEW_TABLE_NAME'),
  appOrigin = () => required('APP_ORIGIN'),
  altOrigins = envAltOrigins,
  uploadStore = defaultUploadStore(),
  appsDashboard = () => process.env.APPS_DASHBOARD === '1',
} = {}) {
  async function owner(event) {
    const key = await getSigningKey();
    return verifyOwnerCookie(cookieMap(event).mb_auth, key, now());
  }

  async function me(event) {
    const key = await getSigningKey();
    return verifyMeCookie(cookieMap(event).mb_me, key, now());
  }

  // インボックスは本人の仕事・個人アカウントで共通。表示設定の分離は維持する。
  async function inboxOwner(event) {
    return (await owner(event)) || (await me(event));
  }

  /**
   * 表示設定をどちらのアカウントで読み書きするか。両方にログインしたPCでも、
   * 個人の一覧（/me/）から来た要求は ?account=me を付けるので取り違えない
   */
  async function preferencesKeyFor(event) {
    if (event.queryStringParameters?.account === 'me') {
      return (await me(event)) ? PERSONAL_PREFERENCES_KEY : null;
    }
    return (await owner(event)) ? PREFERENCES_KEY : null;
  }

  async function device(event) {
    const deviceToken = String(event.headers?.['x-review-device-token'] ?? '');
    const match = deviceToken.match(/^([A-Za-z0-9_-]{32,})$/);
    if (!match) return null;
    const hash = tokenHash(match[1]);
    const result = await ddb.send(new GetCommand({
      TableName: tableName(),
      Key: { pk: 'DEVICE', sk: hash },
      ConsistentRead: true,
    }));
    if (!result.Item || result.Item.revokedAt) return null;
    // 登録日が読めない端末（NaN）も通さない
    const expiresAt = deviceExpiry(result.Item);
    if (!(expiresAt > now())) return null;
    return { id: hash, name: result.Item.name ?? 'Claude Code', expiresAt };
  }

  async function getTask(id) {
    const result = await ddb.send(new GetCommand({
      TableName: tableName(),
      Key: { pk: TASK_PK, sk: id },
      ConsistentRead: true,
    }));
    return result.Item ?? null;
  }

  return async function reviewHandler(event) {
    try {
      const method = methodOf(event);
      const pathname = pathOf(event);
      const timestamp = now();

      if (method === 'POST' && pathname === '/api/pairings/claim') {
        const body = parseBody(event);
        const code = normalizePairingCode(body.code);
        if (code.length !== 8) return json(400, { error: 'ペアリングコードが不正です' });

        const deviceName = cleanText(body.deviceName, '端末名', 80) || 'Claude Code';
        const deviceToken = random(32).toString('base64url');
        const deviceId = tokenHash(deviceToken);
        const codeHash = tokenHash(code);
        const claimedIso = new Date(timestamp * 1000).toISOString();
        const noticeId = uuid();

        await ddb.send(new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: tableName(),
                Key: { pk: 'PAIR', sk: codeHash },
                UpdateExpression: 'SET claimedAt = :now',
                ConditionExpression:
                  'attribute_exists(pk) AND attribute_not_exists(claimedAt) AND expiresAt > :now',
                ExpressionAttributeValues: { ':now': timestamp },
              },
            },
            {
              Put: {
                TableName: tableName(),
                Item: {
                  pk: 'DEVICE',
                  sk: deviceId,
                  name: deviceName,
                  createdAt: claimedIso,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Put: {
                TableName: tableName(),
                Item: {
                  pk: TASK_PK,
                  sk: noticeId,
                  id: noticeId,
                  source: 'claude-code',
                  deviceId: MEMBER_DEVICE_ID,
                  sessionId: DEVICE_NOTICE_SESSION,
                  title: `新しい端末「${deviceName}」が登録されました`,
                  question: '自分で登録したなら「済んだ」を押してください。覚えがなければ、この端末の登録を消すよう依頼を送ってください。',
                  target: '',
                  gist: '',
                  context: `登録した時刻：${claimedIso}（UTC）\n端末の番号：${deviceId.slice(0, 12)}\n${DEVICE_TTL_DAYS}日で期限が切れます。`,
                  recommendation: '',
                  kind: 'todo',
                  status: 'waiting',
                  createdAt: claimedIso,
                  updatedAt: claimedIso,
                  expiresAt: timestamp + TASK_TTL_SECONDS,
                },
              },
            },
          ],
        }));
        return json(200, { deviceToken, deviceName });
      }

      if (method === 'POST' && pathname === '/api/pairings') {
        if (!(await inboxOwner(event))) return json(401, { error: 'ログインが必要です' });
        if (!originIsValid(event, [appOrigin(), ...altOrigins()])) return json(403, { error: '送信元を確認できません' });

        const code = pairingCode(random(8));
        await ddb.send(new PutCommand({
          TableName: tableName(),
          Item: {
            pk: 'PAIR',
            sk: tokenHash(normalizePairingCode(code)),
            createdAt: new Date(timestamp * 1000).toISOString(),
            expiresAt: timestamp + PAIRING_TTL_SECONDS,
          },
        }));
        return json(201, { code, expiresAt: timestamp + PAIRING_TTL_SECONDS });
      }

      if (method === 'GET' && pathname === '/api/preferences') {
        const preferencesKey = await preferencesKeyFor(event);
        if (!preferencesKey) return json(401, { error: 'ログインが必要です' });
        const result = await ddb.send(new GetCommand({
          TableName: tableName(),
          Key: preferencesKey,
          ConsistentRead: true,
        }));
        // 個人の一覧から来たときも、共通の項目（スター・押しピン）は仕事の項目から読む
        const shared = preferencesKey === PREFERENCES_KEY ? result.Item : (await ddb.send(new GetCommand({
          TableName: tableName(),
          Key: PREFERENCES_KEY,
          ConsistentRead: true,
        }))).Item;
        return json(200, {
          exists: Boolean(result.Item),
          starredSources: shared?.starredSources ?? [],
          recentSources: result.Item?.recentSources ?? [],
          hiddenSources: result.Item?.hiddenSources ?? [],
          // null は「既読の記録をまだ一度も持っていない」の意味。
          // 導入直後に全ページが新着表示になるのを防ぐため、クライアントがこれで初回を判別する。
          readMarks: result.Item?.readMarks ?? null,
          // 進行中の棚から本人が ✓ で下ろした項目の id
          shelfDone: shared?.shelfDone ?? [],
          // 本人が「＋ 追加」で進行中へ足したテーマのキー
          shelfAdded: shared?.shelfAdded ?? [],
          updatedAt: result.Item?.updatedAt ?? null,
        });
      }

      if (method === 'PUT' && pathname === '/api/preferences') {
        const preferencesKey = await preferencesKeyFor(event);
        if (!preferencesKey) return json(401, { error: 'ログインが必要です' });
        // 閲覧面のページの上のバーからも保存できる（CONTENT_ORIGIN を渡されたインスタンスだけ）
        if (!originIsValid(event, [appOrigin(), ...altOrigins(), ...(contentOrigin() ? [contentOrigin()] : [])])) return json(403, { error: '送信元を確認できません' });
        const body = parseBody(event);
        const recentSources = cleanSourceList(body.recentSources, '最近見たページ', 6);
        const hiddenSources = cleanSourceList(body.hiddenSources ?? [], '削除済みページ', 500);
        const readMarks = cleanReadMarks(body.readMarks, 800);
        // 共通の項目は仕事の項目から読む。送られてこなかった項目は保存済みの値を消さない
        // （棚の項目を知らない古いシェル、保存値をまだ読み込めていない画面の PUT で消えないように）
        const current = (await ddb.send(new GetCommand({
          TableName: tableName(),
          Key: PREFERENCES_KEY,
          ConsistentRead: true,
        }))).Item ?? {};
        const updatedAt = new Date(timestamp * 1000).toISOString();
        const pinLog = [...(current.pinLog ?? [])];
        const sharedList = (field, name, max) => {
          const saved = current[field] ?? [];
          if (body[field] === undefined) return saved;
          const sent = cleanSourceList(body[field], name, max);
          // base の無い PUT（前の版の画面）は今までどおり上書きし、本人の操作とは断定できないので記録しない
          if (body.base?.[field] === undefined) return sent;
          const { list, ops } = mergeSharedList(saved, cleanSourceList(body.base[field], name, max), sent);
          for (const op of ops) pinLog.push({ at: updatedAt, field, ...op });
          return list.slice(0, max);
        };
        const starredSources = sharedList('starredSources', 'スター', 200);
        const shelfDone = sharedList('shelfDone', '棚から下ろした項目', 300);
        const shelfAdded = sharedList('shelfAdded', '進行中へ足したテーマ', 100);
        const shared = { starredSources, shelfDone, shelfAdded };
        const sharedFields = { ...shared, ...(pinLog.length ? { pinLog: pinLog.slice(-PIN_LOG_MAX) } : {}) };
        if (preferencesKey === PREFERENCES_KEY) {
          await ddb.send(new PutCommand({
            TableName: tableName(),
            Item: { ...preferencesKey, recentSources, hiddenSources, readMarks, ...sharedFields, updatedAt },
          }));
        } else {
          // 個人の一覧から：自分の項目には既読などだけを書き、共通の項目は仕事の項目のその分だけを書き換える
          await ddb.send(new PutCommand({
            TableName: tableName(),
            Item: { ...preferencesKey, recentSources, hiddenSources, readMarks, updatedAt },
          }));
          await ddb.send(new UpdateCommand({
            TableName: tableName(),
            Key: PREFERENCES_KEY,
            UpdateExpression: `SET ${Object.keys(sharedFields).map((f) => `#${f} = :${f}`).join(', ')}`,
            ExpressionAttributeNames: Object.fromEntries(Object.keys(sharedFields).map((f) => [`#${f}`, f])),
            ExpressionAttributeValues: Object.fromEntries(Object.entries(sharedFields).map(([f, value]) => [`:${f}`, value])),
          }));
        }
        return json(200, { starredSources, recentSources, hiddenSources, readMarks, shelfDone, shelfAdded, updatedAt });
      }

      if (method === 'GET' && pathname === '/api/reviews') {
        const isOwner = await inboxOwner(event);
        const currentDevice = isOwner ? null : await device(event);
        if (!isOwner && !currentDevice) return json(401, { error: '認証できませんでした' });

        const rows = await queryAll(ddb, QueryCommand, {
          TableName: tableName(),
          KeyConditionExpression: 'pk = :pk',
          ExpressionAttributeValues: { ':pk': TASK_PK },
          ConsistentRead: true,
        });
        const sessionId = cleanText(event.queryStringParameters?.sessionId, 'セッションID', 160);
        const status = cleanText(event.queryStringParameters?.status, '状態', 20);
        const items = rows
          // 本人起票の依頼（deviceId が OWNER）は、どのMacから見ても自分宛として扱う。
          // 投稿時点では、どのMacが拾いに来るか決まっていないため。
          // 名簿への閲覧リクエスト（deviceId が MEMBER）も、どのMacの受付からも見えるようにする。
          // 見えないと承認しても /inbox が拾えず「Macでの取り込み待ち」のまま残る
          .filter((item) => isOwner || visibleTo(currentDevice, item))
          .filter((item) => !sessionId || item.sessionId === sessionId)
          .filter((item) => !status || item.status === status)
          .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
          .map(publicTask);
        return json(200, {
          items,
          ...(currentDevice ? { deviceExpiresAt: new Date(currentDevice.expiresAt * 1000).toISOString() } : {}),
        });
      }

      // 起票は2方向ある。Macからは「Claudeからの確認」、ブラウザからは
      // 「Claudeへの依頼」。同じテーブルへ入れて source で区別する。
      if (method === 'POST' && pathname === '/api/reviews') {
        const currentDevice = await device(event);
        const isOwner = currentDevice ? false : await inboxOwner(event);
        if (!currentDevice && !isOwner) return json(401, { error: '認証できませんでした' });
        if (isOwner && !originIsValid(event, [appOrigin(), ...altOrigins()])) {
          return json(403, { error: '送信元を確認できません' });
        }
        const body = parseBody(event);
        const id = uuid();
        const iso = new Date(timestamp * 1000).toISOString();
        // 画像を添えた依頼。束は先に /api/uploads で送り終えている（本人の依頼だけが持てる）
        const attachment = isOwner
          ? await attachableBatch({
            ddb, tableName: tableName(), commands: { GetCommand }, batchId: body.attachmentBatch,
          })
          : null;
        const question = attachment
          ? (cleanText(body.question, '依頼', 2000) || (attachment.hasText ? '添付した全文を読んで' : '添付した画像を見て'))
          : cleanText(body.question, isOwner ? '依頼' : '確認事項', 2000, { required: true });
        const item = {
          pk: TASK_PK,
          sk: id,
          id,
          source: isOwner ? 'owner' : 'claude-code',
          deviceId: isOwner ? OWNER_DEVICE_ID : currentDevice.id,
          // 本人起票は宛先を持たないので、body の値を信用せず inbox で固定する。
          sessionId: isOwner
            ? INBOX_SESSION_ID
            : cleanText(body.sessionId, 'セッションID', 160, { required: true }),
          title: isOwner
            ? (cleanText(body.title, 'タイトル', 120) || titleFromBody(question))
            : cleanText(body.title, 'タイトル', 120, { required: true }),
          question,
          // どのプロジェクトを起点に始めるかのヒント。本人の呼び名をそのまま受ける
          // （「家計簿」「共有くん」等）ので、パスとして解決するのは取り込む側の仕事。
          // 選択肢を定義しないぶん増減の手入れが要らず、過去の値がそのまま次の候補になる。
          target: isOwner ? cleanText(body.target, 'プロジェクト名', 60) : '',
          // 閉じたカードに出す要点1行（承認すると何が起きるか）。無ければ画面が本文の先頭で代わりに埋める。
          // 長すぎても弾かずに切る（要点のせいでカードごと立たないのを避ける）
          gist: isOwner || typeof body.gist !== 'string' ? '' : body.gist.trim().slice(0, 120),
          context: cleanText(body.context, '状況', 4000),
          recommendation: cleanText(body.recommendation, '推奨', 2000),
          // カードの種類。run＝承認すると Claude が recommendation を実行する、
          // todo＝本人にしかできない作業の知らせで、ボタンは「済んだ」の合図になる。
          // 空（従来のカード）は承認・コメントを返す確認事項。
          kind: isOwner ? '' : cardKind(body.kind),
          ...(attachment ? { attachmentBatch: attachment.batchId, attachmentCount: attachment.count, ...(attachment.hasText ? { attachmentText: true } : {}) } : {}),
          status: 'waiting',
          createdAt: iso,
          updatedAt: iso,
          expiresAt: timestamp + TASK_TTL_SECONDS,
        };
        await ddb.send(new PutCommand({
          TableName: tableName(),
          Item: item,
          ConditionExpression: 'attribute_not_exists(pk)',
        }));
        if (attachment) {
          await linkBatchToTask({
            ddb, tableName: tableName(), commands: { UpdateCommand }, batchId: attachment.batchId, taskId: id,
          });
        }
        return json(201, { item: publicTask(item) });
      }

      const respond = pathname.match(/^\/api\/reviews\/([0-9a-f-]+)\/respond$/i);
      if (method === 'POST' && respond) {
        if (!(await inboxOwner(event))) return json(401, { error: 'ログインが必要です' });
        if (!originIsValid(event, [appOrigin(), ...altOrigins()])) return json(403, { error: '送信元を確認できません' });
        const body = parseBody(event);
        // skip＝「これは上げなくてよかった」。Macの取り込みを待たずにその場で閉じ、記録は残す
        // （ルーチンが次の巡回で読み、同じ種類を上げない材料にする）
        const kind = body.kind === 'approve' ? 'approve' : body.kind === 'skip' ? 'skip' : 'comment';
        const responseText = kind === 'approve'
          ? '承認'
          : kind === 'skip'
            ? 'スルー'
            : cleanText(body.text, 'コメント', 2000, { required: true });
        const iso = new Date(timestamp * 1000).toISOString();
        await ddb.send(new UpdateCommand({
          TableName: tableName(),
          Key: { pk: TASK_PK, sk: respond[1] },
          UpdateExpression:
            'SET #status = :answered, responseKind = :kind, responseText = :text, respondedAt = :iso, updatedAt = :iso',
          ConditionExpression: 'attribute_exists(pk) AND #status <> :completed',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':answered': kind === 'skip' ? 'completed' : 'answered',
            ':completed': 'completed',
            ':kind': kind,
            ':text': responseText,
            ':iso': iso,
          },
        }));
        return json(200, { item: publicTask(await getTask(respond[1])) });
      }

      const complete = pathname.match(/^\/api\/reviews\/([0-9a-f-]+)\/complete$/i);
      if (method === 'POST' && complete) {
        const currentDevice = await device(event);
        if (!currentDevice) return json(401, { error: 'Macの登録が必要です' });
        const task = await getTask(complete[1]);
        // 本人起票の依頼と、名簿・再閲覧のリクエスト（MEMBER）は持ち主を固定していないので、どのMacからでも閉じられる。
        // 一覧では見えるのに閉じられないと、受付が延長を済ませてもカードが残り続ける（2026-11-27）
        if (!task || !visibleTo(currentDevice, task)) return json(404, { error: '確認事項が見つかりません' });
        if (task.sessionId === DEVICE_NOTICE_SESSION && task.status === 'waiting') {
          return json(409, { error: '本人の確認が済むまで閉じられません' });
        }
        const iso = new Date(timestamp * 1000).toISOString();
        await ddb.send(new UpdateCommand({
          TableName: tableName(),
          Key: { pk: TASK_PK, sk: complete[1] },
          UpdateExpression: 'SET #status = :completed, completedAt = :iso, updatedAt = :iso',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':completed': 'completed', ':iso': iso },
        }));
        return json(200, { item: publicTask(await getTask(complete[1])) });
      }

      // 押し間違えた回答を取り消して、カードを「確認待ち」へ戻す。
      // 戻せるのは、Macがまだ拾っていない回答（answered）と、拾われても作業を伴わない合図
      // （スルー・済んだ・迷った件の要る／要らない）だけ。承認やコメントで作業が走った後は戻さない。
      // 学習の台帳（feedback.jsonl）に書かれた行は、Mac の片付けが「確認待ちに戻ったカード」を見て消す。
      const reopen = pathname.match(/^\/api\/reviews\/([0-9a-f-]+)\/reopen$/i);
      if (method === 'POST' && reopen) {
        if (!(await inboxOwner(event))) return json(401, { error: 'ログインが必要です' });
        if (!originIsValid(event, [appOrigin(), ...altOrigins()])) return json(403, { error: '送信元を確認できません' });
        const task = await getTask(reopen[1]);
        if (!task) return json(404, { error: '確認事項が見つかりません' });
        if (!canReopen(task)) return json(409, { error: 'この回答はもう取り消せません' });
        const iso = new Date(timestamp * 1000).toISOString();
        await ddb.send(new UpdateCommand({
          TableName: tableName(),
          Key: { pk: TASK_PK, sk: reopen[1] },
          UpdateExpression:
            'SET #status = :waiting, reopenedAt = :iso, updatedAt = :iso REMOVE responseKind, responseText, respondedAt, completedAt',
          // 読んでから書くまでの間に Mac が状態を変えていたら、古い判断で戻さない
          ConditionExpression: 'attribute_exists(pk) AND #status = :prev AND updatedAt = :prevAt',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: {
            ':waiting': 'waiting', ':iso': iso, ':prev': task.status, ':prevAt': task.updatedAt,
          },
        }));
        return json(200, { item: publicTask(await getTask(reopen[1])) });
      }

      // 追跡が不要になったカードを本人が消せるようにする。承認・コメントと違って
      // Macの取り込みを待たないので、死んだセッションの問いをスマホから片付けられる。
      const discard = pathname.match(/^\/api\/reviews\/([0-9a-f-]+)$/i);
      if (method === 'DELETE' && discard) {
        if (!(await inboxOwner(event))) return json(401, { error: 'ログインが必要です' });
        if (!originIsValid(event, [appOrigin(), ...altOrigins()])) return json(403, { error: '送信元を確認できません' });
        if (!(await getTask(discard[1]))) return json(404, { error: '確認事項が見つかりません' });
        await ddb.send(new DeleteCommand({
          TableName: tableName(),
          Key: { pk: TASK_PK, sk: discard[1] },
        }));
        return json(200, { deleted: discard[1] });
      }

      if (pathname.startsWith('/api/uploads')) {
        return await handleUploadsRequest({
          method,
          pathname,
          body: method === 'GET' ? {} : parseBody(event),
          timestamp,
          ddb,
          tableName: tableName(),
          commands: { GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand },
          s3: uploadStore,
          // インボックスと同じく、仕事・個人どちらのログインからでも送れる
          isOwner: () => inboxOwner(event),
          getDevice: () => device(event),
          originOk: () => originIsValid(event, [appOrigin(), ...altOrigins()]),
          json,
          uuid,
        });
      }

      if (pathname.startsWith('/api/memos')) {
        return await handleMemoRequest({
          method,
          pathname,
          body: method === 'GET' ? {} : parseBody(event),
          timestamp,
          ddb,
          tableName: tableName(),
          commands: { GetCommand, PutCommand, QueryCommand },
          s3: uploadStore,
          // メモはインスタンスの持ち主のもの。個人アドレスの Cookie（mb_me）では書かせない
          isOwner: () => owner(event),
          getDevice: () => device(event),
          originOk: () => originIsValid(event, [appOrigin(), ...altOrigins()]),
          json,
        });
      }

      if (pathname === '/api/apps' || pathname.startsWith('/api/apps/')) {
        return await handleAppsRequest({
          method,
          pathname,
          body: method === 'GET' ? {} : parseBody(event),
          timestamp,
          ddb,
          tableName: tableName(),
          commands: { PutCommand, QueryCommand },
          enabled: appsDashboard(),
          isOwner: () => owner(event),
          getDevice: () => device(event),
          json,
        });
      }

      // ページごとの進捗（ドリルの解答状況など）。本人だけが読み書きし、中身はページ側が決める。
      // 端末をまたいで続きから再開するための保存先で、キーはページが名乗る英小文字の識別子。
      const pageState = pathname.match(/^\/api\/page-state\/([a-z0-9][a-z0-9-]{0,79})$/);
      if (pageState && (method === 'GET' || method === 'PUT')) {
        if (!(await owner(event)) && !(await me(event))) return json(401, { error: 'ログインが必要です' });
        const stateKey = { pk: 'PAGESTATE', sk: pageState[1] };
        if (method === 'GET') {
          const result = await ddb.send(new GetCommand({
            TableName: tableName(),
            Key: stateKey,
            ConsistentRead: true,
          }));
          return json(200, {
            exists: Boolean(result.Item),
            state: result.Item?.state ?? null,
            updatedAt: result.Item?.updatedAt ?? null,
          });
        }
        if (!originIsValid(event, [appOrigin(), ...altOrigins()])) return json(403, { error: '送信元を確認できません' });
        const body = parseBody(event);
        if (!body.state || typeof body.state !== 'object' || Array.isArray(body.state)) {
          return json(400, { error: 'state はオブジェクトで送ってください' });
        }
        if (JSON.stringify(body.state).length > PAGE_STATE_MAX_CHARS) {
          return json(413, { error: '保存できる大きさを超えています' });
        }
        const updatedAt = new Date(timestamp * 1000).toISOString();
        await ddb.send(new PutCommand({
          TableName: tableName(),
          Item: { ...stateKey, state: body.state, updatedAt },
        }));
        return json(200, { updatedAt });
      }

      return json(404, { error: 'APIが見つかりません' });
    } catch (error) {
      const name = error?.name ?? '';
      if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
        return json(409, { error: '期限切れか、すでに処理済みです' });
      }
      const statusCode = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      console.error(JSON.stringify({
        level: 'error',
        message: error instanceof Error ? error.message : 'Unknown review API error',
      }));
      return json(statusCode, {
        error: statusCode < 500 ? error.message : '時間を置いて、もう一度お試しください',
      });
    }
  };
}

// ── 閲覧面（ページだけを配る別ホスト。CONTENT_ORIGIN を渡されたインスタンスだけ） ──
//
// ページの上のバーは閲覧面のオリジンで動くので、スター・既読の保存だけは管理面のここへ別オリジンから頼んでくる。
// 応えるのは表示設定（/api/preferences）だけ。インボックス・メモ・端末の登録には CORS の許可を返さないので、
// 閲覧面のページのスクリプトはそれらの応答を読めず、本文つきの依頼（事前確認が要る）も送れない。
function contentOrigin() {
  return process.env.CONTENT_ORIGIN ?? '';
}

function fromContentToPreferences(event) {
  const origin = contentOrigin();
  return !!origin && pathOf(event) === '/api/preferences' && String(event.headers?.origin ?? '') === origin;
}

export function withContentCors(inner) {
  return async function contentCorsHandler(event) {
    if (!fromContentToPreferences(event)) return inner(event);
    const cors = {
      'access-control-allow-origin': contentOrigin(),
      'access-control-allow-credentials': 'true',
      vary: 'origin',
    };
    if (methodOf(event) === 'OPTIONS') {
      return {
        statusCode: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'GET, PUT',
          'access-control-allow-headers': 'content-type, x-amz-content-sha256',
          'access-control-max-age': '600',
          'cache-control': 'no-store',
        },
      };
    }
    const response = await inner(event);
    return { ...response, headers: { ...response.headers, ...cors } };
  };
}

export const handler = withContentCors(createReviewHandler());
