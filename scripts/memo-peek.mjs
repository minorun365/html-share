#!/usr/bin/env node
// 一時置き場（/memo/）に直近で置いた物を、「残す」の有無に関係なく Mac へ取ってきて一覧にする（phone-pull が使う）。
// 本人は「共有くんに貼った」「置いた」と言ってここへ画像や文を置く。memo-pull.mjs は「残す」を押した物を
// リポジトリへ commit する道具なので、リポジトリに残したくない物はそちらへ流さず、ここで読むだけにする。
//
//   node scripts/engine.mjs memo-peek.mjs            … 直近2日に置いた物
//   node scripts/engine.mjs memo-peek.mjs --full     … 本文を300字で切らずに全部出す
//   node scripts/engine.mjs memo-peek.mjs --days 7   … 直近7日（一時置き場は7日で消える）
//
// 画像は ~/Pictures/スマホから/一時置き場/<メモID>_<番号>.jpg（PHONE_IMAGES_DIR で差し替え可）。どのリポジトリにも
// 入らない。一時置き場の物は消さない（7日で消える）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { reviewCredentialsFile } from './instance.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';

const API_BASE = (process.env.MY_BRIEFS_REVIEW_API ?? `${SHARE_ORIGIN}/api`).replace(/\/$/, '');
const daysArg = process.argv.indexOf('--days');
const DAYS = daysArg > 0 ? Number(process.argv[daysArg + 1]) : 2;
// 本文は既定で300字まで。文字起こしのような長い文は --full で読む（textLength が300を超えていたら切れている）
const FULL = process.argv.includes('--full');
const OUT = path.join(process.env.PHONE_IMAGES_DIR ?? path.join(homedir(), 'Pictures', 'スマホから'), '一時置き場');

const credentials = reviewCredentialsFile();
if (!existsSync(credentials)) {
  console.log(JSON.stringify({ ok: false, error: `Macが未登録です（${credentials}）` }));
  process.exit(0);
}
const token = JSON.parse(readFileSync(credentials, 'utf8')).deviceToken;

async function request(pathname) {
  const response = await fetch(`${API_BASE}${pathname}`, {
    headers: { 'x-review-device-token': token },
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error ?? `共有くんとの通信に失敗しました（${response.status}）`);
  return payload;
}

const since = new Date(Date.now() - DAYS * 86_400_000).toISOString();
const { items = [] } = await request('/memos');
const result = [];
for (const listed of items.filter((i) => !i.deletedAt && i.createdAt >= since)) {
  const { item } = listed.truncated || listed.images?.length
    ? await request(`/memos/${encodeURIComponent(listed.id)}`)
    : { item: listed };
  const files = [];
  for (const [index, image] of (item.images ?? []).entries()) {
    const file = path.join(OUT, `${item.id}_${String(index + 1).padStart(2, '0')}.jpg`);
    if (!existsSync(file)) {
      const response = await fetch(image.url, { signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`画像を取れませんでした（${response.status}）: ${item.id}`);
      mkdirSync(OUT, { recursive: true, mode: 0o700 });
      writeFileSync(file, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    }
    files.push(file);
  }
  const text = String(item.text ?? '');
  result.push({ id: item.id, createdAt: item.createdAt, keep: Boolean(item.keep), text: FULL ? text : text.slice(0, 300), textLength: text.length, files });
}
result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
console.log(JSON.stringify({ ok: true, items: result }));
