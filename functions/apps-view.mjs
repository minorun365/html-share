// アプリ管理（/apps/）のタイルを、集めた写しから組み立てる。AWS も表も触らない純粋な関数だけを置く。
//
// 状態は4つ：ok（正常）・bad（要対応）・unknown（未計測。集まっていない・Macから届いていない）・none（監視なし）
const HOUR = 3600_000;
const AWS_STALE_MS = 20 * 60_000; // 5分おきの収集が3回以上抜けた
const MAC_STALE_MS = 24 * HOUR; // Mac は蓋を閉じるので、1日届かないときだけ「未計測」に落とす
const MAC_LABELS = { company: '仕事用Mac', personal: '個人用Mac' };
const WEEK = '日月火水木金土';

/** 名前の * だけを何でも一致として扱う */
export function matchName(pattern, name) {
  const re = pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${re}$`).test(name);
}

export const metricKey = (kind, item) => `${kind}:${item.region}/${item.name}`;

export function jstDay(iso) {
  const d = new Date(Date.parse(iso) + 9 * HOUR);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}（${WEEK[d.getUTCDay()]}）`;
}

/** JST の日付（YYYY-MM-DD） */
export const jstDate = (ms) => new Date(ms + 9 * HOUR).toISOString().slice(0, 10);

/** 数の取り元の書き方 `cw:<region>/<名前空間>/<指標>`・`lambda:<region>/<名前>`・`agent:<region>/<名前>` を読む */
export function parseSource(source) {
  const [, kind, region, rest] = source.match(/^(cw|lambda|agent):([a-z0-9-]+)\/(.+)$/) ?? [];
  if (!kind) throw new Error(`数の取り元が読めません: ${source}`);
  if (kind !== 'cw') return { kind, item: { region, name: rest } };
  const cut = rest.lastIndexOf('/');
  return { kind, item: { region, namespace: rest.slice(0, cut), name: rest.slice(cut + 1) } };
}

const count = (n) => Math.round(n).toLocaleString('ja-JP');

/** 直近24時間の失敗が3回以上か1割以上なら要対応。たまの1回では騒がない */
export function metricCheck(item, m, now) {
  if (!m) return { label: item.label, state: 'unknown', text: '未計測' };
  const text = `${count(m.runs)}回・エラー${count(m.errors)}`;
  if (m.errorsDay >= 3 || (m.errorsDay > 0 && m.errorsDay >= m.runsDay * 0.1)) {
    return { label: item.label, state: 'bad', text, problem: `直近24時間に${count(m.runsDay)}回のうち${count(m.errorsDay)}回失敗しています` };
  }
  // 指標は1時間の区切りで届くので、区切りと収集の間隔のぶん2時間の余裕を足す
  if (item.within && (!m.lastAt || now - Date.parse(m.lastAt) > (item.within + 2) * HOUR)) {
    return { label: item.label, state: 'bad', text, problem: `${item.within}時間以内に動くはずの処理が動いていません` };
  }
  return { label: item.label, state: 'ok', text, okText: item.within ? `${item.label}が動いている` : `${item.label}が失敗していない` };
}

const alarmUrl = (region, name) => `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#alarmsV2:alarm/${encodeURIComponent(name)}`;
const lambdaUrl = (region, name) => `https://${region}.console.aws.amazon.com/lambda/home?region=${region}#/functions/${encodeURIComponent(name)}?tab=monitoring`;

function alarmChecks(app, alarms) {
  const taken = new Set(); // 同じアラームに2行が当たるときは、先に書いた行を使う
  return (app.alarm ?? []).flatMap((want) => {
    if (!alarms) return [{ label: 'アラーム', state: 'unknown', text: '未計測' }];
    const all = alarms.items.filter((a) => a.region === want.region && matchName(want.name, a.name));
    const hits = all.filter((a) => !taken.has(`${a.region}/${a.name}`));
    hits.forEach((a) => taken.add(`${a.region}/${a.name}`));
    if (!all.length) return [{ label: want.name, state: 'bad', text: '見つかりません', problem: '登録したアラームがAWSにありません' }];
    return hits.map((a) => {
      const label = a.name.replace(/^[^｜]+｜/, '');
      const url = alarmUrl(a.region, a.name);
      if (a.state === 'ALARM') return { label, state: 'bad', text: '発報中', problem: 'アラームが発報しています', url };
      // データ不足は、処理が無い時間帯のアラームでふつうに起きる
      return { label, state: 'ok', text: a.state === 'OK' ? '正常' : 'データなし', url, okText: want.label ?? `アラーム「${label}」は出ていない` };
    });
  });
}

function httpChecks(app, http) {
  return (app.http ?? []).map((url) => {
    const got = http?.items[url];
    if (!got) return { label: 'サイトの応答', state: 'unknown', text: '未計測' };
    // 1回だけの失敗は通信の揺れと見分けられないので、続けて2回で要対応にする
    const bad = got.fails >= 2;
    if (app.internal?.includes(url)) {
      const open = got.status >= 200 && got.status < 400;
      return { label: 'サイトの応答', okText: 'サイトが応答し、社外からは開けない', state: bad ? 'bad' : 'ok', text: got.status ? String(got.status) : '応答なし',
        ...(bad ? { problem: open ? '社内限定のはずが、社外から開けます' : 'サイトが応答していません', url } : {}) };
    }
    return { label: 'サイトの応答', okText: 'サイトを開ける', state: bad ? 'bad' : 'ok', text: got.status ? String(got.status) : '応答なし',
      ...(bad ? { problem: 'サイトを開けません', url } : {}) };
  });
}

function macChecks(app, macs, now) {
  const out = [];
  const fresh = (mac) => now - Date.parse(mac.receivedAt) <= MAC_STALE_MS;
  const targets = (where) => (where === 'company'
    ? [macs.find((m) => m.mac === 'company') ?? { mac: 'company', missing: true }]
    : macs.length ? macs : [{ mac: 'company', missing: true }]);
  const each = (where, label, read) => {
    const list = targets(where);
    for (const mac of list) {
      const name = list.length > 1 ? `${label}（${MAC_LABELS[mac.mac]}）` : label;
      if (mac.missing) out.push({ label: name, state: 'unknown', text: '未受信' });
      else if (!fresh(mac)) out.push({ label: name, state: 'unknown', text: `${jstDay(mac.receivedAt)}から未受信` });
      else out.push({ label: name, ...read(mac, name) });
    }
  };
  for (const job of app.job ?? []) {
    each(job.where, job.label, (mac, name) => {
      const got = mac.jobs?.[job.name];
      if (!got) return { state: 'unknown', text: '未計測' };
      if (got.state === 'missing') return { state: 'bad', text: '未登録', problem: `${MAC_LABELS[mac.mac]}に定期実行が登録されていません` };
      if (got.state === 'fail') return { state: 'bad', text: `終了コード ${got.code}`, problem: `${MAC_LABELS[mac.mac]}で前回の実行が失敗しました` };
      return { state: 'ok', text: got.running ? '動作中' : '正常終了', running: got.running, okText: name };
    });
  }
  for (const log of app.log ?? []) {
    each(log.where, '前回の実行', (mac) => {
      const got = mac.logs?.[log.name];
      if (!got) return { state: 'unknown', text: '未計測' };
      const text = got.at ? `${jstDay(got.at)}に完了` : '記録なし';
      // 完了からの日数は受信時ではなく今の時刻で見る（Mac が止まったまま正常に見えないように）
      const late = !got.at || now - Date.parse(got.at) > log.days * 24 * HOUR;
      return late ? { state: 'bad', text, problem: `${log.days}日以内に完了した記録がありません` } : { state: 'ok', text, at: got.at, okText: `${log.days}日以内に実行が終わっている` };
    });
  }
  return out;
}

const rank = { bad: 3, unknown: 2, ok: 1 };

const jst = (iso) => new Date(Date.parse(iso) + 9 * HOUR).toISOString();
const md = (day) => `${+day.slice(5, 7)}/${+day.slice(8, 10)}`;

/** 時刻を「20:48」「昨日 19:55」「12/20」にする。exact でない値（1時間の区切り）は日付だけ */
function whenText(iso, now, exact = true) {
  const day = jst(iso).slice(0, 10);
  const time = exact ? jst(iso).slice(11, 16) : '';
  if (day === jstDate(now)) return time || '今日';
  if (day === jstDate(now - 24 * HOUR)) return `昨日 ${time}`.trim();
  return md(day);
}

export function yenText(yen) {
  if (yen < 1) return '1円未満';
  return `${(yen >= 1000 ? Math.round(yen / 100) * 100 : Math.round(yen)).toLocaleString('ja-JP')}円`;
}

/** 一覧に出す短い状態（q）と、詳細の表（rows）・グラフ（chart）・見張りの文（watch） */
function describe(app, state, checks, groups, { counts, cost, http, metrics, macs, rate, now }) {
  const rows = [...(app.when ? [['いつ動くか', app.when]] : []), ...(app.row ?? []).map((x) => [x.label, x.value])];
  let q = app.row?.length ? `${app.row[0].label} ${app.row[0].value.replace(/（.*/, '')}` : '';
  let chart = null;

  // 数。1つめは一覧とグラフにも出す。日付が変わったあと集め直すまでの間は「今日」と言わない
  const today = counts?.days?.at(-1) === jstDate(now);
  (app.count ?? []).forEach((c, i) => {
    const got = counts?.items?.[c.source];
    if (!got) return;
    const value = `${count(got.days.at(-1))}${c.unit}`;
    const when = today ? '今日' : md(counts.days.at(-1));
    rows.push([`${when}の${c.label}`, value]);
    if (c.total && got.total != null) rows.push([c.total, `${count(got.total)}${c.unit}`]);
    if (i === 0) {
      q = `${when} ${value}`;
      chart = { label: `${c.label}の数`, unit: c.unit, today, days: counts.days.map((d, n) => ({ day: jstDay(`${d}T00:00:00+09:00`), value: got.days[n] })) };
    }
  });

  if (app.last) {
    const exact = counts?.last?.[app.last.source];
    const { kind, item } = parseSource(app.last.source);
    const at = exact ?? metrics?.items?.[metricKey(kind, item)]?.lastAt;
    if (at) {
      const text = whenText(at, now, Boolean(exact));
      q = /^\d\d:/.test(text) ? `${text} に${app.last.verb}` : text;
      rows.push([`最後の${app.last.verb}`, /^\d\d:/.test(text) ? `今日 ${text}` : text]);
    }
  }

  const mac = groups.mac;
  const onMacs = (app.app ?? []).length ? macs.filter((m) => now - Date.parse(m.receivedAt) <= HOUR) : [];
  if (onMacs.length) {
    const running = onMacs.filter((m) => app.app.some((name) => m.apps?.[name]));
    q = running.length ? '起動中' : '停止中';
    rows.push(['状態', running.length ? `${running.map((m) => MAC_LABELS[m.mac]).join('と')}で起動中` : '起動していません']);
  } else if (app.app?.length) {
    q = '未受信';
    rows.push(['状態', 'Macから未受信']);
  } else if (mac.length && !groups.metric.length && state === 'ok') {
    const log = mac.find((c) => c.at);
    if (log) {
      q = `${md(jst(log.at))} に完了`;
      rows.push(['最後の実行', jstDay(log.at)]);
    } else {
      q = '正常'; // 定期実行は、たまたま動いている最中でも同じ言葉にする
      rows.push(['状態', mac.length > 1 ? `${mac.length}つとも正常` : q]);
    }
  }
  if (groups.http.length && !chart && !app.row?.length && http?.at) {
    if (state !== 'bad') rows.push(['状態', app.internal?.length ? '応答あり（社内限定）' : '表示できます']);
    rows.push(['最後の確認', `${jstDate(Date.parse(http.at)) === jstDate(now) ? '今日 ' : ''}${whenText(http.at, now)}`]);
  }

  if (state === 'bad') q = '不具合';
  else if (state === 'unknown' && (!q || (app.row?.length && !chart))) q = checks.find((c) => c.state === 'unknown').text;
  else if (state === 'none' && !q && app.group !== 'web') { q = '監視なし'; rows.push(['状態', '監視していません']); }

  const tags = app.cost ?? [];
  if (tags.length && cost?.months) {
    cost.months.forEach((_, n) => {
      const i = cost.months.length - 1 - n;
      const usd = tags.reduce((sum, tag) => sum + (cost.items[tag]?.[i] ?? 0), 0);
      if (n === 0 || usd > 0) rows.push([`${+cost.months[i].slice(5)}月のAWS費用`, yenText(usd * rate)]);
    });
  }
  const watch = checks.map((c) => ({
    state: c.state, url: c.state === 'bad' ? c.url ?? null : null,
    text: c.state === 'bad' ? `${c.label}：${c.problem}` : c.state === 'unknown' ? `${c.label}：${c.text}` : c.okText,
  }));
  return { q, rows, chart, watch };
}

const worst = (checks) => checks.reduce((w, c) => (rank[c.state] > (rank[w] ?? 0) ? c.state : w), 'none');

export function buildView({ catalog, unregistered = [], alarms, http, metrics, counts, cost, macs = [], now }) {
  const issues = [];
  const apps = (catalog?.apps ?? []).map((app) => {
    const groups = {
      http: httpChecks(app, http),
      alarm: alarmChecks(app, alarms),
      metric: ['lambda', 'agent'].flatMap((kind) => (app[kind] ?? []).map((item) => {
        const check = metricCheck(item, metrics?.items[metricKey(kind, item)], now);
        return kind === 'lambda' ? { ...check, url: lambdaUrl(item.region, item.name) } : check;
      })),
      mac: macChecks(app, macs, now),
    };
    const checks = Object.values(groups).flat();
    for (const c of checks) {
      if (c.state === 'bad') issues.push({ app: app.name, title: `${app.name}：${c.label}`, text: c.problem, url: c.url ?? null });
    }
    const state = worst(checks);
    return {
      name: app.name, group: app.group, about: app.about, when: app.when ?? null, links: app.link ?? [], icon: app.icon ?? null, shot: app.shot ?? null, state,
      ...describe(app, state, checks, groups, { counts, cost, http, metrics, macs, rate: catalog.rate, now }),
    };
  });
  for (const u of unregistered) {
    issues.push({ title: `${u.id} が一覧に登録されていません`, text: '自作アプリの点検で見つかりました', add: u.id, url: null });
  }
  const awsAt = alarms?.at ?? null;
  const awsStale = !awsAt || now - Date.parse(awsAt) > AWS_STALE_MS;
  if (awsStale && catalog) {
    issues.unshift({ title: 'AWSの情報が更新されていません', text: '5分おきの収集が20分以上止まっています', url: null });
  }
  // 5分おきの収集は動いていても、回数・費用だけ止まることがある
  for (const [label, data, hours] of [['実行回数', metrics, 3], ['利用の数', counts, 2], ['今月の費用', cost, 48]]) {
    if (!awsStale && data && now - Date.parse(data.at) > hours * HOUR) {
      issues.push({ title: `${label}が更新されていません`, text: `${jstDay(data.at)}の値を表示しています`, url: null });
    }
  }
  for (const e of [alarms, metrics, counts, cost]) {
    if (e?.error) issues.push({ title: 'AWSの情報を一部読めませんでした', text: e.error, url: null });
  }
  return {
    apps, issues, awsAt, ledger: catalog?.ledger === 'work' ? 'work' : 'personal', cost: cost?.total && catalog ? yenText(cost.total.at(-1) * catalog.rate) : null,
    macs: macs.map((m) => ({ mac: m.mac, label: MAC_LABELS[m.mac], receivedAt: m.receivedAt })),
  };
}
