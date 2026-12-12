#!/usr/bin/env python3
"""v2.0.9 D3: required-test manifest gate (fixed must-run IDs + skip allowlist).

The manifest (scripts/ci/required-tests.json) stores full test names only. It must cover, mechanically:
  (1) every --test-name-pattern selector in scripts/ci/linux-gate.sh,
  (2) every test named by a mutant test_cmd in scripts/ci/run-mutation-check.py
      (node --test-name-pattern selectors and unittest Class.method names),
  (3) LITERAL_REQUIRED below (the tests D3 made shim-robust).
Node selectors are expanded by running exactly the selector command the source uses; every selector must
match >= 1 test and every name it yields must be in the manifest. Against the full-suite run, each required
name must be a plain `ok` (missing, SKIP, TODO or `not ok` fails), every node SKIP must be allowlisted
with a reason, and the allowlist must not intersect the required names.

Usage:
  check-required-tests.py --node-tap FULL.tap --python-log PY.log   # gate mode (after the full run)
  check-required-tests.py --emit                                    # print the expanded source names
  check-required-tests.py --selftest                                # reverse samples, no test run
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[2]
MANIFEST = ROOT / "scripts" / "ci" / "required-tests.json"
LINUX_GATE = ROOT / "scripts" / "ci" / "linux-gate.sh"
MUTATION = ROOT / "scripts" / "ci" / "run-mutation-check.py"
SCHEMA = "gs-required-tests/1"
LITERAL_REQUIRED = (
    "Audit #13: no-flock lock paths (python3 fcntl.flock and hardened mkdir fallback) prevent concurrent "
    "entry and stale/alien clobber",
    "F7 a failed decompression is not stamped as exported and is retried",
)

TAP_POINT = re.compile(r"^\s*(not ok|ok) \d+(?: - (.*))?$")
PY_TEST = re.compile(r"^(test\w*) \(([\w.]+)\)")
PY_STATUS = re.compile(r"\.\.\. (ok|skipped\b.*|FAIL|ERROR|expected failure|unexpected success)$")


def split_tap_name(rest: str) -> tuple[str, str | None]:
    """Split `name # DIRECTIVE` on the first unescaped ` # `; unescape node's `\\#` and `\\\\`."""
    out, i, directive = [], 0, None
    while i < len(rest):
        ch = rest[i]
        if ch == "\\" and i + 1 < len(rest):
            out.append(rest[i + 1])
            i += 2
            continue
        if ch == "#" and (i == 0 or rest[i - 1] == " "):
            m = re.match(r"#\s*(SKIP|TODO)\b", rest[i:], re.IGNORECASE)
            directive = m.group(1).upper() if m else "OTHER"
            break
        out.append(ch)
        i += 1
    return "".join(out).strip(), directive


def parse_tap(text: str) -> dict[str, list[str]]:
    """name -> list of statuses (ok / not-ok / SKIP / TODO), every nesting level."""
    points: dict[str, list[str]] = {}
    for line in text.splitlines():
        m = TAP_POINT.match(line.rstrip("\r"))
        if not m or m.group(2) is None:
            continue
        name, directive = split_tap_name(m.group(2))
        status = directive if directive in ("SKIP", "TODO") else ("ok" if m.group(1) == "ok" else "not-ok")
        points.setdefault(name, []).append(status)
    return points


def parse_python_verbose(text: str) -> dict[str, list[str]]:
    """`Class.method` -> statuses from unittest -v output (status on the same or the next line)."""
    points: dict[str, list[str]] = {}
    lines = text.splitlines()
    for idx, line in enumerate(lines):
        m = PY_TEST.match(line)
        if not m:
            continue
        method, dotted = m.group(1), m.group(2).split(".")
        cls = dotted[-2] if dotted[-1] == method and len(dotted) >= 2 else dotted[-1]
        status = None
        for probe in lines[idx:idx + 2]:
            s = PY_STATUS.search(probe)
            if s:
                status = "ok" if s.group(1) == "ok" else ("SKIP" if s.group(1).startswith("skipped") else "not-ok")
                break
        points.setdefault(f"{cls}.{method}", []).append(status or "unknown")
    return points


def linux_gate_selectors() -> list[tuple[str, tuple[str, ...]]]:
    text = LINUX_GATE.read_text(encoding="utf-8").replace("\\\n", " ")
    out = []
    for line in text.splitlines():
        if line.lstrip().startswith("#"):
            continue
        m = re.search(r'--test-name-pattern="([^"]+)"', line)
        if m:
            files = tuple(re.findall(r"\b(test/[\w.-]+\.test\.mjs)\b", line))
            out.append((m.group(1), files))
    return out


def mutant_sources() -> tuple[list[tuple[str, tuple[str, ...]]], list[str]]:
    spec = importlib.util.spec_from_file_location("gs_rmc_required", MUTATION)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    selectors, unittest_names = [], []
    for mu in mod.MUTANTS:
        cmd = tuple(mu.test_cmd)
        pats = [a.split("=", 1)[1] for a in cmd if a.startswith("--test-name-pattern=")]
        files = tuple(a for a in cmd if a.endswith(".mjs"))
        if pats:
            selectors.append((pats[0], files))
        elif len(cmd) >= 3 and cmd[1].endswith(".test.py") and re.fullmatch(r"\w+\.\w+", cmd[2]):
            unittest_names.append(cmd[2])
    return selectors, unittest_names


def expand_selector(pattern: str, files: tuple[str, ...]) -> tuple[set[str], str | None]:
    proc = subprocess.run(["node", "--test", "--test-reporter=tap", f"--test-name-pattern={pattern}", *files],
                          cwd=ROOT, text=True, encoding="utf-8", errors="replace", capture_output=True, check=False)
    if proc.returncode != 0:
        return set(), f"selector run exited {proc.returncode}"
    return selector_names(parse_tap(proc.stdout)), None


def selector_names(points: dict[str, list[str]]) -> set[str]:
    """impl-r1 P1: keep TODO (and not-ok) names so a selected TODO must be in the manifest and then fails."""
    return {n for n, st in points.items() if "SKIP" not in st}


def collect_sources() -> tuple[dict[str, set[str]], list[str], list[str]]:
    gate_sel = linux_gate_selectors()
    mut_sel, unittest_names = mutant_sources()
    expanded: dict[str, set[str]] = {}
    errors = []
    for pattern, files in dict.fromkeys(gate_sel + mut_sel):
        key = f"{pattern} :: {' '.join(files)}"
        names, err = expand_selector(pattern, files)
        if err:
            errors.append(f"SELECTOR_ERROR {key}: {err}")
        expanded[key] = names
    return expanded, sorted(set(unittest_names)), errors


def evaluate(manifest: dict, expanded: dict[str, set[str]], unittest_names: list[str],
             node_points: dict[str, list[str]], py_points: dict[str, list[str]]) -> list[str]:
    problems = []
    if manifest.get("schema") != SCHEMA:
        problems.append(f"MANIFEST_SCHEMA expected {SCHEMA}")
    node_req = set(manifest.get("node", []))
    py_req = set(manifest.get("python", []))
    allow = manifest.get("skip_allowlist", [])
    allow_names = set()
    for entry in allow:
        if not isinstance(entry, dict) or not entry.get("name") or not str(entry.get("reason", "")).strip():
            problems.append(f"ALLOWLIST_ENTRY_INVALID {entry!r} (needs name and reason)")
            continue
        allow_names.add(entry["name"])
    for name in sorted(allow_names & (node_req | py_req)):
        problems.append(f"ALLOWLIST_INTERSECTS_REQUIRED {name}")
    for key, names in sorted(expanded.items()):
        if not names:
            problems.append(f"SELECTOR_EMPTY {key}")
        for name in sorted(names - node_req):
            problems.append(f"SOURCE_NOT_IN_MANIFEST {name} (from {key})")
    for name in LITERAL_REQUIRED:
        if name not in node_req:
            problems.append(f"SOURCE_NOT_IN_MANIFEST {name} (literal)")
    for name in unittest_names:
        if name not in py_req:
            problems.append(f"SOURCE_NOT_IN_MANIFEST {name} (mutant unittest)")
    for name in sorted(node_req):
        st = node_points.get(name)
        if not st:
            problems.append(f"REQUIRED_MISSING {name}")
        elif any(s != "ok" for s in st):
            problems.append(f"REQUIRED_NOT_OK {name} statuses={','.join(sorted(set(st)))}")
    for name in sorted(py_req):
        st = py_points.get(name)
        if not st:
            problems.append(f"REQUIRED_MISSING {name}")
        elif any(s != "ok" for s in st):
            problems.append(f"REQUIRED_NOT_OK {name} statuses={','.join(sorted(set(st)))}")
    for name, st in sorted(node_points.items()):
        if "SKIP" in st and name not in allow_names:
            problems.append(f"SKIP_NOT_ALLOWLISTED {name}")
    for name, st in sorted(py_points.items()):
        if "SKIP" in st and name not in allow_names:
            problems.append(f"SKIP_NOT_ALLOWLISTED {name}")
    return problems


def selftest() -> int:
    a, b1, b2, lit1, lit2 = "A gate", "V7-04-code-x", "V7-04-docs-x", *LITERAL_REQUIRED
    sk = "S skipped on purpose"
    base = {"schema": SCHEMA, "node": [a, b1, b2, lit1, lit2], "python": ["K.test_m"],
            "skip_allowlist": [{"name": sk, "reason": "needs a GUI"}]}
    expanded = {"^A :: f": {a}, "V7-04 :: g": {b1, b2}}
    node_ok = {a: ["ok"], b1: ["ok"], b2: ["ok"], lit1: ["ok"], lit2: ["ok"], sk: ["SKIP"]}
    py_ok = {"K.test_m": ["ok"]}

    def case(name, expect_fail, manifest=None, exp=None, node=None, py=None, uni=None):
        probs = evaluate(manifest or base, exp if exp is not None else expanded, uni if uni is not None else ["K.test_m"],
                         node if node is not None else node_ok, py if py is not None else py_ok)
        good = bool(probs) == expect_fail
        print(f"REQUIRED_TESTS_CONTROL {name} expect={'FAIL' if expect_fail else 'PASS'} "
              f"got={'FAIL' if probs else 'PASS'} {'MATCH' if good else 'MISMATCH'}")
        return good

    drop = lambda n: {**base, "node": [x for x in base["node"] if x != n]}  # noqa: E731
    results = [
        case("consistent", False),
        case("required-skipped", True, node={**node_ok, a: ["SKIP"]}),
        case("required-todo", True, node={**node_ok, a: ["TODO"]}),
        case("required-not-ok", True, node={**node_ok, a: ["not-ok"]}),
        case("required-renamed-missing", True, node={k: v for k, v in node_ok.items() if k != a} | {"A gate2": ["ok"]}),
        case("selector-one-of-two-unlisted", True, manifest=drop(b2)),
        case("selector-matches-zero", True, exp={**expanded, "^Z :: f": set()}),
        case("source-name-removed", True, manifest=drop(a)),
        case("literal-removed", True, manifest=drop(lit1)),
        case("unittest-removed", True, manifest={**base, "python": []}),
        case("unittest-skipped", True, py={"K.test_m": ["SKIP"]}),
        case("required-in-allowlist", True,
             manifest={**base, "skip_allowlist": base["skip_allowlist"] + [{"name": a, "reason": "x"}]}),
        case("allowlist-without-reason", True, manifest={**base, "skip_allowlist": [{"name": sk, "reason": " "}]}),
        case("unlisted-skip", True, node={**node_ok, "T new skip": ["SKIP"]}),
        case("selector-todo-not-dropped", True,
             exp={**expanded, "^A :: f": selector_names({a: ["ok"], "T todo": ["TODO"]})},
             node={**node_ok, "T todo": ["TODO"]}),
    ]
    tap = "\n".join(["TAP version 13", "ok 1 - Audit \\#13: x", "    ok 1 - child", "ok 2 - y # SKIP no zstd",
                     "not ok 3 - z", "ok 4 - w # TODO later"])
    parsed = parse_tap(tap)
    parse_ok = parsed == {"Audit #13: x": ["ok"], "child": ["ok"], "y": ["SKIP"], "z": ["not-ok"], "w": ["TODO"]}
    pyv = "test_a (__main__.K.test_a) ... ok\ntest_b (mod.K)\nDoc line ... skipped 'x'\ntest_c (mod.K.test_c) ... FAIL\n"
    py_parse_ok = parse_python_verbose(pyv) == {"K.test_a": ["ok"], "K.test_b": ["SKIP"], "K.test_c": ["not-ok"]}
    print(f"REQUIRED_TESTS_CONTROL tap-parser {'MATCH' if parse_ok else 'MISMATCH'}")
    print(f"REQUIRED_TESTS_CONTROL python-parser {'MATCH' if py_parse_ok else 'MISMATCH'}")
    mismatches = results.count(False) + (not parse_ok) + (not py_parse_ok)
    print(f"REQUIRED_TESTS_SELFTEST controls={len(results) + 2} mismatches={mismatches}")
    return 1 if mismatches else 0


def _force_utf8_stdio() -> None:
    """INV-16: test names are UTF-8 (Chinese titles); never let a cp1252 console garble or crash the report."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")


def main() -> int:
    _force_utf8_stdio()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--node-tap", type=pathlib.Path)
    ap.add_argument("--python-log", type=pathlib.Path)
    ap.add_argument("--emit", action="store_true")
    ap.add_argument("--selftest", action="store_true")
    args = ap.parse_args()
    if args.selftest:
        return selftest()
    expanded, unittest_names, errors = collect_sources()
    if args.emit:
        print(json.dumps({"node": sorted(set().union(*expanded.values()) | set(LITERAL_REQUIRED)),
                          "python": unittest_names, "selectors": {k: sorted(v) for k, v in expanded.items()},
                          "errors": errors}, ensure_ascii=False, indent=2))
        return 1 if errors else 0
    if args.node_tap is None or args.python_log is None:
        ap.error("gate mode needs --node-tap and --python-log")
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    node_points = parse_tap(args.node_tap.read_text(encoding="utf-8", errors="replace"))
    py_points = parse_python_verbose(args.python_log.read_text(encoding="utf-8", errors="replace"))
    problems = errors + evaluate(manifest, expanded, unittest_names, node_points, py_points)
    for p in problems:
        print(f"REQUIRED_TESTS_FAIL {p}", file=sys.stderr)
    if problems:
        return 1
    print(f"REQUIRED_TESTS_OK node={len(manifest['node'])} python={len(manifest['python'])} "
          f"selectors={len(expanded)} skip_allowlist={len(manifest.get('skip_allowlist', []))}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
