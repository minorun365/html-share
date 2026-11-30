/**
 * pages.yaml の全エントリについて、トップの見出し（テーマ）が日本語ラベルを
 * 持っているかを検査する。
 *
 * build.mjs は `streamLabels[stream] ?? stream` でフォールバックするため、
 * 登録漏れは落ちずに「claude-book」「doctor-2026」のようなキー文字列が一覧へ並ぶ。
 * 見た目が壊れないので気づけない。2026-08-27 の棚卸しでは 61 テーマがこの状態だった。
 */
import { readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';

import { instanceConfig, instancePath } from './instance.mjs';
import { themeOf } from './stream-theme.mjs';

const config = parseYaml(readFileSync(instancePath('pages.yaml'), 'utf8')) ?? {};
// テーマ定義は { label, chip, dues } の形（2026-09-27 から）。旧形式の文字列も読む
const labels = Object.fromEntries(Object.entries(config.streams ?? {}).map(([key, def]) =>
  [key, (def && typeof def === 'object') ? (def.label ?? '') : def]));
const pages = (config.pages ?? []).filter(Boolean);

const counts = new Map();
for (const entry of pages) {
  const relPath = typeof entry === 'string' ? entry : entry.path;
  if (!relPath) continue;
  const key = (typeof entry === 'string' ? null : entry.stream) ?? themeOf(relPath);
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

const failures = [];

const unlabeled = [...counts.entries()]
  .filter(([key]) => !Object.hasOwn(labels, key))
  .sort((a, b) => b[1] - a[1]);
if (unlabeled.length > 0) {
  failures.push(
    `streams: に見出しが無いテーマ ${unlabeled.length} 件（キーがそのまま一覧へ出ます）\n` +
      unlabeled.map(([k, n]) => `      ${String(n).padStart(3)}件  ${k}`).join('\n'),
  );
}

// ラベルが英数字だけ＝日本語になっていない見出し。イベント名・製品名・社名の実名は許す。
// 許す接頭辞は共通の分に、インスタンスの instance.json の asciiLabelPrefixes を足す。
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const allowPrefixes = ['OSS', 'AWS', 'AI', 'MCP', 'X', 'Qiita', 'Claude', 'Bedrock', 're:Invent',
  ...instanceConfig().asciiLabelPrefixes];
const ALLOW_ASCII = new RegExp(`^(${allowPrefixes.map(escapeRe).join('|')})`);
const asciiOnly = Object.entries(labels).filter(
  ([, label]) => !/[ぁ-んァ-ヶ一-龠｜（）]/.test(String(label)) && !ALLOW_ASCII.test(String(label)),
);
if (asciiOnly.length > 0) {
  failures.push(
    `日本語になっていない見出し ${asciiOnly.length} 件\n` +
      asciiOnly.map(([k, v]) => `      ${k} → ${v}`).join('\n'),
  );
}

const orphans = Object.keys(labels).filter((key) => !counts.has(key));
if (orphans.length > 0) {
  // 掲載が0件になった見出しは消し忘れ。落とさずに知らせるだけにする（案件が復活しうる）
  console.log(`ℹ️  掲載0件の見出し ${orphans.length} 件: ${orphans.join(' / ')}`);
}

if (failures.length > 0) {
  console.error('❌ テーマ見出しの検査に失敗しました');
  for (const f of failures) console.error(`  - ${f}`);
  console.error('\n  直し方: pages.yaml の streams: へ日本語の見出しを1行足す。');
  process.exit(1);
}

console.log(`✅ テーマ見出し ${counts.size} 件すべてに日本語の見出しがあります（${pages.length}ページ）`);
