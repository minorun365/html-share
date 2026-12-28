// cdk の diff・synth の出力に署名鍵が残らないことを確かめる。鍵はすべて架空の値。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { localKeys, MASK, maskKeys } from './mask-keys.mjs';

const NOW = 'dummy-current-key-aaaaaaaaaaaaaaaa';
const SESSION = 'dummy-session-key-bbbbbbbbbbbbbbbb';
const GONE = 'dummy-unknown-old-key-cccccccccccc'; // 手元に無い、本番側だけの古い鍵

const cases = {
  追加行: [`[+] import cf from 'cloudfront';\nvar owners=cf.kvs(),SHARE_KEY="${NOW}",SESSION_KEY="${SESSION}",OLD_SHARE_KEY="";`, [NOW, SESSION]],
  削除行: [`[-] var SHARE_KEY="${NOW}";function handler(e){}`, [NOW]],
  手元に無い古い鍵: [`[-] var SHARE_KEY="${GONE}",OLD_SHARE_KEY='${GONE}',COOKIE_NAME="mb_auth";`, [GONE]],
  JSONの中のコード: [`"FunctionCode": "var SHARE_KEY=\\"${GONE}\\",A=1;"`, [GONE]],
  環境変数の追加: [`[+] "LEGACY_SHARE_KEY": "${GONE}",`, [GONE]],
  環境変数の値の変更: [` └─ [~] .LEGACY_SHARE_KEY:\n     ├─ [-] ${GONE}\n     └─ [+] ${NOW}\n`, [GONE, NOW]],
  YAMLの環境変数: [`          LEGACY_SHARE_KEY: ${GONE}\n          OTHER: keep-me`, [GONE]],
  変数名の無い場所: [`何かの行 ${NOW} の続き`, [NOW]],
};
for (const [name, [text, secrets]] of Object.entries(cases)) {
  const out = maskKeys(text, [NOW, SESSION]);
  for (const secret of secrets) assert(!out.includes(secret), `${name}：鍵が残っている`);
  assert(out.includes(MASK), `${name}：伏せた印が無い`);
}

// 鍵でない所は変えない
const plain = '[~] AllowedRanges\n [-] 192.0.2.0/24\n [+] 198.51.100.0/24\ncrypto.createHmac("sha256",SHARE_KEY).update(e)\nCOOKIE_NAME="mb_auth"';
assert.equal(maskKeys(plain, [NOW, SESSION]), plain, '鍵と関係のない差分が変わっている');
assert(maskKeys(cases.YAMLの環境変数[0], []).includes('OTHER: keep-me'), '隣の環境変数まで伏せている');

const dir = mkdtempSync(path.join(tmpdir(), 'mask-keys-'));
try {
  assert.deepEqual(localKeys(dir), []);
  writeFileSync(path.join(dir, '.share-salt'), `${NOW}\n`);
  writeFileSync(path.join(dir, '.session-key'), `${SESSION}\n`);
  assert.deepEqual(localKeys(dir), [NOW, SESSION]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('✅ cdk の出力の署名鍵：追加・削除・手元に無い古い鍵・環境変数のどれも伏せる');
