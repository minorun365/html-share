// 署名鍵を替えたインスタンス（.signing-key）の検査。
//   - 本人のログイン・閲覧用 Cookie・受け渡し・共有URLの署名は、新しい鍵だけで通る
//   - 替える前の鍵（.share-salt）で署名した共有URLは、期限が legacyShareKeyUntil までの物だけ開く
//   - 期限が切れた古いURLは「もう一度見たい」の画面へ送るだけで、ページは開かない
//   - 替えていないインスタンスでは、古い鍵という考え方が無い（test-auth.mjs・test-content-split.mjs が見る）
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAuthFunction, loadContentFunction } from './load-auth-function.mjs';
import { parseReshareToken } from '../functions/auth-handler.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NEW = 'new-signing-key-0123456789abcdef';
const OLD = 'old-share-salt-leaked-0123456789';
const now = () => Math.floor(Date.now() / 1000);
const UNTIL = now() + 90 * 86400 + 3600; // 替えた時刻＋90日＋1時間
const ranges = [[3_405_803_786, 3_405_803_786]];
const CONTENT = 'https://pages.example.com';
const owners = { 'personal-note': 'me' };

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
const hmac = (key, payload) => createHmac('sha256', key).update(payload).digest('hex');
function event(uri, cookies = {}) {
  return { viewer: { ip: '203.0.113.9' }, request: { uri, cookies, querystring: {}, headers: {}, method: 'GET' } };
}
const shareUri = (key, { mode = 'p', expiresAt = now() + 3600, slug = 'demo' } = {}) =>
  `/s/${mode}/${expiresAt}/${hmac(key, `${mode}:${expiresAt}:${slug}`)}/${slug}/index.html`;
const ownerCookie = (key) => { const e = String(now() + 3600); return { mb_auth: { value: `v1.${e}.${hmac(key, `owner:v1:${e}`)}` } }; };
const viewCookie = (key) => { const e = String(now() + 3600); return { '__Host-kv': { value: `w.${e}.${hmac(key, `viewer:w:${e}`)}` } }; };

const rotated = { shareKey: NEW, oldShareKey: OLD, oldShareUntil: UNTIL, ranges, owners };
const content = loadContentFunction(rotated);
const admin = loadAuthFunction({ ...rotated, contentOrigin: CONTENT });
const single = loadAuthFunction(rotated); // 閲覧面を分けていないインスタンスで鍵だけ替えた場合

for (const [name, gate] of [['閲覧面', content], ['分けていない関所', single]]) {
  // 新しい鍵の共有URLは開く
  assert((await gate(event(shareUri(NEW)))).uri === '/pages/demo/index.html', `${name}：新しい鍵の共有URLが開かない`);
  // 替える前に配った共有URL（古い鍵・期限は90日以内）は、配ったURLのまま開く
  assert((await gate(event(shareUri(OLD)))).uri === '/pages/demo/index.html', `${name}：替える前に配った共有URLが開かない`);
  assert((await gate(event(shareUri(OLD, { expiresAt: UNTIL })))).uri === '/pages/demo/index.html', `${name}：期限ちょうどの古いURLが開かない`);
  // 古い鍵では、期限が UNTIL より先のURLを新しく作っても通らない
  let res = await gate(event(shareUri(OLD, { expiresAt: UNTIL + 1 })));
  assert(res.statusCode === 403, `${name}：古い鍵で作った、期限が先のURLが通ってしまう`);
  // 期限が切れた古いURLは「もう一度見たい」へ送る（ページは返さない）
  res = await gate(event(shareUri(OLD, { expiresAt: now() - 60 })));
  assert(res.statusCode === 302 && res.headers.location.value.includes('/auth/reshare?u=p/'), `${name}：期限切れの古いURLがリクエスト画面へ送られない`);
  // でたらめな鍵は通らない
  assert((await gate(event(shareUri('unknown-key')))).statusCode === 403, `${name}：知らない鍵のURLが通ってしまう`);
}
console.log('✅ 共有URL：新しい鍵と、替える前の鍵（期限が90日以内）だけが通る');

// 90日を過ぎたあとの状態（UNTIL が過去）：古い鍵のURLは、期限内のように見せかけても開かない
{
  const pastUntil = now() - 10;
  const later = loadContentFunction({ ...rotated, oldShareUntil: pastUntil });
  let res = await later(event(shareUri(OLD, { expiresAt: now() + 3600 })));
  assert(res.statusCode === 403, '90日を過ぎたあと、古い鍵で新しく作った共有URLが開いてしまう');
  res = await later(event(shareUri(OLD, { expiresAt: pastUntil - 100 })));
  assert(res.statusCode === 302 && res.headers.location.value.includes('/auth/reshare'), '90日を過ぎたあと、配布済みの古いURLがリクエスト画面へ送られない');
  assert((await later(event(shareUri(NEW)))).uri === '/pages/demo/index.html', '90日を過ぎたあと、新しい鍵のURLが開かない');
  // 閲覧面を分けていない関所でも同じ
  const laterSingle = loadAuthFunction({ ...rotated, oldShareUntil: pastUntil });
  res = await laterSingle(event(shareUri(OLD, { expiresAt: now() + 3600 })));
  assert(res.statusCode === 403, '90日を過ぎたあと、分けていない関所で古い鍵の新しい共有URLが開いてしまう');
  res = await laterSingle(event(shareUri(OLD, { expiresAt: pastUntil - 100 })));
  assert(res.statusCode === 302 && res.headers.location.value.includes('/auth/reshare'), '90日を過ぎたあと、分けていない関所で古いURLがリクエスト画面へ送られない');
  console.log('✅ 90日を過ぎたあと：古い鍵のURLはリクエスト画面だけ');
}

// 本人のログイン・閲覧用 Cookie・受け渡し・署名は、古い鍵では通らない
{
  assert((await admin(event('/index.html', ownerCookie(NEW)))).uri === '/index.html', '新しい鍵のログインで一覧が開かない');
  let res = await admin(event('/index.html', ownerCookie(OLD)));
  assert(res.statusCode === 302 && res.headers.location.value.startsWith('/auth/login'), '古い鍵で作ったログインの Cookie が通ってしまう');
  res = await single(event('/pages/demo/index.html', ownerCookie(OLD)));
  assert(res.statusCode === 302, '分けていない関所で、古い鍵のログインの Cookie が通ってしまう');
  res = await admin(event('/pages/demo/', ownerCookie(OLD)));
  assert(res.statusCode === 302 && !res.headers.location.value.includes('/_in/'), '古い鍵のログインで閲覧面へ受け渡してしまう');

  assert((await content(event('/demo/', viewCookie(NEW)))).uri === '/pages/demo/index.html', '新しい鍵の閲覧用 Cookie でページが開かない');
  res = await content(event('/demo/', viewCookie(OLD)));
  assert(res.statusCode === 302, '古い鍵で作った閲覧用 Cookie が通ってしまう');
  const hexp = String(now() + 60);
  res = await content(event(`/_in/w/${hexp}/${hmac(OLD, `handoff:w:${hexp}:demo`)}/demo/`));
  assert(res.statusCode === 403 && !res.cookies, '古い鍵で作った受け渡しで閲覧用 Cookie が渡ってしまう');

  // 管理面が返す共有URLの署名は、新しい鍵の物
  const sign = event('/sign', ownerCookie(NEW));
  const until = String(now() + 86400);
  sign.request.querystring = { m: { value: 'p' }, e: { value: until }, s: { value: 'demo' } };
  res = await admin(sign);
  assert(JSON.parse(res.body.data).signature === hmac(NEW, `p:${until}:demo`), '共有URLの署名が新しい鍵で作られていない');
  console.log('✅ ログイン・閲覧用 Cookie・受け渡し・署名：新しい鍵だけ');
}

// 「もう一度見たい」の受け口（Lambda）：新旧どちらの鍵の署名でも受け付ける。知らない鍵は受け付けない
{
  const expired = now() - 60;
  const token = (key) => `p/${expired}/${hmac(key, `p:${expired}:demo`)}/demo`;
  delete process.env.LEGACY_SHARE_KEY;
  assert(parseReshareToken(token(NEW), NEW)?.slug === 'demo', '新しい鍵のリクエストを受け付けない');
  assert(parseReshareToken(token(OLD), NEW) === null, '替えていないインスタンスが、別の鍵のリクエストを受け付けている');
  process.env.LEGACY_SHARE_KEY = OLD;
  try {
    assert(parseReshareToken(token(OLD), NEW)?.expired === true, '替える前の鍵のリクエストを受け付けない');
    assert(parseReshareToken(token('unknown-key'), NEW) === null, '知らない鍵のリクエストを受け付けている');
  } finally {
    delete process.env.LEGACY_SHARE_KEY;
  }
  console.log('✅ 「もう一度見たい」：新旧の鍵のURLから送れる');
}

// 替えていないインスタンス：古い鍵の欄は空で、どの鍵の代わりにもならない
{
  const plain = loadContentFunction({ shareKey: NEW, ranges, owners });
  assert((await plain(event(shareUri(OLD)))).statusCode === 403, '替えていないインスタンスで、別の鍵の共有URLが通ってしまう');
  assert((await plain(event(shareUri('')))).statusCode === 403, '空の鍵で署名したURLが通ってしまう');
  const source = readFileSync(path.join(ROOT, 'bin', 'app.ts'), 'utf8');
  assert(/legacyShareKey: rotated \? previousKey : undefined/.test(source), '古い鍵を渡すのは .signing-key があるインスタンスだけ');
  assert(/existsSync\(previousKeyFile\) \? readFileSync\(previousKeyFile, 'utf8'\)\.trim\(\) : shareSalt/.test(source), '1つ前の鍵は .signing-key-previous、無ければ .share-salt');
  console.log('✅ 替えていないインスタンスは今までどおり');
}
