#!/usr/bin/env node
// インスタンスの設定（instance.json）でスタック名・profile・リージョンを決めて cdk を呼ぶ。
//   node cdk.mjs diff | deploy | destroy | synth [追加の引数…]
// cwd はインスタンスのフォルダ。cdk.json の "app" がエンジンの bin/app.ts を指す。
// deploy は cdk-outputs.json をインスタンスへ書く（publish・show-url が読む）。
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { awsProfile, awsRegion, enginePath, INSTANCE_DIR, instanceConfig, instancePath, siblingInstanceDirs } from './instance.mjs';
import { engineHead } from './sibling-check.mjs';
import { checkSessionKey } from './check-session-key.mjs';
import { localKeys, maskKeys } from './mask-keys.mjs';

const [command, ...rest] = process.argv.slice(2);
if (!['diff', 'deploy', 'destroy', 'synth'].includes(command)) {
  console.error('使い方: node cdk.mjs <diff|deploy|destroy|synth> [追加の引数…]');
  process.exit(1);
}
const { stackName } = instanceConfig();
const region = awsRegion();
const args = [command, stackName, '--profile', awsProfile(), '--region', region];
if (command === 'deploy') {
  // ログインの Cookie を作る鍵（SSM）と確かめる鍵（.share-salt）が違うと、ログインが無限に戻される
  const { ok, note } = checkSessionKey();
  console[ok ? 'log' : 'error'](`${ok ? '🔑' : '❌'} ${note}`);
  if (!ok && process.env.SKIP_SESSION_KEY_CHECK !== '1') process.exit(1);
  args.push('--require-approval', 'never', '--outputs-file', instancePath('cdk-outputs.json'));
}
args.push(...rest);
// diff と synth は関所のコードごと署名鍵を出すので、受け取って伏せてから表示する（出力はセッションの記録にも残る）
const masked = command === 'diff' || command === 'synth';
const result = spawnSync(enginePath('node_modules', '.bin', 'cdk'), args, {
  cwd: INSTANCE_DIR,
  stdio: masked ? ['inherit', 'pipe', 'pipe'] : 'inherit',
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
  env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_REGION: region },
});
if (masked) {
  const keys = localKeys(INSTANCE_DIR);
  process.stdout.write(maskKeys(result.stdout ?? '', keys));
  process.stderr.write(maskKeys(result.stderr ?? '', keys));
}
if (result.error) throw result.error;
if (command === 'deploy' && result.status === 0) {
  // どのエンジンの版をデプロイしたかを残す（sibling-check.mjs が反映漏れの判定に使う）
  writeFileSync(instancePath('.deployed.json'), `${JSON.stringify({ at: new Date().toISOString(), engine: engineHead() }, null, 1)}\n`);
  // 同じエンジンで動く別の共有くんへも同じ版をデプロイする。片方だけ直って、もう片方が古いまま残るのを防ぐ
  // 止めたいときは KYOYUKUN_NO_SIBLINGS=1
  if (process.env.KYOYUKUN_NO_SIBLINGS !== '1') {
    for (const dir of siblingInstanceDirs()) {
      console.log(`\n🔁 同じエンジンの別の共有くんへもデプロイします: ${dir}`);
      const env = { ...process.env, MY_BRIEFS_HOME: dir, KYOYUKUN_NO_SIBLINGS: '1' };
      delete env.MY_BRIEFS_REGION;
      const sib = spawnSync('npm', ['run', 'deploy'], { cwd: dir, stdio: 'inherit', env });
      if (sib.status !== 0) {
        console.error(`⚠️ ${dir} へのデプロイに失敗しました。ログインが切れていれば aws-sso-guard でログインし直し、npm --prefix ${dir} run deploy を打ってください`);
      }
    }
  }
}
// process.exit だと、パイプへ書いている途中の長い差分が切れることがある
process.exitCode = result.status ?? 1;
