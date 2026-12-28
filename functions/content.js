// CloudFront Function (viewer-request) — 閲覧面（ページだけを配るホスト）のアクセス制御
//
// cdk.json の context.contentDomainName を書いたインスタンスだけが使う。書いていないインスタンスには
// 配信ごと作らないので、既存の関所（functions/auth.js）のコードは1バイトも変わらない。
//
// 閲覧面は、AI が作ったページを一覧・API・ログインの Cookie と別のホストへ置くための配信。
// やっているのはホストを分けることだけで、ページは今までどおり普通のページとして動く（枠にも入れないし、
// sandbox でも閉じ込めない）。ページの中のスクリプトから見ると、管理面のインボックス・メモ・端末の登録・
// ログインの Cookie は別オリジンになり、読むことも呼ぶこともできない。
//
// 本人は枠（iframe）を挟まず、閲覧面のURL（https://<閲覧面>/<ページ>/）を直接開く。
//
// ⚠️ この関数が読む Cookie は、閲覧面だけの閲覧用 Cookie（VIEW_COOKIE）1つ。管理面のログイン（mb_auth など）は
//    ホストが違うので届かないし、受け付ける処理も書かない。閲覧用 Cookie で出来るのは、ページと、ページの上の
//    バーが使う一覧（list.json）を読むことだけ。インボックス・メモ・API・署名鍵は閲覧面に無い。
// ⚠️ このコメントにプレースホルダ文字列そのものを書かないこと（auth.js と同じ理由）。
//
// 判定の順序:
//   0. robots.txt・プレビュー画像・アイコン・表示の共通スクリプト … 無条件で許可（auth.js と同じ）
//   1. 受け渡し … /_in/<アカウント>/<期限>/<署名>/<ページ>/…。管理面の関所が本人確認のあとに送ってくる60秒有効のURL。
//      閲覧用 Cookie を渡して、きれいなURL（/<ページ>/…）へ送り直す
//   2. 期限付き共有 … /s/<公開範囲>/<期限>/<署名>/<ページ>/…（auth.js の handleTimedShare と同じ規則）
//   3. 誰でも … /public/ 配下
//   4. 同僚 … /shared/ 配下 かつ 社内 IP
//   5. バーの部品と一覧 … /page-list.js・/mobile-page-shell.js は誰でも（中身はコードだけ）。
//      /list.json・/session.json は閲覧用 Cookie のアカウントの物だけ返す
//   6. 本人のページ … /<ページ>/…。閲覧用 Cookie が有効で、ページの持ち主のアカウントを含むときだけ通す。
//      無ければ管理面の /pages/<ページ>/ へ送る（ログインを確認して 1. へ戻ってくる）
//   7. それ以外 → 404

import crypto from 'crypto';
import cf from 'cloudfront';

// ページの持ち主（slug → 'me'）・止めた共有（rv:<slug>）・延ばした共有（ex:…）。管理面の関所と同じ表を読む
var owners = cf.kvs();
var SHARE_KEY = '__SHARE_KEY__';
// 署名鍵を替えたインスタンス（インスタンスの .signing-key）だけ、替える前の鍵（.share-salt）で署名した共有URLを通す。
// 通すのは、期限が OLD_SHARE_UNTIL（替えた日から90日＋1時間）までのURLだけ。共有URLの期限は最長90日なので、
// 替える前に配ったURLはすべてこの範囲に入る。それより先の期限のURLは、古い鍵では新しく作れない。
// 期限が切れたあとは「もう一度見たい」の画面へ送るだけで、ページは開かない。
// 本人のログイン・閲覧用 Cookie・受け渡しは、古い鍵では通さない。替えていないインスタンスでは空で、何も通さない
var OLD_SHARE_KEY = '__OLD_SHARE_KEY__';
var OLD_SHARE_UNTIL = __OLD_SHARE_UNTIL__;
// 管理面の入口。本人確認のやり直し先で、期限切れの共有URLの「もう一度見たい」の画面もここにある
var ADMIN_ORIGIN = '__ADMIN_ORIGIN__';
var ME_STORE = '/me';
var SHELL_SCRIPTS = [
  '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js',
  // ページの上のバー（ホーム・「…」）の部品。コードだけで、一覧の中身も鍵も持たない
  '/page-list.js', '/mobile-page-shell.js',
  // オフライン表示（閲覧面のページを端末へ保存する Service Worker と、未保存のときの画面）
  '/sw.js', '/offline.html',
  // ページの既定スタイルシート（参照へ置き換えたインスタンスだけ置く）
  '/brief.css',
];
var SHARED_PREFIX = '/shared/';
var PUBLIC_PREFIX = '/public/';
var OG_PREFIX = '/og/';
var ICON_PREFIX = '/icons/';
var ICON_ROOT = /^\/(favicon\.ico|apple-touch-icon[a-z0-9-]*\.png)$/;
var ALLOWED_RANGES = __RANGES__;
var OPEN_INTERNAL_SHARES = __OPEN_INTERNAL_SHARES__;
// 閲覧用 Cookie。__Host- を付けると、ブラウザは Domain 指定のない・Path=/ の・Secure な Cookie しか受け付けない。
// 同じ会社ドメインの別のホスト（兄弟のアプリ）から、同じ名前の Cookie を上書きされない
var VIEW_COOKIE = '__Host-kv';
// 閲覧用 Cookie の期限（秒）。切れたら管理面へ送り、ログインが生きていれば見えない往復で作り直す
var VIEW_SECONDS = 28800;
// 本人の閲覧を CloudFront の署名付き Cookie で守るインスタンス（cdk.json の context.signedViews）。
// ページを配る振る舞いには trustedKeyGroups が付いていて、Cookie の検証は CloudFront が行う。
// ここでは Cookie があるかだけを見て、無ければ管理面へ送る（受け渡しは functions/view-handoff.mjs）
var SIGNED_VIEW = __SIGNED_VIEW__;
// 受け渡しのURLの期限の上限（秒）。発行側（functions/view-bridge.js）は 60 秒で出す
var HANDOFF_MAX_SECONDS = 120;
// ページの名前として使えないパス（この関数や管理面が別の意味で使う）
var RESERVED = ['s', 'public', 'shared', 'og', 'icons', 'me', 'u', 'pages', 'auth', 'api', 'review', 'memo', 'next', 'switch'];

function page(statusCode, statusDescription, body) {
  return {
    statusCode: statusCode,
    statusDescription: statusDescription,
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: { encoding: 'text', data: body },
  };
}

function json(data) {
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'application/json; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: { encoding: 'text', data: JSON.stringify(data) },
  };
}

function deny(message) {
  return page(403, 'Forbidden',
    '<!doctype html><meta charset="utf-8"><title>403</title>'
    + '<body style="font-family:system-ui,sans-serif;padding:3rem;text-align:center;color:#334">'
    + '<h1 style="font-size:1.4rem">403 Forbidden</h1><p>' + message + '</p>');
}

function notFound() {
  return page(404, 'Not Found',
    '<!doctype html><meta charset="utf-8"><title>404</title>'
    + '<body style="font-family:system-ui,sans-serif;padding:3rem;text-align:center;color:#334">'
    + '<h1 style="font-size:1.4rem">404 Not Found</h1>');
}

function redirectTo(location) {
  return {
    statusCode: 302,
    statusDescription: 'Found',
    headers: {
      location: { value: location },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
  };
}

function ipToInt(ip) {
  var parts = ip.split('.');
  if (parts.length !== 4) return -1; // IPv6 は許可しない
  var n = 0;
  for (var i = 0; i < 4; i++) {
    var v = parseInt(parts[i], 10);
    if (isNaN(v) || v < 0 || v > 255 || String(v) !== parts[i]) return -1;
    n = n * 256 + v;
  }
  return n;
}

function isInternalIp(ip) {
  var n = ipToInt(ip);
  if (n < 0) return false;
  for (var i = 0; i < ALLOWED_RANGES.length; i++) {
    if (n >= ALLOWED_RANGES[i][0] && n <= ALLOWED_RANGES[i][1]) return true;
  }
  return false;
}

var CRAWLER = /slackbot|twitterbot|skypeuripreview|facebookexternalhit|linkedinbot|discordbot|whatsapp|telegrambot|embedly|redditbot|pinterest/i;

function isCrawler(request) {
  var headers = request.headers;
  if (!headers) return false;
  var ua = headers['user-agent'];
  return !!ua && CRAWLER.test(ua.value);
}

/** 社内限定リンク共通のプレビュー。ページの中身は1文字も含めない（auth.js の ogpStub と同じ決まり） */
function ogpStub() {
  var title = '# HTML共有くん｜社内限定リンク';
  var desc = '__NETWORK_NAME_WIDE__から開いてください。'
    + '開けないときはVPN接続をご確認ください。';
  return page(200, 'OK',
    '<!doctype html><html lang="ja"><head><meta charset="utf-8">'
    + '<title>' + title + '</title>'
    + '<meta property="og:type" content="website">'
    + '<meta property="og:site_name" content="# HTML共有くん">'
    + '<meta property="og:title" content="' + title + '">'
    + '<meta property="og:description" content="' + desc + '">'
    + '<meta property="og:image" content="__SHARE_ORIGIN__/og/internal.jpg?v=__OG_INTERNAL_VER__">'
    + '<meta name="twitter:card" content="summary">'
    + '<meta property="og:image:width" content="600">'
    + '<meta property="og:image:height" content="600">'
    + '</head><body></body></html>');
}

async function isRevoked(slug) {
  try {
    return (await owners.get('rv:' + slug)) === '1';
  } catch (e) {
    return false;
  }
}

async function isExtended(mode, expiresRaw, slug, now) {
  try {
    var raw = await owners.get('ex:' + mode + ':' + expiresRaw + ':' + slug);
    var until = parseInt(raw, 10);
    return isFinite(until) && until > now && until <= now + 90 * 86400 + 3600;
  } catch (e) {
    return false;
  }
}

/**
 * 共有URLを配ったページを別の共有くんへ移したとき、転送先（KeyValueStore の fw:<範囲>:<元の期限>:<slug>）。
 * 値は「<転送をやめる時刻> <転送先の https URL>」。転送先は持ち主側で発行し直した共有URLで、期限は最長90日
 */
async function forwardOf(mode, expiresRaw, slug, now) {
  try {
    var raw = await owners.get('fw:' + mode + ':' + expiresRaw + ':' + slug);
    var parts = String(raw).split(' ');
    var until = parseInt(parts[0], 10);
    var target = parts[1] || '';
    if (!(isFinite(until) && until > now && until <= now + 90 * 86400 + 3600)) return null;
    return /^https:\/\/[a-z0-9.-]+\/s\/[ip]\/[0-9]{10}\/[a-f0-9]{64}\/[a-z0-9-]+\/index\.html$/.test(target) ? target : null;
  } catch (e) {
    return null;
  }
}

async function isMePage(slug) {
  try {
    return (await owners.get(slug)) === 'me';
  } catch (e) {
    return false;
  }
}

/** ページ内パスが、そのページのフォルダの外へ出ないか */
function unsafeRest(rest) {
  return rest.indexOf('..') !== -1 || /%(?:2e|2f|5c)/i.test(rest);
}

function sign(payload) {
  return crypto.createHmac('sha256', SHARE_KEY).update(payload).digest('hex');
}

/** 共有URLの署名が本物か。いまの鍵か、替える前の鍵（期限が OLD_SHARE_UNTIL までのURLだけ） */
function validShareSignature(signature, payload, expiresAt) {
  if (signature === sign(payload)) return true;
  return !!OLD_SHARE_KEY && isFinite(expiresAt) && expiresAt <= OLD_SHARE_UNTIL
    && signature === crypto.createHmac('sha256', OLD_SHARE_KEY).update(payload).digest('hex');
}

/**
 * 閲覧用 Cookie が示すアカウント。'w'（仕事）・'m'（個人）・'wm'（両方）。無効なら ''。
 * 署名対象は viewer:<アカウント>:<期限>。管理面のログイン Cookie（owner:v1:…）とも共有URLとも頭が違うので、
 * 互いに流用できない。
 */
function viewAccounts(request) {
  if (SIGNED_VIEW) return request.cookies && request.cookies['CloudFront-Key-Pair-Id'] ? 'w' : '';
  var cookie = request.cookies && request.cookies[VIEW_COOKIE];
  if (!cookie) return '';
  var match = cookie.value.match(/^(w|m|wm)\.([0-9]{10})\.([a-f0-9]{64})$/);
  if (!match) return '';
  var expiresAt = parseInt(match[2], 10);
  var now = Math.floor(Date.now() / 1000);
  if (!isFinite(expiresAt) || expiresAt <= now || expiresAt > now + VIEW_SECONDS + 60) return '';
  return match[3] === sign('viewer:' + match[1] + ':' + match[2]) ? match[1] : '';
}

/**
 * 受け渡し /_in/<アカウント>/<期限>/<署名>/<ページ>/<ページ内パス>。
 * 管理面の関所（functions/view-bridge.js）が本人確認のあとに送ってくる。署名対象は handoff:<アカウント>:<期限>:<ページ>。
 * 閲覧用 Cookie を渡し、受け渡しの署名が残らないきれいなURLへ送り直す。
 *
 * Cookie は HttpOnly なので、ページの中のスクリプトからは読めない。
 */
function handleHandoff(request) {
  var match = request.uri.match(/^\/_in\/(w|m|wm)\/([0-9]{10})\/([a-f0-9]{64})\/([a-z0-9-]+)(\/.*)?$/);
  if (!match) return notFound();
  var rest = match[5] || '/';
  if (unsafeRest(rest)) return deny('URLが不正です。');
  if (match[3] !== sign('handoff:' + match[1] + ':' + match[2] + ':' + match[4])) return deny('URLが不正です。');

  var expiresAt = parseInt(match[2], 10);
  var now = Math.floor(Date.now() / 1000);
  if (!isFinite(expiresAt) || expiresAt > now + HANDOFF_MAX_SECONDS) return deny('URLが不正です。');
  // 期限切れは、管理面からやり直す（ブラウザの「戻る」で古い受け渡しのURLを開いたときなど）
  if (expiresAt <= now) return redirectTo(ADMIN_ORIGIN + '/pages/' + match[4] + rest);

  var until = String(now + VIEW_SECONDS);
  var response = redirectTo('/' + match[4] + rest);
  response.cookies = {};
  response.cookies[VIEW_COOKIE] = {
    value: match[1] + '.' + until + '.' + sign('viewer:' + match[1] + ':' + until),
    attributes: 'Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=' + VIEW_SECONDS,
  };
  return response;
}

/** 本人のページ /<ページ>/<ページ内パス>。持ち主のアカウントの閲覧用 Cookie があるときだけ通す */
async function handleOwnerPage(request, slug, rest) {
  if (unsafeRest(rest)) return deny('URLが不正です。');
  var accounts = viewAccounts(request);
  var owner = 'work';
  try {
    var value = await owners.get(slug);
    if (value === 'me' || value === 'both') owner = value;
  } catch (e) {
    owner = 'work';
  }
  var allowed = owner === 'both' ? accounts !== ''
    : accounts.indexOf(owner === 'me' ? 'm' : 'w') !== -1;
  // 管理面がログインと持ち主を確認して、受け渡しのURLで戻してくる
  if (!allowed) return redirectTo(ADMIN_ORIGIN + '/pages/' + slug + rest);
  request.uri = (owner === 'me' ? ME_STORE : '') + '/pages/' + slug + rest;
  return request;
}

/** 期限付き共有（auth.js の handleTimedShare と同じ規則。違いは本人の Cookie を見ないことだけ） */
async function handleTimedShare(request, viewerIp) {
  var match = request.uri.match(
    /^\/s\/([ip])\/([0-9]{10})\/([a-f0-9]{64})\/([a-z0-9-]+)(\/.*)?$/,
  );
  if (!match) return deny('共有URLが不正です。');

  var mode = match[1];
  var expiresRaw = match[2];
  var signature = match[3];
  var slug = match[4];
  var rest = match[5] || '/index.html';
  if (unsafeRest(rest)) return deny('共有URLが不正です。');

  var expiresAt = parseInt(expiresRaw, 10);
  if (!validShareSignature(signature, mode + ':' + expiresRaw + ':' + slug, expiresAt)) return deny('共有URLが不正です。');

  var now = Math.floor(Date.now() / 1000);
  if (!isFinite(expiresAt) || expiresAt <= now) {
    if (await isRevoked(slug)) return deny('この共有URLは無効になりました。');
    var extended = await isExtended(mode, expiresRaw, slug, now);
    if (!extended) {
      // 「もう一度見たい」の画面と受け口は、管理面のログイン係の Lambda（auth-handler.mjs の reshare）
      // 別の共有くんへ移したページは、持ち主側で発行し直した共有URLへ送る（scripts/share-forward.mjs）
      var forward = await forwardOf(mode, expiresRaw, slug, now);
      if (forward) return redirectTo(forward);
      return redirectTo(ADMIN_ORIGIN + '/auth/reshare?u=' + mode + '/' + expiresRaw + '/' + signature + '/' + slug);
    }
  } else if (expiresAt > now + 90 * 86400 + 3600) {
    return deny('この共有URLは有効期限の上限（90日）を超えています。');
  }

  if (await isRevoked(slug)) return deny('この共有URLは無効になりました。');

  // 期限前に別の共有くんへ移したページも、配ったURLのまま持ち主側の共有URLへ送る
  if (expiresAt > now) {
    var moved = await forwardOf(mode, expiresRaw, slug, now);
    if (moved) return redirectTo(moved);
  }

  // 共有URLの判定では閲覧用 Cookie を見ない。社内限定リンクは本人でも社内IPからだけ開ける。
  // 本人が社外から見るときは、本人のURL（/<ページ>/）を開く
  if (mode === 'i' && !isInternalIp(viewerIp)
    && OPEN_INTERNAL_SHARES.indexOf(expiresRaw + ':' + slug) === -1) {
    if (isCrawler(request)) return ogpStub();
    return deny('__NETWORK_NAME__からアクセスしてください。');
  }

  request.uri = ((await isMePage(slug)) ? ME_STORE : '') + '/pages/' + slug + rest;
  return request;
}

/**
 * リンクプレビューの画像を LINE にだけ横長で返す。
 * 基本は正方形（X と PC の Slack で小さいカードになる）。LINE のカードは枠が横長で、正方形だと左右がグレーで埋まる。
 * LINE は画像も facebookexternalhit/1.1;line-poker/1.0 と名乗って取りに来る。
 */
function ogImage(request) {
  var ua = request.headers && request.headers['user-agent'];
  if (ua && /line-poker/i.test(ua.value)) {
    request.uri = request.uri.replace(/^\/og\/(card|internal)\.jpg$/, '/og/$1-line.jpg');
  }
  return request;
}

async function handler(event) {
  var request = event.request;
  var uri = request.uri;

  if (uri === '/robots.txt') return request;

  // 受け渡しは、末尾の / を index.html へ直す前に見る（送り直す先のURLに index.html を出さない）
  if (uri.indexOf('/_in/') === 0) return handleHandoff(request);

  if (uri.charAt(uri.length - 1) === '/') {
    request.uri = uri + 'index.html';
    uri = request.uri;
  }

  if (uri.indexOf(OG_PREFIX) === 0) return ogImage(request);
  if (uri.indexOf(ICON_PREFIX) === 0 || ICON_ROOT.test(uri)) return request;
  if (SHELL_SCRIPTS.indexOf(uri) !== -1) return request;

  if (uri.indexOf('/s/') === 0) return handleTimedShare(request, event.viewer.ip);

  if (uri.indexOf(PUBLIC_PREFIX) === 0) return request;

  if (uri.indexOf(SHARED_PREFIX) === 0) {
    if (isInternalIp(event.viewer.ip)) return request;
    if (isCrawler(request)) return ogpStub();
    return deny('__NETWORK_NAME__からアクセスしてください。');
  }

  // ページの上のバーが読む一覧。閲覧用 Cookie のアカウントの物だけ返す（?account= で名指しされても、
  // ログインしていない側の一覧は返さない）。管理面の関所の requestedAccount と同じ決め方
  if (uri === '/list.json' || uri === '/session.json') {
    var accounts = viewAccounts(request);
    if (uri === '/session.json') return json({ work: accounts.indexOf('w') !== -1, me: accounts.indexOf('m') !== -1 });
    if (!accounts) return notFound();
    var asked = request.querystring && request.querystring.account && request.querystring.account.value;
    var side = asked === 'me' && accounts.indexOf('m') !== -1 ? 'm'
      : asked === 'work' && accounts.indexOf('w') !== -1 ? 'w'
        : accounts.charAt(0);
    if (side === 'm') request.uri = ME_STORE + uri;
    return request;
  }

  // 管理面と同じ形のURL（/pages/<ページ>/…）で来たら、閲覧面の形（/<ページ>/…）へ送る
  var legacy = uri.match(/^\/pages\/([a-z0-9-]+)(\/.*)$/);
  if (legacy) return redirectTo('/' + legacy[1] + legacy[2]);

  var own = uri.match(/^\/([a-z0-9-]+)(\/.*)$/);
  if (own && RESERVED.indexOf(own[1]) === -1) return handleOwnerPage(request, own[1], own[2]);

  // 一覧・個人の置き場（/me/）・相乗りの置き場（/u/）は、閲覧面からは開かせない
  return notFound();
}
