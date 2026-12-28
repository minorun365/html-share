#!/usr/bin/env node
// ページの持ち主の対応表（CloudFront KeyValueStore）を、ビルド結果に合わせる。
//
// 個人アドレスの一覧に出すページは、URL は仕事のページと同じ /pages/<slug>/ のまま、
// 関所（functions/auth.js）がこの表で持ち主を引いて、個人のログインのときだけ通す。
// 表に載せるのは個人のページ（値 'me'）と、両方の一覧に出すページ（値 'both'）の slug。
// 載っていない slug は仕事のページ。
//
// 表が古いままでも、他人のページが見えることはない。個人のページの実体は S3 の me/ 配下にあり、
// 表に無い slug は仕事の置き場所（pages/）を探して 403 になるだけなので、失敗は「開けない」側に倒れる。
//
// publish-sync.sh が S3 への送信のあとに呼ぶ。前回送った表と同じなら AWS を呼ばない（下の .page-owners-synced.json）。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { awsProfile, INSTANCE_DIR, stackOutputs } from './instance.mjs';
import { waitForMeOwners } from './wait-owner-edge.mjs';
import { liveForwardEntries, readForwards } from './share-forward.mjs';

const ROOT = INSTANCE_DIR;
const PROFILE = awsProfile();
// KeyValueStore のデータ操作はリージョンを持たない（グローバル）。CLI には us-east-1 を渡す
const REGION = 'us-east-1';
// 1回の更新で送る件数。多すぎると拒否されるので小分けにする
const BATCH = 50;
// 反映を待って確かめる個人ページの上限。同じ更新の中身は揃って届くので、全件は見ない
const EDGE_CHECK_MAX = 5;

function aws(args) {
  return JSON.parse(execFileSync('aws', [
    'cloudfront-keyvaluestore', ...args,
    '--profile', PROFILE, '--region', REGION, '--output', 'json',
    '--cli-connect-timeout', '10', '--cli-read-timeout', '60',
  ], { encoding: 'utf8' }) || '{}');
}

const ownersFile = path.join(ROOT, '.page-owners.json');
if (!existsSync(ownersFile)) {
  console.error('❌ .page-owners.json がありません。先に npm run build してください。');
  process.exit(1);
}
const outputs = stackOutputs() ?? {};
const kvsArn = outputs.PageOwnersStoreArn;
if (!kvsArn) {
  console.error('❌ cdk-outputs.json に PageOwnersStoreArn がありません。先に npm run deploy してください。');
  process.exit(1);
}

const ownersJson = JSON.parse(readFileSync(ownersFile, 'utf8'));
/** slug → 値（'me' / 'both'） */
const wanted = new Map([
  ...(ownersJson.me ?? []).map((slug) => [slug, 'me']),
  ...(ownersJson.both ?? []).map((slug) => [slug, 'both']),
  // 期限付き共有URLを止めたページ（関所が rv:<slug> を見て拒否する）
  ...(ownersJson.revoked ?? []).map((slug) => [`rv:${slug}`, '1']),
  // 期限切れの共有URLを延ばした分（関所が ex:<範囲>:<元の期限>:<slug> を見て通す）
  ...(ownersJson.extended ?? []),
  // 別の共有くんへ移したページの配布済みURLの転送先（関所が fw:<範囲>:<元の期限>:<slug> を見て送る）
  ...liveForwardEntries(readForwards(ROOT)),
]);

// 前回この Mac から送り終えた表の写し。KeyValueStore の API は1回ごとに課金され（1,000回で $1）、
// publish のたびに一覧を取ると10件ずつのページ送りで数回かかって料金がかさむ。
// 写しと今回の表が同じなら AWS を1回も呼ばない。表を書き換えるのはこの publish だけなので写しはずれないが、
// 念のため1日1回は実物を読み直す。
const SYNCED_FILE = path.join(ROOT, '.page-owners-synced.json');
const RECHECK_MS = 24 * 60 * 60 * 1000;

function readSynced() {
  try {
    const s = JSON.parse(readFileSync(SYNCED_FILE, 'utf8'));
    if (s.kvsArn !== kvsArn || Date.now() - Date.parse(s.checkedAt) > RECHECK_MS) return null;
    return s;
  } catch {
    return null;
  }
}
function writeSynced(items, checkedAt) {
  writeFileSync(SYNCED_FILE, `${JSON.stringify({ kvsArn, checkedAt, items: Object.fromEntries(items) }, null, 2)}\n`);
}
const sameMap = (a, b) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);

const synced = readSynced();
let current;
let checkedAt;
if (synced) {
  current = new Map(Object.entries(synced.items));
  checkedAt = synced.checkedAt;
  if (sameMap(current, wanted)) {
    console.log(`🔐 持ち主の対応表: 変更なし（個人・両方のページ ${wanted.size} 件、前回の送信と同じなので AWS は呼ばず）`);
    process.exit(0);
  }
} else {
  current = new Map();
  let nextToken;
  do {
    const page = aws(['list-keys', '--kvs-arn', kvsArn, '--max-results', '50', ...(nextToken ? ['--next-token', nextToken] : [])]);
    for (const item of page.Items ?? []) current.set(item.Key, item.Value);
    nextToken = page.NextToken;
  } while (nextToken);
  checkedAt = new Date().toISOString();
}

const puts = [...wanted].filter(([slug, value]) => current.get(slug) !== value).map(([slug, value]) => ({ Key: slug, Value: value }));
const deletes = [...current.keys()].filter((slug) => !wanted.has(slug)).map((slug) => ({ Key: slug }));

if (puts.length === 0 && deletes.length === 0) {
  writeSynced(wanted, checkedAt);
  console.log(`🔐 持ち主の対応表: 変更なし（個人・両方のページ ${wanted.size} 件）`);
  process.exit(0);
}

// 削除を先に送る（仕事へ戻したページを、早く仕事のログインで開けるようにする）
const batches = [];
for (let i = 0; i < deletes.length; i += BATCH) batches.push({ deletes: deletes.slice(i, i + BATCH) });
for (let i = 0; i < puts.length; i += BATCH) batches.push({ puts: puts.slice(i, i + BATCH) });

let etag = aws(['describe-key-value-store', '--kvs-arn', kvsArn]).ETag;
for (const batch of batches) {
  const result = aws([
    'update-keys', '--kvs-arn', kvsArn, '--if-match', etag,
    ...(batch.puts ? ['--puts', JSON.stringify(batch.puts)] : []),
    ...(batch.deletes ? ['--deletes', JSON.stringify(batch.deletes)] : []),
  ]);
  etag = result.ETag;
}
writeSynced(wanted, checkedAt);
console.log(`🔐 持ち主の対応表を更新しました（+${puts.length} / -${deletes.length}、個人・両方 計 ${wanted.size} 件）`);

// 新しい個人ページは、拠点へ届くまで開けない（wait-owner-edge.mjs）。届いてから publish を終える
const newMe = puts.filter(({ Value }) => Value === 'me').map(({ Key }) => Key).slice(-EDGE_CHECK_MAX);
const siteUrl = outputs.SiteUrl;
if (newMe.length > 0 && siteUrl) {
  const startedAt = Date.now();
  const missed = await waitForMeOwners(siteUrl, newMe);
  if (missed.length === 0) {
    console.log(`🔐 配信拠点への反映を確認しました（${Math.round((Date.now() - startedAt) / 1000)}秒）`);
  } else {
    console.warn(`⚠️ 配信拠点への反映を確認できませんでした: ${missed.join(', ')}。開くと AccessDenied が出る間は、少し待って開き直してください`);
  }
}
