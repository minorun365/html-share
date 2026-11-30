// slug（URL に入るページの名前）の決め方。build.mjs と page-put.mjs が同じ規則を使う。
import { createHash } from 'node:crypto';

/** ファイル名を URL に使える形へ。英数字以外は - にまとめ、空になったら page */
export function sanitize(text) {
  return (
    text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'page'
  );
}

export function shortHash(...parts) {
  return createHash('sha256').update(parts.join(' ')).digest('hex');
}
