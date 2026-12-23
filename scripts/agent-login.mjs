#!/usr/bin/env node
// エージェントのブラウザ（アプリ内ブラウザ・Playwright・Claude in Chrome）に、閲覧面のログインを付け直す受け渡しのURLを出す。
//
//   npm run agent-login -- <ページのslug>[/<ページ内パス>]
//
// 出したURLをブラウザで開くと、閲覧面（pages.…）の署名付き Cookie（8時間・全ページ）が付き、そのページへ送られる。
// 管理面の関所（functions/view-bridge.js）が本人確認のあとに作るURLと同じ形・同じ署名で、
// 署名の鍵は SSM（cdk.json の context.sessionSigningParameterName）から publish と同じ AWS の権限で読む。
// パスキーのログインが切れていても、AWS のログインが生きていればエージェントが自分でログインを取り直せる。
//
// 鍵はこのプロセスのメモリの中だけで使い、画面・ファイル・ログへ出さない。
// 出すURLは管理面と同じ60秒で切れ、閲覧面の IP 制限もそのまま通る（期限切れのURLは管理面のログインへ戻るだけ）。
import { createHmac } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { existsSync, readFileSync } from 'node:fs';
import { awsProfile, awsRegion, instanceConfig, instancePath } from './instance.mjs';

/** 管理面の view-bridge.js の HANDOFF_SECONDS と同じ */
export const AGENT_HANDOFF_SECONDS = 60;

/** 受け渡しのURL（/_in/w/<期限>/<署名>/<ページ>/<ページ内パス>）。署名は view-handoff.mjs が確かめる形 */
export function agentHandoffUrl({ contentOrigin, slug, rest = '/', key, now = Math.floor(Date.now() / 1000) }) {
  const accounts = 'w';
  const expires = String(now + AGENT_HANDOFF_SECONDS);
  const signature = createHmac('sha256', key).update(`handoff:${accounts}:${expires}:${slug}`).digest('hex');
  return `${contentOrigin.replace(/\/$/, '')}/_in/${accounts}/${expires}/${signature}/${slug}${rest}`;
}

/** 引数（slug か slug/パス、または閲覧面・管理面のURL）を slug とページ内パスに分ける */
export function parseTarget(arg) {
  let target = String(arg ?? '').trim();
  if (/^https?:\/\//.test(target)) {
    const url = new URL(target);
    target = url.pathname.replace(/^\/pages\//, '/').replace(/^\//, '');
  }
  const match = target.match(/^([a-z0-9-]+)(\/[^?#]*)?$/);
  if (!match) return null;
  const rest = match[2] || '/';
  if (rest.includes('..')) return null;
  return { slug: match[1], rest };
}

async function main() {
  const target = parseTarget(process.argv[2]);
  if (!target) {
    console.error('使い方: npm run agent-login -- <ページのslug>[/<ページ内パス>]（閲覧面・管理面のURLでもよい）');
    process.exit(2);
  }
  const config = instanceConfig();
  if (!config.contentDomainName) {
    console.error('❌ このインスタンスは閲覧面を分けていません（cdk.json の context.contentDomainName が無い）。');
    process.exit(1);
  }
  const cdkFile = instancePath('cdk.json');
  const context = existsSync(cdkFile) ? JSON.parse(readFileSync(cdkFile, 'utf8')).context ?? {} : {};
  const parameterName = context.sessionSigningParameterName;
  if (!parameterName) {
    console.error('❌ cdk.json の context.sessionSigningParameterName がありません。');
    process.exit(1);
  }
  const profile = awsProfile();
  const ssm = new SSMClient({ region: awsRegion(), profile });
  let key;
  try {
    const response = await ssm.send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }));
    key = response.Parameter.Value;
  } catch (error) {
    const name = error?.name ?? 'Error';
    console.error(`❌ 署名の鍵を読めませんでした（${name}）。AWS のログインが切れていれば、プロファイル ${profile} でログインし直してから打ち直してください。`);
    process.exit(1);
  }
  console.log(agentHandoffUrl({ contentOrigin: `https://${config.contentDomainName}`, slug: target.slug, rest: target.rest, key }));
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
