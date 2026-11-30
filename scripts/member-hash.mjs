#!/usr/bin/env node
/**
 * 相乗りの名簿（cdk.json の guests.<id>.members）に足すハッシュを作る。
 * アドレスは標準入力で1行1件渡し、ファイルにもログにも残さない。出すのはハッシュだけ。
 *   pbpaste | npm run member:hash          （インスタンスのフォルダで）
 * 鍵はセッション署名の鍵（SSM の SecureString）。鍵を替えると名簿を作り直す。
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { readFileSync } from 'node:fs';
import { memberHash } from '../functions/auth-handler.mjs';
import { awsProfile, awsRegion, instancePath } from './instance.mjs';

const cdk = JSON.parse(readFileSync(instancePath('cdk.json'), 'utf8'));
const name = cdk.context?.sessionSigningParameterName;
if (!name) throw new Error('cdk.json の context.sessionSigningParameterName が空です');

process.env.AWS_PROFILE ??= awsProfile();
const ssm = new SSMClient({ region: awsRegion() });
const key = (await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }))).Parameter?.Value?.trim();
if (!key) throw new Error('鍵が読めません');

const emails = readFileSync(0, 'utf8').split(/\s+/).map((s) => s.trim()).filter((s) => s.includes('@'));
const hashes = [...new Set(emails.map((e) => memberHash(e, key)))];
console.log(JSON.stringify(hashes, null, 2));
console.error(`${emails.length}件のアドレスから ${hashes.length}件のハッシュを作りました（アドレスは保存していません）`);
