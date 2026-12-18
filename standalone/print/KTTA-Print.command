#!/bin/zsh
# 本部の印刷専用ウインドウ。通常のChromeの設定には触れない。
set -eu
die() {
  print -u2 -- "$1"
  read -r "?Enterキーで終了します。" || true
  exit 1
}
chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
[[ -x "$chrome" ]] || chrome="$HOME/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
[[ -x "$chrome" ]] || die "Google Chrome が見つかりません。インストール先を確認してください。"
printer=$(LC_ALL=C /usr/bin/lpstat -d 2>/dev/null) || die "プリンターの設定を確認してください。"
[[ "$printer" == *": "* ]] || die "システム設定で本部のプリンターをデフォルトに指定してください。"
printer=${printer#*: }
[[ -n "$printer" && "$printer" != *[Pp][Dd][Ff]* ]] || die "用紙に印刷するプリンターを指定してください。"
state=$(LC_ALL=C /usr/bin/lpstat -p "$printer" 2>/dev/null) || die "プリンターが見つかりません。"
[[ "$state" != *" disabled "* && "$state" != *停止中* && "$state" != *一時停止* ]] || die "プリンターが一時停止しています。"
print -r -- "本部の既定プリンター　$printer"
print -r -- "テスト票が出たことを確認してください。終了時は専用のChromeを終了してください。"
umask 077
exec "$chrome" --user-data-dir="$HOME/Library/Application Support/KTTA-Print-__SITE__" \
  --no-first-run --no-default-browser-check --disable-sync --disable-background-mode \
  --kiosk-printing --app="__DESK_URL__"
