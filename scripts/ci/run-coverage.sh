#!/usr/bin/env bash
# Lightweight coverage report using built-in Node test coverage and Python coverage (or stdlib trace fallback).
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/../.." && pwd)"
cd "$ROOT_DIR"

echo "=== Node.js Coverage (built-in --experimental-test-coverage) ==="
node --test --experimental-test-coverage \
  --test-coverage-include='lib/**/*.mjs' \
  --test-coverage-include='scripts/audit-usage.mjs'

echo ""
echo "=== Python Coverage ==="
if python3 -m coverage --version >/dev/null 2>&1; then
  python3 -m coverage erase
  for suite in \
    test/collect-test-counts.test.py \
    test/dependency-missing.test.py \
    test/owner-qualified-repos.test.py \
    test/fts-result-contract.test.py \
    test/profile-yaml.test.py \
    test/repo-zero-hit.test.py \
    test/indexer-resilience.test.py \
    test/property-indexer-state.test.py \
    test/documentation-contract.test.py; do
    [ -f "$suite" ] || continue
    python3 -m coverage run --append --source=lib "$suite" >/dev/null
  done
  python3 -m coverage report -m --include='lib/*.py'
else
  echo "(python3-coverage not installed; running stdlib trace line-execution summary on unit suites)"
  python3 - <<'PY'
import ast, pathlib, sys, trace, unittest

root = pathlib.Path.cwd()
sys.path.insert(0, str(root / "lib"))
tracer = trace.Trace(count=True, trace=False)
suites = [
    "test/fts-result-contract.test.py",
    "test/indexer-resilience.test.py",
    "test/property-indexer-state.test.py",
]
def run_all():
    loader = unittest.TestLoader()
    for rel in suites:
        p = root / rel
        if not p.is_file():
            continue
        ns = {"__file__": str(p), "__name__": "cov_suite"}
        exec(compile(p.read_text(encoding="utf-8"), str(p), "exec"), ns)
        suite = unittest.TestSuite()
        for obj in ns.values():
            if isinstance(obj, type) and issubclass(obj, unittest.TestCase) and obj is not unittest.TestCase:
                suite.addTests(loader.loadTestsFromTestCase(obj))
        runner = unittest.TextTestRunner(verbosity=0)
        res = runner.run(suite)
        if not res.wasSuccessful():
            sys.exit(1)

tracer.runfunc(run_all)
counts = tracer.results().counts
for pyfile in sorted((root / "lib").glob("*.py")):
    resolved = str(pyfile.resolve())
    hit_lines = {ln for (fn, ln), c in counts.items() if fn == resolved and c > 0}
    tree = ast.parse(pyfile.read_text(encoding="utf-8"))
    stmt_lines = {
        getattr(n, "lineno", 0)
        for n in ast.walk(tree)
        if isinstance(n, ast.stmt) and getattr(n, "lineno", 0) > 0
    }
    total = len(stmt_lines)
    covered = len(stmt_lines & hit_lines)
    pct = (100.0 * covered / total) if total else 100.0
    print(f"  {pyfile.relative_to(root)}: {covered}/{total} statement lines executed ({pct:.1f}%)")
PY
fi
