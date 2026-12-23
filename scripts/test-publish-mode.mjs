#!/usr/bin/env node
// publish.sh の「いつ送るか」の判定を検証する。
//
// 通常回線では即時送信、帯域節約モード中だけ配送デーモンへ委ねる、という分岐は
// 間違えても画面上は何も起きない（黙って古いページが残るだけ）。目で気づけないので機械で見る。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publishSh = readFileSync(path.join(ROOT, 'scripts/publish.sh'), 'utf8');

// 本体から関数の実体を切り出して評価する（テスト用に写経すると、片方だけ直って気づけない）
const fnMatch = publishSh.match(/^lowband_active\(\) \{[\s\S]*?^\}/m);
if (!fnMatch) {
  console.error('❌ publish.sh から lowband_active() を取り出せませんでした');
  process.exit(1);
}

const now = Math.floor(Date.now() / 1000);
const cases = [
  { name: 'フラグ無し（通常回線）', flag: null, active: false },
  { name: '期限が先（発動中）', flag: `STARTED_AT=1\nEXPIRES_AT=${now + 3600}\n`, active: true },
  { name: '期限切れ（自動解除済み）', flag: `STARTED_AT=1\nEXPIRES_AT=${now - 60}\n`, active: false },
  { name: '期限なし（lowband on none）', flag: 'STARTED_AT=1\nEXPIRES_AT=0\n', active: true },
  { name: 'EXPIRES_AT 行が無い', flag: 'STARTED_AT=1\n', active: true },
];

let failed = 0;
for (const c of cases) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'lowband-'));
  mkdirSync(path.join(home, '.claude/state'), { recursive: true });
  if (c.flag) writeFileSync(path.join(home, '.claude/state/lowband'), c.flag);

  const script = `${fnMatch[0]}\nif lowband_active; then echo active; else echo inactive; fi\n`;
  const out = execFileSync('bash', ['-c', script], { env: { ...process.env, HOME: home } })
    .toString()
    .trim();
  rmSync(home, { recursive: true, force: true });

  const got = out === 'active';
  if (got === c.active) {
    console.log(`  ✅ ${c.name} → ${c.active ? '配送待ちへ積む' : '即時送信'}`);
  } else {
    console.log(`  ❌ ${c.name} → 期待 ${c.active} / 実際 ${got}`);
    failed++;
  }
}

// PUBLISH_NOW と PUBLISH_DEFER の上書きが残っているか（消すと分岐が固定化する）
for (const key of ['PUBLISH_NOW', 'PUBLISH_DEFER']) {
  if (publishSh.includes(`\${${key}:-}`)) {
    console.log(`  ✅ ${key} での上書きが残っている`);
  } else {
    console.log(`  ❌ ${key} での上書きが publish.sh から消えている`);
    failed++;
  }
}

if (failed) {
  console.error(`\n❌ publish の送信タイミング判定に ${failed} 件の不一致`);
  process.exit(1);
}
console.log('✅ publish の送信タイミング判定 OK');
