#!/usr/bin/env node
// エンジンを、公開リポジトリへ置ける形で別のフォルダへ書き出す。書き出す前に、外へ出してはいけない語が残っていないかを検査する。
//
//   node scripts/export-public.mjs --check            … 検査だけ（残っている語と場所を出す。1件でもあれば終了コード 1）
//   node scripts/export-public.mjs <書き出し先>        … 検査が通ったときだけ、git が管理しているファイルを書き出す
//   node scripts/export-public.mjs <書き出し先> --force … 検査に残りがあっても書き出す（書き出した先で掃除するとき）
//
// 書き出すのは git が管理しているファイルのうち、EXCLUDE に当たらないもの。履歴は持っていかない
// （公開リポジトリは、掃除を終えた時点の1コミットから始める）。
// 止める語は public-gate.json（{ "words": [...], "patterns": [...], "replace": [...] }）。社名・社内の呼び名・個人のドメインなど。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ENGINE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** 書き出さない場所。docs/ は作業の記録（提案ページ・経緯）で、使う人には要らない。
 *  止める語の一覧（public-gate.json）は書き出す側の作業にしか使わないので出さない（このファイルはテストが読むので出す）。
 *  会社のテンプレート由来のテーマは、エンジンに置かずインスタンスの themesDir から足す */
// page-style/history/ は手元のページに埋め込んだ古い版との照合用。公開版を新しく使う人のページには無いので出さない
// public-files/ は公開版だけに置くファイル（README・LICENSE など）。中身を書き出し先の直下へ置き、エンジンの同名のファイルより優先する
export const EXCLUDE = [/^docs\//, /^public-gate\.json$/, /^page-style\/history\//, /^public-files\//];
const OVERLAY = 'public-files/';
const TEXT = /\.(mjs|cjs|js|ts|json|md|sh|py|css|html|yaml|yml|txt|webmanifest)$/i;

/** 公開版だけの言い方へ置き換える（gate.replace の { files, from, to }）。使った規則は used へ足す */
export function applyReplacements(file, text, gate, used = new Set()) {
  for (const rule of gate.replace ?? []) {
    if (!rule.files.includes(file) || !text.includes(rule.from)) continue;
    used.add(`${file}\0${rule.from}`);
    text = text.replaceAll(rule.from, () => rule.to);
  }
  return text;
}

/** 本文から、止める語に当たる行を集める */
export function findLeaks(text, gate) {
  const hits = [];
  const patterns = [...(gate.words ?? []).map((w) => ({ label: w, test: (line) => line.includes(w) })),
    ...(gate.patterns ?? []).map((p) => ({ label: p, test: (line) => new RegExp(p).test(line) }))];
  text.split('\n').forEach((line, i) => {
    for (const p of patterns) if (p.test(line)) hits.push({ label: p.label, line: i + 1, text: line.trim().slice(0, 120) });
  });
  return hits;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const force = args.includes('--force');
  const checkOnly = args.includes('--check');
  const dest = args.find((a) => !a.startsWith('--'));
  if (!checkOnly && !dest) {
    console.error('使い方: export-public.mjs --check ｜ export-public.mjs <書き出し先> [--force]');
    process.exit(2);
  }
  const gate = JSON.parse(readFileSync(path.join(ENGINE, 'public-gate.json'), 'utf8'));
  const tracked = execFileSync('git', ['-C', ENGINE, 'ls-files', '-z', '.'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  // 書き出す物：{ src: エンジン内のパス, out: 書き出し先でのパス }。公開版だけのファイルが同じ out を持てば、そちらを採る
  const overlay = tracked.filter((file) => file.startsWith(OVERLAY)).map((src) => ({ src, out: src.slice(OVERLAY.length) }));
  const overlaid = new Set(overlay.map((f) => f.out));
  const entries = [...tracked.filter((file) => !EXCLUDE.some((re) => re.test(file)) && !overlaid.has(file)).map((src) => ({ src, out: src })), ...overlay]
    .sort((a, b) => a.out.localeCompare(b.out));
  const files = entries.map((e) => e.out);
  const isText = (file) => TEXT.test(file) || /(^|\/)(LICENSE|NOTICE)$/.test(file);
  const used = new Set();
  const bodies = new Map(entries.filter((e) => isText(e.out)).map(({ src, out }) =>
    [out, applyReplacements(out, readFileSync(path.join(ENGINE, src), 'utf8'), gate, used)]));
  const unused = (gate.replace ?? []).flatMap((r) => r.files.filter((f) => !used.has(`${f}\0${r.from}`)).map((f) => `${f}: ${r.from.slice(0, 80)}`));
  if (unused.length > 0) {
    console.error(`❌ 置き換える文が見つかりません（原本が変わったので public-gate.json の replace を直してください）\n   ${unused.join('\n   ')}`);
    process.exit(1);
  }
  const byLabel = new Map();
  let total = 0;
  for (const [file, body] of bodies) {
    for (const hit of findLeaks(body, gate)) {
      if (!byLabel.has(hit.label)) byLabel.set(hit.label, []);
      byLabel.get(hit.label).push(`${file}:${hit.line}  ${hit.text}`);
      total += 1;
    }
  }
  for (const [label, list] of byLabel) {
    console.log(`■ ${label}：${list.length} か所`);
    for (const line of list.slice(0, checkOnly ? 200 : 5)) console.log(`   ${line}`);
  }
  console.log(total === 0 ? `✅ 止める語は残っていません（${files.length} ファイル）` : `⚠️  止める語が ${total} か所に残っています（${files.length} ファイル中）`);
  if (checkOnly) process.exit(total === 0 ? 0 : 1);
  if (total > 0 && !force) {
    console.error('❌ 書き出しませんでした。掃除してからもう一度打つか、書き出した先で掃除するなら --force を付けてください');
    process.exit(1);
  }
  if (existsSync(dest) && readdirSync(dest).some((name) => name !== '.git')) {
    console.error(`❌ 書き出し先が空ではありません: ${dest}`);
    process.exit(1);
  }
  for (const { src, out } of entries) {
    mkdirSync(path.dirname(path.join(dest, out)), { recursive: true });
    copyFileSync(path.join(ENGINE, src), path.join(dest, out)); // 実行権限を保つため、写してから本文を書き換える
    if (bodies.has(out)) writeFileSync(path.join(dest, out), bodies.get(out));
  }
  console.log(`📦 ${files.length} ファイルを書き出しました: ${dest}`);
}
