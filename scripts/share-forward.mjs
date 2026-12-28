// 別の共有くんへ移したページの、配布済みの共有URLを転送する（再閲覧リクエストに応える）。
//
// ページを仕事用から個人用へ移すと、仕事用のホストで配った共有URL（/s/…）は、延ばしても本文が
// 仕事用の置き場に無いので開けない。そこで、持ち主の共有くんで共有URLを発行し直し、
// インスタンスの forwarded-shares.json に「配ったURL → 発行し直したURL」を書く。publish（sync-owners.mjs）が
// KeyValueStore の fw:<範囲>:<元の期限>:<slug> へ「<転送をやめる時刻> <転送先>」を写し、関所（functions/auth.js・content.js）は
// 期限前の URL と、期限切れで延長も無い URL を受けたときにここを引いて転送する。
//
// forwarded-shares.json の形（期限の過ぎた行は KeyValueStore へ載せず、次に行を足すときに消す）:
//   [{ "mode": "p", "from": 1794532757, "slug": "…", "until": 1803000000, "to": "https://…/s/p/…/index.html", "owner": "../…/html-share" }]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const FORWARDS_FILE = 'forwarded-shares.json';

export function forwardKey(mode, from, slug) {
  return `fw:${mode}:${from}:${slug}`;
}

// 関所（functions/auth.js の forwardOf）と同じ形。違う形の値は関所が捨てるので、ここでも載せない
const TARGET = /^https:\/\/[a-z0-9.-]+\/s\/[ip]\/[0-9]{10}\/[a-f0-9]{64}\/[a-z0-9-]+\/index\.html$/;

export function readForwards(root) {
  const file = path.join(root, FORWARDS_FILE);
  if (!existsSync(file)) return [];
  const list = JSON.parse(readFileSync(file, 'utf8'));
  return Array.isArray(list) ? list : [];
}

/** 同じ URL（範囲・元の期限・slug）の行を差し替え、期限の過ぎた行は落とす */
export function upsertForward(list, entry, now = Math.floor(Date.now() / 1000)) {
  const same = (e) => e.mode === entry.mode && e.from === entry.from && e.slug === entry.slug;
  return [...list.filter((e) => !same(e) && e.until > now), entry];
}

export function writeForwards(root, list) {
  writeFileSync(path.join(root, FORWARDS_FILE), `${JSON.stringify(list, null, 2)}\n`);
}

/** KeyValueStore へ写す [キー, 値] の組。期限の過ぎた行と形の崩れた行は載せない */
export function liveForwardEntries(list, now = Math.floor(Date.now() / 1000)) {
  return list
    .filter((e) => /^[ip]$/.test(e.mode ?? '') && /^[0-9]{10}$/.test(String(e.from)) && /^[a-z0-9-]+$/.test(e.slug ?? '')
      && e.until > now && e.until <= now + 90 * 86400 + 3600 && TARGET.test(e.to ?? ''))
    .map((e) => [forwardKey(e.mode, e.from, e.slug), `${e.until} ${e.to}`]);
}
