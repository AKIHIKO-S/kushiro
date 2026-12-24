#!/usr/bin/env bash
# 検査したアプリの版で動くサーバーにのみNode.js更新を適用し、起動確認に失敗した場合は前の版に戻す。
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
umask 077

fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $EUID == 0 && $# == 2 && $1 =~ ^v22\.[0-9]+\.[0-9]+$ && $2 =~ ^[a-f0-9]{40}$ ]] || fail 'Node.js 22系の検査済みバージョンを指定してください。'
target=$1 sha=$2
app=/opt/ktta
[[ $(runuser -u ktta -- git -C "$app" rev-parse HEAD) == "$sha" ]] || fail '稼働版が検査済みの版と異なります。最新版で再実行してください。'
[[ -z $(runuser -u ktta -- git -C "$app" status --porcelain --untracked-files=no) ]] || fail '本番コードに未保存の変更があります。'
installed=$(node --version)
[[ $installed =~ ^v22\.[0-9]+\.[0-9]+$ ]] || fail '現在のNode.jsが22系ではありません。'
old=$(dpkg-query -W -f='${Version}' nodejs)
[[ $old =~ ^22\.[0-9]+\.[0-9]+-[0-9]+nodesource[0-9]+$ && $old == "${installed#v}-"* ]] || fail '既存のNodeSourceパッケージを確認できません。'

units=(ktta.service)
ports=(3000)
if systemctl is-active --quiet ktta-spectator-trial.service; then
  units+=(ktta-spectator-trial.service)
  ports+=(3101)
fi
verify_services() {
  local version=$1 pid i
  for i in "${!units[@]}"; do
    runuser -u ktta -- /usr/bin/node "$app/deploy/wait-for-health.js" "${ports[i]}" || return 1
    pid=$(systemctl show "${units[i]}" -p MainPID --value) || return 1
    [[ $pid =~ ^[1-9][0-9]*$ && $("/proc/$pid/exe" --version) == "$version" ]] || return 1
  done
}
verify_services "$installed" || fail '更新前から稼働確認に失敗しています。更新を中止します。'
if [[ $installed == "$target" ]]; then
  printf 'Node.js %s は適用済みです。再起動は不要です。\n' "$target"
  exit 0
fi
dpkg --compare-versions "${installed#v}" lt "${target#v}" || fail '古い版には自動で戻しません。'

apt-get -o APT::Update::Error-Mode=any -q update
new=$(apt-cache madison nodejs | awk -v target="${target#v}" '
  !found && $5 == "https://deb.nodesource.com/node_22.x" && index($3, target "-") == 1 && $3 ~ /-[0-9]+nodesource[0-9]+$/ {print $3; found=1}
')
[[ -n $new ]] || fail '検査済みの版がNodeSourceに未配布です。現在の環境は変更していません。'
plan=$(apt-get -s --no-install-recommends install "nodejs=$new")
printf '%s\n' "$plan" | awk '
  /^Inst / {if ($2 != "nodejs") invalid=1; else node++}
  /^Remv |^Purg / {invalid=1}
  END { exit (invalid || node != 1) }
' || fail 'Node.js以外のパッケージ変更が必要なので更新を中止します。'

work=$(mktemp -d)
changed=0
old_deb=
cleanup() {
  local status=$?
  trap - EXIT
  if (( status != 0 && changed )); then
    printf '%s\n' '更新後の検査に失敗したため、Node.jsだけを元の版に戻します。' >&2
    if ! dpkg --install "$old_deb" || ! systemctl restart "${units[@]}" || ! verify_services "$installed"; then
      printf '復旧検査に失敗。戻すパッケージは %s に保持しています。\n' "$old_deb" >&2
      exit 2
    fi
  fi
  rm -rf -- "$work"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
chmod 0755 "$work"
cd "$work"
# APTの署名検証を通した現在版と更新版を確保できるまで、インストールしない。
apt-get -q download "nodejs=$old"
apt-get -q download "nodejs=$new"
arch=$(dpkg --print-architecture)
old_deb=$work/nodejs_${old}_${arch}.deb
new_deb=$work/nodejs_${new}_${arch}.deb
[[ $(dpkg-deb -f "$old_deb" Version) == "$old" && $(dpkg-deb -f "$new_deb" Version) == "$new" ]]
dpkg-deb -x "$new_deb" "$work/candidate"
candidate="$work/candidate/usr/bin/node"
[[ $(runuser -u ktta -- "$candidate" --version) == "$target" ]]
# 本番と同じネイティブSQLite部品で、隔離メモリ上の読み書きだけを検査する。
runuser -u ktta -- "$candidate" -e '
const Database = require("/opt/ktta/node_modules/better-sqlite3");
const db = new Database(":memory:");
db.exec("CREATE TABLE probe (n INTEGER); INSERT INTO probe VALUES (1)");
if (db.prepare("SELECT n FROM probe").get().n !== 1) process.exitCode = 1;
db.close();'

changed=1
dpkg --install "$new_deb"
systemctl restart "${units[@]}"
verify_services "$target" || fail '更新後の起動・バージョン検査に失敗しました。'
printf 'Node.js %s に更新し、稼働を確認しました。\n' "$target"
