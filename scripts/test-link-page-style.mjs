#!/usr/bin/env node
// 配る写しで、既定スタイルシートの埋め込みを /brief.css への参照へ置き換える処理の回帰テスト。
import assert from 'node:assert/strict';
import { linkPageStyle, STYLE_LINK } from './link-page-style.mjs';
import { briefCss, briefSkeleton } from './new-brief.mjs';
import { oldVersions } from './refresh-brief-css.mjs';

const css = { current: briefCss(), olds: oldVersions() };
const strip = (html) => html.replace(/\s+/g, '');

// 雛形そのまま：埋め込みが消え、参照が1本入る。本文は変わらない
const skeleton = briefSkeleton({ title: '題', theme: 'glass' });
const linked = linkPageStyle(skeleton, css);
assert.equal(linked.status, 'linked');
assert.ok(!linked.html.includes('共有くんのページの既定スタイルシート'), '埋め込みが残っていない');
assert.equal(linked.html.split(STYLE_LINK).length, 2, '参照は1本');
assert.ok(!/<style>\s*<\/style>/.test(linked.html), '空の <style> を残さない');
assert.equal(strip(linked.html.slice(linked.html.indexOf('<body'))), strip(skeleton.slice(skeleton.indexOf('<body'))), '本文はそのまま');
assert.ok(skeleton.length - linked.html.length > css.current.length * 0.9, '埋め込んだ既定スタイルシートのぶん軽くなる');

// ページ固有の規則は残し、参照のあとに置く（既定 → ページ固有の順）
const own = skeleton.replace('</style>', '\n.mine{color:red}\n</style>');
const ownLinked = linkPageStyle(own, css).html;
assert.ok(ownLinked.includes('.mine{color:red}'));
assert.ok(ownLinked.indexOf(STYLE_LINK) < ownLinked.indexOf('.mine{color:red}'));
assert.match(ownLinked, /<link rel="stylesheet" href="\/brief\.css">\n<style>\n\.mine\{color:red\}\n<\/style>/);

// 古い版を埋め込んだページ・印だけで見分けるページも置き換える
if (css.olds.length > 0) {
  const old = skeleton.replace(css.current.trim(), () => css.olds[0].trim());
  assert.equal(linkPageStyle(old, css).status, 'linked', '古い版の埋め込み');
}
const edited = skeleton.replace('*,*::before,*::after{box-sizing:border-box}', '*,*::before,*::after{box-sizing:border-box}/* 手で直した */');
assert.equal(linkPageStyle(edited, css).status, 'linked', '先頭と「ここまで」の印で囲った範囲');

// 触らないもの：v1 のページ、見分けられないページ、置き換え済み
assert.deepEqual(linkPageStyle('<html lang="ja"><head><style>p{}</style></head></html>', css), { status: 'v1', html: '<html lang="ja"><head><style>p{}</style></head></html>' });
assert.equal(linkPageStyle('<html lang="ja" data-brief="glass"><head><style>p{}</style></head></html>', css).status, 'unknown');
assert.equal(linkPageStyle(linked.html, css).status, 'already');

console.log('✅ 既定スタイルシートの参照への置き換え: 雛形・ページ固有の規則・古い版・触らないページ');
