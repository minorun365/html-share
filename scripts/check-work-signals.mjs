#!/usr/bin/env node
// 個人用の共有くんへ、仕事の中身のページが載りかけていないかを見張る（publish の前に呼ぶ。止めずに警告だけ出す）。
// 置き場はデータの持ち主で決める（会社の会議名・顧客・社内のやり取りは仕事用の共有くんへ）。
// 個人プランのセッションは既定で個人用へ載せるので、載せる時点で気づけるようにする。
//
// 設定は instance.json の workSignals：{ "words": [...], "days": 3 }。無いインスタンス（仕事用）では何もしない。
// 直近 days 日に更新したページだけ、題名とパスを見る。意図して個人用に置くページは台帳の行に workOk: true。
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { INSTANCE_DIR } from './instance.mjs';

const inst = JSON.parse(fs.readFileSync(path.join(INSTANCE_DIR, 'instance.json'), 'utf8'));
const cfg = inst.workSignals;
if (!cfg || !Array.isArray(cfg.words) || cfg.words.length === 0) process.exit(0);

const base = path.resolve(INSTANCE_DIR, inst.repoBase || '..');
const since = Date.now() - (cfg.days ?? 3) * 86400e3;
const { ledgerEntries } = await import('./pages-entry.mjs');
const pages = ledgerEntries(INSTANCE_DIR, YAML.parse);

const hits = [];
for (const p of pages) {
  if (!p?.path || p.workOk) continue;
  const file = path.join(base, p.path);
  let st;
  try { st = fs.statSync(file); } catch { continue; }
  if (st.mtimeMs < since || !st.isFile()) continue;
  // 本文まで見ると公開登壇や技術メモの一般語に当たって警告が埋もれるので、題名とパスだけを見る
  const text = `${p.title || ''}\n${p.path}`;
  const found = cfg.words.filter((w) => text.includes(w));
  if (found.length) hits.push({ p, found });
}

if (hits.length) {
  console.error(`⚠ 仕事の中身らしいページが個人用の共有くんに ${hits.length} 件あります（直近${cfg.days ?? 3}日の更新分）。`);
  for (const { p, found } of hits) console.error(`   - ${p.title || p.path}｜語: ${found.slice(0, 4).join('・')}｜${p.path}`);
  console.error('   会社の会議名・顧客・社内のやり取りなら、work へ移して仕事用の共有くん（work/apps/my-briefs）へ載せ直してください。');
  console.error('   個人用でよいと決めたページは、台帳の行に workOk: true を足す（索引が正本なら page:put -- <HTML> --work-ok on）と次から出ません。');
}
