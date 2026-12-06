#!/usr/bin/env bash
# site/ をビルドして S3 へ配る。
#
# 送信のタイミングは回線の状態で決める。
#   通常回線                    … ビルドに続けてその場で送信する。publish が戻った時点で見える
#   帯域節約モード（lowband 中）… 「配送待ち」に積むだけ。送信は常駐デーモン（1分ごと）が拾う
#
# 後者が要る理由: テザリングのような細い回線では s3 sync が数分〜数十分かかる。送信完了まで
# 待つ設計だと、複数セッションがロック待ちで直列に積み上がって作業が止まる
# （2026-08-19、新幹線で6セッションが40分停止）。
# 逆に通常回線では差分同期が数秒で終わるので、待たずに戻るほうが害になる。「publish できました」と
# 報告した時点ではまだ配送前で、本人が開くと古いまま——という取り違えが起きる（2026-08-23）。
#
# 明示的に上書きしたいとき: PUBLISH_NOW=1 で常に即時送信、PUBLISH_DEFER=1 で常に配送待ち。
set -euo pipefail

# コード（このスクリプトのあるエンジン）とインスタンス（台帳・site/・状態ファイル）は別の場所にある。
# インスタンスは MY_BRIEFS_HOME（未設定なら呼び出し時の cwd）。インスタンスの値は instance.json から読む。
ENGINE_DIR="${MY_BRIEFS_ENGINE:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "${MY_BRIEFS_HOME:-$PWD}"
export MY_BRIEFS_HOME="$PWD" MY_BRIEFS_ENGINE="$ENGINE_DIR"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
eval "$(node "$ENGINE_DIR/scripts/instance.mjs" --shell)"

# 帯域節約モードの判定。フラグファイルの読み方は dotfiles/bin/lowband の is_active と同じ
# （期限切れのフラグは無効扱い。掃除は lowband コマンド側に任せる）。
# lowband 本体を呼ばずファイルを直接見るのは、launchd や CI から PATH 無しで起動されても
# 判定を狂わせないため。
lowband_active() {
  local flag="${HOME}/.claude/state/lowband"
  [ -f "$flag" ] || return 1
  local expires
  expires=$(sed -n 's/^EXPIRES_AT=//p' "$flag" | head -1)
  case "$expires" in ''|*[!0-9]*) expires=0 ;; esac
  if [ "$expires" -gt 0 ] && [ "$(date +%s)" -ge "$expires" ]; then
    return 1   # 期限切れ＝通常回線に戻っている
  fi
  return 0
}

# 索引が正本のインスタンス（instance.json の pageIndex が live）には台帳が無い。ページは1ページずつ載せる
# （npm run page:put -- <HTML>）ので、ここでは画面の部品だけを送り、手元の一覧を索引から作り直して終わる。
if [ "${INSTANCE_PAGE_INDEX:-}" = "live" ]; then
  echo "ℹ️  このインスタンスは索引が正本です。直したページと台帳に足されたページを1ページずつ載せ、画面の部品を送ります"
  # 同時に打った publish どうしで同じページを2回載せないよう、いつもの publish と同じロックを取る
  # ロックはインスタンスごと（個人用と仕事用の publish が互いを待たない）。止まった publish が残したロックは、
  # 中の pid のプロセスがもう無ければ外す
  live_lock="${MY_BRIEFS_LOCK_DIR:-/tmp/my-briefs-publish-$(printf '%s' "$PWD" | shasum | cut -c1-8).lock}"
  got_lock=0
  for _ in $(seq 1 "${PUBLISH_LOCK_WAIT:-120}"); do
    if mkdir "$live_lock" 2>/dev/null; then got_lock=1; break; fi
    holder=$(cat "$live_lock/pid" 2>/dev/null || true)
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then rm -rf "$live_lock"; continue; fi
    sleep 1
  done
  [ "$got_lock" = 1 ] || { echo "❌ 別の publish が終わりません（$live_lock）" >&2; exit 1; }
  printf '%s\n' "$$" > "$live_lock/pid"
  trap 'rm -rf "$live_lock" 2>/dev/null || true' EXIT
  # 載せ直しと、手元の一覧の作り直しを1回の索引の読み出しで行う（index-sync --pull を別に打たない）
  node "$ENGINE_DIR/scripts/live-publish.mjs"
  # 期限を過ぎた共有の片付けと保管庫への移動を1日1回（台帳のころは build が publish のたびにやっていた）。
  # 材料（.retention-state.json）は6時間より古ければ取り直す。失敗しても止めない：材料が古いと1件も移さない
  if ! lowband_active; then
    retention_day=$(TZ=Asia/Tokyo date +%F)
    if [ "$(cat .index-retention-day 2>/dev/null)" != "$retention_day" ]; then
      state_age=999999
      [ -f .retention-state.json ] && state_age=$(( $(date +%s) - $(stat -f %m .retention-state.json) ))
      if [ "$state_age" -gt 21600 ]; then
        node "$ENGINE_DIR/scripts/retention-state.mjs" || echo "⚠️  保持期限の材料を取り直せませんでした（前回の材料で判定します）" >&2
      fi
      if node "$ENGINE_DIR/scripts/index-retention.mjs"; then echo "$retention_day" > .index-retention-day
      else echo "⚠️  保管庫への移動に失敗しました（次の publish でやり直します）" >&2; fi
    fi
  fi
  # 画面の部品は、前回送った物と中身が同じなら送らない（shell-put.mjs が .shell-put-stamp で判定）
  node "$ENGINE_DIR/scripts/shell-put.mjs" --if-changed
  exit 0
fi

# pages.yaml が空や途中までのまま publish すると、s3 sync --delete で共有くんのページが丸ごと消える
# （2026-10-25、書き込みスクリプトの誤りで0バイトになった pages.yaml のまま publish し、約6分間全ページが消えた）。
# 前回公開したページ数（site/manifest.json）から2割以上減っていたら止める。意図して大量に外すときは PUBLISH_ALLOW_SHRINK=1。
# --- shrink-guard ---
if [ "${PUBLISH_ALLOW_SHRINK:-0}" != 1 ] && [ -f site/manifest.json ]; then
  now_entries=$(grep -c '^[[:space:]]*- path:' pages.yaml || true)
  prev_pages=$(grep -o '"slug"' site/manifest.json | wc -l | tr -d ' ')
  if [ "$prev_pages" -gt 50 ] && [ "$now_entries" -lt $((prev_pages * 8 / 10)) ]; then
    echo "❌ pages.yaml の登録が ${now_entries} 件しかありません（前回の公開は ${prev_pages} ページ）。" >&2
    echo "   pages.yaml が壊れていないか git diff で確かめてください。意図した削除なら PUBLISH_ALLOW_SHRINK=1 で再実行。" >&2
    exit 1
  fi
fi
# --- /shrink-guard ---

# 仕事の中身らしいページが個人用へ載りかけていたら警告する（instance.json の workSignals があるインスタンスだけ。止めない）
node "$ENGINE_DIR/scripts/check-work-signals.mjs" || true

# ロックはインスタンスごと（publish.sh の live の枝と同じ名前。個人用と仕事用が互いを待たない）
LOCK_DIR="${MY_BRIEFS_LOCK_DIR:-/tmp/my-briefs-publish-$(printf '%s' "$PWD" | shasum | cut -c1-8).lock}"
PENDING_FILE="$PWD/.publish-pending"
SYNC_LABEL="${INSTANCE_SYNC_LABEL:-}"
MAX_WAIT="${PUBLISH_LOCK_WAIT:-120}"


# 保持期限の材料（最終閲覧日・スター・押しピン）を6時間に1回だけ取り直す。
# 失敗しても止めない：材料が古いと build は保管庫へ1件も移さないので、使っているページは消えない。
# 細い回線ではログの同期を避けたいので lowband 中は見送る。
if ! lowband_active; then
  state_age=999999
  if [ -f .retention-state.json ]; then
    state_age=$(( $(date +%s) - $(stat -f %m .retention-state.json) ))
  fi
  if [ "$state_age" -gt 21600 ]; then
    node "$ENGINE_DIR/scripts/retention-state.mjs" || echo "⚠️  保持期限の材料を取り直せませんでした（前回の材料で判定します）" >&2
  fi
fi

# 並行セッション対策。build は site/ を書き換えるので、他セッションの build と
# 重なると生成物が混ざる。待つのはビルド区間だけなので数秒で済む。
waited=0
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  owner=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
    echo "🧹 終了済みセッション (pid ${owner}) のロックを引き取ります" >&2
    rm -rf "$LOCK_DIR"
    continue
  fi
  [ "$waited" -eq 0 ] && echo "⏳ 別セッションがビルド中です。順番待ちします…" >&2
  sleep 1
  waited=$((waited + 1))
  if [ "$waited" -ge "$MAX_WAIT" ]; then
    echo "❌ ${MAX_WAIT}秒待ってもロックが空きませんでした: ${LOCK_DIR}" >&2
    exit 1
  fi
done
printf '%s\n' "$$" > "$LOCK_DIR/pid"
trap 'rm -rf "$LOCK_DIR"' EXIT

release_lock() {
  rm -rf "$LOCK_DIR"
  trap - EXIT
}

node "$ENGINE_DIR/scripts/build.mjs"

# 共有 URL の署名鍵が、配信中の CloudFront Function とズレていないか。
# ズレたまま送ると S3 の share-config.json が塗り替わり、画面から発行した共有 URL が
# すべて 403 になる（2026-08-27、worktree が独自の鍵を作って発生）。
node "$ENGINE_DIR/scripts/check-share-key.mjs"

# ビルドが通ったときだけ配送待ちに積む（壊れた site/ を送らせない）
date +%s > "$PENDING_FILE"

# ⚠️ ここでロックを離さない。送信も site/ を読む区間なので、ロックの外へ出すと
# 「こちらが送信中に、別セッションの build が site/ を作り直す」状態が起きる。
# s3 sync は --delete 付きなので、書きかけの site/（ページがまだ生成されていない）を
# 正として S3 側のページを消してしまう。2026-08-27 に実際に98ページが消え、
# 発行したばかりのページが AccessDenied になった。
# ロックを離すのは「送信をデーモンへ委ねると決めたとき」と「送信が終わったとき」の2か所だけ。

# 送信の前に SSO を点検する。切れたまま積むと、配送デーモンが静かに失敗し続け、
# URL だけが先に発行された状態になる（ビルドは成功しているので show-url は URL を出す）。
# 本人が開いて 403 で気づくまで誰も分からないため、ここで自動復旧まで済ませる。
# 期限内なら回線を使わず即座に返るので、毎回呼んでも実質ゼロコスト。
# 2026-08-21、顧客向けの議事メモがこの経路で「URL は出たが実体は未配送」になった。
SSO_CHECK=0
node "$ENGINE_DIR/scripts/publish-state.mjs" --ensure-sso || SSO_CHECK=$?
if [ "$SSO_CHECK" -eq 2 ]; then
  echo "🔑 AWS SSO が切れています。配送の前に再ログインします" >&2
  if command -v aws-sso-guard >/dev/null 2>&1; then
    aws-sso-guard "${MY_BRIEFS_PROFILE:-$INSTANCE_PROFILE}" || true
  elif [ -n "${INSTANCE_SSO_SESSION:-}" ]; then
    aws sso login --sso-session "$INSTANCE_SSO_SESSION" || true
  else
    aws sso login --profile "${MY_BRIEFS_PROFILE:-$INSTANCE_PROFILE}" || true
  fi
fi

DAEMON_ALIVE=0
[ -n "$SYNC_LABEL" ] && launchctl list "$SYNC_LABEL" >/dev/null 2>&1 && DAEMON_ALIVE=1

# 配送を後回しにするか決める。上の行ほど弱く、下の行が勝つ。
DEFER=0
REASON=""
if lowband_active; then
  DEFER=1
  REASON="帯域節約モード中のため"
fi
if [ "${PUBLISH_DEFER:-}" = "1" ]; then
  DEFER=1
  REASON="PUBLISH_DEFER=1 のため"
fi
if [ "${PUBLISH_NOW:-}" = "1" ]; then
  DEFER=0
fi
if [ "$DAEMON_ALIVE" -eq 0 ] && [ "$DEFER" -eq 1 ]; then
  # 積んでも拾う人がいない。積みっぱなしで気づけないほうが困るので送ってしまう
  echo "ℹ️  配送デーモンが登録されていないため、${REASON}の後回しをやめてその場で送信します（登録は README 参照）"
  DEFER=0
fi

SYNC_FAILED=0
if [ "$DEFER" -eq 1 ]; then
  # 自分では送らないので、ここでロックを離す。持ったまま終わると配送デーモンが
  # 「ビルド中」とみなしてスキップし、1周期ぶん無駄に遅れる。
  release_lock
  echo "📮 ${REASON}配送待ちに積みました。送信は常駐デーモンが1分以内に始めます"
else
  # ロックは保持したまま送る。MY_BRIEFS_LOCK_HELD=1 で「呼び出し元が持っている」と伝え、
  # 配送側に取り直させない（取り直そうとすると自分のロックに弾かれてスキップする）。
  # 送信が失敗しても打ち切らない。この下の publish-state が「未送信」を表示する役目を持つので、
  # そこまで到達させる（配送待ちは残るため、回線が戻れば次の周期で送られる）。
  MY_BRIEFS_LOCK_HELD=1 bash "$ENGINE_DIR/scripts/publish-sync.sh" || SYNC_FAILED=1
  release_lock
fi

# 索引を並べて動かしているインスタンス（instance.json の pageIndex が shadow）は、台帳から作った項目を索引へ写す。
# 失敗しても publish は止めない（索引はまだ正本ではない）
if [ "${INSTANCE_PAGE_INDEX:-}" = "shadow" ] && [ "$SYNC_FAILED" -eq 0 ] && [ "$DEFER" -eq 0 ]; then
  node "$ENGINE_DIR/scripts/index-sync.mjs" --import || echo "⚠️  索引へ写せませんでした（配送は済んでいます）" >&2
fi

# 配送状態は URL 一覧の「後」に出す。show-url は300件以上を吐くので、
# 前に置くと「未送信です」の警告が画面外へ流れて誰も読まない（2026-08-21 に実際に見落とした）。
node "$ENGINE_DIR/scripts/show-url.mjs"
node "$ENGINE_DIR/scripts/publish-state.mjs"
# エンジンのインフラの変更が、この共有くん・同じエンジンの別の共有くんにまだデプロイされていなければ知らせる
node "$ENGINE_DIR/scripts/sibling-check.mjs" || true

# 直近1時間に更新したページの体裁の警告（build.mjs が書く）。止めずに最後に見せるだけ
if [ -s .style-warnings.txt ]; then
  echo
  cat .style-warnings.txt
fi

exit "$SYNC_FAILED"
