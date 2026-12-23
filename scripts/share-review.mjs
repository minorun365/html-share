// 共有URLの棚卸しページ（固定1枚）を組んで docs/share-review-latest.html に書く。
// 週1回（土曜）launchd の share-review-routine が retention-state → このスクリプト → publish の順に叩く。
// モデルは使わない。並びは決まっているので、材料を流し込むだけで足りる。
//
// 載せるもの
//   01 今週見るもの … 7日以内に until が来る共有／keep の見直し日を過ぎた共有／直近14日アクセス0の共有
//   02 共有中の全件 … 公開範囲・期限・直近14日のアクセス
//   03 期限付きURL  … 直近14日に開かれた /s/ の共有（発行済みURLは台帳に残らないので、ログから拾う）
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { enginePath, INSTANCE_DIR, siteTheme } from './instance.mjs';
import { briefCss } from './new-brief.mjs';
import { ledgerEntries } from './pages-entry.mjs';
import { addDays, dateOption } from './retention.mjs';
import { jstToday } from './stream-dues.mjs';

const ROOT = INSTANCE_DIR;
const OUT = path.join(ROOT, 'docs', 'share-review-latest.html');
const W = '日月火水木金土';
const day = (d) => (d ? `${d.slice(5).replace('-', '/')}（${W[new Date(`${d}T00:00:00+09:00`).getDay()]}）` : '—');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const today = jstToday();
const state = JSON.parse(readFileSync(path.join(ROOT, '.retention-state.json'), 'utf8'));
const doc = { pages: ledgerEntries(ROOT, parseYaml) };
const pagesBySource = new Map();
for (const file of ['site/manifest.json', 'site/me/manifest.json']) {
  try {
    for (const p of JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')).pages ?? []) pagesBySource.set(p.source, p);
  } catch { /* 個人側が無いこともある */ }
}

const shares = [];
for (const entry of doc.pages ?? []) {
  if (!entry?.share) continue;
  const page = pagesBySource.get(entry.path);
  if (!page) continue; // 期限切れ・設定不備で共有していないもの
  const root = entry.share === 'public' ? 'public' : 'shared';
  const re = new RegExp(`^${root}/${page.slug}-[0-9a-f]{8}$`);
  const hit = Object.entries(state.shareHits ?? {}).find(([k]) => re.test(k))?.[1] ?? { last: null, recent: 0 };
  shares.push({
    title: page.title, slug: page.slug, mode: entry.share === 'public' ? 'IP制限なし' : '社内IP限定',
    until: dateOption(entry.until), keep: dateOption(entry.keep), recent: hit.recent, last: hit.last?.slice(0, 10) ?? null,
  });
}
const soon = shares.filter((s) => s.until && s.until <= addDays(today, 7));
const overdue = shares.filter((s) => !s.until && s.keep && s.keep < today);
const idle = shares.filter((s) => s.recent === 0);

const titles = new Map([...pagesBySource.values()].map((p) => [p.slug, p.title]));
const timed = Object.entries(state.shareHits ?? {})
  .filter(([k, v]) => k.startsWith('s/') && v.recent > 0)
  .map(([k, v]) => ({ slug: k.split('/')[2], mode: k.startsWith('s/p') ? 'IP制限なし' : '社内IP限定', ...v }))
  .sort((a, b) => b.recent - a.recent);

const card = (s, why) => `
      <div class="card"><h4>${esc(s.title)}</h4><div class="card-body">
        <p>${why ? `<b>${esc(why)}</b>　` : ''}${s.mode}／${s.until ? `期限 ${day(s.until)}` : `見直し ${day(s.keep)}`}／直近14日 ${s.recent}回${s.last ? `（最終 ${day(s.last)}）` : ''}</p>
        <p class="note">止める <code>npm run revoke -- ${esc(s.slug)}</code></p>
      </div></div>`;
const grid = (list, why) => (list.length ? `<div class="grid">${list.map((s) => card(s, why)).join('')}\n    </div>` : '<p class="lead">該当なし。</p>');

const css = readFileSync(enginePath('scripts', 'share-review.css'), 'utf8');
const html = `<!DOCTYPE html>
<html lang="ja" data-brief="${siteTheme()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="brief-figures" content="none">
<title>共有URLの棚卸し｜週次</title>
<style>
${briefCss()}
${css}
</style>
</head>
<body>
<div class="hero">
  <div class="hero-in">
    <span class="kicker">HTML共有くん ／ 週次の棚卸し</span>
    <h1>共有URLの棚卸し</h1>
    <p class="sub">${day(today)} 時点 ／ 恒久共有 ${shares.length}件・今週見るもの ${new Set([...soon, ...overdue, ...idle]).size}件</p>
  </div>
</div>

<div class="wrap">
  <div class="callout blue context">
    <p><b>このページの経緯</b></p>
    <p><span class="sent">共有中のURLを週に1回見直すための、モデルを使わない定期のページです（毎週土曜21:30）。</span><span class="sent">期限が近い・見直し日を過ぎた・2週間開かれていない共有を「今週見るもの」に並べるので、要らない共有は止めてください。</span></p>
  </div>
  <nav class="toc">
    <h2>目次</h2>
    <ol>
      <li><a href="#s1"><span class="num">01</span>今週見るもの</a></li>
      <li><a href="#s2"><span class="num">02</span>共有中の全件</a></li>
      <li><a href="#s3"><span class="num">03</span>期限付きURLのアクセス</a></li>
      <li><a href="#s4"><span class="num">04</span>止め方と延ばし方</a></li>
    </ol>
  </nav>

  <section id="s1">
    <span class="eyebrow">01</span>
    <h2>今週見るもの</h2>
    <p class="lead">期限（until）が7日以内に来るもの、見直し日（keep）を過ぎたもの、直近14日に1回も開かれていないもの。期限が来たものは publish のときに自動で止まる。</p>
    <h3>7日以内に期限が来る</h3>
    ${grid(soon, '')}
    <h3>見直し日を過ぎた</h3>
    ${grid(overdue, '')}
    <h3>直近14日アクセス0</h3>
    ${grid(idle, '')}
  </section>

  <section id="s2">
    <span class="eyebrow">02</span>
    <h2>共有中の全件</h2>
    <p class="lead">pages.yaml で share を付けているページ。期限付きURL（/s/）は台帳に残らないので03に分けた。</p>
    ${grid(shares, '')}
  </section>

  <section id="s3">
    <span class="eyebrow">03</span>
    <h2>期限付きURLのアクセス</h2>
    <p class="lead">直近14日に開かれた期限付きURL。期限は最長30日で自動で切れる。期限前に止めるなら revoke する。</p>
    ${timed.length ? `<div class="grid">${timed.map((t) => `
      <div class="card"><h4>${esc(titles.get(t.slug) ?? t.slug)}</h4><div class="card-body">
        <p>${t.mode}／直近14日 ${t.recent}回（最終 ${day(t.last.slice(0, 10))}）</p>
        <p class="note">止める <code>npm run revoke -- ${esc(t.slug)}</code></p>
      </div></div>`).join('')}\n    </div>` : '<p class="lead">該当なし。</p>'}
  </section>

  <section id="s4">
    <span class="eyebrow">04</span>
    <h2>止め方と延ばし方</h2>
    <p class="lead">止めるときは revoke（恒久共有も期限付きURLもまとめて止まる）。続けるときは pages.yaml の until か keep を先の日付へ書き換えて publish する。</p>
  </section>
</div>
</body>
</html>
`;
mkdirSync(path.dirname(OUT), { recursive: true }); // docs/ の無いインスタンス（個人用）でも書けるように
writeFileSync(OUT, html);
console.log(`📋 共有URLの棚卸し: 恒久共有 ${shares.length}件／今週見るもの ${new Set([...soon, ...overdue, ...idle]).size}件 → ${path.relative(ROOT, OUT)}`);
