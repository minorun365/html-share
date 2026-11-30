/**
 * リンクプレビュー（OGP）が「貼った先で本当に出る」ための条件を、オフラインで守る検査。
 *
 * 由来: 2026-09-20、Kimi K3検証ページをXへ貼ったら画像の出ないカードになった。
 * HTMLのタグは正しく、原因は og:image が存在しないオブジェクトを指していたこと
 * （S3 + OAC なので 403 が返る）。期限付き公開URLの発行経路が画像を撮っていなかった。
 * 「タグを書いた」で合格にすると同じ穴に落ちるので、経路の配線そのものを検査する。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path, { join } from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { loadAuthFunction } from './load-auth-function.mjs';

import { parseMetaTags } from './check-og.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const read = (...parts) => readFileSync(path.join(ROOT, ...parts), 'utf8');

// ── ① og:image は全ページ共通の1枚で、実体を build が配る ──
const build = read('scripts', 'build.mjs');
assert.match(build, /const OG_CARD_IMAGE = 'card\.jpg'/, '共通のカード画像が定義されていません');
assert.match(
  build,
  /copyOutput\(ogCardSource\('og-card\.jpg'\)/,
  'カード画像を site/og/ へ配っていません（参照だけあって実体が無い状態になります）',
);
assert.match(
  build,
  /copyOutput\(ogCardSource\('og-card-internal\.jpg'\)/,
  '社内限定リンク用のカード画像を site/og/ へ配っていません',
);
// ページごとのキャプチャへ戻さない。戻すと「撮り損ねたページの og:image が 403」が復活する。
assert.ok(!/item\.ogImage/.test(build), 'ページごとの og:image へ戻してはいけません');
assert.ok(!existsSync(join(ROOT, 'scripts', 'capture-og.mjs')), 'ページキャプチャのスクリプトが残っています');

// ── ② 撮り直しが相手のキャッシュを必ず抜ける ──
assert.match(build, /\$\{version \? `\?v=\$\{version\}` : ''\}/, 'og:image に内容ハッシュのクエリが付いていません');

// ── ③ 各媒体でいちばんコンパクトなカードになる ──
for (const tag of ['og:title', 'og:description', 'og:image', 'og:image:width', 'og:image:height',
  'twitter:card', 'twitter:image']) {
  assert.ok(build.includes(tag), `OGPタグ ${tag} を出力していません`);
}
assert.match(build, /twitter:card" content="summary"/, 'twitter:card が summary ではありません');
// 判断の理由をコメントで残してあるので、この検査はコードだけに当てる。
const buildCode = build.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*/gm, '');
assert.ok(!/summary_large_image/.test(buildCode), 'large_image にすると横長の大きなカードになります');
assert.match(build, /OG_IMAGE_SIZE = \{ width: 600, height: 600 \}/, 'カード画像が正方形ではありません');
// og:url は書かない。期限付きURLと固定公開URLで同じHTMLを配るため、
// どちらかを正規URLとして名乗らせるとカードのリンク先が貼ったURLとズレる。
assert.ok(!/content="og:url"|property="og:url"/.test(build), 'og:url を書いてはいけません');

// ── ④ 公開URLの発行が、出るかどうかを実測する ──
const share = read('scripts', 'share.mjs');
assert.match(share, /checkOgUrl\(url\)/, '発行したURLでプレビューが出るか実測していません');

// ── ⑤ 社内限定リンクのスタブも同じ形のカードにする ──
const auth = read('functions', 'auth.js');
assert.match(auth, /twitter:card" content="summary"/, '社内限定スタブの twitter:card が summary ではありません');
assert.match(auth, /og\/internal\.jpg/, '社内限定スタブの og:image がありません');
assert.match(auth, /og\/internal\.jpg\?v=__OG_INTERNAL_VER__/, '社内限定スタブの og:image に ?v= がありません（画像を差し替えても Slack が古いまま出します）');

// ── ⑥ robots.txt はクロールを止めない ──
// 解説コメントにも "Disallow: /" の文字列が出るので、配列リテラルの中だけを見る。
const robotsBody = build.match(/const ROBOTS_TXT = \[([\s\S]*?)\]\.join/)?.[1] ?? '';
assert.ok(robotsBody, 'ROBOTS_TXT の定義が見つかりません');
assert.match(robotsBody, /'User-agent: \*'/, 'robots.txt に User-agent 行がありません');
assert.match(robotsBody, /'Allow: \/'/, 'robots.txt に Allow: / がありません');
assert.ok(
  !/'Disallow:/.test(robotsBody),
  'robots.txt が Disallow でクローラーを止めています（リンクプレビューごと止まります）',
);
assert.match(build, /writeOutput\(path\.join\(SITE, 'robots\.txt'\)/, 'robots.txt を書き出していません');

// ── ⑦ ヘッダーがプレビューを抑制しない ──
const stack = read('lib', 'my-briefs-stack.ts');
// 判断の理由をコメントで残してあるので、検査はコードだけに当てる。
const stackCode = stack.replace(/\/\/[^\n]*/g, '');
assert.ok(
  !/nosnippet|noimageindex/.test(stackCode),
  'X-Robots-Tag に nosnippet / noimageindex が残っています（カードが縮みます）',
);
assert.match(stack, /'og\/\*'/, '/og/* 専用のビヘイビアがありません');
assert.ok(
  !/immutable/.test(stackCode),
  'プレビュー画像に immutable を付けてはいけません（撮り直しても再取得されなくなります）',
);

// ── ⑧ CloudFront Function が robots.txt を素通しする ──
const shareKey = 'test-share-signing-key';
const handler = loadAuthFunction({ shareKey, ranges: [[1_921_874_752, 1_921_874_752]] });
const robots = await handler({
  viewer: { ip: '203.0.113.9' },
  request: { uri: '/robots.txt', cookies: {}, querystring: {}, headers: {}, method: 'GET' },
});
assert.equal(robots.uri, '/robots.txt', 'robots.txt がログインへリダイレクトされます');
assert.ok(!robots.statusCode, 'robots.txt を素通しできていません');

// ── ⑨ タグの読み取りが property と name の両方を拾う ──
const tags = parseMetaTags(
  '<meta property="og:title" content="あ"><meta name="twitter:image" content="https://x/y.jpg">',
);
assert.equal(tags['og:title'], 'あ', 'property 形式の OGP タグを読めていません');
assert.equal(tags['twitter:image'], 'https://x/y.jpg', 'name 形式の twitter タグを読めていません');

// ── ⑩ 版下の実寸と、タグに書く寸法がズレていない ──
const cards = read('scripts', 'build-og-cards.mjs');
assert.match(cards, /export const CARD_SIZE = 600/, '版下の実寸が 600 ではありません');

console.log('✅ リンクプレビュー（OGP）の検査を通過しました');
