#!/usr/bin/env python3
"""L1 static invariant gate for gitea-search-mcp (class-wide sibling audit).

Runs in seconds; INV-27 needs PyYAML (installed wherever this gate runs), everything else is stdlib and mechanically locks every
structural invariant distilled across multi-round audits (v0.1.1–v2.0.5).
"""
from __future__ import annotations

import ast
import hashlib
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile


def _force_utf8_stdio() -> None:
    for s in (sys.stdout, sys.stderr):
        if s is not None and hasattr(s, "reconfigure"):
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_force_utf8_stdio()

ROOT = pathlib.Path(__file__).resolve().parents[2]
SHELL_SCRIPTS = (
    sorted((ROOT / "scripts").glob("*.sh"))
    + sorted((ROOT / "scripts" / "ci").glob("*.sh"))
    + sorted((ROOT / "extras" / "clients").glob("*.sh"))
)
PS1_SCRIPTS = sorted((ROOT / "scripts").glob("*.ps1"))
PROD_PY = [
    ROOT / "bin" / "gts",
    ROOT / "gts_cli.py",
    *sorted((ROOT / "lib").glob("*.py")),
    *sorted((ROOT / "scripts").glob("*.py")),
    *sorted((ROOT / "scripts" / "ci").glob("*.py")),
]
PROD_JS = [ROOT / "bin" / "mcp-server", ROOT / "src" / "index.js", *sorted((ROOT / "lib").glob("*.mjs")), *sorted((ROOT / "scripts").glob("*.mjs"))]


def rel(path: pathlib.Path) -> str:
    return path.relative_to(ROOT).as_posix()


# ---------------------------------------------------------------------------------------------------------
# INV-27 (v2.0.9 W2): gate registry scripts/ci/gates.json <-> actual mounting.
# Pure functions over parsed inputs so test/gate-registry.test.py can feed reverse samples.
GATE_FEATURES = tuple(re.compile(p) for p in (
    r"scripts/ci/", r"scripts/check-", r"scripts/test-", r"scripts/collect-test-counts\.py", r"node --test",
    r"\bnpm test\b", r"\bnpm run test", r"python\S* -m unittest", r"python\S* test/", r"\bpytest\b", r"e2e",
    r"\bexit 1\b", r"\|\| exit", r"(?:^|[\s;&|(])test ", r"(?:^|\s)\[ ", r"(?:^|\s)\[\[ ", r"\bthrow\b",
    r"Write-Error", r"\$LASTEXITCODE",
))
PUBLISH_FEATURES = tuple(re.compile(p) for p in (
    r"\bnpm pack\b", r"\bnpm publish\b", r"\bgh release\b", r"^echo \"::notice::",
))
GATE_OK_LINE = re.compile(r'^\s*echo "GATE_OK id=([a-z0-9][a-z0-9-]*)"\s*$')


def workflow_steps(name: str, doc: dict) -> list[dict]:
    """Every step of a parsed workflow, keyed `<file>::<job>::<name | uses:<action> | run#<idx>>`."""
    out: list[dict] = []
    for job_id, job in (doc.get("jobs") or {}).items():
        seen: dict[str, int] = {}
        for idx, step in enumerate(job.get("steps") or []):
            label = step.get("name") or (f"uses:{step['uses'].split('@')[0]}" if "uses" in step else f"run#{idx}")
            seen[label] = seen.get(label, 0) + 1
            if seen[label] > 1:
                label = f"{label}#{seen[label]}"
            out.append({"key": f"{name}::{job_id}::{label}", "file": name, "job": job_id, "step": step,
                        "job_if": job.get("if"), "job_coe": job.get("continue-on-error")})
    return out


def _commands(run: str) -> list[str]:
    joined = run.replace("\\\n", " ")
    return [ln.strip() for ln in joined.splitlines() if ln.strip() and not ln.strip().startswith("#")]


def derive_class(entry: dict, registry: dict) -> str:
    """'gate' (must be gate:<id>), 'setup', 'publish', or 'unclassified' (must be registered as a gate)."""
    step = entry["step"]
    if "uses" in step:
        action = step["uses"].split("@")[0]
        if action in registry.get("setup_actions", []):
            return "setup"
        if entry["file"] == "release.yml" and action in registry.get("publish_actions", []):
            return "publish"
        return "gate"
    run = str(step.get("run", ""))
    if any(f.search(run) for f in GATE_FEATURES):
        return "gate"
    cmds = _commands(run)
    pats = [re.compile(p) for p in registry.get("setup_patterns", [])]
    if cmds and all(any(p.fullmatch(c) for p in pats) for c in cmds):
        return "setup"
    if entry["file"] == "release.yml" and any(f.search(c) for c in cmds for f in PUBLISH_FEATURES):
        return "publish"
    return "unclassified"


def check_gate_registry(registry: dict, workflows: dict[str, dict], linux_gate: str, testing_md: str,
                        ci_files: list[str], package_scripts: dict[str, str]) -> list[str]:
    errs: list[str] = []
    if registry.get("schema") != "gs-gates/1":
        errs.append("gates.json: schema must be gs-gates/1")
    for pat in registry.get("setup_patterns", []):
        if any(f.search(pat) for f in GATE_FEATURES):
            errs.append(f"setup_patterns entry contains a gate feature: {pat!r}")
    steps = [s for name, doc in sorted(workflows.items()) for s in workflow_steps(name, doc)]
    by_key = {s["key"]: s for s in steps}
    declared = registry.get("steps", {})
    # Bind reviewed shell bodies without trying to infer execution from shell text.
    run_bodies = {"scripts/ci/linux-gate.sh": linux_gate}
    for key, step in by_key.items():
        if declared.get(key, "").startswith("gate:") and "run" in step["step"]:
            run_bodies[key] = str(step["step"]["run"])
    reviewed_digests = registry.get("run_sha256", {})
    for key in sorted(run_bodies.keys() | reviewed_digests.keys()):
        if key not in run_bodies:
            errs.append(f"{key}: reviewed gate body no longer exists")
        elif hashlib.sha256(run_bodies[key].encode("utf-8")).hexdigest() != reviewed_digests.get(key):
            errs.append(f"{key}: gate body differs from its reviewed SHA-256")
    # Rule 0: two-way step coverage.
    for key in sorted(set(by_key) - set(declared)):
        errs.append(f"workflow step not registered: {key}")
    for key in sorted(set(declared) - set(by_key)):
        errs.append(f"registered step no longer exists: {key}")
    gates = {g.get("id"): g for g in registry.get("gates", [])}
    if len(gates) != len(registry.get("gates", [])):
        errs.append("duplicate gate id in gates.json")
    # Rule 0a: classification is re-derived from content.
    step_gate_ids: dict[str, str] = {}
    for key, cls in sorted(declared.items()):
        if key not in by_key:
            continue
        derived = derive_class(by_key[key], registry)
        if cls.startswith("gate:"):
            gid = cls[5:]
            if gid not in gates:
                errs.append(f"{key}: declared {cls} but no such gate id")
            step_gate_ids[key] = gid
        elif cls in ("setup", "publish"):
            if derived != cls:
                errs.append(f"{key}: declared {cls} but content classifies as {derived}")
        else:
            errs.append(f"{key}: unknown class {cls!r}")
    conditions = registry.get("conditions", {})
    lg_lines = [ln for ln in linux_gate.splitlines() if ln.strip() and not ln.lstrip().startswith("#")]
    has_set_e = re.search(r"^set -e(?:uo pipefail)?\s*$", linux_gate, re.M) is not None
    lg_ok_ids = {m.group(1) for ln in linux_gate.splitlines() if (m := GATE_OK_LINE.match(ln))}
    lg_registered: set[str] = set()
    manual_table = re.search(r"(?ms)^#+ 手动门禁\s*$(.*?)(?=^#+ |\Z)", testing_md)
    for gid, gate in sorted(gates.items()):
        entries = gate.get("entries") or []
        if not entries:
            errs.append(f"gate {gid}: no entries")
        for ent in entries:
            kind, fname = ent.get("kind"), ent.get("file")
            match = ent.get("match") or gate.get("script")
            if kind == "manual":
                if ent.get("stage") not in ("pr", "nightly", "release"):
                    errs.append(f"gate {gid}: manual entry needs stage pr|nightly|release")
                if manual_table is None or f"`{gid}`" not in manual_table.group(1):
                    errs.append(f"gate {gid}: manual gate missing from TESTING.md 手动门禁 table")
                continue
            if kind != "auto":
                errs.append(f"gate {gid}: entry kind must be auto|manual")
                continue
            if fname == "scripts/ci/linux-gate.sh":
                lg_registered.add(gid)
                if not has_set_e:
                    errs.append("scripts/ci/linux-gate.sh: missing set -e")
                if not match or not any(match in ln for ln in lg_lines):
                    errs.append(f"gate {gid}: {match!r} not on a non-comment line of linux-gate.sh")
                if ent.get("marker") != f"GATE_OK id={gid}":
                    errs.append(f"gate {gid}: linux-gate entry marker must be GATE_OK id={gid}")
                continue
            st = by_key.get(ent.get("step", ""))
            if st is None or st["file"] != fname:
                errs.append(f"gate {gid}: auto entry step {ent.get('step')!r} not found in {fname}")
                continue
            if declared.get(st["key"], "")[5:] != gid and not declared.get(st["key"], "").startswith("gate:"):
                errs.append(f"gate {gid}: hosting step {st['key']} is not registered as a gate step")
            run = str(st["step"].get("run", ""))
            if "uses" in st["step"] and match != st["step"]["uses"].split("@")[0]:
                errs.append(f"gate {gid}: uses-step entry must match its action")
            elif "run" in st["step"] and (not match or match not in run):
                errs.append(f"gate {gid}: {match!r} not in the run of {st['key']}")
            if st["step"].get("continue-on-error") or st["job_coe"]:
                errs.append(f"gate {gid}: {st['key']} (or its job) has continue-on-error")
            cond = " && ".join(str(c) for c in (st["job_if"], st["step"].get("if")) if c)
            if cond and conditions.get(st["key"]) != cond:
                errs.append(f"gate {gid}: condition of {st['key']} must be recorded verbatim in conditions")
            host_id = step_gate_ids.get(st["key"])
            if ent.get("marker") != f"GATE_OK id={host_id}":
                errs.append(f"gate {gid}: marker must be the hosting step marker GATE_OK id={host_id}")
            if "run" in st["step"] and f"GATE_OK id={host_id}" not in run:
                errs.append(f"{st['key']}: run does not print GATE_OK id={host_id}")
    # Every gate step is referenced by its own gate; linux-gate GATE_OK set equality.
    for key, gid in sorted(step_gate_ids.items()):
        if gid in gates and not any(e.get("step") == key for e in gates[gid].get("entries") or []):
            errs.append(f"{key}: gate {gid} has no entry for this step")
    for gid in sorted(lg_ok_ids - lg_registered):
        errs.append(f"linux-gate.sh prints GATE_OK id={gid} but no registered linux-gate entry")
    for gid in sorted(lg_registered - lg_ok_ids):
        errs.append(f"linux-gate entry {gid} has no GATE_OK line in linux-gate.sh")
    # Rule 3: every scripts/ci file is a gate script or a listed helper.
    scripts = {g.get("script") for g in gates.values() if g.get("script")}
    helpers = registry.get("helpers", [])
    for f in ci_files:
        if f not in scripts and not any(f == h or (h.endswith("/") and f.startswith(h)) for h in helpers):
            errs.append(f"{f}: not registered as a gate script or helper")
    # Rule 4: package.json test:* scripts that name a repo script.
    for name, cmd in sorted(package_scripts.items()):
        if name.startswith("test"):
            for path in re.findall(r"\bscripts/[\w./-]+", cmd):
                if path not in scripts and path not in helpers:
                    errs.append(f"package.json {name}: {path} not registered")
    return errs


def load_gate_registry_inputs() -> tuple:
    import json
    import yaml  # PyYAML: installed by every gate entry that runs this script (ci.yml, linux-gate.sh)
    registry = json.loads((ROOT / "scripts" / "ci" / "gates.json").read_text(encoding="utf-8"))
    workflows = {p.name: yaml.safe_load(p.read_text(encoding="utf-8"))
                 for p in sorted((ROOT / ".github" / "workflows").glob("*.yml"))}
    ci_files = sorted(rel(p) for p in (ROOT / "scripts" / "ci").rglob("*")
                      if p.is_file() and "__pycache__" not in p.parts)
    pkg = json.loads((ROOT / "package.json").read_text(encoding="utf-8")).get("scripts", {})
    return (registry, workflows, (ROOT / "scripts" / "ci" / "linux-gate.sh").read_text(encoding="utf-8"),
            (ROOT / "docs" / "dev" / "TESTING.md").read_text(encoding="utf-8"), ci_files, pkg)


def check_invariants() -> list[tuple[str, str]]:
    failures: list[tuple[str, str]] = []

    def fail(inv: str, msg: str) -> None:
        failures.append((inv, msg))

    # INV-01: Zero duplicate shell function definitions in production scripts.
    func_def_re = re.compile(r"^\s*(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\)\s*\{")
    for sh in SHELL_SCRIPTS:
        seen: dict[str, list[int]] = {}
        in_heredoc: str | None = None
        for lineno, line in enumerate(sh.read_text(encoding="utf-8").splitlines(), 1):
            if in_heredoc is not None:
                if line.strip() == in_heredoc:
                    in_heredoc = None
                continue
            hd = re.search(r"<<-?\s*['\"]?([A-Za-z_][A-Za-z0-9_]*)['\"]?", line)
            if hd:
                in_heredoc = hd.group(1)
            m = func_def_re.match(line)
            if m:
                seen.setdefault(m.group(1), []).append(lineno)
        for fn, lines in sorted(seen.items()):
            if len(lines) > 1:
                fail("INV-01", f"{rel(sh)}: duplicate shell function {fn}() at lines {lines}")

    # INV-02: Every BASH_SOURCE reference in shell scripts must guard unset stdin execution (:-$0).
    bare_bs_re = re.compile(r"\$BASH_SOURCE\b|\$\{BASH_SOURCE(?:\[(?:0|@|\*)\])?\}")
    for sh in SHELL_SCRIPTS:
        text = sh.read_text(encoding="utf-8")
        if bare_bs_re.search(text):
            fail("INV-02", f"{rel(sh)}: bare BASH_SOURCE without :-$0 guard")

    # INV-03: No direct Node zlib zstdDecompressSync / createZstdDecompress outside lib/zstd.mjs.
    raw_zstd_re = re.compile(r"\b(?:zstdDecompressSync|createZstdDecompress)\b")
    for js in PROD_JS:
        if js.resolve() == (ROOT / "lib" / "zstd.mjs").resolve():
            continue
        if raw_zstd_re.search(js.read_text(encoding="utf-8")):
            fail("INV-03", f"{rel(js)}: direct Node zlib zstd decompression outside lib/zstd.mjs")

    # INV-04: Read/search/index Git command constants must include --no-replace-objects.
    for fp, pattern in (
        (ROOT / "bin" / "gts", r'GN\s*=\s*\["git",\s*"--no-replace-objects"'),
        (ROOT / "lib" / "indexer.py", r'GN\s*=\s*\["git",\s*"--no-replace-objects"'),
        (ROOT / "lib" / "server.mjs", r"const GIT\s*=\s*\['git',\s*'--no-replace-objects'"),
    ):
        if not re.search(pattern, fp.read_text(encoding="utf-8")):
            fail("INV-04", f"{rel(fp)}: missing --no-replace-objects in canonical Git command constant")

    # INV-05: readFile default branch resolution must NOT use symbolic-ref --short HEAD.
    server_src = (ROOT / "lib" / "server.mjs").read_text(encoding="utf-8")
    if re.search(r"symbolic-ref['\",\s]+--short['\",\s]+HEAD", server_src):
        fail("INV-05", "lib/server.mjs: symbolic-ref --short HEAD risks same-name tag shadowing in read_file")

    # INV-06: No quadratic BEGIN/END PRIVATE KEY lazy regex in production code, and linear runtime on unclosed BEGIN floods.
    quad_pem_re = re.compile(r"-----BEGIN[^\n]*PRIVATE KEY[^\n]*(?:\.\*\?|\[\\s\\S\]\*\?|\[\\S\\s\]\*\?)-----END")
    self_path = pathlib.Path(__file__).resolve()
    for fp in PROD_PY + PROD_JS:
        if fp.resolve() == self_path:
            continue
        if quad_pem_re.search(fp.read_text(encoding="utf-8")):
            fail("INV-06", f"{rel(fp)}: quadratic PRIVATE KEY.*?/[\\s\\S]*?END regex (use linear-time block masker)")
    node_bin = shutil.which("node")
    probe_env = {**os.environ, "GITEA_REDACT_SECRETS": "1", "PYTHONDONTWRITEBYTECODE": "1"}
    if node_bin:
        pem_probe = subprocess.run(
            [
                node_bin,
                "--input-type=module",
                "-e",
                (
                    "import { performance } from 'node:perf_hooks'; "
                    "import { redactSecrets } from './lib/security.mjs'; "
                    "const s = ('-----BEGIN ' + 'PRIVATE KEY-----\\n').repeat(1500); "
                    "const t0 = performance.now(); const u0 = process.cpuUsage(); "
                    "const r = redactSecrets(s, { enabled: true }); "
                    "const cpuMs = (process.cpuUsage(u0).user + process.cpuUsage(u0).system) / 1000; const dt = performance.now() - t0; "
                    "if (r.count !== 1500) { console.error('unexpected_count=' + r.count); process.exit(1); } "
                    "if (cpuMs > 120 || dt > 1000) { console.error('slow_pem_cpu_ms=' + cpuMs.toFixed(1) + ' wall_ms=' + dt.toFixed(1)); process.exit(1); } "
                    "const tAuth = performance.now(); redactSecrets('\"Authorization\": \"Bearer ' + ' '.repeat(200000), { enabled: true }); "
                    "redactSecrets('\"Authorization\": \"Bearer' + '\\u00a0'.repeat(50000), { enabled: true }); "
                    "redactSecrets('C:' + '\\\\'.repeat(20000) + '\"', { enabled: true }); "
                    "redactSecrets('api_key: ' + '\\\\'.repeat(10000) + '\"' + '\\\\'.repeat(10000), { enabled: true }); "
                    "if (performance.now() - tAuth > 120) { console.error('slow_auth_or_bs_ms=' + (performance.now() - tAuth).toFixed(1)); process.exit(1); } "
                    "const y = redactSecrets('secret:\\n  api_key: supersecretvalue123456\\npassword:\\n  Hunter2LongValue9\\nblock_secret: |-\\n  BlockLineOne99\\n  BlockLineTwo88\\nAuthorization:\\n  Bearer multilinebearer9988', { enabled: true }); "
                    "if (y.text.includes('supersecretvalue123456') || y.text.includes('Hunter2LongValue9') || y.text.includes('BlockLineOne99') || y.text.includes('BlockLineTwo88') || y.text.includes('multilinebearer9988') || !y.text.includes('api_key: [SECRET_REDACTED:kv_secret]')) { console.error('yaml_swallow=' + y.text); process.exit(1); } "
                    "const b64 = redactSecrets('api_key: SYNTHETIC123=\\nGITHUB_TOKEN=dGVzdC1zZWNyZXQtMTIzNA==', { enabled: true }); "
                    "if (b64.text.includes('SYNTHETIC123=') || b64.text.includes('dGVzdC1zZWNyZXQtMTIzNA==') || b64.count !== 2) { console.error('b64=' + JSON.stringify(b64)); process.exit(1); } "
                    "const ej2 = JSON.stringify({ outer: JSON.stringify({ msg: JSON.stringify({ api_key: 'abc\"def123XYZsecret' }) }) }); "
                    "const ejRes = redactSecrets(ej2, { enabled: true }); "
                    "if (ejRes.text.includes('def123XYZsecret') || ejRes.count !== 1) { console.error('ej2=' + JSON.stringify(ejRes)); process.exit(1); } "
                    "const ej = redactSecrets('{\\\\\"api_key\\\\\": \\\\\"abc\\\\\\\\\\\\\"def123\\\\\", \\\\\"Authorization\\\\\": \\\\\"Bearer supersecretvalue123456,tailsecret99\\\\\"}', { enabled: true }); "
                    "if (ej.text.includes('def123') || ej.text.includes('supersecretvalue123456') || ej.text.includes('tailsecret99') || ej.count !== 2) { console.error('esc_json=' + JSON.stringify(ej)); process.exit(1); }"
                ),
            ],
            cwd=ROOT,
            env=probe_env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if pem_probe.returncode != 0:
            fail("INV-06", f"lib/security.mjs: redactSecrets quadratic or disabled on unclosed BEGIN flood ({pem_probe.stderr.strip()})")
    snip_probe = subprocess.run(
        [
            sys.executable,
            "-B",
            "-c",
            "\n".join([
                "import importlib.util, json, sys, time",
                "sys.path.insert(0, 'lib')",
                "import indexer",
                "doc = ('[SECRET_REDACTED:kv_secret] hitword ' * 3000) + ' password=real_probe_secret_998877'",
                "t0 = time.process_time(); w0 = time.monotonic()",
                "snip, cnt, _ = indexer.make_snippet(doc, ['real_probe_secret_998877', 'hitword'], return_meta=True)",
                "dt = (time.process_time() - t0) * 1000.0; wdt = (time.monotonic() - w0) * 1000.0",
                "assert 'real_probe_secret_998877' not in snip, snip",
                "assert dt < 200.0 and wdt < 1500.0, f'slow_make_snippet_cpu_ms={dt:.1f} wall_ms={wdt:.1f}'",
                "sp = importlib.util.spec_from_file_location('sei', 'scripts/session-export-incremental.py')",
                "sei = importlib.util.module_from_spec(sp); sp.loader.exec_module(sei)",
                "vecs = [('a_' * 8000) + 'x', (';' * 8000) + 'a;', ('-----BEGIN SYNTHETIC PRIVATE KEY-----\\n' * 500), '\"Authorization\": \"Bearer ' + (' ' * 16000), '\"Authorization\": \"Bearer' + ('\\u00a0' * 8000), 'C:' + ('\\\\' * 16000) + '\"', 'api_key: ' + ('\\\\' * 8000) + '\"' + ('\\\\' * 8000), '{\\\\\"api_key\\\\\": \\\\\"' + ('\\\\\\\\a' * 4000), 'api_key: \"' + ('api_key: \"' * 2000)]",
                "py_yaml, _, _ = indexer.redact_secrets_text('secret:\\n  api_key: supersecretvalue123456\\npassword:\\n  Hunter2LongValue9\\n- block_secret: |-\\n    BlockLineOne99\\n    BlockLineTwo88\\n  public_name: demo\\ninline_secret: FirstInlinePart1\\n  SecondInlinePart2\\nAuthorization:\\n  Bearer multilinebearer9988')",
                "assert 'supersecretvalue123456' not in py_yaml and 'Hunter2LongValue9' not in py_yaml and 'BlockLineOne99' not in py_yaml and 'BlockLineTwo88' not in py_yaml and 'FirstInlinePart1' not in py_yaml and 'SecondInlinePart2' not in py_yaml and 'public_name: demo' in py_yaml and 'multilinebearer9988' not in py_yaml and 'api_key: [SECRET_REDACTED:kv_secret]' in py_yaml, py_yaml",
                "py_b64, py_b64_cnt, _ = indexer.redact_secrets_text('api_key: SYNTHETIC123=\\nGITHUB_TOKEN=dGVzdC1zZWNyZXQtMTIzNA==')",
                "assert 'SYNTHETIC123=' not in py_b64 and 'dGVzdC1zZWNyZXQtMTIzNA==' not in py_b64 and py_b64_cnt == 2, (py_b64, py_b64_cnt)",
                "ej2 = json.dumps({'outer': json.dumps({'msg': json.dumps({'api_key': 'abc\"def123XYZsecret'})})})",
                "py_ej2, py_ej2_cnt, _ = indexer.redact_secrets_text(ej2)",
                "assert 'def123XYZsecret' not in py_ej2 and py_ej2_cnt == 1, (py_ej2, py_ej2_cnt)",
                "py_ej, py_ej_cnt, _ = indexer.redact_secrets_text('{\\\\\"api_key\\\\\": \\\\\"abc\\\\\\\\\\\\\"def123\\\\\", \\\\\"Authorization\\\\\": \\\\\"Bearer supersecretvalue123456,tailsecret99\\\\\"}')",
                "assert 'def123' not in py_ej and 'supersecretvalue123456' not in py_ej and 'tailsecret99' not in py_ej and py_ej_cnt == 2, (py_ej, py_ej_cnt)",
                "for mode in ('shared', 'fallback'):",
                "    if mode == 'fallback': sei._indexer = None",
                "    cov = sei.redact('{\"password\":\"ab12\", \"Authorization\": \"Bearer\\u00a0qtok,with;punct!\"} Authorization: Bearer\\u00a0unqtoken12,tail99} password=\\u00a0/sec/p1/p2 https://u:pw@example.com secret:\\n  api_key: yamlsubsecret99\\napi_key: SYNTHETIC123=\\nblock_secret: |-\\n  BlockLineOne99 {\\\\\"api_key\\\\\": \\\\\"escjsonsecret88\\\\\", \\\\\"Authorization\\\\\": \\\\\"Bearer escauthtoken77,part2secret\\\\\"}')",
                "    for leak in ('ab12', 'qtok', 'punct!', 'unqtoken12', 'tail99}', '/sec/p1/p2', ':pw@', 'yamlsubsecret99', 'SYNTHETIC123=', 'BlockLineOne99', 'escjsonsecret88', 'escauthtoken77', 'part2secret'):",
                "        assert leak not in cov, (mode, leak, cov)",
                "    for v in vecs:",
                "        tc = time.process_time(); tw = time.monotonic(); _ = sei.redact(v)",
                "        cms = (time.process_time() - tc) * 1000.0; wms = (time.monotonic() - tw) * 1000.0",
                "        assert cms < 50.0 and wms < 500.0, f'session_export_red10_{mode}_cpu_ms={cms:.1f} wall_ms={wms:.1f}'",
            ]),
        ],
        cwd=ROOT,
        env=probe_env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if snip_probe.returncode != 0:
        fail("INV-06", f"lib/indexer.py: make_snippet non-linear on dense redaction markers ({snip_probe.stderr.strip()})")

    # INV-07: lib/indexer.py sqlite3.connect safety & busy_timeout before _require_current_index in search_fts.
    indexer_src = (ROOT / "lib" / "indexer.py").read_text(encoding="utf-8")
    search_fts_m = re.search(r"def search_fts\([\s\S]*?\ndef get_stats\(", indexer_src)
    if not search_fts_m:
        fail("INV-07", "lib/indexer.py: unable to locate search_fts()")
    else:
        body = search_fts_m.group(0)
        bt_m = re.search(r"^\s*conn\.execute\([\"']PRAGMA busy_timeout", body, re.MULTILINE)
        req_m = re.search(r"^\s*_require_current_index\(", body, re.MULTILINE)
        if not bt_m or not req_m or bt_m.start() > req_m.start():
            fail("INV-07", "lib/indexer.py: search_fts() must set PRAGMA busy_timeout before _require_current_index()")
        if "contextlib.closing(sqlite3.connect(" not in body and "contextlib.closing(_connect_readonly_db(" not in body:
            fail("INV-07", "lib/indexer.py: search_fts() must wrap DB connection in contextlib.closing()")
    for fn_name in ("_existing_index_is_usable", "get_repos_metadata", "get_stats", "inspect_dsh_sessions_health", "run_doctor"):
        m = re.search(rf"def {fn_name}\([\s\S]*?(?=\ndef |\Z)", indexer_src)
        if not m or (
            "contextlib.closing(sqlite3.connect(" not in m.group(0)
            and "contextlib.closing(_connect_readonly_db(" not in m.group(0)
        ):
            fail("INV-07", f"lib/indexer.py: {fn_name}() must wrap DB connection in contextlib.closing()")
    for helper_rel in ("scripts/doctor-mcp.sh", "scripts/doctor-mcp.ps1"):
        helper_txt = (ROOT / helper_rel).read_text(encoding="utf-8-sig")
        if (
            "contextlib.closing(sqlite3.connect(" not in helper_txt
            and "contextlib.closing(_open_ro(" not in helper_txt
        ):
            fail("INV-07", f"{helper_rel}: embedded Python SQLite probe must use contextlib.closing(_open_ro(...))")

    # INV-08: sync.sh traps EXIT/INT/TERM on unified cleanup & embedded GITQ_ASKPASS passes POSIX sh -n.
    sync_src = (ROOT / "scripts" / "sync.sh").read_text(encoding="utf-8")
    for sig in ("EXIT", "INT", "TERM"):
        if not re.search(rf"^trap\s+'.*_cleanup_sync_resources.*'\s+{sig}\b", sync_src, re.MULTILINE):
            fail("INV-08", f"scripts/sync.sh: missing unified _cleanup_sync_resources trap for {sig}")
    askpass_m = re.search(r"<<'ASKPASS_EOF'[^\n]*\n([\s\S]*?)\nASKPASS_EOF\b", sync_src)
    if not askpass_m:
        fail("INV-08", "scripts/sync.sh: missing GITQ_ASKPASS heredoc")
    else:
        askpass_body = askpass_m.group(1)
        for bad_tok in ("[[", "((", "<<<", "source "):
            if bad_tok in askpass_body:
                fail("INV-08", f"scripts/sync.sh: Bashism {bad_tok!r} inside POSIX sh GITQ_ASKPASS heredoc")
        sh_bin = shutil.which("sh")
        if sh_bin:
            with tempfile.NamedTemporaryFile("w", suffix=".sh", delete=False, encoding="utf-8") as tf:
                tf.write(askpass_body + "\n")
                tf_path = tf.name
            try:
                proc = subprocess.run([sh_bin, "-n", tf_path], capture_output=True, text=True, encoding="utf-8", errors="replace", check=False)
                if proc.returncode != 0:
                    fail("INV-08", f"scripts/sync.sh: GITQ_ASKPASS failed POSIX sh -n: {proc.stderr.strip()}")
            finally:
                pathlib.Path(tf_path).unlink(missing_ok=True)

    # INV-09: scripts/audit-usage.mjs excludes read_file & sync_mirror from isZeroHit in all 4 parsers.
    audit_src = (ROOT / "scripts" / "audit-usage.mjs").read_text(encoding="utf-8")
    for fn_name in ("parseAuditLogs", "parseT3Transcript", "parseDshSession", "parseCodexSession"):
        m = re.search(rf"function {fn_name}\([\s\S]*?(?=\n/\*\*|\nfunction |\Z)", audit_src)
        if not m or ("!== 'read_file'" not in m.group(0)) or ("!== 'sync_mirror'" not in m.group(0)):
            fail("INV-09", f"scripts/audit-usage.mjs: {fn_name}() must exclude read_file and sync_mirror from isZeroHit")

    # INV-10: bin/gts run_sync uses taskkill /t /f on Windows timeout, graceful _terminate_sync_proc_posix on POSIX,
    # lib/server.mjs syncMirror sets gracefulCancelMs, and no Bash function ends in bare [[ ... ]] && ...
    gts_src = (ROOT / "bin" / "gts").read_text(encoding="utf-8")
    if '"taskkill"' not in gts_src or '"/t"' not in gts_src or "_terminate_sync_proc_posix" not in gts_src:
        fail("INV-10", "bin/gts: run_sync() must use taskkill /t /f on Windows and _terminate_sync_proc_posix() on POSIX")
    if re.search(r"_forward_term[\s\S]{0,200}?killpg\([^\n]*,\s*9\s*\)", gts_src):
        fail("INV-10", "bin/gts: _forward_term() must not send immediate SIGKILL (9) before sync.sh rollback completes")
    sync_mirror_m = re.search(r"async function syncMirror\([\s\S]*?\n\}", server_src)
    if not sync_mirror_m or "gracefulCancelMs:" not in sync_mirror_m.group(0):
        fail("INV-10", "lib/server.mjs: syncMirror() must pass gracefulCancelMs so cancellation sends SIGTERM before SIGKILL")
    for sh in SHELL_SCRIPTS:
        lines = sh.read_text(encoding="utf-8").splitlines()
        for idx, line in enumerate(lines):
            if re.match(r"^\}\s*$", line) and idx > 0:
                prev = lines[idx - 1].strip()
                if re.match(r"^(\[\[|\[).+&&", prev) and "||" not in prev:
                    fail("INV-10", f"{rel(sh)}:{idx}: Bash function ends in unguarded conditional && (return-code leak)")

    # INV-11: bin/gts uses NUL-delimited (-z) output for ls-tree and grep -l (prevents C-quoting/newline corruption).
    if re.search(r'"ls-tree",\s*"-r",\s*"--name-only"', gts_src):
        fail("INV-11", "bin/gts: ls-tree -r --name-only missing -z NUL delimiter")
    if re.search(r'"grep",\s*"-l",\s*"-I"', gts_src):
        fail("INV-11", "bin/gts: git grep -l missing -z NUL delimiter")

    # INV-12: DSH sessions/ traversal must not follow symlinks (dsh-session-health.mjs & indexer.py).
    health_src = (ROOT / "scripts" / "dsh-session-health.mjs").read_text(encoding="utf-8")
    scan_m = re.search(r"function scanSessionsDir\([\s\S]*?\n\}", health_src)
    if not scan_m or "withFileTypes: true" not in scan_m.group(0) or "statSync(" in scan_m.group(0):
        fail("INV-12", "scripts/dsh-session-health.mjs: scanSessionsDir() must use readdirSync(..., { withFileTypes: true }) instead of statSync")
    insp_m = re.search(r"def inspect_dsh_sessions_health\([\s\S]*?(?=\ndef |\Z)", indexer_src)
    if not insp_m or "follow_symlinks=False" not in insp_m.group(0):
        fail("INV-12", "lib/indexer.py: inspect_dsh_sessions_health() must use os.scandir(..., follow_symlinks=False)")

    # INV-13: No raw chunk.toString('utf8') inside .on('data') stream callbacks in production JS.
    raw_stream_decode_re = re.compile(r"\.on\(\s*['\"]data['\"][\s\S]{0,160}?chunk\.toString\(\s*['\"]utf-?8['\"]\s*\)")
    for js in PROD_JS:
        if raw_stream_decode_re.search(js.read_text(encoding="utf-8")):
            fail("INV-13", f"{rel(js)}: raw chunk.toString('utf8') in .on('data') callback risks U+FFFD splits")

    # INV-14: Every expandHome() helper in production JS handles both ~/ and Windows ~\\.
    for js in PROD_JS:
        js_txt = js.read_text(encoding="utf-8")
        fn_m = re.search(r"function expandHome\([\s\S]*?\n\}", js_txt)
        if fn_m and "~\\\\" not in fn_m.group(0):
            fail("INV-14", f"{rel(js)}: expandHome() must handle both ~/ and Windows ~\\\\")

    # INV-15: Bash 3.2 safety: no Bash 4+ mapfile/readarray/${var,,}, no unbraced $VAR before non-ASCII,
    # and guarded empty-array expansion in setup.sh / setup-macos.sh.
    bash4_re = re.compile(r"\b(?:mapfile|readarray)\b|\$\{[^}]*(?:,,|\^\^)\}")
    unbraced_utf8_re = re.compile(r"\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]")
    for sh in SHELL_SCRIPTS:
        for lineno, line in enumerate(sh.read_text(encoding="utf-8").splitlines(), 1):
            stripped = line.strip()
            if stripped.startswith("#"):
                continue
            if bash4_re.search(line):
                fail("INV-15", f"{rel(sh)}:{lineno}: Bash 4+ syntax incompatible with macOS Bash 3.2")
            if unbraced_utf8_re.search(line):
                fail("INV-15", f"{rel(sh)}:{lineno}: unbraced $VAR adjacent to non-ASCII character (Bash 3.2 hazard)")
            if "--no-overwrite-dir" in line:
                fail("INV-15", f"{rel(sh)}:{lineno}: GNU-only tar --no-overwrite-dir breaks macOS bsdtar")
    for sh_name in ("scripts/setup.sh", "scripts/setup-macos.sh"):
        sh_txt = (ROOT / sh_name).read_text(encoding="utf-8")
        if re.search(r'(?<!\+)"\$\{(?:_owner_items|FOUND|TARGETS|_valid_owners)\[@\]\}"', sh_txt):
            fail("INV-15", f"{sh_name}: unguarded empty-array expansion breaks Bash 3.2 under set -u")

    # INV-16: PowerShell UTF-8 BOM, no bin\\gts fallback, numeric Python3xx sort, empty-$gts guard,
    # and UTF-8 stdio reconfigure across all runnable & embedded Python entrypoints.
    for ps1 in PS1_SCRIPTS:
        raw = ps1.read_bytes()
        if not raw.startswith(b"\xef\xbb\xbf"):
            fail("INV-16", f"{rel(ps1)}: missing UTF-8 BOM required by Windows PowerShell 5.1")
        ps_txt = raw.decode("utf-8-sig")
        if re.search(r"Join-Path\s+\$RootDir\s+['\"]bin\\gts['\"]", ps_txt):
            fail("INV-16", f"{rel(ps1)}: must not fall back to unexecutable extensionless bin\\gts on Windows")
        if "Sort-Object Name -Descending" in ps_txt and "Python3" in ps_txt:
            fail("INV-16", f"{rel(ps1)}: Python3xx discovery must sort numerically, not lexicographically (Python39 > Python313)")
        if ps1.name == "doctor-mcp.ps1":
            if re.search(r"-not\s+\$mirrorRoot\s+-and\s+\(Test-Path\s+-LiteralPath\s+\$gts\b", ps_txt):
                fail("INV-16", "scripts/doctor-mcp.ps1: must guard $gts non-empty before Test-Path -LiteralPath $gts")
            if "reconfigure(" not in ps_txt:
                fail("INV-16", "scripts/doctor-mcp.ps1: embedded Python SQLite check must reconfigure UTF-8 stdio")
    if re.search(r"Python3\\d\+\$/i\.test\([\s\S]{0,120}?\.sort\(\)\s*\.reverse\(\)", server_src):
        fail("INV-16", "lib/server.mjs: Windows Python3xx discovery must sort numerically, not lexicographically")
    doc_sh_txt = (ROOT / "scripts" / "doctor-mcp.sh").read_text(encoding="utf-8")
    if "reconfigure(" not in doc_sh_txt:
        fail("INV-16", "scripts/doctor-mcp.sh: embedded Python SQLite check must reconfigure UTF-8 stdio")
    for py in PROD_PY:
        py_txt = py.read_text(encoding="utf-8")
        if ("__main__" in py_txt or py.name == "gts") and ("_force_utf8_stdio" not in py_txt and "reconfigure(" not in py_txt):
            fail("INV-16", f"{rel(py)}: runnable Python entrypoint missing UTF-8 stdio reconfigure()")
    for test_mjs in sorted((ROOT / "test").glob("*.mjs")):
        tm_txt = test_mjs.read_text(encoding="utf-8")
        if "sys.stdin.read(" in tm_txt:
            fail("INV-16", f"{rel(test_mjs)}: inline Python test helper must use sys.stdin.buffer.read().decode('utf-8') instead of cp1252-vulnerable sys.stdin.read()")
    for wf_yml in sorted((ROOT / ".github" / "workflows").glob("*.yml")):
        wf_txt = wf_yml.read_text(encoding="utf-8")
        if re.search(r"(?m)^\s+container:\s*$", wf_txt):
            fail("INV-16", f"{rel(wf_yml)}: avoid job-level container: on GitHub Actions (triggers sh -e dash default & Node 24 glibc mismatch); use docker run inside bash step")
    for py_any in sorted(ROOT.rglob("*.py")):
        if ".git" in py_any.parts or "node_modules" in py_any.parts:
            continue
        py_any_tree = ast.parse(py_any.read_text(encoding="utf-8"), filename=rel(py_any))
        for node in ast.walk(py_any_tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and isinstance(node.func.value, ast.Name) and node.func.value.id == "subprocess":
                kw_names = {k.arg for k in node.keywords if k.arg}
                if ("text" in kw_names or "universal_newlines" in kw_names) and "encoding" not in kw_names:
                    fail("INV-16", f"{rel(py_any)}:{node.lineno}: subprocess.{node.func.attr}(text=True) missing explicit encoding='utf-8' (cp1252 reader-thread crash)")

    # INV-17: Direct-checkout scripts exercised by the Ubuntu 20.04 Git-2.25 minimum-dependency CI job
    # (note: packaged pip distribution intentionally requires Python >= 3.10 per pyproject.toml & docs)
    # must not use Python 3.9+ removeprefix/removesuffix or unguarded PEP 604 `X | Y` annotations.
    py38_runtime = (
        ROOT / "bin" / "gts",
        ROOT / "gts_cli.py",
        ROOT / "lib" / "indexer.py",
        ROOT / "lib" / "config.py",
        ROOT / "lib" / "mirror_state.py",
        *sorted((ROOT / "scripts").glob("*.py")),
        ROOT / "scripts" / "doctor-mcp.sh",
    )
    for fp in py38_runtime:
        src_txt = fp.read_text(encoding="utf-8")
        if re.search(r"\.(?:removeprefix|removesuffix)\(", src_txt):
            fail("INV-17", f"{rel(fp)}: Python 3.9+ removeprefix/removesuffix breaks Ubuntu 20.04 Python 3.8 baseline CI")
        if fp.suffix == ".py" or fp.name == "gts":
            tree = ast.parse(src_txt, filename=rel(fp))
            has_future_ann = any(
                isinstance(n, ast.ImportFrom) and n.module == "__future__" and any(a.name == "annotations" for a in n.names)
                for n in tree.body
            )
            if not has_future_ann:
                for node in ast.walk(tree):
                    anns = []
                    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                        anns.extend([a.annotation for a in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs) if a.annotation])
                        if node.returns:
                            anns.append(node.returns)
                    elif isinstance(node, ast.AnnAssign) and node.annotation:
                        anns.append(node.annotation)
                    for ann in anns:
                        if any(isinstance(sub, ast.BinOp) and isinstance(sub.op, ast.BitOr) for sub in ast.walk(ann)):
                            fail("INV-17", f"{rel(fp)}: PEP 604 union annotation without __future__.annotations breaks Python 3.8")
                            break

    # INV-18: Every shell script that traps EXIT for temp/lock cleanup must also trap INT and TERM.
    for sh in SHELL_SCRIPTS:
        sh_txt = sh.read_text(encoding="utf-8")
        if re.search(r"^\s*trap\s+.+\s+EXIT\b", sh_txt, re.MULTILINE):
            if not re.search(r"^\s*trap\s+.+\s+INT\b", sh_txt, re.MULTILINE) or not re.search(r"^\s*trap\s+.+\s+TERM\b", sh_txt, re.MULTILINE):
                fail("INV-18", f"{rel(sh)}: traps EXIT without matching INT/TERM cleanup traps")

    # INV-19 (GS204-#1/#2): lib/indexer.py tracks policy_fp per repo in repo_heads and never wipes file_blobs in _build_index_locked.
    build_locked_m = re.search(r"def _build_index_locked\([\s\S]*?(?=\ndef |\Z)", indexer_src)
    if not build_locked_m:
        fail("INV-19", "lib/indexer.py: unable to locate _build_index_locked()")
    elif "DELETE FROM file_blobs" in build_locked_m.group(0):
        fail("INV-19", "lib/indexer.py: _build_index_locked() must not wipe file_blobs before per-repo reconciliation")
    if "policy_fp TEXT" not in indexer_src or (not build_locked_m or "index_exts_fp" in build_locked_m.group(0)):
        fail("INV-19", "lib/indexer.py: repo_heads must persist per-repo policy_fp instead of DB-global index_meta fingerprints")

    # INV-20 (GS204-#3 & SA-01a/b/c): sync.sh and import-local.sh pass exact --only-repos to lib/indexer.py on targeted/imported runs
    # and never use SIGPIPE-prone `| grep -q` / bare `#REFTABLE_B64#` / trailing `[ -n "$resolved" ] &&` in ref snapshot/preflight paths.
    import_src = (ROOT / "scripts" / "import-local.sh").read_text(encoding="utf-8")
    if "--only-repos" not in sync_src:
        fail("INV-20", "scripts/sync.sh: targeted -r sync must scope indexer.py with --only-repos")
    if "--only-repos" not in import_src or "--no-global-prune" not in import_src:
        fail("INV-20", "scripts/import-local.sh: local import must invoke indexer.py with --no-global-prune --only-repos")
    if (
        "bash -uo pipefail -c 'sync_one \"$@\"'" not in sync_src
        or "_sync_worker_trap" not in sync_src
        or '_SYNC_TXN_MODE="fetch"' not in sync_src
        or '_SYNC_TXN_MODE="clone"' not in sync_src
        or ".clone-stage-" not in sync_src
        or '_SYNC_TXN_DIR="$clone_stage_dir"' not in sync_src
        or "_publish_staged_clone" not in sync_src
        or 'mv "$clone_dest"' in sync_src
        or 'rm -rf "$d"' in sync_src
    ):
        fail("INV-20", "scripts/sync.sh: worker clone must stage into `.clone-stage-*`, publish via `_publish_staged_clone`, and never `rm -rf \"$d\"`")
    if (
        re.search(r"remote\s+add\b", import_src)
        or "config --replace-all remote.origin.url" not in import_src
        or "config --replace-all remote.origin.fetch '+refs/*:refs/*'" not in import_src
        or "config --replace-all --bool remote.origin.mirror true" not in import_src
        or "_restore_import_config" not in import_src
        or "_IMP_TXN_MODE" not in import_src
        or ".imp-clone-" not in import_src
        or '_IMP_TXN_DEST="$clone_stage_dir"' not in import_src
        or "_publish_staged_clone" not in import_src
        or 'mv "$clone_dest"' in import_src
        or 'rm -rf "$dest"' in import_src
    ):
        fail("INV-20", "scripts/import-local.sh: origin setup must use `config --replace-all`, stage clones into `.imp-clone-*`, publish via `_publish_staged_clone`, and never `rm -rf \"$dest\"`")
    for sh_rel, sh_body in (("scripts/sync.sh", sync_src), ("scripts/import-local.sh", import_src)):
        pub_m = re.search(r"_publish_staged_clone\(\)\s*\{[\s\S]*?\n\}", sh_body)
        if not pub_m:
            fail("INV-20", f"{sh_rel}: missing `_publish_staged_clone()` helper")
        else:
            pub_body = pub_m.group(0)
            if re.search(r"\bmv\b", pub_body):
                fail("INV-20", f"{sh_rel}: `_publish_staged_clone` must never invoke `mv` (BusyBox `mv` and gnulib `renameatu` fall back to non-exclusive `rename`)")
            for bad_call in ("fs.renameSync", "os.rename", "os.replace", "shutil.move", "libc.rename(", "libc.renameat("):
                if bad_call in pub_body:
                    fail("INV-20", f"{sh_rel}: `_publish_staged_clone` must never use non-exclusive `{bad_call}`")
            for req_tok in ("renamex_np", "renameat2", "MoveFileExW", "EXCL_OK", "EXCL_ERR", '_path_dev_ino "$src"', '"$dst_ino" = "$src_ino"'):
                if req_tok not in pub_body:
                    fail("INV-20", f"{sh_rel}: `_publish_staged_clone` missing required exclusive-rename token `{req_tok}`")
        if "&& printf '%s\\n' \"$resolved\"" in sh_body:
            fail("INV-20", f"{sh_rel}: `[ -n \"$resolved\" ] && printf` fails under pipefail when mirror has zero resolved refs")
        if "^(#REFTABLE_B64#|)$" in sh_body:
            fail("INV-20", f"{sh_rel}: bare `#REFTABLE_B64#` regex misclassifies empty reftable mirrors as populated")
        if re.search(r"tar\s+-C[^\n]*-cf\s+-\s+reftable[^\n]*\|\s*base64", sh_body):
            fail("INV-20", f"{sh_rel}: reftable snapshot must write tar to a verified temp file before base64 encoding")
        if "'ref: '*" in sh_body:
            fail("INV-20", f"{sh_rel}: `_read_direct_symref_file` must accept arbitrary whitespace (including tabs/none) after `ref:`")
        if re.search(r"pre_refs\"?\s*\|\s*grep\s+-[A-Za-z]*q", sh_body) or re.search(r"local_refs_snap\"?\s*\|\s*grep\s+-[A-Za-z]*q", sh_body):
            fail("INV-20", f"{sh_rel}: piping large ref lists into `grep -q` triggers SIGPIPE (141) under pipefail")
        if re.search(r"find\s+\"\$(?:gitdir|d)/refs\"[^\n]*\|\s*while\b", sh_body):
            fail("INV-20", f"{sh_rel}: piping `find .../refs` into `while` inside compound group masks `find` failures under `if !`")
        if not re.search(r"find\s+\"\$(?:gitdir|d)/refs\"\s+\\\(\s+-type\s+f\s+-o\s+-type\s+l\s+\\\)", sh_body):
            fail("INV-20", f"{sh_rel}: `find .../refs` must enumerate both `-type f` and `-type l` (legacy symlink-backed symrefs)")
        restore_m = re.search(r"_restore_(?:mirror|import)_refs\(\)\s*\{[\s\S]*?\n\}", sh_body)
        if not restore_m:
            fail("INV-20", f"{sh_rel}: missing _restore_*_refs() helper")
        else:
            restore_body = restore_m.group(0)
            for var_name in ("rt_b64", "direct_updates", "sym_pairs"):
                if not re.search(rf"^\s*{var_name}=[^\n]*\|\|", restore_body, re.MULTILINE):
                    fail("INV-20", f"{sh_rel}: `{var_name}=$(...)` inside _restore_*_refs must fail closed with `||` (errexit is disabled under `if !`)")
            if not re.search(r"^\s*to_delete=\"?\$\([\s\S]*?\n\s*\)\"?\s*\|\|", restore_body, re.MULTILINE):
                fail("INV-20", f"{sh_rel}: `to_delete=$(...)` inside _restore_*_refs must fail closed with `||` (errexit is disabled under `if !`)")

    # INV-21 (GS204-#5): bin/gts must frame git grep -n -z via _stream_grep_nz, never line-splitting _stream.
    search_repo_m = re.search(r"def search_repo\([\s\S]*?(?=\ndef |\Z)", gts_src)
    if not search_repo_m or "_stream_grep_nz(" not in search_repo_m.group(0):
        fail("INV-21", "bin/gts: search_repo() must frame git grep -n -z with _stream_grep_nz()")
    content_branch_m = re.search(r'if a\.mode == "content":([\s\S]*?)elif a\.mode == "path":', gts_src)
    if content_branch_m and "_stream(" in content_branch_m.group(1):
        fail("INV-21", "bin/gts: content search mode must not split git grep -z output with LF _stream()")

    # INV-22 (GS204-#7): Read-only FTS/metadata entrypoints must not create state/ directories and must use _connect_readonly_db
    # with eager page-1 PRAGMA schema_version probing (catches deferred WAL -shm OperationalError on read-only mounts).
    ro_helper_m = re.search(r"def _connect_readonly_db\([\s\S]*?(?=\ndef |\Z)", indexer_src)
    if (
        not ro_helper_m
        or "PRAGMA schema_version" not in ro_helper_m.group(0)
        or "?immutable=1" not in ro_helper_m.group(0)
        or '"locked"' not in ro_helper_m.group(0)
    ):
        fail("INV-22", "lib/indexer.py: _connect_readonly_db() must eagerly probe PRAGMA schema_version, guard locked DBs, and fall back to ?immutable=1")
    for fn_name in ("get_repos_metadata", "search_fts", "get_stats", "run_doctor"):
        m = re.search(rf"def {fn_name}\([\s\S]*?(?=\ndef |\Z)", indexer_src)
        if not m or "get_db_path(mirror_root, create_dir=False)" not in m.group(0) or "_connect_readonly_db(" not in m.group(0):
            fail("INV-22", f"lib/indexer.py: {fn_name}() must use get_db_path(..., create_dir=False) and _connect_readonly_db()")
    for fn_name in ("_existing_index_is_usable", "inspect_dsh_sessions_health"):
        m = re.search(rf"def {fn_name}\([\s\S]*?(?=\ndef |\Z)", indexer_src)
        if not m or "_connect_readonly_db(" not in m.group(0):
            fail("INV-22", f"lib/indexer.py: {fn_name}() must open SQLite via _connect_readonly_db()")
    indexer_tree = ast.parse(indexer_src, filename="lib/indexer.py")
    for fn_node in indexer_tree.body:
        if not isinstance(fn_node, ast.FunctionDef) or fn_node.name == "_connect_readonly_db":
            continue
        has_ro_call = any(
            isinstance(sub, ast.Call)
            and isinstance(sub.func, ast.Name)
            and sub.func.id == "_connect_readonly_db"
            for sub in ast.walk(fn_node)
        )
        if not has_ro_call:
            continue
        guarded = False
        for try_node in (n for n in ast.walk(fn_node) if isinstance(n, ast.Try)):
            call_in_try = any(
                isinstance(sub, ast.Call)
                and isinstance(sub.func, ast.Name)
                and sub.func.id == "_connect_readonly_db"
                for stmt in try_node.body
                for sub in ast.walk(stmt)
            )
            if not call_in_try:
                continue
            for handler in try_node.handlers:
                htype_src = ast.unparse(handler.type) if handler.type is not None else "BaseException"
                if any(tok in htype_src for tok in ("sqlite3.Error", "Exception", "BaseException")):
                    guarded = True
                    break
            if guarded:
                break
        if not guarded:
            fail(
                "INV-22",
                f"lib/indexer.py: {fn_node.name}() calls _connect_readonly_db() without catching sqlite3.Error/Exception",
            )
    snap_m = re.search(r"def _snapshot_immutable_sigs\([\s\S]*?(?=\nclass |\ndef |\Z)", indexer_src)
    if not snap_m or "os.fstat(" not in snap_m.group(0) or "O_NOFOLLOW" not in snap_m.group(0):
        fail("INV-22", "lib/indexer.py: _snapshot_immutable_sigs() must fstat and read from a single O_NOFOLLOW regular-file descriptor")
    for helper_rel in ("scripts/doctor-mcp.sh", "scripts/doctor-mcp.ps1"):
        htxt = (ROOT / helper_rel).read_text(encoding="utf-8-sig")
        if "locked" not in htxt or "?immutable=1" not in htxt:
            fail("INV-22", f"{helper_rel}: _open_ro() must re-raise locked/busy errors before ?immutable=1 fallback")
        if "os.fstat(" not in htxt or "O_NOFOLLOW" not in htxt:
            fail("INV-22", f"{helper_rel}: _snap_sigs() must fstat and read from a single O_NOFOLLOW regular-file descriptor")
        if "except Exception:\n        if c is not None:\n            c.close()\n        raise" not in htxt:
            fail("INV-22", f"{helper_rel}: _open_ro() must close mode=ro handle on non-OperationalError (e.g. corrupt DatabaseError)")

    # INV-23 (v2.0.4 RC24 + R2): Repo-local `.venv` discovery must anchor strictly to trusted server/script root
    # (never cwd or MIRROR_ROOT), revalidate cached `.venv` CLIs, validate full `.venv/lib` chains,
    # guard piped `bash -s` in respawn-mcp.sh, and forbid predictable `/tmp/...$$` dirs.
    venv_fn_m = re.search(r"function resolveTrustedRepoVenv\([\s\S]*?\n\}", server_src)
    if not venv_fn_m:
        fail("INV-23", "lib/server.mjs: missing resolveTrustedRepoVenv() helper")
    else:
        venv_fn_body = venv_fn_m.group(0)
        if "process.cwd" in venv_fn_body or "MIRROR_ROOT" in venv_fn_body:
            fail("INV-23", "lib/server.mjs: resolveTrustedRepoVenv() must never read untrusted process.cwd() or MIRROR_ROOT")
        for req_tok in ("isSymbolicLink()", "0o022"):
            if req_tok not in (venv_fn_body + server_src[:venv_fn_m.start()]):
                fail("INV-23", f"lib/server.mjs: resolveTrustedRepoVenv() missing `{req_tok}` trust-boundary check")
    if "isCachedSearchCliValid(" not in server_src or "redactSecretsByLine(" not in server_src:
        fail("INV-23", "lib/server.mjs: must revalidate cached .venv CLIs via isCachedSearchCliValid() and use redactSecretsByLine() on blobs")
    cfg_py_src = (ROOT / "lib" / "config.py").read_text(encoding="utf-8")
    if "def resolve_trusted_venv_details(" not in cfg_py_src or "def is_trusted_venv_interpreter(" not in cfg_py_src:
        fail("INV-23", "lib/config.py: must define canonical resolve_trusted_venv_details() and is_trusted_venv_interpreter()")
    if "_is_trusted_venv_path(posix_lib)" not in indexer_src:
        fail("INV-23", "lib/indexer.py: _get_jieba() must validate intermediate .venv/lib via _is_trusted_venv_path()")
    for sh_rel in (
        "scripts/quickstart-local.sh",
        "scripts/import-local.sh",
        "extras/clients/render-configs.sh",
        "scripts/sync.sh",
        "scripts/doctor-mcp.sh",
        "scripts/onboarding.sh",
    ):
        stxt = (ROOT / sh_rel).read_text(encoding="utf-8")
        if "resolve_trusted_venv_details" not in stxt or "GITEA_VENV_PATH" not in stxt:
            fail("INV-23", f"{sh_rel}: must validate `.venv` via shared resolve_trusted_venv_details and wire `GITEA_VENV_PATH`")
    for ps_rel in ("scripts/doctor-mcp.ps1", "scripts/onboarding.ps1"):
        ptxt = (ROOT / ps_rel).read_text(encoding="utf-8-sig")
        if "Test-TrustedRepoVenv" not in ptxt or "ReparsePoint" not in ptxt or "site-packages" not in ptxt or "GITEA_VENV_PATH" not in ptxt:
            fail("INV-23", f"{ps_rel}: must guard `.venv` & `site-packages` via Test-TrustedRepoVenv (ReparsePoint check) and wire `GITEA_VENV_PATH`")
    respawn_txt = (ROOT / "scripts" / "respawn-mcp.sh").read_text(encoding="utf-8")
    if "IS_PIPED_STDIN" not in respawn_txt:
        fail("INV-23", "scripts/respawn-mcp.sh: must reject piped `bash -s` invocations lacking explicit target directory")
    for sh in SHELL_SCRIPTS:
        stxt = sh.read_text(encoding="utf-8")
        for lineno, ln in enumerate(stxt.splitlines(), 1):
            if ln.lstrip().startswith("#"):
                continue
            if re.search(r"(?:/tmp|/var/tmp|/dev/shm|/run/lock)/[A-Za-z0-9_.*-]*(?:\$\$(?![A-Za-z0-9_])|\$\{?BASHPID\}?(?![A-Za-z0-9_]))", ln) and "XXXXXX" not in ln:
                fail("INV-23", f"{rel(sh)}:{lineno}: predictable PID path in sticky temp directory")
    for stripped_py in ("lib/vector_chunker.py", "lib/vector_indexer.py"):
        if (ROOT / stripped_py).exists():
            fail("INV-23", f"{stripped_py}: offline vector indexer must stay decoupled outside gitea-search-mcp")
    for vec_js in ("lib/vector-embed.mjs", "lib/vector-store.mjs"):
        vp = ROOT / vec_js
        if vp.exists():
            vtxt = vp.read_text(encoding="utf-8")
            fetch_calls = list(re.finditer(r"\bfetch\s*\([^;]*?\{([\s\S]*?)\}\s*\)", vtxt))
            if not fetch_calls or any("redirect: 'error'" not in m.group(1) for m in fetch_calls):
                fail("INV-23", f"{vec_js}: every HTTP fetch(...) call must pass redirect: 'error' to block SSRF/credential redirects")
    rrf_p = ROOT / "lib" / "vector-rrf.mjs"
    if rrf_p.exists():
        rrf_txt = rrf_p.read_text(encoding="utf-8")
        if r"${repo}\0${ref}\0${p}" not in rrf_txt:
            fail("INV-23", "lib/vector-rrf.mjs: canonicalDocKey() must merge on 3D `owner/repo\\0ref\\0path`")
    win_py_fb_m = re.search(r"function resolveWindowsPythonFallback\([\s\S]*?\n\}\r?\n", server_src)
    if not win_py_fb_m or "isTrustedBundledGtsScript(" not in win_py_fb_m.group(0):
        fail("INV-23", "lib/server.mjs: resolveWindowsPythonFallback() must verify bundled bin/gts via isTrustedBundledGtsScript()")
    probe_win_py_m = re.search(r"function probeTrustedWinPython\([\s\S]*?\n\}\r?\n", server_src)
    if not probe_win_py_m or "WindowsApps" not in probe_win_py_m.group(0):
        fail("INV-23", "lib/server.mjs: probeTrustedWinPython() must skip Microsoft Store WindowsApps python aliases")

    mut_script = ROOT / "scripts" / "ci" / "run-mutation-check.py"
    if mut_script.exists():
        import importlib.util
        mut_spec = importlib.util.spec_from_file_location("_gts_mutation_defs", mut_script)
        if mut_spec and mut_spec.loader:
            mut_mod = importlib.util.module_from_spec(mut_spec)
            sys.modules["_gts_mutation_defs"] = mut_mod
            try:
                mut_spec.loader.exec_module(mut_mod)
                for mut in getattr(mut_mod, "MUTANTS", ()):
                    mut_fp = ROOT / mut.rel_path
                    if not mut_fp.exists():
                        fail("INV-23", f"scripts/ci/run-mutation-check.py [{mut.id}]: missing file {mut.rel_path}")
                        continue
                    mut_cnt = mut_fp.read_text(encoding="utf-8").count(mut.target)
                    if mut_cnt != 1:
                        fail("INV-23", f"scripts/ci/run-mutation-check.py [{mut.id}]: target match count={mut_cnt} in {mut.rel_path} (expected 1)")
                    for cmd_part in mut.test_cmd:
                        if (cmd_part.startswith("test/") or cmd_part.startswith("scripts/")) and not (ROOT / cmd_part).exists():
                            fail("INV-23", f"scripts/ci/run-mutation-check.py [{mut.id}]: missing test_cmd path {cmd_part}")
            finally:
                sys.modules.pop("_gts_mutation_defs", None)

    # INV-27 (v2.0.9 W2): every workflow step and gate is registered in scripts/ci/gates.json and mounted as declared.
    try:
        inputs = load_gate_registry_inputs()
    except Exception as exc:  # missing PyYAML, unreadable or invalid registry: fail closed
        fail("INV-27", f"cannot load gate registry inputs: {type(exc).__name__}: {exc}")
    else:
        for msg in check_gate_registry(*inputs):
            fail("INV-27", msg)

    return failures


def main() -> int:
    failures = check_invariants()
    if failures:
        for inv, msg in failures:
            print(f"FAIL [{inv}] {msg}", file=sys.stderr)
        print(f"STATIC_INVARIANTS_FAILED: {len(failures)} violation(s)", file=sys.stderr)
        return 1
    print(f"STATIC_INVARIANTS_OK: 24/24 invariants verified across {len(SHELL_SCRIPTS)} shell, {len(PS1_SCRIPTS)} ps1, {len(PROD_PY)} python, {len(PROD_JS)} js files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
