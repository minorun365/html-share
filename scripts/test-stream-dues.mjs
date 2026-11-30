#!/usr/bin/env node
/**
 * テーマの期限（streams: の dues）の検査。
 *
 * 押しピンで足したテーマに期限が出なかったのは、期限を棚の項目（shelf.yaml）にしか持てず、
 * 押しピンの項目が due: null 固定で作られていたため（2026-09-28）。期限をテーマへ移したので、
 * ①直近の日の選び方と繰り上がり ②画面側とビルド側で同じ規則か ③押しピンの項目もテーマの
 * 期限を引くか ④台帳と二重に書いていないか、を常設で見る。
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';

import { enginePath, instancePath } from './instance.mjs';
import { futureDateCandidates, liveDues, nextDue, parseDues, shortDate } from './stream-dues.mjs';

// ── 書式の読み取り
const axel = parseDues({ dues: { '2026-10-22': '本番', '2026-10-06': 'リハーサル' } });
assert.equal(axel.declared, true);
assert.deepEqual(axel.dues.map((d) => d.date), ['2026-10-06', '2026-10-22'], '日付順に並べ直す');
assert.equal(axel.dues[0].what, 'リハーサル');
assert.deepEqual(parseDues({ dues: {} }), { declared: true, dues: [], errors: [] }, 'dues: {} は期限なしと確認済み');
assert.equal(parseDues({ dues: null }).declared, true, 'dues: だけでも確認済み');
assert.equal(parseDues({ label: 'x' }).declared, false, 'dues の欄が無ければ未設定');
assert.equal(parseDues('見出しだけの旧形式').declared, false);
assert.deepEqual(parseDues({ dues: ['2026-10-06'] }).dues, [{ date: '2026-10-06', what: null }], '日付だけの配列も読む');
assert.deepEqual(parseDues({ dues: { '10/6': 'x' } }).errors, ['10/6'], 'YYYY-MM-DD 以外はエラー');
assert.equal(parseDues({ dues: { [new Date('2026-10-06')]: 'x' } }).errors.length, 1, 'Date の文字列化は日付として読まない');

// ── 直近の日の選び方と繰り上がり（リハーサル 10/6 → 本番 10/22）
const d = axel.dues;
assert.equal(nextDue(d, '2026-09-28').date, '2026-10-06');
assert.equal(nextDue(d, '2026-10-06').date, '2026-10-06', '当日は当日の期限');
assert.equal(nextDue(d, '2026-10-07').date, '2026-10-22', 'リハーサルの翌日は本番へ繰り上がる');
assert.equal(nextDue(d, '2026-10-23').date, '2026-10-22', '最後の日の翌日は「昨日まで」で残す');
assert.equal(nextDue(d, '2026-10-24'), null, '翌々日には消える');
assert.deepEqual(liveDues(d, '2026-10-07').map((x) => x.date), ['2026-10-06', '2026-10-22'], '昨日の分までは manifest に残す');
assert.deepEqual(liveDues(d, '2026-10-08').map((x) => x.date), ['2026-10-22']);

// ── 画面側の nextDue がビルド側と同じ答えを返すか（関数本体を取り出して動かす）
const shell = readFileSync(enginePath('shell', 'index.html'), 'utf8');
const src = shell.match(/function nextDue\(dues, today = jstDay\(0\), yesterday = jstDay\(-1\)\) \{[\s\S]*?\n {2}\}/);
assert.ok(src, '画面側に nextDue がある');
const shellNextDue = new Function(`const jstDay = () => ''; ${src[0]}; return nextDue;`)();
const prev = (day) => new Date(Date.parse(day) - 86400e3).toISOString().slice(0, 10);
for (const today of ['2026-09-28', '2026-10-06', '2026-10-07', '2026-10-22', '2026-10-23', '2026-10-24']) {
  assert.deepEqual(shellNextDue(d, today, prev(today)), nextDue(d, today), `画面側とビルド側が一致（${today}）`);
}

// ── 押しピンの項目もテーマの期限を引く（due: null 固定に戻さない）
assert.doesNotMatch(shell, /due: null, added: true/, '押しピンの項目を due: null 固定で作らない');
assert.match(shell, /return withDue\(\{ id: `@added:\$\{key\}`/, '押しピンの項目もテーマの期限から直近の日を選ぶ');
assert.match(shell, /meta\?\.streamDues\?\.\[item\.stream\]/, 'テーマに紐づく項目はテーマの dues を正本にする');

// ── 付け忘れの候補探し
const html = '<p>作成 2026-09-28</p><p>リハ 10/6（火）19:00、本番 10/22（木）</p><p>前回 9/1（月）</p>'
  + '<style>.x{content:"11/3（火）"}</style>';
assert.deepEqual(futureDateCandidates(html, '2026-09-28'), ['2026-10-06', '2026-10-22'],
  '曜日つきの未来の日付だけを拾う（作成日・過去・CSS の中は拾わない）');
assert.deepEqual(futureDateCandidates('<p>1/12（火）</p>', '2026-12-20'), ['2027-01-12'], '年を省いた日付は年をまたいで読む');
assert.equal(shortDate('2026-10-06'), '10/6（火）');
// 本番の日を細かい手続きの日で押し出さない（2026-09-30 レバテックLAB：10/7〜10/21 の4件で切れて 11/18 が落ちた）
const levtech = '<li>10/7（水）までに契約書ドラフト</li><li>10/12（月）プロフィール</li><li>10/14（水）掲載文の確認</li>'
  + '<li>10/15（木）情報解禁</li><li>10/21（水）締結</li><p>本番は 11/18（水）19:00〜</p>';
assert.ok(futureDateCandidates(levtech, '2026-09-30').includes('2026-11-18'), '本番の語の近くの日付は枠から落とさない');
// 契約・掲載文など事務の日より、事務の語が無い日を先に出す（本人の期限にしない。2026-09-30 本人指示）
assert.deepEqual(futureDateCandidates('<li>10/7（水）契約書ドラフト</li><li>10/14（水）掲載文の確認</li><li>10/21（水）締結</li>'
  + '<li>10/12（月）プロフィール</li><li>10/15（木）情報解禁</li><li>11/11（水）打ち合わせ</li><p>11/18（水）本番</p>', '2026-09-30', { max: 2 }),
  ['2026-11-11', '2026-11-18'], '事務手続きの日は候補の最後');
assert.ok(futureDateCandidates(['<p>ほか</p>', '<p>登壇日 11/18（水）</p>'], '2026-09-30').includes('2026-11-18'),
  'テーマの複数ページをまとめて見る');
// 30日を超える残りは月単位だけ（切り捨て）。並びは日付のまま
{
  const src = shell.match(/function chipDue\(due\) \{[\s\S]*?\n  \}/)[0];
  const at = (today) => new Function('Date0', 'RealDate', `class Date extends RealDate { constructor(...a) { super(...(a.length ? a : [Date0])); } static now() { return Date0; } static UTC(...a) { return RealDate.UTC(...a); } } ${src}; return chipDue;`)(Date.parse(today + 'T00:00:00+09:00'), Date);
  const t = (due) => at('2026-09-30')(due).text;
  assert.deepEqual([t('2026-10-30'), t('2026-10-31'), t('2026-11-18'), t('2026-11-29'), t('2027-03-15')],
    ['30日', '1ヶ月', '1ヶ月', '2ヶ月', '5ヶ月'], '30日までは日数、超えたら月単位');
  assert.match(shell, /if \(a\.due && b\.due\) return a\.due\.localeCompare\(b\.due\)/, '並び順は日付で決める');
}
assert.doesNotMatch(shell, /期限？/, '期限を決めていないテーマのチップには何も出さない（「期限？」を出さない）');
assert.match(shell, /function isFarDue\(due\) \{\n    return Boolean\(due\) && due > jstDay\(30\);/, '期限が30日を超える項目は「ほか◯件」へ畳む');
assert.match(shell, /if \(isFarDue\(item\.due\) && !shelfFarOpen && shelfFilter !== key\) continue;/, '畳むのは期限が先のものだけで、期限なしは出す');

// ── 実データ：dues が全部読めるか、台帳と二重に書いていないか
const pagesYaml = parseYaml(readFileSync(instancePath('pages.yaml'), 'utf8')) ?? {};
const streams = pagesYaml.streams ?? {};
const bad = Object.entries(streams).flatMap(([k, def]) => parseDues(def).errors.map((e) => `${k}: ${e}`));
assert.deepEqual(bad, [], 'streams: の dues はすべて YYYY-MM-DD');
// 棚（shelf.yaml）は build と同じく任意。無いインスタンス（個人用）では二重管理の検査を空で通す
const shelfFile = instancePath('shelf.yaml');
const shelf = existsSync(shelfFile) ? parseYaml(readFileSync(shelfFile, 'utf8')) ?? {} : {};
const doubled = (shelf.items ?? []).filter((i) => i?.stream && i.due && parseDues(streams[i.stream]).declared)
  .map((i) => i.id);
assert.deepEqual(doubled, [], '期限を持つテーマの棚項目に due を重ねて書かない（テーマの dues が正本）');

const declared = Object.values(streams).filter((def) => parseDues(def).declared).length;
console.log(`✅ テーマの期限（直近の選び方・繰り上がり・押しピン・二重管理）を検証しました（dues を持つテーマ ${declared} 件）`);
