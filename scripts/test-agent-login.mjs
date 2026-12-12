// agent-login（scripts/agent-login.mjs）が作る受け渡しのURLを、閲覧面の受け渡し（functions/view-handoff.mjs）が通すかの回帰テスト。
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { agentHandoffUrl, parseTarget, AGENT_HANDOFF_SECONDS } from './agent-login.mjs';
import { handleViewHandoff } from '../functions/view-handoff.mjs';

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const keys = { session: 'session-key-for-test-0123456789', privateKey };
const env = { CONTENT_ORIGIN: 'https://pages.example.com', ADMIN_ORIGIN: 'https://html.example.com', VIEW_KEY_PAIR_ID: 'K1' };
const now = 1_800_000_000;

const url = agentHandoffUrl({ contentOrigin: env.CONTENT_ORIGIN, slug: 'deck-1', rest: '/index.html', key: keys.session, now });
const rawPath = new URL(url).pathname;
const ok = await handleViewHandoff({ rawPath }, env, keys, now);
assert.equal(ok.statusCode, 302, '作ったURLで Cookie が付く');
assert.equal(ok.headers.location, '/deck-1/index.html', 'そのページへ送られる');
assert.ok(ok.cookies.some((c) => c.startsWith('CloudFront-Signature=')), '署名付き Cookie が付く');

const late = await handleViewHandoff({ rawPath }, env, keys, now + AGENT_HANDOFF_SECONDS + 1);
assert.equal(late.statusCode, 302);
assert.match(late.headers.location, /^https:\/\/html\.example\.com\/pages\/deck-1/, '期限切れは管理面のログインへ戻る');
assert.ok(!late.cookies?.length, '期限切れでは Cookie を付けない');

const wrongKey = agentHandoffUrl({ contentOrigin: env.CONTENT_ORIGIN, slug: 'deck-1', key: 'other-key', now });
assert.equal((await handleViewHandoff({ rawPath: new URL(wrongKey).pathname }, env, keys, now)).statusCode, 400, '別の鍵の署名は通らない');

assert.deepEqual(parseTarget('deck-1'), { slug: 'deck-1', rest: '/' });
assert.deepEqual(parseTarget('https://pages.example.com/deck-1/index.html?view=slide'), { slug: 'deck-1', rest: '/index.html' });
assert.deepEqual(parseTarget('https://html.example.com/pages/deck-1/index.html'), { slug: 'deck-1', rest: '/index.html' });
assert.equal(parseTarget('deck-1/../x'), null);
console.log('✅ agent-login のテストが通りました');
