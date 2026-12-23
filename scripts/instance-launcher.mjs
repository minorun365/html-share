// インスタンス（仕事用 work/apps/my-briefs・個人用 personal/html-share）の scripts/engine.mjs が読み込む本体。
// 以前は同じ70行を両方のインスタンスへ写して「直すときは両方を揃える」運用だった（2026-11-18 にここへ1本化）。
// インスタンス側の engine.mjs は、自分の import.meta.url を渡して forInstance() を呼ぶだけの数行にしてある。
//
//   node scripts/engine.mjs <エンジンの scripts/ 配下のファイル名> [引数…]
//   node scripts/engine.mjs npm-test        … エンジンのテスト一式
//
// .mjs / .cjs は同じプロセスで読み込む（pid・標準入力・シグナルが呼び出し元と一致する）。.sh は bash で起動する。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ENGINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function finish(result) {
  if (result.error) throw result.error;
  if (result.signal) process.kill(process.pid, result.signal);
  process.exit(result.status ?? 1);
}

/** インスタンスの scripts/engine.mjs の import.meta.url から、そのインスタンス用の入口を作る */
export function forInstance(instanceEngineUrl) {
  const INSTANCE_DIR = path.resolve(path.dirname(fileURLToPath(instanceEngineUrl)), '..');

  /** エンジンの scripts/<name> を、このインスタンスで実行する */
  async function runEngine(name, args = []) {
    const file = path.join(ENGINE_DIR, 'scripts', name);
    if (!existsSync(file)) {
      console.error(`❌ 共有くんのエンジンが見つかりません: ${file}`);
      console.error('   MY_BRIEFS_ENGINE でエンジンの場所を指定してください。');
      process.exit(1);
    }
    process.env.MY_BRIEFS_HOME = INSTANCE_DIR;
    process.env.MY_BRIEFS_ENGINE = ENGINE_DIR;
    if (name.endsWith('.sh')) {
      finish(spawnSync('bash', [file, ...args], { stdio: 'inherit', cwd: INSTANCE_DIR }));
    }
    // 読み込まれる側が「直接起動されたか」を argv[1] で見るので、エンジンのファイルに揃える
    process.argv = [process.argv[0], file, ...args];
    if (name.endsWith('.cjs')) {
      createRequire(instanceEngineUrl)(file);
      return;
    }
    await import(pathToFileURL(file).href);
  }

  /** engine.mjs が直接起動されたときだけ、引数どおりに実行する */
  async function mainIfDirect() {
    if (!(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(instanceEngineUrl))) return;
    const [name, ...args] = process.argv.slice(2);
    if (!name) {
      console.error('使い方: node scripts/engine.mjs <scripts/ 配下のファイル名> [引数…]');
      process.exit(1);
    }
    if (name === 'npm-test') {
      finish(spawnSync('npm', ['--prefix', ENGINE_DIR, 'run', 'test'], {
        stdio: 'inherit',
        env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR },
      }));
    }
    await runEngine(name, args);
  }

  return { INSTANCE_DIR, ENGINE_DIR, runEngine, mainIfDirect };
}
