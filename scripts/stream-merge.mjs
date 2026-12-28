#!/usr/bin/env node
// 同じ案件なのに分かれてしまったテーマを1つへまとめる。
//
//   node scripts/engine.mjs stream-merge.mjs <残すキー> <まとめるキー>... [--page <slug>]... [--dry-run] [--starred-ok]
//
// まとめるキーのページを残すキーへ移し（--page で個別のページも移せる）、まとめるキーのテーマ定義を消す。
// 台帳 pages.yaml があれば、そのページの stream: 行とテーマ定義の行も同じように直す（台帳から載せ直しても元へ戻らないように）。
// 本人のスターが付いたテーマは、いま追っている件の印なので、消す側に入れると止まる（残す側にするか、本人に確かめて --starred-ok）。
// スターと押しピンは、最後に行き先のテーマへ付け替える（star-follow.mjs）。
// 見出し・期限は残すキーの側を stream:set で直す。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { INSTANCE_DIR } from './instance.mjs';
import { pageKey, streamKey } from './index-store.mjs';
import { openStore, writeLocalViews } from './page-put.mjs';
import { followStars, openPreferences, snapshotOf, starredAmong } from './star-follow.mjs';

/**
 * 台帳の本文で、移すページの stream: 行を書き換え、消すテーマの定義行を落とす。
 * current は索引でのページごとのテーマ（パス → キー）。台帳の写しが古く、索引ではもう別のテーマにあるページは、
 * まとめ先へ巻き込まずに索引のテーマへ直す。
 */
export function rewriteLedger(text, { to, from, sources, current = new Map() }) {
  const fromSet = new Set(from);
  const lines = text.split('\n');
  const out = [];
  let inStreams = false;
  let currentPath = null;
  let dropping = false; // 消すテーマの定義が複数行のとき、字下げの続きの行も落とす
  for (const line of lines) {
    if (/^streams:\s*$/.test(line)) inStreams = true;
    else if (/^\S/.test(line)) inStreams = false;
    if (inStreams) {
      const m = line.match(/^ {2}([^\s:#][^:]*):/);
      if (m) dropping = fromSet.has(m[1].trim());
      else if (dropping && !/^ {3,}\S/.test(line)) dropping = false;
      if (dropping) continue;
    }
    const p = line.match(/^\s*-\s+path:\s*(.+?)\s*$/);
    if (p) currentPath = p[1];
    const s = line.match(/^(\s+stream:\s*)(\S+)\s*$/);
    if (s && !inStreams && (fromSet.has(s[2]) || sources.has(currentPath))) {
      out.push(`${s[1]}${sources.has(currentPath) ? to : current.get(currentPath) ?? to}`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const slugs = [];
  const keys = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--page') { slugs.push(argv[i + 1]); i += 1; } else if (!['--dry-run', '--starred-ok'].includes(argv[i])) keys.push(argv[i]);
  }
  const [to, ...from] = keys;
  if (!to || (from.length === 0 && slugs.length === 0)) {
    console.error('使い方: stream-merge.mjs <残すキー> <まとめるキー>... [--page <slug>]... [--dry-run]');
    process.exit(2);
  }
  const store = await openStore();
  const items = await store.scan();
  if (!items.some((item) => item.kind === 'stream' && item.key === to)) throw new Error(`残すキー ${to} のテーマ定義がありません（先に stream:set で作ってください）`);
  const moving = items.filter((item) => item.kind === 'page' && !item.removed && item.stream !== to
    && (from.includes(item.stream) || slugs.includes(item.slug)));
  const missing = slugs.filter((slug) => !items.some((item) => item.pk === pageKey(slug)));
  if (missing.length > 0) throw new Error(`索引に無いページ: ${missing.join(', ')}`);
  const preferences = await openPreferences();
  const starred = starredAmong(from, await preferences.read());
  if (starred.length > 0 && !argv.includes('--starred-ok')) {
    throw new Error(`スターの付いたテーマを消そうとしています: ${starred.join('・')}\n`
      + `  残すキーをスターの付いた側にするか、本人に確かめてから --starred-ok を付けてください（スターは ${to} へ移ります）`);
  }
  for (const page of moving) console.log(`  ${page.stream} → ${to}  ${page.title}`);
  const dropDefs = from.filter((key) => items.some((item) => item.pk === streamKey(key)));
  if (dryRun) { console.log(`(dry-run) ${moving.length} ページを移し、テーマ ${dropDefs.join('・') || 'なし'} を消します`); process.exit(0); }

  const written = moving.map((page) => ({ ...page, stream: to }));
  for (const item of written) await store.put(item);
  for (const key of dropDefs) await store.remove(streamKey(key));
  const ledger = path.join(INSTANCE_DIR, 'pages.yaml');
  if (existsSync(ledger)) {
    const before = readFileSync(ledger, 'utf8');
    const after = rewriteLedger(before, { to, from, sources: new Set(moving.map((p) => p.source)),
      current: new Map(items.filter((i) => i.kind === 'page' && !i.removed && i.stream && !from.includes(i.stream)).map((i) => [i.source, i.stream])) });
    if (after !== before) writeFileSync(ledger, after);
  }
  const keep = items.filter((item) => !written.some((w) => w.pk === item.pk) && !dropDefs.some((k) => item.pk === streamKey(k)));
  await writeLocalViews(store, [...keep, ...written]);
  console.log(`✅ ${moving.length} ページをテーマ ${to} へまとめました`);
  if (dropDefs.length > 0) console.log(`🔖 消したキー: ${dropDefs.join('・')}`);
  await followStars({ items: [...keep, ...written], snapshot: snapshotOf(items), preferences });
}
