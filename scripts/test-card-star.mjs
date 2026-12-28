#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexHtml = readFileSync(path.join(root, 'shell', 'index.html'), 'utf8');
const mobileShell = readFileSync(path.join(root, 'shell', 'mobile-page-shell.js'), 'utf8');

// カード見出しの☆は、テーマ内の全ページをひとまとまりのままスター領域へ固定する。
// 保存先は個別ページと共通にして、既存の端末間同期をそのまま使う。
assert.match(indexHtml, /const STREAM_STAR_PREFIX = '@stream:'/, 'カードスターの識別子をページと区別する');
assert.match(indexHtml, /head\.append\(count, shelfPinButton\(stream\), streamStarButton\(stream\)\)/, 'カード見出しに進行中へ入れるボタンとスターを置く（更新時刻は置かない）');
// スターは一覧の先頭の段に固定する（2026-09-26 にチップから戻した）
assert.match(indexHtml, /if \(isStreamStarred\(stream\)\)[\s\S]{0,160}pinnedStreams\.push\(stream\)/, 'カード丸ごとスター領域へ移す');
assert.doesNotMatch(indexHtml, /chip\('★ スター'/, 'スターをチップ列に置かない');
assert.match(indexHtml, /const sent = starsLoaded \? \{\s+starredSources: \[\.\.\.new Set\(\[\.\.\.starred, \.\.\.foreignStarred\]\)\]/, 'カードスターを本人設定へ保存する（もう一方の一覧のスターも一緒に送る）');
assert.match(mobileShell, /const STREAM_STAR_PREFIX = '@stream:'/, '個別ページ側もカードスターを識別する');
assert.match(mobileShell, /starredSources = starredSources\.filter\(isValidStarValue\)/, '個別ページから保存してもカードスターを残す');

// 行の☆はページ単体のスターだけを表し、テーマのスターは見出しの☆だけに出す
const listSource = readFileSync(path.join(root, 'shell', 'page-list.js'), 'utf8');
const sandbox = { window: {}, location: { origin: 'https://example.test' } };
vm.runInNewContext(listSource, sandbox);
const L = sandbox.window.MyBriefsList;
const fakeButton = () => {
  const attrs = {};
  return { setAttribute: (k, v) => { attrs[k] = v; }, getAttribute: (k) => attrs[k], addEventListener() {} };
};
sandbox.document = { createElement: fakeButton };
vm.runInNewContext('window.__doc = document', sandbox);
const page = { source: 'a.html', stream: 'garden', title: 'A' };
const rowStar = vm.runInNewContext(
  `window.MyBriefsList.starButton(${JSON.stringify(page)}, { starred: new Set(['@stream:garden']) })`, sandbox);
assert.equal(rowStar.getAttribute('aria-pressed'), 'false', 'テーマにスターを付けても、行の☆は塗らない');
assert.equal(typeof L.toggledPageStars, 'undefined', 'ページを外したときにテーマのスターを割り戻さない');
assert.match(indexHtml, /if \(isStarred\(page\)\) starred\.delete\(page\.source\);\n\s*else starred\.add\(page\.source\);/, '行の☆はページ単体のスターだけを付け外しする');
assert.doesNotMatch(indexHtml, /if \(stream\.pages\.length === 1\)/, '1件だけのテーマも見出し付きのカードにする');

// トップの同期条件をドメイン固定にしない（入口を替えるとトップだけ同期が止まる）
// 本人のホストは独自ドメインと共有URLのホストが別になりうる（2026-11-15 work.example.com）ので、ビルドが差し込む一覧で判定する
assert.match(indexHtml, /const OWNER_HOSTS = '__OWNER_HOSTS__'\.split\(','\);\n\s*const CAN_SYNC = location\.protocol === 'https:' && OWNER_HOSTS\.includes\(location\.hostname\)/, 'トップの同期条件はビルドが差し込む本人ホストの一覧で決める');
assert.match(readFileSync(new URL('../shell/mobile-page-shell.js', import.meta.url), 'utf8'), /const OWNER_HOSTS = '__OWNER_HOSTS__'\.split\(','\);/, 'ページ側の同期条件も同じ一覧で決める');
assert.doesNotMatch(indexHtml, /hostname === '[a-z0-9-]+(?:\.[a-z0-9-]+)+'/, 'トップの同期条件にドメインを直書きしない');
assert.match(indexHtml, /if \(mergeLocal\) for \(const value of localStarred\) starred\.add\(value\)/, '同期が止まっていた間の端末内のスターを一度だけ合流させる');

console.log('✅ カード丸ごとのスター・一覧上部への固定・端末間同期・テーマとページのスターの切り離し・1件のテーマの見出しを検証しました');
