#!/usr/bin/env node
// 一時置き場（旧メモ）で「残す」を押した物を共有くんから取ってきて、リポジトリへ Markdown として置く。
// 「残す」を押していない物は7日で消える運ぶための物なので、取り込まない。
//
//   node scripts/engine.mjs memo-pull.mjs            … 取り込む（インスタンスのフォルダから）
//   node scripts/engine.mjs memo-pull.mjs --dry-run  … 何が変わるかだけ出す
//
// 置き場は instance.json の memoDir（インスタンス基準）。1メモ1ファイルで、
// <memoDir>/YYYY/MM/YYYY-MM-DD_HHMM_<IDの乱数部>.md（日時は JST の作成日時）。
// 画像は同じ場所に <ファイル名>_01.jpg … で置き、Markdown の末尾から参照する。
// 書き直された物は同じファイルを上書きし、消された物はファイル（と画像）を消す。
// commit はしない。呼び出し側が git-ship で memoDir を commit する（並行セッションの変更を巻き込まないため）。
//
// 認証はインボックスと同じ Mac の端末トークン（instance.json の reviewCredentials）。
// 未登録なら、共有くんのインボックスで「Macを登録」→ review-inbox.mjs pair <コード>。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { INSTANCE_DIR, instanceConfig, resolveConfigPath, reviewCredentialsFile } from './instance.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';

const API_BASE = (process.env.MY_BRIEFS_REVIEW_API ?? `${SHARE_ORIGIN}/api`).replace(/\/$/, '');
const DRY_RUN = process.argv.includes('--dry-run');
const MEMO_ID = /^([0-9]{8}T[0-9]{6}Z)-([a-z0-9]{4,12})$/;

function deviceToken() {
  const file = reviewCredentialsFile();
  if (!existsSync(file)) {
    throw new Error(`Macが未登録です（${file}）。共有くんのインボックスで「Macを登録」を押し、review-inbox.mjs pair <コード> を打ってください。`);
  }
  const token = JSON.parse(readFileSync(file, 'utf8')).deviceToken;
  if (typeof token !== 'string') throw new Error(`端末トークンが読めません: ${file}`);
  return token;
}

async function request(pathname, { method = 'GET', body } = {}) {
  const serialized = body ? JSON.stringify(body) : undefined;
  const response = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: {
      'x-review-device-token': deviceToken(),
      ...(serialized ? {
        'content-type': 'application/json',
        'x-amz-content-sha256': createHash('sha256').update(serialized).digest('hex'),
      } : {}),
    },
    body: serialized,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `共有くんとの通信に失敗しました（${response.status}）`);
  return payload;
}

/** JST の作成日時とIDから、メモのファイルの場所を決める（同じメモはいつも同じ場所） */
export function memoFile(memoDir, item) {
  const match = String(item.id).match(MEMO_ID);
  if (!match) throw new Error(`メモのIDが不正です: ${item.id}`);
  const jst = new Date(new Date(item.createdAt).getTime() + 9 * 3600_000).toISOString();
  const [date, time] = [jst.slice(0, 10), jst.slice(11, 16).replace(':', '')];
  return path.join(memoDir, date.slice(0, 4), date.slice(5, 7), `${date}_${time}_${match[2]}.md`);
}

const toJst = (iso) => new Date(new Date(iso).getTime() + 9 * 3600_000).toISOString().replace(/\.\d{3}Z$/, '+09:00');

/** 画像のファイル名。Markdown と同じ場所に <Markdownの名前>_01.jpg の形で置く */
export function imageFile(file, index) {
  return file.replace(/\.md$/, `_${String(index + 1).padStart(2, '0')}.jpg`);
}

/** 先頭に id と日時だけを持つ Markdown。本文は書いたまま（見出しや整形を足さない）。画像は末尾から参照する */
export function memoMarkdown(item, imageNames = []) {
  const lines = [
    '---',
    `id: ${item.id}`,
    `created: ${toJst(item.createdAt)}`,
    `updated: ${toJst(item.updatedAt)}`,
    '---',
    '',
  ];
  const text = String(item.text ?? '').replace(/\s+$/, '');
  if (text) lines.push(text, '');
  for (const name of imageNames) lines.push(`![](./${name})`, '');
  return lines.join('\n');
}

/** Markdown と同じ名前で始まる画像を消す（書き直しで枚数が減ったとき・消されたとき） */
function removeImages(file) {
  const dir = path.dirname(file);
  if (!existsSync(dir)) return [];
  const stem = path.basename(file, '.md');
  const removed = [];
  for (const name of readdirSync(dir)) {
    if (name.startsWith(`${stem}_`) && name.endsWith('.jpg')) {
      if (!DRY_RUN) rmSync(path.join(dir, name));
      removed.push(path.join(dir, name));
    }
  }
  return removed;
}

async function main() {
  const configured = instanceConfig().memoDir;
  if (!configured) throw new Error('instance.json に memoDir がありません（メモの取り込み先）');
  const memoDir = resolveConfigPath(configured, INSTANCE_DIR);
  const { items = [] } = await request('/memos');
  const written = [];
  const removed = [];
  for (const listed of items) {
    if (listed.importedAt && listed.importedAt === listed.updatedAt) continue;
    const file = memoFile(memoDir, listed);
    const rel = path.relative(INSTANCE_DIR, file);
    if (listed.deletedAt) {
      // 取り込んだことのある物だけ、手元のファイルも消す
      if (!listed.importedAt) continue;
      if (existsSync(file)) {
        if (!DRY_RUN) rmSync(file);
        removed.push(rel);
      }
      removed.push(...removeImages(file).map((f) => path.relative(INSTANCE_DIR, f)));
    } else {
      if (!listed.keep) continue;
      // 一覧は長い物の先頭だけを持つので、取り込むときは1件ずつ全文で読み直す
      const { item } = listed.truncated || listed.images?.length
        ? await request(`/memos/${encodeURIComponent(listed.id)}`)
        : { item: listed };
      const names = (item.images ?? []).map((_, index) => path.basename(imageFile(file, index)));
      if (!DRY_RUN) {
        mkdirSync(path.dirname(file), { recursive: true });
        removeImages(file);
        for (const [index, image] of (item.images ?? []).entries()) {
          const response = await fetch(image.url, { signal: AbortSignal.timeout(30_000) });
          if (!response.ok) throw new Error(`画像を取れませんでした（${response.status}）: ${item.id}`);
          writeFileSync(imageFile(file, index), Buffer.from(await response.arrayBuffer()));
        }
        writeFileSync(file, memoMarkdown(item, names));
      }
      written.push(rel, ...names.map((name) => path.join(path.dirname(rel), name)));
    }
    const item = listed;
    if (!DRY_RUN) await request(`/memos/${encodeURIComponent(item.id)}/imported`, { method: 'POST', body: { updatedAt: item.updatedAt } });
  }
  process.stdout.write(`${JSON.stringify({ memoDir, dryRun: DRY_RUN, written, removed }, null, 2)}\n`);
}

// engine.mjs は同じプロセスで読み込むので、import.meta.url で直接起動かを見分けられない。常に走らせる
main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
