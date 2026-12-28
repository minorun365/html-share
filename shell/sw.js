// 共有くん Service Worker — スター付きと直近1週間のページを端末へ自動で保存し、オフラインでも読めるようにする
//
// 方針は「まずサーバー、切れていたら保存分」。オンライン時の見え方は今までと同じで、
// 200 が返ったときだけ写しを Cache Storage へ取る。302（Cognito ログインへ）や 403 は
// 保存しないので、認証切れの応答が居座ることはない。
//
// 保存する集合（PC・スマホそれぞれの端末で同じ規則が走る）:
//   ・スター付きのページ（ページ単位のスター。グループ見出しのスター「@stream:<key>」が付いた
//     ストリームは、その全ページを対象にする）
//   ・更新日が KEEP_DAYS 日以内のページ
//   ・「削除済み」（hiddenSources）にあるものは除く
// この集合から外れたページ（1週間を過ぎてスターも無い・一覧から消えた）は自動で捨てる。
// 開いたページはこれまでどおりその場で保存するが、集合に入っていなければ次の同期で消える。
//
// 同期の起点は list.json（manifest.json から保管庫を抜いた画面用の一覧）の取得。トップ・個別ページ・プルリフレッシュのどれも一覧を
// 読むので、アプリを開くたびに走る。スターの保存（PUT /api/preferences）の直後にも走る。
// 保存済みの版は STATE_URL の JSON（{ slug: date }）に持ち、変わっていないページは取り直さない。
// 1ページ終えるごとに書くので、途中でブラウザに止められても次回は続きから進む。
//
// 一覧に印は付けない。
//
// キャッシュ名は固定。Service Worker を更新しても保存済みのページを消さない
// （版を上げて消したいときだけ v2 にする）。
const CACHE_NAME = 'mybriefs-offline-v1';
// 個人アドレスでログインしたときの一覧のページは、別の保管庫へ入れる。URL は仕事と同じ /pages/<slug>/ なので、
// 保管庫を分けておかないと、片方の一覧で「対象外」と判定したときにもう片方の写しまで捨ててしまう。
// 閲覧時は caches.match（全保管庫を探す）で引くので、どちらに入っていても読める
const ME_CACHE_NAME = 'mybriefs-offline-me-v1';
const OFFLINE_URL = '/offline.html';
const STATE_URL = '/__offline-state__.json';
const KEEP_DAYS = 7;
const STREAM_STAR_PREFIX = '@stream:'; // 一覧のグループ見出しに付けるスター（トップの画面と同じ表記）
// 個別ページと一覧が読む共通スクリプト。開かなくても保存しておき、オフラインで起動できるようにする
const SHELL_URLS = [
  // メモは電波の無いところで書くのが主な使い道なので、開いたことがなくても起動できるよう先に保存する
  '/', OFFLINE_URL, '/memo/index.html', '/page-list.js', '/mobile-page-shell.js',
  '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js',
];
// 閲覧面に一覧とメモは無い（下の syncOffline が ON_CONTENT のとき外す）
const ADMIN_ONLY_SHELL_URLS = ['/', '/memo/index.html'];
const HEAVY_BYTES = 8 * 1024 * 1024; // 画像などの合計がこれを超えるページは、スターを付けた物だけ保存する
const HEAVY_MARK = '#heavy';
const SYNC_INTERVAL_MS = 10 * 60 * 1000; // 閲覧面で、ページを開くたびに一覧と表示設定を取り直さない
const PAGE_CONCURRENCY = 3;    // 同時に取るページ数
const ASSET_CONCURRENCY = 4;   // 1ページの中で同時に取る画像などの数
const SYNC_BUDGET_MS = 4 * 60 * 1000; // これを超えたら一旦やめる（ブラウザが SW を止める前に切り上げる。続きは次回）
const PREFERENCES_SYNC_DELAY_MS = 1500; // スター保存の PUT が終わるのを待ってから同期する
// 仲介しないもの。API とログイン、共有URL（本人用の画面だけを対象にする）。
// /_in/ と /sign は閲覧面を分けたインスタンスの受け渡しと署名（下の SPLIT）。写しに取ってはいけない
const PASS_PREFIXES = ['/api/', '/auth/', '/s/', '/shared/', '/public/', '/whoami', '/login.html', '/_in/', '/sign'];

// ── 閲覧面を分けたインスタンス（cdk.json の context.contentDomainName） ──
// ページは管理面（一覧・メモ・API）と別のホストで配る。同じ sw.js が両方のホストで別々に登録され、
//   管理面の SW … 一覧・メモ・画面部品を保存する。ページは保存しない（中身を配っていない）。
//                  電波が無いときに /pages/<ページ>/ を開かれたら、閲覧面の同じページへ送る
//   閲覧面の SW … ページ（/<ページ>/…）を保存する。保存する集合の決め方は今までと同じ
// build.mjs が2つの入口を差し込む。分けていないインスタンスは差し込まないので SPLIT は false で、
// この下の分岐はどれも今までどおりの側を通る
const ADMIN_ORIGIN = '__ADMIN_ORIGIN__';
const CONTENT_ORIGIN = '__CONTENT_ORIGIN__';
const SPLIT = /^https?:\/\//.test(ADMIN_ORIGIN) && /^https?:\/\//.test(CONTENT_ORIGIN);
const ON_CONTENT = SPLIT && self.location.origin === CONTENT_ORIGIN;
const ON_ADMIN_SPLIT = SPLIT && !ON_CONTENT;
// ページのフォルダの置き場。閲覧面では /pages/ の階層が無い
const PAGE_BASE = ON_CONTENT ? '/' : '/pages/';
const PAGE_KEY = ON_CONTENT ? /^\/([^/]+)\// : /^\/pages\/([^/]+)\//;
// 表示設定（スター・削除済み）は管理面の API にある。閲覧面からは別オリジンとして、ログインの Cookie を付けて読む
const PREFERENCES_BASE = ON_CONTENT ? ADMIN_ORIGIN : '';
// 保存した画面を先に返し、裏で新しい物へ替えるか（build.mjs の swSource が差し込む。アカウントが1つのインスタンスだけ）
const INSTANT_SHELL = '__INSTANT_SHELL__' === 'on';
const INSTANT_FILES = ['/page-list.js', '/mobile-page-shell.js', '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js', '/brief.css'];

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
        .filter((key) => key.startsWith('mybriefs-offline-') && key !== CACHE_NAME && key !== ME_CACHE_NAME)
        .map((key) => caches.delete(key)),
    );
    // 閲覧面を分けたインスタンスの管理面：分ける前に保存したページの写しを捨てる。
    // 残すと電波が無いときに管理面のオリジン（ログインの Cookie と API がある側）でページのスクリプトが動き、
    // ホストを分けた意味が無くなる。ページの写しは閲覧面の SW が持つ
    if (ON_ADMIN_SPLIT) await dropAdminPageCopies();
    await self.clients.claim();
  })());
  // 新しい規則で保存し直す。waitUntil には載せない（有効化が終わるまで fetch を受けられず、画面が止まる）。
  // 走っている間は、次に来た fetch イベントの waitUntil へ相乗りして SW を生かす（下の fetch 参照）
  runSync();
});

/** 管理面の全保管庫から /pages/ の写しを消す（閲覧面を分けたインスタンスの管理面だけで呼ぶ） */
async function dropAdminPageCopies() {
  const keys = (await caches.keys()).filter((key) => key.startsWith('mybriefs-offline-'));
  await Promise.all(keys.map(async (key) => {
    const cache = await caches.open(key);
    const requests = await cache.keys();
    await Promise.all(requests
      .filter((request) => new URL(request.url).pathname.startsWith('/pages/'))
      .map((request) => cache.delete(request)));
    if (key === CACHE_NAME || key === ME_CACHE_NAME) await cache.delete(STATE_URL);
  }));
}

/** 保存キー。トップは ?k=… の有無で別物にならないよう検索文字列を落とす。/ は /index.html に寄せる */
function cacheKey(url) {
  const u = new URL(url);
  if (u.pathname.endsWith('/')) u.pathname += 'index.html';
  if (u.pathname === '/index.html' || u.pathname === '/review/index.html' || u.pathname === '/memo/index.html' || u.pathname === '/apps/index.html') u.search = '';
  u.hash = '';
  return u.href;
}

function shouldHandle(request, url) {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/sw.js') return false;
  return !PASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix));
}

/** 200 の同一オリジン応答だけ保存する。リダイレクト後の応答（ログイン画面）は保存しない */
function isCacheable(response) {
  return response.ok && response.type === 'basic' && !response.redirected;
}

// ── 自動保存（スター付き＋直近 KEEP_DAYS 日） ────────────────────────────────

let syncRunning = null;   // 走行中の同期。二重に走らせず、重なった要求は「もう1周」にまとめる
let syncAgain = false;
let lastSyncAt = 0;

/** 同期を1本だけ走らせる。走行中なら終わったあとにもう1周する */
function runSync(manifestResponse = null) {
  if (syncRunning) {
    syncAgain = true;
    return syncRunning;
  }
  lastSyncAt = Date.now();
  syncRunning = (async () => {
    try {
      do {
        syncAgain = false;
        await syncOffline(manifestResponse);
        manifestResponse = null;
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
    // 別オリジン（閲覧面から見た管理面の API）は、ログインの Cookie を付けて読む。応答の型は cors になる
    const crossOrigin = !response && new URL(url, self.location.origin).origin !== self.location.origin;
    const res = response ?? await fetch(url, { cache: 'no-store', credentials: crossOrigin ? 'include' : 'same-origin' });
    if (crossOrigin ? !(res.ok && res.type === 'cors' && !res.redirected) : !isCacheable(res)) return null;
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
function selectTargets(manifest, preferences, now = Date.now()) {
  const values = preferences.starredSources ?? [];
  const starredPages = new Set(values.filter((value) => !value.startsWith(STREAM_STAR_PREFIX)));
  const starredStreams = new Set(values.filter((value) => value.startsWith(STREAM_STAR_PREFIX))
    .map((value) => value.slice(STREAM_STAR_PREFIX.length)));
  const hidden = new Set(preferences.hiddenSources ?? []);
  // グループのキーはトップの画面と同じ決め方（stream が無ければ repository）
  const isStarred = (page) => starredPages.has(page.source) || starredStreams.has(page.stream ?? page.repository);
  const cutoff = now - KEEP_DAYS * 24 * 60 * 60 * 1000;
  return (manifest.pages ?? [])
    .filter((page) => page.slug && !hidden.has(page.source))
    .filter((page) => isStarred(page) || Date.parse(page.date) >= cutoff)
    .sort((a, b) => (Number(isStarred(b)) - Number(isStarred(a)))
      || String(b.date).localeCompare(String(a.date)))
    .map((page) => ({ ...page, starred: isStarred(page) }));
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

/**
 * ページの HTML が同じフォルダから参照するもの（画像・同梱スクリプト）を集める。
 * build の html-refs.mjs と同じく、タグの内側の src / href だけを見る（本文のコード例を拾わない）。
 * ルート直下（/page-list.js 等）は SHELL_URLS で別に保存するので、ここでは相対参照だけ
 */
function localRefs(html, baseUrl) {
  const refs = new Set();
  const start = /<[a-zA-Z/!][^\s>]*/g;
  const attr = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let match;
  while ((match = start.exec(html)) !== null) {
    let i = start.lastIndex;
    let quote = null;
    while (i < html.length) {
      const c = html[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
      i += 1;
    }
    const tag = html.slice(match.index, i);
    start.lastIndex = i;
    for (const [, raw] of tag.matchAll(attr)) {
      const value = raw.trim();
      if (!value || /^(https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/|\/)/i.test(value)) continue;
      const rel = value.split('#')[0];
      if (!rel || rel.split('?')[0].split('/').includes('..')) continue;
      let resolved;
      try {
        resolved = new URL(rel, baseUrl);
      } catch {
        continue;
      }
      if (resolved.origin !== self.location.origin) continue;
      resolved.hash = '';
      if (resolved.href === baseUrl) continue;
      refs.add(resolved.href);
    }
  }
  return [...refs];
}

/**
 * 取って保存する。保存済みなら版（ETag）を添えて聞き、変わっていなければ中身は送られてこない（304）。
 * 返すのは中身の入った応答。取れなければ null
 */
async function fetchInto(cache, url) {
  const key = cacheKey(url);
  const saved = await cache.match(key);
  const etag = saved?.headers?.get('etag');
  const response = await fetch(url, etag
    ? { credentials: 'same-origin', cache: 'no-store', headers: { 'If-None-Match': etag } }
    : { credentials: 'same-origin' });
  if (saved && response.status === 304) return saved;
  if (!isCacheable(response)) return null;
  await cache.put(key, response.clone());
  return response;
}

/** 画像などの合計が重いか。数が少ないページは調べずに軽いとみなす */
async function isHeavy(refs) {
  if (refs.length <= 10) return false;
  let total = 0;
  await eachLimited(refs, ASSET_CONCURRENCY, async (url) => {
    if (total > HEAVY_BYTES) return;
    const head = await fetch(url, { method: 'HEAD', credentials: 'same-origin' });
    total += Number(head.headers.get('content-length') || 0);
  });
  return total > HEAVY_BYTES;
}

/** 1ページぶん（HTML と同梱物）を保存する。版が同じなら何もしない */
async function storePage(cache, page, state, starred) {
  const indexUrl = new URL(`${PAGE_BASE}${page.slug}/index.html`, self.location.origin).href;
  const saved = state[page.slug];
  if (!starred && saved === `${page.date}${HEAVY_MARK}`) return false;
  if (saved === page.date && await cache.match(indexUrl)) return false;
  const response = await fetchInto(cache, indexUrl);
  if (!response) return false;
  const html = await response.text();
  const refs = localRefs(html, indexUrl);
  if (!starred && await isHeavy(refs)) {
    state[page.slug] = `${page.date}${HEAVY_MARK}`;
    await writeState(cache, state);
    return false;
  }
  await eachLimited(refs, ASSET_CONCURRENCY, (url) => fetchInto(cache, url));
  state[page.slug] = page.date;
  await writeState(cache, state);
  return true;
}

/** 対象から外れたページ（1週間を過ぎてスターも無い・一覧から消えた）の写しを捨てる */
async function pruneOutsideTargets(cache, targetSlugs, state) {
  const keys = await cache.keys();
  await Promise.all(keys.map(async (request) => {
    const match = new URL(request.url).pathname.match(PAGE_KEY);
    if (match && !targetSlugs.has(match[1])) await cache.delete(request);
  }));
  for (const slug of Object.keys(state)) {
    if (!targetSlugs.has(slug)) delete state[slug];
  }
}

async function syncOffline(manifestResponse) {
  const startedAt = Date.now();
  const manifest = await fetchJson('/list.json', manifestResponse);
  if (!manifest) return; // オフライン・未ログイン。保存済みの分には触らない
  // 一覧はいま見ている側（仕事か個人）のもの。表示設定と保管庫もその側を使う
  const isMe = manifest.account === 'me';
  // 管理面はページを配っていないので、ページは保存しない。分ける前の写しが残っていれば捨てる（activate の取りこぼし対策）
  if (ON_ADMIN_SPLIT) {
    await dropAdminPageCopies();
    const adminShell = await caches.open(CACHE_NAME);
    await eachLimited(SHELL_URLS, ASSET_CONCURRENCY, (url) => fetchInto(adminShell, new URL(url, self.location.origin).href));
    return;
  }
  const preferences = await fetchJson(`${PREFERENCES_BASE}${isMe ? '/api/preferences?account=me' : '/api/preferences'}`);
  if (!preferences) return; // スターが分からないまま捨てると、スター付きを消しかねない

  const cache = await caches.open(isMe ? ME_CACHE_NAME : CACHE_NAME);
  const state = await readState(cache);
  const targets = selectTargets(manifest, preferences);
  const targetSlugs = new Set(targets.map((page) => page.slug));

  // 先に捨てて容量を空けてから取る
  await pruneOutsideTargets(cache, targetSlugs, state);
  await writeState(cache, state);

  const shellCache = await caches.open(CACHE_NAME);
  const shellUrls = ON_CONTENT ? SHELL_URLS.filter((url) => !ADMIN_ONLY_SHELL_URLS.includes(url)) : SHELL_URLS;
  await eachLimited(shellUrls, ASSET_CONCURRENCY, (url) => fetchInto(shellCache, new URL(url, self.location.origin).href));

  let stopped = false;
  await eachLimited(targets, PAGE_CONCURRENCY, async (page) => {
    if (stopped || Date.now() - startedAt > SYNC_BUDGET_MS) {
      stopped = true;
      return;
    }
    await storePage(cache, page, state, page.starred);
  });
  if (stopped) syncAgain = true; // 切り上げた分は次の周で続ける
}

// ── 閲覧（まずサーバー、切れていたら保存分） ────────────────────────────────

/** ログアウトしていたら保存した画面を捨て、変わっていたら入れ替えて開いている画面へ知らせる */
async function refreshShell(cache, key, saved) {
  const response = await fetch(key, { credentials: 'same-origin', cache: 'no-cache', redirect: 'manual' });
  if (response.type === 'opaqueredirect') { await cache.delete(key); return; }
  if (!isCacheable(response)) return;
  const changed = response.headers.get('etag') !== saved.headers.get('etag');
  await cache.put(key, response);
  if (!changed) return;
  for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage({ type: 'shell-updated' });
}

/** 保存した画面を先に返す。無ければ null */
async function savedShell(event, request, url) {
  const home = request.mode === 'navigate' && !ON_CONTENT && (url.pathname === '/' || url.pathname === '/index.html');
  if (!INSTANT_SHELL || !(home || INSTANT_FILES.includes(url.pathname))) return null;
  const cache = await caches.open(CACHE_NAME);
  const key = cacheKey(url);
  const saved = await cache.match(key);
  // 「更新」や再読み込みのときは、保存分を返さず最新を取る
  if (!saved || request.cache === 'reload' || request.cache === 'no-cache') return null;
  event.waitUntil(refreshShell(cache, key, saved).catch(() => {}));
  return saved;
}

/** 保存済みの画像は、変わっていないことだけ確かめて保存分を返す */
async function reuseImage(request, key) {
  if (request.destination !== 'image') return null;
  const saved = await caches.match(key);
  const etag = saved?.headers?.get('etag');
  if (!etag) return null;
  const response = await fetch(request.url, { credentials: 'same-origin', cache: 'no-store', headers: { 'If-None-Match': etag } });
  return response.status === 304 ? saved : response;
}

async function networkFirst(event, request, url) {
  const instant = await savedShell(event, request, url);
  if (instant) return instant;
  const key = cacheKey(url);
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await reuseImage(request, key) ?? await fetch(request);
    if (isCacheable(response)) {
      event.waitUntil(cache.put(key, response.clone()).catch(() => {}));
      // ?account= を付けて名指しした一覧（個別ページのドロワー）では同期しない。いま見ている側と違うことがある
      // 閲覧面を分けたインスタンスでは、ここでは走らせない。画面が落ち着いてから送ってくる offline-sync を起点にする
      if (!SPLIT && url.pathname === '/list.json' && !url.search) {
        event.waitUntil(runSync(response.clone()));
      }
    }
    return response;
  } catch (error) {
    // 閲覧面を分けたインスタンスの管理面：ページは管理面の保存分から返さない（管理面のオリジンでページのスクリプトを動かさない）。
    // 電波が無いときにページを開かれたら、閲覧面の同じページへ送る（オンラインなら関所が本人確認のうえで送る）
    if (ON_ADMIN_SPLIT && url.pathname.startsWith('/pages/')) {
      const page = request.mode === 'navigate' && url.pathname.match(/^\/pages\/([a-z0-9-]+)(\/.*)?$/);
      if (page) return Response.redirect(`${CONTENT_ORIGIN}/${page[1]}${page[2] || '/'}`, 302);
      throw error;
    }
    const cached = await caches.match(key);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const offline = await caches.match(OFFLINE_URL);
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
  if (request.method === 'PUT' && url.origin === self.location.origin && url.pathname === '/api/preferences') {
    event.waitUntil(delay(PREFERENCES_SYNC_DELAY_MS).then(() => runSync()));
    return;
  }
  if (!shouldHandle(request, url)) return;
  event.respondWith(networkFirst(event, request, url));
});

// 一覧とページが、表示の落ち着いたあとに同期を頼む
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'offline-sync') {
    if (ON_CONTENT && Date.now() - lastSyncAt < SYNC_INTERVAL_MS) return;
    event.waitUntil(runSync());
  }
});
