import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const temp = mkdtempSync(path.join(tmpdir(), 'inbox-routing-'));
try {
  const credentials = path.join(temp, 'credentials.json');
  const preload = path.join(temp, 'fetch.mjs');
  writeFileSync(credentials, JSON.stringify({ deviceToken: 'local-test-only' }), { mode: 0o600 });
  writeFileSync(preload, `globalThis.fetch = async (url, init) => {
    if (init.method !== 'GET') throw new Error('取得時に依頼を閉じてはいけません');
    return { ok: true, json: async () => ({ items: [
      { id:'new', source:'owner', status:'waiting', question:'別のアプリを直して', target:'アプリ', createdAt:'2026-10-29T01:00:00Z' },
      { id:'old', source:'owner', status:'waiting', question:'原稿を直して', createdAt:'2026-10-28T01:00:00Z' },
      { id:'closed', source:'owner', status:'completed', createdAt:'2026-10-27T01:00:00Z' },
      { id:'routine', sessionId:'routine-morning', status:'answered', responseKind:'approve', recommendation:'原稿の提案', respondedAt:'2026-10-29T00:00:00Z' },
      { id:'done', sessionId:'routine-morning', kind:'todo', status:'answered', responseKind:'approve', respondedAt:'2026-10-29T00:10:00Z' },
      { id:'todo-comment', sessionId:'routine-morning', kind:'todo', status:'answered', responseKind:'comment', responseText:'やめる', respondedAt:'2026-10-29T00:20:00Z' },
      { id:'member-ok', source:'member-request', sessionId:'member-request-heroes', memberGroup:'heroes', status:'answered', responseKind:'approve', question:'みうらです', respondedAt:'2026-10-29T00:30:00Z' },
      { id:'member-wait', source:'member-request', sessionId:'member-request-heroes', memberGroup:'heroes', status:'waiting', question:'まだ', createdAt:'2026-10-29T00:00:00Z' },
      { id:'reshare-new', source:'reshare-request', sessionId:'reshare-demo', reshareSlug:'demo', reshareMode:'i', reshareExpires:'1795000000', status:'answered', responseKind:'approve', respondedAt:'2026-10-29T00:40:00Z' },
      { id:'f0919a86-accf-879b-6c49-9187c8f81d87', source:'reshare-request', sessionId:'reshare-toei-followup-team-estimate-2026-11-16', reshareSlug:'toei-followup-team-estimate-2026-11-16', context:'社内限定で共有していたURLです。期限は 11/23（月）18:20 に切れました。', createdAt:'2026-11-26T04:34:34.000Z', status:'answered', responseKind:'comment', responseText:'1ヶ月延長して', respondedAt:'2026-10-29T00:35:00Z' },
      { id:'reshare-wait', source:'reshare-request', sessionId:'reshare-demo', status:'waiting', createdAt:'2026-10-29T00:00:00Z' },
      { id:'conversation', sessionId:'dialog-123', status:'answered', respondedAt:'2026-10-29T00:00:00Z' }
    ] }) };
  };`);
  const client = fileURLToPath(new URL('./review-inbox.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--import', preload, client, 'inbox'], {
    encoding:'utf8', env:{...process.env, MY_BRIEFS_REVIEW_CREDENTIALS:credentials},
  });
  assert.equal(run.status, 0, run.stderr);
  const data = JSON.parse(run.stdout);
  assert.deepEqual(data.requests.map(r=>r.id), ['old', 'new']);
  assert.equal(data.requests[0].target, null);
  assert.equal(data.requests[1].target, 'アプリ');
  assert.deepEqual(data.routineAnswers.map(r=>r.id), ['routine', 'todo-comment']);
  assert.deepEqual(data.routineDone.map(r=>r.id), ['done']);
  assert.equal(data.routineAnswers[0].recommendation, '原稿の提案');
  assert.deepEqual(data.memberRequests.map(r=>r.id), ['member-ok']);
  assert.equal(data.memberRequests[0].memberGroup, 'heroes');
  // 再閲覧リクエストへの回答は routine の配列に混ぜず、元のURLの範囲と期限を添えて返す（古いカードは文脈から割り出す）
  assert.deepEqual(data.reshareRequests.map(r=>r.id), ['f0919a86-accf-879b-6c49-9187c8f81d87', 'reshare-new']);
  assert.deepEqual([data.reshareRequests[0].slug, data.reshareRequests[0].mode, data.reshareRequests[0].from], ['toei-followup-team-estimate-2026-11-16', 'i', 1795425624]);
  assert.deepEqual([data.reshareRequests[1].mode, data.reshareRequests[1].from], ['i', 1795000000]);
  assert.ok(!data.routineAnswers.some(r=>String(r.id).startsWith('reshare')));
  assert.ok(data.memberNext);
  console.log('OK: 古い順・完了除外・ルーチン回答の分離・「済んだ」の分離・承認済みの名簿申請・取得時の更新なし');
} finally { rmSync(temp, { recursive:true, force:true }); }
