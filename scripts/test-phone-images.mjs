// スマホの画像の取り込み（phone-images.mjs）の検査。一時フォルダで動かす
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { filesForBatch, jstParts, prune, pullImages, readIndex, recentBatches } from './phone-images.mjs';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const dir = mkdtempSync(path.join(tmpdir(), 'phone-images-'));
// 取り込みのときの「いま」は束の日付の直後に固定する。実時刻だと束の日付から30日たった日に、取り込んだ束が消えて落ちる
const PULL_NOW = Date.parse('2026-11-17T00:00:00Z');
try {
  const A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const B = 'bbbbbbbb-0000-4000-8000-000000000002';
  const items = [
    { batchId: A, createdAt: '2026-11-15T03:04:05.000Z', note: '', taskId: null,
      images: [{ name: '01.jpg', url: 'u/a1' }, { name: '02.jpg', url: 'u/a2' }] },
    { batchId: B, createdAt: '2026-11-15T16:00:00.000Z', note: 'メモ', taskId: 't-1',
      images: [{ name: '01.jpg', url: 'u/b1' }] },
  ];
  const done = [];
  const request = async (pathname, options = {}) => {
    if (pathname === '/uploads') return { items: items.filter((i) => !done.includes(i.batchId)) };
    const m = pathname.match(/^\/uploads\/(.+)\/done$/);
    if (m && options.method === 'POST') { done.push(m[1]); return { deleted: m[1] }; }
    throw new Error(`想定外の呼び出し: ${pathname}`);
  };
  const download = async (url) => Buffer.from(`jpeg:${url}`);

  // 依頼の束だけを取る
  const onlyB = await pullImages({ request, download, only: [B], dir, now: PULL_NOW });
  assert(onlyB.length === 1 && done.join() === B, '指定した束だけを取り込めていません');
  // JST では 16:00Z は翌日 01:00
  assert(onlyB[0].files[0] === path.join(dir, '2026-11-16', `010000-bbbbbbbb-01.jpg`), `置き場の名前が違います: ${onlyB[0].files[0]}`);
  assert(readFileSync(onlyB[0].files[0], 'utf8') === 'jpeg:u/b1', '中身を書けていません');
  assert(filesForBatch(B, dir).length === 1, '依頼の束を引けません');

  // 残りを取る
  const rest = await pullImages({ request, download, dir, now: PULL_NOW });
  assert(rest.length === 1 && rest[0].files.length === 2, '残りの束を取り込めていません');
  assert(rest[0].files[0].includes(path.join('2026-11-15', '120405-aaaaaaaa-01.jpg')), 'JST の時刻でファイル名を付けていません');
  assert((await pullImages({ request, download, dir, now: PULL_NOW })).length === 0, '取り込み済みの束をまた取っています');
  const recent = recentBatches(5, dir);
  assert(recent.length === 2 && recent[0].batchId === B, '直近の束を新しい順に返していません');
  assert(readIndex(dir).batches[B].taskId === 't-1', '束と依頼の対応を記録していません');

  // 30日を過ぎたフォルダは消す
  const now = Date.parse('2026-12-20T00:00:00Z');
  const removed = prune(dir, now);
  assert(removed.includes('2026-11-15') && !existsSync(path.join(dir, '2026-11-15')), '古いフォルダを消していません');
  assert(!readIndex(dir).batches[A], '消したフォルダの記録が残っています');
  assert(existsSync(path.join(dir, '2026-11-16')) || removed.includes('2026-11-16'), '');
  assert(jstParts('2026-11-15T15:00:00.000Z').day === '2026-11-16', 'JST の日付がずれています');
  mkdirSync(path.join(dir, 'メモ'), { recursive: true });
  writeFileSync(path.join(dir, 'メモ', 'x'), '');
  prune(dir, now);
  assert(existsSync(path.join(dir, 'メモ', 'x')), '日付でないフォルダまで消しています');
  console.log('phone images: OK');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
