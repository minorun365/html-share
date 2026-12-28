// 画面が読む一覧を、台帳（manifest.json）から切り出す。
//
//   list.json    … トップを描くのに要る分だけ。保管庫は件数（archivedCount）だけを持つ
//   archive.json … 保管庫の行。画面で「保管庫」を開いたときにだけ取る
//
// manifest.json は scripts（URL引き・共有・復活・受け継ぎ）が読む台帳として形を変えずに残す。
// 保管庫は件数が多く、トップを開くたびに運ぶ理由が無いので分けた。
// build.mjs と merge-manifest.mjs（S3 の一覧を足し戻したあと）の両方から呼ぶ。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const VIEW_DIRS = ['', 'me'];

/**
 * 一覧を軽くする。全行で繰り返すテーマ名は streams の表へ1回だけ書き、他の項目から決まる値と null は省く。
 * 戻すのは画面側（shell/index.html の expandList）。決め方を変えるときは両方を直す
 */
export function compactPages(pages) {
  const streams = {};
  const rows = pages.map((page) => {
    const row = { ...page };
    if (page.stream && (page.streamLabel != null || page.streamChip != null)) {
      const names = { label: page.streamLabel ?? null, chip: page.streamChip ?? null };
      streams[page.stream] ??= names;
      if (JSON.stringify(streams[page.stream]) === JSON.stringify(names)) {
        delete row.streamLabel;
        delete row.streamChip;
      }
    }
    if (page.href === `pages/${page.slug}/index.html`) delete row.href;
    if (page.stream && page.repository === String(page.source).split('/')[0]) delete row.repository;
    if (page.sharedHref == null) delete row.sharedHref;
    if (page.shareMode == null) delete row.shareMode;
    return row;
  });
  return { streams, pages: rows };
}

/** manifest オブジェクトから、画面用の2つの JSON 文字列を作る。compact は軽い形の一覧 */
export function manifestViews(manifest, { compact = false } = {}) {
  const { archived = [], ...rest } = manifest;
  const list = { ...rest, ...(compact ? compactPages(rest.pages ?? []) : {}), archivedCount: archived.length };
  // archive.json は generatedAt を持たない。中身が変わらなければファイルも変わらず、送り直しも起きない
  const archive = { account: manifest.account, archived };
  return {
    list: `${JSON.stringify(list)}\n`,
    archive: `${JSON.stringify(archive)}\n`,
  };
}

const writeIfChanged = (dest, text) => {
  if (existsSync(dest) && readFileSync(dest, 'utf8') === text) return;
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, text);
};

/** site/ と site/me/ の manifest.json から list.json・archive.json を書く。write は差し替え可（build の出力管理） */
export function writeManifestViews(siteDir, write = writeIfChanged, options = {}) {
  for (const dir of VIEW_DIRS) {
    const file = path.join(siteDir, dir, 'manifest.json');
    if (!existsSync(file)) continue;
    const views = manifestViews(JSON.parse(readFileSync(file, 'utf8')), options);
    write(path.join(siteDir, dir, 'list.json'), views.list);
    write(path.join(siteDir, dir, 'archive.json'), views.archive);
  }
}
