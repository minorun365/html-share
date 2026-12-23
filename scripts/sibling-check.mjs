// エンジンのインフラ（Lambda・CDK のスタック）の変更が、どの共有くんにまだデプロイされていないかを調べる。
// publish の最後に呼ばれ、反映漏れがあれば1行ずつ警告する（止めはしない）。
// 判定：エンジンのインフラのファイルを最後に変えたコミットの時刻 > そのインスタンスで最後にデプロイした時刻
//   デプロイの時刻は .deployed.json（cdk.mjs deploy が書く）、無ければ cdk-outputs.json の更新時刻。
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENGINE_DIR, INSTANCE_DIR, siblingInstanceDirs } from './instance.mjs';

// ここを変えたらデプロイが要る（publish では配られない）
export const INFRA_PATHS = ['functions', 'lib', 'bin', 'scripts/cdk-app.mjs', 'scripts/load-auth-function.mjs'];

const git = (...args) => {
  try { return execFileSync('git', ['-C', ENGINE_DIR, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
};
export const engineHead = () => git('rev-parse', '--short', 'HEAD') || null;

/** インフラを最後に変えたコミット（時刻と件名） */
export function lastInfraChange() {
  const line = git('log', '-1', '--format=%cI%x09%h%x09%s', '--', ...INFRA_PATHS);
  if (!line) return null;
  const [at, hash, subject] = line.split('\t');
  return { at, hash, subject };
}

export function deployedAt(dir) {
  const stamp = path.join(dir, '.deployed.json');
  if (existsSync(stamp)) { try { return JSON.parse(readFileSync(stamp, 'utf8')).at; } catch { /* 下へ */ } }
  const outputs = path.join(dir, 'cdk-outputs.json');
  return existsSync(outputs) ? statSync(outputs).mtime.toISOString() : null;
}

export function staleInstances(dirs = [INSTANCE_DIR, ...siblingInstanceDirs()]) {
  const change = lastInfraChange();
  if (!change) return [];
  return dirs.filter((dir) => { const at = deployedAt(dir); return !at || Date.parse(at) < Date.parse(change.at); })
    .map((dir) => ({ dir, change, deployedAt: deployedAt(dir) }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const s of staleInstances()) {
    console.log(`🚧 ${s.dir} の共有くんに、エンジンのインフラの変更（${s.change.hash} ${s.change.subject}）がまだデプロイされていません → npm --prefix ${s.dir} run deploy`);
  }
}
