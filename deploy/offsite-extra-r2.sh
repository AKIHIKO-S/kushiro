#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# KTTA Platform - DB 以外の大事なファイルを R2 の別バケットへ退避(追加のみ・暗号化)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# 目的: 夜間の offsite-r2.sh は「大会DB(tournament.db)の .gz」だけを送る。次の物は入っていないので、
#       サーバーが失われると消える。このスクリプトは、それらを暗号化して別バケットへ「追加のみ」で送る。
#         1) 運営アカウント  <DB_PATH>.operators.db  (メールアドレス・ログイン情報を含む)
#         2) 印鑑・ロゴ      $SEAL_DIR 配下(seal.* / logo.*。画像ファイル。DBの中ではない)
#         3) Google Sheets 控えのサービスアカウント鍵ファイル(GOOGLE_SA_KEY_FILE があるとき)
#       既存の backup.sh / offsite-r2.sh は変えない。これは別に動く追加のスクリプト。
#
# 秘密を含むため: 平文では送らない。openssl(AES-256-CBC・PBKDF2)で暗号化し、
#   別バケット(既定 r2:ktta-backups-secure/extra/)へ送る。DBの退避と同じバケットには置かない。
#   合言葉は /etc/ktta-backup.pass(1行・権限600)。合言葉は、オーナーのパスワード管理ツールにも必ず控える。
#   失うと、この退避は誰にも開けない。
#
# /etc/ktta.env で上書きできる変数(cron は環境を引き継がないので、必要な行だけ拾う):
#   OFFSITE_EXTRA_REMOTE=r2:ktta-backups-secure/extra/   BACKUP_PASS_FILE=/etc/ktta-backup.pass
#   DB_PATH / SEAL_DIR / GOOGLE_SA_KEY_FILE
#
# cron 例(ktta ユーザー。既存の行は変えず、別の行として足す):
#   30 3 * * * /opt/ktta/deploy/offsite-extra-r2.sh >> /var/data/backups/offsite-extra.log 2>&1
# 復号のしかたは docs/20261202_バックアップ網羅と備えの設計.md を参照。
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
set -euo pipefail

ENV_FILE="${KTTA_ENV_FILE:-/etc/ktta.env}"
if [ -f "$ENV_FILE" ]; then
  while IFS='=' read -r _k _v; do
    case "$_k" in
      OFFSITE_EXTRA_REMOTE|BACKUP_PASS_FILE|DB_PATH|SEAL_DIR|GOOGLE_SA_KEY_FILE) if [ -z "${!_k:-}" ]; then export "$_k=$_v"; fi ;;
    esac
  done < "$ENV_FILE"
fi

DB_FILE="${DB_PATH:-/var/data/tournament.db}"
OPS_DB="${DB_FILE}.operators.db"
SEAL="${SEAL_DIR:-}"
REMOTE="${OFFSITE_EXTRA_REMOTE:-r2:ktta-backups-secure/extra/}"
PASS_FILE="${BACKUP_PASS_FILE:-/etc/ktta-backup.pass}"
STAMP="$(date '+%Y%m%d-%H%M%S')"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [r2-extra] $*"; }
fail() { log "[ERROR] $*"; exit 1; }

command -v rclone >/dev/null 2>&1 || fail "rclone がありません。offsite-r2-setup.sh を先に実行してください。"
command -v openssl >/dev/null 2>&1 || fail "openssl がありません。"
[ -s "$PASS_FILE" ] || fail "合言葉のファイルがありません: $PASS_FILE (1行・権限600で作ってください)。送信しません。"
# 合言葉の権限が緩い(他人が読める)ときは止める
perm="$(stat -c %a "$PASS_FILE" 2>/dev/null || stat -f %Lp "$PASS_FILE" 2>/dev/null || echo "")"
case "$perm" in 600|400) ;; *) fail "合言葉のファイルの権限が $perm です。chmod 600 にしてください。" ;; esac

WORK="$(mktemp -d "${TMPDIR:-/tmp}/ktta-extra.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
SENT=0

# 暗号化して送り、届いたかをサイズで確認する。引数: 平文ファイル 送り先のファイル名
send_encrypted() {
  local plain="$1" name="$2"
  local enc="$WORK/$name"
  openssl enc -aes-256-cbc -pbkdf2 -salt -in "$plain" -out "$enc" -pass "file:$PASS_FILE"
  rclone copy --no-traverse --retries 3 "$enc" "$REMOTE"
  local ls rs
  ls="$(wc -c < "$enc" | tr -d ' ')"
  rs="$(rclone lsf --format s --files-only "$REMOTE$name" 2>/dev/null | head -1 || true)"
  [ "$rs" = "$ls" ] || fail "送信後の確認に失敗: $name (手元 $ls / 遠隔 ${rs:-なし})"
  log "[OK] $name ($ls bytes・暗号化済み)を保管しました"
  SENT=$((SENT+1))
}

# 1) 運営アカウント(あるときだけ)
if [ -f "$OPS_DB" ]; then
  command -v sqlite3 >/dev/null 2>&1 || fail "sqlite3 がありません(運営アカウントを一貫した状態で複製するため必要)。"
  sqlite3 "$OPS_DB" "VACUUM INTO '$WORK/operators.db'"
  gzip -9 "$WORK/operators.db"
  send_encrypted "$WORK/operators.db.gz" "operators-$STAMP.db.gz.enc"
else
  log "[INFO] 運営アカウントのファイルがありません(未作成なら正常): $OPS_DB"
fi

# 2) 印鑑・ロゴ(SEAL_DIR があり、中に画像があるとき)
if [ -n "$SEAL" ] && [ -d "$SEAL" ]; then
  shopt -s nullglob
  imgs=("$SEAL"/seal.* "$SEAL"/logo.*)
  if [ ${#imgs[@]} -gt 0 ]; then
    names=(); for f in "${imgs[@]}"; do names+=("$(basename "$f")"); done
    tar -C "$SEAL" -czf "$WORK/seal.tar.gz" "${names[@]}"
    send_encrypted "$WORK/seal.tar.gz" "seal-$STAMP.tar.gz.enc"
  else
    log "[INFO] $SEAL に印鑑・ロゴの画像がありません(未登録なら正常)"
  fi
else
  log "[INFO] SEAL_DIR が未設定か無い: 印鑑・ロゴの退避は飛ばします"
fi

# 3) Google Sheets 控えのサービスアカウント鍵(ファイルがあるときだけ)
if [ -n "${GOOGLE_SA_KEY_FILE:-}" ] && [ -f "$GOOGLE_SA_KEY_FILE" ]; then
  send_encrypted "$GOOGLE_SA_KEY_FILE" "google-sa-$STAMP.json.enc"
fi

log "完了: ${SENT}件を退避しました"
