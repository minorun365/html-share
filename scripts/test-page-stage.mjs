#!/usr/bin/env node
// 速報版の印（page-stage.mjs）の付け外しと、配信する写しへの帯の差し込みを確かめる。
import assert from 'node:assert/strict';
import { addStage, injectStageBanner, ledgerDiffIsOwn, parseArgs, removeStage, STAGE_META } from './page-stage.mjs';

const html = '<!DOCTYPE html>\n<html lang="ja">\n<head>\n<meta charset="utf-8">\n<title>t</title>\n</head>\n<body class="x">\n<p>本文</p>\n</body>\n</html>\n';
const staged = addStage(html);
assert.ok(staged.includes(STAGE_META), '印が付く');
assert.equal(addStage(staged), staged, '二重には付けない');
assert.equal(removeStage(staged), html, '外すと元のHTMLへ1文字違わず戻る');
assert.equal(injectStageBanner(html), html, '印の無いページには帯を足さない');
const withBar = injectStageBanner(staged);
assert.match(withBar, /<body class="x">\n<div data-brief-stage="preview"[^>]*>速報版（検査前）/, '本文の先頭に帯が入る');
assert.equal((withBar.match(/data-brief-stage/g) || []).length, 1);
console.log('✓ 速報版の印の付け外しと帯の差し込み');

// --ship の引数：メッセージは位置引数（HTML・追加のパス）に混ざらない
const a1 = parseArgs(['/x/a.html', '--ship', 'メッセージ', '/x/dir', '--shared-ok']);
assert.equal(a1.shipMsg, 'メッセージ');
assert.deepEqual(a1.positional, ['/x/a.html', '/x/dir']);
assert.ok(a1.flags.has('--shared-ok'));
assert.equal(parseArgs(['--ship', 'm', '/x/a.html']).positional[0], '/x/a.html', 'メッセージが先でも HTML を取り違えない');
assert.equal(parseArgs(['/x/a.html']).shipMsg, null, '--ship が無ければ commit しない');
assert.equal(parseArgs(['/x/a.html', '--ship']).shipMsg, '', 'メッセージ抜けは空文字（呼び出し側が止める）');

// 台帳の差分：自分のページの行を足しただけのときだけ一緒に commit する
const head = 'diff --git a/pages.yaml b/pages.yaml\n--- a/pages.yaml\n+++ b/pages.yaml\n@@ -9,0 +10,2 @@\n';
const mine = ['/r/work/tasks/a/a.html'];
assert.equal(ledgerDiffIsOwn('', mine), null, '差分なし');
assert.equal(ledgerDiffIsOwn(head + '+  - path: work/tasks/a/a.html\n+    stream: s\n', mine), true, '自分の行だけ');
assert.equal(ledgerDiffIsOwn(head + '+  - path: work/tasks/a/a.html\n+  - path: work/tasks/b/b.html\n', mine), false, '他のページの行が混ざる');
assert.equal(ledgerDiffIsOwn(head + '-  - path: work/tasks/z/z.html\n+  - path: work/tasks/a/a.html\n', mine), false, '削除が混ざる');
assert.equal(ledgerDiffIsOwn(head + '+    stream: s\n', mine), false, '自分の path 行が無い変更は触らない');
console.log('✓ --ship の引数と、台帳の自分の行だけの判定');

// S3 に実体が無ければ即時配送をやり直し、届いた時点で止まる。やり直しても無ければ false
{
  const { ensureLanded } = await import('./page-stage.mjs');
  let calls = 0; const seq = [false, false, true];
  const r1 = await ensureLanded('pages/x/index.html', () => { calls++; }, { head: () => seq.shift() });
  assert.equal(r1, true); assert.equal(calls, 2);
  let c2 = 0;
  const r2 = await ensureLanded('pages/x/index.html', () => { c2++; }, { tries: 3, head: () => false });
  assert.equal(r2, false); assert.equal(c2, 3);
  assert.equal(await ensureLanded('k', () => {}, { head: () => null }), null);
}
