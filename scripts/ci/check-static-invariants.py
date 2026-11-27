#!/usr/bin/env python3
"""L1 static invariant gate for gitea-search-mcp (class-wide sibling audit).

Runs in <1s with zero third-party dependencies and mechanically locks every
structural invariant distilled across multi-round audits (v2.0.1–v2.0.4).
"""
from __future__ import annotations

import pathlib
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
SHELL_SCRIPTS = sorted((ROOT / "scripts").glob("*.sh")) + sorted((ROOT / "scripts" / "ci").glob("*.sh"))
PROD_PY = [ROOT / "bin" / "gts", *sorted((ROOT / "lib").glob("*.py")), *sorted((ROOT / "scripts").glob("*.py"))]
PROD_JS = [ROOT / "bin" / "mcp-server", ROOT / "src" / "index.js", *sorted((ROOT / "lib").glob("*.mjs")), *sorted((ROOT / "scripts").glob("*.mjs"))]


def rel(path: pathlib.Path) -> str:
    return path.relative_to(ROOT).as_posix()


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

    # INV-02: Every BASH_SOURCE[0] reference in shell scripts must guard unset stdin execution (:-$0).
    bare_bs_re = re.compile(r"\$\{BASH_SOURCE\[0\]\}")
    for sh in SHELL_SCRIPTS:
        text = sh.read_text(encoding="utf-8")
        if bare_bs_re.search(text):
            fail("INV-02", f"{rel(sh)}: bare ${{BASH_SOURCE[0]}} without :-$0 guard")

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

    # INV-06: No quadratic `-----BEGIN ... PRIVATE KEY-----.*?-----END` regex in production code.
    quad_pem_re = re.compile(r"-----BEGIN[^\n]*PRIVATE KEY[^\n]*\.\*\?-----END")
    for fp in PROD_PY + PROD_JS:
        if quad_pem_re.search(fp.read_text(encoding="utf-8")):
            fail("INV-06", f"{rel(fp)}: quadratic PRIVATE KEY.*?END regex (use linear-time block masker)")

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
        if "contextlib.closing(sqlite3.connect(" not in body:
            fail("INV-07", "lib/indexer.py: search_fts() must wrap sqlite3.connect() in contextlib.closing()")
    for fn_name in ("get_stats", "inspect_dsh_sessions_health", "run_doctor"):
        m = re.search(rf"def {fn_name}\([\s\S]*?(?=\ndef |\Z)", indexer_src)
        if not m or "contextlib.closing(sqlite3.connect(" not in m.group(0):
            fail("INV-07", f"lib/indexer.py: {fn_name}() must wrap sqlite3.connect() in contextlib.closing()")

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
                proc = subprocess.run([sh_bin, "-n", tf_path], capture_output=True, text=True, check=False)
                if proc.returncode != 0:
                    fail("INV-08", f"scripts/sync.sh: GITQ_ASKPASS failed POSIX sh -n: {proc.stderr.strip()}")
            finally:
                pathlib.Path(tf_path).unlink(missing_ok=True)

    # INV-09: scripts/audit-usage.mjs excludes read_file & sync_mirror from isZeroHit in all 3 transcript parsers.
    audit_src = (ROOT / "scripts" / "audit-usage.mjs").read_text(encoding="utf-8")
    for fn_name in ("parseT3Transcript", "parseDshSession", "parseCodexSession"):
        m = re.search(rf"function {fn_name}\([\s\S]*?(?=\n/\*\*|\nfunction |\Z)", audit_src)
        if not m or ("!== 'read_file'" not in m.group(0)) or ("!== 'sync_mirror'" not in m.group(0)):
            fail("INV-09", f"scripts/audit-usage.mjs: {fn_name}() must exclude read_file and sync_mirror from isZeroHit")

    # INV-10: bin/gts run_sync uses taskkill /t /f on Windows timeout, and no Bash function ends in bare [[ ... ]] && ...
    gts_src = (ROOT / "bin" / "gts").read_text(encoding="utf-8")
    if '"taskkill"' not in gts_src or '"/t"' not in gts_src:
        fail("INV-10", "bin/gts: run_sync() must use taskkill /t /f on Windows timeout")
    for sh in SHELL_SCRIPTS:
        lines = sh.read_text(encoding="utf-8").splitlines()
        for idx, line in enumerate(lines):
            if re.match(r"^\}\s*$", line) and idx > 0:
                prev = lines[idx - 1].strip()
                if re.match(r"^(\[\[|\[).+&&", prev) and "||" not in prev:
                    fail("INV-10", f"{rel(sh)}:{idx}: Bash function ends in unguarded conditional && (return-code leak)")

    return failures


def main() -> int:
    failures = check_invariants()
    if failures:
        for inv, msg in failures:
            print(f"FAIL [{inv}] {msg}", file=sys.stderr)
        print(f"STATIC_INVARIANTS_FAILED: {len(failures)} violation(s)", file=sys.stderr)
        return 1
    print(f"STATIC_INVARIANTS_OK: 10/10 invariants verified across {len(SHELL_SCRIPTS)} shell, {len(PROD_PY)} python, {len(PROD_JS)} js files")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
