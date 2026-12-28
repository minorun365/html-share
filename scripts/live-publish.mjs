#!/usr/bin/env node
// 索引が正本のインスタンス（instance.json の pageIndex が live）で npm run publish を打ったときの、ページの載せ直し。
//
// 切り替えたあとも、ページを直して publish する・台帳へ1行足して publish する、という前の手順で動くようにする。
//   1. 元のファイルが索引の日付より新しいページ … page-put.mjs で載せ直す（直したページが届かない、を防ぐ）
//   2. 台帳 pages.yaml に行があって索引に無いページ … その行の値（テーマ・題・slug・共有）で page-put.mjs に載せる
// 消したページ（removed）は載せ直さない。台帳の行を消してもページは消えない（消すのは page:remove だけ）。
//
// 索引は最初に1回だけ読み、各ページの page-put.mjs へはその項目を渡し、書いた項目を受け取って次へ回す。
// 載せ直すページが無いときも、読んだ項目で手元の一覧（site/ の manifest など）を作り直す（index-sync --pull の代わり）。
//
//   node scripts/live-publish.mjs [--dry-run] [--only <HTMLのパス>]
//
// --only … そのページだけを載せる（deck.py preview がパワポ映すマン1枚を載せるときに使う）。直していなくても載せ、
//          索引に無ければ台帳の行の値で載せる。台帳にも索引にも無ければ止める。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { ENGINE_DIR, INSTANCE_DIR, contentRoots, instancePath, otherSiteRepo, repoBase } from './instance.mjs';
import { openStore, writeLocalViews } from './page-put.mjs';
import { staleGeneratedReason } from './stale-generated.mjs';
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
  if (entry.movedFrom) args.push('--moved-from', String(entry.movedFrom));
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
 * --only のページ1件の載せ方を決める。索引にあれば今の設定のまま、無ければ台帳の行の値で載せる
 * @returns {{ rel: string, args: string[], why: 'changed'|'new'|'moved' } | null}
 */
export function planOnly({ rel, items, ledgerEntries }) {
  if (items.some((item) => item.kind === 'page' && item.source === rel && !item.removed)) return { rel, args: [], why: 'changed' };
  const entry = ledgerEntries.find((e) => (typeof e === 'string' ? e : e?.path) === rel);
  if (!entry) return null;
  if (entry.movedFrom && items.some((item) => item.kind === 'page' && item.source === entry.movedFrom && !item.removed)) {
    return { rel, args: ['--moved-from', String(entry.movedFrom)], why: 'moved' };
  }
  return { rel, args: typeof entry === 'object' ? argsForEntry(entry) : [], why: 'new' };
}

/**
 * 台帳の行に共有（share・until）が書いてあるのに、索引の同じページが共有されていない行を返す。
 * live の publish は台帳の share を「索引に無いページ」にしか使わないので、載せたあとで台帳へ share を書き足しても
 * 共有は始まらない。
 * 共有を始めるのは見える範囲を広げる操作なので、ここでは自動で反映せず、打つコマンドを知らせるだけにする。
 * @returns {{ rel: string, share: 'internal'|'public', until: string|null, keep: string|null }[]}
 */
export function ledgerShareDrift({ items, ledgerEntries, today }) {
  const bySource = new Map();
  for (const item of items) if (item.kind === 'page' && item.source && !item.removed) bySource.set(item.source, item);
  const drift = [];
  for (const entry of ledgerEntries) {
    if (typeof entry !== 'object' || !entry?.path) continue;
    const share = entry.share === true || entry.share === 'internal' ? 'internal' : entry.share === 'public' ? 'public' : null;
    if (!share) continue;
    const until = entry.until ? String(entry.until) : null;
    const keep = entry.keep ? String(entry.keep) : null;
    // 期限も見直し日も無い行は build でも共有されない。期限切れの行は共有を始めない
    if (!until && !keep) continue;
    if (until && until < today) continue;
    const item = bySource.get(entry.path);
    if (!item) continue; // 索引に無いページは planLivePublish が台帳の値で載せる
    if (entry.slug && item.slug && String(entry.slug) !== item.slug) continue;
    if (item.shareMode === share) continue;
    drift.push({ rel: entry.path, share, until, keep });
  }
  return drift;
}

/**
 * 載せ直すページを決める（ファイルを読む部分は引数で渡す。テストのため）
 * @returns {{ rel: string, args: string[], why: 'changed'|'new'|'moved' }[]}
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
    // ファイルを移した行（movedFrom）は、索引にある旧パスのページをそのまま引き継ぐ。題・テーマ・共有は索引の今の値を使い、
    // 台帳の古い値で上書きしない。旧パスのページが消してあれば、移しただけで復活させない
    const old = typeof entry === 'object' && entry.movedFrom ? bySource.get(entry.movedFrom) : null;
    if (old) {
      if (!old.removed) { plan.push({ rel, args: ['--moved-from', String(entry.movedFrom)], why: 'moved' }); seen.add(rel); }
      continue;
    }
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
  const onlyAt = process.argv.indexOf('--only');
  let plan;
  if (onlyAt !== -1) {
    const target = process.argv[onlyAt + 1];
    if (!target) { console.error('使い方: live-publish.mjs --only <HTMLのパス>'); process.exit(2); }
    const rel = path.relative(base, realpathSync(path.resolve(process.env.INIT_CWD ?? process.cwd(), target)));
    const one = planOnly({ rel, items, ledgerEntries });
    if (!one) { console.error(`❌ ${rel} は台帳にも索引にもありません（初回は台帳へ行を足してください）`); process.exit(2); }
    plan = [one];
  } else {
    plan = planLivePublish({ items, ledgerEntries, mtimeOf, skipEntry });
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    const drift = ledgerShareDrift({ items, ledgerEntries: ledgerEntries.filter((e) => !skipEntry(e)), today });
    if (drift.length > 0) {
      console.log(`⚠️  台帳 pages.yaml に共有が書いてあるのに、共有されていないページ ${drift.length} 件（索引が正本なので、載っているページの共有は台帳では始まりません）`);
      for (const d of drift) {
        console.log(`   ${d.rel}\n      npm run page:put -- ${JSON.stringify(path.join(base, d.rel))} --share ${d.share}${d.until ? ` --until ${d.until}` : ''}${d.keep ? ` --keep ${d.keep}` : ''}`);
      }
      console.log('   共有をやめたのなら、台帳の share: の行を消してください');
    }
  }
  if (plan.length === 0) {
    console.log('📄 載せ直すページはありません');
    if (!dryRun) await writeLocalViews(store, items);
    process.exit(0);
  }
  console.log(`📄 載せ直すページ ${plan.length} 件（直した ${plan.filter((p) => p.why === 'changed').length}・移した ${plan.filter((p) => p.why === 'moved').length}・台帳に足された ${plan.filter((p) => p.why === 'new').length}）`);
  let failed = 0;
  const work = mkdtempSync(path.join(tmpdir(), 'kyoyukun-live-'));
  const itemsFile = path.join(work, 'items.json');
  const writtenFile = path.join(work, 'written.json');
  let current = items;
  try {
    for (const { rel, args, why } of plan) {
      // 原稿より古い生成物は、失敗として数えず飛ばす（前に載せた版がそのまま残る）
      const stale = staleGeneratedReason(path.join(base, rel));
      if (stale) { console.log(`   ⚠️ ${rel}\n      ${stale}`); continue; }
      if (dryRun) { console.log(`   ${why === 'new' ? '＋' : '↻'} ${rel} ${args.join(' ')}`); continue; }
      writeFileSync(itemsFile, JSON.stringify(current));
      rmSync(writtenFile, { force: true });
      const done = spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', 'page-put.mjs'), path.join(base, rel), ...args], {
        cwd: INSTANCE_DIR, encoding: 'utf8',
        env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR, MY_BRIEFS_INDEX_ITEMS: itemsFile, MY_BRIEFS_WRITTEN_ITEMS: writtenFile },
      });
      const out = `${done.stdout}${done.stderr}`.trim().split('\n');
      if (done.status === 0) {
        console.log(out.filter((l) => /✅|🗄️|https:\/\/|⚠️/.test(l)).map((l) => `   ${l.trim()}`).join('\n'));
        // 書いた項目で差し替えて次のページへ渡す（同じ slug を2つ作らない・一覧に前のページを残す）
        if (existsSync(writtenFile)) {
          const written = JSON.parse(readFileSync(writtenFile, 'utf8'));
          const keys = new Set(written.map((item) => item.pk));
          current = [...current.filter((item) => !keys.has(item.pk)), ...written];
        }
      } else { failed += 1; console.error(`❌ ${rel}\n${out.slice(-6).join('\n')}`); }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  // 失敗したページや、保管庫のまま置き場だけ直したページがあっても、手元の一覧を最新にする
  if (!dryRun) await writeLocalViews(store, current);
  if (failed) { console.error(`❌ ${failed} 件を載せられませんでした`); process.exit(1); }
}
