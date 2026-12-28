// 新しい画面（instance.json の shellVersion: next）で足した動きの検査。
//   SW   … 変わっていない画像は取り直さない・重いページはスター付きだけ保存・保存した画面を先に返す
//   一覧 … 軽い形にしても、画面側で元の項目へ戻る
//   鍵   … ログインの鍵と共有URLの鍵を分けても、互いに流用できない
//   控え … 書いていないインスタンスは shell/stable/ を読む
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { loadAuthFunction } from './load-auth-function.mjs';
import { compactPages, manifestViews } from './manifest-views.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.join(root, ...p), 'utf8');
const ADMIN = 'https://html.example.com';
const CONTENT = 'https://pages.example.com';

function startWorker(origin) {
  const source = read('shell', 'sw.js').replace('__INSTANT_SHELL__', 'on')
    .replaceAll('__ADMIN_ORIGIN__', ADMIN).replaceAll('__CONTENT_ORIGIN__', CONTENT);
  const stores = {};
  const abs = (input) => new URL(typeof input === 'string' ? input : input.url, origin).href;
  const open = (name) => (stores[name] ??= {
    map: new Map(),
    async put(k, r) { this.map.set(abs(k), r); },
    async match(k) { return this.map.get(abs(k))?.clone(); },
    async delete(k) { return this.map.delete(abs(k)); },
    async keys() { return [...this.map.keys()].map((url) => ({ url })); },
    async add(r) { await this.put(r, await env.fetch(r)); },
  });
  const listeners = {};
  const env = { log: [], posted: [], network: null, cache: open('mybriefs-offline-v1'), listeners };
  env.fetch = async (input, init = {}) => {
    env.log.push({ url: abs(input), method: init.method ?? 'GET', etag: init.headers?.['If-None-Match'] });
    return env.network(new URL(abs(input)), init);
  };
  runInNewContext(source, {
    URL, setTimeout, console, Date,
    Response,
    Request: class { constructor(url) { this.url = abs(url); } },
    fetch: env.fetch,
    caches: {
      open: async (name) => open(name), keys: async () => Object.keys(stores), delete: async (name) => delete stores[name],
      match: async (k) => { for (const s of Object.values(stores)) { const r = await s.match(k); if (r) return r; } return undefined; },
    },
    self: {
      location: new URL('/sw.js', origin), skipWaiting() {}, addEventListener: (t, f) => { listeners[t] = f; },
      clients: { claim: async () => {}, matchAll: async () => [{ postMessage: (m) => env.posted.push(m.type) }] },
    },
  });
  env.dispatch = async (url, extra = {}) => {
    let answer; const waits = [];
    listeners.fetch({
      request: { url: abs(url), method: 'GET', mode: 'no-cors', destination: '', cache: 'default', ...extra },
      respondWith: (p) => { answer = p; }, waitUntil: (p) => waits.push(p),
    });
    const response = await answer;
    await Promise.all(waits);
    return response;
  };
  env.sync = async () => {
    const waits = [];
    listeners.message({ data: { type: 'offline-sync' }, waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  return env;
}
// 本物の Response は type が 'default' なので、SW が保存対象とみなす 'basic' に見せる
const reply = (body, { status = 200, type = 'basic', headers = {} } = {}) => {
  const wrap = (r) => Object.defineProperties(r, {
    type: { value: type }, clone: { value: () => wrap(Response.prototype.clone.call(r)) },
  });
  return wrap(new Response(status === 304 ? null : body, { status, headers }));
};

// ── 画像の再利用 ──
{
  const sw = startWorker(CONTENT);
  let tag = '"a"';
  sw.network = (url, init) => (init.headers?.['If-None-Match'] === tag
    ? reply('', { status: 304 }) : reply(`png ${tag}`, { headers: { etag: tag } }));
  await sw.dispatch('/p/x.png', { destination: 'image' });
  const again = await sw.dispatch('/p/x.png', { destination: 'image' });
  assert.equal(sw.log[1].etag, '"a"', '保存済みの画像は、版を添えて聞く');
  assert.equal(again.status, 200);
  assert.equal(await again.text(), 'png "a"', '変わっていなければ保存分を返す');
  tag = '"b"';
  assert.equal(await (await sw.dispatch('/p/x.png', { destination: 'image' })).text(), 'png "b"', '変わっていたら新しい画像を返す');
  assert.equal(await (await sw.cache.match('/p/x.png')).text(), 'png "b"', '保存分も入れ替える');
  sw.network = (url, init) => reply('', { status: 404 });
  assert.equal((await sw.dispatch('/p/x.png', { destination: 'image' })).status, 404, '消えた画像に保存分を返し続けない');
}

// ── 重いページ ──
{
  const sw = startWorker(CONTENT);
  const page = (slug) => ({ slug, source: `${slug}.html`, date: new Date().toISOString() });
  const pages = [page('heavy'), page('starred'), page('light')];
  const images = Array.from({ length: 12 }, (_, i) => `<img src="${i}.png">`).join('');
  sw.network = (url, init) => {
    if (url.pathname === '/api/preferences') return reply(JSON.stringify({ starredSources: ['starred.html'], hiddenSources: [] }), { type: 'cors' });
    if (url.pathname === '/list.json') return reply(JSON.stringify({ pages }));
    if (url.pathname.endsWith('/index.html')) return reply(images);
    const size = url.pathname.startsWith('/light/') ? 1000 : 1024 * 1024;
    return reply(init.method === 'HEAD' ? '' : 'png', { headers: { etag: '"1"', 'content-length': String(size) } });
  };
  await sw.sync();
  const saved = (slug) => [...sw.cache.map.keys()].filter((url) => url.startsWith(`${CONTENT}/${slug}/`) && url.endsWith('.png')).length;
  assert.deepEqual([saved('heavy'), saved('starred'), saved('light')], [0, 12, 12], '画像の合計が重いページは、スターを付けた物だけ画像まで保存する');
}

// ── 保存した画面を先に返す ──
{
  const sw = startWorker(ADMIN);
  let version = '1';
  sw.network = () => reply(`list ${version}`, { headers: { etag: `"${version}"` } });
  const open = (cache = 'default') => sw.dispatch('/', { mode: 'navigate', cache });
  await open();
  version = '2';
  assert.equal(await (await open()).text(), 'list 1', '2回目からは保存した画面を先に返す');
  assert.deepEqual(sw.posted, ['shell-updated'], '裏で新しい画面が届いたら、開いている画面へ知らせる');
  assert.equal(await (await open()).text(), 'list 2', 'その次に開いたときは新しい画面');
  version = '3';
  assert.equal(await (await open('no-cache')).text(), 'list 3', '読み直しでは最新を取る');
  sw.network = () => reply('', { status: 200, type: 'opaqueredirect' });
  await open();
  assert.equal(await sw.cache.match('/index.html'), undefined, 'ログインが切れていたら、保存した画面を捨てる');
  const content = startWorker(CONTENT);
  content.network = () => reply('page');
  await content.dispatch('/recent/', { mode: 'navigate' });
  await content.dispatch('/recent/', { mode: 'navigate' });
  assert.equal(content.log.length, 2, 'ページ本体は先出ししない（毎回サーバーに聞く）');
}

// ── 軽い一覧 ──
{
  const base = { source: 'personal/a/b.html', repository: 'personal', date: '2026-12-01', title: '題', sharedHref: null, shareMode: null };
  const pages = [
    { ...base, slug: 'a', href: 'pages/a/index.html', stream: 's', streamLabel: 'テーマ', streamChip: '札' },
    { ...base, slug: 'b', href: 'pages/b/index.html', stream: 's', streamLabel: 'テーマ', streamChip: '札', sharedHref: 's/x', shareMode: 'p' },
    { ...base, slug: 'c', href: 'pages/c/index.html', stream: 's', streamLabel: '別の名前', streamChip: '札' },
    { ...base, slug: 'd', href: 'elsewhere/d.html', repository: 'work' },
  ];
  const html = read('shell', 'index.html');
  const start = html.indexOf('  function expandList(data)');
  const expand = runInNewContext(`(${html.slice(start, html.indexOf('\n  }\n', start) + 4)})`);
  const plain = (rows) => rows.map((row) => Object.fromEntries(Object.entries(row).filter(([, v]) => v != null).sort()));
  const small = JSON.parse(manifestViews({ pages, archived: [] }, { compact: true }).list);
  assert.deepEqual(plain(JSON.parse(JSON.stringify(expand(small)))), plain(pages), '画面で元の項目へ戻る');
  assert.equal(compactPages(pages).pages[0].streamLabel, undefined);
  assert.deepEqual(JSON.parse(manifestViews({ pages, archived: [] }).list).pages, pages, '指定しなければ今までの形');
}

// ── 鍵の分離 ──
{
  const [shareKey, sessionKey] = ['s'.repeat(40), 'o'.repeat(40)];
  const handler = loadAuthFunction({ shareKey, sessionKey, ranges: [[0, 4294967295]] });
  const until = Math.floor(Date.now() / 1000) + 3600;
  const mac = (key, value) => crypto.createHmac('sha256', key).update(value).digest('hex');
  const ask = (uri, cookie) => handler({ viewer: { ip: '1.1.1.1' }, request: {
    uri, method: 'GET', headers: { host: { value: 'html.example.com' } }, querystring: {}, cookies: cookie ? { mb_auth: { value: cookie } } : {},
  } });
  const session = (key) => `v1.${until}.${mac(key, `owner:v1:${until}`)}`;
  assert.equal((await ask('/index.html', session(sessionKey))).uri, '/index.html', 'ログインの鍵で署名した Cookie は通る');
  assert.equal((await ask('/index.html', session(shareKey))).statusCode, 302, '共有URLの鍵で作った Cookie では入れない');
  const share = (key) => `/s/p/${until}/${mac(key, `p:${until}:a`)}/a/index.html`;
  assert.equal((await ask(share(shareKey))).statusCode, undefined, '発行済みの共有URLはそのまま開ける');
  assert.equal((await ask(share(sessionKey))).statusCode, 403, 'ログインの鍵で共有URLは作れない');
}

// ── 戻る操作で画面がそのまま復元されたとき（Safari）は、位置を自分で戻す ──
assert.match(read('shell', 'index.html'), /'pageshow', \(event\) => \{\n    if \(!event\.persisted\) return;[\s\S]{0,420}lastListView\?\.y;[\s\S]{0,40}scrollList\(y\)/);

// ── 開いたままの一覧へ、載せたページを取り込む ──
{
  const html = read('shell', 'index.html');
  const start = html.indexOf('  async function watchList()');
  const env = { document: { visibilityState: 'visible' }, navigator: { onLine: true }, listTag: '"1"', checking: false, touchedAt: 0,
    LIST_URL: '/list.json', Date, tag: '"1"', heads: 0, resumed: 0 };
  env.fetch = async () => { env.heads += 1; return { ok: true, tag: env.tag }; };
  env.tagOf = (response) => response.tag;
  env.resume = async () => { env.resumed += 1; };
  const watch = runInNewContext(`(${html.slice(start, html.indexOf('\n  }\n', start) + 4)})`, env);
  await watch();
  assert.deepEqual([env.heads, env.resumed], [1, 0], '一覧が変わっていなければ取り直さない');
  env.tag = '"2"';
  env.touchedAt = Date.now();
  await watch();
  assert.equal(env.resumed, 0, '触っている最中は描き直さない');
  env.touchedAt = 0;
  await watch();
  assert.equal(env.resumed, 1, '一覧が変わっていたら、前面に戻る操作を待たずに取り込む');
  env.document.visibilityState = 'hidden';
  const heads = env.heads;
  await watch();
  assert.equal(env.heads, heads, '裏に回っている間は通信しない');
  assert.match(html, /setInterval\(watchList, WATCH_MS\)/);
}

// ── 控え ──
for (const name of ['index.html', 'sw.js', 'mobile-page-shell.js']) {
  assert(!/shell-updated|kv-list|compactPages/.test(read('shell', 'stable', name)), `shell/stable/${name} に新しい画面の処理を混ぜない`);
}
console.log('✅ 新しい画面：画像の再利用・重いページ・先出し・軽い一覧・鍵の分離・控え');
