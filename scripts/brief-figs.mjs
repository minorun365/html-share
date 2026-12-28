#!/usr/bin/env node
// 共有くん v2 のページに置く図の部品。型ごとに、PC用の横長（viewBox 860）とスマホ用の縦長（viewBox 340）を
// 同時に出し、<figure class="fig" data-fig="型"> で包んで返す。図形は brief.css の部品の class で塗る。
//
// 箱と矢印だけの図に偏ると、箇条書きを枠で囲んだだけになり読む量が減らない。
// 図ごとに「答える問い」を決め、その問いの型をここから選ぶ。型と問いの対応は kb-html-briefing
// references/writing-and-figures.md「問いから図の型を選ぶ」が正本。
//
// 使い方（どの言語の生成スクリプトからでも呼べるよう、JSON を受けて HTML を標準出力へ出す）：
//   npm run -s fig -- spec.json          # spec.json は {"type":"gate", ...}（下の各関数の引数）
//   echo '{"type":"gate",...}' | npm run -s fig
// Node からは import { renderFigure } from '<engine>/scripts/brief-figs.mjs'
//
// 文字が枠に収まらないときは黙って縮めず、例外で止める（短い言葉に直すため）。

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const GOLD = '#f0b21f';
const GOLD_DEEP = '#8a5a00';
const MUT = '#767680';

const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** 文字の幅の目安（全角1em、半角0.6em） */
export function textWidth(s, size) {
  let w = 0;
  for (const ch of String(s ?? '')) w += /[\u0000-ÿ]/.test(ch) ? 0.6 : 1;
  return w * size;
}

function fit(s, size, max, where) {
  if (textWidth(s, size) > max) {
    throw new Error(`brief-figs: 「${s}」が ${where} に収まりません（約${Math.round(textWidth(s, size))}px > ${Math.round(max)}px）。短い言葉にしてください`);
  }
  return s;
}

function T(x, y, size, s, { cls = 'on-light', w = 400, anchor = 'middle', fill = null } = {}) {
  const c = fill ? `fill="${fill}"` : `class="${cls}"`;
  return `<text ${c} x="${r(x)}" y="${r(y)}" font-size="${size}" font-weight="${w}" text-anchor="${anchor}">${esc(s)}</text>`;
}
const r = (n) => Math.round(n * 10) / 10;
const R = (cls, x, y, w, h, rx = 10) => `<rect class="${cls}" x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" rx="${rx}"/>`;
const dashedRect = (x, y, w, h, rx = 8) =>
  `<rect x="${r(x)}" y="${r(y)}" width="${r(w)}" height="${r(h)}" rx="${rx}" fill="none" stroke="${MUT}" stroke-width="1.5" stroke-dasharray="4 4"/>`;
const L = (d) => `<path class="s-line" d="${d}"/>`;
const dashed = (d) => `<path d="${d}" fill="none" stroke="${MUT}" stroke-width="2" stroke-dasharray="6 5"/>`;
const arrowR = (x, y) => `<path class="s-arrow" d="M${r(x - 12)},${r(y - 7)} L${r(x)},${r(y)} L${r(x - 12)},${r(y + 7)} Z"/>`;
const arrowU = (x, y) => `<path class="s-arrow" d="M${r(x - 7)},${r(y + 12)} L${r(x)},${r(y)} L${r(x + 7)},${r(y + 12)} Z"/>`;

/** 点の塗り：deep＝主役、mid・light＝脇役の濃淡、warn＝注意（金） */
function dot(x, y, rad, tone = 'light') {
  if (tone === 'warn') return `<circle fill="${GOLD}" cx="${r(x)}" cy="${r(y)}" r="${rad}"/>`;
  const cls = { deep: 's-deep', ink: 's-ink', mid: 's-4', light: 's-3', pale: 's-2' }[tone] ?? 's-3';
  return `<circle class="${cls}" cx="${r(x)}" cy="${r(y)}" r="${rad}"/>`;
}

function svg(w, h, label, parts, cls) {
  return `<svg class="${cls}" viewBox="0 0 ${w} ${r(h)}" role="img" aria-label="${esc(label)}">${parts.join('')}</svg>`;
}

function figure(type, label, wide, tall, caption) {
  const cap = caption ? `<figcaption>${esc(caption)}</figcaption>` : '';
  return `<figure class="fig" data-fig="${type}">${wide}${tall}${cap}</figure>`;
}

// ── 関所：何が止まり、何が通るか ──
// { lanes:[{name, gate:"human"|"model"|"none", gateLabel?, note?, divert?}], legend?:[危ない, ふつう] }
export function gate({ label = '関所の図', lanes, legend = ['危ない操作', 'ふつうの操作'], caption }) {
  const n = lanes.length;
  // PC用：1レーン1行
  const w = [];
  lanes.forEach((ln, i) => {
    const cy = 16 + i * 92 + 34;
    w.push(R('s-ink', 20, cy - 20, 150, 40), T(95, cy + 5, 15, fit(ln.name, 15, 134, 'レーン名'), { cls: 'on-deep', w: 700 }));
    [200, 224, 248, 272].forEach((x, k) => w.push(dot(x, cy, 8, k === 2 ? 'warn' : 'light')));
    if (ln.gate === 'human') {
      w.push(R('s-tile', 300, cy - 30, 56, 60), T(328, cy + 6, 16, ln.gateLabel ?? '人', { w: 700 }),
        T(380, cy + 5, 15, fit(ln.note ?? '全部ここで止まる', 15, 460, 'レーンの説明'), { anchor: 'start' }));
    } else if (ln.gate === 'model') {
      w.push(R('s-deep', 300, cy - 30, 56, 60), T(328, cy + 5, 14, fit(ln.gateLabel ?? '審査', 14, 50, '関所'), { cls: 'on-deep', w: 700 }),
        dot(384, cy, 8), dot(408, cy, 8), dot(432, cy, 8), T(452, cy + 5, 15, fit(ln.note ?? '通る', 15, 380, 'レーンの説明'), { anchor: 'start', fill: MUT }),
        L(`M328,${cy + 32} L328,${cy + 46} L470,${cy + 46}`), dot(486, cy + 46, 8, 'warn'),
        T(502, cy + 51, 15, fit(ln.divert ?? '人へ', 15, 330, '回す先'), { anchor: 'start', fill: GOLD_DEEP, w: 700 }));
    } else {
      w.push(dashedRect(300, cy - 30, 56, 60), dot(384, cy, 8), dot(408, cy, 8, 'warn'), dot(432, cy, 8),
        T(452, cy + 5, 15, fit(ln.note ?? '危険も通る', 15, 380, 'レーンの説明'), { anchor: 'start', fill: GOLD_DEEP, w: 700 }));
    }
  });
  let ly = 16 + n * 92 + 8;
  if (legend) w.push(dot(210, ly, 8, 'warn'), T(226, ly + 5, 14, legend[0], { anchor: 'start', fill: MUT }), dot(380, ly, 8), T(396, ly + 5, 14, legend[1], { anchor: 'start', fill: MUT }));
  const wide = svg(860, ly + 24, label, w, 'fig-wide');

  // スマホ用：レーン名の下に、点 → 関所 → 結果を1行
  const t = [];
  let y = 8;
  for (const ln of lanes) {
    t.push(R('s-ink', 10, y, 110, 30, 8), T(65, y + 20, 14, fit(ln.name, 14, 100, 'レーン名'), { cls: 'on-deep', w: 700 }));
    const cy = y + 62;
    [24, 42, 60, 78].forEach((x, k) => t.push(dot(x, cy, 6, k === 2 ? 'warn' : 'light')));
    if (ln.gate === 'human') {
      t.push(R('s-tile', 100, cy - 23, 40, 46, 8), T(120, cy + 5, 15, ln.gateLabel ?? '人', { w: 700 }),
        T(156, cy + 5, 14, fit(ln.note ?? '全部ここで止まる', 14, 180, 'レーンの説明'), { anchor: 'start' }));
      y += 104;
    } else if (ln.gate === 'model') {
      t.push(R('s-deep', 100, cy - 23, 40, 46, 8), T(120, cy + 5, 13, ln.gateLabel ?? '審査', { cls: 'on-deep', w: 700 }),
        dot(160, cy, 6), dot(178, cy, 6), dot(196, cy, 6), T(214, cy + 5, 14, fit(ln.note ?? '通る', 14, 120, 'レーンの説明'), { anchor: 'start', fill: MUT }),
        L(`M120,${cy + 25} L120,${cy + 40} L200,${cy + 40}`), dot(214, cy + 40, 6, 'warn'),
        T(228, cy + 45, 14, fit(ln.divert ?? '人へ', 14, 108, '回す先'), { anchor: 'start', fill: GOLD_DEEP, w: 700 }));
      y += 124;
    } else {
      t.push(dashedRect(100, cy - 23, 40, 46), dot(160, cy, 6), dot(178, cy, 6, 'warn'), dot(196, cy, 6),
        T(214, cy + 5, 14, fit(ln.note ?? '危険も通る', 14, 120, 'レーンの説明'), { anchor: 'start', fill: GOLD_DEEP, w: 700 }));
      y += 104;
    }
  }
  if (legend) t.push(dot(18, y + 6, 6, 'warn'), T(30, y + 11, 13, legend[0], { anchor: 'start', fill: MUT }), dot(170, y + 6, 6), T(182, y + 11, 13, legend[1], { anchor: 'start', fill: MUT }));
  const tall = svg(340, y + 24, `${label}（縦）`, t, 'fig-tall');
  return figure('gate', label, wide, tall, caption);
}

// ── 時間軸：いつ何をするか ──
// { phases:[{label, items:[...]}] }（2〜4段。先頭の段を濃く塗る）
// items は1件ごとに行頭の点が付く。1つの文を改行の代わりに2件へ分けず、長ければ短い言葉にして1件で渡す
export function timeline({ label = '時間軸の図', phases, caption }) {
  const n = phases.length;
  const colW = 820 / n;
  const maxItems = Math.max(...phases.map((p) => p.items.length));
  const w = [L(`M${20 + colW / 2},40 L${20 + colW * (n - 0.5)},40`)];
  phases.forEach((p, i) => {
    const cx = 20 + colW * (i + 0.5);
    const boxW = colW - 30;
    w.push(dot(cx, 40, 12, i === 0 ? 'deep' : 'mid'), R('s-ink', cx - boxW / 2, 64, boxW, 38),
      T(cx, 89, 15, fit(p.label, 15, boxW - 20, '段の名前'), { cls: 'on-deep', w: 700 }));
    p.items.forEach((it, j) => {
      const y = 132 + j * 30;
      w.push(dot(cx - boxW / 2 + 8, y - 5, 4, 'mid'), T(cx - boxW / 2 + 20, y, 15, fit(it, 15, boxW - 22, 'やること'), { anchor: 'start' }));
    });
  });
  const wide = svg(860, 132 + maxItems * 30, label, w, 'fig-wide');
  const t = [];
  let y = 26;
  const ys = [];
  phases.forEach((p, i) => {
    ys.push(y);
    t.push(dot(30, y, 11, i === 0 ? 'deep' : 'mid'), R('s-ink', 54, y - 16, 150, 32, 8),
      T(129, y + 5, 14, fit(p.label, 14, 136, '段の名前'), { cls: 'on-deep', w: 700 }));
    p.items.forEach((it, j) => {
      t.push(dot(64, y + 32 + j * 26, 4, 'mid'), T(76, y + 37 + j * 26, 14, fit(it, 14, 258, 'やること'), { anchor: 'start' }));
    });
    y += 48 + p.items.length * 26;
  });
  t.unshift(L(`M30,${ys[0]} L30,${ys[ys.length - 1]}`));
  const tall = svg(340, y - 14, `${label}（縦）`, t, 'fig-tall');
  return figure('timeline', label, wide, tall, caption);
}

// ── 推移と上限線：どこで止まり、どう戻るか ──
// 座標はすべて 0〜1（x は左→右、y は下→上）。
// { yLabel, xLabels:[{x,label}], limits:[[x0,x1,y],...], series:[[[x,y],...],...],
//   bands:[{x0,x1,y,label}], marks:[{x,y,label,tone,dx,dy,anchor}] }
export function trend({ label = '推移と上限線の図', yLabel, limitLabel = '上限', xLabels = [], limits = [], series = [], bands = [], marks = [], caption }) {
  // スマホ用は幅が狭く、点の横に文字を置くと線と重なるので、点に番号を振って説明は図の下に並べる
  const draw = (W, x0, x1, top, bottom, fs, cls, sfx) => {
    const legend = sfx === '縦';
    const rows = [];
    const X = (v) => x0 + (x1 - x0) * v;
    const Y = (v) => bottom - (bottom - top) * v;
    const p = [L(`M${x0},${bottom} L${x1},${bottom}`), L(`M${x0},${bottom} L${x0},${top - 6}`)];
    if (yLabel) p.push(T(x0 + 8, top - 18, fs, `↑ ${yLabel}`, { anchor: 'start', fill: MUT }));
    for (const xl of xLabels) p.push(T(X(xl.x), bottom + 24, fs, xl.label, { fill: MUT }));
    if (limits.length && limitLabel) p.push(T(X(limits[0][0]) + 10, Y(limits[0][2]) - 10, fs, limitLabel, { anchor: 'start', fill: MUT, w: 700 }));
    limits.forEach(([a, b, yv], i) => {
      p.push(dashed(`M${r(X(a))},${r(Y(yv))} L${r(X(b))},${r(Y(yv))}`));
      const nx = limits[i + 1];
      if (nx && nx[0] === b) p.push(dashed(`M${r(X(b))},${r(Y(yv))} L${r(X(b))},${r(Y(nx[2]))}`));
    });
    for (const bd of bands) {
      p.push(`<rect x="${r(X(bd.x0))}" y="${r(Y(bd.y) - 8)}" width="${r(X(bd.x1) - X(bd.x0))}" height="16" rx="4" fill="${GOLD}" opacity=".35"/>`);
      if (bd.label && legend) rows.push([(x, y) => `<rect x="${r(x)}" y="${r(y - 12)}" width="22" height="14" rx="4" fill="${GOLD}" opacity=".5"/>`, bd.label, GOLD_DEEP]);
      else if (bd.label) p.push(T((X(bd.x0) + X(bd.x1)) / 2, Y(bd.y) + 30, fs, bd.label, { fill: GOLD_DEEP, w: 700 }));
    }
    for (const s of series) {
      const pts = s.map(([a, b]) => [X(a), Y(b)]);
      let d = `M${r(pts[0][0])},${r(pts[0][1])}`;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i - 1] ?? pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] ?? p2;
        const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
        const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
        d += ` C${r(c1[0])},${r(c1[1])} ${r(c2[0])},${r(c2[1])} ${r(p2[0])},${r(p2[1])}`;
      }
      p.push(`<path d="${d}" fill="none" class="s-line" style="stroke:var(--fig-deep);stroke-width:4"/>`);
    }
    for (const m of marks) {
      const mx = X(m.x), my = Y(m.y);
      if (legend && m.label) {
        const no = rows.filter((x) => x[3]).length + 1;
        // 番号札は点から dx・dy だけ離して置く（点の上に載せると線と重なる）。札は濃い単色の角丸に白い数字
        const anchor = m.anchor ?? 'middle';
        const lx = mx + (m.dx ?? 0), ly = my + (m.dy ?? -16);
        const bx = anchor === 'end' ? lx - 12 : anchor === 'start' ? lx + 12 : lx;
        const badge = (cx, cy) => R('s-ink', cx - 12, cy - 12, 24, 24, 7) + T(cx, cy + 5, 13, String(no), { cls: 'on-deep', w: 700 });
        p.push(dot(mx, my, 7, m.tone ?? 'deep'), badge(bx, ly - 5));
        rows.push([(x, y) => badge(x + 12, y - 5), m.label, null, true]);
        continue;
      }
      p.push(dot(mx, my, 7, m.tone ?? 'deep'));
      if (m.label) {
        const anchor = m.anchor ?? 'middle';
        const lx = mx + (m.dx ?? 0), ly = my + (m.dy ?? -16);
        const half = anchor === 'middle' ? textWidth(m.label, fs) / 2 : 0;
        const left = anchor === 'end' ? lx - textWidth(m.label, fs) : lx - half;
        const right = anchor === 'start' ? lx + textWidth(m.label, fs) : lx + half;
        if (left < 4 || right > W - 4) throw new Error(`brief-figs: 「${m.label}」が図の${sfx}の幅からはみ出します。dx・anchor で寄せてください`);
        p.push(T(lx, ly, fs, m.label, { w: 700, anchor, fill: m.tone === 'warn' ? GOLD_DEEP : null }));
      }
    }
    let h = bottom + 36;
    for (const [icon, text, color] of rows) {
      h += 28;
      p.push(icon(x0, h), T(x0 + 30, h, fs, fit(text, fs, W - x0 - 36, '図の下の説明'), { anchor: 'start', w: 700, fill: color }));
    }
    return svg(W, h + (rows.length ? 14 : 0), sfx === '縦' ? `${label}（縦）` : label, p, cls);
  };
  const wide = draw(860, 70, 820, 56, 260, 15, 'fig-wide', '横');
  const tall = draw(340, 30, 324, 56, 236, 14, 'fig-tall', '縦');
  return figure('trend', label, wide, tall, caption);
}

// ── 2軸マップ：どこを狙うか、どれから手を打つか ──
// { x, y, zone:{x0,x1,y0,y1,label}, points:[{label, sub, x, y, tone, size}], note }
export function quad({ label = '2軸マップ', x, y, zone, points, note, caption }) {
  const draw = (W, x0, x1, top, bottom, fs, cls, tallMode) => {
    const X = (v) => x0 + (x1 - x0) * v;
    const Y = (v) => bottom - (bottom - top) * v;
    const p = [];
    if (zone) {
      p.push(R('s-1', X(zone.x0), Y(zone.y1), X(zone.x1) - X(zone.x0), Y(zone.y0) - Y(zone.y1), 10));
      if (zone.label) p.push(T(X(zone.x0) + 12, Y(zone.y0) - 12, fs - 1, zone.label, { anchor: 'start', fill: MUT, w: 700 }));
    }
    p.push(L(`M${x0},${bottom} L${x1},${bottom}`), L(`M${x0},${bottom} L${x0},${top}`), arrowR(x1 + 4, bottom), arrowU(x0, top - 10),
      T(x0 + 14, top - 16, fs, `↑ ${y}`, { anchor: 'start', fill: MUT }), T(x1, bottom + 26, fs, `${x} →`, { anchor: 'end', fill: MUT }));
    for (const pt of points) {
      const px = X(pt.x), py = Y(pt.y), rad = pt.size ?? (tallMode ? 9 : 11);
      p.push(dot(px, py, rad, pt.tone ?? 'mid'));
      const right = pt.x < 0.6;
      const lx = right ? px + rad + 8 : px - rad - 8;
      const anchor = right ? 'start' : 'end';
      const room = right ? W - 6 - lx : lx - 6;
      p.push(T(lx, py + 5, fs, fit(pt.label, fs, room, '点の名前'), { anchor, w: 700, fill: pt.tone === 'warn' ? GOLD_DEEP : null }));
      if (pt.sub) p.push(T(lx, py + 5 + fs + 6, fs - 1, fit(pt.sub, fs - 1, room, '点の補足'), { anchor, fill: MUT }));
    }
    if (note) p.push(T(x1, bottom - 12, fs - 2, note, { anchor: 'end', fill: MUT }));
    return svg(W, bottom + 40, tallMode ? `${label}（縦）` : label, p, cls);
  };
  return figure('quad', label, draw(860, 120, 800, 50, 300, 15, 'fig-wide', false), draw(340, 30, 316, 50, 260, 14, 'fig-tall', true), caption);
}

// ── 経路図：何がどこへ届くか ──
// { from:{label, sub}, to:[{label, sub, dashed}] }
export function route({ label = '経路図', from, to, caption }) {
  const n = to.length;
  const H = Math.max(n * 70 + 20, 120);
  const cy = H / 2;
  const w = [R('s-deep', 20, cy - 34, 240, 68), T(140, cy + (from.sub ? -2 : 6), 16, fit(from.label, 16, 220, '起点'), { cls: 'on-deep', w: 700 })];
  if (from.sub) w.push(T(140, cy + 20, 13, fit(from.sub, 13, 220, '起点の補足'), { cls: 'on-deep' }));
  to.forEach((tg, i) => {
    const y = 20 + i * 70 + 26;
    const d = `M262,${r(cy)} C400,${r(cy)} 420,${y} 538,${y}`;
    w.push(tg.dashed ? dashed(d) : L(d), arrowR(550, y), R('s-tile', 560, y - 26, 280, 52),
      T(700, y + (tg.sub ? -2 : 5), 15, fit(tg.label, 15, 260, '届く先'), { w: 700 }));
    if (tg.sub) w.push(T(700, y + 18, 13, fit(tg.sub, 13, 260, '届く先の補足'), { fill: MUT }));
  });
  const t = [R('s-deep', 10, 8, 320, 56, 10), T(170, 8 + (from.sub ? 25 : 34), 15, fit(from.label, 15, 300, '起点'), { cls: 'on-deep', w: 700 })];
  if (from.sub) t.push(T(170, 52, 13, fit(from.sub, 13, 300, '起点の補足'), { cls: 'on-deep' }));
  let y = 92;
  // 幹は1本の線を枝ごとに継ぎ足す。破線の枝は手前の枝の分かれ目から先だけを破線にする（幹ごと破線にしない）
  let prev = 64;
  to.forEach((tg) => {
    const yc = y + 24;
    const d = `M30,${prev} L30,${yc} L44,${yc}`;
    prev = yc;
    t.push(tg.dashed ? dashed(d) : L(d), arrowR(56, yc), R('s-tile', 64, y, 266, 48, 8),  // 矢印の先と箱の間を8pxあける（4pxだと check:svg-text が近すぎると止める）
      T(197, yc + (tg.sub ? -3 : 5), 14, fit(tg.label, 14, 250, '届く先'), { w: 700 }));
    if (tg.sub) t.push(T(197, yc + 16, 12.5, fit(tg.sub, 12.5, 250, '届く先の補足'), { fill: MUT }));
    y += 60;
  });
  return figure('route', label, svg(860, H, label, w, 'fig-wide'), svg(340, y, `${label}（縦）`, t, 'fig-tall'), caption);
}

// ── 入れ子：何が何に含まれるか ──
// { layers:[{label, sub}]（外→内） }
export function nest({ label = '入れ子の図', layers, caption }) {
  const n = layers.length;
  const draw = (W, dx, fs, cls, sfx) => {
    const H = 24 + n * 52 + 40;
    const p = [];
    layers.forEach((ly, i) => {
      const x = 10 + i * dx, y = 10 + i * 48, w = W - 20 - i * dx * 2, h = H - 20 - i * 64;
      const last = i === n - 1;
      p.push(R(last ? 's-deep' : `s-${Math.min(i + 1, 3)}`, x, y, w, h, 14 - i));
      const tx = last ? W / 2 : x + 16;
      const ty = last ? y + h / 2 + 5 : y + 30;
      p.push(T(tx, ty, fs, fit(ly.label, fs, w - 32, '層の名前'), { cls: last ? 'on-deep' : 'on-light', w: 700, anchor: last ? 'middle' : 'start' }));
      if (ly.sub && !last) p.push(T(x + w - 16, y + 30, fs - 2, fit(ly.sub, fs - 2, w / 2, '層の補足'), { anchor: 'end', fill: MUT }));
    });
    return svg(W, H, sfx ? `${label}（縦）` : label, p, cls);
  };
  return figure('nest', label, draw(860, 40, 15, 'fig-wide', ''), draw(340, 12, 14, 'fig-tall', '縦'), caption);
}

// ── ふるい：どれだけ残るか ──
// { stages:[{label, count}]（上→下。最後の段＝残ったものを濃く塗る）}。段には「件数　名前」を1行で書き、点や記号を並べない
export function sieve({ label = 'ふるいの図', stages, caption }) {
  const draw = (W, cx, topW, fs, cls, sfx) => {
    const n = stages.length;
    const rowH = 56;
    const p = [];
    stages.forEach((st, i) => {
      const y = 12 + i * rowH;
      const w0 = topW * (1 - i / n * 0.6), w1 = topW * (1 - (i + 1) / n * 0.6);
      const last = i === n - 1;
      // 残った最後の段を主役として濃く塗る（図に濃い面が1つは要る）
      p.push(`<path class="${last ? 's-deep' : ['s-1', 's-2', 's-3'][Math.min(i, 2)]}" d="M${r(cx - w0 / 2)},${y} L${r(cx + w0 / 2)},${y} L${r(cx + w1 / 2)},${y + rowH - 4} L${r(cx - w1 / 2)},${y + rowH - 4} Z"/>`);
      // 件数は数字で書く。点を並べると件数と無関係な飾りになり（46件も42件も9個）、図形の中が騒がしくなる
      const text = st.count === undefined || st.count === '' ? st.label : `${st.count}　${st.label}`;
      p.push(T(cx, y + 34, fs, fit(text, fs, w1 - 16, '段の件数と名前'), { w: 700, cls: last ? 'on-deep' : 'on-light' }));
    });
    return svg(W, 12 + n * rowH + 8, sfx ? `${label}（縦）` : label, p, cls);
  };
  return figure('sieve', label, draw(860, 430, 520, 15, 'fig-wide', ''), draw(340, 170, 320, 14, 'fig-tall', '縦'), caption);
}

const TYPES = { gate, timeline, trend, quad, route, nest, sieve };

export function renderFigure(spec) {
  // 数字1つを大きく出す図（旧 bignum）は廃止した。本人が好まず、テンプレートとして使わないと決めたため（2026-11-26）。
  if (spec.type === 'bignum') throw new Error('brief-figs: 大きな数字（bignum）は廃止しました。数字は本文の文か、比べる相手のある棒・推移の図で示してください');
  const fn = TYPES[spec.type];
  if (!fn) throw new Error(`brief-figs: 型 "${spec.type}" はありません（${Object.keys(TYPES).join('・')}）`);
  return fn(spec);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = process.argv[2];
  const text = arg && arg !== '-' ? readFileSync(arg, 'utf8') : readFileSync(0, 'utf8');
  const spec = JSON.parse(text);
  const specs = Array.isArray(spec) ? spec : [spec];
  try {
    process.stdout.write(specs.map(renderFigure).join('\n') + '\n');
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
