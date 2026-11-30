#!/usr/bin/env node
// 配送（S3 への送信）の状況を1行で表示する。
// publish 自体はビルドまでで完了するため、送信が滞っていることに気づけるようにする。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { awsProfile, INSTANCE_DIR, instanceConfig } from './instance.mjs';

const ROOT = INSTANCE_DIR;
const pendingPath = path.join(ROOT, '.publish-pending');
const statePath = path.join(ROOT, '.publish-state.json');

// --ensure-sso: 配送の直前に publish.sh から呼ばれる点検モード。
// 状態表示は出さず、SSO が使えなければ exit 2 を返す（呼び出し側が再ログインを試みる）。
const ensureMode = process.argv.includes('--ensure-sso');

const pending = existsSync(pendingPath);
let state = null;
try {
  if (existsSync(statePath)) state = JSON.parse(readFileSync(statePath, 'utf8'));
} catch {
  // 壊れていたら無視する。表示のためだけの情報なので落とさない
}

const jst = (iso) => {
  if (!iso) return '不明';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '不明';
  return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false });
};

if (ensureMode) {
  // 状態表示はしない。下の SSO 判定だけを行って終わる
} else if (!pending) {
  if (state?.status === 'ok') console.log(`\n📡 配送済み（最終同期 ${jst(state.at)} / ${state.seconds}秒）`);
} else {
  const since = Number(readFileSync(pendingPath, 'utf8').trim()) || 0;
  const waitedMin = since ? Math.floor((Date.now() / 1000 - since) / 60) : 0;

  if (state?.status === 'pending' || state?.status === 'error') {
    console.log(`\n⚠️  未送信（${waitedMin}分待ち）: ${state.note || '送信に失敗しています'}`);
    console.log('   回線が戻れば自動で送られます。急ぐときは npm run publish:now');
  } else if (waitedMin >= 10) {
    console.log(`\n⚠️  未送信のまま${waitedMin}分経過しています。配送デーモンの状態を確認してください`);
    const label = instanceConfig().launchd.syncLabel;
    if (label) console.log(`   launchctl list ${label}`);
  }
}

// 送信を配送デーモンへ切り出したぶん、SSO 失効が publish の場で見えなくなった。
// （切れたまま publish を続けると、配送だけが静かに失敗し続ける）
//
// ⚠️ ~/.aws/sso/cache の expiresAt は「1時間で切れるアクセストークン」の期限であって、
//    再ログインが必要になる時刻ではない。CLI が refresh token で裏から自動更新するため、
//    この値だけを見て警告すると、1時間ごとに必ず誤検知が出る（2026-08-20 に実測して判明。
//    残り30分を切った旨の警告が毎時鳴り、本人へ不要な再ログインを何度も依頼していた）。
//    本当に切れているかは実際に API を叩くまで分からないので、期限切れのときだけ実測する。
function ssoExpiry(profile) {
  const home = os.homedir();
  const configPath = path.join(home, '.aws', 'config');
  if (!existsSync(configPath)) return null;

  // ~/.aws/config を行ベースで読む。正規表現で節を切り出すと、複数行モードの $ が
  // 見出し行の行末にマッチして中身が空になる。
  const sections = new Map();
  let current = null;
  for (const raw of readFileSync(configPath, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = line.match(/^\[(.+)\]$/);
    if (header) {
      current = header[1].trim();
      if (!sections.has(current)) sections.set(current, new Map());
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf('=');
    if (eq > 0) sections.get(current).set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }

  const profileBody = sections.get(`profile ${profile}`) ?? sections.get(profile);
  if (!profileBody) return null;
  const sessionName = profileBody.get('sso_session');
  const startUrl = sessionName
    ? sections.get(`sso-session ${sessionName}`)?.get('sso_start_url')
    : profileBody.get('sso_start_url');
  if (!startUrl) return null;   // SSO ではないプロファイル

  const cacheDir = path.join(home, '.aws', 'sso', 'cache');
  if (!existsSync(cacheDir)) return null;
  for (const name of readdirSync(cacheDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const entry = JSON.parse(readFileSync(path.join(cacheDir, name), 'utf8'));
      if (entry.startUrl === startUrl && entry.expiresAt) return new Date(entry.expiresAt);
    } catch {
      // 壊れたキャッシュは無視する
    }
  }
  return null;
}

// 実際に認証情報が使えるかを確かめる。使えれば黙る（自動更新が効いた場合を含む）。
function ssoUsable(profile) {
  try {
    execFileSync('aws', ['sts', 'get-caller-identity', '--profile', profile], {
      stdio: 'ignore',
      timeout: 20000,
    });
    return true;
  } catch {
    return false;
  }
}

const profile = awsProfile();
const expiry = ssoExpiry(profile);
// 期限内なら確実に使えるので、回線を使わずここで打ち切る。
// 期限切れでも自動更新で復活することが多いため、そのときだけ実測してから警告する。
const ssoDead = Boolean(expiry) && expiry.getTime() <= Date.now() && !ssoUsable(profile);

if (ensureMode) {
  // publish.sh が exit code で受け取る。2 なら再ログインしてから配送へ進む
  process.exit(ssoDead ? 2 : 0);
}

if (ssoDead) {
  console.log('\n🔑 AWS の SSO が切れています。このままでは配送が失敗し続けます');
  const session = instanceConfig().ssoSession;
  console.log(`   aws-sso-guard ${profile}   （または ${session ? `aws sso login --sso-session ${session}` : `aws sso login --profile ${profile}`}）`);
}
