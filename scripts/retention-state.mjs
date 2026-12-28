// 保持期限の判定材料を集めて .retention-state.json に書く（build.mjs と share-review.mjs が読む）。
//
//   - lastOpened : 本人用ページ（/pages/<slug>/）を最後に開いた時刻。CloudFront のアクセスログから
//   - shareHits  : 共有URL（/shared・/public・/s/）ごとの最終アクセスと直近14日の件数
//   - starredSources / shelfAdded : 本人設定（DynamoDB の OWNER/PREFERENCES）
//
// ログは ~/.cache/my-briefs/cflogs へ差分同期してから読む（ログバケットは90日で消える）。
// 取れなかった材料があれば書かずに終了コード1で返す。build はファイルが古ければ何も外さないので、
// ここが失敗しても使っているページが消えることはない。
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { lastOpenedFromHits, signedFromLog } from './retention.mjs';
import { awsProfile, awsRegion, INSTANCE_DIR, instanceConfig, stackOutputs } from './instance.mjs';

const ROOT = INSTANCE_DIR;
const PROFILE = awsProfile();
const REGION = awsRegion();
const outputs = stackOutputs() ?? {};
// ログバケットはスタックの出力に無いので instance.json の logBucket で渡す（物理名は CloudFormation の LogBucket… を見る）
const LOG_BUCKET = instanceConfig().logBucket ?? outputs.LogBucketName;
const TABLE = outputs.ReviewTableName ?? 'my-briefs-review-inbox';
if (!LOG_BUCKET) {
  console.error('❌ instance.json の logBucket（CloudFront のアクセスログのバケット名）がありません');
  process.exit(1);
}
// 仕事用と個人用でログが混ざらないよう、バケットごとに置き場を分ける
const CACHE = path.join(homedir(), '.cache', 'my-briefs', 'cflogs', LOG_BUCKET);
const SHARE_WINDOW_DAYS = 14;

mkdirSync(CACHE, { recursive: true });
execFileSync('aws', ['s3', 'sync', `s3://${LOG_BUCKET}/cf/`, CACHE, '--profile', PROFILE, '--region', REGION, '--only-show-errors'],
  { stdio: ['ignore', 'inherit', 'inherit'] });

const pageHits = [];
const shareHits = {};
// 画面から発行した期限付きURLの、ページごとのいちばん遅い期限（UNIX 秒）
const signedUntil = {};
const since = Date.now() - SHARE_WINDOW_DAYS * 86400e3;
let files = 0;
let logsSince = null;
for (const name of readdirSync(CACHE)) {
  if (!name.endsWith('.gz')) continue;
  files += 1;
  // ファイル名は <配信ID>.YYYY-MM-DD-HH.<乱数>.gz
  const hour = name.match(/\.(\d{4}-\d{2}-\d{2})-(\d{2})\./);
  if (hour) {
    const at = `${hour[1]}T${hour[2]}:00:00Z`;
    if (!logsSince || at < logsSince) logsSince = at;
  }
  for (const line of gunzipSync(readFileSync(path.join(CACHE, name))).toString('utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const f = line.split('\t');
    // date time x-edge-location sc-bytes c-ip cs-method cs(Host) cs-uri-stem sc-status cs(Referer) ...
    const status = f[8];
    if (status !== '200' && status !== '304') continue;
    const at = `${f[0]}T${f[1]}Z`;
    const uri = f[7] ?? '';
    const signed = signedFromLog(uri, f[11], status);
    if (signed) {
      signedUntil[signed.slug] = Math.max(signedUntil[signed.slug] ?? 0, signed.expires);
      continue;
    }
    const referer = f[9] ?? '';
    // Service Worker の先読み（sw.js 起点）は本人が開いたことにしない
    if (referer.includes('sw.js')) continue;
    let m = uri.match(/^\/pages\/([^/]+)\//);
    if (m) {
      // 端末ごとに数えて、検証の巡回をあとで除く（retention.mjs の lastOpenedFromHits）
      pageHits.push({ at, client: `${f[4]}\t${f[10] ?? ''}`, slug: m[1] });
      continue;
    }
    m = uri.match(/^\/(shared|public)\/([^/]+)\/(?:index\.html)?$/) ?? uri.match(/^\/s\/([ip])\/\d+\/[0-9a-f]+\/([^/]+)\/(?:index\.html)?$/);
    if (m) {
      const key = `${m[1] === 'i' ? 's/i' : m[1] === 'p' ? 's/p' : m[1]}/${m[2]}`;
      const hit = shareHits[key] ?? (shareHits[key] = { last: null, recent: 0 });
      if (!hit.last || hit.last < at) hit.last = at;
      if (Date.parse(at) >= since) hit.recent += 1;
    }
  }
}

const { lastOpened, crawlHours } = lastOpenedFromHits(pageHits);

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION, profile: PROFILE }));
const prefs = (await ddb.send(new GetCommand({ TableName: TABLE, Key: { pk: 'OWNER', sk: 'PREFERENCES' } }))).Item ?? {};

const state = {
  generatedAt: new Date().toISOString(),
  logFiles: files,
  logsSince,
  lastOpened,
  shareHits,
  signedUntil,
  starredSources: prefs.starredSources ?? [],
  shelfAdded: prefs.shelfAdded ?? [],
};
writeFileSync(path.join(ROOT, '.retention-state.json'), `${JSON.stringify(state, null, 2)}\n`);
console.log(`🗂️  保持期限の材料を更新しました（ログ ${files} 本、開いた記録 ${Object.keys(lastOpened).length} ページ、巡回とみなして除いた塊 ${crawlHours} 件、スター ${state.starredSources.length} 件）`);
