#!/usr/bin/env node
// v1 の土台を v2 に交換する。本文は変えず、既定では別ファイルへ書く。
import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { expectedTheme } from './check-brief-style.mjs';
import { briefCss } from './new-brief.mjs';

// refresh-brief-css.mjs の NO_MARKER と同じ（あちらがこのファイルを読むので、値をここにも置く）
const NO_MARKER = ':root[data-brief] .wrap b,:root[data-brief] .wrap strong{background:none!important;padding:0}';

export function v1Css() {
  const file = path.join(homedir(), '.claude/skills/kb-html-briefing/references/modern-layout.md');
  const source = readFileSync(file, 'utf8');
  const section = source.match(/^## そのまま貼れる既定スタイルシート[^\n]*\n([\s\S]*?)(?=^## |$(?![\s\S]))/m)?.[1];
  const css = section?.match(/```css\s*\n([\s\S]*?)```/)?.[1];
  if (!css) throw new Error(`v1 の土台が見つかりません: ${file}`);
  return css;
}

// コメント・引用文字列内の波かっこを数えず、入れ子を丸ごと1規則として切り出す。
export function cssRules(css) {
  const rules = [];
  let part = '', depth = 0, quote = '', parens = 0;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      part += c;
      if (c === '\\') part += css[++i] ?? '';
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end < 0) throw new Error('CSS のコメントが閉じていません');
      part += ' ';
      i = end + 1;
      continue;
    }
    part += c;
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '\\') { part += css[++i] ?? ''; continue; }
    if (c === '(') parens++;
    if (c === ')') parens--;
    if (parens) continue;
    if (c === '{') depth++;
    if (c === '}') {
      if (--depth < 0) throw new Error('CSS の波かっこの対応が不正です');
      if (depth === 0) { rules.push(part.trim()); part = ''; }
    } else if (c === ';' && depth === 0) { rules.push(part.trim()); part = ''; }
  }
  if (depth || quote || parens || part.trim()) throw new Error('CSS の規則が閉じていません');
  return rules;
}

const compact = (s) => s.replace(/\s+/g, '');
export function pageCss(css, base = v1Css()) {
  const defaults = new Set(cssRules(base).map(compact));
  let discarded = 0, kept = 0;
  function filter(source, nested = false) {
    return cssRules(source).flatMap((rule) => {
      const at = rule.indexOf('{');
      const selector = at < 0 ? rule : rule.slice(0, at).trim();
      const body = at < 0 ? '' : rule.slice(at + 1, -1);
      const selectors = selector.split(',').map((s) => s.trim());
      const hero = selectors.every((s) => /(?:^|[\s>+~])\.hero(?![\w-])/.test(s));
      const white = /(?:^|;)\s*(?:color|-webkit-text-fill-color)\s*:\s*(?:#fff(?:fff)?|white|rgba?\(\s*255\s*,\s*255\s*,\s*255(?:\s*,\s*1)?\s*\))\s*(?:!important\s*)?(?:;|$)/i.test(body);
      if (defaults.has(compact(rule)) || (selectors.includes(':root') && /--[\w-]+\s*:/.test(body)) ||
          (hero && white) || (selectors.includes('.hero') && /(?:^|;)\s*background(?:-[\w-]+)?\s*:/i.test(body))) {
        if (!nested) discarded++;
        return [];
      }
      // 独自の @media 等は塊を保持し、内部の旧ヒーロー指定も取り除く。
      if (/^@(media|supports|container|layer|document)\b/i.test(selector) && at >= 0) {
        const inner = filter(body, true);
        if (!inner.length) { if (!nested) discarded++; return []; }
        rule = `${selector}{\n${inner.join('\n')}\n}`;
      }
      if (!nested) kept++;
      return [rule];
    });
  }
  const rules = filter(css);
  return { css: rules.join('\n'), discarded, kept };
}

export function pageText(html) {
  return html.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<[^>]*>/g, '');
}

export function convertHtml(html, file, { themeRoots } = {}) {
  const tag = html.match(/<html\b[^>]*>/i);
  if (!tag) throw new Error('html 要素がありません');
  if (/\sdata-brief(?:\s|=|>)/i.test(tag[0])) return { skipped: true, html };
  const theme = themeRoots ? expectedTheme(file, themeRoots) : expectedTheme(file);
  if (!theme) throw new Error(`テーマを決められません: ${file}`);
  const style = html.match(/(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/i);
  if (!style) throw new Error('style 要素がありません');
  const result = pageCss(style[2]);
  let converted = html.slice(0, style.index) + style[1] + '\n' + briefCss() + '\n' + NO_MARKER + '\n' + result.css + '\n' + style[3] + html.slice(style.index + style[0].length);
  converted = converted.replace(/<html\b[^>]*>/i, (s) => s.slice(0, -1) + ` data-brief="${theme}">`);
  if (pageText(html) !== pageText(converted)) throw new Error('文字列が変わったため書き込みを中止しました');
  return { ...result, html: converted, theme, skipped: false };
}

function main(args) {
  const write = args.includes('--write');
  const files = args.filter((s) => s !== '--write');
  if (!files.length || files.some((s) => s.startsWith('--'))) {
    console.error('使い方: node scripts/convert-to-v2.mjs <HTML>... [--write]');
    process.exitCode = 2;
    return;
  }
  for (const file of files) {
    try {
      const abs = path.resolve(file);
      const result = convertHtml(readFileSync(abs, 'utf8'), abs);
      if (result.skipped) { console.log(`変換済み: ${abs}`); continue; }
      const out = write ? abs : abs.replace(/\.html?$/i, '') + '.v2.html';
      // 共有くんの一覧の日付はファイルの mtime。見た目だけの変換で「今日更新」に見せないよう、元の時刻へ戻す
      const before = statSync(abs);
      writeFileSync(out, result.html, { flag: write ? 'w' : 'wx' });
      if (write) utimesSync(out, before.atime, before.mtime);
      console.log(`変換: ${out}（${result.theme}）／捨てた規則 ${result.discarded}／残した固有規則 ${result.kept}／文字列一致`);
      const check = spawnSync(process.execPath, [fileURLToPath(new URL('./check-brief-style.mjs', import.meta.url)), out], { stdio: 'inherit' });
      if (check.error) throw check.error;
      if (check.status !== 0) process.exitCode = 1;
    } catch (error) {
      console.error(`エラー ${file}: ${error.message}`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
