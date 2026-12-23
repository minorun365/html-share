// 索引の全件の控え（page-put.mjs）を確かめる
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadScanCache, mergeFresh, saveScanCache, SCAN_CACHE_FILE } from './page-put.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'scan-cache-'));
try {
  assert.equal(loadScanCache({ dir }), null, '控えが無ければ null');
  const items = [{ pk: 'page#a', kind: 'page', title: '古い' }, { pk: 'src#x', kind: 'src', slug: 'a' }];
  saveScanCache(items, dir);
  assert.deepEqual(loadScanCache({ dir }), items, '書いた控えを読める');
  const first = JSON.parse(readFileSync(path.join(dir, SCAN_CACHE_FILE), 'utf8')).savedAt;
  await new Promise((r) => setTimeout(r, 20));
  saveScanCache(items, dir);
  assert.equal(JSON.parse(readFileSync(path.join(dir, SCAN_CACHE_FILE), 'utf8')).savedAt, first, '控えから作った項目を書き戻しても、控えの日付は変えない');
  assert.equal(loadScanCache({ dir, now: Date.now() + 13 * 3600e3, maxHours: 12 }), null, '古い控えは使わない');
  process.env.MY_BRIEFS_FRESH_INDEX = '1';
  assert.equal(loadScanCache({ dir }), null, 'MY_BRIEFS_FRESH_INDEX=1 なら使わない');
  delete process.env.MY_BRIEFS_FRESH_INDEX;
  writeFileSync(path.join(dir, SCAN_CACHE_FILE), '{壊れた');
  assert.equal(loadScanCache({ dir }), null, '壊れた控えは使わない');

  const merged = mergeFresh(items, { 'page#a': { pk: 'page#a', kind: 'page', title: '新しい' }, 'page#b': { pk: 'page#b', kind: 'page' }, 'src#x': null });
  assert.deepEqual(merged.map((i) => i.pk).sort(), ['page#a', 'page#b']);
  assert.equal(merged.find((i) => i.pk === 'page#a').title, '新しい', '表から読んだ値で差し替える');
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log('✅ test-scan-cache OK');
