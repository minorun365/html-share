import { spawnSync } from 'node:child_process';

/**
 * チャットの「手元：」に貼るリンクの行を返す。隣の画像を指す HTML は、アプリの手元リンクで開くと画像が切れるので、
 * 載せるたびに画像を埋め込んだ .local.html を作り直し、そのパスを出す（html-local コマンドが無い環境では何も出さない）。
 */
export function localLinkLine(abs) {
  const made = spawnSync('html-local', [abs], { encoding: 'utf8' });
  if (made.error?.code === 'ENOENT') return '';
  if (made.status !== 0) return `⚠️ 手元用の HTML を作れませんでした: ${(made.stderr || '').trim()}`;
  return `手元のリンク（画像入り。チャットにはこのパスを貼る）: ${made.stdout.trim()}`;
}
