// ピン留めの週1回の見直し（pins.mjs）と、画面の付け外しの合成（review-handler.mjs の mergeSharedList）を確かめる。
import assert from 'node:assert/strict';
import { mergeSharedList } from '../functions/review-handler.mjs';
import { emptyRecord, isDue, lastSunday, learnPins, materialOf, pinAccuracy, planPins, seedRecord, themesOf } from './pins.mjs';

// ───── 保存の合成 ─────
// 開きっぱなしの画面が既読だけを保存しても、ほかで外したピンは戻らない
assert.deepEqual(mergeSharedList(['b'], ['a', 'b'], ['a', 'b']), { list: ['b'], ops: [] });
// その画面で付けた・外した分だけが当たり、記録に残る
assert.deepEqual(mergeSharedList(['b', 'x'], ['a', 'b'], ['a', 'c']), { list: ['x', 'c'], ops: [{ value: 'c', on: true }, { value: 'b', on: false }] });
// 送り直しは二重に記録しない
assert.deepEqual(mergeSharedList(['a', 'c'], ['a'], ['a', 'c']).ops, []);

// ───── 週の区切り ─────
assert.equal(lastSunday('2026-06-28'), '2026-06-28'); // 日曜
assert.equal(lastSunday('2026-06-30'), '2026-06-28');
assert.equal(isDue({ runs: [{ date: '2026-06-28' }] }, '2026-07-04'), false);
assert.equal(isDue({ runs: [{ date: '2026-06-30' }] }, '2026-07-05'), true);
assert.equal(isDue({ runs: [{ date: '2026-06-23' }] }, '2026-06-30'), true); // 日曜に動けなければ次の晩に追いつく

// ───── 今の状態 ─────
const today = '2026-06-30';
const page = (slug, stream, date) => ({ kind: 'page', slug, source: `p/${slug}.html`, stream, title: slug, date: `${date}T01:00:00Z` });
const stream = (key, dues) => ({ kind: 'stream', key, def: { label: `名前${key}`, dues } });
const items = [
  page('a', 'past', '2026-06-20'), stream('past', { '2026-06-25': '本番' }),
  page('b', 'soon', '2026-06-29'), stream('soon', { '2026-07-05': '本番' }),
  page('c', 'later', '2026-06-29'), stream('later', { '2026-08-20': '本番' }),
  page('d', 'ops', '2026-06-29'), stream('ops', {}),
  page('e', 'quiet', '2026-05-01'), stream('quiet', {}),
  page('f', 'ledger', '2026-06-29'), stream('ledger', { '2026-07-20': '締切' }),
  page('g', 'expired', '2026-05-20'), stream('expired', { '2026-06-10': '締切' }),
  { kind: 'shelf', items: [{ id: 'led-1', stream: 'ledger', note: 'メモ' }, { id: 'exp-1', stream: 'expired' }, { id: 'old-1', stream: 'ops', done: '2026-06-01' }] },
];
const prefs = { readMarks: { 'p/a.html': { v: '2026-06-20', at: '2026-06-22T01:00:00Z' }, 'p/b.html': { v: null, at: '2026-06-29T01:00:00Z' } }, starredSources: ['@stream:past', 'p/one.html'], shelfAdded: ['past', 'quiet'], shelfDone: [] };
const themes = themesOf({ items, prefs, today });
assert.equal(themes.get('ledger').pin, true);
assert.equal(themes.get('expired').pin, false); // 期限を過ぎた台帳の項目は画面から下りている
assert.equal(themes.get('ops').pin, false); // done の項目は数えない
assert.equal(themes.get('past').star, true);
assert.equal(themes.get('past').lastOpened, '2026-06-22');
assert.equal(themes.get('soon').lastOpened, null); // 未読に戻した印は、開いた日に数えない

// ───── 判定の関所 ─────
const plan = (changes, ops = [], p = prefs) => planPins({ decisions: { changes: changes.map(([kind, key, on]) => ({ kind, key, on, reason: '理由' })) }, themes: themesOf({ items, prefs: p, today }), prefs: p, ops, today });
let r = plan([['star', 'soon', true], ['star', 'past', false], ['pin', 'past', false], ['pin', 'later', true], ['pin', 'quiet', false]]);
assert.equal(r.rejected.length, 0);
assert.deepEqual(r.prefs.starredSources, ['p/one.html', '@stream:soon']); // ページ単体のスターには触らない
assert.deepEqual(r.prefs.shelfAdded, ['later']);
// 期限の遠いテーマにはスターを付けず、期限の残る進行中は外さない。無いテーマ・変化の無い判定も通さない
r = plan([['star', 'later', true], ['pin', 'ledger', false], ['pin', 'none', true], ['pin', 'quiet', true]]);
assert.equal(r.changes.length, 0); assert.equal(r.rejected.length, 4);
// 台帳の項目は、下ろした印の付け外しで動かす
r = plan([['pin', 'ledger', true]], [], { ...prefs, shelfDone: ['led-1'] });
assert.deepEqual(r.prefs.shelfDone, []); assert.deepEqual(r.prefs.shelfAdded, prefs.shelfAdded);

// 本人が外したものは付け直さない。あとから新しいページが足され、期限もあるときだけ付け直せる
const op = (kind, key, on, date) => ({ kind, key, on, at: `${date}T03:00:00Z` });
assert.equal(plan([['pin', 'later', true]], [op('pin', 'later', false, '2026-06-25')]).rejected[0].why, '本人が外した');
assert.equal(plan([['pin', 'ops', true]], [op('pin', 'ops', false, '2026-04-01')]).rejected[0].why, '本人が外した');
assert.equal(plan([['pin', 'later', true]], [op('pin', 'later', false, '2026-06-01')]).changes.length, 1);
// 本人が付けたものは、期限が過ぎたか止まったときだけ外せる
assert.equal(plan([['pin', 'past', false]], [op('pin', 'past', true, '2026-06-24')]).changes.length, 1);
assert.equal(plan([['pin', 'past', false]], [op('pin', 'past', true, '2026-06-29')]).rejected[0].why, '本人が付けた');
assert.equal(plan([['pin', 'quiet', false]], [op('pin', 'quiet', true, '2026-05-02')]).changes.length, 1);

// ───── 学習 ─────
const base = { ...emptyRecord(), runs: [{ date: '2026-06-28', at: '2026-06-28T15:00:00Z', changes: [{ kind: 'pin', key: 'ledger', on: true, reason: '締切が近い' }] }] };
const log = [
  { at: '2026-06-29T01:00:00Z', field: 'shelfDone', value: 'led-1', on: true }, // 自動で付けた進行中を外した
  { at: '2026-06-29T02:00:00Z', field: 'shelfAdded', value: 'later', on: true }, // 自動が足さなかったものを足した
  { at: '2026-06-29T03:00:00Z', field: 'starredSources', value: '@stream:soon', on: true }, // 付けてすぐ外した
  { at: '2026-06-29T03:01:00Z', field: 'starredSources', value: '@stream:soon', on: false },
  { at: '2026-06-29T04:00:00Z', field: 'starredSources', value: 'p/two.html', on: true }, // ページ単体のスターは数えない
];
const shelfItems = items.at(-1).items;
const { record, learned } = learnPins(base, { pinLog: log, themes, shelfItems, today });
assert.equal(learned, 2);
assert.deepEqual(record.ops.map((o) => [o.key, o.on, o.reverted ?? null, o.dueIn]), [['ledger', false, '締切が近い', 21], ['later', true, null, 52]]);
assert.equal(record.runs[0].changes[0].revertedOn, '2026-06-29');
assert.deepEqual(pinAccuracy(record), [{ date: '2026-06-28', changed: 1, fixed: 1, missed: 1 }]);
assert.equal(base.runs[0].changes[0].revertedOn, undefined);
assert.equal(learnPins(record, { pinLog: log, themes, shelfItems, today }).learned, 0); // 同じ記録を2回覚えない

// 記録が無いインスタンスは、今の印から始める。終わった案件は初回から外せて、下ろした印はすぐ付け直さない
const seedPrefs = { ...prefs, shelfDone: ['led-1'] };
const seed = seedRecord({ themes: themesOf({ items, prefs: seedPrefs, today }), prefs: seedPrefs, shelfItems, now: '2026-06-30T03:00:00.000Z' });
assert.deepEqual(seed.ops.map((o) => [o.kind, o.key, o.on]), [['star', 'past', true], ['pin', 'past', true], ['pin', 'quiet', true], ['pin', 'ledger', false]]);
assert.equal(plan([['pin', 'past', false], ['star', 'past', false]], seed.ops, seedPrefs).changes.length, 2);
assert.equal(plan([['pin', 'ledger', true]], seed.ops, seedPrefs).rejected[0].why, '本人が外した');

const m = materialOf({ themes, record, today });
assert.deepEqual(m.themes.find((t) => t.key === 'ledger').history, [{ date: '2026-06-29', kind: 'pin', on: false, reverted: '締切が近い' }]);
assert.equal(m.reverted.length, 1);
assert.ok(!m.themes.some((t) => t.key === 'expired'));

console.log('OK ピン留めの見直しと学習');
