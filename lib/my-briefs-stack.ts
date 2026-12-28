import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { transformSync } from 'esbuild';
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as eventsTargets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as customResources from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

export interface MyBriefsStackProps extends StackProps {
  /** 署名鍵（本人のログイン・閲覧面への受け渡し・共有URLの署名）。.signing-key があればその中身、無ければ .share-salt */
  readonly shareSigningKey: string;
  /** 本人のログインと閲覧面への受け渡しの鍵。分けていなければ shareSigningKey と同じ値 */
  readonly sessionKey?: string;
  /** その鍵を置いた SecureString。書いたインスタンスだけ共有URLの鍵（sessionSigningParameterName）と分ける */
  readonly ownerSessionParameterName?: string;
  /** 新しい画面（instance.json の shellVersion: next）。画像などの再利用・軽い一覧・管理面の CSP も一緒に有効にする */
  readonly nextShell?: boolean;
  /**
   * 署名鍵を替えたインスタンスの、替える前の鍵（.share-salt の中身）。この鍵で署名した共有URLを、
   * 期限が legacyShareKeyUntil までの物だけ通す。期限が切れたURLは「もう一度見たい」の画面へ送るだけ
   */
  readonly legacyShareKey?: string;
  /** 替える前の鍵で署名した共有URLを通す期限（unix秒。替えた時刻＋90日＋1時間） */
  readonly legacyShareKeyUntil?: number;
  /** 同僚共有を許可する社内 IP の CIDR 一覧 */
  readonly allowedCidrs: string[];
  /** 共有くんの本人用カスタムドメイン */
  readonly customDomainName: string;
  /** CloudFront用としてus-east-1に発行したACM証明書 */
  readonly certificateArn?: string;
  /** Cognitoへ作成する本人ユーザー（会社アドレス。仕事の一覧を見る） */
  readonly ownerEmail: string;
  /** 個人アドレス。ログインすると /me/ 配下の個人の一覧を見る */
  readonly personalEmail?: string;
  /**
   * 相乗りユーザー（id → メールアドレス、または { members: [名簿のハッシュ…] }）。
   * ログインすると S3 の u/<id>/ 配下だけを見られる。名簿は複数人で1つの置き場を見る形
   */
  readonly guests?: Record<string, string | { members: string[] }>;
  /** 独自ドメイン以外でログインを通す入口（例: CloudFront の既定ドメイン）。https://… の形 */
  readonly altOrigins?: string[];
  /** Cognito managed loginのドメイン接頭辞 */
  readonly cognitoDomainPrefix: string;
  /** Lambdaが本人セッションへ署名するときに読むSecureString */
  readonly sessionSigningParameterName: string;
  /**
   * CloudFront に付ける名前。省略時は customDomainName だけ。
   * アカウントをまたいで独自ドメインを無停止で移すあいだだけ、ワイルドカード（*.example.com）を付ける。
   * ログインの戻り先は customDomainName のまま変えない。
   */
  readonly distributionDomainNames?: string[];
  /**
   * CloudFront に付ける WAF の Web ACL の ARN（バージニア北部・CLOUDFRONT スコープ・従量課金）。
   * 同じアカウントの他のアプリと共用する Web ACL を想定。CLI で作ってここへ渡す
   */
  readonly webAclArn?: string;
  /** 共有URLの先頭（https://…）。省略時は https://<customDomainName> */
  readonly shareOrigin?: string;
  /**
   * 閲覧面のドメイン（例: share.example.com）。書くと、ページだけを配る配信をもう1つ作り、
   * 管理面（customDomainName。一覧・API・ログイン）はページの中身を返さなくなる。
   * ページは別オリジンになるので、ページの中のスクリプトは管理面の Cookie もインボックスの API も使えない。
   * 省略したインスタンスは今までどおり1つの配信で動き、作られるリソースも関所のコードも変わらない。
   * 証明書は certificateArn を共用する（両方のドメインを含むこと）。DNS のレコードは自分で足す
   */
  readonly contentDomainName?: string;
  /**
   * 閲覧面だけに足す社内IPの CIDR。社内限定の共有URL（/s/i/・/shared/）の判定で、allowedCidrs に加えて通す。
   * 管理面の判定（/whoami）には足さない
   */
  readonly contentExtraCidrs?: string[];
  /**
   * 閲覧面の本人の閲覧を、CloudFront の署名付き Cookie で守る（contentDomainName と一緒に書く）。
   * ページを配る振る舞いに trustedKeyGroups を付け、Cookie の検証を CloudFront に任せる。
   * Cookie は受け渡しの Lambda（functions/view-handoff.mjs）が渡す。共有URL・公開ページ・社内限定は今までどおり関数で判定する。
   * 1つの Cookie で閲覧面のすべてのページが開くので、アカウントが1つのインスタンス（personalEmail なし）だけで使える。
   * publicKeyPem は公開鍵（PEM）、privateKeyParameterName は秘密鍵を入れた SSM の SecureString の名前
   */
  readonly signedViews?: { publicKeyPem: string; privateKeyParameterName: string };
  /** CloudFront のアクセスログを残す日数。省略時は90日 */
  readonly accessLogRetentionDays?: number;
  /** 社内限定リンクを開くネットワークの説明（例: 「VPN / 社内LAN」）。拒否画面とリンクプレビューに出す */
  readonly networkLabel?: string;
  /** IPを見ずに通す社内限定リンク（"期限:slug"）。社内IPの無いインスタンスで出した /s/i/ を配ったURLのまま開く例外 */
  readonly openInternalShares?: string[];
  /**
   * ページの索引（台帳 pages.yaml の代わりになる DynamoDB の表と、一覧を作り直す Lambda）。
   * 書かなければ作らない。'shadow' は一覧を index-view/ へ書く（画面は読まない。今の配送と並べて確かめる用）、
   * 'live' は画面が読む manifest.json を書く（正本を索引へ切り替えたあと）
   */
  readonly pageIndex?: 'shadow' | 'live';
  /** アプリ管理（/apps/）を出すか。true のインスタンスだけ、AWS の状態を集める Lambda を作る */
  readonly appsDashboard?: boolean;
  /** アプリ管理が利用の数を数えるために読む、ほかのアプリの表（同じアカウント・リージョン） */
  readonly appsReadTables?: string[];
  /** 再閲覧のお願い・質問の画面の文言（instance.json の authText：reshareExample・questionExample・contact） */
  readonly authText?: Record<string, string>;
  /**
   * 名前を固定しているリソース（DynamoDB・Lambda・ロググループ・KeyValueStore・ユーザープール）の接頭辞。
   * 省略時は my-briefs。同じアカウントに2つ目のインスタンスを作るときだけ変える
   */
  readonly resourcePrefix?: string;
  /**
   * 旧ドメインへの転送。独自ドメインを別の配信から引き継いだとき、そちらで配った古いリンクを生かす。
   * 中身は functions/legacy-redirect.js。省略すると関所のコードは変わらない
   */
  readonly legacyRedirect?: LegacyRedirect;
  /** true なら本人ユーザー（ownerEmail）をスタックで作る。省略時は作らない（手で作る運用） */
  readonly createOwnerUser?: boolean;
}

export interface LegacyRedirect {
  /** 転送先の配信（https://…、パスなし） */
  readonly origin: string;
  /** このパスで始まるアクセスを origin の同じパスへ送る（/s/ のような形） */
  readonly prefixes?: string[];
  /** 旧パスの始まり → 転送先URLの始まり（どちらも / で終わる）。prefixes より先に見る */
  readonly paths?: Record<string, string>;
}

/** 転送してはいけない（このインスタンス自身が使う）パスの始まり。/s/ は署名で見分けるので許す */
/** 社内限定カードの画像の版。正方形と LINE 用の横長のどちらを差し替えても変わる */
const internalCardVersion = () => ['og-card-internal.jpg', 'og-card-internal-line.jpg']
  .reduce((hash, name) => hash.update(readFileSync(path.join(__dirname, '..', 'assets', name))), createHash('sha256'))
  .digest('hex').slice(0, 8);

const RESERVED_PREFIXES = ['/pages/', '/public/', '/og/', '/auth/', '/api/', '/icons/', '/me/', '/u/', '/review/', '/memo/', '/apps/', '/switch/'];

/** cdk.json の context.legacyRedirect を確かめる。不正なら synth を止める */
export function validateLegacyRedirect(value: unknown): LegacyRedirect | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = value as { origin?: unknown; prefixes?: unknown; paths?: unknown };
  const origin = String(raw.origin ?? '').replace(/\/+$/, '');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin)) throw new Error('legacyRedirect.origin は https://… のパスなしで書いてください');
  const prefixes = raw.prefixes === undefined ? [] : raw.prefixes;
  if (!Array.isArray(prefixes)) throw new Error('legacyRedirect.prefixes は配列で書いてください');
  for (const prefix of prefixes) {
    if (typeof prefix !== 'string' || !/^\/[a-z0-9-]+\/$/i.test(prefix)) throw new Error(`legacyRedirect.prefixes の ${String(prefix)} は /s/ の形で書いてください`);
    if (RESERVED_PREFIXES.includes(prefix)) throw new Error(`legacyRedirect.prefixes に ${prefix} は使えません（このインスタンス自身が使うパスです）`);
  }
  const paths: Record<string, string> = {};
  if (raw.paths !== undefined) {
    if (!raw.paths || typeof raw.paths !== 'object' || Array.isArray(raw.paths)) throw new Error('legacyRedirect.paths は { 旧パス: 転送先URL } で書いてください');
    for (const [from, to] of Object.entries(raw.paths as Record<string, unknown>)) {
      if (!/^\/[a-z0-9\/._-]+\/$/i.test(from)) throw new Error(`legacyRedirect.paths のキー ${from} は /public/old-slug/ の形で書いてください`);
      // 転送先は https の URL か、このインスタンス内のパス（関所は 10KB までなので、自分のドメインはパスで書くと短い）。
      // トップ（/）も可：旧 html-share の一覧 /app/ を新しい一覧へ送るため
      if (typeof to !== 'string' || !/^(https:\/\/[a-z0-9.-]+)?\/([a-z0-9\/._-]*\/)?$/i.test(to)) throw new Error(`legacyRedirect.paths.${from} は / で終わる https のURLか、/public/new/ の形のパスで書いてください`);
      paths[from] = to;
    }
  }
  if (prefixes.length === 0 && Object.keys(paths).length === 0) throw new Error('legacyRedirect には prefixes か paths が要ります');
  return { origin, prefixes: prefixes as string[], paths };
}

/**
 * 関所（functions/auth.js）の前に旧ドメインへの転送を挟む。入口の handler を gateHandler へ改名し、
 * functions/legacy-redirect.js（新しい handler）を後ろへ足す。scripts/load-auth-function.mjs と同じ組み立て。
 */
export function withLegacyRedirect(source: string, legacy: LegacyRedirect): string {
  const entry = 'async function handler(event)';
  if (source.split(entry).length !== 2) throw new Error('functions/auth.js の入口（async function handler(event)）が1つではありません');
  const wrapper = readFileSync(path.join(__dirname, '..', 'functions', 'legacy-redirect.js'), 'utf8')
    .replace('__LEGACY_REDIRECT__', JSON.stringify(legacy));
  return `${source.replace(entry, 'async function gateHandler(event)')}\n${wrapper}`;
}

/**
 * 閲覧面を分けたインスタンス用に、関所（functions/auth.js）から共有URL・公開ページの判定を取り除き、
 * 閲覧面への橋渡し（functions/view-bridge.js）を前に挟む。入口の handler は adminHandler へ改名する。
 * scripts/load-auth-function.mjs と同じ組み立て。
 */
export function withContentSplit(source: string, contentOrigin: string): string {
  const dropped = source.replace(/^\/\/ @split-drop-begin\n[\s\S]*?^\/\/ @split-drop-end\n/gm, '');
  if (/handleTimedShare|ogpStub|isCrawler/.test(dropped.replace(/^\s*\/\/.*$/gm, ''))) {
    throw new Error('functions/auth.js の @split-drop の範囲の外に、共有URLの判定が残っています');
  }
  const entry = 'async function handler(event)';
  if (dropped.split(entry).length !== 2) throw new Error('functions/auth.js の入口（async function handler(event)）が1つではありません');
  const bridge = readFileSync(path.join(__dirname, '..', 'functions', 'view-bridge.js'), 'utf8')
    .replace('__CONTENT_ORIGIN__', contentOrigin);
  return `${dropped.replace(entry, 'async function adminHandler(event)')}\n${bridge}`;
}

/**
 * CloudFront Function のコードを圧縮し、上限（10KB）と、圧縮で壊れやすい2点を確かめる。
 *
 * ⚠️ import を含んだまま minify しない。esbuild はモジュールとして扱い、外へ出していない
 *    トップレベルの名前を短く書き換えるので、入口の handler が消えて CloudFront が
 *    「function is invalid」の 503 を全リクエストへ返す。
 *    import 行を外した本体を script として圧縮し（トップレベルの名前が残る）、先頭へ戻す。
 */
function compressEdgeFunction(source: string, file: string): string {
  const importLines = source.match(/^import .+;$/gm) ?? [];
  const functionBody = source.replace(/^import .+;$/gm, '');
  // ⚠️ target は es2018。es2019 以降にすると catch (e) {} が catch {} へ縮み、CloudFront Functions
  //    （cloudfront-js-2.0）が SyntaxError で関所を実行できない（同日に本番で発生）。
  const functionCode = importLines.join('\n') + '\n' + transformSync(functionBody, {
    loader: 'js',
    minify: true,
    target: 'es2018',
    // 既定では日本語が \uXXXX（1字6バイト）へ逃がされ、上限の10KBを圧迫する。UTF-8 のまま出すと1字3バイト
    // （2026-11-18、リンク単位の例外を足して 10,357 バイトになり、これで約570バイト縮んだ）
    charset: 'utf8',
  }).code;
  if (!/function handler\(/.test(functionCode)) {
    throw new Error(`${file} の圧縮で入口の handler が消えました。CloudFront が関所を実行できなくなります`);
  }
  if (/catch\s*\{/.test(functionCode)) {
    throw new Error(`${file} の圧縮結果に catch {}（変数なし）が残っています。CloudFront Functions が読めません`);
  }
  const functionBytes = Buffer.byteLength(functionCode);
  if (functionBytes > 10 * 1024) {
    throw new Error(
      `${file} が CloudFront Function の上限を超えました（${functionBytes} / 10240 バイト）。`,
    );
  }
  return functionCode;
}

/** エンジン（このリポジトリ）の場所。functions/・assets/ と依存のロックファイルはここ基準 */
const ENGINE_ROOT = path.join(__dirname, '..');

/** 社内限定リンクを開くネットワークの文言（scripts/network-name.mjs と同じ組み立て） */
function networkName(label: string | undefined, wide: boolean): string {
  if (!label) return '社内ネットワーク';
  return `社内ネットワーク（${wide ? label.replaceAll('/', '／') : label}）`;
}

/** "203.0.113.0/24" → [開始, 終了] の 32bit 整数ペア */
function cidrToRange(cidr: string): [number, number] {
  const [ip, prefixRaw] = cidr.split('/');
  const prefix = Number(prefixRaw ?? 32);
  const octets = ip.split('.').map(Number);

  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
    throw new Error(`不正な CIDR です: ${cidr}`);
  }
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    throw new Error(`不正なプレフィックス長です: ${cidr}`);
  }

  const base = octets.reduce((acc, o) => acc * 256 + o, 0);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(base / size) * size;
  return [start, start + size - 1];
}

export class MyBriefsStack extends Stack {
  public constructor(scope: Construct, id: string, props: MyBriefsStackProps) {
    super(scope, id, props);
    const prefix = props.resourcePrefix ?? 'my-briefs';

    // ── 配信元（CloudFront からのみ読める非公開バケット） ──────────────
    //
    // autoDeleteObjects はあえて使わない。CDK が削除専用の custom resource Lambda を
    // 追加してしまうため。常時動くLambdaは本人認証用の1つだけに絞る。
    const siteBucket = new s3.Bucket(this, 'SiteBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ── アクセスログ（誰がいつ見たかを追えるように） ────────────────────
    // CloudFront の標準ログ配信は ACL を使うので OBJECT_WRITER が必要。
    const logBucket = new s3.Bucket(this, 'LogBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.OBJECT_WRITER,
      lifecycleRules: [{ expiration: Duration.days(props.accessLogRetentionDays ?? 90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ── スマホから送る画像の一時置き場（2026-11-15〜） ────────────────────
    // スマホが署名付き POST で直接置き、Mac が取り込んだらその場で消す。取り込み忘れは
    // 7日で自動的に消す。配信（CloudFront）からは読ませず、署名付き URL でだけ出し入れする。
    const uploadBucket = new s3.Bucket(this, 'UploadBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: false,
      // inbox/（依頼の画像）と memo/（一時置き場）は7日で消す。keep/ は一時置き場で「残す」を押した物で、
      // Mac が取り込むまで消さない（取り込んだら memo/ へ戻し、7日の規則に乗せる）
      lifecycleRules: [
        { id: 'inbox-7d', prefix: 'inbox/', expiration: Duration.days(7), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: 'memo-7d', prefix: 'memo/', expiration: Duration.days(7), abortIncompleteMultipartUploadAfter: Duration.days(1) },
        { id: 'abort-mpu', abortIncompleteMultipartUploadAfter: Duration.days(1) },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ── 非同期インボックス ────────────────────────────────────────────
    const reviewTable = new dynamodb.Table(this, 'ReviewTable', {
      tableName: `${prefix}-review-inbox`,
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ── 本人認証（Cognito managed login + パスキー） ─────────────────
    const appOrigin = `https://${props.customDomainName}`;
    // 閲覧面（ページだけを配る別ホスト）。書いたインスタンスだけ分ける
    const contentOrigin = props.contentDomainName ? `https://${props.contentDomainName}` : undefined;
    if (props.contentDomainName && props.contentDomainName === props.customDomainName) {
      throw new Error('contentDomainName は customDomainName と別のドメインにしてください（同じホストでは分離になりません）');
    }
    const callbackUrl = `${appOrigin}/auth/callback`;
    const cognitoOrigin = `https://${props.cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`;
    // スマホのインボックス画面（appOrigin）から一時置き場へ直接 POST する
    uploadBucket.addCorsRule({
      // 別入口（生ドメインなど）から開いた画面もアップロードできるよう、本人の入口すべてを許す
      allowedOrigins: [appOrigin, ...(props.altOrigins ?? [])],
      // GET は Mac の画面で一時置き場の画像をクリップボードへ写すとき（canvas で PNG に描き直すので CORS が要る）
      allowedMethods: [s3.HttpMethods.POST, s3.HttpMethods.GET],
      allowedHeaders: ['*'],
      maxAge: 3600,
    });

    const userPool = new cognito.UserPool(this, 'OwnerUserPool', {
      userPoolName: `${prefix}-owner`,
      selfSignUpEnabled: false,
      signInAliases: { email: true },
      signInCaseSensitive: false,
      autoVerify: { email: true },
      standardAttributes: {
        email: { required: true, mutable: false },
      },
      accountRecovery: cognito.AccountRecovery.NONE,
      mfa: cognito.Mfa.OFF,
      featurePlan: cognito.FeaturePlan.ESSENTIALS,
      signInPolicy: {
        // Cognito はパスキー利用時に PASSWORD も有効であることを要求する。
        // 本人ユーザー自体はパスワードなしで作成し、実利用はパスキーと
        // 初回登録・緊急時のメールOTPだけにする。
        allowedFirstAuthFactors: { password: true, emailOtp: true, passkey: true },
      },
      deletionProtection: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // 本人ユーザー。自己登録は閉じているので、無いとログインできない。仕事用は手で作ったので作らない
    if (props.createOwnerUser) {
      new cognito.CfnUserPoolUser(this, 'OwnerUser', {
        userPoolId: userPool.userPoolId,
        username: props.ownerEmail,
        messageAction: 'SUPPRESS',
        userAttributes: [
          { name: 'email', value: props.ownerEmail },
          { name: 'email_verified', value: 'true' },
        ],
      });
    }

    const userPoolClient = userPool.addClient('OwnerAppClient', {
      userPoolClientName: `${prefix}-owner-web`,
      generateSecret: false,
      authFlows: { user: true },
      oAuth: {
        flows: { authorizationCodeGrant: true },
        callbackUrls: [callbackUrl, `${appOrigin}/`,
          ...(props.altOrigins ?? []).flatMap((o) => [`${o}/auth/callback`, `${o}/`])],
        logoutUrls: [`${appOrigin}/`, ...(props.altOrigins ?? []).map((o) => `${o}/`)],
        defaultRedirectUri: callbackUrl,
        // COGNITO_ADMIN は、ログイン直後にパスキーの有無を数える ListWebAuthnCredentials 用
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.COGNITO_ADMIN],
      },
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      authSessionValidity: Duration.minutes(10),
      accessTokenValidity: Duration.minutes(10),
      idTokenValidity: Duration.minutes(10),
      refreshTokenValidity: Duration.days(1),
    });

    const userPoolDomain = userPool.addDomain('ManagedLoginDomain', {
      cognitoDomain: { domainPrefix: props.cognitoDomainPrefix },
      managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
    });

    // Cognito はユーザープール作成と同時に、まだ存在しない prefix domain を
    // WebAuthn の RP ID に指定できない。ドメイン作成後に設定APIを呼ぶ。
    const passkeyConfigLogGroup = new logs.LogGroup(this, 'PasskeyConfigLogGroup', {
      logGroupName: `/aws/lambda/${prefix}-passkey-config`,
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const passkeyConfig = new customResources.AwsCustomResource(this, 'PasskeyConfiguration', {
      onCreate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'setUserPoolMfaConfig',
        parameters: {
          UserPoolId: userPool.userPoolId,
          WebAuthnConfiguration: {
            RelyingPartyId: `${props.cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`,
            UserVerification: 'required',
            FactorConfiguration: 'SINGLE_FACTOR',
          },
        },
        physicalResourceId: customResources.PhysicalResourceId.of(`${prefix}-passkey-config`),
      },
      onUpdate: {
        service: 'CognitoIdentityServiceProvider',
        action: 'setUserPoolMfaConfig',
        parameters: {
          UserPoolId: userPool.userPoolId,
          WebAuthnConfiguration: {
            RelyingPartyId: `${props.cognitoDomainPrefix}.auth.${this.region}.amazoncognito.com`,
            UserVerification: 'required',
            FactorConfiguration: 'SINGLE_FACTOR',
          },
        },
      },
      policy: customResources.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['cognito-idp:SetUserPoolMfaConfig'],
          resources: [userPool.userPoolArn],
        }),
      ]),
      installLatestAwsSdk: false,
      logGroup: passkeyConfigLogGroup,
      memorySize: 256,
      timeout: Duration.seconds(30),
    });
    passkeyConfig.node.addDependency(userPoolDomain);

    const branding = new cognito.CfnManagedLoginBranding(this, 'ManagedLoginBranding', {
      userPoolId: userPool.userPoolId,
      clientId: userPoolClient.userPoolClientId,
      useCognitoProvidedValues: true,
    });
    branding.addResourceDependency(userPoolDomain.node.defaultChild as cognito.CfnUserPoolDomain);

    const sessionSigningParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
      this,
      'SessionSigningParameter',
      { parameterName: props.sessionSigningParameterName },
    );

    // 本人のログインの鍵。分けたインスタンスは別のパラメータから読む
    const sessionKey = props.sessionKey ?? props.shareSigningKey;
    const sessionParameterName = props.ownerSessionParameterName ?? props.sessionSigningParameterName;
    const sessionParameter = props.ownerSessionParameterName
      ? ssm.StringParameter.fromSecureStringParameterAttributes(this, 'OwnerSessionParameter', { parameterName: props.ownerSessionParameterName })
      : sessionSigningParameter;
    // 動いている Lambda は読んだ鍵を覚えているので、どちらかの鍵が変わったら入れ替える（値はハッシュの先頭8桁）
    const signingKeyVersion = createHash('sha256')
      .update(props.ownerSessionParameterName ? `${props.shareSigningKey}:${sessionKey}` : props.shareSigningKey).digest('hex').slice(0, 8);

    const authLogGroup = new logs.LogGroup(this, 'AuthLogGroup', {
      logGroupName: `/aws/lambda/${prefix}-auth`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const ownerAuth = new lambdaNodejs.NodejsFunction(this, 'OwnerAuth', {
      functionName: `${prefix}-auth`,
      entry: path.join(__dirname, '..', 'functions', 'auth-handler.mjs'),
      // cdk はインスタンスのフォルダを cwd にして動くので、依存の解決元（エンジン）を明示する
      projectRoot: ENGINE_ROOT,
      depsLockFilePath: path.join(ENGINE_ROOT, 'package-lock.json'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: Duration.seconds(15),
      reservedConcurrentExecutions: 2,
      tracing: lambda.Tracing.ACTIVE,
      loggingFormat: lambda.LoggingFormat.JSON,
      logGroup: authLogGroup,
      environment: {
        APP_ORIGIN: appOrigin,
        CALLBACK_URL: callbackUrl,
        COGNITO_CLIENT_ID: userPoolClient.userPoolClientId,
        COGNITO_ORIGIN: cognitoOrigin,
        OWNER_EMAIL: props.ownerEmail,
        ...(props.personalEmail ? { PERSONAL_EMAIL: props.personalEmail } : {}),
        SESSION_SIGNING_PARAMETER_NAME: sessionParameterName,
        ...(props.ownerSessionParameterName ? { SHARE_SIGNING_PARAMETER_NAME: props.sessionSigningParameterName } : {}),
        USER_POOL_ID: userPool.userPoolId,
        REVIEW_TABLE_NAME: reviewTable.tableName,
        // 期限切れの共有URLの画面で、ページの題名を本文の <title> から読む（再閲覧リクエスト）
        SITE_BUCKET_NAME: siteBucket.bucketName,
        ALT_ORIGINS: JSON.stringify(props.altOrigins ?? []),
        AUTH_TEXT: JSON.stringify(props.authText ?? {}),
        // 署名鍵を替えたら Lambda を入れ替える（動いている Lambda は SSM から読んだ鍵を覚えているので、
        // 設定が変わらないと古い鍵のまま検証し続ける）。入れているのは鍵そのものではなく、ハッシュの先頭8桁
        SIGNING_KEY_VERSION: signingKeyVersion,
        // 替える前の鍵で署名した共有URLの「もう一度見たい」を受け付けるため（署名鍵を替えたインスタンスだけ）
        ...(props.legacyShareKey ? { LEGACY_SHARE_KEY: props.legacyShareKey } : {}),
      },
      bundling: {
        bundleAwsSDK: true,
        minify: true,
        sourceMap: false,
        target: 'node22',
        // 名簿（guests）は環境変数に入り切らないので、コードへ埋め込む
        define: { BUNDLED_GUESTS_JSON: JSON.stringify(JSON.stringify(props.guests ?? {})) },
      },
    });
    ownerAuth.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: props.ownerSessionParameterName
        ? [sessionParameter.parameterArn, sessionSigningParameter.parameterArn] : [sessionParameter.parameterArn],
    }));
    // 名簿（guests の members）と一致した人だけ、入口でパスワードなしのユーザーを作る。ログイン直後に本人のトークンで消す
    if (Object.values(props.guests ?? {}).some((g) => typeof g === 'object')) {
      ownerAuth.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:ListUsers', 'cognito-idp:AdminDeleteUser'],
        resources: [userPool.userPoolArn],
      }));
    }
    // 名簿に無い人の閲覧申請と、期限切れの共有URLからの再閲覧リクエストを、インボックスのカードとして積む。
    // GetItem は同じURLへの再閲覧リクエストを1枚にまとめるため（一覧の読み出しはさせない）
    ownerAuth.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:PutItem', 'dynamodb:GetItem'],
      resources: [reviewTable.tableArn],
    }));
    // 期限切れの画面に出す題名を読む。ページの本文だけで、一覧や台帳は読ませない
    ownerAuth.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [siteBucket.arnForObjects('pages/*'), siteBucket.arnForObjects('me/pages/*')],
    }));

    const reviewLogGroup = new logs.LogGroup(this, 'ReviewLogGroup', {
      logGroupName: `/aws/lambda/${prefix}-review`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const reviewApi = new lambdaNodejs.NodejsFunction(this, 'ReviewApi', {
      functionName: `${prefix}-review`,
      entry: path.join(__dirname, '..', 'functions', 'review-handler.mjs'),
      // cdk はインスタンスのフォルダを cwd にして動くので、依存の解決元（エンジン）を明示する
      projectRoot: ENGINE_ROOT,
      depsLockFilePath: path.join(ENGINE_ROOT, 'package-lock.json'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: props.nextShell ? 1024 : 256, // メモリに応じて CPU も増え、起動直後の鍵の読み込みが速くなる
      timeout: Duration.seconds(15),
      reservedConcurrentExecutions: 2,
      tracing: lambda.Tracing.ACTIVE,
      loggingFormat: lambda.LoggingFormat.JSON,
      logGroup: reviewLogGroup,
      environment: {
        APP_ORIGIN: appOrigin,
        ALT_ORIGINS: JSON.stringify(props.altOrigins ?? []),
        // 署名鍵を替えたら Lambda を入れ替える（動いている Lambda は SSM から読んだ鍵を覚えているので、
        // 設定が変わらないと古い鍵のまま検証し続ける）。入れているのは鍵そのものではなく、ハッシュの先頭8桁
        SIGNING_KEY_VERSION: signingKeyVersion,
        // 閲覧面のページの上のバーが、表示設定（スター・既読）だけを別オリジンから保存できるようにする
        ...(contentOrigin ? { CONTENT_ORIGIN: contentOrigin } : {}),
        REVIEW_TABLE_NAME: reviewTable.tableName,
        SESSION_SIGNING_PARAMETER_NAME: sessionParameterName,
        UPLOAD_BUCKET_NAME: uploadBucket.bucketName,
        ...(props.appsDashboard ? { APPS_DASHBOARD: '1' } : {}),
      },
      bundling: {
        bundleAwsSDK: true,
        minify: true,
        sourceMap: false,
        target: 'node22',
      },
    });
    reviewApi.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'dynamodb:DeleteItem',
        'dynamodb:GetItem',
        'dynamodb:PutItem',
        'dynamodb:Query',
        'dynamodb:UpdateItem',
        'dynamodb:TransactWriteItems',
      ],
      resources: [reviewTable.tableArn],
    }));
    // 署名付き URL はこの Lambda の権限で署名されるので、置く・読む・消すの3つを持たせる
    reviewApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
      resources: ['inbox/*', 'memo/*', 'keep/*'].map((prefix) => uploadBucket.arnForObjects(prefix)),
    }));
    reviewApi.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [sessionParameter.parameterArn],
    }));

    const authUrl = ownerAuth.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.BUFFERED,
    });
    const authOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(authUrl);
    const reviewUrl = reviewApi.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.BUFFERED,
    });
    const reviewOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(reviewUrl);

    // ── エッジ認証 ─────────────────────────────────────────────────
    const ranges = props.allowedCidrs.map(cidrToRange);
    const authTemplate = readFileSync(
      path.join(__dirname, '..', 'functions', 'auth.js'),
      'utf8',
    )
      .replaceAll('__SHARE_KEY__', props.shareSigningKey)
      .replaceAll('__SESSION_KEY__', sessionKey)
      .replaceAll('__OLD_SHARE_KEY__', props.legacyShareKey ?? '')
      .replaceAll('__OLD_SHARE_UNTIL__', String(props.legacyShareKeyUntil ?? 0))
      .replaceAll('__RANGES__', JSON.stringify(ranges))
      .replaceAll('__OPEN_INTERNAL_SHARES__', JSON.stringify(props.openInternalShares ?? []))
      .replaceAll('__GUESTS__', JSON.stringify(Object.keys(props.guests ?? {})))
      .replaceAll('__ALT_HOSTS__', JSON.stringify((props.altOrigins ?? []).map((o) => new URL(o).host)))
      .replaceAll('__SHARE_ORIGIN__', (props.shareOrigin ?? appOrigin).replace(/\/$/, ''))
      .replaceAll('__NETWORK_NAME_WIDE__', networkName(props.networkLabel, true))
      .replaceAll('__NETWORK_NAME__', networkName(props.networkLabel, false))
      .replaceAll('__ACCOUNT_EMAILS__', JSON.stringify({
        work: props.ownerEmail,
        ...(props.personalEmail ? { me: props.personalEmail } : {}),
      }))
      // 社内限定カードの画像にも、公開ページと同じく中身から作った8桁を付ける。
      // SNSは画像をURL文字列で覚えるので、固定URLのまま中身を差し替えると
      // Slack が古い画像を出し続ける（2026-09-25、1行化した画像が2行のまま出た）。
      .replaceAll(
        '__OG_INTERNAL_VER__',
        internalCardVersion(),
      );

    // 旧ドメインへの転送は、設定したインスタンスだけ関所の前に挟む（無ければコードは変わらない）
    // 閲覧面を分けたインスタンスは、共有URL・公開ページの判定を閲覧面の関所へ移し、ここには橋渡しを足す。
    // 旧ドメインへの転送はその外側に挟む（前の持ち主のURLを先に見てから、自分のURLを閲覧面へ送る）
    const splitTemplate = contentOrigin ? withContentSplit(authTemplate, contentOrigin) : authTemplate;
    const authSource = props.legacyRedirect ? withLegacyRedirect(splitTemplate, props.legacyRedirect) : splitTemplate;

    // 置換漏れがあっても synth / deploy は成功してしまい、
    // 「常に 403」という分かりにくい形でしか表面化しないのでここで落とす。
    if (
      authSource.includes('__SHARE_KEY__') ||
      authSource.includes('__SESSION_KEY__') ||
      authSource.includes('__OLD_SHARE_') ||
      authSource.includes('__RANGES__') ||
      authSource.includes('__OPEN_INTERNAL_SHARES__') ||
      authSource.includes('__ACCOUNT_EMAILS__') ||
      authSource.includes('__OG_INTERNAL_VER__') ||
      authSource.includes('__SHARE_ORIGIN__') ||
      authSource.includes('__CONTENT_ORIGIN__') ||
      authSource.includes('__NETWORK_NAME')
    ) {
      throw new Error('functions/auth.js のプレースホルダを置換できませんでした');
    }

    // CloudFront Function のコードは 10KB まで。auth.js は判断の理由を長いコメントで
    // 持っているため、そのままでは超える（2026-09-19、社内限定リンクのプレビューを
    // 足した時点で 10,330 バイトになり、CIDR を入れる前から上限割れした）。
    // ソースのコメントは運用の知見なので削らず、デプロイするコードだけ minify する。
    // 文字列の中に "//" を含む URL があるので、正規表現でコメントを剥がしてはいけない。
    // 鍵を分けていないインスタンスは、同じ値を2回持たず共有URLの鍵の変数を使う（関数の大きさの上限に近いため）
    const keyedSource = props.ownerSessionParameterName ? authSource
      : authSource.replace(/^var SESSION_KEY = .*\n/m, '').replaceAll('SESSION_KEY', 'SHARE_KEY');
    const functionCode = compressEdgeFunction(keyedSource, 'functions/auth.js');

    // ページの持ち主の対応表。キーは slug、値 'me' が個人アドレスの一覧のページ。
    // URL は仕事も個人も同じ /pages/<slug>/ で、関所がこの表を引いて通す相手を決める。
    // 中身は publish（scripts/sync-owners.mjs）が書く。CDK はいれものだけを作る
    const pageOwners = new cloudfront.KeyValueStore(this, 'PageOwners', {
      keyValueStoreName: `${prefix}-page-owners`,
      comment: 'my-briefs: slug -> me for pages shown to the personal account',
    });

    const authFunction = new cloudfront.Function(this, 'AuthFunction', {
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: pageOwners,
      code: cloudfront.FunctionCode.fromInline(functionCode),
      comment: 'my-briefs: owner auth + expiring signed links + internal-IP allowlist',
    });

    // ── レスポンスヘッダー（検索除外・キャッシュ抑止・基本のセキュリティ） ──
    // 画面とページは「保存してよいが、使う前に毎回変わっていないか聞く」。変わっていなければ中身を送らずに済み（304）、
    // ブラウザの「戻る」で読み直さずに前の画面へ戻れる。CloudFront には残さない（TTL 0）
    const pageCacheControl = props.nextShell ? 'private, no-cache' : 'no-store, max-age=0';
    // 管理面の画面が通信・読み込みできる先。画面のスクリプトは HTML に直接書いてあるので 'unsafe-inline' は残るが、
    // 読んだ内容を知らない相手へ送る経路と、知らない先のスクリプトの読み込みは止まる
    const uploadOrigins = [`https://${uploadBucket.bucketRegionalDomainName}`, `https://${uploadBucket.bucketDomainName}`].join(' ');
    const adminCsp = [
      "default-src 'none'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' data: blob: ${uploadOrigins}`,
      "font-src 'self' data:",
      "media-src 'self' data: blob:",
      `connect-src 'self' ${uploadOrigins}${contentOrigin ? ` ${contentOrigin}` : ''}`,
      `frame-src 'self'${contentOrigin ? ` ${contentOrigin}` : ''}`,
      "worker-src 'self'",
      "manifest-src 'self'",
      "form-action 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'self'",
    ].join('; ');
    const adminHeaders = (id: string, cacheControl: string) => new cloudfront.ResponseHeadersPolicy(
      this,
      id,
      {
        comment: 'my-briefs: noindex + no-store + security headers',
        securityHeadersBehavior: {
          // ページを別のホストへ分けたインスタンスだけ（分けていないと、同じ制限がページにもかかる）
          ...(props.nextShell && contentOrigin
            ? { contentSecurityPolicy: { contentSecurityPolicy: adminCsp, override: true } } : {}),
          contentTypeOptions: { override: true },
          frameOptions: {
            // シェルが同一オリジンの iframe で各ページを表示するため SAMEORIGIN
            frameOption: cloudfront.HeadersFrameOption.SAMEORIGIN,
            override: true,
          },
          referrerPolicy: {
            // トークン付き URL が外部サイトへ漏れないように
            referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
            override: true,
          },
          strictTransportSecurity: {
            accessControlMaxAge: Duration.days(365),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
          xssProtection: { protection: true, modeBlock: true, override: true },
        },
        customHeadersBehavior: {
          customHeaders: [
            {
              header: 'X-Robots-Tag',
              // nosnippet / noimageindex は外してある（2026-09-20）。
              // 検索エンジンには noindex が効いているので重複でしかない一方、
              // リンクプレビューのクローラーがこれを読むと「説明文を出すな」「画像を出すな」と
              // 受け取り、Slack / Teams / X のカードが縮む側にしか働かない。
              value: 'noindex, nofollow, noarchive',
              override: true,
            },
            { header: 'Cache-Control', value: cacheControl, override: true },
          ],
        },
      },
    );
    const responseHeadersPolicy = adminHeaders('ResponseHeadersPolicy', pageCacheControl);
    // ログインと API の応答は、今までどおりどこにも残さない
    const privateHeadersPolicy = props.nextShell ? adminHeaders('PrivateResponseHeadersPolicy', 'no-store, max-age=0') : responseHeadersPolicy;

    // ── プレビュー画像（/og/*）だけ別扱い ──
    //
    // ① no-store を外す。クローラーは画像をURL単位で覚えるので、毎回取り直させる意味がない。
    //    immutable は付けない——付けると「中身は永久に変わらない」の宣言になり、撮り直しても
    //    再取得の動機を与えられなくなる（kb-ogp-update）。差し替えは og:image の ?v= が担う。
    // ② X-Robots-Tag から noimageindex を外す（上と同じ理由。画像そのものなので効き方が直接的）。
    const ogResponseHeadersPolicy = new cloudfront.ResponseHeadersPolicy(
      this,
      'OgResponseHeadersPolicy',
      {
        comment: 'my-briefs: link preview images (crawler-friendly)',
        securityHeadersBehavior: {
          contentTypeOptions: { override: true },
          strictTransportSecurity: {
            accessControlMaxAge: Duration.days(365),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            { header: 'X-Robots-Tag', value: 'noindex, nofollow', override: true },
            { header: 'Cache-Control', value: 'public, max-age=3600', override: true },
          ],
        },
      },
    );

    // S3 オリジンは1つだけ作って、既定ビヘイビアと /og/* で共有する。
    // 同じ設定でも2回書くと CDK が別オリジンとして起こし、既存オリジンの通し番号まで
    // ずれて CloudFront が作り直しになる（2026-09-20、cdk diff で気づいた）。
    const siteOrigin = origins.S3BucketOrigin.withOriginAccessControl(siteBucket);

    const aliasNames = props.distributionDomainNames
      ?? (props.customDomainName.endsWith('.cloudfront.net') ? [] : [props.customDomainName]);
    if (aliasNames.length && !props.certificateArn) {
      throw new Error('certificateArn is required when the distribution has alias domain names');
    }
    // 既定の CachingDisabled は圧縮も止める（gzip・brotli の受け入れが false）。compress: true と書いても
    // 圧縮されず、900KB の一覧が毎回そのまま流れていた。
    // 既定のTTLを0にしておけば、Cache-Control の無いオブジェクト（JSON・画像）も no-store の HTML もエッジに残らない。
    // 最大TTLを1秒にしているのは、TTLがすべて0だと圧縮の設定を受け付けないため。
    // 認証は viewer-request の関所がキャッシュより手前で毎回確かめるので、エッジに残っても素通りはしない。
    const siteCachePolicy = new cloudfront.CachePolicy(this, 'SiteCachePolicy', {
      comment: 'No caching (TTL 0) but gzip/brotli compression enabled',
      defaultTtl: Duration.seconds(0),
      minTtl: Duration.seconds(0),
      maxTtl: Duration.seconds(1),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.none(),
    });
    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'my-briefs: personal HTML deliverable dashboard',
      ...(props.webAclArn ? { webAclId: props.webAclArn } : {}),
      defaultRootObject: 'index.html',
      // 生ドメイン（*.cloudfront.net）を本人の入口にしたときは別名も証明書も付けない
      ...(aliasNames.length ? {
        domainNames: aliasNames,
        certificate: acm.Certificate.fromCertificateArn(
          this,
          'ViewerCertificate',
          props.certificateArn!,
        ),
      } : {}),
      defaultBehavior: {
        origin: siteOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
        // 常に最新を出しつつ圧縮する。publish が s3 sync だけで完結し、invalidate が要らない
        cachePolicy: siteCachePolicy,
        compress: true,
        responseHeadersPolicy,
        functionAssociations: [
          {
            function: authFunction,
            eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
          },
        ],
      },
      additionalBehaviors: {
        // リンクプレビュー画像。CloudFront は元の URI でビヘイビアを選ぶので、
        // /s/p/... のページ本体（既定ビヘイビア）とは独立して扱える。
        'og/*': {
          origin: siteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          compress: false, // JPEG を再圧縮しない
          responseHeadersPolicy: ogResponseHeadersPolicy,
          functionAssociations: [
            {
              function: authFunction,
              eventType: cloudfront.FunctionEventType.VIEWER_REQUEST,
            },
          ],
        },
        'auth/*': {
          origin: authOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,  // POST は名簿の入口（/auth/member）だけ
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          compress: true,
          responseHeadersPolicy: privateHeadersPolicy,
        },
        'api/*': {
          origin: reviewOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          compress: true,
          responseHeadersPolicy: privateHeadersPolicy,
        },
      },
      // 日本から見るので PriceClass 200（100 には日本のエッジが含まれない）
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      httpVersion: cloudfront.HttpVersion.HTTP2, // HTTP/3 は出さない。VPN越しでは画面の移動が長く終わらないことがあるため
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      enableLogging: true,
      logBucket,
      logFilePrefix: 'cf/',
    });

    // ── 閲覧面（ページだけを配る配信。contentDomainName を書いたインスタンスだけ） ──
    //
    // AI が作ったページを、一覧・API・ログインの Cookie と別のホストへ置く。ページは外から来た文章を
    // もとに作ることがあり、紛れ込んだスクリプトが本人としてインボックスや API を使える状態を避けるため。
    // やるのはホストを分けることだけ。ページは枠にも入れず sandbox にも入れないので、今までどおり動く。
    if (contentOrigin && props.contentDomainName) {
      if (props.contentDomainName.endsWith('.cloudfront.net')) {
        throw new Error('contentDomainName には独自ドメインを書いてください（CloudFront の既定ドメインは作る前に決められません）');
      }
      if (!props.certificateArn) {
        throw new Error('contentDomainName を使うには certificateArn（閲覧面のドメインを含む証明書）が要ります');
      }
      const contentTemplate = readFileSync(path.join(__dirname, '..', 'functions', 'content.js'), 'utf8')
        .replaceAll('__SHARE_KEY__', props.shareSigningKey)
        .replaceAll('__SIGNED_VIEW__', props.signedViews ? 'true' : 'false')
      .replaceAll('__OLD_SHARE_KEY__', props.legacyShareKey ?? '')
      .replaceAll('__OLD_SHARE_UNTIL__', String(props.legacyShareKeyUntil ?? 0))
        .replaceAll('__RANGES__', JSON.stringify([...ranges, ...(props.contentExtraCidrs ?? []).map(cidrToRange)]))
        .replaceAll('__OPEN_INTERNAL_SHARES__', JSON.stringify(props.openInternalShares ?? []))
        .replaceAll('__ADMIN_ORIGIN__', appOrigin)
        .replaceAll('__SHARE_ORIGIN__', (props.shareOrigin ?? contentOrigin).replace(/\/$/, ''))
        .replaceAll('__NETWORK_NAME_WIDE__', networkName(props.networkLabel, true))
        .replaceAll('__NETWORK_NAME__', networkName(props.networkLabel, false))
        .replaceAll(
          '__OG_INTERNAL_VER__',
          internalCardVersion(),
        );
      if (props.ownerSessionParameterName && !props.signedViews) {
        throw new Error('ownerSessionParameterName は signedViews と一緒に使ってください（閲覧面の関数は共有URLの鍵しか持ちません）');
      }
      if (/__[A-Z][A-Z_]+__/.test(contentTemplate)) {
        throw new Error('functions/content.js のプレースホルダを置換できませんでした');
      }
      const contentFunction = new cloudfront.Function(this, 'ContentFunction', {
        runtime: cloudfront.FunctionRuntime.JS_2_0,
        keyValueStore: pageOwners,
        code: cloudfront.FunctionCode.fromInline(compressEdgeFunction(contentTemplate, 'functions/content.js')),
        comment: 'my-briefs content: owner view cookie + expiring signed links',
      });

      // ページを枠に入れてよいのは管理面の入口だけ。共有URLは相手が直接開くので、枠の外では制限しない
      const frameAncestors = [appOrigin, ...(props.altOrigins ?? [])].join(' ');
      // 通信先は閲覧面自身と管理面だけにする（connect-src）。ページのスクリプトが読んだ内容を、
      // 外のサーバーへ送る経路（fetch・WebSocket）を止める。img-src に https: を入れないのも同じ理由
      // （画像のURLに内容を載せて外へ送れる）。管理面を入れているのは、ページの上のバーが
      // スターの保存と共有URLの発行を管理面へ頼むため（管理面は、頼める操作をこの2つに絞って応える）
      const contentCsp = [
        "default-src 'none'",
        `script-src 'unsafe-inline' ${contentOrigin}`,
        `style-src 'unsafe-inline' ${contentOrigin}`,
        `img-src data: blob: ${contentOrigin}`,
        `font-src data: ${contentOrigin}`,
        `media-src data: blob: ${contentOrigin}`,
        `connect-src ${contentOrigin} ${appOrigin}`,
        `worker-src ${contentOrigin}/sw.js`, // 正規の SW だけ。ページに同梱した .js を SW として登録させない
        `manifest-src ${contentOrigin}`,
        "frame-src 'none'",
        "form-action 'none'",
        "base-uri 'none'",
        `frame-ancestors ${frameAncestors}`,
      ].join('; ');
      const contentHeaders = (id: string, cacheControl: string) => new cloudfront.ResponseHeadersPolicy(this, id, {
        comment: 'my-briefs content: pages on a separate host (noindex + no-store + CSP)',
        securityHeadersBehavior: {
          contentSecurityPolicy: { contentSecurityPolicy: contentCsp, override: true },
          contentTypeOptions: { override: true },
          referrerPolicy: {
            referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER,
            override: true,
          },
          strictTransportSecurity: {
            accessControlMaxAge: Duration.days(365),
            includeSubdomains: true,
            preload: true,
            override: true,
          },
        },
        customHeadersBehavior: {
          customHeaders: [
            { header: 'X-Robots-Tag', value: 'noindex, nofollow, noarchive', override: true },
            { header: 'Cache-Control', value: cacheControl, override: true },
          ],
        },
      });
      const contentResponseHeadersPolicy = contentHeaders('ContentResponseHeadersPolicy', pageCacheControl);

      // オリジンは管理面と分けて作る（同じものを2つの配信へ渡すと、既存の配信のオリジンの通し番号がずれる）
      const contentSiteOrigin = origins.S3BucketOrigin.withOriginAccessControl(siteBucket);
      const contentFunctionAssociations = [
        { function: contentFunction, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST },
      ];
      // ── 署名付き Cookie（signedViews を書いたインスタンスだけ） ──
      // 本人のページを配る既定の振る舞いに trustedKeyGroups を付け、Cookie の検証を CloudFront に任せる。
      // Cookie を持たない人が開くもの（共有URL・公開ページ・社内限定・プレビュー画像・アイコン・共通スクリプト）は、
      // 鍵の要らない振る舞いへ分けて、今までどおり関数で判定する。配ったURLの形は変わらない
      const signedViewBehaviors: Record<string, cloudfront.BehaviorOptions> = {};
      let signedViewKeyGroups: cloudfront.IKeyGroup[] | undefined;
      let signedViewErrorResponses: cloudfront.ErrorResponse[] | undefined;
      let viewHandoff: lambda.IFunction | undefined;
      if (props.signedViews) {
        if (props.personalEmail) {
          throw new Error('signedViews はアカウントが1つのインスタンス（personalEmail なし）だけで使えます（1つの Cookie で閲覧面のすべてのページが開くため）');
        }
        const viewKey = new cloudfront.PublicKey(this, 'ViewSigningPublicKey', {
          encodedKey: props.signedViews.publicKeyPem,
          comment: 'my-briefs content: signed cookie for owner view',
        });
        const viewKeyGroup = new cloudfront.KeyGroup(this, 'ViewSigningKeyGroup', {
          items: [viewKey],
          comment: 'my-briefs content: owner view',
        });
        signedViewKeyGroups = [viewKeyGroup];
        const viewPrivateKeyParameter = ssm.StringParameter.fromSecureStringParameterAttributes(
          this,
          'ViewSigningPrivateKeyParameter',
          { parameterName: props.signedViews.privateKeyParameterName },
        );
        const handoffLogGroup = new logs.LogGroup(this, 'ViewHandoffLogGroup', {
          logGroupName: `/aws/lambda/${prefix}-view-handoff`,
          retention: logs.RetentionDays.ONE_MONTH,
          removalPolicy: RemovalPolicy.DESTROY,
        });
        const handoffFn = new lambdaNodejs.NodejsFunction(this, 'ViewHandoff', {
          functionName: `${prefix}-view-handoff`,
          entry: path.join(__dirname, '..', 'functions', 'view-handoff.mjs'),
          projectRoot: ENGINE_ROOT,
          depsLockFilePath: path.join(ENGINE_ROOT, 'package-lock.json'),
          handler: 'handler',
          runtime: lambda.Runtime.NODEJS_22_X,
          architecture: lambda.Architecture.ARM_64,
          memorySize: props.nextShell ? 1024 : 256, // メモリに応じて CPU も増え、起動直後の鍵の読み込みが速くなる
          timeout: Duration.seconds(10),
          loggingFormat: lambda.LoggingFormat.JSON,
          logGroup: handoffLogGroup,
          environment: {
            ADMIN_ORIGIN: appOrigin,
            CONTENT_ORIGIN: contentOrigin,
            SESSION_SIGNING_PARAMETER_NAME: sessionParameterName,
            VIEW_SIGNING_PARAMETER_NAME: props.signedViews.privateKeyParameterName,
            VIEW_KEY_PAIR_ID: viewKey.publicKeyId,
            // 署名鍵を替えたら Lambda を入れ替える（読んだ鍵を覚えているため。入れるのはハッシュの先頭8桁）
            SIGNING_KEY_VERSION: signingKeyVersion,
          },
          bundling: { bundleAwsSDK: true, minify: true, sourceMap: false, target: 'node22' },
        });
        handoffFn.addToRolePolicy(new iam.PolicyStatement({
          actions: ['ssm:GetParameter'],
          resources: [sessionParameter.parameterArn, viewPrivateKeyParameter.parameterArn],
        }));
        viewHandoff = handoffFn;
        const handoffOrigin = origins.FunctionUrlOrigin.withOriginAccessControl(
          handoffFn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM }),
        );
        signedViewBehaviors['_in/*'] = {
          origin: handoffOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: props.nextShell
            ? contentHeaders('HandoffResponseHeadersPolicy', 'no-store, max-age=0') : contentResponseHeadersPolicy,
        };
        const open: cloudfront.BehaviorOptions = {
          origin: contentSiteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: siteCachePolicy,
          compress: true,
          responseHeadersPolicy: contentResponseHeadersPolicy,
          functionAssociations: contentFunctionAssociations,
        };
        for (const pattern of [
          's/*', 'public/*', 'shared/*', 'icons/*', 'favicon.ico', 'apple-touch-icon*', 'robots.txt',
          'mobile-status.js', 'mobile-tables.js', 'mobile-calendar.js', 'pull-to-refresh.js',
          'page-list.js', 'mobile-page-shell.js', 'sw.js', 'offline.html', 'brief.css',
        ]) signedViewBehaviors[pattern] = open;
        // Cookie が無い・切れたときの 403 を、管理面へ送り直す画面にする（ログインが生きていれば見えない往復で戻る）
        signedViewErrorResponses = [{
          httpStatus: 403,
          responseHttpStatus: 403,
          responsePagePath: '/_in/relogin',
          ttl: Duration.seconds(0),
        }];
      }

      const contentDistribution = new cloudfront.Distribution(this, 'ContentDistribution', {
        comment: 'my-briefs content: pages on a separate host',
        ...(props.webAclArn ? { webAclId: props.webAclArn } : {}),
        domainNames: [props.contentDomainName],
        certificate: acm.Certificate.fromCertificateArn(this, 'ContentViewerCertificate', props.certificateArn),
        defaultBehavior: {
          origin: contentSiteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: siteCachePolicy,
          compress: true,
          responseHeadersPolicy: contentResponseHeadersPolicy,
          functionAssociations: contentFunctionAssociations,
          ...(signedViewKeyGroups ? { trustedKeyGroups: signedViewKeyGroups } : {}),
        },
        ...(signedViewErrorResponses ? { errorResponses: signedViewErrorResponses } : {}),
        additionalBehaviors: {
          ...signedViewBehaviors,
          'og/*': {
            origin: contentSiteOrigin,
            viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
            allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
            cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
            compress: false,
            responseHeadersPolicy: ogResponseHeadersPolicy,
            functionAssociations: contentFunctionAssociations,
          },
        },
        priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
        httpVersion: cloudfront.HttpVersion.HTTP2, // HTTP/3 は出さない。VPN越しでは画面の移動が長く終わらないことがあるため
        minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
        enableLogging: true,
        logBucket,
        logFilePrefix: 'cf-content/',
      });

      if (viewHandoff) {
        viewHandoff.addPermission('CloudFrontInvokeViewHandoffViaUrl', {
          principal: new iam.ServicePrincipal('cloudfront.amazonaws.com'),
          action: 'lambda:InvokeFunction',
          sourceArn: Stack.of(this).formatArn({
            service: 'cloudfront',
            region: '',
            resource: 'distribution',
            resourceName: contentDistribution.distributionId,
          }),
          invokedViaFunctionUrl: true,
        });
      }

      new CfnOutput(this, 'ContentUrl', { value: contentOrigin });
      new CfnOutput(this, 'ContentDistributionId', { value: contentDistribution.distributionId });
      new CfnOutput(this, 'ContentCloudFrontDomainName', {
        description: '閲覧面のドメインの DNS（A・AAAA のエイリアス）をここへ向ける',
        value: contentDistribution.distributionDomainName,
      });
    }

    // FunctionUrlOrigin.withOriginAccessControl は InvokeFunctionUrl だけを生成する。
    // 2025年10月以降に新設する Function URL は InvokeFunction も必要なため補完する。
    // CloudFront 経由かつ Function URL 経由の呼び出しだけに限定する。
    ownerAuth.addPermission('CloudFrontInvokeFunctionViaUrl', {
      principal: new iam.ServicePrincipal('cloudfront.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: Stack.of(this).formatArn({
        service: 'cloudfront',
        region: '',
        resource: 'distribution',
        resourceName: distribution.distributionId,
      }),
      invokedViaFunctionUrl: true,
    });
    reviewApi.addPermission('CloudFrontInvokeReviewFunctionViaUrl', {
      principal: new iam.ServicePrincipal('cloudfront.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: Stack.of(this).formatArn({
        service: 'cloudfront',
        region: '',
        resource: 'distribution',
        resourceName: distribution.distributionId,
      }),
      invokedViaFunctionUrl: true,
    });

    // ── ページの索引（書いたインスタンスだけ） ─────────────────────────
    if (props.pageIndex) {
      const pageIndexTable = new dynamodb.Table(this, 'PageIndexTable', {
        tableName: `${prefix}-page-index`,
        partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.AWS_MANAGED,
        // 一覧を作り直すきっかけにだけ使う（中身は読まない）
        stream: dynamodb.StreamViewType.KEYS_ONLY,
        pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
        deletionProtection: true,
        removalPolicy: RemovalPolicy.RETAIN,
      });
      const viewPrefix = props.pageIndex === 'live' ? '' : 'index-view/';
      const indexViewLogGroup = new logs.LogGroup(this, 'IndexViewLogGroup', {
        logGroupName: `/aws/lambda/${prefix}-index-view`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const indexView = new lambdaNodejs.NodejsFunction(this, 'IndexView', {
        functionName: `${prefix}-index-view`,
        entry: path.join(__dirname, '..', 'functions', 'index-view.mjs'),
        projectRoot: ENGINE_ROOT,
        depsLockFilePath: path.join(ENGINE_ROOT, 'package-lock.json'),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout: Duration.seconds(30),
        // 同時に2つ走ると、古い読み取りで作った一覧があとから上書きすることがある。1つずつ動かす
        reservedConcurrentExecutions: 1,
        loggingFormat: lambda.LoggingFormat.JSON,
        logGroup: indexViewLogGroup,
        environment: {
          PAGE_INDEX_TABLE_NAME: pageIndexTable.tableName,
          SITE_BUCKET_NAME: siteBucket.bucketName,
          VIEW_PREFIX: viewPrefix,
          ...(props.nextShell ? { COMPACT_LIST: '1' } : {}),
        },
        bundling: { bundleAwsSDK: true, minify: true, sourceMap: false, target: 'node22' },
      });
      indexView.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [pageIndexTable.tableArn],
      }));
      indexView.addToRolePolicy(new iam.PolicyStatement({
        actions: ['s3:PutObject'],
        resources: ['', 'me/'].flatMap((dir) => ['manifest.json', 'list.json', 'archive.json']
          .map((name) => siteBucket.arnForObjects(`${viewPrefix}${dir}${name}`))),
      }));
      // 表が変わったら作り直す。続けて書かれた変更は5秒ぶんまとめて1回にする
      indexView.addEventSource(new lambdaEventSources.DynamoEventSource(pageIndexTable, {
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 1000,
        maxBatchingWindow: Duration.seconds(5),
        retryAttempts: 3,
      }));
      // 期限の繰り上がり（過ぎた日を一覧から落とす）。毎日 0:05 JST
      new events.Rule(this, 'IndexViewDaily', {
        schedule: events.Schedule.cron({ minute: '5', hour: '15' }),
        targets: [new eventsTargets.LambdaFunction(indexView)],
      });
      new CfnOutput(this, 'PageIndexTableName', { value: pageIndexTable.tableName });
    }

    // ── アプリ管理（書いたインスタンスだけ）。AWS の状態を集めて、インボックスと同じ表へ写す ──
    if (props.appsDashboard) {
      const appsCollectorLogGroup = new logs.LogGroup(this, 'AppsCollectorLogGroup', {
        logGroupName: `/aws/lambda/${prefix}-apps-collector`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const appsCollector = new lambdaNodejs.NodejsFunction(this, 'AppsCollector', {
        functionName: `${prefix}-apps-collector`,
        entry: path.join(__dirname, '..', 'functions', 'apps-collector.mjs'),
        projectRoot: ENGINE_ROOT,
        depsLockFilePath: path.join(ENGINE_ROOT, 'package-lock.json'),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout: Duration.seconds(60),
        // 次の回が5分後に来るので、失敗をその場で繰り返さない
        retryAttempts: 0,
        loggingFormat: lambda.LoggingFormat.JSON,
        logGroup: appsCollectorLogGroup,
        environment: { REVIEW_TABLE_NAME: reviewTable.tableName, PAGE_INDEX_TABLE_NAME: `${prefix}-page-index` },
        bundling: { bundleAwsSDK: true, minify: true, sourceMap: false, target: 'node22' },
      });
      // 書けるのは pk が APPS の行だけ（同じ表にインボックスと端末の登録がある）
      appsCollector.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [reviewTable.tableArn],
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['APPS'] } },
      }));
      // どれも読み取りだけ。リソースを絞れないアクションなので * にする
      appsCollector.addToRolePolicy(new iam.PolicyStatement({
        actions: ['cloudwatch:DescribeAlarms', 'cloudwatch:GetMetricData', 'ce:GetCostAndUsage'],
        resources: ['*'],
      }));
      // 利用の数（ページ・画像）は表を数える。読めるのは日付と種類の列だけに絞る
      appsCollector.addToRolePolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [`${prefix}-page-index`, ...(props.appsReadTables ?? [])].map((name) => this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: name })),
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['pk', 'kind', 'date', 'd', 's', 'e', 't', 'o', 'ua'] },
          StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        },
      }));
      const collectOn = (id: string, schedule: events.Schedule, run: string[]) => new events.Rule(this, id, {
        schedule,
        targets: [new eventsTargets.LambdaFunction(appsCollector, { event: events.RuleTargetInput.fromObject({ run }) })],
      });
      collectOn('AppsCollectOften', events.Schedule.rate(Duration.minutes(5)), ['alarms', 'http']);
      collectOn('AppsCollectHourly', events.Schedule.cron({ minute: '7' }), ['metrics']);
      collectOn('AppsCollectCounts', events.Schedule.rate(Duration.minutes(15)), ['counts']);
      // 毎日 9:12 JST
      collectOn('AppsCollectDaily', events.Schedule.cron({ minute: '12', hour: '0' }), ['cost']);
    }

    new CfnOutput(this, 'BucketName', { value: siteBucket.bucketName });
    new CfnOutput(this, 'Region', { value: this.region });
    new CfnOutput(this, 'DistributionId', { value: distribution.distributionId });
    new CfnOutput(this, 'PageOwnersStoreArn', { value: pageOwners.keyValueStoreArn });
    new CfnOutput(this, 'ReviewTableName', { value: reviewTable.tableName });
    new CfnOutput(this, 'ReviewUrl', { value: `${appOrigin}/review/index.html` });
    new CfnOutput(this, 'SiteUrl', {
      value: appOrigin,
    });
    new CfnOutput(this, 'OwnerUrl', {
      description: '本人用。Cognitoのパスキー認証へリダイレクトする',
      value: appOrigin,
    });
    new CfnOutput(this, 'CloudFrontDomainName', {
      value: distribution.distributionDomainName,
    });
    new CfnOutput(this, 'CognitoUserPoolId', {
      value: userPool.userPoolId,
    });
    new CfnOutput(this, 'PasskeyRegistrationUrl', {
      description: '初回のメールOTPログイン後に開いてパスキーを登録する',
      value: `${appOrigin}/auth/passkey`,
    });
  }
}
