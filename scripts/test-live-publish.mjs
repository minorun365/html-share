// 索引が正本のときの publish：直したページと台帳に足されたページだけを載せ直す（live-publish.mjs）
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { argsForEntry, ledgerShareDrift, planLivePublish, planOnly } from './live-publish.mjs';
import { ledgerMovedFrom, staysArchived } from './page-put.mjs';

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
// 台帳に share を書き足したのに索引では共有されていないページを知らせる
{
  const items = [
    { kind: 'page', source: 'a/minutes.html', slug: 'm', shareMode: null },
    { kind: 'page', source: 'a/shared.html', slug: 's', shareMode: 'internal' },
    { kind: 'page', source: 'a/gone.html', slug: 'g', removed: true },
  ];
  const ledger = [
    { path: 'a/minutes.html', share: true, until: '2027-01-31' },
    { path: 'a/shared.html', share: true, until: '2027-01-31' },
    { path: 'a/minutes.html', slug: 'other', share: true, until: '2027-01-31' },
    { path: 'a/gone.html', share: true, until: '2027-01-31' },
    { path: 'a/new.html', share: true, until: '2027-01-31' },
    'a/plain.html',
  ];
  assert.deepEqual(ledgerShareDrift({ items, ledgerEntries: ledger, today: '2026-12-15' }),
    [{ rel: 'a/minutes.html', share: 'internal', until: '2027-01-31', keep: null }],
    '共有済み・別 slug の行・消したページ・索引に無いページは知らせない');
  assert.deepEqual(ledgerShareDrift({ items, ledgerEntries: [{ path: 'a/minutes.html', share: true, until: '2026-12-01' }, { path: 'a/minutes.html', share: true }], today: '2026-12-15' }), [],
    '期限切れの行と、期限も見直し日も無い行は知らせない');
}
// movedFrom：旧パスのページを引き継ぐ。消したページは復活させない。索引に旧パスが無ければ新しいページとして載せる
{
  const items = [{ kind: 'page', source: 'n/a.html', slug: 'a', date: t('2026-11-01T00:00:00Z') }, { kind: 'page', source: 'n/gone.html', slug: 'g', removed: true }];
  const ledger = [{ path: 'n/x/a.html', movedFrom: 'n/a.html', title: '台帳の古い題', stream: 's' },
    { path: 'n/x/gone.html', movedFrom: 'n/gone.html' }, { path: 'n/x/b.html', movedFrom: 'n/b.html', stream: 's' }];
  const mtimeOf = (rel) => (rel.startsWith('n/x/') ? 1 : null);
  assert.deepEqual(planLivePublish({ items, ledgerEntries: ledger, mtimeOf }), [
    { rel: 'n/x/a.html', args: ['--moved-from', 'n/a.html'], why: 'moved' },
    { rel: 'n/x/b.html', args: ['--stream', 's', '--moved-from', 'n/b.html'], why: 'new' },
  ]);
  assert.deepEqual(planOnly({ rel: 'n/x/a.html', items, ledgerEntries: ledger }), { rel: 'n/x/a.html', args: ['--moved-from', 'n/a.html'], why: 'moved' });
}
// 保管庫のページは、原稿を移しただけでは配信へ戻さない。revive（--keep）と共有の指定では戻す
assert.equal(staysArchived({ moved: true, previous: { archived: true }, flags: {} }), true);
assert.equal(staysArchived({ moved: true, previous: { archived: false }, flags: {} }), false);
assert.equal(staysArchived({ moved: false, previous: { archived: true }, flags: {} }), false);
assert.equal(staysArchived({ moved: true, previous: { archived: true }, flags: { keep: '2099-01-01' } }), false);
assert.equal(staysArchived({ moved: true, previous: { archived: true }, flags: { share: 'internal' } }), false);
assert.equal(staysArchived({ moved: false, previous: null, flags: {} }), false);
// 台帳の movedFrom：原稿を移したページは前の URL を引き継ぐ（読めないと同じページが2つ載る）
{
  const dir = mkdtempSync(path.join(tmpdir(), 'kyoyukun-moved-'));
  const file = path.join(dir, 'pages.yaml');
  writeFileSync(file, 'pages:\n  - a/plain.html\n  - path: "archive/題 名.html"\n    movedFrom: "a/題 名.html"\n  - path: a/other.html\n');
  assert.equal(ledgerMovedFrom('archive/題 名.html', file), 'a/題 名.html');
  assert.equal(ledgerMovedFrom('a/other.html', file), null);
  assert.equal(ledgerMovedFrom('a/plain.html', file), null);
  assert.equal(ledgerMovedFrom('a/other.html', path.join(dir, 'none.yaml')), null, '台帳の無いインスタンスでも落ちない');
  rmSync(dir, { recursive: true, force: true });
}
console.log('✅ 索引が正本のときの publish の載せ直しを検証しました');
