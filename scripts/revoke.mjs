// 期限前の期限付き共有URL（/s/）を、そのページの分だけ全部止める。
//   npm run revoke -- <slug かタイトルの一部>
// pages.yaml に revoke: true を書いて publish すると、KeyValueStore に rv:<slug> が入り、関所が拒否する。
// 恒久共有（share:）も同時に外す。戻すときは pages.yaml の revoke 行を消して publish する。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { enginePath, INSTANCE_DIR } from './instance.mjs';
import { findPage, indexIsLive, putPage, setEntryOption } from './pages-entry.mjs';

const ROOT = INSTANCE_DIR;
const query = process.argv[2];
if (!query) { console.error('使い方: npm run revoke -- <slug かタイトルの一部>'); process.exit(1); }
const hits = findPage(ROOT, query);
if (hits.length !== 1) {
  console.error(hits.length ? `${hits.length} 件当たりました。slug で指定し直してください:\n${hits.slice(0, 10).map((p) => `  ${p.slug}｜${p.title}`).join('\n')}` : `「${query}」は見つかりません。`);
  process.exit(1);
}
const page = hits[0];
if (indexIsLive()) {
  // 索引が正本：ページは作り直さず、止めた印を付けて恒久共有を外す
  console.log(`⛔ ${page.title} の共有URLを止めます`);
  putPage(['--state', page.slug, '--revoke', 'on', '--share', 'off']);
  process.exit(0);
}
const file = path.join(ROOT, 'pages.yaml');
setEntryOption(file, page.source, 'revoke', 'true');
// 恒久共有の行も外す（revoke の行は残す）
const lines = readFileSync(file, 'utf8').split('\n');
const start = lines.findIndex((l) => l.replace(/["']/g, '').trimEnd() === `  - path: ${page.source}`);
for (let i = start + 1; i < lines.length && /^    \S/.test(lines[i]); i += 1) {
  if (/^    (share|until|keep):/.test(lines[i])) { lines.splice(i, 1); i -= 1; }
}
writeFileSync(file, lines.join('\n'));
console.log(`⛔ ${page.title} の共有URLを止めます`);
if (process.env.MY_BRIEFS_REVOKE_NO_PUBLISH !== '1') execFileSync('bash', [enginePath('scripts', 'publish.sh')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: ROOT } });
