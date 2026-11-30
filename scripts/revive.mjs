// 保管庫のページを配信へ戻す。pages.yaml のそのページに keep: <今日+14日> を書いて publish する。
//   npm run revive -- <slug かタイトルの一部>
// 14日のあいだに開けば「直近に開いた」で配信が続き、開かなければまた保管庫へ戻る。
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { enginePath, INSTANCE_DIR } from './instance.mjs';
import { addDays } from './retention.mjs';
import { findPage, indexIsLive, putPage, setEntryOption } from './pages-entry.mjs';
import { repoBase } from './instance.mjs';
import { jstToday } from './stream-dues.mjs';

const ROOT = INSTANCE_DIR;
const query = process.argv[2];
if (!query) { console.error('使い方: npm run revive -- <slug かタイトルの一部>'); process.exit(1); }
const hits = findPage(ROOT, query, { archivedOnly: true });
if (hits.length !== 1) {
  console.error(hits.length ? `保管庫で ${hits.length} 件当たりました。slug で指定し直してください:\n${hits.slice(0, 10).map((p) => `  ${p.slug}｜${p.title}`).join('\n')}` : `保管庫に「${query}」はありません。`);
  process.exit(1);
}
const page = hits[0];
const keep = addDays(jstToday(), 14);
if (indexIsLive()) {
  // 索引が正本：元の HTML から載せ直して配信へ戻す（元の HTML が要る）
  console.log(`↩️  ${page.title} を配信へ戻します（keep: ${keep}）`);
  putPage([path.join(repoBase(), page.source), '--keep', keep]);
  process.exit(0);
}
setEntryOption(path.join(ROOT, 'pages.yaml'), page.source, 'keep', keep);
console.log(`↩️  ${page.title} を配信へ戻します（keep: ${keep}）`);
if (process.env.MY_BRIEFS_REVIVE_NO_PUBLISH !== '1') execFileSync('bash', [enginePath('scripts', 'publish.sh')], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, MY_BRIEFS_HOME: ROOT } });
