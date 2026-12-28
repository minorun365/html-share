// 一覧で、そのまま読む・使うページ（スライド・本のゲラ・しおり・下書き）を報告や検討のページと見分けられるよう、題の頭に印の絵文字を付ける。
// 台帳・索引・<title> のどこで題を決めても、build.mjs が最後にここを通すので、新しいページにも既存のページにも同じ印が付く。
export const TITLE_MARKS = { slide: '🖥️', book: '📖', trip: '🎒', draft: '📝' };
// 前に使っていた印（🎞️）も含む。付け直すときに外して、印が2つ並ばないようにする
const OLD_MARKS = /^(?:\s*(?:🎞|🖥|📖|🎒|📝)\uFE0F?\s*)+/u;

// ── スライドを縦スクロールで読むページ（<デッキ>.present.html・<デッキ>-scroll.html・<デッキ>-mobile.html）──
const PRESENT = /\.present\.html$/i;
const SCROLL_FILE = /-(scroll|mobile)\.html$/i;
// 1枚ずつ焼いた画像を slides/01.jpg のように並べる形。ファイル名だけで決めると、画像を並べた別のページまで拾うため
const SLIDE_IMAGE = /<img\b[^>]*\bsrc\s*=\s*["'][^"']*slides\/\d+\.(?:jpe?g|png|webp)/i;

// ── 本のゲラ・原稿 ──
// reader/index.html（ゲラを読む画面）、<名前>-gera-<日付>.html、gera-scroll-<日付>.html、first-draft-<日付>.html
const BOOK_FILE = /(?:^|\/)(?:reader\/index|(?:[^/]*-)?gera(?:-scroll)?(?:-\d{4}-\d{2}-\d{2})?|first-draft(?:-\d{4}-\d{2}-\d{2})?)\.html$/i;
// 題の最後の区切りが「ゲラ」などで終わるもの。「◯◯のゲラ｜見出しの付け直し」はゲラについての報告なので付けない
const BOOK_TITLE = /(?:ゲラ|ゲラ見開き|見本原稿)$/;

// ── しおり・下書き ── 題を「｜」で区切ったどれかが、その語で終わるもの（後ろに日付・括弧書きが付くのは可）
const TAIL = '(?:\\s*(?:（[^）]*）|\\d{1,2}\\/\\d{1,2}(?:（.）)?|\\S+編))*$';
const TRIP = new RegExp(`しおり${TAIL}`);
const DRAFT = new RegExp(`(?:プレビュー|下書き|本文ドラフト)${TAIL}`);

/** ページの種類（slide・book・trip・draft）。どれでもなければ null */
export function titleKind(title, relPath, html = '') {
  if (PRESENT.test(relPath) || (SCROLL_FILE.test(relPath) && SLIDE_IMAGE.test(html))) return 'slide';
  const parts = String(title ?? '').replace(OLD_MARKS, '').split(/[｜|]/).map((part) => part.trim()).filter(Boolean);
  if (BOOK_FILE.test(relPath) || BOOK_TITLE.test(parts.at(-1) ?? '')) return 'book';
  if (parts.some((part) => TRIP.test(part))) return 'trip';
  if (parts.some((part) => DRAFT.test(part))) return 'draft';
  return null;
}

/** 題の頭に印を付ける。古い印や重なった印は外してから1つだけ付ける（載せ直しで印が重ならないように） */
export function markTitle(title, relPath, html) {
  const t = String(title ?? '');
  const kind = titleKind(t, relPath, html);
  // 絵文字と題のあいだは半角スペース1つ
  return kind ? `${TITLE_MARKS[kind]} ${t.replace(OLD_MARKS, '')}` : t;
}
