#!/usr/bin/env node
// ページの索引の回帰テスト（AWS へは触らない。置き場は JSON ファイル）。
//   page-meta    … <head> の brief-* の meta を読む
//   index-store  … 項目の往復、slug を一度決めたら変えない・渡さない、消したページの slug を再利用しない
//   page-put     … 前の状態（共有・期限・停止）を引き継ぎ、引数で上書きする
//   状態・整理   … ページを作り直さない状態の変更、テーマの定義、期限切れの共有と保管庫への移動の判定
//   index-view   … 表の中身から画面のファイルを作る（Lambda の中身）。持ち主の対応表も同じ項目から作れる
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { renderViews } from '../functions/index-view.mjs';
import { ownersFromIndex } from './index-items.mjs';
import { fileStore, indexFromItems, itemsFromIndex, pageKey, resolveSlug, SlugTakenError } from './index-store.mjs';
import { readPageMeta } from './page-meta.mjs';
import { applyState, entryFor, syncCommands } from './page-put.mjs';
import { plan } from './index-retention.mjs';
import { groupFiles, shellStamp } from './shell-put.mjs';
import { streamPatch } from './stream-set.mjs';
import { EXCLUDE, applyReplacements, findLeaks } from './export-public.mjs';
import { liveExtensionEntries } from './share-extension.mjs';
import { markTitle } from './title-mark.mjs';

const tmp = mkdtempSync(path.join(tmpdir(), 'kyoyukun-index-test-'));
try {
  // title-mark：完成品として開く4種類だけに印を付け、それについての報告には付けない
  for (const [title, file, want] of [
    ['新製品の紹介', 'talks/a.present.html', '🖥️ 新製品の紹介'],
    ['園芸の本｜本文のゲラ', 'book/reader/index.html', '📖 園芸の本｜本文のゲラ'],
    ['園芸の本｜組み直した版', 'book/garden-gera-2026-05-10.html', '📖 園芸の本｜組み直した版'],
    ['園芸の本のゲラ｜見出しの付け直し', 'book/headings.html', '園芸の本のゲラ｜見出しの付け直し'],
    ['園芸の本｜ゲラの共有の方式', 'book/garden-gera-sharing-2026-05-10.html', '園芸の本｜ゲラの共有の方式'],
    ['園芸の本 初稿で確認する点', 'book/first-draft-guide-2026-05-10.html', '園芸の本 初稿で確認する点'],
    ['植物園めぐり 5/10（日）しおり（持ち物）', 'trip/plan.html', '🎒 植物園めぐり 5/10（日）しおり（持ち物）'],
    ['しおりの直し方', 'trip/fix.html', 'しおりの直し方'],
    ['種まきの記事 追記プレビュー 5/10（日）｜園芸の本', 'blog/p.html', '📝 種まきの記事 追記プレビュー 5/10（日）｜園芸の本'],
    ['下書きの保存先の比較', 'blog/c.html', '下書きの保存先の比較'],
    ['📖 📖 新刊のゲラ', 'book/x.html', '📖 新刊のゲラ'],
    ['🎞️ 新製品の紹介', 'talks/a.present.html', '🖥️ 新製品の紹介'],
  ]) assert.equal(markTitle(title, file, ''), want);

  // page-meta
  assert.deepEqual(readPageMeta(`<html><head><meta charset="utf-8"><meta name="brief-stream" content="kyoyukun">
    <meta content='both' name='brief-account'><meta name="brief-standalone" content="corners"><meta name="brief-context" content="none"></head>
    <body><meta name="brief-stream" content="body-is-ignored"></body></html>`),
  { stream: 'kyoyukun', account: 'both', standalone: 'corners' });
  assert.deepEqual(readPageMeta('<html><head><title>x</title></head></html>'), {});

  // index-store：往復
  const page = (slug, source, more = {}) => ({
    slug, source, title: `題 ${slug}`, date: '2026-11-30T00:00:00.000Z', repository: 'personal', stream: 's', account: 'work',
    archived: false, shareMode: null, shareRoot: null, shareDir: null, until: null, keep: null, revoke: false, extend: null, titleSet: false, standalone: false, movedFrom: null, ...more,
  });
  const index = {
    pages: [page('a', 'docs/a.html'), page('b', 'docs/b.html', { account: 'me', date: '2026-11-29T00:00:00.000Z' }),
      page('c', 'docs/c.html', { archived: true, account: 'both', revoke: true })],
    streams: { s: { label: '見出し', chip: 'チップ', account: 'work', dues: { '2099-01-01': '本番' } }, t: { label: '別' } },
  };
  const shelf = [{ id: 'x', stream: 's', added: new Date('2026-11-01T00:00:00Z') }];
  const items = itemsFromIndex(index, shelf);
  const back = indexFromItems(items);
  assert.deepEqual(back.index, index);
  assert.deepEqual(back.shelfItems, [{ id: 'x', stream: 's', added: '2026-11-01' }], '日付は YYYY-MM-DD の文字列にそろえる');
  assert.deepEqual(Object.keys(back.index.streams), ['s', 't'], 'テーマは定義した順');

  // slug：同じパスは同じ slug、空いていなければハッシュ付き、消したページの slug は使わない
  const store = fileStore(path.join(tmp, 'store.json'));
  for (const item of items) await store.put(item);
  assert.deepEqual(await resolveSlug(store, { source: 'docs/a.html', baseSlug: 'zzz', hashed: 'zzz-1' }), { slug: 'a', isNew: false, from: 'docs/a.html' });
  assert.deepEqual(await resolveSlug(store, { source: 'other/a.html', baseSlug: 'a', hashed: 'a-123456' }), { slug: 'a-123456', isNew: true });
  assert.deepEqual(await resolveSlug(store, { source: 'new/moved.html', movedFrom: 'docs/b.html', baseSlug: 'moved', hashed: 'moved-1' }), { slug: 'b', isNew: false, from: 'docs/b.html' });
  await assert.rejects(store.createPage(page('a', 'other/a.html')), SlugTakenError, '使用中の slug は取れない');
  await assert.rejects(store.createPage(page('fresh', 'docs/a.html')), SlugTakenError, '同じパスに2つ目の slug は作れない');
  await store.createPage(page('fresh', 'docs/fresh.html'));
  await store.put({ ...(await store.get(pageKey('fresh'))), removed: true });
  assert.ok(!indexFromItems(await store.scan()).index.pages.some((p) => p.slug === 'fresh'), '消したページは一覧に出ない');
  assert.deepEqual(await resolveSlug(store, { source: 'x/fresh.html', baseSlug: 'fresh', hashed: 'fresh-9' }), { slug: 'fresh-9', isNew: true }, '消したページの slug は再利用しない');

  // page-put：前の状態を引き継ぎ、引数で上書きする
  const previous = page('p', 'docs/p.html', { shareMode: 'public', shareRoot: 'public', shareDir: 'p', until: '2099-01-01', revoke: true, stream: 'old', account: 'both' });
  assert.deepEqual(entryFor({ relPath: 'docs/p.html', slug: 'p', meta: { stream: 'new' }, flags: {}, previous }),
    { path: 'docs/p.html', slug: 'p', share: 'public', until: '2099-01-01', revoke: true, stream: 'new', account: 'both' });
  assert.deepEqual(entryFor({ relPath: 'docs/p.html', slug: 'p', meta: {}, flags: { share: 'off', revoke: 'off', title: '題' }, previous }),
    { path: 'docs/p.html', slug: 'p', revoke: false, stream: 'old', account: 'both', title: '題' });
  assert.equal(entryFor({ relPath: 'x/p.html', slug: 'p', meta: {}, flags: { 'moved-from': 'docs/p.html' }, previous }).movedFrom, 'docs/p.html');
  assert.equal(entryFor({ relPath: 'y/p.html', slug: 'p', meta: {}, flags: { 'moved-from': 'x/p.html' }, previous: { ...previous, movedFrom: 'docs/p.html' } }).movedFrom, 'docs/p.html',
    '2回移しても最初のパスを残す');
  assert.equal(entryFor({ relPath: 'docs/p.html', slug: 'p', meta: {}, flags: {}, previous: { ...previous, titleSet: true, title: '指定した題' } }).title, '指定した題',
    '題を指定してあったページは、載せ直しても題を保つ');
  assert.deepEqual(entryFor({ relPath: 'n.html', slug: 'n', meta: { stream: 's' }, flags: { share: 'internal', until: '2099-02-02' }, previous: null }),
    { path: 'n.html', slug: 'n', stream: 's', share: true, until: '2099-02-02' });
  assert.throws(() => entryFor({ relPath: 'n.html', slug: 'n', meta: {}, flags: { share: 'everyone' }, previous: null }), /不正/);
  for (const command of syncCommands('pages/p')) {
    assert.equal(command[2], 'site/pages/p/');
    assert.equal(command[3], 's3://__BUCKET__/pages/p/', '送り先はそのページのフォルダだけ');
  }

  // 状態だけ変える：共有をやめる・止める・延ばす
  assert.deepEqual(applyState(previous, { share: 'off', revoke: 'on' }), { ...previous, shareMode: null, shareRoot: null, shareDir: null, until: null, revoke: true });
  assert.equal(applyState(previous, { extend: 'p:1:2' }).extend, 'p:1:2');
  assert.equal(applyState({ ...previous, extend: 'p:1:2' }, { extend: '' }).extend, null);
  assert.throws(() => applyState(previous, { share: 'public' }), /載せ直/);

  // テーマの定義：渡した項目だけ書き換える
  assert.deepEqual(streamPatch(['--label', '見出し', '--chip', '短い名前', '--account', 'both', '--due', '2099-01-01=本番', '--due', '2099-02-01']),
    { label: '見出し', chip: '短い名前', account: 'both', dues: { '2099-01-01': '本番', '2099-02-01': null } });
  assert.deepEqual(streamPatch(['--no-dues']), { dues: {} });
  assert.throws(() => streamPatch(['--account', 'everyone']), /work/);
  assert.throws(() => streamPatch(['--chip', '全角で十二文字を超える長い名前']), /全角/);

  // 毎日の整理：期限を過ぎた共有をやめ、続ける理由の無い古いページを保管庫へ
  {
    const old = '2026-01-01T00:00:00.000Z';
    const now = Date.parse('2026-11-30T00:00:00Z');
    const pages = [
      page('expired', 'e.html', { date: old, shareMode: 'public', shareRoot: 'public', shareDir: 'expired', until: '2026-11-01' }),
      page('shared', 's.html', { date: old, shareMode: 'public', shareRoot: 'public', shareDir: 'shared', until: '2099-01-01' }),
      page('stale', 'x.html', { date: old }),
      page('opened', 'o.html', { date: old }),
      page('fresh', 'f.html', { date: '2026-11-29T00:00:00.000Z' }),
      page('gone', 'g.html', { date: old, archived: true }),
    ];
    const ctx = { today: '2026-11-30', now, starred: new Set(), shelfStreams: new Set(), lastOpened: { opened: '2026-11-28T00:00:00Z' } };
    const todo = plan(pages, { today: '2026-11-30', ctx });
    assert.deepEqual(todo.expire.map((p) => p.slug), ['expired']);
    assert.deepEqual(todo.archive.map((p) => p.slug), ['expired', 'stale'], '期限切れで共有をやめたページは、ほかに理由が無ければ保管庫へ');
    assert.deepEqual(plan(pages, { today: '2026-11-30', ctx: null }).archive, [], '材料が無い・古いときは1件も移さない');
  }

  // 画面の部品：ヘッダーごとの組に分ける
  assert.deepEqual(groupFiles(['index.html', 'me/index.html', 'sw.js', 'icons/icon-192.png', 'share-config.json']).map((g) => g.files),
    [['index.html', 'me/index.html'], ['sw.js'], ['icons/icon-192.png', 'share-config.json']]);
  // 画面の部品の印：中身・ヘッダー・送り先のどれかが変われば違う値になり、変わらなければ同じ値になる（publish ごとに送り直さない）
  {
    const groups = groupFiles(['index.html', 'sw.js']);
    const files = { 'index.html': 'a', 'sw.js': 'b' };
    const stamp = shellStamp(groups, (f) => files[f], 'bucket-1');
    assert.equal(shellStamp(groupFiles(['sw.js', 'index.html']), (f) => files[f], 'bucket-1'), stamp, '並び順では変わらない');
    assert.notEqual(shellStamp(groups, (f) => ({ ...files, 'sw.js': 'c' })[f], 'bucket-1'), stamp, '中身が変われば送る');
    assert.notEqual(shellStamp(groups, (f) => files[f], 'bucket-2'), stamp, '送り先が変われば送る');
  }

  // 公開リポジトリへの書き出し：外へ出せない語を止める
  {
    const gate = { words: ['社名'], patterns: ['(?<![0-9a-fA-F-])[1-9][0-9]{11}(?![0-9])'] };
    assert.deepEqual(findLeaks(`a\n// 社名 の決まり\naccount: ${'123456'}${'789012'}\naccount: 000000000000\nid: bbbbbbbb-0000-4000-8000-000000000002`, gate).map((h) => h.line), [2, 3]);
    const rules = { replace: [{ files: ['a.md'], from: '赤い花', to: '花' }] };
    assert.equal(applyReplacements('a.md', '赤い花と赤い花', rules), '花と花', '公開版だけの置き換えは全部の箇所に当てる');
    assert.equal(applyReplacements('b.md', '赤い花', rules), '赤い花', '書いていないファイルは置き換えない');
    assert.ok(EXCLUDE.some((re) => re.test('docs/x.html')), '作業の記録は書き出さない');
  }

  // index-view：表の中身から画面のファイルを作る
  const files = renderViews(items, new Date('2026-11-30T03:00:00Z'), 'index-view/');
  assert.deepEqual(Object.keys(files).sort(), ['index-view/archive.json', 'index-view/list.json', 'index-view/manifest.json',
    'index-view/me/archive.json', 'index-view/me/list.json', 'index-view/me/manifest.json']);
  const work = JSON.parse(files['index-view/manifest.json']);
  assert.deepEqual(work.pages.map((p) => p.slug), ['a']);
  assert.deepEqual(work.archived.map((p) => p.slug), ['c'], 'both の保管庫は仕事の一覧にも出る');
  assert.equal(work.pages[0].streamLabel, '見出し');
  assert.deepEqual(work.shelf.map((s) => s.id), ['x']);
  assert.deepEqual(work.streamDues, { s: [{ date: '2099-01-01', what: '本番' }] });
  assert.deepEqual(JSON.parse(files['index-view/me/manifest.json']).pages.map((p) => p.slug), ['b']);
  assert.equal(JSON.parse(files['index-view/list.json']).archivedCount, 1);
  // 持ち主の対応表：配信中のページだけ
  assert.deepEqual(ownersFromIndex(index, liveExtensionEntries), { me: ['b'], both: [], revoked: [], extended: [] });

  console.log('✅ ページの索引: meta の読み取り・項目の往復・slug の不変・状態の引き継ぎと変更・テーマの定義・毎日の整理・一覧の作り直し');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
