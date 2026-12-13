#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { instanceConfig } from './instance.mjs';
import { briefCss } from './new-brief.mjs';

const REQUIRED_TOKENS = new Map([
  ['--blue-deep', '#0e0d6a'],
  ['--blue', '#0a4695'],
  ['--blue-mid', '#0862aa'],
  ['--blue-bright', '#0aa0dc'],
  ['--blue-soft', '#eaf2fb'],
  ['--blue-line', '#cfe0f2'],
  ['--ink', '#15151a'],
  ['--sub', '#4a4a54'],
  ['--mut', '#767680'],
  ['--line', '#e8e8ee'],
  ['--soft', '#f7f8fa'],
  ['--gold', '#f0b21f'],
  ['--gold-deep', '#8a5a00'],
  ['--gold-soft', '#fdf5e0'],
]);

// 既定スタイルシート v2 のテーマごとの必須値。<html data-brief="<テーマ>"> のページだけに当てる。
// 値は、組み立てた既定スタイルシート（エンジンの glass と、インスタンスが themesDir/page/ に足したテーマ）の
// :root[data-brief="<テーマ>"]{…} から読む。テーマを足しても、ここを直さずに検査できる
const TOKEN_NAMES = ['--blue-deep', '--page-bg', '--line-grad', '--surface', '--gold-deep', '--gold-soft'];
let tokenCache = null;
export function themeTokens(css = null) {
  if (!css && tokenCache) return tokenCache;
  const out = {};
  for (const m of (css ?? briefCss()).matchAll(/:root\[data-brief="([a-z0-9-]+)"\]\{([^}]*)\}/g)) {
    const map = out[m[1]] ?? new Map();
    for (const decl of m[2].replace(/\/\*[\s\S]*?\*\//g, '').split(';')) {
      const at = decl.indexOf(':');
      if (at < 0) continue;
      const name = decl.slice(0, at).trim();
      if (TOKEN_NAMES.includes(name) && !map.has(name)) map.set(name, decl.slice(at + 1).trim());
    }
    out[m[1]] = map;
  }
  for (const [name, map] of Object.entries(out)) if (map.size === 0) delete out[name];
  if (!css) tokenCache = out;
  return out;
}

/** v2 のページか。<html data-brief="<テーマ>"> の値を返す（無ければ null＝v1 の既存ページ） */
export function briefTheme(html) {
  return html.match(/<html\b[^>]*\bdata-brief\s*=\s*["']([^"']*)["']/i)?.[1]?.trim().toLowerCase() ?? null;
}

/** 正本の置き場から決まるテーマ。instance.json の themeRoots（[{ dir, theme }]）で、最初に当たった置き場のテーマ。当たらなければ決めない */
export function expectedTheme(file, roots = configuredThemeRoots()) {
  if (!file) return null;
  const abs = path.resolve(file);
  for (const { dir, theme } of roots) {
    const base = path.resolve(dir.startsWith('~/') ? path.join(homedir(), dir.slice(2)) : dir);
    if (abs === base || abs.startsWith(base + path.sep)) return theme;
  }
  return null;
}

function configuredThemeRoots() {
  try { return instanceConfig().themeRoots.filter((root) => root && typeof root.dir === 'string' && typeof root.theme === 'string'); }
  catch { return []; }
}

function compact(value) {
  return value.replace(/\s+/g, '').toLowerCase();
}

function cssBlock(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // セレクタの直前が `}` でなく CSS コメント（/* hero */）でも拾う。2026-09-02 にコメント付きの既定CSSが3項目で空振りした
  return css.match(new RegExp(`(?:^|}|\\*/)\\s*${escaped}\\s*\\{([^}]*)\\}`, 'i'))?.[1] ?? '';
}

function heroTopPaddingPx(heroCss) {
  const value = heroCss.match(/padding\s*:\s*([^;]+)/i)?.[1] ?? '';
  const top = value.trim().split(/\s+(?![^()]*\))/)[0] ?? '';
  const number = top.match(/(\d+(?:\.\d+)?)\s*(px|rem)/i);
  if (!number) return 0;
  return Number(number[1]) * (number[2].toLowerCase() === 'rem' ? 16 : 1);
}

/** git で管理されたファイルが、直前の commit（HEAD）では v2 だったか。git の外・未 commit のファイルは false */
function committedAsV2(file) {
  try {
    const dir = path.dirname(path.resolve(file));
    const prev = execFileSync('git', ['-C', dir, 'show', `HEAD:./${path.basename(file)}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
    return briefTheme(prev.slice(0, 2000)) !== null;
  } catch {
    return false;
  }
}

export function checkBriefStyle(html, file = null, { themeRoots } = {}) {
  const errors = [];
  const theme = briefTheme(html);
  const tokens = themeTokens();
  if (theme !== null && !tokens[theme]) {
    errors.push(`data-brief の値が不正: ${theme}（${Object.keys(tokens).join(' / ')} のどれか）`);
  }
  const v2 = theme !== null && Boolean(tokens[theme]);
  const expected = expectedTheme(file, themeRoots ?? configuredThemeRoots());
  if (v2 && expected && expected !== theme) {
    errors.push(`data-brief="${theme}" だが、置き場から決まるテーマは ${expected}（instance.json の themeRoots）`);
  }
  if (!v2 && file && committedAsV2(file)) {
    errors.push('直前の commit では v2 だったページが v1 に戻っている（v1 の生成スクリプトで作り直した形）。生成スクリプトの書き出しの後に convert-to-v2.mjs と refresh-brief-css.mjs を通す');
  }
  // style 要素の入れ子・閉じ忘れ・余分な閉じ・0個。既存ページから <style> タグごと CSS を流用すると
  // <style><style>…</style>…</style> になり、内側の </style> で早く閉じて後半の CSS が本文に文字で出る。
  // 開始と終了の数は一致するので、数だけでなく「出現順」を見る（2026-09-06、この形を OK で通して publish した）
  {
    const tags = [...html.matchAll(/<(\/?)style\b[^>]*>/gi)].map((m) => (m[1] ? 'close' : 'open'));
    let depth = 0;
    let nested = false;
    let stray = false;
    for (const t of tags) {
      if (t === 'open') { if (depth > 0) nested = true; depth += 1; }
      else { if (depth === 0) stray = true; else depth -= 1; }
    }
    if (tags.length === 0) errors.push('<style> 要素がない');
    if (nested) errors.push('<style> が入れ子になっている（既存ページからタグごと CSS を拾った形。内側の </style> で早く閉じて後半の CSS が本文に出る）');
    if (depth > 0) errors.push('<style> が閉じていない');
    if (stray) errors.push('余分な </style> がある');
  }
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)]
    .map((match) => match[1])
    .join('\n');
  // Markdown のコード枠（```css）ごと CSS を貼ると、直後の :root が壊れて色の定義が全部消え、白地に白文字になる
  if (/^\s*```/m.test(css)) errors.push('<style> の中に Markdown のコード枠（```）が混ざっている（:root の色定義が無効になり、ページが真っ白に見える）');
  const cssCompact = compact(css);
  const htmlCompact = compact(html);

  if (v2) {
    for (const [name, value] of tokens[theme]) {
      if (!cssCompact.includes(`${name}:${compact(value)}`)) errors.push(`テーマ ${theme} の配色トークン ${name}:${value} がない`);
    }
    if (cssCompact.includes('.hero,.hero*{color:#fff')) {
      errors.push('v2 のページに旧ヒーローの白文字 .hero,.hero * が残っている（帯の無いヒーローで文字が消える）');
    }
    const loose = h2OutsideSection(html);
    if (loose.length) {
      errors.push(
        `v2 の節見出し h2 が section の外に${loose.length}件（例:「${loose[0]}」）。v2 の h2 は上の余白を持たず section の余白に任せるので、前の段落に張り付く。` +
          'h2 ごとに <section> で包む（Markdown から組むページは変換後に h2 で区切って包む）',
      );
    }
  }
  for (const [name, value] of v2 ? [] : REQUIRED_TOKENS) {
    if (!cssCompact.includes(`${name}:${value}`)) {
      errors.push(`配色トークン ${name}:${value} がない`);
    }
  }
  if (!v2 && !/--blue-grad\s*:\s*linear-gradient\(\s*135deg\s*,\s*#0e0d6a\s+0%\s*,\s*#0a4695\s+45%\s*,\s*#0862aa\s+68%\s*,\s*#01b6ec\s+100%\s*\)/i.test(css)) {
    errors.push('共有くん既定の --blue-grad がない');
  }
  if (!v2 && !/--gray-grad\s*:\s*linear-gradient\(\s*135deg\s*,\s*#2f2f37\s+0%\s*,\s*#474751\s+55%\s*,\s*#6a6a75\s+100%\s*\)/i.test(css)) {
    errors.push('共有くん既定の --gray-grad がない');
  }
  if (!v2 && !cssCompact.includes('.hero,.hero*{color:#fff')) {
    errors.push('ヒーローの全称白文字セレクタ .hero,.hero * がない');
  }
  if (!/class=["'][^"']*\bwrap\b/i.test(html)) {
    errors.push('本文を囲む .wrap がない');
  }
  if (!cssCompact.includes('.wrap{max-width:940px')) {
    errors.push('本文幅940pxの .wrap がない');
  }
  const wrapCompact = compact(cssBlock(css, '.wrap'));
  if (!wrapCompact.includes('margin:0auto')) {
    errors.push('.wrap が中央配置の既定値 margin:0 auto ではない');
  }
  if (!wrapCompact.includes('padding:0max(22px,env(safe-area-inset-left')) {
    errors.push('.wrap の左右余白が共有くん既定ではない');
  }

  if (v2) {
    if (!compact(cssBlock(css, 'html')).includes('background:var(--page-bg)')) {
      errors.push('v2 のページ背景 html{background:var(--page-bg)} がない');
    }
    const washCompact = compact(cssBlock(css, 'body::before'));
    if (!washCompact.includes('position:fixed') || !washCompact.includes('background:var(--wash)')) {
      errors.push('地のグラデを描く固定層 body::before{position:fixed;…background:var(--wash)} がない');
    }
    if (theme === 'glass' && !/body::after\s*\{[^}]*conic-gradient/i.test(css)) {
      errors.push('glass テーマの輪（body::after の conic-gradient）がない');
    }
  } else {
    const pageCss = compact(cssBlock(css, 'html,body'));
    if (!pageCss.includes('background:#fff')) {
      errors.push('ページ背景が共有くん既定の白ではない');
    }
  }
  const bodyCss = compact(cssBlock(css, 'body'));
  if (!bodyCss.includes('line-height:1.85') || !bodyCss.includes('font-size:15.5px')) {
    errors.push('本文の行間または文字サイズが共有くん既定ではない');
  }
  if (!bodyCss.includes('font-feature-settings:"palt"1')) {
    errors.push('日本語の字詰め font-feature-settings:"palt" 1 がない');
  }

  const heroCss = cssBlock(css, '.hero');
  const heroCompact = compact(heroCss);
  if (v2) {
    if (/background/.test(heroCompact)) errors.push('v2 のヒーローに背景がある（帯にせず地の上に置く）');
    if (!compact(cssBlock(css, '.hero h1')).includes('color:var(--blue-deep)')) {
      errors.push('v2 のヒーロー見出し .hero h1 が color:var(--blue-deep) ではない');
    }
  } else if (!heroCompact.includes('var(--blue-grad)')) {
    errors.push('ヒーローが --blue-grad を使っていない');
  }
  if (heroCompact.includes('radial-gradient(')) {
    errors.push('ヒーローに独自の放射グラデーションがある');
  }
  const heroInCompact = compact(cssBlock(css, '.hero-in'));
  if (!heroInCompact.includes('max-width:940px') || !heroInCompact.includes('margin:0auto')) {
    errors.push('ヒーロー本文を囲む .hero-in が共有くん既定ではない');
  }
  if (!heroCompact.includes('safe-area-inset-top')) {
    errors.push('ヒーローが safe-area-inset-top を見ていない');
  } else if (heroTopPaddingPx(heroCss) < 64) {
    errors.push('ヒーロー上部の固定余白が64px未満');
  }

  if (/\.hero\s+h1\s*,\s*\.hero\s+h2/i.test(css)) {
    errors.push('旧・ヒーロー要素列挙方式が残っている');
  }
  if (html.includes('**')) {
    errors.push('Markdownの太字記法が混入している');
  }

  if (/<section\b/i.test(html)) {
    const sectionCompact = compact(cssBlock(css, 'section'));
    const sectionBarCompact = compact(cssBlock(css, 'section::before'));
    if (!sectionCompact.includes('padding:46px036px') || !sectionCompact.includes(`border-top:1pxsolidvar(--${v2 ? 'hair' : 'line'})`)) {
      errors.push('セクションの余白または上ヘアラインが共有くん既定ではない');
    }
    if (!sectionBarCompact.includes('width:72px') || !sectionBarCompact.includes('height:3px')
      || !sectionBarCompact.includes(`background:var(--${v2 ? 'line' : 'blue'}-grad)`)) {
      errors.push('セクション左端72pxのグラデーションバーがない');
    }
    const eyebrowCompact = compact(cssBlock(css, '.eyebrow'));
    if (!eyebrowCompact.includes(`background:var(--${v2 ? 'line' : 'blue'}-grad)`)
      || !eyebrowCompact.includes('-webkit-background-clip:text')) {
      errors.push('セクション番号が共有くん既定のグラデーション文字ではない');
    }
  }

  if (/<h2\b/i.test(html)) {
    const h2Compact = compact(cssBlock(css, 'h2'));
    if (!h2Compact.includes('color:var(--blue-deep)') || !h2Compact.includes('font-size:23px')) {
      errors.push('h2 が共有くん既定の見出しスタイルではない');
    }
  }
  if (/<h3\b/i.test(html)) {
    const h3Compact = compact(cssBlock(css, 'h3'));
    if (!h3Compact.includes('border-left:3pxsolidvar(--blue-bright)')
      || !h3Compact.includes('padding-left:13px')) {
      errors.push('h3 の左ブルーラインが共有くん既定ではない');
    }
  }

  if (/class=["'][^"']*\btoc\b/i.test(html)) {
    const tocCompact = compact(cssBlock(css, '.toc'));
    const tocListCompact = compact(cssBlock(css, '.toc ol'));
    if (!tocCompact.includes(`background:var(--${v2 ? 'surface' : 'soft'})`) || !tocCompact.includes('border-radius:16px')) {
      errors.push('目次の面が共有くん既定ではない');
    }
    if (!tocListCompact.includes('grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr))')) {
      errors.push('目次が共有くん既定の2段組みではない');
    }
  }

  for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = match[1].trim();
    const block = compact(match[2]);
    const tinted = /background(?:-color)?:((var\(--(?:blue|gold)-soft\))|#(?:eaf2fb|fdf5e0|f7f8fa))/.test(block);
    const thickLeftBorder = /border-left:(?:[3-9]|\d{2,})pxsolid/.test(block);
    if (tinted && thickLeftBorder && block.includes('border-radius:') && block.includes('padding:')) {
      errors.push(`${selector} が「色付き背景＋太い左線＋角丸＋内側余白」の引用ボックス風になっている`);
    }
    // カードや枠の1辺だけを太い色の線にする型（上辺・左端の色帯）。AIが作った画面に見える定番として
    // 何度も指摘されている（2026-10-24）。見出しの左線（既定の h3）は対象外
    const oneSide = /border-(?:top|left|right|bottom)(?:-width)?:(?:[3-9]|\d{2,})px/.test(block);
    const boxLike = block.includes('border-radius:') || block.includes('padding:') || block.includes('background');
    if (oneSide && boxLike && !/(^|[\s,>+~])h[1-6]\b/.test(selector)) {
      errors.push(`${selector} がカードの1辺だけに太い色の線を付けている（面は白・角丸・影で作り、状態は小さな印や文字で示す）`);
    }
  }

  if (/<table\b/i.test(html)) {
    if (!/<thead\b/i.test(html) || !/<tbody\b/i.test(html)) {
      errors.push('表に thead / tbody の明示がない');
    }
    if (v2) {
      if (!cssCompact.includes('thead{background:var(--thead-bg)')) errors.push('v2 の表ヘッダー thead{background:var(--thead-bg)} がない');
      // v2 の表は白い面と角丸を .table-wrap（かカード）が持つ。裸の table は地の上に四角い見出し帯だけが浮き、角が角張って見える
      const bare = bareTables(html);
      if (bare > 0) errors.push(`.table-wrap にもカードにも入っていない表が${bare}個（地の上で角が角張って見える）。<div class="table-wrap"><table>…</table></div> で包む`);
    } else if (!cssCompact.includes('thead{background-image:var(--blue-grad)')
      && !cssCompact.includes('.wrapthead{background-image:var(--blue-grad)')) {
      errors.push('表ヘッダーが --blue-grad の1本帯になっていない');
    }
    const thCss = compact(cssBlock(css, 'th'));
    const wrapThCss = compact(cssBlock(css, '.wrap th'));
    if (!thCss.includes('background:transparent') && !wrapThCss.includes('background:transparent')) {
      errors.push('th の背景が transparent ではない');
    }
  }

  if (/class=["'][^"']*\bcard\b/i.test(html)) {
    const cardHeading = compact(cssBlock(css, '.card>h4'));
    if (v2) {
      if (!cardHeading.includes('color:var(--blue-deep)') || /background/.test(cardHeading)) {
        errors.push('v2 のカード見出し .card>h4 は帯にせず color:var(--blue-deep) で書く');
      }
    } else if (!cardHeading.includes('background-image:var(--blue-grad)')) {
      errors.push('カード見出しが青グラデの全幅帯ではない');
    }
    if (!/class=["'][^"']*\bcard-body\b/i.test(html)) {
      errors.push('カード本文を囲む .card-body がない');
    }
    if (/<table\b/i.test(html) && !v2) {
      if (!cssCompact.includes('.cardthead{background-image:none')) {
        errors.push('カード内の表でグラデ帯を打ち消していない');
      }
      if (!cssCompact.includes('.cardth{color:var(--blue-deep)')) {
        errors.push('カード内の表ヘッダー用スタイルがない');
      }
    }
  }

  const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i)?.[1] ?? html;
  const divBalance = (body.match(/<div\b/gi) ?? []).length - (body.match(/<\/div>/gi) ?? []).length;
  if (divBalance !== 0) {
    errors.push(`divの開閉が${divBalance > 0 ? '+' : ''}${divBalance}`);
  }

  // ヒーローの組み方。CSS が既定どおりでも、マークアップで .hero を .wrap の中へ入れたり
  // .hero-in で包まなかったりすると、帯が全幅にならず文字が端に張り付く。CSS 文字列の検査だけでは
  // 素通りし、崩れたページを手本にコピーして同じ崩れが広がった（2026-10-24、tbf21 の報告ページ）
  {
    const firstClass = (name) => {
      for (const m of body.matchAll(/class\s*=\s*"([^"]*)"/gi)) {
        if (m[1].split(/\s+/).includes(name)) return m.index;
      }
      return -1;
    };
    const heroAt = firstClass('hero');
    const heroInAt = firstClass('hero-in');
    const wrapAt = firstClass('wrap');
    if (heroAt < 0) {
      errors.push('class="hero" の要素がない');
    } else {
      if (wrapAt >= 0 && wrapAt < heroAt) {
        errors.push('.hero が .wrap の中にある（ヒーローは .wrap の外に置いて全幅にする）');
      }
      if (heroInAt < 0 || heroInAt < heroAt || (wrapAt >= 0 && heroInAt > wrapAt)) {
        errors.push('.hero の中身を .hero-in で包んでいない（文字が画面の端に張り付く）');
      }
    }
  }

  return errors;
}

// 図が0枚のページは不合格にする。以前は ⚠ の注意だけで、OK を見て publish され
// 「文字だらけで頭に入らない」と繰り返し差し戻された（2026-11-09）。
// 相手へ渡す文面の再現など本当に図の要らないページだけ、
// <meta name="brief-figures" content="none"> を書いて明示的に外す。
/** 図の部品の定義（<svg class="brief-defs">）は図ではないので数えない */
function withoutDefs(html) {
  return html.replace(/<svg\b[^>]*class=["'][^"']*\bbrief-defs\b[\s\S]*?<\/svg>/gi, '');
}

// 元のスライドテンプレートの図は、主役を濃い面で塗り、縁取りの線を引かない。v2 のページで、
// 箱を3つ以上描いた図に濃い面（.s-deep・.s-ink・.s-4、濃い色・グラデーションの塗り）が1つも無ければ ⚠ を出す
// （2026-11-15「元ネタのパワポみたいに濃い塗りのグラデーションを混ぜてくれない」）。
const DARK_FILL = /fill=["'](?:url\(#|var\(--(?:blue-deep|blue|blue-mid|blue-bright|fig-deep|fig-ink|fig-4|accent|cyan)\)|#(?:0e0d6a|0a4695|0862aa|2f86e0|2e95da|5278d8|627a9f|3a93ce|1bb0d0|0369a1|0284c7|0891b2|06b6d4|1d6fd8))/i;
export function flatFigureCount(html) {
  if (!/<html\b[^>]*\bdata-brief\s*=/i.test(html)) return 0;
  const svgs = withoutDefs(html.split('<body')[1] ?? html).match(/<svg\b[\s\S]*?<\/svg>/gi) ?? [];
  return svgs.filter((svg) => (svg.match(/<(rect|path|polygon|circle)\b/gi) ?? []).length >= 3
    && !/class=["'][^"']*\b(s-deep|s-ink|s-4)\b/.test(svg) && !DARK_FILL.test(svg)).length;
}

// 濃い面（.s-deep・.s-ink、濃い色の rect）の上に、白にならない文字を置くと黒い文字が濃い面に沈む。
// 文字の座標が濃い rect の内側にあり、.on-deep でも明るい塗りでもなければ数える（.s-4 は淡い色なので対象外）。
// .on-dark のように brief.css に無いクラスは何も塗られず黒になるので、どこにあっても数える。
export function darkFaceTextCount(html) {
  if (!/<html\b[^>]*\bdata-brief\s*=/i.test(html)) return 0;
  const svgs = withoutDefs(html.split('<body')[1] ?? html).match(/<svg\b[\s\S]*?<\/svg>/gi) ?? [];
  const num = (attrs, k, d = NaN) => Number((attrs.match(new RegExp(`\\s${k}=["']([-\\d.]+)`)) ?? [, d])[1]);
  const darkFill = (attrs, cls) =>
    /\b(s-deep|s-ink)\b/.test(cls) ||
    (DARK_FILL.test(attrs) && !/fill=["']url\(#(?![^)]*(deep|grad))/i.test(attrs));
  const lightText = (attrs) => {
    if (/(fill=["']|fill:\s*)(white|var\(--white)/i.test(attrs) || /paint-order/i.test(attrs)) return true;
    const hex = (attrs.match(/(?:fill=["']|fill:\s*)#([0-9a-f]{6}|[0-9a-f]{3})\b/i) ?? [])[1];
    if (!hex) return false;
    const h = hex.length === 3 ? [...hex].map((c) => c + c).join('') : hex;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
    return 0.299 * r + 0.587 * g + 0.114 * b > 0.6;
  };
  let n = 0;
  for (const svg of svgs) {
    const shapes = []; // 描いた順。文字の下で一番上にある図形が濃いかを見る
    for (const m of svg.slice(4).matchAll(/<(rect|circle|text)\b([^>]*)>/gi)) {
      const tag = m[1].toLowerCase();
      const cls = (m[2].match(/class=["']([^"']*)["']/) ?? [, ''])[1];
      const dark = num(m[2], 'fill-opacity', 1) >= 0.6 && darkFill(m[2], cls);
      if (tag === 'rect') {
        const [x, y, w, h] = [num(m[2], 'x', 0), num(m[2], 'y', 0), num(m[2], 'width'), num(m[2], 'height')];
        shapes.push({ hit: (px, py) => px > x && px < x + w && py > y && py < y + h, dark });
        continue;
      }
      if (tag === 'circle') {
        const [cx, cy, r] = [num(m[2], 'cx', 0), num(m[2], 'cy', 0), num(m[2], 'r')];
        shapes.push({ hit: (px, py) => (px - cx) ** 2 + (py - cy) ** 2 < r * r, dark });
        continue;
      }
      // brief.css に無い on-* は塗られず黒になる。ほかの独自クラスは色を決めているかもしれないので数えない
      if (/\bon-(?!deep\b|light\b)[a-z-]+/.test(cls)) { n++; continue; }
      if (/\bon-deep\b/.test(cls) || lightText(m[2]) || (cls && !/\bon-light\b/.test(cls))) continue;
      const x = num(m[2], 'x'), y = num(m[2], 'y');
      if (shapes.filter((sh) => sh.hit(x, y)).at(-1)?.dark) n++;
    }
  }
  return n;
}

// 本文で使ったのに、既定スタイルシートにもページの <style> にも定義の無いクラスを返す。
// 定義の無いクラスは何も塗られず、色を付けたつもりの文字が黒のまま出る（.on-dark・.red など）。
// 検査やスクリプトが目印に使うだけのクラス（context・sent・コードの language-*）と、ページの <script> が名前を持つクラスは数えない。
const MARKER_CLASSES = new Set(['context', 'sent']);
let baseClassCache = null;
function cssClassNames(css) {
  return new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/url\([^)]*\)/g, '')
    .matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)].map((m) => m[1]));
}
export function undefinedClasses(html, css = null) {
  if (!/<html\b[^>]*\bdata-brief\s*=/i.test(html)) return [];
  const base = css ? cssClassNames(css) : (baseClassCache ??= cssClassNames(briefCss()));
  const local = cssClassNames((html.match(/<style\b[^>]*>[\s\S]*?<\/style>/gi) ?? []).join('\n'));
  const scripts = (html.match(/<script\b[\s\S]*?<\/script>/gi) ?? []).join('\n');
  const body = (html.split(/<body\b/i)[1] ?? '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const used = new Set();
  for (const m of body.matchAll(/\bclass=["']([^"']*)["']/gi)) for (const c of m[1].split(/\s+/)) if (c) used.add(c);
  return [...used].filter((c) => !MARKER_CLASSES.has(c) && !c.startsWith('language-')
    && !base.has(c) && !local.has(c) && !scripts.includes(c));
}

// 1ページの図が全部同じ形（箱2つを並べただけ、のように要素の並びが同じ）だと、図の数は足りていても
// 「パッと見グラフィカルだがワンパターン」と差し戻される（2026-11-19）。図の形は中身で選ぶ
// （数字の大小＝棒、流れ＝矢印、対比＝左右、範囲＝帯）。座標・文字・色を無視した要素の並びが
// 同じ図が2枚以上あれば、その枚数を返す
export function sameShapeFigureCount(html) {
  // 1つの <figure> の中の SVG は同じ図の描き分け（PC用とスマホ用）なので、同じ形でも1枚と数える
  const body = withoutDefs(html.split('<body')[1] ?? html);
  const sigOf = (svg) =>
    (svg.slice(4).match(/<(rect|path|polygon|circle|ellipse|line|polyline|text)\b/gi) ?? []).map((x) => x.toLowerCase()).join(',');
  const groups = [];
  const rest = body.replace(/<figure\b[\s\S]*?<\/figure>/gi, (fig) => {
    groups.push(new Set((fig.match(/<svg\b[\s\S]*?<\/svg>/gi) ?? []).map(sigOf)));
    return '';
  });
  for (const svg of rest.match(/<svg\b[\s\S]*?<\/svg>/gi) ?? []) groups.push(new Set([sigOf(svg)]));
  const count = new Map();
  for (const sigs of groups)
    for (const sig of sigs) if (sig.split(',').length >= 3) count.set(sig, (count.get(sig) ?? 0) + 1);
  return Math.max(0, ...[...count.values()].filter((n) => n >= 2));
}

// 文字を入れた箱を矢印でつないだだけの図は、箇条書きを枠で囲んだだけで読む量が減らない。2026-11-25 に
// 直近の図128枚を数えると117枚がこの形で、「図にしている意味がない」と指摘された。図の型は
// kb-html-briefing「問いから図の型を選ぶ」と部品 brief-figs.mjs から選ぶ。
// 1つの <figure>（PC用と縦長の描き分け）を1枚と数え、PC用（先頭の SVG）で判定する。
function figureGroups(html) {
  const body = withoutDefs(html.split('<body')[1] ?? html);
  const groups = [];
  const rest = body.replace(/<figure\b[\s\S]*?<\/figure>/gi, (fig) => {
    const svg = fig.match(/<svg\b[\s\S]*?<\/svg>/i)?.[0];
    if (svg) groups.push({ svg, type: fig.match(/<figure\b[^>]*\bdata-fig=["']([^"']+)/i)?.[1] ?? null });
    return '';
  });
  for (const svg of rest.match(/<svg\b[\s\S]*?<\/svg>/gi) ?? []) groups.push({ svg, type: null });
  return groups;
}

/** 位置・量・通り道で意味を描く要素（点・曲線・破線・軸の線）が無く、箱が2つ以上の図か */
export function isBoxOnlyFigure({ svg, type }) {
  if (type) return type === 'boxes';
  if ((svg.match(/<rect\b/gi) ?? []).length < 2) return false;
  if (/<(circle|ellipse|line|polyline|polygon|image)\b/i.test(svg)) return false;
  if (/stroke-dasharray/i.test(svg)) return false;
  return !(svg.match(/<path\b[^>]*\bd=["']([^"']*)/gi) ?? []).some((p) => /[CcQqSsTtAa]/.test(p.replace(/^[\s\S]*?d=["']/, '')));
}

export function boxOnlyFigureStats(html) {
  const groups = figureGroups(html);
  return { total: groups.length, boxOnly: groups.filter(isBoxOnlyFigure).length };
}

/** 図（PC用）の中の文字数。多い図は箇条書きを図に入れただけになっている */
export const FIGURE_TEXT_LIMIT = 160;
// 数字1つを特大の文字で出す図（旧 bignum の型、KPIタイル風）を検出する。本人が好まず廃止した（2026-11-26）。
export function bigNumberFigures(html) {
  let n = 0;
  for (const fig of html.match(/<figure\b[\s\S]*?<\/figure>/gi) ?? []) {
    if (/data-fig=["']bignum["']/i.test(fig)) { n++; continue; }
    const big = [...fig.matchAll(/<text\b[^>]*font-size=["']?(\d+(?:\.\d+)?)/gi)].some((m) => Number(m[1]) >= 44);
    if (big) n++;
  }
  return n;
}

export function wordyFigures(html) {
  return figureGroups(html)
    .map(({ svg }) => (svg.match(/<text\b[^>]*>([\s\S]*?)<\/text>/gi) ?? [])
      .map((t) => t.replace(/<[^>]+>/g, '').replace(/\s+/g, '')).join('').length)
    .filter((n) => n > FIGURE_TEXT_LIMIT);
}

// 中身の無い図を止める。雛形の説明コメントにある見本（viewBox が「…」、中身が「…」だけの SVG）を
// 本物の図と取り違えて貼ると、図の数の判定は通るのに、画面では白い枠しか出ない（2026-11-26 本人指摘）。
const DRAWN = /<(rect|circle|ellipse|line|polyline|polygon|path|text|image|use)\b/i;
export function emptyFigureErrors(html) {
  const body = withoutDefs(html.split('<body')[1] ?? html);
  const empty = (body.match(/<svg\b[\s\S]*?<\/svg>/gi) ?? [])
    .filter((svg) => /viewBox=["'][^"']*…/.test(svg) || !DRAWN.test(svg));
  if (!empty.length) return [];
  return [`中身の無い図が${empty.length}枚（例:「${empty[0].slice(0, 60)}」）。雛形の見本を貼っていないか確かめ、図形を描いた SVG に差し替える`];
}

// スマホ向けの縦長の図（viewBox の幅が狭い SVG）だけを置くと、PC では横長の白い枠の中で左右が余って浮く。
// 同じ判定は check:svg-text にもあるが、ブラウザを起こす手動の検査で警告止まりだったため、無人のルーチンが
// 作るページで出続けた（2026-11-28「横長の枠の中に縦長の図形が詰まってる」）。publish のたびに走るここで止める。
const NARROW_VIEWBOX = 600;
export function narrowFigureErrors(html) {
  const body = withoutDefs(html.split('<body')[1] ?? html);
  const bad = [];
  for (const fig of body.match(/<figure\b[^>]*class=["'][^"']*\bfig\b[^>]*>[\s\S]*?<\/figure>/gi) ?? []) {
    if (/<svg\b[^>]*class=["'][^"']*\bfig-wide\b/i.test(fig)) continue;
    // 図の中に置いた小さなアイコン（幅120未満）は数えず、いちばん幅の広い SVG で判定する
    const svgs = (fig.match(/<svg\b[^>]*>/gi) ?? [])
      .map((tag) => ({ tag, w: Number(tag.match(/viewBox=["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)/i)?.[1]) }))
      .filter((s) => s.w >= 120);
    if (!svgs.length) continue;
    const top = svgs.reduce((a, b) => (b.w > a.w ? b : a));
    if (top.w < NARROW_VIEWBOX) bad.push(top.tag.match(/aria-label=["']([^"'（(]+)/i)?.[1] ?? `viewBox 幅${top.w}`);
  }
  if (!bad.length) return [];
  return [`縦長の図だけを置いた figure が${bad.length}枚（${bad.join('、')}）。PC では横長の枠の左右が余る。` +
    'PC用の横長版 <svg class="fig-wide" viewBox="0 0 860 …"> とスマホ用の縦長版 <svg class="fig-tall" viewBox="0 0 340 …"> を同じ figure に描き分ける（kb-html-briefing design-rules.md）'];
}

// HTML で組む図（時間軸カレンダー .gcal・月別カレンダー .cal-grid。kb-html-briefing modern-layout.md）も図として数える
const HAS_FIGURE = /<svg|<img|class=["'][^"']*\b(gcal|cal-grid)\b/i;

export function figureErrors(html) {
  if (/<meta\s+name=["']brief-figures["']\s+content=["']none["']/i.test(html)) return [];
  const body = withoutDefs(html.split('<body')[1] ?? html);
  if (HAS_FIGURE.test(body)) return [];
  return [
    '図が0枚。kb-html-briefing「図を1枚も入れずにページを出さない」に従い、数字の大小・' +
      '流れ・内訳・構成を図にする（図が本当に要らないページだけ <meta name="brief-figures" content="none">）',
  ];
}

const ORIGINAL_BLOCK = /<(div|blockquote|pre)\b[^>]*class=["'][^"']*\boriginal-message\b[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi;

// メール・Slack など相手から届いた文面へ対応するページは、相手の原文を一字一句そのまま載せる。
// 本人はページ1枚で元の文面のニュアンスまで読み、Gmail や Slack を開きに行かないため。
// 返信の下書き・返信案の見出しがあるのに原文の枠（class="original-message"）が無ければ止める。
export function originalMessageErrors(html) {
  if (/<meta\s+name=["']brief-original["']\s+content=["']none["']/i.test(html)) return [];
  const body = html.split('<body')[1] ?? html;
  const headings = [...body.matchAll(/<h[2-4]\b[^>]*>([\s\S]*?)<\/h[2-4]>/gi)].map((m) => m[1].replace(/<[^>]+>/g, ''));
  if (!headings.some((t) => /返信|回答案|返答/.test(t) && /下書き|案|文面/.test(t))) return [];
  if (/class=["'][^"']*\boriginal-message\b/i.test(body)) return [];
  return [
    '返信の下書きがあるのに、相手から届いた文面の原文が無い。メール・Slack の本文（宛名から結びの挨拶まで。署名・免責文は省く）を一字一句変えずに ' +
      '<div class="original-message"> へ載せ、添付は中身の要約を同じページに置く（kb-html-briefing「届いた文面へ対応するページ」。' +
      '原文が存在しない返信だけ <meta name="brief-original" content="none">）',
  ];
}

// 本人向けのページは、最初の節より前に「このページの経緯」を置く。
// 本人は多数の案件を並行させていて、ページを開いた時点で「何の依頼から始まり、なぜこの作業になり、
// 自分にとって何が変わるか」を覚えていない（2026-11-14「経緯も含めて理由とともに見せてくれないと分からない」）。
// 相手へそのまま渡すページ・登壇案件ページ（案件ヘッダーが役を担う）は <meta name="brief-context" content="none"> で外す。
export function contextErrors(html, file = '') {
  if (/<meta\s+name=["']brief-context["']\s+content=["']none["']/i.test(html)) return [];
  if (/[\/](speaking[^\/]*|talks)[\/]/.test(file)) return [];
  const body = html.split('<body')[1] ?? html;
  const head = body.split(/<section\b/i)[0];
  if (/class=["'][^"']*\bcontext\b/i.test(head) && /経緯/.test(head)) return [];
  return [
    '最初の節より前に「このページの経緯」（class="context"）が無い。①いつ何を頼まれたか ②なぜこの作業になったか ' +
      '③本人にとって何が変わり次に何をするか、を置く（kb-html-briefing「冒頭に経緯を置く」。相手へ渡すページだけ <meta name="brief-context" content="none">）',
  ];
}

// 既定の CSS は表の1列目と td.ok / td.ng を折り返さない（短いラベル用）。そこへ文を入れると
// スマホ幅で表が右へはみ出し、文が途中で切れる（2026-11-12「表が崩れてる」）。
// 長い文は2列目以降か表の外の段落へ出すか、カードに組み直す。
const NOWRAP_LIMIT = 16; // 全角1・半角0.55で数えた幅
function textWidth(s) {
  let w = 0;
  for (const ch of s) w += /[\x00-\x7f]/.test(ch) ? 0.55 : 1;
  return w;
}
export function nowrapCellErrors(html) {
  const css = html.match(/<style[\s\S]*?<\/style>/gi)?.join('') ?? '';
  const firstNowrap = /td:first-child\{[^}]*white-space:nowrap/.test(compact(css));
  const body = html.split('<body')[1] ?? html;
  const errors = [];
  for (const row of body.match(/<tr\b[\s\S]*?<\/tr>/gi) ?? []) {
    const cells = [...row.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)];
    cells.forEach((m, i) => {
      const nowrap = (i === 0 && firstNowrap) || /class="[^"]*\b(ok|ng)\b/.test(m[1]);
      const text = m[2].replace(/<[^>]+>/g, '').trim();
      if (nowrap && textWidth(text) > NOWRAP_LIMIT) {
        errors.push(
          `折り返さないセルに長い文（スマホではみ出す）: 「${text.slice(0, 24)}…」。` +
            '短いラベルにして説明は表の外へ出すか、カードに組み直す',
        );
      }
    });
  }
  return errors;
}

// index の位置より前で最後に出た <h2> の見出し（警告に節の名前を出すため）
/** section の外（目次・カードの中を除く）に置かれた h2 の見出し文字列 */
export function h2OutsideSection(html) {
  const body = (html.split(/<body[^>]*>/i)[1] ?? html).replace(/<(style|script|svg)[\s\S]*?<\/\1>/gi, '');
  const out = [];
  let depth = 0;
  let shelter = 0; // 目次（nav.toc）の「目次」見出しは節の見出しではない
  for (const m of body.matchAll(/<h2\b[^>]*>([\s\S]*?)<\/h2>|<(\/?)(section|nav)\b[^>]*>/gi)) {
    if (m[1] !== undefined) {
      if (depth === 0 && shelter === 0) out.push(m[1].replace(/<[^>]+>/g, '').trim().slice(0, 16));
      continue;
    }
    const [, , close, tag] = m;
    const t = tag.toLowerCase();
    if (t === 'section') depth += close ? -1 : 1;
    else if (t === 'nav') shelter += close ? -1 : 1;
  }
  return out;
}

function sectionTitleAt(body, index) {
  const heads = [...body.slice(0, index).matchAll(/<h2[^>]*>([\s\S]*?)<\/h2>/gi)];
  const last = heads.at(-1)?.[1] ?? '冒頭';
  return last.replace(/<[^>]+>/g, '').trim().slice(0, 16);
}

// 不合格にはしないが、publish 前に目を向けさせたいもの。
function styleWarnings(html) {
  const warnings = [];
  const body = html.split('<body')[1] ?? html;
  // writing-guide「最頻出パターン」の禁止語。本文テキストだけを見る（CSS・SVGの属性は除く）
  // 相手から届いた文面の原文（class="original-message"）は相手の言葉なので、文体の検査から外す
  const text = body
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(ORIGINAL_BLOCK, '')
    .replace(/<[^>]+>/g, ' ');
  // 「今お使いの形のまま」「Excelのまま」のように、変えずに済むことを「〜のまま」で請け合う文（writing-guide）
  // 「届いたままの」「入れたまま」の「〜たまま」も同じ型
  const mama = text.match(/[^\s。、「」（）]{1,10}(?:のまま|[たで]まま|ないまま)/g);
  // 「キューに入るのは、押したあとの依頼のほうです」のように、言い直しを「〜のほうです」で指し示して決める文（writing-guide）
  const hou = text.match(/[^\s。、「」（）]{1,12}(?:ほう|方)(?:です|でした)[。」]/g);
  if (hou) warnings.push(`「〜のほうです」が${hou.length}件（例:「${hou[0]}」）。指し示して言い切る文はAIの文に見えるので、何がどうなるかを主語から普通の文で書く（writing-guide）`);
  // IT で定着した用語を和訳・比喩にした呼び名（writing-guide）
  if (mama) warnings.push(`「〜のまま」が${mama.length}件（例:「${mama[0]}」）。変えずに済むことを請け合う文はAIの文に見えるので、相手がする行為を書く（writing-guide）`);
  // 抽象的な物の置き場や移動で考え方を名付けた見立て（「手元に残す」「会話の外へ出す」「止める場所」。writing-guide 禁止表現「こなれ比喩動詞」）
  const mitate = text.match(/手元に(?:残|置)|手元には|会話の外|止める場所|止め所|読める所|確かめられる形|[一-龠ぁ-んァ-ヶ]{1,6}を握る|背骨|[^\s。、]{0,6}の芯/g);
  if (mitate) warnings.push(`見立ての言い回しが${mitate.length}件（例:「${mitate[0]}」）。抽象的なことを物の置き場や移動にたとえず、実際にする操作を書く（例:「送信の前に画面を見せてもらう」）（writing-guide）`);
  // 定着したIT用語を和語・擬人化へ直した呼び名（「デプロイ」を「配置」、Lambda を「取り込みの係」。writing-guide）
  const coined = text.match(/[一-龠ぁ-んァ-ヶ]{1,6}の係|本番への?配置|未配置|配置(後|直後|待ち|しました|します|する)/g);
  if (coined) warnings.push(`IT用語を言い換えた呼び名が${coined.length}件（例:「${coined[0]}」）。「デプロイ」「取り込みの Lambda」のように、定着したカタカナ語・部品名で書く（writing-guide）`);
  // 漢語が自然な語を和語の名詞にした言い回し（「確かめが要る」「確かめを通す」。writing-guide 最頻出13）
  const wago = text.match(/(?:確かめ|調べ|書き留め|書き戻し)(?![らりるれろたてまなずよさせ物ご直])|試し(?=が|を|の|は|も|済み|中)/g);
  if (wago) warnings.push(`漢語を和語へ言い換えた語が${wago.length}件（例:「${wago[0]}」）。ふだん漢語で言う語は「確認」「調査」のように漢語で書く（writing-guide 最頻出13）`);
  const banned = text.match(
    /効[くきい]|効か|—|──|手が止ま|だったりします|合図です|届かない|地続き|一撃で|仕込[みむ]|拾ってくれ|たちが悪い|下ごしらえ|腑に落ち|泣きどころ|方向感|驚くほど|一気に|劇的に|目に見えて|構いません|構わない/g,
  );
  if (banned) {
    warnings.push(
      `writing-guide の禁止語: ${[...new Set(banned)].join('・')}。言い換えではなく文ごと書き直す`,
    );
  }
  // 読み手に意味の推測や関係の補完をさせる語（writing-guide references/readability-first.md。晴『AIが書く文章の読みにくさ』）
  const vague = text.match(
    /静かに|刺さ[らりるっ]|溶け[たてる]|腐[らりるっ]|その前提|この構造|正直に(?:言|申)|冷静に考え|致命的/g,
  );
  if (vague) {
    warnings.push(
      `読み手に推測させる語: ${[...new Set(vague)].join('・')}。何が起きるか・何が変わったかを具体の語で書く（writing-guide readability-first）`,
    );
  }
  // 曜日の無い日付（「11/16」だけ）。本人は日付を見ても曜日が分からないので、必ず「11/16（月）」の形にする
  // （2026-11-19 本人指摘）。曜日は手で書かず機械で出す
  const bareDates = [...text.matchAll(/(?<![\d/.])(1[0-2]|0?[1-9])\/(3[01]|[12]\d|0?[1-9])(?![\d/]|\s*[（(][月火水木金土日])/g)].map((m) => m[0]);
  if (bareDates.length) {
    warnings.push(
      `曜日の無い日付が${bareDates.length}件（例:「${[...new Set(bareDates)].slice(0, 3).join('」「')}」）。「11/16（月）」の形にし、曜日は機械で出す`,
    );
  }
  // 助数詞（件・枚）を名詞として単独で使った形。「件の列」「件を出す」「次の枚」「枚を足す」は日本語として誤り
  // （2026-11-14 本人指摘）。「3件」「1枚」のように数を伴う形と、「案件」「用件」などの熟語は対象外
  const counterNoun = text.match(
    /(?:^|[\s、。「（]|[のなるた])枚[をがはにのへ」]|(?:^|[\s、。「（])件[をがはにのへと」]|[るた]件[をがはにだ]/g,
  );
  if (counterNoun) {
    warnings.push(
      `助数詞の「件」「枚」を名詞として単独で使っている: ${[...new Set(counterNoun.map((x) => x.trim()))].slice(0, 5).join('・')}。「用件」「依頼」「ページ」「スライド」「カード」など名詞で書く`,
    );
  }
  // 見出し・カードの題に括弧書きを足した形。題がごちゃつく（2026-11-14 本人指摘「タイトルの後に括弧書きでごちゃごちゃ」）
  const parenHeads = [...body.matchAll(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi)]
    .map((m) => m[2].replace(/<[^>]+>/g, '').replace(/[（(][月火水木金土日祝・]+[）)]/g, '').trim())
    .filter((t) => /[（(]/.test(t));
  if (parenHeads.length) {
    warnings.push(
      `見出し・カードの題に括弧書きが${parenHeads.length}件（例:「${parenHeads[0].slice(0, 24)}…」）。` +
        '題は短い名詞句1つにして、補足は本文で言う',
    );
  }
  // 段落の長さ。日本語の地の文は段落で流して書き、長くなりすぎたら段落を分ける。
  // 1文ごとに改行（<br>・display:block の .sent）する書き方は、まとまりが崩れて読みにくい（2026-11-28 本人指摘「一行ずつ全部改行してキモい」）。
  // 以前は「2文以上を改行なしでつないだ60字以上」を ⚠ にしていて、それが1文ごとの改行を強いていた。
  const countEnds = (s) => {
    let depth = 0, ends = 0;
    [...s].forEach((ch, i) => {
      if ('「（(『【'.includes(ch)) depth++;
      else if ('」）)』】'.includes(ch)) depth = Math.max(0, depth - 1);
      else if (ch === '。' && depth === 0 && s.slice(i + 1).trim()) ends++;
    });
    return ends + 1;
  };
  const blocks = [...body.replace(/<svg[\s\S]*?<\/svg>/gi, '').matchAll(
    /<(p|li|td|dd|span class="d")\b[^>]*>((?:(?!<\/?(?:p|li|td|dd|ul|ol|div)\b)[\s\S])*)/gi,
  )].map((m) => m[2]);
  const longParas = blocks
    .map((h) => h.replace(/<[^>]+>/g, '').trim())
    .filter((t) => t.length > 220 || countEnds(t) >= 5);
  if (longParas.length) {
    warnings.push(
      `長すぎる段落が${longParas.length}件（例:「${longParas[0].slice(0, 18)}…」）。` +
        '1段落は2〜4文・220字までを目安に、話題が変わる所で段落を分ける',
    );
  }
  const sentBlock = /\.sent\s*\{[^}]*display\s*:\s*block/i.test(html);
  const perLine = blocks.filter((h) => {
    const brAfterEnd = (h.match(/。\s*<br\s*\/?>/gi) || []).length;
    const sents = sentBlock ? (h.match(/<span class="sent">/gi) || []).length : 0;
    return brAfterEnd >= 2 || sents >= 3;
  });
  if (perLine.length) {
    warnings.push(
      `1文ごとに改行した段落が${perLine.length}件。文を改行で並べず、段落の中で普通につないで書く` +
        '（.sent の display:block や「。」のあとの <br> をやめる）',
    );
  }
  // 問いの形（〜か・〜ですか・〜ますか）で終えているのに「？」が無い文。AIが書いた確認項目の決まった特徴
  // （2026-11-15 本人指摘「問いかけにしているのに、はてなマークをつけないとAI臭い」）。
  // 「ほか」「わずか」「いくつか」のように「か」で終わる語は除く
  const noQ = [...new Set(
    body.replace(/<(style|script|svg)[\s\S]*?<\/\1>/gi, '').split(/<[^>]+>/)
      .map((t) => t.trim())
      .filter((t) => /[぀-ヿ一-鿿]/.test(t) && /か$/.test(t)
        && !/(?:ほ|わず|いくつ|確|静|何|どこ|誰|いつ|なに|どれ|ばか|しか|豊|細|鮮|速|愚|穏|僅|浅)か$/.test(t)),
  )];
  if (noQ.length) {
    warnings.push(
      `問いの形なのに「？」が無い文が${noQ.length}件（例:「${noQ[0].slice(-20)}」）。問いなら「？」を付け、付けないなら言い切る`,
    );
  }
  // writing-guide 最頻出パターン8：箇条書きの行頭を「太字ラベル＋コロン」で始める型
  const labelColon = body.match(/<li[^>]*>\s*<(b|strong)>[^<]{1,30}[：:]\s*<\/\1>/gi);
  if (labelColon) {
    warnings.push(
      `箇条書きの行頭が「太字ラベル＋コロン」の行が${labelColon.length}件。ラベルを外し、` +
        'ほかの項目と同じ粒度の1文で書き直す（writing-guide 最頻出パターン8）',
    );
  }
  // 節がビジーになる型：長い表・長い箇条書き。kb-html-briefing「1つの箱・1つのセルに、
  // 同じ重さの項目を4つ以上並べない」。カテゴリの箱（1箱3項目まで）か図に組み直す
  const sections = body.split(/<section\b/i).slice(1);
  // 図が節の半分以上に無いページは「ビジュアルが少ない」と差し戻される（2026-11-13）。
  // 図0枚の不合格だけでは、図2〜3枚で残りを文字のカードで組んだページが素通りする
  const noFigure = sections
    .filter((sec) => !HAS_FIGURE.test(sec))
    .map((sec, i) => (sec.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? `節${i + 1}`).replace(/<[^>]+>/g, '').trim().slice(0, 16));
  if (sections.length >= 3 && noFigure.length * 2 >= sections.length) {
    warnings.push(
      `図の無い節が${sections.length}節中${noFigure.length}節（${noFigure.join('・')}）。` +
        'kb-html-briefing「図は節ごとに1枚」。カードや箇条書きの中身を、流れ・対比・内訳の図に組み直す',
    );
  }
  // 節に図が1枚あっても、その下の小見出し（h3）が文字だけで続くと「図が上にしかない」と差し戻される（2026-11-23）。
  // 本文が200字を超える h3 の塊のうち、図の無いものが半分以上なら名指しする
  const topics = sections.flatMap((sec) => sec.split(/<h3\b/i).slice(1));
  const textTopics = topics.filter((tp) => tp.replace(/<(svg|figure)[\s\S]*?<\/(svg|figure)>/gi, '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').length > 200);
  const bareTopics = textTopics.filter((tp) => !HAS_FIGURE.test(tp));
  if (bareTopics.length >= 3 && bareTopics.length * 2 >= textTopics.length) {
    const names = bareTopics.slice(0, 4).map((tp) => tp.replace(/^[^>]*>/, '').split(/<\/h3>/i)[0].replace(/<[^>]+>/g, '').trim().slice(0, 14));
    warnings.push(
      `図の無い小見出しが${textTopics.length}件中${bareTopics.length}件（例:${names.join('・')}）。` +
        'kb-html-briefing「図と説明の文は、節ごとに対で置く」は小見出しの単位でも同じ。話題ごとに図を1枚置き、長い箇条は畳む',
    );
  }
  // 逆向きの偏り：図を置いた節に説明の文が無い（2026-11-13「ビジュアル多すぎてテキストが少なすぎる」）。
  // 図の外の本文（見出しを除く）が短い節を名指しする。図は文の代わりではなく、文と対で置く
  const thin = sections
    .filter((sec) => HAS_FIGURE.test(sec))
    .filter((sec) => {
      const prose = sec
        .replace(/<(svg|figure|h2|h3|span class="eyebrow")[\s\S]*?<\/(svg|figure|h2|h3|span)>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/\s+/g, '');
      return prose.length < 150;
    })
    .map((sec, i) => (sec.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? `節${i + 1}`).replace(/<[^>]+>/g, '').trim().slice(0, 16));
  if (thin.length) {
    warnings.push(
      `図はあるが説明の文が150字未満の節: ${thin.join('・')}。図が何を示し、そこから何が言えるかを2〜4文の段落で添える`,
    );
  }
  const sameShape = sameShapeFigureCount(html);
  if (sameShape) {
    warnings.push(
      `同じ形の図が${sameShape}枚（要素の並びが同じ）。図の形は中身で選ぶ：数字の大小は0から伸びる棒、` +
        '流れは矢印でつないだ箱、範囲や期間は帯、対比だけ左右の箱。1ページで同じ型を繰り返さない',
    );
  }
  const { total: figTotal, boxOnly } = boxOnlyFigureStats(html);
  if (figTotal >= 3 && boxOnly * 2 > figTotal) {
    warnings.push(
      `箱と矢印だけの図が${figTotal}枚中${boxOnly}枚。箇条書きを枠で囲んだだけの図は読む量を減らさない。` +
        '図ごとに答える問いを決め、関所・2軸マップ・時間軸・推移と上限線・経路図・入れ子・ふるいから型を選ぶ' +
        '（kb-html-briefing「問いから図の型を選ぶ」、部品は npm run fig）',
    );
  }
  const bigNum = bigNumberFigures(html);
  if (bigNum) {
    warnings.push(
      `数字1つを特大の文字で出す図が${bigNum}枚。この型は廃止した（本人が好まない）。` +
        '数字は本文の文で書くか、比べる相手のある棒・推移と上限線の図にする',
    );
  }
  const wordy = wordyFigures(html);
  if (wordy.length) {
    warnings.push(
      `図の中の文字が${FIGURE_TEXT_LIMIT}字を超える図が${wordy.length}枚（最大${Math.max(...wordy)}字）。` +
        '説明の文は図の外の段落へ出し、図には位置・量・通り道で意味を持たせる',
    );
  }
  // 上限側：図の後ろに段落が2つ以上続くと文字が多すぎる（同日「画像1つあたり段落2つはでかい」）。
  // 図1枚につき説明は段落1つ（2〜3文）まで
  const heavy = [];
  for (const m of body.matchAll(/<\/figure>((?:\s*(?:<!--[\s\S]*?-->\s*)*<p\b(?![^>]*class="(?:note|lead)")[^>]*>[\s\S]*?<\/p>)+)/gi)) {
    const paras = (m[1].match(/<p\b/gi) ?? []).length;
    if (paras >= 2) heavy.push(`${sectionTitleAt(body, m.index)}（${paras}段落）`);
  }
  if (heavy.length) {
    warnings.push(
      `図の後ろの説明が2段落以上: ${heavy.join('・')}。図1枚につき段落1つ（2〜3文）に縮める`,
    );
  }
  sections.forEach((sec, i) => {
    const title = (sec.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i)?.[1] ?? `節${i + 1}`)
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, 24);
    for (const tbody of sec.match(/<tbody[\s\S]*?<\/tbody>/gi) ?? []) {
      const rows = (tbody.match(/<tr\b/gi) ?? []).length;
      if (rows >= 10) {
        warnings.push(
          `「${title}」に${rows}行の表。カテゴリごとの箱（1箱3項目まで）か図に組み直す`,
        );
      }
    }
    // 1日の時間割を「時刻｜やること」の表で組んでいる（2026-11-19 本人指摘「スケジュールはなんでいつも通りグラフィカルにしてくれない」）。
    // 時刻と行動は、横の時間軸に行動の帯を置いた図＋縦のタイムライン（.tl）で描く
    const timeRows = (sec.match(/<tr\b[^>]*>\s*<td\b[^>]*>(?:<[^>]+>)*\s*(?:[月火水木金土日]\s*)?\d{1,2}:\d{2}/gi) ?? []).length;
    if (timeRows >= 4) {
      warnings.push(
        `「${title}」で時刻から始まる表の行が${timeRows}行。時間割は表にせず、時間軸の図（行動の帯）と縦のタイムラインで描く`,
      );
    }
    for (const list of sec.match(/<(ul|ol)\b[\s\S]*?<\/\1>/gi) ?? []) {
      const items = (list.match(/<li\b/gi) ?? []).length;
      // 1つの箇条書きは2〜3項目まで。4項目を超えると読まれなくなる（2026-11-15 本人指摘。以前は8項目から）
      if (items >= 4) {
        warnings.push(
          `「${title}」に${items}項目の箇条書き。2〜3項目に絞るか、項目をまとめ直す。分けられるならカテゴリの箱にし、流れなら図にする`,
        );
      }
    }
  });
  // 判断を仰ぐ件が3件以上あるのに、画面で選ぶ部品が無い（2026-11-13「判断のたびにチャットへ1件ずつ書きに行き、
  // また読みに戻るのを繰り返させるな。1件ずつボタンを押して、最後にまとめてコピーで送れるように」）。
  // 読む→その場で押す→末尾で1回送る、の流れを持たないページを名指しする
  const asks = (text.match(/決めること|次の一手|採否|判断して|どうするか/g) ?? []).length;
  if (asks >= 3 && !/<button\b|type=["']?(radio|checkbox)/i.test(body)) {
    warnings.push(
      `判断を仰ぐ件が${asks}件あるのに、選ぶボタンが無い。各件に選択ボタン（＋任意のコメント欄）を置き、` +
        '末尾に「まとめてコピー」を置く（kb-html-briefing の references/decision-pages.md）',
    );
  }
  // 短いカードを1列で縦に積んでいる（2026-11-15「質問のカードの節は2カラムに」）。PCで横が余り、
  // 縦に長くなる。既定の .grid は PC で2列・スマホで1列になるので、1列の指定は外す
  for (const m of body.matchAll(/<div class="grid one"[^>]*>([\s\S]*?)<\/section>/g)) {
    const cards = (m[1].match(/<div class="card[ "]/g) ?? []).length;
    if (cards >= 2) {
      warnings.push(
        `カード${cards}枚を1列（grid one）で縦に積んでいる。class="grid" にしてPCで2列に並べる` +
          '（1列にしてよいのは、1枚に表や長い本文が入るときだけ。kb-html-briefing「本文の決まり」）',
      );
    }
  }
  // 1枚のカードに文章を詰め込んでいる（2026-11-20「1つの箱の中に情報量が詰まりすぎ。サブセクションに分けて、
  // 表・強調・図で、細かい文を読まなくて済むように」）。カードは題と2文までの短い説明の器にする
  const dense = denseCards(html);
  if (dense.length) {
    warnings.push(
      `本文が120字を超えるカードが${dense.length}枚（例:「${dense[0]}」）。カードは2文までにし、` +
        'それ以上は h3 の小見出しに格上げして、表・マーカー・図で分ける（kb-html-briefing「本文の決まり」）',
    );
  }
  const darkText = darkFaceTextCount(html);
  if (darkText) {
    warnings.push(
      `濃い面の上に白くない文字が ${darkText} 件。.s-deep・.s-ink の上の文字は class="on-deep" にする` +
        '（.on-dark のような brief.css に無いクラスは黒になる）',
    );
  }
  const unknown = undefinedClasses(html);
  if (unknown.length) {
    warnings.push(
      `定義の無いクラスが ${unknown.length} 個（${unknown.slice(0, 5).join('・')}）。何も塗られないので、` +
        'brief.css にある名前へ直すか、ページの <style> に文字色と背景色を同じ1ブロックで足す（kb-html-briefing「CSSを足すときの5原則」）',
    );
  }
  const flat = flatFigureCount(html);
  if (flat) {
    warnings.push(
      `濃い面の無い図が ${flat} 枚。主役の箱を .s-deep（濃いグラデーション）か .s-ink（濃い単色）で塗り、段階は .s-1〜.s-4、` +
        '脇役は .s-tile にして縁取りの線を外す（kb-html-briefing modern-layout.md「図の部品」）',
    );
  }
  return warnings;
}

// 相対パスの画像が実在するか。ファイル名の数字の桁（pdftoppm の p09 と p9 など）を
// 取り違えると、ビルドは通って共有くんで画像だけ割れる。
function missingImages(html, file) {
  const dir = path.dirname(path.resolve(file));
  const srcs = [...html.matchAll(/<img[^>]*\ssrc="([^"]+)"/gi)].map((m) => m[1]);
  return srcs
    .filter((src) => !/^(https?:|data:|\/)/i.test(src))
    .filter((src) => !existsSync(path.join(dir, decodeURI(src))))
    .map((src) => `画像が見つからない: ${src}`);
}

// 外のサーバーの画像は、共有くんの配信の CSP（img-src は自分のドメインだけ）で必ず割れる。
// 手元の撮影には CSP が掛からないので、描画の確認では気づけない。画像はページの隣へ保存して相対パスで参照する。
// <meta property="og:image"> は CSP の対象外なので見ない。
export function externalImageErrors(html) {
  const body = html.replace(/<head[\s\S]*?<\/head>/i, '');
  const urls = [
    ...[...body.matchAll(/<(?:img|source|image)\b[^>]*\s(?:src|srcset|href)="(https?:[^"]+)"/gi)].map((m) => m[1]),
    ...[...html.matchAll(/url\(\s*["']?(https?:[^"')]+)/gi)].map((m) => m[1]),
  ];
  const uniq = [...new Set(urls)];
  if (uniq.length === 0) return [];
  return [`外のサーバーの画像が ${uniq.length} 件ある（例：${uniq[0]}）。共有くんの CSP で表示されないので、ページの隣へ保存して相対パスで参照する`];
}

// 登壇・講演案件のページ（tasks/speaking*/・talks/ 配下）は、冒頭に案件ヘッダーを置く。
// 公式サイト掲載のタイトル・概要（原文）と出典URLが無いと、提案が良いかを本人が判断できない。
// 相手へそのまま渡す提出物の再現ページだけ <meta name="brief-case" content="none"> で外す。
export function caseHeaderErrors(html, file = '') {
  if (!/[\/](speaking[^\/]*|talks)[\/]/.test(file)) return [];
  if (/<meta\s+name=["']brief-case["']\s+content=["']none["']/i.test(html)) return [];
  const errors = [];
  if (!html.includes('公式サイト掲載')) {
    errors.push('登壇案件のページに「公式サイト掲載の内容」（公式タイトル・概要の原文）が無い。kb-html-briefing「登壇・講演案件のページは、冒頭に『案件ヘッダー』を置く」を読む');
  }
  if (!/出典[^<]{0,40}<a\s[^>]*href="https?:/.test(html) && !/出典[：:]\s*https?:/.test(html)) {
    errors.push('登壇案件のページに公式ページの出典リンク（「出典：<a href=…>」）が無い');
  }
  return errors;
}

// 画像は CSS で幅だけ縮めると、<img height="…"> の高さが残って縦に引き伸ばされる（2026-11-15、
// スクリーンショットが細長く崩れて差し戻された）。高さ属性つきの画像を CSS で縮めるなら height:auto を一緒に書く。
export function imageAspectErrors(html) {
  const body = html.split('<body')[1] ?? html;
  const imgs = [...body.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]).filter((t) => /\sheight=["']?\d/i.test(t) && !/height\s*:\s*auto/i.test(t));
  if (!imgs.length) return [];
  const css = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => /(^|[\s,>+~])img\b/i.test(sel));
  const sizes = rules.some(([, , d]) => /(^|;)\s*(max-)?width\s*:/i.test(d));
  // height:auto か、アイコンのように CSS で高さも決めていれば崩れない
  const auto = rules.some(([, , d]) => /(^|;)\s*height\s*:/i.test(d));
  if (!sizes || auto) return [];
  return [`画像 ${imgs.length} 枚に height 属性があり、CSS で幅だけ縮めているので縦に引き伸ばされる。img の規則に height:auto を足す`];
}

/** IT用語を自作の日本語へ置き換えた呼び名。毎回同じ指摘を受けているので警告ではなく不合格にする（2026-11-25）。
 *  語の一覧は personal/marp/tools/check-ai-smell.py の「和訳した用語」とそろえる */
export function coinedTermErrors(html) {
  const text = html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ');
  const wayaku = text.match(/指紋|記録帳|来歴|読み替え|読み替える|切り口|作り置き|縦に積|横に並ん|積み直|星[型形]|スター型|名前のテーブル|数字のテーブル|取り込みの係|素性の札|(?<![車出天])窓(?![口側際辺])|試し読み|足し上げ|足し込|事実の表/g);
  return wayaku ? [`IT用語を自作の日本語へ置き換えた呼び名が${wayaku.length}件（例:「${[...new Set(wayaku)].slice(0, 5).join('・')}」）。ハッシュ値・ファクトテーブル・ディメンションテーブル・マテリアライズドビュー・縦持ちへの変換（unpivot）のように、技術用語で書き、やさしい説明は別の文で添える（writing-guide）`] : [];
}

/** 1ページ分の検査結果。CLI と publish（build.mjs の警告）が同じ判定を使う */
/** ローカルのファイル・フォルダの置き場を、コピーボタンの部品（.localpath）の外へ書き流していないか。
 *  本人はフォルダツリーをたどれないので、置き場を書くときは必ず「フォルダ名をコピー」ボタンを付ける
 *  （kb-html-briefing の references/local-file-link.md）。
 *  コマンドの例（pre）・script・style・コメントの中は見ない */
export function localPathErrors(html) {
  const body = (html.split(/<body[^>]*>/i)[1] ?? html)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script|pre)\b[\s\S]*?<\/\1>/gi, '');
  const errors = [];
  for (const m of body.matchAll(/<div class="localpath">([\s\S]*?)<\/div>\s*(?:<p class="lp-hint">[\s\S]*?<\/p>\s*)?<\/div>/g)) {
    if (!/<button[^>]*\sdata-copy="[^"]+"/.test(m[1])) errors.push('.localpath の部品に data-copy のボタンがありません（フォルダ名をコピーできない）');
  }
  const rest = body.replace(/<div class="localpath">[\s\S]*?<\/div>\s*(?:<p class="lp-hint">[\s\S]*?<\/p>\s*)?<\/div>/g, '')
    .replace(/<[^>]+>/g, ' ');
  const paths = [...rest.matchAll(/(?:~\/|\/Users\/[^\/\s]+\/)[^\s<>「」（）、。]*/g)].map((x) => x[0]);
  if (paths.length) {
    errors.push(`ローカルの置き場が${paths.length}件、コピーボタンなしで書かれています（例:「${paths[0]}」）。`
      + '<div class="localpath"> の部品にし、data-copy にフォルダ名（Spotlight で1件に絞れる名前）を入れる（kb-html-briefing references/local-file-link.md）');
  }
  return errors;
}

/** コピーボタンの名前を Spotlight に投げて、パス欄の物が1件だけ当たるか（Mac の CLI 検査だけで見る。build では呼ばない）。
 *  本人はボタンでコピーした名前を ⌘Space に貼って Enter で開くので、0件・複数件・別の物が当たると Finder が開かない。
 *  よくある外れ方は、シンボリックリンク（Spotlight は名前で拾わない）、.noindex の中、scripts のようなありふれた名前 */
/** Finder エイリアス（中身が bookmark データ）なら指し先の絶対パスを返す。エイリアスでなければ null */
function aliasTarget(file) {
  try {
    const head = Buffer.alloc(16);
    const fd = openSync(file, 'r');
    try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
    if (head.toString('latin1', 0, 4) !== 'book' || head.toString('latin1', 8, 12) !== 'mark') return null;
    const js = "ObjC.import('Foundation');function run(a){const r=$.NSURL.URLByResolvingAliasFileAtURLOptionsError($.NSURL.fileURLWithPath(a[0]),0,null);return r.isNil()?'':ObjC.unwrap(r.path)}";
    const out = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', js, file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }).trim();
    return out ? out.normalize('NFC') : null;
  } catch { return null; }
}

export function spotlightErrors(html, { mdfind = '/usr/bin/mdfind' } = {}) {
  if (process.platform !== 'darwin' || !existsSync(mdfind)) return [];
  const body = (html.split(/<body[^>]*>/i)[1] ?? html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script|pre)\b[\s\S]*?<\/\1>/gi, '');
  const errors = [];
  const fix = 'kb-html-briefing references/local-file-link.md「名前の選び方」';
  for (const block of body.matchAll(/<div class="localpath">([\s\S]*?)<\/div>\s*(?:<p class="lp-hint">[\s\S]*?<\/p>\s*)?<\/div>/g)) {
    const code = block[1].match(/<code>([\s\S]*?)<\/code>/);
    const copy = block[1].match(/\sdata-copy="([^"]+)"/);
    if (!code || !copy) continue;
    const shown = code[1].replace(/<[^>]+>/g, '').trim().replace(/&amp;/g, '&');
    const name = copy[1].replace(/&amp;/g, '&');
    if (shown.includes('…')) continue; // 部品の書き方の見本（~/…/フォルダ名）
    const full = shown.replace(/^~(?=\/)/, homedir()).replace(/\/+$/, '').normalize('NFC');
    let hits;
    try {
      // kMDItemFSName == 'ありのままの名前' は、登録済みでも0件を返す名前がある（年月と空白を含むフォルダ名で実測）。
      // ⌘Space と同じ名前の検索（-name）で引いてから、名前がちょうど一致する物だけを数える
      // 逆に -name は「….md」のような名前で、登録済みでも0件を返すことがある（実測）。両方で引いて合わせる
      const want = name.normalize('NFC');
      const run = (args) => execFileSync(mdfind, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
      const byName = run(['-name', name]);
      const byFsName = run([`kMDItemFSName == "${name.replace(/(["\\*])/g, '\\$1')}"`]);
      const all = [...new Set(`${byName}\n${byFsName}`.split('\n').filter(Boolean).map((h) => h.normalize('NFC')))];
      const exact = all.filter((h) => path.basename(h) === want);
      // 拡張子を省いた名前でも ⌘Space は同じファイルを出す。ちょうど一致する物が無いときだけ、拡張子を除いて比べる
      hits = exact.length ? exact : all.filter((h) => path.basename(h, path.extname(h)) === want);
    } catch { continue; }
    let isLink = false;
    try { isLink = lstatSync(full).isSymbolicLink(); } catch { /* 無い */ }
    // Spotlight は濁点・半濁点を分解した形（NFD）で返すことがあるので、比べる前に NFC へそろえる
    const real = (f) => { try { return realpathSync(f).normalize('NFC'); } catch { return f.normalize('NFC'); } };
    // 1件だけ当たり、それがパス欄の物かその親フォルダなら開ける（親を開けばパス欄の物はその中にある）。
    // パス欄が ~ や / で始まらない書き方なら、1件に絞れているかだけを見る
    const absolute = full.startsWith('/');
    // 当たった1件が Finder エイリアスなら、その指し先で比べる（~/Documents に置いたエイリアスで .noindex や見えない場所を開く形）
    const opens = (t) => t === full || real(t) === real(full) || `${full}/`.startsWith(`${t}/`) || `${real(full)}/`.startsWith(`${real(t)}/`);
    if (hits.length === 1 && (!absolute || opens(hits[0]) || opens(aliasTarget(hits[0]) ?? hits[0]))) continue;
    let why;
    if (hits.length === 0) {
      why = isLink ? 'パス欄の物がシンボリックリンクで、Spotlight は名前で拾いません。Finder エイリアスに作り直す（osascript -l JavaScript <エンジン>/scripts/make-alias.js <指し先> <エイリアス>）'
        : /\.noindex(\/|$)/.test(real(full)) ? '.noindex の中なので Spotlight に出ません。~/Documents に Finder エイリアスを作り、その名前を渡す'
          : existsSync(full) ? 'Spotlight の登録待ちか対象外の場所です。mdimport で登録するか、置き場を見直す' : 'パス欄の物がありません';
    } else if (hits.length > 1) {
      why = `${hits.length}件当たります。Spotlight で1件に絞れる名前（親フォルダの固有の名前など）に変える`;
    } else {
      why = `別の物（${hits[0]}）が当たります。パス欄と同じ物が1件だけ当たる名前に変える`;
    }
    errors.push(`コピーボタンの「${name}」を Spotlight で引くと Finder で開けません: ${why}（${fix}）`);
  }
  return errors;
}

/** カードの題を h4 以外（h3・h2・p の太字など）で書いていないか。
 *  既定の CSS がカードの題に当てるのは .card>h4 だけで、h3 を入れると本文の小見出しの形（左の色線つき）で出て、
 *  いつものカードの見た目から外れる */
export function cardHeadingErrors(html) {
  const body = (html.split(/<body[^>]*>/i)[1] ?? html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(style|script|pre)\b[\s\S]*?<\/\1>/gi, '');
  const bad = [...body.matchAll(/<div class="card(?:\s[^"]*)?"[^>]*>\s*<(h[1-36])\b[^>]*>([\s\S]*?)<\/\1>/g)];
  // カード1枚ずつ、題の直後が .card-body でないもの（本文が枠の端にくっつく。ページに1つでも card-body があると上の検査を通っていた）
  const bare = [...body.matchAll(/<div class="card(?:\s[^"]*)?"[^>]*>\s*<h4\b[^>]*>((?:(?!<\/h4>)[\s\S])*)<\/h4>\s*(?!<div class="card-body)<(?!\/div>)/g)];
  const out = bare.length ? [`本文が .card-body に入っていないカードが${bare.length}枚（例:「${bare[0][1].replace(/<[^>]+>/g, '').trim().slice(0, 20)}」）。スマホで文字が枠の端にくっつくので <div class="card"><h4>題</h4><div class="card-body">…</div></div> の形にする`] : [];
  return bad.length ? [...out, `カードの題が h4 以外で${bad.length}件（例:「${bad[0][2].replace(/<[^>]+>/g, '').trim().slice(0, 20)}」が <${bad[0][1]}>）。<div class="card"><h4>題</h4><div class="card-body">…</div></div> の形にする`] : out;
}

/** 図が url(#id) で参照する定義（グラデ・影）がページに無いか。
 *  定義が無いと塗りが空になり、濃い面に置いた白い文字が背景に溶けて読めなくなる */
export function missingRefErrors(html) {
  const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map((m) => m[1]));
  const body = (html.split(/<body[^>]*>/i)[1] ?? '');
  const refs = [...new Set([...body.matchAll(/url\(#([\w-]+)\)/g)].map((m) => m[1]))].filter((r) => !ids.has(r));
  return refs.length ? [`図が参照する定義がページに無い: ${refs.map((r) => '#' + r).join('、')}。塗りが空になり文字が消える。fill="url(#…)" を直書きせず class="s-deep" などの部品で塗り、定義 <svg class="brief-defs"> は雛形（npm run new:page）から入れる`] : [];
}

export function briefIssues(html, file) {
  return {
    errors: [...checkBriefStyle(html, file), ...figureErrors(html), ...emptyFigureErrors(html), ...narrowFigureErrors(html), ...contextErrors(html, path.resolve(file)), ...originalMessageErrors(html), ...nowrapCellErrors(html),...caseHeaderErrors(html, path.resolve(file)), ...missingImages(html, file), ...externalImageErrors(html), ...imageAspectErrors(html), ...coinedTermErrors(html), ...localPathErrors(html), ...cardHeadingErrors(html), ...missingRefErrors(html)],
    warnings: styleWarnings(html),
  };
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('使い方: npm run check:brief-style -- <HTMLファイル> [...]');
    process.exitCode = 2;
    return;
  }

  let failed = false;
  for (const file of files) {
    const html = readFileSync(file, 'utf8');
    const issues = briefIssues(html, file);
    const errors = [...issues.errors, ...spotlightErrors(html)];
    const { warnings } = issues;
    if (errors.length === 0) {
      console.log(`OK ${file}`);
    } else {
      failed = true;
      console.error(`NG ${file}`);
      for (const error of errors) console.error(`  - ${error}`);
    }
    for (const warning of warnings) console.log(`   ⚠ ${warning}`);
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

/** 本文（card-body）の文字数が上限を超えるカードの題を返す */
export function denseCards(html) {
  const out = [];
  for (const m of html.matchAll(/<div class="card[ "][^>]*>\s*<h4>([\s\S]*?)<\/h4>\s*<div class="card-body">([\s\S]*?)<\/div><\/div>/g)) {
    const text = m[2].replace(/<[^>]+>/g, '').replace(/\s+/g, '');
    if (text.length > 120) out.push(m[1].replace(/<[^>]+>/g, '').trim());
  }
  return out;
}

/** .table-wrap・.card のどちらの中にも無い <table> の数 */
export function bareTables(html) {
  const body = (html.split(/<body\b/i)[1] ?? html).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const stack = [];
  let bare = 0;
  for (const m of body.matchAll(/<(\/?)(div|section|figure|table)\b([^>]*)>/gi)) {
    const [, close, tag, attrs] = m;
    if (close) { stack.pop(); continue; }
    if (tag.toLowerCase() === 'table') {
      if (!stack.some((cls) => /\b(table-wrap|card)\b/.test(cls))) bare++;
    }
    stack.push(attrs.match(/class\s*=\s*"([^"]*)"/i)?.[1] ?? '');
  }
  return bare;
}
