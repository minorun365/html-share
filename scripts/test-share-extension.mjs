// 期限切れの共有URLを配ったURLのまま延ばす部品（share-extension.mjs）の検査
import assert from 'node:assert/strict';
import { extendKey, liveExtensionEntries, parseExtend, reshareCardId, resolveReshareToken, upsertExtend } from './share-extension.mjs';

const now = 1_800_000_000;
// 同じURLの延長は差し替え、別のURLは残し、期限の過ぎたものは落とす
let v = upsertExtend('', { mode: 'i', from: 1_790_000_000, until: now + 100 }, now);
v = upsertExtend(v, { mode: 'p', from: 1_791_000_000, until: now + 200 }, now);
v = upsertExtend(v, { mode: 'i', from: 1_790_000_000, until: now + 300 }, now);
assert.equal(v, `p/1791000000/${now + 200} i/1790000000/${now + 300}`);
assert.equal(upsertExtend(`i/1700000000/${now - 1}`, { mode: 'p', from: 1_791_000_000, until: now + 5 }, now), `p/1791000000/${now + 5}`);
assert.deepEqual(parseExtend('x/1/2 i/123/456 i/1790000000/1800000100'), [{ mode: 'i', from: 1_790_000_000, until: 1_800_000_100 }]);
assert.deepEqual(liveExtensionEntries(`i/1790000000/${now + 9} p/1790000000/${now - 9}`, 'demo', now),
  [[extendKey('i', 1_790_000_000, 'demo'), String(now + 9)]]);

// 新しいカードは持っている値を使い、古いカードは文脈の分の60秒と両方の範囲から id で割り出す
assert.deepEqual(resolveReshareToken({ id: 'x', reshareSlug: 'demo', reshareMode: 'p', reshareExpires: '1795000000' }),
  { slug: 'demo', mode: 'p', from: 1_795_000_000 });
const from = Date.UTC(2026, 10, 23, 18 - 9, 20, 24) / 1000;
const card = { id: reshareCardId('p', from, 'demo'), sessionId: 'reshare-demo', createdAt: '2026-11-26T00:00:00Z',
  context: 'IP制限なしで共有していたURLです。期限は 11/23（月）18:20 に切れました。' };
assert.deepEqual(resolveReshareToken(card), { slug: 'demo', mode: 'p', from });
assert.equal(resolveReshareToken({ ...card, id: 'not-match' }), null);
console.log('OK: 延長の書き換え・期限切れの除外・カードからの元URLの割り出し');
