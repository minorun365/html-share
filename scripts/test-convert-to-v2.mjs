import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(path.join(tmpdir(), 'convert-v2-'));
// 置き場ごとのテーマは instance.json の themeRoots で決まる。テストの中もコマンドも、この設定だけのインスタンスで動かす
const roots = { themeRoots: [{ dir: path.join(root, 'home'), theme: 'glass' }, { dir: '/w', theme: 'navy' }] };
const instance = path.join(root, 'instance');
mkdirSync(instance, { recursive: true });
writeFileSync(path.join(instance, 'instance.json'), JSON.stringify({ ...roots, themesDir: fileURLToPath(new URL('../examples/themes', import.meta.url)) }));
process.env.MY_BRIEFS_HOME = instance;
const { convertHtml, cssRules, pageCss, pageText, v1Css } = await import('./convert-to-v2.mjs');
const { briefCss, briefSkeleton } = await import('./new-brief.mjs');
try {
  const dir = path.join(root, 'home/test');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'before.html');
  const css = `${cssRules(v1Css())[1]}
:root{--blue:#123}
.hero,.hero *{color:#fff}
.hero code{color:#fff;background:rgba(0,0,0,.28)}
.hero{background:linear-gradient(90deg,blue,red)}
.mine{padding:7px}
@media (max-width:500px){.mine::after{content:"{残す}"}.hero{background:red}.hero *{color:white}}
`;
  const before = briefSkeleton({ title: '文字 & 記号「そのまま」', theme: 'glass' })
    .replace(' data-brief="glass"', '')
    .replace(/(<style>)[\s\S]*?(<\/style>)/, (_, a, b) => a + css + b);
  const result = convertHtml(before, file, roots);
  assert.match(result.html, /<html lang="ja" data-brief="glass">/);
  assert.ok(result.html.includes(briefCss()));
  assert.match(result.css, /\.mine\{padding:7px\}/);
  assert.match(result.css, /content:"\{残す\}"/);
  assert.doesNotMatch(result.css, /\.hero|:root|box-sizing/);
  assert.equal(result.discarded, 5);
  assert.equal(result.kept, 2);
  assert.equal(pageText(before), pageText(result.html));
  assert.equal(convertHtml(result.html, '/unknown/page.html', roots).skipped, true);
  assert.equal(convertHtml(before, '/w/a.html', roots).theme, 'navy');
  assert.throws(() => convertHtml(before, '/unknown/a.html', roots), /テーマ/);
  assert.throws(() => cssRules('.mine{'), /閉じて/);
  assert.equal(pageCss(' /* comment */ html, body { margin: 0; padding: 0; background: #fff }').kept, 0);
  assert.equal(pageCss('@media (max-width:1px){.mine{padding:1px}}').kept, 1);
  writeFileSync(file, before);
  const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./convert-to-v2.mjs', import.meta.url)), ...args], { encoding: 'utf8', env: { ...process.env, MY_BRIEFS_HOME: instance } });
  const converted = run(file);
  assert.equal(converted.status, 0, converted.stdout + converted.stderr);
  assert.match(converted.stdout, /OK /);
  assert.equal(readFileSync(file, 'utf8'), before);
  const out = path.join(dir, 'before.v2.html');
  assert.equal(readFileSync(out, 'utf8'), result.html);
  const second = run(out, '--write');
  assert.equal(second.status, 0);
  assert.match(second.stdout, /変換済み/);
  assert.equal(readFileSync(out, 'utf8'), result.html);
  assert.equal(run(file, '--write').status, 0);
  assert.equal(readFileSync(file, 'utf8'), result.html);
  const unknown = path.join(root, 'unknown.html');
  writeFileSync(unknown, before);
  assert.equal(run(unknown).status, 1);
  assert.equal(existsSync(path.join(root, 'unknown.v2.html')), false);
  console.log('OK convert-to-v2: 土台除去・固有規則・入れ子・テーマ・文字列保持・別名出力・上書き・変換済み・不明パス');
} finally {
  rmSync(root, { recursive: true, force: true });
}
