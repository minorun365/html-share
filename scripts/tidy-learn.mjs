// カテゴリーの付け直しから学ぶ部品（夜間整頓 tidy.mjs と、ページを載せる page-put.mjs が使う）。
//
// 前の晩の「ページ→テーマ」（tidy/state.json）と今の索引を比べ、別のテーマへ移されたページを tidy/lessons.json に残す。
//   moves  … 元のテーマが残っているのに移されたページ（分類の直し）。1ページ1件で、最後の移動だけを持つ
//   merged … ページごと無くなったテーマと行き先（統合・改名）
// 使い道は3つ：夜の判定の材料に先例として渡す／ページを載せるときに直しと食い違うテーマを止める／直された割合を週ごとに測る。
import { existsSync, readFileSync } from 'node:fs';
import { instancePath } from './instance.mjs';
import { caseGroupOf } from './stream-guard.mjs';

export const LESSONS_FILE = () => instancePath('tidy', 'lessons.json');
const MOVES_MAX = 500;
/** 1つのフォルダの直しを、決まりとして扱い始める件数 */
const RULE_MIN = 2;
const LESSONS_PER_PAGE = 5;
const RECENT_LESSONS = 20;
const DAY = 86400e3;

export const emptyLessons = () => ({ moves: {}, merged: {} });

/** 無ければ空。壊れているときは例外にする（空とみなして上書きすると、貯めた直しが消えるため） */
export function loadLessons(file = LESSONS_FILE()) {
  if (!existsSync(file)) return emptyLessons();
  const data = JSON.parse(readFileSync(file, 'utf8'));
  return { moves: data.moves ?? {}, merged: data.merged ?? {} };
}

/** previous（パス → 前のテーマ）と今のページを比べ、移された分を足した lessons を返す */
export function learn(lessons, { previous, pages, date, defined = [] }) {
  const next = { moves: { ...lessons.moves }, merged: { ...lessons.merged } };
  const alive = new Set([...defined, ...pages.map((p) => p.stream)]); // ページ0件でも定義の残るテーマは、無くなったと数えない
  const gone = new Map();
  let added = 0;
  for (const p of pages) {
    const from = previous.get(p.path) ?? previous.get(p.movedFrom);
    if (!from || !p.stream || from === p.stream) continue;
    if (alive.has(from)) {
      const known = next.moves[p.path];
      if (known?.from === from && known.to === p.stream) continue;
      delete next.moves[p.path]; // 並びの末尾＝新しい、を保つ
      next.moves[p.path] = { title: p.title ?? '', from, to: p.stream, date };
      added += 1;
    } else {
      const to = gone.get(from) ?? new Map();
      to.set(p.stream, (to.get(p.stream) ?? 0) + 1);
      gone.set(from, to);
    }
  }
  for (const [from, to] of gone) {
    const [main] = [...to].sort((a, b) => b[1] - a[1])[0];
    if (next.merged[from]?.to === main) continue;
    next.merged[from] = { to: main, date };
    added += 1;
  }
  const paths = Object.keys(next.moves);
  for (const old of paths.slice(0, Math.max(0, paths.length - MOVES_MAX))) delete next.moves[old];
  return { lessons: next, added };
}

/** 無くなったテーマの行き先を、いまあるテーマに着くまでたどる。着かなければ null */
export function mergedInto(key, lessons, isAlive) {
  const visited = new Set();
  let at = key;
  while (!isAlive(at)) {
    if (visited.has(at) || !lessons.merged[at]) return null;
    visited.add(at);
    at = lessons.merged[at].to;
  }
  return at === key ? null : at;
}

const words = (text) => new Set(String(text ?? '').toLowerCase().match(/[a-z0-9]{3,}|[ァ-ヶー]{3,}|[一-龠]{2,}/g) ?? []);
// どの案件のパス・題にも出てくる語。重なっても近い先例とはみなさない
const COMMON = /^((19|20)\d\d|html|tasks|work|misc|internal|clients|private|slides|docs|notes|claude|code)$/;

/** その1ページの判定に近い先例。同じ案件フォルダの直しを先に、次に題とパスの語が重なる直しを並べる */
export function lessonsFor(page, lessons, flatDirs = []) {
  const group = caseGroupOf(page.path, flatDirs)?.key;
  const mine = words(`${page.path} ${page.title}`);
  return Object.entries(lessons.moves)
    .filter(([path]) => path !== page.path)
    .map(([path, m], order) => {
      const shared = [...words(`${path} ${m.title}`)].filter((w) => mine.has(w) && !COMMON.test(w)).length;
      return { path, ...m, order, score: (group && caseGroupOf(path, flatDirs)?.key === group ? 100 : 0) + shared };
    })
    .filter((m) => m.score >= 2)
    .sort((a, b) => b.score - a.score || b.order - a.order)
    .slice(0, LESSONS_PER_PAGE)
    .map(({ path, title, from, to }) => ({ path, title, from, to }));
}

/** 新しい順の先例（どのページにも共通で渡す） */
export const recentLessons = (lessons) => Object.entries(lessons.moves).slice(-RECENT_LESSONS).reverse()
  .map(([path, { title, from, to }]) => ({ path, title, from, to }));

/** 同じ案件フォルダのページが、いまどのテーマに何枚入っているか */
export function siblingStreams(relPath, pages, flatDirs = []) {
  const group = caseGroupOf(relPath, flatDirs)?.key;
  const out = {};
  if (group) for (const p of pages) if (p.path !== relPath && caseGroupOf(p.path, flatDirs)?.key === group) out[p.stream] = (out[p.stream] ?? 0) + 1;
  return out;
}

/**
 * ページを載せるときのテーマを、これまでの直しに合わせる。
 *   ・もう無いテーマ … まとめた先のテーマへ読み替える
 *   ・載せ直すページの原稿に、直す前のテーマが書いたまま … 直した後のテーマを保つ（読み替えないと直しが元へ戻る）
 *   ・同じ案件フォルダのページが、そのテーマから別のテーマへそろって移されている … 止めて移し先を示す
 */
export function applyLessons({ stream, relPath, lessons, streams, pages, previousStream = null, explicit = false, flatDirs = [], split = false }) {
  if (!stream) return { stream };
  const isAlive = (key) => Object.hasOwn(streams, key) || pages.some((p) => p.stream === key);
  if (!isAlive(stream)) {
    const to = mergedInto(stream, lessons, isAlive);
    return to ? { stream: to, note: `テーマ ${stream} は ${to} へまとめてあるので、${to} で載せます` } : { stream };
  }
  if (previousStream && previousStream !== stream) {
    const own = lessons.moves[relPath];
    if (!explicit && own?.from === stream && own.to === previousStream) {
      return { stream: previousStream, note: `このページは ${stream} から ${previousStream} へ移してあるので、${previousStream} のまま載せます` };
    }
    return { stream };
  }
  if (previousStream || split) return { stream };
  const group = caseGroupOf(relPath, flatDirs)?.key;
  if (!group) return { stream };
  const fixes = Object.entries(lessons.moves).filter(([path, m]) => m.from === stream && caseGroupOf(path, flatDirs)?.key === group);
  const targets = new Set(fixes.map(([, m]) => m.to));
  const stillThere = pages.some((p) => p.source !== relPath && p.stream === stream && caseGroupOf(p.source, flatDirs)?.key === group);
  if (fixes.length < RULE_MIN || targets.size !== 1 || stillThere) return { stream };
  const [to] = targets;
  if (!isAlive(to)) return { stream };
  return { stream, error: `同じ案件（${group}）のページ ${fixes.length} 件は、テーマ「${stream}」から「${to}」へ移してあります。--stream ${to} で載せてください。\n`
    + '  別の催し・別の相手の件だと確かめたときだけ --split を付けると、このテーマで載せられます' };
}

const mondayOf = (date) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };

/**
 * 自動で付けたテーマが、あとから変えられた割合を週（月曜はじまり）ごとに数える。
 * 週が終わって7日たった時点の数で固定する。どの週も同じ長さだけ待った数にしないと、週どうしを比べられないため。
 * moved＝元のテーマが残っているのに移された（判定の誤り）、merged＝テーマごとまとめられた。消えたページは数えない。
 */
export function weeklyAccuracy({ runs, pages, today, frozen = {}, defined = [] }) {
  const now = new Map();
  for (const p of pages) if (p.movedFrom) now.set(p.movedFrom, p.stream);
  for (const p of pages) now.set(p.path, p.stream);
  const alive = new Set([...defined, ...pages.map((p) => p.stream)]);
  const weeks = {};
  for (const run of runs) {
    const week = mondayOf(run.date);
    for (const a of run.applied ?? []) {
      if (a.type !== 'assign' || !now.has(a.path)) continue;
      const w = (weeks[week] ??= { n: 0, moved: 0, merged: 0 });
      w.n += 1;
      if (now.get(a.path) !== a.stream) w[alive.has(a.stream) ? 'moved' : 'merged'] += 1;
    }
  }
  const out = {};
  for (const week of [...new Set([...Object.keys(frozen), ...Object.keys(weeks)])].sort()) {
    if (frozen[week]?.fixedOn) { out[week] = frozen[week]; continue; }
    if (!weeks[week]) continue;
    const due = new Date(Date.parse(`${week}T00:00:00Z`) + 13 * DAY).toISOString().slice(0, 10);
    out[week] = { ...weeks[week], ...(today > due ? { fixedOn: today } : {}) };
  }
  return out;
}
