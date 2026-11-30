#!/usr/bin/env node
// 本人用 URL と、社内共有リンクの一覧を表示する。
// slug またはタイトルを渡した場合は、本人用ページの正規 URL だけを表示する。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { INSTANCE_DIR, instanceConfig, stackOutputs } from './instance.mjs';

const ROOT = INSTANCE_DIR;
const outputsPath = path.join(ROOT, 'cdk-outputs.json');

if (!existsSync(outputsPath)) {
  console.error('❌ cdk-outputs.json がありません。先に `npm run deploy` を実行してください。');
  process.exit(1);
}

const outputs = stackOutputs() ?? {};
const origin = outputs.SiteUrl;
const manifestPath = path.join(ROOT, 'site', 'manifest.json');
// 個人アドレスの一覧。URL の形は仕事と同じなので、そのまま並べて探せる
const meManifestPath = path.join(ROOT, 'site', 'me', 'manifest.json');
const readPages = () => [manifestPath, meManifestPath]
  .filter((file) => existsSync(file))
  .flatMap((file) => JSON.parse(readFileSync(file, 'utf8')).pages ?? [])
  // 両方の一覧に出すページは2つの manifest に載るので、slug で1件にまとめる
  .filter((page, i, all) => all.findIndex((p) => p.slug === page.slug) === i);
const query = process.argv.slice(2).join(' ').trim();

if (query) {
  if (!existsSync(manifestPath)) {
    console.error('❌ site/manifest.json がありません。先に `npm run publish` を実行してください。');
    process.exit(1);
  }

  const pages = readPages();
  const normalized = query.toLowerCase();
  // slug の完全一致 → タイトルの完全一致 → 部分一致 の順。タイトルの完全一致を先に見ないと、
  // 「会社の朝の巡回」のように同じ語で始まる別ページが増えた瞬間に複数一致で止まる。
  const titleExact = pages.filter((page) => page.title.toLowerCase() === normalized);
  const exact =
    pages.find((page) => page.slug.toLowerCase() === normalized) ??
    (titleExact.length === 1 ? titleExact[0] : undefined);
  const matches = exact
    ? [exact]
    : pages.filter(
        (page) =>
          page.slug.toLowerCase().includes(normalized) ||
          page.title.toLowerCase().includes(normalized),
      );

  if (matches.length === 0) {
    console.error(`❌ 「${query}」に一致するページがありません。`);
    process.exit(1);
  }
  if (matches.length > 1) {
    console.error(`❌ 「${query}」に複数のページが一致しました。slug で指定してください。`);
    for (const page of matches) console.error(`   ${page.slug}  ${page.title}`);
    process.exit(1);
  }

  console.log(`${origin.replace(/\/$/, '')}/${matches[0].href}`);
  process.exit(0);
}

console.log('\n📱 本人用（初回だけこの URL で開くと Cookie が焼かれます）');
console.log(`   ${outputs.OwnerUrl}`);
console.log('\n   2回目以降はトークン無しでOK:');
console.log(`   ${origin}`);

if (existsSync(manifestPath)) {
  const pages = readPages();

  const internal = pages.filter((p) => p.shareMode === 'internal');
  if (internal.length > 0) {
    const network = instanceConfig().networkLabel;
    console.log(`\n🔗 社内共有リンク（${network ? `${network} からのみ開けます` : '許可したネットワークからのみ開けます'}）`);
    for (const page of internal) {
      console.log(`   ${page.title}`);
      console.log(`   ${origin}/${page.sharedHref}\n`);
    }
  }

  const open = pages.filter((p) => p.shareMode === 'public');
  if (open.length > 0) {
    console.log('\n🌐 IP 制限なしの公開リンク（URL を知っていれば誰でも開けます）');
    for (const page of open) {
      console.log(`   ${page.title}`);
      console.log(`   ${origin}/${page.sharedHref}\n`);
    }
  }
}
