// 閲覧面の受け渡し（functions/view-handoff.mjs）の検査。
//   - 正しい受け渡しのURLなら、CloudFront の署名付き Cookie 3つを渡して /<ページ>/… へ送る
//   - Cookie の署名が公開鍵で検証でき、Resource は閲覧面のすべてのパス、期限は8時間
//   - 署名違い・期限の先すぎ・ページ外へのパスは通さない。期限切れは管理面からやり直す
//   - 403 の画面は管理面の /pages/<ページ>/ へ送る
import assert from 'node:assert/strict';
import { createHmac, createVerify, generateKeyPairSync } from 'node:crypto';
import { handleViewHandoff, reloginPage } from '../functions/view-handoff.mjs';
import { loadContentFunction } from './load-auth-function.mjs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const env = {
  ADMIN_ORIGIN: 'https://admin.example.com',
  CONTENT_ORIGIN: 'https://pages.example.com',
  VIEW_KEY_PAIR_ID: 'K123TEST',
};
const keys = { session: 'session-key-for-test-0123456789', privateKey };
const now = 1_900_000_000;
const sign = (payload) => createHmac('sha256', keys.session).update(payload).digest('hex');
const handoff = (acct, exp, slug, rest = '/') => `/_in/${acct}/${exp}/${sign(`handoff:${acct}:${exp}:${slug}`)}/${slug}${rest}`;
const decode = (v) => Buffer.from(v.replace(/-/g, '+').replace(/_/g, '=').replace(/~/g, '/'), 'base64');

// 正しい受け渡し
const ok = await handleViewHandoff({ rawPath: handoff('w', now + 60, 'demo-page', '/img/a.png') }, env, keys, now);
assert.equal(ok.statusCode, 302);
assert.equal(ok.headers.location, '/demo-page/img/a.png');
const jar = Object.fromEntries(ok.cookies.map((c) => c.split(';')[0].split(/=(.*)/s).slice(0, 2)));
assert.equal(jar['CloudFront-Key-Pair-Id'], 'K123TEST');
const policy = decode(jar['CloudFront-Policy']);
const statement = JSON.parse(policy.toString()).Statement[0];
assert.equal(statement.Resource, 'https://pages.example.com/*');
assert.equal(statement.Condition.DateLessThan['AWS:EpochTime'], now + 28800);
assert.ok(createVerify('RSA-SHA1').update(policy).verify(publicKey, decode(jar['CloudFront-Signature'])), '署名が公開鍵で検証できる');
assert.ok(ok.cookies.every((c) => /Secure; HttpOnly; SameSite=Lax/.test(c)));
assert.ok(ok.cookies.some((c) => c.startsWith('__Host-kv=;')), '関数時代の閲覧用 Cookie を消す');

// 通さないもの
const bad = await handleViewHandoff({ rawPath: `/_in/w/${now + 60}/${'0'.repeat(64)}/demo-page/` }, env, keys, now);
assert.equal(bad.statusCode, 400);
assert.equal((await handleViewHandoff({ rawPath: handoff('w', now + 600, 'demo-page') }, env, keys, now)).statusCode, 400);
assert.equal((await handleViewHandoff({ rawPath: handoff('w', now + 60, 'demo-page', '/../x') }, env, keys, now)).statusCode, 400);
assert.equal((await handleViewHandoff({ rawPath: '/_in/zz' }, env, keys, now)).statusCode, 404);
// 共有URLの署名（p:<期限>:<ページ>）を受け渡しへ流用できない
const share = `/_in/w/${now + 60}/${sign(`p:${now + 60}:demo-page`)}/demo-page/`;
assert.equal((await handleViewHandoff({ rawPath: share }, env, keys, now)).statusCode, 400);

// 期限切れは管理面からやり直す
const expired = await handleViewHandoff({ rawPath: handoff('w', now - 1, 'demo-page') }, env, keys, now);
assert.equal(expired.statusCode, 302);
assert.equal(expired.headers.location, 'https://admin.example.com/pages/demo-page/');
assert.equal(expired.cookies.length, 0);

// 403 の画面
const relogin = await handleViewHandoff({ rawPath: '/_in/relogin' }, env, null, now);
assert.equal(relogin.statusCode, 403);
assert.match(relogin.body, /"https:\/\/admin\.example\.com"\+'\/pages\/'/);
assert.equal(reloginPage('https://a.example').includes('sessionStorage'), true, '同じパスで続けて戻ったら止める');

// 閲覧面の関数（signedViews のとき）。本人の Cookie は CloudFront が検証するので、関数は有無だけを見る
const content = loadContentFunction({ shareKey: 'k'.repeat(32), ranges: [], signedView: true, adminOrigin: 'https://admin.example.com' });
const req = (uri, cookies = {}) => ({ viewer: { ip: '198.51.100.1' }, request: { uri, method: 'GET', headers: {}, querystring: {}, cookies } });
const withCookie = await content(req('/demo-page/', { 'CloudFront-Key-Pair-Id': { value: 'K123TEST' } }));
assert.equal(withCookie.uri, '/pages/demo-page/index.html');
const without = await content(req('/demo-page/'));
assert.equal(without.statusCode, 302);
assert.equal(without.headers.location.value, 'https://admin.example.com/pages/demo-page/index.html');
// 関数時代の閲覧用 Cookie だけでは通さない
const oldCookie = await content(req('/demo-page/', { '__Host-kv': { value: 'w.1900000000.' + '0'.repeat(64) } }));
assert.equal(oldCookie.statusCode, 302);
const list = await content(req('/list.json', { 'CloudFront-Key-Pair-Id': { value: 'K123TEST' } }));
assert.equal(list.uri, '/list.json');

console.log('test-view-handoff: ok');
