// ── 期限付き共有URLの「いつまで見られるか」の1行 ───────────────────────────
// 共有URL（/s/<i|p>/<期限のunix秒>/<署名>/<ページ>/…）で開いたときだけ、本文の上に1行出す。
// 期限はURLの中にあるので、サーバーへ問い合わせずにここで読む。本人のURL（/<ページ>/）では何も出さない。
// 残り24時間以上は灰色で「M/D（曜）HH:MM まで見られます・あとN日」、24時間を切ったら黄色で
// 「今日／明日 HH:MM で見られなくなります」と書く。
// URLの期限を過ぎているのに開けているのは本人が延ばした共有で、延ばした先の期限はURLから分からないため出さない。
// build が /mobile-status.js の末尾へつないで配る。全ページがこの固定URLを no-store で読むので、配った後のページにも届く。
(function () {
  var m = /^\/s\/[ip]\/([0-9]{10})\//.exec(location.pathname);
  if (!m || !document.body || document.getElementById('share-expiry')) return;
  var expires = parseInt(m[1], 10) * 1000;
  var now = Date.now();
  var left = expires - now;
  if (!(left > 0)) return;

  var end = new Date(expires);
  var wd = '日月火水木金土'.charAt(end.getDay());
  var hm = end.getHours() + ':' + ('0' + end.getMinutes()).slice(-2);
  var md = (end.getMonth() + 1) + '/' + end.getDate() + '（' + wd + '）';
  var soon = left < 86400000;
  var bar = document.createElement('div');
  bar.id = 'share-expiry';
  bar.setAttribute('role', 'note');
  if (soon) {
    var today = new Date(now);
    var sameDay = today.toDateString() === end.toDateString();
    bar.className = 'soon';
    bar.innerHTML = 'この共有URLは <b>' + (sameDay ? '今日 ' + hm : '明日 ' + md + ' ' + hm) + '</b> で見られなくなります';
  } else {
    var days = Math.max(1, Math.round(left / 86400000));
    bar.innerHTML = 'この共有URLは <b>' + md + ' ' + hm + '</b> まで見られます<span class="rest">あと' + days + '日</span>';
  }

  var style = document.createElement('style');
  style.textContent = '#share-expiry{box-sizing:border-box;width:100%;margin:0;'
    + 'font-family:"Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP",system-ui,sans-serif;'
    + 'font-size:13px;line-height:1.6;letter-spacing:.02em;text-align:center;'
    + 'padding:8px max(16px,env(safe-area-inset-right)) 8px max(16px,env(safe-area-inset-left));'
    + 'background:#f2f3f5;color:#3d4350;border-bottom:1px solid #e1e4e8;position:relative;z-index:5}'
    + '#share-expiry b{font-weight:700;color:inherit}'
    + '#share-expiry .rest{color:#6b7280;margin-left:.6em;white-space:nowrap}'
    + '#share-expiry.soon{background:#fdf3dc;color:#6b4a00;border-bottom-color:#efdcaa}'
    + '@media print{#share-expiry{display:none}}';
  document.head.appendChild(style);
  document.body.insertBefore(bar, document.body.firstChild);
})();
