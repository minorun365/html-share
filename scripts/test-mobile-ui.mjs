import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const statusSource = readFileSync(path.join(root, 'shell', 'mobile-status.js'), 'utf8');
const shellSource = readFileSync(path.join(root, 'shell', 'mobile-page-shell.js'), 'utf8');
const indexHtml = readFileSync(path.join(root, 'shell', 'index.html'), 'utf8');
const reviewHtml = readFileSync(path.join(root, 'shell', 'review.html'), 'utf8');
const buildSource = readFileSync(path.join(root, 'scripts', 'build.mjs'), 'utf8');

new Function(statusSource);

// ── iPhone のホーム画面アプリで、時計の行（--t-base の1色）と下の背景の間が割れて見えないこと ──
// 見た目の確認はホーム画面アプリで「途中までスクロール→勢いよく先頭へ」を録画して行う（kb-mobile-web-verify の simulator.md）
const barTheme = readFileSync(path.join(root, 'shell', 'themes', '_base.css'), 'utf8');
const barTop = barTheme.match(/:is\(\.topbar-inner, \.top-in\)::after \{([^}]*)\}/)?.[1] ?? '';
assert.match(barTop, /top: -100vh/, '上バーが下へずれても背景がのぞかないよう、バーの上へ1画面分の面を続ける');
assert.match(barTop, /linear-gradient\(var\(--t-base\)/, 'バーの上の面は時計の行と同じ色から始める');
const briefSource = readFileSync(path.join(root, 'page-style', 'brief.css'), 'utf8');
assert.match(briefSource, /@media \(max-width:46rem\)\{\s*body::after\{[^}]*position:fixed[^}]*linear-gradient\(var\(--page-bg\)/, '個別ページの背景も時計の行と同じ色から始める');
assert.match(indexHtml, /body\.page-open #frame \{ background: var\(--frame-top, var\(--t-base/, '枠の地色も時計の行と同じ色にする（白だと跳ね返りで白い帯が出る）');
assert.match(statusSource, /framed\s*\?\s*document\.querySelector\('meta\[name="theme-color"\]'\)/, '旧形式のページを枠で開いたときは、上端を時計の行の色から始める');
assert.match(statusSource, /\.mybriefs-safe-area-surface\.framed \{[^}]*linear-gradient/, '旧形式のページの上端を固定した面でなだらかにつなぐ');
new Function(shellSource);

const reviewInlineScripts = [...reviewHtml.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)]
  .map((match) => match[1])
  .filter((source) => source.trim());
assert.equal(reviewInlineScripts.length, 1, 'インボックスのインラインJSを1つに保つ');
new Function(reviewInlineScripts[0]);

assert.match(statusSource, /background-image: linear-gradient\(/, 'body背景を上端色と本文色の2領域に分ける');
assert.match(statusSource, /var\(--mybriefs-safe-top[^\n]+var\(--mybriefs-hero-end/, 'ヒーロー下端までは上端色を保つ');
assert.match(statusSource, /var\(--mybriefs-page-bg[^\n]+var\(--mybriefs-hero-end/, 'ヒーロー直後から本文色へ切り替える');
assert.match(statusSource, /mybriefs-safe-area-surface/, 'Safariが上端色を延長できる実在のセーフエリア面を持つ');
assert.match(statusSource, /position:\s*fixed/, 'セーフエリア面をビューポート上端へ固定する');
assert.match(statusSource, /height:\s*0\.5rem/, 'セーフエリア面は本文を覆わない最小高に保つ');
// ホーム画面Webアプリの判定は不要になった。安全余白を env(safe-area-inset-top) 基準の
// max で持たせたので、Safariタブ（inset 小）とホーム画面（inset 大）が同じ式で成立する
// 浮いた操作ボタンと見出しを重ねない余白は「最低ラインの保証」で持つ。
// 足し算にすると元から余白のあるページのおでこが間延びする。
// env() が Safariタブとホーム画面アプリの差を吸収するので standalone 分岐は不要。
assert.match(statusSource, /padding-top: max\(/, 'ヒーローの安全余白は max で最低ラインだけ保証する');
assert.doesNotMatch(statusSource, /\+ [\d.]+rem\) !important/, 'ヒーローの余白を足し算で積まない');
// 上下に引っ張ったとき見えるのは html の背景。白だと下端で白がびょんと出る
assert.match(statusSource, /html \{ background-color: var\(--mybriefs-safe-top/, 'オーバースクロールの地色を上端の青にする');
// PWAで下に引っ張ると body の background-color が上端へ広がる。html だけ青にしても白のまま。
// トップは html と body の両方を --safe-top にしてあるので出ない（2026-08-13 実機で確認）。
assert.match(statusSource, /body \{\s*background-color: var\(--mybriefs-safe-top/, 'body の地色も上端の青にそろえる');
assert.doesNotMatch(statusSource, /body \{\s*background-color: var\(--mybriefs-page-bg/, 'body の地色を本文色に戻さない');
// 経緯の説明でコメントに旧色が出ることはあるので、実際の値の指定だけを見る
assert.doesNotMatch(statusSource, /var\(--mybriefs-safe-top, #0e0d6a\)/, 'CSSのフォールバック色を現行の #0a4695 にする');
// ホーム画面のアプリで枠を開いたとき、上端に不透明な固定の面が無いと iOS のぼかしが枠の上側へかかる
const topEdge = indexHtml.match(/body\.page-open #frame-top-edge \{([^}]*)\}/)?.[1] ?? '';
assert.match(indexHtml, /<div id="frame-top-edge" aria-hidden="true"><\/div>/, '枠の上端に置く面がある');
assert.match(topEdge, /position: fixed; inset: 0 0 auto/, '枠の上端の面は画面の上端へ固定する');
assert.match(topEdge, /background-color: var\(--frame-top/, '枠の上端の面は不透明な単色で塗る');
const topEdgeHeight = Number(topEdge.match(/height: (\d+)px/)?.[1]);
assert.ok(topEdgeHeight >= 5 && topEdgeHeight <= 8, '枠の上端の面は5〜8px（薄いとぼやけが残り、厚いとボタンが欠ける）');
assert.match(statusSource, /const safeTop = framed[\s\S]{0,120}: '#0a4695';/, '上端色は1か所の定数に固定してトップ・インボックスと揃える');

// ── PWA（ホーム画面Webアプリ）は「追加した時点のHTML」で起動時の色が決まる ──────
// theme-color を実行時にJSで書き換えても間に合わず、ステータスバー領域だけ色が外れて
// 上端に白い帯が出る（2026-08-13、Simulatorで再現）。ビルド時にHTMLへ焼くこと。
assert.doesNotMatch(statusSource, /theme-color[\s\S]{0,80}setAttribute/, 'theme-color を実行時に書き換えない');
// 2026-11-15 から上端色はサイトのテーマ（shell/themes/<名前>.css の --t-base）で決まる
assert.match(buildSource, /const SHELL_SAFE_TOP = THEME_TOP;/, 'theme-color はビルド時に共有くんの上端色（テーマの地色）へ揃える');
assert.match(statusSource, /getAttribute\?\.\('data-brief'\) != null\) return;/, 'v2 のページ（data-brief）には青い上端を塗らない');
assert.match(buildSource, /if \(existing\.test\(html\)\) return html\.replace\(existing, tag\);/, 'ページ側の theme-color 宣言があっても上書きする');

// ── 上バーのグラデの中間点を % で置かない ────────────────────────────────
// % はセーフエリア込みのバー全高に対する割合なので、余白が59pxあるPWAでは
// 単色の終わりと中間点がほぼ重なり、2pxで色が急変して「Dynamic Islandだけ別の島」になる。
// Safariのタブでは余白が小さく再現しないため、PWAで実機確認しないと見つからない。
for (const [name, html] of [['トップ', indexHtml], ['インボックス', reviewHtml]]) {
  assert.match(
    html,
    /#0862aa calc\(var\(--safe-top-inset\) \+ 1\.9rem\)/,
    `${name}の上バーはグラデの中間点をセーフエリア基準の実寸で置く`,
  );
  assert.doesNotMatch(html, /#0862aa 58%/, `${name}の上バーで % の中間点に戻さない`);
}
assert.doesNotMatch(statusSource, /mybriefs-status-(?:tint|fade|reading)/, '上端用の固定帯・フェード・スクロール状態を持たない');
assert.match(statusSource, /addEventListener\(['"]scroll['"]/, 'ヒーロー通過後にセーフエリア面を外して本文を上端まで表示する');
assert.doesNotMatch(statusSource, /\.remove\(\)/, 'theme-colorをスクロール中に脱着しない');
assert.doesNotMatch(shellSource, /function syncStatusArea/, '上端制御を操作UI側へ重複させない');
assert.match(
  shellSource,
  /@media \(max-width: 46rem\) \{\s*\/\*[^*]*\*\/\s*\.toolbar\.reading \{ display: none; \}/,
  'スマホでは読書中の固定操作を描画対象から外す（backdrop-filterを流したままにしない）',
);

// ── 本文URLを直に開いたときの操作UI ──────────────────────────────────
// 画面幅でゲートすると、Macで本文URL（/pages/<slug>/index.html）を直に開いた瞬間に
// ホームも「…」も無い袋小路になる。ゲートは iframe かどうかだけにする。
// 2026-08-24、チャットへ渡す正規URLがまさに本文URLなので、毎回この袋小路を踏んでいた。
assert.doesNotMatch(
  shellSource,
  /if \(!currentSlug \|\| !matchMedia/,
  '操作UIの表示可否を画面幅で決めない（本文URL直開きのPCで消える）',
);
assert.match(
  shellSource,
  /if \(!currentSlug \|\| window\.self !== window\.top\) return;/,
  'iframe の中だけ黙る。PCでトップから開くと index.html が同じ操作を重ねるため',
);
assert.match(
  shellSource,
  /const narrow = matchMedia\('\(max-width: 46rem\)'\);[\s\S]{0,320}nextY < lastScrollY - 6/,
  'PCではスクロールの向きで操作を出し入れする（上へ戻したら出す）',
);

// ── 一覧UIの単一実装 ────────────────────────────────────────────────
// スマホのドロワーは page-list.js の render をそのまま呼ぶ。ダッシュボードは
// サイドバーを廃してトップ画面だけになったので、行の形（1行1ページ）は自前で組むが、
// 日付の区切り・新着判定・☆・チップの配色は page-list.js を呼ぶだけにする。
// 判定そのものを写すと「PC版だけ直ってスマホが古いまま」が再発するので機械で禁じる。
const listSource = readFileSync(path.join(root, 'shell', 'page-list.js'), 'utf8');
new Function(listSource);

assert.match(listSource, /window\.MyBriefsList = \{/, '一覧の実装をMyBriefsListとして1本公開する');
for (const [name, pattern] of [
  ['CSS', /\.item-wrap\.is-new \.item \{ background: #fff8e6; \}/],
  ['新着の印', /className = 'new-flag'/],
  ['日付の区切り', /return '今日';[\s\S]*return '昨日';[\s\S]*return '今週';/],
  ['リポジトリの配色', /const repositoryTone/],
  ['スターの☆', /function starButton/],
  ['行の組み立て', /function render\(options\)/],
]) {
  assert.match(listSource, pattern, `${name}を page-list.js に置く`);
}

// 呼び出し側は「MyBriefsListを呼ぶ」だけ。自前の実装を持たせない
for (const [name, source, usesSharedRender] of [
  ['ダッシュボード', indexHtml, false],
  ['個別ページのシェル', shellSource, false],
]) {
  assert.match(source, /MyBriefsList/, `${name}は page-list.js を使う`);
  if (usesSharedRender) {
    assert.match(source, /\.render\(\{/, `${name}の一覧描画は共通のrenderへ委ねる`);
  }
  for (const [what, pattern] of [
    ['日付の区切り', /return '今週';/],
    ['リポジトリの配色', /\['deep', 'mid', 'bright', 'soft'\]/],
    ['新着の印', /className = 'new-flag'/],
    ['新着の背景色', /#fff8e6/],
    ['スターの☆', /textContent = on \? '★'|\? '★' : '☆'/],
    ['チップの配色', /data-tone="mid"/],
  ]) {
    assert.doesNotMatch(source, pattern, `${name}へ${what}の写しを作らない（page-list.js が正本）`);
  }
}

// ── ダッシュボードは1画面。畳んだサイドバーを裏に持たない ──────────────
// もともとサイドバーは起動のたびに強制的に畳まれており、実質だれも開いていなかった。
// 一覧が「サイドバー」と「トップのタイル」で二重に存在すると、片方だけ直す事故に戻る。
assert.doesNotMatch(indexHtml, /<aside/, 'ダッシュボードにサイドバーを戻さない');
assert.doesNotMatch(indexHtml, /nav-hidden/, '一覧の開閉状態をbodyのクラスで持たない');

// ── 個別ページも同じ。トップだけ直して子ページに残す事故を機械で止める ──────
// 2026-08-13、トップのサイドバーを廃止したのに個別ページのドロワー（ハンバーガー＋
// 一覧＋検索）が丸ごと残り、スマホ実機でしか見つからなかった。
// 個別ページから他のページへ行く導線はトップの一覧に一本化する。
for (const [what, pattern] of [
  ['サイドバー（aside）', /<aside/],
  ['一覧ドロワー', /class="drawer"|\.drawer\b/],
  ['ドロワーの覆い', /class="scrim"|\.scrim\b/],
  ['二つ目の検索欄', /class="search"/],
]) {
  assert.doesNotMatch(shellSource, pattern, `個別ページに${what}を戻さない（一覧はトップに一本化）`);
}
// 左上はトップへ戻るホームボタン1つ。ハンバーガー（一覧を開く）に戻さない
assert.match(shellSource, /aria-label="トップへ戻る"/, '個別ページの左上はトップへ戻るボタン');
assert.doesNotMatch(shellSource, /aria-label="一覧を開く"/, '個別ページの左上をハンバーガーに戻さない');

// 個別ページから一覧へ戻らなくても、右上メニューでスターを付け外しできる。
// PCはindex.html内のiframe表示、スマホは本文へ注入するShadow DOMなので両方へ必要。
for (const [name, source] of [
  ['PCの個別ページ', indexHtml],
  ['スマホの個別ページ', shellSource],
]) {
  assert.match(source, />スターを付ける</, `${name}のページ操作メニューにスターを置く`);
  assert.match(source, /スターを外す/, `${name}でスター済みの表示へ切り替える`);
  assert.match(source, /persistPreferences|queuePreferenceSave/, `${name}のスター変更を本人設定へ保存する`);
}
assert.match(indexHtml, /pageStar\.addEventListener\('click'/, 'PCの個別ページでスター操作を受ける');
assert.match(shellSource, /class="action star-action"/, 'スマホのスター操作はメニュー専用のクラス名を使う');
assert.doesNotMatch(shellSource, /class="action star"/, '一覧用.starの中央寄せをメニューへ混ぜない');
assert.match(shellSource, /\$\('\.star-action'\)\.addEventListener\('click'/, 'スマホの個別ページでスター操作を受ける');
assert.match(shellSource, /justify-content: flex-start/, 'スマホのページ操作メニューを全行左揃えにする');
assert.match(shellSource, /font: inherit; font-size: \.82rem/, 'スマホのページ操作メニューで文字サイズを統一する');

// ── メニューと共有完了は、一般的なポップオーバーの閉じ方にする ────────
// 点々のトグルだけだと、本文（PCでは iframe）をクリックしても閉じない。
// 透明な閉じ用レイヤーをメニューより下へ敷き、外側クリックと Escape の両方で閉じる。
// 共有後はボタンを「コピーしました」に差し替えたまま残さず、同じ閉じ方のトーストへ出す。
for (const [name, source] of [
  ['PCの個別ページ', indexHtml],
  ['スマホの個別ページ', shellSource],
]) {
  assert.match(source, /popover-dismiss/, `${name}にメニュー外クリック用の閉じレイヤーを置く`);
  assert.match(source, /addEventListener\('pointerdown', close/, `${name}の閉じレイヤーを pointerdown で閉じる`);
  assert.match(source, /event\.key !== 'Escape'/, `${name}で Escape でもメニューを閉じる`);
  assert.match(source, /role="status"/, `${name}の共有完了を status のトーストで伝える`);
  assert.match(source, /まで有効/, `${name}の共有完了に有効期限を本文として載せる`);
  assert.match(source, /shareToast\.hidden = false/i, `${name}の発行後に共有パネルを閉じてトーストを出す`);
  assert.doesNotMatch(source, /textContent = '✓ コピーしました'/, `${name}の共有完了を発行ボタンのラベル差し替えにしない`);
  assert.doesNotMatch(source, /\.title = `\$\{expires\}まで有効`/, `${name}の共有完了をネイティブtitleツールチップにしない`);
}
assert.doesNotMatch(indexHtml, /class="scrim"/, '閉じ用レイヤーをドロワーの覆いとして戻さない');
assert.doesNotMatch(shellSource, /class="scrim"/, '閉じ用レイヤーをドロワーの覆いとして戻さない');

// ── シェルのHTMLは2枚ある。上端まわりは必ず両方そろえる ──────────────────
// インボックスだけ旧デザインのまま取り残され、トップから移った瞬間に
// Dynamic Islandの色が変わる状態になっていた（2026-08-13）。
for (const [what, pattern] of [
  ['上端の色 #0a4695', /--safe-top: #0a4695/],
  ['theme-color', /<meta name="theme-color" content="#0a4695">/],
  ['放射グラデ --bar-glow', /--bar-glow: radial-gradient/],
  ['セーフエリアの変数化', /--safe-top-inset: env\(safe-area-inset-top, 0px\)/],
  ['上バー', /class="topbar"/],
  ['ブレークポイント46rem', /@media \(max-width: 46rem\)/],
]) {
  assert.match(reviewHtml, pattern, `インボックスもトップと同じ${what}にする`);
}

// ── 上バーは板も線も置かず、下を通る中身をぼかして透かす ──────────────────
// ぼかしを .topbar 自身へ付けると、中の position: fixed のメニューが上バー基準の位置へずれる
const themeBase = readFileSync(path.join(root, 'shell', 'themes', '_base.css'), 'utf8');
const topbarRules = [...themeBase.matchAll(/^html body \.topbar(?:, html body \.top)? \{([^}]*)\}/gm)].map((m) => m[1]).join('');
assert.match(topbarRules, /background: transparent !important/, '上バーの地を塗らない');
assert.doesNotMatch(topbarRules, /backdrop-filter/, 'ぼかしは .topbar 自身ではなく疑似要素に付ける');
assert.doesNotMatch(indexHtml, /#home\.on \{[^}]*animation: [^;]*\b(both|forwards)\b/, '一覧の出る動きを残さない（上バーのぼかしが背景まで届かなくなる）');
assert.match(themeBase, /html body :is\(\.topbar-inner, \.top-in\)::before \{[^}]*mask: linear-gradient/, 'ぼかしを下端へ向かって消す');

assert.match(themeBase, /html body \.top :is\(\.kicker, h1, a, button\) \{ color: var\(--t-title\)/, 'オフラインと試し版の題名を、淡い地に白い文字のまま残さない');

// ── 一覧の多段組みは2枚のシェルで同じ寸法にそろえる ──────────────────────
// 段数ではなく列幅で指定することで「最大3段・画面幅に応じて自動」になる。
// 片方だけ Grid や固定段数へ戻すと、同じ画面幅なのにトップとインボックスで
// 段数が食い違う。カードの高さがばらつくので Grid だと隙間だらけにもなる。
for (const [name, html, selector] of [
  ['ダッシュボード', indexHtml, '.dbody'],
  ['インボックス', reviewHtml, '.cards'],
]) {
  const rule = new RegExp(`\\${selector} \\{ columns: 23rem 3; column-gap: 1\\.25rem; \\}`);
  assert.match(html, rule, `${name}の一覧は列幅23rem・最大3段の多段組みにする`);
  // 1段に落とす幅もそろえる。ここがずれるとタブレット幅で作りが食い違う
  assert.match(html, new RegExp(`\\${selector} \\{ columns: 1; \\}`), `${name}は狭い画面で1段に固定する`);
}
// 3段（23rem×3＋段間1.25rem×2＝71.5rem）に左右の余白を足した幅を確保する。
// インボックスは中央寄せの箱なので、ここを削ると3段目が出ない
assert.match(reviewHtml, /--shell-w: 77rem;/, 'インボックスの最大幅を3段ぶん確保する');
assert.doesNotMatch(reviewHtml, /width: min\(44rem/, 'インボックスを1段前提の44remへ戻さない');
// 段幅23remで承認・入力・送るを横一列にすると、コメント欄が指1本ぶんしか残らない
assert.match(reviewHtml, /\.approve \{ grid-column: 1 \/ -1; \}/, '承認は段の幅いっぱいに置いてコメント欄を確保する');
// 依頼のプロジェクト名。固定の選択肢を持たず自由記入にしてあるので、呼び名が増えても手入れが要らない。
// select へ作り替えると、案件が増えるたびにこのファイルを直す羽目になる
assert.match(reviewHtml, /id="compose-target" type="text"/, 'プロジェクト名は自由記入の入力欄にする');
assert.doesNotMatch(reviewHtml, /<select[^>]*id="compose-target"/, 'プロジェクト名を固定の選択肢へ変えない');
assert.match(reviewHtml, /id="target-list"/, '過去に使ったプロジェクト名を候補リストで出す');
assert.match(reviewHtml, /function renderTargetOptions/, 'プロジェクト名の候補を過去の依頼から組み立てる');
// 候補が無いのに▼だけ出ていると、押しても空のリストが開いて壊れて見える
assert.match(reviewHtml, /\$\('target-open'\)\.hidden = top\.length === 0;/, '履歴が無いうちは▼を出さない');
assert.match(reviewHtml, /\.compose \.target-open\[hidden\] \{ display: none; \}/, '▼の display:flex が hidden 属性を打ち消さない');
// 送るボタンの影・押したときの縮みは送信欄だけに当てる。フォーム全体の button に書くと
// ▼と候補にも漏れ、候補が1行ずつ浮いたカードに見える（2026-11-12）
for (const [name, html] of [['インボックス', reviewHtml], ['メモ', readFileSync(path.join(root, 'shell', 'memo.html'), 'utf8')]]) {
  assert.doesNotMatch(html, /^\.compose button/m, `${name}：送るボタンの見た目を .compose button で広く当てない`);
}
assert.match(
  reviewHtml,
  /JSON\.stringify\(\{ question: long \? excerptOf\(text\) : text, target, /,
  '依頼の投稿にプロジェクト名を載せる',
);
// 画像の添付：端末で JPEG へ描き直し（HEIC は Claude Code が読めない・撮影データを落とす）、
// 一時置き場へ直接送ってから依頼に束を添える
assert.match(reviewHtml, /accept="image\/\*" multiple/, '画像を複数枚選べる');
assert.match(reviewHtml, /canvas\.toBlob\(resolve, 'image\/jpeg'/, '送る前に JPEG へ描き直す');
assert.match(reviewHtml, /attachmentBatch: batch\.batchId/, '依頼に画像の束を添える');
// 連続で投げる依頼が同じ案件とは限らない。残ると気づかないまま別案件へ付く
assert.match(reviewHtml, /targetField\.value = '';/, '送信後にプロジェクト名を空へ戻す');
// mobile-status.js は個別ページ専用。body直下の<header>をヒーローとみなして padding-top を
// !important で足すため（ホーム画面アプリで +4.5rem）、上バーを持つシェルが読み込むと
// ヘッダーだけ厚くなる。上端の色はシェル自身のCSSで塗る。
assert.doesNotMatch(reviewHtml, /mobile-status\.js"/, 'インボックスは mobile-status.js を読み込まない');
assert.doesNotMatch(indexHtml, /mobile-status\.js"/, 'ダッシュボードは mobile-status.js を読み込まない');
// 検索はトップの一覧そのものに効く。サイドバー時代は検索が別描画にしか効いていなかった
assert.match(indexHtml, /function visiblePages/, '検索と削除済みの絞り込みを一覧の描画元に通す');
assert.match(indexHtml, /body\.searching \.search \{/, '検索は虫めがねから入力欄へ広がる形にする');

// 個別ページは page-list.js を先に読み込む（defer は記述順に実行される）
assert.match(
  buildSource,
  /<script src="\/page-list\.js" defer><\/script>'\s*\+[\s\S]{0,120}mobile-page-shell\.js/,
  '個別ページへ page-list.js を mobile-page-shell.js より先に注入する',
);
assert.match(buildSource, /'page-list\.js'\), path\.join\(SITE, 'page-list\.js'\)/, 'page-list.js を配信対象へ含める');
assert.match(indexHtml, /<script src="\/page-list\.js"><\/script>/, 'ダッシュボードが page-list.js を読み込む');
const publishSource = readFileSync(path.join(root, 'scripts', 'publish.sh'), 'utf8');
const syncSource = readFileSync(path.join(root, 'scripts', 'publish-sync.sh'), 'utf8');
// 共通スクリプトは差分が無くてもヘッダーを貼り直したいので sync ではなく cp で送る。
// 1本ずつ aws を起動すると publish が数秒ずつ延びるため、include フィルタでまとめて1回。
assert.match(syncSource, /NOSTORE_JS=\([^)]*\bpage-list\.js\b/, 'page-list.js を毎回貼り直す対象に含める');
assert.match(
  syncSource,
  /JS_INCLUDES\[@\]\}"[\s\S]{0,200}no-store/,
  'page-list.js はSafariへ古い版が残らないようno-storeで配る',
);

// 既読はスマホからの保存でも失われないこと（PUTは項目まるごとの上書き）
assert.match(shellSource, /readMarks,\s*\}\);\s*return preferencesApi\(\{ method: 'PUT'/, '表示設定のPUTへ既読を必ず含める');
// 読み込み直後の書き戻しとメニュー操作の保存が同時に飛ぶと、古い状態で上書きされうる
assert.match(shellSource, /pendingSync = pendingSync\.catch/, '表示設定の保存を直列に流して順序を保つ');
assert.match(shellSource, /mergeReadMarks/, 'Macとスマホの既読を上書きせずマージする');
assert.match(shellSource, /markRead\(currentPage, readMarks\)/, '開いているページ自体を既読にする');

// publish は「ビルドして配送待ちに積む」までで、S3 への送信は publish-sync.sh が持つ。
// 送信を publish 側へ戻すと、細い回線で複数セッションがロック待ちに詰まる
// （2026-08-19、新幹線のテザリングで6セッションが40分停止）。
assert.doesNotMatch(publishSource, /^\s*aws s3 /m, 'publish 本体へ S3 送信を持ち込まない');
assert.match(publishSource, /date \+%s > "\$PENDING_FILE"/, 'ビルド成功時だけ配送待ちに積む');
assert.match(syncSource, /if mkdir "\$LOCK_DIR" 2>\/dev\/null; then/, '配送は排他的にロックを取得してから site\/ を送る');
assert.match(syncSource, /if \[ "\$LOCK_TAKEN" -ne 1 \]/, 'ロックを取れなければ配送をスキップする');
assert.match(syncSource, /AWS_MAX_ATTEMPTS/, '配送は細い回線でぶら下がらないよう再試行回数を絞る');
assert.match(syncSource, /--cli-connect-timeout/, '配送は接続タイムアウトを明示する');

// mobile-status.js は個別ページ専用。body直下の<header>をヒーローとみなして padding-top を
// !important で足すため（ホーム画面アプリで +4.5rem）、上バーを持つシェルが読み込むと
// ヘッダーだけ厚くなる。上端の色はシェル自身のCSSで塗る。
for (const [name, html] of [['トップ', indexHtml], ['インボックス', reviewHtml]]) {
  assert.match(html, /<meta name="apple-mobile-web-app-capable" content="yes">/, `${name}をiOS standalone表示にする`);
  // black-translucent（＝本文をステータスバー背面まで描画）は、iOS 26 の Liquid Glass が
  // そのセーフエリアへプログレッシブぼかしを敷くので使わない。青いヘッダーが常に
  // ぼやけて見える（2026-09-21 実機報告）。ぼかしに CSS/meta の opt-out は無い。
  assert.match(html, /<meta name="apple-mobile-web-app-status-bar-style" content="default">/, `${name}のステータスバーをぼかされない指定にする`);
  assert.doesNotMatch(html, /content="black-translucent"/, `${name}を black-translucent へ戻さない`);
}
assert.match(buildSource, /ensureIOSStandaloneStatusBar\(ensureViewportFitCover\(html\)\)/, '全個別ページへiOS standalone用metaを注入する');
// スマホは個別ページへトップレベル遷移するので、シェルと注入値がズレると
// どちらが効くかが iOS の実装依存になり、切り分けができなくなる。必ず揃える。
assert.match(buildSource, /\['apple-mobile-web-app-status-bar-style', 'default'\]/, '個別ページの注入値もシェルと同じ default にする');
assert.doesNotMatch(buildSource, /'black-translucent'/, '個別ページを black-translucent へ戻さない');
// ogpHtml = item.html にリンクプレビュー用の og:* を足したもの（2026-09-19〜）。
// standalone でも OGP は載せるが、上端の色合わせは従来どおり載せない。
assert.match(buildSource, /item\.standalone \? ogpHtml : injectMobileStatus\(ogpHtml\)/, 'standaloneのページには上端の色合わせを注入しない');
assert.match(buildSource, /item\.standalone \? pageHtml : injectMobilePageShell\(pageHtml, item\.slug, item\.account\)/, 'standaloneのページには共有くんの操作UIを載せない');
// standalone: corners（映すマンの発表用HTML）は色合わせなしで、ホームと「…」だけを隠さず重ね、<html> に印を付ける
assert.match(buildSource, /item\.corners\s*\?\s*injectMobilePageShell\(markCorners\(pageHtml\), item\.slug, item\.account, \{ pin: true \}\)/, 'cornersのページにはボタンだけを載せる');
assert.match(shellSource, /dataset\.kyoyukunShell === 'off'\) return;/, 'ページが off と合図した窓（投影画面）ではボタンを出さない');
assert.match(shellSource, /if \(pinned\) hidden = false;/, 'cornersのページではスクロールでボタンを隠さない');
assert.match(shellSource, /fullscreenchange', \(\) => \{ host\.hidden = !!document\.fullscreenElement; \}/, '全画面のあいだはボタンを重ねない');
assert.doesNotMatch(reviewHtml, /#toast\s*\{[^}]*position:\s*fixed/is, '非表示トーストをfixedに残さない');
assert.match(reviewHtml, /main\s*\{[^}]*background:\s*var\(--soft\)/is, 'インボックスの本文背景を不透明に保つ');
assert.match(reviewHtml, /footer\s*\{[^}]*background:\s*var\(--soft\)/is, 'インボックスの下端背景を不透明に保つ');

function resolvedPageBackground({ body, root: rootBackground, soft, content }) {
  const variables = new Map();
  const root = {
    style: { setProperty: (name, value) => variables.set(name, value) },
    classList: { toggle: () => {} },
  };
  const bodyElement = { append: () => {} };
  const contentElement = { tagName: 'MAIN', nextElementSibling: null };
  const hero = {
    nextElementSibling: contentElement,
    getBoundingClientRect: () => ({ bottom: 160, top: 0, width: 390 }),
    scrollHeight: 160,
    classList: { add: () => {} },
    style: { setProperty: () => {}, backgroundImage: '' },
  };
  const theme = {
    isConnected: true,
    content: '#0e0d6a',
    getAttribute: () => theme.content,
    // 上端色は共有くん側で統一するので、theme-color も書き換えられる
    setAttribute: (name, value) => { if (name === 'content') theme.content = value; },
  };
  const created = [];
  const document = {
    documentElement: root,
    body: bodyElement,
    head: { append: () => {} },
    querySelector: (selector) => {
      if (selector === 'meta[name="theme-color"]') return theme;
      if (selector.startsWith('.hero,')) return hero;
      return null;
    },
    createElement: (tagName) => {
      const element = {
        tagName: tagName.toUpperCase(),
        style: {},
        remove: () => {},
        setAttribute: () => {},
        getBoundingClientRect: () => ({ height: 8 }),
        className: '',
        hidden: false,
      };
      created.push(element);
      return element;
    },
  };
  const computed = (element) => ({
    backgroundColor: element === bodyElement
      ? body
      : element === root ? rootBackground : element === contentElement ? content : 'transparent',
    backgroundImage: element === hero ? 'linear-gradient(#0e0d6a, #00b8dd)' : 'none',
    paddingTop: '0px',
    getPropertyValue: (name) => {
      if (element !== root) return '';
      if (name === '--safe-top' || name === '--blue-deep') return '#0e0d6a';
      if (name === '--soft') return soft;
      return '';
    },
  });

  runInNewContext(statusSource, {
    document,
    window: { navigator: { standalone: false } },
    matchMedia: (query) => ({ matches: query.includes('max-width') }),
    getComputedStyle: computed,
    addEventListener: () => {},
    requestAnimationFrame: (callback) => callback(),
    innerWidth: 390,
    scrollY: 0,
  });
  return {
    pageBackground: variables.get('--mybriefs-page-bg'),
    heroEnd: variables.get('--mybriefs-hero-end'),
    injectedCss: created.find((element) => element.tagName === 'STYLE')?.textContent ?? '',
    createdElements: created,
  };
}

const pitchFixture = resolvedPageBackground({
  body: 'rgb(14, 13, 106)',
  root: 'rgb(14, 13, 106)',
  soft: '#f6f7f9',
  content: 'rgb(255, 255, 255)',
});
assert.equal(pitchFixture.pageBackground, 'rgb(255, 255, 255)', '白背景のページではヒーロー直後の白を本文背景に採用する');
assert.equal(pitchFixture.heroEnd, '160px', '白背景のページのヒーロー下端を背景の切替位置にする');
assert.match(pitchFixture.injectedCss, /linear-gradient\(/, '白背景のページのbodyに2領域の背景を設定する');
assert.deepEqual(pitchFixture.createdElements.map((element) => element.tagName), ['DIV', 'STYLE'], '実在のセーフエリア面と共通styleだけを追加する');

const reviewFixture = resolvedPageBackground({
  body: 'rgb(14, 13, 106)',
  root: 'rgb(246, 247, 249)',
  soft: '#f6f7f9',
  content: 'rgb(246, 247, 249)',
});
assert.equal(reviewFixture.pageBackground, 'rgb(246, 247, 249)', 'インボックスでは淡いグレーを本文背景に採用する');
assert.equal(reviewFixture.heroEnd, '160px', 'インボックスのヒーロー下端を背景の切替位置にする');

// ── 既読・未読の記録 ────────────────────────────────────────────────
// 「未読に戻す」はメニューの1行だが、実体は端末間で衝突しうる状態の持ち方なので
// ここだけは実際に動かして押さえる。壊れても画面上は静かに既読へ倒れるだけで気づけない。
const listContext = { window: {} };
runInNewContext(listSource, listContext);
const marks = listContext.window.MyBriefsList;

const page = { source: 'work/a.html', date: '2026-08-11T09:00:00.000Z' };
const updated = { source: 'work/a.html', date: '2026-08-14T09:00:00.000Z' };

const fresh = {};
assert.equal(marks.isUnread(page, fresh), true, '一度も開いていないページは未読');
assert.equal(marks.markRead(page, fresh), true, '開いたページを既読にできる');
assert.equal(marks.isUnread(page, fresh), false, '既読にしたページが未読のまま残る');
assert.equal(marks.markRead(page, fresh), false, '既読のページを二重に記録しない');
assert.equal(marks.isUnread(updated, fresh), true, '元HTMLが更新されたら自動で未読へ戻る');

assert.equal(marks.markUnread(page, fresh), true, '既読のページを手で未読へ戻せる');
assert.equal(marks.isUnread(page, fresh), true, '未読へ戻した結果が判定に効いていない');
assert.equal(marks.markUnread(page, fresh), false, '未読のページをさらに未読へ戻さない');
assert.equal(fresh[page.source].v, null, '未読へ戻した印はキーの削除ではなく v: null で残す');

// 端末間のマージ。キーを消す実装だと、もう一方に残った既読印が生き残って
// 「iPhoneで未読に戻したのにMacでは既読」になる（この機能が無意味になる）
const staleDevice = { [page.source]: { v: page.date, at: '2026-08-12T00:00:00.000Z' } };
const unreadDevice = { [page.source]: { v: null, at: '2026-08-13T00:00:00.000Z' } };
assert.equal(
  marks.isUnread(page, marks.mergeReadMarks(staleDevice, unreadDevice)),
  true,
  'あとから未読へ戻した判断が、他端末に残る古い既読印に負けている',
);
assert.equal(
  marks.isUnread(page, marks.mergeReadMarks(unreadDevice, {
    [page.source]: { v: page.date, at: '2026-08-14T00:00:00.000Z' },
  })),
  false,
  '未読へ戻したあとに読み直した既読が反映されていない',
);
// 旧形式（更新日時のISO文字列そのもの）も読めること。移行作業を挟まないための互換
assert.equal(marks.isUnread(page, { [page.source]: page.date }), false, '旧形式の既読印を読めていない');
assert.equal(marks.isUnread(updated, { [page.source]: page.date }), true, '旧形式でも更新後は未読へ戻る');
assert.equal(
  marks.hasUnsyncedReadMarks(unreadDevice, staleDevice),
  true,
  '手元の新しい判断をサーバーへ書き戻す必要を検出できていない',
);
assert.equal(
  marks.hasUnsyncedReadMarks(staleDevice, unreadDevice),
  false,
  '古い判断まで書き戻して、サーバー側の新しい判断を潰している',
);

// メニューの並びは2画面ぶんある。片方だけ足すと「Macにはあるのに iPhone に無い」が起きる
for (const [name, source, selector] of [
  ['PCの個別ページ', indexHtml, /id="page-unread"/],
  ['スマホの個別ページ', shellSource, /class="action unread-action"/],
]) {
  assert.match(source, />未読に戻す</, `${name}のページ操作メニューに「未読に戻す」を置く`);
  assert.match(source, selector, `${name}の「未読に戻す」を専用のクラス名・idで持つ`);
  assert.match(source, /markUnread/, `${name}の「未読に戻す」を page-list.js の実装へ委ねる`);
}

// ── スマホでの表の畳み込み ─────────────────────────────────────────
// 横スクロールする表はスマホで読めない。①幅を押し広げている指定を外して収める →
// ②収まらなければカードへ畳む → ③結合セルで畳めない表だけスクロール、の3段階
const tablesSource = readFileSync(path.join(root, 'shell', 'mobile-tables.js'), 'utf8');
const pullToRefreshSource = readFileSync(path.join(root, 'shell', 'pull-to-refresh.js'), 'utf8');
new Function(tablesSource);
new Function(pullToRefreshSource);

// ── 画面上端から下へ引っ張って更新 ──────────────────────────────────
// 右上まで指を伸ばさなくても、トップ・インボックス・個別ページのどこでも
// 画面上端からの縦方向ジェスチャーで同じ再読み込みへ到達できるようにする。
for (const [name, html] of [['トップ', indexHtml], ['インボックス', reviewHtml]]) {
  assert.match(html, /pull-to-refresh\.js/, `${name}で引っ張って更新を読み込む`);
}
assert.match(pullToRefreshSource, /document\.scrollingElement\?\.scrollTop/, 'ページ先頭にいるときだけ引っ張りを始める');
assert.match(pullToRefreshSource, /Math\.abs\(deltaX\) > Math\.abs\(deltaY\)/, '横スワイプを更新操作として奪わない');
assert.match(pullToRefreshSource, /touchmove[\s\S]{0,520}event\.preventDefault\(\)/, '更新操作中だけブラウザ標準の引っ張りを止める');
assert.match(pullToRefreshSource, /distance >= TRIGGER_DISTANCE/, '一定距離まで引いたときだけ更新する');
assert.match(pullToRefreshSource, /location\.reload\(\)/, '指を離したら現在のページを再読み込みする');
assert.match(pullToRefreshSource, /innerScrollers\.map\(\(el\) => el\.scrollTop\)/, '本文を内側の枠でスクロールするページでは、その枠が先頭のときだけ引っ張って更新する');
assert.match(buildSource, /<script src="\/pull-to-refresh\.js" defer>/, '全個別ページへ引っ張って更新を注入する');
assert.doesNotMatch(
  buildSource,
  /copyOutput\(path\.join\((ROOT|ENGINE), 'shell', 'pull-to-refresh\.js'\), path\.join\(destDir/,
  'ページごとの同梱へ戻さない（ルート直下の1本を絶対パスで読む）',
);
assert.match(syncSource, /NOSTORE_JS=\([^)]*\bpull-to-refresh\.js\b/, '共通の引っ張って更新JSを毎回貼り直す対象に含める');

assert.match(tablesSource, /matchMedia\('\(max-width: 46rem\)'\)/, 'スマホ幅の判定を他のシェルと同じ閾値にそろえる');
assert.match(tablesSource, /if \(!narrow\.matches\) return;/, 'PC幅では表に一切触れない');
// 収まっている表まで畳むと、PCと違う見た目になる理由がないのに変わってしまう
assert.match(tablesSource, /if \(overflowAmount\(table\) <= OVERFLOW_TOLERANCE\) continue;/, 'はみ出していない表は元のまま残す');
// 結合セルのある表を縦積みにすると、値と見出しの対応が崩れる
assert.match(tablesSource, /hasMergedCells/, '結合セルのある表はカード化の対象から外す');
assert.match(tablesSource, /colSpan > 1 \|\| cell\.rowSpan > 1/, '結合セルの判定を colspan と rowspan の両方で行う');
// ① 幅を押し広げている指定を外して測り直す段。これが無かったせいで
// 「5〜6列だが各セルは短い」表が③へ落ち、いちばん収まりやすい表がいちばん読めない形で
// 出ていた
assert.match(tablesSource, /table\[data-mb-view="fit"\]/, '幅の指定だけを外す表示を属性セレクタに閉じ込める');
// いちばん効く min-width の打ち消しは、JSの起動（fonts.ready→rAF）を待たずに当てる。
// 背面タブでは rAF が進まないので、ここへ乗せると表が畳まれないまま残る
assert.match(tablesSource, /const baseStyleText[\s\S]{0,200}min-width: 0 !important;/, '表の min-width を打ち消す土台のCSSを持つ');
assert.match(
  tablesSource,
  /ensureBaseStyle\(\);\s*\n\s*\n\s*if \(!narrow\.matches\) return;/,
  '土台のCSSは幅の判定より前に、無条件で入れる',
);
assert.match(
  tablesSource,
  /table\.dataset\.mbView = 'fit';\s*\n\s*if \(overflowAmount\(table\) <= OVERFLOW_TOLERANCE && !hasProse\(table\)\)/,
  'まず幅の指定を外して収まるかを測り、収まれば表のまま残す',
);
assert.match(tablesSource, /min-width: 0 !important;/, '収める段では min-width を打ち消す');
assert.match(tablesSource, /white-space: normal !important;/, '収める段では nowrap を打ち消す');
// ② 列数では切らない。列が多い表ほど横スクロールでは読めないので、
// 縦に長くなってでもカードのほうが実用になる。短い語のマトリクスは①で収まる
assert.match(
  tablesSource,
  /function canFold[\s\S]{0,320}return columnCount\(table\) > 0 && !hasMergedCells\(table\);/,
  'カードへ畳めるかを結合セルの有無だけで決め、列数の上限を持たない',
);
assert.doesNotMatch(tablesSource, /CARD_MAX_COLUMNS/, '撤廃した列数の上限を残さない');
// ①で収めた表も、画面を横向きにしたら素のページへ戻す
assert.match(tablesSource, /for \(const table of fitted\) \{[\s\S]{0,120}clearWrappable\(table\);/, '収めた表も teardown で元へ戻す');
// 数値や短い語が並ぶマトリクスは、横に並んでいること自体が情報なので送れれば足りる
assert.match(tablesSource, /const LONG_CELL_CHARS = 40;/, '長文セルの基準を持つ');
assert.match(tablesSource, /position: sticky;\s*\n\s*left: 0;/, '横スクロールでは1列目を固定して行の見出しを見失わせない');
// sticky にした1列目が透けると、送った右の列が下に重なって読めなくなる
assert.match(tablesSource, /isTransparent\(getComputedStyle\(cell\)\.backgroundColor\)/, '1列目が透明なときだけ地色を敷く');
// 画面を横向きにすると 844px になり、狭幅の前提が外れる
assert.match(tablesSource, /narrow\.addEventListener\('change'/, '画面幅が変わったら畳み方を見直す');
assert.match(tablesSource, /function teardown/, '素のページへ戻せる状態を保つ');
// フォント読み込み前の幅で測ると、収まる表をはみ出しと誤判定する
assert.match(tablesSource, /document\.fonts\?\.ready/, '幅の判定はWebフォントの確定を待つ');
// iOS Safari はビューポートより広いブロックの文字を勝手に拡大する。
// スクロール面へ入れた表がこれに当たり、1列だけ倍近い字になった
assert.match(tablesSource, /-webkit-text-size-adjust: 100%/, 'スクロールする表で文字が自動拡大されるのを止める');
// max-content で「潰れ」を防ぐと、長文セルが1行に伸びてかえって横長になる。
// 経緯の説明でコメントに語が出るので、CSS宣言として書かれた行だけを見る
assert.doesNotMatch(tablesSource, /^\s*min-width: max-content;/m, '長文セルを1行へ引き伸ばさない');
// 畳めない表に切り替えボタンを出すと、押した先が崩れる
assert.match(tablesSource, /if \(!canCard\) \{/, '畳めない表には切り替えボタンを出さない');
// 見出しの結合セルは畳める。グループ見出しを載せただけの表まで横スクロールへ回さない
assert.match(tablesSource, /const bodyRows = \(table\) => \[\.\.\.table\.tBodies\]/, '判定の対象を表の本体に統一する');
assert.match(
  tablesSource,
  /function hasMergedCells[\s\S]{0,200}bodyRows\(table\)/,
  '結合セルの判定を表の本体だけに限る',
);
assert.match(
  tablesSource,
  /function columnCount[\s\S]{0,200}bodyRows\(table\)/,
  '列数の判定も本体で行い、見出しの結合で水増ししない',
);
// ページ側が個別に外せる逃げ道を残す
assert.match(tablesSource, /data-mb-tables="off"/, 'ページ側で無効化できる属性を用意する');
// 元のCSSを書き換えず、属性1本で切り替えられる形に閉じ込める
assert.match(tablesSource, /table\[data-mb-view="card"\]/, 'カード表示を属性セレクタに閉じ込める');
assert.match(tablesSource, /\.mb-cardhead \{[\s\S]{0,400}linear-gradient/, 'カードへ畳んだ表の頭に、見出し行の代わりの青グラデ帯を置く');
assert.match(tablesSource, /entry\.head\?\.remove\(\)/, '表表示へ戻したら帯を外す');

// 本人ページと共有ページの両方へ入れる。共有相手もスマホで開く
assert.match(buildSource, /<script src="\/mobile-tables\.js" defer>/, '表のスクリプトを配信HTMLへ注入する');
assert.match(
  buildSource,
  /injectMobileStatus[\s\S]{0,1200}mobile-tables\.js/,
  '表のスクリプトを本人・共有の両経路（injectMobileStatus）へ入れる',
);
assert.doesNotMatch(
  buildSource,
  /copyOutput\(path\.join\((ROOT|ENGINE), 'shell', 'mobile-tables\.js'\), path\.join\(destDir/,
  'ページごとの同梱へ戻さない（S3のオブジェクトの62%がこの複製だった。2026-09-21）',
);

// PCで本文の幅を広げる処理は、最初の描画より前に動かす（defer だと 940px → 1220px のちらつきが見える）
const widenSource = readFileSync(path.join(root, 'shell', 'page-widen.js'), 'utf8');
assert.match(buildSource, /<script>\$\{PAGE_WIDEN_JS\}<\/script>/, '幅の処理は中身ごと埋め込む（外部ファイルの defer にしない）');
assert.match(buildSource, /function injectMobileStatus\(html\) \{[\s\S]{0,1500}PAGE_WIDEN_JS/, '本人・共有の両経路へ埋め込む');
assert.doesNotMatch(widenSource, /addEventListener\(\s*'DOMContentLoaded'/, 'DOMContentLoaded を待たない（defer の取得を待ってしまう）');
assert.doesNotMatch(tablesSource, /WIDE_CAP|const widen/, '表のスクリプトに幅の処理を二重に残さない');

// ── 共通スクリプトの参照先は、3ファイルで完全に一致していないと静かに壊れる ──
// build.mjs が注入するURL／auth.js が認証なしで通すURL／sw.js がオフライン用に
// 保存するURL。どれか1つでもズレると、共有ページでスクリプトだけ 403 になったり、
// オフラインで外れたりする。画面には何も出ないので、ここで機械的に突き合わせる。
const SHELL_SCRIPT_PATHS = ['/mobile-status.js', '/mobile-tables.js', '/mobile-calendar.js', '/pull-to-refresh.js'];
const authSource = readFileSync(path.join(root, 'functions', 'auth.js'), 'utf8');
const swSource = readFileSync(path.join(root, 'shell', 'sw.js'), 'utf8');
for (const url of SHELL_SCRIPT_PATHS) {
  assert.match(buildSource, new RegExp(`<script src="${url}" defer>`), `build.mjs が ${url} を絶対パスで注入する`);
  assert.match(authSource, new RegExp(`'${url}'`), `auth.js が ${url} を認証なしで通す（共有ページも同じ1本を読む）`);
  assert.match(swSource, new RegExp(`'${url}'`), `sw.js が ${url} をオフライン用に保存する`);
}
// クエリを付けると sw.js の cache.match（ignoreSearch なし）から外れてオフラインで読めない
assert.doesNotMatch(buildSource, /<script src="\/mobile-[a-z]+\.js\?/, '共通スクリプトの参照に ?v= を付けない（sw.js の保存キーと一致させる）');

// ── インボックスの未読の印 ───────────────────────────────────────
// トップの上バーへ、自分の手番が残っているときだけ点く小さな印を出す。
// インボックスを開かないと分からない状態をなくすのが目的（2026-08-16 追加）
assert.match(indexHtml, /id="review-dot"/, 'インボックスの印を専用のidで持つ');
assert.match(indexHtml, /<span class="tb-dot" id="review-dot" hidden>/, '印は既定で消しておき、必要なときだけ点ける');
// 基準はボタンではなくアイコン。ラベルの右上へ置くと語への注釈に見えるうえ、
// スマホ幅でラベルが消えたときに基準が変わってしまう
assert.match(
  indexHtml,
  /<span class="tb-ico">[\s\S]{0,220}<span class="tb-dot"/,
  '印はアイコンの肩に乗せる（ラベルではなくシンボルへ付ける）',
);
assert.match(indexHtml, /\.tb-ico \{ position: relative;/, '印を重ねる基準としてアイコンを相対配置にする');
// 印は「本人が答える番」の合図。スマホで全部答えて Mac の取り込みを待つだけの状態で
// 印が残ると、やることが無いのに未対応に見える（2026-11-13 に方針を変更。8/16 版は
// 画面に残るカード全部で点けていた）。Mac待ちの件数はインボックスの画面側で見せる
assert.match(
  indexHtml,
  /item\.status === 'waiting'\s*&& item\.source !== 'owner'/,
  '印は Claude からの確認で返事待ちの件だけで点ける',
);
assert.doesNotMatch(
  indexHtml,
  /filter\(\(item\) => item\.status !== 'completed'/,
  'Mac の取り込み待ち（answered・自分の依頼）では印を点けない',
);
assert.doesNotMatch(indexHtml, /status=waiting/, '待機中だけに絞り込んで取りに行かない');
// 一覧を読み込み直さずに前面へ戻る経路（インボックスから戻る・PWAの再表示）がある
assert.match(
  indexHtml,
  /visibilitychange', \(\) => resume\(\)\)[\s\S]{0,1400}async function resume\([\s\S]{0,160}refreshInboxDot\(/,
  '前面へ戻ったときに印を取り直す',
);

// ── 入力欄の文字サイズ（iOS Safariの勝手な拡大よけ）──────────────────────
// iOS Safari は 16px 未満の input / textarea / select にフォーカスすると、
// 読めるようにページごと拡大する。戻すにはピンチ操作が要るので、拡大したまま
// 横幅が画面からはみ出し続ける。補助的な欄でも 16px を下回らせない。
//
// ⚠️ この検査は「font-size を自分で明示していること」まで要求する。継承任せを許すと、
// 親が小さいときに黙って小さくなる。実際に踏んだのは次の2系統（2026-09-01）:
//   - 検索欄 #q が .82rem（13.1px）。class を持たないので旧検査が構造的に見逃していた
//   - 共有パネルの select が font: inherit で、親 label の .68rem を継承して 10.9px
// 旧検査は class 属性つきの入力欄しか走査しておらず、どちらも素通りしていた。
const INPUT_TAGS = ['input', 'textarea', 'select'];
const inputSources = [
  ['トップ', indexHtml],
  ['インボックス', reviewHtml],
  ['個別ページの操作UI', shellSource],
];
let inputsScanned = 0;
for (const [label, source] of inputSources) {
  // ① 入力欄そのものを集める（HTML の属性と、JS で組み立てる場合の両方）
  const fields = [];
  for (const m of source.matchAll(/<(input|textarea|select)\b([^>]*)>/g)) {
    const attrs = m[2];
    fields.push({
      tag: m[1],
      id: /\bid="([^"]+)"/.exec(attrs)?.[1] ?? null,
      classes: (/\bclass="([^"]+)"/.exec(attrs)?.[1] ?? '').split(/\s+/).filter(Boolean),
    });
  }
  for (const m of source.matchAll(/(input|textarea|select)\.className\s*=\s*['"]([^'"]+)/g)) {
    fields.push({ tag: m[1], id: null, classes: m[2].split(/\s+/).filter(Boolean) });
  }

  // ② font-size を与えている CSS ルールを、どの入力欄に効くかで振り分ける
  const rules = [];
  for (const m of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const size = /font-size:\s*([\d.]+)(rem|px|em)/.exec(m[2]);
    if (!size) continue;
    const px = size[2] === 'px' ? Number(size[1]) : Number(size[1]) * 16;
    for (const sel of m[1].split(',')) {
      // 末尾の単純セレクタだけがその要素自身を指す（`.share-panel select` なら select）
      const last = sel.trim().split(/[\s>+~]+/).filter(Boolean).pop()?.replace(/:{1,2}[\w-]+(\([^)]*\))?/g, '');
      if (last) rules.push({ last, px, sel: sel.trim() });
    }
  }

  for (const field of fields) {
    inputsScanned += 1;
    const hits = rules.filter((r) =>
      r.last === field.tag ||
      (field.id && r.last === `#${field.id}`) ||
      field.classes.some((c) => r.last === `.${c}`));
    const name = field.id ? `#${field.id}` : field.classes.length ? `.${field.classes.join('.')}` : `<${field.tag}>`;
    assert.ok(hits.length > 0,
      `${label}の ${name} は font-size を自分で明示する（継承任せだと親の縮小に引きずられ、iOS Safari が拡大する）`);
    for (const hit of hits) {
      assert.ok(hit.px >= 16,
        `${label}の ${name} に効く \`${hit.sel}\` が ${hit.px}px（16px 未満。iOS Safari が入力欄フォーカス時にページごと拡大する）`);
    }
  }
}
assert.ok(inputsScanned >= 7, `入力欄を ${inputsScanned} 件しか走査していない（検査が対象を読めていない疑い）`);

console.log('✅ iOS Safari/PWAのセーフエリア面、インボックスのJS、スマホの表表示を検証しました');

// ── カードの辺だけに色の帯を付けない（2026-10-24） ──────────────────────
// 上辺・左端など1辺だけを太い色の線にしたカードは、AIが作った画面に見える定番の型として
// 何度も指摘されている（インボックスの上辺3pxの金・青、推奨欄の左端3pxの青が残っていた）。
// 状態は小さな丸や文字で示し、面は白・角丸・影でトップのカードとそろえる。
{
  const files = ['shell/index.html', 'shell/review.html', 'shell/offline.html', 'shell/page-list.js', 'shell/mobile-page-shell.js'];
  const offenders = [];
  for (const file of files) {
    const source = readFileSync(path.join(root, file), 'utf8');
    for (const [i, line] of source.split('\n').entries()) {
      if (/border-(top|left|right|bottom|inline-start|inline-end)\s*:\s*([2-9]|\d{2,})px\s+solid/.test(line)) offenders.push(`${file}:${i + 1}`);
    }
  }
  assert.deepEqual(offenders, [], `カードの辺だけを太い色の線にしている箇所があります: ${offenders.join(', ')}`);
}
console.log('✅ カードの辺だけに色の帯を付けていないことを確認しました');
