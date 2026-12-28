import {
  ACCOUNTS,
  LOGIN_SCOPE,
  cognitoApiEndpoint,
  passkeyAddUrl,
  FLOW_TTL_SECONDS,
  accountForEmail,
  createSession,
  loginHint,
  verifySession,
  createOwnerSession,
  createSignedState,
  sanitizeReturnPath,
  verifyOwnerSession,
  verifySignedState,
} from '../functions/auth-handler.mjs';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const key = 'test-session-signing-key';
const now = 2_000_000_000;

const state = createSignedState('/pages/demo/index.html', key, now);
assert(verifySignedState(state, key, now) === '/pages/demo/index.html', 'stateを検証できません');

let expiredStateRejected = false;
try {
  verifySignedState(state, key, now + FLOW_TTL_SECONDS);
} catch {
  expiredStateRejected = true;
}
assert(expiredStateRejected, '期限切れstateを拒否できません');

let tamperedStateRejected = false;
try {
  // 末尾を固定文字へ置き換えると、元がその文字だったときに改ざんにならず
  // 16回に1回ほど落ちる。必ず別の文字になるよう、末尾を1つ進める
  const last = state.slice(-1);
  verifySignedState(`${state.slice(0, -1)}${last === '0' ? '1' : '0'}`, key, now);
} catch {
  tamperedStateRejected = true;
}
assert(tamperedStateRejected, '改ざんしたstateを拒否できません');
assert(sanitizeReturnPath('https://example.com') === '/', '外部URLをreturn先にできてしまいます');
assert(sanitizeReturnPath('//example.com') === '/', 'スキーム相対URLをreturn先にできてしまいます');

const session = createOwnerSession(key, now);
assert(verifyOwnerSession(session, key, now), '本人セッションを検証できません');
assert(!verifyOwnerSession(session, key, now + 31 * 24 * 60 * 60), '期限切れセッションを許可しました');
assert(!verifyOwnerSession(`${session.slice(0, -1)}0`, key, now), '改ざんセッションを許可しました');

// 個人アドレスのセッション。仕事の Cookie と署名の頭を分けているので、互いに流用できない
const meSession = createSession('me', key, now);
assert(verifySession('me', meSession, key, now), '個人セッションを検証できません');
assert(!verifySession('work', meSession, key, now), '個人セッションで仕事側に入れてしまいます');
assert(!verifySession('me', session, key, now), '仕事のセッションで個人側に入れてしまいます');
assert(ACCOUNTS.work.cookie === 'mb_auth', '仕事側の Cookie 名を変えると既存のログインが切れます');
assert(ACCOUNTS.me.cookie !== ACCOUNTS.work.cookie, '個人と仕事の Cookie 名が同じです');

const emails = { ownerEmail: 'Work@Example.com', personalEmail: 'me@example.com' };
assert(accountForEmail('work@example.com', emails) === 'work', '会社アドレスを仕事として判定できません');
assert(accountForEmail('ME@example.com', emails) === 'me', '個人アドレスを個人として判定できません');
assert(accountForEmail('other@example.com', emails) === null, '登録外のアドレスを通してしまいます');
assert(accountForEmail('me@example.com', { ownerEmail: 'work@example.com' }) === null,
  '個人アドレス未設定のとき個人ログインを通してしまいます');

const hints = { ownerEmail: 'work@example.com', personalEmail: 'me@example.com' };
assert(loginHint('me', hints) === 'me@example.com', '個人のページのログインに個人アドレスを入れられません');
assert(loginHint('work', hints) === 'work@example.com', '仕事のページのログインに会社アドレスを入れられません');
assert(loginHint(undefined, hints) === undefined, 'どちらか分からないログインにアドレスを決め打ちしています');

console.log('✅ Cognitoコールバックのstateと本人セッション署名（仕事・個人）を検証しました');

// パスキー0件のときに登録画面へ回す部品。スコープが欠けると ListWebAuthnCredentials が通らない
assert(LOGIN_SCOPE.split(' ').includes('aws.cognito.signin.user.admin'), 'パスキーを数えるスコープがありません');
assert(cognitoApiEndpoint('https://my-briefs-1.auth.ap-northeast-1.amazoncognito.com')
  === 'https://cognito-idp.ap-northeast-1.amazonaws.com/', 'ユーザープールAPIの入口を作れません');
let badOriginRejected = false;
try { cognitoApiEndpoint('https://example.com'); } catch { badOriginRejected = true; }
assert(badOriginRejected, 'Cognito 以外のドメインからAPIの入口を作ってしまいます');
const addUrl = new URL(passkeyAddUrl('https://p.auth.ap-northeast-1.amazoncognito.com', 'cid', 'https://app.example/'));
assert(addUrl.pathname === '/passkeys/add' && addUrl.searchParams.get('client_id') === 'cid'
  && addUrl.searchParams.get('redirect_uri') === 'https://app.example/', 'パスキー登録画面のURLが違います');

// ── script の中へ埋める値。値の中のタグで script を閉じさせない ──
{
  const { scriptJson } = await import('../functions/auth-handler.mjs');
  const evil = '/u/a/</script><script>alert(1)</script>?x=1&y=2';
  const out = scriptJson(evil);
  assert(!/[<>&]/.test(out), 'script の中へタグがそのまま残っています');
  assert(JSON.parse(out) === evil, 'script へ埋めた値が元の値に戻りません');
}

// ── script の中へ埋める値。値の中のタグで script を閉じさせない ──
{
  const { scriptJson } = await import('../functions/auth-handler.mjs');
  const evil = '/u/a/</script><script>alert(1)</script>?x=1&y=2';
  const out = scriptJson(evil);
  assert(!/[<>&]/.test(out), 'script の中へタグがそのまま残っています');
  assert(JSON.parse(out) === evil, 'script へ埋めた値が元の値に戻りません');
}

// ── 名簿（guests の members）。アドレスは置かず、鍵つきハッシュで照合する ──
{
  const { memberHash, guestForEmail } = await import('../functions/auth-handler.mjs');
  const guests = { solo: 'solo@example.com', members: { members: [memberHash('Guest@Example.com ', key)] } };
  assert(guestForEmail('guest@example.com', guests, key) === 'members', '名簿のハッシュと一致したアドレスが通りません');
  assert(guestForEmail('GUEST@example.com', guests, key) === 'members', '大文字小文字の違いで名簿に一致しません');
  assert(guestForEmail('other@example.com', guests, key) === null, '名簿に無いアドレスが通っています');
  assert(guestForEmail('guest@example.com', guests, 'another-key') === null, '別の鍵で作ったハッシュでも通っています');
  assert(guestForEmail('guest@example.com', guests) === null, '鍵なしで名簿が照合されています');
  assert(guestForEmail('solo@example.com', guests, key) === 'solo', '従来のアドレス1つの相乗りが通りません');
  assert(!JSON.stringify(guests).includes('guest@'), '名簿にアドレスが残っています');
  console.log('✅ 名簿のハッシュ照合テスト通過');
}

// ── 期限切れの共有URLからの再閲覧リクエスト ──
{
  const { createHmac } = await import('node:crypto');
  const { parseReshareToken, buildReshareItem, reshareHtml, reshareId, cleanReshareComment, RESHARE_MAX_ENTRIES, jstLabel } =
    await import('../functions/auth-handler.mjs');
  const exp = now - 3600;
  const sig = (mode, e, slug, k = key) => createHmac('sha256', k).update(`${mode}:${e}:${slug}`).digest('hex');
  const value = `p/${exp}/${sig('p', exp, 'demo')}/demo`;
  const token = parseReshareToken(value, key, now);
  assert(token && token.expired && token.slug === 'demo' && token.mode === 'p', '本物の期限切れURLを読めません');
  assert(parseReshareToken(`p/${exp}/${sig('p', exp, 'demo', 'other-key')}/demo`, key, now) === null, '別の鍵の署名を通しています');
  assert(parseReshareToken(`p/${exp}/${sig('p', exp, 'demo')}/other`, key, now) === null, 'slug を差し替えたURLを通しています');
  assert(parseReshareToken(`i/${exp}/${sig('p', exp, 'demo')}/demo`, key, now) === null, '公開範囲を差し替えたURLを通しています');
  assert(parseReshareToken(`${value}/../x`, key, now) === null, '余計なパスの付いたURLを通しています');
  const live = parseReshareToken(`p/${now + 60}/${sig('p', now + 60, 'demo')}/demo`, key, now);
  assert(live && !live.expired, 'まだ期限内のURLを期限切れと判定しています');

  const html = reshareHtml({ token, value, open: true }).body;
  assert(html.includes('もう一度見たい') && html.includes('あなたが誰か把握できる情報をください'), '期限切れ画面に、経路と相手を聞く欄とボタンがありません');
  assert(!/共有者|経路/.test(html), '期限切れ画面に作り手向けの言い回しが残っています');
  assert((html.match(/<button/g) ?? []).length === 1, 'ボタンが1つではありません');
  const gone = reshareHtml({ token, value, open: false }).body;
  assert(!gone.includes('<button') && gone.includes('公開を終えて'), '消したページにボタンを出しています');

  assert(cleanReshareComment(' a\u0007b '.repeat(1)) === 'ab', '制御文字を落としていません');
  assert(cleanReshareComment('あ'.repeat(500)).length === 300, 'コメントの上限を守っていません');

  const first = buildReshareItem({ token, title: '構成メモ', comment: 'X の @hoge です', existing: undefined, appOrigin: 'https://example.com', now });
  assert(first.id.S === reshareId(token) && first.kind.S === '' && first.reshareMode.S === token.mode && first.status.S === 'waiting', '1件目のカードの形が違います');
  assert(first.title.S === '[再閲覧リクエスト] 構成メモ', `カードの件名が違います: ${first.title.S}`);
  assert(first.context.S.includes('https://example.com/pages/demo/') && first.context.S.includes('IP制限なし'), 'カードにページへのリンクと公開範囲がありません');
  assert(first.question.S.endsWith('X の @hoge です') && first.question.S.startsWith(jstLabel(now, true)), 'カードに名乗りと日時がありません');
  const second = buildReshareItem({ token, title: '構成メモ', comment: '', existing: first, appOrigin: 'https://example.com', now: now + 60 });
  assert(second.count.N === '2' && second.question.S.split('\n').length === 2 && second.question.S.includes('（名乗りなし）'), '同じURLへの2件目を1枚にまとめていません');
  assert(second.createdAt.S === first.createdAt.S && second.title.S.endsWith('（2件）'), '2件目で作成日時か件数の表示が崩れています');
  const afterDone = buildReshareItem({ token, title: '構成メモ', comment: '再び', existing: { ...second, status: { S: 'answered' } }, appOrigin: 'https://example.com', now: now + 120 });
  assert(afterDone.count.N === '1' && !afterDone.question.S.includes('@hoge'), '「済んだ」のあとの依頼を新しいカードにしていません');
  let full = first;
  for (let i = 1; i < RESHARE_MAX_ENTRIES; i += 1) full = buildReshareItem({ token, title: 't', comment: 'x', existing: full, appOrigin: 'https://e', now });
  assert(full.count.N === String(RESHARE_MAX_ENTRIES), '上限までの件数が数えられていません');
  assert(buildReshareItem({ token, title: 't', comment: 'x', existing: full, appOrigin: 'https://e', now }) === null, '上限を超えた再閲覧リクエストを積んでいます');
  assert(jstLabel(Date.UTC(2026, 10, 18, 1, 42) / 1000, true) === '11/18（水）10:42', `日本時間の表示が違います: ${jstLabel(Date.UTC(2026, 10, 18, 1, 42) / 1000, true)}`);
  console.log('✅ 再閲覧リクエストのテスト通過');
}
