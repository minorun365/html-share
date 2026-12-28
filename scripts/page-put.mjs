#!/usr/bin/env node
// 1ページだけ載せる。台帳（pages.yaml）は読まない。
//
//   node scripts/engine.mjs page-put.mjs <HTMLのパス> [--stream テーマ] [--title 題] [--account work|me|both]
//        [--slug 名前] [--standalone true|corners] [--share public|internal|off] [--until YYYY-MM-DD] [--keep YYYY-MM-DD]
//        [--revoke on|off] [--dry-run]
//
// やること：ページの <meta>（無ければ引数）から題・テーマを読む → 索引で slug を決める（同じパスなら前と同じ）→
// そのページのフォルダだけを site/ に作る（build.mjs の「1ページだけ作る回」）→ そのフォルダだけを S3 へ送る →
// 索引の項目を1つ直す。一覧（manifest.json）は、索引の変更を受けた Lambda が作り直す。
// 共有の相手・期限・停止は索引が持つ。引数で渡さなければ前の状態を引き継ぐ。
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { awsProfile, awsRegion, ENGINE_DIR, INSTANCE_DIR, instanceConfig, repoBase, shareOrigin, stackOutputs } from './instance.mjs';
import { ownersFromIndex, viewsFromIndex } from './index-items.mjs';
import { manifestViews } from './manifest-views.mjs';
import { dynamoStore, fileStore, indexFromItems, pageKey, resolveSlug, sourceKey, streamKey } from './index-store.mjs';
import { localLinkLine } from './local-link.mjs';
import { readPageMeta } from './page-meta.mjs';
import { hubStreamError } from './hub-streams.mjs';
import { missingStreamDef, siblingStreamError } from './stream-guard.mjs';
import { applyLessons, loadLessons } from './tidy-learn.mjs';
import { liveExtensionEntries } from './share-extension.mjs';
import { sanitize, shortHash } from './slug.mjs';
import { refreshFile } from './refresh-brief-css.mjs';

/** 索引の置き場を開く。MY_BRIEFS_INDEX_STORE（JSON ファイル）があればそれ、無ければスタックの表 */
export async function openStore() {
  if (process.env.MY_BRIEFS_INDEX_STORE) return fileStore(process.env.MY_BRIEFS_INDEX_STORE);
  const tableName = stackOutputs()?.PageIndexTableName;
  if (!tableName) throw new Error('索引の表がありません（cdk-outputs.json に PageIndexTableName が無い）。instance.json に "pageIndex": "shadow" を書いて deploy してください');
  return dynamoStore({ tableName, region: awsRegion(), profile: awsProfile() });
}

// ── 索引の全件の控え ──
// 表から遠い回線では、表の全件読み（Scan）1回に1分以上かかる。1ページだけ載せるときに要るのは
// テーマの定義と手元の一覧の材料だけなので、前回読んだ全件の控えを使い、そのページの項目だけを表から1件ずつ読み直す。
// 控えが古くても、S3 へ送る物と表へ書く物は変わらない（ずれるのは手元の一覧の写しだけで、次の全件読みで揃う）。
export const SCAN_CACHE_FILE = '.index-scan-cache.json';
const SCAN_CACHE_MAX_HOURS = Number(process.env.MY_BRIEFS_SCAN_CACHE_HOURS ?? 12);

// 控えから作った項目を書き戻すときは、控えの日付（実際に全件を読んだ時刻）を引き継ぐ。今の時刻にすると控えが古くならない
let cachedSavedAt = null;
export function saveScanCache(items, dir = INSTANCE_DIR, savedAt = cachedSavedAt ?? new Date().toISOString()) {
  try { writeFileSync(path.join(dir, SCAN_CACHE_FILE), JSON.stringify({ savedAt, items })); } catch { /* 控えが書けなくても載せる処理は続ける */ }
}

/** 控えが新しければ項目を返す。無い・古い・壊れている・MY_BRIEFS_FRESH_INDEX=1 なら null */
export function loadScanCache({ dir = INSTANCE_DIR, now = Date.now(), maxHours = SCAN_CACHE_MAX_HOURS } = {}) {
  if (process.env.MY_BRIEFS_FRESH_INDEX === '1') return null;
  try {
    const { savedAt, items } = JSON.parse(readFileSync(path.join(dir, SCAN_CACHE_FILE), 'utf8'));
    if (!Array.isArray(items) || !(now - Date.parse(savedAt) <= maxHours * 3600e3)) return null;
    cachedSavedAt = savedAt;
    return items;
  } catch { return null; }
}

/** 控えの項目のうち、表から読み直した項目（null は「表に無い」）で差し替える */
export function mergeFresh(items, fresh) {
  const keys = new Set(Object.keys(fresh));
  return [...items.filter((item) => !keys.has(item.pk)), ...Object.values(fresh).filter(Boolean)];
}

/**
 * 索引から作った一覧を、手元の site/ にも写す（URL引き・共有URLの発行など、手元の一覧を読む道具のため）。
 * 配るのは Lambda が作る S3 側の一覧で、この写しは送らない。
 */
export async function writeLocalViews(store, items = null) {
  // items を渡されたら読み直さない（細い回線では表の全件読みに数十秒かかるため）
  const all = items ?? await store.scan();
  saveScanCache(all, INSTANCE_DIR, items ? undefined : new Date().toISOString());
  const { index, shelfItems } = indexFromItems(all);
  const now = new Date();
  const today = new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10);
  const views = viewsFromIndex(index, { shelfItems, today, generatedAt: now.toISOString(), manifestViews: (m) => manifestViews(m, { compact: instanceConfig().shellVersion === 'next' }) });
  for (const [key, body] of Object.entries(views)) {
    const dest = path.join(INSTANCE_DIR, 'site', key);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, body);
  }
  // 索引の項目そのものの写し。台帳の行を読んでいた道具（共有の棚卸し・仕事の語の警告）が、台帳の代わりに読む
  writeFileSync(path.join(INSTANCE_DIR, '.index-items.json'), `${JSON.stringify(index)}\n`);
  return index;
}

/** 持ち主の対応表（個人のページ・止めた共有・延ばした期限）を索引から作り直し、関所の表へ写す */
export function syncOwners(index) {
  writeFileSync(path.join(INSTANCE_DIR, '.page-owners.json'), `${JSON.stringify(ownersFromIndex(index, liveExtensionEntries), null, 2)}\n`);
  const synced = spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', 'sync-owners.mjs')], { cwd: INSTANCE_DIR, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR } });
  if (synced.status !== 0) throw new Error('持ち主の対応表を送れませんでした（ページと索引は送り終えています。もう一度打つと対応表だけ送り直します）');
}

const ownerState = (p) => JSON.stringify(p ? [p.account === 'work' ? null : p.account, p.revoke === true, p.extend ?? null] : [null, false, null]);

/**
 * ページを作り直さずに、状態だけ変える（共有をやめる・止める・期限を延ばす・見直し日）。
 * 元の HTML が手元に無い Mac でも打てる。共有を始めるときは共有用のフォルダを作るので、こちらではなく通常の載せ直しで行う。
 */
export function applyState(page, flags) {
  const next = { ...page };
  if (flags.share === 'off') Object.assign(next, { shareMode: null, shareRoot: null, shareDir: null, until: null });
  else if (flags.share) throw new Error('共有を始めるときは、ページを指定して載せ直してください（--state では共有をやめる操作だけできます）');
  if (flags.revoke) next.revoke = flags.revoke === 'on';
  if (flags.extend !== undefined) next.extend = flags.extend || null;
  if (flags.keep) next.keep = flags.keep;
  if (flags.until) next.until = flags.until;
  return next;
}

export function parseArgs(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') flags.dryRun = true;
    else if (argv[i] === '--hub') flags.hub = true;
    else if (argv[i] === '--split') flags.split = true;
    else if (argv[i].startsWith('--')) { flags[argv[i].slice(2)] = argv[i + 1]; i += 1; }
    else rest.push(argv[i]);
  }
  return { flags, rest };
}

/** 索引の項目（前の状態）＋ページの meta ＋引数から、build.mjs へ渡す1行（台帳の1行と同じ形）を作る */
export function entryFor({ relPath, slug, meta, flags, previous }) {
  const entry = { path: relPath, slug };
  // 前の状態を引き継ぐもの（ページを書き換えずに変える値）
  if (previous) {
    if (previous.shareMode === 'internal') entry.share = true;
    else if (previous.shareMode === 'public') entry.share = 'public';
    for (const key of ['until', 'keep', 'extend', 'movedFrom']) if (previous[key]) entry[key] = previous[key];
    if (previous.revoke) entry.revoke = true;
    // meta の無いページ（他の道具が生成した HTML）は、前に載せたときのテーマ・出し先を使う。
    // 題は、前に指定してあったときだけ引き継ぐ（指定が無ければ <title> から読み直す）
    if (previous.titleSet) entry.title = previous.title;
    for (const key of ['stream', 'account']) if (previous[key]) entry[key] = previous[key];
    if (previous.standalone) entry.standalone = previous.standalone;
  }
  Object.assign(entry, meta);
  // 共有URLの文字列は最初のパスから作るので、2回移しても最初の movedFrom を残す
  if (flags['moved-from'] && !entry.movedFrom) entry.movedFrom = flags['moved-from'];
  if (flags.stream) entry.stream = flags.stream;
  if (flags.title) entry.title = flags.title;
  if (flags.account) entry.account = flags.account;
  if (flags.standalone) entry.standalone = flags.standalone === 'corners' ? 'corners' : flags.standalone === 'true';
  if (flags.share === 'off') { delete entry.share; delete entry.until; delete entry.keep; }
  else if (flags.share === 'public') entry.share = 'public';
  else if (flags.share === 'internal') entry.share = true;
  else if (flags.share) throw new Error(`--share の値 "${flags.share}" は不正です（public・internal・off）`);
  if (flags.until) entry.until = flags.until;
  if (flags.keep) entry.keep = flags.keep;
  if (flags.revoke) entry.revoke = flags.revoke === 'on';
  if (flags.extend !== undefined) { if (flags.extend) entry.extend = flags.extend; else delete entry.extend; }
  return entry;
}

// S3 への送信は Mac 全体で同時3本まで（heavy-slot）。並行セッションの publish が重なると、aws の起動だけで Mac が詰まるため。
// コマンドの無い環境（クラウド・GitHub Actions）ではそのまま送る
const HEAVY_SLOT = path.join(homedir(), '.local', 'bin', 'heavy-slot');

function aws(args, { profile, region }) {
  const [command, head] = existsSync(HEAVY_SLOT) ? [HEAVY_SLOT, ['upload', '--', 'aws']] : ['aws', []];
  execFileSync(command, [...head, ...args, '--profile', profile, '--region', region, '--only-show-errors',
    '--cli-connect-timeout', '10', '--cli-read-timeout', '60'], { stdio: ['ignore', 'inherit', 'inherit'] });
}

/** site/<dir>/ を s3://bucket/<dir>/ へ送る。消すのはそのフォルダの中だけ */
export function syncCommands(dir) {
  const from = `site/${dir}/`;
  return [
    // HTML 以外。Cache-Control は付けない（publish-sync.sh と同じ）
    ['s3', 'sync', from, `s3://__BUCKET__/${dir}/`, '--delete', '--exclude', '*.html'],
    // HTML。古い版が端末に残らないよう no-store で配る
    ['s3', 'sync', from, `s3://__BUCKET__/${dir}/`, '--delete', '--exclude', '*', '--include', '*.html',
      '--content-type', 'text/html; charset=utf-8', '--cache-control', 'no-store, max-age=0'],
  ];
}

/** 原稿を移した保管庫のページを、保管庫に置いたままにするか */
export function staysArchived({ moved, previous, flags }) {
  return Boolean(moved && previous?.archived && !flags.keep && (!flags.share || flags.share === 'off'));
}

/** 台帳 pages.yaml の行から、そのページの移動前のパスを読む。台帳か行が無ければ null */
export function ledgerMovedFrom(relPath, file = path.join(INSTANCE_DIR, 'pages.yaml')) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  if (!text.includes('movedFrom:')) return null;
  const row = (parseYaml(text)?.pages ?? []).find((e) => e && typeof e === 'object' && e.path === relPath);
  return row?.movedFrom ? String(row.movedFrom) : null;
}

/** 台帳 pages.yaml のテーマの定義。日付は索引と同じ文字列のまま読む。台帳が無ければ空 */
export function ledgerStreams(file = path.join(INSTANCE_DIR, 'pages.yaml')) {
  try { return parseYaml(readFileSync(file, 'utf8'))?.streams ?? {}; } catch { return {}; }
}

/**
 * 前のページを写して作ったページには、古い版の既定スタイルシートが入っている。初めて載せるときに最新版へ差し替える。
 * 載せたことのあるページと、原稿を移しただけのページの見た目は変えない。差し替えられなくても載せる処理は続ける
 */
export function refreshCopiedStyle(file, { isNew, movedFrom = null, dryRun = false }) {
  if (!isNew || movedFrom || dryRun) return false;
  try {
    if (refreshFile(file) !== 'refreshed') return false;
    console.log('🎨 前のページから写した古い既定スタイルシートを、最新版へ差し替えました');
    return true;
  } catch (error) {
    console.log(`⚠️  既定スタイルシートを最新版へ差し替えられません: ${error.message}`);
    return false;
  }
}

async function main() {
  const { flags, rest } = parseArgs(process.argv.slice(2));
  if (flags.state) {
    // 状態だけ変える：page-put.mjs --state <slug> [--share off] [--revoke on|off] [--extend 値] [--keep 日付] [--until 日付]
    const store = await openStore();
    const page = await store.get(pageKey(flags.state));
    if (!page || page.removed) throw new Error(`${flags.state} は索引にありません`);
    const next = applyState(page, flags);
    if (flags.dryRun) { console.log(JSON.stringify({ before: page, after: next }, null, 2)); return; }
    if (page.shareDir && !next.shareDir) {
      const bucket = stackOutputs()?.BucketName;
      if (!bucket) throw new Error('cdk-outputs.json に BucketName がありません');
      aws(['s3', 'rm', `s3://${bucket}/${page.shareRoot}/${page.shareDir}/`, '--recursive'], { profile: awsProfile(), region: awsRegion() });
    }
    await store.put(next);
    const index = await writeLocalViews(store);
    if (ownerState(page) !== ownerState(next)) syncOwners(index);
    console.log(`✅ 状態を変えました  ${next.title}（${next.slug}）`);
    return;
  }
  if (rest.length !== 1) {
    console.error('使い方: page-put.mjs <HTMLのパス> [--stream テーマ] [--title 題] [--account work|me|both] [--share public|internal|off] [--until 日付] [--dry-run]');
    process.exit(2);
  }
  const hubError = hubStreamError(flags.stream, flags.hub);
  if (hubError) throw new Error(hubError);
  const absPath = realpathSync(path.resolve(process.env.INIT_CWD ?? process.cwd(), rest[0]));
  const base = repoBase();
  if (!absPath.startsWith(base + path.sep)) throw new Error(`${absPath} は ${base} の外にあります`);
  const relPath = path.relative(base, absPath);
  const meta = readPageMeta(readFileSync(absPath, 'utf8'));

  const store = await openStore();
  const fileBase = path.basename(absPath, path.extname(absPath));
  // 原稿を移したページは、台帳の movedFrom（--moved-from でも渡せる）から前の slug と共有の状態を引き継ぐ。
  // 見ないと新しいページ扱いになり、同じページが別の URL で2つ載る
  const movedFrom = flags['moved-from'] ?? ledgerMovedFrom(relPath);
  const { slug, isNew, from } = await resolveSlug(store, {
    source: relPath,
    movedFrom,
    want: flags.slug ? sanitize(flags.slug) : null,
    baseSlug: sanitize(fileBase),
    hashed: `${sanitize(fileBase)}-${shortHash(relPath).slice(0, 6)}`,
  });
  const previous = isNew ? null : await store.get(pageKey(slug));
  refreshCopiedStyle(absPath, { isNew, movedFrom, dryRun: flags.dryRun });
  const entry = entryFor({ relPath, slug, meta, flags, previous });
  // 共有URLのハッシュは最初の置き場から作る。2回以上移しても最初の置き場を持ち続ける
  const moved = !isNew && from !== relPath;
  if (moved && !entry.movedFrom) entry.movedFrom = from;
  // 保管庫のページは、原稿を移しただけなら配信へ戻さず、索引の置き場だけを書き換える
  // （作って送ると保管庫の印が外れ、古いページが一覧へ戻る）。戻すのは revive（--keep）と共有の指定だけ
  // --moved-from は、別の処理が先に索引を書き換えたあとで届くこともある（live-publish.mjs が始めに読んだ一覧で動くため）。
  // そのときも移しただけの扱いにする
  if (staysArchived({ moved: moved || Boolean(flags['moved-from']), previous, flags })) {
    if (!flags.dryRun) {
      const written = [
        { ...previous, pk: pageKey(slug), kind: 'page', source: relPath, movedFrom: entry.movedFrom ?? previous.movedFrom },
        { pk: sourceKey(relPath), kind: 'src', slug },
      ];
      for (const item of written) await store.put(item);
      if (process.env.MY_BRIEFS_WRITTEN_ITEMS) writeFileSync(process.env.MY_BRIEFS_WRITTEN_ITEMS, JSON.stringify(written));
      else await writeLocalViews(store);
    }
    console.log(`🗄️  保管庫のまま置き場だけ更新しました  ${previous.title}\n   ${shareOrigin()}/pages/${slug}/index.html`);
    return;
  }
  // live-publish.mjs が続けて何ページも載せるときは、最初に1回だけ読んだ索引の項目を受け取る（1ページごとに全件を読まない）
  let items;
  if (process.env.MY_BRIEFS_INDEX_ITEMS) items = JSON.parse(readFileSync(process.env.MY_BRIEFS_INDEX_ITEMS, 'utf8'));
  else {
    const cached = loadScanCache();
    if (cached) {
      // このページの項目だけは表の今の値にする（slug と前の状態は上で表から読んだ物を使う）
      items = mergeFresh(cached, { [pageKey(slug)]: previous ? { pk: pageKey(slug), kind: 'page', ...previous } : null,
        [sourceKey(relPath)]: await store.get(sourceKey(relPath)) });
    } else items = await store.scan();
  }
  const { index } = indexFromItems(items);
  // これまでの付け直しに合わせる（tidy-learn.mjs）。学びの控えが読めなくても、載せる処理は続ける
  let lessons = null;
  try { lessons = loadLessons(); } catch (error) { console.log(`⚠️  tidy/lessons.json を読めません: ${error.message}`); }
  if (lessons) {
    const learned = applyLessons({ stream: entry.stream, relPath, lessons, streams: index.streams ?? {}, pages: index.pages,
      previousStream: previous?.stream ?? null, explicit: Boolean(flags.stream), flatDirs: instanceConfig().flatThemeDirs ?? [], split: flags.split });
    if (learned.error && process.env.MY_BRIEFS_INDEX_ITEMS) console.log(`⚠️  ${learned.error}`);
    else if (learned.error) throw new Error(learned.error);
    if (learned.note) console.log(`🏷  ${learned.note}`);
    entry.stream = learned.stream;
  }
  // 同じ案件のページが別のテーマへ散らないよう、新しいページは同じ案件のまとまりのテーマに合わせる（stream-guard.mjs）
  if (isNew) {
    const siblingError = siblingStreamError({ stream: entry.stream, relPath, pages: index.pages,
      flatDirs: instanceConfig().flatThemeDirs ?? [], split: flags.split });
    // 台帳から続けて載せる回（live-publish.mjs）は引数を渡せないので、止めずに知らせる
    if (siblingError && process.env.MY_BRIEFS_INDEX_ITEMS) console.log(`⚠️  ${siblingError}`);
    else if (siblingError) throw new Error(siblingError);
  }

  // 名前の無いテーマで載せない（stream-guard.mjs）。控えが古いことがあるので、表の今の定義を先に見る
  let newStream = null;
  if (entry.stream && !Object.hasOwn(index.streams ?? {}, entry.stream)) {
    const current = await store.get(streamKey(entry.stream));
    const missing = current ? {} : missingStreamDef({ stream: entry.stream, streams: index.streams, ledgerStreams: ledgerStreams() });
    if (missing.error && isNew && !process.env.MY_BRIEFS_INDEX_ITEMS) throw new Error(missing.error);
    if (missing.error) console.log(`⚠️  ${missing.error}`);
    newStream = current ?? (missing.def ? { pk: streamKey(entry.stream), kind: 'stream', key: entry.stream,
      order: Math.max(-1, ...items.filter((i) => i.kind === 'stream').map((i) => i.order ?? 0)) + 1, def: missing.def } : null);
    if (newStream) {
      index.streams = { ...index.streams, [entry.stream]: newStream.def };
      if (!current && !flags.dryRun) {
        await store.put(newStream);
        console.log(`🏷  台帳にあるテーマ ${entry.stream} の定義を索引へ写しました`);
      }
    }
  }

  // そのページのフォルダだけを作る
  const work = mkdtempSync(path.join(tmpdir(), 'kyoyukun-put-'));
  const resultFile = path.join(work, 'result.json');
  let result;
  try {
    const built = spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', 'build.mjs')], {
      cwd: INSTANCE_DIR,
      env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR,
        MY_BRIEFS_ONLY_ENTRY: JSON.stringify({ entry, streams: index.streams }), MY_BRIEFS_ONLY_RESULT: resultFile },
      encoding: 'utf8',
    });
    if (built.status !== 0 || !existsSync(resultFile)) throw new Error(`ページを作れませんでした\n${built.stderr || built.stdout}`);
    result = JSON.parse(readFileSync(resultFile, 'utf8'));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  for (const line of result.problems) console.log(`⚠️  ${line}`);
  // 載せ直しても残す印（個人用に置いてよいと決めたページ）
  const workOk = flags['work-ok'] ? flags['work-ok'] === 'on' : previous?.workOk === true;
  const page = { ...result.page, ...(workOk ? { workOk: true } : {}) };

  // 前の置き場のうち、今回は使わないもの（出し先を仕事⇔個人で変えた・共有をやめた）は消す
  const previousDirs = previous
    ? [[...(previous.account === 'me' ? ['me'] : []), 'pages', slug].join('/'),
      ...(previous.shareDir ? [`${previous.shareRoot}/${previous.shareDir}`] : [])]
    : [];
  const dropDirs = previousDirs.filter((dir) => !result.dirs.includes(dir));

  if (flags.dryRun) {
    console.log(JSON.stringify({ slug, isNew, entry, page, send: result.dirs, drop: dropDirs }, null, 2));
    return;
  }

  const bucket = stackOutputs()?.BucketName;
  if (!bucket) throw new Error('cdk-outputs.json に BucketName がありません');
  const awsEnv = { profile: awsProfile(), region: awsRegion() };
  for (const dir of result.dirs) {
    for (const command of syncCommands(dir)) aws(command.map((arg) => arg.replace('__BUCKET__', bucket)), awsEnv);
  }
  if (result.touchIcon) aws(['s3', 'cp', `site/${result.touchIcon}`, `s3://${bucket}/${result.touchIcon}`], awsEnv);
  for (const dir of dropDirs) aws(['s3', 'rm', `s3://${bucket}/${dir}/`, '--recursive'], awsEnv);

  // 索引を直す。実体を送り終えてから（一覧に出たときには開ける）
  if (isNew) await store.createPage(page);
  else await store.put({ pk: pageKey(slug), kind: 'page', ...page });
  if (isNew && entry.movedFrom) await store.put({ pk: sourceKey(entry.movedFrom), kind: 'src', slug });
  if (moved) await store.put({ pk: sourceKey(relPath), kind: 'src', slug });

  // 手元の一覧の写しを新しくし、持ち主の対応表が変わるときだけ関所の表へ写す。
  // 表は読み直さず、最初に読んだ項目へ今回書いた分を差し替えて作る（手元の写しなので、並行の書き込みは次の pull で揃う）
  const written = [{ pk: pageKey(slug), kind: 'page', ...page }];
  if (isNew || moved) written.push({ pk: sourceKey(page.source), kind: 'src', slug });
  if (isNew && entry.movedFrom) written.push({ pk: sourceKey(entry.movedFrom), kind: 'src', slug });
  if (newStream) written.push(newStream);
  const writtenKeys = new Set(written.map((item) => item.pk));
  const fresh = await writeLocalViews(store, [...items.filter((item) => !writtenKeys.has(item.pk)), ...written]);
  // 呼び出し元（live-publish.mjs）が次のページへ渡す項目を直せるよう、書いた項目を返す
  if (process.env.MY_BRIEFS_WRITTEN_ITEMS) writeFileSync(process.env.MY_BRIEFS_WRITTEN_ITEMS, JSON.stringify(written));
  if (ownerState(previous) !== ownerState(page)) syncOwners(fresh);

  console.log(`✅ ${isNew ? '載せました' : '更新しました'}  ${page.title}`);
  // テーマのキーは中身とずれていることがあるので、画面に出る名前を見せる
  const shown = [...items, ...written].filter((item) => item.kind === 'stream' && item.key === page.stream).at(-1);
  console.log(`   テーマ: ${shown?.def?.label ?? page.stream ?? 'なし'}`);
  console.log(`   ${shareOrigin()}/pages/${slug}/index.html`);
  // まとめて載せ直すとき（live-publish.mjs）は、チャットに貼るリンクが要らないので作らない
  const local = process.env.MY_BRIEFS_INDEX_ITEMS ? '' : localLinkLine(path.join(repoBase(), relPath));
  if (local) console.log(`   ${local}`);
  if (page.shareDir) console.log(`   共有: ${shareOrigin()}/${page.shareRoot}/${page.shareDir}/index.html`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url).pathname)) {
  main().catch((error) => { console.error(`❌ ${error.message}`); process.exit(1); });
}
