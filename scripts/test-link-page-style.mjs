#!/usr/bin/env node
// 配る写しで、既定スタイルシートの埋め込みを /brief.css への参照へ置き換える処理の回帰テスト。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { linkPageStyle, STYLE_LINK } from './link-page-style.mjs';
import { briefCss, briefSkeleton } from './new-brief.mjs';
import { NO_MARKER, oldVersions, refreshHtml } from './refresh-brief-css.mjs';
import { refreshCopiedStyle } from './page-put.mjs';

const css = { current: briefCss(), olds: oldVersions() };
const strip = (html) => html.replace(/\s+/g, '');

// 雛形そのまま：埋め込みが消え、参照が1本入る。本文は変わらない
const fresh = briefSkeleton({ title: '題', theme: 'glass' });
assert.equal(linkPageStyle(fresh, css).status, 'linked', 'いまの版の雛形も参照にする');

// 前の版を埋め込んだページ。公開版には history/ が無いので、いまの版の1か所を変えて代わりにする
const before = css.olds.at(-1) ?? css.current.replace('--page-side:', '--page-side-old:');
const skeleton = fresh.replace(css.current.trim(), () => before.trim());
const linked = linkPageStyle(skeleton, css);
assert.equal(linked.status, 'linked');
assert.ok(!linked.html.includes('共有くんのページの既定スタイルシート'), '埋め込みが残っていない');
assert.equal(linked.html.split(STYLE_LINK).length, 2, '参照は1本');
assert.ok(!/<style>\s*<\/style>/.test(linked.html), '空の <style> を残さない');
assert.equal(strip(linked.html.slice(linked.html.indexOf('<body'))), strip(skeleton.slice(skeleton.indexOf('<body'))), '本文はそのまま');
assert.ok(skeleton.length - linked.html.length > before.length * 0.9, '埋め込んだ既定スタイルシートのぶん軽くなる');

// ページ固有の規則は残し、参照のあとに置く（既定 → ページ固有の順）
const own = skeleton.replace('</style>', '\n.mine{color:red}\n</style>');
const ownLinked = linkPageStyle(own, css).html;
assert.ok(ownLinked.includes('.mine{color:red}'));
assert.ok(ownLinked.indexOf(STYLE_LINK) < ownLinked.indexOf('.mine{color:red}'));
assert.match(ownLinked, /<link rel="stylesheet" href="\/brief\.css">\n<style>\n\.mine\{color:red\}\n<\/style>/);

// 古い版を埋め込んだページ・印だけで見分けるページも置き換える
if (css.olds.length > 0) {
  const old = skeleton.replace(before.trim(), () => css.olds[0].trim());
  assert.equal(linkPageStyle(old, css).status, 'linked', '古い版の埋め込み');
}
const edited = skeleton.replace('*,*::before,*::after{box-sizing:border-box}', '*,*::before,*::after{box-sizing:border-box}/* 手で直した */');
assert.equal(linkPageStyle(edited, css).status, 'linked', '先頭と「ここまで」の印で囲った範囲');

// マーカーが入る前の版で書いたページは、太字にマーカーを引かない。入ったあとの版なら足さない
{
  const noMark = skeleton.replace(before.trim(), () => before.trim().replaceAll('マーカーで強調', '強調'));
  assert.ok(linkPageStyle(noMark, css).html.includes(NO_MARKER));
  assert.ok(!linked.html.includes(NO_MARKER));
}

// 触らないもの：v1 のページ、見分けられないページ、置き換え済み
assert.deepEqual(linkPageStyle('<html lang="ja"><head><style>p{}</style></head></html>', css), { status: 'v1', html: '<html lang="ja"><head><style>p{}</style></head></html>' });
assert.equal(linkPageStyle('<html lang="ja" data-brief="glass"><head><style>p{}</style></head></html>', css).status, 'unknown');
assert.equal(linkPageStyle(linked.html, css).status, 'already');

// 前のページを写して作ったページは、初めて載せるときに最新版へ差し替える。載せたことのあるページと移しただけのページは変えない
{
  const dir = mkdtempSync(path.join(tmpdir(), 'kyoyukun-style-'));
  try {
    const file = path.join(dir, 'copied.html');
    writeFileSync(file, own);
    utimesSync(file, new Date(1e12), new Date(1e12));
    for (const state of [{ isNew: false }, { isNew: true, movedFrom: 'old.html' }, { isNew: true, dryRun: true }]) {
      assert.equal(refreshCopiedStyle(file, state), false);
      assert.equal(readFileSync(file, 'utf8'), own, '触らない');
    }
    assert.equal(refreshCopiedStyle(file, { isNew: true }), true);
    const after = readFileSync(file, 'utf8');
    assert.ok(after.includes(css.current.trim()), '最新版が入る');
    assert.ok(after.includes('.mine{color:red}'), 'ページ固有の規則は残る');
    assert.equal(statSync(file).mtimeMs, 1e12, '更新日は動かさない');
    assert.equal(refreshCopiedStyle(file, { isNew: true }), false, '2回目は何もしない');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 太字を1行の見出しにしているページ固有の規則には、差し替えたあとも本文用のマーカーを引かせない
{
  const block = skeleton.replace('</style>', '\n.step b{display:block;color:red}\n.x b{color:blue}\n</style>');
  const out = refreshHtml(block, css.current, css.olds).html;
  assert.ok(out.includes('.step b{display:block;color:red;background:none!important}'));
  assert.ok(out.includes('.x b{color:blue}'), '文中の太字の規則は変えない');
  assert.ok(linkPageStyle(block, css).html.includes('.step b{display:block;color:red;background:none!important}'), '参照にするときも同じ');
}

console.log('✅ 既定スタイルシートの参照への置き換え: いまの版・以前の版・ページ固有の規則・古い版・触らないページ');
