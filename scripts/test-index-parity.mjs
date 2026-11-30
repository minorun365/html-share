#!/usr/bin/env node
// 索引の項目（.index-items.json）だけから作った一覧が、いまの配送（build.mjs）の一覧と一致するかを確かめる。
// build のあとに打つ：  node scripts/engine.mjs test-index-parity.mjs
// 一致しないあいだは、正本を台帳から索引へ移してはいけない（画面の一覧が変わる）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { INSTANCE_DIR } from './instance.mjs';
import { manifestFromIndex } from './index-items.mjs';

const read = (...parts) => JSON.parse(readFileSync(path.join(INSTANCE_DIR, ...parts), 'utf8'));
const index = read('.index-items.json');
const shelfFile = path.join(INSTANCE_DIR, 'shelf.yaml');
const shelfItems = existsSync(shelfFile) ? ((parseYaml(readFileSync(shelfFile, 'utf8')) ?? {}).items ?? []) : null;

for (const [account, file] of [['work', ['site', 'manifest.json']], ['me', ['site', 'me', 'manifest.json']]]) {
  const expected = read(...file);
  // 「今日」は一覧を作った日（JST）。期限の繰り上がりを同じ日で判定する
  const today = new Date(new Date(expected.generatedAt).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  const actual = manifestFromIndex(index, { account, shelfItems: Array.isArray(shelfItems) ? shelfItems : shelfItems === null ? null : [], today, generatedAt: expected.generatedAt });
  assert.deepEqual(JSON.parse(JSON.stringify(actual)), expected, `${account} の一覧が一致しません`);
  console.log(`✅ 索引から作った一覧が一致（${account}：配信中 ${expected.pages.length} 件・保管庫 ${expected.archived.length} 件）`);
}
