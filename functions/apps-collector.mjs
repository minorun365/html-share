// アプリ管理（/apps/）の AWS 側の写しを集める。画面を開くたびに AWS へ聞かず、ここが書いた物だけを画面が読む。
//   5分おき … CloudWatch アラームの状態と、公開URLの応答
//   1時間おき … Lambda と AgentCore Runtime の回数・エラー（直近7日）。タイルの定義が変わったら、その場でも集める
//   15分おき … タイルに出す利用の数（質問・画像・ページなど。直近14日の日ごと）と、最後に動いた時刻
//   1日1回 … 3か月ぶんの費用を Project タグごとに（Cost Explorer の API は1回ごとに課金されるので増やさない）
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { CloudWatchClient, DescribeAlarmsCommand, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { CostExplorerClient, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { APPS_PK } from './apps-api.mjs';
import { jstDate, metricKey, parseSource } from './apps-view.mjs';

const HOUR = 3600_000;
const COUNT_DAYS = 14;
const LAST_HOURS = 48;
const lastDays = (now) => Array.from({ length: COUNT_DAYS }, (_, i) => jstDate(now - (COUNT_DAYS - 1 - i) * 24 * HOUR));

export function metricQueries(items, period = 3600) {
  return items.flatMap(({ kind, item }, i) => {
    if (kind === 'lambda') {
      const stat = (MetricName) => ({
        Metric: { Namespace: 'AWS/Lambda', MetricName, Dimensions: [{ Name: 'FunctionName', Value: item.name }] }, Period: period, Stat: 'Sum',
      });
      return [{ Id: `r${i}`, MetricStat: stat('Invocations') }, { Id: `e${i}`, MetricStat: stat('Errors') }];
    }
    // Runtime の ARN の末尾は作り直すと変わるので、名前で探す。利用者側の誤り（UserErrors）は失敗に数えない
    const search = (metric) => `SUM(SEARCH('{AWS/Bedrock-AgentCore,Name,Operation,Resource} Name="${item.name}::DEFAULT" Operation="InvokeAgentRuntime" MetricName="${metric}"', 'Sum', ${period}))`;
    return [{ Id: `r${i}`, Expression: search('Invocations'), Period: period }, { Id: `e${i}`, Expression: search('SystemErrors'), Period: period }];
  });
}

/** 1時間ごとの点の並びを、7日の合計・直近24時間・最後に動いた時刻にまとめる */
export function summarizeSeries(runs, errors, now) {
  const sum = (s, from = 0) => s.reduce((total, p) => total + (p.at >= from ? p.value : 0), 0);
  const day = now - 24 * HOUR;
  const last = runs.filter((p) => p.value > 0).reduce((max, p) => Math.max(max, p.at), 0);
  return {
    runs: sum(runs), errors: sum(errors), runsDay: sum(runs, day), errorsDay: sum(errors, day),
    lastAt: last ? new Date(last).toISOString() : null,
  };
}

/** 表から数える数え方。中身（題名・URLなど）は読まず、日付と種類だけを取る */
const TABLE_COUNTS = {
  events: {
    table: () => 'app-events', fields: ['d', 'e', 't', 'o', 'ua'],
    // 試験（t）・本人（o）・クローラー（ua）の分は数えない
    day: (x) => (x.e === 'card' && !x.t && !x.o && !x.ua ? x.d : null),
  },
  pages: {
    table: (names) => names.pages, fields: ['kind', 'date'],
    day: (x) => (x.kind === 'page' && x.date ? jstDate(Date.parse(x.date)) : null),
  },
};

export function createCollector({
  ddb, cloudwatch, costExplorer, fetchImpl = fetch, tableName, pageIndexTable, now = () => Date.now(), log = console,
}) {
  const read = async (sk) => (await ddb.send(new GetCommand({ TableName: tableName, Key: { pk: APPS_PK, sk } }))).Item;
  const write = (sk, data) => ddb.send(new PutCommand({
    TableName: tableName, Item: { pk: APPS_PK, sk, at: new Date(now()).toISOString(), ...data },
  }));
  const fail = (what, error) => {
    log.error(JSON.stringify({ level: 'error', message: `${what}: ${error?.name ?? ''} ${error?.message ?? error}` }));
    return `${what}を読めませんでした（${error?.name ?? 'Error'}）`;
  };

  async function alarms(apps) {
    const regions = [...new Set(apps.flatMap((a) => (a.alarm ?? []).map((x) => x.region)))];
    const items = [];
    let error;
    await Promise.all(regions.map(async (region) => {
      try {
        let NextToken;
        do {
          const page = await cloudwatch(region).send(new DescribeAlarmsCommand({ AlarmTypes: ['MetricAlarm', 'CompositeAlarm'], MaxRecords: 100, NextToken }));
          for (const a of [...(page.MetricAlarms ?? []), ...(page.CompositeAlarms ?? [])]) items.push({ region, name: a.AlarmName, state: a.StateValue });
          NextToken = page.NextToken;
        } while (NextToken);
      } catch (e) { error = fail(`${region} のアラーム`, e); }
    }));
    // 読めなかったときは前回の写しを残す。空で上書きすると、全部「見つかりません」になる
    if (error) {
      const before = await read('AWS#alarms');
      return write('AWS#alarms', { items: before?.items ?? items, error });
    }
    return write('AWS#alarms', { items });
  }

  async function http(apps) {
    const urls = [...new Set(apps.flatMap((a) => a.http ?? []))];
    // 社内IP限定のサイトは、ここ（社外のIP）から見ると 403 が正常
    const internal = new Set(apps.flatMap((a) => a.internal ?? []));
    const before = (await read('AWS#http'))?.items ?? {};
    const items = Object.fromEntries(await Promise.all(urls.map(async (url) => {
      let status = 0;
      try {
        const res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'user-agent': 'app-status-check' } });
        status = res.status;
        await res.body?.cancel();
      } catch { /* 応答なし */ }
      const ok = internal.has(url) ? status === 403 : status >= 200 && status < 400;
      return [url, { status, fails: ok ? 0 : (before[url]?.fails ?? 0) + 1 }];
    })));
    return write('AWS#http', { items });
  }

  async function metrics(apps, catalogAt) {
    const all = apps.flatMap((a) => ['lambda', 'agent'].flatMap((kind) => (a[kind] ?? []).map((item) => ({ kind, item }))));
    const items = {};
    let error;
    const end = new Date(now());
    const start = new Date(now() - 7 * 24 * HOUR);
    await Promise.all([...new Set(all.map((x) => x.item.region))].map(async (region) => {
      const list = all.filter((x) => x.item.region === region);
      try {
        const series = {};
        let NextToken;
        do {
          const page = await cloudwatch(region).send(new GetMetricDataCommand({ MetricDataQueries: metricQueries(list), StartTime: start, EndTime: end, NextToken }));
          for (const r of page.MetricDataResults ?? []) {
            (series[r.Id] ??= []).push(...(r.Timestamps ?? []).map((t, i) => ({ at: new Date(t).getTime(), value: r.Values[i] })));
          }
          NextToken = page.NextToken;
        } while (NextToken);
        list.forEach(({ kind, item }, i) => { items[metricKey(kind, item)] = summarizeSeries(series[`r${i}`] ?? [], series[`e${i}`] ?? [], now()); });
      } catch (e) { error = fail(`${region} の実行回数`, e); }
    }));
    return write('AWS#metrics', { items, catalogAt, ...(error ? { error } : {}) });
  }

  /** CloudWatch の点を [{at, value}] で返す */
  async function points(region, queries, start, end) {
    const out = {};
    let NextToken;
    do {
      const page = await cloudwatch(region).send(new GetMetricDataCommand({ MetricDataQueries: queries, StartTime: new Date(start), EndTime: new Date(end), NextToken }));
      for (const r of page.MetricDataResults ?? []) {
        (out[r.Id] ??= []).push(...(r.Timestamps ?? []).map((t, i) => ({ at: new Date(t).getTime(), value: r.Values[i] })));
      }
      NextToken = page.NextToken;
    } while (NextToken);
    return out;
  }

  /** 日ごとの数。cw: は「その日の累計」を15分おきに書く指標なので日の最大、lambda: と agent: は回数の合計 */
  async function countOne(source) {
    const days = lastDays(now());
    const table = TABLE_COUNTS[source];
    const by = {};
    let total = 0;
    if (table) {
      const names = Object.fromEntries(table.fields.map((f, i) => [`#f${i}`, f]));
      let ExclusiveStartKey;
      do {
        const page = await ddb.send(new ScanCommand({
          TableName: table.table({ pages: pageIndexTable }), ProjectionExpression: Object.keys(names).join(', '), ExpressionAttributeNames: names, ExclusiveStartKey,
        }));
        for (const item of page.Items ?? []) {
          const day = table.day(item);
          if (day) { by[day] = (by[day] ?? 0) + 1; total += 1; }
        }
        ExclusiveStartKey = page.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return { days: days.map((d) => by[d] ?? 0), total };
    }
    const { kind, item } = parseSource(source);
    const query = kind === 'cw'
      ? { Id: 'r0', MetricStat: { Metric: { Namespace: item.namespace, MetricName: item.name }, Period: 900, Stat: 'Maximum' } }
      : metricQueries([{ kind, item }])[0];
    const got = await points(item.region, [query], Date.parse(`${days[0]}T00:00:00+09:00`), now());
    for (const p of got.r0 ?? []) {
      const day = jstDate(p.at);
      by[day] = kind === 'cw' ? Math.max(by[day] ?? 0, p.value) : (by[day] ?? 0) + p.value;
    }
    return { days: days.map((d) => by[d] ?? 0) };
  }

  /** 最後に動いた時刻（分まで）。48時間より前なら、1時間おきの集計の値を画面側が使う */
  async function lastOne(source) {
    const { kind, item } = parseSource(source);
    const [query] = metricQueries([{ kind, item }], 60);
    const got = await points(item.region, [query], now() - LAST_HOURS * HOUR, now());
    const at = (got.r0 ?? []).filter((p) => p.value > 0).reduce((max, p) => Math.max(max, p.at), 0);
    return at ? new Date(at).toISOString() : null;
  }

  async function counts(apps, catalogAt) {
    const before = await read('AWS#counts');
    let error;
    const each = async (keys, one, old, what) => Object.fromEntries(await Promise.all([...new Set(keys)].map(async (key) => {
      try { return [key, await one(key)]; } catch (e) { error = fail(`${key} の${what}`, e); return [key, old?.[key] ?? null]; }
    })));
    const items = await each(apps.flatMap((a) => (a.count ?? []).map((c) => c.source)), countOne, before?.items, '数');
    const last = await each(apps.flatMap((a) => (a.last ? [a.last.source] : [])), lastOne, before?.last, '最後の時刻');
    return write('AWS#counts', { items, last, days: lastDays(now()), catalogAt, ...(error ? { error } : {}) });
  }

  async function cost() {
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const month = day(now()).slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const months = [2, 1, 0].map((back) => new Date(Date.UTC(y, m - 1 - back, 1)).toISOString().slice(0, 7));
    const items = {};
    const total = [0, 0, 0];
    try {
      let NextPageToken;
      do {
        const page = await costExplorer.send(new GetCostAndUsageCommand({
          TimePeriod: { Start: `${months[0]}-01`, End: day(now() + 24 * HOUR) }, Granularity: 'MONTHLY', Metrics: ['UnblendedCost'],
          GroupBy: [{ Type: 'TAG', Key: 'Project' }],
          // クレジットで相殺する前の、使った分の金額を出す
          Filter: { Not: { Dimensions: { Key: 'RECORD_TYPE', Values: ['Credit', 'Refund'] } } }, NextPageToken,
        }));
        for (const result of page.ResultsByTime ?? []) {
          const i = months.indexOf(result.TimePeriod.Start.slice(0, 7));
          for (const g of result.Groups ?? []) {
            const tag = g.Keys[0].replace(/^Project\$/, '');
            const amount = Number(g.Metrics.UnblendedCost.Amount);
            total[i] += amount;
            // タグの無い費用は名前が空で返る。DynamoDB は空の属性名を受け付けない
            if (tag) (items[tag] ??= [0, 0, 0])[i] += amount;
          }
        }
        NextPageToken = page.NextPageToken;
      } while (NextPageToken);
    } catch (e) {
      const before = await read('AWS#cost');
      return write('AWS#cost', { month: before?.month ?? month, months: before?.months ?? months, items: before?.items ?? {}, total: before?.total ?? null, error: fail('今月の費用', e) });
    }
    return write('AWS#cost', { month, months, items, total });
  }

  return async function collect(event = {}) {
    const saved = await read('CATALOG');
    if (!saved) return { skipped: 'タイルの定義がまだ届いていません' };
    const { apps } = saved.catalog;
    const run = new Set(event.run ?? ['alarms', 'http']);
    if (!run.has('metrics') && (await read('AWS#metrics'))?.catalogAt !== saved.catalogAt) run.add('metrics');
    if (!run.has('counts') && (await read('AWS#counts'))?.catalogAt !== saved.catalogAt) run.add('counts');
    if (!run.has('cost') && !(await read('AWS#cost'))?.months) run.add('cost');
    const jobs = { alarms: () => alarms(apps), http: () => http(apps), metrics: () => metrics(apps, saved.catalogAt), counts: () => counts(apps, saved.catalogAt), cost };
    // 1つ失敗しても残りは書き終える。失敗は最後に投げ、Lambda のエラーとして残す
    const failed = (await Promise.allSettled([...run].map((name) => jobs[name]()))).find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    return { ran: [...run] };
  };
}

const clients = new Map();
const cloudwatchFor = (region) => {
  if (!clients.has(region)) clients.set(region, new CloudWatchClient({ region }));
  return clients.get(region);
};

let collector;
export async function handler(event) {
  collector ??= createCollector({
    ddb: DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
    cloudwatch: cloudwatchFor,
    costExplorer: new CostExplorerClient({ region: 'us-east-1' }),
    tableName: process.env.REVIEW_TABLE_NAME,
    pageIndexTable: process.env.PAGE_INDEX_TABLE_NAME,
  });
  return collector(event);
}
