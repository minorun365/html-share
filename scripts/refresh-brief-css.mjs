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

/**
 * ページ固有の規則で太字を1行の見出しにしている所（.step b{display:block} など）に、本文用のマーカーを引かせない。
 * マーカーの無い古い版から差し替えると、見出しの横幅いっぱいに色の帯が付くため
 */
export function plainBlockBoldCss(css) {
  return css.replace(/([^{}]*\b(?:b|strong)\s*)\{([^{}]*)\}/g, (rule, selector, body) => (
    /display\s*:\s*(?:block|flex|grid)/.test(body) && !/background/.test(body)
      ? `${selector}{${body.replace(/;?\s*$/, '')};background:none!important}` : rule));
}

/**
 * 太字のマーカーが入る前の版で書いたページへ足す規則。当時のページは太字を多く使っていて、
 * マーカーを引くと全部の太字に色が付くので、太字だけは書いたときの見た目にする
 */
export const NO_MARKER = ':root[data-brief] .wrap b,:root[data-brief] .wrap strong{background:none!important;padding:0}';
export const hasMarker = (css) => css.includes('マーカーで強調');

export function plainBlockBold(html) {
  const e = html.indexOf(END);
  const close = e < 0 ? -1 : html.indexOf('</style>', e);
  if (close < 0) return html;
  return html.slice(0, e + END.length) + plainBlockBoldCss(html.slice(e + END.length, close)) + html.slice(close);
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
  out = plainBlockBold(ensureBriefDefs(out));
  if (pageText(out) !== pageText(html)) throw new Error('本文の文字列が変わるため中止しました');
  return { status: 'refreshed', html: out };
}

/** 1ファイルを最新版へ差し替える。見た目だけの差し替えなので、共有くんの一覧の更新日（mtime）を動かさない */
export function refreshFile(file, { write = true, current, olds } = {}) {
  const r = refreshHtml(readFileSync(file, 'utf8'), current, olds);
  if (r.status === 'refreshed' && write) {
    const st = statSync(file);
    writeFileSync(file, r.html);
    utimesSync(file, st.atime, st.mtime);
  }
  return r.status;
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
      const status = refreshFile(file, { write, current, olds });
      count[status] = (count[status] ?? 0) + 1;
      if (status === 'unknown') console.error(`版が分からない: ${file}`);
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
