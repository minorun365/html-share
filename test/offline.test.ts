// オフライン表示（web/sw.js と一覧アプリ）の検査。
// ① 配線：一覧アプリが SW を登録し、写しを sandbox 付きの srcdoc で見せ、閲覧面が管理面へ CORS を返すこと
// ② 閲覧：Service Worker の環境を偽装して fetch ハンドラーを実際に動かす
// ③ 自動保存：/app/list.json を取ったときに、スター付き＋直近7日のページの写しを取り、外れたものを捨てる
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => readFileSync(path.join(root, rel), 'utf8');
const swSource = read('web/sw.js');

test('wires the offline worker into the dashboard and the stack', () => {
  const dashboard = read('web/app/index.html');
  const stack = read('infra/lib/html-share-stack.ts');

  assert.match(dashboard, /serviceWorker\.register\('\/sw\.js', \{ scope: '\/' \}\)/, '一覧アプリが sw.js を登録する');
  assert.match(dashboard, /const OFFLINE_CACHE = 'html-share-offline-v1'/, '一覧アプリと SW で同じ保管庫を見る');
  assert.match(swSource, /const CACHE_NAME = 'html-share-offline-v1'/, 'キャッシュ名を固定し、更新で保存済みページを消さない');
  assert.match(swSource, /const KEEP_DAYS = 7;/, '自動保存の期間は7日');
  assert.match(dashboard, /frame\.setAttribute\('sandbox', 'allow-scripts'\)/, '写しは sandbox 付きの枠で見せ、管理面のオリジンを渡さない');
  assert.doesNotMatch(dashboard, /allow-same-origin/, '写しの枠に allow-same-origin を付けない');
  assert.match(dashboard, /connect-src 'none'/, '写しにも閲覧面と同じ CSP を meta で足す');
  assert.match(dashboard, /frame\.removeAttribute\('sandbox'\);\s*frame\.src = url;/, 'オンラインへ戻ったら sandbox と srcdoc を外して通常の読み込みへ戻す');
  assert.match(dashboard, /if \(navigator\.onLine === false\) showOfflineCopy\(page\);\s*else loadFrame\(page\.href\);/, 'オンラインの見え方は変えない');

  assert.match(stack, /accessControlAllowOrigins: \[consoleOrigin\]/, '閲覧面は管理面のオリジンにだけ CORS を返す');
  assert.match(stack, /accessControlAllowCredentials: false/, '写しの取得に Cookie を使わせない');
  assert.match(stack, /connect-src 'self' \$\{uploadOrigin\} \$\{contentOrigin\}/, '管理面から閲覧面の写しを取れる');
  assert.match(stack, /sandbox allow-scripts`/, '閲覧面の sandbox はそのまま残す');
});

test('builds a srcdoc whose first element is the content CSP', () => {
  const dashboard = read('web/app/index.html');
  const csp = dashboard.match(/const OFFLINE_PAGE_CSP = "[^"]+";/)?.[0];
  const fn = dashboard.match(/function offlineSrcdoc\(html\) \{[\s\S]*?\n {2}\}/)?.[0];
  assert(csp && fn, 'offlineSrcdoc を取り出せる');
  const offlineSrcdoc = runInNewContext(`${csp}\n${fn}\nofflineSrcdoc`, {}) as (html: string) => string;
  const html = '<!DOCTYPE html>\n<!-- <head> --><html><head><title>t</title></head><body>本文</body></html>';
  const out = offlineSrcdoc(html);
  assert.match(out, /^<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none';/, 'CSP の meta を最初の要素にする');
  assert.equal(out.match(/<!doctype/gi)?.length, 1, '本文の doctype は落として二重にしない');
  assert(out.endsWith('<body>本文</body></html>'), '本文はそのまま残す');
});

// ── 偽の Service Worker 環境 ──────────────────────────────────────────────
const ORIGIN = 'https://console.example.com';
const CONTENT = 'https://content.example.com';

class FakeResponse {
  body: string; status: number; type: string; redirected: boolean;
  constructor(body: string, { status = 200, type = 'basic', redirected = false, headers = {} } = {} as any) {
    this.body = body; this.status = status; this.type = type; this.redirected = redirected; void headers;
  }
  get ok() { return this.status >= 200 && this.status < 300; }
  clone() { return new FakeResponse(this.body, this as any); }
  async json() { return JSON.parse(this.body); }
  async text() { return this.body; }
}
class FakeRequest {
  url: string; method: string; mode: string;
  constructor(url: string, { method = 'GET', mode = 'no-cors' } = {} as any) {
    this.url = new URL(url, ORIGIN).href; this.method = method; this.mode = mode;
  }
}
class FakeCache {
  store = new Map<string, FakeResponse>();
  key(input: string | FakeRequest) { return typeof input === 'string' ? new URL(input, ORIGIN).href : input.url; }
  async put(input: string | FakeRequest, response: FakeResponse) { this.store.set(this.key(input), response); }
  async match(input: string | FakeRequest) { return this.store.get(this.key(input)); }
  async delete(input: string | FakeRequest) { return this.store.delete(this.key(input)); }
  async keys() { return [...this.store.keys()].map((url) => new FakeRequest(url)); }
  async add(request: FakeRequest) { const r = await swSelf.fetch(request); if (r.ok) await this.put(request, r); }
  has(url: string) { return this.store.has(new URL(url, ORIGIN).href); }
  copies() { return [...this.store.keys()].filter((url) => new URL(url).pathname.startsWith('/__offline-pages__/')).map((url) => decodeURIComponent(new URL(url).pathname.split('/').pop()!)).sort(); }
}

const cache = new FakeCache();
const listeners: Record<string, (event: any) => void> = {};
const fetchLog: string[] = [];
const initLog: Record<string, any> = {};
let network: (href: string, init?: any) => FakeResponse = () => new FakeResponse('');
const urlOf = (input: string | FakeRequest) => (typeof input === 'string' ? new URL(input, ORIGIN).href : input.url);
const swSelf = {
  location: new URL('/sw.js', ORIGIN),
  addEventListener: (type: string, fn: (event: any) => void) => { listeners[type] = fn; },
  skipWaiting: () => {},
  clients: { claim: async () => {} },
  fetch: async (input: string | FakeRequest, init?: any) => {
    const href = urlOf(input);
    const u = new URL(href);
    const key = u.origin === ORIGIN ? u.pathname + u.search : `${u.origin}${u.pathname}`;
    fetchLog.push(key);
    initLog[key] = init;
    return network(href, init);
  },
};
runInNewContext(swSource, {
  self: swSelf, URL, Request: FakeRequest, Response: FakeResponse, setTimeout, console,
  caches: {
    open: async () => cache,
    keys: async () => ['html-share-offline-v1', 'html-share-offline-v0'],
    delete: async () => true,
    match: async (input: string | FakeRequest) => cache.match(input),
  },
  fetch: (input: string | FakeRequest, init?: any) => swSelf.fetch(input, init),
});

async function dispatchFetch(url: string, { mode = 'no-cors', method = 'GET' } = {}) {
  const request = new FakeRequest(new URL(url, ORIGIN).href, { mode, method });
  let responded: Promise<FakeResponse> | null = null;
  const waits: Promise<unknown>[] = [];
  listeners.fetch({ request, respondWith: (p: Promise<FakeResponse>) => { responded = p; }, waitUntil: (p: Promise<unknown>) => { waits.push(p); } });
  const response = responded ? await responded : undefined;
  let settled = 0;
  while (settled < waits.length) { const batch = waits.slice(settled); settled = waits.length; await Promise.all(batch); }
  return { response, handled: responded !== null };
}

test('serves the network first and falls back to saved copies', async () => {
  network = () => new FakeResponse('<h1>オフラインです</h1>');
  const waits: Promise<unknown>[] = [];
  listeners.install({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
  assert(cache.has('/offline.html'), 'install で offline.html を保存する');

  network = () => new FakeResponse('<html>app</html>');
  const { response } = await dispatchFetch('/app/index.html?x=1#/a', { mode: 'navigate' });
  assert.equal(response?.body, '<html>app</html>');
  assert(cache.has('/app/index.html'), '一覧アプリは検索文字列を落として保存する');

  network = () => new FakeResponse('<html>login</html>', { redirected: true });
  await dispatchFetch('/review/index.html', { mode: 'navigate' });
  assert(!cache.has('/review/index.html'), 'リダイレクト後の応答（ログイン画面）は保存しない');
  network = () => new FakeResponse('403', { status: 403 });
  await dispatchFetch('/review/index.html', { mode: 'navigate' });
  assert(!cache.has('/review/index.html'), '署名切れの 403 は保存しない');

  for (const url of ['/api/owner/preferences', '/auth/login', '/sw.js', '/__offline-pages__/a', `${CONTENT}/p/a.html`]) {
    assert.equal((await dispatchFetch(url)).handled, false, `${url} は仲介しない`);
  }
  assert.equal((await dispatchFetch('/app/index.html', { method: 'POST' })).handled, false, 'GET 以外は仲介しない');

  network = () => { throw new TypeError('Failed to fetch'); };
  assert.equal((await dispatchFetch('/app/index.html#/x', { mode: 'navigate' })).response?.body, '<html>app</html>', 'オフラインで保存分を返す');
  assert.equal((await dispatchFetch('/nowhere.html', { mode: 'navigate' })).response?.body, '<h1>オフラインです</h1>', '未保存の画面遷移は offline.html');
  await assert.rejects(dispatchFetch('/nowhere.png'), /Failed to fetch/, '画面遷移以外は失敗をそのまま返す');
});

test('saves starred and recent pages from the content origin and prunes the rest', async () => {
  const DAY = 24 * 60 * 60 * 1000;
  const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
  const page = (slug: string, daysAgo: number, extra: object = {}) => ({
    slug, source: `notes/${slug}.html`, date: iso(daysAgo), href: `${CONTENT}/p/${slug}.html?Signature=s&Key-Pair-Id=k`, ...extra,
  });
  const PAGES: Record<string, any> = {
    star: page('star', 30),
    recent: page('recent', 2),
    old: page('old', 10),
    hidden: page('hidden', 1),
    grouped: page('grouped', 20, { stream: 'travel' }),
  };
  let list: any = { pages: Object.values(PAGES) };
  let preferences: any = { exists: true, starredSources: [PAGES.star.source, '@stream:travel'], hiddenSources: [PAGES.hidden.source] };
  const router = (href: string) => {
    const u = new URL(href);
    if (u.origin === ORIGIN && u.pathname === '/app/list.json') return new FakeResponse(JSON.stringify(list));
    if (u.origin === ORIGIN && u.pathname === '/api/owner/preferences') {
      return preferences ? new FakeResponse(JSON.stringify(preferences)) : new FakeResponse('{}', { status: 403 });
    }
    if (u.origin === CONTENT) {
      const slug = u.pathname.match(/^\/p\/([^/]+)\.html$/)?.[1] ?? '';
      return slug in PAGES ? new FakeResponse(`<html>${slug}</html>`, { type: 'cors' }) : new FakeResponse('404', { status: 404 });
    }
    return new FakeResponse(`shell ${u.pathname}`);
  };
  network = router;

  await cache.put('/__offline-pages__/gone', new FakeResponse('gone'));
  await cache.put('/__offline-pages__/old', new FakeResponse('old'));

  fetchLog.length = 0;
  await dispatchFetch('/app/list.json');
  assert.deepEqual(cache.copies(), ['grouped', 'recent', 'star'], 'スター付き（ページ・カード見出し）と直近7日を保存し、7日超・削除済み・一覧から消えたものは捨てる');
  assert.equal((await cache.match('/__offline-pages__/recent'))?.body, '<html>recent</html>', '閲覧面の本文をそのまま写す');
  const recentKey = `${CONTENT}/p/recent.html`;
  assert.equal(initLog[recentKey]?.mode, 'cors', '閲覧面からは CORS で取る');
  assert.equal(initLog[recentKey]?.credentials, 'omit', '閲覧面へ Cookie を送らない（署名付きURLで足りる）');
  assert(fetchLog.indexOf(`${CONTENT}/p/star.html`) < fetchLog.indexOf(recentKey), 'スター付きを先に取る');
  assert(!fetchLog.includes(`${CONTENT}/p/hidden.html`), '削除済みのページは取りに行かない');
  assert(!fetchLog.includes(`${CONTENT}/p/old.html`), '7日超でスターの無いページは取りに行かない');
  for (const url of ['/app/index.html', '/offline.html', '/landing.css', '/page-list.js', '/mobile-tables.js', '/fig-zoom.js']) {
    assert(cache.has(url), `${url} は開かなくても保存する（オフラインで起動するため）`);
  }
  const state = JSON.parse((await cache.match('/__offline-state__.json'))!.body);
  assert.deepEqual(state, { star: PAGES.star.date, grouped: PAGES.grouped.date, recent: PAGES.recent.date }, '保存済みの版を slug ごとに持つ');

  fetchLog.length = 0;
  await dispatchFetch('/app/list.json');
  assert(!fetchLog.some((key) => key.startsWith(CONTENT)), '版が変わっていないページは取り直さない');
  PAGES.recent.date = iso(0);
  list = { pages: Object.values(PAGES) };
  fetchLog.length = 0;
  await dispatchFetch('/app/list.json');
  assert(fetchLog.includes(recentKey) && !fetchLog.includes(`${CONTENT}/p/star.html`), '版が変わったページだけ取り直す');

  preferences = null;
  list = { pages: [PAGES.recent] };
  await dispatchFetch('/app/list.json');
  assert(cache.has('/__offline-pages__/star'), 'スターの状態が分からないときは、写しを捨てない');

  preferences = { exists: true, starredSources: [], hiddenSources: [] };
  list = { pages: Object.values(PAGES) };
  const { handled } = await dispatchFetch('/api/owner/preferences', { method: 'PUT' });
  assert.equal(handled, false, 'PUT はブラウザにそのまま任せる');
  assert.deepEqual(cache.copies(), ['hidden', 'recent'], 'スターを外して保存すると、少し待ってから同期してスター分の写しを捨てる（削除済みから戻した直近のページは取る）');
});
