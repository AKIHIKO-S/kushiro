#!/usr/bin/env bash
# 検証・退避・停止確認を共通の復元処理で行い、DBへ直接解凍しない。
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
exec node "$SCRIPT_DIR/restore-database.js" "$@"
