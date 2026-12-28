// エンジン（このリポジトリのコード）と、インスタンス（台帳・設定・生成物・状態ファイル）の場所を分ける。
//
//   ENGINE_DIR   … コードの置き場。shell/ functions/ assets/ scripts/ はここ基準
//   INSTANCE_DIR … 台帳の置き場。環境変数 MY_BRIEFS_HOME、未設定なら process.cwd()
//                  pages.yaml・shelf.yaml・site/・cdk.json・instance.json・状態ファイルはここ基準
//
// インスタンスごとの値は INSTANCE_DIR/instance.json と INSTANCE_DIR/cdk.json の context に置く。
// 項目の一覧は README.md。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ENGINE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const INSTANCE_DIR = path.resolve(process.env.MY_BRIEFS_HOME || process.cwd());

/** エンジン側のファイル */
export const enginePath = (...parts) => path.join(ENGINE_DIR, ...parts);
/** インスタンス側のファイル */
export const instancePath = (...parts) => path.join(INSTANCE_DIR, ...parts);

function readJson(file) {
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** `~/` を展開し、相対パスは base 基準で解く */
export function resolveConfigPath(value, base = INSTANCE_DIR) {
  if (!value) return null;
  const expanded = value.startsWith('~/') ? path.join(homedir(), value.slice(2)) : value;
  return path.resolve(base, expanded);
}

let cached;
/** instance.json と cdk.json の context をまとめて返す */
export function instanceConfig() {
  if (cached) return cached;
  const file = readJson(instancePath('instance.json'));
  const context = readJson(instancePath('cdk.json')).context ?? {};
  const customDomainName = context.customDomainName ?? null;
  cached = {
    account: file.account ?? null,
    profile: file.profile ?? null,
    region: file.region ?? 'ap-northeast-1',
    stackName: file.stackName ?? 'MyBriefsStack',
    projectTag: file.projectTag ?? null,
    ssoSession: file.ssoSession ?? null,
    shareOrigin: (file.shareOrigin ?? (customDomainName ? `https://${customDomainName}` : '')).replace(/\/$/, ''),
    // 本人が開くホスト：独自ドメイン・別入口（context.altOrigins）・共有URLのホスト。画面の同期の可否に使う
    ownerHosts: [...new Set([
      customDomainName,
      ...(context.altOrigins ?? []).map((o) => new URL(o).hostname),
      // 閲覧面のホスト。ページの上のバーがスター・既読を同期できるのは、本人のホストで開いたときだけ
      context.contentDomainName,
      (file.shareOrigin ?? (customDomainName ? `https://${customDomainName}` : '')) && new URL(file.shareOrigin ?? `https://${customDomainName}`).hostname,
    ].filter(Boolean))],
    // 閲覧面のドメイン（cdk.json の context.contentDomainName）。書いたインスタンスだけ、ページを別ホストの配信へ分ける
    contentDomainName: context.contentDomainName ?? null,
    // 閲覧面を分けたインスタンスだけ、管理面の入口（https://<customDomainName>）。分けていなければ空
    adminOrigin: context.contentDomainName && customDomainName ? `https://${customDomainName}` : '',
    allowedCidrsFile: file.allowedCidrsFile ?? null,
    repoBase: file.repoBase ?? null,
    otherSiteRepo: file.otherSiteRepo ?? null,
    // 同じエンジンで動く別の共有くん（INSTANCE_DIR 基準）。deploy をそちらへも回し、publish で反映漏れを警告する
    siblingInstances: Array.isArray(file.siblingInstances) ? file.siblingInstances : [],
    networkLabel: file.networkLabel ?? '',
    launchd: file.launchd ?? {},
    shareReview: file.shareReview ?? {},
    asciiLabelPrefixes: file.asciiLabelPrefixes ?? [],
    flatThemeDirs: file.flatThemeDirs ?? [],
    // 案件ページを入れない横断テーマ（キー→何を入れるテーマか）。hub-streams.mjs が page:add・page:put で止める
    hubStreams: file.hubStreams ?? {},
    logBucket: file.logBucket ?? null,
    resourcePrefix: file.resourcePrefix ?? null,
    siteTheme: file.siteTheme ?? null,
    // 以下は個人用のインスタンスが使う。書かなければ従来どおり（仕事用は書いていない）
    contentRoots: Array.isArray(file.contentRoots) ? file.contentRoots : null,
    iconsDir: file.iconsDir ?? null,
    publicSlugUrls: file.publicSlugUrls === true,
    // Mac の端末トークンの置き場。インスタンスごとに分ける（仕事用は従来の既定のまま）
    reviewCredentials: file.reviewCredentials ?? null,
    // メモの取り込み先（インスタンス基準の相対パス）。書かなければメモは取り込まない
    memoDir: file.memoDir ?? null,
    // 新しい玄関（試し版）を /next/ に出すか。外して publish すれば画面ごと消える
    nextDoor: file.nextDoor === true,
    // アプリ管理（/apps/）を出すか。画面・一覧の「⋯」の項目・AWS の状態を集める Lambda がこれで決まる
    appsDashboard: file.appsDashboard === true,
    // 画面の版。'next' は shell/ の新しい画面、書かなければ shell/stable/ に控えた今までの画面。
    // 片方のインスタンスで先に使ってから広げるための切り替え（README「画面の版」）
    shellVersion: file.shellVersion === 'next' ? 'next' : 'stable',
    // 配る写しで、既定スタイルシートの埋め込みを /brief.css への参照へ置き換えるか
    linkPageStyle: file.linkPageStyle === true,
    // ページの索引（DynamoDB）。'shadow' は台帳の写しとして並べて動かす、'live' は索引が正本
    pageIndex: file.pageIndex === 'shadow' || file.pageIndex === 'live' ? file.pageIndex : null,
    // 正本の置き場ごとのページのテーマ（[{ dir: '~/…', theme: 'glass' }]）。検査が食い違いを止める。書かなければ決めない
    themeRoots: Array.isArray(file.themeRoots) ? file.themeRoots : [],
    // インスタンスが足すテーマの置き場（INSTANCE_DIR 基準）。shell/<名前>.css が画面の枠、page/<名前>.css がページの既定スタイルシートへ足す節
    themesDir: file.themesDir ?? null,
    // 再閲覧のお願い・質問の画面で、入力欄に出す例文と、急ぎのときの連絡先の案内。書かなければ一般の文
    authText: file.authText ?? {},
    context,
  };
  return cached;
}

/** インボックス・メモの API に使う Mac の端末トークンのファイル */
export function reviewCredentialsFile() {
  return process.env.MY_BRIEFS_REVIEW_CREDENTIALS
    ?? resolveConfigPath(instanceConfig().reviewCredentials)
    ?? path.join(homedir(), '.config', 'my-briefs', 'review-device.json');
}

/** 共有URL・本人用URLの先頭（https://…、末尾スラッシュなし） */
export function shareOrigin() {
  const origin = instanceConfig().shareOrigin;
  if (!origin) throw new Error(`${instancePath('instance.json')} の shareOrigin（または cdk.json の context.customDomainName）が空です`);
  return origin;
}

/** AWS の profile。環境変数 MY_BRIEFS_PROFILE が優先 */
export function awsProfile() {
  const profile = process.env.MY_BRIEFS_PROFILE || instanceConfig().profile;
  if (!profile) throw new Error(`${instancePath('instance.json')} の profile が空です（または MY_BRIEFS_PROFILE を渡す）`);
  return profile;
}

/** AWS のリージョン。環境変数 MY_BRIEFS_REGION が優先 */
export function awsRegion() {
  return process.env.MY_BRIEFS_REGION || instanceConfig().region;
}

/** cdk-outputs.json のうち、このインスタンスのスタックの出力 */
export function stackOutputs() {
  const file = instancePath('cdk-outputs.json');
  if (!existsSync(file)) return null;
  const all = JSON.parse(readFileSync(file, 'utf8'));
  return all[instanceConfig().stackName] ?? null;
}

/**
 * pages.yaml のパスの基準（台帳の path: はここからの相対）。
 * instance.json の repoBase があればそれ（INSTANCE_DIR 基準）。無ければ、インスタンスを収めた
 * git リポジトリの「本体チェックアウトの親」。git worktree から動かしても本体の並びを指すよう、
 * `--git-common-dir` から逆算する。
 */
export function repoBase() {
  const configured = instanceConfig().repoBase;
  if (configured) return resolveConfigPath(configured);
  try {
    const common = execFileSync('git', ['-C', INSTANCE_DIR, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common) return path.dirname(path.dirname(path.resolve(INSTANCE_DIR, common)));
  } catch {
    // git が無い・リポジトリ外。下の推定へ落とす
  }
  return path.resolve(INSTANCE_DIR, '..', '..', '..');
}

/**
 * 別の共有くん（別インスタンス）が配るページの置き場。ここに正本があるページはこのインスタンスでは作らない。
 * instance.json の otherSiteRepo（repoBase 基準）。未設定なら null。
 */
/**
 * 同じエンジンで動く別の共有くんのフォルダ（instance.json の siblingInstances、INSTANCE_DIR 基準）。
 * この Mac に無いもの（個人Macでの仕事用など）は返さない。
 */
export function siblingInstanceDirs() {
  return instanceConfig().siblingInstances
    .map((v) => resolveConfigPath(v, INSTANCE_DIR))
    .filter((dir) => dir && dir !== INSTANCE_DIR && existsSync(path.join(dir, 'instance.json')));
}

export function otherSiteRepo() {
  const configured = instanceConfig().otherSiteRepo;
  return configured ? resolveConfigPath(configured, repoBase()) : null;
}

/**
 * ページと同梱物を取ってよい範囲（instance.json の contentRoots、INSTANCE_DIR 基準）。実体（realpath）で返す。
 * 書いたインスタンスでは、範囲外を指すページ・画像（シンボリックリンクで外へ出るものを含む）を拒否し、
 * ページのフォルダの外（../）にある画像などは data: URL で本文へ埋め込む。未設定なら null（従来どおり）
 */
export function contentRoots() {
  const roots = instanceConfig().contentRoots;
  if (!roots) return null;
  if (roots.length === 0) throw new Error(`${instancePath('instance.json')} の contentRoots が空です`);
  return roots.map((root) => {
    const abs = resolveConfigPath(root);
    if (!existsSync(abs)) throw new Error(`contentRoots の ${root} が見つかりません（${abs}）`);
    return realpathSync(abs);
  });
}

/** アイコンの差し替えフォルダ（instance.json の iconsDir、INSTANCE_DIR 基準）。同じ名前のファイルだけを上書きする */
/** インスタンスが足すテーマの置き場（instance.json の themesDir）。書いていなければ null */
export function themesDir() {
  return resolveConfigPath(instanceConfig().themesDir);
}

/** テーマのファイル。kind は 'shell'（画面の枠）か 'page'（ページの既定スタイルシートへ足す節）。インスタンス側を先に見る */
export function themeFile(kind, name) {
  const own = themesDir();
  if (own && existsSync(path.join(own, kind, `${name}.css`))) return path.join(own, kind, `${name}.css`);
  const engine = kind === 'shell' ? enginePath('shell', 'themes', `${name}.css`) : null;
  return engine && existsSync(engine) ? engine : null;
}

/** インスタンスが足したページのテーマ（名前の順） */
export function pageThemeNames() {
  const own = themesDir();
  const dir = own ? path.join(own, 'page') : null;
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^[a-z0-9-]+\.css$/.test(f)).map((f) => f.slice(0, -4)).sort();
}

/** 画面のテーマ（instance.json の siteTheme）。shell/themes/<名前>.css。書いていなければ glass */
export function siteTheme() {
  const name = instanceConfig().siteTheme ?? 'glass';
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`instance.json の siteTheme が不正です: ${name}`);
  return name;
}

/** 画面のファイルの場所。新しい版を使わないインスタンスは、shell/stable/ に控えがある物だけそちらを読む */
export function shellFile(name) {
  const stable = enginePath('shell', 'stable', name);
  return instanceConfig().shellVersion !== 'next' && existsSync(stable) ? stable : enginePath('shell', name);
}

/** 一覧を開いたときに、保存した画面を先に出してよいか。アカウントが2つのインスタンスは、どちらの一覧かを関所が決めるので使わない */
export function instantShell() {
  const { shellVersion, context } = instanceConfig();
  return shellVersion === 'next' && !context.personalEmail && !Object.keys(context.guests ?? {}).length;
}

export function iconsDir() {
  return resolveConfigPath(instanceConfig().iconsDir);
}

/** 社内限定リンク（/s/i/・share: true）を使えるか。許可CIDRの正本（allowedCidrsFile）を書いたインスタンスだけ。
 *  書かないインスタンス（個人用）は許可IPが0件で誰も開けないので、画面・CLI・台帳のどこからも作らせない */
export function internalSharing() {
  return Boolean(instanceConfig().allowedCidrsFile);
}

/** 許可CIDRの正本ファイル（instance.json の allowedCidrsFile、INSTANCE_DIR 基準） */
export function allowedCidrsFile() {
  return resolveConfigPath(instanceConfig().allowedCidrsFile);
}

// シェルスクリプトから読むための出力。`eval "$(node scripts/instance.mjs --shell)"`
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === '--shell') {
  const c = instanceConfig();
  const q = (v) => `'${String(v ?? '').replaceAll("'", "'\\''")}'`;
  const lines = {
    INSTANCE_DIR,
    ENGINE_DIR,
    INSTANCE_PROFILE: c.profile,
    INSTANCE_REGION: c.region,
    INSTANCE_STACK: c.stackName,
    INSTANCE_SSO_SESSION: c.ssoSession,
    INSTANCE_PAGE_INDEX: c.pageIndex,
    INSTANCE_SYNC_LABEL: c.launchd.syncLabel,
    INSTANCE_SHARE_REVIEW_LOG: c.shareReview.log,
    INSTANCE_SHARE_REVIEW_STAMP: c.shareReview.stamp,
    INSTANCE_SHARE_REVIEW_NAME: c.shareReview.name,
  };
  for (const [key, value] of Object.entries(lines)) process.stdout.write(`${key}=${q(value)}\n`);
}

/**
 * 署名鍵（本人のログイン・閲覧面への受け渡し・共有URLの署名に使う HMAC の鍵）。
 * インスタンスに .signing-key があればそれ、無ければ .share-salt（鍵を替えていないインスタンスは今までどおり1本）。
 * .share-salt は、公開ページのURLの末尾やプレビュー画像の名前も決めているので、値を替えると配ったURLが変わる。
 * 署名鍵だけを替えたいときは .signing-key を作り、instance.json の legacyShareKeyUntil に
 * 「替える前の鍵で署名した共有URLを通す期限（unix秒。替えた時刻＋90日＋1時間）」を書く（README「署名鍵を替える」）
 */
export function readSessionKey(base = INSTANCE_DIR) {
  // 本人のログインと閲覧面への受け渡しだけに使う鍵。cdk.json の context.ownerSessionParameterName を書いたインスタンスが
  // .session-key に持つ（SSM の同じ名前のパラメータと同じ値）。無ければ共有URLの署名鍵と共用（今までどおり）
  const file = path.join(base, '.session-key');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  return readSigningKey(base);
}

/** 本人のログインの鍵を置いた SSM のパラメータ名 */
export function sessionParameterName() {
  const { context } = instanceConfig();
  return context.ownerSessionParameterName ?? context.sessionSigningParameterName ?? null;
}

export function readSigningKey(base = INSTANCE_DIR) {
  for (const name of ['.signing-key', '.share-salt']) {
    const file = path.join(base, name);
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  return null;
}
