#!/usr/bin/env node
// 索引を、いまの配送（台帳から作る build）と並べて動かすための道具。
//
//   node scripts/engine.mjs index-sync.mjs --import   … build が書いた .index-items.json と shelf.yaml を索引へ写す
//                                                         （違う項目だけ書き、台帳から外れたページは消す）
//   node scripts/engine.mjs index-sync.mjs --check    … 索引から作った一覧が、site/ の一覧と一致するかを確かめる
//   node scripts/engine.mjs index-sync.mjs --pull     … 索引から作った一覧を、手元の site/ へ写す（索引が正本のインスタンス）
//   node scripts/engine.mjs index-sync.mjs --shelf    … 進行中の棚（shelf.yaml）を索引へ書く（索引が正本のインスタンス）
//
// 切り替えの前は、publish のたびに --import が走り、索引は台帳の写しになる（instance.json の pageIndex が "shadow"）。
// --check が何日か続けて一致したら、正本を索引へ切り替えてよい。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { INSTANCE_DIR, instanceConfig } from './instance.mjs';
import { viewsFromIndex } from './index-items.mjs';
import { indexFromItems, itemsFromIndex, pageKey, plain, SHELF_KEY, sourceKey } from './index-store.mjs';
import { manifestViews } from './manifest-views.mjs';
import { openStore, writeLocalViews } from './page-put.mjs';

const mode = process.argv[2];
const store = await openStore();

function readShelf() {
  const file = path.join(INSTANCE_DIR, 'shelf.yaml');
  if (!existsSync(file)) return null;
  const items = (parseYaml(readFileSync(file, 'utf8')) ?? {}).items;
  return Array.isArray(items) ? plain(items.filter(Boolean)) : [];
}

if (mode === '--import') {
  const file = path.join(INSTANCE_DIR, '.index-items.json');
  if (!existsSync(file)) throw new Error('.index-items.json がありません。先に build してください');
  const wanted = new Map(itemsFromIndex(JSON.parse(readFileSync(file, 'utf8')), readShelf()).map((item) => [item.pk, item]));
  const current = new Map((await store.scan()).map((item) => [item.pk, item]));
  // 手元に元ファイルが無いページ（別の端末が足して未 pull のもの）は build の項目に無いが、publish-sync.sh が
  // S3 の一覧から足し戻して配信を続けている。索引からも落とさないよう、表にある項目を残し、無ければ一覧から作る
  for (const item of keptPages(wanted, current)) wanted.set(item.pk, item);
  let written = 0;
  let removed = 0;
  for (const [pk, item] of wanted) {
    const before = current.get(pk);
    if (before && JSON.stringify(sortKeys(before)) === JSON.stringify(sortKeys(item))) continue;
    await store.put(item);
    written += 1;
  }
  for (const pk of current.keys()) {
    if (wanted.has(pk)) continue;
    await store.remove(pk);
    removed += 1;
  }
  console.log(`🗂  索引へ写しました（書いた ${written} 件・消した ${removed} 件・全 ${wanted.size} 件）`);
} else if (mode === '--check') {
  const { index, shelfItems } = indexFromItems(await store.scan());
  for (const dir of ['', 'me/']) {
    const expected = JSON.parse(readFileSync(path.join(INSTANCE_DIR, 'site', `${dir}manifest.json`), 'utf8'));
    const today = new Date(new Date(expected.generatedAt).getTime() + 9 * 3600e3).toISOString().slice(0, 10);
    const views = viewsFromIndex(index, { shelfItems, today, generatedAt: expected.generatedAt, manifestViews: (m) => manifestViews(m, { compact: instanceConfig().shellVersion === 'next' }) });
    for (const name of ['manifest.json', 'list.json', 'archive.json']) {
      assert.deepEqual(JSON.parse(views[`${dir}${name}`]), JSON.parse(readFileSync(path.join(INSTANCE_DIR, 'site', `${dir}${name}`), 'utf8')), `${dir}${name} が一致しません`);
    }
    console.log(`✅ 索引から作った一覧が一致（/${dir}：配信中 ${expected.pages.length} 件・保管庫 ${expected.archived.length} 件）`);
  }
} else if (mode === '--pull') {
  // 索引から作った一覧を手元の site/ へ写す（別の Mac が載せたページを、手元の道具から引けるようにする）
  const index = await writeLocalViews(store);
  console.log(`📥 手元の一覧を索引から作り直しました（${index.pages.length} 件）`);
} else if (mode === '--shelf') {
  // 進行中の棚（shelf.yaml）を索引へ書く。棚を直したら打つ
  const items = readShelf();
  if (items === null) await store.remove(SHELF_KEY);
  else await store.put({ pk: SHELF_KEY, kind: 'shelf', items });
  console.log(`📌 棚を索引へ書きました（${items?.length ?? 0} 件）`);
} else {
  console.error('使い方: index-sync.mjs --import | --check | --pull | --shelf');
  process.exit(2);
}

/** 送った一覧（site/ と site/me/ の manifest.json）にあって build の項目に無いページを、索引の項目にする */
function keptPages(wanted, current, readManifest = (dir) => {
  const file = path.join(INSTANCE_DIR, 'site', `${dir}manifest.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
}) {
  const seen = new Map();
  for (const [dir, account] of [['', 'work'], ['me/', 'me']]) {
    const manifest = readManifest(dir);
    if (!manifest) continue;
    for (const [list, archived] of [[manifest.pages ?? [], false], [manifest.archived ?? [], true]]) {
      for (const entry of list) {
        if (wanted.has(pageKey(entry.slug))) continue;
        const prev = seen.get(entry.slug);
        seen.set(entry.slug, { entry: prev?.entry ?? entry, archived, accounts: new Set([...(prev?.accounts ?? []), account]) });
      }
    }
  }
  const items = [];
  for (const [slug, { entry, archived, accounts }] of seen) {
    const before = current.get(pageKey(slug));
    if (before) {
      items.push(before);
    } else {
      const shared = /^(.*)\/([^/]+)\/index\.html$/.exec(entry.sharedHref ?? '');
      items.push(plain({
        pk: pageKey(slug), kind: 'page', slug, source: entry.source, title: entry.title, date: entry.date,
        repository: entry.repository ?? null, stream: entry.stream,
        account: accounts.size > 1 ? 'both' : [...accounts][0], archived,
        shareMode: entry.shareMode ?? null, shareRoot: shared ? shared[1] : null, shareDir: shared ? shared[2] : null,
        until: null, keep: null, revoke: false, extend: null, titleSet: false, standalone: false, movedFrom: null,
      }));
    }
    if (entry.source) items.push({ pk: sourceKey(entry.source), kind: 'src', slug });
  }
  return items;
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((k) => [k, sortKeys(value[k])]));
  return value;
}
