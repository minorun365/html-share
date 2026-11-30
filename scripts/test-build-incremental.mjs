#!/usr/bin/env node
// publish が遅くならないための回帰テスト。
//
//   publish は site/ を `aws s3 sync` で送る。sync は「ローカルの更新時刻が S3 側より
//   新しい」ファイルを再アップロードするので、build が site/ を毎回作り直すと、
//   1ページ直しただけでも全ファイル（1600件・約95MB）が上がり直す。テザリングでは
//   これだけで数分かかり、並行セッションの publish が詰まる。
//   「中身が変わっていないファイルには触らない」性質を、実際に2回ビルドして確かめる。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { enginePath, INSTANCE_DIR } from './instance.mjs';

const SITE = path.join(INSTANCE_DIR, 'site');

const build = () => execFileSync(process.execPath, [enginePath('scripts', 'build.mjs')], {
  cwd: INSTANCE_DIR,
  env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR },
  stdio: 'pipe',
});

/** site/ 配下の「相対パス → 更新時刻(ミリ秒)」 */
function snapshot(dir = SITE, into = new Map()) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) snapshot(abs, into);
    else into.set(path.relative(SITE, abs), statSync(abs).mtimeMs);
  }
  return into;
}

build();
const before = snapshot();
assert.ok(before.size > 0, 'ビルドが site/ を生成する');

// 掃除の確認用に、前回の残骸に見立てたファイルを置く
const stale = path.join(SITE, 'pages', '__stale-page-for-test__', 'index.html');
execFileSync('mkdir', ['-p', path.dirname(stale)]);
writeFileSync(stale, '<!doctype html><title>stale</title>');

build();
const after = snapshot();

const touched = [...after]
  .filter(([rel, mtime]) => !before.has(rel) || before.get(rel) !== mtime)
  .map(([rel]) => rel)
  .filter((rel) => !rel.includes('__stale-page-for-test__'));

// 毎回変わってよいのは4つだけ。
//   manifest.json / list.json（me/ も） … generatedAt を持つ（me/ は個人アドレスの一覧）
//   share-config.json / app.webmanifest … 秘密値から作るので、中身が同じでも
//     更新時刻を進める（鍵は固定長でサイズが変わらず、進めないと s3 sync の
//     差分判定をすり抜けて別チェックアウトの古い鍵が S3 に残り続ける）
const ALWAYS_TOUCHED = ['app.webmanifest', 'list.json', 'manifest.json', 'me/list.json', 'me/manifest.json', 'share-config.json'];
assert.deepEqual(
  touched,
  ALWAYS_TOUCHED,
  `中身が同じファイルの更新時刻を進めない（進んだもの: ${touched.join(', ') || 'なし'}）`,
);

assert.ok(!existsSync(stale), '前回の生成物のうち今回書き出さなかったものは消す');
assert.equal(after.size - (existsSync(stale) ? 1 : 0), before.size, '2回目のビルドで構成が変わらない');

console.log(`✅ build は変更のないファイルへ触らない（${before.size} 件中 ${ALWAYS_TOUCHED.join(' / ')} のみ更新）`);
