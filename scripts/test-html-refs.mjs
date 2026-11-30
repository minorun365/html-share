#!/usr/bin/env node
// 報告書のコード例を「配信できない参照」と誤検知しないための回帰テスト。
//
//   build は src / href を集めて画像などを一緒に配信し、解決できないものを
//   「⚠️ 要対応 画像等 … を配信できません（表示が崩れます）」として出す。
//   ところが報告書ページは差分を見せるためにHTMLのコード例を載せる。エスケープは
//   `<` `>` だけを変換するので、例示の中の src="…" は生の属性と同じ見た目で残り、
//   全文を正規表現で走査すると本物の参照として数えられてしまう。
//   実際には何も壊れていないのに直しようのない ⚠️ が出続けるため、
//   「タグの内側だけを見る」性質をここで固定する（2026-08-27 に2件解消）。
import assert from 'node:assert/strict';

import { refsInTags } from './html-refs.mjs';

/** 本物のタグは拾う */
assert.deepEqual(
  refsInTags('<img src="a.png"><script src="/page-list.js" defer></script>'),
  ['a.png', '/page-list.js'],
);

/** エスケープされたコード例は拾わない（共有くんの report.html の実物と同じ形） */
assert.deepEqual(
  refsInTags('<span class="add">+ &lt;script src="/page-list.js"&gt;&lt;/script&gt;</span>'),
  [],
);

/** 例示の途中に本物の <span> が挟まっていても、例示側は拾わない
 *  （thumb-crop-fix.html の Before / After と同じ形） */
assert.deepEqual(
  refsInTags('<div class="code">&lt;img class="thumb<span class="del"> contain</span>" src="…/dxpo-2026.jpg" alt="…"&gt;</div>'),
  [],
);

/** 属性値の中の > でタグが切れない（後ろの属性まで読めている） */
assert.deepEqual(
  refsInTags('<img alt="a > b" src="c.png">'),
  ['c.png'],
);

/** href も同じ扱い。生は拾い、例示は拾わない */
assert.deepEqual(
  refsInTags('<a href="./x.pdf">x</a><code>&lt;a href="./y.pdf"&gt;</code>'),
  ['./x.pdf'],
);

/** シングルクォート・大文字属性・改行を挟んだタグも拾う */
assert.deepEqual(
  refsInTags("<img\n  SRC='d.jpg'\n  alt='…'>"),
  ['d.jpg'],
);

console.log('✅ 参照の抽出はタグの内側だけ（コード例の誤検知なし）');
