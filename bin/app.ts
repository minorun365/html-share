#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { App, Tags } from 'aws-cdk-lib';
import { MyBriefsStack, validateLegacyRedirect } from '../lib/my-briefs-stack';

// インスタンス（台帳・設定・秘密値の置き場）。cdk は通常インスタンスのフォルダを cwd にして動かす。
// コードの場所（このファイルのあるエンジン）とは分けている。scripts/instance.mjs と同じ決め方。
const INSTANCE_DIR = path.resolve(process.env.MY_BRIEFS_HOME || process.cwd());

interface InstanceFile {
  authText?: Record<string, string>;
  account?: string;
  region?: string;
  stackName?: string;
  projectTag?: string;
  shareOrigin?: string;
  allowedCidrsFile?: string;
  contentExtraCidrsFile?: string;
  legacyShareKeyUntil?: number;
  networkLabel?: string;
  accessLogRetentionDays?: number;
  openInternalShares?: string[];
  pageIndex?: string | boolean;
  shellVersion?: string;
  resourcePrefix?: string;
  appsDashboard?: boolean;
  appsReadTables?: string[];
}

function readInstanceFile(): InstanceFile {
  const file = path.join(INSTANCE_DIR, 'instance.json');
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')) as InstanceFile;
}

const instance = readInstanceFile();

/** 秘密値をインスタンスのローカルファイルから読む。無ければ生成する（.gitignore 済み） */
function ensureSecret(fileName: string): string {
  const file = path.join(INSTANCE_DIR, fileName);
  if (!existsSync(file)) {
    writeFileSync(file, `${randomBytes(24).toString('base64url')}\n`, { mode: 0o600 });
    console.error(`🔑 ${fileName} を新規生成しました`);
  }
  return readFileSync(file, 'utf8').trim();
}

/**
 * 社内IPの正本ファイル（instance.json の allowedCidrsFile、インスタンス基準の相対パス）を読む。
 * 形式は { groups: { <名前>: { cidrs: [...] } } }。cdk.json へ CIDR を直接書かない
 * （二重管理になり、片方だけ古い状態が生まれる）。
 * allowedCidrsFile を書かないインスタンス（個人用など）は空。社内限定リンク（/shared/・/s/i/）は誰にも開けない
 */
function loadAllowedCidrs(raw: string | undefined = instance.allowedCidrsFile): string[] {
  if (!raw) return [];
  const file = path.resolve(INSTANCE_DIR, raw.startsWith('~/') ? path.join(homedir(), raw.slice(2)) : raw);
  const doc = JSON.parse(readFileSync(file, 'utf8')) as {
    groups: Record<string, { cidrs: string[] }>;
  };
  const cidrs = Object.values(doc.groups).flatMap((g) => g.cidrs);
  if (cidrs.length === 0) throw new Error(`${file} に CIDR がありません`);
  return cidrs;
}

const app = new App();

// 署名鍵。鍵を替えたインスタンスだけ .signing-key を持つ（scripts/instance.mjs の readSigningKey と同じ決め方）。
// 無ければ .share-salt をそのまま署名鍵にする（今までどおり1本）。
// 替えたインスタンスでは、替える前の鍵（.share-salt）で署名した共有URLを、instance.json の legacyShareKeyUntil まで通す
const shareSalt = ensureSecret('.share-salt');
const signingKeyFile = path.join(INSTANCE_DIR, '.signing-key');
const rotated = existsSync(signingKeyFile);
const signingKey = rotated ? readFileSync(signingKeyFile, 'utf8').trim() : shareSalt;
if (rotated) {
  if (signingKey.length < 24 || signingKey === shareSalt) throw new Error('.signing-key は .share-salt と別の、24文字以上の値にしてください');
  if (!Number.isInteger(instance.legacyShareKeyUntil) || String(instance.legacyShareKeyUntil).length !== 10) {
    throw new Error('.signing-key があるインスタンスは、instance.json に legacyShareKeyUntil（unix秒）が要ります');
  }
}

// 2回目以降に替えたインスタンスは、1つ前の鍵を .signing-key-previous に持つ（無ければ最初の鍵の .share-salt）
const previousKeyFile = path.join(INSTANCE_DIR, '.signing-key-previous');
const previousKey = existsSync(previousKeyFile) ? readFileSync(previousKeyFile, 'utf8').trim() : shareSalt;
if (rotated && (previousKey.length < 24 || previousKey === signingKey)) throw new Error('.signing-key-previous は .signing-key と別の、24文字以上の値にしてください');

// 本人のログインと閲覧面への受け渡しの鍵。ownerSessionParameterName を書いたインスタンスだけ、共有URLの鍵と分ける
const ownerSessionParameterName = app.node.tryGetContext('ownerSessionParameterName') as string | undefined;
const sessionKeyFile = path.join(INSTANCE_DIR, '.session-key');
if (Boolean(ownerSessionParameterName) !== existsSync(sessionKeyFile)) {
  throw new Error('cdk.json の context.ownerSessionParameterName と .session-key は、両方そろえるか両方外してください（README「ログインの鍵を分ける」）');
}
const sessionKey = ownerSessionParameterName ? readFileSync(sessionKeyFile, 'utf8').trim() : signingKey;
if (ownerSessionParameterName && (sessionKey.length < 32 || [signingKey, previousKey, shareSalt].includes(sessionKey))) {
  throw new Error('.session-key は共有URLの鍵と別の、32文字以上の値にしてください');
}

const allowedCidrs = loadAllowedCidrs();
// 閲覧面（contentDomainName）だけに足す社内IP（instance.json の contentExtraCidrsFile。形式は allowedCidrsFile と同じ）。
// 管理面のドメインにだけ固定の出口IPが割り当てられている利用者を、閲覧面でも通すための一時的な追加に使う
// 書いていなければ足さない（undefined を渡すと loadAllowedCidrs の既定で allowedCidrsFile を二重に読む）
const contentExtraCidrs = instance.contentExtraCidrsFile ? loadAllowedCidrs(instance.contentExtraCidrsFile) : [];

const requiredContext = (key: string): string => {
  const value = app.node.tryGetContext(key) as string | undefined;
  if (!value) throw new Error(`cdk.json の context.${key} が空です`);
  return value;
};

// 誤ったプロファイルで別アカウントへ作らないよう、アカウントは instance.json で固定する
const account = process.env.MY_BRIEFS_ACCOUNT ?? instance.account;
if (!account) throw new Error('instance.json の account が空です（または MY_BRIEFS_ACCOUNT を渡す）');

new MyBriefsStack(app, instance.stackName ?? 'MyBriefsStack', {
  shareSigningKey: signingKey,
  sessionKey,
  ownerSessionParameterName,
  nextShell: instance.shellVersion === 'next',
  legacyShareKey: rotated ? previousKey : undefined,
  legacyShareKeyUntil: rotated ? instance.legacyShareKeyUntil : undefined,
  allowedCidrs,
  customDomainName: requiredContext('customDomainName'),
  certificateArn: app.node.tryGetContext('certificateArn') as string | undefined,
  ownerEmail: requiredContext('ownerEmail'),
  personalEmail: app.node.tryGetContext('personalEmail') as string | undefined,
  guests: (app.node.tryGetContext('guests') as Record<string, string | { members: string[] }> | undefined) ?? {},
  altOrigins: (app.node.tryGetContext('altOrigins') as string[] | undefined) ?? [],
  cognitoDomainPrefix: requiredContext('cognitoDomainPrefix'),
  sessionSigningParameterName: requiredContext('sessionSigningParameterName'),
  // 独自ドメインをアカウント間で移すあいだだけ -c distributionDomainNames='*.example.com' を渡す
  distributionDomainNames: (app.node.tryGetContext('distributionDomainNames') as string | undefined)
    ?.split(',').map((s) => s.trim()).filter(Boolean),
  webAclArn: app.node.tryGetContext('webAclArn') as string | undefined,
  shareOrigin: instance.shareOrigin,
  // 閲覧面のドメイン（書いたインスタンスだけ、ページを別ホストの配信へ分ける）
  contentDomainName: app.node.tryGetContext('contentDomainName') as string | undefined,
  // 閲覧面の本人の閲覧を CloudFront の署名付き Cookie で守る（{ publicKeyPem, privateKeyParameterName }）
  signedViews: app.node.tryGetContext('signedViews') as { publicKeyPem: string; privateKeyParameterName: string } | undefined,
  contentExtraCidrs,
  networkLabel: instance.networkLabel,
  accessLogRetentionDays: instance.accessLogRetentionDays,
  openInternalShares: (instance.openInternalShares ?? []).map((s) => {
    if (!/^[0-9]{10}:[a-z0-9][a-z0-9-]*$/.test(s)) throw new Error(`instance.json の openInternalShares が不正です: ${s}`);
    return s;
  }),
  resourcePrefix: instance.resourcePrefix,
  authText: instance.authText ?? {},
  appsDashboard: instance.appsDashboard === true,
  appsReadTables: instance.appsReadTables ?? [],
  pageIndex: ((value) => {
    if (value == null || value === false) return undefined;
    if (value !== 'shadow' && value !== 'live') throw new Error(`instance.json の pageIndex が不正です: ${value}（shadow か live）`);
    return value;
  })(instance.pageIndex),
  legacyRedirect: validateLegacyRedirect(app.node.tryGetContext('legacyRedirect')),
  createOwnerUser: app.node.tryGetContext('createOwnerUser') === true,
  env: {
    account,
    region: process.env.MY_BRIEFS_REGION ?? instance.region ?? 'ap-northeast-1',
  },
  description: 'Personal dashboard for HTML deliverables (my-briefs)',
});

// コスト配分用の Project タグ（instance.json の projectTag。無ければ付けない）
const projectTag = process.env.MY_BRIEFS_PROJECT_TAG ?? instance.projectTag;
if (projectTag) Tags.of(app).add('Project', projectTag);
