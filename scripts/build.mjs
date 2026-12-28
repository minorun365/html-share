#!/usr/bin/env node
// pages.yaml に列挙された HTML を集めて site/ を組み立てる。
//
//   site/index.html                        シェル（サイドバー付き）
//   site/review/index.html                 モバイル用インボックス
//   site/memo/index.html                   メモ（走り書き。Mac が memo/ へ取り込む）
//   site/manifest.json                     シェルが読む一覧データ（新しい順）
//   site/pages/<slug>/index.html           本人用の実体
//   site/pages/<slug>/<相対パス>            そのページが参照する画像など
//   site/me/manifest.json                  個人アドレスでログインしたときの一覧
//   site/me/pages/<slug>/index.html        個人のページ（account: me のページ・テーマ）の実体
//   .page-owners.json                      個人のページの slug 一覧。publish が KeyValueStore へ写す
//   （URL は仕事も個人も /pages/<slug>/。関所が持ち主を引いて me/ の実体へ中で書き換える）
//   site/shared/<slug>-<hash>/index.html   share: true のページ。社内 IP から見える
//
// ページを 1 ディレクトリに閉じ込めるのは、元 HTML を書き換えずに相対参照を
// そのまま解決させるため。HTML には noindex の meta を差し込むだけで、
// 元ファイルには一切触らない。生成時に noindex・モバイル上端制御だけを補う。

import { jpegSize } from './jpeg-size.mjs';
import { staleGeneratedReason } from './stale-generated.mjs';
import { liveExtensionEntries } from './share-extension.mjs';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

import { refsInTags, replaceRefsInTags } from './html-refs.mjs';
import { futureDateCandidates, jstToday, parseDues, shortDate } from './stream-dues.mjs';
import { themeOf } from './stream-theme.mjs';
import { briefIssues, coinedTermErrors } from './check-brief-style.mjs';
import { SHARE_ORIGIN } from './share-origin.mjs';
import { contentRoots, ENGINE_DIR, iconsDir, INSTANCE_DIR, instanceConfig, instantShell, internalSharing, otherSiteRepo, repoBase, shellFile, siteTheme, themeFile } from './instance.mjs';
import { dateOption, decideShare, keepReason, logsCoverRecent, RECENT_DAYS, RETAIN_DAYS, stateIsFresh } from './retention.mjs';
import { writeManifestViews } from './manifest-views.mjs';
import { applyStreamNames, buildManifest, CHIP_MAX_WIDTH, chipWidth } from './manifest-build.mjs';
import { toIndex } from './index-items.mjs';
import { sanitize, shortHash } from './slug.mjs';
import { linkPageStyle, STYLE_URL } from './link-page-style.mjs';
import { briefCss } from './new-brief.mjs';
import { oldVersions } from './refresh-brief-css.mjs';
import { injectStageBanner } from './page-stage.mjs';
import { markTitle } from './title-mark.mjs';

// コード側の資産（shell/・assets/）はエンジン、台帳・生成物・状態ファイルはインスタンス（scripts/instance.mjs）
const ENGINE = ENGINE_DIR;
const ROOT = INSTANCE_DIR;
/** pages.yaml のパスの基準（instance.json の repoBase。無ければ本体チェックアウトの親） */
const REPO_BASE = repoBase();
const SITE = path.join(ROOT, 'site');
/**
 * ページと同梱物を取ってよい範囲（instance.json の contentRoots。実体のパス）。null なら従来どおり。
 * 書いたインスタンスでは、範囲外（シンボリックリンクで外へ出るものを含む）を拒否し、
 * ページのフォルダの外（../）にある画像などを data: URL で本文へ埋め込む。
 */
const CONTENT_ROOTS = contentRoots();
/** 埋め込む1ファイルの上限 */
const MAX_EMBED_BYTES = 10 * 1024 * 1024;
/** true なら公開ページ（share: public）を /public/<slug>/ に置く（ハッシュを付けない） */
const PUBLIC_SLUG_URLS = instanceConfig().publicSlugUrls;
/** アイコンの差し替えフォルダ（instance.json の iconsDir）。同じ名前のファイルだけを上書きする */
const ICONS_DIR = iconsDir();

/**
 * true なら、配る写しでは既定スタイルシートの埋め込みを /brief.css への参照へ置き換える（instance.json の linkPageStyle）。
 * 元の HTML は書き換えない。scripts/link-page-style.mjs
 */
const LINK_STYLE = instanceConfig().linkPageStyle;
const PAGE_STYLE = LINK_STYLE ? { current: briefCss(), olds: oldVersions() } : null;
/** /brief.css として配る中身。いまの版なので、既定スタイルシートを直すと全ページの見た目が変わる */
const LINKED_STYLE = LINK_STYLE ? PAGE_STYLE.current : null;

/** 一緒に配信する拡張子。ソースコードや議事録 md は意図的に含めない */
const ASSET_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.avif', '.ico',
  '.pdf', '.pptx',
  '.csv',
  '.css', '.js', '.woff', '.woff2', '.ttf', '.otf',
  '.mp4', '.webm', '.mp3', '.wav',
]);

const problems = [];
const notes = [];
const STYLE_SINCE = new Date(Date.now() - 60 * 60e3).toISOString();
const styleIssuesNow = [];
/** pages.yaml の streams: にラベルが無いテーマキー → 該当件数 */
const unlabeledStreams = new Map();
/** streams: に chip（進行中チップ用の短い名前）が無い、または長すぎるテーマキー */
const chiplessStreams = new Set();
const longChipStreams = new Set();
/** テーマキー → そのテーマのページ（更新時刻と本文）。期限の付け忘れを警告するときの候補探し用 */
const htmlsByStream = new Map();

/**
 * worktree から動いているときの、本体チェックアウト側のインスタンスのフォルダ。
 * 本体で動いていれば null。
 */
function resolveMainSecretDir() {
  try {
    const options = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    const common = execFileSync('git', ['-C', ROOT, 'rev-parse', '--git-common-dir'], options).trim();
    const toplevel = execFileSync('git', ['-C', ROOT, 'rev-parse', '--show-toplevel'], options).trim();
    if (!common || !toplevel) return null;
    const mainRepoRoot = path.dirname(path.resolve(ROOT, common));
    if (path.resolve(toplevel) === mainRepoRoot) return null; // 本体で動いている
    return path.join(mainRepoRoot, path.relative(toplevel, ROOT));
  } catch {
    return null; // git が無い・リポジトリ外。従来どおり本体扱いにする
  }
}
const MAIN_SECRET_DIR = resolveMainSecretDir();

/**
 * 秘密値をローカルファイルから読む（.gitignore 済み）。
 *
 * ⚠️ worktree では絶対に新規生成しない。生成すると鍵が2本に増え、publish が S3 の
 *    share-config.json を worktree 側の鍵で塗り替える。CloudFront Function 側の鍵は
 *    cdk deploy 時のものなので、画面から発行した共有 URL だけが全部 403（共有URLが
 *    不正です）になり、CLI からは通るという分裂が起きる。
 *    サイズが変わらないファイルなので s3 sync の差分判定もすり抜け、10日以上残った。
 */
function ensureSecret(fileName) {
  const file = path.join(ROOT, fileName);
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();

  if (MAIN_SECRET_DIR) {
    const mainFile = path.join(MAIN_SECRET_DIR, fileName);
    if (existsSync(mainFile)) {
      console.log(`🔑 ${fileName} は本体チェックアウトのものを使います（worktree では生成しない）`);
      return readFileSync(mainFile, 'utf8').trim();
    }
    throw new Error(
      `${fileName} が worktree にも本体チェックアウトにもありません。\n` +
        `  本体（${MAIN_SECRET_DIR}）で先に npm run build を通してから、worktree で実行してください。`,
    );
  }

  writeFileSync(file, `${randomBytes(24).toString('base64url')}\n`, { mode: 0o600 });
  console.log(`🔑 ${fileName} を新規生成しました`);
  return readFileSync(file, 'utf8').trim();
}

/**
 * 秘密値から作る配信ファイルは、中身が同じでも更新時刻を必ず進める。
 *
 * 鍵は固定長なのでファイルサイズが変わらない。writeOutput が更新時刻を据え置くと、
 * 別チェックアウトが先に上書きした S3 側のほうが新しくなり、`aws s3 sync` の
 * 「サイズ＋更新時刻」判定を永久にすり抜けて、正しい側から publish しても直らなくなる。
 */
function writeSecretOutput(dest, contents) {
  writeOutput(dest, contents);
  const now = new Date();
  utimesSync(dest, now, now);
}

/** この実行で site/ へ置いたファイル（SITE からの相対パス）。残骸の掃除に使う */
const emitted = new Set();

/**
 * 中身が変わっていないファイルには触らない（更新時刻を据え置く）。
 *
 *   publish は site/ を `aws s3 sync` で送る。sync は「ローカルの更新時刻が
 *   S3 側より新しい」ものを再アップロードするので、site/ を毎回まるごと
 *   作り直すと、1ページ直しただけでも全1689ファイル・約95MBが上がり直す。
 *   新幹線のテザリングではこれが publish の待ち時間そのものだった。
 */
function writeOutput(dest, contents) {
  emitted.add(path.relative(SITE, dest));
  const next = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  if (existsSync(dest) && readFileSync(dest).equals(next)) return;
  mkdirSync(path.dirname(dest), { recursive: true });
  writeFileSync(dest, next);
}

/**
 * shell/ のテキストを読み、インスタンスの値を差し込む。
 *   __SHARE_ORIGIN__ … 共有URLの先頭（instance.json の shareOrigin）
 *   __OWNER_HOSTS__ … 本人が開くホストのカンマ区切り（instance.mjs の ownerHosts）
 *   __ADMIN_ORIGIN__ / __CONTENT_HOST__ … 閲覧面を分けたインスタンスだけ、管理面の入口と閲覧面のホスト。分けていなければ空
 */
/** サイトのテーマ（shell/themes/<siteTheme>.css ＋ _base.css）。シェル画面の <style> の末尾へ差し込む */
const SITE_THEME = siteTheme();
const THEME_FILE = themeFile('shell', SITE_THEME);
if (!THEME_FILE) throw new Error(`画面のテーマ ${SITE_THEME} のファイルがありません（エンジンの shell/themes/ かインスタンスの themesDir/shell/）`);
const THEME_CSS = readFileSync(THEME_FILE, 'utf8')
  + '\n' + readFileSync(path.join(ENGINE, 'shell', 'themes', '_base.css'), 'utf8');
/** テーマの上端色（--t-base）。theme-color とスマホの上端をこの1色にそろえる */
const THEME_TOP = THEME_CSS.match(/--t-base:\s*(#[0-9a-f]{6})/i)?.[1];
if (!THEME_TOP) throw new Error(`テーマ ${SITE_THEME} に --t-base（上端の色）がありません`);

/** シェル画面へテーマを当てる。最後の </style> の直前へ入れ、元の CSS を後ろから上書きする */
function themeShell(html, name) {
  const at = html.lastIndexOf('</style>');
  if (at < 0) throw new Error(`shell/${name} に <style> が無いのでテーマを入れられません`);
  const themed = `${html.slice(0, at)}\n/* ── site theme: ${SITE_THEME} ── */\n${THEME_CSS}\n${html.slice(at)}`;
  return themed.replace(/<meta name="theme-color" content="#[0-9a-f]{6}">/i, `<meta name="theme-color" content="${THEME_TOP}">`);
}

function readShell(name) {
  const ownerHosts = instanceConfig().ownerHosts;
  if (!ownerHosts.length || ownerHosts.some((h) => h.includes(','))) throw new Error(`本人のホスト一覧が不正です: ${JSON.stringify(ownerHosts)}`);
  const raw = readFileSync(shellFile(name), 'utf8')
    .replaceAll('__SHARE_ORIGIN__', SHARE_ORIGIN)
    .replaceAll('__OWNER_HOSTS__', ownerHosts.join(','))
    .replaceAll('__ADMIN_ORIGIN__', instanceConfig().adminOrigin)
    .replaceAll('__CONTENT_HOST__', instanceConfig().contentDomainName ?? '');
  let text = name.endsWith('.html') ? themeShell(raw, name) : raw;
  // 社内IPを持たないインスタンスは、共有URLの公開範囲から「社内限定」を外す（既定がIP制限なしになる）
  if (!internalSharing() && (name === 'index.html' || name === 'mobile-page-shell.js')) {
    const internalOption = '<option value="i">社内限定</option>';
    if (!text.includes(internalOption)) throw new Error(`shell/${name} に社内限定の選択肢がありません（外す処理を直してください）`);
    text = text.replaceAll(internalOption, '');
  }
  if (text.includes('__OWNER_HOSTS__')) throw new Error(`shell/${name} の __OWNER_HOSTS__ を置換できませんでした`);
  if (text.includes('__SHARE_ORIGIN__')) throw new Error(`shell/${name} の __SHARE_ORIGIN__ を置換できませんでした`);
  // アプリ管理を出しているインスタンスだけ、一覧の「⋯」に項目を見せる（stable の画面には項目が無い）
  if (name === 'index.html' && instanceConfig().appsDashboard) {
    const hiddenItem = 'id="apps" type="button" aria-label="アプリ管理" title="アプリ管理" hidden>';
    if (!text.includes(hiddenItem)) throw new Error('shell/index.html にアプリ管理の項目（id="apps"）がありません');
    text = text.replace(hiddenItem, 'id="apps" type="button" aria-label="アプリ管理" title="アプリ管理">');
  }
  // 試し版（/next/）を出しているインスタンスだけ、一覧のヘッダーに入口を見せる
  if (name === 'index.html' && instanceConfig().nextDoor) {
    const hiddenLink = 'id="next-link" href="/next/" hidden>';
    if (!text.includes(hiddenLink)) throw new Error('shell/index.html に試し版への入口（next-link）がありません');
    return text.replace(hiddenLink, 'id="next-link" href="/next/">');
  }
  return text;
}

/** copyFileSync の置き換え。中身が同じならコピーしない */
function copyOutput(src, dest) {
  writeOutput(dest, readFileSync(src));
}

/** ディレクトリを丸ごと writeOutput 経由で写す（cpSync の置き換え） */
function copyTreeOutput(srcDir, destDir) {
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTreeOutput(src, dest);
    else copyOutput(src, dest);
  }
}

/**
 * 前回の生成物のうち、今回書き出さなかったものを消す。
 * site/ を毎回 rmSync していた頃と最終形は同じで、更新時刻だけが残る。
 */
/**
 * build が書き出さないが、消してはいけない site 直下のディレクトリ。
 *
 * いまは空。og/ は 2026-09-19 に除外していたが、リンクプレビューの画像が
 * 共通の2枚だけになり build 自身が書き出すようになったので 2026-09-20 に外した
 * （外したことで、ページごとに撮っていた頃の残骸も自動で掃除される）。
 */
const PRUNE_KEEP = new Set();

function pruneStale(dir = SITE) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (dir === SITE && PRUNE_KEEP.has(entry.name)) continue;
      pruneStale(abs);
      if (readdirSync(abs).length === 0) rmSync(abs, { recursive: true, force: true });
    } else if (!emitted.has(path.relative(SITE, abs))) {
      rmSync(abs, { force: true });
    }
  }
}

function decodeEntities(text) {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function extractTitle(html, fallback) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (title?.[1]?.trim()) {
    return decodeEntities(title[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  }
  const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (h1?.[1]) {
    const text = decodeEntities(h1[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
    if (text) return text;
  }
  return fallback;
}

/**
 * ファイルの更新日時。
 *
 * 振る舞い検知（EDR）に止められないよう、NodeからgitなどのCLIを子プロセス起動しない。
 * ビルドはファイル収集だけで完結させ、外部コマンドは標準Shell側で明示的に実行する。
 */
function lastModified(absPath) {
  return statSync(absPath).mtime.toISOString();
}

function repositoryOf(relPath) {
  return relPath.split('/').find(Boolean) ?? 'unknown';
}

/**
 * URL に使う slug へ変換する。ASCII だけに寄せるのは、S3 キー・CloudFront・
 * iframe の三段でパーセントエンコードが絡むのを避けるため。
 * 日本語名は潰れて衝突しやすいので、呼び出し側で必ず重複を解決すること。
 */

/**
 * HTML 内のローカル参照を調べ、一緒に配信するもの（画像など）と
 * 解決できないもの（ソースコードへのリンク等）に仕分ける。
 */
function inspectRefs(html, srcDir) {
  const seen = new Set();
  const assets = [];
  const unresolved = [];

  // 走査はタグの内側だけ（理由は html-refs.mjs。報告書のコード例を参照と誤認しないため）
  for (const value of refsInTags(html)) {
    const raw = value.trim();
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (/^(https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/)/i.test(raw)) continue;

    const rel = raw.split('#')[0].split('?')[0];
    if (!rel) continue;

    // ページを 1 ディレクトリに閉じ込める都合上、外へ出る参照は再現できない
    const escapes = rel.startsWith('/') || rel.split('/').includes('..');
    const abs = escapes ? null : path.resolve(srcDir, rel);

    if (
      abs &&
      ASSET_EXT.has(path.extname(rel).toLowerCase()) &&
      abs.startsWith(REPO_BASE + path.sep) &&
      existsSync(abs) &&
      statSync(abs).isFile()
    ) {
      assets.push({ rel, abs });
    } else {
      unresolved.push(raw);
    }
  }
  return { assets, unresolved };
}

/** 実体のパスが contentRoots の内側か */
function insideRoots(real) {
  return CONTENT_ROOTS.some((root) => real === root || real.startsWith(root + path.sep));
}

const EMBED_MIME = {
  '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.pdf': 'application/pdf', '.csv': 'text/csv',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

/**
 * contentRoots を書いたインスタンスだけ。ページのフォルダの外（../ で始まる・途中に .. を含む）を指す
 * 画像などを、実体が contentRoots の内側にあれば data: URL で本文へ埋め込む（旧 html-share と同じ扱い）。
 * 実体が範囲の外なら埋め込まずに problems へ積む。フォルダの内側の参照は従来どおり同梱する。
 */
function embedOutsideRefs(html, srcDir, relPath) {
  const refused = [];
  const out = replaceRefsInTags(html, (raw) => {
    const value = raw.trim();
    if (!value || /^(https?:|data:|blob:|mailto:|tel:|javascript:|#|\/\/|\/)/i.test(value)) return null;
    let rel;
    try { rel = decodeURIComponent(value.split(/[?#]/, 1)[0]); } catch { return null; }
    if (!rel.split('/').includes('..')) return null;
    const ext = path.extname(rel).toLowerCase();
    if (!ASSET_EXT.has(ext) || !EMBED_MIME[ext]) return null;
    const candidate = path.resolve(srcDir, rel);
    if (!existsSync(candidate) || !statSync(candidate).isFile()) return null;
    const real = realpathSync(candidate);
    if (!insideRoots(real)) {
      refused.push(value);
      return null;
    }
    const size = statSync(real).size;
    if (size > MAX_EMBED_BYTES) {
      refused.push(`${value}（${MAX_EMBED_BYTES} バイト超）`);
      return null;
    }
    return `data:${EMBED_MIME[ext]};base64,${readFileSync(real).toString('base64')}`;
  });
  if (refused.length > 0) problems.push(`${relPath}: contentRoots の外を指すので配信しません: ${refused.join(', ')}`);
  return out;
}

/** shell/icons/<name> の代わりに使うファイル。iconsDir に同じ名前があればそちら */
function iconSource(name) {
  if (ICONS_DIR) {
    const override = path.join(ICONS_DIR, name);
    if (existsSync(override)) return override;
  }
  return path.join(ENGINE, 'shell', 'icons', name);
}

/**
 * リンクプレビューのカード画像の原本（assets/og-card*.jpg）。iconsDir に同じ名前があればそちら。
 * 個人用は水色、仕事用（エンジンの既定）は紫の版下。
 */
function ogCardSource(name) {
  if (ICONS_DIR) {
    const override = path.join(ICONS_DIR, name);
    if (existsSync(override)) return override;
  }
  return path.join(ENGINE, 'assets', name);
}

/**
 * ページが自分で <link rel="apple-touch-icon" href="相対パス.png"> を持っていれば、その画像を
 * /icons/pages/<中身のハッシュ>.png へ写して href を書き換える。
 *
 * 宣言が無いページは、ホーム画面に追加すると共有くんのアイコン（ルートの apple-touch-icon.png）になり、
 * 問題集のようにホーム画面アプリとして使うページが共有くんと見分けられない（2026-11-01 実機報告）。
 * 置き場を /icons/ にするのは、ホーム画面に追加する処理が Cookie を持たないことがあり、
 * 認証の内側（/pages/<slug>/）だとアイコンが 302 になって作られないため（README「アイコンを認証の内側へ戻さない」）。
 */
function hoistTouchIcon(html, srcDir) {
  const linkRe = /<link\b(?=[^>]*\brel\s*=\s*["']apple-touch-icon["'])[^>]*>/i;
  const link = html.match(linkRe)?.[0];
  const href = link?.match(/\bhref\s*=\s*(["'])(.*?)\1/i)?.[2];
  if (!href || /^(https?:|data:|\/)/i.test(href)) return { html, touchIcon: null };
  const abs = path.resolve(srcDir, href);
  if (!abs.startsWith(REPO_BASE + path.sep) || path.extname(abs).toLowerCase() !== '.png' || !existsSync(abs)) {
    return { html, touchIcon: null, problem: `apple-touch-icon "${href}" が見つからないか PNG ではありません` };
  }
  const url = `/icons/pages/${createHash('sha256').update(readFileSync(abs)).digest('hex').slice(0, 16)}.png`;
  return { html: html.replace(link, link.replace(href, url)), touchIcon: { abs, url } };
}

function injectNoindex(html) {
  if (/<meta[^>]+name\s*=\s*["']robots["']/i.test(html)) return html;
  const tag = '\n<meta name="robots" content="noindex, nofollow, noarchive">';
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (head) => head + tag);
  return tag + html;
}

/* ══ リンクプレビュー（OGP） ══════════════════════════════════════════
 *
 * Slack / Teams / X へURLを貼ったときのカードを作る。出す相手は公開経路
 * （/s/p/ と /public/）だけで、社内限定URLは CloudFront Function 側が
 * 中身を含まない固定のプレビューを返す（functions/auth.js）。
 *
 * og:image は認証なしで取れる場所に置くしかない（外部サービスが取りに来る）。
 * そのため実体は /og/<slug>-<12桁>.jpg とし、12桁は .share-salt を鍵にした
 * ハッシュにする。slug を知っていても画像URLは組み立てられない。
 */
const OG_SITE_NAME = '# HTML共有くん';
// カードを出すのは共有URLだけなので、画像も共有URLと同じドメインから配る
const OG_ORIGIN = SHARE_ORIGIN;
/**
 * リンクプレビューの画像は、全ページ共通の1枚だけ（2026-09-20 方針変更）。
 *
 * それまではページごとの冒頭キャプチャを撮っていたが、共有URLを発行するたびに
 * 撮る必要があり、画面から発行した場合は撮れず、しかも実際のカードは 120px 角前後まで
 * 縮んで中身が読めない——と割に合わなかった。版下は assets/og-card.html。
 *
 * ⚠️ ページ個別の画像へ戻さない。og:image が存在しないオブジェクトを指すと、
 *    S3 + OAC は 403 を返し、X はタイトルと説明を読めていても画像だけ落として
 *    カードを縮める。
 *    共通1枚なら「必ず 200 で返る」をタグを書く側で保証できる。
 */
const OG_CARD_IMAGE = 'card.jpg';
/**
 * タグに書く寸法は画像そのものから読む。
 * 正方形なのは、X と PC の Slack で小さいカードに収めるため。LINE にだけは関所（functions の ogImage）が
 * 横長の og/card-line.jpg を返す。LINE は寸法のタグを読まないので、タグは正方形の値でよい。
 */
const ogImageSize = () => jpegSize(readFileSync(ogCardSource('og-card.jpg')));

/**
 * og:image のURLへ付ける、中身から作った8桁。
 *
 * SNSは画像を「URL文字列」で覚える。ファイル名を据え置いて中身だけ差し替えると、
 * 撮り直しても古い画像を出し続ける。クエリを変えれば別リソース扱いになるので、
 * 相手のキャッシュの仕組みに関係なく必ず新しい画像が取られる。
 * ファイル名そのものを変えないのは、`s3 sync --delete` が旧ファイルを消して
 * 既存の投稿のカードが参照している画像まで失うため。
 */
/**
 * robots.txt。**クロールは許可する。**
 *
 * 検索インデックスからの除外は X-Robots-Tag と <meta name="robots"> が担っている。
 * ここで Disallow: / と書くと、検索エンジンだけでなく Slack / Teams / X のクローラーまで
 * 止まり、リンクプレビューが出なくなる（X は robots.txt を尊重すると明記している）。
 * しかも noindex はページを読まないと見えないので、Disallow は除外の役にも立たない。
 *
 * 置かないと CloudFront Function が Cognito のログインへ 302 し、クローラーは
 * robots.txt として HTML を受け取る。解釈は実装任せになるので、200 と text/plain で
 * はっきり「全部見てよい」と答える（2026-09-20、302 のまま運用していたのを直した）。
 */
const ROBOTS_TXT = [
  '# 検索インデックスからの除外は X-Robots-Tag と <meta name="robots"> で行っています。',
  '# クロール自体は止めません（止めるとリンクプレビューのクローラーまで巻き添えになります）。',
  'User-agent: *',
  'Allow: /',
  '',
].join('\n');

const ogVersionCache = new Map();
function ogVersion(...files) {
  const file = files.join('\n');
  if (ogVersionCache.has(file)) return ogVersionCache.get(file);
  let version = '';
  try {
    version = files.reduce((hash, f) => hash.update(readFileSync(f)), createHash('sha256')).digest('hex').slice(0, 8);
  } catch {
    version = '';
  }
  ogVersionCache.set(file, version);
  return version;
}

function attrEscape(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/** og:description に使う1文。ヒーローのリード文 → lead → 最初の段落の順に拾う。 */
function extractDescription(html, limit = 110) {
  const pick = (re) => {
    const m = html.match(re);
    if (!m) return '';
    return decodeEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  };
  const text =
    pick(/<p[^>]*class\s*=\s*["'][^"']*\bsub\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
    || pick(/<p[^>]*class\s*=\s*["'][^"']*\blead\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i)
    || pick(/<p(?![^>]*\bclass\s*=)[^>]*>([\s\S]*?)<\/p>/i);
  if (!text) return '';
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

/**
 * OGPタグは必ず <meta charset> の「後ろ」へ入れる。
 *
 * ⚠️ 他の inject と同じく head 直後へ積むと、日本語のタイトルと説明文が
 *    charset 宣言より前に出る。文字コードは先頭1024バイトまでに宣言する決まりなので、
 *    その前に日本語のバイト列が並ぶとクローラー側が文字化けを起こしうる
 *    （2026-09-19、実装直後の出力で charset が og タグ6行のぶん押し下げられて気づいた）。
 */
function insertAfterCharset(html, tags) {
  const charset = html.match(/<meta[^>]*charset[^>]*>/i);
  if (charset) return html.replace(charset[0], `${charset[0]}\n${tags}`);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (head) => `${head}\n${tags}`);
  return `${tags}\n${html}`;
}

/**
 * ページ1枚ぶんのOGPタグ。元HTMLが自前で og:title を持つ場合は触らない。
 *
 * ⚠️ og:url は書かない。期限付き共有URL（/s/p/...）と固定公開URL（/public/...）は
 *    同じHTMLを配るので、どちらか一方を正規URLとして名乗らせると、貼ったURLと
 *    カードのリンク先が食い違う。
 */
function injectOgp(html, { title }) {
  if (/<meta[^>]+property\s*=\s*["']og:title["']/i.test(html)) return html;
  const description = extractDescription(html);
  // ハッシュは site/ ではなく原本（assets/）から取る。site/og/ へのコピーは
  // ページの書き出しより後に走るので、site/ を見ると初回ビルドだけ ?v= が落ちる。
  const version = ogVersion(ogCardSource('og-card.jpg'), ogCardSource('og-card-line.jpg'));
  const imageUrl = `${OG_ORIGIN}/og/${OG_CARD_IMAGE}${version ? `?v=${version}` : ''}`;
  const size = ogImageSize();
  const tags = [
    '<meta property="og:type" content="article">',
    `<meta property="og:site_name" content="${attrEscape(OG_SITE_NAME)}">`,
    `<meta property="og:title" content="${attrEscape(title)}">`,
    description ? `<meta property="og:description" content="${attrEscape(description)}">` : '',
    `<meta property="og:image" content="${attrEscape(imageUrl)}">`,
    // 幅・高さ・型を添えると、画像を取りに行く前にカードの枠を確定できる。
    '<meta property="og:image:type" content="image/jpeg">',
    `<meta property="og:image:width" content="${size.width}">`,
    `<meta property="og:image:height" content="${size.height}">`,
    `<meta property="og:image:alt" content="${attrEscape(OG_SITE_NAME)}">`,
    // summary（小さいカード）。large_image にすると横長の大きなカードになる。
    // X は og:* へフォールバックする仕様だが、実測では twitter:* を明示したほうが安定する。
    '<meta name="twitter:card" content="summary">',
    `<meta name="twitter:title" content="${attrEscape(title)}">`,
    description ? `<meta name="twitter:description" content="${attrEscape(description)}">` : '',
    `<meta name="twitter:image" content="${attrEscape(imageUrl)}">`,
    `<meta name="twitter:image:alt" content="${attrEscape(OG_SITE_NAME)}">`,
  ].filter(Boolean).join('\n');
  return insertAfterCharset(html, tags);
}

/** 個別ページをiPhoneの画面端まで描画できるよう、viewport-fit=coverを必ず付ける。 */
function ensureViewportFitCover(html) {
  const viewportRe = /<meta\b(?=[^>]*\bname\s*=\s*["']viewport["'])[^>]*>/i;
  const existing = html.match(viewportRe)?.[0];
  if (existing) {
    if (/viewport-fit\s*=\s*cover/i.test(existing)) return html;
    const contentRe = /\bcontent\s*=\s*(["'])(.*?)\1/i;
    if (contentRe.test(existing)) {
      const updated = existing.replace(contentRe, (_match, quote, content) =>
        `content=${quote}${content.trim().replace(/,?\s*$/, '')}, viewport-fit=cover${quote}`);
      return html.replace(existing, updated);
    }
    return html.replace(existing, existing.replace(/\s*\/>?$/, ' content="width=device-width, initial-scale=1, viewport-fit=cover">'));
  }

  const tag = '\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">';
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (head) => head + tag);
  return tag + html;
}

/**
 * iOSのホーム画面からstandalone起動したときのステータスバーの扱い。
 *
 * ⚠️ status-bar-style を black-translucent へ戻さないこと。iOS 26 の Liquid Glass は、
 * ホーム画面WebアプリでWeb内容がステータスバー背面まで描かれていると、そのセーフエリアへ
 * プログレッシブぼかし（下へ35〜40pt伸びる）を敷く。CSSにもmetaにもopt-outが無いため、
 * 上端の青が常にぼやけて見えた（default にすると解消する）。
 * default ではWeb内容がステータスバーの下から始まり、その帯は theme-color で塗られる。
 * スマホではページへトップレベル遷移するので、シェル側（shell/*.html）と値を揃える。
 */
function ensureIOSStandaloneStatusBar(html) {
  const tags = [
    ['apple-mobile-web-app-capable', 'yes'],
    ['apple-mobile-web-app-status-bar-style', 'default'],
  ];
  let result = html;
  for (const [name, content] of tags) {
    const metaRe = new RegExp(`<meta\\b(?=[^>]*\\bname\\s*=\\s*["']${name}["'])[^>]*>`, 'i');
    const existing = result.match(metaRe)?.[0];
    const tag = `<meta name="${name}" content="${content}">`;
    if (existing) {
      result = result.replace(existing, tag);
    } else if (/<head[^>]*>/i.test(result)) {
      result = result.replace(/<head[^>]*>/i, (head) => `${head}\n${tag}`);
    } else {
      result = `${tag}\n${result}`;
    }
  }
  return result;
}

/** 配信ページの theme-color を共有くんの上端色へ揃える。
 *
 *  ⚠️ 実行時にJSで書き換えてはいけない。iOSのホーム画面Webアプリは
 *  「追加した時点のHTML」の theme-color で起動時の色を決めるので、JSでは間に合わず、
 *  ステータスバー領域だけ色が外れる。
 *  ページ側の宣言があっても上書きする。ページごとに違うと、画面を移った瞬間に
 *  Dynamic Island の色が変わって継ぎはぎに見えるため。 */
const SHELL_SAFE_TOP = THEME_TOP;
function ensureThemeColor(html) {
  const tag = `<meta name="theme-color" content="${SHELL_SAFE_TOP}">`;
  const existing = /<meta\b(?=[^>]*\bname\s*=\s*["']theme-color["'])[^>]*>/i;
  if (existing.test(html)) return html.replace(existing, tag);
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (head) => `${head}\n${tag}`);
  return `${tag}\n${html}`;
}

const PAGE_WIDEN_JS = readFileSync(path.join(ENGINE, 'shell', 'page-widen.js'), 'utf8').trim();
// 閉じタグを文字どおり含むと、HTMLの解析（script）か後段の置換（injectMobilePageShell の body）がそこで切れる
if (/<\/(script|body)/i.test(PAGE_WIDEN_JS)) throw new Error('shell/page-widen.js に script・body の閉じタグを書くと埋め込みが壊れます');
// 大きな図をクリックで窓いっぱいに広げる処理。data-zoom の付いた図があるページでだけ動く（shell/fig-zoom.js の冒頭）
const FIG_ZOOM_JS = readFileSync(path.join(ENGINE, 'shell', 'fig-zoom.js'), 'utf8').trim();
if (/<\/(script|body)/i.test(FIG_ZOOM_JS)) throw new Error('shell/fig-zoom.js に script・body の閉じタグを書くと埋め込みが壊れます');
// ローカルの置き場の「フォルダ名をコピー」ボタンの処理。data-copy のあるページにだけ埋め込む（shell/copy-name.js の冒頭）
const COPY_NAME_JS = readFileSync(path.join(ENGINE, 'shell', 'copy-name.js'), 'utf8').trim();
if (/<\/(script|body)/i.test(COPY_NAME_JS)) throw new Error('shell/copy-name.js に script・body の閉じタグを書くと埋め込みが壊れます');
/** すべての配信経路にSafari上端制御と、スマホ用の表・カレンダーの畳み込みを追加する。
 *
 *  表とカレンダーを本人ページ限定（injectMobilePageShell）にしないのは、共有相手も
 *  スマホで開くため。どちらの経路でも同じ読み心地にする。 */
function injectMobileStatus(html) {
  // ⚠️ ルート直下の1本を絶対パスで読む。ページへ同梱（相対パス）に戻さない。
  //    同梱していた頃は S3 のオブジェクトの62%がこの4本の複製で、publish のたびに
  //    その全件を走査していた。
  //    クエリ（?v=）は付けない。sw.js の SHELL_URLS がクエリなしで保存していて、
  //    cache.match は ignoreSearch を使わないため、付けるとオフラインで外れる。
  //    更新の即時反映は publish-sync.sh が no-store を付けて配ることで担保する。
  // 本文の幅を広げる処理だけは中身を埋め込む。最初の描画より前に動かすため（shell/page-widen.js の冒頭）
  // 図の拡大は data-zoom のあるページにだけ埋め込む（無いページを重くしない）
  const zoom = /\sdata-zoom[\s>=]/.test(html) ? `\n<script>${FIG_ZOOM_JS}</script>` : '';
  // ページが自前でコピーの処理を持っていれば二重に登録しない（押すたびに2回コピーされ、ラベルが戻らなくなる）
  const copy = /\sdata-copy=/.test(html) && !/querySelectorAll\(['"]\[data-copy\]/.test(html) ? `\n<script>${COPY_NAME_JS}</script>` : '';
  const tag = `\n<script>${PAGE_WIDEN_JS}</script>${zoom}${copy}`
    + '\n<script src="/mobile-status.js" defer></script>'
    + '\n<script src="/mobile-tables.js" defer></script>'
    + '\n<script src="/mobile-calendar.js" defer></script>'
    + '\n<script src="/pull-to-refresh.js" defer></script>';
  const withViewport = ensureThemeColor(
    ensureIOSStandaloneStatusBar(ensureViewportFitCover(html)),
  );
  // 速報版の印（page:preview が付ける）があるページには、本文の先頭へ帯を足す
  const staged = injectStageBanner(withViewport);
  if (/<\/body\s*>/i.test(staged)) return staged.replace(/<\/body\s*>/i, `${tag}\n</body>`);
  return staged + tag;
}

/** 本文URLを直に開いたときへ、共有くんの操作UI（ホーム・「…」）だけを戻す。
 *
 *  スクリプト側は画面幅では絞らず、iframe の中でだけ何もしない。PCでトップから
 *  開くと index.html が同じ操作を自前で重ねるため、二重にならないのはそのガードのおかげ。 */
function injectMobilePageShell(html, slug, account = 'work', { pin = false } = {}) {
  // page-list.js が一覧の見た目と描画の正本。defer は記述順に実行されるので先に置く。
  // data-account はページの持ち主。個人のページでは個人の一覧・表示設定を読む。
  // data-pin はスクロールしてもボタンを隠さない印（standalone: corners のアプリ型ページ）
  const tag = '\n<script src="/page-list.js" defer></script>'
    + `\n<script src="/mobile-page-shell.js" data-slug="${slug}" data-account="${account}"${pin ? ' data-pin="1"' : ''} defer></script>`;
  if (/<\/body\s*>/i.test(html)) return html.replace(/<\/body\s*>/i, `${tag}\n</body>`);
  return html + tag;
}

/** standalone: corners のページの <html> に印を付ける。ページ側の CSS・JS はこれを見て左右上の角を空ける */
/** 共有URLで配る写しから、本人だけが使う部分（<!--kyoyukun:owner-only--> と <!--/kyoyukun:owner-only--> の間）を消す。
 *  発表用HTMLの「置き場をコピー」が持つ手元のフォルダのパスのように、相手には意味が無く見せたくもない値を入れる */
function stripOwnerOnly(html) {
  return html.replace(/<!--kyoyukun:owner-only-->[\s\S]*?<!--\/kyoyukun:owner-only-->/g, '');
}

function markCorners(html) {
  return html.replace(/<html\b/i, '<html data-kyoyukun-corners');
}

/** ページ 1 件を <destDir>/index.html ＋ 参照アセットとして書き出す。
 *
 *  共通スクリプトは同梱しない（ルート直下の1本を絶対パスで読む。injectMobileStatus 参照）。 */
function emitPage(destDir, html, assets) {
  mkdirSync(destDir, { recursive: true });
  writeOutput(path.join(destDir, 'index.html'), html);
  for (const asset of assets) {
    copyOutput(asset.abs, path.join(destDir, asset.rel));
  }
}

/** 進行中の棚（shelf.yaml）の項目。ファイルが無ければ null（棚なし） */
function readShelfItems() {
  const file = path.join(ROOT, 'shelf.yaml');
  if (!existsSync(file)) return null;
  const raw = parseYaml(readFileSync(file, 'utf8')) ?? {};
  return Array.isArray(raw.items) ? raw.items : [];
}

/** 共有URLの署名を管理面の /sign に任せるか（画面へ署名鍵を配らない） */
const SERVER_SIGN = Boolean(instanceConfig().contentDomainName) && instanceConfig().shellVersion === 'next';

// ── ここから本処理 ───────────────────────────────────────────────────
const shareSalt = ensureSecret('.share-salt');
// 署名鍵。鍵を替えたインスタンスだけ .signing-key を持つ（instance.mjs の readSigningKey）。無ければ .share-salt と同じ。
// shareSalt は公開ページのURLの末尾とプレビュー画像の名前を決めるので、鍵を替えても値を変えない
const signingKey = (() => {
  for (const dir of [ROOT, MAIN_SECRET_DIR].filter(Boolean)) {
    const file = path.join(dir, '.signing-key');
    if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  }
  return shareSalt;
})();

// 1ページだけ作る回（scripts/page-put.mjs が使う）。台帳は読まず、渡された1件とテーマの定義だけで
// そのページのフォルダを site/ に作り、結果を JSON で書いて終わる。一覧・画面の部品・掃除には触らない。
//   MY_BRIEFS_ONLY_ENTRY  … {"entry": {path, slug, stream, …台帳の1行と同じ形}, "streams": {…}} の JSON
//   MY_BRIEFS_ONLY_RESULT … 結果を書くファイル
const ONLY = process.env.MY_BRIEFS_ONLY_ENTRY ? JSON.parse(process.env.MY_BRIEFS_ONLY_ENTRY) : null;
if (ONLY && !(ONLY.entry?.path && ONLY.entry?.slug && process.env.MY_BRIEFS_ONLY_RESULT)) {
  throw new Error('MY_BRIEFS_ONLY_ENTRY には entry.path と entry.slug、MY_BRIEFS_ONLY_RESULT には結果の書き先が要ります');
}
// 画面の部品だけ作る回（scripts/shell-put.mjs が使う）。台帳も一覧も読み書きせず、index.html・JS・アイコンなどを
// site/ に作り、書いたファイルの一覧を MY_BRIEFS_ONLY_RESULT へ書く。ページのフォルダと掃除には触らない。
const SHELL_ONLY = process.env.MY_BRIEFS_SHELL_ONLY === '1';
if (SHELL_ONLY && !process.env.MY_BRIEFS_ONLY_RESULT) throw new Error('MY_BRIEFS_SHELL_ONLY には MY_BRIEFS_ONLY_RESULT（結果の書き先）が要ります');
const config = SHELL_ONLY ? { pages: [], streams: {} } : ONLY
  ? { pages: [ONLY.entry], streams: ONLY.streams ?? {} }
  : (parseYaml(readFileSync(path.join(ROOT, 'pages.yaml'), 'utf8')) ?? {});
const entries = [];
{
  // 2台の端末で同じページを足して合流すると、同じ行が2つになり一覧に2回載る。path と slug が同じ行は1行目だけを使う
  // （同じ path を slug を変えて2回載せるのは、公開用と社内限定用を分けるときの正しい書き方なので残す）
  const seenRows = new Set();
  const dupPaths = [];
  for (const entry of Array.isArray(config.pages) ? config.pages.filter(Boolean) : []) {
    const key = typeof entry === 'object' && entry.path ? `${entry.path}\u0000${entry.slug ?? ''}` : null;
    if (key && seenRows.has(key)) { dupPaths.push(entry.path); continue; }
    if (key) seenRows.add(key);
    entries.push(entry);
  }
  if (dupPaths.length > 0) problems.push(`pages.yaml に path と slug が同じ行が2つ以上あります（1行目だけを使います。重複の行を消してください）: ${dupPaths.join(' / ')}`);
}
/**
 * テーマの定義。値は { label: 一覧の見出し, chip: 進行中チップの短い名前 }。
 * 旧形式の文字列（見出しだけ）も読めるが、chip が無いと publish のたびに警告する。
 */
const streamDefs = (config.streams && typeof config.streams === 'object') ? config.streams : {};
/** テーマキー → 見出しに出す日本語名。未登録ならキーをそのまま見出しにする */
const streamLabels = Object.fromEntries(Object.entries(streamDefs).map(([key, def]) =>
  [key, String((def && typeof def === 'object') ? (def.label ?? key) : def)]));
/** テーマキー → 進行中チップに出す短い名前 */
const streamChips = Object.fromEntries(Object.entries(streamDefs)
  .filter(([, def]) => def && typeof def === 'object' && def.chip)
  .map(([key, def]) => [key, String(def.chip)]));
/**
 * テーマキー → どちらのアカウントの一覧に出すか。account: me と書いたテーマは個人アドレスで
 * ログインしたときの一覧（/me/）に出る。書いていなければ仕事（会社アドレス）。
 * account: both は仕事・個人の両方の一覧に出す（資格・コミュニティ・公開登壇など、業務の機密を含まないもの）。
 * 実体は仕事の置き場所（pages/）に1つだけ置き、関所がどちらのログインでも通す
 */
const ACCOUNT_VALUES = new Set(['work', 'me', 'both']);
const streamAccounts = Object.fromEntries(Object.entries(streamDefs)
  .filter(([, def]) => def && typeof def === 'object' && def.account != null)
  .map(([key, def]) => [key, String(def.account)]));
for (const [key, value] of Object.entries(streamAccounts)) {
  if (!ACCOUNT_VALUES.has(value)) {
    problems.push(`streams: ${key} の account "${value}" は不正です（work か me か both）。仕事の一覧に出します`);
    delete streamAccounts[key];
  }
}
const streamAccount = (key) => streamAccounts[key] ?? 'work';
/** テーマキー → 期限の一覧。dues を書いたテーマだけが入る（空配列＝期限なしと確認済み） */
const streamDueDefs = {};
for (const [key, def] of Object.entries(streamDefs)) {
  const { declared, dues, errors } = parseDues(def);
  if (errors.length > 0) {
    problems.push(`streams: ${key} の dues に日付として読めない値があります（YYYY-MM-DD で書く）: ${errors.join(' / ')}`);
  }
  if (declared) streamDueDefs[key] = dues;
}

if (entries.length === 0 && !SHELL_ONLY) {
  console.log('⚠️  pages.yaml に 1件も登録されていません。空のダッシュボードを生成します。');
}

// 共有の期限・保持期限の判定に使う「今日」（JST）
const BUILD_TODAY = jstToday();
/** until を過ぎて今回止めた共有・keep の見直し日を過ぎた共有 */
const expiredShares = [];
const reviewDueShares = [];

// 別の共有くん（instance.json の otherSiteRepo）に正本があるページと account: me のページは、このインスタンスでは作らない。
// 1つのページを両方のサイトへ出さないため。
const PERSONAL_REPO = otherSiteRepo();
const movedToPersonal = [];
// 台帳にあるのに手元にファイルが無いページ。もう1台の Mac やクラウドのように、生成物（.gitignore の発表用HTMLなど）や
// commit 前の HTML を持たない場所で publish すると、ここに入る。publish-sync.sh はこの一覧を .missing-sources から読み、
// S3 の本体を --delete の対象から外す（2026-11-28、Mac にしか無い発表用HTMLが別の場所の publish で消え、URL が AccessDenied になった）。
const missingSources = [];

// 1周目: 実ファイルを解決して基本情報を集める
const resolved = [];
for (const entry of entries) {
  const relPath = typeof entry === 'string' ? entry : entry.path;
  if (!relPath) {
    problems.push('path の無いエントリを飛ばしました');
    continue;
  }
  const absPath = path.resolve(REPO_BASE, relPath);
  if (!absPath.startsWith(REPO_BASE + path.sep)) {
    problems.push(`${relPath}: ${REPO_BASE} の外を指しているので飛ばしました`);
    continue;
  }
  if (!existsSync(absPath)) {
    problems.push(`${relPath}: ファイルが見つかりません`);
    missingSources.push({
      relPath,
      slug: typeof entry === 'object' && typeof entry.slug === 'string' && entry.slug.trim() ? sanitize(entry.slug.trim()) : null,
    });
    continue;
  }
  if (PERSONAL_REPO && realpathSync(absPath).startsWith(PERSONAL_REPO + path.sep)) {
    movedToPersonal.push(relPath);
    continue;
  }
  if (CONTENT_ROOTS && !insideRoots(realpathSync(absPath))) {
    problems.push(`${relPath}: 実体が contentRoots の外にあるので飛ばしました`);
    continue;
  }
  const stale = staleGeneratedReason(absPath);
  if (stale) {
    // 見つからないページと同じく、前に載せた版を S3 に残す（publish-sync.sh が .missing-sources を見て消さない）
    problems.push(`${relPath}: ${stale}`);
    missingSources.push({
      relPath,
      slug: typeof entry === 'object' && typeof entry.slug === 'string' && entry.slug.trim() ? sanitize(entry.slug.trim()) : null,
    });
    continue;
  }

  const rawHtml = readFileSync(absPath, 'utf8');
  const hoisted = hoistTouchIcon(
    CONTENT_ROOTS ? embedOutsideRefs(rawHtml, path.dirname(absPath), relPath) : rawHtml,
    path.dirname(absPath),
  );
  if (hoisted.problem) problems.push(`${relPath}: ${hoisted.problem}`);
  const html = hoisted.html;
  const options = typeof entry === 'string' ? {} : entry;
  const base = path.basename(absPath, path.extname(absPath));
  const { assets: found, unresolved: refsLeft } = inspectRefs(html, path.dirname(absPath));
  // contentRoots を書いたインスタンスでは、同梱物もシンボリックリンクの先まで範囲内かを確かめる
  const assets = CONTENT_ROOTS ? found.filter((asset) => insideRoots(realpathSync(asset.abs))) : found;
  if (assets.length < found.length) {
    problems.push(`${relPath}: contentRoots の外を指すので配信しません: ${found.filter((a) => !assets.includes(a)).map((a) => a.rel).join(', ')}`);
  }
  // 書き換えたアイコンの絶対パスは /icons/pages/ へ別に写すので、同梱漏れとして数えない
  const unresolved = refsLeft.filter((u) => u !== hoisted.touchIcon?.url);

  // share: true   → 社内 IP からだけ見える（/shared/）
  // share: public → URL を知っていれば誰でも見える（/public/）
  let shareMode = null;
  if (options.share === true) {
    if (internalSharing()) shareMode = 'internal';
    else problems.push(`${relPath}: このインスタンスは社内IPを持たないので share: true（社内限定）は使えません。共有しません`);
  } else if (options.share === 'public') shareMode = 'public';
  else if (options.share != null && options.share !== false) {
    problems.push(`${relPath}: share の値 "${options.share}" は不正です（true か public）。共有しません`);
  }
  // 共有には期限（until）か見直し日（keep）が必須。until を過ぎたら自動で止める（retention.mjs）
  const until = dateOption(options.until);
  const keep = dateOption(options.keep);
  if (keep === undefined) problems.push(`${relPath}: keep の値 "${options.keep}" は日付として読めません（YYYY-MM-DD）`);
  {
    const decision = decideShare({ shareMode, until, keep, today: BUILD_TODAY });
    if (decision.problem) problems.push(`${relPath}: ${decision.problem}`);
    if (decision.expired) expiredShares.push(`${relPath}（until ${until}）`);
    if (decision.reviewDue) reviewDueShares.push(`${relPath}（keep ${keep}）`);
    shareMode = decision.shareMode;
  }

  // standalone: true → 共有くんの操作UIを一切載せない「単体ページ」として配信する。
  // 自前の固定ヘッダーを持つWebアプリ（スマホゲラなど）は、フローティングボタンが
  // 自前の操作へ重なり、上端の色合わせも自前ヘッダーへ余白を足してしまう。
  // standalone: corners → 上端の色合わせは載せず、左上のホームと右上の「…」だけを重ねる（隠さず出したまま）。
  // パワポ映すマンの発表用HTMLのように、自前の帯を持つが共有URLの発行やホームへの導線は要るページ用。
  // ページの <html> に data-kyoyukun-corners を付けるので、ページ側はそれを見て左右上の角を空ける。
  const standalone = options.standalone === true || options.standalone === 'corners';
  const corners = options.standalone === 'corners';
  if (options.standalone != null && typeof options.standalone !== 'boolean' && !corners) {
    problems.push(
      `${relPath}: standalone の値 "${options.standalone}" は不正です（true・false・corners のどれか）。共有くんのUIを載せます`,
    );
  }

  const stream = options.stream ?? themeOf(relPath);
  // ページの account はテーマより優先する（テーマは仕事だが、この1枚だけ個人に出す、など）
  let account = options.account != null ? String(options.account) : streamAccount(stream);
  if (!ACCOUNT_VALUES.has(account)) {
    problems.push(`${relPath}: account の値 "${options.account}" は不正です（work か me か both）。仕事の一覧に出します`);
    account = 'work';
  }
  if (account === 'me') {
    movedToPersonal.push(relPath);
    continue;
  }
  // ラベル未登録のキーは、1周目のあとで仮の見出しに置き換える（下の unlabeledNow）。publish のたびに気づけるよう警告もする。
  if (!Object.hasOwn(streamLabels, stream)) {
    unlabeledStreams.set(stream, (unlabeledStreams.get(stream) ?? 0) + 1);
  } else if (!streamChips[stream]) {
    chiplessStreams.add(stream);
  } else if (chipWidth(streamChips[stream]) > CHIP_MAX_WIDTH) {
    longChipStreams.add(stream);
  }

  const mtime = lastModified(absPath);
  // 直近1時間に書き換えたページだけ体裁を検査する。止めずに publish 出力の最後へ警告として出す
  // （検査は0.3秒でトークンも使わない。止める形にすると直しの往復が増えて publish が遅くなるので警告に留める）
  // 単体ページ（standalone: true。発表用HTMLのようなアプリ型のページ）は報告ページの体裁を持たないので検査しない
  if (mtime >= STYLE_SINCE && !standalone) {
    const { errors } = briefIssues(rawHtml, absPath);
    if (errors.length > 0) styleIssuesNow.push({ relPath, errors });
  } else if (mtime >= STYLE_SINCE) {
    // 単体ページ（アプリ型）でも、IT用語を造語に置き換えた文言だけは検査する。体裁の検査から外れていたため、
    // 解説アプリの造語が検査を素通りして本人に見つかった（2026-11-26）
    const errors = coinedTermErrors(rawHtml);
    if (errors.length > 0) styleIssuesNow.push({ relPath, errors });
  }
  if (!htmlsByStream.has(stream)) htmlsByStream.set(stream, []);
  htmlsByStream.get(stream).push({ date: mtime, html });

  resolved.push({
    relPath,
    // ファイルを移したときは movedFrom に旧パスを書く。slug と共有URLのハッシュを旧パスのまま引き継ぐ
    movedFrom: typeof entry === 'object' && typeof entry.movedFrom === 'string' ? entry.movedFrom : null,
    // slug: を書いたページはその値を使う（別の共有くんから移したページの URL を保つため）。前回の slug があればそちらが優先
    explicitSlug: typeof options.slug === 'string' && options.slug.trim() ? sanitize(options.slug.trim()) : null,
    html: injectNoindex(html),
    base,
    assets,
    shareMode,
    standalone,
    corners,
    touchIcon: hoisted.touchIcon,
    until: until || null,
    keep: keep || null,
    // 期限付き共有URL（/s/）を個別に止める。関所が KeyValueStore の rv:<slug> を引いて拒否する
    revoke: options.revoke === true,
    // 期限切れの共有URLを配ったURLのまま延ばす（scripts/share-extension.mjs。関所が ex:<範囲>:<元の期限>:<slug> を引く）
    extend: typeof options.extend === 'string' ? options.extend : null,
    // スライド・ゲラ・しおり・下書きは一覧で見分けられるよう題の頭に印の絵文字を付ける（scripts/title-mark.mjs）
    title: markTitle(options.title ?? extractTitle(html, base), relPath, rawHtml),
    // 題を台帳（または meta・引数）で指定したページ。載せ直すときに <title> へ戻さないための印
    titleSet: options.title != null,
    repository: repositoryOf(relPath),
    stream,
    account,
    date: mtime,
  });

  const brokenAssets = unresolved.filter((u) =>
    ASSET_EXT.has(path.extname(u.split('#')[0].split('?')[0]).toLowerCase()),
  );
  if (brokenAssets.length > 0) {
    problems.push(`${relPath}: 画像等 ${brokenAssets.join(', ')} を配信できません（表示が崩れます）`);
  }
  const deadLinks = unresolved.length - brokenAssets.length;
  if (deadLinks > 0) {
    notes.push(`${relPath}: ソース等へのローカルリンク ${deadLinks} 件は開けません（表示自体は正常）`);
  }
}

// streams: に見出しが無いテーマは、キー（`copilot-cowork` のような小文字の識別子）を一覧へ出さず、
// そのテーマで一番古いページの題名（「｜」より前）を仮の見出しにする。一番古いページを選ぶのは、
// ページを足すたびに見出しが変わらないようにするため。警告は残すので、正式な名前は streams: に書く。
const unlabeledNow = [];
{
  const justNow = new Date(Date.now() - 60 * 60e3).toISOString();
  for (const { key, label, items } of applyStreamNames(resolved, streamLabels, streamChips)) {
    if (items.some((i) => i.date >= justNow)) unlabeledNow.push(`${key}（仮の見出し「${label}」）`);
  }
}

// 2周目: slug を決める。
// 重複判定は「ASCII 化したあとの slug」で行う。日本語ファイル名は ASCII 化で
// 潰れるため（例: ...-花壇-AI相談会-種まきの計画 と
// ...-花壇-AI相談会-水やりの記録 はどちらも 2026-07-ai になる）、
// 元のファイル名で数えると衝突を検出できない。
//
// ⚠️ 不変条件：一度あるページに割り当てた slug は、二度と変えない・他のページへ渡さない。
// 期限付き共有URLは HMAC("<公開範囲>:<期限>:<slug>") で slug 文字列そのものに署名しているため、
// slug が動くと発行済みURLが即死し、slug が別ページへ移ると**そのURLが別案件の資料を配る**。
// どちらも、違う題のページが同じ slug になると起きる。
//
// 旧実装は「衝突したら全員にハッシュを付ける」だったので、後から同名ファイルが1件増えるだけで
// 既に公開済みのページの slug が変わっていた。到着順で URL が壊れる設計だったのが原因。
const slugCount = new Map();
for (const item of resolved) {
  item.baseSlug = sanitize(item.base);
  slugCount.set(item.baseSlug, (slugCount.get(item.baseSlug) ?? 0) + 1);
}

// 前回のビルド結果を「誰がどの slug を持っているか」の台帳として読む。
// 仕事と個人の一覧は slug を1つの名前空間で持つ（ページが仕事⇔個人を移っても slug は変わらない）。
const previousSlugBySource = new Map();
for (const file of ONLY || SHELL_ONLY ? [] : [path.join(SITE, 'manifest.json'), path.join(SITE, 'me', 'manifest.json')]) {
  try {
    const prev = JSON.parse(readFileSync(file, 'utf8'));
    // 保管庫へ移したページも slug を持ち続ける（戻したときに同じURLへ戻すため）
    for (const page of [...(prev.pages ?? []), ...(prev.archived ?? [])]) {
      if (page.slug && page.source) previousSlugBySource.set(page.source, page.slug);
    }
  } catch {
    // 初回ビルド、または manifest が無い環境。台帳が空でも下のロジックは成立する。
  }
}

/** 前回のビルドで保管庫にあったページ（今回新たに移したものを数えるため） */
const previousArchivedSources = new Set();
try {
  for (const page of JSON.parse(readFileSync(path.join(SITE, 'manifest.json'), 'utf8')).archived ?? []) {
    previousArchivedSources.add(page.source);
  }
} catch { /* 初回 */ }

const claimedSlugs = new Set();
// ① 既に公開されているページは、前回の slug をそのまま持ち越す（衝突の有無に関わらず）
for (const item of resolved) {
  const kept = previousSlugBySource.get(item.relPath) ?? (item.movedFrom && previousSlugBySource.get(item.movedFrom));
  if (kept) {
    item.slug = kept;
    claimedSlugs.add(kept);
  }
}
// ② 新規ページだけが slug を取りに行く。素の slug が空いていなければハッシュ付きにする。
//    同一ビルド内で新規同士がぶつかったときは relPath の辞書順で決める（実行順に依存させない）
//    slug: を書いたページは、ほかの新規ページより先にその値を取る
for (const item of resolved) {
  if (item.slug || !item.explicitSlug) continue;
  if (claimedSlugs.has(item.explicitSlug)) {
    problems.push(`${item.relPath}: slug "${item.explicitSlug}" は別のページが使っています。ファイル名から決めます`);
    continue;
  }
  item.slug = item.explicitSlug;
  claimedSlugs.add(item.slug);
}
for (const item of [...resolved].sort((a, b) => a.relPath.localeCompare(b.relPath))) {
  if (item.slug) continue;
  const hashed = `${item.baseSlug}-${shortHash(item.relPath).slice(0, 6)}`;
  item.slug = claimedSlugs.has(item.baseSlug) ? hashed : item.baseSlug;
  claimedSlugs.add(item.slug);
}
// ③ 安全網：slug が別ソースへ移っていないかを台帳と突き合わせる。
//    ①②が正しければ発火しないが、発火したときは発行済みURLが別案件を配る状態なので必ず止める。
{
  const previousSourceBySlug = new Map();
  for (const [source, slug] of previousSlugBySource) previousSourceBySlug.set(slug, source);
  const remapped = resolved
    .filter((item) => {
      const before = previousSourceBySlug.get(item.slug);
      return before && before !== item.relPath && before !== item.movedFrom;
    })
    .map((item) => `  ${item.slug}
    前回: ${previousSourceBySlug.get(item.slug)}
    今回: ${item.relPath}`);
  if (remapped.length) {
    throw new Error(
      `slug が別のページへ移っています。発行済みの共有URLが別案件の資料を配る状態です。\n`
      + `${remapped.join('\n')}\n`
      + `対処: 今回そのファイル名を使い始めた側をリネームしてください`
      + `（案件を表す接頭辞を付ける。例 meeting-notes-2026-08-31.html → client-a-meeting-notes-2026-08-31.html）`,
    );
  }
}
// ④ ファイル名の衝突自体は設計の匂いなので、毎回見えるところへ出す
for (const [baseSlug, count] of slugCount) {
  if (count > 1) {
    const paths = resolved.filter((i) => i.baseSlug === baseSlug).map((i) => i.relPath);
    notes.push(
      `ファイル名が衝突しています（slug: ${baseSlug} が ${count} 件）。`
      + `案件を表す接頭辞を付けてリネームしてください: ${paths.join(' / ')}`,
    );
  }
}

for (const item of resolved) {
  item.shareDir = item.shareMode
    // publicSlugUrls のインスタンスは、公開ページを /public/<slug>/ に置く（旧 html-share の URL を保つ）
    ? (PUBLIC_SLUG_URLS && item.shareMode === 'public'
      ? item.slug
      : `${item.slug}-${shortHash(shareSalt, item.movedFrom ?? item.relPath).slice(0, 8)}`)
    : null;
  // 公開レベルを変えても URL のハッシュ部分は変わらない（親ディレクトリだけ移る）
  item.shareRoot = item.shareMode === 'public' ? 'public' : 'shared';
}

// 保持期限：更新から RETAIN_DAYS 日を過ぎ、続ける理由が無いページは配信から外して保管庫へ。
// 材料（スター・押しピン・最終閲覧日）は scripts/retention-state.mjs が書く .retention-state.json。
// 無い・古いときは1件も外さない（使っているページを消さないため）
const retentionNotes = [];
{
  const stateFile = path.join(ROOT, '.retention-state.json');
  let state = null;
  try { state = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* 初回は無い */ }
  if (ONLY) {
    // 載せ直したページは配信へ戻す（保管庫の判定はしない）
  } else if (process.env.MY_BRIEFS_RETENTION === 'off') {
    retentionNotes.push('保管庫への移動を止めています（MY_BRIEFS_RETENTION=off）');
  } else if (!stateIsFresh(state)) {
    retentionNotes.push('保管庫への移動を見送りました（.retention-state.json が無いか古い。npm run retention:state で作り直す）');
  } else if (!logsCoverRecent(state)) {
    retentionNotes.push(`保管庫への移動を見送りました（アクセスログが ${state.logsSince?.slice(0, 10) ?? '未取得'} からで、直近${RECENT_DAYS}日の閲覧をまだ判定できない）`);
  } else {
    const shelfStreams = new Set(state.shelfAdded ?? []);
    try {
      const shelfDoc = parseYaml(readFileSync(path.join(ROOT, 'shelf.yaml'), 'utf8')) ?? {};
      for (const item of shelfDoc.items ?? []) if (item?.stream && !item.done) shelfStreams.add(item.stream);
    } catch { /* 棚が無くても判定はできる */ }
    const ctx = {
      today: BUILD_TODAY,
      starred: new Set(state.starredSources ?? []),
      shelfStreams,
      lastOpened: state.lastOpened ?? {},
      signedUntil: state.signedUntil ?? {},
    };
    for (const item of resolved) item.archived = keepReason(item, ctx) === null;
  }
}
const archivedItems = resolved.filter((item) => item.archived);
const liveItems = resolved.filter((item) => !item.archived);
// 元HTMLが git 管理外（tmp/ など）のページは、保管庫へ移すと手元の元ファイルが消えたときに戻せない。
// 配信用に組んだ HTML を .archive/<slug>.html へ写しておく（コミットしない）
{
  const byRepo = new Map();
  for (const item of archivedItems) {
    const [repo, ...rest] = item.relPath.split('/');
    if (!byRepo.has(repo)) byRepo.set(repo, []);
    byRepo.get(repo).push({ item, rel: rest.join('/') });
  }
  const archiveDir = path.join(ROOT, '.archive');
  for (const [repo, list] of byRepo) {
    let ignored = new Set();
    try {
      const out = execFileSync('git', ['-C', path.join(REPO_BASE, repo), 'check-ignore', '--stdin'],
        { input: list.map((x) => x.rel).join('\n'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      ignored = new Set(out.split('\n').filter(Boolean));
    } catch { /* 1件も当たらないと終了コード1になる */ }
    for (const { item, rel } of list) {
      if (!ignored.has(rel)) continue;
      mkdirSync(archiveDir, { recursive: true });
      const dest = path.join(archiveDir, `${item.slug}.html`);
      if (!existsSync(dest) || readFileSync(dest, 'utf8') !== item.html) writeFileSync(dest, item.html);
    }
  }
}

// 出力
// 全消しはしない。既存ファイルはそのまま残し、中身が変わったものだけ書き換えて、
// 最後に pruneStale() で今回書かなかった残骸を消す（更新時刻を無駄に進めないため）。
mkdirSync(SITE, { recursive: true });

for (const item of liveItems) {
  if (item.touchIcon) copyOutput(item.touchIcon.abs, path.join(SITE, ...item.touchIcon.url.split('/')));
  const ogpHtml = injectOgp(LINK_STYLE ? linkPageStyle(item.html, PAGE_STYLE).html : item.html, item);
  const pageHtml = item.standalone ? ogpHtml : injectMobileStatus(ogpHtml);
  // スマホでは全ページをトップレベル表示するため、本人用HTMLには
  // 共有くんのフローティング操作を必ず追加する。PCでも本文URLを直に開いた場合は
  // 同じ操作が出る（iframe 経由のときだけスクリプト側が黙る）。
  const ownerHtml = item.corners
    ? injectMobilePageShell(markCorners(pageHtml), item.slug, item.account, { pin: true })
    : item.standalone ? pageHtml : injectMobilePageShell(pageHtml, item.slug, item.account);
  // 個人のページは /me/pages/ に置き、CloudFront Function が個人アドレスのログインでだけ通す
  emitPage(path.join(SITE, ...(item.account === 'me' ? ['me'] : []), 'pages', item.slug), ownerHtml, item.assets);
  if (item.shareDir) {
    emitPage(path.join(SITE, item.shareRoot, item.shareDir), stripOwnerOnly(pageHtml), item.assets);
  }
}

if (ONLY) {
  const item = resolved[0];
  if (!item) throw new Error(`ページを作れませんでした: ${problems.join(' / ') || ONLY.entry.path}`);
  if (item.slug !== sanitize(String(ONLY.entry.slug))) throw new Error(`slug が渡した値と違います（${item.slug}）`);
  const dirs = [[...(item.account === 'me' ? ['me'] : []), 'pages', item.slug].join('/')];
  if (item.shareDir) dirs.push(`${item.shareRoot}/${item.shareDir}`);
  writeFileSync(process.env.MY_BRIEFS_ONLY_RESULT, `${JSON.stringify({
    page: toIndex({ liveItems: [item], archivedItems: [], streamDefs: {} }).pages[0],
    dirs,
    files: [...emitted].sort(),
    touchIcon: item.touchIcon?.url ?? null,
    problems,
    notes,
  }, null, 2)}\n`);
  process.exit(0);
}

// 新しい順。同じ時刻のページは slug の順（索引には台帳の行の順が無いので、並びを項目だけで決められる形にする）
const newestFirst = (a, b) => b.date.localeCompare(a.date) || a.slug.localeCompare(b.slug);
resolved.sort(newestFirst);
// liveItems / archivedItems は上で resolved から切り出した別の配列なので、同じ順に並べ直す。
// 一覧の画面は manifest の並び順どおりにテーマを日付で区切るため、ここが崩れると今日のテーマが下へ散らばる
for (const list of [liveItems, archivedItems]) list.sort(newestFirst);


const todayJst = jstToday();
// 一覧の組み立ては manifest-build.mjs（索引から一覧を作る配送と同じ関数）
const manifestInput = {
  liveItems, archivedItems, streamKeys: Object.keys(streamDefs), streamDueDefs, streamAccount,
  shelfItems: readShelfItems(), today: todayJst,
};
// 一覧・索引の項目・持ち主の対応表は、台帳から作る回だけ書く（画面の部品だけ作る回は触らない）
if (!SHELL_ONLY) {
const manifest = buildManifest({ ...manifestInput, account: 'work', generatedAt: new Date().toISOString() });
const meManifest = buildManifest({ ...manifestInput, account: 'me', generatedAt: new Date().toISOString() });
writeOutput(path.join(SITE, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
writeOutput(path.join(SITE, 'me', 'manifest.json'), `${JSON.stringify(meManifest, null, 2)}\n`);
// 画面が読む一覧（保管庫を抜いた list.json と、保管庫だけの archive.json）。manifest.json は台帳として残す
writeManifestViews(SITE, writeOutput, { compact: instanceConfig().shellVersion === 'next' });
// 索引の項目（台帳をやめたあとの正本の形）。site/ の外に置く（配信しない）。scripts/test-index-parity.mjs が、
// この項目だけから一覧を作り直して上の manifest.json と一致するかを確かめる
{
  const indexFile = path.join(ROOT, '.index-items.json');
  const next = `${JSON.stringify(toIndex({ liveItems, archivedItems, streamDefs }))}\n`;
  if (!existsSync(indexFile) || readFileSync(indexFile, 'utf8') !== next) writeFileSync(indexFile, next);
}
// 持ち主の対応表の元。site/ の外に置く（配信しない）。scripts/sync-owners.mjs が KeyValueStore へ写す
{
  const ownersFile = path.join(ROOT, '.page-owners.json');
  const slugsOf = (value) => liveItems.filter((item) => item.account === value).map((item) => item.slug).sort();
  const revoked = liveItems.filter((item) => item.revoke).map((item) => item.slug).sort();
  // 延ばした期限は日をまたいで切れるので、ビルドのたびに期限の過ぎたものを落とす
  const extended = liveItems.flatMap((item) => (item.extend ? liveExtensionEntries(item.extend, item.slug) : []))
    .sort(([a], [b]) => a.localeCompare(b));
  const next = `${JSON.stringify({ me: slugsOf('me'), both: slugsOf('both'), revoked, extended }, null, 2)}\n`;
  if (!existsSync(ownersFile) || readFileSync(ownersFile, 'utf8') !== next) writeFileSync(ownersFile, next);
}
}
// 画面が共有URLに署名するための鍵。閲覧面を分けて新しい画面を使うインスタンスは、署名を管理面の /sign に頼むので
// 鍵を配らない（前に配ったファイルを空の内容で上書きする）。それ以外は今までどおり、ログイン済みの画面だけが読む。
writeSecretOutput(
  path.join(SITE, 'share-config.json'),
  `${JSON.stringify(SERVER_SIGN ? {} : { shareSigningKey: signingKey }, null, 2)}\n`,
);
writeOutput(path.join(SITE, 'index.html'), readShell('index.html'));
// 個人アドレスの一覧の入口。画面は仕事と同じ1枚で、<html data-account="me"> の印で表示設定の保存先が変わる。
// URL は同じ /（関所がいま見ている側を判定して me/index.html を返す）。見た目は仕事と同じ（色は青で統一）
{
  let meShell = readShell('index.html');
  for (const [from, to] of [
    ['<html lang="ja">', '<html lang="ja" data-account="me">'],
  ]) {
    if (!meShell.includes(from)) throw new Error(`個人の一覧の入口を作れません。shell/index.html に ${from} がありません`);
    meShell = meShell.replace(from, to);
  }
  writeOutput(path.join(SITE, 'me', 'index.html'), meShell);
}
mkdirSync(path.join(SITE, 'review'), { recursive: true });
writeOutput(path.join(SITE, 'review', 'index.html'), readShell('review.html'));
mkdirSync(path.join(SITE, 'memo'), { recursive: true });
writeOutput(path.join(SITE, 'memo', 'index.html'), readShell('memo.html'));
if (instanceConfig().appsDashboard) {
  writeOutput(path.join(SITE, 'apps', 'index.html'), readShell('apps.html'));
  // アプリの画面の画像とアイコン（どれも公開済みの画面から作った物。本人限定のページの題が写る画像は置かない）
  const assets = path.join(INSTANCE_DIR, 'apps-assets');
  if (existsSync(assets)) copyTreeOutput(assets, path.join(SITE, 'apps', 'assets'));
}
// 新しい玄関（試し版）。instance.json の nextDoor が true のときだけ /next/ に出す。
// ルーチンとセッションの状況は Mac が5分おきに書く .next-status.json（インスタンス直下）を写す。
// ここで写さないと、掃除（pruneStale）と --delete の同期が S3 の status.json を次の書き出しまで消す
if (instanceConfig().nextDoor) {
  writeOutput(path.join(SITE, 'next', 'index.html'), readShell('next.html'));
  const nextStatus = path.join(INSTANCE_DIR, '.next-status.json');
  if (existsSync(nextStatus)) copyOutput(nextStatus, path.join(SITE, 'next', 'status.json'));
}

// ブラウザのタブと、ホーム画面へ追加したときのアイコン。
// iconsDir を書いたインスタンスは、同じ名前のファイルだけ差し替える（個人用は水色、エンジンの既定は仕事用の紫）。
// 一度 shell の版を書いてから上書きすると毎回更新時刻が進み、publish が送り直すので、最初から差し替え後を書く
if (ICONS_DIR) {
  for (const entry of readdirSync(path.join(ENGINE, 'shell', 'icons'), { withFileTypes: true })) {
    const dest = path.join(SITE, 'icons', entry.name);
    if (entry.isDirectory()) copyTreeOutput(path.join(ENGINE, 'shell', 'icons', entry.name), dest);
    else copyOutput(iconSource(entry.name), dest);
  }
} else {
  copyTreeOutput(path.join(ENGINE, 'shell', 'icons'), path.join(SITE, 'icons'));
}
// <link> が無くてもブラウザは /favicon.ico を直接取りに来るので、ルートにも置く。
copyOutput(iconSource('favicon.ico'), path.join(SITE, 'favicon.ico'));
// iPhone は <link rel="apple-touch-icon"> の無いページ（個別のページ）でも、ホーム画面に追加すると
// ルート直下のこの2つを取りに来る。関所は認証なしで通す（functions/auth.js の ICON_ROOT）
for (const name of ['apple-touch-icon.png', 'apple-touch-icon-precomposed.png']) {
  copyOutput(iconSource('apple-touch-icon.png'), path.join(SITE, name));
}
copyOutput(path.join(ENGINE, 'shell', 'page-list.js'), path.join(SITE, 'page-list.js'));
// 既定スタイルシート。参照へ置き換えるインスタンスだけ、ルート直下に1本置く（関所は認証なしで通す）
if (LINK_STYLE) writeOutput(path.join(SITE, STYLE_URL.slice(1)), LINKED_STYLE);
writeOutput(path.join(SITE, 'mobile-page-shell.js'), readShell('mobile-page-shell.js'));
// リンクプレビューのカード画像。site/ は .gitignore なので、原本は assets/ 側が正本。
// ここでコピーしておかないと、クリーンビルドや別のMacで画像だけ消える。
// 焼き直しは npm run build:og（版下は assets/og-card*.html）。
copyOutput(ogCardSource('og-card.jpg'), path.join(SITE, 'og', 'card.jpg'));
copyOutput(ogCardSource('og-card-internal.jpg'), path.join(SITE, 'og', 'internal.jpg'));
// LINE にだけ返す横長の版（関所が /og/card.jpg を読み替える）
copyOutput(ogCardSource('og-card-line.jpg'), path.join(SITE, 'og', 'card-line.jpg'));
copyOutput(ogCardSource('og-card-internal-line.jpg'), path.join(SITE, 'og', 'internal-line.jpg'));
writeOutput(path.join(SITE, 'robots.txt'), ROBOTS_TXT);
writeOutput(path.join(SITE, 'mobile-status.js'),
  `${readFileSync(path.join(ENGINE, 'shell', 'mobile-status.js'), 'utf8').trimEnd()}\n`);
copyOutput(path.join(ENGINE, 'shell', 'mobile-tables.js'), path.join(SITE, 'mobile-tables.js'));
copyOutput(path.join(ENGINE, 'shell', 'mobile-calendar.js'), path.join(SITE, 'mobile-calendar.js'));
copyOutput(path.join(ENGINE, 'shell', 'pull-to-refresh.js'), path.join(SITE, 'pull-to-refresh.js'));
// オフライン閲覧。sw.js はルート直下に置く（担当範囲 scope: '/' はファイルの置き場所より
// 深くできない）。登録URLは固定名でなければならず、他の JS のような ?v=<hash> にできないので
// publish-sync.sh 側で no-store を付けて配る。
// 閲覧面を分けたインスタンスだけ、sw.js へ2つの入口を差し込む（管理面と閲覧面で役割が分かれる。shell/sw.js の SPLIT）。
// 分けていないインスタンスは複製のままで、配る中身は変わらない。
// 同じファイルを2回書かない（複製してから差し込むと、中身が毎回入れ替わって更新時刻が進み、publish のたびに送り直す）
/** sw.js の本文。参照へ置き換えるインスタンスだけ、オフラインでも読めるよう既定スタイルシートを保存対象へ足す */
function swSource() {
  const source = readFileSync(shellFile('sw.js'), 'utf8')
    .replace('__INSTANT_SHELL__', instantShell() ? 'on' : '');
  if (!LINK_STYLE) return source;
  const tail = "'/pull-to-refresh.js',\n];";
  if (!source.includes(tail)) throw new Error('shell/sw.js の SHELL_URLS の末尾が変わっています（既定スタイルシートを足す処理を直してください）');
  return source.replace(tail, `'/pull-to-refresh.js', '${STYLE_URL}',\n];`);
}
if (instanceConfig().contentDomainName) {
  writeOutput(path.join(SITE, 'sw.js'), swSource()
    .replaceAll('__ADMIN_ORIGIN__', instanceConfig().adminOrigin)
    .replaceAll('__CONTENT_ORIGIN__', `https://${instanceConfig().contentDomainName}`));
  // オフライン画面は閲覧面でも出る。「トップへ」は管理面の一覧へ向ける
  const topLink = '<a href="/">トップへ</a>';
  const offlineHtml = readShell('offline.html');
  if (!offlineHtml.includes(topLink)) throw new Error('shell/offline.html に「トップへ」のリンクがありません（向け先を替える処理を直してください）');
  writeOutput(path.join(SITE, 'offline.html'), offlineHtml.replace(topLink, `<a href="${instanceConfig().adminOrigin}/">トップへ</a>`));
} else {
  writeOutput(path.join(SITE, 'sw.js'), swSource());
  writeOutput(path.join(SITE, 'offline.html'), readShell('offline.html'));
}

// PWA マニフェスト。ページ一覧の manifest.json とは役割が別なので .webmanifest に分けている。
// 新しい画面のインスタンスは start_url にトークンを載せない。関所はトークンを見ておらず（ログインは Cookie だけ）、
// URL に残す意味が無いため。今までの画面のインスタンスは、入れてあるアプリの識別が変わらないよう前の形のまま。
const startUrl = instanceConfig().shellVersion === 'next' ? '/index.html' : `/index.html?k=${ensureSecret('.token')}`;
writeSecretOutput(
  path.join(SITE, 'app.webmanifest'),
  `${JSON.stringify(
    {
      name: 'HTML共有くん',
      short_name: 'HTML共有くん',
      lang: 'ja',
      start_url: startUrl,
      scope: '/',
      display: 'standalone',
      background_color: THEME_TOP,
      theme_color: THEME_TOP,
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        {
          src: '/icons/icon-maskable-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
    },
    null,
    2,
  )}\n`,
);

if (SHELL_ONLY) {
  writeFileSync(process.env.MY_BRIEFS_ONLY_RESULT, `${JSON.stringify({ files: [...emitted].sort() }, null, 2)}\n`);
  process.exit(0);
}

// 今回書き出さなかった前回の生成物（削除・リネームされたページ）を落とす
pruneStale();

// 手元に無いページの slug を publish-sync.sh へ渡す。slug: の無いページは前回のビルドで持っていた slug を使う
{
  const keep = [...new Set(missingSources.map((m) => m.slug ?? previousSlugBySource.get(m.relPath)).filter(Boolean))];
  const keepFile = path.join(ROOT, '.missing-sources');
  if (keep.length > 0) writeFileSync(keepFile, `${keep.join('\n')}\n`);
  else if (existsSync(keepFile)) rmSync(keepFile, { force: true });
}

// レポート
const assetCount = resolved.reduce((sum, item) => sum + item.assets.length, 0);
const meCount = resolved.filter((i) => i.account === 'me').length;
const bothCount = resolved.filter((i) => i.account === 'both').length;
console.log(`\n📦 ${resolved.length} ページ（仕事 ${resolved.length - meCount - bothCount} ／ 個人 ${meCount} ／ 両方 ${bothCount}）/ 同梱アセット ${assetCount} 件を site/ に生成しました`);
if (movedToPersonal.length > 0) {
  console.log(`🏠 個人の共有くんが配るページ ${movedToPersonal.length} 件は作りませんでした（正本が personal にある・account: me）。台帳から外すなら、そちらの共有くんの台帳へ`);
}
for (const item of resolved) {
  const mark = item.shareMode === 'public' ? '🌐' : item.shareMode ? '🔗' : '  ';
  const media = item.assets.length > 0 ? ` (+${item.assets.length})` : '';
  const solo = `${item.corners ? ' 〔単体ページ・角にボタン〕' : item.standalone ? ' 〔単体ページ〕' : ''}${item.account === 'me' ? ' 〔個人〕' : item.account === 'both' ? ' 〔両方〕' : ''}`;
  console.log(`  ${mark} ${item.date.slice(0, 16)}  [${item.repository}] ${item.title}${media}${solo}`);
}
const publicCount = liveItems.filter((i) => i.shareMode === 'public').length;
{
  const newlyArchived = archivedItems.filter((item) => !previousArchivedSources.has(item.relPath));
  console.log(`\n🗄️  保管庫 ${archivedItems.length} 件（更新から${RETAIN_DAYS}日を過ぎて配信を止めたページ。今回新たに ${newlyArchived.length} 件）`);
  for (const line of retentionNotes) console.log(`   ${line}`);
}
if (expiredShares.length > 0) {
  console.log(`\n⏹️  期限（until）を過ぎたので共有を止めました: ${expiredShares.length} 件`);
  for (const line of expiredShares) console.log(`   - ${line}`);
}
if (reviewDueShares.length > 0) {
  notes.push(`keep の見直し日を過ぎた共有 ${reviewDueShares.length} 件（共有は続いています。続けるなら keep を延ばす）: ${reviewDueShares.join(' / ')}`);
}
if (publicCount > 0) {
  console.log(`\n🌐 IP 制限なしで公開中: ${publicCount} 件（URL を知っていれば誰でも閲覧できます）`);
}
if (unlabeledStreams.size > 0) {
  const worst = [...unlabeledStreams.entries()].sort((a, b) => b[1] - a[1]);
  problems.push(
    `pages.yaml の streams: に見出しが無いテーマ ${worst.length} 件（一番古いページの題名を仮の見出しにしています）: ` +
      worst.map(([k, n]) => `${k}（${n}件）`).join(' / '),
  );
}

if (chiplessStreams.size > 0) {
  problems.push(`pages.yaml の streams: に chip（進行中チップの短い名前）が無いテーマ: ${[...chiplessStreams].join(' / ')}`);
}
if (longChipStreams.size > 0) {
  problems.push(`chip が長すぎるテーマ（全角${CHIP_MAX_WIDTH}字まで）: ` +
    [...longChipStreams].map((k) => `${k}「${streamChips[k]}」`).join(' / '));
}

// 期限の付け忘れ。直近2週間にページが足されたのに dues の欄が無いテーマを、その期間の
// ページ本文に出てくる未来の日付（本番・締切の語の近くにあるものを優先）を候補に添えて知らせる。
// 締切でない日付も拾うので自動では期限にしない。期限が無いテーマは dues: {} と書けば以後は黙る。
// このうち直近1時間にページが足されたテーマは「いま publish したセッションの宿題」なので、
// 全テーマ共通の要対応に混ぜず、出力の最後に別枠で出す（混ぜると他人の警告として読み流される）
const duesMissingNow = [];
{
  const since = new Date(Date.now() - 14 * 86400e3).toISOString();
  const justNow = new Date(Date.now() - 60 * 60e3).toISOString();
  const missing = [];
  for (const [key, pages] of htmlsByStream) {
    if (Object.hasOwn(streamDueDefs, key)) continue;
    const recent = pages.filter((p) => p.date >= since);
    if (recent.length === 0) continue;
    const candidates = futureDateCandidates(recent.map((p) => p.html), todayJst);
    const line = `${key}（${streamLabels[key] ?? key}） … ${candidates.length > 0 ? candidates.map(shortDate).join('・') : '本文に候補の日付なし'}`;
    if (recent.some((p) => p.date >= justNow)) duesMissingNow.push(line);
    else if (candidates.length > 0) missing.push(line);
  }
  if (missing.length > 0) {
    problems.push(
      `期限（streams: の dues）が未設定のテーマ ${missing.length} 件。候補は直近2週間のページ本文の日付。` +
        '期限が無いテーマは dues: {} と書く\n      ' + missing.join('\n      '),
    );
  }
}

// 一覧の出し先の付け忘れ。account を書いていないテーマは仕事の一覧にだけ出るので、個人の公開活動
// （個人のOSS・個人AWSのアプリ・コミュニティ）のページが個人の一覧から黙って漏れる（2026-10-25、
// 別テーマに入った20ページ超が個人に出なかった）。直近1時間にページが
// 足されたテーマで account が無ければ、publish したセッションへ決めさせる。work と書けば以後は黙る
const accountMissingNow = [];
{
  const justNow = new Date(Date.now() - 60 * 60e3).toISOString();
  for (const [key, pages] of htmlsByStream) {
    if (Object.hasOwn(streamAccounts, key)) continue;
    if (pages.some((p) => p.date >= justNow)) accountMissingNow.push(`${key}（${streamLabels[key] ?? key}）`);
  }
}

if (problems.length > 0) {
  console.log('\n⚠️  要対応');
  for (const p of problems) console.log(`  - ${p}`);
}
if (notes.length > 0) {
  console.log('\nℹ️  参考');
  for (const n of notes) console.log(`  - ${n}`);
}
if (unlabeledNow.length > 0) {
  console.log('\n🏷️  いま足したページのテーマに日本語の見出しがありません。publish を終える前に書いてください');
  console.log('   pages.yaml の streams: に <キー>: { label: "一覧の見出し", chip: "全角11字までの短い名前", dues: {} } を足す');
  console.log('   書くまではテーマで一番古いページの題名を仮の見出しにしています');
  for (const line of unlabeledNow) console.log(`   - ${line}`);
}
if (duesMissingNow.length > 0) {
  console.log('\n📅 いま足したページのテーマに期限（dues）がありません。publish を終える前に書いてください');
  console.log('   pages.yaml の streams: に dues: { YYYY-MM-DD: 本番 } を足す。期限の無いテーマは dues: {}');
  console.log('   候補は本文の日付（本番・締切の近くにある日付を優先）。本人の予定・締切として確定した日だけを入れる');
  console.log('   登壇・講演は資料の作成期限（ふつうは本番の日）だけ。契約・請求など別のメンバーがさばく事務の日は入れない');
  for (const line of duesMissingNow) console.log(`   - ${line}`);
}
if (accountMissingNow.length > 0) {
  console.log('\n👤 いま足したページのテーマに一覧の出し先（account）がありません。publish を終える前に書いてください');
  console.log('   書かないと仕事の一覧にだけ出ます。個人の公開活動（個人のOSS・個人AWSのアプリ・コミュニティ・公開登壇）なら account: both');
  console.log('   仕事なら account: work、私生活なら account: me。both のテーマでも顧客名・金額・社内の未公開情報を含むページはページ側に account: work');
  for (const line of accountMissingNow) console.log(`   - ${line}`);
}

// 体裁の警告は publish.sh が URL 一覧と配送状態の「後」に出す（build の出力のままだと URL 一覧に押し流される）。
// 警告が無ければファイルを消し、前回の警告が残らないようにする。
{
  const file = path.join(ROOT, '.style-warnings.txt');
  if (styleIssuesNow.length === 0) {
    rmSync(file, { force: true });
  } else {
    const lines = [
      `🎨 直近1時間に更新したページの体裁検査で ${styleIssuesNow.length} 件が引っかかりました（公開は済んでいます）`,
      '   自分が今回作った・直したページが載っていたら、完了と報告する前に直してもう一度 publish する（kb-html-briefing）',
      '   「IT用語を自作の日本語へ置き換えた呼び名」は本人から何度も差し戻されている不合格項目で、見送らずに直す',
    ];
    for (const { relPath, errors } of styleIssuesNow) {
      lines.push(`   - ${relPath}`);
      for (const e of errors) lines.push(`       ・${e}`);
    }
    writeFileSync(file, lines.join('\n') + '\n');
  }
}
