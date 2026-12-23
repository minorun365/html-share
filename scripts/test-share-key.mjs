#!/usr/bin/env node
/**
 * 共有 URL の署名鍵まわりの回帰テスト。
 *
 * 2026-08-27、git worktree でのビルドが独自の .share-salt を生成し、publish が S3 の
 * share-config.json をその鍵で塗り替えた。鍵は固定長でファイルサイズが変わらないため、
 * `aws s3 sync` の「サイズ＋更新時刻」判定をすり抜け、正しい側から publish しても
 * 直らないまま10日以上残った（画面から発行した共有 URL だけが 403）。
 *
 * ここで守るのは2点:
 *   1. 秘密値から作る配信ファイルは、中身が同じでも更新時刻が必ず進む（sync が必ず勝つ）
 *   2. 鍵がズレていれば、URL を渡す前に検知できる
 */
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { probeShareKey } from './check-share-key.mjs';
import { enginePath, INSTANCE_DIR } from './instance.mjs';

const root = INSTANCE_DIR;
const failures = [];

const build = () =>
  execFileSync('node', [enginePath('scripts', 'build.mjs')], { cwd: root, env: { ...process.env, MY_BRIEFS_HOME: root }, stdio: 'ignore' });
const mtimeOf = (relative) => statSync(join(root, 'site', relative)).mtimeMs;

// ── 1. 秘密値から作るファイルだけ更新時刻が進む ──
build();
const before = {
  'share-config.json': mtimeOf('share-config.json'),
  'app.webmanifest': mtimeOf('app.webmanifest'),
  'page-list.js': mtimeOf('page-list.js'),
};
build();

for (const name of ['share-config.json', 'app.webmanifest']) {
  if (mtimeOf(name) <= before[name]) {
    failures.push(
      `${name} の更新時刻が進んでいない。s3 sync の差分判定をすり抜けて、別チェックアウトが` +
        ' 書いた古い鍵が S3 に residing したままになる',
    );
  }
}
// 全ファイル再送を招かないよう、ふつうの生成物は据え置きのままであること
if (mtimeOf('page-list.js') !== before['page-list.js']) {
  failures.push('page-list.js の更新時刻まで進んでいる（変更のないファイルには触らない性質が壊れた）');
}

// ── 2. 鍵のズレを渡す前に検知できる ──
const verdict = await probeShareKey('this-is-not-the-deployed-key');
if (verdict === 'unknown') {
  console.log('ℹ️  配信元へ到達できないため、鍵ズレ検知の確認はスキップしました');
} else if (verdict !== 'mismatch') {
  failures.push('偽の鍵なのに mismatch と判定されない（publish 前の検査が効かない）');
}

if (failures.length) {
  console.error('\n❌ 共有鍵の回帰テストに失敗しました');
  for (const message of failures) console.error(`   - ${message}`);
  process.exit(1);
}
console.log('✅ 秘密値から作る配信ファイルは必ず送り直され、鍵のズレも発行前に検知できます');
