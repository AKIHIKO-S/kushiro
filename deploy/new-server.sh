#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# KTTA Platform - 新しい Ubuntu サーバーを1回で用意する(冪等・何回流してもよい)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# Oracle が使えなくなったときの移管(経路B)と、待機サーバーの用意に使う。deploy/install.sh を土台に、
# 次の点を変えた: 何度流しても壊れない / 既存の DB は上書きしない / 最新の R2 バックアップを復元する /
# 秘密(/etc/ktta.env)は値を作らず、項目名だけの雛形を置いてオーナーに入れてもらう / Cloudflare Origin 証明書にも対応。
#
# 使い方(Ubuntu 22.04/24.04・root):
#   sudo bash new-server.sh <ドメイン名>          例: sudo bash new-server.sh ktta.kushirotta.jp
#   DRY_RUN=1 bash new-server.sh <ドメイン名>     何をするかだけ表示(何も変えない・root 不要)
# 環境変数:
#   CERT_MODE=origin   (既定) Cloudflare Origin 証明書を /etc/ssl/certs/ktta-jp.pem と /etc/ssl/private/ktta-jp.key に置く方式
#   CERT_MODE=certbot  Let's Encrypt(DNS を新サーバーの IP に向けたあとで取る)。nginx は deploy/nginx.conf を使う
#   STANDBY=1          待機サーバー: ktta は起動せず、有効化もしない(夜間の standby-sync.sh で DB を取り込む)
#   SKIP_RESTORE=1     R2 からの復元を飛ばす(DB が既にあるときは、指定しなくても上書きしない)
#   REPO_URL=...       既定 https://github.com/AKIHIKO-S/kushiro.git
# 検証状況: 実際の Ubuntu では未実行(DRY_RUN と部品ごとのテストのみ)。初回は、使い捨てのサーバーで通すこと。
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
set -euo pipefail

DOMAIN="${1:-}"
[ -n "$DOMAIN" ] || { echo "使い方: sudo bash $0 <ドメイン名>   (例: ktta.kushirotta.jp)"; exit 1; }
DRY="${DRY_RUN:-0}"
REPO_URL="${REPO_URL:-https://github.com/AKIHIKO-S/kushiro.git}"
APP_DIR="${APP_DIR:-/opt/ktta}"; APP_USER="ktta"; DATA_DIR="${DATA_DIR:-/var/data}"
CERT_MODE="${CERT_MODE:-origin}"; STANDBY="${STANDBY:-0}"
ENV_FILE="${KTTA_ENV_FILE:-/etc/ktta.env}"
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"
# 必須の項目(値が空なら起動しない)。項目名だけを扱い、値は表示しない。
REQUIRED_ENV="ADMIN_KEY OWNER_KEY PUBLIC_BASE_URL DB_PATH"

say() { echo "== $*"; }
run() { if [ "$DRY" = "1" ]; then echo "[DRY] $*"; else "$@"; fi; }
sh_run() { if [ "$DRY" = "1" ]; then echo "[DRY] sh: $*"; else bash -c "$*"; fi; }

if [ "$DRY" != "1" ] && [ "$(id -u)" -ne 0 ]; then echo "[ERROR] root(sudo)で実行してください。確認だけなら DRY_RUN=1。"; exit 1; fi
case "$CERT_MODE" in origin|certbot) ;; *) echo "[ERROR] CERT_MODE は origin か certbot"; exit 1 ;; esac

say "1/10 パッケージ"
PKGS="curl git nginx sqlite3 build-essential openssl rclone"
[ "$CERT_MODE" = "certbot" ] && PKGS="$PKGS certbot python3-certbot-nginx"
run apt-get update -y
run apt-get install -y $PKGS

say "2/10 Node.js 22"
if [ "$DRY" = "1" ]; then echo "[DRY] node が v22 以上でなければ NodeSource の setup_22.x から入れる"
elif ! command -v node >/dev/null 2>&1 || ! node -v | grep -qE '^v(2[2-9]|[3-9][0-9])'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

say "3/10 ktta ユーザーとデータの置き場"
if [ "$DRY" = "1" ]; then echo "[DRY] ユーザー $APP_USER が無ければ作る(useradd -r -s /bin/bash -d $APP_DIR)"
elif ! id -u "$APP_USER" >/dev/null 2>&1; then useradd -r -s /bin/bash -d "$APP_DIR" -m "$APP_USER"; fi
run mkdir -p "$APP_DIR" "$DATA_DIR/seal" "$DATA_DIR/backups"
run chown -R "$APP_USER:$APP_USER" "$APP_DIR" "$DATA_DIR"

say "4/10 アプリ本体(git)と依存"
if [ "$DRY" = "1" ]; then echo "[DRY] $APP_DIR/.git が無ければ $REPO_URL を clone。あれば fetch して origin/main に合わせる。npm install --omit=dev"
else
  if [ ! -d "$APP_DIR/.git" ]; then sudo -u "$APP_USER" git clone "$REPO_URL" "$APP_DIR"
  else sudo -u "$APP_USER" git -C "$APP_DIR" fetch origin main && sudo -u "$APP_USER" git -C "$APP_DIR" reset --hard origin/main; fi
  sudo -u "$APP_USER" bash -c "cd '$APP_DIR' && npm install --omit=dev"
fi
# 以降は、clone 済みのスクリプトを使う(手元から直接流したときは、いま実行中のものと同じ場所)
DEPLOY_DIR="$APP_DIR/deploy"; [ "$DRY" = "1" ] && DEPLOY_DIR="$SELF_DIR"

say "5/10 /etc/ktta.env(秘密。値はここでは作らない)"
ENV_OK=1
if [ "$DRY" = "1" ]; then echo "[DRY] $ENV_FILE が無ければ $DEPLOY_DIR/ktta.env.example(項目名のみ)をコピーして chmod 600。必須の項目 ($REQUIRED_ENV) の値が空なら、起動せずに項目名を表示して止まる"
else
  if [ ! -f "$ENV_FILE" ]; then
    install -m 600 "$DEPLOY_DIR/ktta.env.example" "$ENV_FILE"
    echo "   >> $ENV_FILE を雛形から作りました。パスワード管理ツールの控えから、値を入れてください(項目名の一覧のみ入っています)。"
  fi
  chmod 600 "$ENV_FILE"
  MISSING=""
  for k in $REQUIRED_ENV; do
    v="$(grep -E "^$k=" "$ENV_FILE" | head -1 | cut -d= -f2- || true)"
    [ -n "$v" ] || MISSING="$MISSING $k"
  done
  if [ -n "$MISSING" ]; then ENV_OK=0; echo "   >> 値が空の必須項目:$MISSING (値は表示しません)。入れてから、このスクリプトをもう一度流してください。"; fi
fi

say "6/10 systemd"
run cp "$DEPLOY_DIR/ktta.service" /etc/systemd/system/ktta.service
run systemctl daemon-reload

say "7/10 nginx($CERT_MODE)"
run mkdir -p /var/cache/nginx/ktta
run cp "$DEPLOY_DIR/nginx-ktta-cache.conf" /etc/nginx/conf.d/ktta-cache.conf
if [ "$CERT_MODE" = "origin" ]; then
  sh_run "sed 's/__SERVER_NAME__/$DOMAIN/g' '$DEPLOY_DIR/nginx-ktta-jp.conf' > /etc/nginx/sites-available/ktta-jp"
  if [ "$DRY" = "1" ]; then echo "[DRY] Origin 証明書(/etc/ssl/certs/ktta-jp.pem と /etc/ssl/private/ktta-jp.key)が両方あれば有効化して reload。無ければ有効化せず案内を出す。real_ip 設定(nginx-cloudflare-realip.sh)も作る"
  elif [ -f /etc/ssl/certs/ktta-jp.pem ] && [ -f /etc/ssl/private/ktta-jp.key ]; then
    bash "$DEPLOY_DIR/nginx-cloudflare-realip.sh" || echo "   [警告] Cloudflare の IP 一覧を取れませんでした。後で nginx-cloudflare-realip.sh を流してください(流さないと全員が同じ IP 扱い)。"
    ln -sf /etc/nginx/sites-available/ktta-jp /etc/nginx/sites-enabled/ktta-jp
    rm -f /etc/nginx/sites-enabled/default
    nginx -t && systemctl reload nginx
  else
    echo "   >> Origin 証明書と秘密鍵がまだありません。Cloudflare 画面で発行して置いてから、もう一度流してください(nginx の有効化を見送りました)。"
  fi
else
  sh_run "sed 's/kttatakkyu.example.com/$DOMAIN/g' '$DEPLOY_DIR/nginx.conf' > /etc/nginx/sites-available/ktta-jp"
  run ln -sf /etc/nginx/sites-available/ktta-jp /etc/nginx/sites-enabled/ktta-jp
  run rm -f /etc/nginx/sites-enabled/default
  if [ "$DRY" = "1" ]; then echo "[DRY] nginx -t && reload のあと、DNS が新サーバーの IP を向いていれば certbot --nginx -d $DOMAIN --redirect"
  else
    nginx -t && systemctl reload nginx
    if host "$DOMAIN" >/dev/null 2>&1; then certbot --nginx -d "$DOMAIN" --redirect --non-interactive --agree-tos -m "${CERT_EMAIL:-admin@$DOMAIN}" || echo "   [警告] 証明書の取得に失敗。DNS 反映後に: certbot --nginx -d $DOMAIN"
    else echo "   >> DNS が未反映です。反映後に: certbot --nginx -d $DOMAIN --redirect"; fi
  fi
fi

say "8/10 R2(rclone)の設定確認"
HAS_R2=0
if [ "$DRY" = "1" ]; then echo "[DRY] ktta ユーザーに rclone のリモート r2 があるか確認。無ければ offsite-r2-setup.sh(R2 の鍵を画面入力。値は記録に残らない)を案内"
elif sudo -u "$APP_USER" -H rclone listremotes 2>/dev/null | grep -q '^r2:'; then HAS_R2=1
else echo "   >> R2 の設定がありません。先に: sudo bash $DEPLOY_DIR/offsite-r2-setup.sh (R2 のトークンを作り直して、画面に貼る)"; fi

say "9/10 最新の R2 バックアップを DB として取り込む(既存の DB は上書きしない)"
DBF="$DATA_DIR/tournament.db"
if [ "${SKIP_RESTORE:-0}" = "1" ]; then echo "   SKIP_RESTORE=1: 復元を飛ばします"
elif [ "$DRY" = "1" ]; then echo "[DRY] $DBF が無く、R2 の設定があれば standby-sync.sh を実行(ktta 停止中に限る)。DB が既にあれば何もしない"
elif [ -s "$DBF" ]; then echo "   $DBF が既にあるので、復元はしません。"
elif [ "$HAS_R2" = "1" ]; then DB_PATH="$DBF" bash "$DEPLOY_DIR/standby-sync.sh"
else echo "   >> R2 の設定が無いので復元できません。上の案内のあと、もう一度流してください。"; fi

say "10/10 cron(ktta ユーザー。印のある行だけ入れ替える)"
CRON_MARK="# ktta-managed"
CRON_LINES="0 3 * * * cd / && $APP_DIR/deploy/backup.sh && $APP_DIR/deploy/offsite-r2.sh >> $DATA_DIR/backups/offsite-r2.log 2>&1 $CRON_MARK"
if [ "$DRY" = "1" ]; then echo "[DRY] cron: $CRON_LINES"
elif [ "$STANDBY" = "1" ]; then echo "   STANDBY=1: 本番用の cron は入れません(待機は standby-sync.sh を root の cron で。docs 参照)"
else
  { crontab -u "$APP_USER" -l 2>/dev/null | grep -v "$CRON_MARK" || true; echo "$CRON_LINES"; } | crontab -u "$APP_USER" -
fi

say "起動"
if [ "$STANDBY" = "1" ]; then echo "   STANDBY=1: ktta は起動も有効化もしません(切替の日に: sudo systemctl enable --now ktta)"
elif [ "$DRY" = "1" ]; then echo "[DRY] 環境の項目が揃い、DB があれば systemctl enable --now ktta のあと、http://127.0.0.1:3000/api/health を確認"
elif [ "$ENV_OK" != "1" ]; then echo "   >> /etc/ktta.env の値が揃うまで、ktta は起動しません。"
elif [ ! -s "$DBF" ]; then echo "   >> DB が無いので起動しません(復元してから)。空の DB で始めるときだけ、手で systemctl enable --now ktta。"
else
  systemctl enable --now ktta
  sleep 5
  curl -fsS http://127.0.0.1:3000/api/health && echo " <- health OK" || echo "   [警告] health が通りません。journalctl -u ktta -n 50"
fi

echo
echo "残りの手作業(オーナー): Cloudflare の DNS で ktta の A を新サーバーの IP へ付け替え / Origin 証明書の置き場所 / 復旧後の確認(docs/20261202_Oracleが使えなくなったとき.md)"
