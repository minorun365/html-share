import path from 'node:path';

/**
 * 同じ案件のページが別々のテーマ（カテゴリー）へ散るのを、ページを載せる時点とテーマを作る時点で止める関所。
 *
 * ページを足すセッションは毎回、その件のためのテーマを新しく作りがちで、放っておくと1つの案件が
 * 「発表」「構成案」「質疑」のように何枚ものカテゴリーへ割れる。一覧では同じ件が別々に並び、本人は探せなくなる。
 * 夜間の整頓で後から直すより、作る時点で既存のテーマへ寄せるほうが崩れないので、ここで止める。
 * 本当に別の案件（別の催し・別の相手）なら --split（ページ）・--new-case（テーマ）で通す。
 */

// 案件の名前にならない置き場（ここにあるページ同士は同じ案件とみなさない）
const SHARED_DIRS = new Set(['docs', 'tmp', 'review', 'scroll', 'mobile', 'pages', 'notes', 'topics', 'meetings', 'samples']);

/** ページの「案件のまとまり」の鍵。案件フォルダならフォルダ、ファイル名に案件名を書く置き場ならファイル名の頭 */
export function caseGroupOf(relPath, flatDirs = []) {
  const dir = path.posix.dirname(relPath);
  if (flatDirs.includes(dir)) {
    const base = path.posix.basename(relPath, path.posix.extname(relPath))
      .replace(/^(19|20)\d\d[-_]?\d{0,2}[-_]?\d{0,2}[-_]?/, '');
    const head = base.split(/[-_]/).filter(Boolean)[0];
    return head ? { key: `${dir}/${head}*`, min: 2 } : null;
  }
  if (SHARED_DIRS.has(path.posix.basename(dir))) return null;
  return { key: dir, min: 1 };
}

/**
 * 新しく載せるページのテーマが、同じ案件のまとまりの既存ページと食い違っていればエラー文を返す。
 * 既存ページがすべて1つのテーマにそろっているときだけ止める（もともと混ざっている置き場は判断できないので通す）。
 */
export function siblingStreamError({ stream, relPath, pages, flatDirs = [], split = false }) {
  if (split || !stream) return null;
  const group = caseGroupOf(relPath, flatDirs);
  if (!group) return null;
  const siblings = pages.filter((p) => p.source !== relPath && caseGroupOf(p.source, flatDirs)?.key === group.key);
  if (siblings.length < group.min) return null;
  const streams = new Set(siblings.map((p) => p.stream));
  if (streams.size !== 1) return null;
  const [existing] = streams;
  if (existing === stream) return null;
  return `同じ案件（${group.key}）のページ ${siblings.length} 件はテーマ「${existing}」に入っています。`
    + `同じ件なら --stream ${existing} で載せてください（1案件1テーマ）。\n`
    + '  別の催し・別の相手の件だと確かめたときだけ --split を付けると、別のテーマで載せられます';
}

/** テーマの見出しの頭（「｜」や括弧より前、空白なし）。同じ頭＝同じ案件の疑い */
export function labelHead(label) {
  return String(label ?? '').split(/[｜|（(]/)[0].replace(/[\s　]/g, '');
}

/**
 * 新しいテーマの見出しの頭が、ページのある既存テーマと同じならエラー文を返す。
 * 「収穫祭 発表」と「収穫祭 発表｜質疑」のように、同じ案件を作業の種類で割るのを止める。
 */
export function duplicateLabelError({ key, label, streams, pages, newCase = false }) {
  if (newCase || Object.hasOwn(streams, key)) return null;
  const head = labelHead(label);
  if (!head) return null;
  const used = new Set(pages.map((p) => p.stream));
  const same = Object.entries(streams)
    .filter(([k, def]) => k !== key && used.has(k) && labelHead(typeof def === 'object' ? def?.label : def) === head)
    .map(([k]) => k);
  if (same.length === 0) return null;
  return `見出しの頭「${head}」のテーマが既にあります（${same.join('・')}）。同じ案件ならそのテーマへページを入れ、`
    + 'label の後半を中身に合わせて stream:set で直してください（1案件1テーマ）。\n'
    + '  別の催し・別の相手の件だと確かめたときだけ --new-case を付けると作れます';
}

/**
 * 索引に定義の無いテーマの扱いを決める。定義が無いまま載せると、いちばん古いページの題の頭が
 * カテゴリー名の代わりに一覧へ出るので、台帳に定義があればそれを索引へ写し、どこにも無ければ止める。
 * 戻り値は { def }（索引へ書く定義）・{ error }・{}（何もしなくてよい）のどれか。
 */
export function missingStreamDef({ stream, streams = {}, ledgerStreams = {} }) {
  if (!stream || Object.hasOwn(streams, stream)) return {};
  const def = Object.hasOwn(ledgerStreams, stream) ? ledgerStreams[stream] : null;
  if (def && typeof def === 'object' && def.label && def.chip) return { def };
  return { error: `テーマ「${stream}」に名前がありません。このまま載せると、ページの題の頭がカテゴリー名として一覧に出ます。\n`
    + `  先に npm run stream:set -- ${stream} --label 見出し --chip 短い名前 --no-dues で名前を付けるか、既にあるテーマを --stream に渡してください` };
}

// 何のテーマか分からない総称。これだけで組んだキーは、後から別の件に使い回されて中身とずれる
const GENERIC_WORDS = new Set(['life', 'personal', 'private', 'misc', 'other', 'others', 'general', 'common', 'various', 'work', 'tech',
  'memo', 'note', 'notes', 'talk', 'talks', 'event', 'events', 'page', 'pages', 'doc', 'docs', 'test', 'tmp', 'temp', 'new', 'project',
  'projects', 'task', 'tasks', 'stuff', 'theme', 'stream', 'category', 'app', 'apps', 'web', 'site']);

/**
 * 新しいキー（内部名）の付け方の検査。ページを載せるセッションはキーだけを見てテーマを選ぶことがあるので、
 * キーを読めば何のテーマか分かる名前だけを通す（総称のキーを別の件に使い回したテーマへ、無関係なページが混ざったことがある）。
 */
export function streamKeyError(key) {
  if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(key ?? '')) return `キー「${key}」は英小文字・数字・ハイフンの3〜40字で付けてください`;
  if (key.split('-').filter(Boolean).every((word) => GENERIC_WORDS.has(word) || /^\d+$/.test(word))) {
    return `キー「${key}」は総称だけで、何のテーマか読み取れません。見出しの対象を表す語を入れてください（収穫祭の準備なら harvest-fair）`;
  }
  return null;
}

const bigrams = (text) => {
  const chars = [...String(text ?? '').toLowerCase().replace(/[\s　｜|（）()・、。,./]/g, '')];
  return new Set(chars.slice(1).map((c, i) => chars[i] + c));
};

/** 見出しの言い換えで、テーマの対象そのものが別の物に変わっているか（前後の見出しに同じ2文字の並びが1つも無い） */
export function subjectChanged(before, after) {
  const old = bigrams(before);
  const next = bigrams(after);
  return old.size > 0 && next.size > 0 && ![...next].some((pair) => old.has(pair));
}
