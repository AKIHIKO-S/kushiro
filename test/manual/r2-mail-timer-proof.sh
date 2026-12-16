#!/usr/bin/env bash
set -euo pipefail

work=$(cd -- "$(dirname -- "$0")" && pwd)
id="${1:-}"
[[ "$(id -u)" == 0 && "$id" =~ ^[0-9]{6,20}-[0-9]{1,3}$ && "$work" == "/var/lib/ktta-r2-mail-proof-$id."* ]]
unit="ktta-r2-mail-proof-$id"
data="$work/data"
app=/opt/ktta
home=$(getent passwd ktta | cut -d: -f6)
[[ "$home" == /* && "$home" != / ]]
expected=6a222fd34fdab31ea1752e92e1d2dfcf1416182e
check_version() {
  [[ "$(sudo -n -u ktta git -C "$app" rev-parse HEAD)" == "$expected" ]]
}
check_version

install -d -m 0700 -o ktta -g "$(id -gn ktta)" "$data"
chmod 0755 "$work/r2-mail-proof-rclone.cjs"
unit_props=(
  --property=User=ktta --property=Type=oneshot --property=PrivateTmp=yes --property=NoNewPrivileges=yes
  --property=ProtectSystem=strict --property=ProtectHome=read-only
  "--property=ReadWritePaths=$data" "--property=InaccessiblePaths=/var/data /etc/ktta.env"
  "--setenv=HOME=$home" --property=UMask=0077 --property=TimeoutStartSec=110s
)
phase() {
  local name="$1" network="$2"
  systemd-run --quiet --wait --pipe --collect --unit="$unit-$name" "${unit_props[@]}" \
    "--property=PrivateNetwork=$network" /usr/bin/node "$work/r2-mail-timer-proof.cjs" "$name"
}

cleanup_enabled=0
cleanup() {
  local status=$?
  trap - EXIT
  systemctl stop "$unit.timer" "$unit.service" "$unit-expiry.timer" 2>/dev/null || true
  if systemctl is-active --quiet "$unit.timer"; then status=1; fi
  if [ "$cleanup_enabled" = 1 ]; then
    phase cleanup no || status=1
  fi
  systemctl reset-failed "$unit.service" 2>/dev/null || true
  exit "$status"
}
trap cleanup EXIT

phase empty no
cleanup_enabled=1
phase seed yes

calendar=$(sed -n 's/^OnCalendar=//p' "$app/deploy/ktta-entry-mail-r2.timer")
accuracy=$(sed -n 's/^AccuracySec=//p' "$app/deploy/ktta-entry-mail-r2.timer")
[[ "$calendar" == '*-*-* *:00/5:00' && "$accuracy" == 5s ]]

# SSHが予期せず切れても、試験タイマーを長時間残さない。
systemd-run --quiet --collect --unit="$unit-expiry" --on-active=14m /bin/systemctl stop "$unit.timer"
systemd-run --quiet --collect --unit="$unit" "--on-calendar=$calendar" \
  "--timer-property=AccuracySec=$accuracy" --timer-property=Persistent=no "${unit_props[@]}" \
  "--setenv=DB_PATH=$data/source.db" --setenv=OFFSITE_R2_REMOTE=r2:ktta-mail-proof/db/ \
  "--setenv=RCLONE_CMD=$work/r2-mail-proof-rclone.cjs" /usr/bin/node "$app/deploy/entry-mail-r2.js" backup
systemctl show "$unit.timer" -p TimersCalendar -p ActiveState -p NextElapseUSecRealtime

wait_for_upload() {
  local count="$1" deadline=$((SECONDS+390)) log
  while [ "$SECONDS" -lt "$deadline" ]; do
    log=$(journalctl -u "$unit.service" --no-pager -o cat)
    if grep -Fq "\"activity\":\"uploaded_and_verified\",\"count\":$count," <<< "$log"; then
      grep -F "\"activity\":\"uploaded_and_verified\",\"count\":$count," <<< "$log"
      return 0
    fi
    if systemctl is-failed --quiet "$unit.service"; then
      journalctl -u "$unit.service" --no-pager -n 15 -o cat >&2
      return 1
    fi
    sleep 3
  done
  journalctl -u "$unit.service" --no-pager -n 15 -o cat >&2
  echo "試験タイマーの第$count世代を確認できませんでした" >&2
  return 1
}
wait_for_upload 1
first=$(systemctl show "$unit.timer" -p LastTriggerUSecMonotonic --value)
check_version
phase read1 no
phase second yes

wait_for_upload 2
second=$(systemctl show "$unit.timer" -p LastTriggerUSecMonotonic --value)
systemctl stop "$unit.timer"
[[ "$first" =~ ^[1-9][0-9]+$ && "$second" =~ ^[1-9][0-9]+$ ]]
interval=$(((second-first)/1000000))
[[ "$interval" -ge 294 && "$interval" -le 306 ]]
printf 'MAIL_TIMER_PROOF {"stage":"real_timer","scheduledRuns":2,"intervalSeconds":%d,"manualBackupStarts":0}\n' "$interval"
check_version
phase late yes
phase recover no
phase inspect yes
check_version
