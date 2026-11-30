// 期限切れの共有URLを、配ったURLのまま延ばす。
//   npm run share:extend -- <slug> --mode <i|p> --from <元の期限の UNIX 秒> [--days 30]
// 再閲覧リクエストのカードからは、受付（inbox-both の reshareRequests）が引数を組んで渡す。
// pages.yaml の該当ページに extend: を書いて publish すると、関所が延ばした期限まで通す
// （仕組みは scripts/share-extension.mjs）。止めたページ（revoke: true）は延ばさない。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { enginePath, INSTANCE_DIR } from './instance.mjs';
import { findPage, indexIsLive, putPage, setEntryOption } from './pages-entry.mjs';
import { EXTEND_MAX_DAYS, upsertExtend } from './share-extension.mjs';

const ROOT = INSTANCE_DIR;
const args = process.argv.slice(2);
const option = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const slug = args[0];
const mode = option('--mode');
const from = Number(option('--from'));
const days = Number(option('--days') ?? EXTEND_MAX_DAYS);
const usage = '使い方: npm run share:extend -- <slug> --mode <i|p> --from <元の期限の UNIX 秒> [--days 30]';

if (!slug || slug.startsWith('--') || !/^[ip]$/.test(mode ?? '') || !/^[0-9]{10}$/.test(String(option('--from') ?? ''))) {
  console.error(usage);
  process.exit(1);
}
if (!(days > 0 && days <= EXTEND_MAX_DAYS)) {
  console.error(`--days は 1〜${EXTEND_MAX_DAYS} で指定してください（共有URLの期限の上限に合わせています）`);
  process.exit(1);
}

const hits = findPage(ROOT, slug).filter((p) => p.slug === slug);
if (hits.length !== 1) {
  console.error(`slug「${slug}」のページが見つかりません。`);
  process.exit(1);
}
const page = hits[0];
// 保管庫のページも、extend: を書けば延長の間は配信へ戻る（retention.mjs の keepReason）
if (page.archived) console.log(`↩️  ${page.title} は保管庫にあるので、延長の間は配信へ戻します`);

if (indexIsLive()) {
  // 索引が正本：いまの延長の指定を索引から読み、ページは作り直さずに延ばす
  const { openStore } = await import('./page-put.mjs');
  const { pageKey } = await import('./index-store.mjs');
  const item = await (await openStore()).get(pageKey(slug));
  if (item?.revoke) {
    console.error(`${page.title} は共有URLを止めています。延ばすなら先に止めた印を外してください（page:put -- --state ${slug} --revoke off）。`);
    process.exit(1);
  }
  const nowSec = Math.floor(Date.now() / 1000);
  putPage(['--state', slug, '--extend', upsertExtend(item?.extend ?? '', { mode, from, until: nowSec + Math.round(days * 86400) }, nowSec)]);
  process.exit(0);
}
const file = path.join(ROOT, 'pages.yaml');
const lines = readFileSync(file, 'utf8').split('\n');
const start = lines.findIndex((l) => l.replace(/["']/g, '').trimEnd() === `  - path: ${page.source}`);
if (start < 0) {
  console.error(`pages.yaml に ${page.source} が見つかりません。`);
  process.exit(1);
}
let current = '';
for (let i = start + 1; i < lines.length && /^    \S/.test(lines[i]); i += 1) {
  if (/^    revoke:\s*true/.test(lines[i])) {
    console.error(`${page.title} は共有URLを止めています（revoke: true）。延ばすなら先に revoke の行を消してください。`);
    process.exit(1);
  }
  const m = lines[i].match(/^    extend:\s*["']?(.*?)["']?\s*$/);
  if (m) current = m[1];
}

const now = Math.floor(Date.now() / 1000);
const until = now + Math.round(days * 86400);
setEntryOption(file, page.source, 'extend', upsertExtend(current, { mode, from, until }, now));

const label = (sec) => new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit',
}).format(new Date(sec * 1000));
console.log(`⏳ ${page.title}：${label(from)} に切れた${mode === 'i' ? '社内限定' : 'IP制限なし'}の共有URLを、${label(until)} まで開けるようにします`);
if (process.env.MY_BRIEFS_EXTEND_NO_PUBLISH !== '1') {
  execFileSync('bash', [enginePath('scripts', 'publish.sh')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: ROOT } });
}
