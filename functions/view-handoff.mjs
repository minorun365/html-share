// 閲覧面の受け渡し（Lambda）。cdk.json の context.signedViews を書いたインスタンスだけが使う。
//
// 管理面の関所（functions/view-bridge.js）が本人確認のあとに送ってくる受け渡しのURL
//   /_in/<アカウント>/<期限>/<署名>/<ページ>/<ページ内パス>
// を確かめ、CloudFront の署名付き Cookie（CloudFront-Policy・CloudFront-Signature・CloudFront-Key-Pair-Id）を渡して、
// きれいなURL（/<ページ>/…）へ送り直す。閲覧面の本人のページは、CloudFront 自身がこの Cookie を検証する
// （配信の既定の振る舞いに trustedKeyGroups を付けている）。関数（functions/content.js）は本人の Cookie を検証しない。
//
// 受け渡しのURLの形と署名（handoff:<アカウント>:<期限>:<ページ>、セッション署名の鍵の HMAC）は、
// 関数で受けていたときと同じ。管理面の発行側は変えていない。
//
// /_in/relogin は、署名付き Cookie が無い・切れたときに CloudFront が返す 403 の画面（配信の errorResponses）。
// 管理面の /pages/<ページ>/ へ送り直し、ログインが生きていれば見えない往復で戻ってくる。
import { createHmac, createSign, timingSafeEqual } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const ssm = new SSMClient({});
const VIEW_SECONDS = 28800;
const HANDOFF_MAX_SECONDS = 120;
let keysPromise;

function loadKeys() {
  if (!keysPromise) {
    const get = (name) => ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
      .then((r) => r.Parameter.Value);
    keysPromise = Promise.all([
      get(process.env.SESSION_SIGNING_PARAMETER_NAME),
      get(process.env.VIEW_SIGNING_PARAMETER_NAME),
    ]).then(([session, privateKey]) => ({ session, privateKey }))
      .catch((error) => { keysPromise = undefined; throw error; });
  }
  return keysPromise;
}

/** CloudFront の署名付き Cookie の値に使う base64（+ = / を - _ ~ へ置き換える） */
export function cloudFrontBase64(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/=/g, '_').replace(/\//g, '~');
}

/** 閲覧面のすべてのパスを、until（unix秒）まで開ける Cookie 3つ */
export function signedViewCookies({ origin, until, privateKey, keyPairId }) {
  const policy = JSON.stringify({
    Statement: [{ Resource: `${origin}/*`, Condition: { DateLessThan: { 'AWS:EpochTime': until } } }],
  });
  const signature = createSign('RSA-SHA1').update(policy).sign(privateKey);
  return {
    'CloudFront-Policy': cloudFrontBase64(policy),
    'CloudFront-Signature': cloudFrontBase64(signature),
    'CloudFront-Key-Pair-Id': keyPairId,
  };
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function html(statusCode, body) {
  return {
    statusCode,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    body,
  };
}

function redirect(location, cookies = []) {
  return {
    statusCode: 302,
    headers: { location, 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' },
    cookies,
  };
}

/**
 * 403 の画面。管理面の /pages/<ページ>/ へ送る。同じパスで続けて戻ってきたら（ページが無い・持ち主でない）
 * 送り直さずに止める（行ったり来たりを続けない）
 */
export function reloginPage(adminOrigin) {
  const script = `(function(){var p=location.pathname;var m=p.match(/^\\/([a-z0-9-]+)(\\/.*)?$/);`
    + `if(!m||['_in','s','public','shared','og','icons','pages'].indexOf(m[1])!==-1){document.getElementById('m').textContent='ページが見つかりません。';return;}`
    + `var k='kv-relogin:'+p,t=+sessionStorage.getItem(k)||0;`
    + `if(Date.now()-t<20000){document.getElementById('m').textContent='このページは開けません。一覧から開き直してください。';return;}`
    + `sessionStorage.setItem(k,String(Date.now()));`
    + `location.replace(${JSON.stringify(adminOrigin)}+'/pages/'+m[1]+(m[2]||'/')+location.search+location.hash);})();`;
  return '<!doctype html><html lang="ja"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">'
    + '<title>確認しています</title></head><body style="font-family:sans-serif;padding:2em;color:#444">'
    + `<p id="m">ログインを確認しています…</p><p><a href="${adminOrigin}/">一覧へ</a></p>`
    + `<script>${script}</script></body></html>`;
}

export async function handleViewHandoff(event, env, keys, now = Math.floor(Date.now() / 1000)) {
  const path = event.rawPath ?? '';
  if (path === '/_in/relogin') return html(403, reloginPage(env.ADMIN_ORIGIN));

  const match = path.match(/^\/_in\/(w|m|wm)\/([0-9]{10})\/([a-f0-9]{64})\/([a-z0-9-]+)(\/.*)?$/);
  if (!match) return html(404, '<p>ページが見つかりません。</p>');
  const [, accounts, expiresRaw, signature, slug] = match;
  const rest = match[5] || '/';
  if (rest.includes('..') || /%(?:2e|2f|5c)/i.test(rest)) return html(400, '<p>URLが不正です。</p>');

  const expected = createHmac('sha256', keys.session)
    .update(`handoff:${accounts}:${expiresRaw}:${slug}`).digest('hex');
  if (!safeEqual(signature, expected)) return html(400, '<p>URLが不正です。</p>');

  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt > now + HANDOFF_MAX_SECONDS) return html(400, '<p>URLが不正です。</p>');
  // 期限切れは、管理面からやり直す（ブラウザの「戻る」で古い受け渡しのURLを開いたときなど）
  if (expiresAt <= now) return redirect(`${env.ADMIN_ORIGIN}/pages/${slug}${rest}`);

  const cookies = signedViewCookies({
    origin: env.CONTENT_ORIGIN,
    until: now + VIEW_SECONDS,
    privateKey: keys.privateKey,
    keyPairId: env.VIEW_KEY_PAIR_ID,
  });
  const attributes = `Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${VIEW_SECONDS}`;
  return redirect(`/${slug}${rest}`, [
    ...Object.entries(cookies).map(([name, value]) => `${name}=${value}; ${attributes}`),
    // 関数で受けていたころの閲覧用 Cookie は使わないので消す
    '__Host-kv=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
}

export async function handler(event) {
  try {
    const path = event.rawPath ?? '';
    const keys = path === '/_in/relogin' ? null : await loadKeys();
    return await handleViewHandoff(event, process.env, keys);
  } catch (error) {
    console.error(JSON.stringify({ message: 'view-handoff failed', error: String(error) }));
    return html(500, '<p>一時的に開けません。時間をおいて開き直してください。</p>');
  }
}
