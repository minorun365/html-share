// tidy.mjs（共有くん整頓）の守りを確かめる。一時フォルダにインスタンスを作り、子プロセスで collect / apply を叩く。
//   - 初回は全ページを見たことにして新しいページを出さない
//   - 今日足したページの本文にある日付だけを期日に足せる（他の日付・事務の扱いはモデル側、ここでは本文に無い日付を落とす）
//   - 明示済みの正しいテーマは上書きしない／キーを変える提案は台帳へ書かない
//   - 複数行のテーマ定義も1行へ畳んで書き換え、データは想定どおりになる
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = mkdtempSync(path.join(tmpdir(), 'tidy-test-'));
writeFileSync(path.join(home, 'instance.json'), JSON.stringify({ repoBase: '.' }));
mkdirSync(path.join(home, 'p'), { recursive: true });
const page = (name, body) => writeFileSync(path.join(home, 'p', name), `<!DOCTYPE html><html><head><title>${name}</title></head><body>${body}</body></html>`);
page('a.html', 'もとからあるページ');
writeFileSync(path.join(home, 'pages.yaml'), `streams:
  event: { label: "イベント｜登壇", chip: "イベント", dues: {} }
  block:
    label: 古い見出し
    chip: 古い
    dues: {}
pages:
  - path: p/a.html
    stream: event
`);
const run = (...args) => execFileSync('node', [path.join(ENGINE, 'scripts', 'tidy.mjs'), ...args], {
  cwd: home, env: { ...process.env, MY_BRIEFS_HOME: home }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
});
const ledger = () => parse(readFileSync(path.join(home, 'pages.yaml'), 'utf8'));

// 初回：新しいページなし
run('collect', '--out', path.join(home, 'm0.json'));
assert.equal(JSON.parse(readFileSync(path.join(home, 'm0.json'), 'utf8')).newPages.length, 0);
run('seen');

// 置き場を移しただけのページ（movedFrom）は新着に数えない
const beforeMove = readFileSync(path.join(home, 'pages.yaml'), 'utf8');
mkdirSync(path.join(home, 'p', 'sub'), { recursive: true });
page('sub/a.html', 'もとからあるページ');
writeFileSync(path.join(home, 'pages.yaml'), beforeMove.replace('  - path: p/a.html\n', '  - path: p/sub/a.html\n    movedFrom: p/a.html\n'));
run('collect', '--out', path.join(home, 'moved.json'));
assert.equal(JSON.parse(readFileSync(path.join(home, 'moved.json'), 'utf8')).newPages.length, 0);
writeFileSync(path.join(home, 'pages.yaml'), beforeMove);

// ページを2つ足す（1つはテーマ未定義、1つは明示済み）
// 期限の例は、いつ走らせても先の日付になるよう20日後から作る（固定の日付だと、その日を過ぎた年に曜日が合わず失敗する）
const dueDate = new Date(Date.now() + 9 * 3600e3 + 20 * 86400e3);
const dueDay = dueDate.toISOString().slice(0, 10);
const dueText = `${dueDate.getUTCMonth() + 1}/${dueDate.getUTCDate()}（${'日月火水木金土'[dueDate.getUTCDay()]}）`;
page('b.html', `本番は ${dueText} です。打ち合わせは 12/10（木）。`);
page('c.html', 'メモ');
writeFileSync(path.join(home, 'pages.yaml'), readFileSync(path.join(home, 'pages.yaml'), 'utf8')
  + '  - path: p/b.html\n    stream: nowhere\n  - path: p/c.html\n    stream: event\n');
run('collect', '--out', path.join(home, 'm1.json'));
const m1 = JSON.parse(readFileSync(path.join(home, 'm1.json'), 'utf8'));
assert.equal(m1.newPages.length, 2);

writeFileSync(path.join(home, 'd1.json'), JSON.stringify({
  assign: [
    { path: 'p/b.html', stream: 'event', reason: '登壇の話' },
    { path: 'p/c.html', stream: 'block', reason: '明示済みは上書きしない' },
  ],
  relabel: [{ key: 'block', label: '新しい見出し｜中身', chip: '新しい' }, { key: 'event', label: 'x', chip: 'とても長すぎるチップの名前です' }],
  dues: [{ key: 'event', date: dueDay, what: '本番' }, { key: 'event', date: '2099-01-01', what: '本文に無い' }],
  proposals: [{ kind: 'merge', keys: ['event', 'block'], summary: 'まとめる案' }],
}));
const r = JSON.parse(run('apply', path.join(home, 'm1.json'), path.join(home, 'd1.json')));
assert.deepEqual(r.applied.map((a) => a.type).sort(), ['assign', 'dues', 'relabel']);
assert.equal(r.rejected.length, 3);
const after = ledger();
assert.equal(after.pages.find((p) => p.path === 'p/b.html').stream, 'event');
assert.equal(after.pages.find((p) => p.path === 'p/c.html').stream, 'event');
assert.deepEqual(after.streams.block, { label: '新しい見出し｜中身', chip: '新しい', dues: {} });
assert.equal(Object.keys(after.streams.event.dues).map(String)[0], dueDay);
assert.ok(after.streams.event && after.streams.block, 'キーは消えない');
run('render');
assert.match(readFileSync(path.join(home, 'tidy', 'tidy-latest.html'), 'utf8'), /まとめる案/);

// 索引が正本のインスタンス（pageIndex: live）：台帳を読まず、索引の項目を読み書きする
{
  const live = mkdtempSync(path.join(tmpdir(), 'tidy-live-'));
  writeFileSync(path.join(live, 'instance.json'), JSON.stringify({ repoBase: '.', pageIndex: 'live' }));
  mkdirSync(path.join(live, 'p'), { recursive: true });
  const lpage = (name, body) => writeFileSync(path.join(live, 'p', name), `<!DOCTYPE html><html><head><title>${name}</title></head><body>${body}</body></html>`);
  lpage('a.html', 'もとからあるページ');
  const storeFile = path.join(live, 'index.json');
  const items = {
    'STREAM#event': { pk: 'STREAM#event', kind: 'stream', key: 'event', order: 0, def: { label: 'イベント｜登壇', chip: 'イベント', dues: {} } },
    'STREAM#block': { pk: 'STREAM#block', kind: 'stream', key: 'block', order: 1, def: { label: '古い見出し', chip: '古い', dues: {} } },
    'PAGE#a': { pk: 'PAGE#a', kind: 'page', slug: 'a', source: 'p/a.html', title: 'a', date: '2026-01-01T00:00:00Z', stream: 'event' },
  };
  writeFileSync(storeFile, JSON.stringify(items));
  const lrun = (...args) => execFileSync('node', [path.join(ENGINE, 'scripts', 'tidy.mjs'), ...args], {
    cwd: live, env: { ...process.env, MY_BRIEFS_HOME: live, MY_BRIEFS_INDEX_STORE: storeFile }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  lrun('collect', '--out', path.join(live, 'm0.json'));
  lrun('seen');
  lpage('b.html', `本番は ${dueText} です。`);
  const added = JSON.parse(readFileSync(storeFile, 'utf8'));
  added['PAGE#b'] = { pk: 'PAGE#b', kind: 'page', slug: 'b', source: 'p/b.html', title: 'b', date: '2026-02-01T00:00:00Z', stream: 'nowhere' };
  writeFileSync(storeFile, JSON.stringify(added));
  lrun('collect', '--out', path.join(live, 'm1.json'));
  const lm = JSON.parse(readFileSync(path.join(live, 'm1.json'), 'utf8'));
  assert.deepEqual(lm.newPages.map((p) => p.path), ['p/b.html'], '索引の項目から新しいページを拾う');
  writeFileSync(path.join(live, 'd1.json'), JSON.stringify({
    assign: [{ path: 'p/b.html', stream: 'event' }, { path: 'p/a.html', stream: 'block' }],
    relabel: [{ key: 'block', label: '新しい見出し｜中身', chip: '新しい' }],
    dues: [{ key: 'event', date: dueDay, what: '本番' }],
  }));
  const lr = JSON.parse(lrun('apply', path.join(live, 'm1.json'), path.join(live, 'd1.json')));
  assert.deepEqual(lr.applied.map((a) => a.type).sort(), ['assign', 'dues', 'relabel']);
  const out = JSON.parse(readFileSync(storeFile, 'utf8'));
  assert.equal(out['PAGE#b'].stream, 'event', 'ページのテーマを索引へ書く');
  assert.equal(out['PAGE#a'].stream, 'event', '材料に無いページは書かない');
  assert.equal(out['STREAM#block'].def.label, '新しい見出し｜中身');
  assert.equal(out['STREAM#block'].order, 1, 'テーマの並びを保つ');
  assert.equal(Object.keys(out['STREAM#event'].def.dues)[0], dueDay);
  assert.ok(!('_item' in out['PAGE#b']), '書き戻し用の印を索引へ残さない');
  assert.ok(!readFileSync(path.join(live, 'tidy', 'runs', `${lm.today}.json`), 'utf8').includes('"writes"'));
}
console.log('test-tidy: OK');
