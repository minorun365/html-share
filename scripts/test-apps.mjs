// アプリ管理（/apps/）の API・判定・収集と、画面のJSが壊れていないかの検査
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GetCommand, PutCommand, QueryCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { DescribeAlarmsCommand, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { handleAppsRequest } from '../functions/apps-api.mjs';
import { buildView, matchName, metricCheck, parseSource, yenText } from '../functions/apps-view.mjs';
import { createCollector, summarizeSeries } from '../functions/apps-collector.mjs';
import { createReviewHandler } from '../functions/review-handler.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scans = [];
class FakeDdb {
  constructor() { this.items = new Map(); }
  async send(command) {
    const input = command.input;
    if (command instanceof GetCommand) return { Item: structuredClone(this.items.get(input.Key.sk)) };
    if (command instanceof PutCommand) {
      const old = this.items.get(input.Item.sk);
      if (input.ConditionExpression && old && old.catalogAt > input.ExpressionAttributeValues[':at']) {
        throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
      }
      this.items.set(input.Item.sk, structuredClone(input.Item));
      return {};
    }
    if (command instanceof ScanCommand) {
      scans.push(input);
      if (input.TableName === 'app-events') return { Items: [{ d: '2026-12-24', e: 'card' }, { d: '2026-12-24', e: 'card', t: 1 }, { d: '2026-12-01', e: 'card' }, { d: '2026-12-24', e: 'view' }] };
      return { Items: [{ kind: 'page', date: '2026-12-23T16:00:00Z' }, { kind: 'src' }] };
    }
    if (command instanceof QueryCommand) return { Items: [...this.items.values()].map((x) => structuredClone(x)) };
    throw new Error(`未対応: ${command.constructor.name}`);
  }
}
const T = Date.parse('2026-12-24T06:00:00Z');
const HOUR = 3600_000;
const ago = (h) => new Date(T - h * HOUR).toISOString();
const ddb = new FakeDdb();
const call = (method, pathname, body = {}, { owner = false, device = false, enabled = true } = {}) => handleAppsRequest({
  method, pathname, body, timestamp: T / 1000, ddb, tableName: 't', commands: { PutCommand, QueryCommand }, enabled,
  isOwner: async () => owner, getDevice: async () => (device ? { id: 'mac' } : null), json: (statusCode, b) => ({ statusCode, body: b }),
});
const catalog = { rate: 160, apps: [
  { name: 'A', group: 'web', about: 'a', http: ['https://a.example'], shot: 'a.jpg', count: [{ source: 'events', label: '画像', unit: '枚', total: '合計' }, { source: 'cw:us-west-2/Ns/M', label: '利用者', unit: '人' }],
    alarm: [{ region: 'us-west-2', name: 'a｜失敗', label: '失敗していない' }, { region: 'us-west-2', name: 'a｜*' }], lambda: [{ region: 'us-west-2', name: 'f', label: 'API' }], cost: ['a'], link: [{ label: 'サイト', url: 'https://a.example' }] },
  { name: 'B', group: 'aws', about: 'b', when: '毎日 12:00', icon: 'x', last: { source: 'agent:us-east-1/R', verb: '実行' }, agent: [{ region: 'us-east-1', name: 'R', label: '毎日', within: 26 }] },
  { name: 'C', group: 'claude', about: 'c', when: '日曜 20:00', job: [{ name: 'j', where: 'both', label: '掃除' }], log: [{ name: 'l', where: 'company', days: 8, word: 'x' }] },
  { name: 'D', group: 'app', about: 'd', app: ['Dd'] },
  { name: 'E', group: 'mac', about: 'e' },
  { name: 'F', group: 'web', about: 'f', row: [{ label: '本番', value: '12/31（木）' }], count: [{ source: 'pages', label: 'ページ', unit: '件' }] },
] };
const mac = { mac: 'company', catalogAt: 100, catalog, unregistered: [], jobs: { j: { state: 'ok', running: false, code: '0' } }, logs: { l: { state: 'ok', at: ago(90) } }, apps: { Dd: true } };

// ── API ──
assert.equal((await call('GET', '/api/apps', {}, { owner: true, enabled: false })).statusCode, 404, '出していないインスタンスでは応えない');
assert.equal((await call('GET', '/api/apps')).statusCode, 401, '未ログインで読ませない');
assert.equal((await call('GET', '/api/apps', {}, { device: true })).statusCode, 401, '端末トークンでは読ませない');
assert.equal((await call('POST', '/api/apps/mac', mac, { owner: true })).statusCode, 401, 'ブラウザからは書かせない');
await assert.rejects(call('POST', '/api/apps/mac', { ...mac, mac: 'x' }, { device: true }), { statusCode: 400 });
await assert.rejects(call('POST', '/api/apps/mac', { ...mac, catalog: { rate: 1, apps: [{ name: 'x', group: 'web', link: [{ url: 'javascript:alert(1)' }] }] } }, { device: true }), { statusCode: 400 }, 'https 以外のリンクを受け取らない');
await assert.rejects(call('POST', '/api/apps/mac', { ...mac, catalog: { rate: 1, apps: [{ name: 'x', group: 'web', shot: '../x.jpg' }] } }, { device: true }), { statusCode: 400 }, '画像名にフォルダを書かせない');
assert.equal((await call('POST', '/api/apps/mac', mac, { device: true })).body.catalogSaved, true);
const old = await call('POST', '/api/apps/mac', { ...mac, mac: 'personal', catalogAt: 50, catalog: { rate: 1, apps: [{ name: '古い', group: 'web' }] } }, { device: true });
assert.equal(old.body.catalogSaved, false, '古い台帳の Mac が新しい定義を巻き戻さない');
assert.equal(ddb.items.get('CATALOG').catalog.apps[0].name, 'A');
assert.ok(ddb.items.has('MAC#personal'), '定義が古くても Mac の状態は受け取る');
ddb.items.delete('MAC#personal');
{
  const viaHandler = createReviewHandler({ ddb, getSigningKey: async () => 'k'.repeat(32), tableName: () => 't', appOrigin: () => 'https://x', altOrigins: () => [], uploadStore: {}, appsDashboard: () => true });
  const event = { rawPath: '/api/apps', requestContext: { http: { method: 'GET', path: '/api/apps' } }, headers: {}, cookies: [] };
  assert.equal((await viaHandler(event)).statusCode, 401, '共有くんの API につながっている');
}

// ── 収集 ──
const seen = [];
let alarmsFail = false;
const cloudwatch = (region) => ({ async send(command) {
  if (command instanceof DescribeAlarmsCommand) {
    if (alarmsFail) throw Object.assign(new Error('no'), { name: 'AccessDenied' });
    return { MetricAlarms: [{ AlarmName: 'a｜失敗', StateValue: 'OK' }, { AlarmName: '別', StateValue: 'ALARM' }] };
  }
  assert.ok(command instanceof GetMetricDataCommand);
  seen.push(region);
  return { MetricDataResults: command.input.MetricDataQueries.map((q) => ({ Id: q.Id, Timestamps: [new Date(T - 2 * HOUR)], Values: [q.Id.startsWith('r') ? 10 : 0] })) };
} });
let ceCalls = 0;
const costExplorer = { async send(command) {
  ceCalls += 1;
  assert.deepEqual(command.input.TimePeriod, { Start: '2026-10-01', End: '2026-12-25' });
  return { ResultsByTime: [{ TimePeriod: { Start: '2026-11-01' }, Groups: [{ Keys: ['Project$a'], Metrics: { UnblendedCost: { Amount: '1' } } }] }, { TimePeriod: { Start: '2026-12-01' }, Groups: [{ Keys: ['Project$'], Metrics: { UnblendedCost: { Amount: '9' } } }, { Keys: ['Project$a'], Metrics: { UnblendedCost: { Amount: '2.5' } } }] }] };
} };
let status = 200;
const collect = createCollector({ ddb, cloudwatch, costExplorer, tableName: 't', pageIndexTable: 'pages', now: () => T, log: { error() {} }, fetchImpl: async () => { if (!status) throw new Error('x'); return new Response('', { status }); } });
assert.deepEqual((await collect({})).ran.sort(), ['alarms', 'cost', 'counts', 'http', 'metrics'], '初回は全部集める');
assert.deepEqual((await collect({})).ran.sort(), ['alarms', 'http'], '2回目からはアラームと応答だけ');
assert.deepEqual(ddb.items.get('AWS#cost').items, { a: [0, 1, 2.5] }, 'タグの無い費用（空の名前）を書かない');
assert.deepEqual(ddb.items.get('AWS#cost').total, [0, 1, 11.5], '合計にはタグの無い費用も入れる');
assert.equal(ceCalls, 1, '費用の API を5分おきに呼ばない');
{
  const got = ddb.items.get('AWS#counts');
  assert.deepEqual([got.items.events.days.at(-1), got.items.events.total, got.items.events.days.length], [1, 2, 14], '試験の分と画像以外を数えない');
  assert.equal(got.items.pages.days.at(-1), 1, '日付は日本時間で数える');
  assert.equal(got.days.at(-1), '2026-12-24');
  assert.equal(got.last['agent:us-east-1/R'], ago(2));
  assert.ok(scans.every((x) => x.ProjectionExpression && !JSON.stringify(x.ExpressionAttributeNames).includes('title')), '題名やURLを読まない');
}
assert.deepEqual([...new Set(seen)].sort(), ['us-east-1', 'us-west-2']);

let v = (await call('GET', '/api/apps', {}, { owner: true })).body;
const tile = (name) => v.apps.find((a) => a.name === name);
assert.deepEqual(v.issues, []);
assert.equal(tile('A').q, '今日 1枚');
assert.deepEqual(tile('A').rows, [['今日の画像', '1枚'], ['合計', '2枚'], ['今日の利用者', '10人'], ['12月のAWS費用', '400円'], ['11月のAWS費用', '160円']], '使っていない月の費用は出さない');
assert.deepEqual(tile('A').watch.map((w) => w.text), ['サイトを開ける', '失敗していない', 'APIが失敗していない'], '同じアラームを2回出さない');
assert.equal(tile('A').chart.days.at(-1).day, '12/24（木）');
assert.equal(v.cost, '1,800円');
assert.equal(tile('B').q, '13:00 に実行');
assert.deepEqual([tile('C').when, tile('C').rows[0], tile('A').when], ['日曜 20:00', ['いつ動くか', '日曜 20:00'], null], 'いつ動くかを一覧と詳細に出す');
assert.deepEqual([tile('C').state, tile('C').q], ['ok', '12/20 に完了']);
assert.deepEqual([tile('D').q, tile('E').q, tile('F').q], ['起動中', '監視なし', '今日 1件']);

status = 0;
await collect({});
v = (await call('GET', '/api/apps', {}, { owner: true })).body;
assert.equal(tile('A').state, 'ok', '1回の失敗では要対応にしない');
await collect({});
v = (await call('GET', '/api/apps', {}, { owner: true })).body;
assert.equal(tile('A').state, 'bad', '続けて2回で要対応にする');
assert.equal(tile('A').q, '不具合');
assert.equal(tile('A').watch[0].text, 'サイトの応答：サイトを開けません');
alarmsFail = true;
await collect({});
assert.equal(ddb.items.get('AWS#alarms').items.length, 2, '読めなかったときは前回のアラームを残す');
assert.ok(ddb.items.get('AWS#alarms').error);

// ── 判定 ──
assert.ok(matchName('a.b*', 'a.bc') && !matchName('a.b*', 'aXbc'), '* 以外は文字どおり');
const m = { runs: 100, errors: 5, runsDay: 100, errorsDay: 1, lastAt: ago(1) };
assert.equal(metricCheck({ label: 'x' }, m, T).state, 'ok', '100回に1回の失敗では騒がない');
assert.equal(metricCheck({ label: 'x' }, { ...m, errorsDay: 3 }, T).state, 'bad');
assert.equal(metricCheck({ label: 'x' }, { ...m, runsDay: 1 }, T).state, 'bad', '1日1回の処理は1回の失敗で要対応');
assert.equal(metricCheck({ label: 'x', within: 26 }, { ...m, lastAt: ago(29) }, T).state, 'bad', '動くはずの処理が止まった');
assert.equal(metricCheck({ label: 'x', within: 26 }, { ...m, lastAt: null }, T).state, 'bad');
assert.deepEqual(summarizeSeries([{ at: T - 30 * HOUR, value: 4 }, { at: T - HOUR, value: 0 }], [], T), { runs: 4, errors: 0, runsDay: 0, errorsDay: 0, lastAt: ago(30) });
const build = (over) => buildView({ catalog, alarms: { at: ago(0), items: [{ region: 'us-west-2', name: 'a｜失敗', state: 'OK' }] }, macs: [{ ...mac, receivedAt: ago(0) }], now: T, ...over });
const c = (view) => view.apps.find((a) => a.name === 'C');
assert.equal(c(build({ macs: [{ ...mac, receivedAt: ago(30) }] })).state, 'unknown', '1日以上届かない Mac は未計測');
assert.equal(c(build({ macs: [{ ...mac, receivedAt: ago(0), jobs: { j: { state: 'fail', code: '1' } } }] })).state, 'bad');
assert.equal(c(build({ macs: [{ ...mac, receivedAt: ago(0), logs: { l: { state: 'ok', at: ago(200) } } }] })).state, 'bad', '週次の処理が抜けた');
assert.equal(c(build({ macs: [] })).state, 'unknown');
assert.match(build({ alarms: { at: ago(1), items: [] } }).issues[0].title, /更新されていません/, '収集が止まったら知らせる');
assert.equal(build({ unregistered: [{ kind: 'cdkd', id: 'o/r' }] }).issues[0].add, 'o/r');
assert.equal(build({ alarms: { at: ago(0), items: [{ region: 'us-west-2', name: 'a｜失敗', state: 'ALARM' }] } }).issues[0].text, 'アラームが発報しています');

{
  const days = Array.from({ length: 14 }, (_, i) => new Date(T - (13 - i) * 24 * HOUR).toISOString().slice(0, 10));
  const counts = { at: ago(0), days, items: { events: { days: Array(14).fill(3), total: 42 } }, last: { 'agent:us-east-1/R': ago(20) } };
  const at = (over) => build({ counts, ...over }).apps;
  assert.equal(at()[1].q, '昨日 19:00');
  assert.equal(at({ now: T + 24 * HOUR })[0].q, '12/24 3枚', '日付が変わって集め直すまで、前の日の数を今日と言わない');
  assert.equal(at({ macs: [{ ...mac, apps: { Dd: false }, receivedAt: ago(0) }] })[3].q, '停止中');
  assert.equal(at({ counts: null, metrics: { at: ago(0), items: { 'agent:us-east-1/R': { ...m, lastAt: ago(27) } } } })[1].q, '昨日', '分まで分からない時刻は日付だけ');
}
{
  // 社内IP限定のサイト。403 が正常で、開けたら知らせる
  const app = { name: 'I', group: 'web', about: 'i', http: ['https://i.example'], internal: ['https://i.example'] };
  const store = new FakeDdb();
  store.items.set('CATALOG', { pk: 'APPS', sk: 'CATALOG', catalogAt: 1, catalog: { rate: 160, apps: [app] } });
  let code = 403;
  const run = createCollector({ ddb: store, cloudwatch, costExplorer, tableName: 't', pageIndexTable: 'pages', now: () => T, log: { error() {} }, fetchImpl: async () => new Response('', { status: code }) });
  const see = () => buildView({ catalog: { rate: 160, apps: [app], ledger: 'work' }, alarms: { at: ago(0), items: [] }, http: store.items.get('AWS#http'), now: T });
  await run({ run: ['http'] }); await run({ run: ['http'] });
  assert.deepEqual([see().apps[0].state, see().ledger], ['ok', 'work']);
  code = 200;
  await run({ run: ['http'] }); await run({ run: ['http'] });
  assert.match(see().issues[0].text, /社外から開けます/);
  code = 502;
  await run({ run: ['http'] });
  assert.match(see().issues[0].text, /応答していません/);
}
assert.deepEqual(parseSource('cw:us-west-2/A/B/C').item, { region: 'us-west-2', namespace: 'A/B', name: 'C' });
assert.deepEqual([yenText(0.4), yenText(389.6), yenText(37649)], ['1円未満', '390円', '37,600円']);
assert.match(build({ metrics: { at: ago(5), items: {} } }).issues[0].title, /実行回数が更新されていません/);

// ── 画面 ──
const html = readFileSync(path.join(root, 'shell', 'apps.html'), 'utf8');
for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(script);
assert.match(html, /let title = 'すべて正常稼働しています！';/, '見出しの言い方は1つだけ');
assert.ok(!/すべて動いています|見つかっていません/.test(html), '状態で見出しの言い方を変えない');
assert.match(html, /html:root body \.topbar \.tb-btn \{ opacity: 1; \}/, '更新アイコンを読み込み中も薄くしない');
assert.doesNotMatch(html, /html:root[^{]*\{[^}]*background: #fff !important/, '地と上のバーを画面ごとに塗り直さず、サイトのテーマにそろえる');
assert.doesNotMatch(html, /theme-color"\]'\)\.content/, 'iPhone の上端の色もテーマにそろえる');
{
  const run = { ...mac, receivedAt: ago(0), jobs: { j: { state: 'ok', running: true, code: '0' } } };
  const only = { rate: 160, apps: [{ name: 'J', group: 'mac', job: [{ name: 'j', where: 'both', label: '掃除' }] }, { name: 'U', group: 'web', row: [{ label: '公開', value: 'あり' }], http: ['https://u.example'] }] };
  assert.deepEqual(build({ catalog: only, macs: [run] }).apps.map((a) => a.q), ['正常', '未計測'], '定期実行は動作中でも「正常」、測れていないアプリは「未計測」と出す');
}
// 台帳に書いたアイコンと画像が実物としてあるか
const personal = path.join(root, '..');
const gitRoot = path.join(homedir(), 'git');
const work = (existsSync(gitRoot) ? readdirSync(gitRoot) : []).map((owner) => path.join(gitRoot, owner, 'work')).find((dir) => existsSync(dir)) ?? '';
for (const [ledger, assets] of [
  [path.join(personal, 'docs/app-inventory.md'), path.join(personal, 'html-share/apps-assets')],
  [path.join(work, 'docs/app-inventory.md'), path.join(work, 'apps/my-briefs/apps-assets')],
]) {
  if (!existsSync(ledger) || !existsSync(assets)) continue;
  const block = readFileSync(ledger, 'utf8').match(/```app-tiles\n([\s\S]*?)```/)[1];
  for (const part of block.split(/^\[/m).slice(1)) {
    const name = part.slice(0, part.indexOf(']'));
    const group = part.match(/^group\s+(\S+)/m)?.[1];
    assert.ok(html.includes(`['${group}', `), `${name} の group「${group}」が画面にありません（${ledger}）`);
    if (['claude', 'mac'].includes(group)) assert.ok((part.match(/^job\s/gm) ?? []).length <= 1 && (part.match(/^log\s/gm) ?? []).length <= 1, `${name} に launchd の処理が2つ以上あります。1つずつタイルを分けてください（${ledger}）`);
  }
  for (const [, kind, name] of block.matchAll(/^(icon|shot)\s+(\S+)/gm)) {
    const ok = name.includes('.') ? existsSync(path.join(assets, name)) : kind === 'icon' && html.includes(`\n    ${name}: ['#`);
    assert.ok(ok, `${kind} ${name} の実物がありません（${ledger}）`);
  }
}
assert.match(readFileSync(path.join(root, 'shell', 'index.html'), 'utf8'), /id="apps" type="button" aria-label="アプリ管理" title="アプリ管理" hidden>/, '一覧のアイコンは既定で隠す');
assert.match(readFileSync(path.join(root, 'shell', 'index.html'), 'utf8'), /issues\.some\(\(issue\) => !issue\.add\)/, '台帳への登録漏れだけでは赤い点を点けない');
const stack = readFileSync(path.join(root, 'lib', 'my-briefs-stack.ts'), 'utf8');
assert.match(stack, /if \(props\.appsDashboard\) \{/, '収集の Lambda は書いたインスタンスだけに作る');
assert.ok(!stack.includes('HTTP2_AND_3'), 'HTTP/3 を出さない（VPN越しで画面の移動が終わらない件の対策）');
console.log('✅ アプリ管理: API・収集・判定・画面');
