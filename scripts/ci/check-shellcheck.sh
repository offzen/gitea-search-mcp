#!/usr/bin/env bash
# Static ShellCheck gate for all repository shell scripts.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)"
cd "$ROOT_DIR"

if ! command -v shellcheck >/dev/null 2>&1; then
  echo "SHELLCHECK_MISSING: install shellcheck (apt install shellcheck / brew install shellcheck)" >&2
  exit 127
fi

shopt -s nullglob
scripts=(scripts/*.sh scripts/ci/*.sh extras/clients/*.sh)
if [ "${#scripts[@]}" -eq 0 ]; then
  echo "SHELLCHECK_ERROR: no shell scripts found" >&2
  exit 1
fi

shellcheck -S warning "${scripts[@]}"
echo "SHELLCHECK_OK: checked ${#scripts[@]} shell scripts (0 warnings/errors)"
