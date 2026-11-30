#!/usr/bin/env node
// SSM のセッション署名鍵（cdk.json の sessionSigningParameterName）が .share-salt と同じ値かを確かめる。
//
// ログインの Cookie は、作る側（auth-handler.mjs）が SSM の鍵で署名し、確かめる側（CloudFront の関数 auth.js）が
// .share-salt で検証する。値が違うと、コードを入れるたびにログイン画面へ戻される（2026-11-03、個人用の
// 切り替えで SSM の鍵を別の乱数で作り、無限ループになった）。cdk.mjs が deploy の前に呼ぶ。
//
//   node check-session-key.mjs      照合だけ。違えば exit 1
// 鍵の値は表示しない。比べるのは SHA-256 の一致だけ。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { awsProfile, awsRegion, instancePath, readSigningKey } from './instance.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');

export function checkSessionKey() {
  const name = JSON.parse(readFileSync(instancePath('cdk.json'), 'utf8')).context?.sessionSigningParameterName;
  if (!name) return { ok: true, note: 'sessionSigningParameterName が無いので照合しません' };
  // 関所が確かめる鍵は署名鍵（.signing-key があればそれ、無ければ .share-salt）
  const salt = readSigningKey(instancePath('.'));
  if (!salt) return { ok: true, note: '.share-salt がまだ無いので照合しません（初回の deploy で作られる）' };
  const keyFile = existsSync(instancePath('.signing-key')) ? '.signing-key' : '.share-salt';
  const r = spawnSync('aws', ['ssm', 'get-parameter', '--name', name, '--with-decryption',
    '--query', 'Parameter.Value', '--output', 'text', '--profile', awsProfile(), '--region', awsRegion()],
  { encoding: 'utf8' });
  const how = `aws ssm put-parameter --name ${name} --type SecureString --overwrite --value "$(cat ${keyFile})" --profile ${awsProfile()} --region ${awsRegion()}`;
  if (r.status !== 0) {
    if (/ParameterNotFound/.test(r.stderr)) {
      return { ok: false, note: `SSM の ${name} がありません。${keyFile} と同じ値で作ってください（インスタンスのフォルダで）:\n   ${how}` };
    }
    return { ok: true, note: `SSM を読めなかったので照合を飛ばしました（${r.stderr.trim().split('\n').pop()}）` };
  }
  if (digest(r.stdout.trim()) !== digest(salt)) {
    return { ok: false, note: `SSM の ${name} が ${keyFile} と違います。このままだとログインのたびに弾かれます。${keyFile} の値で上書きし、認証の Lambda を入れ替えてください:\n   ${how}` };
  }
  return { ok: true, note: `ログインの署名鍵（SSM）と ${keyFile} は一致` };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop())) {
  const { ok, note } = checkSessionKey();
  console[ok ? 'log' : 'error'](`${ok ? '🔑' : '❌'} ${note}`);
  process.exit(ok ? 0 : 1);
}
