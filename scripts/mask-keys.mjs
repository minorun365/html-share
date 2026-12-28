// cdk の diff・synth の出力から、関所のコードと Lambda の環境変数に入る署名鍵を伏せる。
// 出力は端末だけでなくセッションの記録にも残るので、cdk.mjs が表示する前に必ず通す。
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';

export const MASK = '<署名鍵>';

// bin/app.ts がスタックへ渡す鍵の置き場（.signing-key-previous は2回目以降に鍵を替えたインスタンスだけが持つ）
const KEY_FILES = ['.share-salt', '.signing-key', '.signing-key-previous', '.session-key'];

/** 手元の鍵の値を集める。無いファイルは飛ばす */
export function localKeys(dir) {
  return KEY_FILES.map((name) => path.join(dir, name))
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'utf8').trim())
    .filter(Boolean);
}

const NAME = '(?:LEGACY_|OLD_)?(?:SHARE|SESSION)_KEY';
// `SHARE_KEY="…"`・`"LEGACY_SHARE_KEY": "…"`。JSON の中では引用符の前に \ が付く
const ASSIGNED = new RegExp(`(\\b${NAME}\\\\*["'\`]?\\s*[=:]\\s*)(\\\\*["'\`])([^"'\`\\\\\\n]+)`, 'g');
// YAML は引用符なしで `LEGACY_SHARE_KEY: …` と出す
const YAML_PLAIN = new RegExp(`^(\\s*${NAME}: +)([^\\s"'\`]+)$`, 'gm');
// 値だけが変わった環境変数は、名前の次の行から `[-] 古い値`・`[+] 新しい値` と出る
const CHANGED = new RegExp(`(\\b${NAME}["'\`]?:?[ \\t]*\\n)((?:.*\\[[-+]\\].*(?:\\n|$)){1,2})`, 'g');

/** 手元の鍵と、鍵の変数へ入っている値（本番側の古い鍵など手元に無い値も）を MASK へ置き換える */
export function maskKeys(text, keys = []) {
  let out = text;
  // 長い鍵から置き換える（短い鍵が長い鍵の一部だったときに残りが見えないように）
  for (const key of [...keys].sort((a, b) => b.length - a.length)) out = out.replaceAll(key, MASK);
  return out
    .replace(ASSIGNED, (_, head, quote) => `${head}${quote}${MASK}`)
    .replace(YAML_PLAIN, (_, head) => `${head}${MASK}`)
    .replace(CHANGED, (_, head, lines) => head + lines.replace(/(\[[-+]\][ \t]*)\S.*/g, `$1${MASK}`));
}
