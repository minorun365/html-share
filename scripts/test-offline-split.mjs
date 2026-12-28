// 閲覧面を分けたインスタンスでのオフライン表示（shell/sw.js の SPLIT）の検査。
// 同じ sw.js が管理面と閲覧面の両方で登録され、役割が分かれる:
//   閲覧面 … ページ（/<ページ>/…）を保存し、電波が無いとき保存分を返す
//   管理面 … ページは保存しない。電波が無いときに /pages/<ページ>/ を開かれたら、閲覧面の同じページへ送る
// 分けていないインスタンスの動きは test-offline-sw.mjs が見る。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = 'https://html.example.com';
const CONTENT = 'https://pages.example.com';
const built = readFileSync(path.join(root, 'shell', 'sw.js'), 'utf8')
  .replaceAll('__ADMIN_ORIGIN__', ADMIN).replaceAll('__CONTENT_ORIGIN__', CONTENT);

class FakeResponse {
  constructor(body, { status = 200, type = 'basic', redirected = false, location = null } = {}) {
    this.body = body; this.status = status; this.type = type; this.redirected = redirected; this.location = location;
  }
  static redirect(url, status = 302) { return new FakeResponse('', { status, location: url }); }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() { return new FakeResponse(this.body, this); }
  async json() { return JSON.parse(this.body); }
  async text() { return this.body; }
}

/** origin で sw.js を動かす。network(href, init) が応答を返す */
function startWorker(origin) {
  class FakeRequest {
    constructor(url, { method = 'GET', mode = 'no-cors' } = {}) { this.url = new URL(url, origin).href; this.method = method; this.mode = mode; }
  }
  class FakeCache {
    constructor() { this.store = new Map(); }
    key(input) { return typeof input === 'string' ? new URL(input, origin).href : input.url; }
    async put(input, response) { this.store.set(this.key(input), response); }
    async match(input) { return this.store.get(this.key(input)); }
    async delete(input) { return this.store.delete(this.key(input)); }
    async keys() { return [...this.store.keys()].map((url) => new FakeRequest(url)); }
    async add(request) { const r = await env.fetch(request); if (r.ok) await this.put(request, r); }
    paths() { return [...this.store.keys()].map((url) => new URL(url).pathname).sort(); }
  }
  const caches = { 'mybriefs-offline-v1': new FakeCache(), 'mybriefs-offline-me-v1': new FakeCache() };
  const listeners = {};
  const env = { network: null, log: [], caches, listeners, skew: 0 };
  class FakeDate extends Date { static now() { return Date.now() + env.skew; } }
  env.fetch = async (input, init = {}) => {
    const href = typeof input === 'string' ? new URL(input, origin).href : input.url;
    env.log.push({ href, credentials: init.credentials });
    return env.network(href, init);
  };
  const self = {
    location: new URL('/sw.js', origin),
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => {},
    clients: { claim: async () => {} },
  };
  runInNewContext(built, {
    self, URL, Request: FakeRequest, Response: FakeResponse, setTimeout, console, Date: FakeDate,
    caches: {
      open: async (name) => caches[name],
      keys: async () => Object.keys(caches),
      delete: async () => true,
      match: async (input) => (await caches['mybriefs-offline-v1'].match(input)) ?? (await caches['mybriefs-offline-me-v1'].match(input)),
    },
    fetch: (input, init) => env.fetch(input, init),
  });
  env.dispatch = async (url, { mode = 'no-cors', method = 'GET' } = {}) => {
    const request = new FakeRequest(new URL(url, origin).href, { mode, method });
    let responded = null; const waits = [];
    listeners.fetch({ request, respondWith: (p) => { responded = p; }, waitUntil: (p) => { waits.push(p); } });
    const response = responded ? await responded : undefined;
    let settled = 0;
    while (settled < waits.length) { const batch = waits.slice(settled); settled = waits.length; await Promise.all(batch); }
    return { response, handled: responded !== null };
  };
  // 画面が落ち着いてから送ってくる合図。閲覧面は10分に1回までなので、時計を進めてから送る
  env.sync = async ({ later = 11 * 60 * 1000 } = {}) => {
    env.skew += later;
    const waits = [];
    listeners.message({ data: { type: 'offline-sync' }, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    return waits.length > 0;
  };
  return env;
}

const today = new Date().toISOString();
const old = new Date(Date.now() - 30 * 86400 * 1000).toISOString();
const manifest = {
  pages: [
    { slug: 'recent', source: 'work/recent.html', date: today },
    { slug: 'starred', source: 'work/starred.html', date: old },
    { slug: 'stale', source: 'work/stale.html', date: old },
  ],
};
const preferences = { exists: true, starredSources: ['work/starred.html'], hiddenSources: [], readMarks: {} };
const offline = () => { throw new TypeError('Failed to fetch'); };

// ── 閲覧面の SW ──
{
  const sw = startWorker(CONTENT);
  sw.network = (href) => {
    const u = new URL(href);
    if (u.origin === ADMIN && u.pathname === '/api/preferences') return new FakeResponse(JSON.stringify(preferences), { type: 'cors' });
    if (u.origin !== CONTENT) throw new Error(`閲覧面の SW が想定外の先へ通信した: ${href}`);
    if (u.pathname === '/list.json') return new FakeResponse(JSON.stringify(manifest));
    if (/^\/(recent|starred|stale)\/index\.html$/.test(u.pathname)) return new FakeResponse(`<html>${u.pathname}<img src="chart.png"></html>`);
    if (u.pathname.endsWith('/chart.png')) return new FakeResponse('png');
    if (['/offline.html', '/page-list.js', '/mobile-page-shell.js', '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js'].includes(u.pathname)) {
      return new FakeResponse(u.pathname === '/offline.html' ? '<h1>オフラインです</h1>' : 'js');
    }
    return new FakeResponse('', { status: 404 });
  };
  // 一覧を読んだだけでは同期しない。画面が落ち着いてから送る offline-sync が起点になる
  await sw.dispatch('/list.json?account=work');
  assert(!sw.caches['mybriefs-offline-v1'].paths().includes('/recent/index.html'), '一覧を読んだ直後（表示と競う時間）には保存を始めない');
  await sw.sync();
  assert.equal(await sw.sync({ later: 60 * 1000 }), false, '続けてページを開いても、10分以内は同期し直さない');
  const cache = sw.caches['mybriefs-offline-v1'];
  const paths = cache.paths();
  assert(paths.includes('/recent/index.html') && paths.includes('/starred/index.html'), `スター付きと直近のページを /<ページ>/ の形で保存する: ${paths}`);
  assert(paths.includes('/recent/chart.png'), 'ページのフォルダの画像も保存する');
  assert(!paths.includes('/stale/index.html'), '対象外（古くてスターも無い）のページは保存しない');
  assert(!paths.some((p) => p.startsWith('/pages/')), '閲覧面では /pages/ の形で保存しない');
  assert(!paths.includes('/index.html') && !paths.includes('/memo/index.html'), '閲覧面に無い一覧とメモを取りに行かない');
  const prefs = sw.log.find((entry) => entry.href.startsWith(`${ADMIN}/api/preferences`));
  assert(prefs && prefs.credentials === 'include', '表示設定は管理面の API から、ログインの Cookie を付けて読む');
  assert(!sw.log.some((entry) => new URL(entry.href).pathname === '/memo/index.html' || entry.href === `${CONTENT}/`), '閲覧面で一覧・メモを要求しない');

  // 対象から外れたら捨てる（スターを外した）
  sw.network = ((prev) => (href, init) => {
    const u = new URL(href);
    if (u.origin === ADMIN && u.pathname === '/api/preferences') return new FakeResponse(JSON.stringify({ ...preferences, starredSources: [] }), { type: 'cors' });
    return prev(href, init);
  })(sw.network);
  await sw.sync();
  assert(!cache.paths().includes('/starred/index.html'), 'スターを外したページの写しを捨てる');
  assert(cache.paths().includes('/recent/index.html') && cache.paths().includes('/page-list.js'), '対象のページと画面部品は残す');

  // 表示設定を読めないとき（管理面のログイン切れ）は、保存済みの分に触らない
  const before = cache.paths();
  sw.network = ((prev) => (href, init) => {
    const u = new URL(href);
    if (u.origin === ADMIN) return new FakeResponse('{}', { status: 401, type: 'cors' });
    return prev(href, init);
  })(sw.network);
  await sw.sync();
  assert.deepEqual(cache.paths(), before, '表示設定を読めないときは写しを捨てない');

  // 受け渡し・署名・共有URLは仲介しない
  for (const url of ['/_in/w/1/abc/recent/', '/s/p/1/abc/recent/index.html', '/public/x/index.html', '/shared/x/index.html', '/sw.js']) {
    assert.equal((await sw.dispatch(url, { mode: 'navigate' })).handled, false, `${url} は仲介しない`);
  }

  // 電波が無いとき：保存分を返す。未保存はオフライン画面
  const waits = [];
  sw.network = () => new FakeResponse('<h1>オフラインです</h1>');
  sw.listeners.install({ waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  sw.network = offline;
  assert.equal((await sw.dispatch('/recent/', { mode: 'navigate' })).response.body, '<html>/recent/index.html<img src="chart.png"></html>',
    '閲覧面のページを、電波が無いとき保存分から返す');
  assert.equal((await sw.dispatch('/recent/chart.png')).response.body, 'png', 'ページの画像も保存分から返す');
  assert.equal((await sw.dispatch('/stale/', { mode: 'navigate' })).response.body, '<h1>オフラインです</h1>', '未保存のページはオフライン画面を返す');
  console.log('✅ 閲覧面の SW：ページを /<ページ>/ の形で保存し、電波が無いとき保存分を返す');
}

// ── 管理面の SW ──
{
  const sw = startWorker(ADMIN);
  const cache = sw.caches['mybriefs-offline-v1'];
  // 分ける前に保存してあった写し
  await cache.put('/pages/recent/index.html', new FakeResponse('<html>before split</html>'));
  sw.network = (href) => {
    const u = new URL(href);
    if (u.origin !== ADMIN) throw new Error(`管理面の SW が想定外の先へ通信した: ${href}`);
    if (u.pathname === '/list.json') return new FakeResponse(JSON.stringify(manifest));
    if (u.pathname.startsWith('/pages/')) throw new Error(`管理面の SW がページを取りに行った: ${href}`);
    if (u.pathname === '/api/preferences') return new FakeResponse(JSON.stringify(preferences));
    return new FakeResponse(`body of ${u.pathname}`);
  };
  await sw.sync();
  assert(cache.paths().includes('/index.html') && cache.paths().includes('/memo/index.html'), '管理面は一覧とメモを保存する');
  assert(!cache.paths().includes('/pages/recent/index.html'), '分ける前に保存した写しを、管理面の同期で捨てる');
  assert(!sw.log.some((entry) => new URL(entry.href).pathname.startsWith('/pages/')), '管理面はページを取りに行かない');

  // 同期の前に activate でも捨てる。写しが残っていても、電波が無いときは管理面で返さず閲覧面へ送る
  await cache.put('/pages/recent/index.html', new FakeResponse('<html>before split</html>'));
  sw.network = offline;
  let { response } = await sw.dispatch('/pages/recent/index.html', { mode: 'navigate' });
  assert(response.status === 302 && response.location === `${CONTENT}/recent/index.html`,
    '分ける前の写しが残っていても、管理面のオリジンでページを返さない');
  const activateWaits = [];
  sw.listeners.activate({ waitUntil: (p) => activateWaits.push(p) });
  await Promise.all(activateWaits);
  assert(!cache.paths().some((path) => path.startsWith('/pages/')), '管理面の SW が有効になったとき、分ける前の写しを捨てる');
  ({ response } = await sw.dispatch('/pages/starred/', { mode: 'navigate' }));
  assert(response.status === 302 && response.location === `${CONTENT}/starred/`, `写しの無いページは閲覧面の同じページへ送る: ${response.location}`);
  ({ response } = await sw.dispatch('/pages/starred/index.html', { mode: 'navigate' }));
  assert.equal(response.location, `${CONTENT}/starred/index.html`);
  assert.equal((await sw.dispatch('/', { mode: 'navigate' })).response.body, 'body of /', '一覧は電波が無くても開く');
  // ページ以外の読み込み（画像など）は送らない
  await assert.rejects(() => sw.dispatch('/pages/starred/chart.png').then((r) => r.response), '画像の読み込みまで閲覧面へ送らない');
  console.log('✅ 管理面の SW：ページは保存せず、電波が無いときは閲覧面の同じページへ送る');
}

// ── 一覧の枠の中で開いたときも同期が走る ──
// 枠の中のページは上のバーを出さず list.json を読まないので、上の「list.json が起点」だけでは同期が初回しか走らない。
// ページの mobile-page-shell.js が SW へ offline-sync を頼み、一覧（管理面）は見えない枠で最新のページを開いて Cookie を作り直す
{
  const sw = startWorker(CONTENT);
  sw.network = (href) => {
    const u = new URL(href);
    if (u.origin === ADMIN && u.pathname === '/api/preferences') return new FakeResponse(JSON.stringify(preferences), { type: 'cors' });
    if (u.pathname === '/list.json') return new FakeResponse(JSON.stringify(manifest));
    if (/^\/(recent|starred|stale)\/index\.html$/.test(u.pathname)) return new FakeResponse('<html>page</html>');
    return new FakeResponse('js');
  };
  const waits = [];
  sw.listeners.message({ data: { type: 'offline-sync' }, waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  const paths = sw.caches['mybriefs-offline-v1'].paths();
  assert(paths.includes('/recent/index.html') && paths.includes('/starred/index.html'), `offline-sync の合図だけで、開いていないページも保存する: ${paths}`);

  const shell = readFileSync(path.join(root, 'shell', 'mobile-page-shell.js'), 'utf8');
  const head = shell.slice(0, shell.indexOf("const script = document.currentScript"));
  assert.match(head, /postMessage\(\{ type: 'offline-sync' \}\)/, 'ページは（枠の中でも）SW の登録のあとに offline-sync を頼む');
  const index = readFileSync(path.join(root, 'shell', 'index.html'), 'utf8');
  assert.match(index, /setTimeout\(\(\) => \{\n        warmContentOffline\(\);[\s\S]{0,140}\}, 20 \* 1000\);/, '一覧が読めて落ち着いたら、見えない枠で閲覧面の同期を起こす');
  assert.match(index, /warm\.src = `\/pages\/\$\{newest\.slug\}\/`/, '見えない枠は管理面の /pages/ 経由で開く（閲覧用 Cookie を作り直すため）');
  assert.doesNotMatch(index, /function frameUrl\(href\) \{[\s\S]{0,200}navigator\.onLine/, '電波が無いときも枠は閲覧面を開く（管理面の写しは使わない）');
  console.log('✅ 一覧の枠から開いても閲覧面の同期が走り、電波が無いときも閲覧面の写しを使う');
}

// ── 差し込みが無ければ（分けていないインスタンス）SPLIT は false ──
{
  const raw = readFileSync(path.join(root, 'shell', 'sw.js'), 'utf8');
  assert.match(raw, /const SPLIT = \/\^https\?:\\\/\\\/\/\.test\(ADMIN_ORIGIN\) && /, '差し込み前の文字列では分けた扱いにならない');
  const buildSource = readFileSync(path.join(root, 'scripts', 'build.mjs'), 'utf8');
  assert.match(buildSource, /if \(instanceConfig\(\)\.contentDomainName\) \{\n  writeOutput\(path\.join\(SITE, 'sw\.js'\)/, '入口の差し込みは、閲覧面を分けたインスタンスだけ');
  console.log('✅ 分けていないインスタンスの sw.js は複製のまま');
}

// ── 閲覧面の CSP は正規の SW（/sw.js）しか登録させない（ページに同梱した .js を SW にして居座らせない） ──
{
  const stack = readFileSync(new URL('../lib/my-briefs-stack.ts', import.meta.url), 'utf8');
  assert.match(stack, /`worker-src \$\{contentOrigin\}\/sw\.js`/, '閲覧面の worker-src は /sw.js だけ');
  console.log('✅ 閲覧面の CSP は /sw.js 以外を Service Worker として登録させない');
}
