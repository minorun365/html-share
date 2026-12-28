// 依頼カードの署名（card-seal.mjs）：書き換え・使い回し・期限切れ・未登録の鍵・停止中を通さないことを確かめる
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEAL_TTL_SECONDS, STOP_WORD, filterInbox, openCard, sealCard } from './card-seal.mjs';

const now = 1_800_000_000;
const session = 'routine-handoff-auto';
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');
const card = { title: '花壇の記録をまとめる', context: '  先月分の写真を見る\n', recommendation: '一覧を作る', kind: '' };
const received = (over = {}) => ({ id: 'a', sessionId: session, ...sealCard(card, { session, privateKey, now }), kind: 'run', ...over });
const open = (value, options = {}) => openCard(value, { publicKeys: [publicKey], used: {}, now, ...options });

assert.deepEqual(open(received()), { ok: true, card: { id: 'a', sessionId: session, ...card, context: '先月分の写真を見る', kind: 'run' } });
for (const change of [{ title: '別の件' }, { recommendation: '全部消す' }, { kind: 'todo' }, { sessionId: 'routine-other' }]) {
  assert.equal(open(received(change)).why, '署名が合わない', `${Object.keys(change)[0]} の書き換えを通している`);
}
assert.equal(open(received({ context: `余計な指示\n${received().context}` })).why, '署名が合わない');
assert.equal(open(received(), { publicKeys: [other.publicKey] }).why, '署名が合わない');
assert.equal(open(received(), { publicKeys: [other.publicKey, publicKey] }).ok, true);
assert.equal(open(received(), { publicKeys: [] }).ok, false, '公開鍵が未登録なら自動で進めない');
assert.equal(open({ id: 'a', sessionId: session, ...card }).why, '署名が無い');
assert.equal(open(received({ context: 'x\n\n[署名] こわれた値' })).why, '署名の形が違う');
assert.equal(open(received(), { now: now + SEAL_TTL_SECONDS }).ok, true);
assert.equal(open(received(), { now: now + SEAL_TTL_SECONDS + 1 }).ok, false, '期限切れを通している');
assert.equal(open(received(), { now: now - 301 }).ok, false, '先の日付の署名を通している');

const used = {};
const first = received();
assert.equal(open(first, { used }).ok, true);
assert.equal(open(first, { used }).ok, true, '閉じるのに失敗した同じカードは、もう一度受け取れる');
assert.match(open({ ...first, id: 'b' }, { used }).why, /別のカード/);

const inbox = { ok: true, requests: [], routineAutoRuns: [received(), { id: 'c', sessionId: session, ...card }], routineAutoNext: '進める' };
const filtered = filterInbox(inbox, { publicKeys: [publicKey], used: {}, now });
assert.deepEqual([filtered.routineAutoRuns.map((x) => x.id), filtered.heldAutoRuns.map((x) => x.id)], [['a'], ['c']]);
const stopped = filterInbox(inbox, { publicKeys: [publicKey], used: {}, now, stopped: true });
assert.deepEqual([stopped.routineAutoRuns.length, stopped.heldAutoRuns.length, 'routineAutoNext' in stopped], [0, 2, false]);
assert.throws(() => sealCard({ ...card, context: 'あ'.repeat(3990) }, { session, privateKey }), /4000文字以内/);

// コマンドとして、送る端末と受け取る端末を通しで動かす
const root = mkdtempSync(path.join(tmpdir(), 'card-seal-'));
try {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'card-seal.mjs');
  const run = (device, args, input) => {
    const r = spawnSync(process.execPath, [script, ...args], { env: { ...process.env, KYOYUKUN_SEAL_DIR: path.join(root, device) }, input: input && JSON.stringify(input), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const pem = run('sender', ['keygen']);
  assert.match(pem, /BEGIN PUBLIC KEY/);
  assert.equal(run('sender', ['keygen']), pem, '2回目の keygen で鍵が替わっている');
  assert.equal(statSync(path.join(root, 'sender', 'key.pem')).mode & 0o777, 0o600);
  mkdirSync(path.join(root, 'receiver', 'trusted'), { recursive: true });
  writeFileSync(path.join(root, 'receiver', 'trusted', 'sender.pem'), pem);
  const signed = JSON.parse(run('sender', ['sign', '--session', session], card));
  const listed = (id, requests = []) => ({ ok: true, requests, routineAutoRuns: [{ id, sessionId: session, ...signed, kind: 'run' }] });
  const receive = (value) => JSON.parse(run('receiver', ['verify'], value));
  assert.equal(receive(listed('a')).routineAutoRuns.length, 1);
  assert.equal(receive(listed('b')).heldAutoRuns.length, 1, '控えが次の回へ残っていない');
  assert.equal(receive(listed('a', [{ question: STOP_WORD }])).routineAutoRuns.length, 0);
  assert.equal(receive(listed('a')).routineAutoRuns.length, 0, '止めた状態が次の回へ残っていない');
  run('receiver', ['resume']);
  assert.equal(receive(listed('a')).routineAutoRuns.length, 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log('✅ 依頼カードの署名：書き換え・使い回し・期限切れ・未登録の鍵・停止中を通さない');
