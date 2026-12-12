import { instanceConfig } from './instance.mjs';

/**
 * 横断テーマ（instance.json の hubStreams）へ案件ページを入れないための関所。
 * 「案件管理」「社内からの依頼」のような束ねるテーマへ依頼1件ずつのページを入れると、
 * 案件が一覧で見分けられなくなり、目当てのページを探せなくなる。
 * 依頼が来た時点で案件ごとのテーマを stream:set で作って付け、複数の案件をまたぐページ
 * （カレンダー・棚卸し・台帳）だけ --hub を付けて横断テーマへ入れる。
 */
export function hubStreamError(stream, hubFlag) {
  const hubs = instanceConfig().hubStreams ?? {};
  if (!stream || !(stream in hubs) || hubFlag) return null;
  return `テーマ「${stream}」は横断のテーマです（${hubs[stream]}）。依頼・案件のページは案件ごとのテーマを作って付けてください:\n`
    + `  npm run stream:set -- <案件のキー> --label "相手｜何の件" --chip "短い名前" --no-dues\n`
    + '  複数の案件をまたぐページ（カレンダー・棚卸し・台帳）だけ --hub を付けると横断テーマへ入れられます';
}
