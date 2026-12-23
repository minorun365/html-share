import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(root, path), 'utf8');

const stack = read('lib/my-briefs-stack.ts');
assert.match(stack, /new cognito\.CfnManagedLoginBranding\(/, 'Managed Login Branding を構成する');

for (const path of [
  'scripts/review-inbox.mjs',
  'shell/index.html',
  'shell/review.html',
  'shell/mobile-page-shell.js',
]) {
  const source = read(path);
  assert.match(source, /x-amz-content-sha256/, `${path}: 正しい署名ヘッダー名を使う`);
  assert.doesNotMatch(source, /['"]x-content-sha256['"]/, `${path}: 誤った署名ヘッダー名を残さない`);
}

const share = read('scripts/share.mjs');
const exactMatch = share.indexOf('const exact =');
const partialMatch = share.indexOf('.includes(needle)');
assert(exactMatch >= 0 && partialMatch > exactMatch, 'slug の完全一致を部分一致より先に判定する');

const shell = read('shell/index.html');
assert.match(shell, /function loadFrame\(url\)[\s\S]*view\.location\.replace\(url\)/, 'ページ切り替えで履歴を積まない');
assert.doesNotMatch(shell, /frame\.src = current\.href/, 'ページ選択時に iframe の src へ直接代入しない');

const mobileTables = read('shell/mobile-tables.js');
assert.match(mobileTables, /table \{ min-width: 0 !important; \}/, 'スマホで表の固定最小幅を打ち消す');

const pullToRefresh = read('shell/pull-to-refresh.js');
assert.match(pullToRefresh, /touchmove/, '画面上端からの引っ張りを検出する');
assert.match(pullToRefresh, /location\.reload\(\)/, '引っ張って現在のページを更新する');

// ── リンクプレビュー（OGP）。公開版 html-share と考え方を揃える ──
const build = read('scripts/build.mjs');
assert.match(build, /function insertAfterCharset/, 'OGPタグは <meta charset> の後ろへ入れる');
assert.match(build, /OG_SITE_NAME = '# HTML共有くん'/, 'カードに出すアプリ名を公開版と揃える');
const describeAt = build.indexOf('function extractDescription');
assert(describeAt > 0, '説明文の抽出を持つ');
const subAt = build.indexOf('\\bsub\\b', describeAt);
const leadAt = build.indexOf('\\blead\\b', describeAt);
assert(subAt > 0 && leadAt > subAt, '説明文はヒーローのリード文 → lead → 最初の段落の順に拾う');

// 2026-09-20 に両者へ入れた判断。片方だけ戻すと、カードの見え方がズレる。
const buildCode = build.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '');
assert.match(buildCode, /twitter:card" content="summary"/, 'カードは各媒体で最小の summary を使う');
assert.doesNotMatch(buildCode, /summary_large_image/, 'large_image は横長画像を前提にした見せ方なので既定にしない');
assert.match(build, /twitter:title/, 'twitter:* を明示して X のフォールバック任せにしない');
const stackCode = stack.replace(/^\s*\/\/[^\n]*/gm, '');
assert.doesNotMatch(
  stackCode,
  /nosnippet|noimageindex/,
  'X-Robots-Tag に nosnippet / noimageindex を入れない（カードが縮む）',
);

const packageJson = JSON.parse(read('package.json'));
assert.equal(packageJson.dependencies['@aws-sdk/client-dynamodb'], '3.1112.0');
assert.equal(packageJson.dependencies['@aws-sdk/client-ssm'], '3.1112.0');
assert.equal(packageJson.dependencies['@aws-sdk/lib-dynamodb'], '3.1112.0');
assert.equal(packageJson.dependencies['aws-cdk-lib'], '2.265.0');
assert.equal(packageJson.devDependencies['aws-cdk'], '2.1137.0');

console.log('公開版との共通修正チェック: OK');
