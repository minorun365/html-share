#!/usr/bin/env node
// テーマの定義（見出し・チップ・出し先・期限）を索引へ書く。台帳 pages.yaml の streams: の代わり。
//
//   node scripts/engine.mjs stream-set.mjs <キー> [--label 見出し] [--chip 短い名前] [--account work|me|both]
//        [--due YYYY-MM-DD=何の日]... [--no-dues] [--same-subject] [--dry-run]
//   node scripts/engine.mjs stream-set.mjs --list
//
// キーは、読めば何のテーマか分かる名前にする（総称だけのキーは止める）。テーマの対象が変わるときは stream-rename.mjs でキーごと変える。
// 渡した項目だけを書き換える。--due は何回でも書ける（その回に渡した分で期限を置き換える）。
// 期限の無いテーマは --no-dues（「期限なしと確認済み」の印。書かないと publish のたびに期限を聞かれる）。
import path from 'node:path';
import { chipWidth, CHIP_MAX_WIDTH } from './manifest-build.mjs';
import { streamKey } from './index-store.mjs';
import { openStore } from './page-put.mjs';
import { duplicateLabelError, streamKeyError, subjectChanged } from './stream-guard.mjs';

/** 引数から、テーマの定義へ重ねる差分を作る */
export function streamPatch(argv) {
  const patch = {};
  const dues = {};
  let noDues = false;
  for (let i = 0; i < argv.length; i += 1) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--no-dues') noDues = true;
    else if (flag === '--label' || flag === '--chip' || flag === '--account') { patch[flag.slice(2)] = value; i += 1; }
    else if (flag === '--due') {
      const m = String(value ?? '').match(/^(\d{4}-\d{2}-\d{2})(?:=(.*))?$/);
      if (!m) throw new Error(`--due は YYYY-MM-DD=何の日 の形で書いてください: ${value}`);
      dues[m[1]] = m[2] || null;
      i += 1;
    } else if (flag.startsWith('--') && !['--dry-run', '--new-case', '--same-subject'].includes(flag)) throw new Error(`知らないオプションです: ${flag}`);
  }
  if (patch.account && !['work', 'me', 'both'].includes(patch.account)) throw new Error('--account は work・me・both のどれか');
  if (patch.chip && chipWidth(patch.chip) > CHIP_MAX_WIDTH) throw new Error(`--chip は全角${CHIP_MAX_WIDTH}字までです`);
  if (noDues && Object.keys(dues).length > 0) throw new Error('--no-dues と --due は一緒に書けません');
  if (noDues) patch.dues = {};
  else if (Object.keys(dues).length > 0) patch.dues = dues;
  return patch;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const argv = process.argv.slice(2);
  const store = await openStore();
  const streams = (await store.scan()).filter((item) => item.kind === 'stream');
  if (argv[0] === '--list') {
    for (const item of streams.sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) console.log(`${item.key}\t${JSON.stringify(item.def)}`);
    process.exit(0);
  }
  const key = argv[0];
  if (!key || key.startsWith('--')) {
    console.error('使い方: stream-set.mjs <キー> [--label 見出し] [--chip 短い名前] [--account work|me|both] [--due 日付=何の日]... [--no-dues]');
    process.exit(2);
  }
  const existing = streams.find((item) => item.key === key);
  const before = existing && typeof existing.def === 'object' ? existing.def : (existing ? { label: String(existing.def) } : {});
  const def = { ...before, ...streamPatch(argv.slice(1)) };
  if (!def.label || !def.chip) throw new Error('新しいテーマには --label と --chip が要ります');
  if (existing && !argv.includes('--same-subject') && subjectChanged(before.label, def.label)) {
    throw new Error(`見出しが「${before.label}」から「${def.label}」へ、別の対象に変わっています。キー ${key} が中身とずれるので、\n`
      + `  npm run stream:rename -- ${key} <新しいキー> --label 見出し --chip 短い名前 でキーごと変えてください。\n`
      + '  対象は同じで言い方だけを変えるときは --same-subject を付けると通ります');
  }
  if (!existing) {
    const badKey = streamKeyError(key);
    if (badKey) throw new Error(badKey);
    const all = await store.scan();
    const pages = all.filter((item) => item.kind === 'page' && !item.removed);
    const defs = Object.fromEntries(streams.map((item) => [item.key, item.def]));
    const dup = duplicateLabelError({ key, label: def.label, streams: defs, pages, newCase: argv.includes('--new-case') });
    if (dup) throw new Error(dup);
  }
  const item = { pk: streamKey(key), kind: 'stream', key, order: existing?.order ?? Math.max(-1, ...streams.map((s) => s.order ?? 0)) + 1, def };
  if (argv.includes('--dry-run')) console.log(JSON.stringify(item, null, 2));
  else { await store.put(item); console.log(`🏷  テーマ ${key} を書きました: ${JSON.stringify(def)}`); }
}
