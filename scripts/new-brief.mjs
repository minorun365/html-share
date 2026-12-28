#!/usr/bin/env node
// 新しいページの雛形を、既定スタイルシート v2（page-style/brief.css）を埋め込んだ形で書き出す。
//
//   npm run new:page -- <出力先.html> --title 題 [--theme glass|<足したテーマ>] [--force]
//
// テーマを省くと、このインスタンスの siteTheme を使う。
// 既にあるファイルは --force が無いと上書きしない。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { enginePath, pageThemeNames, siteTheme, themeFile } from './instance.mjs';

const STYLE_END = '/* ══ 共有くんのページの既定スタイルシート v2 ここまで ══ */';

/** 使えるページのテーマ。エンジンの glass と、インスタンスが themesDir/page/ に足したもの */
export function briefThemes() {
  return ['glass', ...pageThemeNames().filter((name) => name !== 'glass')];
}

/** ページへ埋め込む既定スタイルシート。インスタンスが足したテーマの節を「ここまで」の印の手前へ入れる */
export function briefCss() {
  const base = readFileSync(enginePath('page-style', 'brief.css'), 'utf8');
  const extra = pageThemeNames().map((name) => readFileSync(themeFile('page', name), 'utf8').trim()).filter(Boolean);
  const at = base.lastIndexOf(STYLE_END);
  if (extra.length === 0 || at < 0) return base;
  return `${base.slice(0, at)}${extra.join('\n')}\n${base.slice(at)}`;
}

/** 図の部品（.s-deep のグラデーションと .s-tile などの影）が参照する定義。<body> の直後に1つ置く */
export const BRIEF_DEFS = `<svg class="brief-defs" aria-hidden="true" focusable="false"><defs><linearGradient id="brief-deep" x1="0" y1="0" x2="1" y2="0"><stop offset="0" style="stop-color:var(--fig-deep-a)"/><stop offset=".5" style="stop-color:var(--fig-deep-b)"/><stop offset="1" style="stop-color:var(--fig-deep-c)"/></linearGradient><linearGradient id="brief-deep-diag" x1="0" y1="0" x2="1" y2="1"><stop offset="0" style="stop-color:var(--fig-deep-a)"/><stop offset=".5" style="stop-color:var(--fig-deep-b)"/><stop offset="1" style="stop-color:var(--fig-deep-c)"/></linearGradient><filter id="brief-sh" x="-10%" y="-25%" width="120%" height="160%"><feDropShadow dx="0" dy="4" stdDeviation="5" style="flood-color:var(--fig-shadow)" flood-opacity=".2"/></filter></defs></svg>`;

/** BRIEF_DEFS が無ければ <body> の直後へ足す（改行も入れないので、本文の文字列は1字も変わらない） */
export function ensureBriefDefs(html) {
  if (html.includes('id="brief-deep"')) return html;
  return html.replace(/<body\b[^>]*>/i, (m) => `${m}${BRIEF_DEFS}`);
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 雛形の HTML。本文は置き換える前提の見本（経緯・目次・節1つ・カード・表） */
export function briefSkeleton({ title, theme, stream = null, account = null }) {
  const themes = briefThemes();
  if (!themes.includes(theme)) throw new Error(`テーマは ${themes.join(' / ')} のどれか: ${theme}`);
  const t = esc(title);
  return `<!DOCTYPE html>
<html lang="ja" data-brief="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${t}</title>${stream ? `\n<meta name="brief-stream" content="${esc(stream)}">` : ''}${account ? `\n<meta name="brief-account" content="${esc(account)}">` : ''}
<style>
${briefCss().trim()}
</style>
</head>
<body>
${BRIEF_DEFS}
<div class="hero">
  <div class="hero-in">
    <span class="kicker">案件名 ／ ページの種類</span>
    <h1>${t}</h1>
    <p class="sub">一文の要約</p>
    <div class="meta">作成：YYYY-MM-DD（曜）</div>
  </div>
</div>

<div class="wrap">
  <div class="callout blue context">
    <p><b>このページの経緯</b></p>
    <p>いつ・何を頼まれたか。なぜこの形になったか。結論と次にすること。</p>
  </div>

  <nav class="toc">
    <h2>目次</h2>
    <ol>
      <li><a href="#s1"><span class="num">01</span>節の名前</a></li>
    </ol>
  </nav>

  <section id="s1">
    <span class="eyebrow">01</span>
    <h2>節の見出し</h2>
    <p class="lead">リード1文。</p>
    <div class="grid">
      <div class="card"><h4>カードの題</h4><div class="card-body"><p>本文。</p></div></div>
      <div class="card"><h4>カードの題</h4><div class="card-body"><p>本文。</p></div></div>
    </div>
    <figure class="fig">
      <svg class="fig-wide" viewBox="0 0 860 92" role="img" aria-label="見本の流れ図">
        <rect class="s-tile" x="8" y="12" width="250" height="64" rx="12"/>
        <text class="on-light" x="133" y="49" font-size="15" font-weight="700" text-anchor="middle">脇役は白いタイル</text>
        <path class="s-arrow" d="M274,36 L288,44 L274,52 Z"/>
        <rect class="s-2" x="304" y="12" width="250" height="64" rx="12"/>
        <text class="on-light" x="429" y="49" font-size="15" font-weight="700" text-anchor="middle">段階は淡→濃</text>
        <path class="s-arrow" d="M570,36 L584,44 L570,52 Z"/>
        <rect class="s-deep" x="600" y="12" width="250" height="64" rx="12"/>
        <text class="on-deep" x="725" y="49" font-size="15" font-weight="700" text-anchor="middle">主役は濃い面</text>
      </svg>
      <svg class="fig-tall" viewBox="0 0 340 236" role="img" aria-label="見本の流れ図（スマホ）">
        <rect class="s-tile" x="8" y="8" width="324" height="52" rx="12"/>
        <text class="on-light" x="170" y="39" font-size="14" font-weight="700" text-anchor="middle">脇役は白いタイル</text>
        <path class="s-arrow" d="M162,70 L178,70 L170,82 Z"/>
        <rect class="s-2" x="8" y="92" width="324" height="52" rx="12"/>
        <text class="on-light" x="170" y="123" font-size="14" font-weight="700" text-anchor="middle">段階は淡→濃</text>
        <path class="s-arrow" d="M162,154 L178,154 L170,166 Z"/>
        <rect class="s-deep" x="8" y="176" width="324" height="52" rx="12"/>
        <text class="on-deep" x="170" y="207" font-size="14" font-weight="700" text-anchor="middle">主役は濃い面</text>
      </svg>
      <figcaption>図の題</figcaption>
    </figure>
    <p>図が何を示し、そこから何が言えるかを2〜3文で書く。</p>
    <div class="table-wrap"><table>
      <thead><tr><th>項目</th><th>内容</th></tr></thead>
      <tbody><tr><td>ラベル</td><td>値</td></tr></tbody>
    </table></div>
  </section>

  <footer><p>出典・元資料へのリンク</p></footer>
</div>
</body>
</html>
`;
}

function main(argv) {
  const args = [...argv];
  const opt = (name) => {
    const i = args.indexOf(name);
    if (i < 0) return null;
    const [, value] = args.splice(i, 2);
    return value;
  };
  const force = args.includes('--force');
  if (force) args.splice(args.indexOf('--force'), 1);
  const title = opt('--title');
  const theme = opt('--theme') ?? siteTheme();
  // 共有くんの一覧でのテーマと出し先。ページ自身に書いておくと、索引が正本のインスタンスでは引数なしで載せられる
  const stream = opt('--stream');
  const account = opt('--account');
  const out = args[0];
  if (!out || !title) {
    console.error('使い方: npm run new:page -- <出力先.html> --title 題 [--stream テーマ] [--account work|me|both] [--theme glass|<足したテーマ>] [--force]');
    process.exit(1);
  }
  const abs = path.resolve(process.env.INIT_CWD || process.cwd(), out);
  if (existsSync(abs) && !force) {
    console.error(`❌ もうあります（上書きするなら --force）: ${abs}`);
    process.exit(1);
  }
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, briefSkeleton({ title, theme, stream, account }));
  console.log(`✅ 雛形を書きました（テーマ: ${theme}）: ${abs}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
