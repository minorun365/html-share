#!/usr/bin/env node
// ページを消す。S3 のそのページのフォルダを消し、索引の項目に「消した」印を付ける。
//
//   node scripts/engine.mjs page-remove.mjs <slug> [--dry-run]
//
// 消すのはこのコマンドだけ（載せる操作は、ほかのページを消さない）。slug は項目に残すので、
// 同じ名前のファイルをあとで載せても、消したページの slug は使われない（配った共有URLが別の資料を指さない）。
import { execFileSync } from 'node:child_process';
import { awsProfile, awsRegion, stackOutputs } from './instance.mjs';
import { pageKey } from './index-store.mjs';
import { openStore, parseArgs } from './page-put.mjs';

const { flags, rest } = parseArgs(process.argv.slice(2));
if (rest.length !== 1) {
  console.error('使い方: page-remove.mjs <slug> [--dry-run]');
  process.exit(2);
}
const slug = rest[0];
const store = await openStore();
const page = await store.get(pageKey(slug));
if (!page || page.removed) {
  console.error(`❌ ${slug} は索引にありません`);
  process.exit(1);
}
const dirs = [[...(page.account === 'me' ? ['me'] : []), 'pages', slug].join('/'),
  ...(page.shareDir ? [`${page.shareRoot}/${page.shareDir}`] : [])];
if (flags.dryRun) {
  console.log(JSON.stringify({ slug, title: page.title, source: page.source, drop: dirs }, null, 2));
  process.exit(0);
}
const bucket = stackOutputs()?.BucketName;
if (!bucket) throw new Error('cdk-outputs.json に BucketName がありません');
for (const dir of dirs) {
  execFileSync('aws', ['s3', 'rm', `s3://${bucket}/${dir}/`, '--recursive', '--only-show-errors',
    '--profile', awsProfile(), '--region', awsRegion()], { stdio: ['ignore', 'inherit', 'inherit'] });
}
await store.put({ ...page, removed: true, removedAt: new Date().toISOString(), shareMode: null, shareDir: null, shareRoot: null });
console.log(`🗑  消しました  ${page.title}（${slug}）`);
