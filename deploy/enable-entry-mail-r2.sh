#!/usr/bin/env bash
set -euo pipefail
DIR=$(cd -- "$(dirname -- "$0")" && pwd)

# 本番だけで実行する。通常の申込処理やDB復元とは独立したタイマー。
install -m 0644 "$DIR"/ktta-entry-mail-r2{,-monitor}.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ktta-entry-mail-r2.timer ktta-entry-mail-r2-monitor.timer
if ! systemctl start ktta-entry-mail-r2.service; then
  journalctl -u ktta-entry-mail-r2.service -n 8 --no-pager -o cat
  exit 1
fi
systemctl start ktta-entry-mail-r2-monitor.service
systemctl is-active --quiet ktta-entry-mail-r2.timer
systemctl is-active --quiet ktta-entry-mail-r2-monitor.timer
journalctl -u ktta-entry-mail-r2.service -n 5 --no-pager -o cat
journalctl -u ktta-entry-mail-r2-monitor.service -n 4 --no-pager -o cat
systemctl list-timers ktta-entry-mail-r2.timer ktta-entry-mail-r2-monitor.timer --no-pager
