#!/usr/bin/env node
// 週1回のピン留めの見直し：終わった案件のスター・押しピンを外し、控えている案件を足す。本人の付け外しを先例として覚える。
//
//   node scripts/pins.mjs due                                    見直す週か（要るなら終了コード0、済んでいれば3）
//   node scripts/pins.mjs collect --out 材料.json                 本人の付け外しを覚え、モデルへ渡す材料を集める
//   node scripts/pins.mjs apply 判定.json [--dry-run]              判定のうち決まりに合うものだけを本人設定へ書く
//
// 判定はモデル（週1回の定期実行から呼ぶ。指示は scripts/pins-prompt.md）が書き、本人設定へ書くのはこのスクリプトだけ。
// 結果は固定ページ「共有くん整頓」（tidy.mjs render）に出る。
//
// 本人の操作は、画面の保存 API が残す pinLog（いつ・どれを・付けた/外した）から読む。前の週との差から推測しないのは、
// Claude のセッションや stars:follow の書き込みを本人の操作と取り違えるため。
// 記録は tidy/pins.json の1つ：ops（本人の操作）・runs（自動の見直し）・cursor（pinLog をどこまで読んだか）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { instancePath } from './instance.mjs';
import { openPreferences, STAR_PREFIX } from './star-follow.mjs';
import { jstToday, parseDues } from './stream-dues.mjs';

const DAY = 86400e3;
const FILE = () => instancePath('tidy', 'pins.json');
const STARS_MAX = 3; // スターは喫緊の1〜2件用。重なる週だけ3件まで
const STAR_DAYS = 14; // スターを付けてよい、期限までの日数
const CHANGES_MAX = 12; // 1回で動かす数
const HOLD_DAYS = 14; // 本人が触った印を、自動では逆にしない日数
const QUIET_DAYS = 21; // 期限の無い案件を「止まっている」とみなす日数
const REVERT_DAYS = 28; // 自動の変更を本人が戻したと数える日数
const OPS_MAX = 300;
const RUNS_MAX = 60;

const readJson = (file, fallback) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback);
const writeJson = (file, value) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 1)}\n`); renameSync(`${file}.tmp`, file); };
export const emptyRecord = () => ({ cursor: null, ops: [], runs: [] });
export const loadRecord = (file = FILE()) => ({ ...emptyRecord(), ...readJson(file, {}) });
const jstDate = (at) => jstToday(Date.parse(at));
const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** 直近の日曜（今日が日曜なら今日）。この日より後に見直していなければ、見直す週とみなす */
export function lastSunday(today) {
  return new Date(Date.parse(today) - new Date(`${today}T00:00:00Z`).getUTCDay() * DAY).toISOString().slice(0, 10);
}
export const isDue = (record, today) => !record.runs.length || record.runs.at(-1).date < lastSunday(today);

/** 無くなったテーマのキーを、まとめた先へ読み替える */
const resolver = (redirects, alive) => (key) => {
  const visited = new Set();
  let at = key;
  while (!alive.has(at) && redirects[at] && !visited.has(at)) { visited.add(at); at = redirects[at]; }
  return at;
};

/** 索引の項目と本人設定から、テーマごとの今の状態を作る。進行中の決まりは画面（shell/index.html の liveShelf）と同じ */
export function themesOf({ items, prefs, today }) {
  const pages = new Map();
  for (const item of items) {
    if (item.kind !== 'page' || item.removed || !item.stream) continue;
    if (!pages.has(item.stream)) pages.set(item.stream, []);
    pages.get(item.stream).push(item);
  }
  const defs = new Map(items.filter((i) => i.kind === 'stream').map((i) => [i.key, i.def]));
  const graceDay = new Date(Date.parse(today) - DAY).toISOString().slice(0, 10);
  const shelf = new Map();
  for (const item of items.find((i) => i.kind === 'shelf')?.items ?? []) {
    if (!item?.stream || item.done) continue;
    const dues = parseDues(defs.get(item.stream)).dues;
    if (dues.length && dues.every((d) => d.date < graceDay)) continue; // 期限を全部過ぎた台帳の項目は画面から下りている
    shelf.set(item.stream, item);
  }
  const stars = new Set((prefs.starredSources ?? []).filter((v) => v.startsWith(STAR_PREFIX)).map((v) => v.slice(STAR_PREFIX.length)));
  const added = new Set(prefs.shelfAdded ?? []);
  const lowered = new Set(prefs.shelfDone ?? []);
  return new Map([...pages].map(([key, list]) => {
    list.sort((a, b) => String(b.date).localeCompare(String(a.date)));
    const def = defs.get(key);
    const { dues } = parseDues(def);
    const ledger = shelf.get(key);
    // 開いた日は既読の印から読む（未読に戻した印は v が null）
    const opened = list.map((p) => prefs.readMarks?.[p.source]).filter((m) => m?.v && m.at).map((m) => m.at).sort().at(-1);
    return [key, {
      key,
      label: (typeof def === 'object' ? def?.label : def) ?? key,
      star: stars.has(key),
      pin: ledger ? !lowered.has(ledger.id) : added.has(key),
      ledgerId: ledger?.id ?? null,
      note: ledger?.note ?? null,
      dues,
      pages: list.length,
      lastPage: jstDate(list[0].date),
      lastOpened: opened ? jstDate(opened) : null,
      recentPages: list.slice(0, 4).map((p) => `${jstDate(p.date)} ${p.title}`),
    }];
  }));
}

/** pinLog の1件を「どのテーマの、スターか進行中を、付けたか外したか」へ直す。テーマに付かない印は null */
function opOf(entry, shelfStreams) {
  if (entry.field === 'starredSources') return entry.value.startsWith(STAR_PREFIX) ? { kind: 'star', key: entry.value.slice(STAR_PREFIX.length), on: entry.on } : null;
  if (entry.field === 'shelfAdded') return { kind: 'pin', key: entry.value, on: entry.on };
  // shelfDone は「下ろした印」なので、足されたら外した操作になる
  const key = shelfStreams.get(entry.value);
  return key ? { kind: 'pin', key, on: !entry.on } : null;
}

/** 本人の付け外しを覚え、直前の自動の変更を戻したものには、その変更へ印を付ける。元の record は変えない */
export function learnPins(record, { pinLog = [], themes, shelfItems = [], today }) {
  const next = structuredClone(record);
  const shelfStreams = new Map(shelfItems.filter((i) => i?.stream).map((i) => [i.id, i.stream]));
  const groups = new Map();
  const fresh = pinLog.filter((e) => !record.cursor || e.at > record.cursor);
  for (const entry of fresh) {
    const op = opOf(entry, shelfStreams);
    if (!op) continue;
    const id = `${op.kind}|${op.key}`;
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push({ ...op, at: entry.at });
  }
  let learned = 0;
  for (const list of groups.values()) {
    const last = list.at(-1);
    if (list.length % 2 === 0) continue; // 付けてすぐ外した（またはその逆）で、元の状態に戻っている
    const theme = themes.get(last.key);
    const date = jstDate(last.at);
    const due = theme?.dues.find((d) => d.date >= date);
    const op = {
      at: last.at, kind: last.kind, key: last.key, label: theme?.label ?? last.key, on: last.on,
      dueIn: due ? daysBetween(date, due.date) : null,
      lastPage: theme?.lastPage ?? null,
    };
    const run = next.runs.findLast((r) => r.at < last.at && daysBetween(r.at, last.at) <= REVERT_DAYS
      && r.changes.some((c) => c.kind === op.kind && c.key === op.key));
    const change = run?.changes.find((c) => c.kind === op.kind && c.key === op.key);
    if (change && change.on !== op.on) { change.revertedOn = date; op.reverted = change.reason ?? true; }
    next.ops.push(op);
    learned += 1;
  }
  if (fresh.length) next.cursor = fresh.at(-1).at;
  next.ops = next.ops.slice(-OPS_MAX);
  return { record: next, learned, today };
}

/** 見直しの回ごとの当たり具合。fixed＝自動の変更を本人が戻した数、missed＝自動が動かさず、本人が次の回までに自分で動かした数 */
export function pinAccuracy(record) {
  return record.runs.map((run, i) => {
    const until = record.runs[i + 1]?.at ?? '9999';
    return {
      date: run.date,
      changed: run.changes.length,
      fixed: run.changes.filter((c) => c.revertedOn).length,
      missed: record.ops.filter((o) => !o.seed && !o.reverted && o.at > run.at && o.at <= until).length,
    };
  });
}

/**
 * 記録がまだ無いインスタンスの初期値。いま付いている印と下ろした印を、本人の操作として読み込む。
 * 付けた日は分からないので、付いている印は古い操作とみなし（終わった案件を初回から外せる）、下ろした印は今の操作とみなす（すぐ付け直さない）。
 */
export function seedRecord({ themes, prefs, shelfItems = [], now }) {
  const old = new Date(Date.parse(now) - 60 * DAY).toISOString();
  const row = (kind, key, on) => ({ at: on ? old : now, kind, key, label: themes.get(key).label, on, dueIn: null, lastPage: themes.get(key).lastPage, seed: true });
  const lowered = shelfItems.filter((i) => i?.stream && (prefs.shelfDone ?? []).includes(i.id)).map((i) => i.stream);
  const starred = (prefs.starredSources ?? []).filter((v) => v.startsWith(STAR_PREFIX)).map((v) => v.slice(STAR_PREFIX.length));
  const alive = (keys) => [...new Set(keys)].filter((key) => themes.has(key));
  return { ...emptyRecord(), ops: [
    ...alive(starred).map((key) => row('star', key, true)),
    ...alive(prefs.shelfAdded ?? []).map((key) => row('pin', key, true)),
    ...alive(lowered).filter((key) => !themes.get(key).pin).map((key) => row('pin', key, false)),
  ] };
}

/** モデルへ渡す材料。今の印が付いているテーマと、動いている・期限が先にあるテーマだけに絞る */
export function materialOf({ themes, record, today, resolve = (key) => key }) {
  const recent = (date, days) => Boolean(date) && daysBetween(date, today) <= days;
  const ops = record.ops.map((o) => ({ ...o, key: resolve(o.key) }));
  const candidates = [...themes.values()]
    .filter((t) => t.star || t.pin || t.dues.some((d) => d.date >= today) || recent(t.lastPage, 30) || recent(t.lastOpened, 14))
    .sort((a, b) => b.lastPage.localeCompare(a.lastPage))
    .map((t) => ({ ...t, history: ops.filter((o) => o.key === t.key).slice(-4).map(({ at, kind, on, reverted }) => ({ date: jstDate(at), kind, on, ...(reverted ? { reverted } : {}) })) }));
  return {
    today,
    themes: candidates,
    lessons: ops.slice(-60).reverse().map(({ at, ...o }) => ({ date: jstDate(at), ...o })),
    reverted: record.runs.flatMap((r) => r.changes.filter((c) => c.revertedOn).map((c) => ({ date: r.date, ...c }))).slice(-30).reverse(),
    accuracy: pinAccuracy(record).slice(-8),
  };
}

/** その変更を自動で行ってよいか。行えない理由を返す（よければ null） */
export function refuse(change, { themes, ops, today }) {
  const theme = themes.get(change.key);
  if (!theme) return 'ページのあるテーマではない';
  if (!['star', 'pin'].includes(change.kind) || typeof change.on !== 'boolean') return '形式が違う';
  if (theme[change.kind] === change.on) return 'すでにその状態';
  if (!String(change.reason ?? '').trim()) return '理由が無い';
  const future = theme.dues.find((d) => d.date >= today);
  const duePassed = theme.dues.some((d) => d.date < today);
  if (change.on) {
    if (change.kind === 'star' && !(future && daysBetween(today, future.date) <= STAR_DAYS)) return `${STAR_DAYS}日以内の期限が無い`;
  } else if (future && (change.kind === 'pin' || daysBetween(today, future.date) <= STAR_DAYS)) return '期限が先にある';
  const last = ops.findLast((o) => o.kind === change.kind && o.key === change.key);
  if (last && last.on !== change.on) {
    const since = jstDate(last.at);
    if (change.on) {
      // 本人が外したものは、そのあとに新しいページが足され、期限も先にあるときだけ付け直す
      if (daysBetween(since, today) < HOLD_DAYS || !future || theme.lastPage <= since) return '本人が外した';
    } else {
      // 本人が付けたものは、付けたあとに期限が過ぎたか、動きが止まったときだけ外す
      const finished = duePassed && theme.dues.some((d) => d.date >= since && d.date < today);
      const quiet = daysBetween(theme.lastPage, today) > QUIET_DAYS && daysBetween(since, today) >= HOLD_DAYS;
      if (!finished && !quiet) return '本人が付けた';
    }
  }
  return null;
}

/** 判定から、書いてよい変更と新しい本人設定を作る。外すほうを先に当て、スターの上限は外したあとの数で見る */
export function planPins({ decisions, themes, prefs, ops, today }) {
  const changes = [];
  const rejected = [];
  let starred = (prefs.starredSources ?? []).slice();
  let shelfAdded = (prefs.shelfAdded ?? []).slice();
  let shelfDone = (prefs.shelfDone ?? []).slice();
  const seen = new Set();
  const wanted = (Array.isArray(decisions?.changes) ? decisions.changes : []).filter((c) => c && typeof c === 'object')
    .sort((a, b) => Number(a.on) - Number(b.on));
  for (const item of wanted) {
    const id = `${item.kind}|${item.key}`;
    const starCount = starred.filter((v) => v.startsWith(STAR_PREFIX) && themes.has(v.slice(STAR_PREFIX.length))).length;
    const why = seen.has(id) ? '同じ印の判定が2つある'
      : refuse(item, { themes, ops, today })
        ?? (changes.length >= CHANGES_MAX ? `1回に動かすのは${CHANGES_MAX}件まで` : null)
        ?? (item.kind === 'star' && item.on && starCount >= STARS_MAX ? `スターは${STARS_MAX}件まで` : null);
    seen.add(id);
    const theme = themes.get(item.key);
    const row = { kind: item.kind, key: item.key, label: theme?.label ?? item.key, on: item.on, reason: String(item.reason ?? '').trim().slice(0, 80) };
    if (why) { rejected.push({ ...row, why }); continue; }
    if (item.kind === 'star') {
      const value = STAR_PREFIX + item.key;
      starred = item.on ? [...starred, value] : starred.filter((v) => v !== value);
    } else if (item.on) {
      if (theme.ledgerId) shelfDone = shelfDone.filter((v) => v !== theme.ledgerId);
      else shelfAdded = [...shelfAdded, item.key];
    } else {
      shelfAdded = shelfAdded.filter((v) => v !== item.key);
      if (theme.ledgerId) shelfDone = [...shelfDone, theme.ledgerId];
    }
    changes.push(row);
  }
  return { changes, rejected, prefs: { ...prefs, starredSources: starred, shelfAdded, shelfDone } };
}

async function loadAll(today) {
  const { openStore } = await import('./page-put.mjs');
  const items = await (await openStore()).scan();
  const redirects = readJson(instancePath('tidy', 'stream-redirects.json'), {});
  const store = await openPreferences();
  const view = (prefs) => themesOf({ items, prefs, today });
  const shelfItems = items.find((i) => i.kind === 'shelf')?.items ?? [];
  return { store, view, shelfItems, redirects };
}

export async function collectPins({ today = jstToday() } = {}) {
  const { store, view, shelfItems, redirects } = await loadAll(today);
  const prefs = await store.read();
  const themes = view(prefs);
  const first = !existsSync(FILE());
  const base = first ? seedRecord({ themes, prefs, shelfItems, now: new Date().toISOString() }) : loadRecord();
  const { record, learned } = learnPins(base, { pinLog: prefs.pinLog, themes, shelfItems, today });
  if (first || learned || record.cursor !== base.cursor) writeJson(FILE(), record);
  return { material: materialOf({ themes, record, today, resolve: resolver(redirects, new Set(themes.keys())) }), learned };
}

export async function applyPins(decisions, { dryRun = false, today = jstToday(), now = new Date().toISOString() } = {}) {
  const { store, view, redirects, shelfItems } = await loadAll(today);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await store.read();
    const themes = view(before);
    // 材料を集めてから今までに本人が触った印も、先例に入れてから判定する
    const { record } = learnPins(loadRecord(), { pinLog: before.pinLog, themes, shelfItems, today });
    const resolve = resolver(redirects, new Set(themes.keys()));
    const plan = planPins({ decisions, themes, prefs: before, ops: record.ops.map((o) => ({ ...o, key: resolve(o.key) })), today });
    if (dryRun) return plan;
    if (plan.changes.length && !await store.write(before, plan.prefs)) continue;
    record.runs = [...record.runs, { date: today, at: now, changes: plan.changes, rejected: plan.rejected }].slice(-RUNS_MAX);
    writeJson(FILE(), record);
    return plan;
  }
  throw new Error('本人が付け外しをしている最中のため、ピン留めを書けませんでした（次の回でやり直します）');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    if (cmd === 'due') {
      process.exit(isDue(loadRecord(), jstToday()) ? 0 : 3);
    } else if (cmd === 'collect') {
      const { material, learned } = await collectPins();
      const at = rest.indexOf('--out');
      if (at >= 0) writeJson(rest[at + 1], material); else console.log(JSON.stringify(material, null, 1));
      console.error(`材料：テーマ ${material.themes.length}／新しく覚えた本人の操作 ${learned}／先例 ${material.lessons.length}`);
    } else if (cmd === 'apply') {
      const file = rest.find((a) => !a.startsWith('--'));
      const decisions = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(decisions.changes)) throw new Error('判定に changes の一覧がありません');
      const { changes, rejected } = await applyPins(decisions, { dryRun: rest.includes('--dry-run') });
      for (const c of changes) console.log(`${c.on ? '＋' : '－'} ${c.kind === 'star' ? 'スター' : '進行中'} ${c.label}：${c.reason}`);
      for (const c of rejected) console.log(`見送り ${c.key}（${c.why}）`);
      console.error(`変更 ${changes.length}／見送り ${rejected.length}${rest.includes('--dry-run') ? '（dry-run）' : ''}`);
    } else {
      console.error('使い方: pins.mjs due | collect --out 材料.json | apply 判定.json [--dry-run]'); process.exit(2);
    }
  } catch (e) { console.error(`⚠️ ${e.message}`); process.exit(1); }
}
