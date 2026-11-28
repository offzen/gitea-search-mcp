#!/usr/bin/env python3
"""Lightweight public-tree hygiene and secret/internal-coordinate scanner.

Ensures tracked files contain no private keys, credential tokens, or internal-only
endpoints before pushing or releasing to the public repository. Custom internal
patterns can be supplied via GITEA_HYGIENE_FORBIDDEN_REGEX without hardcoding
private infrastructure names in this script.
"""
from __future__ import annotations

import argparse
import os
import pathlib
import re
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

ROOT = pathlib.Path(__file__).resolve().parent.parent

BUILTIN_RULES: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("private-key-header", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----")),
    ("github-classic-token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}\b")),
    ("github-fine-grained-pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{30,}\b")),
    ("gitlab-pat", re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b")),
    ("aws-access-key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("rfc1918-http-endpoint", re.compile(r"https?://(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?:[:/]|$)")),
    ("internal-ddns-domain", re.compile(r"\b[a-z0-9.-]+\.orca\.kdns\.fr\b", re.IGNORECASE)),
)


def git(*args: str) -> subprocess.CompletedProcess[bytes]:
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    return subprocess.run(
        ["git", "--no-pager", "-c", "core.quotepath=false", "-C", str(ROOT), *args],
        env=env,
        capture_output=True,
        check=True,
    )


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--allow-dirty", action="store_true", help="Skip clean working-tree check during local WIP")
    ap.add_argument(
        "--rev-range",
        default="",
        help="Optional Git revision range (e.g. origin/main..HEAD) to scan commit messages and added lines",
    )
    ap.add_argument(
        "--worktree-only",
        action="store_true",
        help="Scan only current tracked files without checking unpublished origin/main..HEAD history",
    )
    ap.add_argument(
        "--require-history",
        action="store_true",
        help="Fail closed if no valid commit history range (origin/main..HEAD or <prev_v_tag>..HEAD) can be established",
    )
    args = ap.parse_args()
    if args.worktree_only and args.require_history:
        print("HYGIENE_FAILED: --worktree-only and --require-history are mutually exclusive", file=sys.stderr)
        return 2

    if not args.allow_dirty:
        diff = git("status", "--porcelain", "--untracked-files=normal").stdout.decode("utf-8", "replace").strip()
        if diff:
            print("HYGIENE_FAILED: working tree has uncommitted or untracked files:\n" + diff, file=sys.stderr)
            return 1

    rules = list(BUILTIN_RULES)
    extra = os.environ.get("GITEA_HYGIENE_FORBIDDEN_REGEX", "").strip()
    if extra:
        rules.append(("env-custom-forbidden", re.compile(extra)))

    tracked = [p for p in git("ls-files", "-z").stdout.decode("utf-8", "surrogateescape").split("\0") if p]
    findings: list[str] = []
    self_rel = "scripts/check-public-hygiene.py"

    for rel in tracked:
        if rel == self_rel:
            continue
        path = ROOT / rel
        if not path.is_file() or path.is_symlink():
            continue
        raw = path.read_bytes()
        if b"\0" in raw:
            continue
        text = raw.decode("utf-8", "replace")
        for lineno, line in enumerate(text.splitlines(), 1):
            for label, pattern in rules:
                if pattern.search(line):
                    findings.append(f"{rel}:{lineno}: matched {label}")

    rev_range = args.rev_range.strip()
    if not rev_range and not args.worktree_only:
        if args.require_history:
            is_shallow = subprocess.run(
                ["git", "--no-pager", "-C", str(ROOT), "rev-parse", "--is-shallow-repository"],
                capture_output=True,
                check=False,
            ).stdout.decode("utf-8", "replace").strip()
            if is_shallow == "true":
                print(
                    "HYGIENE_FAILED: --require-history rejects shallow checkouts; configure fetch-depth: 0 or pass --rev-range",
                    file=sys.stderr,
                )
                return 1
        head_oid = git("rev-parse", "--verify", "HEAD").stdout.decode("utf-8", "replace").strip()
        has_origin_main = subprocess.run(
            ["git", "--no-pager", "-C", str(ROOT), "rev-parse", "--verify", "-q", "origin/main"],
            capture_output=True,
            check=False,
        )
        if has_origin_main.returncode == 0:
            origin_main_oid = has_origin_main.stdout.decode("utf-8", "replace").strip()
            is_anc = subprocess.run(
                ["git", "--no-pager", "-C", str(ROOT), "merge-base", "--is-ancestor", "origin/main", "HEAD"],
                capture_output=True,
                check=False,
            ).returncode == 0
            if is_anc and origin_main_oid != head_oid:
                rev_range = "origin/main..HEAD"
        if not rev_range:
            prev_tag = subprocess.run(
                ["git", "--no-pager", "-C", str(ROOT), "describe", "--tags", "--match", "v[0-9]*", "--abbrev=0", "HEAD^"],
                capture_output=True,
                check=False,
            )
            if prev_tag.returncode == 0:
                tag_name = prev_tag.stdout.decode("utf-8", "replace").strip()
                if tag_name:
                    rev_range = f"{tag_name}..HEAD"
        if not rev_range and args.require_history:
            first_root = subprocess.run(
                ["git", "--no-pager", "-C", str(ROOT), "rev-list", "--max-parents=0", "HEAD"],
                capture_output=True,
                check=False,
            )
            roots = [r.strip() for r in first_root.stdout.decode("utf-8", "replace").splitlines() if r.strip()]
            if roots and roots[0] != head_oid:
                rev_range = f"{roots[0]}..HEAD"
            else:
                print(
                    "HYGIENE_FAILED: --require-history could not establish a commit range to scan",
                    file=sys.stderr,
                )
                return 1

    scanned_commits = 0
    if rev_range:
        try:
            revs_out = git("rev-list", "--reverse", rev_range).stdout.decode("utf-8", "replace")
        except subprocess.CalledProcessError as exc:
            err_txt = exc.stderr.decode("utf-8", "replace").strip()
            print(f"HYGIENE_FAILED: unable to resolve revision range {rev_range!r}: {err_txt}", file=sys.stderr)
            return 1
        revs = [r.strip() for r in revs_out.splitlines() if r.strip()]
        scanned_commits = len(revs)
        for rev in revs:
            short = rev[:7]
            msg = git("log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", rev).stdout.decode("utf-8", "replace")
            for idx, ln in enumerate(msg.splitlines(), 1):
                for label, pattern in rules:
                    if pattern.search(ln):
                        findings.append(f"commit:{short}:msg:{idx}: matched {label}")
            patch = git("show", "--format=", "--unified=0", rev).stdout.decode("utf-8", "replace")
            cur_file = ""
            for ln in patch.splitlines():
                if ln.startswith("+++ b/"):
                    cur_file = ln[6:]
                elif ln.startswith("+") and not ln.startswith("+++"):
                    if cur_file == self_rel:
                        continue
                    body_ln = ln[1:]
                    for label, pattern in rules:
                        if pattern.search(body_ln):
                            findings.append(f"commit:{short}:{cur_file}: matched {label}")

    if findings:
        print("HYGIENE_FAILED: potential secret or internal coordinate detected:", file=sys.stderr)
        for item in findings[:30]:
            print(f"  - {item}", file=sys.stderr)
        return 1

    hist_note = f", {scanned_commits} unpublished commits ({rev_range})" if rev_range else ""
    print(f"HYGIENE_OK: scanned {len(tracked)} tracked files{hist_note} (0 findings)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
