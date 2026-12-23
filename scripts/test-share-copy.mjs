// 共有URLの「発行してコピー」で、コピーが黙って失敗しないことを検査する。
// 署名を待ってから writeText を呼ぶと、押した操作の扱いが切れてコピーが断られ、
// ブラウザの prompt() の窓に OK を押しても何もコピーされず、前にコピーしていた別のURLを貼りかけた。
// 守ること：① 発行ボタンの処理で最初の await がコピー（ClipboardItem へ Promise を渡す）であること
// ② prompt() を出さないこと ③ ClipboardItem を使っていること
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'shell');
const targets = [
  { file: 'mobile-page-shell.js', handler: "issue.addEventListener('click'", copy: 'copyText(' },
  { file: 'index.html', handler: "pageShareIssue.addEventListener('click'", copy: 'copyShareText(' },
];
const problems = [];
for (const { file, handler, copy } of targets) {
  const source = readFileSync(path.join(shellDir, file), 'utf8');
  const start = source.indexOf(handler);
  if (start < 0) { problems.push(`${file}: 発行ボタンの処理が見つからない`); continue; }
  const body = source.slice(start, source.indexOf('\n  });', start));
  const firstAwait = body.match(/await\s+([\w.]+\()/);
  if (!firstAwait || firstAwait[1] !== copy) {
    problems.push(`${file}: 発行ボタンの最初の await が ${firstAwait ? firstAwait[1] : '無し'}。署名を待つ前に ${copy} でコピーを始めること`);
  }
  if (/(^|[^.\w])prompt\(\s*['"`]/m.test(source)) problems.push(`${file}: prompt() を使っている。OK を押してもコピーされず、前のURLが残る`);
  if (!/new ClipboardItem\(/.test(source)) problems.push(`${file}: ClipboardItem でのコピーが無い`);
}
if (problems.length) {
  console.error(problems.map((p) => `NG ${p}`).join('\n'));
  process.exit(1);
}
console.log('test-share-copy: OK');
