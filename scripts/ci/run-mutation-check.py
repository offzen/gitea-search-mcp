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
        target="    raw, _, _ = redact_secrets_text(raw)",
        replacement="    raw = _mask_private_key_blocks(raw)",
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
)


_TAP_NOT_OK_RE = re.compile(r"^([ \t]*)not ok \d+(?: - (.*))?$")
_TAP_FILE_TITLE_RE = re.compile(r"^(?:\S+[/\\])?test[/\\]\S+\.m?js$")
_TAP_SCALAR_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$")


def _parse_tap_failed_cases(stdout: str) -> list[dict[str, str]]:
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
        fields: dict[str, str] = {"title": title}
        i += 1
        yaml_start = f"{indent}  ---"
        yaml_end = f"{indent}  ..."
        key_prefix = f"{indent}  "
        if i < n and lines[i].rstrip("\r") == yaml_start:
            i += 1
            while i < n and lines[i].rstrip("\r") != yaml_end:
                raw_ln = lines[i].rstrip("\r")
                if raw_ln.startswith(key_prefix) and (
                    len(raw_ln) == len(key_prefix) or raw_ln[len(key_prefix)] not in (" ", "\t")
                ):
                    km = _TAP_SCALAR_RE.match(raw_ln[len(key_prefix):])
                    if km:
                        val = km.group(2)
                        if len(val) >= 2 and val[0] == val[-1] and val[0] in ("'", '"'):
                            val = val[1:-1]
                        fields[km.group(1)] = val
                i += 1
            if i < n and lines[i].rstrip("\r") == yaml_end:
                i += 1
        cases.append(fields)
    return cases


def classify_nonzero_test_output(stdout: str, stderr: str, test_cmd: tuple[str, ...]) -> str:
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
        for c in cases:
            sig = (c.get("signal") or "").strip()
            if sig and sig not in ("~", "null", "None", "0"):
                return f"INVALID(child_signal={sig})"
        raw_sig_m = re.search(r"^\s*signal:\s*['\"]?(SIG[A-Z0-9]+)['\"]?\s*$", stdout or "", re.MULTILINE)
        if raw_sig_m:
            return f"INVALID(child_signal={raw_sig_m.group(1)})"
        if has_loader_err:
            return "INVALID(loader_or_syntax_error)"
        file_cases = [c for c in cases if _TAP_FILE_TITLE_RE.match(c.get("title", ""))]
        leaf_cases = [
            c
            for c in cases
            if c.get("failureType") != "subtestsFailed"
            and not _TAP_FILE_TITLE_RE.match(c.get("title", ""))
        ]
        if any(c.get("failureType") != "subtestsFailed" for c in file_cases):
            return "INVALID(worker_failure)" if leaf_cases else "INVALID(no_case_tap_failure)"
        if not leaf_cases:
            return "INVALID(no_case_tap_failure)"
        if any(
            not (c.get("code") == "ERR_ASSERTION" or c.get("name") == "AssertionError")
            for c in leaf_cases
        ):
            return "INVALID(non_assertion_failure)"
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


def copy_repo_sandbox(dest: Path) -> None:
    def _ignore(directory: str, names: list[str]) -> set[str]:
        rel = Path(directory).relative_to(ROOT)
        ignored = {".git", "__pycache__", ".pytest_cache", "dist", "build"}
        if rel == Path("."):
            return ignored & set(names)
        return {"__pycache__"} & set(names)

    shutil.copytree(ROOT, dest, ignore=_ignore, symlinks=True)


def run_mutant(sandbox: Path, mutant: Mutant, timeout_s: int) -> tuple[str, float]:
    fp = sandbox / mutant.rel_path
    original = fp.read_text(encoding="utf-8")
    count = original.count(mutant.target)
    if count != 1:
        return f"INVALID(matches={count})", 0.0
    t0 = time.monotonic()
    try:
        fp.write_text(original.replace(mutant.target, mutant.replacement, 1), encoding="utf-8")
        try:
            proc = subprocess.run(
                list(mutant.test_cmd),
                cwd=sandbox,
                env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout_s,
            )
            if proc.returncode == 0:
                status = "SURVIVED"
            elif proc.returncode < 0:
                status = f"INVALID(signal={-proc.returncode})"
            else:
                status = classify_nonzero_test_output(proc.stdout or "", proc.stderr or "", mutant.test_cmd)
        except subprocess.TimeoutExpired:
            status = "TIMEOUT"
    finally:
        fp.write_text(original, encoding="utf-8")
    return status, time.monotonic() - t0


def main() -> int:
    ap = argparse.ArgumentParser(description="Run targeted mutation tests in an isolated copy.")
    ap.add_argument("--report-only", action="store_true", help="Exit 0 even if mutants survive.")
    ap.add_argument("--timeout", type=int, default=45, help="Per-mutant timeout seconds (default 45).")
    ap.add_argument("--only", default="", help="Comma-separated mutant IDs to run (default: all).")
    args = ap.parse_args()

    wanted = {x.strip() for x in args.only.split(",") if x.strip()}
    selected = [m for m in MUTANTS if not wanted or m.id in wanted]
    if not selected:
        print("MUTATION_ERROR: no matching mutants", file=sys.stderr)
        return 2

    with tempfile.TemporaryDirectory(prefix="gts-mutation-") as td:
        sandbox = Path(td) / "repo"
        copy_repo_sandbox(sandbox)
        # Verify unmutated baseline passes every distinct test_cmd under the exact same timeout budget.
        seen_cmds: list[tuple[str, ...]] = []
        for m in selected:
            if m.test_cmd not in seen_cmds:
                seen_cmds.append(m.test_cmd)
        for cmd in seen_cmds:
            try:
                base_proc = subprocess.run(
                    list(cmd),
                    cwd=sandbox,
                    env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=args.timeout,
                )
            except subprocess.TimeoutExpired:
                print(f"MUTATION_BASELINE_TIMEOUT ({args.timeout}s): {' '.join(cmd)}", file=sys.stderr)
                return 2
            if base_proc.returncode != 0:
                print(
                    f"MUTATION_BASELINE_FAILED (rc={base_proc.returncode}): {' '.join(cmd)}\n"
                    f"{(base_proc.stdout or '')[-600:]}\n{(base_proc.stderr or '')[-600:]}",
                    file=sys.stderr,
                )
                return 2
        killed = 0
        survived: list[Mutant] = []
        invalid: list[Mutant] = []
        for m in selected:
            status, elapsed = run_mutant(sandbox, m, args.timeout)
            print(f"[{m.id:6s}] {status:15s} ({elapsed:4.1f}s) {m.rel_path}: {m.description}")
            if status == "KILLED":
                killed += 1
            elif status == "SURVIVED":
                survived.append(m)
            else:
                invalid.append(m)

    total = len(selected)
    score = (100.0 * killed / total) if total else 0.0
    print(f"\nMUTATION_SUMMARY killed={killed}/{total} survived={len(survived)} invalid={len(invalid)} score={score:.1f}%")
    if survived:
        print("SURVIVED MUTANTS (assertion blind spots):")
        for m in survived:
            print(f"  - {m.id} ({m.rel_path}): {m.description}")
    if invalid:
        print("INVALID MUTANTS (stale target snippet):")
        for m in invalid:
            print(f"  - {m.id} ({m.rel_path})")
        return 2
    if survived and not args.report_only:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
