// retention.mjs（保持期限と共有の期限）の判定を固定する
import assert from 'node:assert/strict';
import { addDays, dateOption, decideShare, keepReason, keepUntilExpiry, lastOpenedFromHits, logsCoverRecent, signedFromLog, stateIsFresh } from './retention.mjs';

const today = '2026-10-29';
const now = Date.parse('2026-10-29T12:00:00+09:00');

// 日付の読み取り
assert.equal(dateOption('2026-11-12'), '2026-11-12');
assert.equal(dateOption(undefined), null);
assert.equal(dateOption('来週'), undefined);
assert.equal(addDays(today, 14), '2026-11-12');

// 共有：期限か見直し日が無ければ共有しない
assert.equal(decideShare({ shareMode: 'internal', until: null, keep: null, today }).shareMode, null);
assert.match(decideShare({ shareMode: 'public', until: null, keep: null, today }).problem, /until: 2026-11-28/);
// 期限を過ぎたら止める（当日はまだ有効）
assert.equal(decideShare({ shareMode: 'public', until: '2026-10-28', keep: null, today }).expired, true);
assert.equal(decideShare({ shareMode: 'public', until: today, keep: null, today }).shareMode, 'public');
// keep は止めずに見直し対象へ
const overdue = decideShare({ shareMode: 'public', until: null, keep: '2026-10-01', today });
assert.equal(overdue.shareMode, 'public');
assert.equal(overdue.reviewDue, true);
assert.equal(decideShare({ shareMode: 'internal', until: undefined, keep: null, today }).shareMode, null);

// 材料の新しさ
assert.equal(stateIsFresh({ generatedAt: new Date(now - 86400e3).toISOString() }, now), true);
assert.equal(stateIsFresh({ generatedAt: new Date(now - 4 * 86400e3).toISOString() }, now), false);
assert.equal(stateIsFresh(null, now), false);

// 保持期限
const ctx = { today, now, starred: new Set(['work/a.html', '@stream:star-stream']), shelfStreams: new Set(['shelf']), lastOpened: { opened: '2026-10-20T00:00:00Z', stale: '2026-09-01T00:00:00Z' } };
const old = { date: '2026-09-01T00:00:00Z', relPath: 'work/x.html', stream: 'misc', slug: 'x', shareMode: null, keep: null };
assert.equal(keepReason({ ...old, date: '2026-10-20T00:00:00Z' }, ctx), 'fresh');
// 14日を過ぎて開いていなければ外す（2026-11-16 に30日から14日へ）
assert.equal(keepReason({ ...old, date: '2026-10-13T00:00:00Z' }, ctx), null);
assert.equal(keepReason({ ...old, keep: '2026-11-01' }, ctx), 'keep');
assert.equal(keepReason({ ...old, keep: '2026-10-01' }, ctx), null);
assert.equal(keepReason({ ...old, shareMode: 'public' }, ctx), 'shared');
assert.equal(keepReason({ ...old, relPath: 'work/a.html' }, ctx), 'star');
assert.equal(keepReason({ ...old, stream: 'star-stream' }, ctx), 'star');
assert.equal(keepReason({ ...old, stream: 'shelf' }, ctx), 'shelf');
assert.equal(keepReason({ ...old, slug: 'opened' }, ctx), 'opened');
assert.equal(keepReason({ ...old, slug: 'stale' }, ctx), null);
// 期限切れの共有URLを延ばしている間は配信を続け、延長が切れたら外す
const sec = Math.floor(now / 1000);
assert.equal(keepReason({ ...old, extend: `i/1790000000/${sec + 86400}` }, ctx), 'extended');
assert.equal(keepReason({ ...old, extend: `i/1790000000/${sec - 60}` }, ctx), null);
assert.equal(keepReason(old, ctx), null);
// 期限付きURLを発行したら、期限の日（JST）まで配信を続ける。今の keep のほうが先なら縮めない
const expiry = Date.parse('2027-01-23T15:07:00Z') / 1000;
assert.equal(keepUntilExpiry(undefined, expiry), '2027-01-24');
assert.equal(keepUntilExpiry('2026-12-31', expiry), '2027-01-24');
assert.equal(keepUntilExpiry('2027-03-01', expiry), '2027-03-01');
// 画面から発行した期限付きURLは /sign のログから期限を読み、過ぎるまで配信を続ける
assert.deepEqual(signedFromLog('/sign', 'm=p&e=1800000000&s=demo-page', '200'), { slug: 'demo-page', expires: 1800000000 });
assert.equal(signedFromLog('/sign', 'm=p&e=1800000000&s=demo-page', '401'), null);
assert.equal(signedFromLog('/sign', 'm=p&e=abc&s=demo-page', '200'), null);
assert.equal(signedFromLog('/pages/demo/', 'e=1800000000&s=demo-page', '200'), null);
assert.equal(keepReason({ ...old, slug: 'demo-page' }, { ...ctx, signedUntil: { 'demo-page': sec + 60 } }), 'signed');
assert.equal(keepReason({ ...old, slug: 'demo-page' }, { ...ctx, signedUntil: { 'demo-page': sec - 60 } }), null);
console.log('✅ test-retention: 保持期限と共有の期限の判定 OK');

// ログの長さ：直近14日を判定できるまでは保管庫へ移さない
assert.equal(logsCoverRecent({ logsSince: '2026-10-28T11:00:00Z' }, now), false);
assert.equal(logsCoverRecent({ logsSince: '2026-10-01T00:00:00Z' }, now), true);
assert.equal(logsCoverRecent({}, now), false);

// 閲覧記録：同じ端末が1時間に多くのページを開いた塊は巡回とみなして除く
{
  const crawl = Array.from({ length: 41 }, (_, i) => ({ at: '2026-11-15T12:30:00Z', client: 'mac', slug: `old-${i}` }));
  const human = [
    { at: '2026-11-15T12:40:00Z', client: 'iphone', slug: 'old-1' },
    { at: '2026-11-10T03:00:00Z', client: 'mac', slug: 'old-2' },
  ];
  const { lastOpened, crawlHours } = lastOpenedFromHits([...crawl, ...human]);
  assert.equal(crawlHours, 1);
  assert.equal(lastOpened['old-1'], '2026-11-15T12:40:00Z'); // 別の端末からの閲覧は残す
  assert.equal(lastOpened['old-2'], '2026-11-10T03:00:00Z'); // 巡回の時刻で上書きしない
  assert.equal(lastOpened['old-3'], undefined);
  // しきい値ちょうど（40ページ）は人の閲覧として数える
  assert.equal(lastOpenedFromHits(crawl.slice(1)).crawlHours, 0);
}
