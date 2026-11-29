// HTML共有くん Service Worker — スター付きと直近1週間のページを端末へ保存し、電波が無くても読めるようにする。
//
// 一覧（管理面）と成果物（閲覧面）は別のドメインにあり、閲覧面は CSP の sandbox で閉じ込めている。
// 閲覧面には Service Worker を置けないので、写しは管理面のこの SW が取ってしまっておく。
// 写しを見せるのは一覧アプリ（app/index.html）で、sandbox 付きの srcdoc の枠へ流し込む。
//
// 方針は「まずサーバー、切れていたら保存分」。オンライン時の見え方は今までと同じで、
// 200 が返ったときだけ写しを取る。ログイン切れの 403 やリダイレクト後の応答は保存しない。
//
// 保存する集合（端末ごとに同じ規則で走る）:
//   ・スター付きのページ（カード見出しのスター「@stream:<key>」が付いたテーマは、その全ページ）
//   ・更新日が KEEP_DAYS 日以内のページ
//   ・「削除済み」（hiddenSources）にあるものは除く
// 集合から外れたページの写しは、次の同期で捨てる。
//
// 同期の起点は /app/list.json の取得。一覧を開くたび、スターや削除の保存（PUT /api/owner/preferences）の直後にも走る。
// 保存済みの版は STATE_URL の JSON（{ slug: date }）に持ち、変わっていないページは取り直さない。
// 1ページ終えるごとに書くので、途中でブラウザに止められても次回は続きから進む。
//
// キャッシュ名は固定。SW を更新しても保存済みのページを消さない（消したいときだけ v2 にする）。
const CACHE_NAME = 'html-share-offline-v1';
const OFFLINE_URL = '/offline.html';
const STATE_URL = '/__offline-state__.json';
// 写しの置き場。一覧アプリは pageCopyUrl(slug) と同じ形の URL で Cache Storage から引く
const PAGE_COPY_PREFIX = '/__offline-pages__/';
const LIST_PATH = '/app/list.json';
const PREFERENCES_PATH = '/api/owner/preferences';
const KEEP_DAYS = 7;
const STREAM_STAR_PREFIX = '@stream:'; // 一覧のカード見出しに付けるスター（一覧アプリと同じ表記）
// 一覧アプリが読むもの。開いたことがなくても保存しておき、電波の無いところで起動できるようにする
const SHELL_URLS = [
  '/app/index.html', OFFLINE_URL, '/landing.css', '/page-list.js', '/pull-to-refresh.js',
  '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/fig-zoom.js',
];
const PAGE_CONCURRENCY = 3;
const SYNC_BUDGET_MS = 4 * 60 * 1000; // これを超えたら一旦やめる（ブラウザが SW を止める前に切り上げる。続きは次回）
const PREFERENCES_SYNC_DELAY_MS = 1500; // スター保存の PUT が終わるのを待ってから同期する
// 仲介しないもの。ログインと API は毎回サーバーへ通す
const PASS_PREFIXES = ['/api/', '/auth/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.add(new Request(OFFLINE_URL, { cache: 'reload', credentials: 'same-origin' })))
      .catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((key) => key.startsWith('html-share-offline-') && key !== CACHE_NAME)
        .map((key) => caches.delete(key)),
    );
    await self.clients.claim();
  })());
  // waitUntil には載せない（有効化が終わるまで fetch を受けられず、画面が止まる）。
  // 走っている間は、次に来た fetch イベントの waitUntil へ相乗りして SW を生かす（下の fetch 参照）
  runSync();
});

/** 保存キー。一覧アプリは ?… や #… の有無で別物にならないよう落とす。/ は /index.html に寄せる */
function cacheKey(url) {
  const u = new URL(url);
  if (u.pathname.endsWith('/')) u.pathname += 'index.html';
  if (u.pathname === '/index.html' || u.pathname === '/app/index.html' || u.pathname === '/review/index.html') u.search = '';
  u.hash = '';
  return u.href;
}

function pageCopyUrl(slug) {
  return new URL(`${PAGE_COPY_PREFIX}${encodeURIComponent(slug)}`, self.location.origin).href;
}

function shouldHandle(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/sw.js' || url.pathname.startsWith(PAGE_COPY_PREFIX)) return false;
  return !PASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

/** 200 の同一オリジン応答だけ保存する。リダイレクト後の応答（ログイン画面）は保存しない */
function isCacheable(response) {
  return response.ok && response.type === 'basic' && !response.redirected;
}

// ── 自動保存（スター付き＋直近 KEEP_DAYS 日） ────────────────────────────────

let syncRunning = null; // 走行中の同期。二重に走らせず、重なった要求は「もう1周」にまとめる
let syncAgain = false;

function runSync(listResponse = null) {
  if (syncRunning) {
    syncAgain = true;
    return syncRunning;
  }
  syncRunning = (async () => {
    try {
      do {
        syncAgain = false;
        await syncOffline(listResponse);
        listResponse = null;
      } while (syncAgain);
    } catch (error) {
      console.warn('オフライン保存の同期に失敗しました', error);
    } finally {
      syncRunning = null;
    }
  })();
  return syncRunning;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchJson(url, response = null) {
  try {
    const res = response ?? await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
    if (!isCacheable(res)) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function readState(cache) {
  try {
    const saved = await cache.match(STATE_URL);
    const state = saved ? await saved.json() : null;
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}

async function writeState(cache, state) {
  await cache.put(STATE_URL, new Response(JSON.stringify(state), {
    headers: { 'content-type': 'application/json' },
  })).catch(() => {});
}

/** 保存する対象を決める。スター付き → 新しい順で並べ、最初に要るものから取る */
function selectTargets(list, preferences, now = Date.now()) {
  const values = preferences.starredSources ?? [];
  const starredPages = new Set(values.filter((value) => !value.startsWith(STREAM_STAR_PREFIX)));
  const starredStreams = new Set(values.filter((value) => value.startsWith(STREAM_STAR_PREFIX))
    .map((value) => value.slice(STREAM_STAR_PREFIX.length)));
  const hidden = new Set(preferences.hiddenSources ?? []);
  const cutoff = now - KEEP_DAYS * 24 * 60 * 60 * 1000;
  // テーマのキーは一覧アプリと同じ決め方（stream → repository → category）
  const streamOf = (page) => page.stream ?? page.repository ?? page.category ?? 'unknown';
  const isStarred = (page) => starredPages.has(page.source) || starredStreams.has(streamOf(page));
  return (list.pages ?? [])
    .filter((page) => page.slug && page.href && !hidden.has(page.source))
    .filter((page) => isStarred(page) || Date.parse(page.date) >= cutoff)
    .sort((a, b) => (Number(isStarred(b)) - Number(isStarred(a)))
      || String(b.date).localeCompare(String(a.date)));
}

/** 並列数を絞って全件処理する。1件の失敗は握りつぶして先へ進む */
async function eachLimited(items, limit, fn) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      try {
        await fn(item);
      } catch {
        // 1件取れなくても残りは進める
      }
    }
  });
  await Promise.all(workers);
}

async function fetchInto(cache, url) {
  const response = await fetch(url, { credentials: 'same-origin' });
  if (!isCacheable(response)) return null;
  await cache.put(cacheKey(url), response.clone());
  return response;
}

/**
 * 1ページぶんを保存する。版が同じなら何もしない。
 * 本文は閲覧面の署名付きURLから CORS で取る（閲覧面は管理面のオリジンにだけ CORS を返す）。
 * 成果物は画像やフォントを data: で埋め込んだ1枚の HTML なので、HTML だけ取れば足りる。
 */
async function storePage(cache, page, state) {
  const copyUrl = pageCopyUrl(page.slug);
  if (state[page.slug] === page.date && await cache.match(copyUrl)) return false;
  const response = await fetch(page.href, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
  if (!response.ok || response.redirected) return false;
  const html = await response.text();
  await cache.put(copyUrl, new Response(html, {
    headers: { 'content-type': 'text/html; charset=utf-8' },
  }));
  state[page.slug] = page.date;
  await writeState(cache, state);
  return true;
}

/** 対象から外れたページ（1週間を過ぎてスターも無い・一覧から消えた）の写しを捨てる */
async function pruneOutsideTargets(cache, targetSlugs, state) {
  const keys = await cache.keys();
  await Promise.all(keys.map(async (request) => {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith(PAGE_COPY_PREFIX)) return;
    const slug = decodeURIComponent(pathname.slice(PAGE_COPY_PREFIX.length));
    if (!targetSlugs.has(slug)) await cache.delete(request);
  }));
  for (const slug of Object.keys(state)) {
    if (!targetSlugs.has(slug)) delete state[slug];
  }
}

async function syncOffline(listResponse) {
  const startedAt = Date.now();
  const list = await fetchJson(LIST_PATH, listResponse);
  if (!list) return; // オフライン・未ログイン。保存済みの分には触らない
  const preferences = await fetchJson(PREFERENCES_PATH);
  if (!preferences) return; // スターが分からないまま捨てると、スター付きを消しかねない

  const cache = await caches.open(CACHE_NAME);
  const state = await readState(cache);
  const targets = selectTargets(list, preferences);
  const targetSlugs = new Set(targets.map((page) => page.slug));

  // 先に捨てて容量を空けてから取る
  await pruneOutsideTargets(cache, targetSlugs, state);
  await writeState(cache, state);

  await eachLimited(SHELL_URLS, PAGE_CONCURRENCY, (url) => fetchInto(cache, new URL(url, self.location.origin).href));

  let stopped = false;
  await eachLimited(targets, PAGE_CONCURRENCY, async (page) => {
    if (stopped || Date.now() - startedAt > SYNC_BUDGET_MS) {
      stopped = true;
      return;
    }
    await storePage(cache, page, state);
  });
  if (stopped) syncAgain = true; // 切り上げた分は次の周で続ける
}

// ── 閲覧（まずサーバー、切れていたら保存分） ────────────────────────────────

async function networkFirst(event, request, url) {
  const key = cacheKey(url);
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (isCacheable(response)) {
      event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
      if (url.pathname === LIST_PATH) event.waitUntil(runSync(response.clone()));
    }
    return response;
  } catch (error) {
    const cached = await cache.match(key);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const offline = await cache.match(OFFLINE_URL);
      if (offline) return offline;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  // 走行中の同期があれば、このイベントの寿命に相乗りさせて SW を止めさせない
  if (syncRunning) event.waitUntil(syncRunning);
  // スター・削除済みの保存が済んだら、新しい集合で保存し直す（PUT 自体はブラウザにそのまま任せる）
  if (request.method === 'PUT' && url.origin === self.location.origin && url.pathname === PREFERENCES_PATH) {
    event.waitUntil(delay(PREFERENCES_SYNC_DELAY_MS).then(() => runSync()));
    return;
  }
  if (!shouldHandle(request, url)) return;
  event.respondWith(networkFirst(event, request, url));
});
