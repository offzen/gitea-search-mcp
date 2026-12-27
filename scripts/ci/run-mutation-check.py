#!/usr/bin/env python3
"""Targeted mutation testing harness for core security & correctness modules.

Copies the repository into an isolated temporary directory (never touching the
live checkout), applies curated security/correctness mutants one by one across
core JS/Python/Shell/PowerShell modules (`lib/config.mjs`, `lib/security.mjs`,
`lib/indexer.py`, `lib/server.mjs`, `lib/vector-rrf.mjs`, `bin/gts`,
`scripts/sync.sh`, `scripts/import-local.sh`, `scripts/dsh-session-health.mjs`,
`scripts/doctor-mcp.ps1`, `scripts/audit-usage.mjs`, and
`scripts/session-export-incremental.py`), and verifies that the targeted test
suite kills every mutant via assertion failure.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time


def _force_utf8_stdio() -> None:
    for s in (sys.stdout, sys.stderr):
        if s is not None and hasattr(s, "reconfigure"):
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_force_utf8_stdio()

ROOT = Path(__file__).resolve().parents[2]
PY = sys.executable


@dataclass(frozen=True)
class Mutant:
    id: str
    rel_path: str
    target: str
    replacement: str
    test_cmd: tuple[str, ...]
    description: str


MUTANTS: tuple[Mutant, ...] = (
    Mutant(
        id="M1-W1-WRAP-CAP",
        rel_path="lib/mcp-response.mjs",
        target="if (isSearch && Buffer.byteLength(response.text) > maxSearchBytes) {",
        replacement="if (false && isSearch && Buffer.byteLength(response.text) > maxSearchBytes) {",
        test_cmd=("node", "--test", "--test-name-pattern=oversized error response is capped", "test/search-budget.test.mjs"),
        description="Remove the final MCP search response byte cap",
    ),
    Mutant(
        id='M1-SPLIT1',
        rel_path="lib/server.mjs",
        target="import { expandHome } from './path-utils.mjs';",
        replacement="import { expandHome } from './path-utils.mjs';\nimport { createRequire as mk } from 'node:module'; const req = mk(import.meta.url); req('child_process');",
        test_cmd=("node", "--test", "--test-name-pattern=^M1 structure", "test/m1-structure.test.mjs"),
        description='Introduce a parsed structure counterexample M1-SPLIT1',
    ),
    Mutant(
        id='M1-SPLIT2',
        rel_path="lib/server.mjs",
        target="import { expandHome } from './path-utils.mjs';",
        replacement="import { expandHome } from './path-utils.mjs';\nconst contentKey = 'content'; const bypassOutlet = { [contentKey]: [] };",
        test_cmd=("node", "--test", "--test-name-pattern=^M1 structure", "test/m1-structure.test.mjs"),
        description='Introduce a parsed structure counterexample M1-SPLIT2',
    ),
    Mutant(
        id='M1-SPLIT3',
        rel_path="lib/server.mjs",
        target="import { expandHome } from './path-utils.mjs';",
        replacement="import { expandHome } from './path-utils.mjs';\nconst clipLine2 = (line, max) => truncateUtf8(line, max).toString('utf8');",
        test_cmd=("node", "--test", "--test-name-pattern=^M1 structure", "test/m1-structure.test.mjs"),
        description='Introduce a parsed structure counterexample M1-SPLIT3',
    ),
    Mutant(
        id='M1-SPLIT4',
        rel_path="lib/server.mjs",
        target="import { expandHome } from './path-utils.mjs';",
        replacement="import { expandHome } from './path-utils.mjs';\nconst combineSignals = () => null;",
        test_cmd=("node", "--test", "--test-name-pattern=^M1 structure", "test/m1-structure.test.mjs"),
        description='Introduce a parsed structure counterexample M1-SPLIT4',
    ),
    Mutant(
        id="M1-R7",
        rel_path="lib/line-clipping.mjs",
        target="if (whole) return null;",
        replacement="if (false) return null;",
        test_cmd=("node", "--test", "--test-name-pattern=^R7", "test/m1-r7-line-clipping.test.mjs", "test/search-budget.test.mjs"),
        description="Allow a multi-byte suggestion line to be partially clipped",
    ),
    Mutant(
        id="M1-I1",
        rel_path="lib/security.mjs",
        target="if (CREDENTIAL_ENV_KEYS_UPPER.has(credentialKey) || /(?:_TOKEN|_API_KEY)$/.test(credentialKey)) continue;",
        replacement="if (CREDENTIAL_ENV_KEYS_UPPER.has(credentialKey) && /(?:_TOKEN|_API_KEY)$/.test(credentialKey)) continue;",
        test_cmd=("node", "--test", "test/m1-credential-suffix.test.mjs", "test/c11-readonly-env.test.mjs"),
        description="Stop filtering suffix credential variables from read-only children",
    ),
    Mutant(
        id="M1-I3",
        rel_path="lib/config.mjs",
        target="maxLineKey && sMaxLine === 'env' && maxLineBytes < 200",
        replacement="maxLineKey && sMaxLine === 'env' && maxLineBytes < 1",
        test_cmd=("node", "--test", "test/m1-line-byte-minimum.test.mjs"),
        description="Remove the 200-byte minimum for configured search lines",
    ),
    Mutant(
        id="M1-I4",
        rel_path="lib/server.mjs",
        target="env: stripCredentialEnv(process.env, isWin),",
        replacement="env: process.env,",
        test_cmd=("node", "--test", "--test-name-pattern=^I-4 ", "test/m1-helper-process-env.test.mjs"),
        description="Pass credentials to ps/taskkill helper processes",
    ),
    Mutant(
        id="M1-I2",
        rel_path="lib/endpoint-url.mjs",
        target="if (s.includes('#')) {",
        replacement="if (false && s.includes('#')) {",
        test_cmd=("node", "--test", "test/m1-url-validator.test.mjs", "test/vector-config.test.mjs", "test/vector-search.test.mjs"),
        description="Permit URL fragments through the shared endpoint validator",
    ),
    Mutant(
        id="GS206-FTS",
        rel_path="lib/indexer.py",
        target='if scanned > diag_scan_limit:',
        replacement='if False:',
        test_cmd=(PY, "test/fts-result-contract.test.py", "FtsResultContractTest.test_two_term_diagnostics_bound_sensitive_scan"),
        description="Treat truncated sensitive-path diagnostics as definitive",
    ),
    Mutant(
        id="GS206-CIRCUIT",
        rel_path="lib/vector-circuit.mjs",
        target="(halfOpen && started < state.openUntil)",
        replacement="false",
        test_cmd=("node", "--test", "--test-name-pattern=401 opens immediately", "test/vector-circuit.test.mjs"),
        description="Allow new attempts during vector cooldown",
    ),
    # ── lib/security.mjs ──
    Mutant(
        id="SEC-01",
        rel_path="lib/security.mjs",
        target="if (SENSITIVE_EXT_RE.test(base) || ARCHIVE_EXT_RE.test(base)) return true;",
        replacement="if (SENSITIVE_EXT_RE.test(base) && ARCHIVE_EXT_RE.test(base)) return true;",
        test_cmd=("node", "--test", "test/property-invariants.test.mjs", "test/security-guard.test.mjs"),
        description="Weaken sensitive/archive extension check from OR to AND",
    ),
    Mutant(
        id="SEC-02",
        rel_path="lib/security.mjs",
        target="if (SAFE_TEMPLATE_SUFFIX_RE.test(base)) return false;",
        replacement="if (false && SAFE_TEMPLATE_SUFFIX_RE.test(base)) return false;",
        test_cmd=("node", "--test", "test/property-invariants.test.mjs", "test/security-guard.test.mjs"),
        description="Disable safe template suffix exemption (.example/.template)",
    ),
    Mutant(
        id="SEC-03",
        rel_path="lib/security.mjs",
        target="if (SENSITIVE_PATH_RE.test(normalized)) return true;",
        replacement="if (false && SENSITIVE_PATH_RE.test(normalized)) return true;",
        test_cmd=("node", "--test", "test/property-invariants.test.mjs", "test/security-guard.test.mjs"),
        description="Disable path-aware credential denylist (.aws/credentials, .docker/config.json)",
    ),
    Mutant(
        id="SEC-04",
        rel_path="lib/security.mjs",
        target="if (/[+=]/.test(trimmed)) return false;",
        replacement="if (false && /[+=]/.test(trimmed)) return false;",
        test_cmd=("node", "--test", "test/property-invariants.test.mjs", "test/v203-postfix-audit.test.mjs"),
        description="Disable base64-with-slash guard in looksLikeFilesystemPath",
    ),
    # ── lib/indexer.py ──
    Mutant(
        id="IDX-01",
        rel_path="lib/indexer.py",
        target="    if atomic_full:\n        previous_corrupt = _retain_other_owners(conn, db_path, owners)",
        replacement="    if atomic_full:\n        previous_corrupt = False",
        test_cmd=(PY, "test/property-indexer-state.test.py"),
        description="Skip preserving other owners during scoped full rebuild",
    ),
    Mutant(
        id="IDX-02",
        rel_path="lib/indexer.py",
        target="                        if not mode_row or str(mode_row[0]).lower() != \"wal\":\n                            # Upgrading a non-WAL DB respects busy_timeout and fails boundedly\n                            # when a DELETE-mode reader holds a shared lock, preventing backup()\n                            # from retrying SQLITE_BUSY indefinitely.\n                            live.execute(\"PRAGMA journal_mode=WAL;\")\n                        # Pre-verify write-lock availability under busy_timeout before backup().\n                        live.execute(\"BEGIN IMMEDIATE\")\n                        live.rollback()",
        replacement="                        pass",
        test_cmd=(PY, "test/owner-qualified-repos.test.py", "OwnerQualifiedReposTest.test_scoped_full_build_fails_boundedly_on_locked_delete_mode_reader"),
        description="Remove WAL upgrade & bounded write-lock precheck before conn.backup(live)",
    ),
    Mutant(
        id="IDX-03",
        rel_path="lib/indexer.py",
        target="        if _is_sqlite_locked_error(exc):\n            raise IndexReadError(",
        replacement="        if False and _is_sqlite_locked_error(exc):\n            raise IndexReadError(",
        test_cmd=(PY, "test/property-indexer-state.test.py"),
        description="Treat locked DB as corrupt instead of failing closed",
    ),
    Mutant(
        id="IDX-04",
        rel_path="lib/indexer.py",
        target="    tree_entries = get_tree_entries(gitdir, head_commit, exts)",
        replacement="    tree_entries = get_tree_entries(gitdir, ref, exts)",
        test_cmd=(PY, "test/property-indexer-state.test.py"),
        description="Unpin index_repo tree traversal from head_commit back to ref name",
    ),
    # ── lib/server.mjs ──
    Mutant(
        id="SRV-01",
        rel_path="lib/server.mjs",
        target="  if (a.include_tags) args.push('--include-tags');",
        replacement="  if (false && a.include_tags) args.push('--include-tags');",
        test_cmd=("node", "--test", "--test-name-pattern=v2.0.4 search", "test/audit-203-core.test.mjs"),
        description="Drop include_tags argument forwarding from MCP search_code",
    ),
    Mutant(
        id="SRV-02",
        rel_path="lib/server.mjs",
        target="  if (/^[-/.]/.test(ref) || /[/.]$/.test(ref)) return false;",
        replacement="  if (/^[/.]/.test(ref) || /[/.]$/.test(ref)) return false;",
        test_cmd=("node", "--test", "--test-name-pattern=Audit #16|option", "test/audit-203-core.test.mjs", "test/v203-regressions.test.mjs"),
        description="Allow leading '-' in validRef (option-injection guard)",
    ),
    Mutant(
        id="SRV-03",
        rel_path="lib/server.mjs",
        target="  if (a.branch) args.push(`--branch=${a.branch}`);",
        replacement="  if (false && a.branch) args.push(`--branch=${a.branch}`);",
        test_cmd=("node", "--test", "--test-name-pattern=v2.0.4 search", "test/audit-203-core.test.mjs"),
        description="Drop branch filter forwarding from MCP search_code",
    ),
    # ── bin/gts ──
    Mutant(
        id="GTS-01",
        rel_path="bin/gts",
        target="        elif target_type not in (\"commit\", \"tree\"):\n            continue",
        replacement="        elif False:\n            continue",
        test_cmd=("node", "--test", "--test-name-pattern=v2.0.4 search", "test/audit-203-core.test.mjs"),
        description="Stop skipping non-tree blob tags in search_repo",
    ),
    Mutant(
        id="GTS-02",
        rel_path="bin/gts",
        target="            if peeled_oid and peeled_type and peeled_type != \"tag\":\n                target_oid, target_type = peeled_oid, peeled_type",
        replacement="            if False:\n                target_oid, target_type = peeled_oid, peeled_type",
        test_cmd=("node", "--test", "--test-name-pattern=v2.0.4 search", "test/audit-203-core.test.mjs"),
        description="Disable zero-rev-parse annotated tag peeling",
    ),
    # ── Class-Wide Sibling Audit mutants (SA-M01..SA-M05) ──
    Mutant(
        id="SA-M01",
        rel_path="lib/server.mjs",
        target="    const r = await runLimited('git', [...GIT.slice(1), `--git-dir=${d}`, 'symbolic-ref', 'HEAD'], { signal: ctx.signal, timeoutMs: 30000 });\n    const symBad = childFailure(r, 'read_file');\n    if (symBad) return symBad;\n    const fullRef = (r.out || '').trim();\n    if (r.code === 0 && fullRef.startsWith('refs/heads/') && validRef(fullRef)) {\n      resolveRef = fullRef;\n      ref = fullRef.slice('refs/heads/'.length);\n    }",
        replacement="    const r = await runLimited('git', [...GIT.slice(1), `--git-dir=${d}`, 'symbolic-ref', '--short', 'HEAD'], { signal: ctx.signal, timeoutMs: 30000 });\n    const fullRef = (r.out || '').trim();\n    if (r.code === 0 && validRef(fullRef)) {\n      resolveRef = fullRef;\n      ref = fullRef;\n    }",
        test_cmd=("node", "--test", "--test-name-pattern=SA-01", "test/sibling-audit-invariants.test.mjs"),
        description="Revert read_file default ref from full refs/heads/* back to ambiguous --short",
    ),
    Mutant(
        id="SA-M02",
        rel_path="scripts/session-export-incremental.py",
        target="                text = _indexer._mask_private_key_blocks(text)",
        replacement="                pass",
        test_cmd=("node", "--test", "--test-name-pattern=SA-02", "test/sibling-audit-invariants.test.mjs"),
        description="Bypass linear-time PEM/PGP private-key block masking in session exporter",
    ),
    Mutant(
        id="SA-M03",
        rel_path="lib/indexer.py",
        target="            conn.execute(\"PRAGMA busy_timeout=2000;\")\n            _require_current_index(conn)",
        replacement="            _require_current_index(conn)\n            conn.execute(\"PRAGMA busy_timeout=2000;\")",
        test_cmd=(PY, "scripts/ci/check-static-invariants.py"),
        description="Move _require_current_index before PRAGMA busy_timeout in search_fts",
    ),
    Mutant(
        id="SA-M04",
        rel_path="scripts/audit-usage.mjs",
        target="        rec.isZeroHit = rec.tool !== 'read_file' && rec.tool !== 'sync_mirror' && detectZeroHitFromText(outStr);",
        replacement="        rec.isZeroHit = rec.tool !== 'sync_mirror' && detectZeroHitFromText(outStr);",
        test_cmd=("node", "--test", "--test-name-pattern=SA-06", "test/sibling-audit-invariants.test.mjs"),
        description="Drop read_file exclusion from Codex isZeroHit classifier",
    ),
    Mutant(
        id="SA-M05",
        rel_path="scripts/sync.sh",
        target="trap '_cleanup_sync_resources; exit 143' TERM",
        replacement="# disabled TERM cleanup trap",
        test_cmd=("node", "--test", "--test-name-pattern=SA-04", "test/sibling-audit-invariants.test.mjs"),
        description="Remove SIGTERM cleanup trap in sync.sh (leaks askpass and lock dir on cancel)",
    ),
    # ── Pre-v2.0.1 Expanded Sibling Audit mutants (SA-M06..SA-M09) ──
    Mutant(
        id="SA-M06",
        rel_path="bin/gts",
        target='            cmd = git_cmd + ["ls-tree", "-r", "-z", "--name-only", oid]\n            out, cap, error = _stream_nul(cmd, 200000, "ls-tree")',
        replacement='            cmd = git_cmd + ["ls-tree", "-r", "--name-only", oid]\n            out, cap, error = _stream(cmd, 200000, "ls-tree")',
        test_cmd=("node", "--test", "--test-name-pattern=SA-11", "test/sibling-audit-invariants.test.mjs"),
        description="Revert bin/gts path mode ls-tree -z back to line-delimited C-quoted output",
    ),
    Mutant(
        id="SA-M07",
        rel_path="scripts/dsh-session-health.mjs",
        target="    if (!projEnt.isDirectory()) continue;",
        replacement="    if (!fs.statSync(path.join(sessionsRoot, projEnt.name)).isDirectory()) continue;",
        test_cmd=("node", "--test", "--test-name-pattern=SA-12", "test/sibling-audit-invariants.test.mjs"),
        description="Revert dsh-session-health.mjs directory scan back to symlink-following statSync",
    ),
    Mutant(
        id="SA-M08",
        rel_path="scripts/session-export-incremental.py",
        target="                elif isinstance(msg, str):\n                    text = msg\n            if isinstance(c, list):\n                # 仅提取最终文本块",
        replacement="            if isinstance(c, list):\n                # 仅提取最终文本块",
        test_cmd=("node", "--test", "--test-name-pattern=SA-18", "test/sibling-audit-invariants.test.mjs"),
        description="Drop string data.message handling for assistant/message in session exporter",
    ),
    Mutant(
        id="SA-M09",
        rel_path="scripts/dsh-session-health.mjs",
        target="      if (DatabaseSyncCtor) {\n        db = new DatabaseSyncCtor(sqPath);\n        db.exec('PRAGMA busy_timeout = 5000');\n        rows = db.prepare('SELECT id, revision FROM persisted_sessions').all();\n      } else {",
        replacement="      try {\n        if (!DatabaseSyncCtor) throw new Error('missing');\n        db = new DatabaseSyncCtor(sqPath);\n        db.exec('PRAGMA busy_timeout = 5000');\n        rows = db.prepare('SELECT id, revision FROM persisted_sessions').all();\n      } catch {",
        test_cmd=("node", "--test", "--test-name-pattern=SA-19", "test/sibling-audit-invariants.test.mjs"),
        description="Swallow node:sqlite schema errors and mask behind sqlite3-cli fallback",
    ),
    # ── Follow-up Cross-Audit mutants (SA-M10..SA-M14) ──
    Mutant(
        id="SA-M10",
        rel_path="scripts/audit-usage.mjs",
        target="        isZeroHit: tool !== 'read_file' && tool !== 'sync_mirror' && rec.hits === 0,",
        replacement="        isZeroHit: tool !== 'sync_mirror' && rec.hits === 0,",
        test_cmd=("node", "--test", "--test-name-pattern=SA-24", "test/sibling-audit-invariants.test.mjs"),
        description="Drop read_file exclusion from Layer-1 parseAuditLogs isZeroHit classifier",
    ),
    Mutant(
        id="SA-M11",
        rel_path="lib/server.mjs",
        target="          .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));",
        replacement="          .sort()\n          .reverse();",
        test_cmd=(PY, "scripts/ci/check-static-invariants.py"),
        description="Revert Windows Python3xx discovery sort back to lexicographic (Python39 > Python313)",
    ),
    Mutant(
        id="SA-M12",
        rel_path="scripts/doctor-mcp.ps1",
        target="if (-not $mirrorRoot -and $gts -and (Test-Path -LiteralPath $gts -PathType Leaf)) {",
        replacement="if (-not $mirrorRoot -and (Test-Path -LiteralPath $gts -PathType Leaf)) {",
        test_cmd=(PY, "scripts/ci/check-static-invariants.py"),
        description="Remove empty-$gts guard before Test-Path -LiteralPath $gts in doctor-mcp.ps1",
    ),
    Mutant(
        id="SA-M13",
        rel_path="scripts/doctor-mcp.ps1",
        target="import contextlib, os, pathlib, sqlite3, sys\nfor _s in (sys.stdout, sys.stderr):\n    if _s is not None and hasattr(_s, 'reconfigure'):\n        try:\n            _s.reconfigure(encoding='utf-8', errors='replace')\n        except Exception:\n            pass\n",
        replacement="import contextlib, os, pathlib, sqlite3, sys\n",
        test_cmd=("node", "--test", "--test-name-pattern=SA-20/22/23", "test/sibling-audit-invariants.test.mjs"),
        description="Remove UTF-8 stdio reconfigure from doctor-mcp.ps1 embedded Python (cp1252 crash)",
    ),
    Mutant(
        id="SA-M14",
        rel_path="bin/gts",
        target='            for name in (r[0], r[1], r[0][len("refs/heads/"):] if r[0].startswith("refs/heads/") else r[0])',
        replacement='            for name in (r[0], r[1], r[0].removeprefix("refs/heads/"))',
        test_cmd=(PY, "scripts/ci/check-static-invariants.py"),
        description="Reintroduce Python 3.9+ str.removeprefix() into Ubuntu 20.04 Python 3.8 runtime path",
    ),
    # ── GS204 Audit Remediation mutants (GS204-M01..GS204-M06) ──
    Mutant(
        id="GS204-M01",
        rel_path="lib/indexer.py",
        target="    if not force and head_commit and prev_row and prev_row[0] == head_commit and prev_row[1] == policy_fp:",
        replacement="    if not force and head_commit and prev_row and prev_row[0] == head_commit:",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #1/#2", "test/gs204-audit.test.mjs"),
        description="Ignore per-repo policy_fp on unchanged-HEAD fast skip in index_repo",
    ),
    Mutant(
        id="GS204-M02",
        rel_path="lib/indexer.py",
        target="            if only_set:\n                only_lower = {item.lower() for item in only_set}\n                repos = [r for r in all_r if f\"{owner}/{r}\" in only_set or f\"{owner}/{r}\".lower() in only_lower]",
        replacement="            if False and only_set:\n                repos = all_r",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #3", "test/gs204-audit.test.mjs"),
        description="Disable exact --only-repos repository scoping during targeted sync indexing",
    ),
    Mutant(
        id="GS204-M03",
        rel_path="lib/indexer.py",
        target="    red_doc, doc_cnt, doc_rules = redact_secrets_text(work)",
        replacement="    red_doc, doc_cnt, doc_rules = _mask_private_key_blocks(work), 0, []",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #4", "test/gs204-audit.test.mjs"),
        description="Skip full-document single-line secret redaction before snippet windowing/highlighting",
    ),
    Mutant(
        id="GS204-M04",
        rel_path="lib/server.mjs",
        target="    const hitMeta = blobRed.lineHits.get(start);\n    if (hitMeta) {\n      redCount += hitMeta.count;\n      for (const id of hitMeta.rules) allRules.add(id);\n    }\n    const lineBudget = Math.max(1, MAX_READ_BYTES - prefixBytes);\n    body = truncateUtf8(redactedAllLines[start], lineBudget).toString('utf8');",
        replacement="    const lineBudget = Math.max(1, MAX_READ_BYTES - prefixBytes);\n    const rawPrefix = truncateUtf8(allLines[start], lineBudget).toString('utf8');\n    const lateRed = redactSecrets(rawPrefix, { enabled: sec.redactSecrets });\n    body = lateRed.text;",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #4", "test/gs204-audit.test.mjs"),
        description="Truncate oversized single line before redactSecrets in read_file",
    ),
    Mutant(
        id="GS204-M05",
        rel_path="bin/gts",
        target='                out, cap, error = _stream_grep_nz(cmd, oid, per_cap, "grep", ok_rcs=(0, 1))',
        replacement='                out, cap, error = [split_grep(x, oid) for x in _stream(cmd, per_cap, "grep", ok_rcs=(0, 1))[0]], False, None',
        test_cmd=(PY, "scripts/ci/check-static-invariants.py"),
        description="Revert git grep -n -z framing back to LF-splitting _stream()",
    ),
    Mutant(
        id="GS204-M06",
        rel_path="lib/indexer.py",
        target="                                hit_cnt = hit_counts.get(c_doc_id, 0)\n                                if hit_cnt >= 2:",
        replacement="                                hit_cnt = hit_counts.get(c_doc_id, 0)\n                                if hit_cnt >= 1:",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #6", "test/gs204-audit.test.mjs"),
        description="Weaken FTS bounded OR fallback threshold from >=2 matched terms to >=1",
    ),
    Mutant(
        id="RC2-M01",
        rel_path="lib/security.mjs",
        target="      curLine = e.line;\n      curCol = e.end;",
        replacement="      curLine = e.line + 1;\n      curCol = 0;",
        test_cmd=("node", "--test", "--test-name-pattern=Multi-dim v2.0.4 RC2", "test/gs204-audit.test.mjs"),
        description="Skip second PEM BEGIN marker sharing a line with previous END marker",
    ),
    Mutant(
        id="RC2-M02",
        rel_path="lib/security.mjs",
        target="  if (trimmedCtrl.includes('\\\\')) {\n    const posixView = trimmedCtrl.replace(/^\\/+/, '').replace(/\\/+$/, '');\n    if (isSensitiveNormalizedView(posixView)) return true;\n  }",
        replacement="  if (false && trimmedCtrl.includes('\\\\')) {\n    return true;\n  }",
        test_cmd=("node", "--test", "--test-name-pattern=Multi-dim v2.0.4 RC2", "test/gs204-audit.test.mjs"),
        description="Drop POSIX literal-backslash sensitive-path denylist view (.env.prod\\notes.md)",
    ),
    Mutant(
        id="RC2-M03",
        rel_path="lib/indexer.py",
        target="        if tok == \"*\" and merged and not merged[-1].endswith(\"*\"):\n            merged[-1] = merged[-1] + \"*\"",
        replacement="        if False:\n            pass",
        test_cmd=("node", "--test", "--test-name-pattern=GS204 #6|Multi-dim v2.0.4 RC2", "test/gs204-audit.test.mjs"),
        description="Break standalone '*' prefix reattachment after jieba tokenization",
    ),
    Mutant(
        id="SA01-M01",
        rel_path="lib/indexer.py",
        target="    except (sqlite3.Error, OSError) as exc:\n        if _is_sqlite_locked_error(exc):",
        replacement="    except () as exc:\n        if _is_sqlite_locked_error(exc):",
        test_cmd=("node", "--test", "--test-name-pattern=SA01-03 audit closure", "test/gs204-audit.test.mjs"),
        description="Drop sqlite3.Error/locked handler in get_stats (--fts-stats / --stats)",
    ),
    Mutant(
        id="RC4-M01",
        rel_path="lib/indexer.py",
        target="        self.last_truncated = was_truncated",
        replacement="        self.last_truncated = False",
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Drop explicit truncation marker on >500 KiB blobs in BlobReader.read()",
    ),
    Mutant(
        id="RC4-M02",
        rel_path="lib/server.mjs",
        target="    if (typeof a.repo !== 'string') {",
        replacement="    if (false && typeof a.repo !== 'string') {",
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Allow non-string sync_mirror({ repo: false/null/0 }) to bypass INVALID_REPO guard",
    ),
    Mutant(
        id="RC4-M03",
        rel_path="bin/gts",
        target='            if is_clipped:\n                rec["clipped"] = True\n                if oid:',
        replacement='            if False and is_clipped:\n                rec["clipped"] = True\n                if oid:',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Drop clipped marker and commit_oid on >64 KiB commit subjects in fmt_json()",
    ),
    Mutant(
        id="RC8-M01",
        rel_path="lib/indexer.py",
        target="                        verified_complete = (not explicit_trunc) and _body_matches_blob_oid(clean_snip, blob_sha)",
        replacement="                        verified_complete = (not explicit_trunc) and (len(clean_snip.encode(\"utf-8\")) < MAX_FILE_BYTES - 4)",
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Revert legacy FTS blob OID completeness verification back to MAX_FILE_BYTES - 4 byte-length heuristic",
    ),
    Mutant(
        id="RC8-M02",
        rel_path="scripts/sync.sh",
        target='      if ! _restore_mirror_refs "$d" "$local_refs_snap" "$prev_sym_head" "$prev_head_oid"; then\n        _safe_fetch_out="${_safe_fetch_out};ROLLBACK_FAILED"\n      fi',
        replacement="      true",
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Skip pre-fetch ref snapshot rollback when non-atomic remote update --prune fails",
    ),
    Mutant(
        id="RC9-M01",
        rel_path="scripts/sync.sh",
        target='      git --git-dir="$gitdir" symbolic-ref "$snap_ref" "$snap_sym" >/dev/null 2>&1 || rb_rc=1',
        replacement='      true',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Drop symbolic-ref restoration during sync.sh failed-fetch rollback",
    ),
    Mutant(
        id="RC18-M01",
        rel_path="scripts/import-local.sh",
        target='    _IMP_TXN_MODE="update"',
        replacement='    _IMP_TXN_MODE=""',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Disable SIGTERM/SIGINT config+ref rollback transaction in import-local.sh",
    ),
    Mutant(
        id="RC18-M02",
        rel_path="scripts/sync.sh",
        target='    _SYNC_TXN_MODE="fetch"',
        replacement='    _SYNC_TXN_MODE=""',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Disable SIGTERM/SIGINT ref rollback transaction in sync.sh worker",
    ),
    Mutant(
        id="RC19-M01",
        rel_path="lib/server.mjs",
        target="    gracefulCancelMs: 3500,",
        replacement="    gracefulCancelMs: 0,",
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Revert MCP sync_mirror cancellation back to immediate SIGKILL (bypassing sync.sh rollback trap)",
    ),
    Mutant(
        id="RC19-M02",
        rel_path="scripts/sync.sh",
        target='    _SYNC_TXN_MODE="clone"',
        replacement='    _SYNC_TXN_MODE=""',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Disable post-clone SIGTERM unverified bare directory cleanup in sync.sh worker",
    ),
    Mutant(
        id="RC20-M01",
        rel_path="scripts/sync.sh",
        target='  if [ ! -d "$d" ] && { [ -e "$d" ] || [ -L "$d" ]; }; then',
        replacement='  if false; then',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Bypass pre-existing non-directory guard before sync.sh clone",
    ),
    Mutant(
        id="RC20-M02",
        rel_path="scripts/import-local.sh",
        target='  if [ ! -d "$dest" ] && { [ -e "$dest" ] || [ -L "$dest" ]; }; then',
        replacement='  if false; then',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Bypass pre-existing non-directory guard before import-local.sh clone",
    ),
    Mutant(
        id="RC21-M01",
        rel_path="scripts/sync.sh",
        target='        if ! _publish_staged_clone "$clone_dest" "$d"; then',
        replacement='        if ! mv "$clone_dest" "$d" 2>/dev/null; then',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Revert sync.sh clone publication back to directory-descending mv",
    ),
    Mutant(
        id="RC21-M02",
        rel_path="scripts/import-local.sh",
        target='    if ! _publish_staged_clone "$clone_dest" "$dest"; then',
        replacement='    if ! mv "$clone_dest" "$dest" 2>/dev/null; then',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Revert import-local.sh clone publication back to directory-descending mv",
    ),
    Mutant(
        id="RC22-M01",
        rel_path="scripts/sync.sh",
        target='        *"EXCL_OK"*)\n          dst_ino=$(_path_dev_ino "$dst" 2>/dev/null || true)\n          if [ ! -e "$src" ] && [ ! -L "$src" ] && [ -n "$dst_ino" ] && [ "$dst_ino" = "$src_ino" ] && [ -d "$dst" ] && [ ! -L "$dst" ]; then',
        replacement='        *"EXCL_OK"*)\n          if [ ! -e "$src" ] && [ ! -L "$src" ] && [ ! -e "$dst/repo.tmp" ] && [ -d "$dst" ] && [ ! -L "$dst" ]; then',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Replace inode identity verification with filename check that falsely rejects GIT_TEMPLATE_DIR/repo.tmp",
    ),
    Mutant(
        id="RC23-M01",
        rel_path="scripts/sync.sh",
        target='  src_ino=$(_path_dev_ino "$src") || return 1\n  [ ! -e "$dst" ] && [ ! -L "$dst" ] || return 1',
        replacement='  src_ino=$(_path_dev_ino "$src") || return 1\n  [ ! -e "$dst" ] && [ ! -L "$dst" ] || return 1\n  mv -n -T "$src" "$dst" 2>/dev/null && return 0',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Re-introduce initial `mv -n -T` path in sync.sh allowing BusyBox/gnulib fallback to replace a competing empty directory",
    ),
    Mutant(
        id="RC23-M02",
        rel_path="scripts/import-local.sh",
        target='sys.stdout.write("EXCL_OK\\n" if ok else "EXCL_ERR\\n")',
        replacement='ok = ok or (libc.rename(s, d) == 0)\nsys.stdout.write("EXCL_OK\\n" if ok else "EXCL_ERR\\n")',
        test_cmd=("node", "--test", "--test-name-pattern=Post-RC3 tail sign-off", "test/gs204-audit.test.mjs"),
        description="Fall back to non-exclusive `libc.rename` on EOPNOTSUPP in import-local.sh, replacing a competing empty directory",
    ),
    Mutant(
        id="RC24-M01",
        rel_path="lib/server.mjs",
        target="      if (!hasExplicitCli && !hasExplicitVenv) {",
        replacement="      if (false && !hasExplicitCli && !hasExplicitVenv) {",
        test_cmd=("node", "--test", "--test-name-pattern=PEP-668 & YAML v2.0.4 RC24", "test/gs204-audit.test.mjs"),
        description="Disable automatic GITEA_VENV_PATH wiring for trusted repo-local .venv in lib/server.mjs",
    ),
    Mutant(
        id="RC24-M02",
        rel_path="lib/security.mjs",
        target="const CHILD_KEY_GUARD = `(?![A-Za-z0-9_.-]+${HWS_CLASS}*:(?:${HWS_CLASS}|\\\\r|\\\\n|$))`;",
        replacement="const CHILD_KEY_GUARD = '';",
        test_cmd=("node", "--test", "--test-name-pattern=PEP-668 & YAML v2.0.4 RC24", "test/gs204-audit.test.mjs"),
        description="Remove child-key negative lookahead in kv_secret, allowing multiline YAML parent keys to swallow child keys (P1-4)",
    ),
    Mutant(
        id="RC25-M01",
        rel_path="lib/server.mjs",
        target="  const blobRed = redactSecretsByLine(allLines, { enabled: sec.redactSecrets });",
        replacement="  const blobRed = redactSecretsByLine(allLines, { enabled: false });",
        test_cmd=("node", "--test", "--test-name-pattern=PEP-668 & YAML v2.0.4 RC24", "test/gs204-audit.test.mjs"),
        description="Bypass full-blob line-preserving secret redaction in MCP read_file, exposing cross-line YAML scalars on paginated reads (F02)",
    ),
    Mutant(
        id="RC25-M02",
        rel_path="scripts/session-export-incremental.py",
        target="                rem = run % step\n                if rem == k:\n                    return open_quote, src[pos + k + 1:m - k], m + 1",
        replacement="                rem = run % step\n                if False and rem == k:\n                    return open_quote, src[pos + k + 1:m - k], m + 1",
        test_cmd=("node", "--test", "--test-name-pattern=PEP-668 & YAML v2.0.4 RC24", "test/gs204-audit.test.mjs"),
        description="Disable escaped-JSON quote closing in forward fallback scanner, leaking stringified JSON secrets (F03)",
    ),
    Mutant(
        id="V205-M01",
        rel_path="lib/vector-rrf.mjs",
        target="  return `${repo}\\0${ref}\\0${p}`;",
        replacement="  return `${repo}\\0${p}`;",
        test_cmd=("node", "--test", "test/vector-search.test.mjs"),
        description="Collapse 3D RRF canonical merge key (owner/repo\\0ref\\0path) to 2D (owner/repo\\0path)",
    ),
    Mutant(
        id="V205-M02",
        rel_path="lib/config.mjs",
        target="  if (s.startsWith('-')) {\n    return `${prefix}\"${label}\" must not start with \"-\"`;\n  }",
        replacement="  if (false && s.startsWith('-')) {\n    return null;\n  }",
        test_cmd=("node", "--test", "test/v205-stage-b.test.mjs"),
        description="Allow leading-dash SSH option injection in gitea.remote / GITEA_REMOTE",
    ),
    Mutant(
        id="V205-M03",
        rel_path="lib/server.mjs",
        target="function isWindowsAppsStubPath(exePath) {\n  return /[/\\\\]Microsoft[/\\\\]WindowsApps[/\\\\]/i.test(exePath);\n}",
        replacement="function isWindowsAppsStubPath(exePath) {\n  return false && /[/\\\\]Microsoft[/\\\\]WindowsApps[/\\\\]/i.test(exePath);\n}",
        test_cmd=("node", "--test", "test/v205-stage-b.test.mjs"),
        description="Allow Microsoft Store WindowsApps python.exe stub in probeTrustedWinPython()",
    ),
    Mutant(
        id="V205-M04",
        rel_path="lib/server.mjs",
        target="  if (!isTrustedBundledGtsScript(scriptPath, isWin)) return null;",
        replacement="  if (false && !isTrustedBundledGtsScript(scriptPath, isWin)) return null;",
        test_cmd=("node", "--test", "test/v205-stage-b.test.mjs"),
        description="Bypass symlink/trust guard on bundled bin/gts in resolveWindowsPythonFallback()",
    ),
    # v2.0.8 C5-min：只覆盖本版新改动（P1 三个必跑 + P2 / P5 / C11 各一）。--test-name-pattern 锁定击杀用例。
    Mutant(
        id="p1-eof-mark",
        rel_path="lib/server.mjs",
        target="    p._eofAborted = true;\n",
        replacement="",
        test_cmd=("node", "--test", "--test-name-pattern=^P1-(A|B|D-unit|E) ", "test/eof-shutdown.test.mjs"),
        description="P1: drop the in-flight _eofAborted mark at stdin EOF (slot seal kept)",
    ),
    Mutant(
        id="p1-slot-seal",
        rel_path="lib/server.mjs",
        target="const slotsSealed = () => _eofStarted;",
        replacement="const slotsSealed = () => false;",
        test_cmd=("node", "--test", "--test-name-pattern=^P1-C2? ", "test/eof-shutdown.test.mjs"),
        description="P1: never seal the slot queue at stdin EOF (in-flight mark kept)",
    ),
    Mutant(
        id="p1-sync-by-opkind",
        rel_path="lib/server.mjs",
        target="    if (p._opKind !== 'read') continue;",
        replacement="    if (p._gracefulCancel) continue;",
        test_cmd=("node", "--test", "--test-name-pattern=^P1-D-unit ", "test/eof-shutdown.test.mjs"),
        description="P1: exclude sync by _gracefulCancel instead of opKind (forced isWin; Windows native runner D still required)",
    ),
    Mutant(
        id="p2-elapsed-wall-clock",
        rel_path="lib/server.mjs",
        target="  const hybridElapsedMs = performance.now() - hybridStart;",
        replacement="  const hybridElapsedMs = vecOutcome.branchMs;",
        test_cmd=("node", "--test", "--test-name-pattern=^P2-timing-fast-vector-failure:", "test/hybrid-degrade-timing.test.mjs"),
        description="P2: report the vector branch time as hybrid elapsed (drops the lexical wait)",
    ),
    Mutant(
        id="p5-docs-repo-suggestions",
        rel_path="bin/gts",
        target='"repo_suggestions": suggest_repos(a.repo, doc_inventory),',
        replacement='"repo_suggestions": [],',
        test_cmd=("node", "--test", "--test-name-pattern=^P5 gts -D --json ", "test/vector-search.test.mjs"),
        description="P5: search_docs returns no repo_suggestions for an unmatched repo filter",
    ),
    Mutant(
        id="c11-read-env-filter",
        rel_path="lib/server.mjs",
        target="const inheritedEnv = o.opKind === 'sync' ? process.env : stripCredentialEnv(process.env, useIsWin);",
        replacement="const inheritedEnv = process.env;",
        test_cmd=("node", "--test", "--test-name-pattern=^C11 run\\(\\): read child has no credential env", "test/c11-readonly-env.test.mjs"),
        description="C11: read-only children inherit credential env again",
    ),
    Mutant(
        id="d5-redact-bypass",
        rel_path="scripts/ci/mutation-fault-controls.py",
        target="    return redact(text)",
        replacement="    return text",
        test_cmd=(PY, "test/fault-controls-redaction.test.py",
                  "FaultControlsRedactionTest.test_canary_never_reaches_terminal_or_evidence"),
        description="v2.0.9 D5: fault-control output and evidence bypass the redaction exit (R9)",
    ),
    Mutant(
        id="m2-halfopen-calls",
        rel_path="lib/vector-retry.mjs",
        target="maxUpstreamCalls: halfOpen ? 1 : 2",
        replacement="maxUpstreamCalls: 99",
        test_cmd=("node", "--test", "--test-name-pattern=^half-open gets one upstream probe", "test/vector-retry.test.mjs"),
        description="v2.1.1 MUT-M2-R2: remove half-open and stage upstream call cap",
    ),
    Mutant(
        id="m2-call-timeout-ceiling",
        rel_path="lib/vector-retry.mjs",
        target="export const VECTOR_CALL_TIMEOUT_MS = 15_000;",
        replacement="export const VECTOR_CALL_TIMEOUT_MS = 999_000;",
        test_cmd=("node", "--test", "--test-name-pattern=^embed and store share 30000ms", "test/vector-retry.test.mjs"),
        description="v2.1.1 MUT-M2-R2: lift per-call 15s timeout ceiling",
    ),
    Mutant(
        id="m2-retryable-5xx",
        rel_path="lib/vector-retry.mjs",
        target="if (error?.status === 408 || (error?.status >= 500 && error?.status <= 599)) return true;",
        replacement="if (error?.status === 408) return true;",
        test_cmd=("node", "--test", "--test-name-pattern=^transient upstream failure retries once", "test/vector-retry.test.mjs"),
        description="v2.1.1 MUT-M2-R2: drop HTTP 5xx from retryable upstream failures",
    ),
    Mutant(
        id="m2-retry-deadline-strict",
        rel_path="lib/vector-retry.mjs",
        target="if (retryAt >= context.deadline) {",
        replacement="if (retryAt > context.deadline) {",
        test_cmd=("node", "--test", "--test-name-pattern=^retry waits through early timer wakeups", "test/vector-retry.test.mjs"),
        description="v2.1.1 MUT-M2-R2: allow retry when backoff lands exactly on deadline",
    ),
    Mutant(
        id="m2-retry-after-finite",
        rel_path="lib/vector-retry.mjs",
        target="return Number.isFinite(ms) ? Math.min(Math.ceil(ms), MAX_RETRY_AFTER_MS) : MAX_RETRY_AFTER_MS;",
        replacement="return Math.ceil(ms);",
        test_cmd=("node", "--test", "--test-name-pattern=^RETRY-AFTER-CAP bounds numeric overflow", "test/vector-retry.test.mjs"),
        description="v2.1.1 MUT-M2-R2: drop finite and 3600s cap on numeric Retry-After",
    ),
    Mutant(
        id="m2-circuit-threshold-5xx",
        rel_path="lib/vector-circuit.mjs",
        target="if (error?.status === 408 || (error?.status >= 500 && error?.status <= 599)) return 2;",
        replacement="if (error?.status === 408 || (error?.status >= 500 && error?.status <= 599)) return 99;",
        test_cmd=("node", "--test", "--test-name-pattern=^interleaved failures break a streak", "test/vector-circuit.test.mjs"),
        description="v2.1.1 MUT-M2-R2: raise 408/5xx circuit threshold above 2",
    ),
    Mutant(
        id="m1-process-default-creds",
        rel_path="lib/process-runtime.mjs",
        target="const { allowSyncCredentials = false, ...rest } = options;",
        replacement="const { allowSyncCredentials = true, ...rest } = options;",
        test_cmd=("node", "--test", "--test-name-pattern=^I-4 process module filters explicit env overrides", "test/m1-helper-process-env.test.mjs"),
        description="v2.1.1 MUT-M2-R2: default allowSyncCredentials to true",
    ),
)


_TAP_NOT_OK_RE = re.compile(r"^([ \t]*)not ok \d+(?: - (.*))?$")
_TAP_FILE_TITLE_RE = re.compile(r"^(?:\S+[/\\])?test[/\\]\S+\.m?js$")
_TAP_SCALAR_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$")
_TAP_TOP_POINT_RE = re.compile(r"^(?:not )?ok \d+(?: - .*)?$")
_TAP_TOP_PLAN_RE = re.compile(r"^1\.\.(\d+)\s*$")
_TAP_SUMMARY_RE = re.compile(r"^# (tests|suites|pass|fail|cancelled|skipped|todo) (\d+)\s*$")
_TAP_DURATION_RE = re.compile(r"^# duration_ms \d+(?:\.\d+)?\s*$")
_TAP_FOOTER_KEYS = ("tests", "suites", "pass", "fail", "cancelled", "skipped", "todo", "duration_ms")
_TAP_BAILOUT_RE = re.compile(r"^[ \t]*Bail out!", re.MULTILINE)
_ASYNC_FAILURE_TYPES = ("uncaughtException", "unhandledRejection")
_ASYNC_ACTIVITY_RE = re.compile(r"generated asynchronous activity after the test ended")
_BLOCK_INDICATORS = ("", "|", "|-", "|+", ">", ">-", ">+")
_FIXTURE_INFRA_CODE = "ERR_FIXTURE_INFRA"
_FIXTURE_INFRA_PREFIX = "FIXTURE_INFRA_FAILURE"
_STACK_FRAME_RE = re.compile(r"((?:[A-Za-z]:)?[^\s()]+?):(\d+):(\d+)\)?\s*$")


_TAP_ANY_POINT_RE = re.compile(r"^([ \t]*)(?:not )?ok \d+(?: - .*)?$")


def _tap_yaml_block_scan(lines: list[str], start: int, indent: str) -> tuple[int, bool]:
    """Scan the YAML block opened by `{indent}  ---` at lines[start]: (stop index, terminated).

    stop is the `{indent}  ...` terminator when terminated; otherwise the first line that is neither
    blank nor indented under the block (or len(lines)). The reporter always closes the block before
    the next point, plan or footer, so a missing `...` is incomplete TAP and must not let the parser
    swallow later points or the footer.
    """
    end_ln = f"{indent}  ..."
    prefix = f"{indent}  "
    j = start + 1
    while j < len(lines):
        ln = lines[j].rstrip("\r")
        if ln == end_ln:
            return j, True
        if ln.strip() and not ln.startswith(prefix):
            return j, False
        j += 1
    return j, False


def tap_yaml_unterminated(stdout: str) -> int:
    """Number of TAP points (any depth) whose `---` YAML diagnostics block has no matching `...`."""
    lines = (stdout or "").splitlines()
    bad = 0
    for i, ln in enumerate(lines):
        m = _TAP_ANY_POINT_RE.match(ln.rstrip("\r"))
        if m and i + 1 < len(lines) and lines[i + 1].rstrip("\r") == f"{m.group(1)}  ---":
            if not _tap_yaml_block_scan(lines, i + 1, m.group(1))[1]:
                bad += 1
    return bad


_TAP_ANY_PLAN_RE = re.compile(r"^([ \t]*)1\.\.(\d+)\s*$")
_TAP_SKIP_TODO_RE = re.compile(r" # (?:SKIP|TODO)\b")
# node counts these failure types as `# cancelled`, not `# fail` (test_runner kCanceledTests).
_TAP_CANCELLED_FAILURE_TYPES = ("cancelledByParent", "aborted", "testTimeoutFailure")


def tap_nested_consistency(stdout: str) -> dict:
    """Per-level plan check and failing-point count for the node TAP reporter.

    Every group of sibling points at one indentation (any depth) must be followed by exactly one plan
    `{indent}1..N` with N equal to the group's point count, and no sibling point may follow that plan
    (node emits a nested plan before the parent point and the root plan last). YAML diagnostics blocks
    are skipped so their content is never read as points or plans.

    `fail_points` mirrors node countCompletedTest: `not ok` points at any depth, excluding `# SKIP` /
    `# TODO` directives, `type: 'suite'` and cancelled failure types. It must equal the footer `# fail`.
    """
    lines = [ln.rstrip("\r") for ln in (stdout or "").splitlines()]
    frames: list[dict] = []
    errors: list[str] = []
    fail_points = 0

    def close_above(depth: int) -> None:
        while frames and frames[-1]["indent"] > depth:
            f = frames.pop()
            if f["plan"] != f["points"]:
                errors.append(f"indent={f['indent']} plan={f['plan']} points={f['points']}")

    i = 0
    while i < len(lines):
        ln = lines[i]
        pm = _TAP_ANY_POINT_RE.match(ln)
        if pm:
            indent = pm.group(1)
            close_above(len(indent))
            if not frames or frames[-1]["indent"] < len(indent):
                frames.append({"indent": len(indent), "points": 0, "plan": None})
            if frames[-1]["plan"] is not None:
                errors.append(f"indent={len(indent)} point after plan at line {i + 1}")
            frames[-1]["points"] += 1
            fields: dict[str, str] = {}
            i += 1
            if i < len(lines) and lines[i] == f"{indent}  ---":
                stop, terminated = _tap_yaml_block_scan(lines, i, indent)
                for raw in lines[i + 1:stop]:
                    if raw.startswith(f"{indent}  ") and raw[len(indent) + 2:len(indent) + 3] not in (" ", "\t"):
                        km = _TAP_SCALAR_RE.match(raw[len(indent) + 2:])
                        if km:
                            fields[km.group(1)] = km.group(2).strip("'\"")
                i = stop + 1 if terminated else stop
            if (ln[len(indent):].startswith("not ok ") and not _TAP_SKIP_TODO_RE.search(ln)
                    and fields.get("type") != "suite"
                    and fields.get("failureType") not in _TAP_CANCELLED_FAILURE_TYPES):
                fail_points += 1
            continue
        plm = _TAP_ANY_PLAN_RE.match(ln)
        if plm:
            depth, count = len(plm.group(1)), int(plm.group(2))
            close_above(depth)
            if frames and frames[-1]["indent"] == depth:
                if frames[-1]["plan"] is not None:
                    errors.append(f"indent={depth} duplicate plan at line {i + 1}")
                frames[-1]["plan"] = count
            else:
                frames.append({"indent": depth, "points": 0, "plan": count})
        i += 1
    close_above(-1)
    return {"plan_errors": errors, "fail_points": fail_points}


def _parse_tap_failed_cases(stdout: str) -> list[dict[str, str]]:
    """Parse every `not ok` point with its YAML diagnostics (top-level scalars and block values)."""
    lines = (stdout or "").splitlines()
    cases: list[dict[str, str]] = []
    i = 0
    n = len(lines)
    while i < n:
        m = _TAP_NOT_OK_RE.match(lines[i])
        if not m:
            i += 1
            continue
        indent = m.group(1)
        title = (m.group(2) or "").strip()
        fields: dict[str, str] = {"title": title, "depth": str(len(indent))}
        i += 1
        yaml_start = f"{indent}  ---"
        yaml_end = f"{indent}  ..."
        key_prefix = f"{indent}  "
        if i < n and lines[i].rstrip("\r") == yaml_start:
            stop, terminated = _tap_yaml_block_scan(lines, i, indent)
            if not terminated:
                fields["yaml_unterminated"] = "1"
            i += 1
            block_key: str | None = None
            while i < stop:
                raw_ln = lines[i].rstrip("\r")
                if raw_ln.startswith(key_prefix) and (
                    len(raw_ln) == len(key_prefix) or raw_ln[len(key_prefix)] not in (" ", "\t")
                ):
                    block_key = None
                    km = _TAP_SCALAR_RE.match(raw_ln[len(key_prefix):])
                    if km:
                        key, val = km.group(1), km.group(2)
                        if val in _BLOCK_INDICATORS:
                            fields[key] = ""
                            block_key = key
                        else:
                            if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                                val = val[1:-1]
                            fields[key] = val
                elif block_key is not None and raw_ln.startswith(key_prefix + "  "):
                    piece = raw_ln[len(key_prefix) + 2:]
                    fields[block_key] = piece if not fields[block_key] else f"{fields[block_key]}\n{piece}"
                i += 1
            if i < n and lines[i].rstrip("\r") == yaml_end:
                i += 1
        cases.append(fields)
    return cases


def tap_structure(stdout: str) -> dict:
    """Top-level TAP shape for the node TAP reporter.

    Complete only when: exactly one top-level plan `1..N`, N equals the top-level point count and
    no point follows it; the output ends with the full node footer in order
    (tests, suites, pass, fail, cancelled, skipped, todo, duration_ms), each key exactly once,
    after the plan with only `# ` diagnostics in between; and
    pass + fail + cancelled + skipped + todo == tests. `tests` counts nested subtests, so it
    is not compared with N; and every `---` YAML diagnostics block (any depth) is closed by its
    `...` terminator; every nested level's plan equals its point count and the footer `# fail`
    equals the parsed failing points (tap_nested_consistency).
    """
    lines = [ln.rstrip("\r") for ln in (stdout or "").splitlines()]
    while lines and not lines[-1].strip():
        lines.pop()
    plans: list[tuple[int, int]] = []
    last_point = -1
    points = 0
    summary: dict[str, int] = {}
    seen: dict[str, int] = {}
    for idx, ln in enumerate(lines):
        if _TAP_TOP_POINT_RE.match(ln):
            points += 1
            last_point = idx
        pm = _TAP_TOP_PLAN_RE.match(ln)
        if pm:
            plans.append((idx, int(pm.group(1))))
        sm = _TAP_SUMMARY_RE.match(ln)
        if sm:
            summary[sm.group(1)] = int(sm.group(2))
            seen[sm.group(1)] = seen.get(sm.group(1), 0) + 1
    duration_seen = sum(1 for ln in lines if _TAP_DURATION_RE.match(ln))
    footer = lines[-len(_TAP_FOOTER_KEYS):] if len(lines) >= len(_TAP_FOOTER_KEYS) else []
    footer_start = len(lines) - len(_TAP_FOOTER_KEYS)
    footer_ok = (
        len(footer) == len(_TAP_FOOTER_KEYS)
        and all(_TAP_SUMMARY_RE.match(ln) and _TAP_SUMMARY_RE.match(ln).group(1) == k
                for ln, k in zip(footer[:-1], _TAP_FOOTER_KEYS[:-1]))
        and bool(_TAP_DURATION_RE.match(footer[-1]))
        and all(seen.get(k) == 1 for k in _TAP_FOOTER_KEYS[:-1])
        and duration_seen == 1
    )
    plan_ok = (
        len(plans) == 1
        and plans[0][1] == points
        and plans[0][0] > last_point
        and footer_ok
        and plans[0][0] < footer_start
        and all(ln.startswith("# ") for ln in lines[plans[0][0] + 1:footer_start])
    )
    counts_ok = footer_ok and sum(summary[k] for k in ("pass", "fail", "cancelled", "skipped", "todo")) == summary["tests"]
    yaml_unterminated = tap_yaml_unterminated(stdout)
    nested = tap_nested_consistency(stdout)
    nested_ok = not nested["plan_errors"]
    fail_count_ok = footer_ok and summary["fail"] == nested["fail_points"]
    return {
        "plan": plans[0][1] if len(plans) == 1 else None,
        "plan_lines": len(plans),
        "top_level_points": points,
        "summary": summary,
        "footer_complete": footer_ok,
        "plan_order_ok": plan_ok,
        "counts_consistent": counts_ok,
        "yaml_unterminated": yaml_unterminated,
        "nested_plan_errors": nested["plan_errors"],
        "fail_points": nested["fail_points"],
        "fail_count_consistent": fail_count_ok,
        "bailout": bool(_TAP_BAILOUT_RE.search(stdout or "")),
        "complete": plan_ok and counts_ok and yaml_unterminated == 0 and nested_ok and fail_count_ok,
    }


def _cmd_test_files(test_cmd: tuple[str, ...]) -> list[str]:
    return [p.replace("\\", "/") for p in test_cmd[1:] if not p.startswith("-") and p.endswith((".mjs", ".js", ".cjs"))]


def attribute_assertion(case: dict[str, str], test_cmd: tuple[str, ...]) -> str:
    """First stack frame inside a test file named by test_cmd (or under test/), as `rel:line:col`."""
    files = _cmd_test_files(test_cmd)
    for frame in (case.get("stack") or "").splitlines():
        fm = _STACK_FRAME_RE.search(frame.replace("\\", "/"))
        if not fm:
            continue
        fpath = fm.group(1)
        if fpath.startswith("file://"):
            fpath = fpath[len("file://"):]
        rel = next((f for f in files if fpath == f or fpath.endswith("/" + f)), None)
        if rel is None:
            tm = re.search(r"(?:^|/)(test/[^\s]+\.(?:m?js|cjs))$", fpath)
            rel = tm.group(1) if tm else None
        if rel:
            return f"{rel}:{fm.group(2)}:{fm.group(3)}"
    return ""


def _is_assertion_case(c: dict[str, str]) -> bool:
    return c.get("code") == "ERR_ASSERTION" or c.get("name") == "AssertionError"


def _is_infra_case(c: dict[str, str]) -> bool:
    return c.get("code") == _FIXTURE_INFRA_CODE or _FIXTURE_INFRA_PREFIX in (c.get("error") or "")


def _is_file_case(c: dict[str, str], test_cmd: tuple[str, ...]) -> bool:
    title = c.get("title", "")
    return bool(_TAP_FILE_TITLE_RE.match(title)) or title.replace("\\", "/") in _cmd_test_files(test_cmd)


def _node_leaf_cases(cases: list[dict[str, str]], test_cmd: tuple[str, ...] = ()) -> list[dict[str, str]]:
    return [c for c in cases if c.get("failureType") != "subtestsFailed" and not _is_file_case(c, test_cmd)]


def assertion_details(stdout: str, test_cmd: tuple[str, ...]) -> list[dict[str, str]]:
    out = []
    for c in _node_leaf_cases(_parse_tap_failed_cases(stdout), test_cmd):
        if not _is_assertion_case(c):
            continue
        out.append({
            "title": c.get("title", ""),
            "failureType": c.get("failureType", ""),
            "test_location": c.get("location", ""),
            "assertion_at": attribute_assertion(c, test_cmd),
            "code": c.get("code", ""),
            "name": c.get("name", ""),
            "operator": c.get("operator", ""),
            "message": c.get("error", ""),
            # node 省略 undefined 的 expected/actual 键：记为 <absent>，与空字符串区分。
            "expected": c.get("expected", "<absent>"),
            "actual": c.get("actual", "<absent>"),
        })
    return out


def classify_nonzero_test_output(
    stdout: str, stderr: str, test_cmd: tuple[str, ...], returncode: int | None = None
) -> str:
    combined = (stdout or "") + "\n" + (stderr or "")
    is_node_runner = len(test_cmd) >= 2 and test_cmd[0] == "node" and "--test" in test_cmd
    is_static_gate = any("check-static-invariants.py" in part for part in test_cmd)
    has_loader_err = any(
        tok in combined
        for tok in (
            "SyntaxError:",
            "IndentationError:",
            "ImportError:",
            "ModuleNotFoundError:",
            "ERR_MODULE_NOT_FOUND",
            "ERR_INVALID_PACKAGE_CONFIG",
            "Cannot find module",
        )
    )
    if is_node_runner:
        cases = _parse_tap_failed_cases(stdout or "")
        if any(c.get("failureType") in ("testTimeoutFailure", "hookTimeoutFailure") for c in cases) or re.search(
            r"failureType:\s*['\"]?testTimeoutFailure['\"]?|ERR_TEST_TIMEOUT|test timed out after \d+ms",
            combined,
        ):
            return "TIMEOUT"
        if _TAP_BAILOUT_RE.search(stdout or ""):
            return "INVALID(tap_bailout)"
        for c in cases:
            sig = (c.get("signal") or "").strip()
            if sig and sig not in ("~", "null", "None", "0"):
                return f"INVALID(child_signal={sig})"
        raw_sig_m = re.search(r"^\s*signal:\s*['\"]?(SIG[A-Z0-9]+)['\"]?\s*$", stdout or "", re.MULTILINE)
        if raw_sig_m:
            return f"INVALID(child_signal={raw_sig_m.group(1)})"
        # node --test exits 1 for test failures; any other status is an abnormal runner exit.
        if returncode is not None and returncode != 1:
            return f"INVALID(abnormal_exit={returncode})"
        # An unterminated YAML block can hide later points from the case parser: reject before case analysis.
        if tap_yaml_unterminated(stdout or "") or any(c.get("yaml_unterminated") for c in cases):
            return "INVALID(incomplete_tap)"
        if has_loader_err:
            return "INVALID(loader_or_syntax_error)"
        if any(c.get("failureType") in _ASYNC_FAILURE_TYPES for c in cases) or _ASYNC_ACTIVITY_RE.search(combined):
            return "INVALID(async_crash)"
        file_cases = [c for c in cases if _is_file_case(c, test_cmd)]
        leaf_cases = _node_leaf_cases(cases, test_cmd)
        if any(c.get("failureType") != "subtestsFailed" for c in file_cases):
            return "INVALID(worker_failure)" if leaf_cases else "INVALID(no_case_tap_failure)"
        if not leaf_cases:
            return "INVALID(no_case_tap_failure)"
        if any(_is_infra_case(c) for c in leaf_cases):
            return "INVALID(fixture_infra_failure)"
        if any(not _is_assertion_case(c) for c in leaf_cases):
            return "INVALID(non_assertion_failure)"
        shape = tap_structure(stdout or "")
        if not shape["complete"]:
            return "INVALID(incomplete_tap)"
        if shape["summary"].get("cancelled", 0) != 0:
            return "INVALID(cancelled_tests)"
        if any(
            c.get("failureType") != "testCodeFailure" or not attribute_assertion(c, test_cmd)
            for c in leaf_cases
        ):
            return "INVALID(unattributed_assertion)"
        return "KILLED"

    if has_loader_err:
        return "INVALID(loader_or_syntax_error)"

    if is_static_gate:
        if re.search(r"^FAIL \[INV-\d+\] ", stderr or "", re.MULTILINE) and "STATIC_INVARIANTS_FAILED:" in (stderr or ""):
            return "KILLED"
        return "INVALID(non_assertion_failure)"

    ut_m = re.search(r"^FAILED \(([^)]+)\)\s*$", stderr or combined, re.MULTILINE)
    if ut_m:
        fail_m = re.search(r"\bfailures=(\d+)\b", ut_m.group(1))
        err_m = re.search(r"\berrors=(\d+)\b", ut_m.group(1))
        ut_failures = int(fail_m.group(1)) if fail_m else 0
        ut_errors = int(err_m.group(1)) if err_m else 0
        return "KILLED" if (ut_failures > 0 and ut_errors == 0) else "INVALID(non_assertion_failure)"

    tb_excs = re.findall(
        r"Traceback \(most recent call last\):\r?\n(?:  .*\r?\n)*([A-Za-z_][A-Za-z0-9_.]*)(?::|\r?\n|$)",
        stderr or combined,
    )
    return "KILLED" if (tb_excs and all(name.endswith("AssertionError") for name in tb_excs)) else "INVALID(non_assertion_failure)"


_SECRET_ENV_NAME_RE = re.compile(r"TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY", re.IGNORECASE)


# RFC 1918, carrier-grade NAT (100.64/10) and link-local IPv4 literals.
_PRIVATE_IPV4_RE = re.compile(
    r"(?<![\d.])(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}"
    r"|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])(?:\.\d{1,3}){2}|169\.254(?:\.\d{1,3}){2})(?![\d.]*\d)"
)


def _redactor():
    """Redact evidence before it is printed or written.

    Replaces values of credential-like host env vars (len >= 8) with <redacted:NAME>, private IPv4
    literals with <redacted:private-ip>, and matches of the private GITEA_HYGIENE_FORBIDDEN_REGEX
    (internal host patterns, never hardcoded here) with <redacted:internal-host>. An invalid
    forbidden-regex fails closed (SystemExit 2) instead of writing unredacted evidence.
    """
    vals = sorted(
        {(k, v) for k, v in os.environ.items() if _SECRET_ENV_NAME_RE.search(k) and v and len(v) >= 8},
        key=lambda kv: -len(kv[1]),
    )
    extra = os.environ.get("GITEA_HYGIENE_FORBIDDEN_REGEX", "").strip()
    try:
        internal = re.compile(extra) if extra else None
    except re.error as exc:
        print(f"MUTATION_ERROR: GITEA_HYGIENE_FORBIDDEN_REGEX does not compile ({type(exc).__name__})", file=sys.stderr)
        raise SystemExit(2) from None

    def redact(text: str) -> str:
        for k, v in vals:
            text = text.replace(v, f"<redacted:{k}>")
        if internal is not None:
            text = internal.sub("<redacted:internal-host>", text)
        return _PRIVATE_IPV4_RE.sub("<redacted:private-ip>", text)

    return redact


def copy_repo_sandbox(dest: Path) -> None:
    def _ignore(directory: str, names: list[str]) -> set[str]:
        rel = Path(directory).relative_to(ROOT)
        ignored = {".git", "__pycache__", ".pytest_cache", "dist", "build"}
        if rel == Path("."):
            return ignored & set(names)
        return {"__pycache__"} & set(names)

    shutil.copytree(ROOT, dest, ignore=_ignore, symlinks=True)


def _effective_cmd(cmd: tuple[str, ...]) -> list[str]:
    """Pin node --test to the TAP reporter: Node >= 23 defaults to `spec` even when stdout is not a TTY."""
    argv = list(cmd)
    if len(argv) >= 2 and argv[0] == "node" and "--test" in argv and not any(a.startswith("--test-reporter") for a in argv):
        argv.insert(argv.index("--test") + 1, "--test-reporter=tap")
    return argv


def _kill_group(proc: subprocess.Popen) -> None:
    """v2.0.9 D5: on timeout kill the whole process group, so `node --test` children cannot outlive the run."""
    if os.name == "posix":
        try:
            os.killpg(proc.pid, signal.SIGKILL)
            return
        except (ProcessLookupError, PermissionError):
            pass
    proc.kill()


def _run_cmd(sandbox: Path, cmd: tuple[str, ...], timeout_s: int) -> dict:
    t0 = time.monotonic()
    proc = subprocess.Popen(
        _effective_cmd(cmd),
        cwd=sandbox,
        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        start_new_session=(os.name == "posix"),
    )
    try:
        out, err = proc.communicate(timeout=timeout_s)
        timed_out = False
    except subprocess.TimeoutExpired:
        _kill_group(proc)
        timed_out = True
        try:
            out, err = proc.communicate(timeout=30)
        except subprocess.TimeoutExpired:
            out, err = "", ""
    return {"returncode": None if timed_out else proc.returncode, "timed_out": timed_out, "stdout": out or "",
            "stderr": err or "", "elapsed": time.monotonic() - t0, "pgid": proc.pid if os.name == "posix" else None}


def run_mutant(sandbox: Path, mutant: Mutant, timeout_s: int) -> dict:
    fp = sandbox / mutant.rel_path
    original = fp.read_text(encoding="utf-8")
    count = original.count(mutant.target)
    if count != 1:
        return {"status": f"INVALID(matches={count})", "elapsed": 0.0, "returncode": None, "stdout": "",
                "stderr": "", "assertions": []}
    try:
        fp.write_text(original.replace(mutant.target, mutant.replacement, 1), encoding="utf-8")
        res = _run_cmd(sandbox, mutant.test_cmd, timeout_s)
    finally:
        fp.write_text(original, encoding="utf-8")
    rc = res["returncode"]
    if res["timed_out"]:
        status = "TIMEOUT"
    elif rc == 0:
        status = "SURVIVED"
    elif rc < 0:
        status = f"INVALID(signal={-rc})"
    else:
        status = classify_nonzero_test_output(res["stdout"], res["stderr"], mutant.test_cmd, rc)
    is_node = len(mutant.test_cmd) >= 2 and mutant.test_cmd[0] == "node" and "--test" in mutant.test_cmd
    res["status"] = status
    res["assertions"] = assertion_details(res["stdout"], mutant.test_cmd) if is_node else []
    res["tap"] = tap_structure(res["stdout"]) if is_node else None
    return res


def check_baseline(cmd: tuple[str, ...], res: dict) -> str:
    """'' when the unmutated run is a clean pass; otherwise the failure label."""
    if res["timed_out"]:
        return "MUTATION_BASELINE_TIMEOUT"
    if res["returncode"] != 0:
        return f"MUTATION_BASELINE_FAILED (rc={res['returncode']})"
    if len(cmd) >= 2 and cmd[0] == "node" and "--test" in cmd:
        shape = tap_structure(res["stdout"])
        s = shape["summary"]
        if not shape["complete"] or shape["bailout"]:
            return "MUTATION_BASELINE_INCOMPLETE_TAP"
        if s.get("fail", 0) != 0 or s.get("cancelled", 0) != 0:
            return "MUTATION_BASELINE_FAILED (tap fail/cancelled)"
        if s.get("pass", 0) < 1:
            return "MUTATION_BASELINE_EMPTY (no passing test selected)"
    return ""


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _unified_diff(m: Mutant) -> str:
    import difflib
    return "".join(difflib.unified_diff(
        m.target.splitlines(keepends=True), m.replacement.splitlines(keepends=True),
        fromfile=f"a/{m.rel_path}", tofile=f"b/{m.rel_path}"))


def run_selection(selected: list[Mutant], timeout_s: int, evidence_dir: Path | None) -> dict:
    """Baseline every distinct test_cmd, then run each mutant; returns per-ID results (raw output included)."""
    redact = _redactor()
    results: dict[str, dict] = {}
    with tempfile.TemporaryDirectory(prefix="gts-mutation-") as td:
        sandbox = Path(td) / "repo"
        copy_repo_sandbox(sandbox)
        baselines: dict[tuple[str, ...], dict] = {}
        for m in selected:
            if m.test_cmd in baselines:
                continue
            base = _run_cmd(sandbox, m.test_cmd, timeout_s)
            base["verdict"] = check_baseline(m.test_cmd, base)
            baselines[m.test_cmd] = base
        bad = [(cmd, b) for cmd, b in baselines.items() if b["verdict"]]
        for m in selected:
            b = baselines[m.test_cmd]
            if evidence_dir is not None:
                d = evidence_dir / m.id
                _write(d / "baseline.stdout.tap", redact(b["stdout"]))
                _write(d / "baseline.stderr.txt", redact(b["stderr"]))
        if bad:
            return {"baseline_failures": [(cmd, b) for cmd, b in bad], "results": results, "baselines": baselines}
        for m in selected:
            r = run_mutant(sandbox, m, timeout_s)
            results[m.id] = r
            if evidence_dir is not None:
                d = evidence_dir / m.id
                _write(d / "mutant.diff", _unified_diff(m))
                _write(d / "mutated.stdout.tap", redact(r["stdout"]))
                _write(d / "mutated.stderr.txt", redact(r["stderr"]))
    return {"baseline_failures": [], "results": results, "baselines": baselines}


def _baseline_summary(b: dict) -> dict:
    shape = tap_structure(b["stdout"])
    return {"returncode": b["returncode"], "timed_out": b["timed_out"], "verdict": b["verdict"] or "PASS",
            "tap_summary": shape["summary"], "tap_complete": shape["complete"]}


def main() -> int:
    ap = argparse.ArgumentParser(description="Run targeted mutation tests in an isolated copy.")
    ap.add_argument("--report-only", action="store_true", help="Exit 0 even if mutants survive.")
    ap.add_argument("--timeout", type=int, default=45, help="Per-mutant timeout seconds (default 45).")
    ap.add_argument("--only", default="", help="Comma-separated mutant IDs to run (default: all).")
    ap.add_argument("--evidence-dir", default="", help="Write per-ID baseline/mutated raw TAP, diff and result.json here.")
    args = ap.parse_args()

    wanted = {x.strip() for x in args.only.split(",") if x.strip()}
    unknown = sorted(wanted - {m.id for m in MUTANTS})
    if unknown:
        print(f"MUTATION_ERROR: unknown mutant id(s): {','.join(unknown)}", file=sys.stderr)
        return 2
    selected = [m for m in MUTANTS if not wanted or m.id in wanted]
    if not selected or (wanted and len(selected) != len(wanted)):
        print(f"MUTATION_ERROR: selected {len(selected)} mutants for {len(wanted)} requested id(s)", file=sys.stderr)
        return 2
    print(f"MUTATION_SELECTED count={len(selected)} ids={','.join(m.id for m in selected)}")
    evidence_dir = Path(args.evidence_dir).resolve() if args.evidence_dir else None
    redact = _redactor()

    run = run_selection(selected, args.timeout, evidence_dir)
    if run["baseline_failures"]:
        if evidence_dir is not None:
            import json
            for m in selected:
                stale = evidence_dir / m.id / "result.json"
                if stale.exists():
                    stale.unlink()
            _write(evidence_dir / "summary.json", json.dumps({
                "status": "BASELINE_FAILED",
                "selected": [m.id for m in selected],
                "selected_count": len(selected),
                "executed_count": 0,
                "killed": 0,
                "survived": [],
                "invalid": [],
                "baseline_failures": [
                    {"cmd": list(cmd), "verdict": b["verdict"]} for cmd, b in run["baseline_failures"]
                ],
            }, ensure_ascii=False, indent=2) + "\n")
        for cmd, b in run["baseline_failures"]:
            print(
                f"{b['verdict']}: {' '.join(cmd)}\n{redact(b['stdout'][-600:])}\n{redact(b['stderr'][-600:])}",
                file=sys.stderr,
            )
        return 2

    killed = 0
    survived: list[Mutant] = []
    invalid: list[Mutant] = []
    per_id: dict[str, dict] = {}
    for m in selected:
        r = run["results"][m.id]
        status = r["status"]
        print(f"[{m.id:6s}] {status:15s} ({r['elapsed']:4.1f}s) {m.rel_path}: {m.description}")
        if status == "KILLED":
            killed += 1
            for a in r["assertions"]:
                print(f"    killed-by: {redact(a['title'])}")
                print(f"      at {redact(a['assertion_at'])} operator={a['operator'] or '-'} message={redact(a['message'].splitlines()[0] if a['message'] else '')!r}")
                print(f"      expected={redact(a['expected'])[:200]!r} actual={redact(a['actual'])[:200]!r}")
        elif status == "SURVIVED":
            survived.append(m)
        else:
            invalid.append(m)
        base = run["baselines"][m.test_cmd]
        per_id[m.id] = {
            "id": m.id, "rel_path": m.rel_path, "test_cmd": list(m.test_cmd), "status": status,
            "returncode": r["returncode"], "elapsed_s": round(r["elapsed"], 3),
            "baseline": _baseline_summary(base),
            "mutated_tap": r.get("tap"),
            "assertions": [{k: redact(v) for k, v in a.items()} for a in r["assertions"]],
        }
        if evidence_dir is not None:
            import json
            _write(evidence_dir / m.id / "result.json", json.dumps(per_id[m.id], ensure_ascii=False, indent=2) + "\n")

    total = len(selected)
    executed = killed + len(survived) + len(invalid)
    print(f"MUTATION_EXECUTED selected={total} executed={executed}")
    if evidence_dir is not None:
        import json
        _write(evidence_dir / "summary.json", json.dumps({
            "selected": [m.id for m in selected], "selected_count": total, "executed_count": executed,
            "killed": killed, "survived": [m.id for m in survived], "invalid": [m.id for m in invalid],
            "status": {k: v["status"] for k, v in per_id.items()},
        }, ensure_ascii=False, indent=2) + "\n")
    if executed != total:
        print("MUTATION_ERROR: executed count differs from selected count", file=sys.stderr)
        return 2
    score = (100.0 * killed / total) if total else 0.0
    print(f"\nMUTATION_SUMMARY killed={killed}/{total} survived={len(survived)} invalid={len(invalid)} score={score:.1f}%")
    if survived:
        print("SURVIVED MUTANTS (assertion blind spots):")
        for m in survived:
            print(f"  - {m.id} ({m.rel_path}): {m.description}")
    if invalid:
        print("INVALID MUTANTS (stale target, infrastructure fault or non-assertion failure):")
        for m in invalid:
            print(f"  - {m.id} ({m.rel_path}): {per_id[m.id]['status']}")
        return 2
    if survived and not args.report_only:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
