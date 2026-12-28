#!/usr/bin/env node
// 索引が正本のインスタンスで、毎日1回流す整理。台帳から作る build が publish のたびにやっていた2つを引き受ける。
//
//   ① 期限（until）を過ぎた共有をやめる（共有用のフォルダを消し、索引の共有の状態を外す）
//   ② 更新から RETAIN_DAYS 日を過ぎ、続ける理由が無いページを保管庫へ移す（配信のフォルダを消し、索引に保管庫の印を付ける）
//
//   node scripts/engine.mjs index-retention.mjs [--dry-run]
//
// 判定の材料（スター・押しピン・最終閲覧日）は retention-state.mjs が書く .retention-state.json。
// 無い・古いときは②を1件も行わない（使っているページを消さないため。build.mjs と同じ）。
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { awsProfile, awsRegion, INSTANCE_DIR, repoBase, stackOutputs } from './instance.mjs';
import { indexFromItems, pageKey } from './index-store.mjs';
import { openStore, syncOwners, writeLocalViews } from './page-put.mjs';
import { keepReason, logsCoverRecent, stateIsFresh } from './retention.mjs';
import { jstToday } from './stream-dues.mjs';

/** 今日やることを決める（AWS へは触らない）。pages は索引のページ、ctx は keepReason の材料（null なら②を見送る） */
export function plan(pages, { today, ctx }) {
  const live = pages.filter((page) => !page.archived);
  const expire = live.filter((page) => page.shareMode && page.until && page.until < today);
  const expired = new Set(expire.map((page) => page.slug));
  const archive = ctx
    ? live.filter((page) => keepReason({ ...page, relPath: page.source, shareMode: expired.has(page.slug) ? null : page.shareMode }, ctx) === null)
    : [];
  return { expire, archive };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dryRun = process.argv.includes('--dry-run');
  const store = await openStore();
  const { index } = indexFromItems(await store.scan());
  const today = jstToday();
  let state = null;
  try { state = JSON.parse(readFileSync(path.join(INSTANCE_DIR, '.retention-state.json'), 'utf8')); } catch { /* 初回は無い */ }
  let ctx = null;
  if (!stateIsFresh(state)) console.log('ℹ️  保管庫への移動を見送ります（.retention-state.json が無いか古い）');
  else if (!logsCoverRecent(state)) console.log('ℹ️  保管庫への移動を見送ります（アクセスログがまだ足りない）');
  else {
    const shelfStreams = new Set(state.shelfAdded ?? []);
    try {
      for (const item of (parseYaml(readFileSync(path.join(INSTANCE_DIR, 'shelf.yaml'), 'utf8')) ?? {}).items ?? []) {
        if (item?.stream && !item.done) shelfStreams.add(item.stream);
      }
    } catch { /* 棚が無くても判定はできる */ }
    ctx = { today, starred: new Set(state.starredSources ?? []), shelfStreams, lastOpened: state.lastOpened ?? {}, signedUntil: state.signedUntil ?? {} };
  }
  const todo = plan(index.pages, { today, ctx });
  console.log(`⏹️  期限を過ぎた共有 ${todo.expire.length} 件／🗄️  保管庫へ移すページ ${todo.archive.length} 件`);
  for (const page of todo.expire) console.log(`   共有をやめる: ${page.slug}（until ${page.until}）`);
  for (const page of todo.archive) console.log(`   保管庫へ: ${page.slug}｜${page.title}`);
  if (dryRun || todo.expire.length + todo.archive.length === 0) process.exit(0);

  const bucket = stackOutputs()?.BucketName;
  if (!bucket) throw new Error('cdk-outputs.json に BucketName がありません');
  const rm = (dir) => execFileSync('aws', ['s3', 'rm', `s3://${bucket}/${dir}/`, '--recursive', '--only-show-errors',
    '--profile', awsProfile(), '--region', awsRegion()], { stdio: ['ignore', 'inherit', 'inherit'] });
  const archiving = new Set(todo.archive.map((page) => page.slug));
  for (const page of todo.expire) {
    if (page.shareDir) rm(`${page.shareRoot}/${page.shareDir}`);
    if (!archiving.has(page.slug)) await store.put({ ...(await store.get(pageKey(page.slug))), shareMode: null, shareRoot: null, shareDir: null });
  }
  for (const page of todo.archive) {
    // 元の HTML が git 管理外なら、手元から消えても戻せるよう .archive/ へ写しておく（コミットしない）
    const source = path.join(repoBase(), page.source);
    if (existsSync(source)) {
      const [repo, ...rest] = page.source.split('/');
      let ignored = false;
      try { execFileSync('git', ['-C', path.join(repoBase(), repo), 'check-ignore', '-q', rest.join('/')], { stdio: 'ignore' }); ignored = true; } catch { /* 管理内 */ }
      if (ignored) {
        mkdirSync(path.join(INSTANCE_DIR, '.archive'), { recursive: true });
        copyFileSync(source, path.join(INSTANCE_DIR, '.archive', `${page.slug}.html`));
      }
    }
    rm([...(page.account === 'me' ? ['me'] : []), 'pages', page.slug].join('/'));
    await store.put({ ...(await store.get(pageKey(page.slug))), archived: true, shareMode: null, shareRoot: null, shareDir: null });
  }
  syncOwners(await writeLocalViews(store));
  console.log('✅ 整理を終えました');
}
