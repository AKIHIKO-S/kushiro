#!/usr/bin/env bash
# Node.jsの保守コマンドを、事前に照合した本番ホストだけで実行する。
set -euo pipefail
umask 077

[[ $# == 1 && $ORACLE_HOST =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ && $ORACLE_USER =~ ^[A-Za-z_][A-Za-z0-9_-]*$ ]]
[[ $ORACLE_RUNTIME_FINGERPRINT =~ ^SHA256:[A-Za-z0-9+/]{43}$ && -n $ORACLE_SSH_KEY ]]

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
printf '%s\n' "$ORACLE_SSH_KEY" > "$work/key"
ssh-keyscan -T 10 -t ed25519 "$ORACLE_HOST" > "$work/known_hosts" 2>/dev/null
fingerprint=$(ssh-keygen -E sha256 -lf "$work/known_hosts" | awk '{print $2}')
if [[ $fingerprint != "$ORACLE_RUNTIME_FINGERPRINT" ]]; then
  echo "本番サーバーの接続先を照合できません。" >&2
  exit 1
fi
ssh -T -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes \
  -o HostKeyAlgorithms=ssh-ed25519 -o UserKnownHostsFile="$work/known_hosts" -o GlobalKnownHostsFile=/dev/null \
  -o ConnectTimeout=12 -i "$work/key" -- "$ORACLE_USER@$ORACLE_HOST" "$1"
