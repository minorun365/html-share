// ── ローカルの置き場の「フォルダ名をコピー」ボタン ───────────────────────────
// 本人はフォルダツリーを自力でたどれないので、ページにローカルの置き場を書くときは
// <div class="localpath"> の部品にし、ボタンでフォルダ名をコピー → ⌘Space に貼って Enter で Finder が開く形にする
// （kb-html-briefing の references/local-file-link.md）。build が data-copy のあるページにだけ埋め込む。
// コピーした名前の読み取り（clipboard.readText）は権限ダイアログで止まるので、検証はラベルの変化で見る。
document.querySelectorAll('[data-copy]').forEach(function (b) {
  var orig = b.textContent;
  b.addEventListener('click', function () {
    var p = b.getAttribute('data-copy');
    function done() { b.textContent = 'コピーしました'; setTimeout(function () { b.textContent = orig; }, 1600); }
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = p; ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (e) { /* 何もしない */ }
      document.body.removeChild(ta); done();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(p).then(done, fallback);
    else fallback();
  });
});
