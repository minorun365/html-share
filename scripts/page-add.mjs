#!/usr/bin/env node
// pages.yaml へページを1件足す（旧 html-share の `page add` に当たる入口）。
//
//   node scripts/page-add.mjs <HTMLのパス> [--title 題] [--stream テーマ] [--slug スラッグ]
//                                         [--share public|true] [--until YYYY-MM-DD] [--keep YYYY-MM-DD]
//                                         [--dry-run]
//
// パスは絶対パスか、呼び出した場所（npm run なら INIT_CWD）からの相対パス。台帳には repoBase からの相対パスで書く。
// 台帳のコメントと並びを崩さないよう、pages: が最後のキーなら末尾へ行を足すだけにする。
// 同じパスが既にあれば何もしない（終了コード 0）。
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMap, isSeq, parse, parseDocument } from 'yaml';
import { contentRoots, instanceConfig, instancePath, repoBase } from './instance.mjs';
import { hubStreamError } from './hub-streams.mjs';

const OPTIONS = ['title', 'stream', 'slug', 'share', 'until', 'keep'];

export function parseArgs(argv) {
  const out = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--hub') out.hub = true;
    else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (!OPTIONS.includes(key)) throw new Error(`知らないオプションです: ${arg}`);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} に値がありません`);
      out[key] = value;
      i += 1;
    } else if (!out.file) out.file = arg;
    else throw new Error(`パスは1つだけ渡してください: ${arg}`);
  }
  if (!out.file) throw new Error('使い方: node scripts/page-add.mjs <HTMLのパス> [--title 題] [--stream テーマ] [--slug スラッグ] [--share public|true] [--until 日付] [--keep 日付]');
  if (out.share && !['public', 'true'].includes(out.share)) throw new Error('--share は public か true');
  for (const key of ['until', 'keep']) {
    if (out[key] && !/^\d{4}-\d{2}-\d{2}$/.test(out[key])) throw new Error(`--${key} は YYYY-MM-DD で書いてください`);
  }
  if (out.share && !out.until && !out.keep) throw new Error('共有するページには --until（期限）か --keep（見直し日）が要ります');
  return out;
}

/** YAML の1行に置ける値へ（必要なときだけ引用符で囲む） */
function scalar(value) {
  return /^[\w./@-]+$/.test(value) && !/^(true|false|null|yes|no|on|off|~|\d[\d-]*)$/i.test(value)
    ? value
    : JSON.stringify(value);
}

/** 台帳へ書く1件ぶんの行（先頭のインデントは indent） */
export function entryLines(entry, indent = '  ') {
  const lines = [`${indent}- path: ${scalar(entry.path)}`];
  for (const key of OPTIONS) {
    if (entry[key] === undefined) continue;
    const value = key === 'share' && entry[key] === 'true' ? 'true' : scalar(entry[key]);
    lines.push(`${indent}  ${key}: ${value}`);
  }
  return lines;
}

/**
 * 台帳の文字列へ1件足した結果を返す。既にあれば null。
 * pages: が最後のトップレベルのキーなら末尾へ追記し、そうでなければ YAML の文書として足す。
 */
export function addToLedger(text, entry) {
  const doc = parseDocument(text);
  if (doc.errors.length) throw new Error(`pages.yaml を読めません: ${doc.errors[0].message}`);
  const data = doc.toJS() ?? {};
  const pages = Array.isArray(data.pages) ? data.pages : [];
  const exists = pages.some((page) => (typeof page === 'string' ? page : page?.path) === entry.path
    || (typeof page === 'object' && page?.movedFrom === entry.path));
  if (exists) return null;
  // 台帳に無いテーマ名を推測で付けると、無関係なページと同じ棚に混ざる。定義済みのテーマだけ受け付ける
  if (entry.stream && data.streams && typeof data.streams === 'object' && !(entry.stream in data.streams)) {
    throw new Error(`テーマ「${entry.stream}」は streams に定義されていません。既存のテーマ（${Object.keys(data.streams).join(', ')}）から選ぶか、streams に label と chip を決めて足してから付けてください`);
  }

  const root = doc.contents;
  const lastKey = isMap(root) && root.items.length ? String(root.items.at(-1).key?.value ?? root.items.at(-1).key) : null;
  const seq = isMap(root) ? root.get('pages', true) : null;
  let next;
  if (lastKey === 'pages' && isSeq(seq) && seq.items.length > 0 && !seq.flow) {
    const indent = text.match(/^( *)- path:/m)?.[1] ?? '  ';
    next = `${text.replace(/\s*$/, '')}\n${entryLines(entry, indent).join('\n')}\n`;
  } else {
    // 空の台帳（pages: [] など）や、pages: の後ろに別のキーがある台帳
    const node = doc.createNode(Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, k === 'share' && v === 'true' ? true : v])));
    if (isSeq(seq)) {
      seq.flow = false;
      seq.items.push(node);
    } else doc.set('pages', doc.createNode([node]));
    next = doc.toString({ lineWidth: 0 });
  }
  const check = parse(next);
  const last = check.pages.at(-1);
  if (check.pages.length !== pages.length + 1 || (typeof last === 'string' ? last : last.path) !== entry.path) {
    throw new Error('台帳への追記を確かめられませんでした（書き込みを中止しました）');
  }
  return next;
}

/** HTMLのパスを repoBase からの相対パスへ。範囲外・存在しないものは止める */
export function ledgerPath(file, base = repoBase(), roots = contentRoots()) {
  // npm run 経由ではカレントがインスタンスへ移るので、呼び出した場所（INIT_CWD）を基準にする
  const abs = path.resolve(process.env.INIT_CWD || process.cwd(), file);
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`ファイルが見つかりません: ${abs}`);
  if (!/\.html?$/i.test(abs)) throw new Error(`HTML ではありません: ${abs}`);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`${base} の外にあります: ${abs}`);
  if (roots) {
    const real = realpathSync(abs);
    if (!roots.some((root) => real === root || real.startsWith(root + path.sep))) {
      throw new Error(`実体が contentRoots の外にあります: ${real}`);
    }
  }
  return rel.split(path.sep).join('/');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = parseArgs(process.argv.slice(2));
    const hubError = hubStreamError(args.stream, args.hub);
    if (hubError) throw new Error(hubError);
    if (instanceConfig().pageIndex === 'live') {
      // 索引が正本のインスタンスでは台帳が無い。同じ引数で、1ページだけ載せるコマンドへ渡す
      const { putPage } = await import('./pages-entry.mjs');
      const abs = path.resolve(process.env.INIT_CWD || process.cwd(), args.file);
      putPage([abs, ...OPTIONS.filter((key) => args[key] !== undefined)
        .flatMap((key) => [`--${key}`, key === 'share' && args.share === 'true' ? 'internal' : args[key]]), ...(args.hub ? ['--hub'] : []), ...(args.dryRun ? ['--dry-run'] : [])]);
      process.exit(0);
    }
    const entry = { path: ledgerPath(args.file) };
    for (const key of OPTIONS) if (args[key] !== undefined) entry[key] = args[key];
    const ledger = instancePath('pages.yaml');
    const text = existsSync(ledger) ? readFileSync(ledger, 'utf8') : 'pages: []\n';
    const next = addToLedger(text, entry);
    if (next === null) {
      console.log(`ℹ️  既に台帳にあります: ${entry.path}`);
    } else if (args.dryRun) {
      console.log(entryLines(entry).join('\n'));
    } else {
      writeFileSync(ledger, next);
      console.log(`✅ 台帳へ足しました: ${entry.path}（npm run publish で配信）`);
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}
