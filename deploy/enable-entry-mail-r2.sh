#!/usr/bin/env bash
set -euo pipefail
DIR=$(cd -- "$(dirname -- "$0")" && pwd)

# 本番だけで実行する。通常の申込処理やDB復元とは独立したタイマー。
install -m 0644 "$DIR/ktta-entry-mail-r2.service" "$DIR/ktta-entry-mail-r2.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ktta-entry-mail-r2.timer
if ! systemctl start ktta-entry-mail-r2.service; then
  journalctl -u ktta-entry-mail-r2.service -n 8 --no-pager -o cat
  exit 1
fi
systemctl is-active --quiet ktta-entry-mail-r2.timer
journalctl -u ktta-entry-mail-r2.service -n 5 --no-pager -o cat
systemctl list-timers ktta-entry-mail-r2.timer --no-pager
