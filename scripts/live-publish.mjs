#!/usr/bin/env node
// 索引が正本のインスタンス（instance.json の pageIndex が live）で npm run publish を打ったときの、ページの載せ直し。
//
// 切り替えたあとも、ページを直して publish する・台帳へ1行足して publish する、という前の手順で動くようにする。
//   1. 元のファイルが索引の日付より新しいページ … page-put.mjs で載せ直す（直したページが届かない、を防ぐ）
//   2. 台帳 pages.yaml に行があって索引に無いページ … その行の値（テーマ・題・slug・共有）で page-put.mjs に載せる
// 消したページ（removed）は載せ直さない。台帳の行を消してもページは消えない（消すのは page:remove だけ）。
//
//   node scripts/live-publish.mjs [--dry-run]
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ENGINE_DIR, INSTANCE_DIR, contentRoots, instancePath, otherSiteRepo, repoBase } from './instance.mjs';
import { openStore } from './page-put.mjs';
import { themeOf } from './stream-theme.mjs';

/** 台帳の1行を page-put.mjs の引数へ直す */
export function argsForEntry(entry) {
  const args = [];
  if (entry.stream) args.push('--stream', String(entry.stream));
  if (entry.title) args.push('--title', String(entry.title));
  if (entry.slug) args.push('--slug', String(entry.slug));
  if (entry.account) args.push('--account', String(entry.account));
  if (entry.standalone !== undefined) args.push('--standalone', entry.standalone === 'corners' ? 'corners' : String(Boolean(entry.standalone)));
  if (entry.share === true || entry.share === 'internal') args.push('--share', 'internal');
  else if (entry.share === 'public') args.push('--share', 'public');
  if (entry.until) args.push('--until', String(entry.until));
  if (entry.keep) args.push('--keep', String(entry.keep));
  return args;
}

/**
 * build.mjs が台帳の行を作らない条件（このインスタンスに載せない行）を判定する関数を返す。
 * account: me（行かテーマ）、実体が otherSiteRepo の中、contentRoots の外。
 */
export function buildSkips(ledger, base) {
  const streams = ledger?.streams ?? {};
  const streamAccount = (key) => {
    const def = streams[key];
    return def && typeof def === 'object' && def.account != null ? String(def.account) : 'work';
  };
  const other = otherSiteRepo();
  const roots = contentRoots();
  return (entry) => {
    if (typeof entry !== 'object' || !entry) return false;
    const account = entry.account != null ? String(entry.account) : streamAccount(entry.stream ?? themeOf(entry.path));
    if (account === 'me') return true;
    let real;
    try { real = realpathSync(path.join(base, entry.path)); } catch { return false; }
    if (other && real.startsWith(other + path.sep)) return true;
    if (roots && !roots.some((r) => real === r || real.startsWith(r + path.sep))) return true;
    return false;
  };
}

/**
 * 載せ直すページを決める（ファイルを読む部分は引数で渡す。テストのため）
 * @returns {{ rel: string, args: string[], why: 'changed'|'new' }[]}
 */
export function planLivePublish({ items, ledgerEntries, mtimeOf, skipEntry = () => false }) {
  const bySource = new Map();
  for (const item of items) if (item.kind === 'page' && item.source) bySource.set(item.source, item);
  const plan = [];
  const seen = new Set();
  for (const [source, item] of bySource) {
    if (item.removed) continue;
    const mtime = mtimeOf(source);
    if (mtime === null) continue;
    // 日付は秒の端数を丸めて書かれることがあるので、1秒より新しいものだけを直したとみなす
    if (mtime > Date.parse(item.date ?? 0) + 1000) { plan.push({ rel: source, args: [], why: 'changed' }); seen.add(source); }
  }
  for (const entry of ledgerEntries) {
    const rel = typeof entry === 'string' ? entry : entry?.path;
    if (!rel || bySource.has(rel) || seen.has(rel)) continue;
    if (mtimeOf(rel) === null) continue;
    // build が作らない行（account: me・別の共有くんの正本・contentRoots の外）は、索引にも載せない
    if (skipEntry(entry)) continue;
    plan.push({ rel, args: typeof entry === 'object' ? argsForEntry(entry) : [], why: 'new' });
    seen.add(rel);
  }
  return plan;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const dryRun = process.argv.includes('--dry-run');
  const store = await openStore();
  const items = await store.scan();
  const ledgerFile = instancePath('pages.yaml');
  const ledger = existsSync(ledgerFile) ? (parseYaml(readFileSync(ledgerFile, 'utf8')) ?? {}) : {};
  const ledgerEntries = (ledger.pages ?? []).filter(Boolean);
  const base = repoBase();
  const skipEntry = buildSkips(ledger, base);
  const mtimeOf = (rel) => { try { return statSync(path.join(base, rel)).mtimeMs; } catch { return null; } };
  const plan = planLivePublish({ items, ledgerEntries, mtimeOf, skipEntry });
  if (plan.length === 0) { console.log('📄 載せ直すページはありません'); process.exit(0); }
  console.log(`📄 載せ直すページ ${plan.length} 件（直した ${plan.filter((p) => p.why === 'changed').length}・台帳に足された ${plan.filter((p) => p.why === 'new').length}）`);
  let failed = 0;
  for (const { rel, args, why } of plan) {
    if (dryRun) { console.log(`   ${why === 'new' ? '＋' : '↻'} ${rel} ${args.join(' ')}`); continue; }
    const done = spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', 'page-put.mjs'), path.join(base, rel), ...args], {
      cwd: INSTANCE_DIR, encoding: 'utf8', env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR },
    });
    const out = `${done.stdout}${done.stderr}`.trim().split('\n');
    if (done.status === 0) console.log(out.filter((l) => /✅|https:\/\/|⚠️/.test(l)).map((l) => `   ${l.trim()}`).join('\n'));
    else { failed += 1; console.error(`❌ ${rel}\n${out.slice(-6).join('\n')}`); }
  }
  if (failed) { console.error(`❌ ${failed} 件を載せられませんでした`); process.exit(1); }
}
