#!/usr/bin/env bash
# Deterministic isolated Linux CI gate.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)"

git_safe() {
  local -a unset_args=()
  local key
  while IFS= read -r key; do
    unset_args+=("-u" "$key")
  done < <(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p')
  env ${unset_args[@]+"${unset_args[@]}"} git --no-pager -c core.fsmonitor= -c core.quotepath=false -C "$ROOT_DIR" "$@"
}

if ! git_safe diff --no-ext-diff --no-textconv --quiet || ! git_safe diff --no-ext-diff --no-textconv --cached --quiet; then
  echo "tracked checkout is dirty" >&2
  exit 66
fi

SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/gitea-search-mcp-linux-gate.XXXXXX")"
cleanup() {
  rm -rf -- "$SCRATCH"
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

# Strip ambient config aliases so tests run strictly against the isolated scratch mirror.
for key in \
  GITEA_MIRROR_ROOT GITEA_MIRROR_PATH GITQ_MIRROR_ROOT \
  GITEA_OWNERS GITEA_OWNER GITQ_OWNER GITEA_SEARCH_CONFIG \
  GITEA_URL GITEA_API_BASE GITQ_API_BASE GITEA_REMOTE GITQ_REMOTE GITEA_GIT_USER GITQ_GIT_USER \
  GITEA_TOKEN GITEA_API_TOKEN GITQ_API_TOKEN GITQ_TOKEN GTS_CONFIG \
  GITEA_VECTOR_ENABLED GITEA_VECTOR_DEFAULT_MODE \
  GITEA_EMBED_PROVIDER GITEA_EMBED_QUERY_URL GITEA_EMBED_MODEL GITEA_EMBED_DIMENSION \
  GITEA_EMBED_QUERY_PREFIX GITEA_EMBED_API_KEY \
  GITEA_VECTOR_STORE GITEA_VECTOR_URL GITEA_VECTOR_COLLECTION GITEA_VECTOR_REPO_FILTER_MODE GITEA_VECTOR_API_KEY; do
  unset "$key" || true
done
export HOME="$SCRATCH/home"
export XDG_CONFIG_HOME="$SCRATCH/home/.config"
export XDG_CACHE_HOME="$SCRATCH/xdg-cache"
export npm_config_cache="$SCRATCH/npm-cache"
export PIP_CACHE_DIR="$SCRATCH/pip-cache"
export PYTHONDONTWRITEBYTECODE=1
export GITEA_MIRROR_ROOT="$SCRATCH/mirror"
export GITEA_MIRROR_PATH="$SCRATCH/mirror"
export GITQ_MIRROR_ROOT="$SCRATCH/mirror"
export GITEA_OWNERS="test-owner"
export GITQ_OWNER="test-owner"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$npm_config_cache" "$PIP_CACHE_DIR"

cd "$ROOT_DIR"
npm ci --ignore-scripts --no-audit --no-fund
python3 -c 'import jieba, yaml' >/dev/null
if command -v shellcheck >/dev/null 2>&1; then
  bash scripts/ci/check-shellcheck.sh
fi
python3 scripts/ci/check-static-invariants.py
python3 scripts/collect-test-counts.py

# v2.0.7 V7-04: the two mandatory zero-budget consistency cases must each report a plain `ok`
# (missing, `# SKIP`/`# TODO`, or `not ok` fails the gate independently of the aggregate counts).
v704_out="$SCRATCH/v7-04.tap"
v704_rc=0
node --test --test-reporter=tap --test-name-pattern="V7-04-(code|docs)-zero-budget-consistency" \
  test/search-budget.test.mjs >"$v704_out" 2>&1 || v704_rc=$?
cat "$v704_out"
if [ "$v704_rc" -ne 0 ]; then
  echo "V7-04 FAIL: node --test exited $v704_rc" >&2
  exit 1
fi
for v704_id in V7-04-code-zero-budget-consistency V7-04-docs-zero-budget-consistency; do
  if ! grep -Eq "^[[:space:]]*ok [0-9]+ - ${v704_id}[[:space:]]*$" "$v704_out"; then
    echo "V7-04 FAIL: ${v704_id} missing, skipped or failed" >&2
    exit 1
  fi
  echo "V7-04 PASS ${v704_id}"
done
bash scripts/respawn-mcp.sh --selftest

BUILD_ROOT="$SCRATCH/python-build"
if python3 -c 'import build' >/dev/null 2>&1; then
  python3 -m build --outdir "$BUILD_ROOT/dist"
elif python3 -m pip --version >/dev/null 2>&1; then
  python3 -m pip wheel --no-deps --no-build-isolation --wheel-dir "$BUILD_ROOT/dist" .
  python3 -m pip download --no-deps --no-build-isolation --no-binary=:all: --dest "$BUILD_ROOT/dist" .
else
  echo "python package build tooling is missing (install build or pip)" >&2
  exit 68
fi
python3 scripts/test-python-package.py "$BUILD_ROOT/dist"
node scripts/test-npm-package.mjs
python3 scripts/check-public-hygiene.py --require-history

git_safe diff --no-ext-diff --no-textconv --check
git_safe diff --no-ext-diff --no-textconv --quiet
git_safe diff --no-ext-diff --no-textconv --cached --quiet
