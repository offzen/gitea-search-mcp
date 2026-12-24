#!/usr/bin/env bash
# Deterministic isolated Linux CI gate.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)"

# v2.0.8 C6: fixed query-contract baseline (full OID; never skipped when absent).
QUERY_CONTRACT_BASELINE_OID="c2a611c1ad350281e2d74f28fad26c552392d88b"

git_at() {
  local dir="$1"
  shift
  local -a unset_args=()
  local key
  while IFS= read -r key; do
    unset_args+=("-u" "$key")
  done < <(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p')
  env ${unset_args[@]+"${unset_args[@]}"} git --no-pager -c core.fsmonitor= -c core.quotepath=false -C "$dir" "$@"
}

git_safe() {
  git_at "$ROOT_DIR" "$@"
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
if ! command -v shellcheck >/dev/null 2>&1; then
  echo "SHELLCHECK_FAIL: required by the Linux release gate" >&2
  exit 69
fi
# v2.0.9 W2: every gate prints `GATE_OK id=<id>` right after it passes (set -e: never reached on failure). The
# set of ids printed must equal the linux-gate entries of scripts/ci/gates.json (INV-27 statically, the
# release log check dynamically).
bash scripts/ci/check-shellcheck.sh
echo "GATE_OK id=shellcheck"
python3 scripts/ci/check-static-invariants.py
echo "GATE_OK id=static-invariants"
python3 scripts/collect-test-counts.py --selftest-windows-tap
echo "GATE_OK id=windows-tap-selftest"
python3 scripts/ci/check-required-tests.py --selftest
echo "GATE_OK id=required-tests-selftest"

# v2.0.8 C6: query contract vs. the fixed baseline, materialized from local Git objects
# (works for U2 clones and offline bundles alike). A missing baseline commit fails the gate.
# The same checkout is the P1-D-baseline entry, so it is materialized before the suite runs.
if ! git_safe cat-file -e "${QUERY_CONTRACT_BASELINE_OID}^{commit}" 2>/dev/null; then
  echo "QUERY_CONTRACT FAIL: baseline commit ${QUERY_CONTRACT_BASELINE_OID} missing from local objects" >&2
  exit 69
fi
QC_BASELINE="$SCRATCH/query-contract-baseline"
git_safe clone -q --no-checkout --no-hardlinks "$ROOT_DIR" "$QC_BASELINE"
git_at "$QC_BASELINE" -c advice.detachedHead=false checkout -q --detach "$QUERY_CONTRACT_BASELINE_OID"
(cd "$QC_BASELINE" && npm ci --ignore-scripts --no-audit --no-fund)
GS_P1_BASELINE_ENTRY="$QC_BASELINE/lib/server.mjs"
if [ ! -f "$GS_P1_BASELINE_ENTRY" ]; then
  echo "P1-D-baseline FAIL: baseline entry lib/server.mjs missing from the baseline checkout" >&2
  exit 69
fi
export GS_P1_BASELINE_ENTRY

python3 scripts/collect-test-counts.py --linux-gate \
  --node-tap-out "$SCRATCH/full-suite.tap" --python-log-out "$SCRATCH/python-suites.log"
echo "GATE_OK id=test-counts"

# v2.0.9 D3: fixed must-run test names (scripts/ci/required-tests.json): each must be a plain `ok` in the
# full run, every selector source must be covered, and every skip must be allowlisted with a reason.
python3 scripts/ci/check-required-tests.py --node-tap "$SCRATCH/full-suite.tap" \
  --python-log "$SCRATCH/python-suites.log"
echo "GATE_OK id=required-tests"

# v2.0.8 R6: P1-D-baseline must report a plain `ok` (a skipped, todo, `not ok` or missing line fails the
# gate, independently of the aggregate floor).
p1d_out="$SCRATCH/p1-d-baseline.tap"
p1d_rc=0
node --test --test-reporter=tap --test-name-pattern="^P1-D-baseline " \
  test/eof-shutdown.test.mjs >"$p1d_out" 2>&1 || p1d_rc=$?
cat "$p1d_out"
if [ "$p1d_rc" -ne 0 ]; then
  echo "P1-D-baseline FAIL: node --test exited $p1d_rc" >&2
  exit 1
fi
if ! grep -Eq '^[[:space:]]*ok [0-9]+ - P1-D-baseline [^#]*$' "$p1d_out"; then
  echo "P1-D-baseline FAIL: missing, skipped or failed" >&2
  exit 1
fi
echo "P1-D-baseline PASS"
echo "GATE_OK id=p1d-baseline"

# v2.0.7 V7-04: the two mandatory zero-budget consistency cases must each report a plain `ok`
# (missing, skipped/todo, or `not ok` fails the gate independently of the aggregate counts).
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
echo "GATE_OK id=v7-04"
bash scripts/respawn-mcp.sh --selftest
echo "GATE_OK id=respawn-selftest"

node scripts/ci/compare-query-contract.mjs "$QC_BASELINE" \
  --expect-baseline-oid "$QUERY_CONTRACT_BASELINE_OID" \
  --expect-baseline-version 2.0.7 --docs-description baseline
echo "GATE_OK id=query-contract"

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
echo "GATE_OK id=python-package"
node scripts/test-npm-package.mjs
echo "GATE_OK id=npm-package"
python3 scripts/check-public-hygiene.py --selftest-rules
echo "GATE_OK id=hygiene-rules-selftest"
python3 scripts/check-public-hygiene.py --require-history --require-env-rules
echo "GATE_OK id=hygiene"

git_safe diff --no-ext-diff --no-textconv --check
git_safe diff --no-ext-diff --no-textconv --quiet
git_safe diff --no-ext-diff --no-textconv --cached --quiet
echo "GATE_OK id=tree-clean"
