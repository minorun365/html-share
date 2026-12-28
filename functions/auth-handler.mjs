import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  AdminCreateUserCommand, AdminDeleteUserCommand, CognitoIdentityProviderClient, ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const ssm = new SSMClient({});
export const FLOW_TTL_SECONDS = 30 * 60;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
let signingKeyPromise;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not configured`);
  return value;
}

export async function signingKey() {
  if (!signingKeyPromise) {
    signingKeyPromise = ssm.send(new GetParameterCommand({
      Name: required('SESSION_SIGNING_PARAMETER_NAME'),
      WithDecryption: true,
    })).then((result) => {
      const value = result.Parameter?.Value?.trim();
      if (!value) throw new Error('Session signing key is empty');
      return value;
    });
  }
  return signingKeyPromise;
}

let shareKeyPromise;
/** 共有URLの署名鍵。ログインの鍵と分けたインスタンスだけ別のパラメータにある */
async function shareKey() {
  const name = process.env.SHARE_SIGNING_PARAMETER_NAME;
  if (!name) return signingKey();
  shareKeyPromise ??= ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
    .then((result) => {
      const value = result.Parameter?.Value?.trim();
      if (!value) throw new Error('Share signing key is empty');
      return value;
    })
    .catch((error) => { shareKeyPromise = undefined; throw error; });
  return shareKeyPromise;
}

function hmac(key, value) {
  return createHmac('sha256', key).update(value).digest('hex');
}

function equalsHex(left, right) {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

/** script の中へ値を埋める。JSON.stringify だけでは「</script>」がそのまま残り、値の中のタグが動く */
export function scriptJson(value) {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

export function sanitizeReturnPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return '/';
  if (value.includes('\\') || /[\r\n]/.test(value)) return '/';
  return value;
}

export function createSignedState(returnPath, key, now = Math.floor(Date.now() / 1000), origin = undefined) {
  const payload = Buffer.from(JSON.stringify({
    exp: now + FLOW_TTL_SECONDS,
    nonce: randomBytes(16).toString('base64url'),
    returnPath: sanitizeReturnPath(returnPath),
    ...(origin ? { origin } : {}),
  })).toString('base64url');
  return `${payload}.${hmac(key, `state:${payload}`)}`;
}

export function verifySignedState(state, key, now = Math.floor(Date.now() / 1000)) {
  const [payload, signature, extra] = String(state ?? '').split('.');
  if (!payload || !signature || extra) throw new Error('Invalid state');
  if (!equalsHex(signature, hmac(key, `state:${payload}`))) throw new Error('Invalid state signature');

  const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (!Number.isInteger(parsed.exp) || parsed.exp <= now) throw new Error('Expired state');
  return sanitizeReturnPath(parsed.returnPath);
}

/** 署名を確かめたあとの state から、ログインを始めた入口（別入口のときだけ入っている）を読む */
export function stateOrigin(state) {
  const [payload] = String(state ?? '').split('.');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).origin;
}

/** 名簿は件数が増えると Lambda の環境変数の上限（合計4KB）を超えるので、ビルド時にコードへ埋め込む（esbuild の define）。テストとローカルでは環境変数 GUESTS を読む */
// eslint-disable-next-line no-undef
const guestsJson = () => (typeof BUNDLED_GUESTS_JSON === 'string' ? BUNDLED_GUESTS_JSON : process.env.GUESTS);
/** 相乗りユーザー（id → メールアドレス）。cdk.json の guests がビルド時の埋め込み（BUNDLED_GUESTS_JSON）で届く */
export function parseGuests(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

/**
 * 名簿のハッシュ。アドレスそのものは設定に置かず、セッション署名の鍵で作った HMAC だけを置く。
 * 鍵が無いと照合できないので、名前から推測したアドレスで名簿を引かれても中身は分からない
 */
export function memberHash(email, key) {
  return hmac(key, `member:v1:${String(email ?? '').trim().toLowerCase()}`);
}

/**
 * メールアドレスが相乗りユーザーなら、その id。
 * guests の値はアドレス1つ（従来）か、{ members: [ハッシュ…] }（名簿。複数人で1つの置き場を見る）
 */
export function guestForEmail(email, guests, key = undefined) {
  const value = String(email ?? '').trim().toLowerCase();
  if (!value) return null;
  for (const [id, entry] of Object.entries(guests)) {
    if (!/^[a-z0-9-]+$/.test(id)) continue;
    if (typeof entry === 'string') {
      if (entry.toLowerCase() === value) return id;
    } else if (key && entry && Array.isArray(entry.members)) {
      const hash = memberHash(value, key);
      if (entry.members.some((member) => equalsHex(String(member), hash))) return id;
    }
  }
  return null;
}

export function createGuestSession(id, key, now = Math.floor(Date.now() / 1000)) {
  const expires = String(now + SESSION_TTL_SECONDS);
  return `v1.${expires}.${hmac(key, `guest:${id}:v1:${expires}`)}`;
}

/** 関所が付けてきた host が登録済みの別入口なら、その origin。それ以外は独自ドメイン */
export function originForHost(host, altOrigins, appOrigin) {
  const match = altOrigins.find((origin) => new URL(origin).host === host);
  return match ?? appOrigin;
}

/** 画面の文言（instance.json の authText）。書いていない項目は一般の文 */
function authText(key) {
  const fallback = { reshareExample: 'どのページを、何のためにもう一度見たいか', questionExample: '例：お名前とご用件', contact: 'お急ぎの際は、共有した本人へ直接ご連絡ください。' };
  try {
    const value = JSON.parse(process.env.AUTH_TEXT || '{}')?.[key];
    return typeof value === 'string' && value ? value : fallback[key];
  } catch {
    return fallback[key];
  }
}

function altOrigins() {
  try {
    const value = JSON.parse(process.env.ALT_ORIGINS || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/**
 * ログインできるのは事前に登録した2アドレスだけで、どちらで入ったかで中身を分ける。
 * work（会社アドレス）は従来どおり mb_auth、me（個人アドレス）は mb_me。URL は同じで、
 * どのページを通すかは CloudFront Function（functions/auth.js）がページの持ち主で決める。
 * 署名の頭（owner / me）を分けているので、片方の Cookie をもう片方の名前へ移しても通らない。
 */
export const ACCOUNTS = {
  work: { cookie: 'mb_auth', prefix: 'owner' },
  me: { cookie: 'mb_me', prefix: 'me' },
};
/** 両方にログインした端末で、いまどちらの一覧を見るか（auth.js の VIEW_COOKIE_NAME と対） */
export const VIEW_COOKIE = 'mb_view';

export function createSession(account, key, now = Math.floor(Date.now() / 1000)) {
  const expires = String(now + SESSION_TTL_SECONDS);
  return `v1.${expires}.${hmac(key, `${ACCOUNTS[account].prefix}:v1:${expires}`)}`;
}

export function verifySession(account, value, key, now = Math.floor(Date.now() / 1000)) {
  const match = String(value ?? '').match(/^v1\.([0-9]{10})\.([a-f0-9]{64})$/);
  if (!match || Number(match[1]) <= now) return false;
  return equalsHex(match[2], hmac(key, `${ACCOUNTS[account].prefix}:v1:${match[1]}`));
}

export function createOwnerSession(key, now = Math.floor(Date.now() / 1000)) {
  return createSession('work', key, now);
}

export function verifyOwnerSession(value, key, now = Math.floor(Date.now() / 1000)) {
  return verifySession('work', value, key, now);
}

/** メールアドレスがどちらのアカウントか。登録していないアドレスは null */
export function accountForEmail(email, { ownerEmail, personalEmail }) {
  const value = String(email ?? '').toLowerCase();
  if (value && value === String(ownerEmail ?? '').toLowerCase()) return 'work';
  if (value && personalEmail && value === String(personalEmail).toLowerCase()) return 'me';
  return null;
}

/** ログイン画面へ事前に入れておくメールアドレス。どちらか分からないとき（トップを開いた等）は入れない */
export function loginHint(account, { ownerEmail, personalEmail }) {
  if (account === 'me') return personalEmail || undefined;
  if (account === 'work') return ownerEmail || undefined;
  return undefined;
}

function cookieMap(event) {
  const result = {};
  for (const cookie of event.cookies ?? []) {
    const index = cookie.indexOf('=');
    if (index > 0) result[cookie.slice(0, index)] = cookie.slice(index + 1);
  }
  return result;
}

function redirect(location, cookies = []) {
  return {
    statusCode: 302,
    headers: {
      location,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    cookies,
  };
}

function failure(message, statusCode = 403) {
  return {
    statusCode,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    body: `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ログインエラー</title><body style="font-family:system-ui,sans-serif;padding:3rem;text-align:center;color:#334"><h1 style="font-size:1.4rem">ログインできませんでした</h1><p>${message}</p><p><a href="/auth/login">もう一度試す</a></p>`,
  };
}


function json(statusCode, body, cookies = []) {
  return {
    statusCode,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    cookies,
    body: JSON.stringify(body),
  };
}


function cognitoUrl(pathname) {
  return new URL(pathname, required('COGNITO_ORIGIN'));
}

/**
 * ログインで要求するスコープ。aws.cognito.signin.user.admin は、ログイン直後に
 * ListWebAuthnCredentials でパスキーの有無を数えるために要る
 */
export const LOGIN_SCOPE = 'openid email aws.cognito.signin.user.admin';

/** Managed Login のドメイン（<prefix>.auth.<region>.amazoncognito.com）から、ユーザープールAPIの入口を作る */
export function cognitoApiEndpoint(cognitoOrigin) {
  const match = new URL(cognitoOrigin).host.match(/\.auth\.([a-z0-9-]+)\.amazoncognito\.com$/);
  if (!match) throw new Error('COGNITO_ORIGIN からリージョンを読めません');
  return `https://cognito-idp.${match[1]}.amazonaws.com/`;
}

/** Cognito のパスキー登録画面。登録が済むか閉じると returnTo（登録済みのコールバックURL）へ戻る */
export function passkeyAddUrl(cognitoOrigin, clientId, returnTo) {
  const url = new URL('/passkeys/add', cognitoOrigin);
  url.search = new URLSearchParams({ client_id: clientId, redirect_uri: returnTo }).toString();
  return url.toString();
}

/**
 * ログインした本人のパスキーの数。数えられなかったときは null を返し、ログインは止めない。
 * Cognito は管理者が作ったユーザーへ「パスキーを追加しますか」を出さないので、
 * 0件のときはこちらから登録画面へ回す（パスキーが無いとメールOTPしか選べない）
 */
async function countPasskeys(accessToken) {
  try {
    const response = await fetch(cognitoApiEndpoint(required('COGNITO_ORIGIN')), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AWSCognitoIdentityProviderService.ListWebAuthnCredentials',
      },
      body: JSON.stringify({ AccessToken: accessToken, MaxResults: 20 }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`ListWebAuthnCredentials failed: ${response.status}`);
    const body = await response.json();
    return Array.isArray(body.Credentials) ? body.Credentials.length : null;
  } catch (error) {
    console.error(JSON.stringify({
      level: 'warn',
      message: error instanceof Error ? error.message : 'Passkey count failed',
    }));
    return null;
  }
}

/**
 * 名簿で入った人の Cognito ユーザーを、ログインが済んだ直後に本人のトークンで消す（DeleteUser）。
 * 手元に残すのは名簿のハッシュと、こちらが署名した Cookie だけにし、アドレスを Cognito に溜めない。
 * 次に来たときは、またメールのパスコードで登録し直す
 */
async function deleteCognitoUser(accessToken) {
  try {
    const response = await fetch(cognitoApiEndpoint(required('COGNITO_ORIGIN')), {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AWSCognitoIdentityProviderService.DeleteUser',
      },
      body: JSON.stringify({ AccessToken: accessToken }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`DeleteUser failed: ${response.status}`);
    return true;
  } catch (error) {
    console.error(JSON.stringify({
      level: 'warn',
      message: error instanceof Error ? error.message : 'DeleteUser failed',
    }));
    return false;
  }
}

/** 名簿（members）で入る置き場か。アドレス1つで登録した従来の相乗りユーザーは消さない */
export function isMemberGroup(id, guests) {
  const entry = guests[id];
  return Boolean(entry && typeof entry === 'object' && Array.isArray(entry.members));
}

/** 認可画面へのリダイレクト先と、PKCE の Cookie を組む */
async function authorizeTarget({ returnPath, host, hint }) {
  const key = await signingKey();
  const origin = originForHost(host, altOrigins(), required('APP_ORIGIN'));
  const callbackUrl = `${origin}/auth/callback`;
  const state = createSignedState(returnPath, key, undefined,
    origin === required('APP_ORIGIN') ? undefined : origin);
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = cognitoUrl('/oauth2/authorize');
  url.search = new URLSearchParams({
    client_id: required('COGNITO_CLIENT_ID'),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...(hint ? { login_hint: hint } : {}),
    prompt: 'login',
    redirect_uri: callbackUrl,
    response_type: 'code',
    scope: LOGIN_SCOPE,
    state,
  }).toString();
  return {
    url: url.toString(),
    cookie: `mb_pkce=${verifier}; Path=/auth/; Secure; HttpOnly; SameSite=Lax; Max-Age=${FLOW_TTL_SECONDS}`,
  };
}

/** 戻り先が名簿で入る置き場（/u/<id>/）なら、その id */
export function memberGroupForPath(returnPath, guests) {
  const match = String(returnPath).match(/^\/u\/([a-z0-9-]+)\//);
  return match && isMemberGroup(match[1], guests) ? match[1] : null;
}

async function login(event) {
  const returnPath = sanitizeReturnPath(event.queryStringParameters?.return);
  // 名簿で入る置き場へ来た人は、Cognito の画面の前にアドレスを受ける（名簿と一致したらその場でユーザーを作る）
  if (memberGroupForPath(returnPath, parseGuests(guestsJson()))) {
    return memberForm(returnPath, event.queryStringParameters?.host);
  }
  // 開こうとしたページの持ち主のメールアドレスを入力欄へ入れておく（関所が account を付けてくる）。
  // prompt=login は、もう一方のアカウントでログインしたままの Cognito のセッションを使い回さず、
  // 必ず入り直させるため
  const hint = loginHint(event.queryStringParameters?.account, {
    ownerEmail: process.env.OWNER_EMAIL,
    personalEmail: process.env.PERSONAL_EMAIL,
  });
  const target = await authorizeTarget({ returnPath, host: event.queryStringParameters?.host, hint });
  return redirect(target.url, [target.cookie]);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/** 名簿で入る人の入口。アドレスは URL に載せず、POST の本文で送る（CloudFront のログに残さないため） */
function memberForm(returnPath, host) {
  return {
    statusCode: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    body: `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ログイン</title>
<body style="font-family:system-ui,sans-serif;max-width:420px;margin:0 auto;padding:3rem 1.4rem;color:#223">
<h1 style="font-size:1.3rem">ログイン</h1>
<p style="line-height:1.8">登録済みのメールアドレスを入れると、次の画面でパスコードがメールで届きます。</p>
<form id="f"><input id="e" type="email" required autocomplete="email" placeholder="name@example.com" style="width:100%;box-sizing:border-box;font-size:1rem;padding:.7rem;border:1px solid #99a;border-radius:8px">
<button style="margin-top:1rem;width:100%;font-size:1rem;padding:.7rem;border:0;border-radius:8px;background:#1673c7;color:#fff">次へ</button></form>
<p id="m" style="color:#b33;line-height:1.8"></p>
<div id="q" style="display:none;margin-top:1.6rem;padding-top:1.2rem;border-top:1px solid #ccd">
<h2 style="font-size:1.05rem">閲覧のリクエスト</h2>
<p style="line-height:1.8">上のアドレスでリクエストを送れます。お名前を添えてください。アドレスは保存せず、照合用の値だけを管理者へ届けます。</p>
<form id="qf"><textarea id="c" required maxlength="500" rows="4" placeholder="${escapeHtml(authText('questionExample'))}" style="width:100%;box-sizing:border-box;font-size:1rem;padding:.7rem;border:1px solid #99a;border-radius:8px"></textarea>
<button style="margin-top:.8rem;width:100%;font-size:1rem;padding:.7rem;border:0;border-radius:8px;background:#1673c7;color:#fff">リクエストを送る</button></form>
<p id="qm" style="color:#b33;line-height:1.8"></p></div>
<script>
const ret=${scriptJson(returnPath)},host=${scriptJson(host ?? '')};
async function sha256(t){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('')}
document.getElementById('f').addEventListener('submit',async(ev)=>{ev.preventDefault();const m=document.getElementById('m');m.textContent='';
const body=JSON.stringify({email:document.getElementById('e').value,return:ret,host});
try{const r=await fetch('/auth/member',{method:'POST',headers:{'content-type':'application/json','x-amz-content-sha256':await sha256(body)},body});
const j=await r.json();if(j.next){location.href=j.next}else{m.textContent=j.message||'ログインできませんでした。';if(r.status===403)document.getElementById('q').style.display='block'}}catch{m.textContent='時間を置いて、もう一度お試しください。'}});
document.getElementById('qf').addEventListener('submit',async(ev)=>{ev.preventDefault();const m=document.getElementById('qm');m.textContent='';
const body=JSON.stringify({email:document.getElementById('e').value,comment:document.getElementById('c').value,return:ret});
try{const r=await fetch('/auth/member-request',{method:'POST',headers:{'content-type':'application/json','x-amz-content-sha256':await sha256(body)},body});
const j=await r.json();m.style.color=r.ok?'#1a6b38':'#b33';m.textContent=j.message||'送れませんでした。';if(r.ok)document.getElementById('qf').style.display='none'}catch{m.textContent='時間を置いて、もう一度お試しください。'}});
</script>`,
  };
}

/** 名簿と一致したら Cognito のユーザーを作る（パスワードなし・招待メールなし）。もうあれば作り直さない */
async function ensureCognitoUser(email) {
  try {
    await new CognitoIdentityProviderClient({}).send(new AdminCreateUserCommand({
      UserPoolId: required('USER_POOL_ID'),
      Username: email,
      MessageAction: 'SUPPRESS',
      UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
    }));
  } catch (error) {
    if (error?.name !== 'UsernameExistsException') throw error;
  }
}

/** 申請のカードの id。同じ人の申請は同じ id になり、二重に積まない（インボックスの id の形に合わせる） */
export function requestId(group, hash) {
  const h = createHash('sha256').update(`member-request:${group}:${hash}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * 名簿に無い人の閲覧申請。アドレスは保存せず、名簿用のハッシュとコメントだけをインボックスのカードにする。
 * 承認したら npm run member:approve が名簿へハッシュを足す
 */
async function memberRequest(event) {
  if ((event.requestContext?.http?.method ?? 'GET') !== 'POST') return failure('ページが見つかりません。', 404);
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  let input;
  try { input = JSON.parse(raw); } catch { return json(400, { message: '入力を読めませんでした。' }); }
  const email = String(input.email ?? '').trim().toLowerCase();
  const comment = String(input.comment ?? '').replace(/[\u0000-\u0008\u000b-\u001f]/g, '').trim().slice(0, 500);
  const group = memberGroupForPath(sanitizeReturnPath(input.return), parseGuests(guestsJson()));
  if (!group || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(400, { message: 'メールアドレスを確かめてください。' });
  if (!comment) return json(400, { message: 'お名前などのコメントを入れてください。' });
  const hash = memberHash(email, await signingKey());
  const id = requestId(group, hash);
  const now = Math.floor(Date.now() / 1000);
  const iso = new Date(now * 1000).toISOString();
  const S = (v) => ({ S: String(v) });
  try {
    await new DynamoDBClient({}).send(new PutItemCommand({
      TableName: required('REVIEW_TABLE_NAME'),
      Item: {
        pk: S('TASK'), sk: S(id), id: S(id),
        source: S('member-request'), deviceId: S('MEMBER'), sessionId: S(`member-request-${group}`),
        title: S(`名簿 ${group} への閲覧リクエスト`),
        question: S(comment),
        context: S(`共有くんの置き場 /u/${group}/ を見たい人からのリクエストです。アドレスは保存しておらず、照合用のハッシュだけを持っています。`),
        recommendation: S('承認すると、次に npm run member:approve を打ったときに名簿へ足して deploy します。'),
        kind: S(''), memberGroup: S(group), memberHash: S(hash),
        status: S('waiting'), createdAt: S(iso), updatedAt: S(iso), expiresAt: { N: String(now + 90 * 24 * 60 * 60) },
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
  } catch (error) {
    if (error?.name !== 'ConditionalCheckFailedException') throw error;
  }
  console.log(JSON.stringify({ level: 'info', message: 'member request stored', group }));
  return json(200, { message: 'リクエストを送りました。承認されたら、同じアドレスでログインできるようになります。' });
}

/** 入口で作ったまま、コードを入れずに離れた人のユーザーを消す（30分を過ぎたもの）。本人の2アドレスは消さない */
export const STALE_MEMBER_SECONDS = 30 * 60;
async function sweepStaleMembers(now = Date.now()) {
  const keep = new Set([process.env.OWNER_EMAIL, process.env.PERSONAL_EMAIL].filter(Boolean).map((e) => e.toLowerCase()));
  const client = new CognitoIdentityProviderClient({});
  try {
    const { Users = [] } = await client.send(new ListUsersCommand({ UserPoolId: required('USER_POOL_ID'), Limit: 60 }));
    const stale = Users.filter((u) => {
      const email = (u.Attributes ?? []).find((a) => a.Name === 'email')?.Value?.toLowerCase();
      return email && !keep.has(email) && now - new Date(u.UserCreateDate).getTime() > STALE_MEMBER_SECONDS * 1000;
    });
    for (const u of stale) {
      await client.send(new AdminDeleteUserCommand({ UserPoolId: required('USER_POOL_ID'), Username: u.Username }));
    }
    if (stale.length) console.log(JSON.stringify({ level: 'info', message: 'stale members removed', count: stale.length }));
  } catch (error) {
    console.error(JSON.stringify({ level: 'warn', message: error instanceof Error ? error.message : 'sweep failed' }));
  }
}

async function memberStart(event) {
  if ((event.requestContext?.http?.method ?? 'GET') !== 'POST') return failure('ページが見つかりません。', 404);
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  let input;
  try { input = JSON.parse(raw); } catch { return json(400, { message: '入力を読めませんでした。' }); }
  const email = String(input.email ?? '').trim().toLowerCase();
  const returnPath = sanitizeReturnPath(input.return);
  const guests = parseGuests(guestsJson());
  const group = memberGroupForPath(returnPath, guests);
  const members = group ? { [group]: guests[group] } : {};
  if (!email.includes('@') || !group || guestForEmail(email, members, await signingKey()) !== group) {
    console.log(JSON.stringify({ level: 'info', message: 'member start rejected' }));
    return json(403, { message: 'このアドレスは登録されていません。' });
  }
  await sweepStaleMembers();
  await ensureCognitoUser(email);
  const target = await authorizeTarget({ returnPath, host: input.host || undefined, hint: email });
  console.log(JSON.stringify({ level: 'info', message: 'member start accepted', group }));
  return json(200, { next: target.url }, [target.cookie]);
}

async function callback(event) {
  const key = await signingKey();
  const code = event.queryStringParameters?.code;
  const state = event.queryStringParameters?.state;
  const verifier = cookieMap(event).mb_pkce;
  if (!code || !state) return failure('認証情報が不足しています。');
  if (!verifier) return failure('ログインの有効期限が切れました。もう一度お試しください。');

  const returnPath = verifySignedState(state, key);
  const origin = originForHost(new URL(stateOrigin(state) ?? required('APP_ORIGIN')).host,
    altOrigins(), required('APP_ORIGIN'));
  const callbackUrl = `${origin}/auth/callback`;
  const tokenUrl = cognitoUrl('/oauth2/token');
  const tokenResponse = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: required('COGNITO_CLIENT_ID'),
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: callbackUrl,
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!tokenResponse.ok) throw new Error(`Token exchange failed: ${tokenResponse.status}`);

  const tokens = await tokenResponse.json();
  if (!tokens.access_token) throw new Error('Access token is missing');

  const userInfoResponse = await fetch(cognitoUrl('/oauth2/userInfo'), {
    headers: { authorization: `Bearer ${tokens.access_token}` },
    signal: AbortSignal.timeout(8_000),
  });
  if (!userInfoResponse.ok) throw new Error(`UserInfo failed: ${userInfoResponse.status}`);

  const userInfo = await userInfoResponse.json();
  const account = accountForEmail(userInfo.email, {
    ownerEmail: required('OWNER_EMAIL'),
    personalEmail: process.env.PERSONAL_EMAIL,
  });
  const guest = account ? null : guestForEmail(userInfo.email, parseGuests(guestsJson()), key);
  if ((!account && !guest) || String(userInfo.email_verified) !== 'true') {
    return failure('このアカウントにはアクセス権がありません。');
  }
  if (guest) {
    if (isMemberGroup(guest, parseGuests(guestsJson()))) {
      const deleted = await deleteCognitoUser(tokens.access_token);
      console.log(JSON.stringify({ level: 'info', message: 'member login', group: guest, cognitoUserDeleted: deleted }));
    }
    // 相乗りユーザーは自分の置き場だけ。ほかのページへ戻すとログインを繰り返すので置き場のトップへ
    const home = `/u/${guest}/`;
    return redirect(returnPath.startsWith(home) ? returnPath : home, [
      `mb_g_${guest}=${createGuestSession(guest, key)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`,
      'mb_pkce=; Path=/auth/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
    ]);
  }

  // 本人のパスキーが0件なら、Cookie を渡したうえで Cognito の登録画面へ回す。
  // 戻り先は登録済みのコールバックURLに限られるので、その入口のトップへ戻す
  const passkeys = await countPasskeys(tokens.access_token);
  const next = passkeys === 0
    ? passkeyAddUrl(required('COGNITO_ORIGIN'), required('COGNITO_CLIENT_ID'), `${origin}/`)
    : returnPath;

  return redirect(next, [
    `${ACCOUNTS[account].cookie}=${createSession(account, key)}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SECONDS}`,
    // いまログインした側の一覧を見る（両方にログインしたPCで、トップがそちらの一覧になる）
    `${VIEW_COOKIE}=${account}; Path=/; Secure; SameSite=Lax; Max-Age=31536000`,
    'mb_pkce=; Path=/auth/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
  ]);
}

function passkey() {
  return redirect(passkeyAddUrl(required('COGNITO_ORIGIN'), required('COGNITO_CLIENT_ID'),
    `${required('APP_ORIGIN')}/`));
}

function logout() {
  const url = cognitoUrl('/logout');
  url.search = new URLSearchParams({
    client_id: required('COGNITO_CLIENT_ID'),
    logout_uri: `${required('APP_ORIGIN')}/`,
  }).toString();
  const guestCookies = Object.keys(parseGuests(guestsJson())).map((id) => `mb_g_${id}`);
  return redirect(url.toString(), [...Object.values(ACCOUNTS).map(({ cookie }) => cookie), ...guestCookies]
    .map((cookie) => `${cookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`));
}

// ── 期限切れの共有URLから「もう一度見たい」を送る（再閲覧リクエスト） ──
// 関所（functions/auth.js）が、署名は本物で期限だけ切れたURLを /auth/reshare?u=<範囲>/<期限>/<署名>/<slug> へ回す。
// 署名を確かめ直すので、本当に発行したURLを持っていた人だけが送れ、どのページへの依頼かも確実に分かる。
// 送られた内容はインボックスに「あなたの番」のカードとして積む。新しいURLは本人が発行して元の経路で渡す。

/** 1枚のカードに積む件数の上限。超えた分は受け付けたふりをして捨てる（連打・ボット対策） */
export const RESHARE_MAX_ENTRIES = 20;
const RESHARE_COMMENT_MAX = 300;
const RESHARE_TTL_SECONDS = 30 * 24 * 60 * 60;

/** u の中身を確かめる。署名が合い、期限が過ぎているものだけを返す */
export function parseReshareToken(value, key, now = Math.floor(Date.now() / 1000)) {
  const match = String(value ?? '').match(/^([ip])\/([0-9]{10})\/([a-f0-9]{64})\/([a-z0-9-]+)$/);
  if (!match) return null;
  const [, mode, expiresRaw, signature, slug] = match;
  // 署名鍵を替えたインスタンスは、替える前の鍵で署名したURLの「もう一度見たい」も受け付ける（LEGACY_SHARE_KEY）。
  // ここで出来るのはリクエストを送ることだけで、ページは開かない
  const keys = [key, process.env.LEGACY_SHARE_KEY].filter(Boolean);
  const payload = `${mode}:${expiresRaw}:${slug}`;
  if (!keys.some((k) => equalsHexStrict(signature, createHmac('sha256', k).update(payload).digest('hex')))) return null;
  const expiresAt = Number(expiresRaw);
  return { mode, expiresAt, slug, expired: expiresAt <= now, path: `/s/${mode}/${expiresRaw}/${signature}/${slug}/` };
}

function equalsHexStrict(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 同じURLへのリクエストは同じ id（1枚のカードにまとめる。インボックスの id の形に合わせる） */
export function reshareId(token) {
  const h = createHash('sha256').update(`reshare:${token.mode}:${token.expiresAt}:${token.slug}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

const WEEKDAYS = '日月火水木金土';
/** 日本時間の「11/18（火）」。withTime なら「11/18（火）10:42」 */
export function jstLabel(epochSeconds, withTime = false) {
  const d = new Date((epochSeconds + 9 * 3600) * 1000);
  const base = `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEKDAYS[d.getUTCDay()]}）`;
  if (!withTime) return base;
  return `${base}${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

export function cleanReshareComment(value) {
  return String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, RESHARE_COMMENT_MAX);
}

/**
 * インボックスのカード（DynamoDB の項目）を組む。待ちのカードがあれば下へ書き足し、
 * 「済んだ」を押したあとの再依頼は新しいカードとして書き直す。上限を超えたら null
 */
export function buildReshareItem({ token, title, comment, existing, appOrigin, now = Math.floor(Date.now() / 1000) }) {
  const id = reshareId(token);
  const iso = new Date(now * 1000).toISOString();
  const line = `${jstLabel(now, true)}　${comment || '（名乗りなし）'}`;
  const waiting = existing && existing.status?.S === 'waiting';
  const count = waiting ? Number(existing.count?.N ?? 1) + 1 : 1;
  if (count > RESHARE_MAX_ENTRIES) return null;
  const question = waiting ? `${existing.question?.S ?? ''}\n${line}` : line;
  const scope = token.mode === 'i' ? '社内限定' : 'IP制限なし';
  const S = (v) => ({ S: String(v) });
  return {
    pk: S('TASK'), sk: S(id), id: S(id),
    source: S('reshare-request'), deviceId: S('MEMBER'), sessionId: S(`reshare-${token.slug}`),
    // 承認＝配ったURLのまま延ばす、の確認カード。受付（review-inbox の reshareRequests）が拾って延ばす
    kind: S(''),
    title: S(`[再閲覧リクエスト] ${title}${count > 1 ? `（${count}件）` : ''}`),
    question: S(question),
    context: S(`${scope}で共有していたURLです。期限は ${jstLabel(token.expiresAt, true)} に切れました。\n${appOrigin}/pages/${token.slug}/`),
    recommendation: S('承認すると、配ったURLのまま今日から90日開けるようにします。日数を変えたい・新しいURLで渡したいときはコメントで伝えてください。'),
    reshareSlug: S(token.slug), reshareMode: S(token.mode), reshareExpires: S(token.expiresAt), count: { N: String(count) },
    status: S('waiting'),
    createdAt: S(waiting ? (existing.createdAt?.S ?? iso) : iso), updatedAt: S(iso),
    expiresAt: { N: String(now + RESHARE_TTL_SECONDS) },
  };
}

function htmlPage(statusCode, title, inner) {
  return {
    statusCode,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    },
    body: `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title>
<body style="font-family:system-ui,sans-serif;max-width:420px;margin:0 auto;padding:3rem 1.4rem;color:#223">${inner}`,
  };
}

/**
 * 期限切れの画面（案F：1欄と「もう一度見たい」ボタン1つ）。
 * 欄では、誰か分かる情報とどこから来たかを書いてもらう。名前だけだと、匿名で記事から来た人などを本人が探せないため。
 * ページの題名は出さない。期限で公開を終えたのに、題名だけ誰にでも見えると期限の意味が薄れるため。
 * どのページへの依頼かは署名から分かるので、相手に題名を見せる必要はない
 */
export function reshareHtml({ token, value, open }) {
  if (!open) {
    return htmlPage(403, '共有期間が終わりました', `<h1 style="font-size:1.3rem">共有期間が終わりました</h1>
<p style="line-height:1.8">このページは公開を終えています。</p>`);
  }
  return htmlPage(403, '共有期間が終わりました', `<h1 style="font-size:1.3rem">共有期間が終わりました</h1>
<form id="f" style="margin-top:1.6rem"><label for="c" style="display:block;line-height:1.7;margin-bottom:.5rem">再度アクセスしたい場合は、あなたが誰か把握できる情報をください（個人情報は入力しないでください）</label>
<textarea id="c" maxlength="${RESHARE_COMMENT_MAX}" rows="3" placeholder="${escapeHtml(authText('reshareExample'))}" style="width:100%;font-family:inherit;box-sizing:border-box;font-size:1rem;padding:.7rem;border:1px solid #99a;border-radius:8px"></textarea>
<input id="w" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px">
<button id="b" style="margin-top:1rem;width:100%;font-size:1rem;padding:.75rem;border:0;border-radius:8px;background:#1673c7;color:#fff">もう一度見たい</button></form>
<p style="line-height:1.7;color:#667;font-size:.85rem;margin-top:.8rem">${escapeHtml(authText('contact'))}</p>
<p id="m" style="line-height:1.8;color:#667;font-size:.9rem;white-space:pre-line"></p>
<script>
const u=${scriptJson(value)};
async function sha256(t){const b=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(t));return [...new Uint8Array(b)].map(x=>x.toString(16).padStart(2,'0')).join('')}
document.getElementById('f').addEventListener('submit',async(ev)=>{ev.preventDefault();const m=document.getElementById('m'),b=document.getElementById('b');b.disabled=true;
const body=JSON.stringify({u,comment:document.getElementById('c').value,website:document.getElementById('w').value});
try{const r=await fetch('/auth/reshare',{method:'POST',headers:{'content-type':'application/json','x-amz-content-sha256':await sha256(body)},body});
const j=await r.json();m.style.color=r.ok?'#1a6b38':'#b33';m.textContent=j.message||'送れませんでした。';if(r.ok){document.getElementById('f').style.display='none'}else{b.disabled=false}}catch(e){m.style.color='#b33';m.textContent='時間を置いて、もう一度お試しください。';b.disabled=false}});
</script>`);
}

/** ページの題名を S3 の本文から読む。仕事の置き場 → 個人の置き場の順に探し、無ければ null（公開を終えたページ） */
async function pageTitle(slug) {
  const s3 = new S3Client({});
  for (const key of [`pages/${slug}/index.html`, `me/pages/${slug}/index.html`]) {
    try {
      const result = await s3.send(new GetObjectCommand({ Bucket: required('SITE_BUCKET_NAME'), Key: key, Range: 'bytes=0-16383' }));
      const head = await result.Body.transformToString('utf8');
      const title = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
        ?.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ').trim();
      return title || slug;
    } catch (error) {
      if (error?.name !== 'NoSuchKey' && error?.name !== 'AccessDenied' && error?.$metadata?.httpStatusCode !== 404) throw error;
    }
  }
  return null;
}

async function reshare(event) {
  const method = event.requestContext?.http?.method ?? 'GET';
  const key = await shareKey();
  if (method === 'GET') {
    const value = String(event.queryStringParameters?.u ?? '');
    const token = parseReshareToken(value, key);
    if (!token) return htmlPage(403, '403', '<h1 style="font-size:1.3rem">共有URLが不正です。</h1>');
    if (!token.expired) return redirect(token.path);
    // 保管庫へ移ったページは S3 に本文が無いが、延長すると配信へ戻るので受付欄を出す
    return reshareHtml({ token, value, open: true });
  }
  if (method !== 'POST') return failure('ページが見つかりません。', 404);
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  let input;
  try { input = JSON.parse(raw); } catch { return json(400, { message: '入力を読めませんでした。' }); }
  const token = parseReshareToken(input.u, key);
  if (!token || !token.expired) return json(400, { message: '共有URLを確かめられませんでした。' });
  const done = { message: '送りました。' };
  // 隠し欄に何か入っていたらボット。受け付けたふりをして積まない
  if (String(input.website ?? '')) return json(200, done);
  // 保管庫のページは本文を読めないので、題名の代わりに slug をカードへ出す
  const title = (await pageTitle(token.slug)) ?? `${token.slug}（保管庫）`;
  const dynamo = new DynamoDBClient({});
  const TableName = required('REVIEW_TABLE_NAME');
  const id = reshareId(token);
  const existing = (await dynamo.send(new GetItemCommand({ TableName, Key: { pk: { S: 'TASK' }, sk: { S: id } } }))).Item;
  const item = buildReshareItem({
    token, title, comment: cleanReshareComment(input.comment), existing, appOrigin: required('APP_ORIGIN'),
  });
  if (!item) return json(200, done);
  await dynamo.send(new PutItemCommand({ TableName, Item: item }));
  console.log(JSON.stringify({ level: 'info', message: 'reshare request stored', slug: token.slug, count: item.count.N }));
  return json(200, done);
}

export async function handler(event) {
  try {
    const path = event.rawPath ?? event.requestContext?.http?.path ?? '';
    if (path === '/auth/login') return await login(event);
    if (path === '/auth/callback') return await callback(event);
    if (path === '/auth/member') return await memberStart(event);
    if (path === '/auth/member-request') return await memberRequest(event);
    if (path === '/auth/reshare') return await reshare(event);
    if (path === '/auth/passkey') return passkey();
    if (path === '/auth/logout') return logout();
    return failure('ページが見つかりません。', 404);
  } catch (error) {
    console.error(JSON.stringify({
      level: 'error',
      message: error instanceof Error ? error.message : 'Unknown authentication error',
    }));
    return failure('時間を置いて、もう一度お試しください。', 500);
  }
}
