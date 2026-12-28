// 期限切れの共有URLを、配ったURLのまま延ばす。
//   npm run share:extend -- <slug> --mode <i|p> --from <元の期限の UNIX 秒> [--days 30]
// 再閲覧リクエストのカードからは、受付（inbox-both の reshareRequests）が引数を組んで渡す。
// pages.yaml の該当ページに extend: を書いて publish すると、関所が延ばした期限まで通す
// （仕組みは scripts/share-extension.mjs）。止めたページ（revoke: true）は延ばさない。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { enginePath, INSTANCE_DIR, siblingInstanceDirs } from './instance.mjs';
import { findPage, indexIsLive, putPage, setEntryOption } from './pages-entry.mjs';
import { EXTEND_MAX_DAYS, upsertExtend } from './share-extension.mjs';
import { FORWARDS_FILE, readForwards, upsertForward, writeForwards } from './share-forward.mjs';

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
  // 別の共有くんへ移したページは、ここで延ばしても本文が無い。持ち主側で発行し直して転送する
  const owner = siblingInstanceDirs().find((dir) => findPage(dir, slug).some((p) => p.slug === slug));
  if (!owner) {
    console.error(`slug「${slug}」のページが見つかりません。`);
    process.exit(1);
  }
  forwardToOwner(owner, findPage(owner, slug).find((p) => p.slug === slug));
  process.exit(0);
}

/**
 * 持ち主の共有くんでページを配信に残し（保管庫なら戻す）、同じ範囲の共有URLを発行し直して、
 * このインスタンスの関所から転送する（scripts/share-forward.mjs）
 */
function forwardToOwner(owner, page) {
  if (![1, 3, 7, 14, 30, 90].includes(days)) {
    console.error('持ち主側で発行し直すので、--days は 1 / 3 / 7 / 14 / 30 / 90 のいずれかにしてください');
    process.exit(1);
  }
  const env = { ...process.env, MY_BRIEFS_HOME: owner };
  const run = (script, scriptArgs) => execFileSync('node', [enginePath('scripts', script), ...scriptArgs], { cwd: owner, env, encoding: 'utf8' });
  const keepUntil = new Date((Math.floor(Date.now() / 1000) + days * 86400 + 86400) * 1000)
    .toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  console.log(`↪️  ${page.title} は ${path.relative(ROOT, owner)} にあるので、そちらで発行し直して転送します`);
  // 転送の間に保管庫へ移らないよう、転送をやめる日まで keep を付ける
  if (page.archived) {
    const base = JSON.parse(readFileSync(path.join(owner, 'instance.json'), 'utf8')).repoBase;
    if (!base) {
      console.error(`${owner} の instance.json に repoBase が無いので、保管庫から戻せません`);
      process.exit(1);
    }
    run('page-put.mjs', [path.resolve(owner, base, page.source), '--keep', keepUntil]);
  } else {
    run('page-put.mjs', ['--state', slug, '--keep', keepUntil]);
  }
  const out = run('share.mjs', [slug, '--days', String(days), mode === 'p' ? '--public' : '--internal']);
  const to = out.match(/https:\/\/[a-z0-9.-]+\/s\/[ip]\/([0-9]{10})\/[a-f0-9]{64}\/[a-z0-9-]+\/index\.html/);
  if (!to) {
    console.error(`持ち主側の共有URLを読み取れませんでした:\n${out}`);
    process.exit(1);
  }
  const until = Number(to[1]);
  writeForwards(ROOT, upsertForward(readForwards(ROOT), { mode, from, slug, until, to: to[0], owner: path.relative(ROOT, owner) }));
  execFileSync('node', [enginePath('scripts', 'sync-owners.mjs')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: ROOT } });
  const label = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit',
  }).format(new Date(until * 1000));
  console.log(`⏳ 配ったURLを ${label} まで ${to[0]} へ転送します（${FORWARDS_FILE}）`);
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
