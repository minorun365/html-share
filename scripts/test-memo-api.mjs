// 一時置き場（旧メモ）の API（functions/memo-api.mjs）と、画面のJSが壊れていないかの検査
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { handleMemoRequest } from '../functions/memo-api.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class FakeDdb {
  constructor() { this.items = new Map(); }
  async send(command) {
    const input = command.input;
    if (command instanceof GetCommand) return { Item: structuredClone(this.items.get(input.Key.sk)) };
    if (command instanceof PutCommand) { this.items.set(input.Item.sk, structuredClone(input.Item)); return {}; }
    if (command instanceof QueryCommand) return { Items: [...this.items.values()].map((x) => structuredClone(x)) };
    throw new Error(`未対応: ${command.constructor.name}`);
  }
}

const ddb = new FakeDdb();
// バケットの偽物。置いた物の集合だけを持つ
const bucket = new Set();
const s3 = {
  async presignPost({ key }) { return { url: 'https://bucket.example', fields: { key } }; },
  async exists(key) { return bucket.has(key); },
  async presignGet({ key }) { return `https://bucket.example/${key}?sig`; },
  async copy(from, to) { if (!bucket.has(from)) throw new Error(`無い物を写した: ${from}`); bucket.add(to); },
  async remove(keys) { for (const key of keys) bucket.delete(key); },
};
const json = (statusCode, body) => ({ statusCode, body });
let timestamp = 2_000_000_000;
function call(method, pathname, body = {}, { owner = false, device = false, origin = true } = {}) {
  return handleMemoRequest({
    method, pathname, body, timestamp, ddb, tableName: 't',
    commands: { GetCommand, PutCommand, QueryCommand }, s3,
    isOwner: async () => owner, getDevice: async () => (device ? { id: 'mac' } : null),
    originOk: () => origin, json,
  });
}
const me = { owner: true };
// 中身の不正は例外（statusCode 付き）で返り、呼び出し元が JSON にする。テストでは両方を同じ形で見る
const status = async (promise) => { try { return (await promise).statusCode; } catch (error) { if (!error.statusCode) throw error; return error.statusCode; } };
const mac = { device: true };
const id = '20261108T120301Z-abc123';
const at = (s) => `2026-11-08T12:${s}:00.000Z`;

assert.equal(await call('GET', '/api/reviews'), null, 'メモ以外のパスは素通しする');
assert.equal((await call('GET', '/api/memos')).statusCode, 401, '未ログインで一覧を読ませない');
assert.equal((await call('PUT', `/api/memos/${id}`, { text: 'x', createdAt: at('03'), clientUpdatedAt: at('03') }, mac)).statusCode, 401, 'Macからは書かせない');
assert.equal((await call('PUT', `/api/memos/${id}`, { text: 'x', createdAt: at('03'), clientUpdatedAt: at('03') }, { owner: true, origin: false })).statusCode, 403, '別の送信元を拒否する');
assert.equal((await call('PUT', '/api/memos/bad-id', { text: 'x' }, me)).statusCode, 400, '不正なIDを拒否する');
assert.equal((await call('PUT', '/api/memos/../../x', { text: 'x' }, me)).statusCode, 404, 'パスをさかのぼるIDを拒否する');

let r = await call('PUT', `/api/memos/${id}`, { text: '診察券 1234', createdAt: at('03'), clientUpdatedAt: at('03') }, me);
assert.equal(r.statusCode, 201, '新しいメモを作れる');
r = await call('PUT', `/api/memos/${id}`, { text: '診察券 1234', createdAt: at('03'), clientUpdatedAt: at('03') }, me);
assert.equal(r.statusCode, 200, '同じIDの送り直しは上書きになる（二重にならない）');
assert.equal((await call('GET', '/api/memos', {}, me)).body.items.length, 1, '送り直しても1件のまま');

timestamp += 60;
r = await call('PUT', `/api/memos/${id}`, { text: '診察券 5678', createdAt: at('59'), clientUpdatedAt: at('10') }, me);
assert.equal(r.body.item.createdAt, at('03'), '書き直しても作成日時は最初のまま');
r = await call('PUT', `/api/memos/${id}`, { text: '古い送り直し', createdAt: at('03'), clientUpdatedAt: at('05') }, me);
assert.equal(r.statusCode, 409, '古い版で新しい版を上書きしない');
assert.equal(ddb.items.get(id).text, '診察券 5678');

const version = ddb.items.get(id).updatedAt;
assert.equal((await call('POST', `/api/memos/${id}/imported`, { updatedAt: version }, me)).statusCode, 401, '取り込み済みの印はMacだけが付ける');
r = await call('POST', `/api/memos/${id}/imported`, { updatedAt: version }, mac);
assert.equal(r.body.item.importedAt, version, '取り込んだ版を記録する');

timestamp += 60;
assert.equal((await call('DELETE', `/api/memos/${id}`, { clientUpdatedAt: at('20') }, me)).statusCode, 200, '本人が消せる');
assert.equal((await call('GET', '/api/memos', {}, me)).body.items.length, 0, '消したメモは画面に出さない');
const forMac = (await call('GET', '/api/memos', {}, mac)).body.items;
assert.ok(forMac[0].deletedAt && !forMac[0].text, 'Macには本文を除いた消した印だけを渡す（取り込み済みのファイルを消すため）');
assert.ok(ddb.items.get(id).expiresAt > timestamp, '消した印は期限付きで残す');

// ── 一時置き場：7日の期限・長文・画像・残す（2026-11-21〜） ──
const day = 24 * 60 * 60;
const id2 = '20261121T010000Z-img001';
const created2 = new Date(timestamp * 1000).toISOString();
r = await call('POST', `/api/memos/${id2}/uploads`, { count: 2 }, mac);
assert.equal(r.statusCode, 401, '画像の許可証はMacには出さない');
r = await call('POST', `/api/memos/${id2}/uploads`, { count: 2 }, me);
assert.equal(r.statusCode, 201);
assert.deepEqual(r.body.uploads.map((u) => u.key), [`memo/${id2}/01.jpg`, `memo/${id2}/02.jpg`], '画像は memo/<ID>/ へ置かせる');
bucket.add(`memo/${id2}/01.jpg`); // 2枚目は電波が切れて届かなかった
r = await call('PUT', `/api/memos/${id2}`, { text: '', images: [`memo/${id2}/01.jpg`, `memo/${id2}/02.jpg`], createdAt: created2, clientUpdatedAt: created2 }, me);
assert.equal(r.statusCode, 201, 'テキストが空でも画像があれば置ける');
assert.deepEqual(ddb.items.get(id2).images, [`memo/${id2}/01.jpg`], '届いた画像だけを残す');
assert.equal(ddb.items.get(id2).expiresAt, timestamp + 7 * day, '置いた物は作成から7日で消える');
assert.ok(r.body.item.images[0].url.includes('sig'), '画面には署名付きURLで画像を渡す');
assert.equal((await call('PUT', `/api/memos/${id2}`, { images: [`../x`], createdAt: created2, clientUpdatedAt: new Date(timestamp * 1000 + 1000).toISOString() }, me)).statusCode, 200, '置いた後の images は無視する');
assert.equal((await status(call('PUT', '/api/memos/20261121T010000Z-bad001', { images: ['inbox/x/01.jpg'], text: 'x', createdAt: created2, clientUpdatedAt: created2 }, me))), 400, '他の場所の画像を指せない');
assert.equal((await status(call('POST', `/api/memos/${id2}/uploads`, { count: 1 }, me))), 409, '置いた後に画像を足させない');
assert.equal((await status(call('PUT', '/api/memos/20261121T010000Z-empty1', { text: '  ', createdAt: created2, clientUpdatedAt: created2 }, me))), 400, '空のままは置けない');

// 残す：期限を外し、画像を keep/ へ移す
timestamp += 60;
r = await call('PUT', `/api/memos/${id2}`, { keep: true, clientUpdatedAt: new Date(timestamp * 1000).toISOString() }, me);
assert.equal(r.statusCode, 200);
assert.equal(ddb.items.get(id2).expiresAt, undefined, '残す物は取り込むまで消さない');
assert.deepEqual(ddb.items.get(id2).images, [`keep/${id2}/01.jpg`], '残す物の画像は keep/ へ移す（期限規則の外）');
assert.ok(bucket.has(`keep/${id2}/01.jpg`) && !bucket.has(`memo/${id2}/01.jpg`), '移した元は消す');
const kept = (await call('GET', '/api/memos', {}, mac)).body.items.find((x) => x.id === id2);
assert.equal(kept.keep, true, 'Macは残す印を読める');
r = await call('POST', `/api/memos/${id2}/imported`, { updatedAt: ddb.items.get(id2).updatedAt }, mac);
assert.equal(ddb.items.get(id2).expiresAt, timestamp + 7 * day, '取り込んだら7日の期限に戻す');
assert.deepEqual(ddb.items.get(id2).images, [`memo/${id2}/01.jpg`], '取り込んだら画像も memo/ へ戻す');

// 長い文字起こし：一覧は先頭だけ、1件取得で全文
const id3 = '20261121T020000Z-long01';
const longText = 'あ'.repeat(30_000);
r = await call('PUT', `/api/memos/${id3}`, { text: longText, createdAt: created2, clientUpdatedAt: created2 }, me);
assert.equal(r.statusCode, 201, '3万字の文字起こしも置ける');
const listed = (await call('GET', '/api/memos', {}, me)).body.items.find((x) => x.id === id3);
assert.ok(listed.truncated && listed.text.length < longText.length && listed.textLength === 30_000, '一覧は先頭だけにする');
assert.equal((await call('GET', `/api/memos/${id3}`, {}, me)).body.item.text.length, 30_000, '1件取得は全文');
assert.equal((await call('GET', `/api/memos/${id3}`)).statusCode, 401, '未ログインで1件取得させない');
assert.equal((await status(call('PUT', '/api/memos/20261121T020000Z-long02', { text: 'あ'.repeat(100_001), createdAt: created2, clientUpdatedAt: created2 }, me))), 400, '上限を超える長さは断る');

// 期限切れは一覧に出さない・消すと画像も消す
timestamp += 8 * day;
assert.ok(!(await call('GET', '/api/memos', {}, me)).body.items.some((x) => x.id === id3), '7日を過ぎた物は一覧に出さない');
assert.equal((await call('POST', `/api/memos/${id2}/delete`, { clientUpdatedAt: new Date(timestamp * 1000).toISOString() }, me)).statusCode, 200);
assert.ok(!bucket.has(`memo/${id2}/01.jpg`), '消したら画像も消す（POST …/delete。OAC が本文つき DELETE を通さないため）');
assert.match(readFileSync(path.join(root, 'shell', 'memo.html'), 'utf8'), /\/delete`, \{ method: 'POST'/, '画面は本文つき DELETE を使わない');

const memoHtml = readFileSync(path.join(root, 'shell', 'memo.html'), 'utf8');
const scripts = [...memoHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map((m) => m[1]).filter((s) => s.trim());
assert.equal(scripts.length, 1, 'メモ画面のインラインJSを1つに保つ');
new Function(scripts[0]);
assert.match(memoHtml, /localStorage/, '送る前のメモを端末へ置く');
assert.doesNotMatch(memoHtml, /mobile-status\.js"/, 'メモ画面は mobile-status.js を読み込まない（上バーが厚くなる）');
const indexHtml = readFileSync(path.join(root, 'shell', 'index.html'), 'utf8');
assert.match(indexHtml, /id="memo"/, 'トップの右上にメモの入口を置く');
assert.match(indexHtml, /<div class="acct-menu" id="acct-menu"[^>]*>\s*<button class="acct-item menu-action" id="refresh"/, '一覧の更新は「⋯」の中に置く');
assert.match(readFileSync(path.join(root, 'shell', 'sw.js'), 'utf8'), /'\/memo\/index\.html'/, 'メモ画面をオフライン用に先に保存する');

console.log('✅ 一時置き場の画像・長文・残す・7日の期限と、メモの作成・送り直し・書き直しの競合・取り込み印・削除と、トップの入口・オフライン保存を検証しました');
