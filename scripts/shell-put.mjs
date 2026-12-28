#!/usr/bin/env node
// 画面の部品（一覧の index.html・JS・アイコン・オフライン用のファイルなど）だけを作って S3 へ送る。
//
//   node scripts/engine.mjs shell-put.mjs [--dry-run] [--if-changed] [--style-only]
//
// --if-changed … 作った部品の中身とヘッダーが、前回送ったとき（インスタンスの .shell-put-stamp）と同じなら送らない。
// npm run publish は毎回これで打つ（ページだけ直した publish で、部品を毎回 S3 へ送り直さない）。
//
// --style-only … ページの既定スタイルシート（/brief.css）だけを送る。画面の部品は送らず、.shell-put-stamp も書かない。
// 定期実行で page-style の更新だけを反映したいときに使う。
//
// 索引が正本のインスタンスでは、ページは1ページずつ載せる（page-put.mjs）ので、エンジンの画面を直したときだけこれを打つ。
// ページのフォルダと一覧（manifest.json）には触らない。S3 から何も消さない。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { awsProfile, awsRegion, ENGINE_DIR, INSTANCE_DIR, stackOutputs } from './instance.mjs';

// publish-sync.sh の NOSTORE_JS と同じ。固定名で読むので no-store で配る
export const NOSTORE_JS = ['page-list.js', 'mobile-page-shell.js', 'mobile-status.js', 'mobile-tables.js', 'mobile-calendar.js', 'pull-to-refresh.js', 'sw.js'];

/** 送るファイルを、付けるヘッダーごとの組に分ける */
export function groupFiles(files) {
  const html = files.filter((f) => f.endsWith('.html'));
  const js = files.filter((f) => NOSTORE_JS.includes(f));
  // ページの既定スタイルシート（固定の /brief.css を読むので no-store）
  const css = files.filter((f) => f === 'brief.css');
  const rest = files.filter((f) => !html.includes(f) && !js.includes(f) && !css.includes(f));
  return [
    { files: css, headers: ['--content-type', 'text/css; charset=utf-8', '--cache-control', 'no-store, max-age=0'] },
    { files: html, headers: ['--content-type', 'text/html; charset=utf-8', '--cache-control', 'no-store, max-age=0'] },
    { files: js, headers: ['--content-type', 'application/javascript', '--cache-control', 'no-store, max-age=0'] },
    { files: rest, headers: [] },
  ].filter((group) => group.files.length > 0);
}

/** 送る部品の中身とヘッダーをまとめた値（送り先のバケットも含める。別のスタックへ向けたら送り直す） */
export function shellStamp(groups, readFile, bucket) {
  const hash = createHash('sha256').update(String(bucket));
  for (const group of groups) {
    hash.update(JSON.stringify(group.headers));
    for (const file of [...group.files].sort()) hash.update(`\0${file}\0`).update(readFile(file));
  }
  return hash.digest('hex');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dryRun = process.argv.includes('--dry-run');
  const work = mkdtempSync(path.join(tmpdir(), 'kyoyukun-shell-'));
  const resultFile = path.join(work, 'result.json');
  let files;
  try {
    const built = spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', 'build.mjs')], {
      cwd: INSTANCE_DIR,
      env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR, MY_BRIEFS_SHELL_ONLY: '1', MY_BRIEFS_ONLY_RESULT: resultFile },
      encoding: 'utf8',
    });
    if (built.status !== 0 || !existsSync(resultFile)) throw new Error(`画面の部品を作れませんでした\n${built.stderr || built.stdout}`);
    files = JSON.parse(readFileSync(resultFile, 'utf8')).files;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  if (files.some((f) => /^(me\/)?pages\//.test(f) || /(^|\/)(manifest|list|archive)\.json$/.test(f))) {
    throw new Error('画面の部品にページか一覧が混ざっています（送りません）');
  }
  const styleOnly = process.argv.includes('--style-only');
  if (styleOnly) files = files.filter((f) => f === 'brief.css');
  if (dryRun) {
    console.log(JSON.stringify(groupFiles(files), null, 2));
    process.exit(0);
  }
  const bucket = stackOutputs()?.BucketName;
  if (!bucket) throw new Error('cdk-outputs.json に BucketName がありません');
  const groups = groupFiles(files);
  const stampFile = path.join(INSTANCE_DIR, '.shell-put-stamp');
  const stamp = shellStamp(groups, (f) => readFileSync(path.join(INSTANCE_DIR, 'site', f)), bucket);
  if (!styleOnly && process.argv.includes('--if-changed') && existsSync(stampFile) && readFileSync(stampFile, 'utf8').trim() === stamp) {
    console.log(`🖼  画面の部品は前回送った物と同じです（${files.length} ファイル、送りません）`);
    process.exit(0);
  }
  for (const group of groups) {
    execFileSync('aws', ['s3', 'cp', 'site/', `s3://${bucket}/`, '--recursive', '--exclude', '*',
      ...group.files.flatMap((f) => ['--include', f]), ...group.headers,
      '--only-show-errors', '--profile', awsProfile(), '--region', awsRegion()], { cwd: INSTANCE_DIR, stdio: ['ignore', 'inherit', 'inherit'] });
  }
  if (!styleOnly) writeFileSync(stampFile, `${stamp}\n`);
  console.log(styleOnly ? `🎨 ページの既定スタイルシートを送りました（${files.length} ファイル）` : `🖼  画面の部品 ${files.length} ファイルを送りました`);
}
