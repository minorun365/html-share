// 画面が読む一覧を、台帳（manifest.json）から切り出す。
//
//   list.json    … トップを描くのに要る分だけ。保管庫は件数（archivedCount）だけを持つ
//   archive.json … 保管庫の行。画面で「保管庫」を開いたときにだけ取る
//
// manifest.json は scripts（URL引き・共有・復活・受け継ぎ）が読む台帳として形を変えずに残す。
// 保管庫は1,000件を超えて一覧の4割近くを占め、トップを開くたびに運ぶ理由が無いので分けた（2026-11-15）。
// build.mjs と merge-manifest.mjs（S3 の一覧を足し戻したあと）の両方から呼ぶ。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const VIEW_DIRS = ['', 'me'];

/** manifest オブジェクトから、画面用の2つの JSON 文字列を作る */
export function manifestViews(manifest) {
  const { archived = [], ...rest } = manifest;
  const list = { ...rest, archivedCount: archived.length };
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
export function writeManifestViews(siteDir, write = writeIfChanged) {
  for (const dir of VIEW_DIRS) {
    const file = path.join(siteDir, dir, 'manifest.json');
    if (!existsSync(file)) continue;
    const views = manifestViews(JSON.parse(readFileSync(file, 'utf8')));
    write(path.join(siteDir, dir, 'list.json'), views.list);
    write(path.join(siteDir, dir, 'archive.json'), views.archive);
  }
}
