#!/usr/bin/env node
// 速報版の印（page-stage.mjs）の付け外しと、配信する写しへの帯の差し込みを確かめる。
import assert from 'node:assert/strict';
import { addStage, injectStageBanner, isFixedPage, ledgerDiffIsOwn, ledgerWholeBlocker, overwritesAnotherAnswer, parseArgs, removeStage, STAGE_META } from './page-stage.mjs';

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

// 他のセッションの行が混ざった台帳：登録が済んだ行だけなら丸ごと commit し、消える行や書きかけがあれば止める
{
  const y = (...rows) => `streams:\n  s: { label: S }\npages:\n${rows.join('')}`;
  const row = (n, extra = '') => `  - path: work/tasks/${n}/${n}.html\n    title: ${n}\n${extra}`;
  const base = y(row('z'), row('y'));
  const yes = () => true;
  const no = () => false;
  assert.equal(ledgerWholeBlocker(base, y(row('y'), row('b'), row('z'), row('a')), mine, yes), null, '並びの違いと commit 済みページの行は通す');
  assert.equal(ledgerWholeBlocker(base, y(row('z'), row('y'), row('a')), mine, no), null, '今回一緒に commit するページは通す');
  assert.equal(ledgerWholeBlocker(base, base.replace('title: z', 'title: z2'), mine, yes), null, '題の変更は通す');
  assert.match(ledgerWholeBlocker(base, y(row('z'), row('a')), mine, yes), /消えています/);
  assert.match(ledgerWholeBlocker(base, y(row('z'), row('y'), row('b')), mine, no), /commit されていません/);
  assert.match(ledgerWholeBlocker(base, y(row('z', '    share: true\n'), row('y')), mine, yes), /設定が変わっています/);
  assert.match(ledgerWholeBlocker(base, base.replace('label: S', 'label: T'), mine, yes), /ページの一覧以外/);
  assert.match(ledgerWholeBlocker(base, y(row('z'), row('y'), row('z')), mine, yes), /台帳を読めません/);
  assert.match(ledgerWholeBlocker(base, '', mine, yes), /ページの一覧以外|消えています/);
}
console.log('✓ 他のセッションの行が混ざった台帳を丸ごと commit してよいかの判定');

// 前の回答のページを、別の依頼への答えで上書きしない（「このページの経緯」の変わり方で見分ける）
{
  const page = (t) => `<div class="callout blue context"><h4>このページの経緯</h4><p>${t}</p></div><h2>本文</h2>`;
  const first = page('12/1（火）に、見積もりの内訳を表にしてほしいと頼まれました。部署ごとの金額と前年との差を並べています。');
  const typo = page('12/1（火）に、見積もりの内訳を表にしてほしいと頼まれました。部署ごとの金額と、前年度との差を並べています。');
  const other = page('会場の候補を比べたいというご相談をもらいました。駅からの距離と広さで3か所に絞っています。');
  assert.equal(overwritesAnotherAnswer(first, typo), false, '言い回しの直しは同じページのまま');
  assert.equal(overwritesAnotherAnswer(first, other), true, '別の依頼への答えは止める');
  assert.equal(overwritesAnotherAnswer('<p>枠なし</p>', other), false, '経緯の枠が無いページは判定しない');
  assert.ok(isFixedPage('/x/report-latest.html') && !isFixedPage('/x/report-2026-12-23.html'));
}
console.log('✓ 前の回答の上書きの検知');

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
console.log('✓ S3 に実体が無いときの即時配送のやり直し');

// 速報版でも、本文が .card-body に入っていないカードは止める（雛形そのままは止めない）
{
  const { previewBlockers } = await import('./page-stage.mjs');
  const wrap = (b) => `<!DOCTYPE html><html lang="ja"><head><title>t</title></head><body>${b}</body></html>`;
  const bare = await previewBlockers(wrap('<div class="card"><h4>題</h4><p>本文</p></div>'));
  assert.equal(bare.length, 1, bare.join('\n'));
  assert.match(bare[0], /card-body/);
  assert.deepEqual(await previewBlockers(wrap('<div class="card"><h4>題</h4><div class="card-body"><p>本文</p></div></div>')), []);
  const { readFileSync } = await import('node:fs');
  const tpl = readFileSync(new URL('./new-brief.mjs', import.meta.url), 'utf8');
  assert.deepEqual(await previewBlockers(tpl), [], '雛形の元の文字列は止めない');
}
console.log('✓ 速報版で止める崩れ（カードの本文が枠の端にくっつく）');
