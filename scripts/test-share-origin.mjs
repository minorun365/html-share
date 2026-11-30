// 共有URLの先頭（scripts/share-origin.mjs）と、画面側の定数が揃っているかを検査する。
// 画面側は __SHARE_ORIGIN__ を書いておき、build.mjs が置き換える。原本と生成物の両方を見る。
import { existsSync, readFileSync } from 'node:fs';
import { SHARE_ORIGIN } from './share-origin.mjs';
import { enginePath, instancePath } from './instance.mjs';

const checks = [
  { file: enginePath('shell', 'index.html'), expected: '__SHARE_ORIGIN__' },
  { file: enginePath('shell', 'mobile-page-shell.js'), expected: '__SHARE_ORIGIN__' },
];
// 生成物があれば、置換後の値がインスタンスの値と一致することも確かめる
for (const name of ['index.html', 'mobile-page-shell.js']) {
  const built = instancePath('site', name);
  if (existsSync(built)) checks.push({ file: built, expected: SHARE_ORIGIN });
}
let failed = 0;
if (!/^https:\/\/[^/]+$/.test(SHARE_ORIGIN)) {
  console.error(`❌ instance.json の shareOrigin が https://ホスト名 の形ではありません: ${JSON.stringify(SHARE_ORIGIN)}`);
  failed += 1;
}
for (const { file, expected } of checks) {
  const text = readFileSync(file, 'utf8');
  const found = [...text.matchAll(/const SHARE_ORIGIN = '([^']+)'/g)].map((m) => m[1]);
  if (found.length !== 1 || found[0] !== expected) {
    console.error(`❌ ${file} の SHARE_ORIGIN が ${expected} ではありません: ${JSON.stringify(found)}`);
    failed += 1;
  }
  if (/location\.origin\}\/s\/|new URL\(href, `\$\{location\.origin\}/.test(text)) {
    console.error(`❌ ${file} が共有URLを location.origin で組み立てています。SHARE_ORIGIN を使ってください`);
    failed += 1;
  }
}
if (failed) process.exit(1);
console.log(`share-origin: ${checks.length}ファイルを走査し一致を確認（${SHARE_ORIGIN}）`);
