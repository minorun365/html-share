#!/usr/bin/env node
// v2 のページに埋め込んだ既定スタイルシート（page-style/brief.css）を最新版へ差し替える。
// 本文とページ固有の規則には触らない。既定では書き込まず、差し替える件数だけを出す（--write で上書き）。
// 古い版は page-style/history/ に置き、ページ内の完全一致で探す。v2.1 以降は先頭と「ここまで」の印で囲った範囲を差し替える。
import { existsSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { briefCss, ensureBriefDefs } from './new-brief.mjs';
import { pageText } from './convert-to-v2.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const historyDir = path.join(here, '..', 'page-style', 'history');
const START = '/* ══ 共有くんのページの既定スタイルシート v2';
const END = '/* ══ 共有くんのページの既定スタイルシート v2 ここまで ══ */';

export function oldVersions() {
  if (!existsSync(historyDir)) return [];
  return readdirSync(historyDir).filter((f) => f.endsWith('.css')).sort()
    .map((f) => readFileSync(path.join(historyDir, f), 'utf8'));
}

export function refreshHtml(html, current = briefCss(), olds = oldVersions()) {
  if (!/<html\b[^>]*\bdata-brief\s*=/i.test(html)) return { status: 'v1' };
  if (html.includes(current)) {
    const withDefs = ensureBriefDefs(html);
    return withDefs === html ? { status: 'current' } : { status: 'refreshed', html: withDefs };
  }
  let out = null;
  for (const old of olds) {
    if (html.includes(old)) { out = html.replace(old, () => current); break; }
  }
  if (out === null) {
    const s = html.indexOf(START), e = html.indexOf(END, s);
    if (s < 0 || e < 0) return { status: 'unknown' };
    out = html.slice(0, s) + current + html.slice(e + END.length).replace(/^\n/, '');
  }
  out = ensureBriefDefs(out);
  if (pageText(out) !== pageText(html)) throw new Error('本文の文字列が変わるため中止しました');
  return { status: 'refreshed', html: out };
}

function main(args) {
  const write = args.includes('--write');
  const files = args.filter((a) => a !== '--write');
  if (!files.length) {
    console.error('使い方: node scripts/refresh-brief-css.mjs <HTML>... [--write]');
    process.exitCode = 2;
    return;
  }
  const current = briefCss(), olds = oldVersions();
  const count = {};
  for (const file of files) {
    try {
      const html = readFileSync(file, 'utf8');
      const r = refreshHtml(html, current, olds);
      count[r.status] = (count[r.status] ?? 0) + 1;
      if (r.status === 'unknown') console.error(`版が分からない: ${file}`);
      if (r.status === 'refreshed' && write) {
        // 見た目だけの差し替えなので、共有くんの一覧の更新日（mtime）を動かさない
        const st = statSync(file);
        writeFileSync(file, r.html);
        utimesSync(file, st.atime, st.mtime);
      }
    } catch (error) {
      count.error = (count.error ?? 0) + 1;
      console.error(`エラー ${file}: ${error.message}`);
      process.exitCode = 1;
    }
  }
  console.log(`${write ? '差し替えた' : '差し替え対象（未書き込み）'}: ${count.refreshed ?? 0}／最新済み ${count.current ?? 0}／v1 ${count.v1 ?? 0}／版不明 ${count.unknown ?? 0}／エラー ${count.error ?? 0}`);
  if (count.unknown) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
