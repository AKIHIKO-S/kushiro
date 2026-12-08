#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# KTTA Platform - SQLite DB 自動バックアップ
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# 使い方:
#   crontab -e に次の行を追加して毎日午前2時実行
#     0 2 * * * /opt/ktta/deploy/backup.sh
#
# 保存先: $BACKUP_DIR (既定はDBの隣の backups、所有者専用)
# ローテーション: 30日分保持
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

set +x
set -euo pipefail
umask 077

# 既定値
APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
# DB の場所: DB_FILE 明示 > DB_PATH(env) > Oracle本番(/var/data) > ローカル(data/) の順に自動判定。
# 旧既定 $APP_DIR/tabletennis.db は実在せずバックアップが失敗していたため修正。
if [ -z "${DB_FILE:-}" ]; then
  if [ -n "${DB_PATH:-}" ] && [ -f "$DB_PATH" ]; then DB_FILE="$DB_PATH"
  elif [ -f /var/data/tournament.db ]; then DB_FILE="/var/data/tournament.db"
  else DB_FILE="$APP_DIR/data/tournament.db"; fi
fi
BACKUP_DIR="${BACKUP_DIR:-$(dirname "$DB_FILE")/backups}"
KEEP_DAYS="${KEEP_DAYS:-30}"
LOG_FILE="${LOG_FILE:-$BACKUP_DIR/backup.log}"

if [[ ! -f "$DB_FILE" ]]; then
  echo "[ERROR] DB ファイルが見つかりません" >&2
  exit 1
fi

# 旧世代もディレクトリの探索権限で保護する。任意の退避先やリンク先を chmod しない。
db_parent=$(cd -P -- "$(dirname "$DB_FILE")" && pwd -P)
while [[ "$BACKUP_DIR" != / && "$BACKUP_DIR" == */ ]]; do BACKUP_DIR=${BACKUP_DIR%/}; done
if [[ -L "$BACKUP_DIR" ]]; then echo "[ERROR] 保存先にリンクは使えません" >&2; exit 1; fi
mkdir -p -- "$BACKUP_DIR"
(
  cd -P -- "$BACKUP_DIR"
  if [[ ! -O . ]]; then echo "[ERROR] 保存先は実行ユーザーの所有である必要があります" >&2; exit 1; fi
  mode() { command -p stat -c '%a' "$1" 2>/dev/null || command -p stat -f '%Lp' "$1"; }
  if [[ "$(pwd -P)" == "$db_parent/backups" && "$(mode .)" != 700 ]]; then
    parent_mode=$(mode ..)
    if (( 8#$parent_mode & 0022 )); then echo "[ERROR] 共有書込できる親の下では自動修正しません" >&2; exit 1; fi
    shopt -s nullglob dotglob
    for item in ./*; do
      if [[ ! -f "$item" || -L "$item" || ! "${item#./}" =~ ^(backup\.log|offsite(-r2|-extra)?\.log|ktta-[0-9]{8}-[0-9]{6}\.db\.gz|before-restore-[0-9]{8}-[0-9]{6}\.db)$ ]]; then
        echo "[ERROR] バックアップ専用と確認できないため権限を変更しません" >&2
        exit 1
      fi
    done
    chmod 700 .
  fi
  if [[ "$(mode .)" != 700 ]]; then
    echo "[ERROR] 保存先は権限0700の専用ディレクトリを指定してください" >&2
    exit 1
  fi
)

log() {
  echo "[$(date '+%Y-%m-%d %H:%M:%S')] $*" | tee -a "$LOG_FILE"
}

# タイムスタンプ付きファイル名
STAMP=$(date '+%Y%m%d-%H%M%S')
BACKUP_FILE="$BACKUP_DIR/ktta-$STAMP.db.gz"

# SQLite VACUUM INTO で整合性のあるバックアップ作成
# (実行中のサーバーがあっても WAL モードで安全にコピー可能)
if ! command -v sqlite3 >/dev/null 2>&1; then
  log "[ERROR] sqlite3 がないため整合性のあるバックアップを作成できません。転送と世代削除は行いません。"
  exit 1
fi
WORK_DIR=$(mktemp -d "$BACKUP_DIR/.backup-XXXXXXXX")
trap 'rm -rf -- "$WORK_DIR"' EXIT
# 出力先を固定の相対名にし、ディレクトリ名を SQL に埋め込まない。
case "$DB_FILE" in /*) ;; *) DB_FILE="$PWD/$DB_FILE" ;; esac
log "sqlite3 VACUUM INTO でバックアップ中..."
(cd -- "$WORK_DIR" && sqlite3 -batch -readonly "$DB_FILE" "VACUUM INTO 'snapshot.db'")
gzip -9 -c "$WORK_DIR/snapshot.db" > "$WORK_DIR/snapshot.gz"
# 同じ秒に別の実行があっても、完成済みの世代を上書きしない。
ln "$WORK_DIR/snapshot.gz" "$BACKUP_FILE"

SIZE=$(stat -f%z "$BACKUP_FILE" 2>/dev/null || stat -c%s "$BACKUP_FILE" 2>/dev/null || echo "?")
log "[OK] バックアップ完了: ktta-$STAMP.db.gz (${SIZE} bytes)"

# ── オフサイト退避(任意・env で有効化) ──
# 既定では全バックアップが本機 /var/data に同居し、メディア/VM喪失・誤削除・課金切れで全損する。
# 以下の3形式だけを受け付ける。シェル式・追加オプションは解釈しない。
# 設定不備・転送失敗でも本体バックアップは成功扱い(WARNのみ)。
#   OCI Object Storage : OFFSITE_CMD='oci os object put -bn ktta-backups --force --file'
#   S3互換             : OFFSITE_CMD='aws s3 cp'         OFFSITE_DEST='s3://ktta-backups/'
#   rclone             : OFFSITE_CMD='rclone copy'       OFFSITE_DEST='myremote:ktta-backups'
copy_offsite() {
  local dest="${OFFSITE_DEST:-}"
  local oci_form='^oci os object put -bn ([A-Za-z0-9_][A-Za-z0-9_.-]*) --force --file$'
  case "$OFFSITE_CMD" in
    'aws s3 cp')
      [[ "$dest" == s3://?* ]] || return 1
      aws s3 cp "$BACKUP_FILE" "$dest" ;;
    'rclone copy')
      [[ "$dest" =~ ^[[:alnum:]_][[:alnum:]_.\ -]*: ]] || return 1
      rclone copy "$BACKUP_FILE" "$dest" ;;
    *)
      [[ -z "$dest" && "$OFFSITE_CMD" =~ $oci_form ]] || return 1
      oci os object put -bn "${BASH_REMATCH[1]}" --force --file "$BACKUP_FILE" ;;
  esac
}
if [ -n "${OFFSITE_CMD:-}" ]; then
  # 転送ツールの標準出力・標準エラーにも認証情報や宛先が含まれ得る。
  if copy_offsite >/dev/null 2>&1; then
    log "[OK] オフサイト退避完了"
  else
    log "[WARN] オフサイト退避に失敗(本体バックアップは成功)。OFFSITE_CMD/認証を確認してください。"
  fi
else
  log "[INFO] オフサイト退避 未設定(OFFSITE_CMD)。現在は単一ディスク同居=メディア/VM喪失時に全損リスク。"
fi

# 30日より古いファイルを削除
find "$BACKUP_DIR" -name 'ktta-*.db.gz' -type f -mtime +$KEEP_DAYS -delete
DELETED=$(find "$BACKUP_DIR" -name 'ktta-*.db.gz' -type f -mtime +$KEEP_DAYS | wc -l | tr -d ' ')
log "ローテーション: ${KEEP_DAYS}日以上前のファイル削除 ($DELETED 件)"

# 最終ステータス: 現状のバックアップ数
COUNT=$(find "$BACKUP_DIR" -name 'ktta-*.db.gz' -type f | wc -l | tr -d ' ')
log "現在のバックアップ保持数: $COUNT 件"
