#!/usr/bin/env node
// ダッシュボードの一覧（manifest.json）を「足すだけ」にする。publish-sync.sh が、S3 から消さずに送る回にだけ呼ぶ。
//
// 一覧は送った側の手元の台帳から毎回作り直される。手元に無いページ（もう1台の Mac やクラウドのセッションが足して、
// まだ pull していないもの／Actions のチェックアウトに無い、Mac で commit 前のもの）は、そのまま送ると一覧から外れる。
// ページの本体は消さずに送るので URL では開けるのに、一覧に出ない状態になる（2026-11-15）。
// そこで送る直前に、S3 のいまの一覧にあってこちらに無いページのうち、S3 に本体が残っているものを足し戻す。
//
//   node merge-manifest.mjs <site ディレクトリ> <S3 から取った材料のディレクトリ>
//
// 材料のディレクトリには、publish-sync.sh が S3 から取った次のファイルを置く（無いものは飛ばす）。
//   manifest.json / me/manifest.json … S3 のいまの一覧
//   keys.txt                         … S3 のオブジェクトキーの一覧（空白・改行区切り）
// 振る舞い検知（EDR）に止められないよう、Node から aws などの CLI を子プロセス起動しない。S3 との通信はシェル側が持つ。
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { instanceConfig } from './instance.mjs';
import { writeManifestViews } from './manifest-views.mjs';

const [siteDir, remoteDir] = process.argv.slice(2);
if (!siteDir || !remoteDir) {
  console.error('使い方: node merge-manifest.mjs <site ディレクトリ> <S3 から取った材料のディレクトリ>');
  process.exit(1);
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const keysFile = path.join(remoteDir, 'keys.txt');
// キーの一覧が取れなかったときは、本体の有無を確かめられないので一覧（pages）へは足し戻さない
const remoteKeys = existsSync(keysFile)
  ? new Set(readFileSync(keysFile, 'utf8').split(/\s+/).filter(Boolean))
  : null;

/** 足し戻した slug の配列を返す。ファイルは書き換える */
function mergeManifest(local, remote, keys) {
  local.pages ??= [];
  local.archived ??= [];
  const known = new Set([...local.pages, ...local.archived].map((p) => p.slug));
  const added = [];
  for (const listName of ['pages', 'archived']) {
    for (const item of remote?.[listName] ?? []) {
      if (!item?.slug || known.has(item.slug)) continue;
      // 一覧（pages）に足し戻すのは、S3 に本文が残っているものだけ。手元で消したページは本体も消えているので戻らない
      if (listName === 'pages') {
        const key = String(item.href ?? '').replace(/^\//, '');
        if (!keys || !key || !keys.has(key)) continue;
      }
      local[listName].push(item);
      known.add(item.slug);
      added.push(item.slug);
    }
  }
  if (added.length > 0) {
    // build と同じく新しい順に並べ直す
    for (const listName of ['pages', 'archived']) {
      local[listName].sort((a, b) => String(b.date ?? '').localeCompare(String(a.date ?? '')));
    }
  }
  return added;
}

let total = 0;
for (const rel of ['manifest.json', path.join('me', 'manifest.json')]) {
  const localFile = path.join(siteDir, rel);
  if (!existsSync(localFile)) continue;
  const remote = readJson(path.join(remoteDir, rel));
  if (!remote) {
    console.log(`📋 ${rel}: S3 の一覧が取れなかったので受け継ぎなし`);
    continue;
  }
  const local = JSON.parse(readFileSync(localFile, 'utf8'));
  const added = mergeManifest(local, remote, remoteKeys);
  if (added.length === 0) continue;
  writeFileSync(localFile, JSON.stringify(local, null, 2));
  total += added.length;
  console.log(`📋 ${rel}: 手元に無いページ ${added.length} 件を一覧に残しました（${added.join(', ')}）`);
}
if (total > 0) console.log(`📋 一覧の受け継ぎ: 計 ${total} 件`);
// 画面が読む list.json・archive.json も、足し戻した後の一覧から作り直す
if (total > 0) writeManifestViews(siteDir, undefined, { compact: instanceConfig().shellVersion === 'next' });
