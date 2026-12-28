#!/usr/bin/env node
// テーマのキー（内部名）を変える。見出し・期限・並び順・ページ・スター・押しピンは新しいキーへ引き継ぐ。ページの URL は変わらない。
//
//   node scripts/engine.mjs stream-rename.mjs <今のキー> <新しいキー> [--label 見出し] [--chip 短い名前] [--dry-run]
//
// 新しいキーの定義を書いてから、ページの移動と古いキーの削除を stream-merge.mjs に任せる。
// 途中で止まっても古いキーは残るので、もう一度同じコマンドを打てば続きから終わる。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { INSTANCE_DIR } from './instance.mjs';
import { streamKey } from './index-store.mjs';
import { openStore } from './page-put.mjs';
import { streamKeyError } from './stream-guard.mjs';
import { streamPatch } from './stream-set.mjs';
import { LESSONS_FILE, loadLessons } from './tidy-learn.mjs';

/** 台帳の streams: にある定義の行のキーだけを書き換える */
export function renameInLedger(text, from, to) {
  let inStreams = false;
  return text.split('\n').map((line) => {
    if (/^streams:\s*$/.test(line)) inStreams = true;
    else if (/^\S/.test(line)) inStreams = false;
    return inStreams && line.startsWith(`  ${from}:`) ? `  ${to}:${line.slice(from.length + 3)}` : line;
  }).join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [from, to, ...rest] = process.argv.slice(2);
  if (!from || !to || from.startsWith('--') || to.startsWith('--') || from === to) {
    console.error('使い方: stream-rename.mjs <今のキー> <新しいキー> [--label 見出し] [--chip 短い名前] [--dry-run]');
    process.exit(2);
  }
  const badKey = streamKeyError(to);
  if (badKey) throw new Error(badKey);
  const store = await openStore();
  const items = await store.scan();
  const streamOf = (key) => items.find((item) => item.kind === 'stream' && item.key === key);
  const old = streamOf(from);
  if (!old) throw new Error(`テーマ ${from} がありません`);
  const taken = streamOf(to);
  // 前回が途中で止まったときの続きだけは、新しいキーが既にあっても通す
  if (taken && taken.renamedFrom !== from) throw new Error(`キー ${to} は別のテーマで使われています。まとめるなら stream:merge を使ってください`);
  const base = typeof old.def === 'object' ? old.def : { label: String(old.def) };
  const item = { ...old, pk: streamKey(to), key: to, def: { ...base, ...streamPatch(rest) }, renamedFrom: from };
  const pages = items.filter((i) => i.kind === 'page' && !i.removed && i.stream === from).length;
  if (rest.includes('--dry-run')) {
    console.log(`(dry-run) ${from} → ${to}  ${pages} ページ  見出し「${item.def.label}」`);
    process.exit(0);
  }
  await store.put(item);
  const ledger = path.join(INSTANCE_DIR, 'pages.yaml');
  if (existsSync(ledger)) {
    const before = readFileSync(ledger, 'utf8');
    const after = renameInLedger(before, from, to);
    if (after !== before) writeFileSync(ledger, after);
  }
  // スターは消えずに新しいキーへ移るので、--starred-ok を渡してよい
  const merge = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stream-merge.mjs');
  const result = spawnSync(process.execPath, [merge, to, from, '--starred-ok'], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
  // 原稿や生成スクリプトに古いキーが書いてあっても載せられるよう、行き先をその場で残す（夜の整頓を待つと、それまで載せ直しが止まる）
  const lessons = loadLessons();
  const date = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  lessons.merged = { ...lessons.merged, [from]: { to, date } };
  const file = LESSONS_FILE();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, `${JSON.stringify(lessons, null, 1)}\n`);
  renameSync(`${file}.tmp`, file);
  console.log(`🏷  キーを変えました: ${from} → ${to}`);
}
