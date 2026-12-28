#!/usr/bin/env node
/**
 * 期限付き共有 URL をコマンドラインで発行する。
 *
 *   npm run share -- <slugまたはタイトルの一部> [--days 30] [--public|--internal]
 *
 * ブラウザを開かずに済ませるためのもの。共有くんの画面右上の `…` →「共有URLを発行」と
 * まったく同じ URL を出す（CloudFront Function は状態を持たず、
 * HMAC 署名と期限だけで検証しているため、ローカルで組み立てたものがそのまま有効になる）。
 *
 * 署名対象は `<公開範囲>:<期限(unix秒)>:<slug>`、鍵は .share-salt。
 * 詳細は functions/auth.js の handleTimedShare を参照。
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { checkOgUrl } from './check-og.mjs';
import { MISMATCH_MESSAGE, probeShareKey } from './check-share-key.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';
import { INSTANCE_DIR, instanceConfig, internalSharing, readSigningKey } from './instance.mjs';
import { pageKey } from './index-store.mjs';
import { applyState, openStore, writeLocalViews } from './page-put.mjs';
import { keepUntilExpiry } from './retention.mjs';

const root = INSTANCE_DIR;
const BASE_URL = SHARE_ORIGIN;
// 上限は90日（長く渡すなら期限が来たら発行し直す）
const ALLOWED_DAYS = [1, 3, 7, 14, 30, 90];

function die(message) {
  console.error(`\n❌ ${message}\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
// 渡した相手があとから見直せるよう、既定は30日にする
let days = 30;
// 社内IPを持たないインスタンス（個人用）は社内限定を作れないので、既定をIP制限なしにする
let mode = internalSharing() ? 'i' : 'p';
const words = [];

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--public' || arg === '-p') mode = 'p';
  else if (arg === '--internal' || arg === '-i') {
    if (!internalSharing()) die('このインスタンスは社内IPを持たないので、社内限定（--internal）は発行できません。');
    mode = 'i';
  }
  else if (arg === '--days' || arg === '-d') {
    days = Number(args[i + 1]);
    i += 1;
  } else if (arg.startsWith('--days=')) days = Number(arg.slice('--days='.length));
  else if (arg.startsWith('-')) die(`知らないオプションです: ${arg}`);
  else words.push(arg);
}

if (words.length === 0) {
  die(
    '共有したいページを指定してください。\n' +
      '   例: npm run share -- garden-plan --days 30 --public\n' +
      '   slug でも、タイトルの一部（日本語可）でも探せます。',
  );
}
if (!ALLOWED_DAYS.includes(days)) {
  die(`有効日数は ${ALLOWED_DAYS.join(' / ')} のいずれかです（指定値: ${days}）。`);
}

let salt;
try {
  salt = readSigningKey(root);
  if (!salt) throw new Error('no key');
} catch {
  die('.share-salt が読めません。my-briefs のディレクトリで実行してください。');
}

let manifest;
try {
  manifest = JSON.parse(readFileSync(join(root, 'site/manifest.json'), 'utf8'));
} catch {
  die('site/manifest.json がありません。先に `npm run publish` してください。');
}
// 個人アドレスの一覧のページも同じコマンドで発行する（URL の形は仕事と同じ）
try {
  const meManifest = JSON.parse(readFileSync(join(root, 'site/me/manifest.json'), 'utf8'));
  // 両方の一覧に出すページは仕事の manifest にもあるので、重ねない
  const workSlugs = new Set(manifest.pages.map((page) => page.slug));
  manifest.pages = [...manifest.pages, ...(meManifest.pages ?? [])
    .filter((page) => !workSlugs.has(page.slug))
    .map((page) => ({ ...page, account: 'me' }))];
} catch {
  // 個人の一覧がまだ無い環境
}

// slug 完全一致を優先し、無ければ slug とタイトルの部分一致で探す。
const query = words.join(' ');
const needle = query.toLowerCase();
const exact = manifest.pages.filter((page) => page.slug === query);
const matches = exact.length
  ? exact
  : manifest.pages.filter(
      (page) =>
        page.slug.toLowerCase().includes(needle) ||
        (page.title || '').toLowerCase().includes(needle),
    );

if (matches.length === 0) {
  die(`「${query}」に一致するページがありません。npm run url で一覧を確認してください。`);
}
if (matches.length > 1) {
  const list = matches
    .slice(0, 10)
    .map((page) => `   - ${page.slug}  （${page.title}）`)
    .join('\n');
  die(
    `「${query}」に ${matches.length} 件が一致しました。slug で指定し直してください。\n${list}` +
      (matches.length > 10 ? '\n   …ほか' : ''),
  );
}

const page = matches[0];
// revoke: true で止めたページは、発行しても関所で拒否されるので最初から出さない
try {
  const revoked = JSON.parse(readFileSync(join(root, '.page-owners.json'), 'utf8')).revoked ?? [];
  if (revoked.includes(page.slug)) die(`${page.slug} は共有URLを止める印（revoke）が付いているため発行しません。`);
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
const expires = String(Math.floor(Date.now() / 1000) + days * 86400);
const signature = createHmac('sha256', salt)
  .update(`${mode}:${expires}:${page.slug}`)
  .digest('hex');
const url = `${BASE_URL}/s/${mode}/${expires}/${signature}/${page.slug}/index.html`;

// 鍵がズレていると、ここで出す URL は相手の画面で 403 になる。渡す前に止める。
if (process.env.SKIP_SHARE_KEY_CHECK !== '1' && (await probeShareKey(salt)) === 'mismatch') {
  console.error(MISMATCH_MESSAGE);
  process.exit(1);
}

// 期限付きURLは索引に残らないので、保管庫への整理（index-retention.mjs）からは共有中だと分からない。
// 期限の日まで keep を延ばし、URL が有効なのにページが配信から外れることを防ぐ
if (instanceConfig().pageIndex === 'live') {
  try {
    const store = await openStore();
    const entry = await store.get(pageKey(page.slug));
    if (!entry || entry.removed || entry.archived) throw new Error('配信中のページが索引にありません');
    const keep = keepUntilExpiry(entry.keep, Number(expires));
    if (keep !== entry.keep) {
      await store.put(applyState(entry, { keep }));
      await writeLocalViews(store);
    }
    console.log(`\n🗓️  ページの配信も ${keep} まで続けます`);
  } catch (error) {
    die(`ページの配信を期限まで延ばせなかったため、URLを出しません：${error.message}`);
  }
}

const expiresAt = new Date(Number(expires) * 1000).toLocaleString('ja-JP', {
  timeZone: 'Asia/Tokyo',
  dateStyle: 'medium',
  timeStyle: 'short',
});
const scope = mode === 'p' ? 'IP制限なし（URLを知っていれば誰でも）' : '社内IP限定';

console.log(`\n📄 ${page.title}`);
console.log(`   公開範囲: ${scope}`);
console.log(`   有効期限: ${expiresAt} まで（${days}日間）`);
if (mode === 'p') {
  console.log('   ⚠️  秘匿URLはアクセス制御ではありません。顧客名・未公開案件・個人情報・金額の混入を確認済みか。');
}
console.log(`\n${url}\n`);

// 出したURLで本当にカードが出るかを、クローラーと同じ取り方で確かめる。
// 「タグは書いた」で終わらせると、画像だけ落ちている状態に気づけない
// （2026-09-20、og:image が 403 のままXへ貼ってカードが縮んだ）。
if (mode === 'p') {
  const report = await checkOgUrl(url);
  if (report.ok) {
    console.log('✅ リンクプレビュー：出ます（画像・タイトル・説明を実測）\n');
  } else {
    console.error('⚠️  リンクプレビューが出ない状態です：');
    for (const problem of report.problems) console.error(`    - ${problem}`);
    console.error('');
  }
}
