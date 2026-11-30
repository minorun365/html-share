// slug の不変条件を検査する。
//
// 期限付き共有URLは HMAC("<公開範囲>:<期限>:<slug>") で slug 文字列そのものに署名しているので、
//   ① 公開済みページの slug が変わる → 発行済みURLが 403 になる
//   ② slug が別ページへ移る        → 発行済みURLが「別案件の資料」を配る（実害はこちらが大きい）
// の2つは絶対に起こしてはいけない。2026-08-31 に両方とも実際に起きたので、その再発を止める。
//
// build.mjs 本体を丸ごと動かすと pages.yaml と実ファイルが要るため、
// slug 決定ロジックだけを同じ順序で再現して検査する。
// ⚠️ build.mjs の該当ブロックを変えたら、このファイルも合わせて直すこと。

import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const shortHash = (...parts) => createHash('sha256').update(parts.join(' ')).digest('hex');

/**
 * @param {{relPath: string, baseSlug: string}[]} items 今回ビルドする全ページ
 * @param {Map<string,string>} previousSlugBySource 前回の manifest（source -> slug）
 * @returns {Map<string,string>} source -> slug
 */
function assignSlugs(items, previousSlugBySource = new Map()) {
  const assigned = new Map();
  const claimed = new Set();

  // ① 既存ページは前回の slug を持ち越す
  for (const item of items) {
    const kept = previousSlugBySource.get(item.relPath);
    if (kept) {
      assigned.set(item.relPath, kept);
      claimed.add(kept);
    }
  }
  // ② 新規だけが取りに行く。同一ビルド内の新規同士は relPath の辞書順で決める
  for (const item of [...items].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
    if (assigned.has(item.relPath)) continue;
    const hashed = `${item.baseSlug}-${shortHash(item.relPath).slice(0, 6)}`;
    const slug = claimed.has(item.baseSlug) ? hashed : item.baseSlug;
    assigned.set(item.relPath, slug);
    claimed.add(slug);
  }
  // ③ 安全網：別ソースへ移っていないか
  const previousSourceBySlug = new Map();
  for (const [source, slug] of previousSlugBySource) previousSourceBySlug.set(slug, source);
  for (const [source, slug] of assigned) {
    const before = previousSourceBySlug.get(slug);
    if (before && before !== source) {
      throw new Error(`slug が別のページへ移っています: ${slug}（前回 ${before} → 今回 ${source}）`);
    }
  }
  return assigned;
}

const pageA = { relPath: 'work/tasks/clients/client-a/meeting-notes-2026-08-31.html', baseSlug: 'meeting-notes-2026-08-31' };
const pageB = { relPath: 'work/tasks/clients/client-b/meeting-notes-2026-08-31.html', baseSlug: 'meeting-notes-2026-08-31' };

// --- 1. 単独なら素の slug を取る
let round1 = assignSlugs([pageA]);
assert.equal(round1.get(pageA.relPath), 'meeting-notes-2026-08-31', '単独なら素の slug');

// --- 2. あとから同名ファイルが増えても、公開済みページの slug は変わらない（今回の事故の本体）
let round2 = assignSlugs([pageA, pageB], round1);
assert.equal(
  round2.get(pageA.relPath), 'meeting-notes-2026-08-31',
  '先に公開されていたページの slug が変わってはいけない（旧実装はここで両方にハッシュを付けていた）',
);
assert.notEqual(round2.get(pageB.relPath), 'meeting-notes-2026-08-31', '後発はハッシュ付きになる');
assert.ok(round2.get(pageB.relPath).startsWith('meeting-notes-2026-08-31-'), '後発は素の slug の派生名');

// --- 3. 先発が消えても、空いた slug を後発へ渡さない
let round3 = assignSlugs([pageB], round2);
assert.equal(
  round3.get(pageB.relPath), round2.get(pageB.relPath),
  '先発が消えても後発の slug は動かない（動くと旧URLが別案件を配る）',
);

// --- 4. 先発がリネームされた場合、リネーム後は新規扱いだが、旧 slug は誰にも渡らない
const aRenamed = { relPath: 'work/tasks/clients/client-a/client-a-meeting-notes-2026-08-31.html', baseSlug: 'client-a-meeting-notes-2026-08-31' };
let round4 = assignSlugs([aRenamed, pageB], round2);
assert.equal(round4.get(aRenamed.relPath), 'client-a-meeting-notes-2026-08-31', 'リネーム後は一意な slug');
assert.equal(round4.get(pageB.relPath), round2.get(pageB.relPath), '空いた slug を後発が拾わない');

// --- 5. 新規同士が同一ビルドでぶつかっても、結果は実行順に依存しない
const a = assignSlugs([pageA, pageB]);
const b = assignSlugs([pageB, pageA]);
assert.deepEqual([...a].sort(), [...b].sort(), '新規同士の割り当ては pages.yaml の並び順に依存しない');

// --- 6. 安全網そのものが動くこと（壊した台帳を食わせて必ず落ちる）
//    台帳では別のページが素の slug を持っているのに、そのページが今回のビルドから消え、
//    同名の pageB が素の slug を取りに来る状況。①②では防げないので③が捕まえる。
const brokenLedger = new Map([['work/other/page.html', 'meeting-notes-2026-08-31']]);
assert.throws(
  () => assignSlugs([pageB], brokenLedger),
  /slug が別のページへ移っています/,
  '安全網が発火すること（検出できない検査は検査ではない）',
);

console.log('test-slug-stability: 6件 OK');
