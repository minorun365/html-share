#!/usr/bin/env node
// 個人用インスタンスのために足した設定の回帰テスト。使い捨てのインスタンスを一時フォルダに作って build する。
//
//   contentRoots   … 範囲外のページ（シンボリックリンクで外へ出るもの）を飛ばす／../ の画像を data: URL で埋め込む／
//                    範囲外を指す画像は配信しない／フォルダ内の画像は従来どおり同梱
//   slug:          … 台帳に書いた slug を使う
//   publicSlugUrls … 公開ページを /public/<slug>/ に置く
//   iconsDir       … 同じ名前のアイコンだけ差し替える
//   社内限定       … allowedCidrsFile が無ければ画面の選択肢から外し、share: true を拒む
//   page-add       … 台帳の末尾へ1件足す（コメントを残す・重複は足さない）
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { enginePath } from './instance.mjs';
import { addToLedger } from './page-add.mjs';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'kyoyukun-instance-test-')));
try {
  const repo = path.join(tmp, 'repo');
  const inst = path.join(repo, 'inst');
  const outside = path.join(tmp, 'outside');
  for (const dir of [inst, path.join(inst, 'icons'), path.join(repo, 'docs', 'a'), path.join(repo, 'docs', 'shared'), outside]) {
    mkdirSync(dir, { recursive: true });
  }
  const png = (tag) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(tag)]);
  writeFileSync(path.join(repo, 'docs', 'shared', 'up.png'), png('up'));
  writeFileSync(path.join(repo, 'docs', 'a', 'local.png'), png('local'));
  writeFileSync(path.join(outside, 'secret.png'), png('secret'));
  writeFileSync(path.join(outside, 'secret.html'), '<!doctype html><title>secret</title><p>secret</p>');
  // フォルダの中に置いたシンボリックリンクで、範囲の外の画像を指す
  symlinkSync(path.join(outside, 'secret.png'), path.join(repo, 'docs', 'a', 'linked.png'));
  // 範囲の外のページを指すシンボリックリンク
  symlinkSync(path.join(outside, 'secret.html'), path.join(repo, 'docs', 'leak.html'));
  writeFileSync(path.join(repo, 'docs', 'a', 'page.html'), [
    '<!doctype html><html><head><meta charset="utf-8"><title>テスト</title></head><body>',
    '<img src="../shared/up.png">',
    '<img src="local.png">',
    '<img src="linked.png">',
    '<img src="../../../outside/secret.png">',
    '<p>&lt;img src="../shared/up.png"&gt; はコード例</p>',
    '</body></html>',
  ].join('\n'));
  writeFileSync(path.join(inst, 'icons', 'favicon.ico'), 'orange-favicon');
  writeFileSync(path.join(inst, 'instance.json'), JSON.stringify({
    account: '000000000000', profile: 'test', shareOrigin: 'https://example.test',
    repoBase: '..', contentRoots: ['..'], iconsDir: 'icons', publicSlugUrls: true,
  }));
  writeFileSync(path.join(inst, 'cdk.json'), JSON.stringify({ context: { customDomainName: 'example.test' } }));
  writeFileSync(path.join(inst, 'pages.yaml'), [
    'streams:',
    '  t: { label: テスト, chip: テスト, account: work, dues: {} }',
    'pages:',
    '  - path: docs/a/page.html',
    '    slug: custom-slug',
    '    stream: t',
    '    share: public',
    '    keep: 2099-01-01',
    '  - path: docs/leak.html',
    '    stream: t',
    '  - path: docs/a/page.html',
    '    slug: internal-only',
    '    stream: t',
    '    share: true',
    '    keep: 2099-01-01',
    // 2台の端末で同じページを足して合流したときの重複（path も slug も同じ）。1行目だけを使う
    '  - path: docs/a/page.html',
    '    slug: custom-slug',
    '    stream: t',
    '',
  ].join('\n'));

  const log = execFileSync(process.execPath, [enginePath('scripts', 'build.mjs')], {
    cwd: inst, env: { ...process.env, MY_BRIEFS_HOME: inst, MY_BRIEFS_RETENTION: 'off' }, encoding: 'utf8',
  });
  const site = path.join(inst, 'site');
  const page = readFileSync(path.join(site, 'pages', 'custom-slug', 'index.html'), 'utf8');

  assert.ok(page.includes(`data:image/png;base64,${png('up').toString('base64')}`), '../ の画像は範囲内なら埋め込む');
  assert.ok(page.includes('&lt;img src="../shared/up.png"&gt;'), '本文のコード例は書き換えない');
  assert.ok(existsSync(path.join(site, 'pages', 'custom-slug', 'local.png')), 'フォルダ内の画像は従来どおり同梱する');
  assert.ok(!existsSync(path.join(site, 'pages', 'custom-slug', 'linked.png')), 'シンボリックリンクで範囲外へ出る画像は配信しない');
  assert.ok(!page.includes(png('secret').toString('base64')), '範囲外の画像は埋め込まない');
  assert.match(log, /contentRoots の外を指すので配信しません: linked\.png/);
  assert.match(log, /contentRoots の外を指すので配信しません: \.\.\/\.\.\/\.\.\/outside\/secret\.png/);
  assert.match(log, /docs\/leak\.html: 実体が contentRoots の外にあるので飛ばしました/);
  assert.ok(!existsSync(path.join(site, 'pages', 'leak')), '範囲外のページは作らない');
  assert.match(log, /社内IPを持たないので share: true（社内限定）は使えません/);
  assert.match(log, /path と slug が同じ行が2つ以上あります.*docs\/a\/page\.html/);
  {
    const manifest = JSON.parse(readFileSync(path.join(site, 'manifest.json'), 'utf8'));
    const slugs = [...manifest.pages, ...manifest.archived].map((p) => p.slug);
    assert.equal(slugs.filter((s) => s === 'custom-slug').length, 1, '重複の行は一覧に1回だけ載せる');
    assert.ok(slugs.includes('internal-only'), '同じ path でも slug が違う行は残す');
  }

  assert.ok(existsSync(path.join(site, 'public', 'custom-slug', 'index.html')), '公開ページは /public/<slug>/');
  const manifest = JSON.parse(readFileSync(path.join(site, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.pages.map((p) => [p.slug, p.sharedHref]), [['custom-slug', 'public/custom-slug/index.html'], ['internal-only', null]],
    'share: true は社内IPが無いと共有しない');

  assert.equal(readFileSync(path.join(site, 'favicon.ico'), 'utf8'), 'orange-favicon', 'ルートの favicon も差し替える');
  assert.equal(readFileSync(path.join(site, 'icons', 'favicon.ico'), 'utf8'), 'orange-favicon');
  assert.ok(readFileSync(path.join(site, 'icons', 'icon-192.png')).equals(readFileSync(enginePath('shell', 'icons', 'icon-192.png'))),
    '差し替えが無いアイコンはエンジンのまま');

  // 社内IP（allowedCidrsFile）を持たないインスタンスは、共有の公開範囲に「社内限定」を出さない
  for (const shell of ['index.html', 'mobile-page-shell.js']) {
    const text = readFileSync(path.join(site, shell), 'utf8');
    assert.ok(!text.includes('社内限定</option>'), `${shell} に社内限定の選択肢が残っている`);
    assert.ok(text.includes('<option value="p">IP制限なし</option>'), `${shell} にIP制限なしの選択肢が無い`);
  }

  // page-add: 末尾へ足す・コメントを残す・重複は足さない
  const ledger = '# 台帳のコメント\nstreams:\n  t: { label: テスト }\npages:\n  # ページのコメント\n  - path: docs/a/page.html\n';
  const added = addToLedger(ledger, { path: 'docs/b/new page.html', title: '新しい: ページ', share: 'public', keep: '2099-01-01' });
  assert.ok(added.startsWith(ledger.trimEnd()), '既存の行とコメントはそのまま');
  assert.deepEqual(parse(added).pages.at(-1), { path: 'docs/b/new page.html', title: '新しい: ページ', share: 'public', keep: '2099-01-01' });
  assert.equal(addToLedger(added, { path: 'docs/a/page.html' }), null, '同じパスは足さない');
  const fromEmpty = parse(addToLedger('pages: []\n', { path: 'x.html', share: 'true', until: '2099-01-01' }));
  assert.deepEqual(fromEmpty.pages, [{ path: 'x.html', share: true, until: '2099-01-01' }]);

  console.log('✅ インスタンスの設定: contentRoots（範囲検査・埋め込み）・slug・publicSlugUrls・iconsDir・page-add');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
