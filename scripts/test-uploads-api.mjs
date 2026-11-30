// スマホ→Mac の画像受け渡し（/api/uploads と、依頼への添付）の検査
import { createHmac } from 'node:crypto';
import { createReviewHandler } from '../functions/review-handler.mjs';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

class FakeDdb {
  constructor() { this.items = new Map(); }
  key(value) { return `${value.pk}|${value.sk}`; }
  copy(value) { return value ? structuredClone(value) : value; }
  fail() { const error = new Error('cond'); error.name = 'ConditionalCheckFailedException'; throw error; }

  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'PutCommand') {
      const key = this.key(input.Item);
      if (input.ConditionExpression && this.items.has(key)) this.fail();
      this.items.set(key, this.copy(input.Item));
      return {};
    }
    if (name === 'GetCommand') return { Item: this.copy(this.items.get(this.key(input.Key))) };
    if (name === 'QueryCommand') {
      return { Items: [...this.items.values()].filter((i) => i.pk === input.ExpressionAttributeValues[':pk']).map(this.copy) };
    }
    if (name === 'TransactWriteCommand') {
      const pair = this.items.get(this.key(input.TransactItems[0].Update.Key));
      if (!pair || pair.claimedAt) { const e = new Error('x'); e.name = 'TransactionCanceledException'; throw e; }
      pair.claimedAt = 1;
      const device = input.TransactItems[1].Put.Item;
      this.items.set(this.key(device), this.copy(device));
      return {};
    }
    if (name === 'UpdateCommand') {
      const item = this.items.get(this.key(input.Key));
      if (!item) this.fail();
      // 「SET a = :a, #b = :b」だけを解釈する汎用の更新
      for (const part of input.UpdateExpression.replace(/^SET\s+/, '').split(',')) {
        const [lhs, rhs] = part.split('=').map((s) => s.trim());
        const attr = lhs.startsWith('#') ? input.ExpressionAttributeNames[lhs] : lhs;
        item[attr] = structuredClone(input.ExpressionAttributeValues[rhs]);
      }
      return {};
    }
    if (name === 'DeleteCommand') { this.items.delete(this.key(input.Key)); return {}; }
    throw new Error(`未対応のコマンドです: ${name}`);
  }
}

class FakeStore {
  constructor() { this.objects = new Set(); this.removed = []; }
  async presignPost({ key, maxBytes, contentType }) {
    return { url: 'https://bucket.example/', fields: { key, 'Content-Type': contentType, max: String(maxBytes) } };
  }
  async exists(key) { return this.objects.has(key); }
  async presignGet({ key }) { return `https://bucket.example/${key}?sig=1`; }
  async remove(keys) { for (const k of keys) { this.objects.delete(k); this.removed.push(k); } }
}

const key = 'test-key';
const timestamp = 2_000_000_000;
const expires = timestamp + 3600;
const ownerCookie = `mb_auth=v1.${expires}.${createHmac('sha256', key).update(`owner:v1:${expires}`).digest('hex')}`;
const meCookie = `mb_me=v1.${expires}.${createHmac('sha256', key).update(`me:v1:${expires}`).digest('hex')}`;
const ORIGIN = 'https://html.example.com';

const ddb = new FakeDdb();
const store = new FakeStore();
let seq = 0;
const handler = createReviewHandler({
  ddb,
  getSigningKey: async () => key,
  now: () => timestamp,
  uuid: () => `22222222-2222-4222-8222-${String(++seq).padStart(12, '0')}`,
  random: (size) => Buffer.alloc(size, 7),
  tableName: () => 't',
  appOrigin: () => ORIGIN,
  uploadStore: store,
});

function event(method, rawPath, { body, owner = false, me = false, token, origin = ORIGIN } = {}) {
  return {
    rawPath,
    requestContext: { http: { method, path: rawPath } },
    headers: { origin, ...(token ? { 'x-review-device-token': token } : {}) },
    cookies: [...(owner ? [ownerCookie] : []), ...(me ? [meCookie] : [])],
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}
const call = async (...args) => {
  const r = await handler(event(...args));
  return { status: r.statusCode, body: JSON.parse(r.body) };
};

// ── スマホ側：許可証の発行 ──
assert((await call('POST', '/api/uploads', { body: { count: 2 } })).status === 401, '未ログインで許可証が出ています');
assert((await call('POST', '/api/uploads', { owner: true, origin: 'https://evil.example', body: { count: 2 } })).status === 403,
  '別の送信元から許可証が出ています');
assert((await call('POST', '/api/uploads', { owner: true, body: { count: 0 } })).status === 400, '0枚を受け付けています');
assert((await call('POST', '/api/uploads', { owner: true, body: { count: 21 } })).status === 400, '21枚を受け付けています');

const created = await call('POST', '/api/uploads', { owner: true, body: { count: 3 } });
assert(created.status === 201, `許可証を発行できません: ${JSON.stringify(created.body)}`);
const { batchId, uploads } = created.body;
assert(uploads.length === 3 && uploads[0].key === `inbox/${batchId}/01.jpg`, '置き場所の名前が想定と違います');

// 個人アドレスのログインでも送れる（インボックスと同じ扱い）
assert((await call('POST', '/api/uploads', { me: true, body: { count: 1 } })).status === 201, '個人ログインで送れません');

// ── 送り終えた印：届いた分だけ残す ──
assert((await call('POST', `/api/uploads/${batchId}/commit`, { owner: true, body: {} })).status === 400,
  '1枚も届いていないのに受け付けています');
store.objects.add(uploads[0].key);
store.objects.add(uploads[2].key);
const committed = await call('POST', `/api/uploads/${batchId}/commit`, { owner: true, body: { note: '  見てほしい  ' } });
assert(committed.status === 200 && committed.body.count === 2 && committed.body.missing === 1,
  `届いた枚数を数え直せていません: ${JSON.stringify(committed.body)}`);
assert(ddb.items.get(`UPLOAD|${batchId}`).note === '見てほしい', 'メモを保存できていません');

// ── 依頼への添付 ──
const unready = (await call('POST', '/api/uploads', { owner: true, body: { count: 1 } })).body.batchId;
assert((await call('POST', '/api/reviews', { owner: true, body: { question: 'x', attachmentBatch: unready } })).status === 400,
  '送り終えていない束を添付できています');
assert((await call('POST', '/api/reviews', { owner: true, body: { question: 'x', attachmentBatch: 'abc' } })).status === 400,
  '不正な束 ID を受け付けています');
const withImages = await call('POST', '/api/reviews', { owner: true, body: { question: '', attachmentBatch: batchId } });
assert(withImages.status === 201, `画像つきの依頼を置けません: ${JSON.stringify(withImages.body)}`);
assert(withImages.body.item.attachmentBatch === batchId && withImages.body.item.attachmentCount === 2,
  '依頼に添付の情報が付いていません');
assert(withImages.body.item.question === '添付した画像を見て', '本文が空の依頼に既定の文が入っていません');
assert(ddb.items.get(`UPLOAD|${batchId}`).taskId === withImages.body.item.id, '束に依頼の ID が書かれていません');
assert((await call('POST', '/api/reviews', { owner: true, body: { question: '' } })).status === 400,
  '画像も本文も無い依頼を受け付けています');

// ── Mac 側：端末トークンで取り出して消す ──
assert((await call('GET', '/api/uploads', { owner: true })).status === 401, 'Cookie だけで取り出せています');
const pairing = await call('POST', '/api/pairings', { owner: true, body: {} });
const claim = await call('POST', '/api/pairings/claim', { body: { code: pairing.body.code, deviceName: 'Mac' } });
const token = claim.body.deviceToken;
const listed = await call('GET', '/api/uploads', { token });
assert(listed.status === 200 && listed.body.items.length === 1, `送り終えた束だけが出ていません: ${listed.body.items.length}件`);
const batch = listed.body.items[0];
assert(batch.images.length === 2 && batch.images[0].name === '01.jpg' && batch.images[1].name === '03.jpg',
  '取り出し用の URL が届いた画像と合っていません');
assert(batch.taskId === withImages.body.item.id && batch.note === '見てほしい', '束に依頼の ID とメモが付いていません');
assert(!('pk' in batch) && !('expiresAt' in batch), '内部の項目が漏れています');

const done = await call('POST', `/api/uploads/${batchId}/done`, { token });
assert(done.status === 200, '取り込み済みにできません');
assert(store.removed.length === 2 && !ddb.items.has(`UPLOAD|${batchId}`), '取り込んだ画像と記録が消えていません');
assert((await call('POST', `/api/uploads/${batchId}/done`, { token })).status === 200, '2回目の done が失敗します');
assert((await call('GET', '/api/uploads', { token })).body.items.length === 0, '取り込んだ束がまだ出ています');

// ── 長い依頼の全文（.txt）だけを添える束 ──
const textBatch = await call('POST', '/api/uploads', { owner: true, body: { count: 0, text: true } });
assert(textBatch.status === 201 && textBatch.body.uploads.length === 1, `全文だけの束を作れません: ${JSON.stringify(textBatch.body)}`);
const textUpload = textBatch.body.uploads[0];
assert(textUpload.key === `inbox/${textBatch.body.batchId}/text.txt`, '全文の置き場所の名前が想定と違います');
assert(textUpload.fields['Content-Type'].startsWith('text/plain'), '全文の許可証が画像の形式になっています');
assert((await call('POST', '/api/uploads', { owner: true, body: { count: 0 } })).status === 400, '全文も画像も無い束を受け付けています');
store.objects.add(textUpload.key);
assert((await call('POST', `/api/uploads/${textBatch.body.batchId}/commit`, { owner: true, body: {} })).status === 200, '全文の束を閉じられません');
const longReq = await call('POST', '/api/reviews', { owner: true, body: { question: '', attachmentBatch: textBatch.body.batchId } });
assert(longReq.status === 201 && longReq.body.item.attachmentText === true && longReq.body.item.attachmentCount === 0,
  `全文つきの依頼に印が付いていません: ${JSON.stringify(longReq.body.item)}`);
assert(longReq.body.item.question === '添付した全文を読んで', '全文だけの依頼に既定の文が入っていません');
const mixed = await call('POST', '/api/uploads', { owner: true, body: { count: 2, text: true } });
assert(mixed.body.uploads.length === 3 && mixed.body.uploads[2].key.endsWith('/text.txt')
  && mixed.body.uploads[0].fields['Content-Type'] === 'image/jpeg', '画像と全文を一緒に送る束の並びが想定と違います');

console.log('uploads api: OK');
