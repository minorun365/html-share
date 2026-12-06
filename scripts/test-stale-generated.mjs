#!/usr/bin/env node
// 原稿より古い発表用ページを送らないための回帰テスト。
//
//   発表用ページと書体の画像は .gitignore に入っていて、作った環境にしか無い。
//   別の環境に残った古い生成物を publish すると、古いページが配られて書体の画像も消える。
//   「原稿のほうが新しければ送らない」「同じか生成物が新しければ送る」をここで固定する。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { staleGeneratedReason } from './stale-generated.mjs';

const dir = mkdtempSync(path.join(tmpdir(), 'stale-generated-'));
try {
  const md = path.join(dir, 'deck.md');
  const html = path.join(dir, 'deck.present.html');
  writeFileSync(md, '# deck');
  writeFileSync(html, '<html></html>');
  const at = (file, sec) => utimesSync(file, sec, sec);

  /** 原稿が新しい → 送らない */
  at(html, 1_000_000); at(md, 1_000_100);
  assert.match(staleGeneratedReason(html) ?? '', /原稿 deck\.md のほうが新しい/);

  /** 生成物が新しい → 送る */
  at(html, 1_000_200);
  assert.equal(staleGeneratedReason(html), null);

  /** 1秒以内の差は同じとみなす */
  at(html, 1_000_000); at(md, 1_000_001);
  assert.equal(staleGeneratedReason(html), null);

  /** 原稿が無い生成物・普通のページは対象外 */
  const lone = path.join(dir, 'other.present.html');
  writeFileSync(lone, '');
  assert.equal(staleGeneratedReason(lone), null);
  const page = path.join(dir, 'deck.html');
  writeFileSync(page, ''); at(page, 1);
  assert.equal(staleGeneratedReason(page), null);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('✅ test-stale-generated');
