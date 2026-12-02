#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# Cloudflare 経由のとき、利用者の本当の IP を nginx に伝える設定ファイルを作る(root で実行)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# Cloudflare の公開 IP 範囲を、公式の一覧(ips-v4 / ips-v6)から取って
#   /etc/nginx/conf.d/cloudflare-realip.conf を作る。「Cloudflare の IP から来たときだけ」CF-Connecting-IP を信用する
#   (X-Forwarded-For を CF-Connecting-IP に書き換える方式は、サーバーへ直接来た偽装を通すので使わない)。
# 範囲は変わることがある。年に1回は再実行する。DNS がグレー雲(プロキシなし)のサーバーでは不要。
# 使い方: sudo bash deploy/nginx-cloudflare-realip.sh      (出力先を変えるとき: OUT=/tmp/x.conf)
set -euo pipefail
OUT="${OUT:-/etc/nginx/conf.d/cloudflare-realip.conf}"
CURL="${CURL_CMD:-curl}"
V4="$($CURL -fsS --max-time 20 https://www.cloudflare.com/ips-v4)"
V6="$($CURL -fsS --max-time 20 https://www.cloudflare.com/ips-v6)"
[ -n "$V4" ] && [ -n "$V6" ] || { echo "[ERROR] Cloudflare の IP 一覧を取れませんでした。何も変えません。"; exit 1; }
# 形の検査: 1行が「数字・16進・:・.・/」だけでなければ中止(途中で壊れた応答を設定に入れない)
for l in $V4 $V6; do
  case "$l" in *[!0-9a-fA-F:./]*) echo "[ERROR] 想定外の行: $l"; exit 1 ;; esac
done
{
  echo "# Cloudflare の IP 範囲(自動生成: $(date '+%Y-%m-%d'))。deploy/nginx-cloudflare-realip.sh で作り直す"
  for l in $V4 $V6; do echo "set_real_ip_from $l;"; done
  echo "real_ip_header CF-Connecting-IP;"
} > "$OUT.new"
mv "$OUT.new" "$OUT"
echo "[OK] $OUT を作りました。nginx -t で確認してから reload してください。"
