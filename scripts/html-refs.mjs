/**
 * HTML の中から src / href の値を、実際のタグの内側にあるものだけ集める。
 *
 * HTML 全文を `src="…"` の正規表現で走査すると、報告書ページが載せている
 * 「コード例」を本物の参照と取り違える。エスケープは `<` `>` だけを変換するので、
 *
 *     &lt;script src="/page-list.js"&gt;
 *     &lt;img class="thumb" src="…/dxpo-2026.jpg" alt="…"&gt;
 *
 * のような例示は、属性の部分が生のタグとまったく同じ見た目で残るためである。
 * これを拾うと build が「画像等を配信できません（表示が崩れます）」と警告し続け、
 * 実際には何も壊れていないのに、直しようのない ⚠️ が毎回出る（2026-08-27 に2件解消）。
 *
 * そこで `<` から（引用符の中を除いた）`>` までを1つのタグとみなし、その内側だけを見る。
 * 例示のコードは本文テキストであってタグの外なので、構造的に混ざらなくなる。
 *
 * build.mjs（配信するアセットの決定）と test-html-refs.mjs（回帰テスト）が使う。
 */

const ATTR_RE = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;

/** `<` で始まり、引用符の外側の `>` で終わる範囲を順に返す */
function* tagsOf(html) {
  // 終了タグ（`/`）とコメント（`!`）も範囲として扱う。属性は持たないが、
  // 走査の起点から外すと「タグの外」の判定がずれるため、従来の挙動に合わせる。
  const start = /<[a-zA-Z/!][^\s>]*/g;
  let match;
  while ((match = start.exec(html)) !== null) {
    let i = start.lastIndex;
    let quote = null;
    while (i < html.length) {
      const c = html[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
      i += 1;
    }
    yield html.slice(match.index, i);
    start.lastIndex = i;
  }
}

/** タグの内側にある src / href の値を、出現順にすべて返す（重複はそのまま） */
export function refsInTags(html) {
  const refs = [];
  for (const tag of tagsOf(html)) {
    for (const [, raw] of tag.matchAll(ATTR_RE)) refs.push(raw);
  }
  return refs;
}

/**
 * タグの内側にある src / href の値を fn(値) の戻り値へ置き換える（戻り値が同じ・null なら触らない）。
 * 走査の範囲は refsInTags と同じ（本文のコード例は書き換えない）。
 */
export function replaceRefsInTags(html, fn) {
  let out = '';
  let last = 0;
  const start = /<[a-zA-Z/!][^\s>]*/g;
  let match;
  while ((match = start.exec(html)) !== null) {
    let i = start.lastIndex;
    let quote = null;
    while (i < html.length) {
      const c = html[i];
      if (quote) {
        if (c === quote) quote = null;
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
      i += 1;
    }
    const tag = html.slice(match.index, i);
    const replaced = tag.replace(/((?:src|href)\s*=\s*)(["'])([^"']+)\2/gi, (full, head, q, raw) => {
      const next = fn(raw);
      return next == null || next === raw ? full : `${head}${q}${next}${q}`;
    });
    out += html.slice(last, match.index) + replaced;
    last = i;
    start.lastIndex = i;
  }
  return out + html.slice(last);
}
