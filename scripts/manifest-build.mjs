// 一覧（manifest.json）を、ページの項目とテーマの定義から組み立てる。ファイルも環境変数も読まない。
//
// build.mjs（台帳 pages.yaml から作る今の配送）と、索引から一覧を作る新しい配送の両方が、同じこの関数で一覧を作る。
// 入力が同じなら出力も同じになるので、台帳をやめるときに「一覧が変わっていないこと」を機械で確かめられる。
import { liveDues, nextDue } from './stream-dues.mjs';

/** チップ名の長さ。全角1・半角0.5で数える。「Forkwell出版イベント」が10 */
export const chipWidth = (text) => [...text].reduce((w, ch) => w + (ch.charCodeAt(0) < 0x80 ? 0.5 : 1), 0);
export const CHIP_MAX_WIDTH = 11;

/**
 * 各ページへ、テーマの見出し（streamLabel）とチップ名（streamChip）を書き込む。
 *
 * 定義に見出しが無いテーマは、キー（`copilot-cowork` のような小文字の識別子）を一覧へ出さず、
 * そのテーマで一番古いページの題名（「｜」より前）を仮の見出しにする。一番古いページを選ぶのは、
 * ページを足すたびに見出しが変わらないようにするため。
 * 戻り値は仮の見出しを付けたテーマ（呼び出し側が警告に使う）。
 */
export function applyStreamNames(items, streamLabels, streamChips) {
  const byStream = new Map();
  for (const item of items) {
    item.streamLabel = streamLabels[item.stream] ?? item.stream;
    item.streamChip = streamChips[item.stream] ?? streamLabels[item.stream] ?? item.stream;
    if (Object.hasOwn(streamLabels, item.stream)) continue;
    if (!byStream.has(item.stream)) byStream.set(item.stream, []);
    byStream.get(item.stream).push(item);
  }
  const unlabeled = [];
  for (const [key, group] of byStream) {
    const oldest = [...group].sort((a, b) => a.date.localeCompare(b.date))[0];
    const label = String(oldest.title ?? '').split(/[｜|]/)[0].trim() || key;
    let chip = '';
    for (const ch of label) {
      if (chipWidth(chip + ch) > CHIP_MAX_WIDTH) break;
      chip += ch;
    }
    for (const item of group) {
      item.streamLabel = label;
      item.streamChip = chip.trim() || label;
    }
    unlabeled.push({ key, label, items: group });
  }
  return unlabeled;
}

/** その一覧（work / me）にこのアカウント値のページ・テーマを出すか */
export const shownIn = (value, account) => value === account || value === 'both';

/**
 * 進行中の棚（shelf.yaml の items）を manifest 用に解決する。
 *
 * 棚はページではなく「まだ終わっていない仕事」の単位で持つ。テーマ（stream）に
 * 紐づく項目はそのテーマの最新ページへ、Slack などページの無い項目は url へ飛ぶ。
 * 締切の翌日を過ぎた項目と done を書いた項目は、ここで落とす（Claude が消し忘れても棚に残らない）。
 * shelfItems が配列でなければ（shelf.yaml が無い）空の棚を返す。today は JST の暦日（YYYY-MM-DD）。
 */
export function buildShelf(shelfItems, pages, streamDues, { account = 'work', streamAccount = () => 'work', today, warn = console.log } = {}) {
  if (!Array.isArray(shelfItems)) return [];
  const items = shelfItems.filter(Boolean);
  const toDate = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : (v == null ? null : String(v)));
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const id = String(item.id ?? '').trim();
    if (!id || seen.has(id)) {
      warn(`⚠️  shelf.yaml: id が空か重複しています（${item.title ?? '無題'}）`);
      continue;
    }
    seen.add(id);
    if (item.done) continue;
    // 棚はアカウントごとに出す。テーマの項目はテーマの持ち主の側、Slack など url だけの項目は仕事の側
    if (!shownIn(item.stream ? streamAccount(String(item.stream)) : 'work', account)) continue;
    // テーマに紐づく項目の期限はテーマの dues が正本（二重管理しない）。
    // テーマ側が未設定のときだけ、移行前の書き方として項目の due を読む
    const own = toDate(item.due);
    const fromStream = item.stream && Object.hasOwn(streamDues, item.stream);
    if (fromStream && own) {
      warn(`⚠️  shelf.yaml: ${id} の due は使いません。期限はテーマ ${item.stream} の dues に書いてください`);
    }
    const allDues = fromStream ? streamDues[item.stream] : (own ? [{ date: own, what: null }] : []);
    const dues = liveDues(allDues, today);
    // 期限を持っていた項目は、最後の日の翌日を過ぎたら棚から落とす
    if (allDues.length > 0 && dues.length === 0) continue;
    const due = nextDue(dues, today)?.date ?? null;
    const entry = { id, title: String(item.title ?? id), due, dues, note: item.note ? String(item.note) : null };
    if (item.stream) {
      const inStream = pages.filter((page) => page.stream === item.stream);
      if (inStream.length === 0) {
        warn(`⚠️  shelf.yaml: ${id} のテーマ ${item.stream} にページがありません`);
        continue;
      }
      // テーマに紐づく項目の名前は、テーマの chip を正とする（title は書かない。二重管理しない）
      if (!item.title) entry.title = inStream[0].streamChip;
      Object.assign(entry, {
        stream: item.stream,
        href: inStream[0].href,
        count: inStream.length,
        last: inStream[0].date,
        ...(item.url ? { url: String(item.url) } : {}),
      });
    } else if (item.url) {
      Object.assign(entry, { url: String(item.url), last: toDate(item.added) });
    } else {
      warn(`⚠️  shelf.yaml: ${id} に stream も url もありません`);
      continue;
    }
    out.push(entry);
  }
  // 締切の近い順。締切の無いものは後ろへ、その中は最近動いた順
  out.sort((a, b) => {
    if (a.due && b.due) return a.due.localeCompare(b.due);
    if (a.due || b.due) return a.due ? -1 : 1;
    return String(b.last ?? '').localeCompare(String(a.last ?? ''));
  });
  return out;
}

/**
 * 一覧を1アカウント分組み立てる。href は各一覧の置き場所からの相対。
 * liveItems・archivedItems は新しい順に並べて渡す。streamKeys は定義のあるテーマのキー（定義順）。
 */
export function buildManifest({
  account, liveItems, archivedItems, streamKeys, streamDueDefs, streamAccount, shelfItems, today, generatedAt, warn = console.log,
}) {
  const items = liveItems.filter((item) => shownIn(item.account, account));
  // 画面は並び順どおりにテーマを日付で区切る。新しい順でなければ今日のテーマが下へ散らばるので、出す前に止める
  const outOfOrder = items.findIndex((item, i) => i > 0 && items[i - 1].date < item.date);
  if (outOfOrder > 0) throw new Error(`manifest(${account}) が新しい順に並んでいません（${outOfOrder}件目）`);
  const usedStreams = new Set(items.map((item) => item.stream));
  const manifest = {
  generatedAt,
  account,
  pages: items.map((item) => ({
    slug: item.slug,
    title: item.title,
    date: item.date,
    repository: item.repository,
    stream: item.stream,
    streamLabel: item.streamLabel,
    streamChip: item.streamChip,
    source: item.relPath,
    // CloudFront の defaultRootObject はルートにしか効かないので index.html まで書く
    // CloudFront の defaultRootObject はルートにしか効かないので index.html まで書く。
    // 個人のページも同じURL（実体の me/ への書き換えは関所が持ち主を引いて行う）
    href: `pages/${item.slug}/index.html`,
    shareMode: item.shareMode,
    sharedHref: item.shareDir ? `${item.shareRoot}/${item.shareDir}/index.html` : null,
  })),
  // 保管庫：配信から外したページ。開けないのでタイトルと戻すための手がかりだけを持つ
  archived: archivedItems.filter((item) => shownIn(item.account, account)).map((item) => ({
    slug: item.slug,
    title: item.title,
    date: item.date,
    stream: item.stream,
    streamLabel: item.streamLabel,
    source: item.relPath,
  })),
  };
  // テーマの期限。過ぎた日は落とし、直近の日は画面側が開くたびに選ぶ（翌朝には次の日へ繰り上がる）
  manifest.streamDues = Object.fromEntries(Object.entries(streamDueDefs)
    .filter(([key]) => shownIn(streamAccount(key), account))
    .map(([key, dues]) => [key, liveDues(dues, today)])
    .filter(([, dues]) => dues.length > 0));
  manifest.shelf = buildShelf(shelfItems, manifest.pages, streamDueDefs, { account, streamAccount, today, warn });
  // 期限を決めていない（dues の欄が無い）テーマ。進行中チップに「期限？」と出して、本人の目でも気づけるようにする
  manifest.streamDuesUnset = streamKeys
    .filter((key) => !Object.hasOwn(streamDueDefs, key) && (shownIn(streamAccount(key), account) || usedStreams.has(key)));
  return manifest;
}
