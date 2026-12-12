#!/usr/bin/env node
/**
 * リンクプレビュー（OGP）のカード画像を、版下HTMLから焼く。
 *
 *   npm run build:og
 *
 * 焼くのは2枚だけ。
 *   assets/og-card.html          → assets/og-card.jpg          （公開リンク用。全ページ共通）
 *   assets/og-card-internal.html → assets/og-card-internal.jpg （社内限定リンク用）
 *
 * ■ ページごとのキャプチャは撮らない（2026-09-20 方針変更）
 *   以前は各ページの冒頭を 1200x630 で撮って og:image にしていたが、
 *   ①共有URLを発行するたびに撮る必要があり ②画面から発行した場合は撮れず
 *   ③実際のカードは 120px 角前後まで縮むので中身が読めない、と割に合わなかった。
 *   いまは全ページ共通の1枚を正方形で出し、twitter:card=summary で
 *   各媒体のいちばん小さいカードに収める（build.mjs の injectOgp）。
 *
 * ■ Chrome の起動について
 *   `--screenshot` で単発起動すると撮影後もプロセスが残り、次の撮影が
 *   ProcessSingleton で失敗する。puppeteer-core でブラウザを1つ立てて使い回す。
 *   Chrome を動かすのは marp-cli 同梱の puppeteer-core（共有くん側へ依存を足さない）。
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// 普段使いの Chrome ではなく検査専用の chrome-headless-shell で撮る（mac/lib/headless-chrome.cjs）。
// その部品が無い環境（公開版の clone など）では Google Chrome を使う
const CHROME = (() => { try { return require('../../mac/lib/headless-chrome.cjs').headlessChrome(); } catch { return null; } })()
  || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const PUPPETEER_CANDIDATES = [
  '/opt/homebrew/lib/node_modules/@marp-team/marp-cli/node_modules/puppeteer-core',
  '/usr/local/lib/node_modules/@marp-team/marp-cli/node_modules/puppeteer-core',
];

/** 版下の実寸。build.mjs の OG_IMAGE_SIZE と必ず同じ値にする。 */
export const CARD_SIZE = 600;
const JPEG_QUALITY = 90;

/** 版下 → 出力。build.mjs がこの2枚を site/og/ へ配る。 */
const CARDS = [
  { src: 'og-card.html', out: 'og-card.jpg', label: '公開リンク用' },
  { src: 'og-card-internal.html', out: 'og-card-internal.jpg', label: '社内限定リンク用' },
];

function die(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

function loadPuppeteer() {
  for (const candidate of PUPPETEER_CANDIDATES) {
    if (existsSync(candidate)) return require(candidate);
  }
  return die(
    'puppeteer-core が見つかりません。marp-cli 同梱のものを使っています。\n'
      + '   npm i -g @marp-team/marp-cli で入れ直すか、上の候補パスを足してください。',
  );
}

export async function buildCards({ quiet = false } = {}) {
  const jobs = CARDS.filter((card) => {
    const src = join(ROOT, 'assets', card.src);
    if (existsSync(src)) return true;
    console.error(`   ⚠️  版下がありません: assets/${card.src}`);
    return false;
  });
  if (jobs.length === 0) return die('版下が1枚もありません。');

  const puppeteer = loadPuppeteer();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: ['--no-sandbox', '--hide-scrollbars'],
  });
  let done = 0;
  try {
    for (const card of jobs) {
      const page = await browser.newPage();
      try {
        // 版下は 600x600 ちょうどで作ってあるので、ビューポートを狭めない。
        await page.setViewport({ width: CARD_SIZE, height: CARD_SIZE, deviceScaleFactor: 1 });
        await page.goto(`file://${join(ROOT, 'assets', card.src)}`, {
          waitUntil: 'networkidle0',
          timeout: 30000,
        });
        await page.screenshot({
          path: join(ROOT, 'assets', card.out),
          type: 'jpeg',
          quality: JPEG_QUALITY,
        });
        done += 1;
        if (!quiet) console.log(`🖼  assets/${card.out}（${card.label}）`);
      } catch (error) {
        console.error(`   ⚠️  assets/${card.out} を焼けませんでした: ${error.message}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
  return done;
}

// ── CLI ──
if (import.meta.url === `file://${process.argv[1]}`) {
  const count = await buildCards();
  console.log(`\n✅ ${count} 枚を焼きました。反映は npm run publish\n`);
}
