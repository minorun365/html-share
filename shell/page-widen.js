// ── PCの広い画面では、本文の幅の上限を広げる ─────────────────────────
// 各ページは本文を .wrap{max-width:940px} で頭打ちにしていて、ウィンドウを横へ伸ばしても
// 左右の余白が増えるだけだった（2026-11-14、本人から「横に伸ばせばある程度広がって
// ほしい」と依頼）。上限を「元の値」と「画面幅−左右の余白（最大 WIDE_CAP）」の大きいほうへ
// 置き換える。画面が狭いうちは元の値が勝つので、見た目は1pxも変わらない。
//
// ⚠️ このファイルは build.mjs が各ページの body 閉じタグの直前へ「中身ごと」埋め込む（injectMobileStatus）。
//    ここに body・script の閉じタグを文字どおり書かない（後段の置換がそこを本物と取り違える）。
//    外部ファイル（defer）に戻さない。defer だと取りに行く通信（no-store）を待つ間に
//    940px のまま描かれ、PCで開くたびに「狭い → パッと広がる」が見えていた（2026-11-15。
//    実測で最初の7〜9フレームが 940px）。埋め込めば本文を読み終えた直後、最初の描画より前に動く。
//    同じ理由で DOMContentLoaded も待たない（DOMContentLoaded は defer の取得を待つ）。
(() => {
  const WIDE_CAP = 1220;   // これ以上は1行が長すぎて読みにくい
  const SIDE_ROOM = 160;   // 広がっている間も残す左右の余白の合計
  // 見出し側は「.hero の直下」で拾う。v1 から移したページは囲みの名前が .hero-inner・.inner だったり、
  // 囲みが無く h1 などが直下に並んでいたりして（既定CSSの互換行が直下へ 940px を付ける）、
  // .hero-in だけを広げると本文だけが広がり、見出しが右へずれて見えた（約160ページ）。
  const widen = () => {
    const targets = document.querySelectorAll(
      '.wrap, .hero > *, body > main, body > article, body > .container, body > .page',
    );
    for (const el of targets) {
      if (el.dataset.mbWide) continue;
      const max = parseFloat(getComputedStyle(el).maxWidth);
      // 上限が無い要素と、狭い囲み（わざと細くしてある）は触らない
      if (!Number.isFinite(max) || max < 800 || max >= WIDE_CAP) continue;
      el.dataset.mbWide = String(max);
      el.style.maxWidth = `max(${max}px, min(${WIDE_CAP}px, calc(100vw - ${SIDE_ROOM}px)))`;
    }
  };
  // ── 図（SVG）の文字を、本文の文字と同じくらいの大きさに揃える ──────────────
  // 図は svg{width:100%} で本文の幅いっぱいに引き伸ばされるので、図の中の文字の大きさは
  // 「図の設計幅（viewBox）と本文幅の比」で決まり、本文の文字サイズと無関係になる。
  // 直近40ページの実測で、本文 15.5px に対して図の文字は 14〜27px とばらついていた
  // （2026-11-14、本人から「図のところだけ文字と図形がやたら大きい」と指摘）。
  // 図の文字の中央値が本文の FIG_RATIO 倍になる幅を図の上限にして、中央へ寄せる。
  // 上限は固定のpx値なので、スマホのように本文幅のほうが狭い画面では何も変わらない。
  const FIG_RATIO = 0.95;     // 図の文字（中央値）÷ 本文の文字
  const FIG_MIN_TEXT = 11;    // 縮めても、図の中のいちばん小さい文字はこれを下回らせない
  const fitFigures = () => {
    const sample = document.querySelector('.wrap p, main p, article p') || document.body;
    const bodyPx = parseFloat(getComputedStyle(sample).fontSize);
    if (!Number.isFinite(bodyPx)) return;
    for (const svg of document.querySelectorAll('svg[viewBox]')) {
      if (svg.dataset.mbFig || svg.hasAttribute('data-marpit-svg') || svg.closest('.hero')) continue;
      // 幅と高さを属性で固定した図は、幅だけ絞ると縦に余白が残るので触らない
      if (svg.hasAttribute('width') && svg.hasAttribute('height')) continue;
      const boxWidth = svg.viewBox.baseVal.width;
      if (!(boxWidth >= 300)) continue;   // アイコンは対象外
      const sizes = [];
      for (const text of svg.querySelectorAll('text')) {
        const size = parseFloat(getComputedStyle(text).fontSize);
        const chars = text.textContent.trim().length;
        if (!Number.isFinite(size) || !chars) continue;
        // 文字数で重みを付ける（1文字の番号ラベルが大勢を決めないように）
        for (let i = 0; i < Math.min(chars, 40); i += 1) sizes.push(size);
      }
      if (sizes.length < 6) continue;
      sizes.sort((a, b) => a - b);
      const median = sizes[Math.floor(sizes.length / 2)];
      const scale = Math.max((bodyPx * FIG_RATIO) / median, FIG_MIN_TEXT / sizes[0]);
      svg.dataset.mbFig = scale.toFixed(3);
      svg.style.maxWidth = `${Math.round(boxWidth * scale)}px`;
      svg.style.marginLeft = 'auto';
      svg.style.marginRight = 'auto';
    }
  };

  // body 閉じタグの直前で動くので、本文の要素はすべて読み終えている
  widen();
  fitFigures();
})();
