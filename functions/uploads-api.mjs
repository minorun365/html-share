// スマホからMacへ画像を渡す API（2026-11-15〜）。
//
// 画像の中身は Lambda を通さない。CloudFront → Function URL の経路は本文の大きさと
// 署名（x-amz-content-sha256）の都合で重い画像に向かないので、ここでは「1枚ずつの
// アップロード許可証（署名付き POST）」だけを発行し、スマホが一時置き場のバケットへ直接送る。
//
//   スマホ（本人の Cookie）: POST /api/uploads          → 許可証を枚数分もらう
//                            POST /api/uploads/<id>/commit → 送り終えた印（届いた枚数を数え直す）
//   Mac（端末トークン）    : GET  /api/uploads          → 届いた束と、取り出し用の署名付き URL
//                            POST /api/uploads/<id>/done   → 取り込んだので消す
//
// 画像は一時置き場に長居させない。Mac が取り込んだらその場で消し、取り込み忘れは
// バケットのライフサイクルと DynamoDB の TTL が7日で消す（会社の画面のスクショには
// 顧客の情報が写りうるので、用が済んだものを残さない）。

const UPLOAD_PK = 'UPLOAD';
export const UPLOAD_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_FILES = 20;
// 端末で長辺2000pxのJPEGへ縮めてから送るので、1枚は数百KB〜2MB程度。上限は余裕を持たせる
export const MAX_BYTES = 15 * 1024 * 1024;
const POST_EXPIRES_SECONDS = 10 * 60;
const GET_EXPIRES_SECONDS = 10 * 60;
const BATCH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOTE_MAX = 2000;
// 長い依頼文（ボイスメモの文字起こしなど）は、画面が .txt に詰めて束へ1つ添える（2026-11-16〜）。
// 依頼の表（90日保存）へ全文を入れず、画像と同じく取り込んだら消える一時置き場を通す。
export const TEXT_KEY_NAME = 'text.txt';
export const TEXT_MAX_BYTES = 2 * 1024 * 1024;

function bad(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export function isBatchId(value) {
  return BATCH_ID.test(String(value ?? ''));
}

export function objectKey(batchId, index) {
  return `inbox/${batchId}/${String(index + 1).padStart(2, '0')}.jpg`;
}

export function textKey(batchId) {
  return `inbox/${batchId}/${TEXT_KEY_NAME}`;
}

const isTextKey = (key) => String(key).endsWith(`/${TEXT_KEY_NAME}`);

function publicBatch(item) {
  const { pk: _pk, sk: _sk, expiresAt: _expiresAt, ...batch } = item;
  return batch;
}

/**
 * 依頼（POST /api/reviews）に添える束を確かめる。送り終えた印（ready）の付いた束だけを受け付ける。
 * @returns {Promise<{ batchId: string, count: number } | null>}
 */
export async function attachableBatch({ ddb, tableName, commands, batchId }) {
  if (batchId === undefined || batchId === null || batchId === '') return null;
  if (!isBatchId(batchId)) throw bad(400, '添付の形式が不正です');
  const result = await ddb.send(new commands.GetCommand({
    TableName: tableName,
    Key: { pk: UPLOAD_PK, sk: batchId },
    ConsistentRead: true,
  }));
  const item = result.Item;
  if (!item || item.status !== 'ready') throw bad(400, '添付した画像が見つかりません。送り直してください');
  const keys = item.keys ?? [];
  return { batchId, count: keys.filter((k) => !isTextKey(k)).length, hasText: keys.some(isTextKey) };
}

/** 依頼に添えた束へ、その依頼の ID を書いておく（Mac が束と依頼を結び付けられるように） */
export async function linkBatchToTask({ ddb, tableName, commands, batchId, taskId }) {
  await ddb.send(new commands.UpdateCommand({
    TableName: tableName,
    Key: { pk: UPLOAD_PK, sk: batchId },
    UpdateExpression: 'SET taskId = :task',
    ConditionExpression: 'attribute_exists(pk)',
    ExpressionAttributeValues: { ':task': taskId },
  }));
}

/**
 * 画像の API を1件さばく。対象外のパスなら null を返す。
 * s3 は依存を差し替えられるよう、呼び出し元から関数で受け取る（テストで偽物を渡す）。
 */
export async function handleUploadsRequest({
  method, pathname, body, timestamp, ddb, tableName, commands, s3,
  isOwner, getDevice, originOk, json, uuid,
}) {
  if (!pathname.startsWith('/api/uploads')) return null;

  if (method === 'POST' && pathname === '/api/uploads') {
    if (!(await isOwner())) return json(401, { error: 'ログインが必要です' });
    if (!originOk()) return json(403, { error: '送信元を確認できません' });
    const count = Number(body.count ?? 0);
    const withText = body.text === true;
    if (!Number.isInteger(count) || count < (withText ? 0 : 1) || count > MAX_FILES) {
      throw bad(400, `画像は1〜${MAX_FILES}枚にしてください`);
    }
    const batchId = uuid();
    const keys = Array.from({ length: count }, (_, index) => objectKey(batchId, index));
    if (withText) keys.push(textKey(batchId));
    const iso = new Date(timestamp * 1000).toISOString();
    await ddb.send(new commands.PutCommand({
      TableName: tableName,
      Item: {
        pk: UPLOAD_PK,
        sk: batchId,
        batchId,
        status: 'uploading',
        keys,
        count: 0,
        createdAt: iso,
        updatedAt: iso,
        expiresAt: timestamp + UPLOAD_TTL_SECONDS,
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
    const uploads = await Promise.all(keys.map(async (key) => ({
      key,
      ...(await s3.presignPost(isTextKey(key)
        ? { key, maxBytes: TEXT_MAX_BYTES, expiresIn: POST_EXPIRES_SECONDS, contentType: 'text/plain;charset=utf-8' }
        : { key, maxBytes: MAX_BYTES, expiresIn: POST_EXPIRES_SECONDS, contentType: 'image/jpeg' })),
    })));
    return json(201, { batchId, uploads });
  }

  const commit = pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/commit$/i);
  if (method === 'POST' && commit) {
    if (!(await isOwner())) return json(401, { error: 'ログインが必要です' });
    if (!originOk()) return json(403, { error: '送信元を確認できません' });
    if (!isBatchId(commit[1])) throw bad(400, '束の ID が不正です');
    const current = (await ddb.send(new commands.GetCommand({
      TableName: tableName,
      Key: { pk: UPLOAD_PK, sk: commit[1] },
      ConsistentRead: true,
    }))).Item;
    if (!current) return json(404, { error: '期限が切れています。送り直してください' });
    // 途中で電波が切れた分は数えない。届いた画像だけを束に残す
    const present = [];
    for (const key of current.keys ?? []) {
      if (await s3.exists(key)) present.push(key);
    }
    if (present.length === 0) throw bad(400, '添付が届いていません。送り直してください');
    const note = typeof body.note === 'string' ? body.note.trim().slice(0, NOTE_MAX) : '';
    const iso = new Date(timestamp * 1000).toISOString();
    await ddb.send(new commands.UpdateCommand({
      TableName: tableName,
      Key: { pk: UPLOAD_PK, sk: commit[1] },
      UpdateExpression: 'SET #status = :ready, #keys = :keys, #count = :count, note = :note, updatedAt = :iso',
      ConditionExpression: 'attribute_exists(pk)',
      ExpressionAttributeNames: { '#status': 'status', '#keys': 'keys', '#count': 'count' },
      ExpressionAttributeValues: {
        ':ready': 'ready', ':keys': present, ':count': present.length, ':note': note, ':iso': iso,
      },
    }));
    return json(200, { batchId: commit[1], count: present.length, missing: (current.keys ?? []).length - present.length });
  }

  if (method === 'GET' && pathname === '/api/uploads') {
    const currentDevice = await getDevice();
    if (!currentDevice) return json(401, { error: 'Macの登録が必要です' });
    const result = await ddb.send(new commands.QueryCommand({
      TableName: tableName,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': UPLOAD_PK },
      ConsistentRead: true,
      Limit: 200,
    }));
    const ready = (result.Items ?? [])
      .filter((item) => item.status === 'ready' && item.expiresAt > timestamp)
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const items = await Promise.all(ready.map(async (item) => ({
      ...publicBatch(item),
      images: await Promise.all((item.keys ?? []).map(async (key) => ({
        name: key.split('/').pop(),
        url: await s3.presignGet({ key, expiresIn: GET_EXPIRES_SECONDS }),
      }))),
    })));
    return json(200, { items });
  }

  const done = pathname.match(/^\/api\/uploads\/([0-9a-f-]+)\/done$/i);
  if (method === 'POST' && done) {
    const currentDevice = await getDevice();
    if (!currentDevice) return json(401, { error: 'Macの登録が必要です' });
    if (!isBatchId(done[1])) throw bad(400, '束の ID が不正です');
    const current = (await ddb.send(new commands.GetCommand({
      TableName: tableName,
      Key: { pk: UPLOAD_PK, sk: done[1] },
      ConsistentRead: true,
    }))).Item;
    if (!current) return json(200, { deleted: done[1], already: true });
    await s3.remove(current.keys ?? []);
    await ddb.send(new commands.DeleteCommand({
      TableName: tableName,
      Key: { pk: UPLOAD_PK, sk: done[1] },
    }));
    return json(200, { deleted: done[1] });
  }

  return json(404, { error: 'APIが見つかりません' });
}
