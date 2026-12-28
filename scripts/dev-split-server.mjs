#!/usr/bin/env node
// 閲覧面を分けた構成を、AWS へ出さずに手元のブラウザで試すための開発用サーバー。
//
//   MY_BRIEFS_HOME=<インスタンス> node scripts/dev-split-server.mjs [管理面のポート]
//
// 管理面を http://localhost:<ポート>、閲覧面を http://127.0.0.1:<ポート+1> で出す（ホストが違うので別オリジンになる）。
// 判定は本番と同じ関所のコード（functions/auth.js ＋ view-bridge.js、functions/content.js）を通し、
// 通ったパスをインスタンスの site/ から返す。閲覧面の応答には、本番と同じ組み立ての CSP を付ける。
//
// ⚠️ 開発専用。署名鍵は起動のたびに作る使い捨てで、管理面には本人としてログイン済みの Cookie を自動で付ける。
//    外から届くアドレスで待ち受けない（127.0.0.1 だけ）。
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { loadAuthFunction, loadContentFunction } from './load-auth-function.mjs';
import { INSTANCE_DIR, instanceConfig, instantShell, shellFile } from './instance.mjs';

const adminPort = Number(process.argv[2] ?? 4601);
const contentPort = adminPort + 1;
// DEV_SPLIT_SWAP=1 でホスト名を入れ替える（閲覧面を localhost にする）。ブラウザや検証の道具によっては、
// Service Worker の登録を localhost でしか通さないことがあるので、閲覧面のオフライン表示を試すときに使う
const SWAP = process.env.DEV_SPLIT_SWAP === '1';
const ADMIN = `http://${SWAP ? '127.0.0.1' : 'localhost'}:${adminPort}`;
const CONTENT = `http://${SWAP ? 'localhost' : '127.0.0.1'}:${contentPort}`;
const SITE = path.join(INSTANCE_DIR, 'site');
const shareKey = randomBytes(24).toString('hex');
const options = { shareKey, ranges: [], owners: {} };
const admin = loadAuthFunction({ ...options, contentOrigin: CONTENT, altHosts: [], guests: [] });
const content = loadContentFunction({ ...options, adminOrigin: ADMIN, shareOrigin: CONTENT });

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};
// lib/my-briefs-stack.ts の contentCsp と同じ並び
const CSP = [
  "default-src 'none'", `script-src 'unsafe-inline' ${CONTENT}`, `style-src 'unsafe-inline' ${CONTENT}`,
  `img-src data: blob: ${CONTENT}`, `font-src data: ${CONTENT}`, `media-src data: blob: ${CONTENT}`,
  `connect-src ${CONTENT} ${ADMIN}`, `worker-src ${CONTENT}/sw.js`, `manifest-src ${CONTENT}`,
  "frame-src 'none'", "form-action 'none'", "base-uri 'none'", `frame-ancestors ${ADMIN}`,
].join('; ');

// 同じく adminCsp と同じ並び（アップロード先の S3 は手元に無いので省く）
const ADMIN_CSP = [
  "default-src 'none'", "script-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "media-src 'self' data: blob:", `connect-src 'self' ${CONTENT}`, `frame-src 'self' ${CONTENT}`,
  "worker-src 'self'", "manifest-src 'self'", "form-action 'self'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'self'",
].join('; ');

/** 本番（S3＋CloudFront）と同じく、版（ETag）を付け、変わっていなければ 304 を返す */
function send(req, res, body, type, extraHeaders) {
  const etag = `"${createHash('md5').update(body).digest('hex')}"`;
  const headers = {
    'content-type': type, 'cache-control': 'private, no-cache', etag, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...extraHeaders,
  };
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
  res.writeHead(200, { ...headers, 'content-length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? '' : body);
}

function ownerCookie() {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  return `v1.${expires}.${createHmac('sha256', shareKey).update(`owner:v1:${expires}`).digest('hex')}`;
}

/** ブラウザが送ってきた Cookie を、関所が読む形（{ 名前: { value } }）へ */
function requestCookies(req) {
  return Object.fromEntries((req.headers.cookie ?? '').split(/;\s*/).filter(Boolean).map((pair) => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at).replace('dev-host-', '__Host-'), { value: pair.slice(at + 1) }];
  }));
}

function serve(handler, { extraHeaders = {}, cookies = requestCookies }) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const event = {
      viewer: { ip: '127.0.0.1' },
      request: { uri: decodeURI(url.pathname), cookies: cookies(req), querystring: Object.fromEntries([...url.searchParams].map(([k, v]) => [k, { value: v }])), headers: { host: { value: req.headers.host } }, method: req.method },
    };
    // 表示設定の API（本番は Lambda）は、空の設定を返す代役で済ませる。オフライン表示の同期がこれを読む
    if (url.pathname === '/api/preferences' && req.headers.host === new URL(ADMIN).host) {
      res.writeHead(req.method === 'OPTIONS' ? 204 : 200, {
        'content-type': TYPES['.json'], 'cache-control': 'no-store', 'access-control-allow-origin': CONTENT,
        'access-control-allow-credentials': 'true', 'access-control-allow-methods': 'GET, PUT',
        'access-control-allow-headers': 'content-type, x-amz-content-sha256',
      });
      res.end(req.method === 'OPTIONS' ? '' : JSON.stringify({ exists: true, starredSources: [], hiddenSources: [], readMarks: {} }));
      return;
    }
    const result = await handler(event);
    if (result.statusCode) {
      const headers = Object.fromEntries(Object.entries(result.headers ?? {}).map(([k, v]) => [k, v.value]));
      // 手元は http。Safari は http で Secure 付き（と、それが要る __Host- の名前）の Cookie を受け取らない
      const setCookie = Object.entries(result.cookies ?? {}).map(([name, c]) => `${name.replace('__Host-', 'dev-host-')}=${c.value}; ${c.attributes.replace(/;?\s*Secure/i, '').replace(/SameSite=None/i, 'SameSite=Lax')}`);
      if (setCookie.length) headers['set-cookie'] = setCookie;
      res.writeHead(result.statusCode, headers);
      res.end(result.body?.data ?? '');
      return;
    }
    // ページの上のバーは、エンジンの物へこのサーバーの入口を差し込んで返す（build.mjs の readShell と同じ置き換え。
    // インスタンスの site/ にあるのは、閲覧面を分けていない設定でビルドした物なので使わない）
    if (result.uri === '/mobile-page-shell.js') {
      send(req, res, readFileSync(shellFile('mobile-page-shell.js'), 'utf8')
        .replaceAll('__SHARE_ORIGIN__', CONTENT).replaceAll('__OWNER_HOSTS__', 'localhost,127.0.0.1')
        .replaceAll('__ADMIN_ORIGIN__', ADMIN).replaceAll('__CONTENT_HOST__', new URL(CONTENT).hostname), TYPES['.js'], extraHeaders);
      return;
    }
    if (result.uri === '/sw.js') {
      send(req, res, readFileSync(shellFile('sw.js'), 'utf8').replace('__INSTANT_SHELL__', instantShell() ? 'on' : '')
        .replaceAll('__ADMIN_ORIGIN__', ADMIN).replaceAll('__CONTENT_ORIGIN__', CONTENT), TYPES['.js'], extraHeaders);
      return;
    }
    const file = path.join(SITE, result.uri);
    if (!file.startsWith(SITE)) { res.writeHead(403); res.end(); return; }
    if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    // 画面に差し込まれている本番の入口を、このサーバーの入口へ替える
    const { adminOrigin, contentDomainName } = instanceConfig();
    const isShellPage = path.extname(file) === '.html' && contentDomainName && !result.uri.startsWith('/pages/');
    const body = isShellPage
      ? readFileSync(file, 'utf8').replaceAll(`https://${contentDomainName}`, CONTENT).replaceAll(adminOrigin, ADMIN)
        // 画面は https のときだけ閲覧面を使う。手元は http なので、その条件だけ外す
        .replace("&& location.protocol === 'https:' ?", '?') : readFileSync(file);
    send(req, res, body, TYPES[path.extname(file)] ?? 'application/octet-stream', extraHeaders);
  };
}

createServer(serve(admin, { cookies: () => ({ mb_auth: { value: ownerCookie() } }), extraHeaders: { 'x-frame-options': 'SAMEORIGIN', ...(instanceConfig().shellVersion === 'next' ? { 'content-security-policy': ADMIN_CSP } : {}) } }))
  .listen(adminPort, '127.0.0.1', () => console.log(`管理面 ${ADMIN}（本人としてログイン済みの扱い）`));
createServer(serve(content, { extraHeaders: { 'content-security-policy': CSP } })) // 閲覧用 Cookie はブラウザが持つ物をそのまま渡す
  .listen(contentPort, '127.0.0.1', () => console.log(`閲覧面 ${CONTENT}（閲覧用 Cookie だけを見る）`));
