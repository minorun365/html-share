import path from 'node:path';
import { instanceConfig } from './instance.mjs';

/**
 * ダッシュボードでページを束ねる「テーマ」のキーを、パスだけから決める。
 *
 * build.mjs（画面の生成）と test-stream-labels.mjs（見出しの検査）の両方が使うので、
 * ここが唯一の実装。判定の根拠をパスに限るのは、内容から推測すると同じページが
 * 日によって別テーマへ移動してしまうため。外した場合は pages.yaml の stream: で明示する。
 */
const GENERIC_DIRS = new Set([
  'docs', 'tmp', 'tasks', 'topics', 'meetings', 'samples', 'src', 'site', 'pages', 'notes',
]);
/**
 * 案件ごとのフォルダを切らず、ファイル名側に案件名が入っている置き場（pages.yaml の path と同じ基準）。
 * インスタンスの instance.json の flatThemeDirs で渡す。
 */
const FLAT_DIRS = new Set(instanceConfig().flatThemeDirs);

export function themeOf(relPath) {
  const parts = relPath.split('/');
  const dir = parts.slice(0, -1).join('/');
  const base = FLAT_DIRS.has(dir)
    ? path.basename(parts.at(-1), path.extname(parts.at(-1)))
    : (parts.at(-2) ?? parts[0]);
  const tokens = base
    .replace(/^(19|20)\d\d[-_]?\d{0,2}[-_]?\d{0,2}[-_]?/, '')
    .split(/[-_]/)
    .filter(Boolean);
  const key = tokens.slice(0, 2).join('-') || base;
  // 末端が汎用語のパス（<repo>/topics/・<repo>/tmp/ 等）は案件名にならないのでリポジトリ名へ落とす
  if (GENERIC_DIRS.has(key) || GENERIC_DIRS.has(tokens[0])) return parts[0];
  return key;
}
