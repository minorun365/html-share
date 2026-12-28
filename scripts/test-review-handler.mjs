import { createHmac } from 'node:crypto';
import { createReviewHandler, verifyOwnerCookie, withContentCors } from '../functions/review-handler.mjs';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** 既読印のように小さなオブジェクトを丸ごと比べる。差分をメッセージへ出す */
function assertSame(actual, expected, message) {
  const [a, b] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== b) throw new Error(`${message}（期待 ${b} / 実際 ${a}）`);
}

class FakeDdb {
  constructor() { this.items = new Map(); }
  key(value) { return `${value.pk}|${value.sk}`; }
  copy(value) { return value ? structuredClone(value) : value; }

  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'PutCommand') {
      const key = this.key(input.Item);
      if (input.ConditionExpression && this.items.has(key)) {
        const error = new Error('exists'); error.name = 'ConditionalCheckFailedException'; throw error;
      }
      this.items.set(key, this.copy(input.Item));
      return {};
    }
    if (name === 'GetCommand') {
      return { Item: this.copy(this.items.get(this.key(input.Key))) };
    }
    if (name === 'QueryCommand') {
      // 本物と同じく sk の順に並べ、1回に返す件数を切って続きの印を付ける
      const all = [...this.items.values()].filter((item) => item.pk === input.ExpressionAttributeValues[':pk'])
        .sort((a, b) => (String(a.sk) < String(b.sk) ? -1 : 1));
      const from = input.ExclusiveStartKey ? all.findIndex((item) => item.sk === input.ExclusiveStartKey.sk) + 1 : 0;
      const page = all.slice(from, from + Math.min(input.Limit ?? 200, 200));
      const last = page.at(-1);
      return {
        Items: page.map(this.copy),
        ...(from + page.length < all.length ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } } : {}),
      };
    }
    if (name === 'TransactWriteCommand') {
      const pairUpdate = input.TransactItems[0].Update;
      const pair = this.items.get(this.key(pairUpdate.Key));
      const now = pairUpdate.ExpressionAttributeValues[':now'];
      if (!pair || pair.claimedAt || pair.expiresAt <= now) {
        const error = new Error('invalid pair'); error.name = 'TransactionCanceledException'; throw error;
      }
      pair.claimedAt = now;
      const device = input.TransactItems[1].Put.Item;
      this.items.set(this.key(device), this.copy(device));
      const notice = input.TransactItems[2].Put.Item;
      this.items.set(this.key(notice), this.copy(notice));
      return {};
    }
    if (name === 'UpdateCommand' && input.Key.sk === 'PREFERENCES') {
      // 属性名を #名前 で渡す汎用の SET（表示設定の共通項目）。本物と同じく、項目が無ければ作る
      const item = this.items.get(this.key(input.Key)) ?? { ...input.Key };
      for (const part of input.UpdateExpression.slice(4).split(',')) {
        const [nameRef, valueRef] = part.split('=').map((s) => s.trim());
        item[input.ExpressionAttributeNames[nameRef]] = structuredClone(input.ExpressionAttributeValues[valueRef]);
      }
      this.items.set(this.key(input.Key), item);
      return {};
    }
    if (name === 'UpdateCommand') {
      const item = this.items.get(this.key(input.Key));
      if (!item) {
        const error = new Error('missing'); error.name = 'ConditionalCheckFailedException'; throw error;
      }
      const values = input.ExpressionAttributeValues;
      if (input.UpdateExpression.includes('reopenedAt')) {
        if (item.status !== values[':prev'] || item.updatedAt !== values[':prevAt']) {
          const error = new Error('changed'); error.name = 'ConditionalCheckFailedException'; throw error;
        }
        item.status = values[':waiting'];
        item.reopenedAt = values[':iso'];
        item.updatedAt = values[':iso'];
        for (const attr of ['responseKind', 'responseText', 'respondedAt', 'completedAt']) delete item[attr];
      } else if (input.UpdateExpression.includes('responseKind')) {
        item.status = values[':answered'];
        item.responseKind = values[':kind'];
        item.responseText = values[':text'];
        item.respondedAt = values[':iso'];
        item.updatedAt = values[':iso'];
      } else if (input.UpdateExpression.includes('completedAt')) {
        item.status = values[':completed'];
        item.completedAt = values[':iso'];
        item.updatedAt = values[':iso'];
      }
      return {};
    }
    if (name === 'DeleteCommand') {
      this.items.delete(this.key(input.Key));
      return {};
    }
    throw new Error(`未対応のコマンドです: ${name}`);
  }
}

const key = 'test-session-signing-key';
const timestamp = 2_000_000_000;
const expires = timestamp + 3600;
const signature = createHmac('sha256', key).update(`owner:v1:${expires}`).digest('hex');
const ownerCookie = `mb_auth=v1.${expires}.${signature}`;
assert(verifyOwnerCookie(ownerCookie.slice('mb_auth='.length), key, timestamp), '本人Cookieを検証できません');

const ddb = new FakeDdb();
const handler = createReviewHandler({
  ddb,
  getSigningKey: async () => key,
  now: () => timestamp,
  // 1回のテストで複数のカードを作るので、呼ぶたび別のIDを返す
  uuid: (() => {
    let seq = 0;
    return () => `11111111-1111-4111-8111-${String(++seq).padStart(12, '0')}`;
  })(),
  random: (size) => Buffer.alloc(size, 1),
  tableName: () => 'test-table',
  appOrigin: () => 'https://html.example.com',
  altOrigins: () => ['https://old.example.com'],
});

const meCookie = `mb_me=v1.${expires}.${createHmac('sha256', key).update(`me:v1:${expires}`).digest('hex')}`;

function event(method, rawPath, { body, owner = false, me = false, token, query, origin } = {}) {
  return {
    rawPath,
    requestContext: { http: { method, path: rawPath } },
    headers: {
      origin: origin ?? 'https://html.example.com',
      ...(token ? { 'x-review-device-token': token } : {}),
    },
    cookies: [...(owner ? [ownerCookie] : []), ...(me ? [meCookie] : [])],
    queryStringParameters: query,
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

const missingPreferencesResponse = await handler(event('GET', '/api/preferences', { owner: true }));
const missingPreferences = JSON.parse(missingPreferencesResponse.body);
assert(missingPreferencesResponse.statusCode === 200, '未登録の本人設定を取得できません');
assert(missingPreferences.exists === false, '未登録の本人設定を登録済みと判定しています');
assert(missingPreferences.readMarks === null, '既読の記録が無い状態を null で返せていません');

const unauthorizedPreferencesResponse = await handler(event('PUT', '/api/preferences', {
  body: { starredSources: [], recentSources: [] },
}));
assert(unauthorizedPreferencesResponse.statusCode === 401, '本人以外が設定を更新できています');

const invalidOriginPreferencesResponse = await handler(event('PUT', '/api/preferences', {
  owner: true,
  origin: 'https://example.com',
  body: { starredSources: [], recentSources: [] },
}));
assert(invalidOriginPreferencesResponse.statusCode === 403, '異なる送信元から設定を更新できています');

const savePreferencesResponse = await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: {
    starredSources: ['work/a.html', 'work/a.html', 'work/b.html', '@stream:book'],
    recentSources: [
      'work/b.html', 'work/a.html', 'work/c.html', 'work/d.html',
      'work/e.html', 'work/f.html', 'work/g.html',
    ],
    hiddenSources: ['work/old.html', 'work/old.html', 'work/archive.html'],
    readMarks: {
      'work/a.html': '2026-08-11T09:00:00.000Z',
      'work/b.html': 'これは日時ではない',
      // 手で未読へ戻した印。キーを消すのではなく v: null を残して端末間で伝える
      'work/c.html': { v: null, at: '2026-08-12T10:00:00.000Z' },
      'work/d.html': { v: '2026-08-11T09:00:00.000Z', at: '2026-08-12T11:00:00.000Z' },
      'work/e.html': { v: '2026-08-11T09:00:00.000Z' },
    },
  },
}));
const savedPreferences = JSON.parse(savePreferencesResponse.body);
assert(savePreferencesResponse.statusCode === 200, '本人設定を保存できません');
assert(savedPreferences.starredSources.length === 3, 'ページとカードのスターを重複なく保存できません');
assert(savedPreferences.starredSources.includes('@stream:book'), 'カードのスターを保存できません');
assert(savedPreferences.recentSources.length === 6, '最近見たページを6件に制限できません');
assert(savedPreferences.hiddenSources.length === 2, '削除済みページの重複を除外できません');
assertSame(
  savedPreferences.readMarks['work/a.html'],
  { v: '2026-08-11T09:00:00.000Z', at: '2026-08-11T09:00:00.000Z' },
  '旧形式（日時の文字列）の既読印を受け付けられません',
);
assert(!('work/b.html' in savedPreferences.readMarks), '日時として読めない既読印を除外できません');
assertSame(
  savedPreferences.readMarks['work/c.html'],
  { v: null, at: '2026-08-12T10:00:00.000Z' },
  '未読に戻した印を保存できません',
);
assertSame(
  savedPreferences.readMarks['work/d.html'],
  { v: '2026-08-11T09:00:00.000Z', at: '2026-08-12T11:00:00.000Z' },
  '新形式の既読印を保存できません',
);
assert(!('work/e.html' in savedPreferences.readMarks), '決めた時刻の無い既読印を除外できません');

const invalidReadMarksResponse = await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: { starredSources: [], recentSources: [], readMarks: ['work/a.html'] },
}));
assert(invalidReadMarksResponse.statusCode === 400, '配列の既読状態を受け付けてしまっています');

const getPreferencesResponse = await handler(event('GET', '/api/preferences', { owner: true }));
const preferences = JSON.parse(getPreferencesResponse.body);
assert(preferences.exists === true, '保存した本人設定を取得できません');
assert(preferences.starredSources[0] === 'work/a.html', 'スターの順序を保持できません');
assert(preferences.recentSources[0] === 'work/b.html', '最近見たページの順序を保持できません');
assert(preferences.hiddenSources[0] === 'work/old.html', '削除済みページの順序を保持できません');
assertSame(
  preferences.readMarks?.['work/a.html'],
  { v: '2026-08-11T09:00:00.000Z', at: '2026-08-11T09:00:00.000Z' },
  '保存した既読印を取得できません',
);
assertSame(
  preferences.readMarks?.['work/c.html'],
  { v: null, at: '2026-08-12T10:00:00.000Z' },
  '保存した「未読に戻す」印を取得できません',
);

// 進行中の棚：✓ で下ろした印を保存し、棚を知らない古いシェルの PUT では消さない
const shelfSaveResponse = await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: { starredSources: [], recentSources: [], shelfDone: ['slack-a', 'slack-a', 'talk-b'] },
}));
assert(shelfSaveResponse.statusCode === 200, '棚から下ろした印を保存できません');
assertSame(JSON.parse(shelfSaveResponse.body).shelfDone, ['slack-a', 'talk-b'], '棚の印の重複を除外できません');
await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: { starredSources: [], recentSources: [] },
}));
const shelfKept = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
assertSame(shelfKept.shelfDone, ['slack-a', 'talk-b'], 'shelfDone を送らない PUT で棚の印が消えています');
await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: { starredSources: [], recentSources: [], shelfAdded: ['book', 'book', 'talk'] },
}));
await handler(event('PUT', '/api/preferences', { owner: true, body: { starredSources: [], recentSources: [] } }));
const shelfAddedKept = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
assertSame(shelfAddedKept.shelfAdded, ['book', 'talk'], 'shelfAdded を保存・保持できません');
assertSame(shelfAddedKept.shelfDone, ['slack-a', 'talk-b'], 'shelfAdded だけの PUT で shelfDone が消えています');

// 付け外しの合成：画面が最後に受け取った値（base）との差だけを当て、日時つきで記録する
await handler(event('PUT', '/api/preferences', {
  owner: true,
  body: {
    recentSources: [], shelfDone: ['slack-a', 'talk-b'], shelfAdded: ['old', 'book', 'talk', 'new'], starredSources: [],
    base: { starredSources: ['@stream:gone'], shelfDone: ['slack-a', 'talk-b'], shelfAdded: ['old', 'book', 'talk'] },
  },
}));
const merged = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
assertSame(merged.shelfAdded, ['book', 'talk', 'new'], '古い画面の保存で、外したピンが戻っています');
const savedLog = () => ddb.items.get('OWNER|PREFERENCES').pinLog.map(({ field, value, on }) => [field, value, on]);
assertSame(savedLog(), [['shelfAdded', 'new', true]], '付け外しの記録が違います');
await handler(event('PUT', '/api/preferences', { owner: true, body: { recentSources: [] } }));
assertSame(savedLog(), [['shelfAdded', 'new', true]], '既読だけの保存で付け外しの記録が消えています');

const pairingResponse = await handler(event('POST', '/api/pairings', { owner: true, body: {} }));
assert(pairingResponse.statusCode === 201, 'ペアリングコードを発行できません');
const pairing = JSON.parse(pairingResponse.body);

const claimResponse = await handler(event('POST', '/api/pairings/claim', {
  body: { code: pairing.code, deviceName: 'Test Mac' },
}));
assert(claimResponse.statusCode === 200, 'Macを登録できません');
const { deviceToken } = JSON.parse(claimResponse.body);

// 端末を登録すると本人への知らせが1枚立ち、本人が押すまで端末からは閉じられない
{
  const notice = [...ddb.items.values()].find((item) => item.sessionId === 'routine-device-added');
  assert(notice?.title.includes('Test Mac') && notice.kind === 'todo', '端末の登録が本人へ知らされません');
  const early = await handler(event('POST', `/api/reviews/${notice.id}/complete`, { token: deviceToken, body: {} }));
  assert(early.statusCode === 409, '登録した端末が、本人の見る前に知らせを閉じています');
  ddb.items.get(`TASK|${notice.id}`).status = 'answered';
  const later = await handler(event('POST', `/api/reviews/${notice.id}/complete`, { token: deviceToken, body: {} }));
  assert(later.statusCode === 200, '本人が確認した知らせを閉じられません');
  ddb.items.delete(`TASK|${notice.id}`);
}

// 別の端末が立てたカードは、端末間の受け渡しだけが見えて閉じられる
{
  const put = (id, sessionId) => ddb.items.set(`TASK|${id}`, {
    pk: 'TASK', sk: id, id, source: 'claude-code', deviceId: 'other', sessionId, status: 'waiting', createdAt: 'x', updatedAt: 'x',
  });
  const shared = ['routine-handoff', 'routine-handoff-auto', 'handoff-recipe', 'handoff-recipe-failed', 'personal-sign', 'handoff-stop'];
  shared.forEach((sessionId, i) => put(`aaaa-${i}`, sessionId));
  put('bbbb-0', 'other-session');
  const list = JSON.parse((await handler(event('GET', '/api/reviews', { token: deviceToken }))).body);
  assertSame(list.items.map((item) => item.sessionId).sort(), [...shared].sort(), '別の端末のカードの見え方が違います');
  assert(list.deviceExpiresAt === new Date((timestamp + 180 * 86400) * 1000).toISOString(), '端末の期限を返していません');
  const close = (id) => handler(event('POST', `/api/reviews/${id}/complete`, { token: deviceToken, body: {} }));
  assert((await close('aaaa-0')).statusCode === 200, '別の端末からの引き継ぎを閉じられません');
  assert((await close('bbbb-0')).statusCode === 404, '別の端末の無関係なカードを閉じられます');
  for (const id of [...shared.map((_, i) => `aaaa-${i}`), 'bbbb-0']) ddb.items.delete(`TASK|${id}`);
}

// 登録から180日を過ぎた端末と、登録日の無い端末は通さない
{
  const row = [...ddb.items.values()].find((item) => item.pk === 'DEVICE');
  const { createdAt } = row;
  const status = async () => (await handler(event('GET', '/api/reviews', { token: deviceToken }))).statusCode;
  row.createdAt = new Date((timestamp - 181 * 86400) * 1000).toISOString();
  assert((await status()) === 401, '期限の切れた端末が通っています');
  delete row.createdAt;
  assert((await status()) === 401, '登録日の無い端末が通っています');
  row.createdAt = createdAt;
  assert((await status()) === 200, '期限内の端末が通りません');
}

const createResponse = await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: {
    sessionId: 'session-1',
    title: 'テスト作業',
    question: 'この変更を進めてよいですか？',
    context: '現在は確認待ちです。',
    recommendation: '承認を推奨します。',
  },
}));
assert(createResponse.statusCode === 201, '確認事項を登録できません');
const task = JSON.parse(createResponse.body).item;
assert(task.status === 'waiting', '初期状態がwaitingではありません');
assert(!('deviceId' in task), '端末IDがAPIレスポンスへ漏れています');

assert(task.kind === '', '種類を指定しないカードが従来の確認事項になっていません');

// ルーチンのカードは種類を持つ（run＝承認で実行、todo＝本人の作業）。それ以外の値は弾く。
const todoResponse = await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: { sessionId: 'routine-test', title: 'やること', question: '再配達を指定する', kind: 'todo' },
}));
assert(todoResponse.statusCode === 201, '種類 todo のカードを登録できません');
const todoTask = JSON.parse(todoResponse.body).item;
assert(todoTask.kind === 'todo', '種類 todo を保存できません');
const badKindResponse = await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: { sessionId: 'routine-test', title: 'x', question: 'x', kind: 'later' },
}));
assert(badKindResponse.statusCode === 400, '未知の種類のカードを受け付けています');
await handler(event('DELETE', `/api/reviews/${todoTask.id}`, { owner: true }));

// 要点（gist）は閉じたカードに出す1行。保存され、長すぎても弾かず120字で切る
const gistResponse = await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: { sessionId: 'routine-test', title: '要点つき', question: '本文', kind: 'run', gist: `  ${'あ'.repeat(150)}  ` },
}));
assert(gistResponse.statusCode === 201, '要点つきのカードを登録できません');
const gistTask = JSON.parse(gistResponse.body).item;
assert(gistTask.gist === 'あ'.repeat(120), '要点を120字に切って保存できていません');
await handler(event('DELETE', `/api/reviews/${gistTask.id}`, { owner: true }));

const respondResponse = await handler(event('POST', `/api/reviews/${task.id}/respond`, {
  owner: true,
  body: { kind: 'approve' },
}));
assert(respondResponse.statusCode === 200, 'スマホから承認できません');
assert(JSON.parse(respondResponse.body).item.responseText === '承認', '承認内容を保存できません');

const pullResponse = await handler(event('GET', '/api/reviews', {
  token: deviceToken,
  query: { sessionId: 'session-1', status: 'answered' },
}));
const pulled = JSON.parse(pullResponse.body).items;
assert(pulled.length === 1, '回答済みの確認事項を取得できません');

const completeResponse = await handler(event('POST', `/api/reviews/${task.id}/complete`, {
  token: deviceToken,
  body: {},
}));
assert(JSON.parse(completeResponse.body).item.status === 'completed', '確認事項を完了にできません');

// 押し間違えの取り消し：承認して Mac が取り込んだ後は戻さない（作業が走っている）
const lateReopen = await handler(event('POST', `/api/reviews/${task.id}/reopen`, { owner: true, body: {} }));
assert(lateReopen.statusCode === 409, '取り込み済みの承認を取り消せてしまいます');
// 迷った件の「要らない」は、取り込み前でも後でも戻せる
const unsureCreate = await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: { sessionId: 'routine-test', title: '[巡回] 【迷った件】共有リクエスト', question: 'x', kind: 'todo' },
}));
const unsureTask = JSON.parse(unsureCreate.body).item;
const unsurePath = `/api/reviews/${unsureTask.id}`;
assert((await handler(event('POST', `${unsurePath}/reopen`, { owner: true, body: {} }))).statusCode === 409,
  '未回答のカードを取り消せてしまいます');
await handler(event('POST', `${unsurePath}/respond`, { owner: true, body: { kind: 'comment', text: '要らない' } }));
assert((await handler(event('POST', `${unsurePath}/reopen`, { body: {} }))).statusCode === 401, '本人以外が取り消せています');
const earlyReopen = await handler(event('POST', `${unsurePath}/reopen`, { owner: true, body: {} }));
const earlyItem = JSON.parse(earlyReopen.body).item;
assert(earlyReopen.statusCode === 200 && earlyItem.status === 'waiting' && !earlyItem.responseText,
  '取り込み前の回答を取り消せません');
await handler(event('POST', `${unsurePath}/respond`, { owner: true, body: { kind: 'comment', text: '要らない' } }));
await handler(event('POST', `${unsurePath}/complete`, { token: deviceToken, body: {} }));
const afterReopen = await handler(event('POST', `${unsurePath}/reopen`, { owner: true, body: {} }));
assert(afterReopen.statusCode === 200 && JSON.parse(afterReopen.body).item.status === 'waiting',
  '取り込み後の迷った件の回答を取り消せません');
await handler(event('DELETE', unsurePath, { owner: true }));

const unauthorizedDeleteResponse = await handler(event('DELETE', `/api/reviews/${task.id}`));
assert(unauthorizedDeleteResponse.statusCode === 401, '本人以外が確認事項を削除できています');

const invalidOriginDeleteResponse = await handler(event('DELETE', `/api/reviews/${task.id}`, {
  owner: true,
  origin: 'https://example.com',
}));
assert(invalidOriginDeleteResponse.statusCode === 403, '異なる送信元から確認事項を削除できています');

const deviceDeleteResponse = await handler(event('DELETE', `/api/reviews/${task.id}`, { token: deviceToken }));
assert(deviceDeleteResponse.statusCode === 401, 'Macの端末トークンだけで削除できています');

const deleteResponse = await handler(event('DELETE', `/api/reviews/${task.id}`, { owner: true }));
assert(deleteResponse.statusCode === 200, 'スマホから確認事項を削除できません');
assert(JSON.parse(deleteResponse.body).deleted === task.id, '削除したIDを返せていません');

const afterDeleteResponse = await handler(event('GET', '/api/reviews', { token: deviceToken }));
assert(JSON.parse(afterDeleteResponse.body).items.length === 0, '削除した確認事項が残っています');

const missingDeleteResponse = await handler(event('DELETE', `/api/reviews/${task.id}`, { owner: true }));
assert(missingDeleteResponse.statusCode === 404, '存在しない確認事項の削除が成功しています');

// ── スマホから本人が置く依頼（Claudeへの依頼）─────────────────────────
// Claudeが送るカードと逆向きで、認証も端末トークンではなく本人Cookieを使う。

const anonymousRequestResponse = await handler(event('POST', '/api/reviews', {
  body: { question: 'これは通ってはいけない' },
}));
assert(anonymousRequestResponse.statusCode === 401, '未認証で依頼を起票できています');

const foreignOriginRequestResponse = await handler(event('POST', '/api/reviews', {
  owner: true,
  origin: 'https://example.com',
  body: { question: 'これも通ってはいけない' },
}));
assert(foreignOriginRequestResponse.statusCode === 403, '異なる送信元から依頼を起票できています');

const requestResponse = await handler(event('POST', '/api/reviews', {
  owner: true,
  body: {
    // 宛先を偽装しても無視され、inbox へ固定されることを確かめる
    sessionId: 'session-1',
    question: '町内会の回覧板、締め切りいつだったか調べておいて\n急ぎではない',
    // 起点プロジェクトのヒント。呼び名のまま保存し、パスの解決は取り込む側で行う
    target: '家計簿',
  },
}));
assert(requestResponse.statusCode === 201, 'スマホから依頼を起票できません');
const request = JSON.parse(requestResponse.body).item;
assert(request.source === 'owner', '依頼のsourceがownerになっていません');
assert(request.sessionId === 'inbox', '依頼の宛先がinboxへ固定されていません');
assert(request.target === '家計簿', `依頼のプロジェクト名ヒントを保存できていません: ${request.target}`);
assert(
  request.title === '町内会の回覧板、締め切りいつだったか調べておいて',
  `本文の1行目から見出しを作れていません: ${request.title}`,
);
assert(!('deviceId' in request), '依頼の端末IDがAPIレスポンスへ漏れています');

// 一覧の見出しが長いと折り返して他のカードを押し下げるので、長文は切り詰める
const longRequestResponse = await handler(event('POST', '/api/reviews', {
  owner: true,
  body: { question: 'あ'.repeat(40) },
}));
const longRequest = JSON.parse(longRequestResponse.body).item;
assert(longRequest.title === `${'あ'.repeat(28)}…`, `長い依頼の見出しを切り詰められていません: ${longRequest.title}`);

const emptyRequestResponse = await handler(event('POST', '/api/reviews', {
  owner: true,
  body: { question: '   ' },
}));
assert(emptyRequestResponse.statusCode === 400, '空の依頼を登録できています');

// 投稿時点ではどのMacが拾うか決まっていないので、どの端末からでも見えて閉じられる
const inboxResponse = await handler(event('GET', '/api/reviews', { token: deviceToken }));
const inboxItems = JSON.parse(inboxResponse.body).items.filter((item) => item.source === 'owner');
assert(inboxItems.length === 2, `Macから本人起票の依頼を取得できません（${inboxItems.length}件）`);
assert(inboxItems.some((item) => item.id === request.id), '起票した依頼がMacから見えていません');

// 済んだカードが200件を超えても、sk が後ろのカードまで見える（途中で切ると、待ちのカードを誰も拾えない）
{
  const inbox = JSON.parse(inboxResponse.body).items[0];
  const base = ddb.items.get(`TASK|${inbox.id}`);
  const ids = [...Array(230)].map((_, i) => `0000${String(i).padStart(4, '0')}`);
  for (const id of ids) ddb.items.set(`TASK|${id}`, { ...base, sk: id, id, status: 'completed' });
  ddb.items.set('TASK|zzzz', { ...base, sk: 'zzzz', id: 'zzzz', status: 'waiting' });
  const res = await handler(event('GET', '/api/reviews', { token: deviceToken, query: { status: 'waiting' } }));
  assert(JSON.parse(res.body).items.some((item) => item.id === 'zzzz'), '200件より後ろの待ちカードが一覧に出ていません');
  for (const id of [...ids, 'zzzz']) ddb.items.delete(`TASK|${id}`);
}

const completeRequestResponse = await handler(event('POST', `/api/reviews/${request.id}/complete`, {
  token: deviceToken,
  body: {},
}));
assert(completeRequestResponse.statusCode === 200, 'Macから依頼を完了にできません');
assert(
  JSON.parse(completeRequestResponse.body).item.status === 'completed',
  '依頼の完了状態を保存できていません',
);

// 名簿・再閲覧のリクエスト（deviceId が MEMBER）も、どのMacの受付からでも閉じられる
ddb.items.set('TASK|0a1b2c3d-0000-4000-8000-00000000abcd', {
  pk: 'TASK', sk: '0a1b2c3d-0000-4000-8000-00000000abcd', id: '0a1b2c3d-0000-4000-8000-00000000abcd', source: 'reshare-request', deviceId: 'MEMBER',
  sessionId: 'reshare-demo', status: 'answered', createdAt: '2026-11-26T00:00:00Z', updatedAt: '2026-11-26T00:00:00Z',
});
const completeMember = await handler(event('POST', '/api/reviews/0a1b2c3d-0000-4000-8000-00000000abcd/complete', { token: deviceToken, body: {} }));
assert(completeMember.statusCode === 200 && JSON.parse(completeMember.body).item.status === 'completed',
  `Macから再閲覧リクエストのカードを閉じられません（${completeMember.statusCode}）`);

// プロジェクト名は任意。未指定でも起票でき、空で返る（カードにバッジを出さない目印になる）
const noTargetResponse = await handler(event('POST', '/api/reviews', {
  owner: true,
  body: { question: 'プロジェクト名なしの依頼' },
}));
assert(noTargetResponse.statusCode === 201, 'プロジェクト名なしの依頼を起票できません');
assert(!JSON.parse(noTargetResponse.body).item.target, 'プロジェクト名なしの依頼に値が入っています');

// Claudeが送る確認カードは向きが逆なので、プロジェクト名ヒントは持たせない
const claudeCardTarget = JSON.parse((await handler(event('POST', '/api/reviews', {
  token: deviceToken,
  body: { sessionId: 'session-1', title: '確認', question: 'プロジェクト名は無視されるか', target: '家計簿' },
}))).body).item.target;
assert(!claudeCardTarget, 'Claude側のカードにプロジェクト名ヒントが入っています');

console.log('✅ インボックスのペアリング・登録・承認・取得・完了・削除と、スマホからの依頼を検証しました');

// ページごとの進捗（ドリル等）
assert((await handler(event('GET', '/api/page-state/drill-a'))).statusCode === 401, '未ログインで進捗を読めてしまいます');
const emptyState = JSON.parse((await handler(event('GET', '/api/page-state/drill-a', { owner: true }))).body);
assert(emptyState.exists === false && emptyState.state === null, '未保存の進捗が空で返りません');
assert((await handler(event('PUT', '/api/page-state/drill-a', {
  owner: true, origin: 'https://evil.example', body: { state: { a: 1 } },
}))).statusCode === 403, '別オリジンから進捗を書けてしまいます');
assert((await handler(event('PUT', '/api/page-state/drill-a', {
  owner: true, body: { state: [1] },
}))).statusCode === 400, '配列の state を受け付けてしまいます');
assert((await handler(event('PUT', '/api/page-state/drill-a', {
  owner: true, body: { state: { big: 'x'.repeat(210_000) } },
}))).statusCode === 413, '大きすぎる進捗を受け付けてしまいます');
assert((await handler(event('GET', '/api/page-state/Bad_Key', { owner: true }))).statusCode === 404, '不正なキーを受け付けてしまいます');
assert((await handler(event('PUT', '/api/page-state/drill-a', {
  owner: true, body: { state: { answers: { q1: { c: 2 } } } },
}))).statusCode === 200, '進捗を保存できません');
const savedState = JSON.parse((await handler(event('GET', '/api/page-state/drill-a', { owner: true }))).body);
assertSame(savedState.state, { answers: { q1: { c: 2 } } }, '保存した進捗を読み戻せません');
console.log('✅ ページ進捗の保存・取得・拒否条件を検証しました');

// ── 仕事と個人の表示設定（2026-10-24 追加・同日に共通化） ─────────────────
// スター・押しピン・棚から下ろした印は共通（仕事の項目に置く）。既読・削除済みはアカウントごと
{
  const meQuery = { account: 'me' };
  assert((await handler(event('GET', '/api/preferences', { owner: true, query: meQuery }))).statusCode === 401,
    '会社アドレスのログインで個人の表示設定を読めてしまいます');
  assert((await handler(event('GET', '/api/preferences', { me: true }))).statusCode === 401,
    '個人アドレスのログインで仕事の表示設定を読めてしまいます');
  const workBefore = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
  assert((await handler(event('PUT', '/api/preferences', {
    me: true, query: meQuery,
    body: { starredSources: [...workBefore.starredSources, 'personal/fish.html'], recentSources: [],
      readMarks: { 'personal/fish.html': { v: '2026-10-01T00:00:00.000Z', at: '2026-10-02T00:00:00.000Z' } },
      shelfAdded: ['money', 'certs'] },
  }))).statusCode === 200, '個人の表示設定を保存できません');
  const personal = JSON.parse((await handler(event('GET', '/api/preferences', { me: true, query: meQuery }))).body);
  assert(personal.starredSources.includes('personal/fish.html'), '個人のスターを読み戻せません');
  const work = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
  assert(work.starredSources.includes('personal/fish.html'), '個人の一覧で付けたスターが仕事の一覧に出ません');
  assertSame(work.shelfAdded, ['money', 'certs'], '個人の一覧で付けた押しピンが仕事の一覧に出ません');
  assert(!Object.hasOwn(work.readMarks ?? {}, 'personal/fish.html'), '既読の記録まで仕事と混ざっています');
  // 仕事の一覧で外したスターは、個人の一覧からも消える
  assert((await handler(event('PUT', '/api/preferences', {
    owner: true, body: { starredSources: [], recentSources: [], readMarks: work.readMarks ?? {}, shelfAdded: work.shelfAdded },
  }))).statusCode === 200, '仕事の表示設定を保存できません');
  const personalAfter = JSON.parse((await handler(event('GET', '/api/preferences', { me: true, query: meQuery }))).body);
  assertSame(personalAfter.starredSources, [], '仕事の一覧で外したスターが個人の一覧に残っています');
  assert(Object.hasOwn(personalAfter.readMarks ?? {}, 'personal/fish.html'), '仕事の保存で個人の既読が消えました');
  // スターを送らない保存（保存値を読み込めていない画面）は、保存済みのスターを消さない
  await handler(event('PUT', '/api/preferences', {
    me: true, query: meQuery, body: { starredSources: ['personal/fish.html'], recentSources: [] },
  }));
  await handler(event('PUT', '/api/preferences', { owner: true, body: { recentSources: [], readMarks: {} } }));
  const kept = JSON.parse((await handler(event('GET', '/api/preferences', { owner: true }))).body);
  assertSame(kept.starredSources, ['personal/fish.html'], 'スターを送らない保存で、保存済みのスターが消えました');
  assert((await handler(event('GET', '/api/page-state/drill-a', { me: true }))).statusCode === 200,
    '個人アドレスのログインでページの進捗を読めません');
  assert((await handler(event('GET', '/api/reviews', { me: true }))).statusCode === 200,
    '個人アドレスのログインでインボックスを読めません');
  console.log('✅ スター・押しピンが仕事と個人で共通になり、既読は分かれたままなのを検証しました');
}

// 両アカウントで同じカードを作成・取得・返信・削除する。
for (const identity of [{ owner: true }, { me: true }]) {
  const created = await handler(event('POST', '/api/reviews', { ...identity, body: { question: '共通インボックスのテスト', target: 'test' } }));
  assert(created.statusCode === 201, '本人の依頼を作成できません');
  const item = JSON.parse(created.body).item;
  for (const reader of [{ owner: true }, { me: true }]) {
    const list = await handler(event('GET', '/api/reviews', reader));
    assert(JSON.parse(list.body).items.some(x => x.id === item.id), '同じインボックスを取得できません');
  }
  const path = `/api/reviews/${item.id}`;
  for (const [method, endpoint, body] of [
    ['POST', '/api/reviews', { question: '拒否するテスト' }],
    ['POST', path + '/respond', { kind: 'comment', text: '確認' }],
    ['DELETE', path, undefined],
    ['POST', '/api/pairings', {}],
  ]) {
    assert((await handler(event(method, endpoint, { body }))).statusCode === 401, '未ログインの操作を許可しています');
    assert((await handler(event(method, endpoint, { ...identity, body, origin: 'https://example.com' }))).statusCode === 403, '異なる送信元の操作を許可しています');
  }
  assert((await handler(event('POST', path + '/respond', { ...identity, body: { kind: 'comment', text: '確認しました' } }))).statusCode === 200, '本人から返信できません');
  assert((await handler(event('DELETE', path, identity))).statusCode === 200, '本人が削除できません');
}
assert((await handler(event('GET', '/api/reviews'))).statusCode === 401, '未ログインで取得できています');
console.log('✅ 仕事・個人で同じインボックスを操作でき、未ログイン・異なる送信元を拒否しました');
{
  // 入口のドメインを切り替えても、旧ドメインでホーム画面に追加した Web アプリから依頼できる
  const res = await handler(event('POST', '/api/reviews', { owner: true, origin: 'https://old.example.com', body: { question: '別入口からの依頼' } }));
  assert(res.statusCode === 201, `別入口（ALT_ORIGINS）からの依頼を拒否しています（${res.statusCode}）`);
  console.log('✅ 別入口のドメインからの依頼も受け付けました');
}

for (const value of [
  `v1.${timestamp - 1}.${createHmac('sha256', key).update(`me:v1:${timestamp - 1}`).digest('hex')}`,
  `v1.${expires}.${'0'.repeat(64)}`,
]) {
  const req = event('GET', '/api/reviews');
  req.cookies = [`mb_me=${value}`];
  assert((await handler(req)).statusCode === 401, '期限切れ・不正署名の個人ログインを許可しています');
}
const personalPairing = createReviewHandler({ ddb: new FakeDdb(), getSigningKey: async () => key, now: () => timestamp, tableName: () => 'test-table', appOrigin: () => 'https://html.example.com' });
assert((await personalPairing(event('POST', '/api/pairings', { me: true, body: {} }))).statusCode === 201, '個人からMac登録を開始できません');

// ── 閲覧面（別ホスト）のページの上のバーからの表示設定 ──
{
  const CONTENT = 'https://pages.example.com';
  const inner = createReviewHandler({ ddb: new FakeDdb(), getSigningKey: async () => key, now: () => timestamp, tableName: () => 'test-table', appOrigin: () => 'https://html.example.com' });
  const split = withContentCors(inner);
  const prefs = { starredSources: ['work/a.html'], recentSources: [] };

  // CONTENT_ORIGIN を渡していないインスタンスでは、今までどおり（許可のヘッダーを返さず、保存も断る）
  delete process.env.CONTENT_ORIGIN;
  let res = await split(event('PUT', '/api/preferences', { owner: true, origin: CONTENT, body: prefs }));
  assert(res.statusCode === 403 && !res.headers['access-control-allow-origin'], '分けていないインスタンスが別オリジンからの保存を受けている');
  res = await split(event('OPTIONS', '/api/preferences', { origin: CONTENT }));
  assert(!res.headers?.['access-control-allow-origin'], '分けていないインスタンスが事前確認に許可を返している');

  process.env.CONTENT_ORIGIN = CONTENT;
  try {
    res = await split(event('OPTIONS', '/api/preferences', { origin: CONTENT }));
    assert(res.statusCode === 204 && res.headers['access-control-allow-origin'] === CONTENT
      && res.headers['access-control-allow-credentials'] === 'true'
      && res.headers['access-control-allow-headers'].includes('x-amz-content-sha256'), '閲覧面からの事前確認に許可が返らない');
    res = await split(event('PUT', '/api/preferences', { owner: true, origin: CONTENT, body: prefs }));
    assert(res.statusCode === 200 && res.headers['access-control-allow-origin'] === CONTENT, '閲覧面のバーからスターを保存できない');
    res = await split(event('GET', '/api/preferences', { owner: true, origin: CONTENT }));
    assert(res.statusCode === 200 && JSON.parse(res.body).starredSources.includes('work/a.html') && res.headers['access-control-allow-origin'] === CONTENT,
      '閲覧面のバーから保存したスターを読めない');
    // 未ログインは今までどおり断る
    res = await split(event('PUT', '/api/preferences', { origin: CONTENT, body: prefs }));
    assert(res.statusCode === 401, '未ログインの閲覧面からの保存が通ってしまう');
    // 閲覧面から頼めるのは表示設定だけ。インボックス・端末の登録・メモには許可を返さない
    for (const [method, path, body] of [
      ['OPTIONS', '/api/reviews'], ['POST', '/api/reviews', { title: 'x', body: 'y', kind: 'todo' }], ['GET', '/api/reviews'],
      ['OPTIONS', '/api/pairings'], ['POST', '/api/pairings', {}], ['OPTIONS', '/api/memos'], ['GET', '/api/memos'], ['OPTIONS', '/api/uploads'],
    ]) {
      res = await split(event(method, path, { owner: true, origin: CONTENT, body }));
      assert(!res.headers?.['access-control-allow-origin'], `閲覧面のオリジンに ${method} ${path} の許可を返している`);
      if (method === 'POST') assert(res.statusCode === 403, `閲覧面のオリジンからの ${method} ${path} が通ってしまう（${res.statusCode}）`);
    }
    // 閲覧面以外のオリジンには、表示設定でも許可を返さない
    res = await split(event('PUT', '/api/preferences', { owner: true, origin: 'https://evil.example.com', body: prefs }));
    assert(res.statusCode === 403 && !res.headers['access-control-allow-origin'], '知らないオリジンからの保存が通ってしまう');
  } finally {
    delete process.env.CONTENT_ORIGIN;
  }
  console.log('✅ 閲覧面のバーから頼めるのは表示設定だけ（インボックス・端末の登録・メモには許可を返さない）');
}
