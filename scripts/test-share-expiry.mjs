#!/usr/bin/env node
// 期限付き共有URLの「いつまで見られるか」の1行（shell/share-expiry.js）の回帰テスト。
// URLの形・残り時間ごとに、出す／出さない・灰色／黄色・文言を、偽の document で走らせて確かめる。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(path.join(root, 'shell', 'share-expiry.js'), 'utf8');

// 2026-12-14（月）10:00 JST を「いま」とする
process.env.TZ = 'Asia/Tokyo';
const NOW = Date.parse('2026-12-14T10:00:00+09:00');
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

function run(pathname) {
  const inserted = [];
  const el = () => ({ id: '', className: '', innerHTML: '', textContent: '', setAttribute() {} });
  const document = {
    head: { appendChild() {} },
    body: { firstChild: null, insertBefore(node) { inserted.push(node); } },
    getElementById: () => null,
    createElement: el,
  };
  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { super(...(a.length ? a : [NOW])); }
    static now() { return NOW; }
  }
  vm.runInNewContext(source, { location: { pathname }, document, Date: FakeDate });
  return inserted[0];
}

const url = (expires, rest = 'demo/index.html') => `/s/i/${expires}/${'a'.repeat(64)}/${rest}`;

// 本人のURL・共有でないURLでは出さない
assert.equal(run('/pages/demo/index.html'), undefined, '本人のURLでは出さない');
assert.equal(run('/demo/index.html'), undefined, '本人のURLでは出さない');

// 7日後：灰色、日時とあと7日
const week = run(url(sec('2026-12-21T09:58:00+09:00')));
assert.ok(week, '7日の共有で出す');
assert.equal(week.className, '', '残り24時間以上は灰色');
assert.match(week.innerHTML, /<b>12\/21（月） 9:58<\/b> まで見られます/);
assert.match(week.innerHTML, /あと7日/);

// 社外向け（p）でも同じ
assert.ok(run(`/s/p/${sec('2026-12-17T18:00:00+09:00')}/${'b'.repeat(64)}/demo/`), '社外向けの共有URLでも出す');

// 残り24時間を切って、期限が翌日：黄色で「明日」
const tomorrow = run(url(sec('2026-12-15T09:00:00+09:00')));
assert.equal(tomorrow.className, 'soon', '残り24時間を切ったら黄色');
assert.match(tomorrow.innerHTML, /<b>明日 12\/15（火） 9:00<\/b> で見られなくなります/);
assert.doesNotMatch(tomorrow.innerHTML, /あと/);

// 期限が当日：「今日」
const today = run(url(sec('2026-12-14T18:30:00+09:00')));
assert.equal(today.className, 'soon');
assert.match(today.innerHTML, /<b>今日 18:30<\/b> で見られなくなります/);

// URLの期限を過ぎている（本人が延ばした共有）：出さない
assert.equal(run(url(sec('2026-12-13T18:00:00+09:00'))), undefined, '延ばした共有では出さない');

// 25時間後は灰色で「あと1日」
const dayPlus = run(url(sec('2026-12-15T11:00:00+09:00')));
assert.equal(dayPlus.className, '');
assert.match(dayPlus.innerHTML, /あと1日/);

// build が /mobile-status.js の末尾へつないで配る（索引が正本のインスタンスでも、配った後のページへ届く）
const buildSource = readFileSync(path.join(root, 'scripts', 'build.mjs'), 'utf8');
assert.match(buildSource, /writeOutput\(path\.join\(SITE, 'mobile-status\.js'\),[\s\S]{0,160}\$\{SHARE_EXPIRY_JS\}/, 'build が mobile-status.js の末尾へ期限の1行の処理をつなぐ');
assert.doesNotMatch(buildSource, /<script>\$\{SHARE_EXPIRY_JS\}<\/script>/, 'ページへは埋め込まない（二重に動かさない）');

console.log('test-share-expiry: OK');
