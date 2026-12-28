// 配信の保持期限と共有の期限を決める純粋関数。build.mjs と週次の棚卸し（share-review.mjs）が使う。
//
// 方針
//   - ページは最終更新から RETAIN_DAYS 日で配信から外し、一覧の「保管庫」にタイトルだけ残す
//     （元のHTMLは各リポジトリに残る。配信は s3 sync --delete なので、外せば S3 からも消える）
//   - ただし次のどれかに当てはまれば配信を続ける：keep の日付がまだ先／共有中／スター付き／
//     進行中の棚のテーマ／直近 RECENT_DAYS 日に本人が開いた
//   - 共有（share: true / public）には until:（期限）か keep:（見直し日）が必須。
//     until を過ぎたら共有を自動で止める。keep は止めずに、見直し日を過ぎたら棚卸しへ載せる
//   - 判定の材料（スター・最終閲覧日）は .retention-state.json から読む。古い・無いときは
//     何も外さない（材料が無いまま消すと、使っているページまで消えるため）

// 14日（もとは30日）を過ぎたら、開いたページ（直近 RECENT_DAYS 日）だけを残す
import { parseExtend } from './share-extension.mjs';

export const RETAIN_DAYS = 14;
export const RECENT_DAYS = 14;
/** 状態ファイルがこれより古ければ、保管庫への移動を見送る */
export const STATE_MAX_AGE_DAYS = 3;
/** until を書かずに足したときに案内する既定の長さ */
export const DEFAULT_UNTIL_DAYS = { internal: 14, public: 30 };

const DAY_MS = 86400e3;

/** YAML の値を YYYY-MM-DD に揃える。yaml は日付を文字列で返すが、Date でも受ける */
export function dateOption(value) {
  if (value == null || value === false) return null;
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  const text = String(value).trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) ? text : undefined;
}

export function addDays(day, days) {
  return new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 期限付きURLの期限（UNIX 秒）の日まで配信を続ける keep。今の keep のほうが先ならそのまま返す */
export function keepUntilExpiry(keep, expires) {
  const day = new Date(expires * 1000 + 9 * 3600e3).toISOString().slice(0, 10); // JST の日付
  return keep && keep >= day ? keep : day;
}

/**
 * 画面の「共有URLを発行」は管理面の /sign へ期限とスラッグを渡す。そのアクセスログ1行から、ページと期限を読む。
 * 画面から発行した URL は索引に残らないので、期限の日まで配信を続けるかをこの記録で判定する
 * @returns {{ slug: string, expires: number }|null}
 */
export function signedFromLog(uri, query, status) {
  if (uri !== '/sign' || status !== '200') return null;
  const q = new URLSearchParams(query ?? '');
  const expires = Number(q.get('e'));
  const slug = q.get('s') ?? '';
  return /^[a-z0-9-]+$/.test(slug) && Number.isInteger(expires) && expires > 0 ? { slug, expires } : null;
}

/**
 * 共有の扱いを決める。
 * @returns {{ shareMode: string|null, problem?: string, expired?: boolean, reviewDue?: boolean }}
 */
export function decideShare({ shareMode, until, keep, today }) {
  if (!shareMode) return { shareMode: null };
  if (until === undefined || keep === undefined) {
    return { shareMode: null, problem: 'until / keep の日付が読めません（YYYY-MM-DD で書く）。共有しません' };
  }
  if (!until && !keep) {
    const days = DEFAULT_UNTIL_DAYS[shareMode];
    return {
      shareMode: null,
      problem: `共有には until:（期限）か keep:（見直し日）が必要です。共有しません。例 until: ${addDays(today, days)}`,
    };
  }
  if (until && until < today) return { shareMode: null, expired: true };
  return { shareMode, reviewDue: Boolean(!until && keep && keep < today) };
}

/**
 * 同じ端末（IP と User-Agent）が1時間にこれより多くのページを開いたら、機械的な巡回とみなす。
 * 見た目の検証で全ページを開くと、普通の Chrome や iPhone と同じ User-Agent で記録され、
 * 古いページまで「最近開いた」扱いになって保管庫へ移らなくなるため。
 * 実測（2026-11）で人の閲覧はほぼ1時間25ページ未満、巡回は100ページ超だった
 */
export const CRAWL_PAGES_PER_HOUR = 40;

/**
 * 本人用ページの閲覧記録から、巡回とみなした塊を除いて「ページごとの最終閲覧時刻」を返す。
 * @param {{ at: string, client: string, slug: string }[]} hits at は ISO 8601（UTC）、client は IP と User-Agent をつないだもの
 * @returns {{ lastOpened: Record<string, string>, crawlHours: number }}
 */
export function lastOpenedFromHits(hits, limit = CRAWL_PAGES_PER_HOUR) {
  const buckets = new Map();
  for (const hit of hits) {
    const key = `${hit.at.slice(0, 13)}\t${hit.client}`;
    if (!buckets.has(key)) buckets.set(key, new Set());
    buckets.get(key).add(hit.slug);
  }
  const crawl = new Set([...buckets].filter(([, slugs]) => slugs.size > limit).map(([key]) => key));
  const lastOpened = {};
  for (const hit of hits) {
    if (crawl.has(`${hit.at.slice(0, 13)}\t${hit.client}`)) continue;
    if (!lastOpened[hit.slug] || lastOpened[hit.slug] < hit.at) lastOpened[hit.slug] = hit.at;
  }
  return { lastOpened, crawlHours: crawl.size };
}

/**
 * アクセスログが「直近 RECENT_DAYS 日に開いたか」を判定できる長さまで溜まっているか。
 * ログを取り始めた直後（新しい配信へ切り替えた直後など）は、開いていたページまで外してしまうので見送る
 */
export function logsCoverRecent(state, now = Date.now()) {
  const since = Date.parse(state?.logsSince ?? '');
  return Number.isFinite(since) && now - since >= RECENT_DAYS * DAY_MS;
}

/** 状態ファイルが判定に使える新しさか */
export function stateIsFresh(state, now = Date.now()) {
  const at = Date.parse(state?.generatedAt ?? '');
  return Number.isFinite(at) && now - at <= STATE_MAX_AGE_DAYS * DAY_MS;
}

/**
 * 配信を続けるか、保管庫へ移すか。
 * @returns {string|null} 続ける理由（null なら保管庫へ）
 */
export function keepReason(item, ctx) {
  const { today, now = Date.now(), starred, shelfStreams, lastOpened, signedUntil = {} } = ctx;
  const ageDays = (now - Date.parse(item.date)) / DAY_MS;
  if (ageDays <= RETAIN_DAYS) return 'fresh';
  if (item.keep && item.keep >= today) return 'keep';
  if (item.shareMode) return 'shared';
  // 期限切れのURLを延ばしている間は、その URL で本文が開けるよう配信を続ける（pages.yaml の extend:）
  const nowSec = Math.floor(now / 1000);
  if (parseExtend(item.extend).some((e) => e.until > nowSec)) return 'extended';
  if ((signedUntil[item.slug] ?? 0) > nowSec) return 'signed';
  if (starred.has(item.relPath) || starred.has(`@stream:${item.stream}`)) return 'star';
  if (shelfStreams.has(item.stream)) return 'shelf';
  const opened = Date.parse(lastOpened[item.slug] ?? '');
  if (Number.isFinite(opened) && now - opened <= RECENT_DAYS * DAY_MS) return 'opened';
  return null;
}
