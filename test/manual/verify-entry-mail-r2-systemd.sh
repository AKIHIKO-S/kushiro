#!/usr/bin/env bash
set -euo pipefail

# 既存の実機には何も設置しない。GitHubの使い捨てLinux実行環境だけで動かす。
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted && "$(uname -s)" == Linux ]]
repo=$(cd -- "$(dirname -- "$0")/../.." && pwd)
node=$(command -v node)
units=(ktta-entry-mail-r2{,-monitor}.{service,timer})
for unit in "${units[@]}"; do
  [[ "$(systemctl show --value -p LoadState "$unit" 2>/dev/null || true)" == not-found ]]
  [[ ! -e "/run/systemd/system/$unit" ]]
done

work=$(sudo -n mktemp -d /var/lib/ktta-entry-mail-r2-ci.XXXXXX)
cleanup() {
  local status=$?
  if (( status )); then sudo -n journalctl -u 'ktta-entry-mail-r2*' -n 35 --no-pager -o cat || true; fi
  sudo -n systemctl stop ktta-entry-mail-r2{,-monitor}.timer ktta-entry-mail-r2{,-monitor}.service 2>/dev/null || true
  for unit in "${units[@]}"; do sudo -n rm -f -- "/run/systemd/system/$unit"; done
  sudo -n systemctl daemon-reload
  sudo -n rm -rf --one-file-system -- "$work"
  exit "$status"
}
trap cleanup EXIT
sudo -n chown "$(id -u):$(id -g)" "$work"
app="$work/app"
data="$work/data"
install -d -m 0700 "$app" "$data"
git -C "$repo" archive HEAD | tar -xf - -C "$app"
cp -a "$repo/node_modules" "$app/node_modules"

db="$data/entries.db"
sqlite3 "$db" 'CREATE TABLE entry_mail_jobs (submission_id, recipient, state, sent_at);
  CREATE TABLE entry_change_mail_jobs (id, state, applicant_sent, admin_sent, applicant_sent_at, admin_sent_at);'
install -m 0755 "$app/test/fixtures/entry-mail-r2-fake-rclone.cjs" "$data/rclone"
mail="$data/mail.jsonl"
touch "$mail"
printf '%s\n' "PATH=$(dirname "$node"):/usr/bin:/bin" "DB_PATH=$db" \
  "OFFSITE_R2_REMOTE=r2:ktta-fixture/db/" "RCLONE_CMD=$data/rclone" "R2_TEST_MAIL_PATH=$mail" \
  "SMTP_USER=sender@example.invalid" "SMTP_PASS=fixture-only" "ADMIN_EMAIL=office@example.invalid" \
  "NODE_OPTIONS=--require=$app/test/fixtures/entry-mail-r2-fake-smtp.cjs" > "$work/fixture.env"

for unit in "${units[@]}"; do
  # 実行場所だけを試験用に替え、監視タイマーは数秒間隔にして定刻動作を検査する。
  sed -e "s|^User=ktta$|User=$(id -un)|" -e "s|^WorkingDirectory=/opt/ktta$|WorkingDirectory=$app|" \
    -e "s|^EnvironmentFile=-/etc/ktta.env$|EnvironmentFile=$work/fixture.env|" \
    -e "s|^ExecStart=/usr/bin/node /opt/ktta/|ExecStart=$node $app/|" \
    -e "s|^ReadWritePaths=/var/data$|ReadWritePaths=$data|" \
    -e '/^ExecCondition=/d' -e 's/^Persistent=true$/Persistent=false/' \
    -e 's/^OnCalendar=.*00\/5:00$/OnCalendar=daily/' \
    -e 's/^OnCalendar=.*:30$/OnCalendar=*-*-* *:*:00\/2/' \
    -e 's/^AccuracySec=5s$/AccuracySec=100ms/' "$app/deploy/$unit" > "$work/$unit"
  sudo -n install -m 0644 "$work/$unit" "/run/systemd/system/$unit"
done
sudo -n systemd-analyze verify "/run/systemd/system/${units[0]}" "/run/systemd/system/${units[1]}" \
  "/run/systemd/system/${units[2]}" "/run/systemd/system/${units[3]}"
sudo -n systemctl daemon-reload
sudo -n systemctl start ktta-entry-mail-r2.timer
sudo -n systemctl start ktta-entry-mail-r2.service
sudo -n systemctl start ktta-entry-mail-r2-monitor.timer

status() {
  "$node" -p 'JSON.stringify(require(process.argv[1]).readHealth(process.argv[2]))' "$app/lib/entry-mail-r2-health" "$db"
}
wait_state() {
  local state="$1" alerted="$2" info
  for _ in {1..45}; do
    info=$(status)
    if "$node" -e 'const h=JSON.parse(process.argv[1]); process.exit(h.state===process.argv[2] && !!h.last_alert_at===(process.argv[3]==="yes") ? 0 : 1)' "$info" "$state" "$alerted"; then
      printf '%s\n' "$info"
      return 0
    fi
    sleep 0.3
  done
  return 1
}
healthy=$(wait_state healthy no)
[[ "$healthy" == *'"record_count":0'* && ! -s "$mail" ]]
printf 'R2_MONITOR_SYSTEMD zero_ok %s\n' "$healthy"

touch "$data/connection-failed"
if sudo -n systemctl start ktta-entry-mail-r2.service; then exit 1; fi
failed=$(wait_state failed yes)
[[ "$(wc -l < "$mail")" -eq 1 ]]
printf 'R2_MONITOR_SYSTEMD fault_notified %s\n' "$failed"

rm -- "$data/connection-failed"
sudo -n systemctl start ktta-entry-mail-r2.service
wait_state healthy no
sudo -n systemctl stop ktta-entry-mail-r2.timer
stopped=$(wait_state stopped yes)
sleep 3
[[ "$(wc -l < "$mail")" -eq 2 ]]
printf 'R2_MONITOR_SYSTEMD stopped_notified %s\n' "$stopped"
