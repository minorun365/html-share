// 索引の項目：台帳（pages.yaml）をやめたあとに正本になる形。ページ1件＝1項目、テーマ1つ＝1項目。
//
//   toIndex            … いまの配送（build.mjs）が台帳から解決した結果を、項目の形へ写す
//   manifestFromIndex  … 項目だけから一覧（manifest.json）を作る。台帳もページのファイルも読まない
//
// 2つを通した結果が build.mjs の一覧と一致することを scripts/test-index-parity.mjs が確かめる。
// 一致しているあいだは、正本を台帳から索引（DynamoDB）へ移しても画面の一覧は変わらない。
import { applyStreamNames, buildManifest } from './manifest-build.mjs';
import { parseDues } from './stream-dues.mjs';

const ACCOUNT_VALUES = new Set(['work', 'me', 'both']);

/** ページ1件の項目。題・テーマ・出し先はページの属性、共有と保管庫は「いまの状態」 */
const pageItem = (item, archived) => ({
  slug: item.slug,
  source: item.relPath,
  title: item.title,
  date: item.date,
  repository: item.repository,
  stream: item.stream,
  account: item.account,
  archived,
  shareMode: item.shareMode ?? null,
  shareRoot: item.shareDir ? item.shareRoot : null,
  shareDir: item.shareDir ?? null,
  until: item.until ?? null,
  keep: item.keep ?? null,
  revoke: item.revoke === true,
  extend: item.extend ?? null,
  // 載せ直すときに要る属性（一覧には出ない）
  titleSet: item.titleSet === true,
  standalone: item.corners ? 'corners' : item.standalone === true,
  movedFrom: item.movedFrom ?? null,
});

/** build.mjs が解決したページ（新しい順）とテーマの定義から、索引の中身を作る */
export function toIndex({ liveItems, archivedItems, streamDefs }) {
  return {
    pages: [...liveItems.map((item) => pageItem(item, false)), ...archivedItems.map((item) => pageItem(item, true))],
    // テーマの定義は台帳に書いた形のまま持つ（見出し・チップ・出し先・期限）
    streams: streamDefs,
  };
}

/** テーマの定義から、一覧の組み立てに要る引き当て表を作る（build.mjs の読み方と同じ） */
function streamTables(streamDefs) {
  const entries = Object.entries(streamDefs ?? {});
  const isObj = (def) => def && typeof def === 'object';
  const streamLabels = Object.fromEntries(entries.map(([key, def]) => [key, String(isObj(def) ? (def.label ?? key) : def)]));
  const streamChips = Object.fromEntries(entries.filter(([, def]) => isObj(def) && def.chip).map(([key, def]) => [key, String(def.chip)]));
  const streamAccounts = Object.fromEntries(entries
    .filter(([, def]) => isObj(def) && def.account != null && ACCOUNT_VALUES.has(String(def.account)))
    .map(([key, def]) => [key, String(def.account)]));
  const streamDueDefs = {};
  for (const [key, def] of entries) {
    const { declared, dues } = parseDues(def);
    if (declared) streamDueDefs[key] = dues;
  }
  return { streamLabels, streamChips, streamDueDefs, streamAccount: (key) => streamAccounts[key] ?? 'work', streamKeys: entries.map(([key]) => key) };
}

/** 索引の中身から、一覧を1アカウント分作る */
export function manifestFromIndex(index, { account, shelfItems, today, generatedAt, warn = () => {} }) {
  const tables = streamTables(index.streams);
  const all = index.pages.map((page) => ({
    ...page,
    relPath: page.source,
  }));
  applyStreamNames(all, tables.streamLabels, tables.streamChips);
  // 新しい順。同じ時刻のページは slug の順（build.mjs と同じ）
  const byDate = (list) => [...list].sort((a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug));
  return buildManifest({
    account,
    liveItems: byDate(all.filter((page) => !page.archived)),
    archivedItems: byDate(all.filter((page) => page.archived)),
    streamKeys: tables.streamKeys,
    streamDueDefs: tables.streamDueDefs,
    streamAccount: tables.streamAccount,
    shelfItems,
    today,
    generatedAt,
    warn,
  });
}

/** 索引の中身から、持ち主の対応表（.page-owners.json と同じ形）を作る。extended は呼び出し側が期限切れを落として渡す */
export function ownersFromIndex(index, liveExtensionEntries) {
  const live = index.pages.filter((page) => !page.archived);
  const slugsOf = (value) => live.filter((page) => page.account === value).map((page) => page.slug).sort();
  return {
    me: slugsOf('me'),
    both: slugsOf('both'),
    revoked: live.filter((page) => page.revoke).map((page) => page.slug).sort(),
    extended: live.flatMap((page) => (page.extend ? liveExtensionEntries(page.extend, page.slug) : []))
      .sort(([a], [b]) => a.localeCompare(b)),
  };
}

/**
 * 索引の中身から、画面が読むファイル一式（キー → 本文）を作る。Lambda と手元の確認の両方が使う。
 * manifestViews は manifest-views.mjs の関数（list.json と archive.json の切り出し）。
 */
export function viewsFromIndex(index, { shelfItems, today, generatedAt, manifestViews }) {
  const out = {};
  for (const [account, dir] of [['work', ''], ['me', 'me/']]) {
    const manifest = manifestFromIndex(index, { account, shelfItems, today, generatedAt });
    const views = manifestViews(manifest);
    out[`${dir}manifest.json`] = `${JSON.stringify(manifest, null, 2)}\n`;
    out[`${dir}list.json`] = views.list;
    out[`${dir}archive.json`] = views.archive;
  }
  return out;
}
