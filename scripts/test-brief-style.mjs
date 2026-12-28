import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// テーマを1つ足したインスタンス（見本の examples/themes の navy）で検査する。エンジンだけのテーマは glass
const testHome = mkdtempSync(path.join(tmpdir(), 'brief-style-'));
writeFileSync(path.join(testHome, 'instance.json'), JSON.stringify({ themesDir: fileURLToPath(new URL('../examples/themes', import.meta.url)) }));
process.env.MY_BRIEFS_HOME = testHome;
const { undefinedClasses, bareTables, unevenTables, bigNumberFigures, caseHeaderErrors, checkBriefStyle, contextErrors, emptyFigureErrors, originalMessageErrors, figureErrors, imageAspectErrors, nowrapCellErrors, cardHeadingErrors } = await import('./check-brief-style.mjs');

const canonical = `<!doctype html><html><head><style>
:root{--blue-deep:#0e0d6a;--blue:#0a4695;--blue-mid:#0862aa;--blue-bright:#0aa0dc;--blue-soft:#eaf2fb;--blue-line:#cfe0f2;--blue-grad:linear-gradient(135deg,#0e0d6a 0%,#0a4695 45%,#0862aa 68%,#01b6ec 100%);--ink:#15151a;--sub:#4a4a54;--mut:#767680;--line:#e8e8ee;--soft:#f7f8fa;--gray-grad:linear-gradient(135deg,#2f2f37 0%,#474751 55%,#6a6a75 100%);--gold:#f0b21f;--gold-deep:#8a5a00;--gold-soft:#fdf5e0}
html,body{margin:0;padding:0;background:#fff}body{line-height:1.85;font-size:15.5px;font-feature-settings:"palt" 1}
.hero{background:var(--blue-grad);padding:calc(64px + env(safe-area-inset-top,0px)) 0 46px}.hero,.hero *{color:#fff}.hero-in{max-width:940px;margin:0 auto}
.wrap{max-width:940px;margin:0 auto;padding:0 max(22px,env(safe-area-inset-left))}.toc{background:var(--soft);border-radius:16px}.toc ol{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr))}
section{padding:46px 0 36px;border-top:1px solid var(--line)}section::before{width:72px;height:3px;background:var(--blue-grad)}.eyebrow{background:var(--blue-grad);-webkit-background-clip:text}
h2{font-size:23px;color:var(--blue-deep)}h3{padding-left:13px;border-left:3px solid var(--blue-bright)}
.wrap thead{background-image:var(--blue-grad)}.wrap th{background:transparent}.card>h4{background-image:var(--blue-grad)}.card-body{padding:1rem}.card thead{background-image:none}.card th{color:var(--blue-deep)}
</style></head><body><div class="hero"><div class="hero-in"><h1>見出し</h1></div></div><div class="wrap"><nav class="toc"><h2>目次</h2><ol><li>項目</li></ol></nav><section><span class="eyebrow">01</span><h2>節</h2><h3>小見出し</h3><div class="card"><h4>カード</h4><div class="card-body"><table><thead><tr><th>項目</th></tr></thead><tbody><tr><td>値</td></tr></tbody></table></div></div></section></div></body></html>`;

assert.deepEqual(checkBriefStyle(canonical), []);

const customGreen = canonical
  .replace('--blue-grad:linear-gradient(135deg,#0e0d6a 0%,#0a4695 45%,#0862aa 68%,#01b6ec 100%)', '--brand:#01622f')
  .replace('background:var(--blue-grad)', 'background:linear-gradient(135deg,#003e20,#01622f)');
const failures = checkBriefStyle(customGreen);
assert.ok(failures.some((message) => message.includes('--blue-grad')));
assert.ok(failures.some((message) => message.includes('ヒーロー')));

const tokenSpoof = canonical
  .replace('html,body{margin:0;padding:0;background:#fff}', 'html,body{margin:0;background:#eaf2f5}')
  .replace('body{line-height:1.85;font-size:15.5px;font-feature-settings:"palt" 1}', 'body{line-height:1.75;font-size:16px}')
  .replace('.hero-in{max-width:940px;margin:0 auto}', '.hero-in{max-width:980px;margin:auto}')
  .replace('section{padding:46px 0 36px;border-top:1px solid var(--line)}', 'section{margin:42px 0}')
  .replace('section::before{width:72px;height:3px;background:var(--blue-grad)}', 'section::before{display:none}')
  .replace('.eyebrow{background:var(--blue-grad);-webkit-background-clip:text}', '.eyebrow{color:var(--mut)}')
  .replace('h2{font-size:23px;color:var(--blue-deep)}', 'h2{font-size:32px;color:var(--blue-deep)}')
  .replace('h3{padding-left:13px;border-left:3px solid var(--blue-bright)}', 'h3{color:var(--blue-deep)}')
  .replace('.toc{background:var(--soft);border-radius:16px}', '.toc{display:flex}')
  .replace('.toc ol{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr))}', '.toc ol{display:flex}');
const spoofFailures = checkBriefStyle(tokenSpoof);
assert.ok(spoofFailures.length >= 8, `必須トークンの後付けを見逃した: ${spoofFailures.join(' / ')}`);
assert.ok(spoofFailures.some((message) => message.includes('ページ背景')));
assert.ok(spoofFailures.some((message) => message.includes('セクション')));
assert.ok(spoofFailures.some((message) => message.includes('h3')));

const aiCallout = canonical.replace('</style>', '.script{background:var(--blue-soft);border-left:3px solid var(--blue-bright);border-radius:10px;padding:15px}</style>');
const calloutFailures = checkBriefStyle(aiCallout);
assert.ok(calloutFailures.some((message) => message.includes('引用ボックス風')), 'AI的な引用ボックスを見逃した');

// カードの1辺だけを太い色の線にした型は落とす。既定の見出しの左線（h3）は落とさない
{
  const edged = canonical.replace('</style>', '.card{border-top:3px solid var(--gold);border-radius:12px;padding:16px}</style>');
  assert.ok(checkBriefStyle(edged).some((e) => e.includes('1辺だけに太い色の線')), 'カードの上辺の色帯を検出できない');
  assert.ok(!checkBriefStyle(canonical).some((e) => e.includes('1辺だけに太い色の線')), '既定の見出しの左線を誤って検出した');
}
// 折り返さない1列目へ長い文を入れるとスマホで表がはみ出す
const nowrapCss = '<style>.wrap td:first-child{white-space:nowrap}</style>';
const longCell = `<html><head>${nowrapCss}</head><body><table><tbody><tr><td>元デッキと1枚ずつ突き合わせてから完成と言う</td><td>説明</td></tr></tbody></table></body></html>`;
assert.equal(nowrapCellErrors(longCell).length, 1);
assert.deepEqual(nowrapCellErrors(longCell.replace('元デッキと1枚ずつ突き合わせてから完成と言う', '元デッキ照合')), []);

// カード1枚ずつ、本文が .card-body に入っているかを見る
{
  const ok = '<html><body><div class="card"><h4>題</h4><div class="card-body"><p>本文</p></div></div></body></html>';
  const bare = '<html><body><div class="card"><h4>題</h4><div class="card-body"><p>本文</p></div></div><div class="card"><h4>題2</h4><p>本文</p></div></body></html>';
  assert.deepEqual(cardHeadingErrors(ok), []);
  assert.equal(cardHeadingErrors(bare).length, 1, 'card-body の抜けたカードを検出できない');
}
// カードの題の自作の札と、.tag.rec でないおすすめの印（帯の白文字が当たり、淡い地の札が読めなくなった）
{
  const card = (h) => `<html><body><div class="card"><h4>${h}</h4><div class="card-body"><p>本文</p></div></div></body></html>`;
  assert.deepEqual(cardHeadingErrors(card('案1 <span class="tag rec">おすすめ</span>')), []);
  assert.deepEqual(cardHeadingErrors(card('<span class="tag">確定</span>案1')), []);
  assert.equal(cardHeadingErrors(card('案1 <span class="rec-badge">おすすめ</span>')).length, 2, '自作のおすすめの札を検出できない');
  assert.equal(cardHeadingErrors(card('案1 <span class="tag">おすすめ</span>')).length, 1, '.rec の無いおすすめの印を検出できない');
  assert.equal(cardHeadingErrors('<html><body><p><span class="pill rec">おすすめ</span></p></body></html>').length, 1, '題の外のおすすめの印を検出できない');
}

console.log('✅ 共有くんスタイル検査: 正常系・違反系ともに確認しました');

// セレクタの直前に CSS コメントがあっても既定スタイルとして認識する（2026-09-02 の空振り再発防止）
const commented = canonical
  .replace('.hero{background', '/* ══ hero ══ */\n.hero{background')
  .replace('section{padding', '/* ══ section ══ */\nsection{padding')
  .replace('.toc{background', '/* ══ toc ══ */\n.toc{background');
assert.deepEqual(checkBriefStyle(commented), [], 'セレクタ直前のコメントで既定CSSを見失った');

// ヒーローの組み方：.wrap の中に入れた・.hero-in で包まない形を落とす（2026-10-24 の再発防止）
{
  const heroInWrap = canonical.replace(
    '<div class="hero"><div class="hero-in"><h1>見出し</h1></div></div><div class="wrap">',
    '<main class="wrap"><header class="hero"><h1>見出し</h1></header>',
  ).replace('</section></div></body>', '</section></main></body>');
  const e1 = checkBriefStyle(heroInWrap);
  assert.ok(e1.some((e) => e.includes('.wrap の中にある')), 'ヒーローが .wrap の中にある形を見逃した');
  assert.ok(e1.some((e) => e.includes('.hero-in で包んでいない')), '.hero-in の欠落を見逃した');
  const noHeroIn = canonical.replace('<div class="hero"><div class="hero-in"><h1>見出し</h1></div></div>', '<div class="hero"><h1>見出し</h1></div>');
  assert.ok(checkBriefStyle(noHeroIn).some((e) => e.includes('.hero-in で包んでいない')), '.hero-in の欠落を見逃した');
  assert.ok(!checkBriefStyle(canonical).some((e) => e.includes('.hero')), '既定の組み方を誤って検出した');
}

// 図が0枚のページは不合格。meta で明示したときだけ外せる
assert.equal(figureErrors(canonical).length, 1);
assert.deepEqual(figureErrors(canonical.replace('</section>', '<svg viewBox="0 0 10 10"></svg></section>')), []);
assert.deepEqual(figureErrors(canonical.replace('<head>', '<head><meta name="brief-figures" content="none">')), []);

// 登壇案件のページは案件ヘッダー（公式掲載の原文と出典リンク）が無いと不合格
assert.equal(caseHeaderErrors(canonical, '/x/tasks/speaking-offers/a.html').length, 2);
assert.deepEqual(caseHeaderErrors(canonical, '/x/tasks/misc/a.html'), []);
assert.deepEqual(caseHeaderErrors(canonical.replace('</section>', '<h4>公式サイト掲載の内容</h4><p>出典：<a href="https://example.com/">告知</a></p></section>'), '/x/talks/2027-01-ev/a.html'), []);
assert.deepEqual(caseHeaderErrors(canonical.replace('<head>', '<head><meta name="brief-case" content="none">'), '/x/tasks/speaking/a.html'), []);

// 冒頭の経緯
assert.equal(contextErrors(canonical).length, 1);
assert.deepEqual(contextErrors(canonical.replace('<nav class="toc">', '<div class="callout context"><b>このページの経緯</b></div><nav class="toc">')), []);
assert.equal(contextErrors(canonical.replace('</section>', '</section><div class="context">経緯</div>')).length, 1);
assert.deepEqual(contextErrors(canonical.replace('<head>', '<head><meta name="brief-context" content="none">')), []);
assert.deepEqual(contextErrors(canonical, '/x/talks/a.html'), []);

// 高さ属性つきの画像を CSS で幅だけ縮めると縦に伸びる（2026-11-15）
const stretched = '<style>.fig img{display:block;max-width:300px;width:100%}</style><body><img src="a.png" width="416" height="900"></body>';
assert.equal(imageAspectErrors(stretched).length, 1);
assert.deepEqual(imageAspectErrors(stretched.replace('width:100%}', 'width:100%;height:auto}')), []);
assert.deepEqual(imageAspectErrors('<style>p{color:red}</style><body><img src="a.png" width="416" height="900"></body>'), []);
assert.deepEqual(imageAspectErrors('<style>img{width:64px;height:64px}</style><body><img src="a.png" width="125" height="370"></body>'), []);
console.log('✅ 画像の縦横比の検査を確認しました');

// 既定スタイルシート v2（2026-11-15〜）。雛形は検査を素通りし、v1 の部品を混ぜると止まる
{
  const { briefSkeleton } = await import('./new-brief.mjs');
  const navy = briefSkeleton({ title: '見本', theme: 'navy' });
  const glass = briefSkeleton({ title: '見本', theme: 'glass' });
  assert.deepEqual(checkBriefStyle(navy), []);
  assert.deepEqual(checkBriefStyle(glass), []);
  // 置き場ごとのテーマは instance.json の themeRoots で決まる
  const roots = { themeRoots: [{ dir: '/Users/x/work', theme: 'navy' }, { dir: '/Users/x/home', theme: 'glass' }] };
  assert.deepEqual(checkBriefStyle(navy, '/Users/x/work/a.html', roots), []);
  assert.deepEqual(checkBriefStyle(glass, '/Users/x/home/a.html', roots), []);
  assert.ok(checkBriefStyle(glass, '/Users/x/work/a.html', roots).some((m) => m.includes('置き場から決まるテーマは navy')));
  assert.ok(checkBriefStyle(navy, '/Users/x/home/a.html', roots).some((m) => m.includes('置き場から決まるテーマは glass')));
  assert.deepEqual(checkBriefStyle(glass, '/Users/x/elsewhere/a.html', roots), []);
  assert.ok(checkBriefStyle(navy.replace('data-brief="navy"', 'data-brief="blue"')).some((m) => m.includes('data-brief の値が不正')));
  // 帯の無いヒーローに v1 の白文字や背景を足すと、文字が地に溶ける
  assert.ok(checkBriefStyle(navy.replace('</style>', '.hero,.hero *{color:#fff}</style>')).some((m) => m.includes('白文字')));
  assert.ok(checkBriefStyle(navy.replace('.hero{padding:', '.hero{background:var(--blue-grad);padding:')).some((m) => m.includes('ヒーローに背景')));
  // 地の固定層・テーマの値
  assert.ok(checkBriefStyle(navy.replace('background:var(--wash)}', 'background:#fff}')).some((m) => m.includes('body::before')));
  assert.ok(!/conic-gradient/.test(glass), 'glass の既定の背景に輪を描かない');
  assert.ok(checkBriefStyle(glass.replace('--page-bg:#f1fafc', '--page-bg:#fff')).some((m) => m.includes('--page-bg')));
  // h2 を section の外に置くと、上の余白が無く前の段落に張り付く（Markdown から組んだページで起きた）
  assert.ok(checkBriefStyle(navy.replace('<section id="s1">', '<div>').replace('</section>', '</div>')).some((m) => m.includes('section の外')));
  // カード見出しを帯に戻すと止まる
  assert.ok(checkBriefStyle(navy.replace('.card>h4{margin:0;', '.card>h4{background-image:var(--blue-grad);margin:0;')).some((m) => m.includes('カード見出し')));
  console.log('✅ 既定スタイルシート v2 の検査を確認しました');
}

// 図の部品：濃い面の無い図だけを数え、図の部品の定義は図として数えない
{
  const { flatFigureCount } = await import('./check-brief-style.mjs');
  const { sameShapeFigureCount } = await import('./check-brief-style.mjs');
  const pair = '<svg><rect x="1"/><text>a</text><rect x="2"/><text>b</text></svg>';
  assert.equal(sameShapeFigureCount(`<body>${pair}${pair.replace('a','c')}</body>`), 2, '同じ形の図2枚を見逃した');
  assert.equal(sameShapeFigureCount(`<body>${pair}<svg><rect/><rect/><rect/><path/><text>x</text></svg></body>`), 0, '別の形の図を誤って検出した');
  const fig = (svg) => `<figure class="fig">${svg}${svg.replace('a', 'z')}<figcaption>t</figcaption></figure>`;
  assert.equal(sameShapeFigureCount(`<body>${fig(pair)}</body>`), 0, '1つの figure のPC用・スマホ用の描き分けを重複と誤検出した');
  assert.equal(sameShapeFigureCount(`<body>${fig(pair)}${fig(pair.replace('a', 'c'))}</body>`), 2, '別の figure の同じ形の図を見逃した');
  const { ensureBriefDefs, briefSkeleton } = await import('./new-brief.mjs');
  const page = (svg) => `<html data-brief="navy"><body>${svg}</body></html>`;
  assert.equal(flatFigureCount(page('<svg><rect class="bx"/><rect/><rect/></svg>')), 1);
  assert.equal(flatFigureCount(page('<svg><rect class="s-deep"/><rect/><rect/></svg>')), 0);
  assert.equal(flatFigureCount(page('<svg><rect fill="var(--blue-bright)"/><rect/><rect/></svg>')), 0);
  assert.equal(flatFigureCount('<html><body><svg><rect/><rect/><rect/></svg></body></html>'), 0, 'v1 のページは対象外');
  const { darkFaceTextCount } = await import('./check-brief-style.mjs');
  assert.equal(darkFaceTextCount(page('<svg><rect class="s-deep" x="0" y="0" width="100" height="50"/><text class="on-light" x="50" y="25">a</text></svg>')), 1, '濃い面に淡い面用の文字');
  assert.equal(darkFaceTextCount(page('<svg><rect class="s-2" x="0" y="0" width="100" height="50"/><text class="on-dark" x="50" y="25">a</text></svg>')), 1, 'brief.css に無い on-dark');
  assert.equal(darkFaceTextCount(page('<svg><rect class="s-deep" x="0" y="0" width="100" height="50"/><text class="on-deep" x="50" y="25">a</text></svg>')), 0);
  assert.equal(darkFaceTextCount(page('<svg><rect class="s-deep" x="0" y="0" width="100" height="50"/><text class="on-light" x="150" y="25">a</text></svg>')), 0, '濃い面の外の文字');
  assert.deepEqual(figureErrors('<body><svg class="brief-defs"><defs></defs></svg><p>x</p></body>').length, 1);
  const withDefs = ensureBriefDefs('<html><body><p>本文</p></body></html>');
  assert.ok(withDefs.includes('id="brief-deep"'));
  assert.equal(ensureBriefDefs(withDefs), withDefs, '二重に足さない');
  for (const theme of ['navy', 'glass']) {
    const sk = briefSkeleton({ title: '題', theme });
    assert.equal(flatFigureCount(sk), 0, `雛形の見本の図は濃い面を持つ（${theme}）`);
    assert.ok(sk.includes('id="brief-sh"'));
  }
}
console.log('test-brief-style: 図の部品 OK');
// クラウドの構成図に公式アイコンが無ければ止める
{
  const { iconlessCloudFigureErrors } = await import('./check-brief-style.mjs');
  const svg = (inner) => `<body><svg><rect/><text>CloudFront</text><text>Lambda と DynamoDB</text>${inner}</svg></body>`;
  assert.equal(iconlessCloudFigureErrors(svg('')).length, 1, 'アイコンの無い構成図を見逃した');
  assert.equal(iconlessCloudFigureErrors(svg('<image href="data:x"/>')).length, 0, 'アイコンのある構成図を止めた');
  assert.equal(iconlessCloudFigureErrors('<body><svg><text>Lambda が呼ぶ</text></svg></body>').length, 0, 'サービス名1つの図を止めた');
  console.log('test-brief-style: クラウド構成図のアイコン OK');
}


// 文章を詰め込んだカードを検出し、短いカードは通す（2026-11-20）
{
  const { denseCards } = await import('./check-brief-style.mjs');
  const card = (s) => `<div class="card"><h4>題</h4><div class="card-body"><p>${s}</p></div></div>`;
  assert.equal(denseCards(card('あ'.repeat(121))).length, 1, '詰め込んだカードを見逃した');
  assert.equal(denseCards(card('短い説明です。もう1文です。')).length, 0, '短いカードを誤って検出した');
}
console.log('test-brief-style: カードの詰め込み OK');

// 箱と矢印だけの図に偏ったページと、図の中に文を詰めた図を検出する（2026-11-25）
{
  const { boxOnlyFigureStats, wordyFigures } = await import('./check-brief-style.mjs');
  const { renderFigure } = await import('./brief-figs.mjs');
  const boxes = '<figure class="fig"><svg viewBox="0 0 860 100"><rect x="0" y="0" width="100" height="40"/><path class="s-arrow" d="M110,20 L120,20"/><rect x="130" y="0" width="100" height="40"/></svg></figure>';
  const page = (figs) => `<html data-brief="navy"><body>${figs.join('')}</body></html>`;
  assert.deepEqual(boxOnlyFigureStats(page([boxes, boxes, boxes])), { total: 3, boxOnly: 3 }, '箱だけの図を見逃した');
  const gate = renderFigure({ type: 'gate', lanes: [{ name: 'auto', gate: 'model' }] });
  const trend = renderFigure({ type: 'trend', limits: [[0, 1, 0.5]], series: [[[0, 0], [1, 0.4]]] });
  assert.deepEqual(boxOnlyFigureStats(page([boxes, gate, trend])), { total: 3, boxOnly: 1 }, '部品の図を箱だけと誤判定した');
  const wordy = `<figure class="fig"><svg viewBox="0 0 860 100">${'<text>あいうえおかきくけこ</text>'.repeat(17)}</svg></figure>`;
  assert.equal(wordyFigures(page([wordy])).length, 1, '文字を詰めた図を見逃した');
  assert.equal(wordyFigures(page([gate])).length, 0, '文字の少ない図を誤って検出した');
  assert.throws(() => renderFigure({ type: 'gate', lanes: [{ name: 'とても長いレーンの名前です', gate: 'human' }] }), /収まりません/, 'はみ出す文字を黙って描いた');
  assert.throws(() => renderFigure({ type: 'bignum', value: '46%' }), /廃止/, '廃止した大きな数字の図を描いた');
  assert.equal(bigNumberFigures(page([`<figure class="fig" data-fig="bignum"><svg viewBox="0 0 860 156"><text font-size="80">46%</text></svg></figure>`])), 1, '大きな数字の図を見逃した');
  assert.equal(bigNumberFigures(page([`<figure class="fig"><svg viewBox="0 0 860 156"><text font-size="60">×10</text></svg></figure>`])), 1, '手書きの特大数字を見逃した');
  assert.equal(bigNumberFigures(page([gate])), 0, '通常の図を大きな数字と誤判定した');
  for (const type of ['gate', 'timeline', 'trend', 'quad', 'route', 'nest', 'sieve']) {
    const spec = {
      gate: { lanes: [{ name: 'a', gate: 'human' }, { name: 'b', gate: 'none' }] },
      timeline: { phases: [{ label: '前', items: ['x'] }, { label: '後', items: ['y'] }] },
      trend: { limits: [[0, 1, 0.5]], series: [[[0, 0], [1, 0.4]]], marks: [{ x: 0.5, y: 0.2, label: '点' }] },
      quad: { x: '横', y: '縦', points: [{ label: '点', x: 0.3, y: 0.3 }] },
      route: { from: { label: '元' }, to: [{ label: '先' }, { label: '先2', dashed: true }] },
      nest: { layers: [{ label: '外' }, { label: '内' }] },
      sieve: { stages: [{ label: '全部', count: 6 }, { label: '残り', count: 1 }] },
    }[type];
    const html = renderFigure({ type, ...spec });
    assert.ok(html.includes(`data-fig="${type}"`) && html.includes('fig-wide') && html.includes('fig-tall'), `${type} が PC用と縦長を出していない`);
  }
  const sieve = renderFigure({ type: 'sieve', stages: [{ label: '全部', count: 46 }, { label: '残り', count: 4 }] });
  assert.ok(!sieve.includes('<circle'), 'ふるいの段に件数と無関係な点を並べた');
  assert.ok(sieve.includes('46　全部') && sieve.includes('4　残り'), 'ふるいの段に件数を数字で書いていない');
}
console.log('test-brief-style: 箱だけの図と図の部品 OK');

{
  const { localPathErrors } = await import('./check-brief-style.mjs');
  const bare = '<body><p>置き場は <code>~/sample-data/demo-project/samples/08</code> です</p></body>';
  assert.equal(localPathErrors(bare).length, 1);
  const ok = '<body><div class="localpath"><div class="lp-field"><span class="lp-label">置き場</span><code>~/a/b/08_デモ</code><button type="button" data-copy="08_デモ">フォルダ名をコピー</button></div><p class="lp-hint">⌘Space</p></div></body>';
  assert.deepEqual(localPathErrors(ok), []);
  const noButton = '<body><div class="localpath"><div class="lp-field"><code>~/a/b</code></div></div></body>';
  assert.equal(localPathErrors(noButton).length, 1);
  assert.deepEqual(localPathErrors('<body><pre>cd ~/git/foo</pre></body>'), []);
}

// コピーボタンの名前を Spotlight で引いて、パス欄の物（かその親）が1件だけ当たるか。mdfind は偽物に差し替えて試す
if (process.platform === 'darwin') {
  const { spotlightErrors } = await import('./check-brief-style.mjs');
  const { chmodSync, mkdirSync, symlinkSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(tmpdir(), 'spotlight-'));
  mkdirSync(path.join(dir, 'proj', 'scripts'), { recursive: true });
  symlinkSync(path.join(dir, 'proj'), path.join(dir, 'link'));
  const fake = path.join(dir, 'mdfind');
  // -name scripts → 2件、-name proj → 1件（proj）、それ以外 → 0件（シンボリックリンクは Spotlight に出ない）
  writeFileSync(fake, `#!/bin/sh\ncase "$2" in scripts) echo "${dir}/proj/scripts"; echo "/x/scripts";; proj) echo "${dir}/proj";; esac\n`);
  chmodSync(fake, 0o755);
  const part = (shown, name) => `<body><div class="localpath"><div class="lp-field"><code>${shown}</code><button type="button" data-copy="${name}">x</button></div><p class="lp-hint">x</p></div></body>`;
  assert.match(spotlightErrors(part(`${dir}/proj/scripts`, 'scripts'), { mdfind: fake })[0], /2件当たります/);
  assert.match(spotlightErrors(part(`${dir}/link`, 'link'), { mdfind: fake })[0], /シンボリックリンク/);
  assert.deepEqual(spotlightErrors(part(`${dir}/proj`, 'proj'), { mdfind: fake }), []);
  assert.deepEqual(spotlightErrors(part(`${dir}/proj/scripts`, 'proj'), { mdfind: fake }), [], '親フォルダの名前は通す');
  console.log('test-brief-style: コピーボタンの Spotlight 照合 OK');
}

// 雛形の見本（中身が「…」の SVG）を貼った図は止め、図形のある図は通す
assert.equal(emptyFigureErrors('<body><figure class="fig"><svg class="fig-wide" viewBox="0 0 860 …">…</svg></figure></body>').length, 1);
assert.deepEqual(emptyFigureErrors('<body><svg class="brief-defs"><defs></defs></svg><figure><svg viewBox="0 0 10 10"><rect width="5" height="5"/></svg></figure></body>'), []);

{
  const { narrowFigureErrors } = await import('./check-brief-style.mjs');
  const tall = '<body><figure class="fig"><svg viewBox="0 0 360 300" aria-label="流れ"><rect/></svg></figure>';
  const both = '<body><figure class="fig"><svg class="fig-wide" viewBox="0 0 860 248"><rect/></svg><svg class="fig-tall" viewBox="0 0 360 300"><rect/></svg></figure>';
  const icon = '<body><figure class="fig"><svg viewBox="0 0 24 24"><path/></svg></figure>';
  if (narrowFigureErrors(tall).length !== 1) throw new Error('縦長だけの図を止めていない');
  if (narrowFigureErrors(both).length || narrowFigureErrors(icon).length) throw new Error('描き分けた図・アイコンを誤って止めた');
  console.log('OK narrowFigureErrors');
}

// 図の中だけ文字が本文より大きくなる図を止める
{
  const { oversizedFigureErrors } = await import('./check-brief-style.mjs');
  const { briefSkeleton: skeleton } = await import('./new-brief.mjs');
  const fig = (vb, size, attr = '') => `<body><figure class="fig"><svg viewBox="0 0 ${vb} 200"${attr}><text font-size="${size}">どんな話かを読む</text></svg></figure></body>`;
  assert.equal(oversizedFigureErrors(fig(640, 18)).length, 1, '引き伸ばされて文字が大きくなる図を見逃した');
  assert.equal(oversizedFigureErrors('<body><svg viewBox="0 0 640 200"><g font-size="18"><text>どんな話かを読む</text></g></svg></body>').length, 1, '親の g に文字サイズを書いた図を見逃した');
  assert.equal(oversizedFigureErrors(fig(860, 15)).length, 0, '本文と同じ大きさの図を止めた');
  assert.equal(oversizedFigureErrors(fig(640, 18, ' style="max-width:533px"')).length, 0, '幅を絞った図を止めた');
  assert.equal(oversizedFigureErrors(fig(340, 14, ' class="fig-tall"')).length, 0, 'スマホ用の図を止めた');
  assert.equal(oversizedFigureErrors(skeleton({ title: '題', theme: 'glass' })).length, 0, '雛形の見本の図が大きすぎる');
  console.log('OK oversizedFigureErrors');
}

// 返信の下書きがあるページは相手の原文を載せる
const replyPage = canonical.replace('<h2>節</h2>', '<h2>山田さんへの返信の下書き</h2>');
assert.equal(originalMessageErrors(replyPage).length, 1);
const original = '<div class="original-message">原文 12/3迄</div>';
assert.deepEqual(originalMessageErrors(replyPage.replace('<h2>山田', original + '<h2>山田')), []);
assert.match(originalMessageErrors(replyPage.replace('<h3>', original + '<h3>'))[0], /より前にある/);
assert.match(originalMessageErrors(canonical.replace('<h2>節</h2>', '<h2>送る返信</h2>' + original))[0], /より前にある/);
assert.deepEqual(originalMessageErrors(replyPage.replace('<head>', '<head><meta name="brief-original" content="none">')), []);
assert.deepEqual(originalMessageErrors(canonical), []);

// v2 の表は .table-wrap かカードで包む。裸の表は地の上で角が角張って見える
const tableRow = '<table><thead><tr><th>a</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>';
assert.equal(bareTables(`<body><section>${tableRow}</section></body>`), 1, '裸の表を見逃した');
assert.equal(bareTables(`<body><section><div class="table-wrap">${tableRow}</div></section></body>`), 0);
assert.equal(bareTables(`<body><div class="card"><div class="card-body">${tableRow}</div></div></body>`), 0);
assert.equal(bareTables(`<body><div class="table-wrap">${tableRow}</div><p>x</p>${tableRow}</body>`), 1, '包みを閉じたあとの表を見逃した');

// 行によって列の数が違う表は、見出しの帯が途中で切れる
assert.equal(unevenTables(`<body>${tableRow}</body>`), 0);
assert.equal(unevenTables(`<body>${tableRow.replace('<td>b</td>', '<td>b</td><td>c</td>')}</body>`), 1, '列の余った行を見逃した');
assert.equal(unevenTables(`<body>${tableRow.replace('<th>a</th>', '<th>a</th><th>c</th>').replace('<td>', '<td colspan="2">')}</body>`), 0, 'colspan を数えていない');

// 定義の無いクラス（何も塗られず黒文字になる）を拾い、目印・ページの <style>・<script> にある名前は拾わない
{
  const css = '.card{color:#000}.on-deep{fill:#fff}';
  const page = (body, head = '') => `<!doctype html><html data-brief="glass"><head>${head}</head><body>${body}</body></html>`;
  assert.deepEqual(undefinedClasses(page('<div class="card context"><span class="sent">a</span><code class="language-js">x</code></div>'), css), []);
  assert.deepEqual(undefinedClasses(page('<text class="on-dark">a</text><span class="red">b</span>'), css), ['on-dark', 'red']);
  assert.deepEqual(undefinedClasses(page('<span class="red">b</span>', '<style>.wrap .red{color:#c00}</style>'), css), []);
  assert.deepEqual(undefinedClasses(page('<span class="open">b</span><script>el.classList.add("open")</script>'), css), []);
  assert.deepEqual(undefinedClasses('<html><body><span class="red">v1</span></body></html>', css), []);
}

// クラスつきの pre の背景だけを明るくすると、既定の薄い文字色が残って白地で読めない
{
  const { palePreRules } = await import('./check-brief-style.mjs');
  const base = '.wrap pre{background:#1c1c22;color:#eaeaf0}';
  assert.deepEqual(palePreRules(`${base}pre.draft{white-space:pre-wrap;background:#fff}`), ['pre.draft']);
  assert.deepEqual(palePreRules(`${base}.wrap pre.mail{background:var(--soft);border-color:red}`), ['.wrap pre.mail']);
  assert.deepEqual(palePreRules(`${base}.wrap pre.draft{background:#fff;color:var(--ink)}pre{background:var(--soft)}pre.log{background:#111}`), []);
  assert.deepEqual(palePreRules('pre.draft{background:#fff}'), []);
}

// 相手へ渡すページだけ、「範囲は変わりません」のような変えなかった点の説明を拾う
{
  const { unchangedNotes } = await import('./check-brief-style.mjs');
  const out = (body) => `<meta name="brief-context" content="none"><div class="wrap">${body}</div>`;
  assert.equal(unchangedNotes(out('<p>花壇を1つ足します。種まきの日程と、植える範囲は変わりません。</p>')).length, 1);
  assert.equal(unchangedNotes(out('<p>日程と植える範囲は、いまの予定どおりです。</p>')).length, 1);
  assert.deepEqual(unchangedNotes(out('<p>朝に水をまきます。時間を変えても結果は変わりません。</p>')), []);
  assert.deepEqual(unchangedNotes('<div class="wrap"><p>日程は変わりません。</p></div>'), []);
}

// writing-guide の一覧の chat の型を全部読む（型名を書き並べず、一覧へ足した型がそのまま検査に入る）
{
  const { sharedSmells } = await import('./check-brief-style.mjs');
  const page = (body) => `<html><body><div class="wrap">${body}</div></body></html>`;
  const names = (body) => sharedSmells(page(body)).map((w) => w.split('が')[0]);
  // 一覧（writing-guide）はエンジンの外にあるので、無い環境では一覧の中身に触れる検査だけ飛ばす
  if (existsSync(new URL('../../claude/skills/writing-guide/ai-smell-patterns.json', import.meta.url))) {
    assert.ok(sharedSmells(page('<p>次の枚で説明します。</p>')).some((w) => w.includes('枚')));
    assert.ok(sharedSmells(page('<p>庭の台帳を直しました。</p>')).some((w) => w.includes('台帳')));
    assert.ok(sharedSmells(page('<p>古い枝を消しました。</p>')).some((w) => w.includes('ブランチ')));
    assert.ok(sharedSmells(page('<p>手順書を引いて直しました。</p>')).length === 1);
    assert.ok(sharedSmells(page('<p>公式サイトで確かめました。</p>')).length === 1);
    assert.deepEqual(names('<p>公式サイトで確認し、一覧を更新しました。</p>'), []);
    assert.deepEqual(names('<code>台帳.md</code><pre>置き場</pre>'), []);
  }
  assert.deepEqual(sharedSmells(page('<p>あいう</p>'), [{ name: '新しい型', pattern: 'いう', fix: '直す', scopes: ['chat'] }, { name: 'スライドだけ', pattern: 'あ', fix: '直す', scopes: ['slides'] }]).length, 1);
}

{
  const { paleAquaFaceCount } = await import('./check-brief-style.mjs');
  const page = (css, body = '') => `<html data-brief="glass"><style>/* 既定スタイルシート v2 ここまで */${css}</style><body>${body}</body></html>`;
  assert.equal(paleAquaFaceCount(page('.say{background:#ecfeff}', '<rect fill="#a9e3ef"/>')), 2);
  assert.equal(paleAquaFaceCount(page('.say{background:var(--blue-soft)}.b{background:#eceef1;color:#0369a1}')), 0);
  assert.equal(paleAquaFaceCount(page('.say{background:#ecfeff}').replace('glass', 'kag')), 0);
  console.log('test-brief-style: 淡い水色の面 OK');
}
