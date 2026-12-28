#!/usr/bin/env node
// テーマ（カテゴリー）をまとめた・割った・改名したときに、本人が付けたスターと押しピンを行き先のテーマへ付け替える。
//
//   node scripts/engine.mjs star-follow.mjs [--dry-run]
//
// スターと押しピンはテーマのキーに付くので、ページだけを別のキーへ移すと、画面から消えるか、動いていない側に残る。
// 前回の写し（tidy/stream-snapshot.json の「ページ→テーマ」）と今の索引を比べるので、どの道具でページを移しても拾える。
//   ・元のテーマが空になった … ページがいちばん多く移った先へ付け替える（新しいテーマへ割れたなら、動いている側すべて）
//   ・元のテーマが残ったまま、新しいテーマへ割れた … 新しい側が動いていればそちらにも付け、元の側が止まっていれば外す
//   ・既にある別のテーマへ数ページ移しただけ … 分類の直しなので触らない
//   ・スター付きのページの原稿を移した … 新しいパスへ付け替える
// 無くなったキーの行き先は tidy/stream-redirects.json に残す。開きっぱなしの画面が古いスターを書き戻しても、次の回で直る。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { awsProfile, awsRegion, instancePath, stackOutputs } from './instance.mjs';

export const STAR_PREFIX = '@stream:';
/** 「動いている」とみなす日数。ページが足された・更新されたか、本人が開いた日から数える */
export const ACTIVE_DAYS = 14;
const SNAPSHOT = () => instancePath('tidy', 'stream-snapshot.json');
const REDIRECTS = () => instancePath('tidy', 'stream-redirects.json');

const livePages = (items) => items.filter((i) => i.kind === 'page' && !i.removed && i.stream);

export function snapshotOf(items) {
  const pages = livePages(items).sort((a, b) => String(a.slug).localeCompare(String(b.slug)));
  return { streams: [...new Set(pages.map((p) => p.stream))].sort(), pages: Object.fromEntries(pages.map((p) => [p.slug, p.stream])) };
}

/** 無くなったキーの行き先を、行き先がまた無くなっていればその先までたどる */
function resolveRedirect(key, redirects, alive) {
  const visited = new Set();
  let at = key;
  while (!alive.has(at) && redirects[at] && !visited.has(at)) { visited.add(at); at = redirects[at]; }
  return alive.has(at) ? at : null;
}

/** 付け替えの計画を作る（書き込みはしない） */
export function planFollow({ prefs, snapshot, items, redirects = {}, lastOpened = {}, now = Date.now() }) {
  const pages = livePages(items);
  const alive = new Set(pages.map((p) => p.stream));
  const known = new Set(snapshot?.streams ?? []);
  const nextRedirects = { ...redirects };
  const lastMove = new Map();
  for (const p of pages) {
    const at = Math.max(Date.parse(p.date) || 0, Date.parse(lastOpened[p.slug]) || 0);
    lastMove.set(p.stream, Math.max(lastMove.get(p.stream) ?? 0, at));
  }
  const active = (key) => now - (lastMove.get(key) ?? 0) <= ACTIVE_DAYS * 86400e3;

  const follow = (key) => {
    const moved = new Map();
    for (const p of pages) if (snapshot?.pages?.[p.slug] === key && p.stream !== key) moved.set(p.stream, (moved.get(p.stream) ?? 0) + 1);
    const ranked = [...moved.keys()].sort((a, b) => moved.get(b) - moved.get(a) || (lastMove.get(b) ?? 0) - (lastMove.get(a) ?? 0));
    const fresh = ranked.filter((to) => !known.has(to) && active(to));
    if (alive.has(key)) return fresh.length === 0 ? [key] : [...(active(key) ? [key] : []), ...fresh];
    const main = ranked[0] ?? resolveRedirect(key, redirects, alive);
    if (!main) return [key]; // 行き先が分からない印は消さずに残す
    nextRedirects[key] = main;
    return fresh.length > 0 ? fresh : [main];
  };
  const sources = new Set(pages.map((p) => p.source));
  const movedPage = new Map(pages.filter((p) => p.movedFrom).map((p) => [p.movedFrom, p.source]));

  const changes = [];
  const rewrite = (values, kind, toKeys) => {
    const out = [];
    for (const value of values) {
      const to = toKeys(value);
      if (to.length !== 1 || to[0] !== value) changes.push({ kind, from: value, to });
      out.push(...to);
    }
    return [...new Set(out)];
  };
  const starredSources = rewrite(prefs.starredSources ?? [], 'スター', (value) => {
    if (value.startsWith(STAR_PREFIX)) return follow(value.slice(STAR_PREFIX.length)).map((k) => STAR_PREFIX + k);
    return !sources.has(value) && movedPage.has(value) ? [movedPage.get(value)] : [value];
  });
  const shelfAdded = rewrite(prefs.shelfAdded ?? [], '押しピン', follow);
  const lost = starredSources.filter((v) => v.startsWith(STAR_PREFIX) && !alive.has(v.slice(STAR_PREFIX.length)));
  return { starredSources, shelfAdded, changes, redirects: nextRedirects, lost };
}

/** まとめて無くすキーのうち、スターが付いているもの */
export const starredAmong = (keys, prefs) => keys.filter((key) => (prefs.starredSources ?? []).includes(STAR_PREFIX + key));

// ───────── 本人設定の読み書き ─────────
export async function openPreferences() {
  const file = process.env.MY_BRIEFS_PREFERENCES_FILE; // テスト用
  if (file) {
    return {
      async read() { return JSON.parse(readFileSync(file, 'utf8')); },
      async write(_before, after) { writeFileSync(file, JSON.stringify(after)); return true; },
    };
  }
  const TableName = stackOutputs()?.ReviewTableName;
  if (!TableName) throw new Error('本人設定の表がありません（cdk-outputs.json に ReviewTableName が無い）');
  process.env.AWS_PROFILE = awsProfile();
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const { DynamoDBDocumentClient, GetCommand, UpdateCommand } = await import('@aws-sdk/lib-dynamodb');
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region: awsRegion() }));
  const Key = { pk: 'OWNER', sk: 'PREFERENCES' };
  return {
    async read() { return (await client.send(new GetCommand({ TableName, Key, ConsistentRead: true }))).Item ?? {}; },
    /** 読んだときから本人が付け外ししていなければ書く。していたら false（読み直してやり直す） */
    async write(before, after) {
      const same = (field, name) => (before[field] === undefined ? `attribute_not_exists(${field})` : `${field} = ${name}`);
      const values = { ':s': after.starredSources ?? [], ':a': after.shelfAdded ?? [], ':d': after.shelfDone ?? [] };
      if (before.starredSources !== undefined) values[':s0'] = before.starredSources;
      if (before.shelfAdded !== undefined) values[':a0'] = before.shelfAdded;
      if (before.shelfDone !== undefined) values[':d0'] = before.shelfDone;
      try {
        await client.send(new UpdateCommand({
          TableName, Key,
          UpdateExpression: 'SET starredSources = :s, shelfAdded = :a, shelfDone = :d',
          ConditionExpression: `${same('starredSources', ':s0')} AND ${same('shelfAdded', ':a0')} AND ${same('shelfDone', ':d0')}`,
          ExpressionAttributeValues: values,
        }));
        return true;
      } catch (error) {
        if (error.name === 'ConditionalCheckFailedException') return false;
        throw error;
      }
    },
  };
}

const readJson = (file, fallback) => { if (!existsSync(file)) return fallback; return JSON.parse(readFileSync(file, 'utf8')); };
const writeJson = (file, value) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 1)}\n`); renameSync(`${file}.tmp`, file); };

/**
 * 付け替えを実行する。snapshot を渡さなければ前回の写しと比べ、終わったら写しを今の状態に進める。
 * 渡されたとき（stream-merge）は、その道具が移したページだけを写しに反映する。全部を進めると、
 * ほかのセッションが別の道具で移した分を、夜の回が比べられなくなる。
 */
export async function followStars({ items, snapshot: given = null, preferences = null, dryRun = false, log = console.log }) {
  const saved = readJson(SNAPSHOT(), null);
  const snapshot = given ?? saved;
  const store = preferences ?? await openPreferences();
  const redirects = readJson(REDIRECTS(), {});
  const lastOpened = readJson(instancePath('.retention-state.json'), {}).lastOpened ?? {};
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = await store.read();
    const plan = planFollow({ prefs: before, snapshot, items, redirects, lastOpened });
    for (const c of plan.changes) log(`⭐ ${c.kind}を付け替え${dryRun ? '（dry-run）' : ''}: ${c.from} → ${c.to.join('・')}`);
    if (dryRun) return plan;
    if (plan.changes.length === 0 || await store.write(before, { ...before, starredSources: plan.starredSources, shelfAdded: plan.shelfAdded })) {
      if (JSON.stringify(plan.redirects) !== JSON.stringify(redirects)) writeJson(REDIRECTS(), plan.redirects);
      const current = snapshotOf(items);
      if (!given) writeJson(SNAPSHOT(), current);
      else if (saved) {
        for (const [slug, key] of Object.entries(current.pages)) if (given.pages[slug] !== key) saved.pages[slug] = key;
        writeJson(SNAPSHOT(), saved);
      }
      if (plan.lost.length > 0) log(`❔ 行き先の分からないスター: ${plan.lost.join('・')}（消さずに残しています）`);
      return plan;
    }
  }
  throw new Error('本人が付け外しをしている最中のため、スターを付け替えられませんでした（もう一度打ってください）');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  try {
    const { openStore } = await import('./page-put.mjs');
    const plan = await followStars({ items: await (await openStore()).scan(), dryRun: process.argv.includes('--dry-run') });
    if (plan.changes.length === 0) console.log('⭐ 付け替えが要るスター・押しピンはありません');
  } catch (e) { console.error(`⚠️ ${e.message}`); process.exit(1); }
}
