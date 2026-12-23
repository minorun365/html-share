// ページ自身に書く属性（台帳 pages.yaml の1行の代わり）。<head> の meta で持つ。
//
//   <meta name="brief-stream" content="kyoyukun">      テーマ（必須。無ければ --stream で渡す）
//   <meta name="brief-account" content="both">         一覧の出し先（work / me / both。無ければテーマの設定）
//   <meta name="brief-title" content="…">              一覧に出す題（無ければ <title>）
//   <meta name="brief-standalone" content="true">      共有くんの操作UIを載せない単体ページ（true / corners）
//
// 共有の相手・期限・停止は「いま誰に見せているか」の状態で、ページを書き換えずに変えたい値なので、ここには書かない（索引が持つ）。
const META = /<meta\b[^>]*>/gi;
const attr = (tag, name) => tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))?.slice(1).find((v) => v != null);

export function readPageMeta(html) {
  const head = html.slice(0, html.search(/<\/head>/i) >>> 0);
  const out = {};
  for (const tag of head.match(META) ?? []) {
    const name = attr(tag, 'name')?.toLowerCase();
    if (!name?.startsWith('brief-')) continue;
    const content = attr(tag, 'content')?.trim();
    if (content) out[name.slice('brief-'.length)] = content;
  }
  const entry = {};
  if (out.stream) entry.stream = out.stream;
  if (out.account) entry.account = out.account;
  if (out.title) entry.title = out.title;
  if (out.standalone === 'true') entry.standalone = true;
  else if (out.standalone === 'corners') entry.standalone = 'corners';
  return entry;
}
