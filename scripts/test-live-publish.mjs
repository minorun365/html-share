// 索引が正本のときの publish：直したページと台帳に足されたページだけを載せ直す（live-publish.mjs）
import assert from 'node:assert/strict';
import { argsForEntry, planLivePublish, planOnly } from './live-publish.mjs';

const items = [
  { kind: 'page', slug: 'a', source: 'p/a.html', date: '2026-11-01T00:00:00.000Z' },
  { kind: 'page', slug: 'b', source: 'p/b.html', date: '2026-11-01T00:00:00.000Z' },
  { kind: 'page', slug: 'gone', source: 'p/gone.html', date: '2026-11-01T00:00:00.000Z', removed: true },
  { kind: 'src', pk: 'SRC#p/a.html', slug: 'a' },
];
const t = (s) => Date.parse(s);
const mtimes = { 'p/a.html': t('2026-11-02T00:00:00Z'), 'p/b.html': t('2026-11-01T00:00:00.500Z'), 'p/gone.html': t('2026-12-01T00:00:00Z'), 'p/new.html': t('2026-11-03T00:00:00Z') };
const plan = planLivePublish({
  items,
  ledgerEntries: [{ path: 'p/a.html' }, { path: 'p/new.html', stream: 'x', title: '新しい', share: 'public' }, { path: 'p/missing.html' }, { path: 'p/gone.html' }],
  mtimeOf: (rel) => mtimes[rel] ?? null,
});
assert.deepEqual(plan, [
  { rel: 'p/a.html', args: [], why: 'changed' },
  { rel: 'p/new.html', args: ['--stream', 'x', '--title', '新しい', '--share', 'public'], why: 'new' },
], '直したページと台帳に足されたページだけ。1秒以内の差・消したページ・元ファイルの無い行は載せない');
const skipped = planLivePublish({
  items,
  ledgerEntries: [{ path: 'p/new.html', stream: 'mine' }, { path: 'p/new2.html', account: 'me' }],
  mtimeOf: (rel) => (rel.startsWith('p/new') ? t('2026-11-03T00:00:00Z') : null),
  skipEntry: (e) => e.account === 'me' || e.stream === 'mine',
});
assert.deepEqual(skipped, [], 'build が作らない行（account: me など）は台帳にあっても載せない');
assert.deepEqual(argsForEntry({ share: true, slug: 's', standalone: 'corners' }), ['--slug', 's', '--standalone', 'corners', '--share', 'internal']);

// --only：索引にあるページは今の設定のまま、無ければ台帳の行の値で、どちらにも無ければ載せない
{
  const items = [{ kind: 'page', source: 'a/deck.present.html', slug: 'deck' }, { kind: 'page', source: 'a/old.html', removed: true }];
  const ledger = [{ path: 'a/new.present.html', stream: 'talk', standalone: 'corners' }, { path: 'a/old.html', title: '旧' }];
  assert.deepEqual(planOnly({ rel: 'a/deck.present.html', items, ledgerEntries: ledger }), { rel: 'a/deck.present.html', args: [], why: 'changed' });
  assert.deepEqual(planOnly({ rel: 'a/new.present.html', items, ledgerEntries: ledger }).args, ['--stream', 'talk', '--standalone', 'corners']);
  assert.equal(planOnly({ rel: 'a/old.html', items, ledgerEntries: ledger }).why, 'new', '消したページは台帳の行から載せ直す');
  assert.equal(planOnly({ rel: 'a/none.html', items, ledgerEntries: ledger }), null);
}
console.log('✅ 索引が正本のときの publish の載せ直しを検証しました');
