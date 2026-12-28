(() => {
  // 一覧の「⋯」で選んだ表示の時間帯（出張中のラスベガス時間など）。同じオリジンの localStorage を読む
  const displayTimeZone = () => {
    try { return localStorage.getItem('mb_display_tz') || 'Asia/Tokyo'; } catch { return 'Asia/Tokyo'; }
  };
  // 一度開いたページをオフラインでも読めるようにする仲介（shell/sw.js）。
  // iframe の中でも登録してよい（origin 単位で1つ。二重に立つことはない）ので、
  // 下の早期 return より前に置く。defer で読まれるので load はまだ来ていない。
  if ('serviceWorker' in navigator) {
    const registerOfflineWorker = () => {
      navigator.serviceWorker.register('/sw.js', { scope: '/' })
        // 開くたびに端末への保存（スター付き＋直近1週間）を頼む。閲覧面を分けたインスタンスでは、一覧の枠の中のページは
        // 上のバー（list.json の取得）を出さないので、こう頼まないと閲覧面の SW の同期が初回の1度しか走らない
        .then(() => navigator.serviceWorker.ready)
        // 頼むのは表示が落ち着いてから。開いた直後に走らせると、読んでいるページの通信を遅くする
        .then((registration) => setTimeout(() => {
          if (document.visibilityState === 'visible') registration.active?.postMessage({ type: 'offline-sync' });
        }, 20 * 1000))
        .catch((error) => console.warn('Service Worker を登録できませんでした', error));
    };
    if (document.readyState === 'complete') registerOfflineWorker();
    else addEventListener('load', registerOfflineWorker);
  }

  const script = document.currentScript;
  const currentSlug = script?.dataset.slug ?? '';
  // 画面幅では絞らない。本体URL（/pages/<slug>/index.html）を直に開いたときは、
  // PCでもホームと「…」が無いとトップへ戻る手段が消え、共有URLも発行できない。
  // 絞るのは iframe の中だけ。PCでトップから開いた場合は index.html が同じ操作を
  // 自前で重ねるので、ここでも出すと操作が2組ぶら下がる。
  if (!currentSlug || window.self !== window.top) return;
  // 共有URL（/s/・/shared/・/public/）で開いた相手には、本人用のホームと「…」を出さない。
  // 期限付きの共有URLは関所が本人用の写しを返すので、このスクリプトも相手の画面で動いてしまう
  if (/^\/(s|shared|public)\//.test(location.pathname)) return;
  // ページが「ここではボタンを出さない」と合図した窓（映すマンの投影画面など、聴衆に見せる画面）では何もしない
  if (document.documentElement.dataset.kyoyukunShell === 'off') return;
  // standalone: corners のアプリ型ページ。スクロールで隠さず、常に角に出しておく
  const pinned = script?.dataset.pin === '1';

  // 一覧の見た目と描画は page-list.js が唯一の実装。ここへ写しを作らないこと
  const L = window.MyBriefsList;
  if (!L) {
    console.error('page-list.js が読み込まれていないため、ページ一覧を表示できません');
    return;
  }

  const host = document.createElement('div');
  host.id = 'mybriefs-mobile-page-shell';
  document.body.append(host);
  // 全画面（スライドの投影や動画）のあいだは、ボタンを画面に重ねない
  document.addEventListener('fullscreenchange', () => { host.hidden = !!document.fullscreenElement; });
  const root = host.attachShadow({ mode: 'open' });

  root.innerHTML = `
    <style>${L.styleText(':host')}</style>
    <style>
      :host {
        --blue-deep: #0e0d6a;
        --blue: #0a4695;
        --blue-soft: #eaf2fb;
        --line: #e5e5ea;
        --panel: #fff;
        --ink: #1a1a1f;
        --sub: #45454d;
        --mut: #6b6b73;
        --gold: #f0b21f;
        --gold-deep: #8a5a00;
        --gold-soft: #fdf3d2;
        --blue-line: #cfe0f2;
        --chip: #f0f3f7;
        --danger: #d92d20;
        --blue-grad: linear-gradient(135deg, #0e0d6a 0%, #0a4695 45%, #0862aa 68%, #01b6ec 100%);
        --glass: rgba(255, 255, 255, .78);
        --glass-border: rgba(255, 255, 255, .62);
        --shadow: 0 2px 8px rgba(26, 26, 31, .10), 0 14px 34px rgba(14, 13, 106, .18);
        color: var(--ink);
        font-family: system-ui, -apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif;
      }
      *, *::before, *::after { box-sizing: border-box; }
      button, input, select { font: inherit; }
      button { -webkit-tap-highlight-color: transparent; }
      .toolbar {
        position: fixed;
        z-index: 2147483004;
        top: calc(.5rem + env(safe-area-inset-top, 0px));
        left: max(.55rem, env(safe-area-inset-left, 0px));
        right: max(.55rem, env(safe-area-inset-right, 0px));
        display: flex;
        justify-content: space-between;
        pointer-events: none;
        transition: transform .24s ease, opacity .18s ease;
      }
      /* PCはホイールを少し戻せば出したいので、消さずに上へ逃がして滑らかに戻す */
      .toolbar.reading {
        transform: translateY(-5rem);
        opacity: 0;
      }
      .toolbar.reading .tool { pointer-events: none; }
      @media (max-width: 46rem) {
        /* スマホは backdrop-filter を載せたまま流すとスクロールが重くなる。描画から外す */
        .toolbar.reading { display: none; }
      }
      .tool {
        width: 2.75rem;
        height: 2.75rem;
        padding: 0;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid var(--glass-border);
        border-radius: 50%;
        background: var(--glass);
        color: var(--sub);
        box-shadow: var(--shadow);
        backdrop-filter: blur(22px) saturate(180%);
        -webkit-backdrop-filter: blur(22px) saturate(180%);
        pointer-events: auto;
      }
      .tool svg { width: 1.15rem; height: 1.15rem; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; }
      .tool.more svg { fill: currentColor; stroke: none; }
      .tool:active { transform: scale(.94); }
      /* iframe 越しのトップ（index.html の #home-btn / #page-more）と同じ角丸にする。
         同じPCで入口によって丸と角丸が入れ替わると継ぎはぎに見える */
      @media (min-width: 46.0625rem) {
        .tool { border-radius: 1rem; }
      }
      @media (hover: hover) {
        .tool, .action, .issue, .share-panel select { cursor: pointer; }
        .tool:hover { background: var(--panel); color: var(--ink); }
        .action:hover { background: rgba(10, 70, 149, .08); }
        .action.delete:hover { background: rgba(217, 45, 32, .08); }
        .action:disabled { cursor: default; }
        .action:disabled:hover { background: transparent; }
      }
      /* display を持つ要素は hidden 属性だけでは隠れないので、明示的に落とす */
      .action-menu[hidden], .share-panel[hidden], .share-toast[hidden], .popover-dismiss[hidden], .update[hidden] { display: none; }
      .update {
        position: fixed; left: 50%; transform: translateX(-50%); pointer-events: auto;
        bottom: calc(env(safe-area-inset-bottom, 0px) + 1.2rem);
        min-height: 2.5rem; padding: .5rem 1.1rem; border: 0; border-radius: 999px;
        background: #0a4695; color: #fff; font: inherit; font-size: .88rem; font-weight: 700; white-space: nowrap;
        box-shadow: 0 .4rem 1.2rem rgba(14, 13, 106, .28); cursor: pointer;
      }
      .popover-dismiss {
        position: fixed; inset: 0; z-index: 2147483002;
        background: transparent;
      }
      .action-menu,
      .share-panel,
      .share-toast {
        position: fixed;
        z-index: 2147483003;
        top: calc(3.65rem + env(safe-area-inset-top, 0px));
        right: max(.55rem, env(safe-area-inset-right, 0px));
        border: 1px solid rgba(28, 35, 51, .10);
        background: rgba(255, 255, 255, .92);
        box-shadow: var(--shadow);
        backdrop-filter: blur(26px) saturate(180%);
        -webkit-backdrop-filter: blur(26px) saturate(180%);
      }
      .action-menu {
        width: min(15rem, calc(100vw - 1.1rem));
        padding: .38rem; border-radius: 1rem;
      }
      .action {
        width: 100%; min-height: 2.75rem; padding: .55rem .7rem;
        display: flex; align-items: center; justify-content: flex-start; gap: .7rem;
        border: 0; border-radius: .72rem; background: transparent; color: var(--ink); text-align: left;
        font: inherit; font-size: .82rem; line-height: 1.35;
      }
      .action + .action { border-top: 1px solid rgba(229, 229, 234, .72); border-radius: 0; }
      .action svg { width: 1.05rem; height: 1.05rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
      .action:active { background: rgba(10, 70, 149, .08); }
      .action.starred { color: var(--gold-deep); }
      .action.starred svg { fill: currentColor; }
      .action:disabled { opacity: .5; }
      .action.delete { color: var(--danger); }
      .share-panel {
        width: min(21rem, calc(100vw - 1.1rem));
        padding: .75rem; display: grid;
        grid-template-columns: minmax(0, 1fr) minmax(0, .8fr); gap: .55rem;
        border-radius: 1rem;
      }
      .share-panel label { display: grid; gap: .25rem; color: var(--mut); font-size: .68rem; }
      /* ⚠️ font-size 16px は必須。上の label の .68rem を継承すると 10.9px になり、
         iOS Safari が入力欄フォーカス時にページごと拡大する（トップの
         #page-share-panel select と対で直すこと） */
      .share-panel select, .issue {
        min-width: 0; min-height: 2.4rem; padding: .4rem .55rem;
        border: 1px solid var(--line); border-radius: .6rem; background: #f6f7f9; color: var(--ink);
        font-size: 16px;
      }
      .issue { grid-column: 1 / -1; border-color: var(--blue); background: var(--blue); color: #fff; font-weight: 600; }
      .issue:disabled { opacity: .72; }
      /* 自動のコピーが断られたときだけ出す。前にコピーしていた別のURLを貼ってしまわないよう、
         「まだコピーされていない」ことを赤で示し、押し直すボタンをその場に置く（ブラウザの prompt() は使わない） */
      .share-fallback { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: .45rem; }
      .share-fallback[hidden] { display: none; }
      .share-fallback-note { grid-column: 1 / -1; margin: 0; color: var(--danger); font-size: .74rem; font-weight: 600; line-height: 1.45; }
      .share-url { min-width: 0; min-height: 2.4rem; padding: .4rem .55rem; border: 1px solid var(--line); border-radius: .6rem; background: #fff; color: var(--ink); font-size: 16px; }
      .share-url[hidden], .copy-again[hidden] { display: none; }
      .copy-again { min-height: 2.4rem; padding: .4rem .8rem; border: 1px solid var(--blue); border-radius: .6rem; background: #fff; color: var(--blue); font-size: 16px; font-weight: 600; cursor: pointer; }
      .share-toast {
        width: min(18rem, calc(100vw - 1.1rem));
        padding: .7rem .85rem;
        color: var(--ink); font-size: .82rem; line-height: 1.4;
        border-radius: 1rem;
      }
      .share-toast strong { display: block; font-weight: 650; }
      .share-toast .toast-meta {
        display: block; margin-top: .15rem;
        color: var(--mut); font-size: .72rem; font-weight: 400;
      }
      @media (prefers-reduced-transparency: reduce) {
        .tool, .action-menu, .share-panel, .share-toast { background: #fff; backdrop-filter: none; -webkit-backdrop-filter: none; }
      }
      @media (prefers-reduced-motion: reduce) {
        .toolbar { transition: none; }
      }
    </style>
    <div class="toolbar" aria-label="共有くんのページ操作">
      <button class="tool nav" type="button" aria-label="トップへ戻る" title="トップへ戻る">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7M6.4 9.6V19h11.2V9.6"/></svg>
      </button>
      <button class="tool more" type="button" aria-label="ページ操作を開く" aria-haspopup="menu" aria-expanded="false" aria-controls="page-menu">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>
      </button>
    </div>
    <div class="popover-dismiss" hidden></div>
    <div class="action-menu" id="page-menu" role="menu" aria-label="ページ操作" hidden>
      <button class="action star-action" type="button" role="menuitem" disabled>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9L12 3Z"/></svg><span>スターを付ける</span>
      </button>
      <button class="action unread-action" type="button" role="menuitem" disabled>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h17v11h-17zM3.5 7.5 12 14l8.5-6.5"/></svg><span>未読に戻す</span>
      </button>
      <button class="action refresh" type="button" role="menuitem">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 6v5h-5M19 11a7 7 0 1 0 .2 5"/></svg><span>更新</span>
      </button>
      <button class="action share" type="button" role="menuitem">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M8 8l4-4 4 4M5 13v6h14v-6"/></svg><span>共有URLを発行</span>
      </button>
      <button class="action delete" type="button" role="menuitem">
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5"/></svg><span>一覧から削除</span>
      </button>
    </div>
    <div class="share-panel" aria-label="共有URLの発行" hidden>
      <label>公開範囲<select class="scope"><option value="i">社内限定</option><option value="p">IP制限なし</option></select></label>
      <label>有効日数<select class="days"><option>1</option><option>3</option><option>7</option><option>14</option><option selected>30</option><option>90</option></select></label>
      <button class="issue" type="button">発行してコピー</button>
      <div class="share-fallback" role="alert" hidden>
        <p class="share-fallback-note"></p>
        <input class="share-url" type="text" readonly aria-label="発行した共有URL">
        <button class="copy-again" type="button">コピー</button>
      </div>
    </div>
    <button class="update" type="button" hidden>新しい版を表示</button>
    <div class="share-toast" role="status" hidden>
      <strong>コピーしました</strong>
      <span class="toast-meta"></span>
    </div>
  `;

  const $ = (selector) => root.querySelector(selector);
  const toolbar = $('.toolbar');
  const nav = $('.nav');
  const more = $('.more');
  const actionMenu = $('.action-menu');
  const sharePanel = $('.share-panel');
  const shareToast = $('.share-toast');
  const popoverDismiss = $('.popover-dismiss');
  const issue = $('.issue');
  const shareFallback = $('.share-fallback');
  const shareUrlField = $('.share-url');
  const copyAgain = $('.copy-again');
  let shareToastTimer = 0;
  // 個人のページ（build.mjs が data-account="me" を付ける）では個人の一覧・表示設定を使う。
  // URL は仕事のページと同じ形。トップ画面（shell/index.html）と対
  // 両方の一覧に出すページ（data-account="both"）は、いま見ている側で決める。
  // 関所の activeAccount と同じく、ログインのたびに auth-handler が書く mb_view を見る
  const viewCookie = (document.cookie.match(/(?:^|;\s*)mb_view=([^;]+)/) || [])[1];
  // 閲覧面を分けたインスタンス（cdk.json の context.contentDomainName）では、ページは管理面（一覧・API・ログイン）と
  // 別のホストで開く。build.mjs が管理面の入口と閲覧面のホストを差し込む。分けていないインスタンスではどちらも空で、
  // ON_CONTENT は常に false（この下の分岐はどれも今までどおりの側を通る）。
  // 閲覧面では、スター・既読の保存と共有URLの署名だけを管理面へ頼む。署名鍵は閲覧面へ渡らない
  const ADMIN_ORIGIN = '__ADMIN_ORIGIN__';
  const ON_CONTENT = !!ADMIN_ORIGIN && location.hostname === '__CONTENT_HOST__';
  const ADMIN_BASE = ON_CONTENT ? ADMIN_ORIGIN : '';
  const IS_ME = script?.dataset.account === 'me' || (script?.dataset.account === 'both' && viewCookie === 'me');
  const LOCAL_PREFIX = IS_ME ? 'me:' : '';
  // 一覧へ戻るときは、このページの持ち主の一覧を見る側へ切り替える（両方ログインのPCでも迷わない）
  const HOME_URL = ADMIN_BASE + (IS_ME ? '/switch/me' : '/switch/work');
  const STAR_KEY = `${LOCAL_PREFIX}mb_starred_pages`;
  const STREAM_STAR_PREFIX = '@stream:';
  const HIDDEN_KEY = `${LOCAL_PREFIX}mb_hidden_pages`;
  const READ_KEY = `${LOCAL_PREFIX}mb_read_marks`;
  // 開かないまま放置したページが延々と黄色く残らないよう、新着表示はこの日数までに限る
  const NEW_WINDOW_DAYS = 30;
  // 相手へ渡す共有URLの先頭。正本は scripts/share-origin.mjs（test-share-origin で一致を検査）
  const SHARE_ORIGIN = '__SHARE_ORIGIN__';
  // 本人が開くホストの一覧（独自ドメイン・別入口・共有URLのホスト）。build.mjs が instance の設定から差し込む。
  // 共有URLのホストは相手へ渡すURL（/s/・/shared/・/public/）と同じなので、パスで本人の画面だけに絞る
  const OWNER_HOSTS = '__OWNER_HOSTS__'.split(',');
  const CAN_SYNC = location.protocol === 'https:' && OWNER_HOSTS.includes(location.hostname)
    && !/^\/(s|shared|public)\//.test(location.pathname);
  let allPages = [];
  let currentPage = null;
  let shareSigningKey = '';
  let starredSources = [];
  // スターは仕事と個人で共通。この一覧に無いページ（もう一方の一覧のページ）のスターは、
  // 消さずに預かって書き戻すときに一緒に送る。保存値を読めていないうちはスターを送らない
  let foreignStarred = [];
  let starsLoaded = false;
  // サーバーと最後に合わせたスター。保存ではここからの差だけが反映される（ほかの画面の付け外しを戻さない）
  let starredBase = [];
  let hiddenSources = new Set();
  let preferencesReady = false;
  // { ページの source: 開いたときの更新日時 }。更新日時ごと持つので、再更新で自動的に未読へ戻る
  let readMarks = {};
  let knowsReadMarks = false;
  function readList(key, max) {
    try {
      const value = JSON.parse(localStorage.getItem(key) ?? '[]');
      return Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, max) : [];
    } catch {
      return [];
    }
  }

  function readMarksFromStorage() {
    try {
      const raw = localStorage.getItem(READ_KEY);
      const saved = raw === null ? null : JSON.parse(raw);
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        readMarks = saved;
        knowsReadMarks = true;
      }
    } catch { /* 壊れた保存値は未記録として扱う */ }
  }

  function saveLocalPreferences() {
    try {
      localStorage.setItem(STAR_KEY, JSON.stringify(starredSources));
      localStorage.removeItem('mb_recent_pages');
      localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hiddenSources]));
      localStorage.setItem(READ_KEY, JSON.stringify(readMarks));
      knowsReadMarks = true;
    } catch { /* noop */ }
  }

  // 既読の記録・マージ・書き戻し判定はすべて page-list.js が正本。ここは呼ぶだけにする
  const seedReadMarks = () => L.seedReadMarks(allPages, readMarks);

  async function sha256(value) {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function preferencesApi(options = {}) {
    const body = options.body;
    const headers = { ...(options.headers ?? {}) };
    if (body) {
      headers['content-type'] = 'application/json';
      headers['x-amz-content-sha256'] = await sha256(body);
    }
    const response = await fetch(ADMIN_BASE + (IS_ME ? '/api/preferences?account=me' : '/api/preferences'), {
      cache: 'no-store', ...(ON_CONTENT ? { credentials: 'include' } : {}), ...options, headers,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload.error ?? '表示設定の保存に失敗しました');
    return payload;
  }

  // 読み込み直後の書き戻しと、メニュー操作の保存がぶつかると、
  // どちらが後に届くか分からず古い状態で上書きされる。直列に流して順序を保つ
  let pendingSync = Promise.resolve();

  function persistPreferences() {
    saveLocalPreferences();
    if (!CAN_SYNC) return Promise.resolve();
    pendingSync = pendingSync.catch(() => {}).then(() => {
      // PUT は項目まるごとの上書きなので、既読も必ず一緒に送る。
      // 省くと保存済みの既読が消え、全ページが新着へ戻ってしまう。
      // 本文は送る直前に組み立て、待っている間の変更を取りこぼさない
      const sent = starsLoaded ? [...new Set([...starredSources, ...foreignStarred])] : undefined;
      const body = JSON.stringify({
        starredSources: sent,
        base: sent && { starredSources: starredBase },
        recentSources: [],
        hiddenSources: [...hiddenSources],
        readMarks,
      });
      return preferencesApi({ method: 'PUT', body }).then((saved) => {
        if (sent) starredBase = sent;
        return saved;
      });
    });
    return pendingSync;
  }

  function setToolbarHidden(hidden) {
    if (pinned) hidden = false;
    if (!actionMenu.hidden || !sharePanel.hidden || !shareToast.hidden) hidden = false;
    toolbar.classList.toggle('reading', hidden);
  }

  function closePopovers() {
    actionMenu.hidden = true;
    sharePanel.hidden = true;
    shareToast.hidden = true;
    popoverDismiss.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    clearTimeout(shareToastTimer);
  }

  function syncMenu() {
    const button = $('.star-action');
    const on = Boolean(currentPage && starredSources.includes(currentPage.source));
    button.disabled = !currentPage || !preferencesReady;
    button.classList.toggle('starred', on);
    button.querySelector('span').textContent = on ? 'スターを外す' : 'スターを付ける';
    // 既読の記録を読み終える前に押されると、未読の印が読み込み結果で流される
    $('.unread-action').disabled = !currentPage || !preferencesReady;
  }

  async function signShare(payload) {
    if (ADMIN_ORIGIN) {
      // 閲覧面には署名鍵が無い。管理面が本人確認のうえで署名だけ返す（functions/view-bridge.js の /sign）
      const [mode, expiresAt, slug] = payload.split(':');
      const response = await fetch(`${ADMIN_ORIGIN}/sign?m=${mode}&e=${expiresAt}&s=${encodeURIComponent(slug)}`, {
        cache: 'no-store', credentials: 'include',
      });
      const signed = await response.json().catch(() => ({}));
      if (!response.ok || !signed.signature) throw new Error('共有URLを発行できませんでした。一覧からログインし直してください');
      return signed.signature;
    }
    if (!shareSigningKey) throw new Error('共有URLの署名鍵を取得できませんでした');
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(shareSigningKey),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    const bytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload));
    return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }


  // 同じタブの一覧から開いて、ほかへ移っていなければ、履歴で戻る（見ていた一覧の同じ位置へすぐ着く）。
  // それ以外は一覧を開き直す。一覧は、出る前の状態を自分で覚えている（shell/index.html の initialState）
  const fromList = /^kv-list:(\d+)$/.exec(window.name);
  window.name = fromList ? '' : window.name;
  let homeTimer = 0;
  function goHome() {
    if (fromList && history.length === Number(fromList[1]) + 1) {
      history.back();
      homeTimer = setTimeout(() => { location.href = HOME_URL; }, 900);
      return;
    }
    location.href = HOME_URL;
  }
  addEventListener('pagehide', () => clearTimeout(homeTimer));
  nav.addEventListener('click', goHome);

  more.addEventListener('click', () => {
    const willOpen = actionMenu.hidden && sharePanel.hidden;
    closePopovers();
    if (!willOpen) return;
    syncMenu();
    actionMenu.hidden = false;
    popoverDismiss.hidden = false;
    more.setAttribute('aria-expanded', 'true');
    setToolbarHidden(false);
  });
  $('.star-action').addEventListener('click', async () => {
    if (!currentPage) return;
    const previousStarred = [...starredSources];
    const on = starredSources.includes(currentPage.source);
    starredSources = on
      ? starredSources.filter((sourceValue) => sourceValue !== currentPage.source)
      : [...starredSources, currentPage.source];
    syncMenu();
    closePopovers();
    try {
      await persistPreferences();
    } catch (error) {
      starredSources = previousStarred;
      saveLocalPreferences();
      syncMenu();
      alert(error.message);
    }
  });
  $('.unread-action').addEventListener('click', async () => {
    if (!currentPage) return;
    closePopovers();
    const previousMark = readMarks[currentPage.source];
    if (!L.markUnread(currentPage, readMarks)) return;
    try {
      await persistPreferences();
      // ここに留まると、読み込み直した拍子にまた既読へ倒れる。
      // 一覧へ戻して、黄色い「新着」に戻ったことをその場で見せる
      goHome();
    } catch (error) {
      if (previousMark === undefined) delete readMarks[currentPage.source];
      else readMarks[currentPage.source] = previousMark;
      saveLocalPreferences();
      alert(error.message);
    }
  });
  $('.refresh').addEventListener('click', () => location.reload());
  $('.share').addEventListener('click', () => {
    actionMenu.hidden = true;
    sharePanel.hidden = false;
    shareFallback.hidden = true;
    shareToast.hidden = true;
    popoverDismiss.hidden = false;
    more.setAttribute('aria-expanded', 'true');
  });
  $('.delete').addEventListener('click', async () => {
    if (!currentPage) return;
    closePopovers();
    if (!confirm(`「${currentPage.title}」を共有くんの一覧から削除します。\n\n原本と発行済みURLは残り、左の「削除済み」から戻せます。`)) return;
    const previousHidden = new Set(hiddenSources);
    const previousStarred = [...starredSources];
    hiddenSources.add(currentPage.source);
    starredSources = starredSources.filter((sourceValue) => sourceValue !== currentPage.source);
    try {
      await persistPreferences();
      goHome();
    } catch (error) {
      hiddenSources = previousHidden;
      starredSources = previousStarred;
      saveLocalPreferences();
      alert(error.message);
    }
  });

  // 発行してコピーの流れ。署名は管理面への fetch（閲覧面）か crypto.subtle（管理面）で待ちが入る。
  // 待ったあとで writeText を呼ぶと、ボタンを押した操作の扱い（transient activation）が切れていて、
  // ブラウザが黙って断ることがある。断られると、前にコピーしていた別のURLがクリップボードに残ったままになる
  // その状態で貼ると、相手へ別のURLを送ってしまう。
  // そこで、押した直後に ClipboardItem へ URL の Promise を渡して書き込みを予約する（Safari・Chrome とも、
  // 中身が後から決まっても操作の扱いを保つ）。それも断られたら writeText → execCommand の順に試す。
  // 枠には allow="clipboard-write" を付けてある（2026-11-30、閲覧面を分けたあと「自分でコピーして」の窓が毎回出ていた）
  async function copyText(textPromise) {
    if (navigator.clipboard?.write && window.ClipboardItem) {
      try {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': Promise.resolve(textPromise).then((text) => new Blob([text], { type: 'text/plain' })),
        })]);
        return true;
      } catch (error) {
        console.warn('ClipboardItem でのコピーが断られました', error);
      }
    }
    const text = await textPromise;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch (error) {
      console.warn('writeText でのコピーが断られました', error);
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(area);
    area.select();
    const ok = (() => { try { return document.execCommand('copy'); } catch { return false; } })();
    area.remove();
    return ok;
  }

  function showCopied(expiresAt) {
    const expires = new Date(expiresAt * 1000).toLocaleString('ja-JP', {
      timeZone: displayTimeZone(), month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
    });
    sharePanel.hidden = true;
    shareFallback.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    shareToast.querySelector('.toast-meta').textContent = `${expires}まで有効`;
    shareToast.hidden = false;
    popoverDismiss.hidden = false;
    clearTimeout(shareToastTimer);
    shareToastTimer = setTimeout(closePopovers, 2500);
  }

  // コピーできなかったことをパネルの中で伝える。成功と見分けがつくよう赤字にし、トーストは出さない
  function showCopyFailure(message, url = '') {
    shareFallback.querySelector('.share-fallback-note').textContent = message;
    shareUrlField.value = url;
    shareUrlField.hidden = !url;
    copyAgain.hidden = !url;
    shareFallback.hidden = false;
    sharePanel.hidden = false;
    popoverDismiss.hidden = false;
  }

  let pendingExpiresAt = 0;
  copyAgain.addEventListener('click', async () => {
    const url = shareUrlField.value;
    if (!url) return;
    // ここは押した直後なので、ふつうはそのまま書き込める
    if (await copyText(url)) {
      showCopied(pendingExpiresAt);
      return;
    }
    shareUrlField.focus();
    shareUrlField.select();
    showCopyFailure('まだコピーされていません。URLを選んだ状態にしたので、⌘C（スマホは長押し）でコピーしてください', url);
  });

  issue.addEventListener('click', async () => {
    if (!currentPage) return;
    const mode = $('.scope').value;
    // 上限は90日。関所（functions/auth.js）も90日を超える期限を拒否する
    const days = Math.min(Number($('.days').value), 90);
    if (
      mode === 'p' &&
      !confirm(`「${currentPage.title}」をIP制限なしで${days}日間共有します。よろしいですか？`)
    ) return;
    const slug = currentPage.slug;
    const expiresAt = Math.floor(Date.now() / 1000) + days * 24 * 60 * 60;
    // await より前に署名を始め、同じ Promise をコピーへ渡す（上の copyText の説明）
    const urlPromise = signShare(`${mode}:${expiresAt}:${slug}`)
      .then((signature) => `${SHARE_ORIGIN}/s/${mode}/${expiresAt}/${signature}/${slug}/index.html`);
    urlPromise.catch(() => {});
    issue.disabled = true;
    issue.textContent = '発行中…';
    shareFallback.hidden = true;
    pendingExpiresAt = expiresAt;
    try {
      const copied = await copyText(urlPromise);
      const url = await urlPromise;
      if (copied) showCopied(expiresAt);
      else showCopyFailure('発行しましたが、まだコピーされていません。下の「コピー」を押してください', url);
    } catch (error) {
      console.error(error);
      const url = await urlPromise.catch(() => '');
      if (url) showCopyFailure('発行しましたが、まだコピーされていません。下の「コピー」を押してください', url);
      else showCopyFailure(error?.message || '共有URLを発行できませんでした');
    } finally {
      issue.disabled = false;
      issue.textContent = '発行してコピー';
    }
  });

  popoverDismiss.addEventListener('pointerdown', closePopovers);
  document.addEventListener('pointerdown', (event) => {
    if (event.composedPath().includes(host)) return;
    closePopovers();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (actionMenu.hidden && sharePanel.hidden && shareToast.hidden) return;
    event.preventDefault();
    closePopovers();
  });
  // スマホは画面が短く、指1本で上端まで戻せるので、下へ読む間は隠したままでよい。
  // PCはページが長いので、上へ少し戻した時点で出す。判定の向きと閾値は
  // index.html の watchFrameScroll と同じにしてある（入口で挙動を変えない）。
  const narrow = matchMedia('(max-width: 46rem)');
  let lastScrollY = scrollY;
  addEventListener('scroll', () => {
    const nextY = scrollY;
    if (narrow.matches) setToolbarHidden(nextY > 24);
    else if (nextY <= 24 || nextY < lastScrollY - 6) setToolbarHidden(false);
    else if (nextY > lastScrollY + 6) setToolbarHidden(true);
    lastScrollY = nextY;
  }, { passive: true });

  starredSources = readList(STAR_KEY, 200);
  hiddenSources = new Set(readList(HIDDEN_KEY, 500));
  readMarksFromStorage();
  const hadLocalReadMarks = knowsReadMarks;

  // ── 新しい版の案内 ──
  // 前面に戻ったとき、このページが載せ直されていたら上端に出す。読んでいる途中で勝手に替えない
  const LIST_URL = `/list.json?account=${IS_ME ? 'me' : 'work'}`;
  const tagOf = (response) => (response.headers.get('etag') ?? '').replace(/^W\//, '');
  const update = $('.update');
  let listTag = '';
  let checkedAt = Date.now();
  async function checkForUpdate() {
    if (document.visibilityState !== 'visible' || !currentPage || !listTag || Date.now() - checkedAt < 15000) return;
    checkedAt = Date.now();
    try {
      const head = await fetch(LIST_URL, { method: 'HEAD', cache: 'no-store', redirect: 'manual' });
      if (!head.ok || tagOf(head) === listTag) return;
      const response = await fetch(LIST_URL, { cache: 'no-cache' });
      if (!response.ok) return;
      listTag = tagOf(response);
      const latest = ((await response.json()).pages ?? []).find((page) => page.slug === currentSlug);
      if (latest && latest.date !== currentPage.date) update.hidden = false;
    } catch { /* 電波が無い。次に前面へ出たときにまた確かめる */ }
  }
  update.addEventListener('click', () => location.reload());
  addEventListener('visibilitychange', checkForUpdate);
  setInterval(checkForUpdate, 16000); // 開いたまま見ている間も案内を出す（中の15秒の間引きより少し長くする）
  addEventListener('focus', checkForUpdate);
  addEventListener('pageshow', (event) => { if (event.persisted) checkForUpdate(); });

  Promise.all([
    fetch(LIST_URL, { cache: 'no-cache' }).then((response) => { listTag = tagOf(response); return response.json(); }),
    ADMIN_ORIGIN ? {} : fetch('/share-config.json', { cache: 'no-store' }).then((response) => response.json()),
  ]).then(async ([manifest, shareConfig]) => {
    allPages = manifest.pages ?? [];
    const validSources = new Set(allPages.map((page) => page.source));
    const validStreams = new Set(allPages.map((page) => page.stream ?? L.pageRepository(page)));
    const isValidStarValue = (value) => validSources.has(value) || (
      value.startsWith(STREAM_STAR_PREFIX)
      && validStreams.has(value.slice(STREAM_STAR_PREFIX.length))
    );
    starredSources = starredSources.filter(isValidStarValue);
    hiddenSources = new Set([...hiddenSources].filter((sourceValue) => validSources.has(sourceValue)));
    currentPage = allPages.find((page) => page.slug === currentSlug) ?? null;
    shareSigningKey = shareConfig.shareSigningKey ?? '';
    syncMenu();

    const pruneReadMarks = () => {
      readMarks = Object.fromEntries(
        Object.entries(readMarks).filter(([sourceValue]) => validSources.has(sourceValue)),
      );
    };
    const hasUnsyncedReadMarks = (remoteMarks) => L.hasUnsyncedReadMarks(readMarks, remoteMarks);
    let needsPush = false;
    pruneReadMarks();

    if (CAN_SYNC) {
      try {
        const saved = await preferencesApi();
        if (saved.exists) {
          starredSources = (saved.starredSources ?? []).filter(isValidStarValue);
          foreignStarred = (saved.starredSources ?? []).filter((value) => !isValidStarValue(value));
          hiddenSources = new Set((saved.hiddenSources ?? []).filter((value) => validSources.has(value)));
          needsPush = hasUnsyncedReadMarks(saved.readMarks);
          readMarks = L.mergeReadMarks(readMarks, saved.readMarks ?? {});
          pruneReadMarks();
          // どちらにも既読の記録が無ければ、この機能を使い始めた回。全ページを既読から始める
          if (!hadLocalReadMarks && saved.readMarks === null) {
            seedReadMarks();
            needsPush = true;
          }
        } else {
          if (!hadLocalReadMarks) seedReadMarks();
          needsPush = true;
        }
        // 個人の一覧でも、スターは仕事の項目から返る（exists は個人の項目の有無）
        if (!saved.exists) {
          starredSources = (saved.starredSources ?? []).filter(isValidStarValue);
          foreignStarred = (saved.starredSources ?? []).filter((value) => !isValidStarValue(value));
        }
        starredBase = saved.starredSources ?? [];
        starsLoaded = true;
      } catch (error) {
        console.warn(error);
      }
    } else if (!hadLocalReadMarks) {
      seedReadMarks();
    }

    preferencesReady = true;
    syncMenu();
    // いま開いている当のページは読んだ状態にする。トップを経由せず
    // 共有URLやホーム画面から直接来たときも、これで新着が外れる
    if (L.markRead(currentPage, readMarks)) needsPush = true;
    saveLocalPreferences();
    if (needsPush) persistPreferences().catch((error) => console.warn(error));
  }).catch((error) => {
    console.error(error);
  });
})();
