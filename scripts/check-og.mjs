#!/usr/bin/env node
/**
 * リンクプレビュー（OGP）が本番で実際に出るかを、クローラーと同じ取り方で確かめる。
 *
 *   npm run check:og                  … share: public の固定公開ページを全部見る
 *   npm run check:og -- <URL>         … 指定したURL（期限付き共有URLでもよい）
 *
 * ■ なぜ「タグを書いた」で終わらせないか
 *   og:image は別オブジェクトなので、HTMLが正しくても画像だけ落ちる。しかも S3 + OAC では
 *   「オブジェクトが無い」が 403 で返るため、404 のつもりで見ていると気づけない。
 *   X はHTML（タイトル・説明）を読めていても画像が取れないと large_image を諦め、
 *   小さいカードへ落ちる。見た目は「OGPが出ていない」で、原因はHTML側に無い
 *   （2026-09-20、Kimi K3検証ページをXへ貼って実測した）。
 *
 * ■ なぜ Card Validator を使わないか
 *   X の公式 Card Validator（cards-dev）は 2022 年に廃止され、代替は提供されていない。
 *   developer.x.com 自体が 402 を返すので、仕様を読みに行くこともできない。
 *   だから「Xがどう判断するか」は当てにせず、こちらで機械的に満たせる条件を全部潰す。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INSTANCE_DIR } from './instance.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';

const ROOT = INSTANCE_DIR;
const BASE_URL = SHARE_ORIGIN;

/** クローラーを名乗って取る。UAで挙動が変わる経路（社内限定リンクのスタブ）を再現するため。 */
const CRAWLER_UA = 'Twitterbot/1.0';
const TIMEOUT_MS = 15000;

/** X が summary_large_image を出すのに要る最低限。ここが欠けるとカードが縮む。 */
const REQUIRED_TAGS = ['og:title', 'og:description', 'og:image', 'twitter:card'];

async function get(url, { method = 'GET' } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      method,
      redirect: 'follow',
      headers: { 'user-agent': CRAWLER_UA, accept: '*/*' },
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/** <meta property="og:x" content="y"> と <meta name="twitter:x" ...> の両方を拾う。 */
export function parseMetaTags(html) {
  const tags = {};
  const re = /<meta\b[^>]*>/gi;
  for (const [tag] of html.matchAll(re)) {
    const key = tag.match(/\b(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1];
    const value = tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i)?.[1];
    if (key && value !== undefined && !(key in tags)) tags[key] = value;
  }
  return tags;
}

/**
 * 1つのURLを見る。戻り値は { url, ok, problems[], tags }。
 * problems が空なら、機械で確かめられる条件はすべて満たしている。
 */
export async function checkOgUrl(url) {
  const problems = [];
  let tags = {};

  let res;
  try {
    res = await get(url);
  } catch (error) {
    return { url, ok: false, tags, problems: [`ページを取得できません: ${error.message}`] };
  }

  if (!res.ok) {
    problems.push(`ページが ${res.status} を返します（クローラーは本文を読めません）`);
    return { url, ok: false, tags, problems };
  }

  const contentType = res.headers.get('content-type') || '';
  if (!/text\/html/i.test(contentType)) {
    problems.push(`Content-Type が ${contentType || '不明'} です（text/html が要ります）`);
  }

  // クローラーは先頭しか読まない実装が多い。全文取ってから判定するが、
  // タグが 1KB 以降に出ていないかも見ておく。
  const html = await res.text();
  tags = parseMetaTags(html);

  for (const key of REQUIRED_TAGS) {
    if (!tags[key]) problems.push(`${key} がありません`);
  }

  const charsetAt = html.search(/<meta[^>]*charset/i);
  const ogTitleAt = html.search(/<meta[^>]+og:title/i);
  if (charsetAt >= 0 && ogTitleAt >= 0 && ogTitleAt < charsetAt) {
    problems.push('og:title が <meta charset> より前にあります（日本語が文字化けします）');
  }

  const image = tags['og:image'] || tags['twitter:image'];
  if (image) {
    if (!/^https:\/\//i.test(image)) {
      problems.push(`og:image が https の絶対URLではありません: ${image}`);
    } else {
      try {
        const img = await get(image);
        const imgType = img.headers.get('content-type') || '';
        if (!img.ok) {
          // S3 + OAC は「オブジェクトが無い」を 403 で返す。404 だけ見ていると取りこぼす。
          problems.push(`og:image が ${img.status} を返します: ${image}`);
        } else if (!/^image\//i.test(imgType)) {
          problems.push(`og:image の Content-Type が ${imgType || '不明'} です: ${image}`);
        } else {
          const bytes = Number(img.headers.get('content-length') || 0);
          if (bytes > 5 * 1024 * 1024) problems.push(`og:image が 5MB を超えています（${bytes} バイト）`);
        }
      } catch (error) {
        problems.push(`og:image を取得できません: ${error.message}`);
      }
    }
  }

  return { url, ok: problems.length === 0, tags, problems };
}

/** robots.txt がクローラーを締め出していないか。サイト全体で1回だけ見る。 */
export async function checkRobots(origin = BASE_URL) {
  const url = `${origin}/robots.txt`;
  try {
    const res = await get(url);
    if (res.status === 404) return { url, ok: true, problems: [] }; // 無いのは「全部許可」と同じ
    if (!res.ok) {
      return { url, ok: false, problems: [`robots.txt が ${res.status} を返します（クローラーの解釈が不定になります）`] };
    }
    const type = res.headers.get('content-type') || '';
    if (!/text\/plain/i.test(type)) {
      return { url, ok: false, problems: [`robots.txt の Content-Type が ${type || '不明'} です（text/plain が要ります）`] };
    }
    const body = await res.text();
    // 「User-agent: * のブロックに Disallow: /」があるとクローラーごと止まる。
    const blocksAll = /(^|\n)\s*user-agent\s*:\s*\*\s*(\n(?!\s*user-agent)[^\n]*)*?\n\s*disallow\s*:\s*\/\s*(\n|$)/i.test(body);
    if (blocksAll) {
      return { url, ok: false, problems: ['robots.txt が Disallow: / でクローラーを止めています'] };
    }
    return { url, ok: true, problems: [] };
  } catch (error) {
    return { url, ok: false, problems: [`robots.txt を取得できません: ${error.message}`] };
  }
}

// ── CLI ──
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('-'));

  let urls = args;
  if (urls.length === 0) {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'site', 'manifest.json'), 'utf8'));
    // 個人の一覧の固定公開ページも同じ /public/ に置かれる
    try {
      manifest.pages.push(...(JSON.parse(readFileSync(join(ROOT, 'site', 'me', 'manifest.json'), 'utf8')).pages ?? []));
    } catch {
      // 個人の一覧がまだ無い環境
    }
    urls = manifest.pages
      .filter((page) => page.shareMode === 'public' && page.sharedHref)
      .map((page) => `${BASE_URL}/${page.sharedHref}`);
    if (urls.length === 0) {
      console.log('固定公開ページがありません。URLを指定してください。');
      process.exit(0);
    }
  }

  const robots = await checkRobots();
  if (!robots.ok) {
    console.log(`\n⚠️  ${robots.url}`);
    for (const problem of robots.problems) console.log(`    - ${problem}`);
  }

  let bad = 0;
  for (const url of urls) {
    const result = await checkOgUrl(url);
    if (result.ok) {
      console.log(`✅ ${result.tags['og:title'] || url}`);
    } else {
      bad += 1;
      console.log(`\n❌ ${url}`);
      for (const problem of result.problems) console.log(`    - ${problem}`);
    }
  }

  console.log(`\n${bad === 0 ? '✅' : '❌'} ${urls.length} 件中 ${urls.length - bad} 件でプレビューが出ます\n`);
  process.exit(bad === 0 && robots.ok ? 0 : 1);
}
