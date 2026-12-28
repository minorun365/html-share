// スター・押しピンの付け替え（star-follow.mjs）と、スター付きのテーマを消させない関所（stream-merge.mjs）を確かめる。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { planFollow, snapshotOf } from './star-follow.mjs';

const now = Date.parse('2026-06-30T00:00:00Z');
const page = (slug, stream, date = '2026-06-25', extra = {}) => ({ pk: `PAGE#${slug}`, kind: 'page', slug, source: `p/${slug}.html`, stream, date, title: slug, ...extra });
const plan = (before, after, stars, more = {}) => planFollow({ prefs: { starredSources: stars.map((k) => `@stream:${k}`), shelfAdded: stars }, snapshot: snapshotOf(before), items: after, now, ...more });
const keys = (p) => p.starredSources.map((v) => v.replace('@stream:', ''));

// まとめた：行き先へ移り、行き先を覚える
let p = plan([page('a', 'old'), page('b', 'big')], [page('a', 'big'), page('b', 'big')], ['old']);
assert.deepEqual(keys(p), ['big']); assert.deepEqual(p.shelfAdded, ['big']); assert.equal(p.redirects.old, 'big');
// 割った：動いている新しい側へ移り、止まった元の側からは外れる
p = plan([page('a', 'case'), page('b', 'case', '2026-01-01')], [page('a', 'case-new'), page('b', 'case', '2026-01-01')], ['case']);
assert.deepEqual(keys(p), ['case-new']);
// 割った：両方動いていれば両方に付く
p = plan([page('a', 'case'), page('b', 'case')], [page('a', 'case-new'), page('b', 'case')], ['case']);
assert.deepEqual(keys(p), ['case', 'case-new']);
// 割った：終わった件を新しいキーへ出しただけなら、元の側に残る
p = plan([page('a', 'case', '2026-01-01'), page('b', 'case')], [page('a', 'case-old', '2026-01-01'), page('b', 'case')], ['case']);
assert.deepEqual(keys(p), ['case']);
// 1ページを既にある別のテーマへ直しただけなら、スターは増えない
p = plan([page('a', 'case'), page('b', 'case'), page('c', 'tech')], [page('a', 'tech'), page('b', 'case'), page('c', 'tech')], ['case']);
assert.deepEqual(p.changes, []);
// 最近開いた側も「動いている」に数える
p = plan([page('a', 'case', '2026-01-01'), page('b', 'case')], [page('a', 'case-x', '2026-01-01'), page('b', 'case')], ['case'], { lastOpened: { a: '2026-06-29T00:00:00Z' } });
assert.deepEqual(keys(p), ['case', 'case-x']);
// 古い画面が書き戻したスターは、覚えた行き先（2段でも）へ直る。輪になっていても止まる
const cur = [page('a', 'big')];
p = plan(cur, cur, ['old'], { redirects: { old: 'mid', mid: 'big' } });
assert.deepEqual(keys(p), ['big']);
p = plan(cur, cur, ['x'], { redirects: { x: 'y', y: 'x' } });
assert.deepEqual(keys(p), ['x']); assert.deepEqual(p.lost, ['@stream:x']);
// 原稿を移したページのスター
p = planFollow({ prefs: { starredSources: ['old/a.html'] }, snapshot: null, now, items: [page('a', 't', '2026-06-25', { movedFrom: 'old/a.html' })] });
assert.deepEqual(p.starredSources, ['p/a.html']);

// stream-merge：スター付きのテーマを消す側に入れると止まり、--starred-ok でまとめるとスターが移る
const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'star-follow-'));
const file = (name) => path.join(home, name);
writeFileSync(file('instance.json'), JSON.stringify({ repoBase: '.', pageIndex: 'live' }));
const def = (key) => ({ pk: `STREAM#${key}`, kind: 'stream', key, order: 0, def: { label: key, chip: key, dues: {} } });
const items = [page('a', 'old'), page('b', 'big'), def('old'), def('big')];
writeFileSync(file('index.json'), JSON.stringify(Object.fromEntries(items.map((i) => [i.pk, i]))));
writeFileSync(file('prefs.json'), JSON.stringify({ starredSources: ['@stream:old'], shelfAdded: [] }));
const merge = (...args) => spawnSync('node', [path.join(ENGINE, 'scripts', 'stream-merge.mjs'), ...args], {
  cwd: home, encoding: 'utf8', env: { ...process.env, MY_BRIEFS_HOME: home, MY_BRIEFS_INDEX_STORE: file('index.json'), MY_BRIEFS_PREFERENCES_FILE: file('prefs.json') },
});
const index = () => JSON.parse(readFileSync(file('index.json'), 'utf8'));
mkdirSync(file('tidy'));
writeFileSync(file('tidy/stream-snapshot.json'), JSON.stringify({ streams: ['old', 'was'], pages: { a: 'old', b: 'was' } }));
let r = merge('big', 'old');
assert.notEqual(r.status, 0); assert.match(r.stderr, /スターの付いたテーマ/); assert.equal(index()['PAGE#a'].stream, 'old');
r = merge('big', 'old', '--starred-ok');
assert.equal(r.status, 0, r.stderr); assert.equal(index()['PAGE#a'].stream, 'big');
assert.deepEqual(JSON.parse(readFileSync(file('prefs.json'), 'utf8')).starredSources, ['@stream:big']);
// 写しは、この道具が移したページだけ進む（別の道具で移した b は、夜の回が比べられるように残す）
assert.deepEqual(JSON.parse(readFileSync(file('tidy/stream-snapshot.json'), 'utf8')).pages, { a: 'big', b: 'was' });

// stream-rename：見出し・並び順・ページ・スターを新しいキーへ引き継ぎ、古いキーは消える
const run = (script, ...args) => spawnSync('node', [path.join(ENGINE, 'scripts', script), ...args], {
  cwd: home, encoding: 'utf8', env: { ...process.env, MY_BRIEFS_HOME: home, MY_BRIEFS_INDEX_STORE: file('index.json'), MY_BRIEFS_PREFERENCES_FILE: file('prefs.json') },
});
writeFileSync(file('pages.yaml'), 'streams:\n  big: { label: "big" }\npages:\n  - path: p/a.html\n    stream: big\n');
r = run('stream-rename.mjs', 'big', 'personal-life');
assert.notEqual(r.status, 0); assert.match(r.stderr, /総称だけ/); assert.equal(index()['PAGE#a'].stream, 'big');
r = run('stream-rename.mjs', 'big', 'harvest-fair', '--label', '収穫祭｜準備');
assert.equal(r.status, 0, r.stderr);
assert.equal(index()['PAGE#a'].stream, 'harvest-fair');
assert.equal(index()['STREAM#big'], undefined);
assert.deepEqual(index()['STREAM#harvest-fair'].def, { label: '収穫祭｜準備', chip: 'big', dues: {} });
assert.deepEqual(JSON.parse(readFileSync(file('prefs.json'), 'utf8')).starredSources, ['@stream:harvest-fair']);
assert.equal(JSON.parse(readFileSync(file('tidy/lessons.json'), 'utf8')).merged.big.to, 'harvest-fair');
assert.match(readFileSync(file('pages.yaml'), 'utf8'), /^ {2}harvest-fair: [^]*stream: harvest-fair$/m);

// stream-set：総称だけの新しいキーと、対象が別の物に変わる見出しを止める
r = run('stream-set.mjs', 'misc', '--label', 'いろいろ', '--chip', 'いろいろ', '--no-dues');
assert.notEqual(r.status, 0); assert.match(r.stderr, /総称だけ/);
r = run('stream-set.mjs', 'harvest-fair', '--label', '釣り｜磯');
assert.notEqual(r.status, 0); assert.match(r.stderr, /stream:rename/);
assert.equal(run('stream-set.mjs', 'harvest-fair', '--label', '釣り｜磯', '--same-subject').status, 0);
assert.equal(run('stream-set.mjs', 'harvest-fair', '--chip', '磯').status, 0);
console.log('✅ スター・押しピンの付け替え');
