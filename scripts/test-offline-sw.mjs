// オフライン閲覧（shell/sw.js）の検査。
// ① 配線：登録が両方の入口にあり、配信物に含まれ、no-store で配られること
// ② 挙動：Service Worker の環境を偽装して fetch ハンドラーを実際に動かす
//    ・200 は保存して返す ・ログインへの 302（redirected）は保存しない
//    ・オフラインで保存分を返す ・未保存の画面遷移は /offline.html
//    ・/api/ と別オリジンは仲介しない
// ③ 自動保存：manifest.json を取ったときに
//    ・スター付き（ページのスター・グループ見出しのスター）＋直近7日のページ（と同梱の画像・スクリプト）を先読みして保存する
//    ・削除済み・7日超でスター無し・一覧から消えたページの写しを捨てる
//    ・版（date）が同じページは取り直さない。版が変わったら取り直す
//    ・preferences が取れない（未ログイン等）ときは何も捨てない
//    ・スター保存（PUT /api/preferences）の後にも同期する
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');
const swSource = read('shell/sw.js');
const indexHtml = read('shell/index.html');
const shellSource = read('shell/mobile-page-shell.js');
const buildSource = read('scripts/build.mjs');
const syncSource = read('scripts/publish-sync.sh');

// ── ① 配線 ────────────────────────────────────────────────────────────────
assert.match(indexHtml, /serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/, 'トップが sw.js を登録する');
assert.match(shellSource, /serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/, '個別ページが sw.js を登録する');
// 早期 return（iframe 判定）より前に登録しないと、PCの iframe 経由では立たない
assert(
  shellSource.indexOf("serviceWorker.register('/sw.js'") < shellSource.indexOf('window.self !== window.top'),
  '個別ページの登録は iframe 判定の早期 return より前に置く',
);
assert.match(buildSource, /writeOutput\(path\.join\(SITE, 'sw\.js'\), swSource\(\)\);/, 'sw.js を配信対象へ含める');
// 2026-11-15 からサイトのテーマを差し込むため、コピーではなく readShell 経由で書き出す
assert.match(buildSource, /path\.join\(SITE, 'offline\.html'\), readShell\('offline\.html'\)/, 'offline.html を配信対象へ含める');
assert.match(syncSource, /NOSTORE_JS=\([^)]*\bsw\.js\b/, 'sw.js は登録URLが固定名なので no-store で毎回貼り直す');
assert.match(swSource, /const CACHE_NAME = 'mybriefs-offline-v1'/, 'キャッシュ名を固定し、更新で保存済みページを消さない');
assert.doesNotMatch(swSource, /caches\.delete\(CACHE_NAME\)/, '現行キャッシュを丸ごと消す処理を入れない');
assert.match(swSource, /const KEEP_DAYS = 7;/, '自動保存の期間は7日');
{
  const activateBlock = swSource.slice(swSource.indexOf("addEventListener('activate'"), swSource.indexOf("/** 保存キー"));
  assert(activateBlock.includes('runSync()'), '新しい SW が立ったら自動保存の同期を始める');
  assert(activateBlock.indexOf('runSync()') > activateBlock.indexOf('})());'), 'activate の waitUntil に同期を載せない（有効化が終わるまで fetch が止まる）');
}

// ── 偽の Service Worker 環境 ──────────────────────────────────────────────
const ORIGIN = 'https://html.example.com';

class FakeResponse {
  constructor(body, { status = 200, type = 'basic', redirected = false } = {}) {
    this.body = body; this.status = status; this.type = type; this.redirected = redirected;
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() { return new FakeResponse(this.body, this); }
  async json() { return JSON.parse(this.body); }
  async text() { return this.body; }
}
class FakeRequest {
  constructor(url, { method = 'GET', mode = 'no-cors' } = {}) { this.url = new URL(url, ORIGIN).href; this.method = method; this.mode = mode; }
}
class FakeCache {
  constructor() { this.store = new Map(); }
  key(input) { return typeof input === 'string' ? new URL(input, ORIGIN).href : input.url; }
  async put(input, response) { this.store.set(this.key(input), response); }
  async match(input) { return this.store.get(this.key(input)); }
  async delete(input) { return this.store.delete(this.key(input)); }
  async keys() { return [...this.store.keys()].map((url) => new FakeRequest(url)); }
  async add(request) { const r = await self.fetch(request); if (r.ok) await this.put(request, r); }
  has(url) { return this.store.has(new URL(url, ORIGIN).href); }
  pageKeys() { return [...this.store.keys()].filter((url) => new URL(url).pathname.startsWith('/pages/')).sort(); }
}
const cache = new FakeCache();
// 個人の一覧のページを入れる保管庫（sw.js の ME_CACHE_NAME）
const meCache = new FakeCache();
const cachesByName = { 'mybriefs-offline-v1': cache, 'mybriefs-offline-me-v1': meCache };
const listeners = {};
const urlOf = (input) => (typeof input === 'string' ? new URL(input, ORIGIN).href : input.url);
const fetchLog = [];
let network = null; // (urlHref, request|string) => FakeResponse | throws
const self = {
  location: new URL('/sw.js', ORIGIN),
  addEventListener: (type, fn) => { listeners[type] = fn; },
  skipWaiting: () => {},
  clients: { claim: async () => {} },
  fetch: async (input) => { const href = urlOf(input); fetchLog.push(new URL(href).pathname + new URL(href).search); return network(href, input); },
};
const sandbox = {
  self, URL, Request: FakeRequest, Response: FakeResponse, setTimeout, console,
  caches: {
    open: async (name) => cachesByName[name] ?? cache,
    keys: async () => Object.keys(cachesByName),
    delete: async () => true,
    // 本物の caches.match と同じく、全部の保管庫から探す
    match: async (input) => (await cache.match(input)) ?? (await meCache.match(input)),
  },
  fetch: (input) => self.fetch(input),
};
runInNewContext(swSource, sandbox);

async function dispatchFetch(url, { mode = 'no-cors', method = 'GET' } = {}) {
  const request = new FakeRequest(new URL(url, ORIGIN).href, { mode, method });
  let responded = null; const waits = [];
  const event = {
    request,
    respondWith: (p) => { responded = p; },
    waitUntil: (p) => { waits.push(p); },
  };
  listeners.fetch(event);
  const response = responded ? await responded : undefined;
  // 同期は waitUntil の中でさらに waitUntil を積むことがあるので、増えなくなるまで待つ
  let settled = 0;
  while (settled < waits.length) { const batch = waits.slice(settled); settled = waits.length; await Promise.all(batch); }
  return { response, handled: responded !== null };
}

// ── ② 閲覧の挙動 ───────────────────────────────────────────────────────────

// install：offline.html を先に保存する
network = () => new FakeResponse('<h1>オフラインです</h1>');
{
  const waits = [];
  listeners.install({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  assert(cache.has('/offline.html'), 'install で offline.html を保存する');
}

// オンライン：200 は返しつつ保存する
network = () => new FakeResponse('<html>page A</html>');
{
  const { response } = await dispatchFetch('/pages/a/index.html', { mode: 'navigate' });
  assert.equal(response.body, '<html>page A</html>');
  assert((await cache.match('/pages/a/index.html')).body === '<html>page A</html>', '200 の応答を保存する');
}

// トップは ?k=… を落として同じキーへ保存する
network = () => new FakeResponse('<html>top</html>');
await dispatchFetch('/index.html?k=secret', { mode: 'navigate' });
assert(cache.has('/index.html'), 'トップは検索文字列を落として保存する');
await dispatchFetch('/', { mode: 'navigate' });
assert.equal(cache.store.size, 3, '/ と /index.html は同じキーに寄せる（offline・a・index の3件）');

// ログインへのリダイレクト（redirected）や 403 は保存しない
network = () => new FakeResponse('<html>login</html>', { redirected: true });
await dispatchFetch('/pages/b/index.html', { mode: 'navigate' });
assert.equal(await cache.match('/pages/b/index.html'), undefined, 'リダイレクト後の応答（ログイン画面）は保存しない');
network = () => new FakeResponse('403', { status: 403 });
await dispatchFetch('/pages/b/index.html', { mode: 'navigate' });
assert.equal(await cache.match('/pages/b/index.html'), undefined, '403 は保存しない');
network = () => new FakeResponse('', { status: 0, type: 'opaqueredirect' });
await dispatchFetch('/pages/b/index.html', { mode: 'navigate' });
assert.equal(await cache.match('/pages/b/index.html'), undefined, 'opaqueredirect（302をブラウザに追わせる応答）は保存しない');

// 仲介しないもの
for (const url of ['/api/preferences', '/auth/login', '/s/p/x/index.html', '/shared/x/index.html', '/public/x/index.html', '/whoami', '/sw.js', 'https://example.com/img.png']) {
  const { handled } = await dispatchFetch(url);
  assert.equal(handled, false, `${url} は仲介しない`);
}
assert.equal((await dispatchFetch('/pages/a/index.html', { method: 'POST' })).handled, false, 'GET 以外は仲介しない');

// オフライン：保存分を返す。未保存の画面遷移は offline.html。画像など遷移以外は失敗のまま
network = () => { throw new TypeError('Failed to fetch'); };
assert.equal((await dispatchFetch('/pages/a/index.html', { mode: 'navigate' })).response.body, '<html>page A</html>', 'オフラインで保存分を返す');
assert.equal((await dispatchFetch('/index.html?k=other', { mode: 'navigate' })).response.body, '<html>top</html>', 'トップは k が違っても保存分を返す');
assert.equal((await dispatchFetch('/pages/zzz/index.html', { mode: 'navigate' })).response.body, '<h1>オフラインです</h1>', '未保存のページは offline.html');
await assert.rejects(dispatchFetch('/pages/zzz/photo.png'), /Failed to fetch/, '画像など画面遷移以外は失敗をそのまま返す');

// ── ③ 自動保存（スター付き＋直近7日） ─────────────────────────────────────
const DAY = 24 * 60 * 60 * 1000;
const iso = (daysAgo) => new Date(Date.now() - daysAgo * DAY).toISOString();
const PAGES = {
  star:   { slug: 'star',   source: 'work/x/star.html',   date: iso(30) }, // 古いがスター付き
  recent: { slug: 'recent', source: 'work/x/recent.html', date: iso(2) },  // 直近7日
  old:    { slug: 'old',    source: 'work/x/old.html',    date: iso(10) }, // 7日超・スター無し
  hidden: { slug: 'hidden', source: 'work/x/hidden.html', date: iso(1) }, // 直近だが削除済み
  grouped: { slug: 'grouped', source: 'work/x/grouped.html', date: iso(20), stream: 'book' }, // 古いが、グループ見出しにスター
};
let manifest = { pages: Object.values(PAGES) };
let preferences = { exists: true, starredSources: [PAGES.star.source, '@stream:book'], hiddenSources: [PAGES.hidden.source], readMarks: {} };
const RECENT_HTML = '<html><body>'
  + '<img src="img.png"><script src="/mobile-status.js"></script><script src="/mobile-page-shell.js"></script>'
  + '<a href="https://example.com/x">外</a><a href="../../other.html">外へ出る</a><a href="#top">上へ</a>'
  + '<pre>&lt;img src="code-sample.png"&gt;</pre>'
  + '</body></html>';
function router(href) {
  const u = new URL(href);
  if (u.pathname === '/list.json') return new FakeResponse(JSON.stringify(manifest));
  if (u.pathname === '/api/preferences') return preferences ? new FakeResponse(JSON.stringify(preferences)) : new FakeResponse('{"error":"ログインが必要です"}', { status: 401 });
  const page = u.pathname.match(/^\/pages\/([^/]+)\/(.*)$/);
  if (page) {
    if (!(page[1] in PAGES)) return new FakeResponse('404', { status: 404 });
    if (page[2] === 'index.html') return new FakeResponse(page[1] === 'recent' ? RECENT_HTML : `<html>${page[1]}</html>`);
    return new FakeResponse(`asset ${page[2]}`);
  }
  return new FakeResponse(`shell ${u.pathname}`);
}
network = router;

// 前回までに開いて残っている写し（一覧から消えたページ・7日超のページ）
await cache.put('/pages/gone/index.html', new FakeResponse('gone'));
await cache.put('/pages/gone/img.png', new FakeResponse('img'));
await cache.put('/pages/old/index.html', new FakeResponse('old'));
cache.store.delete(new URL('/pages/a/index.html', ORIGIN).href);

fetchLog.length = 0;
await dispatchFetch('/list.json');
assert.deepEqual(cache.pageKeys(), [
  `${ORIGIN}/pages/grouped/index.html`,
  `${ORIGIN}/pages/recent/img.png`,
  `${ORIGIN}/pages/recent/index.html`,
  `${ORIGIN}/pages/star/index.html`,
], 'スター付き（ページ・グループ見出しとも）と直近7日のページ（同梱の画像込み。共通スクリプトはルート直下の1本を SHELL_URLS 側で保存する）を保存し、7日超・削除済み・一覧から消えたものは捨てる');
assert(fetchLog.indexOf('/pages/grouped/index.html') < fetchLog.indexOf('/pages/recent/index.html'), 'グループ見出しのスターで入ったページも、スター付きとして先に取る');
assert(!fetchLog.includes('/pages/recent/code-sample.png'), '本文のコード例に見える参照は取りに行かない');
assert(!fetchLog.includes('/pages/hidden/index.html'), '削除済みのページは取りに行かない');
assert(!fetchLog.includes('/pages/old/index.html'), '7日超でスターの無いページは取りに行かない');
assert(fetchLog.indexOf('/pages/star/index.html') < fetchLog.indexOf('/pages/recent/index.html'), 'スター付きを先に取る');
for (const url of ['/index.html', '/offline.html', '/page-list.js', '/mobile-page-shell.js', '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js']) {
  assert(cache.has(url), `${url} は開かなくても保存する（オフラインで起動するため）`);
}
{
  const state = JSON.parse((await cache.match('/__offline-state__.json')).body);
  assert.deepEqual(state, { star: PAGES.star.date, grouped: PAGES.grouped.date, recent: PAGES.recent.date }, '保存済みの版を slug ごとに持つ');
}

// 版が同じなら取り直さない。版が変わったら取り直す
fetchLog.length = 0;
await dispatchFetch('/list.json');
assert(!fetchLog.some((p) => p.startsWith('/pages/')), '版が変わっていないページは取り直さない');
PAGES.recent.date = iso(0);
manifest = { pages: Object.values(PAGES) };
fetchLog.length = 0;
await dispatchFetch('/list.json');
assert(fetchLog.includes('/pages/recent/index.html') && fetchLog.includes('/pages/recent/img.png'), '版が変わったページは同梱物ごと取り直す');
assert(!fetchLog.includes('/pages/star/index.html'), '変わっていないスター付きページは取り直さない');

// preferences が取れないとき（未ログイン等）は何も捨てない
preferences = null;
PAGES.star.date = iso(40);
manifest = { pages: [PAGES.recent] };
await dispatchFetch('/list.json');
assert(cache.has('/pages/star/index.html'), 'スターの状態が分からないときは、スター付きかもしれない写しを捨てない');
preferences = { exists: true, starredSources: [PAGES.star.source, '@stream:book'], hiddenSources: [], readMarks: {} };
manifest = { pages: Object.values(PAGES) };

// スターを外して保存（PUT /api/preferences）すると、少し待ってから同期して写しを捨てる
preferences = { exists: true, starredSources: [], hiddenSources: [], readMarks: {} };
{
  const { handled } = await dispatchFetch('/api/preferences', { method: 'PUT' });
  assert.equal(handled, false, 'PUT はブラウザにそのまま任せる（respondWith しない）');
  assert(!cache.has('/pages/star/index.html'), 'スターを外したページの写しは捨てる');
  assert(!cache.has('/pages/grouped/index.html'), 'グループ見出しのスターを外すと、そのグループの古いページの写しも捨てる');
  assert(cache.has('/pages/recent/index.html'), '直近7日のページは残す');
}

// 保存中に別の同期が来ても二重には走らない（重なった分は1周にまとめる）
{
  fetchLog.length = 0;
  PAGES.recent.date = iso(0.5);
  manifest = { pages: Object.values(PAGES) };
  await Promise.all([dispatchFetch('/list.json'), dispatchFetch('/list.json'), dispatchFetch('/list.json')]);
  const times = fetchLog.filter((p) => p === '/pages/recent/index.html').length;
  assert(times <= 2, `同時に3回一覧を取っても、ページの取り直しは高々2回（${times}回）`);
}

// ── ④ 個人の一覧（2026-10-24 追加） ─────────────────────────────────────
// URL は仕事と同じ /pages/<slug>/。個人の一覧を見ているときは個人の表示設定で選び、別の保管庫へ入れる。
// 個人の一覧の同期で、仕事の写しを「対象外」として捨てないこと
{
  const workKeysBefore = cache.pageKeys();
  PAGES.fish = { slug: 'fish', source: 'work/x/fish.html', date: iso(1) };
  manifest = { account: 'me', pages: [PAGES.fish] };
  let personalPrefsAsked = false;
  network = (href) => {
    const u = new URL(href);
    if (u.pathname === '/api/preferences') {
      personalPrefsAsked = u.search === '?account=me';
      return new FakeResponse(JSON.stringify({ exists: true, starredSources: [], hiddenSources: [], readMarks: {} }));
    }
    return router(href);
  };
  await dispatchFetch('/list.json');
  assert(personalPrefsAsked, '個人の一覧では、個人の表示設定（?account=me）で保存する対象を選ぶ');
  assert(meCache.has('/pages/fish/index.html'), '個人のページは個人の保管庫へ入れる');
  assert(!cache.has('/pages/fish/index.html'), '個人のページを仕事の保管庫へ入れない');
  assert.deepEqual(cache.pageKeys(), workKeysBefore, '個人の一覧の同期で、仕事の写しを捨てない');
  network = () => { throw new TypeError('Failed to fetch'); };
  assert.equal((await dispatchFetch('/pages/fish/index.html', { mode: 'navigate' })).response.body, '<html>fish</html>',
    'オフラインでも個人の保管庫から読める');
  network = router;
  manifest = { pages: Object.values(PAGES).filter((page) => page.slug !== 'fish') };
  fetchLog.length = 0;
  await dispatchFetch('/list.json?account=me');
  assert(!fetchLog.includes('/api/preferences'), '名指しした一覧（個別ページのドロワー）を取っただけでは同期しない');
}

console.log('オフライン閲覧（Service Worker）チェック: OK');
