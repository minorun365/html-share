// 期限切れの共有URLを、配ったURLのまま延ばす（再閲覧リクエストに応える）。
//
// 共有URLは期限を署名に含めるので、URL そのものの期限は変えられない。そこで、延ばした分を
// pages.yaml の extend: に書き、publish が KeyValueStore の ex:<範囲>:<元の期限>:<slug> へ
// 「いつまで開けるか」を写す。関所（functions/auth.js）は、期限切れの URL を受けたときだけここを引く。
//
// pages.yaml の書き方（1ページに複数の URL を延ばせる。空白区切り）:
//   extend: i/1795000000/1797600000 p/1794000000/1797000000
//           範囲/元の期限/延ばした期限（どちらも UNIX 秒）
import { createHash } from 'node:crypto';

/** 1回で延ばせる上限。共有URLの期限の上限（30日）に合わせる */
export const EXTEND_MAX_DAYS = 30;

export function extendKey(mode, from, slug) {
  return `ex:${mode}:${from}:${slug}`;
}

/** extend: の値を読む。形の崩れた項目は捨てる */
export function parseExtend(value) {
  return String(value ?? '').split(/\s+/).filter(Boolean).map((part) => {
    const m = part.match(/^([ip])\/([0-9]{10})\/([0-9]{10})$/);
    return m ? { mode: m[1], from: Number(m[2]), until: Number(m[3]) } : null;
  }).filter(Boolean);
}

export function formatExtend(list) {
  return list.map(({ mode, from, until }) => `${mode}/${from}/${until}`).join(' ');
}

/** 同じ URL（範囲と元の期限）の延長を差し替え、期限の過ぎた延長は落とす */
export function upsertExtend(value, { mode, from, until }, now = Math.floor(Date.now() / 1000)) {
  const rest = parseExtend(value).filter((e) => !(e.mode === mode && e.from === from) && e.until > now);
  return formatExtend([...rest, { mode, from, until }]);
}

/** KeyValueStore へ写す [キー, 値] の組。期限の過ぎたものは載せない */
export function liveExtensionEntries(value, slug, now = Math.floor(Date.now() / 1000)) {
  return parseExtend(value)
    .filter((e) => e.until > now)
    .map((e) => [extendKey(e.mode, e.from, slug), String(e.until)]);
}

/** 再閲覧リクエストのカードの id（functions/auth-handler.mjs の reshareId と同じ式） */
export function reshareCardId(mode, expiresAt, slug) {
  const h = createHash('sha256').update(`reshare:${mode}:${expiresAt}:${slug}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * カードから元の URL の範囲と期限を割り出す。新しいカードは reshareMode / reshareExpires を持つ。
 * 古いカードは文脈の「期限は 11/23（月）18:20 に切れました」（分まで）しか持たないので、
 * その1分の60秒と両方の範囲を試し、カードの id と一致するものを探す
 */
export function resolveReshareToken(card) {
  const slug = card.reshareSlug || String(card.sessionId ?? '').replace(/^reshare-/, '');
  if (!slug) return null;
  if (/^[ip]$/.test(card.reshareMode ?? '') && /^[0-9]{10}$/.test(String(card.reshareExpires ?? ''))) {
    return { slug, mode: card.reshareMode, from: Number(card.reshareExpires) };
  }
  const m = String(card.context ?? '').match(/期限は (\d{1,2})\/(\d{1,2})（.）(\d{2}):(\d{2}) に切れました/);
  if (!m) return null;
  const [, mon, day, hh, mm] = m.map(Number);
  const created = new Date(card.createdAt ?? Date.now());
  const year = created.getUTCFullYear();
  for (const y of [year, year - 1]) {
    const base = Date.UTC(y, mon - 1, day, hh - 9, mm) / 1000;
    for (let s = 0; s < 60; s += 1) {
      for (const mode of ['i', 'p']) {
        if (reshareCardId(mode, base + s, slug) === card.id) return { slug, mode, from: base + s };
      }
    }
  }
  return null;
}
