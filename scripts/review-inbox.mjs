#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { SHARE_ORIGIN } from './share-origin.mjs';
import { reviewCredentialsFile } from './instance.mjs';
import { resolveReshareToken } from './share-extension.mjs';
import { filesForBatch, imagesDir, pullImages, recentBatches } from './phone-images.mjs';

// インボックスの API はインスタンスの共有くんの /api（instance.json の shareOrigin）
const API_BASE = (process.env.MY_BRIEFS_REVIEW_API ?? `${SHARE_ORIGIN}/api`).replace(/\/$/, '');
const CREDENTIALS_FILE = reviewCredentialsFile();

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function credentials() {
  if (!existsSync(CREDENTIALS_FILE)) return null;
  try {
    const parsed = JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8'));
    return typeof parsed.deviceToken === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function saveCredentials(value) {
  mkdirSync(path.dirname(CREDENTIALS_FILE), { recursive: true, mode: 0o700 });
  writeFileSync(CREDENTIALS_FILE, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(CREDENTIALS_FILE, 0o600);
}

async function request(pathname, { method = 'GET', body, authenticated = true } = {}) {
  const saved = credentials();
  if (authenticated && !saved) {
    throw Object.assign(new Error('Macが未登録です。共有くんのインボックスで登録コードを発行してください。'), {
      code: 'NOT_PAIRED',
    });
  }
  const serializedBody = body ? JSON.stringify(body) : undefined;
  const response = await fetch(`${API_BASE}${pathname}`, {
    method,
    headers: {
      ...(serializedBody ? {
        'content-type': 'application/json',
        'x-amz-content-sha256': createHash('sha256').update(serializedBody).digest('hex'),
      } : {}),
      ...(authenticated ? { 'x-review-device-token': saved.deviceToken } : {}),
    },
    body: serializedBody,
    signal: AbortSignal.timeout(15_000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error ?? `インボックスとの通信に失敗しました（${response.status}）`);
  }
  return payload;
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function stdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

async function pair() {
  const code = process.argv[3];
  if (!code) throw new Error('使い方: review-inbox.mjs pair <登録コード>');
  const deviceName = option('--name') ?? `Claude Code / ${hostname()}`;
  const result = await request('/pairings/claim', {
    method: 'POST',
    authenticated: false,
    body: { code, deviceName },
  });
  saveCredentials({
    deviceToken: result.deviceToken,
    deviceName: result.deviceName,
    apiBase: API_BASE,
    pairedAt: new Date().toISOString(),
  });
  process.stdout.write(`${JSON.stringify({ ok: true, deviceName: result.deviceName })}\n`);
}

async function push() {
  const sessionId = option('--session');
  if (!sessionId) throw new Error('--session が必要です');
  const raw = option('--file')
    ? readFileSync(option('--file'), 'utf8')
    : await stdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    throw new Error('確認事項のJSONが不正です');
  }
  const cards = Array.isArray(input) ? input : [input];
  const created = [];
  for (const card of cards) {
    const result = await request('/reviews', {
      method: 'POST',
      body: { ...card, sessionId },
    });
    created.push(result.item);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, created }, null, 2)}\n`);
}

async function answered(sessionId) {
  const query = new URLSearchParams({ status: 'answered' });
  if (sessionId) query.set('sessionId', sessionId);
  const result = await request(`/reviews?${query}`);
  return result.items ?? [];
}

/**
 * --all を付けると、このMacが登録した全セッション分の回答を返す。
 * セッション単位の pull では、前のセッションで送ったカードへの回答が
 * 誰にも取り込まれないまま残るため、取りこぼしの掃除に使う。
 */
async function pull() {
  const sessionId = option('--session');
  const all = process.argv.includes('--all');
  if (!sessionId && !all) throw new Error('--session が必要です（全セッション分は --all）');
  const items = await answered(all ? undefined : sessionId);
  const mine = sessionId ? items.filter((item) => item.sessionId === sessionId) : items;
  const others = items.filter((item) => !sessionId || item.sessionId !== sessionId);
  process.stdout.write(`${JSON.stringify({ ok: true, items: mine, otherSessions: all ? others : undefined }, null, 2)}\n`);
}

/**
 * スマホから本人が置いた依頼を取り出す。pull（Claudeが送ったカードへの回答）とは
 * 向きが逆で、こちらは着手すべき作業そのものが入っている。
 * 投げた順に返すので、上から順に処理すれば思いついた順と一致する。
 * 依頼ごとの起動先を確認してから complete で閉じる。起動失敗・行き先未確定は残す。
 */
async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`画像を取り出せませんでした（${response.status}）`);
  return Buffer.from(await response.arrayBuffer());
}

// スマホから送った画像を取り込む。--recent なら取り込み済みの直近の束も合わせて返す
// （「さっき送った画像見て」で、別の取り込みが先に拾っていた場合に備える）
/** 束のファイルを画像と全文（.txt）へ分ける。全文は長い依頼の本体 */
function attachedFiles(files) {
  const texts = files.filter((file) => file.endsWith('.txt'));
  const images = files.filter((file) => !file.endsWith('.txt'));
  return { ...(images.length > 0 ? { images } : {}), ...(texts.length > 0 ? { texts } : {}) };
}

async function images() {
  const pulled = await pullImages({ request, download });
  const recent = process.argv.includes('--recent') ? recentBatches(5) : [];
  process.stdout.write(`${JSON.stringify({
    ok: true,
    dir: imagesDir(),
    pulled,
    ...(process.argv.includes('--recent') ? { recent } : {}),
    next: pulled.length > 0
      ? 'files の画像を Read で開いて読む。taskId がある束は /inbox の依頼に添えられた画像なので、その依頼と一緒に扱う。'
      : '新しく届いた画像はありません。recent に直近の取り込み済みの束があればそれを読む。',
  }, null, 2)}\n`);
}

async function inbox() {
  const result = await request('/reviews');
  const open = (result.items ?? [])
    .filter((item) => item.source === 'owner' && item.status !== 'completed');
  // 画像つきの依頼は、受付の時点で画像を手元へ取り込み、依頼に置き場を添える
  const attached = open.map((item) => item.attachmentBatch).filter(Boolean);
  let imageError = null;
  if (attached.length > 0) {
    try {
      await pullImages({ request, download, only: attached });
    } catch (error) {
      imageError = error instanceof Error ? error.message : '画像を取り込めませんでした';
    }
  }
  const requests = open
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map((item) => ({
      id: item.id,
      question: item.question,
      // 本人がスマホで打ったプロジェクト名のヒント。呼び名そのままなので、パスの確定は取り込む側で行う。
      // 空なら指定なし＝どこを起点にするかは依頼文から判断する。
      target: item.target || null,
      // 添付された画像の置き場（取り込み済みのもの）。担当セッションへ依頼と一緒に渡す
      ...(item.attachmentBatch ? attachedFiles(filesForBatch(item.attachmentBatch)) : {}),
      createdAt: item.createdAt,
      hoursAgo: Math.round((Date.now() - new Date(item.createdAt).getTime()) / 3_600_000),
    }));
  // 無人ルーチン（sessionId が routine-*）が立てたカードへの回答。ルーチンは回答を読みに来ないので、
  // ここで拾わないと「承認したのに誰も取り込まない」まま残る。
  // 対話セッションのカードはそのセッションの watch / pull が拾うので触らない。
  const routineAnswered = (result.items ?? [])
    .filter((item) => item.status === 'answered' && String(item.sessionId ?? '').startsWith('routine-'))
    .sort((a, b) => String(a.respondedAt).localeCompare(String(b.respondedAt)));
  // 本人の作業（kind: todo）に「済んだ」を返したカードは、作業ではなく完了の合図。閉じるだけでよい。
  // 「スルー」も作業の依頼ではない（上げなくてよかった、の合図）。閉じるだけでよい
  const isDoneSignal = (item) => (item.kind === 'todo' && item.responseKind === 'approve')
    || item.responseKind === 'skip' || item.responseText === 'スルー'
    || /^\[[^\]]+\]\s*【迷った件】/.test(String(item.title ?? ''));
  const routineDone = routineAnswered.filter(isDoneSignal).map(({ id, title }) => ({ id, title }));
  const routineAnswers = routineAnswered
    .filter((item) => !isDoneSignal(item))
    .map(({ id, sessionId, kind, title, question, context, recommendation, responseKind, responseText, respondedAt }) => ({
      id, sessionId, kind: kind || '', title, question, context, recommendation, responseKind, responseText, respondedAt,
    }));
  // 承認を待たずに進めてよい引き継ぎ（handoff の既定。sessionId routine-handoff-auto）。
  // 立った時点で実行の許可が出ているので、回答を待たずに受付が配る。止めたいときは本人がコメントか「スルー」で返す
  const routineAutoRuns = (result.items ?? [])
    .filter((item) => item.sessionId === 'routine-handoff-auto' && item.status === 'waiting')
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    .map(({ id, sessionId, kind, title, context, recommendation, createdAt }) => ({
      id, sessionId, kind: kind || 'run', title, context, recommendation, createdAt,
    }));
  // 名簿への閲覧リクエストで本人が承認したもの。名簿へ足す作業は member:approve が行い、カードもそこで「済み」になる
  const memberRequests = (result.items ?? [])
    .filter((item) => item.source === 'member-request' && item.status === 'answered' && item.responseKind === 'approve')
    .sort((a, b) => String(a.respondedAt).localeCompare(String(b.respondedAt)))
    .map(({ id, title, question, memberGroup, respondedAt }) => ({ id, title, question, memberGroup, respondedAt }));
  // 期限切れの共有URLへの再閲覧リクエストに、本人が承認かコメントで答えたもの。
  // sessionId が routine- でないので上の routineAnswered には入らず、ここで拾わないと誰も読まない。
  // 承認は「配ったURLのまま延ばす」。コメントは文面どおりに扱う（延長の依頼か、新しいURLで渡すか）
  const reshareRequests = (result.items ?? [])
    .filter((item) => item.source === 'reshare-request' && item.status === 'answered')
    .sort((a, b) => String(a.respondedAt).localeCompare(String(b.respondedAt)))
    .map((item) => {
      const token = resolveReshareToken(item);
      return {
        id: item.id, title: item.title, question: item.question,
        responseKind: item.responseKind, responseText: item.responseText, respondedAt: item.respondedAt,
        ...(token ? { slug: token.slug, mode: token.mode, from: token.from } : { tokenError: '元のURLの範囲と期限を割り出せませんでした' }),
      };
    });
  process.stdout.write(`${JSON.stringify({
    ok: true,
    requests,
    memberRequests,
    reshareRequests,
    ...(reshareRequests.length > 0
      ? { reshareNext: 'reshareRequests は期限切れの共有URLへの再閲覧リクエストに本人が答えたもの。承認、または延長を頼むコメントなら extendCommand を1回打つ（配ったURLのまま延ばして publish する）。新しいURLで渡す等の別の指示なら担当を起こす。済んだら complete <id> で閉じ、pages.yaml を git-ship で commit する。' }
      : {}),
    ...(memberRequests.length > 0
      ? { memberNext: 'memberRequests は名簿への閲覧リクエストを本人が承認したもの。そのインボックスの実体で npm run member:approve を1回打つと、全件を名簿へ足して deploy し、カードを「済み」にする。続けて cdk.json を git-ship で commit する。complete は呼ばない。' }
      : {}),
    ...(imageError ? { imageError } : {}),
    routineAnswers,
    routineDone,
    routineAutoRuns,
    ...(routineAutoRuns.length > 0
      ? { routineAutoNext: 'routineAutoRuns は別の端末・セッションが承認なしで回した引き継ぎ。本人の承認を待たず、recommendation に書かれた作業を routineAnswers の承認と同じ扱いで対象リポジトリへ振り分け、起動先を確認してから complete <id> で閉じる。外部への送信・公開・削除・課金は担当セッションが送る直前で本人に確かめる。' }
      : {}),
    ...(routineAnswers.length > 0
      ? { routineNext: 'routineAnswers はルーチンが立てたカードへの本人の回答。kind が run の承認は recommendation に書かれた作業そのものを実行してよいという許可。コメントなら responseText を元の文脈とともに扱う。requests と同じ手順で対象リポジトリへ振り分け、起動先を確認してから complete <id> で閉じる。' }
      : {}),
    ...(routineDone.length > 0
      ? { routineDoneNext: 'routineDone は本人が「済んだ」を押した、本人の作業の知らせ。作業は不要なので complete <id> で閉じるだけにする。' }
      : {}),
    ...(requests.length > 0
      ? { next: '古い順に1件ずつ対象リポジトリを裏取りし、原則1依頼1新規セッションで自動起動する。現在のリポジトリと話題がともに一致するものはこのセッションで引き受ける。同じファイルを触る依頼は順番にする。現在のツールの inbox スキルに従い、起動記録と実際の起動先を確認できた依頼だけ complete <id> で閉じる。失敗・未確定・順番待ちは残す。target はヒントであり、パスの確定には根拠が要る。images がある依頼は、その画像の絶対パスを依頼の原文と一緒に担当へ渡し、Read で開いて読ませる。texts がある依頼は、依頼文が先頭の抜粋で、全文はそのテキストファイルにある。パスを担当へ渡し、全文を Read で読ませる。' }
      : {}),
  }, null, 2)}\n`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PID_FILE = (sessionId) =>
  path.join(homedir(), '.cache', 'my-briefs', `review-watch-${sessionId.replace(/[^\w-]/g, '')}.pid`);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 回答が届くまで待つ常駐プロセス。回答を見つけた時点で標準出力へ書いて終了する。
 * Claude Code のバックグラウンド実行から呼ぶと、終了がそのまま通知になるので、
 * ローカルで会話を続けている最中にスマホから返された指示を取りこぼさない。
 */
async function watch() {
  const sessionId = option('--session');
  if (!sessionId) throw new Error('--session が必要です');
  const interval = Number(option('--interval') ?? 45) * 1000;
  const timeoutMs = Number(option('--timeout') ?? 4 * 60 * 60) * 1000;

  const pidFile = PID_FILE(sessionId);
  if (existsSync(pidFile)) {
    const previous = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    if (Number.isInteger(previous) && previous !== process.pid && alive(previous)) {
      process.stdout.write(`${JSON.stringify({ ok: true, alreadyWatching: true, pid: previous })}\n`);
      return;
    }
  }
  mkdirSync(path.dirname(pidFile), { recursive: true });
  writeFileSync(pidFile, `${process.pid}\n`);
  const cleanup = () => {
    try {
      if (existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        rmSync(pidFile);
      }
    } catch { /* 後片付けの失敗は無視する */ }
  };
  process.on('SIGINT', () => { cleanup(); process.exit(0); });
  process.on('SIGTERM', () => { cleanup(); process.exit(0); });

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let failures = 0;
  try {
    while (Date.now() < deadline) {
      try {
        const items = await answered(sessionId);
        failures = 0;
        if (items.length > 0) {
          process.stdout.write(`${JSON.stringify({
            ok: true,
            found: true,
            waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
            items,
            next: 'スマホから回答が届いた。内容を追加指示として現在の作業へ反映し、対応できたカードだけ review-inbox.mjs complete <id> で閉じる。作業を続けるなら watch を再度バックグラウンドで起動する。',
          }, null, 2)}\n`);
          return;
        }
      } catch (error) {
        // 未登録は待っても直らないので即やめる。通信断（スリープ・VPN切断）は粘る。
        if (error.code === 'NOT_PAIRED') throw error;
        failures += 1;
        if (failures >= 30) throw new Error(`インボックスへ${failures}回連続で繋がりませんでした: ${error.message}`);
        await sleep(Math.min(interval * failures, 300_000));
        continue;
      }
      // 送った直後は本人が画面を見ている可能性が高いので、最初の5分だけ短く刻む。
      await sleep(Date.now() - startedAt < 300_000 ? Math.min(interval, 20_000) : interval);
    }
    process.stdout.write(`${JSON.stringify({
      ok: true,
      found: false,
      timedOut: true,
      waitedSeconds: Math.round((Date.now() - startedAt) / 1000),
    }, null, 2)}\n`);
  } finally {
    cleanup();
  }
}

/**
 * watch を止める。pidfile 経由で狙ったセッションだけを落とせるので、
 * 並行セッションが走っているときに pkill で全部巻き込む事故を避けられる。
 */
async function stop() {
  const sessionId = option('--session');
  const all = process.argv.includes('--all');
  if (!sessionId && !all) throw new Error('--session が必要です（全セッション分は --all）');
  const dir = path.dirname(PID_FILE('x'));
  const files = all
    ? (existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith('review-watch-')) : [])
    : [path.basename(PID_FILE(sessionId))];
  const stopped = [];
  const notRunning = [];
  for (const name of files) {
    const file = path.join(dir, name);
    const session = name.replace(/^review-watch-/, '').replace(/\.pid$/, '');
    const pid = existsSync(file) ? Number.parseInt(readFileSync(file, 'utf8').trim(), 10) : NaN;
    if (!Number.isInteger(pid) || !alive(pid)) {
      notRunning.push(session);
      if (existsSync(file)) rmSync(file);
      continue;
    }
    process.kill(pid, 'SIGTERM');
    // SIGTERM ハンドラが pidfile を消して終わるのを少しだけ待つ
    for (let i = 0; i < 20 && alive(pid); i += 1) await sleep(100);
    if (alive(pid)) process.kill(pid, 'SIGKILL');
    if (existsSync(file)) rmSync(file);
    stopped.push({ session, pid });
  }
  // 止めた時点で残っているカードを必ず出す。監視を切ると誰も見に行かなくなるので、
  // 「回答したのに取り込まれないカード」を黙って置き去りにしないための機械的な歯止め。
  const query = new URLSearchParams();
  const leftovers = (await request(`/reviews?${query}`))
    .items.filter((item) => item.status !== 'completed')
    .map((item) => ({
      id: item.id,
      status: item.status,
      title: item.title,
      sessionId: item.sessionId,
      thisSession: Boolean(sessionId) && item.sessionId === sessionId,
      minutesAgo: Math.round((Date.now() - new Date(item.updatedAt).getTime()) / 60_000),
      responseText: item.responseText,
    }));
  process.stdout.write(`${JSON.stringify({
    ok: true,
    stopped,
    notRunning,
    leftovers,
    ...(leftovers.length > 0
      ? { next: '未完了のカードが残っている。answered は追加指示なので反映してから complete <id> で閉じる。waiting は問いが生きているか確認し、不要なら complete で閉じる。他セッション由来のものは由来プロジェクトを添えて本人へ示し、引き取る・resumeする・閉じるを決めてもらう。' }
      : {}),
  }, null, 2)}\n`);
}

/**
 * 指定セッションが立てて、まだ誰も返していないカード（waiting）を返す。
 * 巡回ルーチンが「前に出したカードが片付いたか」を確かめるための入力で、
 * answered（本人のコメント付き）は追加指示なので対象にしない。
 */
/** このMacの登録の期限（登録から180日）。受け取り係が期限前に知らせるために使う */
async function device() {
  const { deviceExpiresAt } = await request('/reviews?status=answered');
  process.stdout.write(`${JSON.stringify({ ok: true, expiresAt: deviceExpiresAt ?? null })}\n`);
}

async function list() {
  const sessionId = option('--session');
  if (!sessionId) throw new Error('--session が必要です');
  // --status answered は、本人が答えたまま誰も閉じないカードを片付ける係（handoff-pickup）が使う
  const wanted = option('--status') ?? 'waiting';
  const query = new URLSearchParams({ status: wanted, sessionId });
  const items = ((await request(`/reviews?${query}`)).items ?? [])
    .filter((item) => item.sessionId === sessionId && item.status === wanted)
    // target が抜けると、受け取り係が会社宛てのカードを見分けられず仕事用の箱へ移せない
    .map(({ id, kind, title, question, context, recommendation, target, responseKind, createdAt }) => ({
      id, kind: kind || '', title, question, context, recommendation, target: target || '', responseKind: responseKind || '', createdAt,
    }));
  process.stdout.write(`${JSON.stringify({ ok: true, items }, null, 2)}\n`);
}

// 本人が「スルー」を押したルーチンのカード（直近 days 日）。ルーチンが「上げなくてよかった例」として読む
async function skipped() {
  const sessionId = option('--session');
  if (!sessionId) throw new Error('--session が必要です');
  const days = Number(option('--days') ?? 30);
  const since = Date.now() - days * 86_400_000;
  const query = new URLSearchParams({ sessionId });
  const result = await request(`/reviews?${query}`);
  const items = (result.items ?? [])
    .filter((item) => item.sessionId === sessionId && (item.responseKind === 'skip' || item.responseText === 'スルー')
      && new Date(item.respondedAt ?? item.updatedAt ?? 0).getTime() >= since)
    .map(({ title, question, respondedAt }) => ({ title, question, respondedAt }));
  process.stdout.write(`${JSON.stringify({ ok: true, items }, null, 2)}\n`);
}

async function complete() {
  const ids = process.argv.slice(3).filter((arg) => !arg.startsWith('--'));
  if (ids.length === 0) throw new Error('完了にする確認事項IDが必要です');
  const completed = [];
  for (const id of ids) {
    const result = await request(`/reviews/${encodeURIComponent(id)}/complete`, { method: 'POST' });
    completed.push(result.item.id);
  }
  process.stdout.write(`${JSON.stringify({ ok: true, completed })}\n`);
}

async function status() {
  const saved = credentials();
  process.stdout.write(`${JSON.stringify({
    paired: Boolean(saved),
    deviceName: saved?.deviceName ?? null,
    credentialsFile: CREDENTIALS_FILE,
  })}\n`);
}

const command = process.argv[2];
try {
  if (command === 'pair') await pair();
  else if (command === 'push') await push();
  else if (command === 'pull') await pull();
  else if (command === 'inbox') await inbox();
  else if (command === 'watch') await watch();
  else if (command === 'stop') await stop();
  else if (command === 'complete') await complete();
  else if (command === 'list') await list();
  else if (command === 'skipped') await skipped();
  else if (command === 'status') await status();
  else if (command === 'images') await images();
  else if (command === 'device') await device();
  else throw new Error('使い方: review-inbox.mjs <pair|push|pull|inbox|watch|stop|complete|list|skipped|status|images|device>');
} catch (error) {
  fail(error instanceof Error ? error.message : 'インボックスの操作に失敗しました');
}
