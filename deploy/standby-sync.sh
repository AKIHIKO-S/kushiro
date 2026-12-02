#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# KTTA Platform - 最新の R2 バックアップを DB として取り込む(待機サーバー用・新サーバーの初回復元にも使う)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# 待機サーバーは ktta を「止めたまま」にしておき、夜間にこのスクリプトで最新の DB を取り込む。
# 切り替えの日は、DNS を付け替えて ktta を起動するだけで動く状態にしておくのが狙い。
#
# 安全装置(どれかに当たれば、いまの DB は変えずに止まる):
#   - ktta が動いている(systemctl is-active)なら取り込まない。動いている本番/切替後のサーバーの DB を上書きしないため。
#     どうしても必要なときだけ FORCE=1。
#   - R2 に ktta-*.db.gz が無い / gzip として壊れている / SQLite の整合性検査(integrity_check)が ok でない
#   - 取り込み前の DB は <DB>.prev に1世代だけ残す。WAL/SHM は古い DB のものなので消す。
#
# 使い方:  sudo /opt/ktta/deploy/standby-sync.sh            (root。ktta ユーザーの rclone 設定 r2 を使う)
#          DRY_RUN=1 ... で、何を取り込むかだけ表示して終わる
# /etc/ktta.env の DB_PATH / OFFSITE_R2_REMOTE を読む(秘密は読まない)。
#
# cron 例(待機サーバー・root。本番の夜間バックアップ 03:00 のあと、余裕を見て 04:10):
#   10 4 * * * /opt/ktta/deploy/standby-sync.sh >> /var/log/ktta-standby-sync.log 2>&1
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
set -euo pipefail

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
RCLONE="${RCLONE_CMD:-rclone}"
# root で動かすときは ktta ユーザーの rclone 設定(リモート名 r2)を使う
KTTA_RCLONE_CONF="${KTTA_RCLONE_CONF:-/home/$APP_USER/.config/rclone/rclone.conf}"
if [ -z "${RCLONE_CMD:-}" ] && [ "$(id -u)" = "0" ] && [ -f "$KTTA_RCLONE_CONF" ]; then RCLONE="rclone --config $KTTA_RCLONE_CONF"; fi

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [standby] $*"; }
fail() { log "[ERROR] $*"; exit 1; }

command -v "${RCLONE%% *}" >/dev/null 2>&1 || fail "rclone がありません。offsite-r2-setup.sh で設定してください。"
command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 がありません(apt install sqlite3)。"

if eval "$SERVICE_ACTIVE_CMD"; then
  if [ "${FORCE:-0}" != "1" ]; then
    fail "ktta が動いています。動いているサーバーの DB は上書きしません(待機サーバーなら、ktta は止めたままにしてください)。"
  fi
  log "[WARN] ktta が動いていますが FORCE=1 のため続けます"
fi

LATEST="$($RCLONE lsf --files-only "$REMOTE" 2>/dev/null | grep -E '^ktta-.*\.db\.gz$' | sort | tail -1 || true)"
[ -n "$LATEST" ] || fail "R2 に ktta-*.db.gz がありません($REMOTE)。何も変えません。"
log "最新のバックアップ: $LATEST"
if [ "${DRY_RUN:-0}" = "1" ]; then log "DRY_RUN: 取り込みません"; exit 0; fi

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ktta-standby.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
$RCLONE copy --no-traverse --retries 3 "$REMOTE$LATEST" "$WORK/"
[ -s "$WORK/$LATEST" ] || fail "取得に失敗しました: $LATEST"
gzip -t "$WORK/$LATEST" 2>/dev/null || fail "$LATEST は gzip として壊れています。取り込みません。"
gunzip -c "$WORK/$LATEST" > "$WORK/new.db"
CHK="$(sqlite3 -readonly "$WORK/new.db" 'PRAGMA integrity_check;' 2>&1 | head -1)"
[ "$CHK" = "ok" ] || fail "整合性検査が ok ではありません($CHK)。取り込みません。"
# 申込の表が読めるかも確かめる(空のファイルや別物を取り込まない)
sqlite3 -readonly "$WORK/new.db" 'SELECT COUNT(*) FROM tournaments;' >/dev/null 2>&1 || fail "大会の表が読めません。別のファイルかもしれません。取り込みません。"

mkdir -p "$(dirname "$DB_FILE")"
if [ -f "$DB_FILE" ]; then cp -p "$DB_FILE" "$DB_FILE.prev"; fi
rm -f "$DB_FILE-wal" "$DB_FILE-shm"
cp "$WORK/new.db" "$DB_FILE.new"
mv "$DB_FILE.new" "$DB_FILE"
if id -u "$APP_USER" >/dev/null 2>&1; then chown "$APP_USER:$APP_USER" "$DB_FILE" 2>/dev/null || true; fi
chmod 600 "$DB_FILE" 2>/dev/null || true
SIZE="$(wc -c < "$DB_FILE" | tr -d ' ')"
log "[OK] $LATEST を $DB_FILE に取り込みました(${SIZE} bytes。直前の DB は $DB_FILE.prev)"
