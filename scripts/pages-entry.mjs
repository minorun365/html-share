// pages.yaml の1エントリへ「    key: value」を足す・差し替える（revive.mjs / revoke.mjs が使う）。
// YAML をパースして書き戻すとコメントと並びが崩れるので、該当エントリの行だけを書き換える。
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE_DIR, INSTANCE_DIR, instanceConfig } from './instance.mjs';

/** 索引（DynamoDB）が正本のインスタンスか。そうなら台帳 pages.yaml は読み書きしない */
export const indexIsLive = () => instanceConfig().pageIndex === 'live';

const runScript = (name, args) => spawnSync(process.execPath, [path.join(ENGINE_DIR, 'scripts', name), ...args], {
  cwd: INSTANCE_DIR, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: INSTANCE_DIR, MY_BRIEFS_ENGINE: ENGINE_DIR },
});

/** 索引が正本のとき：ページを載せ直す・状態を変える（page-put.mjs へ渡す）。失敗したら終了する */
export function putPage(args) {
  const done = runScript('page-put.mjs', args);
  if (done.status !== 0) process.exit(done.status ?? 1);
}


export function setEntryOption(file, source, key, value) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const start = lines.findIndex((line) => {
    const m = line.match(/^  - path: (.+?)\s*$/);
    return m && m[1].replace(/^["']|["']$/g, '') === source;
  });
  if (start < 0) throw new Error(`pages.yaml に ${source} が見つかりません`);
  let end = start + 1;
  while (end < lines.length && /^    \S/.test(lines[end])) end += 1;
  const row = `    ${key}: ${value}`;
  const existing = lines.slice(start + 1, end).findIndex((line) => line.startsWith(`    ${key}:`));
  if (existing >= 0) lines[start + 1 + existing] = row;
  else lines.splice(end, 0, row);
  writeFileSync(file, lines.join('\n'));
}

/** 仕事・個人の manifest から、配信中と保管庫のページを引く */
export function findPage(root, query, { archivedOnly = false } = {}) {
  // 索引が正本なら、別の Mac が載せた分も引けるよう、手元の一覧を索引から作り直してから引く
  if (indexIsLive()) runScript('index-sync.mjs', ['--pull']);
  const all = [];
  for (const file of ['site/manifest.json', 'site/me/manifest.json']) {
    try {
      const m = JSON.parse(readFileSync(`${root}/${file}`, 'utf8'));
      if (!archivedOnly) all.push(...(m.pages ?? []).map((p) => ({ ...p, archived: false })));
      all.push(...(m.archived ?? []).map((p) => ({ ...p, archived: true })));
    } catch { /* 個人側が無い Mac もある */ }
  }
  const unique = [...new Map(all.map((p) => [p.slug, p])).values()];
  const exact = unique.filter((p) => p.slug === query);
  return exact.length ? exact : unique.filter((p) => p.slug.includes(query) || (p.title ?? '').includes(query));
}

/**
 * 台帳の行（path・title・share・until・keep・workOk）の並びを返す。
 * 台帳が正本なら pages.yaml、索引が正本なら索引から作り直した手元の写し（.index-items.json）から読む。
 * parseYaml は呼び出し側が渡す（このファイルを yaml に依存させない）。
 */
export function ledgerEntries(root, parseYaml) {
  if (!indexIsLive()) return (parseYaml(readFileSync(path.join(root, 'pages.yaml'), 'utf8')) ?? {}).pages ?? [];
  runScript('index-sync.mjs', ['--pull']);
  return JSON.parse(readFileSync(path.join(root, '.index-items.json'), 'utf8')).pages
    .filter((page) => !page.archived)
    .map((page) => ({
      path: page.source,
      title: page.title,
      ...(page.shareMode ? { share: page.shareMode === 'public' ? 'public' : true } : {}),
      ...(page.until ? { until: page.until } : {}),
      ...(page.keep ? { keep: page.keep } : {}),
      ...(page.revoke ? { revoke: true } : {}),
      ...(page.workOk ? { workOk: true } : {}),
    }));
}
