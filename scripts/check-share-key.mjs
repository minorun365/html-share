#!/usr/bin/env node
/**
 * 共有 URL の署名鍵が、配信中の CloudFront Function と一致しているかを確かめる。
 *
 * 鍵は2つの経路で配られる。ズレると「画面から発行した共有 URL だけが 403」という
 * 気づきにくい壊れ方をするので、publish の前に毎回ここで突き合わせる。
 *
 *   検証側 … functions/auth.js へ焼き込まれ、cdk deploy で配信される
 *   発行側 … site/share-config.json として S3 から配られ、画面が読む
 *
 * 判定は実物への1リクエストで行う。存在しない slug に正しい署名を付けて叩き、
 *
 *   「共有URLが不正です」が返る … 鍵が違う（＝ publish を止める）
 *   それ以外（403 AccessDenied 等）… 署名は受理された＝鍵は一致
 *
 * ページの実在に依存しないので、まだ publish していない状態でも判定できる。
 * ネットワーク不通は判定不能として通す（publish 自体がそこで失敗する）。
 */
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { INSTANCE_DIR, readSigningKey } from './instance.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';

const root = INSTANCE_DIR;
const BASE_URL = SHARE_ORIGIN;
const PROBE_SLUG = 'share-key-selfcheck';
const TIMEOUT_MS = 8000;

export const MISMATCH_MESSAGE =
  '\n❌ 共有 URL の署名鍵がズレています。このまま publish すると、画面から発行した\n' +
      '   共有 URL がすべて 403（共有URLが不正です）になります。\n\n' +
      '   ローカルの .share-salt が、配信中の CloudFront Function の鍵と一致していません。\n' +
      '   考えられる原因と対処:\n' +
      '     ・別のチェックアウト（git worktree など）が独自の鍵を作った\n' +
      '         → 本体チェックアウトの .share-salt をコピーする\n' +
      '     ・.share-salt を作り直したが cdk deploy していない\n' +
      '         → npm run deploy で関数側の鍵を更新する\n\n' +
  '   どうしても送りたいときだけ SKIP_SHARE_KEY_CHECK=1 を付けてください。\n';

/**
 * 配信中の関数がローカルの .share-salt を受け付けるか。
 * 戻り値 'ok' | 'mismatch' | 'unknown'（ネットワーク不通など判定できなかった場合）
 */
export async function probeShareKey(salt) {
  const expires = String(Math.floor(Date.now() / 1000) + 120);
  const signature = createHmac('sha256', salt).update(`p:${expires}:${PROBE_SLUG}`).digest('hex');
  const url = `${BASE_URL}/s/p/${expires}/${signature}/${PROBE_SLUG}/index.html`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return (await response.text()).includes('共有URLが不正です') ? 'mismatch' : 'ok';
  } catch {
    return 'unknown';
  }
}

/** 署名鍵を読む（.signing-key があればそれ、無ければ .share-salt）。読めなければ null */
export function readSalt(base = root) {
  try {
    return readSigningKey(base);
  } catch {
    return null;
  }
}

// ── CLI として直接叩かれたときだけ判定して終了コードを返す ──
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.env.SKIP_SHARE_KEY_CHECK === '1') {
    console.log('⏭  共有鍵の照合をスキップしました（SKIP_SHARE_KEY_CHECK=1）');
    process.exit(0);
  }
  const salt = readSalt();
  if (!salt) {
    console.error('\n❌ .share-salt が読めません。インスタンスのディレクトリ（MY_BRIEFS_HOME）で実行してください。\n');
    process.exit(1);
  }
  const verdict = await probeShareKey(salt);
  if (verdict === 'mismatch') {
    console.error(MISMATCH_MESSAGE);
    process.exit(1);
  }
  console.log(verdict === 'ok' ? '🔑 共有鍵の照合 OK' : '⚠️  共有鍵の照合をスキップしました（配信元へ到達できず）');
}
