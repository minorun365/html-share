import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { loadAuthFunction } from './load-auth-function.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const require = createRequire(import.meta.url);
const shareKey = 'test-share-signing-key';
const ranges = [[3_405_803_786, 3_405_803_786]]; // 203.0.113.10/32

// 'personal-note' は個人のページ（持ち主の対応表に載っている）。'demo' は対応表に無いので仕事のページ
// 'cert-drill' は仕事・個人の両方の一覧に出すページ（値 'both'。実体は仕事の置き場所）
const handler = loadAuthFunction({ shareKey, ranges, owners: { 'personal-note': 'me', 'cert-drill': 'both', 'rv:stopped': '1' } });

function sessionValue(prefix) {
  const expires = String(Math.floor(Date.now() / 1000) + 3600);
  return `v1.${expires}.${createHmac('sha256', shareKey).update(`${prefix}:v1:${expires}`).digest('hex')}`;
}

function event(uri, { ip = '203.0.113.9', owner = false, me = false } = {}) {
  const cookies = {};
  if (owner) cookies.mb_auth = { value: sessionValue('owner') };
  if (me) cookies.mb_me = { value: sessionValue('me') };
  return {
    viewer: { ip },
    request: {
      uri,
      cookies,
      querystring: {},
      headers: {},
      method: 'GET',
    },
  };
}

function timedUri({ mode = 'p', expiresAt, slug = 'demo', signature, rest = '/index.html' }) {
  const payload = `${mode}:${expiresAt}:${slug}`;
  const sig = signature ?? createHmac('sha256', shareKey).update(payload).digest('hex');
  return `/s/${mode}/${expiresAt}/${sig}/${slug}${rest}`;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const future = Math.floor(Date.now() / 1000) + 3600;
const past = Math.floor(Date.now() / 1000) - 1;

const publicResult = await handler(event(timedUri({ expiresAt: future })));
assert(publicResult.uri === '/pages/demo/index.html', '公開リンクを実体パスへ書き換えられません');

const internalAllowed = await handler(event(timedUri({ mode: 'i', expiresAt: future }), {
  ip: '203.0.113.10',
}));
assert(internalAllowed.uri === '/pages/demo/index.html', '社内リンクを許可できません');

const internalDenied = await handler(event(timedUri({ mode: 'i', expiresAt: future })));
assert(internalDenied.statusCode === 403, '社外 IP から社内リンクへアクセスできてしまいます');

// 社内IPの無いインスタンスで出した社内限定リンクを、リンク単位の例外で配ったURLのまま開く
{
  const openHandler = loadAuthFunction({ shareKey, ranges: [], openInternalShares: [`${future}:demo`] });
  const opened = await openHandler(event(timedUri({ mode: 'i', expiresAt: future })));
  assert(opened.uri === '/pages/demo/index.html', '例外にした社内限定リンクが開けません');
  const otherSlug = await openHandler(event(timedUri({ mode: 'i', expiresAt: future, slug: 'other' })));
  assert(otherSlug.statusCode === 403, '例外にしていない slug の社内限定リンクまで開いてしまいます');
  const otherExpiry = await openHandler(event(timedUri({ mode: 'i', expiresAt: future + 60 })));
  assert(otherExpiry.statusCode === 403, '期限の違う同じ slug の社内限定リンクまで開いてしまいます');
  const badSig = await openHandler(event(timedUri({ mode: 'i', expiresAt: future, signature: '0'.repeat(64) })));
  assert(badSig.statusCode === 403, '署名の合わない例外リンクが開いてしまいます');
}

const ownerInternal = await handler(event(timedUri({ mode: 'i', expiresAt: future }), { owner: true }));
assert(ownerInternal.uri === '/pages/demo/index.html', '本人が社内リンクを確認できません');

// 期限切れは、ページを出さずに再閲覧リクエストの画面（ログイン係の /auth/reshare）へ回す
const expired = await handler(event(timedUri({ expiresAt: past })));
assert(expired.statusCode === 302, '期限切れリンクを再閲覧リクエストの画面へ回していません');
const expiredLocation = expired.headers.location.value;
assert(expiredLocation.startsWith(`/auth/reshare?u=p/${past}/`) && expiredLocation.endsWith('/demo'),
  `再閲覧リクエストの画面へ渡すURLの形が違います: ${expiredLocation}`);
assert(!expired.uri, '期限切れリンクでページ本体へ通しています');
// 止めたページは、期限切れでも再閲覧リクエストを出さない
const expiredRevoked = await handler(event(timedUri({ expiresAt: past, slug: 'stopped' })));
assert(expiredRevoked.statusCode === 403 && expiredRevoked.body.data.includes('無効'), '止めたページの期限切れURLに再閲覧リクエストを出しています');
// 署名の合わない期限切れURLは、再閲覧リクエストへ回さない
const expiredTampered = await handler(event(timedUri({ expiresAt: past, signature: '0'.repeat(64) })));
assert(expiredTampered.statusCode === 403, '署名の合わない期限切れURLを再閲覧リクエストへ回しています');

// CloudFront Functions（runtime 2.0）は関数の引数の中に await を書けない。Node の vm では通るので、ここで字面を止める。
// 2026-11-27 に parseInt(await …) を本番へ出し、関所が SyntaxError で全リクエスト 503 になった
{
  const source = readFileSync(path.join(ROOT, 'functions', 'auth.js'), 'utf8')
    .split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  const bad = source.match(/[\w$\]]\(\s*await\b|,\s*await\b/);
  assert(!bad, `関所に「引数の中の await」があります（CloudFront では SyntaxError）: ${bad?.[0]}`);
}

// 本人が延ばした期限切れURL（KeyValueStore の ex:<範囲>:<元の期限>:<slug>）は、配ったURLのまま通す
{
  const nowSec = Math.floor(Date.now() / 1000);
  const oldExpiry = nowSec - 7 * 86400;
  const extended = loadAuthFunction({ shareKey, ranges, owners: {
    [`ex:i:${oldExpiry}:demo`]: String(nowSec + 10 * 86400),
    [`ex:p:${oldExpiry}:lapsed`]: String(nowSec - 60),
    [`ex:p:${oldExpiry}:toolong`]: String(nowSec + 120 * 86400),
    [`ex:p:${oldExpiry}:stopped`]: String(nowSec + 86400), 'rv:stopped': '1',
  } });
  const ok = await extended(event(timedUri({ mode: 'i', expiresAt: oldExpiry }), { ip: '203.0.113.10' }));
  assert(ok.uri === '/pages/demo/index.html', '延ばした期限切れURLが開けません');
  const outside = await extended(event(timedUri({ mode: 'i', expiresAt: oldExpiry })));
  assert(outside.statusCode === 403 && !outside.uri, '延ばした社内限定URLが社外から開けてしまいます');
  const otherUrl = await extended(event(timedUri({ mode: 'i', expiresAt: oldExpiry - 1 }), { ip: '203.0.113.10' }));
  assert(otherUrl.statusCode === 302, '延ばしていない別のURLまで通しています');
  const otherMode = await extended(event(timedUri({ mode: 'p', expiresAt: oldExpiry })));
  assert(otherMode.statusCode === 302, '範囲の違うURLまで延長で通しています');
  const lapsed = await extended(event(timedUri({ expiresAt: oldExpiry, slug: 'lapsed' })));
  assert(lapsed.statusCode === 302, '延ばした期限も過ぎたURLを通しています');
  const capped = await extended(event(timedUri({ expiresAt: oldExpiry, slug: 'toolong' })));
  assert(capped.statusCode === 302, '90日を超えて延ばした値を通しています');
  const stoppedExt = await extended(event(timedUri({ expiresAt: oldExpiry, slug: 'stopped' })));
  assert(stoppedExt.statusCode === 403, '止めたページを延長で通しています');
}

// 別の共有くんへ移したページ（KeyValueStore の fw:<範囲>:<元の期限>:<slug>）は、発行し直したURLへ転送する
{
  const nowSec = Math.floor(Date.now() / 1000);
  const oldExpiry = nowSec - 7 * 86400;
  const target = (slug) => `https://other.example.com/s/p/${nowSec + 80 * 86400}/${'a'.repeat(64)}/${slug}/index.html`;
  const forwarded = loadAuthFunction({ shareKey, ranges, owners: {
    [`fw:p:${oldExpiry}:moved`]: `${nowSec + 80 * 86400} ${target('moved')}`,
    [`fw:p:${oldExpiry}:lapsedfw`]: `${nowSec - 60} ${target('lapsedfw')}`,
    [`fw:p:${oldExpiry}:badfw`]: `${nowSec + 86400} https://evil.example.com/phish`,
    [`fw:p:${oldExpiry}:stoppedfw`]: `${nowSec + 86400} ${target('stoppedfw')}`, 'rv:stoppedfw': '1',
  } });
  const moved = await forwarded(event(timedUri({ expiresAt: oldExpiry, slug: 'moved' })));
  assert(moved.statusCode === 302 && moved.headers.location.value === target('moved'), '移したページの配ったURLが転送されません');
  const otherFrom = await forwarded(event(timedUri({ expiresAt: oldExpiry - 1, slug: 'moved' })));
  assert(otherFrom.statusCode === 302 && otherFrom.headers.location.value.startsWith('/auth/reshare'), '転送していない別のURLまで転送しています');
  const lapsedFw = await forwarded(event(timedUri({ expiresAt: oldExpiry, slug: 'lapsedfw' })));
  assert(lapsedFw.headers.location.value.startsWith('/auth/reshare'), '期限の過ぎた転送を使っています');
  const badFw = await forwarded(event(timedUri({ expiresAt: oldExpiry, slug: 'badfw' })));
  assert(badFw.headers.location.value.startsWith('/auth/reshare'), '共有URLの形でない転送先へ送っています');
  const liveExpiry = nowSec + 7 * 86400;
  const early = loadAuthFunction({ shareKey, ranges, owners: {
    [`fw:p:${liveExpiry}:moved`]: `${nowSec + 80 * 86400} ${target('moved')}`,
    [`fw:p:${liveExpiry}:stoppedfw`]: `${nowSec + 86400} ${target('stoppedfw')}`, 'rv:stoppedfw': '1',
  } });
  const movedEarly = await early(event(timedUri({ expiresAt: liveExpiry, slug: 'moved' })));
  assert(movedEarly.statusCode === 302 && movedEarly.headers.location.value === target('moved'), '期限前に移したページの配ったURLが転送されません');
  const stayed = await early(event(timedUri({ expiresAt: liveExpiry + 1, slug: 'moved' })));
  assert(stayed.uri === '/pages/moved/index.html', '転送していない期限前のURLまで転送しています');
  const stoppedEarly = await early(event(timedUri({ expiresAt: liveExpiry, slug: 'stoppedfw' })));
  assert(stoppedEarly.statusCode === 403, '止めたページを期限前の転送で通しています');
  const stoppedFw = await forwarded(event(timedUri({ expiresAt: oldExpiry, slug: 'stoppedfw' })));
  assert(stoppedFw.statusCode === 403, '止めたページを転送しています');
}

// 期限は最長90日。それより先の期限は、署名が正しくても止める
const tooLong = await handler(event(timedUri({ expiresAt: Math.floor(Date.now() / 1000) + 91 * 86400 })));
assert(tooLong.statusCode === 403, '90日を超える期限の共有URLが通ってしまいます');
const ninetyDays = await handler(event(timedUri({ expiresAt: Math.floor(Date.now() / 1000) + 90 * 86400 })));
assert(ninetyDays.statusCode !== 403, '90日の共有URLが止まってしまいます');

// revoke: true にしたページは、署名と期限が正しくても止まる。ほかのページは巻き込まない
const revoked = await handler(event(timedUri({ expiresAt: future, slug: 'stopped' })));
assert(revoked.statusCode === 403, '止めたページの共有URLが開けてしまいます');
assert(revoked.body.data.includes('無効'), '止めた共有URLの案内が表示されません');

const tampered = await handler(event(timedUri({ expiresAt: future, signature: '0'.repeat(64) })));
assert(tampered.statusCode === 403, '改ざんされた署名を許可してしまいます');

const traversal = await handler(event(timedUri({ expiresAt: future, rest: '/%2e%2e/manifest.json' })));
assert(traversal.statusCode === 403, '共有対象外へのパス移動を許可してしまいます');

const ownerPage = await handler(event('/pages/demo/index.html', { owner: true }));
assert(ownerPage.uri === '/pages/demo/index.html', 'Cognito認証後の本人アクセスが壊れています');

const ownerDirectory = await handler(event('/pages/demo/', { owner: true }));
assert(
  ownerDirectory.uri === '/pages/demo/index.html',
  '末尾を省いた本人URLを index.html へ補完できません',
);

const unauthenticated = await handler(event('/pages/demo/index.html'));
assert(unauthenticated.statusCode === 302, '未認証の本人ページをログインへ転送できません');
assert(
  unauthenticated.headers.location.value.startsWith('/auth/login?return='),
  'CognitoログインURLが不正です',
);

const unauthenticatedDirectory = await handler(event('/pages/demo/'));
assert(
  unauthenticatedDirectory.headers.location.value.includes(
    encodeURIComponent('/pages/demo/index.html'),
  ),
  '末尾を省いた本人URLの認証後 return パスを補完できません',
);

const legacyPublic = await handler(event('/public/demo/index.html'));
assert(legacyPublic.uri === '/public/demo/index.html', '従来の公開リンクが壊れています');

const legacyPublicDirectory = await handler(event('/public/demo/'));
assert(
  legacyPublicDirectory.uri === '/public/demo/index.html',
  '末尾を省いた従来の公開URLを index.html へ補完できません',
);

const timedDirectory = await handler(event(timedUri({ expiresAt: future, rest: '/' })));
assert(
  timedDirectory.uri === '/pages/demo/index.html',
  '末尾を省いた期限付きURLを index.html へ補完できません',
);

// ── 社内限定リンクのリンクプレビュー（2026-09-19 追加） ────────────────
//
// Slack / Teams はクラウド側から取りに来るので社内 IP 判定を必ず外れる。
// 署名と期限が有効なときだけ、中身を含まないプレビューを返す。
// ここのテストが守っているのは「出す」ことより「余計なものを出さない」こと。

function crawlerEvent(uri, options = {}) {
  const e = event(uri, options);
  e.request.headers['user-agent'] = {
    value: 'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  };
  return e;
}

const stub = await handler(crawlerEvent(timedUri({ mode: 'i', expiresAt: future })));
assert(stub.statusCode === 200, '社内限定リンクでプレビューを返せません');
assert(/og:title/.test(stub.body.data), 'プレビューに og:title がありません');
assert(/og:image/.test(stub.body.data), 'プレビューに og:image がありません');
assert(/# HTML共有くん/.test(stub.body.data), 'プレビューにアプリ名がありません');
// ここが設計の核心。ページを特定できる文字列を1つも含めない。
assert(!/demo/.test(stub.body.data), 'プレビューにページの slug が漏れています');

const expiredStub = await handler(crawlerEvent(timedUri({ mode: 'i', expiresAt: past })));
assert(expiredStub.statusCode !== 200 && !expiredStub.uri, '期限切れのリンクにプレビューを返しています');

const badSignatureStub = await handler(
  crawlerEvent(timedUri({ mode: 'i', expiresAt: future, signature: '0'.repeat(64) })),
);
assert(badSignatureStub.statusCode === 403, '署名が不正なリンクにプレビューを返しています');

const sharedStub = await handler(crawlerEvent('/shared/demo-12345678/index.html'));
assert(sharedStub.statusCode === 200, '無期限の社内限定リンクでプレビューを返せません');
assert(!/demo/.test(sharedStub.body.data), 'プレビューにページの slug が漏れています');

const sharedHuman = await handler(event('/shared/demo-12345678/index.html'));
assert(sharedHuman.statusCode === 403, '社外 IP の人に /shared/ が開いています');

// 公開リンクは差し替えない。ページ自身が持つ OGP タグを読ませる。
const publicCrawler = await handler(crawlerEvent(timedUri({ mode: 'p', expiresAt: future })));
assert(
  publicCrawler.uri === '/pages/demo/index.html',
  '公開リンクがプレビュー用の応答へ差し替わっています',
);

// 社内 IP から来たクローラーには、本物のページを返す（プレビューで上書きしない）
const internalIpCrawler = await handler(
  crawlerEvent(timedUri({ mode: 'i', expiresAt: future }), { ip: '203.0.113.10' }),
);
assert(
  internalIpCrawler.uri === '/pages/demo/index.html',
  '社内 IP からのアクセスがプレビューへ差し替わっています',
);

// プレビュー画像は認証を持たないクローラーが取りに来る。ここが 302 だと画像が出ない。
const ogImage = await handler(event('/og/demo-abc123def456.jpg'));
assert(
  ogImage.uri === '/og/demo-abc123def456.jpg',
  'OGP画像が認証なしで取れません（Slack / Teams から画像が見えなくなります）',
);
const ogImageFromCrawler = await handler(crawlerEvent('/og/internal.jpg'));
assert(ogImageFromCrawler.uri === '/og/internal.jpg', '社内限定リンク共通の画像が取れません');
// LINE にだけ横長の画像を返す。Slack・X・Teams は正方形のまま
for (const [ua, name, want] of [
  ['facebookexternalhit/1.1;line-poker/1.0', 'card', 'card-line'],
  ['facebookexternalhit/1.1;line-poker/1.0', 'internal', 'internal-line'],
  ['Slack-ImgProxy (+https://api.slack.com/robots)', 'card', 'card'],
  ['Twitterbot/1.0', 'card', 'card'],
  ['facebookexternalhit/1.1', 'card', 'card'],
]) {
  const image = event(`/og/${name}.jpg`);
  image.request.headers = { ...image.request.headers, 'user-agent': { value: ua } };
  assert((await handler(image)).uri === `/og/${want}.jpg`, `${ua} に返す画像が違います`);
}

// アイコンは Cookie 無しで取れること。iPhone のホーム画面追加は Cookie を持たずに取りに来る
for (const uri of [
  '/icons/apple-touch-icon.png', '/icons/icon-192.png', '/favicon.ico',
  '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png', '/apple-touch-icon-240x240.png',
]) {
  assert((await handler(event(uri))).uri === uri, `アイコン ${uri} が認証なしで取れません（ホーム画面のアイコンが作られません）`);
}
// 似た名前でもアイコン以外は通さない。起動用URLのトークンを含むホーム画面アプリの設定も同じ
for (const uri of ['/app.webmanifest', '/apple-touch-icon.png/../index.html', '/favicon.ico.html', '/icons-list.html']) {
  assert((await handler(event(uri))).statusCode === 302, `${uri} が認証なしで取れてしまいます`);
}

console.log('✅ 期限付き共有URLと従来URLのアクセス制御を検証しました');
console.log('✅ 社内限定リンクのプレビューが、中身を出さずに返ることを検証しました');
console.log('✅ OGP画像とアイコンが認証なしで取れることを検証しました');

// ── 仕事と個人の出し分け（2026-10-24 追加） ────────────────────────────
//
// URL は仕事も個人も同じ。ページの持ち主（KeyValueStore）のアカウントでログインしているときだけ
// 通し、個人のページは S3 の me/ 配下の実体へ中で書き換える。ここが崩れると仕事と個人が混ざる。

const meOnly = { me: true };
const meView = (e) => { e.request.cookies.mb_view = { value: 'me' }; return e; };

const myPage = await handler(event('/pages/personal-note/', meOnly));
assert(myPage.uri === '/me/pages/personal-note/index.html', '個人のページを個人のログインで開けません');
const workToMine = await handler(event('/pages/personal-note/index.html', { owner: true }));
assert(workToMine.statusCode === 302 && workToMine.headers.location.value.endsWith('&account=me'),
  '会社アドレスのログインで個人のページを開けてしまいます（個人のログインへ送っていない）');
const meToWork = await handler(event('/pages/demo/index.html', meOnly));
assert(meToWork.statusCode === 302 && meToWork.headers.location.value.endsWith('&account=work'),
  '個人アドレスのログインで仕事のページを開けてしまいます');
const bothOnMine = await handler(event('/pages/personal-note/index.html', { owner: true, me: true }));
assert(bothOnMine.uri === '/me/pages/personal-note/index.html', '両方ログインしているPCで個人のページを開けません');
const bothOnWork = await handler(meView(event('/pages/demo/index.html', { owner: true, me: true })));
assert(bothOnWork.uri === '/pages/demo/index.html', '個人の一覧を見ているときに仕事のページへのリンクを開けません');

// 実体の置き場所（/me/）を外から直接開かせない
for (const uri of ['/me/pages/personal-note/index.html', '/me/manifest.json', '/me/index.html']) {
  const direct = await handler(event(uri, { owner: true, me: true }));
  assert(direct.statusCode === 403, `実体の置き場所 ${uri} を直接開けてしまいます`);
}

// トップと一覧は、いま見ている側のもの
assert((await handler(event('/', meOnly))).uri === '/me/index.html', '個人だけのログインでトップが個人の一覧になりません');
assert((await handler(event('/manifest.json', meOnly))).uri === '/me/manifest.json', '個人だけのログインで個人の一覧を返せません');
for (const name of ['/list.json', '/archive.json']) {
  assert((await handler(event(name, meOnly))).uri === `/me${name}`, `個人だけのログインで ${name} が個人の側へ向かない`);
  assert((await handler(event(name, { owner: true }))).uri === name, `仕事のログインで ${name} が仕事の側を返さない`);
}
assert((await handler(event('/', { owner: true }))).uri === '/index.html', '仕事のトップが壊れています');
assert((await handler(event('/', { owner: true, me: true }))).uri === '/index.html', '両方ログインの既定は仕事の一覧のはずです');
assert((await handler(meView(event('/', { owner: true, me: true })))).uri === '/me/index.html',
  '切り替えで個人を選んだのに仕事の一覧を返しています');
const named = event('/manifest.json', { owner: true, me: true });
named.request.querystring = { account: { value: 'me' } };
assert((await handler(named)).uri === '/me/manifest.json', '個人のページの画面が個人の一覧を名指しで取れません');
const namedWithout = event('/manifest.json', { owner: true });
namedWithout.request.querystring = { account: { value: 'me' } };
assert((await handler(namedWithout)).uri === '/manifest.json', 'ログインしていない側の一覧を名指しで取れてしまいます');
assert((await handler(event('/app.webmanifest', meOnly))).uri === '/app.webmanifest', 'ホーム画面アプリの設定は仕事と共通（色は青で統一）');
const anonymousTop = await handler(event('/'));
assert(anonymousTop.statusCode === 302 && !anonymousTop.headers.location.value.includes('account='),
  '未ログインのトップで、どちらかのアドレスを決め打ちしています');

for (const uri of ['/og-not-here.html']) {
  assert((await handler(event(uri, meOnly))).statusCode === 302, `個人のログインで仕事側の ${uri} を開けてしまいます`);
}
for (const uri of ['/review/index.html', '/page-list.js', '/mobile-page-shell.js', '/sw.js', '/share-config.json']) {
  assert((await handler(event(uri, meOnly))).uri === uri, `個人のログインで共通部品 ${uri} を読めません`);
}

// 切り替え
const toMe = await handler(event('/switch/me', { owner: true, me: true }));
assert(toMe.statusCode === 302 && toMe.cookies?.mb_view?.value === 'me', '個人の一覧へ切り替えられません');
const toMeWithout = await handler(event('/switch/me', { owner: true }));
assert(toMeWithout.statusCode === 302 && toMeWithout.headers.location.value.includes('account=me')
  && !toMeWithout.cookies, '個人にログインしていないのに個人へ切り替えています');

const sessionBoth = JSON.parse((await handler(event('/session.json', { owner: true, me: true }))).body.data);
assert(sessionBoth.work === true && sessionBoth.me === true && sessionBoth.active === 'work', 'ログイン状態を返せません');
const sessionNone = JSON.parse((await handler(event('/session.json'))).body.data);
assert(sessionNone.work === false && sessionNone.me === false && sessionNone.active === null, '未ログインなのにログイン済みと返しています');
assert(JSON.stringify(sessionBoth.accounts) === JSON.stringify([
  { id: 'work', email: 'work@example.com' }, { id: 'me', email: 'me@example.com' },
]), 'ログイン中のメールアドレスの一覧を返せません');
assert(sessionNone.accounts.length === 0, '未ログインの相手にメールアドレスを返しています');
const sessionMe = JSON.parse((await handler(event('/session.json', meOnly))).body.data);
assert(sessionMe.accounts.length === 1 && sessionMe.accounts[0].email === 'me@example.com',
  'ログインしていないアカウントのメールアドレスまで返しています');

// 個人のページの期限付き共有URLも形は同じ。持ち主を引いて実体へ書き換える
const meShare = await handler(event(timedUri({ expiresAt: future, slug: 'personal-note' })));
assert(meShare.uri === '/me/pages/personal-note/index.html', '個人のページの共有URLを実体へ書き換えられません');

// 両方の一覧に出すページ：どちらのログインでも仕事の置き場所の実体を返す。未ログインはアドレスを決め打ちしない
for (const [label, opts] of [['会社だけ', { owner: true }], ['個人だけ', meOnly], ['両方', { owner: true, me: true }]]) {
  const shared = await handler(event('/pages/cert-drill/index.html', opts));
  assert(shared.uri === '/pages/cert-drill/index.html', `${label}のログインで両方のページを開けません`);
}
const sharedAnon = await handler(event('/pages/cert-drill/index.html'));
assert(sharedAnon.statusCode === 302 && !sharedAnon.headers.location.value.includes('account='),
  '未ログインで両方のページを開くと、どちらかのアドレスを決め打ちしています');
const bothShare = await handler(event(timedUri({ expiresAt: future, slug: 'cert-drill' })));
assert(bothShare.uri === '/pages/cert-drill/index.html', '両方のページの共有URLが仕事の置き場所を指していません');

console.log('✅ 仕事と個人のログインで開けるページが分かれることを検証しました');
console.log('✅ 両方の一覧に出すページが、どちらのログインでも開けることを検証しました');

assert((await handler(event('/review/index.html'))).statusCode === 302, '未ログインでインボックスを開けています');

// ── 相乗りユーザー（cdk.json の guests）。見られるのは /u/<id>/ 配下だけ ──
function guestEvent(uri, id = 'guest1', host = 'app.example.com') {
  const e = event(uri);
  e.request.cookies[`mb_g_${id}`] = { value: sessionValue(`guest:${id}`) };
  e.request.headers = { host: { value: host } };
  return e;
}
const guestOwn = await handler(guestEvent('/u/guest1/demo/index.html'));
assert(guestOwn.uri === '/u/guest1/demo/index.html', '相乗りユーザーが自分の置き場を開けません');
const guestDir = await handler(guestEvent('/u/guest1/'));
assert(guestDir.uri === '/u/guest1/index.html', '相乗りユーザーの置き場のトップが開けません');
for (const uri of ['/pages/demo/index.html', '/pages/personal-note/index.html', '/pages/cert-drill/index.html',
  '/manifest.json', '/me/index.html', '/review/index.html', '/page-list.js', '/u/other/index.html']) {
  const r = await handler(guestEvent(uri));
  assert(r.statusCode === 302 || r.statusCode === 403, `相乗りユーザーの Cookie で ${uri} が通ってしまいます`);
}
const guestTop = await handler(guestEvent('/'));
assert(guestTop.statusCode === 302 && guestTop.headers.location.value === '/u/guest1/', '相乗りユーザーのトップが置き場へ飛びません');
// 他人の署名の頭で作った Cookie は通さない（本人の Cookie を mb_g_guest1 に入れても不可）
const forged = event('/u/guest1/index.html');
forged.request.cookies.mb_g_guest1 = { value: sessionValue('owner') };
assert((await handler(forged)).statusCode === 302, '仕事の署名を相乗りの Cookie 名へ移すと通ってしまいます');
// 本人（仕事）は相乗りユーザーの置き場も見られる
assert((await handler(event('/u/guest1/index.html', { owner: true }))).uri === '/u/guest1/index.html', '本人が相乗りの置き場を開けません');
// 未ログインは置き場もログインへ。別入口から来たら戻り先の host を付ける
const anonAlt = event('/u/guest1/index.html');
anonAlt.request.headers = { host: { value: 'd111.cloudfront.net' } };
const anonAltResult = await handler(anonAlt);
assert(anonAltResult.statusCode === 302 && anonAltResult.headers.location.value.includes('&host=d111.cloudfront.net'), '別入口のログインに host が付きません');
const anonMain = await handler(event('/u/guest1/index.html'));
assert(!anonMain.headers.location.value.includes('host='), '独自ドメインのログインに host が付いてしまいます');
assert((await handler(guestEvent('/u/guest1/../pages/demo/index.html'))).statusCode === 403, '相乗りの置き場から .. で外へ出られます');
console.log('✅ 相乗りユーザーの分離テスト通過');
