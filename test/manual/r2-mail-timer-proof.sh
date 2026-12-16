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
first=$(wait_for_upload 1)
printf '%s\n' "$first"
check_version
phase read1 no
phase second yes

second=$(wait_for_upload 2)
printf '%s\n' "$second"
systemctl stop "$unit.timer"
check_version
phase late yes
phase recover no
phase inspect yes
check_version

# systemctl の表示用時刻ではなく、退避処理が記録した時刻で実際の間隔を測る。
/usr/bin/node - "$first" "$second" <<'NODE'
const assert = require("node:assert/strict");
const runs = process.argv.slice(2).map(line => JSON.parse(line.slice("[entry-mail-r2] ".length)));
const intervalMilliseconds = Date.parse(runs[1].captured_at) - Date.parse(runs[0].captured_at);
assert.ok(intervalMilliseconds >= 294000 && intervalMilliseconds <= 306000, "自動退避の間隔: " + intervalMilliseconds + "ミリ秒");
console.log("MAIL_TIMER_PROOF " + JSON.stringify({ stage: "real_timer", scheduledRuns: runs.length,
  intervalMilliseconds, manualBackupStarts: 0 }));
NODE
