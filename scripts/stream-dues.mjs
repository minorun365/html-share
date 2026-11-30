/**
 * テーマ（pages.yaml の streams:）が持つ期限 dues を扱う。
 *
 * 期限は棚の項目ではなくテーマに持たせる。押しピンで足したテーマも台帳の項目も、
 * 同じテーマの dues から直近の日を引くので、ピンを付けた瞬間から期限が出る。
 *
 *   event-x: { label: "…", chip: "…", dues: { 2026-10-06: リハーサル, 2026-10-22: 本番 } }
 *   routine-report: { label: "…", chip: "…", dues: {} }   # 期限なしと確認済み（警告を止める）
 *
 * 直近の日を選ぶのは画面側（shell/index.html の nextDue）。build は過ぎた日を落として
 * 並べるだけにしておくと、publish し直さなくても翌朝には次の日へ繰り上がる。
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400e3;

/** JST の暦日（YYYY-MM-DD） */
export function jstToday(now = Date.now()) {
  return new Date(now + 9 * 3600e3).toISOString().slice(0, 10);
}

function addDays(date, days) {
  return new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);
}

function toDateString(value) {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return value == null ? '' : String(value).trim();
}

/**
 * テーマ定義から dues を読む。
 * 書式は { 日付: 何の日 } のマップ。日付だけの配列も受ける。
 * @returns {{ declared: boolean, dues: {date: string, what: string|null}[], errors: string[] }}
 */
export function parseDues(def) {
  if (!def || typeof def !== 'object' || !Object.hasOwn(def, 'dues')) {
    return { declared: false, dues: [], errors: [] };
  }
  const raw = def.dues;
  const pairs = [];
  if (raw == null) {
    // `dues:` とだけ書いた＝期限なしと確認済み
  } else if (Array.isArray(raw)) {
    for (const v of raw) pairs.push([toDateString(v), null]);
  } else if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) pairs.push([toDateString(k), v == null ? null : String(v)]);
  } else {
    pairs.push([toDateString(raw), null]);
  }
  const dues = [];
  const errors = [];
  for (const [date, what] of pairs) {
    if (!DATE_RE.test(date) || Number.isNaN(Date.parse(date))) {
      errors.push(date || '(空)');
      continue;
    }
    dues.push({ date, what: what && what.trim() ? what.trim() : null });
  }
  dues.sort((a, b) => a.date.localeCompare(b.date));
  return { declared: true, dues, errors };
}

/**
 * まだ生きている期限だけを残す。締切当日の翌日までは「昨日まで」として見せる
 * （従来の shelf.yaml の due と同じ猶予）。
 */
export function liveDues(dues, today = jstToday()) {
  const cutoff = addDays(today, -1);
  return dues.filter((d) => d.date >= cutoff);
}

/** 画面側の nextDue と同じ規則。今日以降の最初の日、無ければ昨日の日、どちらも無ければ null */
export function nextDue(dues, today = jstToday()) {
  const upcoming = dues.find((d) => d.date >= today);
  if (upcoming) return upcoming;
  const yesterday = addDays(today, -1);
  return [...dues].reverse().find((d) => d.date === yesterday) ?? null;
}

const W = '日月火水木金土';
/** 警告の候補表示用。10/6（火） */
export function shortDate(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${m}/${d}（${W[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]}）`;
}

/** 節目を表す語。この近く（前後 KEYWORD_SPAN 字）に書かれた日付を候補の先頭へ回す */
const MILESTONE_RE = /本番|登壇|開催|当日|資料|締切|締め切り|〆切|期限|提出|入稿|納品|発売|リハ/;
/**
 * 事務手続きを表す語。契約・請求・掲載文の確認のように、裏で別のメンバー（コーポレート・経理・主催者）が
 * さばく日は本人の期限にしない（2026-09-30 本人指示）。本番などの語と並んでいない限り、候補の最後へ回す
 */
const ADMIN_RE = /契約|締結|署名|捺印|押印|返送|請求|精算|稟議|申請|掲載文|プロフィール|入館|配信|情報解禁/;
const KEYWORD_SPAN = 24;

/**
 * 本文に出てくる未来の日付を拾う（期限の付け忘れを警告するときの候補）。
 * 「10/6（火）」「2026-10-06（火）」「10月6日（火）」のように曜日つきで書いた日付だけを見る。
 * 曜日を添えるのは予定を書くときの作法なので、作成日やファイル名の日付を拾いにくい。
 *
 * 本文は1枚でも複数枚でも受ける（テーマの直近のページをまとめて見る）。
 * 候補は「本番・締切などの語の近くにある日付」を先に、残りを日付順に並べて max 件で切る。
 * 日付順だけで切ると、打ち合わせメモに並ぶ細かい手続きの日で枠が埋まり、
 * 肝心の本番の日が候補から落ちる（2026-09-30 レバテックLAB：10/7〜10/21 の4件で切れて 11/18 が出なかった）。
 */
export function futureDateCandidates(htmls, today = jstToday(), { horizonDays = 120, max = 4 } = {}) {
  const list = Array.isArray(htmls) ? htmls : [htmls];
  const re = /(?:(20\d\d)[-/年])?(\d{1,2})[-/月](\d{1,2})日?\s*[（(][月火水木金土日][）)]/g;
  const baseYear = Number(today.slice(0, 4));
  const limit = addDays(today, horizonDays);
  const found = new Map(); // date → 2: 節目の語の近く / 1: どちらでもない / 0: 事務手続きの語の近く
  for (const html of list) {
    const text = String(html ?? '')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const m of text.matchAll(re)) {
      const month = Number(m[2]);
      const day = Number(m[3]);
      if (month < 1 || month > 12 || day < 1 || day > 31) continue;
      const years = m[1] ? [Number(m[1])] : [baseYear, baseYear + 1];
      for (const y of years) {
        const date = `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
        if (Number.isNaN(Date.parse(date))) continue;
        if (date >= today && date <= limit) {
          const around = text.slice(Math.max(0, m.index - KEYWORD_SPAN), m.index + m[0].length + KEYWORD_SPAN);
          const rank = MILESTONE_RE.test(around) ? 2 : ADMIN_RE.test(around) ? 0 : 1;
          found.set(date, Math.max(found.get(date) ?? 0, rank));
          break;
        }
      }
    }
  }
  const dates = [...found.keys()].sort();
  const byRank = (r) => dates.filter((d) => found.get(d) === r);
  return [...byRank(2), ...byRank(1), ...byRank(0)].slice(0, max).sort();
}
