// 閲覧面の署名付き Cookie の鍵の組を作る（cdk.json の context.signedViews）。
//
//   MY_BRIEFS_HOME=<インスタンス> node scripts/view-key.mjs
//
// 秘密鍵はメモリの中で作って SSM の SecureString（<resourcePrefix 由来の名前>）へ入れるだけで、ファイルには書かない。
// 公開鍵と SSM の名前をインスタンスの cdk.json の context.signedViews へ書く。既にあれば何もしない（作り直さない）。
// 鍵を替えるときは、SSM の値を消してからこのスクリプトを流し、deploy する（替えると本人は入り直しになる）。
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { GetParameterCommand, PutParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

const home = process.env.MY_BRIEFS_HOME;
if (!home) throw new Error('MY_BRIEFS_HOME（インスタンスのフォルダ）を渡してください');
const instance = JSON.parse(readFileSync(path.join(home, 'instance.json'), 'utf8'));
const cdkPath = path.join(home, 'cdk.json');
const cdk = JSON.parse(readFileSync(cdkPath, 'utf8'));
if (cdk.context.signedViews) {
  console.log(`signedViews は設定済みです（${cdk.context.signedViews.privateKeyParameterName}）`);
  process.exit(0);
}
if (cdk.context.personalEmail) throw new Error('signedViews はアカウントが1つのインスタンスだけで使えます');
const name = `/${instance.resourcePrefix ?? 'my-briefs'}/view-signing-private-key`;
process.env.AWS_PROFILE ??= instance.profile;
const ssm = new SSMClient({ region: instance.region });

const exists = await ssm.send(new GetParameterCommand({ Name: name })).then(() => true, (e) => {
  if (e.name === 'ParameterNotFound') return false;
  throw e;
});
if (exists) throw new Error(`${name} が既にあります。公開鍵が分からないので、消してから流し直してください`);

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
await ssm.send(new PutParameterCommand({ Name: name, Type: 'SecureString', Value: privateKey, Overwrite: false }));
cdk.context.signedViews = { publicKeyPem: publicKey, privateKeyParameterName: name };
writeFileSync(cdkPath, `${JSON.stringify(cdk, null, 2)}\n`);
console.log(`秘密鍵を ${name} へ入れ、公開鍵を cdk.json の context.signedViews へ書きました。npm run deploy で反映します`);
