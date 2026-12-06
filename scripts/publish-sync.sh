#!/usr/bin/env bash
# 配送側。site/ を S3 へ同期する。launchd が1分ごとに起動する（手動なら npm run publish:now）。
# CloudFront は CACHING_DISABLED なので invalidate は不要。
#
# 設計の要点:
#   - 失敗しても止めない。s3 sync は差分同期なので、途中で何度失敗しても
#     最後に1回成功すれば整合する。リトライは「次の周期」に任せる
#   - ビルド中（ロックあり）はスキップする。書きかけの site/ を送らない
#   - 細い回線で何十分もぶら下がらないよう、CLI のタイムアウトとリトライを絞る
#
# 速さの要点は「変わったファイルだけを触る」こと。
#   - build.mjs は中身が同じファイルの更新時刻を据え置く（s3 sync の判定材料）
#   - HTML の Cache-Control は sync に載せる。全オブジェクトを毎回コピーし直さない
# 過去に配ったオブジェクトのヘッダーを一括で貼り直したいときだけ PUBLISH_RESTAMP=1 を付ける。
set -uo pipefail

# コード（このスクリプトのあるエンジン）とインスタンス（台帳・site/・状態ファイル）は別の場所にある。
# インスタンスは MY_BRIEFS_HOME（未設定なら呼び出し時の cwd）。インスタンスの値は instance.json から読む。
ENGINE_DIR="${MY_BRIEFS_ENGINE:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "${MY_BRIEFS_HOME:-$PWD}"
export MY_BRIEFS_HOME="$PWD" MY_BRIEFS_ENGINE="$ENGINE_DIR"
# launchd の PATH には node が無いことが多い（Homebrew の node@NN は /opt/homebrew/bin へリンクされない）。
# よくある置き場を足しておく。
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

# ロックはインスタンスごと（publish.sh の live の枝と同じ名前。個人用と仕事用が互いを待たない）
LOCK_DIR="${MY_BRIEFS_LOCK_DIR:-/tmp/my-briefs-publish-$(printf '%s' "$PWD" | shasum | cut -c1-8).lock}"
PENDING_FILE="$PWD/.publish-pending"
STATE_FILE="$PWD/.publish-state.json"

# 配送待ちが無ければ node も起こさずに終わる（1分ごとの起動を軽く保つ）
if [ ! -f "$PENDING_FILE" ]; then
  exit 0   # 配送待ちなし。静かに終わる（launchd のログを汚さない）
fi

if ! command -v node >/dev/null 2>&1; then
  echo "publish-sync: node が見つかりません（PATH=$PATH）" >&2
  exit 1
fi
eval "$(node "$ENGINE_DIR/scripts/instance.mjs" --shell)"
# 索引が正本（live）のインスタンスでは site/ は手元の写しで、配る正本ではない。--delete で同期すると
# 手元に無いページを S3 から消すので、ここでは何もしない（ページは page:put が1ページずつ送る）
if [ "${INSTANCE_PAGE_INDEX:-}" = "live" ]; then
  rm -f "$PENDING_FILE"
  echo "publish-sync: このインスタンスは索引が正本なので、site/ の同期はしません" >&2
  exit 0
fi
PROFILE="${MY_BRIEFS_PROFILE:-${INSTANCE_PROFILE:-}}"
REGION="${MY_BRIEFS_REGION:-${INSTANCE_REGION:-ap-northeast-1}}"

# 細い回線でぶら下がり続けないための上限。落ちても次の周期で拾い直す。
export AWS_MAX_ATTEMPTS="${AWS_MAX_ATTEMPTS:-3}"
export AWS_RETRY_MODE="${AWS_RETRY_MODE:-standard}"
TIMEOUTS=(--cli-connect-timeout 10 --cli-read-timeout 60)

# PUBLISH_NO_DELETE=1 … 足す・上書きするだけで、S3 から消さない。クラウドのセッションから GitHub Actions 経由で
# 送るときに使う。Actions のチェックアウトには Mac にしか無いページ（commit 前の HTML）が無いので、--delete を付けると
# それを消してしまう。消す側の整理は Mac からの通常の publish に任せる。
DELETE_FLAG=(--delete)
[ "${PUBLISH_NO_DELETE:-}" = "1" ] && DELETE_FLAG=()

# 上流の台帳を取り込む前は消さない。別の場所（クラウドのセッション→Actions、もう1台の Mac）が足したページは、
# pull するまで手元の site/ に無い。そのまま --delete で同期すると、届いたばかりのページを S3 から消してしまう
# （2026-11-09、クラウドから送ったページが約20分後の Mac の publish で消え、URL が AccessDenied になった）。
# 上流で pages.yaml が変わっていて未取り込みのとき、または上流を確かめられないときは、この回だけ消さずに送る。
# 消す側の整理は、取り込んだあとの publish が引き受ける。
if [ ${#DELETE_FLAG[@]} -gt 0 ] && git rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then
  if ! GIT_TERMINAL_PROMPT=0 git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=15 fetch -q 2>/dev/null; then
    DELETE_FLAG=()
    echo "⚠️  上流を確かめられなかったので、今回は S3 から消さずに送ります（git fetch 失敗）" >&2
  elif ! git diff --quiet 'HEAD...@{u}' -- pages.yaml; then
    DELETE_FLAG=()
    echo "⚠️  上流の pages.yaml に未取り込みの変更があるので、今回は S3 から消さずに送ります（git pull 後の publish で整理）" >&2
  fi
fi

# 台帳にあるのに手元にファイルが無いページ（build.mjs が .missing-sources に slug を書く）は、S3 の本体を消さない。
# 生成物（.gitignore の発表用HTML）や commit 前の HTML は、それを作った Mac にしか無い。別の場所の --delete 同期が
# それを「消えたページ」と見なして S3 から消し、URL が AccessDenied になっていた（2026-11-28）。
KEEP_EXCLUDES=()
KEEP_COUNT=0
if [ -s .missing-sources ]; then
  while IFS= read -r keep_slug; do
    [ -n "$keep_slug" ] || continue
    KEEP_EXCLUDES+=(--exclude "pages/${keep_slug}/*" --exclude "me/pages/${keep_slug}/*")
    KEEP_COUNT=$((KEEP_COUNT + 1))
  done < .missing-sources
  [ ${#DELETE_FLAG[@]} -gt 0 ] && echo "ℹ️  手元にファイルが無いページ ${KEEP_COUNT} 件は、S3 の本体を消さずに残します" >&2
fi

write_state() {
  # $1=status $2=秒数 $3=メモ
  printf '{"status":"%s","at":"%s","seconds":%s,"note":"%s"}\n' \
    "$1" "$(date -Iseconds)" "$2" "$3" > "$STATE_FILE"
}

# site/ を送り終えるまでロックを保持する。「開始時にロックが無かった」ことは
# 「最後まで無い」を意味しない——送信中に別セッションの build が site/ を作り直すと、
# こちらの --delete 同期が書きかけの site/ を正として S3 のページを消す
# （2026-08-27、98ページが消えて発行済みURLが AccessDenied になった）。
# 取れなければ従来どおりスキップする。待たずに諦めてよいのは、配送待ちの目印
# （.publish-pending）が残るので次の周期で必ず拾い直されるため。
# ロックの取得は mkdir の成否だけで判定する。mkdir はアトミックなので、成功した側だけが
# 所有者になる。既存ディレクトリへ pid を書いて所有を主張してはいけない（他セッションの
# ロックを黙って乗っ取る）。
if [ "${MY_BRIEFS_LOCK_HELD:-}" != "1" ]; then
  LOCK_TAKEN=0
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    LOCK_TAKEN=1
  else
    owner=$(cat "$LOCK_DIR/pid" 2>/dev/null || true)
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
      # 死んだセッションのロックは引き取る。放置すると配送が永久に止まる
      echo "🧹 終了済みセッション (pid ${owner}) のロックを引き取ります" >&2
      rm -rf "$LOCK_DIR"
      mkdir "$LOCK_DIR" 2>/dev/null && LOCK_TAKEN=1
    fi
  fi
  if [ "$LOCK_TAKEN" -ne 1 ]; then
    echo "⏭  他セッションが site/ を使用中のためスキップします（次の周期で送ります）"
    exit 0
  fi
  printf '%s\n' "$$" > "$LOCK_DIR/pid"
  trap 'rm -rf "$LOCK_DIR"' EXIT
fi

# 送信中に新しい publish が来たかを見分けるための目印
PENDING_AT="$(cat "${PENDING_FILE}" 2>/dev/null || echo 0)"

if [ ! -f cdk-outputs.json ]; then
  write_state error 0 "cdk-outputs.json がありません"
  echo "❌ cdk-outputs.json がありません。先に 'npm run deploy' でインフラを作ってください。" >&2
  exit 1
fi

BUCKET=$(INSTANCE_STACK="$INSTANCE_STACK" node -e "const o=require(process.cwd() + '/cdk-outputs.json'); const s=o[process.env.INSTANCE_STACK]; process.stdout.write(s?.BucketName ?? '')")
if [ -z "$BUCKET" ]; then
  write_state error 0 "バケット名を取得できませんでした"
  echo "❌ バケット名を取得できませんでした。" >&2
  exit 1
fi

STARTED=$(date +%s)
FAILED=0

# 毎回上書きする共通スクリプト。7ファイルだけなので無条件でよい。
# HTML と同じ理由で no-store を付ける（sync に任せると差分なし時に貼り直せない）。
# sw.js（オフライン閲覧の Service Worker）は登録URLが固定名で ?v=<hash> を付けられないため、ここに含める。
NOSTORE_JS=(page-list.js mobile-page-shell.js mobile-status.js mobile-tables.js mobile-calendar.js pull-to-refresh.js sw.js)

# ①②③は同時に走らせる。対象が重ならないので、並べても互いのオブジェクトを消さない。
#   ① 画像など（HTMLとルート直下JSを除外）  ② HTMLだけ  ③ ルート直下JSだけ（cp。--delete なし）
# 直列だと「いちばん遅い1本」ではなく「3本の合計」を待つことになり、①12秒＋②20秒＋③1秒で
# 30秒超えていた（2026-09-21 実測）。走査とLISTはどれも独立しているので、待ち時間は重ねられる。
# ⚠️ 対象の排他性が崩れると、片方の --delete がもう片方の送ったばかりのオブジェクトを消す。
#    除外・包含の条件を触るときは、3本が同じキーを見ていないかを必ず確かめる。

# 送り先1つぶんの3本を並列で起動する。$1=バケット $2=profile。PID は PIDS へ積む。
send_to() {
  # ① HTML 以外。画像やフォントは Cache-Control を付けず、ブラウザのキャッシュに任せる。
  # u/ は相乗りユーザー（cdk.json の guests）が自分で書く置き場。site/ に無いので --delete の対象から外す
  SYNC_EXCLUDES=(--exclude "*.html" --exclude "u/*")
  for js in "${NOSTORE_JS[@]}" brief.css; do
    # ワイルドカードを使わないのでルート直下のキーだけに当たる（ページ内の同名コピーは除外しない）
    SYNC_EXCLUDES+=(--exclude "$js")
  done
  aws s3 sync site/ "s3://${1}/" \
    ${DELETE_FLAG[@]+"${DELETE_FLAG[@]}"} \
    "${SYNC_EXCLUDES[@]}" \
    ${KEEP_EXCLUDES[@]+"${KEEP_EXCLUDES[@]}"} \
    "${TIMEOUTS[@]}" \
    --profile "$2" \
    --region "$REGION" \
    --only-show-errors &
  PIDS+=($!)

  # ② HTML。Cache-Control はアップロードと同時に載せるので、変更のないページには一切触らない。
  #
  #   Cache-Control を付けずに配ると、Safari は Last-Modified からの経過時間をもとに
  #   自前の判断でキャッシュする（ヒューリスティックキャッシュ）。PC の Chrome は再読込で
  #   取り直すので気づけないが、iPhone、とくにホーム画面から起動する Web アプリでは
  #   古い HTML が長く居座り、「PC だけ新しい」状態になる。
  aws s3 sync site/ "s3://${1}/" \
    ${DELETE_FLAG[@]+"${DELETE_FLAG[@]}"} \
    --exclude "*" --include "*.html" --exclude "u/*" \
    ${KEEP_EXCLUDES[@]+"${KEEP_EXCLUDES[@]}"} \
    --content-type "text/html; charset=utf-8" \
    --cache-control "no-store, max-age=0" \
    "${TIMEOUTS[@]}" \
    --profile "$2" \
    --region "$REGION" \
    --only-show-errors &
  PIDS+=($!)

  # ③ 共通スクリプト。sync に任せると差分なしのとき Cache-Control を貼り直せないので、
  # ここだけ無条件で上げ直す。1ファイルずつ aws を起動すると1本あたり数秒かかるため、
  # include フィルタで 7 本まとめて 1 回の呼び出しにする。
  # ⚠️ この no-store は必須。ページ側は 2026-09-21 から ?v=<hash> を付けずに
  #    /mobile-status.js のような固定URLで読む（sw.js の SHELL_URLS と保存キーを揃えるため）。
  #    クエリで更新を知らせられないぶん、鮮度はここで担保している。
  JS_INCLUDES=(--exclude "*")
  for js in "${NOSTORE_JS[@]}"; do
    JS_INCLUDES+=(--include "$js")
  done
  aws s3 cp site/ "s3://${1}/" --recursive \
    "${JS_INCLUDES[@]}" \
    --content-type application/javascript \
    --cache-control "no-store, max-age=0" \
    "${TIMEOUTS[@]}" \
    --profile "$2" \
    --region "$REGION" \
    --only-show-errors &
  PIDS+=($!)

  # ③' ページの既定スタイルシート（instance.json の linkPageStyle が true のインスタンスだけ site/ にある）。
  # ページは固定の /brief.css を読むので、JS と同じく no-store で配って直した版がすぐ出るようにする
  if [ -f site/brief.css ]; then
    aws s3 cp site/brief.css "s3://${1}/brief.css" \
      --content-type "text/css; charset=utf-8" \
      --cache-control "no-store, max-age=0" \
      "${TIMEOUTS[@]}" \
      --profile "$2" \
      --region "$REGION" \
      --only-show-errors &
    PIDS+=($!)
  fi
}

# 消さずに送る回は、一覧（manifest.json）も「足すだけ」にする。一覧は手元の台帳から作り直したものなので、
# 手元に無いページ（もう1台の Mac・クラウドが足して未 pull のもの／Actions なら Mac で commit 前のもの）は、
# そのまま送ると一覧から外れる。本体は消さずに残るので「URL では開けるのに一覧に出ない」になる（2026-11-15）。
# S3 のいまの一覧と pages/ のキー一覧を取り、本体が残っているページを一覧へ足し戻してから送る。
# 手元に無いページを残す回も同じ。本体を残しても一覧から外れると、一覧から開けなくなる。
if { [ ${#DELETE_FLAG[@]} -eq 0 ] || [ "$KEEP_COUNT" -gt 0 ]; } && [ -f site/manifest.json ]; then
  MERGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kyoyukun-merge.XXXXXX")"
  mkdir -p "$MERGE_DIR/me"
  aws s3 cp "s3://${BUCKET}/manifest.json" "$MERGE_DIR/manifest.json" "${TIMEOUTS[@]}" --profile "$PROFILE" --region "$REGION" --only-show-errors 2>/dev/null &
  m1=$!
  aws s3 cp "s3://${BUCKET}/me/manifest.json" "$MERGE_DIR/me/manifest.json" "${TIMEOUTS[@]}" --profile "$PROFILE" --region "$REGION" --only-show-errors 2>/dev/null &
  m2=$!
  if ! aws s3api list-objects-v2 --bucket "$BUCKET" --prefix pages/ --query 'Contents[].Key' --output text \
      "${TIMEOUTS[@]}" --profile "$PROFILE" --region "$REGION" > "$MERGE_DIR/keys.txt" 2>/dev/null; then
    rm -f "$MERGE_DIR/keys.txt"   # 取れなかったら本体の有無が分からないので、一覧へは足し戻さない
  fi
  wait "$m1" "$m2" 2>/dev/null || true
  node "$ENGINE_DIR/scripts/merge-manifest.mjs" site "$MERGE_DIR" \
    || echo "⚠️  一覧の受け継ぎに失敗しました。手元の一覧のまま送ります（pull 後の publish で揃います）" >&2
  rm -rf "$MERGE_DIR"
fi

PIDS=()
send_to "$BUCKET" "$PROFILE"
# アカウントを移すあいだだけ、同じ内容をもう1つのバケットへも送る（.publish-mirror に「profile バケット」を1行）。
# 独自ドメインの付け替え中は新旧どちらが応答しても最新のページを返せるようにするため。移行が済んだら消す。
if [ -f .publish-mirror ]; then
  read -r MIRROR_PROFILE MIRROR_BUCKET < .publish-mirror
  if [ -n "${MIRROR_PROFILE:-}" ] && [ -n "${MIRROR_BUCKET:-}" ]; then
    send_to "$MIRROR_BUCKET" "$MIRROR_PROFILE"
  fi
fi

# 全部待ってから結果を集める。1本でも落ちたら配送待ちを残して次の周期へ回す
# （どれが落ちても site/ の一部だけが古いままになるので、部分成功を成功扱いにしない）。
for pid in "${PIDS[@]}"; do
  wait "$pid" || FAILED=1
done

# ④ ページの持ち主の対応表（KeyValueStore）。個人のページを個人のログインでだけ開けるようにする。
# ページの実体を送り終えてから更新する。失敗しても配送待ちを残して次の周期で送り直す
if [ "$FAILED" -eq 0 ]; then
  MY_BRIEFS_PROFILE="$PROFILE" node "$ENGINE_DIR/scripts/sync-owners.mjs" || FAILED=1
fi

# 配信済みオブジェクトのヘッダーを貼り直したいときだけ。通常の配送では走らない
# （全 HTML への CopyObject が走り、ページ数に比例して遅くなる）。
if [ "${PUBLISH_RESTAMP:-}" = "1" ] && [ "$FAILED" -eq 0 ]; then
  echo "🔁 全 HTML の Cache-Control を貼り直します（ページ数に比例して時間がかかります）"
  aws s3 cp "s3://${BUCKET}/" "s3://${BUCKET}/" --recursive \
    --exclude "*" --include "*.html" \
    --metadata-directive REPLACE \
    --content-type "text/html; charset=utf-8" \
    --cache-control "no-store, max-age=0" \
    "${TIMEOUTS[@]}" \
    --profile "$PROFILE" \
    --region "$REGION" \
    --only-show-errors || FAILED=1
fi

ELAPSED=$(( $(date +%s) - STARTED ))

if [ "$FAILED" -ne 0 ]; then
  write_state pending "$ELAPSED" "送信に失敗しました。次の周期で再試行します"
  echo "⚠️  送信に失敗しました（${ELAPSED}秒）。配送待ちは残したままにします。" >&2
  exit 1
fi

# 送信中に新しい publish が来ていたら、配送待ちを消さずに残す（次の周期で送る）
NOW_AT="$(cat "${PENDING_FILE}" 2>/dev/null || echo 0)"
if [ "$NOW_AT" = "$PENDING_AT" ]; then
  rm -f "$PENDING_FILE"
  write_state ok "$ELAPSED" ""
else
  write_state pending "$ELAPSED" "送信中に新しいビルドが入りました"
fi

echo "✅ s3://${BUCKET}/ へ同期しました（${ELAPSED}秒）"
