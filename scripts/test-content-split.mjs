// 閲覧面を分けたインスタンスの関所のテスト。
//   - 閲覧面（functions/content.js）は Cookie を見ず、URL の署名だけで通す
//   - 管理面（functions/auth.js ＋ functions/view-bridge.js）はページの中身を返さず、閲覧面へ渡す
//   - 分けていないインスタンスの関所は、印（@split-drop）を足す前と同じ動きをする（test-auth.mjs が見る）
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAuthFunction, loadContentFunction } from './load-auth-function.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const shareKey = 'test-share-signing-key';
const ranges = [[3_405_803_786, 3_405_803_786]]; // 203.0.113.10/32
const INTERNAL_IP = '203.0.113.10';
const owners = { 'personal-note': 'me', 'cert-drill': 'both', 'rv:stopped': '1' };
const CONTENT = 'https://share.example.com';

const content = loadContentFunction({ shareKey, ranges, owners });
const admin = loadAuthFunction({ shareKey, ranges, owners, contentOrigin: CONTENT });

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const now = () => Math.floor(Date.now() / 1000);
const hmac = (payload, key = shareKey) => createHmac('sha256', key).update(payload).digest('hex');

function sessionValue(prefix) {
  const expires = String(now() + 3600);
  return `v1.${expires}.${hmac(`${prefix}:v1:${expires}`)}`;
}

function event(uri, { ip = '203.0.113.9', owner = false, me = false, ua = null } = {}) {
  const cookies = {};
  if (owner) cookies.mb_auth = { value: sessionValue('owner') };
  if (me) cookies.mb_me = { value: sessionValue('me') };
  return {
    viewer: { ip },
    request: { uri, cookies, querystring: {}, headers: ua ? { 'user-agent': { value: ua } } : {}, method: 'GET' },
  };
}

function handoffUri({ accounts = 'w', expiresAt = now() + 60, slug = 'demo', signature, rest = '/' } = {}) {
  const sig = signature ?? hmac(`handoff:${accounts}:${expiresAt}:${slug}`);
  return `/_in/${accounts}/${expiresAt}/${sig}/${slug}${rest}`;
}

/** 閲覧面の閲覧用 Cookie を持ったアクセス */
function viewEvent(uri, { accounts = 'w', expiresAt = now() + 3600, value, ip } = {}) {
  const e = event(uri, ip ? { ip } : {});
  e.request.cookies['__Host-kv'] = { value: value ?? `${accounts}.${expiresAt}.${hmac(`viewer:${accounts}:${expiresAt}`)}` };
  return e;
}

function timedUri({ mode = 'p', expiresAt = now() + 3600, slug = 'demo', signature, rest = '/index.html' } = {}) {
  const sig = signature ?? hmac(`${mode}:${expiresAt}:${slug}`);
  return `/s/${mode}/${expiresAt}/${sig}/${slug}${rest}`;
}

// ── 閲覧面：受け渡し（管理面から来た本人に閲覧用 Cookie を渡す） ──
let result = await content(event(handoffUri()));
assert(result.statusCode === 302 && result.headers.location.value === '/demo/', `受け渡しのあと、きれいなURLへ送り直されない: ${result.headers?.location?.value}`);
let issuedCookie = result.cookies['__Host-kv'];
assert(/^w\.\d{10}\.[a-f0-9]{64}$/.test(issuedCookie.value), '閲覧用 Cookie の形が違う');
for (const attr of ['Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax']) {
  assert(issuedCookie.attributes.split('; ').includes(attr), `閲覧用 Cookie に ${attr} が無い`);
}
assert(!/Domain=/i.test(issuedCookie.attributes), '閲覧用 Cookie に Domain が付いている（__Host- の条件を外れる）');
// 渡された Cookie で、そのままページが開く
result = await content(viewEvent('/demo/', { value: issuedCookie.value }));
assert(result.uri === '/pages/demo/index.html', '渡された閲覧用 Cookie でページが開かない');
result = await content(event(handoffUri({ rest: '/assets/chart.png' })));
assert(result.headers.location.value === '/demo/assets/chart.png', 'ページ内のファイルへの受け渡しが同じファイルへ戻らない');

result = await content(event(handoffUri({ expiresAt: now() - 1 })));
assert(result.statusCode === 302 && result.headers.location.value === 'https://admin.example.com/pages/demo/' && !result.cookies,
  '期限切れの受け渡しが、Cookie を渡さずに管理面からのやり直しにならない');
for (const [what, uri] of [
  ['上限より先の期限', handoffUri({ expiresAt: now() + 3600 })],
  ['違う署名', handoffUri({ signature: 'a'.repeat(64) })],
  ['別の鍵の署名', handoffUri({ signature: hmac(`handoff:w:${now() + 60}:demo`, 'other-key') })],
  ['フォルダの外へ出るパス', handoffUri({ rest: '/../other/' })],
]) {
  result = await content(event(uri));
  assert(result.statusCode === 403 && !result.cookies, `${what}の受け渡しで Cookie が渡ってしまう`);
}
// アカウント・ページ・期限のどれを差し替えても署名が合わない
const goodExpires = now() + 60;
const goodSig = hmac(`handoff:w:${goodExpires}:demo`);
for (const uri of [
  `/_in/wm/${goodExpires}/${goodSig}/demo/`,
  `/_in/m/${goodExpires}/${goodSig}/demo/`,
  `/_in/w/${goodExpires}/${goodSig}/other/`,
  `/_in/w/${goodExpires + 1}/${goodSig}/demo/`,
]) {
  result = await content(event(uri));
  assert(result.statusCode === 403 && !result.cookies, `署名の対象を差し替えた受け渡しが通ってしまう: ${uri}`);
}
// 共有URLの署名・管理面のログインの署名を、受け渡しや閲覧用 Cookie へ流用できない
const reuse = now() + 60;
assert((await content(event(`/_in/w/${reuse}/${hmac(`p:${reuse}:demo`)}/demo/`))).statusCode === 403, '共有URLの署名が受け渡しとして通ってしまう');
assert((await content(event(`/s/p/${reuse}/${hmac(`handoff:w:${reuse}:demo`)}/demo/index.html`))).statusCode === 403, '受け渡しの署名が共有URLとして通ってしまう');
const adminSession = `w.${reuse}.${hmac(`owner:v1:${reuse}`)}`;
assert((await content(viewEvent('/demo/', { value: adminSession }))).statusCode === 302, '管理面のログインの署名が閲覧用 Cookie として通ってしまう');
console.log('✅ 閲覧面：受け渡しと閲覧用 Cookie の発行');

// ── 閲覧面：本人のページ（/<ページ>/…） ──
result = await content(viewEvent('/demo/index.html'));
assert(result.uri === '/pages/demo/index.html', '仕事のページが開かない');
result = await content(viewEvent('/demo/assets/chart.png'));
assert(result.uri === '/pages/demo/assets/chart.png', 'ページ内のファイルが開かない');
result = await content(viewEvent('/personal-note/', { accounts: 'm' }));
assert(result.uri === '/me/pages/personal-note/index.html', '個人のページが me/ 配下から開かない');
result = await content(viewEvent('/personal-note/', { accounts: 'wm' }));
assert(result.uri === '/me/pages/personal-note/index.html', '両方ログインしているとき個人のページが開かない');
for (const accounts of ['w', 'm', 'wm']) {
  result = await content(viewEvent('/cert-drill/', { accounts }));
  assert(result.uri === '/pages/cert-drill/index.html', `両方の一覧に出すページが ${accounts} で開かない`);
}
// 持ち主でないアカウント・Cookie なし・期限切れ・改ざんは、管理面へ本人確認に送る（中身は返さない）
for (const [what, e, slug] of [
  ['Cookie なし', event('/demo/'), 'demo'],
  ['個人だけのログインで仕事のページ', viewEvent('/demo/', { accounts: 'm' }), 'demo'],
  ['仕事だけのログインで個人のページ', viewEvent('/personal-note/', { accounts: 'w' }), 'personal-note'],
  ['期限切れの Cookie', viewEvent('/demo/', { expiresAt: now() - 1 }), 'demo'],
  ['上限より先の期限の Cookie', viewEvent('/demo/', { expiresAt: now() + 30 * 86400 }), 'demo'],
  ['署名の違う Cookie', viewEvent('/demo/', { value: `w.${now() + 3600}.${'c'.repeat(64)}` }), 'demo'],
  ['アカウントを書き換えた Cookie', viewEvent('/personal-note/', { value: `wm.${reuse}.${hmac(`viewer:w:${reuse}`)}` }), 'personal-note'],
]) {
  result = await content(e);
  assert(result.statusCode === 302 && result.headers.location.value === `https://admin.example.com/pages/${slug}/index.html`,
    `${what}：管理面の本人確認へ送られない（${result.statusCode ?? result.uri}）`);
}
for (const rest of ['/../other/index.html', '/%2e%2e/other/index.html', '/a%2fb']) {
  assert((await content(viewEvent(`/demo${rest}`))).statusCode === 403, `フォルダの外へ出るパスが通ってしまう: ${rest}`);
}
// 管理面と同じ形のURLで来たら、閲覧面の形へ送る
result = await content(viewEvent('/pages/demo/index.html'));
assert(result.statusCode === 302 && result.headers.location.value === '/demo/index.html', '/pages/<ページ>/ が /<ページ>/ へ送られない');
console.log('✅ 閲覧面：本人のページ');

// ── 閲覧面：閲覧用 Cookie があっても、一覧・API・置き場は開かない ──
for (const uri of ['/index.html', '/', '/manifest.json', '/archive.json', '/me/pages/personal-note/index.html', '/me/index.html', '/me/list.json',
  '/u/guest1/index.html', '/review/index.html', '/memo/index.html', '/share-config.json',
  '/app.webmanifest', '/whoami', '/api/reviews', '/api/preferences', '/auth/login', '/switch/me', '/next/index.html', '/sign']) {
  result = await content(viewEvent(uri, { accounts: 'wm' }));
  assert(result.statusCode === 404, `閲覧用 Cookie があっても閲覧面は ${uri} を開かせない（実際: ${result.statusCode ?? result.uri}）`);
}
// 管理面のログイン Cookie は、閲覧面では何の意味も持たない
result = await content(event('/demo/', { owner: true, me: true }));
assert(result.statusCode === 302, '管理面のログイン Cookie で閲覧面のページが開いてしまう');
const contentSource = readFileSync(path.join(ROOT, 'functions', 'content.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
assert(!/mb_auth|mb_me|mb_g_|mb_view/.test(contentSource), '閲覧面の関所が管理面の Cookie を読んでいる');
// 閲覧用 Cookie の1か所（2回）と、signedViews のときに CloudFront の署名付き Cookie の有無を見る1か所（2回）だけ
assert((contentSource.match(/request\.cookies/g) ?? []).length === 4, '閲覧面の関所が Cookie を読む箇所が、閲覧用 Cookie と署名付き Cookie の2か所から増えている');
assert(/request\.cookies && request\.cookies\['CloudFront-Key-Pair-Id'\]/.test(contentSource), '署名付き Cookie の有無の判定が見つからない');
console.log('✅ 閲覧面：インボックス・API・署名鍵・相乗りの置き場は開かない');

// ── 閲覧面：ページの上のバーが読む一覧と部品 ──
// 一覧は、閲覧用 Cookie のアカウントの物だけ。名指しされても、ログインしていない側の一覧は返さない
function listEvent(account, accounts) {
  const e = accounts ? viewEvent('/list.json', { accounts }) : event('/list.json');
  if (account) e.request.querystring = { account: { value: account } };
  return e;
}
for (const [account, accounts, expected] of [
  ['work', 'w', '/list.json'], ['me', 'm', '/me/list.json'], ['work', 'wm', '/list.json'], ['me', 'wm', '/me/list.json'],
  [null, 'w', '/list.json'], [null, 'm', '/me/list.json'],
  ['me', 'w', '/list.json'],   // 個人にログインしていないのに個人の一覧を名指し → 仕事の一覧
  ['work', 'm', '/me/list.json'], // 仕事にログインしていないのに仕事の一覧を名指し → 個人の一覧
]) {
  result = await content(listEvent(account, accounts));
  assert(result.uri === expected, `一覧（名指し ${account}・ログイン ${accounts}）が ${expected} にならない: ${result.uri ?? result.statusCode}`);
}
assert((await content(listEvent('work', null))).statusCode === 404, '閲覧用 Cookie なしで一覧が読めてしまう');
assert((await content(event('/list.json', { owner: true, me: true }))).statusCode === 404, '管理面のログイン Cookie で閲覧面の一覧が読めてしまう');
result = await content(viewEvent('/session.json', { accounts: 'm' }));
assert(result.body.data === JSON.stringify({ work: false, me: true }), 'session.json がログイン中のアカウントを返さない');
assert((await content(event('/session.json'))).body.data === JSON.stringify({ work: false, me: false }), 'Cookie なしの session.json が違う');
for (const uri of ['/page-list.js', '/mobile-page-shell.js', '/sw.js', '/offline.html']) {
  assert((await content(event(uri))).uri === uri, `バーとオフライン表示の部品 ${uri} が閲覧面で読めない`);
}
console.log('✅ 閲覧面：バーが読む一覧は、ログイン中のアカウントの物だけ');

// ── 管理面：共有URLの署名（閲覧面のバーが頼む。鍵は渡さない） ──
function signEvent({ m = 'p', e = String(now() + 86400), s = 'demo', who = { owner: true } } = {}) {
  const ev = event('/sign', who);
  ev.request.querystring = Object.fromEntries(Object.entries({ m, e, s }).filter(([, v]) => v !== null).map(([k, v]) => [k, { value: v }]));
  return ev;
}
const signExpires = String(now() + 86400);
result = await admin(signEvent({ e: signExpires }));
assert(result.statusCode === 200 && JSON.parse(result.body.data).signature === hmac(`p:${signExpires}:demo`), '本人に共有URLの署名が返らない');
assert(result.headers['access-control-allow-origin'].value === CONTENT && result.headers['access-control-allow-credentials'].value === 'true',
  '署名の応答を閲覧面のオリジンが読めない');
assert(!result.body.data.includes(shareKey), '署名の応答に鍵が入っている');
// 返った署名で作った共有URLを、閲覧面の関所が通す
assert((await content(event(`/s/p/${signExpires}/${JSON.parse(result.body.data).signature}/demo/index.html`))).uri === '/pages/demo/index.html',
  '管理面が署名した共有URLを閲覧面が通さない');
for (const [what, ev, status] of [
  ['未ログイン', signEvent({ who: {} }), 401],
  ['持ち主でないアカウント', signEvent({ s: 'personal-note' }), 401],
  ['90日より先の期限', signEvent({ e: String(now() + 91 * 86400) }), 400],
  ['知らない公開範囲', signEvent({ m: 'x' }), 400],
  ['本人のURLの署名に化ける公開範囲', signEvent({ m: 'viewer' }), 400],
  ['数字でない期限', signEvent({ e: 'abc' }), 400],
  ['ページ名なし', signEvent({ s: null }), 400],
]) {
  result = await admin(ev);
  assert(result.statusCode === status && !JSON.parse(result.body.data).signature, `${what}に署名が返ってしまう（${result.statusCode}）`);
}
console.log('✅ 管理面：共有URLの署名は本人にだけ返し、鍵は返さない');

// ── 閲覧面：誰でも開けるもの ──
for (const uri of ['/robots.txt', '/og/demo-abc.jpg', '/icons/icon-192.png', '/favicon.ico', '/mobile-tables.js', '/pull-to-refresh.js',
  '/public/demo/index.html']) {
  result = await content(event(uri));
  assert(result.uri === uri, `閲覧面で ${uri} が開けない`);
}
for (const [ua, want] of [['facebookexternalhit/1.1;line-poker/1.0', '/og/card-line.jpg'], ['Slackbot 1.0', '/og/card.jpg'], ['Twitterbot/1.0', '/og/card.jpg']]) {
  assert((await content(event('/og/card.jpg', { ua }))).uri === want, `閲覧面で ${ua} に返す画像が違う`);
}
assert((await content(event('/public/demo/'))).uri === '/public/demo/index.html', '末尾が / の公開ページが開けない');

// ── 閲覧面：期限付き共有（管理面の関所と同じ規則） ──
result = await content(event(timedUri()));
assert(result.uri === '/pages/demo/index.html', '期限付き共有（IP制限なし）が開けない');
result = await content(event(timedUri({ slug: 'personal-note' })));
assert(result.uri === '/me/pages/personal-note/index.html', '個人のページの期限付き共有が me/ 配下へ書き換わらない');
result = await content(event(timedUri({ mode: 'i' })));
assert(result.statusCode === 403, '社内限定の共有が社外のIPから開けてしまう');
result = await content(event(timedUri({ mode: 'i' }), { ip: INTERNAL_IP }));
assert(result.uri === '/pages/demo/index.html', '社内限定の共有が社内のIPから開けない');
// 共有URLの判定では閲覧用 Cookie を見ない。本人でも社外からは開けない
result = await content(viewEvent(timedUri({ mode: 'i' }), { accounts: 'wm' }));
assert(result.statusCode === 403, '閲覧用 Cookie で社内限定の共有が社外から開けてしまう');
result = await content(event(timedUri({ mode: 'i' }), { ua: 'Slackbot-LinkExpanding 1.0' }));
assert(result.statusCode === 200 && result.body.data.includes('社内限定リンク') && !result.body.data.includes('demo'),
  '社内限定の共有のプレビューが、中身を含まない共通の文面になっていない');
result = await content(event(timedUri({ slug: 'stopped' })));
assert(result.statusCode === 403, '止めたページの共有が開けてしまう');
result = await content(event(timedUri({ expiresAt: now() + 91 * 86400 })));
assert(result.statusCode === 403, '上限（90日）より先の期限の共有が開けてしまう');
result = await content(event(timedUri({ signature: 'b'.repeat(64) })));
assert(result.statusCode === 403, '署名の違う共有が開けてしまう');
const expired = timedUri({ expiresAt: now() - 60 });
result = await content(event(expired));
assert(result.statusCode === 302 && result.headers.location.value.startsWith('https://admin.example.com/auth/reshare?u=p/'),
  '期限切れの共有が、管理面の「もう一度見たい」へ送られない');
const extendedExpires = now() - 60;
const extendedContent = loadContentFunction({
  shareKey, ranges, owners: { ...owners, [`ex:p:${extendedExpires}:demo`]: String(now() + 86400) },
});
result = await extendedContent(event(timedUri({ expiresAt: extendedExpires })));
assert(result.uri === '/pages/demo/index.html', '本人が延ばした共有が開けない');
const forwardTarget = `https://other.example.com/s/p/${now() + 86400}/${'b'.repeat(64)}/demo/index.html`;
const forwardedContent = loadContentFunction({
  shareKey, ranges, owners: { ...owners, [`fw:p:${extendedExpires}:demo`]: `${now() + 86400} ${forwardTarget}` },
});
result = await forwardedContent(event(timedUri({ expiresAt: extendedExpires })));
assert(result.statusCode === 302 && result.headers.location.value === forwardTarget, '別の共有くんへ移したページの共有が転送されない');
const liveExpires = now() + 3600;
const earlyContent = loadContentFunction({
  shareKey, ranges, owners: { ...owners, [`fw:p:${liveExpires}:demo`]: `${now() + 86400} ${forwardTarget}` },
});
result = await earlyContent(event(timedUri({ expiresAt: liveExpires })));
assert(result.statusCode === 302 && result.headers.location.value === forwardTarget, '期限前に移したページの共有が転送されない');
assert((await content(event('/shared/demo/index.html'))).statusCode === 403, '無期限の社内限定リンクが社外から開けてしまう');
assert((await content(event('/shared/demo/index.html', { ip: INTERNAL_IP }))).uri === '/shared/demo/index.html', '無期限の社内限定リンクが社内から開けない');
console.log('✅ 閲覧面：期限付き共有・公開ページ');

// ── 管理面：ページの中身を返さず、本人確認のあと閲覧面へ受け渡す ──
const HANDOFF = /^https:\/\/share\.example\.com(\/_in\/(w|m|wm)\/\d{10}\/[a-f0-9]{64}\/([a-z0-9-]+)(\/.*))$/;
async function through(uri, who) {
  // 管理面の応答（受け渡しのURL）を、そのまま閲覧面の関所へ通す
  const first = await admin(event(uri, who));
  const m = first.statusCode === 302 && first.headers.location.value.match(HANDOFF);
  assert(m, `${uri} が閲覧面の受け渡しへ送られない（${first.statusCode ?? first.uri} ${first.headers?.location?.value ?? ''}）`);
  const second = await content(event(m[1]));
  assert(second.statusCode === 302 && second.cookies, `${uri} の受け渡しを閲覧面が通さない`);
  const third = await content(viewEvent(second.headers.location.value, { value: second.cookies['__Host-kv'].value }));
  return { accounts: m[2], clean: second.headers.location.value, final: third.uri ?? third.statusCode };
}
let hop = await through('/pages/demo/', { owner: true });
assert(hop.accounts === 'w' && hop.clean === '/demo/' && hop.final === '/pages/demo/index.html', `本人がページを開く往復が通らない: ${JSON.stringify(hop)}`);
// 分ける前のブックマーク（index.html つき）も同じページへ着く
hop = await through('/pages/demo/index.html', { owner: true });
assert(hop.clean === '/demo/index.html' && hop.final === '/pages/demo/index.html', '分ける前のURLから同じページへ着かない');
hop = await through('/pages/demo/assets/chart.png', { owner: true });
assert(hop.final === '/pages/demo/assets/chart.png', 'ページ内のファイルへ着かない');
hop = await through('/pages/personal-note/', { me: true });
assert(hop.accounts === 'm' && hop.final === '/me/pages/personal-note/index.html', '個人のページの往復が通らない');
hop = await through('/pages/personal-note/', { owner: true, me: true });
assert(hop.accounts === 'wm' && hop.final === '/me/pages/personal-note/index.html', '両方ログイン中の往復が通らない');
hop = await through('/pages/cert-drill/', { me: true });
assert(hop.final === '/pages/cert-drill/index.html', '両方の一覧に出すページの往復が通らない');

result = await admin(event('/pages/demo/index.html'));
assert(result.statusCode === 302 && result.headers.location.value.startsWith('/auth/login?return=%2Fpages%2Fdemo%2Findex.html'),
  '未ログインでページを開いたとき、ログインへ送られない');
result = await admin(event('/pages/personal-note/index.html', { owner: true }));
assert(result.statusCode === 302 && result.headers.location.value.includes('account=me') && !result.headers.location.value.includes('/_in/'),
  '持ち主でないアカウントを閲覧面へ受け渡している');
assert((await admin(event('/pages/demo/../other/index.html', { owner: true }))).statusCode === 403, 'フォルダの外へ出るパスが通ってしまう');
assert((await admin(event('/me/pages/personal-note/index.html', { owner: true, me: true }))).statusCode === 403, '個人の置き場を直接開けてしまう');
// 受け渡しの期限は60秒
result = await admin(event('/pages/demo/', { owner: true }));
const handoffExpires = Number(result.headers.location.value.match(/\/_in\/w\/(\d{10})\//)[1]);
assert(handoffExpires - now() <= 60 && handoffExpires - now() > 50, '受け渡しの期限が60秒になっていない');
console.log('✅ 管理面：本人確認のあと閲覧面へ受け渡す（ブックマーク済みのURLを含む）');

// ── 配布済みのURL：分ける前に人へ渡したURLが、分けたあとも同じページを開く ──
// 管理面のホストで配ったURL → 閲覧面の同じパスへ送られ、閲覧面の関所がそのまま通す（署名はホストに依らない）
const distributed = [
  [timedUri(), '/pages/demo/index.html', {}],
  [timedUri({ rest: '/' }), '/pages/demo/index.html', {}],
  [timedUri({ rest: '/assets/chart.png' }), '/pages/demo/assets/chart.png', {}],
  [timedUri({ slug: 'personal-note' }), '/me/pages/personal-note/index.html', {}],
  [timedUri({ mode: 'i' }), '/pages/demo/index.html', { ip: INTERNAL_IP }],
  ['/public/demo/index.html', '/public/demo/index.html', {}],
  ['/public/demo/', '/public/demo/index.html', {}],
  ['/shared/demo/index.html', '/shared/demo/index.html', { ip: INTERNAL_IP }],
];
for (const [uri, expected, viewer] of distributed) {
  for (const who of [{}, { owner: true }]) {
    result = await admin(event(uri, { ...viewer, ...who }));
    assert(result.statusCode === 302 && result.headers.location.value === CONTENT + uri, `配布済みの ${uri} が閲覧面の同じパスへ送られない`);
    const landed = await content(event(new URL(result.headers.location.value).pathname, viewer));
    assert(landed.uri === expected, `配布済みの ${uri} が、分けたあと同じページを開かない（${landed.statusCode ?? landed.uri}）`);
  }
}
// 分けていないインスタンスと、分けたあとの閲覧面で、同じ共有URLが同じファイルを指す
const plain = loadAuthFunction({ shareKey, ranges, owners });
for (const [uri, , viewer] of distributed) {
  const before = await plain(event(uri, viewer));
  const after = await content(event(uri, viewer));
  assert(before.uri && before.uri === after.uri, `${uri} の開く先が、分ける前（${before.uri}）と後（${after.uri}）で違う`);
}
// 一覧・相乗りの置き場・画面部品は今までどおり
assert((await admin(event('/index.html', { owner: true }))).uri === '/index.html', '一覧が開けない');
assert((await admin(event('/index.html', { me: true }))).uri === '/me/index.html', '個人の一覧が開けない');
assert((await admin(event('/review/index.html', { me: true }))).uri === '/review/index.html', 'インボックスが開けない');
assert((await admin(event('/u/guest1/index.html', { owner: true }))).uri === '/u/guest1/index.html', '相乗りの置き場が本人に開けない');
assert((await admin(event('/index.html'))).statusCode === 302, '未ログインの一覧がログインへ送られない');
assert((await admin(event('/whoami'))).statusCode === 200, '出口IPの確認が開けない');
console.log('✅ 配布済みのURLが分けたあとも同じページを開く／一覧・インボックスの動きは今までどおり');

// ── 分けたときの管理面の関所に、共有URLの判定が残っていない ──
const authSource = readFileSync(path.join(ROOT, 'functions', 'auth.js'), 'utf8');
const dropped = authSource.replace(/^\/\/ @split-drop-begin\n[\s\S]*?^\/\/ @split-drop-end\n/gm, '');
const begins = (authSource.match(/^\/\/ @split-drop-begin$/gm) ?? []).length;
const ends = (authSource.match(/^\/\/ @split-drop-end$/gm) ?? []).length;
assert(begins === ends && begins >= 5, `@split-drop の印の対がそろっていない（begin ${begins} / end ${ends}）`);
assert(!/handleTimedShare|ogpStub|isCrawler|isRevoked|isExtended/.test(dropped.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')),
  '分けたときの管理面の関所に、共有URLの判定が残っている');
console.log('✅ 印（@split-drop）の範囲');

// ── CloudFront Functions の文法（Node では通るのに、本番の関所では構文エラーになる書き方） ──
// 引数の中に await を書くと「SyntaxError: await in arguments」で関数が無効になり、全リクエストが 503 になる
// （2026-11-29、/sign の hasAccount(request, await ownerOf(slug)) で個人用の管理面を約7分止めた）。
// Node の vm はこの書き方を通すので、上のテストでは見つからない。ソースの字面で止める
{
  const KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'return', 'typeof', 'catch', 'await', 'function']);
  // 入れ子の括弧を1段まで許して、呼び出しの引数の中の await を拾う
  const CALL_WITH_AWAIT = /([A-Za-z_$][\w$.]*)\s*\((?:[^()]|\([^()]*\))*\bawait\b/g;
  const awaitInArguments = (source) => [...source.replace(/^\s*\/\/.*$/gm, '').matchAll(CALL_WITH_AWAIT)]
    .filter((m) => !KEYWORDS.has(m[1])).map((m) => m[0].slice(0, 60));
  for (const file of ['auth.js', 'content.js', 'view-bridge.js', 'legacy-redirect.js']) {
    const found = awaitInArguments(readFileSync(path.join(ROOT, 'functions', file), 'utf8'));
    assert(found.length === 0, `functions/${file} に、引数の中の await がある（CloudFront Functions では構文エラー）: ${found.join(' / ')}`);
  }
  // 検査そのものが、止めたい書き方を拾えること
  assert(awaitInArguments('if (!hasAccount(request, await ownerOf(slug))) x = 1;').length === 1, '引数の中の await を検出できていない');
  assert(awaitInArguments('var a = await owners.get(slug); if (await isRevoked(slug)) return (await f(x)) === 1;').length === 0, '許される書き方を誤って拾っている');
  console.log('✅ 関所のソースに、引数の中の await が無い');
}

{
  // 一覧の枠は閲覧面（別ホスト）を開くので、許可が無いと枠の中の「発行してコピー」が写せず、手でコピーする窓が出る
  const shell = readFileSync(path.join(ROOT, 'shell', 'index.html'), 'utf8');
  assert(/<iframe id="frame"[^>]*\ballow="[^"]*clipboard-write/.test(shell), '一覧の枠に allow="clipboard-write" が無い');
  console.log('✅ 一覧の枠が、閲覧面のページにクリップボードへの書き込みを許している');
  // 発表用HTML（パワポ映すマン）の「投影」は、枠にこの2つの許可が無いと、ディスプレイが2枚あっても枠の中からは1枚に見え、
  // 投影画面を手元の画面に開いてしまう（閲覧面を別ホストに分けたあとに起きた）
  for (const f of ['window-management', 'fullscreen']) {
    assert(new RegExp(`<iframe id="frame"[^>]*\\ballow="[^"]*\\b${f}\\b`).test(shell), `一覧の枠に allow="${f}" が無い`);
  }
  // 機能名だけの allow は、src を書かずに location で開くこの枠では別ホストの閲覧面に渡らない。閲覧面のホストを名指しで書いていること
  assert(/getElementById\('frame'\)\.setAttribute\('allow',[^\n]*'clipboard-write', 'window-management', 'fullscreen'[^\n]*\$\{CONTENT_ORIGIN\}/.test(shell), '一覧の枠の allow に、閲覧面のホスト（CONTENT_ORIGIN）を名指しで書いていない');
  console.log('✅ 一覧の枠が、閲覧面のページに別ディスプレイへの配置と全画面を許している');
}
