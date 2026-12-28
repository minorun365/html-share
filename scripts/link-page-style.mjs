// 配るときに、ページへ埋め込まれた既定スタイルシート（page-style/brief.css）を、共有くんが配る1本への参照へ置き換える。
//
// 元の HTML は書き換えない（手元で開く・検査するときは埋め込みのまま読める）。置き換えるのは S3 へ置く写しだけ。
// こうすると、既定スタイルシートを直したときに全ページを送り直さずに済む（/brief.css の1ファイルを差し替える）。
// instance.json の linkPageStyle が true のインスタンスだけで働く。
//
// 埋め込みの見分け方は refresh-brief-css.mjs と同じ：いまの版・古い版（page-style/history/）の完全一致、
// それ以外は先頭と「ここまで」の印で囲った範囲。見分けられないページと v1 のページには触らない。
// 古い版を埋め込んだページも、配る写しではいまの版を読む（refresh-brief-css.mjs で差し替えたのと同じ見た目になる）。
import { hasMarker, NO_MARKER, plainBlockBoldCss } from './refresh-brief-css.mjs';

export const STYLE_URL = '/brief.css';
export const STYLE_LINK = `<link rel="stylesheet" href="${STYLE_URL}">`;
const START = '/* ══ 共有くんのページの既定スタイルシート v2';
const END = '/* ══ 共有くんのページの既定スタイルシート v2 ここまで ══ */';

/** 埋め込みの範囲 [開始, 終了) を返す。見つからなければ null */
function embeddedRange(html, versions) {
  for (const css of versions) {
    for (const text of [css, css.trim()]) {
      const at = text ? html.indexOf(text) : -1;
      if (at >= 0) return [at, at + text.length];
    }
  }
  const s = html.indexOf(START);
  const e = s < 0 ? -1 : html.indexOf(END, s);
  return s >= 0 && e >= 0 ? [s, e + END.length] : null;
}

/**
 * @param {string} html
 * @param {{ current: string, olds: string[] }} css いまの版と古い版の本文
 * @returns {{ status: 'linked'|'v1'|'unknown'|'already', html: string }}
 */
export function linkPageStyle(html, { current, olds }) {
  if (!/<html\b[^>]*\bdata-brief\s*=/i.test(html)) return { status: 'v1', html };
  if (html.includes(STYLE_LINK)) return { status: 'already', html };
  const range = embeddedRange(html, [current, ...olds]);
  if (!range) return { status: 'unknown', html };
  const styleOpen = html.lastIndexOf('<style', range[0]);
  const styleClose = html.indexOf('</style>', range[1]);
  // 埋め込みが <style> の中に無いページ（想定外の形）には触らない
  if (styleOpen < 0 || styleClose < 0 || html.slice(styleOpen, range[0]).includes('</style>')) return { status: 'unknown', html };
  const openEnd = html.indexOf('>', styleOpen) + 1;
  // ページ固有の規則は <style> に残し、参照をその前に置く（既定 → ページ固有の順を保つ）
  const own = plainBlockBoldCss(html.slice(openEnd, range[0]) + html.slice(range[1], styleClose)).trim();
  const rest = hasMarker(html.slice(...range)) ? own : `${NO_MARKER}\n${own}`.trim();
  const style = rest ? `${html.slice(styleOpen, openEnd)}\n${rest}\n</style>` : '';
  return {
    status: 'linked',
    html: `${html.slice(0, styleOpen)}${STYLE_LINK}${style ? `\n${style}` : ''}${html.slice(styleClose + '</style>'.length)}`,
  };
}
