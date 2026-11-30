#!/usr/bin/env node
// publish の排他を検証する。
//
// 守っているのは「site/ を読む区間と書く区間を重ねない」こと。重なると事故になる理由:
//   build.mjs は site/ をまるごと作り直すので、生成の途中はページが欠けた状態になる。
//   publish-sync.sh の s3 sync は --delete 付きなので、その欠けた site/ を正として
//   S3 側のページを削除する。2026-08-27 に98ページが消え、発行したばかりのURLが
//   AccessDenied になった（CloudFront は実体が無いと S3 の AccessDenied を素通しする）。
//
// この事故は画面上に何も出ない。publish は成功と表示され、/pages/** は Cognito への
// 302 を返し続けるので、curl の到達確認でも検出できない。だから機械で見る。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ENGINE_DIR } from './instance.mjs';

const ROOT = ENGINE_DIR;
const syncSh = path.join(ROOT, 'scripts/publish-sync.sh');
const publishSh = readFileSync(path.join(ROOT, 'scripts/publish.sh'), 'utf8');

let failed = 0;
const ok = (m) => console.log(`  ✅ ${m}`);
const ng = (m) => { console.log(`  ❌ ${m}`); failed++; };

// ── 静的検査：publish.sh が送信をロックの外へ出していないか ─────────────
// 「build 直後にロックを離して、そのあと sync する」形に戻ると事故が再発する。
const releaseAt = publishSh.indexOf('release_lock()');
const syncAt = publishSh.indexOf('bash "$ENGINE_DIR/scripts/publish-sync.sh"');
if (releaseAt === -1) {
  ng('publish.sh に release_lock() が無い（ロックの解放箇所を1つに保つ）');
} else if (syncAt === -1) {
  ng('publish.sh から publish-sync.sh の呼び出しが消えている');
} else {
  ok('publish.sh はロックの解放を release_lock() に集約している');
}
if (/MY_BRIEFS_LOCK_HELD=1 bash "\$ENGINE_DIR\/scripts\/publish-sync\.sh"/.test(publishSh)) {
  ok('即時送信は MY_BRIEFS_LOCK_HELD=1 付きで呼んでいる（配送側に取り直させない）');
} else {
  ng('MY_BRIEFS_LOCK_HELD=1 付きの呼び出しが無い。配送側が自分のロックに弾かれてスキップする');
}
// build → pending → (解放せず) → sync の順序。build の直後に無条件の解放があってはいけない。
const buildAt = publishSh.indexOf('node "$ENGINE_DIR/scripts/build.mjs"');
const betweenBuildAndSync = publishSh.slice(buildAt, syncAt);
// インデントの無い行＝どの分岐にも入っていない無条件の実行。DEFER=1 側の解放は
// if ブロックの中にあるのでインデントされており、ここには当たらない。
if (/^(rm -rf "\$LOCK_DIR"|release_lock)\s*$/m.test(betweenBuildAndSync)) {
  ng('build と sync の間で無条件にロックを離している（--delete 同期が書きかけの site/ を送る）');
} else {
  ok('build と sync の間に無条件のロック解放が無い');
}

// ── 動的検査：実際に publish-sync.sh を走らせて分岐を確かめる ─────────────
// 本番のバケットへ触らせないため、cdk-outputs.json を置かない一時フォルダをインスタンスにして動かす。
// ⚠️ MY_BRIEFS_HOME を必ず一時フォルダへ向ける。呼び出し元の値（本物のインスタンス）を引き継ぐと、
//    配送待ちが残っていたときに本番の S3 へ送ってしまう。
// ロック判定はその手前にあるので、終了コードと出力で分岐を見分けられる。
//   ロックあり・LOCK_HELD なし → exit 0 ＋「スキップ」   （ロック判定で止まった）
//   ロックあり・LOCK_HELD=1    → exit 1 ＋「cdk-outputs」（判定を通過した）
//   ロックなし                 → exit 1 ＋「cdk-outputs」（取得して通過した）
const run = (lockDir, { lockHeld = false } = {}) => {
  const work = mkdtempSync(path.join(os.tmpdir(), 'mb-lock-'));
  mkdirSync(path.join(work, 'scripts'));
  writeFileSync(path.join(work, 'scripts/publish-sync.sh'), readFileSync(syncSh));
  writeFileSync(path.join(work, '.publish-pending'), String(Math.floor(Date.now() / 1000)));
  const env = { ...process.env, MY_BRIEFS_LOCK_DIR: lockDir, MY_BRIEFS_HOME: work, MY_BRIEFS_ENGINE: ROOT };
  if (lockHeld) env.MY_BRIEFS_LOCK_HELD = '1';
  let code = 0;
  let out = '';
  try {
    out = execFileSync('bash', [path.join(work, 'scripts/publish-sync.sh')],
      { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  } catch (e) {
    code = e.status ?? -1;
    out = `${e.stdout ?? ''}${e.stderr ?? ''}`;
  }
  rmSync(work, { recursive: true, force: true });
  return { code, out };
};

const lockDir = path.join(mkdtempSync(path.join(os.tmpdir(), 'mb-lockdir-')), 'publish.lock');

// (1) 生きている他セッションがロック中 → スキップする
mkdirSync(lockDir, { recursive: true });
writeFileSync(path.join(lockDir, 'pid'), `${process.pid}\n`);  // 生きている pid
{
  const { code, out } = run(lockDir);
  if (code === 0 && /スキップ/.test(out)) ok('他セッションがロック中ならスキップする');
  else ng(`他セッションのロック中に進んでしまった（exit=${code}） ${out.trim().slice(0, 80)}`);
}

// (2) ロック中でも MY_BRIEFS_LOCK_HELD=1 なら進む（呼び出し元が所有者）
{
  const { code, out } = run(lockDir, { lockHeld: true });
  if (code !== 0 && /cdk-outputs/.test(out)) ok('MY_BRIEFS_LOCK_HELD=1 ならロックを取り直さず進む');
  else ng(`LOCK_HELD=1 で進まなかった（exit=${code}） ${out.trim().slice(0, 80)}`);
}

// (3) 死んだセッションのロックは引き取る（放置すると配送が永久に止まる）
writeFileSync(path.join(lockDir, 'pid'), '999999\n');  // 存在しない pid
{
  const { code, out } = run(lockDir);
  if (code !== 0 && /引き取り/.test(out)) ok('終了済みセッションのロックは引き取る');
  else ng(`死んだロックを引き取れなかった（exit=${code}） ${out.trim().slice(0, 80)}`);
}
rmSync(lockDir, { recursive: true, force: true });

// (4) ロックが無ければ取得し、終了時に必ず外す（外し忘れると配送が止まる）
{
  const { code, out } = run(lockDir);
  const passed = code !== 0 && /cdk-outputs/.test(out);
  if (passed && !existsSync(lockDir)) ok('ロックを取得して送信へ進み、終了時に解放する');
  else if (!passed) ng(`ロックなしで進めなかった（exit=${code}） ${out.trim().slice(0, 80)}`);
  else ng('終了後もロックが残っている（次の配送が永久にスキップされる）');
}

// (5) 配送待ちが無いときは何もしない（launchd のログを汚さない既存の振る舞い）
{
  const work = mkdtempSync(path.join(os.tmpdir(), 'mb-lock-'));
  mkdirSync(path.join(work, 'scripts'));
  writeFileSync(path.join(work, 'scripts/publish-sync.sh'), readFileSync(syncSh));
  let code = 0;
  try {
    execFileSync('bash', [path.join(work, 'scripts/publish-sync.sh')],
      { env: { ...process.env, MY_BRIEFS_LOCK_DIR: lockDir, MY_BRIEFS_HOME: work, MY_BRIEFS_ENGINE: ROOT }, stdio: 'ignore' });
  } catch (e) { code = e.status ?? -1; }
  rmSync(work, { recursive: true, force: true });
  if (code === 0 && !existsSync(lockDir)) ok('配送待ちが無ければロックも取らずに終わる');
  else ng(`配送待ちなしで exit=${code} / ロック残り=${existsSync(lockDir)}`);
}

if (failed) {
  console.error(`\n❌ publish の排他に ${failed} 件の不備`);
  process.exit(1);
}
console.log('✅ publish の排他 OK');
