#!/usr/bin/env node
// HTMLのページを「速報 → 裏の検査 → 仕上げ」の3段で出す（スライドの deck.py preview / check / finish と同じ考え方）。
//
//   npm run page:preview -- <HTMLの絶対パス>   検査を待たずに共有くんへ送り、URL を出す。ページ上端に「速報版」の帯が付く
//   npm run page:check   -- <HTMLの絶対パス>   体裁・図の文字・PC幅とスマホ幅の描画をまとめて調べる（preview と同時に裏で流す）
//   npm run page:finish  -- <HTMLの絶対パス>   体裁の検査が OK なら「速報版」の印を外して送り直す
//   npm run page:finish  -- <HTMLの絶対パス> --ship "コミットメッセージ" [一緒に commit するパス...]
//                                              送り直したあと、git-ship で commit・push まで済ませる（HTML・台帳の自分の行・追加のパス）
//
// --ship を足した理由: publish → URL の確認 → commit・push を別々の往復で打つと、そのたびに会話全体を読み直す。
// 2026-11 の会話ログでは、同期コマンドだけの往復の4割が直前も同期コマンドだった（読み込み量の5.0%）。1回にまとめて減らす。
//
// 分けた理由: 以前は「検査 → 撮影 → 直す → publish → URL」を1本で通していて、依頼から URL が本人に見えるまでが
// 中央値4.7分・1割は20分近くかかっていた。機械の検査は合計数秒で、
// 待ち時間の中身は検査のたびのモデルの往復だった。先に出して裏で調べる形にすると、最初の URL までの往復が1回で済む。
//
// 速報で出してよいのは本人だけが開くページ。同僚や社外へ共有中のページ（share 付き）は、検査前の版が相手に見えるので止める。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { INSTANCE_DIR, instanceConfig, repoBase } from './instance.mjs';
import { argsForEntry } from './live-publish.mjs';
import { localLinkLine } from './local-link.mjs';

/** 索引（DynamoDB）が正本のインスタンスか。そうなら台帳は見ず、1ページだけ載せるコマンド（page:put）で出す */
const indexIsLive = () => instanceConfig().pageIndex === 'live';

export const STAGE_META = '<meta name="brief-stage" content="preview">';
const STAGE_RE = /[ \t]*<meta\s+name=["']brief-stage["']\s+content=["']preview["']\s*\/?>\s*\n?/i;

/** 速報版の印を付ける（すでにあれば何もしない）。charset の直後に置く */
export function addStage(html) {
  if (STAGE_RE.test(html)) return html;
  if (/<meta\s+charset=[^>]*>\s*\n?/i.test(html)) return html.replace(/(<meta\s+charset=[^>]*>\s*\n?)/i, `$1${STAGE_META}\n`);
  if (/<head[^>]*>/i.test(html)) return html.replace(/(<head[^>]*>)/i, `$1\n${STAGE_META}`);
  return html;
}

/** 速報版の印を外す */
export function removeStage(html) {
  return html.replace(STAGE_RE, '');
}

/** 配信する写しの本文の先頭へ「速報版」の帯を足す（印のあるページだけ。build.mjs が呼ぶ）。
 *  URL は検査の前後で同じなので、開いた版がどちらかを本人が見分けられるようにする */
export function injectStageBanner(html) {
  if (!STAGE_RE.test(html)) return html;
  const bar = '\n<div data-brief-stage="preview" style="font:600 12px/1.5 system-ui,sans-serif;text-align:center;'
    + 'padding:6px 12px;background:#fff4d6;color:#6b4e00">速報版（検査前）　裏で検査中です。検査が済むとこの帯が消えます</div>';
  return /<body[^>]*>/i.test(html) ? html.replace(/(<body[^>]*>)/i, `$1${bar}`) : html;
}

/** 「このページの経緯」の枠の本文（無ければ null） */
export function contextText(html) {
  const m = html.match(/<div\b[^>]*class=["'][^"']*\bcontext\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  return m ? m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, '') : null;
}

/** 2つの文の近さ（隣り合う2文字の重なり。1で同じ、0で別物） */
export function similarity(a, b) {
  const grams = (t) => new Set(Array.from({ length: Math.max(t.length - 1, 0) }, (_, i) => t.slice(i, i + 2)));
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return a === b ? 1 : 0;
  return (2 * [...x].filter((g) => y.has(g)).length) / (x.size + y.size);
}

/** 前に見せた版を、別の依頼への答えで上書きしようとしているか。
 *  「このページの経緯」には依頼の発端を書くので、そこが大きく変わっていたら別の依頼とみなす */
export function overwritesAnotherAnswer(before, after) {
  const a = contextText(before);
  const b = contextText(after);
  return a !== null && b !== null && similarity(a, b) < 0.6;
}

/** 毎回最新の内容へ差し替える約束の固定ページ（ルーチンの結果など。ファイル名の末尾が -latest） */
export const isFixedPage = (file) => /-latest\.html$/.test(file);

/** commit 済みの版（git の外・未 commit なら null） */
function committedVersion(abs) {
  const real = realpathSync(abs);
  const r = spawnSync('git', ['-C', path.dirname(real), 'show', `HEAD:./${path.basename(real)}`],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

const isDirect =process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isDirect) await main();

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { flags, shipMsg, positional } = parseArgs(rest);
  const [file, ...extras] = positional;
  if (!['preview', 'check', 'finish'].includes(cmd) || !file) {
    console.error('使い方: npm run page:preview|page:check|page:finish -- <HTMLの絶対パス>');
    console.error('        page:finish は --ship "コミットメッセージ" [追加のパス...] で commit・push まで行う');
    process.exit(1);
  }
  if (shipMsg !== null && cmd !== 'finish') {
    console.error('❌ --ship は page:finish だけで使えます（速報版は commit しません）');
    process.exit(1);
  }
  if (shipMsg !== null && !shipMsg.trim()) {
    console.error('❌ --ship の後ろにコミットメッセージを書いてください');
    process.exit(1);
  }
  const abs = path.resolve(file);
  if (!existsSync(abs)) {
    console.error(`❌ ファイルがありません: ${abs}`);
    process.exit(1);
  }
  const t0 = Date.now();
  const secs = () => `${((Date.now() - t0) / 1000).toFixed(1)}秒`;
  const npm = (args, opts = {}) => spawnSync('npm', ['run', '-s', ...args], { cwd: INSTANCE_DIR, encoding: 'utf8', ...opts });

  if (cmd === 'check') process.exit(await check(abs, npm, secs));

  // ── preview / finish ──
  // 本人は前の回答のページを後から開き直すので、別の依頼への答えで同じ URL を上書きしない
  const shown = flags.has('--same-page') || isFixedPage(abs) ? null : committedVersion(abs);
  if (shown && overwritesAnotherAnswer(shown, readFileSync(abs, 'utf8'))) {
    console.error('❌ 「このページの経緯」が前の版と別の依頼になっています。前の回答が開けなくなるので、上書きしません。');
    console.error('   今回の内容は新しいファイル名で保存し、page:add で別のページとして載せてください。');
    console.error(`   このファイルの前の版は git -C ${path.dirname(realpathSync(abs))} show HEAD:./${path.basename(abs)} で取り出して戻せます。`);
    console.error('   しおりや共有中のページのように、同じ URL で最新だけを見せるページのときだけ --same-page を付けます。');
    process.exit(4);
  }
  const live = indexIsLive();
  let plan = null;
  let putArgs = [];
  if (live) {
    // 載せる前に、slug と前の状態（共有中か）を引く
    const dryRun = (extra) => {
      const dry = npm(['page:put', '--', abs, ...extra, '--dry-run']);
      const at = dry.stdout.search(/^\{$/m);
      if (dry.status !== 0 || at < 0) {
        console.error((dry.stdout + dry.stderr).slice(-2000));
        console.error('❌ このページを載せる準備ができませんでした');
        process.exit(2);
      }
      return JSON.parse(dry.stdout.slice(at));
    };
    plan = dryRun([]);
    // 前の手順（台帳へ1行足してから preview）で来た新しいページは、台帳の行の値（テーマ・題・共有）で載せる
    if (plan.isNew) {
      const entry = ledgerEntry(abs);
      if (entry) { putArgs = argsForEntry(entry); plan = dryRun(putArgs); }
    }
  } else if (!registered(abs)) {
    console.error('❌ 共有くんの台帳に未登録です。pages.yaml の末尾へ次の行を足してから、もう一度打ってください:');
    console.error(`   - path: ${relForLedger(abs)}\n     stream: <テーマ>`);
    process.exit(2);
  }
  const before = live ? (plan.entry.share ? { shareMode: plan.entry.share } : null) : findPage(abs);
  if (cmd === 'preview' && before?.shareMode && !flags.has('--shared-ok')) {
    console.error('❌ このページは共有中です（本人以外も開けます）。検査前の版を相手に見せないよう、速報では出しません。');
    console.error('   検査を通してから page:finish で出してください。本人が急ぎで承知しているときだけ --shared-ok を付けます。');
    process.exit(3);
  }

  const src = readFileSync(abs, 'utf8');
  if (cmd === 'finish') {
    const style = npm(['check:brief-style', '--', abs]);
    if (style.status !== 0) {
      process.stdout.write(style.stdout + style.stderr);
      console.error('❌ 体裁の検査が通っていません。直してからもう一度 page:finish を打ってください（速報版の印は残しています）。');
      process.exit(1);
    }
    const warn = (style.stdout + style.stderr).split('\n').filter((l) => l.includes('⚠'));
    if (warn.length) console.log(warn.join('\n'));
    const cleaned = removeStage(src);
    if (cleaned !== src) writeFileSync(abs, cleaned);
  } else {
    const broken = await previewBlockers(src);
    if (broken.length) {
      console.error(`❌ ${broken.join('\n   ')}`);
      console.error('   直してからもう一度 page:preview を打ってください。');
      process.exit(5);
    }
    const staged = addStage(src);
    if (staged !== src) writeFileSync(abs, staged);
  }

  let status = [];
  let page;
  let landed;
  let url;
  if (live) {
    const put = npm(['page:put', '--', abs, ...putArgs]);
    if (put.status !== 0) {
      console.error((put.stdout + put.stderr).slice(-3000));
      console.error('❌ 共有くんへ載せられませんでした');
      process.exit(1);
    }
    page = { slug: plan.slug, title: plan.page.title, href: `${plan.send[0]}/index.html` };
    landed = headObject(page.href);
    if (landed === false) {
      console.error(`❌ 載せる操作は通りましたが、S3 に ${page.href} がありません。開くと AccessDenied になります。`);
      process.exit(1);
    }
    url = (put.stdout.split('\n').find((l) => l.trim().startsWith('https://')) || '').trim();
  } else {
    const pub = npm(['publish']);
    const out = pub.stdout + pub.stderr;
    status = out.split('\n').filter((l) => /📡|📮|🔑|未送信|❌/.test(l)).slice(-4);
    if (pub.status !== 0) {
      console.error(out.slice(-3000));
      console.error('❌ 共有くんへの publish に失敗しました');
      process.exit(1);
    }
    page = findPage(abs);
    if (!page) {
      console.error('❌ publish は通りましたが、manifest にこのページが見つかりません。pages.yaml の path を確かめてください。');
      process.exit(1);
    }
    // 「配送済み」の表示と HTTP 302 は、S3 に実体がある証拠にならない（他セッションのロックで同期が
    // 飛ばされても、前回の同期時刻で「配送済み」と出る。302 はログインへの転送で実体の有無と無関係）。
    // そのため S3 の実体を直接確かめ、無ければ即時配送をやり直す。
    landed = await ensureLanded(page.href, npm);
    if (landed === false) {
      console.error(`❌ publish は通りましたが、S3 に ${page.href} がありません（即時配送を3回やり直しても届きませんでした）。`);
      console.error('   開くと AccessDenied になります。npm run publish:now の出力末尾と ~/Library/Logs の同期ログを確かめてください。');
      process.exit(1);
    }
    url = (npm(['url', '--', page.slug]).stdout.split('\n').find((l) => l.trim().startsWith('https://')) || '').trim();
  }
  let http = '';
  if (url) {
    try {
      http = String((await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) })).status);
    } catch (e) {
      http = `取得できませんでした（${e.name}）`;
    }
  }
  console.log(cmd === 'preview' ? `✅ 速報版を出しました（${secs()}）` : `✅ 検査済みの版に差し替えました（${secs()}）`);
  if (status.length) console.log(status.map((l) => `   ${l.trim()}`).join('\n'));
  console.log(`   ${page.title}`);
  console.log(`   ${url || '⚠️ URL を引けませんでした。npm run url -- ' + page.slug}`);
  const local = localLinkLine(abs);
  if (local) console.log(`   ${local}`);
  console.log(`   HTTP ${http}／S3の実体 ${landed === true ? 'あり' : '確かめられず（環境変数かcdk-outputs.jsonが無い）'}`);
  if (cmd === 'preview') console.log('   裏の検査（page:check）が済んだら、直して page:finish で差し替えます');
  if (cmd === 'finish') console.log('   アプリ内ブラウザに速報版が残るので、同じタブでこの URL を開き直します');
  if (shipMsg !== null) process.exit(ship(abs, shipMsg, extras) ? 0 : 1);
  process.exit(0);
}

/** 速報版でも止める崩れ。本人が最初に見るのは速報版なので、一目で崩れて見える「図の文字だけ大きい」と
 *  「カードの本文が枠の端にくっつく」は検査を待たずに止める（文字列を見るだけで、待ち時間は増えない） */
export async function previewBlockers(src) {
  const { oversizedFigureErrors, cardHeadingErrors } = await import('./check-brief-style.mjs');
  return [...oversizedFigureErrors(src), ...cardHeadingErrors(src)];
}

/** 引数を、旗・--ship のメッセージ・位置引数（HTML と追加のパス）に分ける */
export function parseArgs(rest) {
  const flags = new Set();
  const positional = [];
  let shipMsg = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--ship') shipMsg = rest[++i] ?? '';
    else if (a.startsWith('--ship=')) shipMsg = a.slice('--ship='.length);
    else if (a.startsWith('--')) flags.add(a);
    else positional.push(a);
  }
  return { flags, shipMsg, positional };
}

/** 台帳の未コミットの差分が「このページの行を足しただけ」か。他のセッションの行や削除が混ざっていたら false。
 *  diff は `git diff -U0 -- pages.yaml` の出力。変更が無ければ null */
export function ledgerDiffIsOwn(diff, abs) {
  const lines = diff.split('\n').filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  if (!lines.length) return null;
  let own = 0;
  for (const l of lines) {
    if (l.startsWith('-')) return false;
    const m = l.match(/^\+\s*- path:\s*"?(.+?)"?\s*(#.*)?$/);
    if (m) {
      if (!abs.some((a) => a.endsWith(`/${m[1]}`))) return false;
      own += 1;
    } else if (!/^\+\s{2,}[A-Za-z_]+:/.test(l) && l.trim() !== '+') {
      return false;
    }
  }
  return own === 1;
}

/** 他のセッションの行が混ざった台帳を、丸ごと commit してよいか。よければ null、だめなら理由。
 *  commit せずに残すと、台帳がずっと未コミットのままになり、リモート側で台帳が変わった時点で手元が分岐したまま解けない
 *  よいのは、commit 済みの版からページが1つも消えず、足された行の HTML がどれも commit 済み（committed(path) が真）で、
 *  既存ページの変更が題とテーマだけのとき。並び順の違いは問わない。abs は今回一緒に commit する HTML */
export function ledgerWholeBlocker(headText, workText, abs, committed) {
  const read = (text) => {
    const doc = parseYaml(text) ?? {};
    const { pages = [], ...others } = doc;
    const map = new Map();
    for (const p of pages) {
      const e = typeof p === 'string' ? { path: p } : p;
      if (!e?.path) throw new Error('path の無い行があります');
      if (map.has(e.path)) throw new Error(`${e.path} が二重に登録されています`);
      map.set(e.path, e);
    }
    return { map, others: JSON.stringify(others) };
  };
  let head; let work;
  try {
    head = read(headText);
    work = read(workText);
  } catch (e) { return `台帳を読めません（${e.message}）`; }
  if (head.others !== work.others) return 'ページの一覧以外（テーマの定義など）が変わっています';
  const rest = ({ title, stream, ...r }) => JSON.stringify(Object.entries(r).sort(([a], [b]) => (a < b ? -1 : 1)));
  for (const [p, e] of head.map) {
    if (!work.map.has(p)) return `${p} の行が消えています`;
    if (!abs.some((a) => a.endsWith(`/${p}`)) && rest(e) !== rest(work.map.get(p))) return `${p} の題とテーマ以外の設定が変わっています`;
  }
  for (const p of work.map.keys()) {
    if (!head.map.has(p) && !abs.some((a) => a.endsWith(`/${p}`)) && !committed(p)) return `${p} の HTML がまだ commit されていません`;
  }
  return null;
}

/** HTML・台帳の自分の行・追加のパスを、リポジトリごとに git-ship で commit・push する */
function ship(abs, msg, extras) {
  const real = (p) => (existsSync(p) ? realpathSync(p) : path.resolve(p));
  const top = (p) => {
    const dir = existsSync(p) && statSync(p).isDirectory() ? p : path.dirname(p);
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : '';
  };
  const groups = new Map();
  const add = (p) => {
    const rp = real(path.resolve(p));
    const t = top(rp);
    if (!t) {
      console.error(`⚠️ git のリポジトリの外なので commit しません: ${p}`);
      return;
    }
    if (!groups.has(t)) groups.set(t, []);
    if (!groups.get(t).includes(rp)) groups.get(t).push(rp);
  };
  add(abs);
  extras.forEach(add);
  const ledger = real(path.join(INSTANCE_DIR, 'pages.yaml'));
  // 索引が正本のインスタンスでも、台帳へ手で足した行は残る。commit しないと手元の分岐が解けなくなるので、台帳があれば見る
  const ld = !existsSync(ledger) ? { stdout: '' } : spawnSync('git', ['-C', path.dirname(ledger), 'diff', '-U0', '--', ledger], { encoding: 'utf8' });
  const own = ledgerDiffIsOwn(ld.stdout || '', [abs, real(abs)]);
  if (own === true) add(ledger);
  else if (own === false) {
    const why = wholeLedgerBlocker(ledger, [abs, real(abs)]);
    if (!why) add(ledger);
    else console.error(`⚠️ pages.yaml に自分の行以外の変更が混ざっているので、台帳は commit していません（${why}。my-briefs references/ledger-staging.md の手順で別に commit する）`);
  }
  let ok = true;
  const env = { ...process.env, PATH: `${path.join(homedir(), '.local/bin')}:${process.env.PATH ?? ''}` };
  for (const [repo, paths] of groups) {
    const r = spawnSync('git-ship', [repo, '-m', msg, ...paths], { encoding: 'utf8', env });
    const out = ((r.stdout ?? '') + (r.stderr ?? '')).trim();
    console.log(`── commit・push（${path.basename(repo)}）`);
    console.log(out.split('\n').slice(-8).map((l) => `   ${l}`).join('\n'));
    if (r.status !== 0) {
      ok = false;
      console.error(`❌ git-ship が失敗しました（${repo}）。ページは配信済みなので、commit・push だけ git-ship でやり直してください`);
    }
  }
  return ok;
}

/** ledgerWholeBlocker に、実際の台帳と git の状態を渡す */
function wholeLedgerBlocker(ledger, abs) {
  const git = (dir, ...a) => spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const head = git(path.dirname(ledger), 'show', `HEAD:./${path.basename(ledger)}`);
  if (head.status !== 0) return 'commit 済みの台帳を読めません';
  const committed = (p) => {
    const file = path.join(repoBase(), p);
    if (!existsSync(file)) return false;
    const rp = realpathSync(file);
    return git(path.dirname(rp), 'cat-file', '-e', `HEAD:./${path.basename(rp)}`).status === 0;
  };
  return ledgerWholeBlocker(head.stdout, readFileSync(ledger, 'utf8'), abs, committed);
}

/** 台帳（pages.yaml）で、このファイルを指す行（無ければ null） */
function ledgerEntry(abs) {
  const ledger = path.join(INSTANCE_DIR, 'pages.yaml');
  if (!existsSync(ledger)) return null;
  try {
    const pages = (parseYaml(readFileSync(ledger, 'utf8')) ?? {}).pages ?? [];
    return pages.find((p) => p && typeof p === 'object' && p.path && abs.endsWith(`/${p.path}`)) ?? null;
  } catch { return null; }
}

/** 台帳（pages.yaml）に、このファイルを指す path の行があるか */
function registered(abs) {
  const ledger = path.join(INSTANCE_DIR, 'pages.yaml');
  if (!existsSync(ledger)) return false;
  return readFileSync(ledger, 'utf8').split('\n').some((ln) => {
    const m = ln.match(/^\s*- path:\s*"?(.+?)"?\s*(#.*)?$/);
    return m && abs.endsWith(`/${m[1]}`);
  });
}

function relForLedger(abs) {
  const base = repoBase();
  return abs.startsWith(base + path.sep) ? path.relative(base, abs) : abs;
}

/** 前回のビルドの manifest から、このファイルが正本のページを引く */
// S3 に page.href の実体があるかを見る。true=ある、false=やり直しても無い、null=確かめられない（環境不足）
export async function ensureLanded(href, npm, { tries = 3, head = headObject } = {}) {
  for (let i = 0; i <= tries; i++) {
    const r = head(href);
    if (r !== false) return r;
    if (i === tries) break;
    npm(['publish:now']);
  }
  return false;
}

function headObject(href) {
  const stack = process.env.INSTANCE_STACK;
  const profile = process.env.MY_BRIEFS_PROFILE || process.env.INSTANCE_PROFILE;
  const region = process.env.MY_BRIEFS_REGION || process.env.INSTANCE_REGION || 'ap-northeast-1';
  const outFile = path.join(INSTANCE_DIR, 'cdk-outputs.json');
  if (!stack || !profile || !existsSync(outFile)) return null;
  const bucket = JSON.parse(readFileSync(outFile, 'utf8'))?.[stack]?.BucketName;
  if (!bucket) return null;
  const r = spawnSync('aws', ['s3api', 'head-object', '--bucket', bucket, '--key', href, '--profile', profile, '--region', region],
    { encoding: 'utf8', timeout: 30000 });
  if (r.status === 0) return true;
  return /Not Found|404/.test(r.stderr || '') ? false : null;
}

function findPage(abs) {
  for (const rel of ['site/manifest.json', 'site/me/manifest.json']) {
    const file = path.join(INSTANCE_DIR, rel);
    if (!existsSync(file)) continue;
    const hit = (JSON.parse(readFileSync(file, 'utf8')).pages ?? []).find((p) => p.source && abs.endsWith(`/${p.source}`));
    if (hit) return hit;
  }
  return null;
}

/** 裏で流す検査。体裁・図の文字・PC幅とスマホ幅の描画を1回で調べ、NG と画像の置き場だけを出す */
async function check(abs, npm, secs) {
  const lines = [];
  let ng = 0;
  const style = npm(['check:brief-style', '--', abs]);
  const styleOut = (style.stdout + style.stderr).trim();
  if (style.status !== 0 || styleOut.includes('⚠')) {
    ng += style.status !== 0 ? 1 : 0;
    lines.push(`■ 体裁（check:brief-style）${style.status !== 0 ? 'NG' : '⚠あり'}`, styleOut);
  } else {
    lines.push('■ 体裁 OK');
  }
  const html = readFileSync(abs, 'utf8');
  if (/<svg[\s>]/i.test(html)) {
    const svg = npm(['check:svg-text', '--', abs]);
    const svgOut = (svg.stdout + svg.stderr).trim();
    if (svg.status !== 0) {
      ng += 1;
      lines.push('■ 図の文字（check:svg-text）NG', svgOut);
    } else {
      lines.push('■ 図の文字 OK');
    }
  }
  const shots = await screenshots(abs).catch((e) => ({ error: e.message }));
  if (shots.error) {
    lines.push(`■ 描画 撮れませんでした: ${shots.error}`);
  } else {
    for (const s of shots) {
      const over = s.scrollWidth > s.clientWidth;
      if (over) ng += 1;
      lines.push(`■ 描画 ${s.label}（幅${s.width}px）${over ? `NG 横にはみ出しています（scrollWidth ${s.scrollWidth} > clientWidth ${s.clientWidth}）` : '横はみ出しなし'}`);
      lines.push(`   ${s.file}`);
    }
    lines.push('   ↑ 画像を Read で開き、冒頭・目次・各節の先頭が崩れていないかを目で見る');
  }
  console.log(`${ng ? `❌ 検査で ${ng} 件のNG` : '✅ 機械の検査はすべて通りました'}（${secs()}）  ${abs}`);
  console.log(lines.join('\n'));
  console.log('次: NG と ⚠ と画像で見つけた崩れを直し、page:finish で検査済みの版へ差し替える');
  return ng ? 1 : 0;
}

async function screenshots(abs) {
  const roots = [
    '/opt/homebrew/lib/node_modules/@marp-team/marp-cli/node_modules',
    path.join(homedir(), '.npm-global/lib/node_modules/@marp-team/marp-cli/node_modules'),
  ];
  // 検査専用の chrome-headless-shell。その部品が無い環境（公開版の clone など）では Google Chrome を使う
  const chrome = (() => { try { return createRequire(import.meta.url)('../../mac/lib/headless-chrome.cjs').headlessChrome(); } catch { return null; } })()
    || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const root = roots.find((r) => existsSync(path.join(r, 'puppeteer-core')));
  if (!root) throw new Error('puppeteer-core が見つかりません（marp-cli に同梱のものを使います）');
  if (!chrome || !existsSync(chrome)) throw new Error('検査用の Chrome が見つかりません（headless-chrome --install で入れられます）');
  const puppeteer = createRequire(path.join(root, 'x.js'))('puppeteer-core');
  const dir = path.join(tmpdir(), 'brief-check', path.basename(abs, '.html'));
  mkdirSync(dir, { recursive: true });
  const browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--hide-scrollbars'] });
  try {
    const results = [];
    for (const [label, width, height] of [['PC', 1280, 900], ['スマホ', 390, 844]]) {
      const page = await browser.newPage();
      await page.setViewport({ width, height, deviceScaleFactor: 1 });
      await page.goto(pathToFileURL(abs).href, { waitUntil: 'load', timeout: 30000 });
      const size = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      const file = path.join(dir, `${label === 'PC' ? 'pc' : 'sp'}.png`);
      await page.screenshot({ path: file, fullPage: true });
      await page.close();
      results.push({ label, width, file, ...size });
    }
    return results;
  } finally {
    await browser.close();
  }
}
