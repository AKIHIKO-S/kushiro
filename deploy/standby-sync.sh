#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# KTTA Platform - 最新の R2 バックアップを DB として取り込む(待機サーバー用・新サーバーの初回復元にも使う)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# 待機サーバーは ktta を「止めたまま」にしておき、夜間にこのスクリプトで最新の DB を取り込む。
# 切り替えの日は、DNS を付け替えて ktta を起動するだけで動く状態にしておくのが狙い。
#
# 安全装置(どれかに当たれば、いまの DB は変えずに止まる):
#   - ktta が動いている(systemctl is-active)なら取り込まない。動いている本番/切替後のサーバーの DB を上書きしないため。
#     FORCE=1も拒否する。サービスを止めずに上書きする例外はない。
#   - R2 に ktta-*.db.gz が無い / gzip として壊れている / SQLite の整合性検査(integrity_check)が ok でない
#   - 圧縮元・展開後とも512MBを上限とし、超過した一時出力は削除する。
#   - 直前DBはWAL込みの固有の安全網に残す。同じ世代・古い世代は再取り込みしない。
#   - <DB>.standby/ に0700/0600で取込履歴を保持する。
#     置換の排他はCLI/appと共通の<DB>.restore-lock。旧standby/lockの残存時も停止する。
#     次回は取込直後のDBハッシュ一致・非空WALなしを必須にし、稼働後の新受付を上書きしない。
#     ハッシュのない旧台帳も自動移行せず停止する。稼働履歴を手動確認すること。
#     履歴のない既存DBの初回だけ STANDBY_INITIAL_GENERATION=ktta-YYYYMMDD-HHMMSS.db.gz
#     で取り込む世代を明示する。この指定はcronへ常設しない。
#     未完了記録(intent.json)が残った場合は、DBとwatermarkを照合してから運用者が復旧する。
#
# 使い方:  sudo /opt/ktta/deploy/standby-sync.sh            (root。ktta ユーザーの rclone 設定 r2 を使う)
#          DRY_RUN=1 ... で、何を取り込むかだけ表示して終わる
# /etc/ktta.env の DB_PATH / OFFSITE_R2_REMOTE を読む(秘密は読まない)。
#
# cron 例(待機サーバー・root。本番の夜間バックアップ 03:00 のあと、余裕を見て 04:10):
#   10 4 * * * /opt/ktta/deploy/standby-sync.sh >> /var/log/ktta-standby-sync.log 2>&1
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
set -euo pipefail
umask 077
SCRIPT_DIR=$(cd -- "$(dirname -- "$0")" && pwd)

ENV_FILE="${KTTA_ENV_FILE:-/etc/ktta.env}"
if [ -f "$ENV_FILE" ]; then
  while IFS='=' read -r _k _v; do
    case "$_k" in
      DB_PATH|OFFSITE_R2_REMOTE) if [ -z "${!_k:-}" ]; then export "$_k=$_v"; fi ;;
    esac
  done < "$ENV_FILE"
fi

DB_FILE="${STANDBY_DB_PATH:-${DB_PATH:-/var/data/tournament.db}}"
REMOTE="${OFFSITE_R2_REMOTE:-r2:ktta-backups/db/}"
APP_USER="${APP_USER:-ktta}"
# テスト用に差し替えられる: ktta が動いているかの判定コマンド・rclone の実行のしかた
SERVICE_ACTIVE_CMD="${SERVICE_ACTIVE_CMD:-systemctl is-active --quiet ktta}"
if [ -n "${RCLONE_CMD:-}" ]; then RCLONE=("$RCLONE_CMD"); else RCLONE=(rclone); fi
NODE_BIN="${NODE_BIN:-node}"
# root で動かすときは ktta ユーザーの rclone 設定(リモート名 r2)を使う
KTTA_RCLONE_CONF="${KTTA_RCLONE_CONF:-/home/$APP_USER/.config/rclone/rclone.conf}"
if [ -z "${RCLONE_CMD:-}" ] && [ "$(id -u)" = "0" ] && [ -f "$KTTA_RCLONE_CONF" ]; then RCLONE+=(--config "$KTTA_RCLONE_CONF"); fi

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [standby] $*"; }
fail() { log "[ERROR] $*"; exit 1; }

[ "${FORCE:-0}" != "1" ] || fail "FORCE=1は使用できません。稼働中DBを上書きする例外はありません。"
command -v "${RCLONE[0]}" >/dev/null 2>&1 || fail "rclone がありません。offsite-r2-setup.sh で設定してください。"
command -v "$NODE_BIN" >/dev/null 2>&1 || fail "Node.jsがありません。取り込みません。"
id -u "$APP_USER" >/dev/null 2>&1 || fail "DBの実行ユーザーを確認できません。取り込みません。"
APP_GROUP=$(id -g "$APP_USER") || fail "DBの実行グループを確認できません。取り込みません。"

check_stopped() {
  local status
  if eval "$SERVICE_ACTIVE_CMD"; then
    fail "ktta が動いています。動いているサーバーの DB は上書きしません。"
  else
    status=$?
  fi
  case "$status" in 1|3) ;; *) fail "kttaの停止を確認できません。取り込みません。" ;; esac
}
check_stopped

REMOTE="${REMOTE%/}/"
LIST=$("${RCLONE[@]}" lsf --files-only "$REMOTE") || fail "R2の一覧を取得できません。"
LATEST=""
while IFS= read -r name || [ -n "$name" ]; do
  [ -n "$name" ] || continue
  [[ "$name" =~ ^ktta-[0-9]{8}-[0-9]{6}\.db\.gz$ ]] || fail "R2に正規のバックアップ名でない項目があります。取り込みません。"
  if [[ -z "$LATEST" || "$name" > "$LATEST" ]]; then LATEST="$name"; fi
done <<< "$LIST"
[ -n "$LATEST" ] || fail "R2 に ktta-*.db.gz がありません($REMOTE)。何も変えません。"
log "最新のバックアップ: $LATEST"
if [ "${DRY_RUN:-0}" = "1" ]; then log "DRY_RUN: 取り込みません"; exit 0; fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ktta-standby.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
"${RCLONE[@]}" copy --no-traverse --retries 3 "$REMOTE$LATEST" "$WORK/"
[ -s "$WORK/$LATEST" ] || fail "取得に失敗しました: $LATEST"
"$NODE_BIN" "$SCRIPT_DIR/standby-install.js" --expand "$WORK/$LATEST" "$WORK/new.db"
check_stopped
APP_USER="$APP_USER" SERVICE_ACTIVE_CMD="$SERVICE_ACTIVE_CMD" "$NODE_BIN" "$SCRIPT_DIR/standby-install.js" "$WORK/new.db" "$DB_FILE" "$LATEST"
chown "$APP_USER:$APP_GROUP" "$DB_FILE" || fail "DBは取込済みですが所有者変更に失敗しました。再取込みせず権限を確認してください。"
chmod 600 "$DB_FILE" || fail "DBは取込済みですが権限設定に失敗しました。再取込みせず権限を確認してください。"
SIZE="$(wc -c < "$DB_FILE" | tr -d ' ')"
log "[OK] $LATEST を $DB_FILE に取り込みました(${SIZE} bytes。世代と安全網は $DB_FILE.standby/watermark.json)"
