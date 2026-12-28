#!/usr/bin/env node
// 共有くんの夜間整頓：テーマの付け忘れ・見出しとチップ名・期日（dues）を、毎晩その日の差分だけ見直す。
//
//   node scripts/tidy.mjs collect --out 材料.json [--backlog]   差分と台帳の傷みを集める（モデルへ渡す材料）
//   node scripts/tidy.mjs apply 材料.json 判定.json [--dry-run]  判定のうち安全なものだけを pages.yaml へ書く
//   node scripts/tidy.mjs seen                                  いまの全ページを「見た」に進める
//   node scripts/tidy.mjs learn [--before 索引の控え.json]        過去の記録（tidy/runs と控え）から直しを学ぶ（最初の1回）
//   node scripts/tidy.mjs render                                固定ページ tidy/tidy-latest.html を組む
//
// 判定はモデル（夜間ルーチン）が書くが、台帳へ書くのはこのスクリプトだけ。
// 書いてよいのは次の4つに限り、それ以外はすべて「提案」として固定ページへ載せるだけにする。
//   assign  … テーマが未定義のページへ既存のテーマを付ける（明示済みの正しい stream は上書きしない）
//   newThemes … 合うテーマが無いページのために、新しいテーマを作って付ける（索引が正本のときだけ。1晩に3つまで）
//   relabel … テーマの label / chip の言い換え（キーは変えない。押しピンはキーに付くので影響しない）
//   dues    … その日に足されたページのテーマに限り、そのページ本文に曜日つきで書かれた未来の日付だけを足す
//             （期限はページが足されたときにだけ進める）
// キーの統合・削除・改名、期日の過ぎたテーマを閉じる、は押しピンや本人の判断に響くので書かない。
//
// 前の晩から別のテーマへ移されたページは tidy/lessons.json に貯め、次の判定の材料に先例として渡す（tidy-learn.mjs）。
//
// 「新しいページ」は tidy/state.json の seen（前回までに見たパス）との差分で決める。本人の操作では変わらない。
// state.json が無い最初の回は、全ページを見たことにして何も出さない（溜まった分は --backlog で一度に片付ける）。
//
// 索引が正本のインスタンス（instance.json の pageIndex が live）では台帳が無いので、索引の項目から台帳と同じ形を作って読み、
// 直す分は索引の項目（ページの stream・テーマの定義）へ書く。判定の決まりは台帳のときと同じ。
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { instanceConfig, instancePath, repoBase, siteTheme } from './instance.mjs';
import { briefCss, BRIEF_DEFS, briefThemes } from './new-brief.mjs';
import { themeOf } from './stream-theme.mjs';
import { streamKey } from './index-store.mjs';
import { hubStreamError } from './hub-streams.mjs';
import { duplicateLabelError, siblingStreamError, streamKeyError, subjectChanged } from './stream-guard.mjs';
import { loadRecord, pinAccuracy } from './pins.mjs';
import { LESSONS_FILE, learn, lessonsFor, loadLessons, mergedInto, recentLessons, siblingStreams, weeklyAccuracy } from './tidy-learn.mjs';
import { futureDateCandidates, jstToday, parseDues } from './stream-dues.mjs';

const LEDGER = instancePath('pages.yaml');
const DIR = instancePath('tidy');
const STATE = path.join(DIR, 'state.json');
const RUNS = path.join(DIR, 'runs');
const PAGE = path.join(DIR, 'tidy-latest.html');
const LABEL_MAX = 40;
const CHIP_MAX_WIDTH = 11; // build.mjs と同じ（全角11字相当）
const WHAT_MAX = 20;
const RECENT_PER_THEME = 3;
const NEW_THEMES_MAX = 3; // 1晩に自動で作るテーマの数。残りは次の晩に回る
const ACCURACY = path.join(DIR, 'accuracy.json');
const flatDirs = () => instanceConfig().flatThemeDirs ?? [];

export const chipWidth = (text) => [...text].reduce((w, ch) => w + (ch.charCodeAt(0) < 0x80 ? 0.5 : 1), 0);
const pathOf = (entry) => (typeof entry === 'string' ? entry : entry?.path);
const themeKeyOf = (entry) => (typeof entry === 'object' && entry?.stream) || themeOf(pathOf(entry));
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
const writeAtomic = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.tmp-${process.pid}`; writeFileSync(tmp, text); renameSync(tmp, file); };

/** キーを並べ替えた JSON（比較用） */
function canon(value) {
  if (Array.isArray(value)) return value.map(canon);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canon(value[k])]));
  return value;
}

function loadLedger() {
  const text = readFileSync(LEDGER, 'utf8');
  const data = parseYaml(text) ?? {};
  return { text, data, streams: data.streams ?? {}, pages: (data.pages ?? []).filter(Boolean), mtime: statSync(LEDGER).mtimeMs };
}

/**
 * 索引の項目から、台帳と同じ形（streams・pages）を作る。pages は古い順（台帳の末尾ほど新しいのと同じ並び）。
 * 各ページと各テーマには、書き戻すための元の項目（_item）を付けておく。text が null なのが索引の印。
 */
export function ledgerFromItems(items) {
  const pages = items.filter((i) => i.kind === 'page' && !i.removed && i.source)
    .sort((a, b) => String(a.date ?? '').localeCompare(String(b.date ?? '')) || String(a.slug).localeCompare(String(b.slug)))
    .map((i) => ({ path: i.source, ...(i.title ? { title: i.title } : {}), ...(i.stream ? { stream: i.stream } : {}), ...(i.movedFrom ? { movedFrom: i.movedFrom } : {}), _item: i }));
  const streamItems = items.filter((i) => i.kind === 'stream')
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || String(a.key).localeCompare(String(b.key)));
  const streams = Object.fromEntries(streamItems.map((i) => [i.key, i.def]));
  return { text: null, data: { streams, pages }, streams, pages, mtime: null, streamItems: Object.fromEntries(streamItems.map((i) => [i.key, i])) };
}

function pageText(relPath) {
  const abs = path.join(repoBase(), relPath);
  if (!existsSync(abs)) return { html: '', title: null };
  const html = readFileSync(abs, 'utf8');
  const title = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? null;
  return { html, title };
}

const plain = (html) => html.replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
  .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ').trim();

const pageRows = (ledger) => ledger.pages.map((p) => ({ path: pathOf(p), movedFrom: p?.movedFrom, title: p?.title, stream: themeKeyOf(p) }));

const loadRuns = () => (existsSync(RUNS) ? readdirSync(RUNS) : []).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
  .map((f) => readJson(path.join(RUNS, f), null)).filter(Boolean);

/** previous（パス → 前のテーマ）と今を比べて学び、直された割合も測り直す。足した件数を返す */
export function learnFrom(previous, ledger, today = jstToday()) {
  const pages = pageRows(ledger);
  const { lessons, added } = learn(loadLessons(), { previous, pages, date: today, defined: Object.keys(ledger.streams) });
  if (added) writeAtomic(LESSONS_FILE(), `${JSON.stringify(lessons, null, 1)}\n`);
  const weeks = weeklyAccuracy({ runs: loadRuns(), pages, today, frozen: readJson(ACCURACY, {}), defined: Object.keys(ledger.streams) });
  writeAtomic(ACCURACY, `${JSON.stringify(weeks, null, 1)}\n`);
  return added;
}

/** 前の晩の「ページ→テーマ」。seen と streams は同じ並び */
export function previousStreams() {
  const state = readJson(STATE, null);
  return new Map((state?.streams ?? []).map((stream, i) => [state.seen[i], stream]));
}

// ───────── collect ─────────
export function collect({ backlog = false, today = jstToday(), ledger = loadLedger() } = {}) {
  const { streams, pages } = ledger;
  const state = readJson(STATE, null);
  const seen = new Set(state?.seen ?? pages.map(pathOf));
  // 置き場を移しただけのページ（movedFrom）は、旧パスを見ていれば新着に数えない
  const isSeen = (p) => seen.has(pathOf(p)) || (typeof p === 'object' && p?.movedFrom && seen.has(p.movedFrom));
  const counts = new Map();
  // テーマごとの直近のページ（台帳は末尾ほど新しい）。見出しの label だけで「合うテーマが無い」と決めないよう、
  // 中身の手がかりとしてパスと題を渡す（見出しだけで選ぶと、
  // 同じ話題の新しいページが別テーマの提案に回る）
  const recent = new Map();
  for (const p of pages) {
    const key = themeKeyOf(p);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const list = recent.get(key) ?? [];
    list.push((typeof p === 'object' && p.title) ? `${pathOf(p)}｜${p.title}` : pathOf(p));
    recent.set(key, list.slice(-RECENT_PER_THEME));
  }

  const undefinedTheme = pages.filter((p) => !Object.hasOwn(streams, themeKeyOf(p)));
  // 前の晩までにテーマが決まらなかったページは、決まるまで毎晩材料に入れる
  const target = state || backlog
    ? [...new Map([...pages.filter((p) => !isSeen(p)), ...undefinedTheme].map((p) => [pathOf(p), p])).values()]
    : [];
  const lessons = loadLessons();
  const rows = pageRows(ledger);

  const newPages = target.map((entry) => {
    const rel = pathOf(entry);
    const { html, title } = pageText(rel);
    const key = themeKeyOf(entry);
    return {
      path: rel,
      title: (typeof entry === 'object' && entry.title) || title || path.basename(rel),
      stream: key,
      streamDefined: Object.hasOwn(streams, key),
      streamExplicit: typeof entry === 'object' && Boolean(entry.stream),
      excerpt: plain(html).slice(0, 700),
      dateCandidates: html && !isSeen(entry) ? futureDateCandidates(html, today, { max: 6 }) : [],
      siblings: siblingStreams(rel, rows, flatDirs()),
      lessons: lessonsFor({ path: rel, title: (typeof entry === 'object' && entry.title) || title }, lessons, flatDirs()),
    };
  });

  const themes = Object.entries(streams).map(([key, def]) => {
    const obj = def && typeof def === 'object' ? def : { label: def };
    return { key, ...(hubStreamError(key, false) ? { hub: true } : {}), label: obj.label ?? '', chip: obj.chip ?? '', dues: parseDues(obj).dues, pages: counts.get(key) ?? 0, recentPages: [...(recent.get(key) ?? [])].reverse() };
  });
  const findings = {
    undefinedThemes: [...new Set(undefinedTheme.map(themeKeyOf))],
    emptyThemes: themes.filter((t) => t.pages === 0).map((t) => t.key),
    pastDueThemes: themes.filter((t) => t.dues.length && t.dues.every((d) => d.date < today)).map((t) => t.key),
  };
  return { today, backlog, firstRun: !state, newPages, themes, findings, recentLessons: recentLessons(lessons), mergedThemes: Object.fromEntries(Object.entries(lessons.merged).map(([from, m]) => [from, m.to])) };
}

// ───────── apply ─────────
/** streams の1行（フロー形式）を組み直す。label / chip / dues 以外のキーを持つ定義は扱わない */
function streamLine(indent, key, def) {
  const dues = Object.entries(def.dues ?? {}).sort(([a], [b]) => String(a).localeCompare(String(b)))
    .map(([d, w]) => `${d}: ${JSON.stringify(String(w))}`).join(', ');
  return `${indent}${key}: { label: ${JSON.stringify(def.label)}, chip: ${JSON.stringify(def.chip)}, dues: {${dues ? ` ${dues} ` : ''}} }`;
}

export function apply(material, decisions, { dryRun = false, today = jstToday(), ledger = loadLedger() } = {}) {
  // 索引のときは台帳の行を触らず、書き戻す項目（writes、pk ごとに最後の形）だけを集めて返す。書くのは呼び出し側
  const indexMode = ledger.text === null;
  const lines = indexMode ? null : ledger.text.split('\n');
  const expected = structuredClone(ledger.data);
  const writes = new Map();
  const putStream = (key, def) => {
    const base = ledger.streamItems[key];
    writes.set(base.pk, { ...base, def: structuredClone(def) });
  };
  const applied = [];
  const rejected = [];
  const reject = (item, why) => rejected.push({ ...item, why });

  const keyRe = (key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // テーマの行を探す。1行のフロー形式ならその行、複数行のブロック形式なら1行へ畳んでからその行を返す
  const streamLineIndex = (key) => {
    const flow = lines.findIndex((l) => new RegExp(`^(\\s+)["']?${keyRe(key)}["']?:\\s*\\{.*\\}\\s*$`).test(l));
    if (flow >= 0) return flow;
    const head = lines.findIndex((l) => new RegExp(`^(\\s+)["']?${keyRe(key)}["']?:\\s*$`).test(l));
    if (head < 0) return -1;
    const indent = lines[head].match(/^(\s+)/)[1].length;
    let end = head + 1;
    while (end < lines.length && (lines[end].trim() === '' || lines[end].match(/^(\s*)/)[1].length > indent)) end += 1;
    while (end > head + 1 && lines[end - 1].trim() === '') end -= 1;
    lines.splice(head + 1, end - head - 1);
    return head;
  };
  const newByPath = new Map((material.newPages ?? []).map((p) => [p.path, p]));

  // 0) 新しいテーマ。作れた分のページは、下の assign と同じ検査を通して付ける
  const assigns = [...(decisions.assign ?? [])];
  let created = 0;
  for (const item of decisions.newThemes ?? []) {
    const { key, label, chip } = item;
    const paths = (item.paths ?? []).filter((p) => newByPath.has(p) && !newByPath.get(p).streamDefined);
    if (!indexMode) { reject(item, '台帳が正本のときはテーマを作らない'); continue; }
    if (paths.length === 0) { reject(item, 'テーマの決まっていないページが無い'); continue; }
    const badKey = streamKeyError(key);
    if (badKey) { reject(item, badKey); continue; }
    if (Object.hasOwn(expected.streams, key)) { reject(item, '既にあるテーマ'); continue; }
    const mergedTo = mergedInto(key, loadLessons(), (k) => Object.hasOwn(expected.streams, k));
    if (mergedTo) { reject(item, `前に ${mergedTo} へまとめたテーマ`); continue; }
    if (!label || [...label].length > LABEL_MAX || /[（(].*[）)]\s*$/.test(label)) { reject(item, `label は${LABEL_MAX}字以内・末尾の括弧書きなし`); continue; }
    if (!chip || chipWidth(chip) > CHIP_MAX_WIDTH) { reject(item, `chip は全角${CHIP_MAX_WIDTH}字以内`); continue; }
    const rows = pageRows({ pages: expected.pages });
    if (duplicateLabelError({ key, label, streams: expected.streams, pages: rows })) { reject(item, '同じ案件の見出しのテーマが既にある'); continue; }
    const others = rows.filter((p) => Object.hasOwn(expected.streams, p.stream)).map((p) => ({ source: p.path, stream: p.stream }));
    if (paths.some((p) => siblingStreamError({ stream: key, relPath: p, pages: others, flatDirs: flatDirs() }))) { reject(item, '同じ案件フォルダのページが既存のテーマにそろっている'); continue; }
    if (created >= NEW_THEMES_MAX) { reject(item, `1晩に作るのは${NEW_THEMES_MAX}つまで（次の晩に回す）`); continue; }
    created += 1;
    const order = Math.max(-1, ...Object.values(ledger.streamItems).map((s) => s.order ?? 0)) + created;
    ledger.streamItems[key] = { pk: streamKey(key), kind: 'stream', key, order };
    expected.streams[key] = { label, chip, dues: {} };
    putStream(key, expected.streams[key]);
    applied.push({ type: 'new-theme', key, label, chip, reason: item.reason });
    assigns.push(...paths.map((p) => ({ path: p, stream: key, reason: item.reason, created: true })));
  }

  // 1) assign
  for (const item of assigns) {
    const np = newByPath.get(item.path);
    const entry = expected.pages.find((p) => pathOf(p) === item.path);
    if (!np || !entry) { reject(item, '材料に無いページ'); continue; }
    if (!Object.hasOwn(expected.streams, item.stream)) { reject(item, '台帳に無いテーマ'); continue; }
    if (hubStreamError(item.stream, false)) { reject(item, '横断のテーマには案件のページを入れない'); continue; }
    // ページに付いていた未定義の名前のまま、そのテーマを今作った。ページは書き換えず、付けた記録だけ残す
    if (item.created && themeKeyOf(entry) === item.stream) { applied.push({ type: 'assign', path: item.path, stream: item.stream, reason: item.reason }); continue; }
    if (typeof entry === 'object' && entry.stream && Object.hasOwn(expected.streams, entry.stream)) { reject(item, '明示済みの正しいテーマを上書きしない'); continue; }
    if (typeof entry !== 'object') { reject(item, '文字列だけの項目は扱わない'); continue; }
    if (indexMode) {
      writes.set(entry._item.pk, { ...entry._item, stream: item.stream });
      entry.stream = item.stream;
      np.stream = item.stream;
      applied.push({ type: 'assign', ...item });
      continue;
    }
    const at = lines.findIndex((l) => /^\s*- path:\s*/.test(l) && l.replace(/^\s*- path:\s*/, '').replace(/^["']|["']\s*$/g, '').trim() === item.path);
    if (at < 0) { reject(item, '台帳の行が見つからない'); continue; }
    const indent = lines[at].match(/^(\s*)-/)[1] + '  ';
    let end = at + 1;
    while (end < lines.length && lines[end].startsWith(indent) && !/^\s*- /.test(lines[end])) end += 1;
    const sIdx = lines.slice(at + 1, end).findIndex((l) => /^\s*stream:/.test(l));
    if (sIdx >= 0) lines[at + 1 + sIdx] = `${indent}stream: ${item.stream}`;
    else lines.splice(at + 1, 0, `${indent}stream: ${item.stream}`);
    entry.stream = item.stream;
    np.stream = item.stream;
    applied.push({ type: 'assign', ...item });
  }

  // 2) relabel
  for (const item of decisions.relabel ?? []) {
    const def = expected.streams[item.key];
    if (!def || typeof def !== 'object') { reject(item, '台帳に無いテーマ'); continue; }
    if (Object.keys(def).some((k) => !['label', 'chip', 'dues'].includes(k))) { reject(item, '扱えない項目を持つテーマ'); continue; }
    const label = item.label ?? def.label;
    const chip = item.chip ?? def.chip;
    if (!label || [...label].length > LABEL_MAX || /[（(].*[）)]\s*$/.test(label)) { reject(item, `label は${LABEL_MAX}字以内・末尾の括弧書きなし`); continue; }
    if (!chip || chipWidth(chip) > CHIP_MAX_WIDTH) { reject(item, `chip は全角${CHIP_MAX_WIDTH}字以内`); continue; }
    if (label === def.label && chip === def.chip) { reject(item, '変更なし'); continue; }
    if (subjectChanged(def.label, label)) { reject(item, '見出しの対象が変わる言い換えはしない（キーが中身とずれる。stream:rename でキーごと変える）'); continue; }
    const idx = indexMode ? -1 : streamLineIndex(item.key);
    if (!indexMode && idx < 0) { reject(item, 'テーマの行が1行の形式でない'); continue; }
    const before = { label: def.label, chip: def.chip };
    def.label = label; def.chip = chip;
    if (indexMode) putStream(item.key, def);
    else lines[idx] = streamLine(lines[idx].match(/^(\s+)/)[1], item.key, def);
    applied.push({ type: 'relabel', key: item.key, before, label, chip, reason: item.reason });
  }

  // 3) dues：その日に足されたページ（同じテーマ）の本文に書かれた日付だけ
  const allowed = new Map();
  for (const np of newByPath.values()) {
    if (!allowed.has(np.stream)) allowed.set(np.stream, new Set());
    for (const d of np.dateCandidates ?? []) allowed.get(np.stream).add(d);
  }
  for (const item of decisions.dues ?? []) {
    const def = expected.streams[item.key];
    if (!def || typeof def !== 'object') { reject(item, '台帳に無いテーマ'); continue; }
    if (material.backlog) { reject(item, '溜まった分の一掃では期日を足さない'); continue; }
    if (!allowed.get(item.key)?.has(item.date)) { reject(item, '今日足したページの本文に無い日付'); continue; }
    if (item.date < today) { reject(item, '過去の日付'); continue; }
    const what = String(item.what ?? '').trim();
    if (!what || [...what].length > WHAT_MAX) { reject(item, `何の日かを${WHAT_MAX}字以内で`); continue; }
    if (Object.keys(def).some((k) => !['label', 'chip', 'dues'].includes(k))) { reject(item, '扱えない項目を持つテーマ'); continue; }
    const dues = def.dues && typeof def.dues === 'object' && !Array.isArray(def.dues) ? def.dues : {};
    if (Object.keys(dues).map(String).includes(item.date)) { reject(item, '既にある日付'); continue; }
    const idx = indexMode ? -1 : streamLineIndex(item.key);
    if (!indexMode && idx < 0) { reject(item, 'テーマの行が1行の形式でない'); continue; }
    def.dues = { ...dues, [item.date]: what };
    if (indexMode) putStream(item.key, def);
    else lines[idx] = streamLine(lines[idx].match(/^(\s+)/)[1], item.key, def);
    applied.push({ type: 'dues', key: item.key, date: item.date, what, reason: item.reason });
  }

  const proposals = (decisions.proposals ?? []).filter((p) => p && p.summary).slice(0, 8)
    .map((p, i) => ({ id: `${today}-${i + 1}`, kind: String(p.kind ?? 'other'), keys: (p.keys ?? []).map(String), summary: String(p.summary), reason: String(p.reason ?? '') }));

  if (indexMode) return { applied, rejected, proposals, writes: [...writes.values()] };

  const next = lines.join('\n');
  if (applied.length) {
    const check = parseYaml(next);
    if (JSON.stringify(canon(check)) !== JSON.stringify(canon(expected))) {
      throw new Error('書き換え後の台帳が想定と一致しません（何も書いていません）');
    }
  }
  if (!dryRun) {
    if (applied.length) {
      if (statSync(LEDGER).mtimeMs !== ledger.mtime) throw new Error('作業中に pages.yaml が書き換えられました（何も書いていません）');
      writeAtomic(LEDGER, next);
    }
    recordRun(today, { applied, rejected, proposals });
  }
  return { applied, rejected, proposals };
}

/** その晩の結果を tidy/runs/<日付>.json へ重ねて書く */
export function recordRun(today, { applied, rejected, proposals }) {
  const runFile = path.join(RUNS, `${today}.json`);
  const prev = readJson(runFile, { date: today, applied: [], rejected: [], proposals: [] });
  const merged = {
    date: today,
    applied: [...prev.applied, ...applied],
    rejected: [...prev.rejected, ...rejected],
    proposals: [...prev.proposals, ...proposals.map((p, i) => ({ ...p, id: `${today}-${prev.proposals.length + i + 1}` }))],
  };
  if (applied.length || rejected.length || proposals.length) writeAtomic(runFile, `${JSON.stringify(merged, null, 2)}\n`);
}

export function markSeen(ledger = loadLedger()) {
  const { pages } = ledger;
  writeAtomic(STATE, `${JSON.stringify({ updatedAt: new Date().toISOString(), seen: pages.map(pathOf), streams: pages.map(themeKeyOf) }, null, 1)}\n`);
}

// ───────── render ─────────
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const W = '日月火水木金土';
const day = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}（${W[new Date(`${d}T00:00:00+09:00`).getDay()]}）`;
const KIND = { merge: 'テーマの統合', delete: 'テーマの削除', 'rename-key': 'キーの改名', 'new-theme': '新しいテーマ', 'next-due': '次の期日が要るテーマ', other: 'その他' };

export function render({ today = jstToday() } = {}) {
  const data = loadRuns().slice(-7);
  // 新しいテーマは確認なしで作るようになったので、それより前の晩の「作る案」は出さない
  const proposals = data.flatMap((r) => r.proposals).filter((p) => p.kind !== 'new-theme');
  const applied = data.flatMap((r) => r.applied.map((a) => ({ ...a, date: r.date })));
  const theme = briefThemes().includes(siteTheme()) ? siteTheme() : 'glass';
  const what = (a) => a.type === 'assign' ? `ページ ${esc(path.basename(a.path))} をテーマ ${esc(a.stream)} へ`
    : a.type === 'new-theme' ? `新しいテーマ「${esc(a.label)}」を作成（キー ${esc(a.key)}）`
    : a.type === 'relabel' ? `テーマ ${esc(a.key)} を「${esc(a.label)}」／チップ「${esc(a.chip)}」へ`
      : `テーマ ${esc(a.key)} に期日 ${day(a.date)} ${esc(a.what)} を追加`;
  const type = (a) => ({ assign: 'テーマ付け', 'new-theme': 'テーマ新設', relabel: '見出し', dues: '期日' })[a.type];

  const bars = data.map((r, i) => {
    const n = r.applied.length;
    const w = Math.max(4, Math.min(420, n * 14));
    const y = 18 + i * 34;
    return `<text class="on-light" x="8" y="${y + 17}" font-size="13">${day(r.date)}</text>`
      + `<rect class="${n ? 's-deep' : 's-1'}" x="110" y="${y}" width="${w}" height="24" rx="6"/>`
      + `<text class="on-light" x="${110 + w + 10}" y="${y + 17}" font-size="13" font-weight="700">${n}</text>`;
  }).join('');
  const figHeight = Math.max(60, 18 + data.length * 34 + 8);

  // 直された割合（数の決まった週だけ。直近8週）
  const weeks = Object.entries(readJson(ACCURACY, {})).filter(([, w]) => w.fixedOn && w.n > 0).slice(-8);
  const rate = (w) => Math.round(((w.moved + w.merged) / w.n) * 100);
  const lessons = loadLessons();
  const lessonCount = Object.keys(lessons.moves).length + Object.keys(lessons.merged).length;
  // PC用（幅860）とスマホ用（幅340）を描き分ける。1枚を縮めると、スマホで文字が読めない大きさになる
  const rateFigure = [['fig-wide', 860, 6], ['fig-tall', 340, 1]].map(([cls, w, perPercent]) => {
    const rows = weeks.map(([week, item], i) => {
      const y = 18 + i * 34;
      const width = Math.max(4, rate(item) * perPercent);
      return `<text class="on-light" x="8" y="${y + 17}" font-size="13">${day(week)}の週</text>`
        + `<rect class="s-deep" x="112" y="${y}" width="${width}" height="24" rx="6"/>`
        + `<text class="on-light" x="${120 + width}" y="${y + 17}" font-size="13" font-weight="700">${rate(item)}%（${item.n}件中${item.moved + item.merged}件）</text>`;
    }).join('');
    return `<svg class="${cls}" viewBox="0 0 ${w} ${Math.max(60, 26 + weeks.length * 34)}" role="img" aria-label="週ごとの直された割合">${rows || '<text class="on-light" x="8" y="36" font-size="13">まだ記録がありません</text>'}</svg>`;
  }).join('');
  const latest = Object.entries(lessons.moves).slice(-5).reverse();

  // 週1回のピン留めの見直し（pins.mjs）。最後の回の変更と、回ごとに本人が直した数
  const pins = loadRecord();
  const pinRun = pins.runs.at(-1);
  const pinWeeks = pinAccuracy(pins).slice(-8).reverse();
  const pinKind = (c) => `${c.kind === 'star' ? 'スター' : '進行中'}${c.on ? 'に追加' : 'から外した'}`;

  const cards = proposals.map((p) => `
      <div class="card proposal" data-id="${esc(p.id)}"><h4>${esc(KIND[p.kind] ?? p.kind)}</h4><div class="card-body">
        <p><span class="sent">${esc(p.summary)}</span>${p.reason ? `<span class="sent">${esc(p.reason)}</span>` : ''}</p>
        <p class="note">対象のキー：${p.keys.map((k) => `<code>${esc(k)}</code>`).join(' ') || '—'}／提案日 ${day(p.id.slice(0, 10))}</p>
        <div class="pick"><button type="button" data-v="採用">採用</button><button type="button" data-v="見送り">見送り</button>
        <input type="text" placeholder="ひとこと（任意）" aria-label="コメント"></div>
      </div></div>`).join('');

  const html = `<!DOCTYPE html>
<html lang="ja" data-brief="${theme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>共有くん整頓｜夜間のテーマと期日の見直し</title>
<style>
${briefCss()}
.pick{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.pick button{font:inherit;font-size:13px;padding:6px 14px;border-radius:99px;border:1px solid var(--blue-line);background:#fff;color:var(--blue-deep);cursor:pointer}
.pick button.on{background:var(--blue-mid);color:#fff;border-color:var(--blue-mid)}
.pick input{flex:1;min-width:140px;font:inherit;font-size:13px;padding:6px 10px;border-radius:10px;border:1px solid var(--blue-line)}
.proposal.done{opacity:.55}
.copybar{display:flex;gap:12px;align-items:center;margin:18px 0}
.copybar button{font:inherit;font-size:14px;font-weight:700;padding:9px 20px;border-radius:99px;border:0;background:var(--blue-mid);color:#fff;cursor:pointer}

</style>
</head>
<body>
${BRIEF_DEFS}
<div class="hero"><div class="hero-in">
  <span class="kicker">HTML共有くん ／ 夜間ルーチン</span>
  <h1>共有くん整頓</h1>
  <p class="sub">毎晩23:20に、その日に足されたページのテーマ・見出し・期日を見直した結果です。</p>
  <div class="meta">更新：${day(today)}</div>
</div></div>
<div class="wrap">
  <div class="callout blue context">
    <p><b>このページの経緯</b></p>
    <p><span class="sent">毎晩の自動整頓の結果です。</span><span class="sent">テーマ付け・新しいテーマの作成・見出しの言い換え・その日のページに書かれた期日は自動で直し、テーマの統合と削除だけをここで提案します。</span><span class="sent">あとから移されたページを覚えて、次の判定に使います。</span></p>
  </div>
  <section id="s1">
    <span class="eyebrow">01</span>
    <h2>判断が要る提案 ${proposals.length ? '<span class="tag t-new">要判断</span>' : ''}</h2>
    <p class="lead">${proposals.length ? 'テーマのキーを変える提案です。テーマをまとめたときは、スターと押しピンも行き先へ付け替わります。' : 'この1週間、判断が要る提案はありません。'}</p>
    ${proposals.length ? `<div class="grid">${cards}</div>
    <div class="copybar"><button type="button" id="copy">答えをコピー</button><span class="note" id="copied"></span></div>
    <p><span class="sent">コピーした文字列を Claude のセッションに貼れば、そのまま反映に入ります。</span><span class="sent">選んだ内容はこの端末に残ります。</span></p>` : ''}
  </section>
  <section id="s2">
    <span class="eyebrow">02</span>
    <h2>この1週間に直したこと</h2>
    <p class="lead">晩ごとに黙って直した件数です。</p>
    <figure class="fig"><svg viewBox="0 0 640 ${figHeight}" role="img" aria-label="晩ごとの直した件数">${bars || '<text class="on-light" x="8" y="36" font-size="13">まだ記録がありません</text>'}</svg>
      <figcaption>直近7晩の自動修正の件数</figcaption></figure>
    <p><span class="sent">直した中身は下の表のとおりで、既にあるテーマのキーは変えていません。</span><span class="sent">戻したいものがあれば、表の行をそのまま Claude に伝えてください。</span></p>
    ${applied.length ? `<div class="table-wrap"><table><thead><tr><th>種類</th><th>直したこと</th></tr></thead><tbody>
      ${applied.slice(-40).reverse().map((a) => `<tr><td>${type(a)}</td><td>${day(a.date)} ${what(a)}</td></tr>`).join('\n      ')}
    </tbody></table></div>` : ''}
  </section>
  <section id="s3">
    <span class="eyebrow">03</span>
    <h2>自動で付けたテーマが直された割合</h2>
    <p class="lead">夜に自動で付けたテーマのうち、週が終わって7日たった時点で別のテーマになっていたページの割合です。</p>
    <figure class="fig">${rateFigure}
      <figcaption>低いほど、見直しなしで合っていたことを示します</figcaption></figure>
    <p>これまでに覚えた直しは${lessonCount}件です。テーマごとまとめた分も直された数に含めています。</p>
    ${latest.length ? `<div class="table-wrap"><table><thead><tr><th>覚えた日</th><th>ページと移した先</th></tr></thead><tbody>
      ${latest.map(([, m]) => `<tr><td>${day(m.date)}</td><td>${esc(m.title)}：${esc(m.from)} → ${esc(m.to)}</td></tr>`).join('\n      ')}
    </tbody></table></div>` : ''}
  </section>
  ${pinRun ? `<section id="s4">
    <span class="eyebrow">04</span>
    <h2>ピン留めの週1回の見直し</h2>
    <p class="lead">スターと進行中のチップを日曜の夜に見直します。付け外しした操作は覚えて、次の回の判定に使います。</p>
    <p>最後の見直しは${day(pinRun.date)}で、${pinRun.changes.length}件を動かしました。覚えている付け外しは${pins.ops.length}件です。</p>
    ${pinRun.changes.length ? `<div class="table-wrap"><table><thead><tr><th>変更</th><th>テーマと理由</th></tr></thead><tbody>
      ${pinRun.changes.map((c) => `<tr><td>${pinKind(c)}</td><td>${esc(c.label)}：${esc(c.reason)}${c.revertedOn ? `（${day(c.revertedOn)}に本人が戻した）` : ''}</td></tr>`).join('\n      ')}
    </tbody></table></div>` : ''}
    <div class="table-wrap"><table><thead><tr><th>見直した日</th><th>動かした数</th><th>戻された数</th><th>見落とし</th></tr></thead><tbody>
      ${pinWeeks.map((w) => `<tr><td>${day(w.date)}</td><td>${w.changed}</td><td>${w.fixed}</td><td>${w.missed}</td></tr>`).join('\n      ')}
    </tbody></table></div>
    <p class="note">見落としは、自動では動かさず、次の見直しまでに本人が付け外しした数です。</p>
  </section>` : ''}
  <footer><p>仕組み：共有くんのエンジン scripts/tidy.mjs と夜間ルーチン<br>記録の置き場：インスタンスの tidy/runs/</p></footer>
</div>
<script>
(() => {
  const KEY = 'kyoyukun-tidy-picks';
  let picks = {}; try { picks = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch {}
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(picks)); } catch {} };
  document.querySelectorAll('.proposal').forEach((card) => {
    const id = card.dataset.id; const input = card.querySelector('input');
    const paint = () => { card.querySelectorAll('button').forEach((b) => b.classList.toggle('on', picks[id]?.v === b.dataset.v)); card.classList.toggle('done', Boolean(picks[id]?.v)); };
    if (picks[id]?.c) input.value = picks[id].c;
    card.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { picks[id] = { ...(picks[id] || {}), v: b.dataset.v }; save(); paint(); }));
    input.addEventListener('input', () => { picks[id] = { ...(picks[id] || {}), c: input.value }; save(); });
    paint();
  });
  const btn = document.getElementById('copy');
  if (btn) btn.addEventListener('click', async () => {
    const lines = [...document.querySelectorAll('.proposal')].filter((c) => picks[c.dataset.id]?.v).map((c) => {
      const p = picks[c.dataset.id]; const keys = [...c.querySelectorAll('code')].map((x) => x.textContent).join(',');
      return '- 共有くん整頓 ' + c.dataset.id + ' ' + p.v + '（キー: ' + keys + '）' + (p.c ? ' ' + p.c : '');
    });
    const text = '共有くん整頓の提案への回答です。採用の分は my-briefs スキルの決まりどおり、消す・変えるキーを先に一覧で見せてから反映してください。\\n' + lines.join('\\n');
    try { await navigator.clipboard.writeText(text); document.getElementById('copied').textContent = lines.length + '件をコピーしました'; } catch { document.getElementById('copied').textContent = 'コピーできませんでした'; }
  });
})();
</script>
</body>
</html>
`;
  writeAtomic(PAGE, html);
  return PAGE;
}

// ───────── CLI ─────────
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const flag = (name) => rest.includes(name);
  const opt = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  try {
    // 索引が正本なら、索引の項目から台帳と同じ形を作って渡す（台帳のときは各関数が pages.yaml を読む）
    const store = instanceConfig().pageIndex === 'live' ? await (await import('./page-put.mjs')).openStore() : null;
    const ledger = store ? ledgerFromItems(await store.scan()) : undefined;
    if (cmd === 'collect') {
      // 昼のあいだに移された分を先に覚え、その晩の判定から先例として使う
      const learned = learnFrom(previousStreams(), ledger ?? loadLedger());
      const m = collect({ backlog: flag('--backlog'), ledger });
      const out = opt('--out');
      const text = `${JSON.stringify(m, null, 1)}\n`;
      if (out) writeAtomic(out, text); else process.stdout.write(text);
      console.error(`材料：新しいページ ${m.newPages.length}／未定義テーマ ${m.findings.undefinedThemes.length}／ページの無いテーマ ${m.findings.emptyThemes.length}／期日が過ぎたテーマ ${m.findings.pastDueThemes.length}／覚えた直し ${learned}${m.firstRun ? '（初回：全ページを見たことにします）' : ''}`);
    } else if (cmd === 'apply') {
      const files = rest.filter((a) => !a.startsWith('--'));
      const r = apply(readJson(files[0], null) ?? {}, readJson(files[1], null) ?? {}, { dryRun: flag('--dry-run'), ledger });
      if (r.writes) {
        // 索引へ書く（一覧は表の変更を受けた Lambda が作り直す）。書き終えてから晩の記録を残す
        if (!flag('--dry-run')) {
          for (const item of r.writes) { const { _item, ...clean } = item; await store.put(clean); }
          recordRun(jstToday(), r);
        }
        delete r.writes;
      }
      console.log(JSON.stringify(r, null, 1));
      console.error(`適用 ${r.applied.length}／見送り ${r.rejected.length}／提案 ${r.proposals.length}${flag('--dry-run') ? '（dry-run）' : ''}`);
    } else if (cmd === 'learn') {
      const now = ledger ?? loadLedger();
      const assigned = new Map(loadRuns().flatMap((r) => r.applied.filter((a) => a.type === 'assign').map((a) => [a.path, a.stream])));
      let n = learnFrom(assigned, now);
      const before = opt('--before');
      if (before) n += learnFrom(new Map(pageRows(ledgerFromItems(JSON.parse(readFileSync(before, 'utf8')))).map((p) => [p.path, p.stream])), now);
      console.error(`過去の記録から覚えた直し ${n}`);
    } else if (cmd === 'seen') {
      markSeen(ledger); console.error('いまの全ページを見たことにしました');
    } else if (cmd === 'render') {
      console.log(render());
    } else {
      console.error('使い方: tidy.mjs collect|apply|learn|seen|render'); process.exit(2);
    }
  } catch (e) {
    console.error(`⚠️ ${e.message}`); process.exit(1);
  }
}
