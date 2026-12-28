// 同じ案件のページ・テーマが散らないようにする関所（stream-guard.mjs）と、まとめる道具（stream-merge.mjs）の検査
import assert from 'node:assert/strict';
import { caseGroupOf, duplicateLabelError, labelHead, missingStreamDef, siblingStreamError, streamKeyError, subjectChanged } from './stream-guard.mjs';
import { rewriteLedger } from './stream-merge.mjs';

const flat = ['notes/events'];
const pages = [
  { source: 'notes/events/harvest-minutes-2026-05-10.html', stream: 'harvest-fair' },
  { source: 'notes/events/harvest-status-2026-05-20.html', stream: 'harvest-fair' },
  { source: 'projects/acme/2026-06-launch/a.html', stream: 'launch' },
  { source: 'site/docs/a.html', stream: 'site' },
  { source: 'site/docs/b.html', stream: 'misc' },
];

// ファイル名に案件名を書く置き場は、ファイル名の頭（日付を除く）でまとまる
assert.equal(caseGroupOf('notes/events/harvest-qa-2026-05-24.html', flat).key, 'notes/events/harvest*');
assert.equal(caseGroupOf('notes/events/2026-07-Garden-calendar.html', flat).key, 'notes/events/Garden*');
assert.equal(caseGroupOf('notes/review/a.html', flat), null);

// 同じ催しの新しいページを別のテーマで載せようとすると止まる
assert.match(siblingStreamError({ stream: 'harvest-qa', relPath: 'notes/events/harvest-qa-answers-2026-05-24.html', pages, flatDirs: flat }), /harvest-fair/);
assert.equal(siblingStreamError({ stream: 'harvest-fair', relPath: 'notes/events/harvest-qa-answers-2026-05-24.html', pages, flatDirs: flat }), null);
assert.equal(siblingStreamError({ stream: 'harvest-qa', relPath: 'notes/events/harvest-qa-answers-2026-05-24.html', pages, flatDirs: flat, split: true }), null);
// 案件フォルダは1件でも先にあればそろえる
assert.match(siblingStreamError({ stream: 'launch-2', relPath: 'projects/acme/2026-06-launch/b.html', pages, flatDirs: flat }), /launch/);
// もともと混ざっている置き場・共有の置き場は止めない
assert.equal(siblingStreamError({ stream: 'other', relPath: 'site/docs/c.html', pages, flatDirs: flat }), null);
// 初めての案件フォルダは止めない
assert.equal(siblingStreamError({ stream: 'new', relPath: 'projects/beta/z/a.html', pages, flatDirs: flat }), null);

// 見出しの頭が同じ新しいテーマは止める
assert.equal(labelHead('ACME商事｜導入の相談'), 'ACME商事');
assert.equal(labelHead('収穫祭 発表（6/1予定）'), '収穫祭発表');
const streams = { 'harvest-fair': { label: '収穫祭 発表（6/1予定）' }, unused: { label: 'ほか｜x' } };
assert.match(duplicateLabelError({ key: 'harvest-plan', label: '収穫祭 発表｜構成案', streams, pages }), /harvest-fair/);
assert.equal(duplicateLabelError({ key: 'harvest-plan', label: '収穫祭 発表｜構成案', streams, pages, newCase: true }), null);
assert.equal(duplicateLabelError({ key: 'harvest-fair', label: '収穫祭 発表', streams, pages }), null);
assert.equal(duplicateLabelError({ key: 'other', label: 'ほか｜y', streams, pages }), null); // ページの無いテーマとは比べない

// キーは、読めば何のテーマか分かる名前だけを通す
for (const key of ['life', 'personal-life', 'misc-2026', 'Harvest', 'a']) assert.ok(streamKeyError(key), key);
for (const key of ['harvest-fair', 'harvest-general', 'acme-app', 'tech-harvest']) assert.equal(streamKeyError(key), null, key);
// 見出しの対象が別の物に変わる言い換えだけを見つける
assert.equal(subjectChanged('暮らしの記録', '収穫祭｜当日の段取り'), true);
assert.equal(subjectChanged('収穫祭 発表（6/1予定）', '収穫祭｜当日の段取り'), false);
assert.equal(subjectChanged('', '収穫祭'), false);

// 台帳の書き換え：移すページの stream: 行と、消すテーマの定義行
const ledger = [
  'streams:',
  '  harvest-fair: { label: "収穫祭" }',
  '  harvest-plan: { label: "収穫祭｜構成" }',
  'pages:',
  '  - path: a.html',
  '    stream: harvest-plan',
  '  - path: b.html',
  '    stream: acme-requests',
  '  - path: c.html',
  '    stream: acme-requests',
  '',
].join('\n');
const out = rewriteLedger(ledger, { to: 'harvest-fair', from: ['harvest-plan'], sources: new Set(['b.html']) });
assert.doesNotMatch(out, /harvest-plan/);
assert.match(out, /path: b\.html\n {4}stream: harvest-fair/);
assert.match(out, /path: c\.html\n {4}stream: acme-requests/);

// 定義が複数行に分かれているテーマも、続きの行ごと消える（残ると前のテーマのキーが二重になり、台帳が読めなくなる）
const blockLedger = ['streams:', '  harvest-fair:', '    label: 収穫祭', '    dues: {}', '  harvest-plan:', '    label: 収穫祭の計画', '    dues:', '      2026-05-01: 締切', '  # 次の案件', '  acme: { label: "A" }', 'pages:', '  - path: a.html', '    stream: harvest-plan', ''].join('\n');
// 台帳の写しが古く、索引ではもう別のテーマにあるページは、まとめ先へ巻き込まない
const stale = 'pages:\n  - path: x.html\n    stream: old\n  - path: y.html\n    stream: old\n';
assert.equal(rewriteLedger(stale, { to: 'new', from: ['old'], sources: new Set(['x.html']), current: new Map([['y.html', 'other']]) }),
  'pages:\n  - path: x.html\n    stream: new\n  - path: y.html\n    stream: other\n');
assert.equal(rewriteLedger(blockLedger, { to: 'harvest-fair', from: ['harvest-plan'], sources: new Set() }),
  ['streams:', '  harvest-fair:', '    label: 収穫祭', '    dues: {}', '  # 次の案件', '  acme: { label: "A" }', 'pages:', '  - path: a.html', '    stream: harvest-fair', ''].join('\n'));

// 索引に定義の無いテーマは、台帳の定義を写す。どこにも名前が無ければ止める
const ledgerDef = { label: '収穫祭｜当日の準備', chip: '収穫祭', dues: {} };
assert.deepEqual(missingStreamDef({ stream: 'a', streams: { a: ledgerDef } }), {});
assert.deepEqual(missingStreamDef({ stream: 'a', streams: {}, ledgerStreams: { a: ledgerDef } }), { def: ledgerDef });
assert.match(missingStreamDef({ stream: 'a', streams: {}, ledgerStreams: {} }).error, /stream:set -- a/);
assert.match(missingStreamDef({ stream: 'a', streams: {}, ledgerStreams: { a: { label: '名前だけ' } } }).error, /名前がありません/);

console.log('✅ stream-guard: 同じ案件のテーマを散らさない関所とまとめる道具の検査が通りました');
