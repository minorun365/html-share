// CloudFront Function (viewer-request) — 共有くんのアクセス制御
//
// このファイルはテンプレート。CDK の synth 時に、署名鍵と社内 IP の許可レンジが
// プレースホルダへ差し込まれる。
//
// ⚠️ このコメントにプレースホルダ文字列そのものを書かないこと。
//    置換がコメント側に吸われて本体が未置換のまま通ってしまう。
//
// 判定の順序:
//   0. robots.txt … 無条件で許可（クローラーが本文より先に取りに来る）
//   1. 期限付き共有 … 署名と期限を確認し、公開範囲に応じて許可
//   2. プレビュー画像 … /og/ 配下 → 許可（クローラーは認証を持てない）
//      アイコン … /icons/ 配下・/favicon.ico・/apple-touch-icon*.png → 許可（ICON_PATHS 参照）
//   3. 本人 … Cognito認証後の期限付きセッションCookieが有効。
//      ページは持ち主（KeyValueStore）のアカウントでログインしているときだけ通す。
//      URL は仕事も個人も同じ /pages/<slug>/ で、個人のページの実体（S3 の me/ 配下）へは中で書き換える
//   4. 誰でも … /public/ 配下 → 許可（従来の無期限リンク）
//   5. 同僚 … /shared/ 配下 かつ 社内 IP → 許可（従来の無期限リンク）
//   6. それ以外 → Cognitoログインへ302
//
// 「@split-drop-begin」〜「@split-drop-end」で挟んだ部分は、閲覧面を分けたインスタンス
// （cdk.json の context.contentDomainName）では lib/my-briefs-stack.ts が取り除く。共有URL・公開ページの判定は
// 閲覧面の関所（functions/content.js）へ移り、ここへ来たアクセスは functions/view-bridge.js が閲覧面へ送る。
// 分けていないインスタンスでは印はただのコメントで、圧縮後のコードは変わらない。
//
// 注意: viewer-request はキャッシュ参照より前に走るため、
//       認証を通らないリクエストがキャッシュ済みオブジェクトを取ることはない。

import crypto from 'crypto';
import cf from 'cloudfront';

// ページの持ち主の対応表。キーは slug、値 'me' が個人のページ、'both' が両方の一覧に出すページ
// （実体は仕事の置き場所。どちらのログインでも通す）。載っていない slug は仕事のページ。
// publish（scripts/sync-owners.mjs）が更新する
var owners = cf.kvs();
var SHARE_KEY = '__SHARE_KEY__';
// 本人のログインと閲覧面への受け渡しの鍵。共有URLの鍵とは別（分けていないインスタンスでは同じ値が入る）
var SESSION_KEY = '__SESSION_KEY__';
// 署名鍵を替えたインスタンス（インスタンスの .signing-key）だけ、替える前の鍵（.share-salt）で署名した共有URLを通す。
// 通すのは、期限が OLD_SHARE_UNTIL（替えた日から90日＋1時間）までのURLだけ。共有URLの期限は最長90日なので、
// 替える前に配ったURLはすべてこの範囲に入る。それより先の期限のURLは、古い鍵では新しく作れない。
// 期限が切れたあとは「もう一度見たい」の画面へ送るだけで、ページは開かない。
// 本人のログイン・閲覧用 Cookie・受け渡しは、古い鍵では通さない。替えていないインスタンスでは空で、何も通さない
var OLD_SHARE_KEY = '__OLD_SHARE_KEY__';
var OLD_SHARE_UNTIL = __OLD_SHARE_UNTIL__;
var COOKIE_NAME = 'mb_auth';
// 個人アドレスでログインしたときの Cookie。署名の頭を 'me' にして、仕事の Cookie と流用できなくする
var ME_COOKIE_NAME = 'mb_me';
// 個人のページ・一覧・入口の実体の置き場所（S3）。URL には出さず、外から直接は開かせない
var ME_STORE = '/me';
// 両方にログインしている端末で、いまどちらの一覧を見ているか（/switch/<アカウント> が書く）
var VIEW_COOKIE_NAME = 'mb_view';
// どちらのアカウントでも使うインボックス・画面部品・署名鍵。一覧・個別ページは別判定
var COMMON_PATHS = [
  '/page-list.js', '/mobile-page-shell.js', '/sw.js', '/offline.html', '/share-config.json',
  '/app.webmanifest', '/review/index.html',
];
// 共有・公開ページも本人ページと同じ整形スクリプトをルート直下から読む。ここを認証の対象に
// すると、ページごとに複製を同梱するしかなくなる（1ページ4本 ＝ S3で4,616オブジェクト、
// 全体の62%。同期が毎回そのぶん遅くなっていた。2026-09-21 に絶対パス参照へ統一）。
// 中身はスマホ表示の整形だけで、ページの内容も一覧も持たない。
var SHELL_SCRIPTS = [
  '/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js',
  // ページの既定スタイルシート（参照へ置き換えたインスタンスだけ置く。見た目の規則だけで、中身は持たない）
  '/brief.css',
];

var SHARED_PREFIX = '/shared/';
var PUBLIC_PREFIX = '/public/';
/**
 * リンクプレビュー用の画像。Slack / Teams / X が認証を持たずに取りに来るので、
 * ここだけは誰でも引けるようにする（ログイン画面へ 302 で送られてしまうため）。
 *
 * 中身が漏れないようにしているのはファイル名のほうで、
 * <slug>-<.share-salt で作った12桁>.jpg としてある（build.mjs の injectOgp）。
 */
var OG_PREFIX = '/og/';
/**
 * ブラウザのタブとホーム画面のアイコン。中身はロゴだけなので誰でも引けるようにする。
 *
 * iPhone の「ホーム画面に追加」はアイコンを Safari 本体とは別の処理（SafariViewService）で取りに来て、
 * その処理はログインしたばかりの Cookie を持っていないことがある。認証の内側に置くと 302 になり、
 * アイコンが作られない。
 * /app.webmanifest は起動用URLにトークンを含むので、ここへ入れない。
 */
var ICON_PREFIX = '/icons/';
var ICON_ROOT = /^\/(favicon\.ico|apple-touch-icon[a-z0-9-]*\.png)$/;
var ALLOWED_RANGES = __RANGES__;
// IPを見ずに通す社内限定リンク（instance.json の openInternalShares。"期限:slug" の並び）。
// 社内IPを持たないインスタンスで出してしまった /s/i/ を、配ったURLのまま開けるようにする例外。期限が過ぎたら消す
var OPEN_INTERNAL_SHARES = __OPEN_INTERNAL_SHARES__;
// アカウントごとのメールアドレス（cdk.json の ownerEmail / personalEmail）。画面の右上の一覧に出す。
// ログインしていないアカウントのアドレスは返さない
var ACCOUNT_EMAILS = __ACCOUNT_EMAILS__;
// 相乗りユーザーの id（cdk.json の guests）。Cookie は mb_g_<id>。見られるのは /u/<id>/ 配下だけ
var GUESTS = __GUESTS__;
var GUEST_PREFIX = '/u/';
// 独自ドメイン以外の入口。ここから来たらログインの戻り先もこちらにする
var ALT_HOSTS = __ALT_HOSTS__;

function hasSession(request, cookieName, prefix) {
  var cookies = request.cookies;
  if (!cookies || !cookies[cookieName]) return false;

  var match = cookies[cookieName].value.match(/^v1\.([0-9]{10})\.([a-f0-9]{64})$/);
  if (!match) return false;

  var expiresRaw = match[1];
  var expiresAt = parseInt(expiresRaw, 10);
  if (!isFinite(expiresAt) || expiresAt <= Math.floor(Date.now() / 1000)) return false;

  var expected = crypto
    .createHmac('sha256', SESSION_KEY)
    .update(prefix + ':v1:' + expiresRaw)
    .digest('hex');
  return match[2] === expected;
}

function isOwner(request) {
  return hasSession(request, COOKIE_NAME, 'owner');
}

function isMe(request) {
  return hasSession(request, ME_COOKIE_NAME, 'me');
}

/** 相乗りユーザーとしてログインしていれば、その id */
function guestOf(request) {
  for (var i = 0; i < GUESTS.length; i++) {
    if (hasSession(request, 'mb_g_' + GUESTS[i], 'guest:' + GUESTS[i])) return GUESTS[i];
  }
  return null;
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

function hasAccount(request, account) {
  if (account === 'both') return isOwner(request) || isMe(request);
  return account === 'me' ? isMe(request) : isOwner(request);
}

/** いま見ている一覧。片方だけログインならその側、両方なら切り替えの Cookie（既定は仕事） */
function activeAccount(request) {
  var work = isOwner(request);
  var me = isMe(request);
  if (work && me) {
    var view = request.cookies && request.cookies[VIEW_COOKIE_NAME];
    return view && view.value === 'me' ? 'me' : 'work';
  }
  if (me) return 'me';
  return work ? 'work' : null;
}

/** ページの持ち主。対応表に無い（get が失敗する）ものは仕事のページとして扱う */
// @split-drop-begin
/** pages.yaml の revoke: true で止めた期限付き共有か（KeyValueStore の rv:<slug>） */
async function isRevoked(slug) {
  try {
    return (await owners.get('rv:' + slug)) === '1';
  } catch (e) {
    return false;
  }
}

/**
 * 期限切れの共有URLを本人が延ばしたか（KeyValueStore の ex:<範囲>:<元の期限>:<slug> に延ばした期限）。
 * 延ばせるのも最長90日なので、それより先の値は通さない
 */
async function isExtended(mode, expiresRaw, slug, now) {
  try {
    // CloudFront Functions は引数の中の await を書けない（SyntaxError: await in arguments）。いったん変数へ受ける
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

// @split-drop-end
async function ownerOf(slug) {
  try {
    var value = await owners.get(slug);
    if (value === 'me' || value === 'both') return value;
    return 'work';
  } catch (e) {
    return 'work';
  }
}

/** 一覧を読む画面が ?account=me のように名指ししたら、ログインしている限りその側を返す */
function requestedAccount(request) {
  var qs = request.querystring && request.querystring.account;
  var value = qs && qs.value;
  if ((value === 'me' || value === 'work') && hasAccount(request, value)) return value;
  return activeAccount(request);
}

/** 上バーの切り替え。見る側を Cookie に書いてトップへ戻す。未ログインならその側のログインへ */
function switchTo(request, account) {
  if (!hasAccount(request, account)) {
    request.uri = '/';
    return login(request, account);
  }
  var response = redirectTo('/');
  response.cookies = {};
  response.cookies[VIEW_COOKIE_NAME] = {
    value: account,
    attributes: 'Path=/; Secure; SameSite=Lax; Max-Age=31536000',
  };
  return response;
}

/** どちらのアカウントでログインしているか。画面が切り替えボタンを出すかどうかに使う */
function session(request) {
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'application/json; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: {
      encoding: 'text',
      data: JSON.stringify({
        work: isOwner(request),
        me: isMe(request),
        active: activeAccount(request),
        accounts: ['work', 'me']
          .filter(function (id) { return hasAccount(request, id); })
          .map(function (id) { return { id: id, email: ACCOUNT_EMAILS[id] || '' }; }),
      }),
    },
  };
}

/** account を渡すと、ログイン画面にそのアカウントのメールアドレスを入れておく（auth-handler.mjs） */
function login(request, account) {
  var host = request.headers && request.headers.host && request.headers.host.value;
  return redirectTo('/auth/login?return=' + encodeURIComponent(request.uri || '/')
    + (account ? '&account=' + account : '')
    + (host && ALT_HOSTS.indexOf(host) !== -1 ? '&host=' + host : ''));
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

// @split-drop-begin
/**
 * リンクプレビューを作りに来たクローラーか。
 *
 * Slack も Teams もクラウド側から取りに来るので、社内 IP 判定では必ず外れる。
 * そのままでは社内限定リンクを貼っても素っ気ない URL のままになるため、
 * 署名と期限が有効なものに限り、下の ogpStub() を返してプレビューだけ出す。
 */
var CRAWLER = /slackbot|twitterbot|skypeuripreview|facebookexternalhit|linkedinbot|discordbot|whatsapp|telegrambot|embedly|redditbot|pinterest/i;

function isCrawler(request) {
  // headers ごと無い呼ばれ方もある（CloudFront 本番では常に付くが、
  // 許可レンジ側のテストは最小のイベントを渡してくる）。落とさずに false を返す。
  var headers = request.headers;
  if (!headers) return false;
  var ua = headers['user-agent'];
  return !!ua && CRAWLER.test(ua.value);
}

/**
 * 社内限定リンク共通のプレビュー。ページの中身は1文字も含めない。
 *
 * ⚠️ ここへページ名・案件名・更新日を足さないこと。User-Agent は誰でも名乗れるので、
 *    足した情報はそのまま「URLを持っている人なら誰でも読めるもの」になる。
 *    出してよいのは、アプリ名・社内限定である事実・開き方・共通画像の4つだけ
 *    。
 */
function ogpStub() {
  var title = '# HTML共有くん｜社内限定リンク';
  var desc = '__NETWORK_NAME_WIDE__から開いてください。'
    + '開けないときはVPN接続をご確認ください。';
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: {
      encoding: 'text',
      data:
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
        + '</head><body></body></html>',
    },
  };
}

// @split-drop-end
function deny(message) {
  return {
    statusCode: 403,
    statusDescription: 'Forbidden',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: {
      encoding: 'text',
      data:
        '<!doctype html><meta charset="utf-8"><title>403</title>' +
        '<body style="font-family:system-ui,sans-serif;padding:3rem;text-align:center;color:#334">' +
        '<h1 style="font-size:1.4rem">403 Forbidden</h1><p>' + message + '</p>',
    },
  };
}

/**
 * 出口 IP の確認ページ。認証不要（自分の IP を見せるだけなので情報漏れはない）。
 * 会社スマホや別回線から開いて、許可リストに入っているかを実測するために使う。
 */
function whoami(ip) {
  var allowed = isInternalIp(ip);
  return {
    statusCode: 200,
    statusDescription: 'OK',
    headers: {
      'content-type': { value: 'text/html; charset=utf-8' },
      'cache-control': { value: 'no-store' },
      'x-robots-tag': { value: 'noindex, nofollow' },
    },
    body: {
      encoding: 'text',
      data:
        '<!doctype html><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<title>接続元IP</title>' +
        '<body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;line-height:1.7">' +
        '<p style="color:#667;margin:0 0 .5rem">いまの接続元 IP</p>' +
        '<p style="font-size:1.6rem;font-weight:700;margin:0 0 1.5rem;word-break:break-all">' + ip + '</p>' +
        '<p style="display:inline-block;padding:.5rem 1rem;border-radius:.5rem;' +
        (allowed
          ? 'background:#e6f6ec;color:#1a6b3c">✅ 社内IPとして許可済み'
          : 'background:#fdecec;color:#a32020">❌ 許可リストに未登録') +
        '</p>',
    },
  };
}

// @split-drop-begin
/**
 * /s/<公開範囲>/<期限>/<署名>/<ページ>/<ページ内パス> を検証し、
 * 本人用の /pages/<ページ>/<ページ内パス> へ内部的に書き換える。
 * 個人のページも URL は同じで、持ち主を対応表で引いて実体の置き場所だけ変える。
 *
 * 公開範囲: p = IP 制限なし、i = 社内 IP 限定
 * 署名対象: <公開範囲>:<期限>:<ページ>
 */
async function handleTimedShare(request, viewerIp) {
  var match = request.uri.match(
    /^\/s\/([ip])\/([0-9]{10})\/([a-f0-9]{64})\/([a-z0-9-]+)(\/.*)?$/,
  );
  if (!match) return null;

  var mode = match[1];
  var expiresRaw = match[2];
  var signature = match[3];
  var slug = match[4];
  var rest = match[5] || '/index.html';

  // 共有対象ディレクトリの外へ出るパスは拒否する。
  if (rest.indexOf('..') !== -1 || /%(?:2e|2f|5c)/i.test(rest)) {
    return deny('共有URLが不正です。');
  }

  var expiresAt = parseInt(expiresRaw, 10);
  var payload = mode + ':' + expiresRaw + ':' + slug;
  var expected = crypto.createHmac('sha256', SHARE_KEY).update(payload).digest('hex');
  // 替える前の鍵で署名したURLは、期限が OLD_SHARE_UNTIL までの物だけ通す（上の OLD_SHARE_KEY の説明）
  if (signature !== expected && !(OLD_SHARE_KEY && isFinite(expiresAt) && expiresAt <= OLD_SHARE_UNTIL
    && signature === crypto.createHmac('sha256', OLD_SHARE_KEY).update(payload).digest('hex'))) {
    return deny('共有URLが不正です。');
  }

  var now = Math.floor(Date.now() / 1000);
  if (!isFinite(expiresAt) || expiresAt <= now) {
    // 期限切れでも署名は本物なので、発行したURLを持っていた人だけが「もう一度見たい」を送れる。
    // 画面と受け口はログイン係の Lambda（auth-handler.mjs の reshare）。止めたページには出さない
    if (await isRevoked(slug)) return deny('この共有URLは無効になりました。');
    // 本人が延ばした URL は、配ったURLのまま延ばした期限まで通す（pages.yaml の extend:）
    var extended = await isExtended(mode, expiresRaw, slug, now);
    if (!extended) {
      // 別の共有くんへ移したページは、持ち主側で発行し直した共有URLへ送る（scripts/share-forward.mjs）
      var forward = await forwardOf(mode, expiresRaw, slug, now);
      if (forward) return redirectTo(forward);
      return redirectTo('/auth/reshare?u=' + mode + '/' + expiresRaw + '/' + signature + '/' + slug);
    }
  } else if (expiresAt > now + 90 * 86400 + 3600) {
    // 期限は最長90日。鍵を持つ画面やCLIの書き換えで長い期限を作られても通さない。
    // 発行から入口までの時計のずれを見て1時間だけ余裕を持たせる
    return deny('この共有URLは有効期限の上限（90日）を超えています。');
  }

  // 期限前でも、pages.yaml で revoke: true にしたページの共有URLは全部止める
  if (await isRevoked(slug)) {
    return deny('この共有URLは無効になりました。');
  }

  // 期限前に別の共有くんへ移したページも、配ったURLのまま持ち主側の共有URLへ送る
  if (expiresAt > now) {
    var moved = await forwardOf(mode, expiresRaw, slug, now);
    if (moved) return redirectTo(moved);
  }

  if (mode === 'i' && !isOwner(request) && !isMe(request) && !isInternalIp(viewerIp)
    && OPEN_INTERNAL_SHARES.indexOf(expiresRaw + ':' + slug) === -1) {
    // 署名と期限を通ったあとだけプレビューを返す。
    // デタラメな URL や期限切れには何も返さない（ページの存在自体を伏せる）。
    if (isCrawler(request)) return ogpStub();
    return deny('__NETWORK_NAME__からアクセスしてください。');
  }

  request.uri = ((await ownerOf(slug)) === 'me' ? ME_STORE : '') + '/pages/' + slug + rest;
  return request;
}

// @split-drop-end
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

  // 0. 出口 IP の確認（認証不要）
  if (uri === '/whoami' || uri === '/whoami/') {
    return whoami(event.viewer.ip);
  }

  // 0-1. いまログインしているアカウント（認証不要。自分の Cookie の有無を返すだけ）
  if (uri === '/session.json') {
    return session(request);
  }

  // 0-2. robots.txt は認証なしで返す。
  //
  // クローラーは本文より先にこれを取りに来る。ログインへ 302 すると、robots.txt として
  // Cognito の HTML を受け取ることになり、解釈が実装任せになる。中身は「クロール許可」で、
  // 検索除外は X-Robots-Tag と meta robots が担う（scripts/build.mjs の ROBOTS_TXT）。
  if (uri === '/robots.txt') {
    return request;
  }

  // S3 / CloudFront の defaultRootObject はディストリビューション直下にしか効かない。
  // エージェントや利用者が末尾の index.html を省いても AccessDenied にしないよう、
  // 認証判定と return パス生成より前に実体オブジェクトへ正規化する。
  if (uri.charAt(uri.length - 1) === '/') {
    request.uri = uri + 'index.html';
    uri = request.uri;
  }

// @split-drop-begin
  // 1. 期限付き共有 URL。本人の Cookie がある場合も、先に実体パスへ書き換える。
  if (uri.indexOf('/s/') === 0) {
    var timedShare = await handleTimedShare(request, event.viewer.ip);
    if (timedShare) return timedShare;
    return deny('共有URLが不正です。');
  }

// @split-drop-end
  // 2. リンクプレビュー用の画像。クローラーは認証を持たないので素通しする。
  if (uri.indexOf(OG_PREFIX) === 0) {
    return ogImage(request);
  }

  // 2-1. アイコン。ホーム画面に追加する処理は Cookie を持たないことがある（ICON_PREFIX 参照）
  if (uri.indexOf(ICON_PREFIX) === 0 || ICON_ROOT.test(uri)) {
    return request;
  }

  // 2-2. 表示の共通スクリプト。共有・公開ページからも同じ1本を読ませる（SHELL_SCRIPTS 参照）。
  if (SHELL_SCRIPTS.indexOf(uri) !== -1) {
    return request;
  }

  // 2-3. 上バーの切り替え（仕事の一覧 ⇔ 個人の一覧）
  if (uri === '/switch/me/index.html' || uri === '/switch/me') return switchTo(request, 'me');
  if (uri === '/switch/work/index.html' || uri === '/switch/work') return switchTo(request, 'work');

  // 2-4. 相乗りユーザーの置き場。本人（仕事）と、その id のユーザーだけ通す
  var guestPage = uri.match(/^\/u\/([a-z0-9-]+)\//);
  if (guestPage) {
    if (/\.\.|%2[ef]|%5c/i.test(uri)) return deny('');
    if (isOwner(request) || guestOf(request) === guestPage[1]) return request;
    return login(request, null);
  }

  // 3. 本人。個人の実体の置き場所は、外から直接開かせない（URL で仕事と個人を分けない）
  if (uri === ME_STORE || uri.indexOf(ME_STORE + '/') === 0) {
    return deny('ページが見つかりません。');
  }
  // 3-1. ページはURLが同じでも持ち主が決まっている。持ち主のアカウントでログインしているときだけ通す
  var page = uri.match(/^\/pages\/([a-z0-9-]+)\//);
  if (page) {
    var owner = await ownerOf(page[1]);
    // 両方の一覧に出すページは、未ログインならアドレスを入れずにログイン画面へ（どちらで入ってもよい）
    if (!hasAccount(request, owner)) return login(request, owner === 'both' ? null : owner);
    if (owner === 'me') request.uri = ME_STORE + uri;
    return request;
  }
  // 3-2. 入口と一覧は、いま見ている側のものを返す
  // list.json・archive.json は manifest.json から画面用に切り出したもの。同じく見ている側のものを返す
  // 正規表現にしているのは、関所が CloudFront Function の上限（10KB）に迫っているため
  if (/^\/(index\.html|(manifest|list|archive)\.json)$/.test(uri)) {
    var view = requestedAccount(request);
    if (!view) {
      var guest = guestOf(request);
      if (guest && uri === '/index.html') return redirectTo(GUEST_PREFIX + guest + '/');
      return login(request, null);
    }
    if (view === 'me') request.uri = ME_STORE + uri;
    return request;
  }
  // 3-3. 共通画面はどちらの本人ログインでも通す。それ以外は会社アドレスで
  if (isOwner(request)) {
    return request;
  }
  if (isMe(request) && COMMON_PATHS.indexOf(uri) !== -1) {
    return request;
  }

// @split-drop-begin
  // 4. 誰でも: /public/ 配下（従来の無期限リンク）
  if (uri.indexOf(PUBLIC_PREFIX) === 0) {
    return request;
  }

  // 5. 同僚: /shared/ 配下 かつ 社内 IP（従来の無期限リンク）
  if (uri.indexOf(SHARED_PREFIX) === 0) {
    if (isInternalIp(event.viewer.ip)) {
      return request;
    }
    // 無期限の社内限定リンクも、Slack / Teams へ貼る用途は同じ
    if (isCrawler(request)) return ogpStub();
    return deny('__NETWORK_NAME__からアクセスしてください。');
  }

// @split-drop-end
  return login(request, 'work');
}
