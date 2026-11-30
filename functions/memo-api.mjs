// 一時置き場の API（旧メモ。2026-11-21 に「一時置き場」へ作り替え）。
//
// スマホや別の端末で貼ったテキスト・画像を置いておき、Mac の画面で開いてコピーして使う。
// Claude は中身を拾わない（インボックス＝「Claudeとの連絡」とは用途が違う）。同じテーブルに
// 別の pk（MEMO）で置き、画面も API も分ける。置いた物は7日で消え、「残す」を押した物だけ
// Mac の memo-pull がリポジトリへ Markdown（と画像）で取り込む。取り込むまでは消さない。
//
// 一時置き場はインスタンスの持ち主のもの（仕事用なら会社の、個人用なら個人のアカウント）なので、
// 書けるのは本人の Cookie（mb_auth）だけ。仕事用の共有くんに個人アドレスで入っていても（mb_me）、
// 仕事のリポジトリへ入るべきではないので受け付けない。
//
// 端末はオフラインのあいだもテキストを書けるよう、ID と作成日時を端末側で決めて送る。
// 送り直しても同じ ID なら同じ物の上書きになるので、電波の切れ目で二重にならない。
// 編集がぶつかったら、端末で最後に書いた時刻（clientUpdatedAt）が新しいほうを残す。
//
// 画像は Lambda を通さず、署名付き POST でバケットの memo/<ID>/ へ直接置く（依頼の画像と同じ作り）。
// 「残す」を押した物の画像は keep/<ID>/ へ移す。バケットの期限規則は inbox/ と memo/ だけに
// かかるので、keep/ は Mac が取り込むまで残り、取り込んだら memo/ へ戻して7日の規則に乗せる。

const MEMO_PK = 'MEMO';
const MEMO_ID = /^[0-9]{8}T[0-9]{6}Z-[a-z0-9]{4,12}$/;
// iPhone の文字起こし（1時間で2万字ほど）も入るよう、DynamoDB の1項目（400KB）に収まる範囲で広げる
export const MEMO_TEXT_MAX = 100_000;
const MEMO_TEXT_MAX_BYTES = 330 * 1024;
// 一覧には先頭だけを載せる。長い物は1件取得（GET /api/memos/<ID>）で全文を返す
export const LIST_PREVIEW_CHARS = 4000;
export const MEMO_TTL_SECONDS = 7 * 24 * 60 * 60;
// 消した物は、Mac が取り込み済みのファイルを消せるよう印だけ30日残す
const DELETED_TTL_SECONDS = 30 * 24 * 60 * 60;
// 「残す」を外したとき、作成から7日を過ぎていても、すぐには消さない猶予
const UNKEEP_GRACE_SECONDS = 24 * 60 * 60;
export const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const POST_EXPIRES_SECONDS = 10 * 60;
const GET_EXPIRES_SECONDS = 60 * 60;
const PAGE_LIMIT = 200;
const MAX_ITEMS = 500;

function bad(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function cleanIso(value, name) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > 40 || Number.isNaN(Date.parse(text))) throw bad(400, `${name}の形式が不正です`);
  return new Date(text).toISOString();
}

export const imageKey = (id, index, prefix = 'memo') => `${prefix}/${id}/${String(index + 1).padStart(2, '0')}.jpg`;
const placedKey = (key, prefix) => key.replace(/^(memo|keep)\//, `${prefix}/`);

/** 作成から7日。「残す」を押した物は Mac が取り込むまで期限を付けない */
function expiryFor({ createdAt, keep, imported, timestamp }) {
  if (keep && !imported) return undefined;
  const created = Math.floor(Date.parse(createdAt) / 1000);
  const base = keep ? timestamp + MEMO_TTL_SECONDS : created + MEMO_TTL_SECONDS;
  return Math.max(base, timestamp + (keep ? 0 : UNKEEP_GRACE_SECONDS) + 60);
}

/** 画像を「残す」なら keep/、それ以外は memo/ へ置き直す。置き直した後のキーを返す */
async function placeImages(s3, images, prefix) {
  const placed = [];
  const moved = [];
  for (const key of images ?? []) {
    const next = placedKey(key, prefix);
    if (next !== key) {
      await s3.copy(key, next);
      moved.push(key);
    }
    placed.push(next);
  }
  if (moved.length) await s3.remove(moved);
  return placed;
}

async function publicMemo(item, { s3, full = false } = {}) {
  const { pk: _pk, sk: _sk, expiresAt, images, ...memo } = item;
  const out = { ...memo };
  if (expiresAt) out.expiresOn = new Date(expiresAt * 1000).toISOString();
  if (typeof out.text === 'string') {
    out.textLength = out.text.length;
    if (!full && out.text.length > LIST_PREVIEW_CHARS) {
      out.text = out.text.slice(0, LIST_PREVIEW_CHARS);
      out.truncated = true;
    }
  }
  if (images?.length) {
    out.images = await Promise.all(images.map(async (key) => ({
      name: key.split('/').pop(),
      url: s3 ? await s3.presignGet({ key, expiresIn: GET_EXPIRES_SECONDS }) : undefined,
    })));
  }
  return out;
}

/**
 * 一時置き場の API を1件さばく。対象外のパスなら null を返し、呼び出し元が次の分岐へ進む。
 * @param {object} ctx
 * @param {(statusCode: number, body: object) => object} ctx.json
 */
export async function handleMemoRequest({
  method, pathname, body, timestamp, ddb, tableName, commands, s3, isOwner, getDevice, originOk, json,
}) {
  if (!pathname.startsWith('/api/memos')) return null;
  const { GetCommand, PutCommand, QueryCommand } = commands;
  const iso = new Date(timestamp * 1000).toISOString();

  if (pathname === '/api/memos' && method === 'GET') {
    const owner = await isOwner();
    const device = owner ? null : await getDevice();
    if (!owner && !device) return json(401, { error: '認証できませんでした' });
    const found = [];
    let startKey;
    do {
      // 長い文字起こしが並ぶと1回の Query（1MB）に収まらないので、続きがあれば読み足す
      const result = await ddb.send(new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': MEMO_PK },
        ConsistentRead: true,
        ScanIndexForward: false,
        Limit: PAGE_LIMIT,
        ExclusiveStartKey: startKey,
      }));
      found.push(...(result.Items ?? []));
      startKey = result.LastEvaluatedKey;
    } while (startKey && found.length < MAX_ITEMS);
    const items = await Promise.all(found
      // 期限切れで TTL の掃除を待っている物は出さない
      .filter((item) => !item.expiresAt || item.expiresAt > timestamp || item.deletedAt)
      // 画面には消した物を出さない。Mac は取り込み済みのファイルを消すために消した印も読む
      .filter((item) => device || !item.deletedAt)
      .sort((a, b) => String(b.sk).localeCompare(String(a.sk)))
      .map((item) => publicMemo(item, { s3 })));
    return json(200, { items });
  }

  const one = pathname.match(/^\/api\/memos\/([^/]+)(\/imported|\/uploads|\/delete)?$/);
  if (!one) return json(404, { error: 'APIが見つかりません' });
  const id = decodeURIComponent(one[1]);
  if (!MEMO_ID.test(id)) return json(400, { error: 'IDが不正です' });
  const key = { pk: MEMO_PK, sk: id };
  const current = async () => (await ddb.send(new GetCommand({
    TableName: tableName, Key: key, ConsistentRead: true,
  }))).Item ?? null;

  // 1件を全文で読む（一覧では先頭だけにした長い文字起こしを、コピー・書き直し・取り込みのときに取る）
  if (!one[2] && method === 'GET') {
    if (!(await isOwner()) && !(await getDevice())) return json(401, { error: '認証できませんでした' });
    const item = await current();
    if (!item || item.deletedAt) return json(404, { error: '見つかりません' });
    return json(200, { item: await publicMemo(item, { s3, full: true }) });
  }

  // 画像を置く許可証。画面は許可証で画像を送り終えてから、PUT で images を付けて保存する
  if (one[2] === '/uploads') {
    if (method !== 'POST') return json(404, { error: 'APIが見つかりません' });
    if (!(await isOwner())) return json(401, { error: 'ログインが必要です' });
    if (!originOk()) return json(403, { error: '送信元を確認できません' });
    if (await current()) throw bad(409, '画像は置くときにだけ付けられます');
    const count = Number(body.count ?? 0);
    if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) throw bad(400, `画像は1〜${MAX_IMAGES}枚にしてください`);
    const uploads = await Promise.all(Array.from({ length: count }, async (_, index) => {
      const imageKeyName = imageKey(id, index);
      return {
        key: imageKeyName,
        ...(await s3.presignPost({ key: imageKeyName, maxBytes: MAX_IMAGE_BYTES, expiresIn: POST_EXPIRES_SECONDS, contentType: 'image/jpeg' })),
      };
    }));
    return json(201, { uploads });
  }

  // Mac が取り込んだ版を記録する。updatedAt を受け取り、その版まで取り込んだ印にする
  if (one[2] === '/imported') {
    if (method !== 'POST') return json(404, { error: 'APIが見つかりません' });
    if (!(await getDevice())) return json(401, { error: 'Macの登録が必要です' });
    const item = await current();
    if (!item) return json(404, { error: '見つかりません' });
    const importedVersion = cleanIso(body.updatedAt, '取り込んだ版');
    const next = { ...item, importedAt: importedVersion };
    if (!item.deletedAt) {
      const imported = importedVersion === item.updatedAt;
      // 取り込んだ物はリポジトリにあるので、画像も memo/ へ戻して7日の規則に乗せる
      if (imported && item.images?.length) next.images = await placeImages(s3, item.images, 'memo');
      next.expiresAt = expiryFor({ createdAt: item.createdAt, keep: item.keep, imported, timestamp });
    }
    await ddb.send(new PutCommand({ TableName: tableName, Item: next }));
    return json(200, { item: await publicMemo(next) });
  }

  // 消すのは POST /api/memos/<ID>/delete。CloudFront の OAC は本文つきの DELETE の署名を通さない
  // （403 SignatureDoesNotMatch）ので、本文（clientUpdatedAt）を送れる POST にする。DELETE も残す
  const deleting = (one[2] === '/delete' && method === 'POST') || (!one[2] && method === 'DELETE');
  if (one[2] && !deleting) return json(404, { error: 'APIが見つかりません' });
  if (method !== 'PUT' && !deleting) return json(404, { error: 'APIが見つかりません' });
  if (!(await isOwner())) return json(401, { error: 'ログインが必要です' });
  if (!originOk()) return json(403, { error: '送信元を確認できません' });

  const clientUpdatedAt = cleanIso(body.clientUpdatedAt, '更新日時');
  const item = await current();
  // 別の端末であとから書いた版がすでにあれば、古い送り直しで上書きしない
  if (item && String(item.clientUpdatedAt ?? '') > clientUpdatedAt) {
    return json(409, { error: '別の端末で新しく書き換えられています', item: item.deletedAt ? null : await publicMemo(item, { s3 }) });
  }

  if (deleting) {
    if (!item) return json(200, { deleted: id });
    if (item.images?.length) await s3.remove(item.images);
    const next = {
      ...key, id, createdAt: item.createdAt, clientUpdatedAt, updatedAt: iso,
      deletedAt: iso, importedAt: item.importedAt, expiresAt: timestamp + DELETED_TTL_SECONDS,
    };
    await ddb.send(new PutCommand({ TableName: tableName, Item: next }));
    return json(200, { deleted: id });
  }

  if (item?.deletedAt) throw bad(409, '消した物は書き直せません');
  // 一覧で先頭だけ受け取った長い物は、画面が全文を読み直してから書き直す。念のため、
  // 本文を送らずに「残す」だけを切り替える呼び方を許し、その場合は今の本文を保つ
  const hasText = typeof body.text === 'string';
  const text = hasText ? body.text.replace(/\r\n?/g, '\n') : (item?.text ?? '');
  if (text.length > MEMO_TEXT_MAX) throw bad(400, `テキストは${MEMO_TEXT_MAX.toLocaleString()}文字以内にしてください`);
  if (Buffer.byteLength(text, 'utf8') > MEMO_TEXT_MAX_BYTES) throw bad(400, 'テキストが長すぎます');

  // 画像は置くとき（まだ無い ID）にだけ受け付ける。届いた物だけを残す
  let images = item?.images ?? [];
  if (!item && Array.isArray(body.images) && body.images.length) {
    if (body.images.length > MAX_IMAGES) throw bad(400, `画像は${MAX_IMAGES}枚までです`);
    const allowed = new Set(Array.from({ length: MAX_IMAGES }, (_, index) => imageKey(id, index)));
    images = [];
    for (const name of body.images) {
      if (typeof name !== 'string' || !allowed.has(name)) throw bad(400, '画像の指定が不正です');
      if (await s3.exists(name)) images.push(name);
    }
    if (!images.length && !text.trim()) throw bad(400, '画像が届いていません。送り直してください');
  }
  if (!text.trim() && !images.length) throw bad(400, '空のままは置けません');

  const keep = typeof body.keep === 'boolean' ? body.keep : Boolean(item?.keep);
  const createdAt = item?.createdAt ?? cleanIso(body.createdAt, '作成日時');
  if (images.length) images = await placeImages(s3, images, keep ? 'keep' : 'memo');
  const next = {
    ...key,
    id,
    text,
    images: images.length ? images : undefined,
    keep: keep || undefined,
    createdAt,
    clientUpdatedAt,
    updatedAt: iso,
    importedAt: item?.importedAt,
  };
  next.expiresAt = expiryFor({ createdAt, keep, imported: false, timestamp });
  await ddb.send(new PutCommand({ TableName: tableName, Item: next }));
  return json(item ? 200 : 201, { item: await publicMemo(next, { s3 }) });
}
