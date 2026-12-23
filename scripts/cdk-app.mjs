#!/usr/bin/env node
// cdk.json の "app" から呼ぶ入口。エンジンの bin/app.ts を、エンジンの ts-node で動かす。
// cwd はインスタンスのまま（bin/app.ts が MY_BRIEFS_HOME か cwd からインスタンスを決める）。
import { spawnSync } from 'node:child_process';
import { enginePath, INSTANCE_DIR } from './instance.mjs';

const result = spawnSync(
  enginePath('node_modules', '.bin', 'ts-node'),
  ['--prefer-ts-exts', enginePath('bin', 'app.ts')],
  { stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR } },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
