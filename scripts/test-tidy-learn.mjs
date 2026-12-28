// 付け直しから学ぶ部品（tidy-learn.mjs）と、夜間整頓が学び・新しいテーマを作る流れの検査
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyLessons, emptyLessons, learn, lessonsFor, mergedInto, weeklyAccuracy } from './tidy-learn.mjs';

// 移されたページは moves、テーマごと無くなった分は merged に入る
const pages = [
  { path: 'c/acme/a.html', title: 'ACME 見積り', stream: 'acme' },
  { path: 'c/acme/b.html', title: 'ACME 日程', stream: 'acme' },
  { path: 'c/other/x.html', title: 'ほか', stream: 'misc' },
  { path: 'new/z.html', movedFrom: 'old/z.html', title: 'z', stream: 'tools' },
];
const previous = new Map([['c/acme/a.html', 'misc'], ['c/acme/b.html', 'misc'], ['c/other/x.html', 'misc'], ['old/z.html', 'tool-old']]);
const first = learn(emptyLessons(), { previous, pages, date: '2026-12-01' });
assert.equal(first.added, 3);
assert.deepEqual(first.lessons.moves['c/acme/a.html'], { title: 'ACME 見積り', from: 'misc', to: 'acme', date: '2026-12-01' });
assert.equal(first.lessons.merged['tool-old'].to, 'tools', '原稿を移したページも前のパスでたどる');
assert.equal(learn(first.lessons, { previous, pages, date: '2026-12-02' }).added, 0, '同じ直しは二度数えない');
assert.equal(learn(emptyLessons(), { previous, pages, date: '2026-12-01', defined: ['tool-old'] }).lessons.moves['new/z.html'].from, 'tool-old', '定義の残るテーマは無くなった扱いにしない');
const { lessons } = first;

assert.equal(lessonsFor({ path: 'c/acme/c.html', title: '別の話' }, lessons)[0].to, 'acme');
assert.equal(lessonsFor({ path: 'q/none/c.html', title: '無関係' }, lessons).length, 0);
assert.equal(mergedInto('tool-old', { moves: {}, merged: { 'tool-old': { to: 'b' }, b: { to: 'tool-old' } } }, () => false), null, '輪になっていても止まる');

// 載せるとき
const streams = { misc: {}, acme: {}, tools: {} };
const index = pages.map((p) => ({ source: p.path, stream: p.stream }));
const put = (o) => applyLessons({ lessons, streams, pages: index, ...o });
assert.equal(put({ stream: 'tool-old', relPath: 'n/a.html' }).stream, 'tools');
assert.match(put({ stream: 'misc', relPath: 'c/acme/c.html' }).error, /--stream acme/);
assert.equal(put({ stream: 'misc', relPath: 'c/acme/c.html', split: true }).error, undefined);
assert.equal(put({ stream: 'misc', relPath: 'c/zzz/c.html' }).error, undefined);
assert.equal(put({ stream: 'misc', relPath: 'c/acme/a.html', previousStream: 'acme' }).stream, 'acme', '原稿に残った古いテーマで直しを戻さない');
assert.equal(put({ stream: 'misc', relPath: 'c/acme/a.html', previousStream: 'acme', explicit: true }).stream, 'misc', '引数で指定したら従う');
assert.equal(put({ stream: 'brand-new', relPath: 'n/a.html' }).stream, 'brand-new');

// 週ごとの割合：7日たつまでは動き、たったら固定する
const runs = [{ date: '2026-12-02', applied: [{ type: 'assign', path: 'c/acme/a.html', stream: 'misc' }, { type: 'assign', path: 'c/other/x.html', stream: 'misc' }, { type: 'assign', path: 'gone.html', stream: 'misc' }] }];
const open = weeklyAccuracy({ runs, pages, today: '2026-12-13' });
assert.deepEqual(open, { '2026-11-30': { n: 2, moved: 1, merged: 0 } });
const fixed = weeklyAccuracy({ runs, pages, today: '2026-12-14' });
assert.equal(fixed['2026-11-30'].fixedOn, '2026-12-14');
assert.deepEqual(weeklyAccuracy({ runs, pages: [], today: '2027-01-01', frozen: fixed }), fixed);

// 通しの流れ（索引が正本）
const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'tidy-learn-'));
writeFileSync(path.join(home, 'instance.json'), JSON.stringify({ repoBase: '.', pageIndex: 'live', hubStreams: { hub: '横断' } }));
const storeFile = path.join(home, 'index.json');
const html = (rel) => { mkdirSync(path.join(home, path.dirname(rel)), { recursive: true }); writeFileSync(path.join(home, rel), `<html><head><title>${rel}</title></head><body>本文</body></html>`); };
const read = (f) => JSON.parse(readFileSync(path.join(home, f), 'utf8'));
const db = Object.fromEntries(['misc', 'acme', 'hub'].map((key, order) => [`STREAM#${key}`, { pk: `STREAM#${key}`, kind: 'stream', key, order, def: { label: `${key}社｜件`, chip: key, dues: {} } }]));
const addPage = (slug, source, stream) => { html(source); db[`PAGE#${slug}`] = { pk: `PAGE#${slug}`, kind: 'page', slug, source, title: slug, date: '2026-01-01T00:00:00Z', stream }; };
const save = () => writeFileSync(storeFile, JSON.stringify(db));
const run = (...args) => execFileSync('node', [path.join(ENGINE, 'scripts', 'tidy.mjs'), ...args], { cwd: home, env: { ...process.env, MY_BRIEFS_HOME: home, MY_BRIEFS_INDEX_STORE: storeFile }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
addPage('a', 'c/acme/a.html', 'misc'); addPage('m', 'c/m/m.html', 'misc'); save();
run('collect', '--out', path.join(home, 'm0.json')); run('seen');
db['PAGE#a'].stream = 'acme';
addPage('b', 'c/acme/b.html', 'nowhere'); addPage('n', 'c/beta/n.html', 'beta-x'); addPage('h', 'c/hh/h.html', 'zzz'); save();
run('collect', '--out', path.join(home, 'm1.json'));
const m = read('m1.json');
const b = m.newPages.find((p) => p.path === 'c/acme/b.html');
assert.deepEqual(b.siblings, { acme: 1 });
assert.equal(b.lessons[0].to, 'acme', '昼に直した分が、その晩の材料に先例として入る');
assert.equal(m.themes.find((t) => t.key === 'hub').hub, true);
writeFileSync(path.join(home, 'd1.json'), JSON.stringify({
  assign: [{ path: 'c/acme/b.html', stream: 'acme' }, { path: 'c/hh/h.html', stream: 'hub' }],
  newThemes: [
    { key: 'beta-x', label: 'ベータ社｜相談', chip: 'ベータ', paths: ['c/beta/n.html'] },
    { key: 'acme-2', label: '別名｜件', chip: '別名', paths: ['c/acme/b.html'] },
    { key: 'acme-3', label: 'acme社｜日程', chip: '日程', paths: ['c/hh/h.html'] },
    { key: 'Bad Key', label: 'x', chip: 'x', paths: ['c/hh/h.html'] },
    { key: 'seen-page', label: 'y｜y', chip: 'y', paths: ['c/m/m.html'] },
  ],
}));
const r = JSON.parse(run('apply', path.join(home, 'm1.json'), path.join(home, 'd1.json')));
assert.deepEqual(r.applied.map((a) => a.type), ['new-theme', 'assign', 'assign'].sort((x, y) => (x === 'new-theme' ? -1 : 1)));
assert.equal(r.rejected.length, 5);
const after = JSON.parse(readFileSync(storeFile, 'utf8'));
assert.deepEqual(after['STREAM#beta-x'], { pk: 'STREAM#beta-x', kind: 'stream', key: 'beta-x', order: 3, def: { label: 'ベータ社｜相談', chip: 'ベータ', dues: {} } });
assert.equal(after['PAGE#n'].stream, 'beta-x');
assert.equal(after['PAGE#b'].stream, 'acme');
assert.equal(after['PAGE#h'].stream, 'zzz');
run('seen');
run('collect', '--out', path.join(home, 'm2.json'));
const m2 = read('m2.json');
assert.deepEqual(m2.newPages.map((p) => p.path), ['c/hh/h.html'], '決まらなかったページは次の晩も材料に入る');
assert.equal(Object.keys(read('tidy/lessons.json').moves).length, 1, '自動で付けた分は直しに数えない');
run('render');
assert.match(readFileSync(path.join(home, 'tidy', 'tidy-latest.html'), 'utf8'), /新しいテーマ「ベータ社｜相談」/);
console.log('test-tidy-learn: OK');
