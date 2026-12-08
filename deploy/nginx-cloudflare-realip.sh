#!/usr/bin/env bash
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# Cloudflare 経由のとき、利用者の本当の IP を nginx に伝える設定ファイルを作る(root で実行)
# ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
# Cloudflare の公開 IP 範囲を、公式の一覧(ips-v4 / ips-v6)から取って
#   /etc/nginx/conf.d/cloudflare-realip.conf を作る。「Cloudflare の IP から来たときだけ」CF-Connecting-IP を信用する
#   と同時に、書き換え前の接続元を使って HTTPS の許可範囲を判定する。
# Cloudflare の公開範囲が変わったときは再実行する。DNS がプロキシなしのサーバーでは不要。
# 使い方: sudo bash deploy/nginx-cloudflare-realip.sh      (出力先を変えるとき: OUT=/tmp/x.conf)
set -euo pipefail
OUT="${OUT:-/etc/nginx/conf.d/cloudflare-realip.conf}"
CURL="${CURL_CMD:-curl}"
V4="$("$CURL" -fsS --max-time 20 https://www.cloudflare.com/ips-v4)"
V6="$("$CURL" -fsS --max-time 20 https://www.cloudflare.com/ips-v6)"

validate_ranges() {
  node -e '
    const { isIP } = require("node:net");
    const [family, max] = process.argv.slice(1).map(Number);
    const input = require("node:fs").readFileSync(0, "utf8").trim();
    if (!input || input.split(/\r?\n/).some(line => {
      const cidr = /^([0-9a-fA-F:.]+)\/([1-9][0-9]{0,2})$/.exec(line);
      return !cidr || isIP(cidr[1]) !== family || Number(cidr[2]) > max;
    })) process.exit(1);
  ' "$1" "$2"
}
if ! validate_ranges 4 32 <<< "$V4" || ! validate_ranges 6 128 <<< "$V6"; then
  echo "[ERROR] Cloudflare の IP 一覧が不正です。既存の設定は変更しません。" >&2
  exit 1
fi

tmp="$(mktemp "${OUT}.XXXXXX")"
trap 'rm -f -- "$tmp"' EXIT
{
  echo "# Cloudflare の IP 範囲。deploy/nginx-cloudflare-realip.sh で作り直す。"
  for l in $V4 $V6; do echo "set_real_ip_from $l;"; done
  echo "real_ip_header CF-Connecting-IP;"
  echo 'geo $realip_remote_addr $ktta_cloudflare_peer {'
  echo '    default 0;'
  for l in $V4 $V6; do echo "    $l 1;"; done
  echo '}'
} > "$tmp"
chmod 0644 "$tmp"
mv -- "$tmp" "$OUT"
echo "[OK] $OUT を作りました。nginx -t で確認してから reload してください。"
