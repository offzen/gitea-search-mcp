#!/usr/bin/env python3
"""Run Node, Python, and E2E test suites and enforce fail-closed count floors.

Guards against silent suite skips, missing test dependencies (e.g. PyYAML / jieba),
or zero-test false greens. Can run standalone in CI or optionally write a JSON
summary via --output.
"""
from __future__ import annotations

import argparse
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys


def _force_utf8_stdio() -> None:
    for s in (sys.stdout, sys.stderr):
        if s is not None and hasattr(s, "reconfigure"):
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_force_utf8_stdio()

SCHEMA = 2
NODE_FIELDS = ("total", "pass", "fail", "cancelled", "skipped", "todo")
NODE_LABELS = {"total": "tests", "pass": "pass", "fail": "fail", "cancelled": "cancelled",
               "skipped": "skipped", "todo": "todo"}
TAP_SUMMARY = {field: re.compile(rf"^# {label} (\d+)\s*$", re.MULTILINE) for field, label in NODE_LABELS.items()}
SPEC_SUMMARY = {
    field: re.compile(rf"^[^A-Za-z0-9_]*{label} (\d+)\s*$", re.MULTILINE)
    for field, label in NODE_LABELS.items()
}
PYTHON_RAN = re.compile(r"^Ran (\d+) tests? in ", re.MULTILINE)
PYTHON_OK = re.compile(r"^OK\b", re.MULTILINE)
PYTHON_SKIPPED = re.compile(r"^OK \(skipped=(\d+)\)$", re.MULTILINE)
E2E_SUMMARY = re.compile(r"验收汇总:\s*(\d+)\s*绿")
E2E_FAIL_SUMMARY = re.compile(r"验收汇总:\s*\d+\s*绿[^/]*/\s*(\d+)\s*红")
E2E_PASS_LINE = re.compile(r"^\s*✓ \[PASS\]", re.MULTILINE)
E2E_FAIL_LINE = re.compile(r"^\s*\S+ \[FAIL\]", re.MULTILINE)
# Native Windows TAP: the node summary footer, in this exact order, must be the trailing lines.
TAP_FOOTER = ("tests", "suites", "pass", "fail", "cancelled", "skipped", "todo", "duration_ms")
TAP_FOOTER_LINE = {label: re.compile(rf"^# {label} (\d+(?:\.\d+)?)$" if label == "duration_ms" else rf"^# {label} (\d+)$")
                   for label in TAP_FOOTER}
TAP_ANY_FOOTER_LINE = re.compile(r"^# (?:%s) " % "|".join(TAP_FOOTER))
TAP_TOP_PLAN = re.compile(r"^1\.\.(\d+)$")
TAP_TOP_POINT = re.compile(r"^(?:not )?ok (\d+)(?:\s|$)")

WINDOWS_MIN_NODE_PASS = 318
MIN_NODE_PASS = {"win32": WINDOWS_MIN_NODE_PASS, "darwin": 446}.get(sys.platform, 370)
LINUX_GATE_MIN_NODE_PASS = 455
MIN_E2E_PASS = 31

PYTHON_SUITES = (
    "test/collect-test-counts.test.py",
    "test/dependency-missing.test.py",
    "test/owner-qualified-repos.test.py",
    "test/fts-result-contract.test.py",
    "test/profile-yaml.test.py",
    "test/repo-zero-hit.test.py",
    "test/indexer-resilience.test.py",
    "test/property-indexer-state.test.py",
    "test/documentation-contract.test.py",
    "test/vector-config.test.py",
    "test/a2-credential-helper.test.py",
    "test/fault-controls-redaction.test.py",
    "test/gate-registry.test.py",
)


def bash_exe() -> str:
    """Return the bash to run e2e with. On Windows prefer Git Bash: System32\\bash.exe is the WSL launcher."""
    if os.name != "nt":
        return "bash"
    cands = [shutil.which("bash") or ""]
    for env in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
        base = os.environ.get(env)
        if base:
            cands += [os.path.join(base, "Git", "bin", "bash.exe"), os.path.join(base, "Programs", "Git", "bin", "bash.exe")]
    for c in cands:
        if c and os.path.isfile(c) and "system32" not in c.lower().replace("/", "\\"):
            return c
    return "bash"


def run(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(args, text=True, encoding="utf-8", errors="replace", capture_output=True, check=False)


def strict_count(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def parse_node_summary(output: str, patterns: dict[str, re.Pattern[str]]) -> dict[str, int] | None:
    totals = patterns["total"].findall(output)
    if not totals:
        return None
    counts = {"total": int(totals[-1])}
    for field in NODE_FIELDS[1:]:
        found = patterns[field].findall(output)
        counts[field] = int(found[-1]) if found else 0
    return counts


def validate_node(counts: dict[str, int]) -> str | None:
    for field in NODE_FIELDS:
        if not strict_count(counts.get(field)):
            return f"node.{field}={counts.get(field)!r} is not a non-negative integer"
    if counts["total"] == 0:
        return "node reported 0 tests (unparseable output or an empty suite)"
    parts = sum(counts[field] for field in NODE_FIELDS[1:])
    if parts != counts["total"]:
        return (f"node counts do not add up: pass+fail+cancelled+skipped+todo={parts} "
                f"!= total={counts['total']}")
    return None


def node_counts(tap_out: pathlib.Path | None = None) -> tuple[dict[str, int], str, bool]:
    result = run(["node", "--test", "--test-reporter=tap"])
    output = (result.stdout or "") + (result.stderr or "")
    reporter = "tap"
    if tap_out is not None:
        # v2.0.9 D3: the full-suite TAP is the input of scripts/ci/check-required-tests.py.
        tap_out.write_text(result.stdout or "", encoding="utf-8")
    counts = parse_node_summary(output, TAP_SUMMARY)
    if counts is None:
        result = run(["node", "--test"])
        output = (result.stdout or "") + (result.stderr or "")
        reporter = "default"
        counts = parse_node_summary(output, SPEC_SUMMARY)
    if counts is None:
        counts = {field: 0 for field in NODE_FIELDS}
    for line in output.splitlines():
        if "NATIVE_PUBLISH_BRANCH" in line:
            print(line.strip())
    if result.returncode != 0:
        print("NODE_FAILED_SUMMARY:", file=sys.stderr)
        all_lines = output.splitlines()
        not_ok: list[str] = []
        idx = 0
        while idx < len(all_lines) and len(not_ok) < 60:
            line = all_lines[idx]
            if line.lstrip().startswith("not ok "):
                not_ok.append(line)
                sub = idx + 1
                while sub < len(all_lines) and (all_lines[sub].startswith("  ") or not all_lines[sub].strip()):
                    not_ok.append(all_lines[sub])
                    if all_lines[sub].strip() == "...":
                        sub += 1
                        break
                    sub += 1
                idx = sub
                continue
            idx += 1
        for line in (not_ok[:60] or all_lines[-25:]):
            print("  " + line[:300], file=sys.stderr)
    return counts, reporter, result.returncode == 0 and counts["fail"] == 0


def python_suites(log_out: pathlib.Path | None = None) -> tuple[list[dict[str, object]], bool]:
    records: list[dict[str, object]] = []
    all_ok = True
    logs: list[str] = []
    for suite in PYTHON_SUITES:
        # -v lists every test with its outcome (v2.0.9 D3: required unittest names are checked by name).
        result = run([sys.executable, suite, "-v"])
        output = (result.stdout or "") + (result.stderr or "")
        logs.append(f"### {suite}\n{output}")
        ran_match = PYTHON_RAN.search(output)
        tests = int(ran_match.group(1)) if ran_match else 0
        skipped_match = PYTHON_SKIPPED.search(output)
        skipped = int(skipped_match.group(1)) if skipped_match else 0
        ok = result.returncode == 0 and PYTHON_OK.search(output) is not None and skipped == 0
        records.append({"suite": suite, "ran": tests >= 1, "ok": ok, "tests": tests})
        if not ok:
            print(f"PYTHON_SUITE_FAILED suite={suite} rc={result.returncode} skipped={skipped}", file=sys.stderr)
            for line in output.splitlines()[-12:]:
                print("  " + line[:300], file=sys.stderr)
            all_ok = False
    if log_out is not None:
        log_out.write_text("\n".join(logs), encoding="utf-8")
    return records, all_ok


def e2e_count() -> tuple[dict[str, int], bool]:
    result = run([bash_exe(), "scripts/run-e2e-test.sh"])
    output = (result.stdout or "") + (result.stderr or "")
    passed = int(m.group(1)) if (m := E2E_SUMMARY.search(output)) else 0
    if not passed:
        passed = len(E2E_PASS_LINE.findall(output))
    failed = int(m.group(1)) if (m := E2E_FAIL_SUMMARY.search(output)) else len(E2E_FAIL_LINE.findall(output))
    if result.returncode != 0:
        print("E2E_FAILED_OUTPUT_TAIL:", file=sys.stderr)
        for line in output.splitlines()[-25:]:
            print("  " + line[:300], file=sys.stderr)
    return {"pass": passed, "fail": failed}, result.returncode == 0 and failed == 0


def _sha256(path: pathlib.Path) -> str:
    import hashlib
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return "missing"


def runner_identity() -> str:
    """v2.0.9 D3: the aggregate floor is only meaningful on the designated clean runner, so record which one ran."""
    import platform
    root = pathlib.Path(__file__).resolve().parents[1]
    node_v = run(["node", "--version"]).stdout.strip() or "unknown"
    runner = re.sub(r"[^A-Za-z0-9_.-]", "_", os.environ.get("GS_RUNNER_ID", "unset"))[:40]
    return (f"RUNNER_IDENTITY os={sys.platform}-{platform.machine()} node={node_v} python={platform.python_version()} "
            f"package_lock_sha256={_sha256(root / 'package-lock.json')} pyproject_sha256={_sha256(root / 'pyproject.toml')} "
            f"runner={runner}")


def parse_windows_tap(output: str) -> tuple[dict[str, int] | None, str | None]:
    """Parse one complete native node TAP run.

    The summary must be the trailing contiguous footer (tests..duration_ms, each exactly once in
    the whole output), preceded by exactly one top-level plan 1..N that follows top-level test
    points numbered 1..N, with only '# ' diagnostics between plan and footer. Exactly one
    'TAP version' header must precede all top-level output (an npm banner may come first). Truncated,
    concatenated or trailing-garbage output is rejected instead of reusing the last summary seen.
    """
    lines = [line.rstrip() for line in output.splitlines()]
    while lines and not lines[-1]:
        lines.pop()
    n_footer = len(TAP_FOOTER)
    if len(lines) < n_footer:
        return None, "native Windows TAP is truncated (no complete node summary footer)"
    footer, body = lines[-n_footer:], lines[:-n_footer]
    values: dict[str, str] = {}
    for label, line in zip(TAP_FOOTER, footer):
        match = TAP_FOOTER_LINE[label].match(line)
        if match is None:
            return None, f"native Windows TAP does not end with a complete node summary footer (expected '# {label} <n>')"
        values[label] = match.group(1)
    if any(TAP_ANY_FOOTER_LINE.match(line) for line in body):
        return None, "native Windows TAP contains more than one node summary (concatenated or repeated runs)"
    headers = [idx for idx, line in enumerate(body) if line.startswith("TAP version")]
    if len(headers) > 1:
        return None, "native Windows TAP contains more than one 'TAP version' header (concatenated runs)"
    if not headers:
        return None, "native Windows TAP has no 'TAP version' header (truncated or not a TAP run)"
    if body[headers[0]].rstrip() != "TAP version 13":
        return None, "native Windows TAP header is not exactly 'TAP version 13'"
    if any(TAP_TOP_POINT.match(line) or TAP_TOP_PLAN.match(line) for line in body[:headers[0]]):
        return None, "native Windows TAP has test output before its 'TAP version' header"
    plans = [(idx, int(m.group(1))) for idx, line in enumerate(body) if (m := TAP_TOP_PLAN.match(line))]
    if len(plans) != 1:
        return None, f"native Windows TAP must contain exactly one top-level plan, found {len(plans)}"
    plan_idx, planned = plans[0]
    if any(not line.startswith("# ") for line in body[plan_idx + 1:]):
        return None, "native Windows TAP has non-diagnostic output between the top-level plan and the summary"
    points = [int(m.group(1)) for line in body[:plan_idx] if (m := TAP_TOP_POINT.match(line))]
    if points != list(range(1, planned + 1)):
        return None, (f"native Windows TAP top-level test points ({len(points)}) do not match plan 1..{planned} "
                      "(truncated or concatenated run)")
    counts = {"total": int(values["tests"])}
    for field in NODE_FIELDS[1:]:
        counts[field] = int(values[NODE_LABELS[field]])
    return counts, None


def check_windows_node_tap(tap_path: pathlib.Path) -> int:
    try:
        output = tap_path.read_text(encoding="utf-8-sig", errors="replace")
    except OSError as exc:
        print(f"TEST_COUNTS_BLOCKED: cannot read native Windows TAP: {type(exc).__name__}", file=sys.stderr)
        return 2
    counts, problem = parse_windows_tap(output)
    if counts is None:
        print(f"TEST_COUNTS_BLOCKED: {problem}", file=sys.stderr)
        return 1
    problem = validate_node(counts)
    if problem is None and (counts["fail"] or counts["cancelled"] or counts["todo"]):
        problem = "native Windows TAP contains failures, cancellations or TODO tests"
    margin = counts["pass"] - WINDOWS_MIN_NODE_PASS
    if problem is None and margin < 0:
        problem = f"node.pass={counts['pass']} below floor {WINDOWS_MIN_NODE_PASS}"
    if problem:
        print(f"TEST_COUNTS_BLOCKED: {problem}", file=sys.stderr)
        return 1
    print(f"TEST_COUNTS node={counts['pass']}/{counts['total']} fail=0 skipped={counts['skipped']} "
          f"reporter=tap node_floor={WINDOWS_MIN_NODE_PASS} node_margin={margin}")
    return 0


def _synthetic_tap(passed: int, failed: int = 0, plan: bool = True, duration: bool = True) -> list[str]:
    lines = ["TAP version 13"]
    for idx in range(1, passed + failed + 1):
        lines += [f"# Subtest: t{idx}", f"{'not ok' if idx > passed else 'ok'} {idx} - t{idx}",
                  "  ---", "  duration_ms: 1.5", "  ...", ]
    if plan:
        lines.append(f"1..{passed + failed}")
    lines += [f"# tests {passed + failed}", "# suites 0", f"# pass {passed}", f"# fail {failed}",
              "# cancelled 0", "# skipped 0", "# todo 0"]
    if duration:
        lines.append("# duration_ms 1234.5")
    return lines


def windows_tap_fault_controls() -> list[tuple[str, int, str]]:
    """(name, expected rc, TAP text): one positive control and synthetic truncation/concatenation faults."""
    n = WINDOWS_MIN_NODE_PASS
    good = _synthetic_tap(n)
    failing = _synthetic_tap(n, failed=1)
    footer_at = good.index(f"1..{n}")
    return [
        ("complete-run", 0, "\n".join(good) + "\n"),
        ("complete-run-crlf", 0, "\r\n".join(good) + "\r\n"),
        ("truncated-no-duration", 1, "\n".join(_synthetic_tap(n, duration=False)) + "\n"),
        ("truncated-mid-footer", 1, "\n".join(good[:-3]) + "\n"),
        ("truncated-no-plan", 1, "\n".join(_synthetic_tap(n, plan=False)) + "\n"),
        ("plan-mismatch", 1, "\n".join(good[:footer_at] + [f"1..{n + 1}"] + good[footer_at + 1:]) + "\n"),
        ("concat-failing-then-passing", 1, "\n".join(failing + good) + "\n"),
        ("concat-truncated-then-passing", 1, "\n".join(failing[: len(failing) // 2] + good) + "\n"),
        ("trailing-output-after-footer", 1, "\n".join(good + ["Error: runner crashed"]) + "\n"),
        ("complete-run-npm-banner", 0, "\n".join(["> gitea-search-mcp test", "> node --test", ""] + good) + "\n"),
        ("missing-tap-header", 1, "\n".join(good[1:]) + "\n"),
        ("malformed-tap-header", 1, "\n".join(["TAP version nonsense"] + good[1:]) + "\n"),
        ("empty-tap-header-version", 1, "\n".join(["TAP version"] + good[1:]) + "\n"),
        ("header-after-test-points", 1, "\n".join(good[1:footer_at] + good[:1] + good[footer_at:]) + "\n"),
        ("footer-out-of-order", 1, "\n".join(good[:-8] + [good[-7], good[-8]] + good[-6:]) + "\n"),
    ]


def selftest_windows_tap() -> int:
    import contextlib
    import io
    import tempfile

    mismatches = 0
    with tempfile.TemporaryDirectory(prefix="gs-windows-tap-selftest-") as tmp:
        for name, expected, text in windows_tap_fault_controls():
            path = pathlib.Path(tmp) / f"{name}.tap"
            path.write_bytes(text.encode("utf-8"))
            sink = io.StringIO()
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                rc = check_windows_node_tap(path)
            verdict = "MATCH" if rc == expected else "MISMATCH"
            mismatches += rc != expected
            print(f"WINDOWS_TAP_CONTROL {name} expected_rc={expected} rc={rc} {verdict}")
    print(f"WINDOWS_TAP_SELFTEST controls={len(windows_tap_fault_controls())} mismatches={mismatches}")
    return 1 if mismatches else 0


def run_native_node(tap: pathlib.Path) -> int:
    """Capture a fresh Windows suite or the focused WSL regression run."""
    root = pathlib.Path(__file__).resolve().parents[1]
    windows = sys.platform == "win32"
    if windows:
        command = ["npm.cmd", "test", "--", "--test-reporter=tap"]
    elif sys.platform == "linux":
        modules = root / "node_modules"
        if (root.is_relative_to("/mnt") or not modules.is_dir() or modules.resolve() != modules
                or modules.stat().st_dev != root.stat().st_dev):
            raise SystemExit("Install dependencies locally with npm ci in a Linux checkout")
        suites = ["abort-signals", "response-budget-invisible", "vector-circuit", "vector-retry"]
        files = sorted((root / "test").glob("m1-*.test.mjs"))
        if not files:
            raise SystemExit("Missing M1 suites")
        command = ["node", "--test", "--test-reporter=tap", "--test-concurrency=1",
                   *files, *(root / "test" / f"{name}.test.mjs" for name in suites)]
    else:
        raise SystemExit("Expected native Windows or Linux")
    with tap.open("xb") as output:
        rc = subprocess.run(command, cwd=root, stdout=output, check=False).returncode
    if rc:
        return rc
    text = tap.read_text(encoding="utf-8-sig", errors="replace")
    if windows:
        if check_windows_node_tap(tap):
            return 1
        for label in ("W7-2", "W8-6", "W8-7", "W8-8", "W8-9",
                      "explicit probe and doctor preserve literal arguments and keep wrapper output private"):
            points = re.findall(rf"^ok \d+ - {re.escape(label)}(?: .*)?$", text, re.MULTILINE)
            if len(points) != 1 or " # " in points[0]:
                print(f"Missing, duplicate or skipped Windows test: {label}", file=sys.stderr)
                return 1
    else:
        counts, error = parse_windows_tap(text)
        if error or not counts or validate_node(counts) or not counts["pass"] or any(
                counts[k] for k in ("fail", "cancelled", "todo")):
            raise SystemExit(error or f"Invalid Linux TAP summary: {counts}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=False, default=None, type=pathlib.Path,
                        help="Optional path to write JSON test counts")
    parser.add_argument("--skip-e2e", action="store_true",
                        help="Skip E2E when exercised by a dedicated job")
    parser.add_argument("--linux-gate", action="store_true",
                        help="Apply the Linux gate host's measured Node floor")
    parser.add_argument("--print-runner-identity", action="store_true",
                        help="Print runner identity and exit without running tests")
    parser.add_argument("--node-tap-out", type=pathlib.Path,
                        help="Write the full-suite node TAP here (input of check-required-tests.py)")
    parser.add_argument("--python-log-out", type=pathlib.Path,
                        help="Write the verbose Python suite log here (input of check-required-tests.py)")
    parser.add_argument("--windows-node-tap", type=pathlib.Path,
                        help="Check Node TAP emitted by the Windows native runner")
    parser.add_argument("--selftest-windows-tap", action="store_true",
                        help="Run the --windows-node-tap parser against synthetic truncation/concatenation fault controls")
    parser.add_argument("--native-node-out", type=pathlib.Path,
                        help="Run native Windows or focused Linux Node tests into a new TAP file")
    args = parser.parse_args()
    if args.native_node_out is not None:
        if any(value for name, value in vars(args).items() if name != "native_node_out"):
            parser.error("--native-node-out is a standalone check")
        return run_native_node(args.native_node_out)
    if args.print_runner_identity:
        if (args.output is not None or args.skip_e2e or args.linux_gate or args.node_tap_out is not None or
                args.python_log_out is not None or args.windows_node_tap is not None or args.selftest_windows_tap):
            parser.error("--print-runner-identity is a standalone check")
        print(runner_identity())
        return 0
    if args.selftest_windows_tap:
        if args.output is not None or args.skip_e2e or args.linux_gate or args.windows_node_tap is not None:
            parser.error("--selftest-windows-tap is a standalone check")
        return selftest_windows_tap()
    if args.windows_node_tap is not None:
        if args.output is not None or args.skip_e2e or args.linux_gate:
            parser.error("--windows-node-tap is a standalone check")
        return check_windows_node_tap(args.windows_node_tap)
    node_floor = LINUX_GATE_MIN_NODE_PASS if args.linux_gate else MIN_NODE_PASS

    if args.linux_gate:
        print(runner_identity())
    node, reporter, node_ok = node_counts(args.node_tap_out)
    python, python_ok = python_suites(args.python_log_out)
    e2e, e2e_ok = ({"pass": 0, "fail": 0}, True) if args.skip_e2e else e2e_count()
    suites = sum(1 for record in python if record["ran"])

    problem = validate_node(node)
    if problem is None:
        for field in ("pass", "fail"):
            if not strict_count(e2e[field]):
                problem = f"e2e.{field}={e2e[field]!r} is not a non-negative integer"
    if problem is None and node["pass"] < node_floor:
        problem = f"node.pass={node['pass']} below floor {node_floor}"
    if problem is None and suites < len(PYTHON_SUITES):
        problem = f"python_suites={suites} below required {len(PYTHON_SUITES)}"
    if problem is None and not args.skip_e2e and e2e["pass"] < MIN_E2E_PASS:
        problem = f"e2e.pass={e2e['pass']} below floor {MIN_E2E_PASS}"
    if problem:
        print(f"TEST_COUNTS_BLOCKED: {problem}", file=sys.stderr)
        return 1

    counts = {
        "schema": SCHEMA,
        "reporter": reporter,
        "node": node,
        "python": python,
        "e2e": e2e,
        "node_total": node["total"],
        "node_pass": node["pass"],
        "node_fail": node["fail"],
        "node_cancelled": node["cancelled"],
        "node_skipped": node["skipped"],
        "node_todo": node["todo"],
        "python_suites": suites,
        "node_ok": node_ok,
        "python_ok": python_ok,
        "e2e_ok": e2e_ok,
    }
    if args.output is not None:
        try:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_text(json.dumps(counts, sort_keys=True, indent=2) + "\n", encoding="utf-8")
        except OSError as exc:
            print(f"TEST_COUNTS_BLOCKED: cannot write {args.output}: {type(exc).__name__}", file=sys.stderr)
            return 2
        print(f"TEST_COUNTS_WRITTEN {args.output}")

    print(
        f"TEST_COUNTS node={node['pass']}/{node['total']} fail={node['fail']} skipped={node['skipped']} "
        f"reporter={reporter} python_suites={suites} e2e={e2e['pass']} "
        f"node_floor={node_floor} node_margin={node['pass'] - node_floor}"
    )

    if not (node_ok and python_ok and e2e_ok):
        print("TEST_COUNTS_BLOCKED: at least one suite failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
