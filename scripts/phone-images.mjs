// スマホからインボックスへ送った画像を Mac へ取り込む（review-inbox.mjs の images / inbox が使う）。
//
// 置き場は ~/Pictures/スマホから/<日付>/（PHONE_IMAGES_DIR で差し替え可）。どのリポジトリにも
// 入らないので、間違って commit されない。取り込んだら一時置き場からは消し、手元のものも
// 30日たったら消す。束と依頼の対応は .index.json に残し、/inbox が依頼の画像を引けるようにする。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const KEEP_DAYS = 30;

export function imagesDir() {
  return process.env.PHONE_IMAGES_DIR ?? path.join(homedir(), 'Pictures', 'スマホから');
}

const indexFile = (dir) => path.join(dir, '.index.json');

export function readIndex(dir = imagesDir()) {
  try {
    const parsed = JSON.parse(readFileSync(indexFile(dir), 'utf8'));
    return parsed && typeof parsed.batches === 'object' ? parsed : { batches: {} };
  } catch {
    return { batches: {} };
  }
}

function writeIndex(dir, index) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(indexFile(dir), `${JSON.stringify(index, null, 2)}\n`);
}

/** JST の日付（YYYY-MM-DD）と時刻（HHMMSS） */
export function jstParts(iso) {
  const date = new Date(new Date(iso).getTime() + 9 * 3_600_000);
  const text = date.toISOString();
  return { day: text.slice(0, 10), time: text.slice(11, 19).replaceAll(':', '') };
}

/** 30日を過ぎた日付フォルダと、その束の記録を消す */
export function prune(dir = imagesDir(), now = Date.now()) {
  if (!existsSync(dir)) return [];
  const limit = jstParts(new Date(now - KEEP_DAYS * 86_400_000).toISOString()).day;
  const removed = [];
  for (const name of readdirSync(dir)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(name) && name < limit) {
      rmSync(path.join(dir, name), { recursive: true, force: true });
      removed.push(name);
    }
  }
  if (removed.length > 0) {
    const index = readIndex(dir);
    for (const [id, batch] of Object.entries(index.batches)) {
      if (removed.includes(jstParts(batch.createdAt).day)) delete index.batches[id];
    }
    writeIndex(dir, index);
  }
  return removed;
}

/**
 * 届いている束を取り込む。only を渡すとその束だけ（/inbox が依頼の画像だけを取るとき）。
 * request は review-inbox.mjs の API 呼び出し、download は URL → Buffer。
 */
export async function pullImages({ request, download, only, dir = imagesDir(), now = Date.now() }) {
  const listed = await request('/uploads');
  const wanted = (listed.items ?? []).filter((item) => !only || only.includes(item.batchId));
  const index = readIndex(dir);
  const pulled = [];
  for (const batch of wanted) {
    const { day, time } = jstParts(batch.createdAt);
    const folder = path.join(dir, day);
    mkdirSync(folder, { recursive: true });
    const files = [];
    for (const image of batch.images ?? []) {
      const file = path.join(folder, `${time}-${batch.batchId.slice(0, 8)}-${image.name}`);
      writeFileSync(file, await download(image.url));
      files.push(file);
    }
    index.batches[batch.batchId] = {
      files,
      createdAt: batch.createdAt,
      note: batch.note || '',
      taskId: batch.taskId || null,
      pulledAt: new Date().toISOString(),
    };
    writeIndex(dir, index);
    // 手元へ書けてから一時置き場を消す。途中で落ちても、次の取り込みで同じ束を取り直せる
    await request(`/uploads/${batch.batchId}/done`, { method: 'POST', body: {} });
    pulled.push({ batchId: batch.batchId, createdAt: batch.createdAt, note: batch.note || '', taskId: batch.taskId || null, files });
  }
  prune(dir, now);
  return pulled;
}

/** 取り込み済みの束の画像（/inbox が依頼に添えるとき） */
export function filesForBatch(batchId, dir = imagesDir()) {
  return readIndex(dir).batches[batchId]?.files?.filter((file) => existsSync(file)) ?? [];
}

/** 直近に取り込んだ束（新しい順）。「さっき送った画像」を探すとき */
export function recentBatches(limit = 5, dir = imagesDir()) {
  return Object.entries(readIndex(dir).batches)
    .map(([batchId, batch]) => ({ batchId, ...batch, files: batch.files.filter((file) => existsSync(file)) }))
    .filter((batch) => batch.files.length > 0)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit);
}
