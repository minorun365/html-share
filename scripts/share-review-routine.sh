#!/bin/bash
# 共有URLの棚卸し（週次）。launchd が土曜21:30と、ネットワーク設定の変化のたびに起動する。モデルは使わない。
#   材料の取り直し（retention-state）→ 棚卸しページの生成（share-review）→ publish
# 結果の出口は共有くんの固定1ページ（インスタンスの docs/share-review-latest.html）。
# routine-run（失敗を通知するラッパー）があればそれ経由で動かす。
#
# インスタンスは MY_BRIEFS_HOME（未設定なら cwd）。ログ・実行済みの印・表示名は instance.json の shareReview。
set -uo pipefail
# 帯域節約モード（lowband）中は回線を食わないよう何もせず終える
if "$HOME/.local/bin/lowband" active 2>/dev/null; then echo "[$(date '+%F %T')] 帯域節約モード中のため実行しません"; exit 0; fi
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
ENGINE_DIR="${MY_BRIEFS_ENGINE:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "${MY_BRIEFS_HOME:-$PWD}"
export MY_BRIEFS_HOME="$PWD" MY_BRIEFS_ENGINE="$ENGINE_DIR"
eval "$(node "$ENGINE_DIR/scripts/instance.mjs" --shell)"
expand_home() { case "$1" in "~/"*) printf '%s\n' "$HOME/${1#\~/}" ;; *) printf '%s\n' "$1" ;; esac; }
LOG="$(expand_home "${INSTANCE_SHARE_REVIEW_LOG:-$HOME/Library/Logs/my-briefs-share-review.log}")"
STAMP="$(expand_home "${INSTANCE_SHARE_REVIEW_STAMP:-$HOME/.cache/my-briefs/share-review.last}")"
NAME="${INSTANCE_SHARE_REVIEW_NAME:-共有URLの棚卸し}"
REGION="${MY_BRIEFS_REGION:-$INSTANCE_REGION}"
ts() { date '+%Y-%m-%d %H:%M:%S'; }

# 土曜（6）と日曜（7）だけ動く。蓋を閉じたまま土曜21:30を過ぎても、日曜に開けば追いつく。
dow=$(date +%u)
[ "$dow" -ge 6 ] || exit 0
# 今週すでに出していれば何もしない（WatchPaths で何度も起こされる）
if [ -f "$STAMP" ] && [ $(( $(date +%s) - $(stat -f %m "$STAMP") )) -lt 432000 ]; then exit 0; fi
# 土曜は21:30より前なら待つ
if [ "$dow" -eq 6 ] && [ "$(date +%H%M)" -lt 2130 ]; then exit 0; fi

# ネットが繋がるまで最大60秒待つ。繋がらなければ次の起動に任せる
PROBE="https://s3.${REGION}.amazonaws.com"
for _ in $(seq 1 12); do
  curl -s -o /dev/null -m 4 "$PROBE" && break
  sleep 5
done
curl -s -o /dev/null -m 4 "$PROBE" || { echo "[$(ts)] ネット未接続のため見送り" >> "$LOG"; exit 0; }

run() {
  echo "[$(ts)] ${NAME}を開始"
  node "$ENGINE_DIR/scripts/retention-state.mjs" && node "$ENGINE_DIR/scripts/share-review.mjs" && PUBLISH_NOW=1 bash "$ENGINE_DIR/scripts/publish.sh" || return 1
  mkdir -p "$(dirname "$STAMP")" && touch "$STAMP"
  echo "[$(ts)] 完了"
}
export -f run ts
export ENGINE_DIR STAMP NAME
if command -v routine-run >/dev/null 2>&1; then
  routine-run "$NAME" "$LOG" bash -c 'cd "'"$PWD"'" && run' >> "$LOG" 2>&1
else
  run >> "$LOG" 2>&1
fi
