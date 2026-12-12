#!/usr/bin/env python3
"""v2.0.8 C5 HOLD synthetic fault controls for run-mutation-check.py.

Runs scripts/ci/fixtures/mutation-fault-fixture.mjs through the same sandbox,
baseline and classification path as real mutants. Only the `assert` positive
control may be KILLED (with an attributed assertion location); timeout, signal,
abnormal exit, infrastructure, uncaught/asynchronous crash, incomplete TAP and
Bail out cases must never be KILLED. Incomplete (plan removed), truncated footer
(cut after `# cancelled`) and Bail out are synthetic TAP transforms of the real
positive-control output (node --test emits none of them), as is removing any single
YAML `...` diagnostics terminator. `async-eof-*` spawn a real child, close its stdin
and collect it through awaitChildExit before asserting its frame; `async-eof-exit1` makes
that child exit 1 without a frame, which awaitChildExit must reject (ERR_FIXTURE_INFRA)
before the frame assertion. Nested-TAP controls wrap the real positive-control output one
level deeper under a synthetic parent (re-classified KILLED), then break the nested plan
or the footer `# fail` count (each INVALID(incomplete_tap)).
Exit 0 only when every control matches its expected status.
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import time

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("rmc_fault_controls", HERE / "run-mutation-check.py")
rmc = importlib.util.module_from_spec(spec)
sys.modules["rmc_fault_controls"] = rmc
spec.loader.exec_module(rmc)
rmc._force_utf8_stdio()  # INV-16: UTF-8 stdio for this runnable entrypoint

FIXTURE = "scripts/ci/fixtures/mutation-fault-fixture.mjs"
CMD = ("node", "--test", FIXTURE)
EXPECTED = {
    "assert": "KILLED",
    "nested-timeout": "INVALID(fixture_infra_failure)",
    "nested-signal": "INVALID(fixture_infra_failure)",
    "nested-exit": "INVALID(fixture_infra_failure)",
    "test-timeout": "TIMEOUT",
    "hang": "TIMEOUT",
    "runner-signal": "INVALID(child_signal=SIGKILL)",
    "runner-exit": "INVALID(no_case_tap_failure)",
    "uncaught": "INVALID(async_crash)",
    "async-after-end": "INVALID(async_crash)",
    # Real async (spawn) EOF child collected through child-exit.mjs awaitChildExit, the same order as
    # test/eof-shutdown.test.mjs closeAndCollect: exit checked before the frame assertion.
    "async-eof-assert": "KILLED",
    "async-eof-signal": "INVALID(fixture_infra_failure)",
    # The `none` case EOF child exits 1 without its frame: an unexpected exit code is a fixture
    # infrastructure failure, never a kill of the missing-frame assertion.
    "async-eof-exit1": "INVALID(fixture_infra_failure)",
    # v2.0.9 D5: redaction reverse evidence. The fixture prints a runtime canary to stdout/stderr and in an
    # assertion message; KILLED like a positive control, but its raw value must never reach any output.
    "canary": "KILLED",
}
CANARY_ENV = "GS_FAULT_CANARY_TOKEN"
HANG_ENV = "GS_FAULT_HANG_MS"
# Faults injected by a different edit of the fixture than the FAULT selector line.
EDITS = {
    "async-eof-exit1": ("""(await eofCollect("process.stdout.write('frame');")).out""",
                        """(await eofCollect("process.exitCode = 1;")).out"""),
}
POSITIVE = {"assert": "positive control", "async-eof-assert": "positive control"}


def mutant(fault: str):
    target, replacement = EDITS.get(fault, ('const FAULT = "none";', f'const FAULT = "{fault}";'))
    return rmc.Mutant(id=f"fault-{fault}", rel_path=FIXTURE, target=target, replacement=replacement,
                      test_cmd=CMD, description=f"synthetic fault control: {fault}")


def nest_tap(real: str) -> str | None:
    """Wrap a real single-file TAP run one level deeper under a failing synthetic parent test.

    The original top-level points become nesting 1 with their own `    1..k` plan; the parent is
    `not ok 1` (subtestsFailed) and the footer counts it: tests+1, fail+1. Valid node TAP shape,
    so it must still classify KILLED. None when the input has no complete top-level plan/footer.
    """
    shape = rmc.tap_structure(real)
    if not shape["complete"]:
        return None
    lines = real.splitlines()
    while lines and not lines[-1].strip():
        lines.pop()
    plan_idx = max(i for i, ln in enumerate(lines) if rmc._TAP_TOP_PLAN_RE.match(ln.rstrip("\r")))
    body = [("    " + ln) if ln.strip() else ln for ln in lines[1:plan_idx]]
    sm = shape["summary"]
    footer = [f"# tests {sm['tests'] + 1}", f"# suites {sm['suites']}", f"# pass {sm['pass']}",
              f"# fail {sm['fail'] + 1}", f"# cancelled {sm['cancelled']}", f"# skipped {sm['skipped']}",
              f"# todo {sm['todo']}", lines[-1]]
    parent = ["not ok 1 - synthetic nested parent", "  ---", "  duration_ms: 1", "  type: 'test'",
              "  error: '1 subtest failed'", "  code: 'ERR_TEST_FAILURE'", "  failureType: 'subtestsFailed'", "  ..."]
    out = [lines[0], "# Subtest: synthetic nested parent", *body, f"    1..{shape['top_level_points']}",
           *parent, "1..1", *footer]
    return "\n".join(out) + "\n"


def replace_line(text: str | None, old: str, new: str) -> str | None:
    """Replace exactly one whole line `old` with `new`; None when `old` is not exactly one line."""
    if text is None:
        return None
    lines = text.split("\n")
    hits = [i for i, ln in enumerate(lines) if ln.rstrip("\r") == old]
    if len(hits) != 1:
        return None
    lines[hits[0]] = new
    return "\n".join(lines)


def safe(text: str, redact) -> str:
    """Redact dynamic diagnostics and evidence with the shared mutation redactor."""
    return redact(text)


def render_rows(rows: list[dict], redact) -> list[str]:
    out = []
    for row in rows:
        out.append(safe(f"[{row['id']}] expected={row['expected']} actual={row['status']} "
                        f"{'OK' if row['match'] else 'MISMATCH'}", redact))
        for a in row.get("assertions") or []:
            msg = safe(a["message"], redact).splitlines()[0] if a["message"] else ""
            out.append(safe(f"    {'killed-by' if row['status'] == 'KILLED' else 'assertion-ignored'}: "
                            f"{a['title']} at {a['assertion_at']} message={msg!r}", redact))
    return out


def redact_evidence_values(value, redact):
    """Redact string values before JSON escaping changes their representation."""
    if isinstance(value, str):
        return safe(value, redact)
    if isinstance(value, list):
        return [redact_evidence_values(item, redact) for item in value]
    if isinstance(value, dict):
        return {key: redact_evidence_values(item, redact) for key, item in value.items()}
    return value


def write_evidence(ev: Path, rows: list[dict], synthetic: dict[str, str], redact) -> None:
    for name, text in synthetic.items():
        (ev / f"synthetic-{name}").mkdir(parents=True, exist_ok=True)
        (ev / f"synthetic-{name}" / "stdout.tap").write_text(safe(text, redact), encoding="utf-8")
    redacted_rows = redact_evidence_values(rows, redact)
    (ev / "fault-controls.json").write_text(json.dumps(redacted_rows, ensure_ascii=False, indent=2) + "\n",
                                           encoding="utf-8")


def leak_scan(canary: str, printed: list[str], ev: Path) -> tuple[list[str], bool]:
    """Places where the raw canary survived (never the value itself), and whether the redaction marker was seen."""
    leaks, marker_seen = [], False
    marker = f"<redacted:{CANARY_ENV}>"
    if any(canary in line for line in printed):
        leaks.append("terminal")
    for path in sorted(ev.rglob("*")):
        if path.is_file():
            text = path.read_text(encoding="utf-8", errors="replace")
            if canary in text:
                leaks.append(path.relative_to(ev).as_posix())
            marker_seen |= marker in text
    return leaks, marker_seen


def group_alive(pgid: int | None) -> bool:
    if pgid is None or os.name != "posix":
        return False
    deadline = time.monotonic() + 5
    while True:
        try:
            os.killpg(pgid, 0)
        except (ProcessLookupError, PermissionError):
            return False
        if time.monotonic() > deadline:
            return True
        time.sleep(0.1)


def run_controls() -> int:
    ap = argparse.ArgumentParser(exit_on_error=False)
    ap.add_argument("--timeout", type=int, default=10)
    ap.add_argument("--evidence-dir")
    try:
        args, extra = ap.parse_known_args()
    except argparse.ArgumentError:
        print("FAULT_CONTROLS_CONFIG_ERROR: invalid arguments", file=sys.stderr)
        return 2
    if extra or not args.evidence_dir:
        print("FAULT_CONTROLS_CONFIG_ERROR: invalid arguments or missing --evidence-dir", file=sys.stderr)
        return 2
    if args.timeout < 1:
        print("FAULT_CONTROLS_CONFIG_ERROR: --timeout must be >= 1", file=sys.stderr)
        return 2
    # v2.0.9 D5: the hang must outlive the gate timeout whatever --timeout is.
    try:
        hang_ms = int(os.environ.get(HANG_ENV) or (args.timeout + 15) * 1000)
    except ValueError:
        print(f"FAULT_CONTROLS_CONFIG_ERROR: {HANG_ENV} must be an integer", file=sys.stderr)
        return 2
    if hang_ms <= (args.timeout + 10) * 1000:
        print(f"FAULT_CONTROLS_CONFIG_ERROR: {HANG_ENV} must exceed (timeout + 10) s", file=sys.stderr)
        return 2
    os.environ[HANG_ENV] = str(hang_ms)
    canary = "gsfc" + secrets.token_hex(16)
    os.environ[CANARY_ENV] = canary  # set before any redactor is built: env values named *TOKEN* are redacted
    redact = rmc._redactor()
    ev = Path(args.evidence_dir).resolve()
    ev.mkdir(parents=True, exist_ok=True)
    printed: list[str] = []

    def emit(line: str, err: bool = False) -> None:
        line = safe(line, redact)
        printed.append(line)
        print(line, file=sys.stderr if err else sys.stdout)

    selected = [mutant(f) for f in EXPECTED]
    emit(f"FAULT_CONTROLS_SELECTED count={len(selected)} ids={','.join(m.id for m in selected)} hang_ms={hang_ms}")
    run = rmc.run_selection(selected, args.timeout, ev)
    if run["baseline_failures"]:
        for cmd, b in run["baseline_failures"]:
            stdout = safe(b["stdout"], redact)[-800:]
            stderr = safe(b["stderr"], redact)[-800:]
            emit(f"{b['verdict']}: {' '.join(cmd)}\n{stdout}\n{stderr}", err=True)
        return 2
    rows = []
    ok = True
    for m in selected:
        fault = m.id.removeprefix("fault-")
        r = run["results"][m.id]
        good = r["status"] == EXPECTED[fault]
        if fault in POSITIVE:
            good = good and bool(r["assertions"]) and all(
                a["assertion_at"].startswith(FIXTURE + ":") and POSITIVE[fault] in a["message"] for a in r["assertions"])
        if fault == "hang" and group_alive(r.get("pgid")):
            good = False
            emit("FAULT_CONTROLS_RESIDUAL: processes of the timed-out `hang` run survived the group kill", err=True)
        rows.append({"id": m.id, "expected": EXPECTED[fault], "status": r["status"], "returncode": r["returncode"],
                     "assertions": r["assertions"], "match": good})
        ok &= good
    # Synthetic TAP transforms of the real positive-control output.
    real = run["results"]["fault-assert"]["stdout"]
    lines = real.splitlines(keepends=True)
    plan_idx = next((i for i, ln in enumerate(lines) if rmc._TAP_TOP_PLAN_RE.match(ln.rstrip("\r\n"))), None)
    cancelled_idx = next((i for i, ln in enumerate(lines) if ln.rstrip("\r\n") == "# cancelled 0"), None)
    transforms = {
        "incomplete-tap": "".join(lines[:plan_idx]) if plan_idx is not None else None,
        "bailout": ("Bail out! synthetic control\n" + real) if real else None,
        # Footer cut after `# cancelled` (split before `# skipped`), as seen in a truncated real capture.
        "truncated-footer": "".join(lines[:cancelled_idx + 1]) if cancelled_idx is not None else None,
    }
    expected_t = {"incomplete-tap": "INVALID(incomplete_tap)", "bailout": "INVALID(tap_bailout)",
                  "truncated-footer": "INVALID(incomplete_tap)"}
    # Unmodified real positive controls must still re-classify KILLED (each transform alone flips them).
    # Removing exactly one YAML `...` terminator (each in turn) from them must be INVALID(incomplete_tap).
    for src in ("fault-assert", "fault-async-eof-assert"):
        src_out = run["results"][src]["stdout"]
        src_lines = src_out.splitlines(keepends=True)
        transforms[f"{src}-unmodified"] = src_out or None
        expected_t[f"{src}-unmodified"] = "KILLED"
        yaml_ends = [i for i, ln in enumerate(src_lines) if ln.strip() == "..."]
        if not yaml_ends:
            transforms[f"{src}-yaml-unterminated"] = None
            expected_t[f"{src}-yaml-unterminated"] = "INVALID(incomplete_tap)"
        for k, idx in enumerate(yaml_ends, 1):
            transforms[f"{src}-yaml-unterminated-{k}"] = "".join(src_lines[:idx] + src_lines[idx + 1:])
            expected_t[f"{src}-yaml-unterminated-{k}"] = "INVALID(incomplete_tap)"
        # R3 nested TAP: valid nesting stays KILLED; a wrong / missing nested plan or a footer `# fail`
        # that disagrees with the parsed failing points (sum kept consistent) is INVALID(incomplete_tap).
        shape = rmc.tap_structure(src_out) if src_out else None
        nested = nest_tap(src_out) if shape else None
        k_top = shape["top_level_points"] if shape else 0
        n_fail = shape["summary"].get("fail", 0) if shape else 0
        n_tests = shape["summary"].get("tests", 0) if shape else 0
        n_pass = shape["summary"].get("pass", 0) if shape else 0
        transforms[f"{src}-nested"] = nested
        expected_t[f"{src}-nested"] = "KILLED"
        transforms[f"{src}-nested-plan-wrong"] = replace_line(nested, f"    1..{k_top}", f"    1..{k_top + 1}")
        transforms[f"{src}-nested-plan-missing"] = replace_line(nested, f"    1..{k_top}", "")
        transforms[f"{src}-nested-fail-count"] = replace_line(
            replace_line(nested, f"# fail {n_fail + 1}", f"# fail {n_fail}"), f"# pass {n_pass}", f"# pass {n_pass + 1}")
        # Non-nested: one more failure in the footer than parsed points (tests raised too, sum consistent).
        transforms[f"{src}-fail-count"] = replace_line(
            replace_line(src_out or None, f"# fail {n_fail}", f"# fail {n_fail + 1}"), f"# tests {n_tests}", f"# tests {n_tests + 1}")
        for name in ("nested-plan-wrong", "nested-plan-missing", "nested-fail-count", "fail-count"):
            expected_t[f"{src}-{name}"] = "INVALID(incomplete_tap)"
    synthetic: dict[str, str] = {}
    for name, text in transforms.items():
        status = rmc.classify_nonzero_test_output(text, "", CMD, 1) if text is not None else "MISSING_INPUT"
        good = status == expected_t[name]
        if text is not None:
            synthetic[name] = text
        rows.append({"id": f"synthetic-{name}", "expected": expected_t[name], "status": status, "match": good})
        ok &= good
    for line in render_rows(rows, redact):
        emit(line)
    # Only rows whose expected status is KILLED (the real positive controls) may be KILLED.
    killed_faults = [r["id"] for r in rows if r["status"] == "KILLED" and r["expected"] != "KILLED"]
    write_evidence(ev, rows, synthetic, redact)
    leaks, marker_seen = leak_scan(canary, printed, ev)
    # impl-r1 P1 #5: one release summary line covering execution and redaction (gates.json summary_regex).
    emit(f"FAULT_CONTROLS_EXECUTED selected={len(selected) + len(transforms)} executed={len(rows)} "
         f"matched={sum(r['match'] for r in rows)} killed_faults={len(killed_faults)} ok={str(ok).lower()} "
         f"leaks={len(leaks)} marker_seen={str(marker_seen).lower()}")
    for where in leaks:
        emit(f"FAULT_CONTROLS_CANARY_LEAK where={where}", err=True)
    if not marker_seen:
        emit("FAULT_CONTROLS_CANARY_NOT_EXERCISED: no redaction marker in the evidence", err=True)
    emit(f"FAULT_CONTROLS_REDACTION leaks={len(leaks)} marker_seen={str(marker_seen).lower()}")
    return 0 if ok and not killed_faults and not leaks and marker_seen else 1


def main() -> int:
    try:
        return run_controls()
    except OSError:
        print("FAULT_CONTROLS_IO_ERROR: unable to access evidence or runner resources", file=sys.stderr)
    except Exception:
        print("FAULT_CONTROLS_INTERNAL_ERROR: unexpected controller failure", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
