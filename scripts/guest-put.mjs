#!/usr/bin/env node
// 相乗りの置き場（/u/<id>/）へページを置く。名簿で入る人（日本の AWS Hero など）に見せるページはここへ出す。
//   npm run guest:put -- <id> <HTMLの絶対パス> [slug]
// slug を省くと置き場のトップ（/u/<id>/index.html）に置く。slug を付けると /u/<id>/<slug>/ に置く。
// 置き場はページ一覧（pages.yaml）の外なので、publish では配信も削除もされない。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { awsProfile, awsRegion, instancePath, stackOutputs } from './instance.mjs';

const [id, file, slug] = process.argv.slice(2);
if (!id || !file) { console.error('使い方: npm run guest:put -- <id> <HTMLの絶対パス> [slug]'); process.exit(1); }
const cdk = JSON.parse(readFileSync(instancePath('cdk.json'), 'utf8'));
if (!cdk.context?.guests?.[id]) { console.error(`cdk.json の guests に ${id} がありません`); process.exit(1); }
if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || (slug && !/^[a-z0-9][a-z0-9-]*$/.test(slug))) {
  console.error('id と slug は英小文字・数字・ハイフンだけにしてください'); process.exit(1);
}
if (!existsSync(file)) { console.error(`${file} がありません`); process.exit(1); }

const out = stackOutputs();
const key = slug ? `u/${id}/${slug}/index.html` : `u/${id}/index.html`;
const aws = (...args) => execFileSync('aws', [...args, '--profile', awsProfile(), '--region', awsRegion()], { stdio: 'inherit' });
aws('s3', 'cp', file, `s3://${out.BucketName}/${key}`, '--content-type', 'text/html; charset=utf-8', '--cache-control', 'no-cache');
aws('cloudfront', 'create-invalidation', '--distribution-id', out.DistributionId, '--paths', `/${key}`, `/${key.replace(/index\.html$/, '')}`, '--query', 'Invalidation.Id', '--output', 'text');
const origin = `https://${cdk.context.customDomainName}`;
console.log(`✅ 置きました: ${origin}/${key.replace(/index\.html$/, '')}`);
