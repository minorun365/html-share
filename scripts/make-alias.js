// Finder エイリアスを作る（Finder を操作しないので自動操作の許可ダイアログが出ない）。
// 使い方: osascript -l JavaScript make-alias.js <指し先の絶対パス> <エイリアスの絶対パス>
// 共有くんのコピーボタンで Spotlight から開かせる入口は、ln -s ではなくこれで作る。
// シンボリックリンクは Spotlight が名前で拾わず、0件になる（kb-html-briefing references/local-file-link.md）。
ObjC.import('Foundation');
function run(argv) {
  if (argv.length !== 2) return '使い方: osascript -l JavaScript make-alias.js <指し先> <エイリアス>';
  const target = $.NSURL.fileURLWithPath(argv[0]);
  const data = target.bookmarkDataWithOptionsIncludingResourceValuesForKeysRelativeToURLError(1 << 10, $(), $(), $());
  if (data.isNil()) return 'NG 指し先が読めません: ' + argv[0];
  const ok = $.NSURL.writeBookmarkDataToURLOptionsError(data, $.NSURL.fileURLWithPath(argv[1]), 1 << 10, $());
  return ok ? 'OK ' + argv[1] : 'NG エイリアスを書けません: ' + argv[1];
}
