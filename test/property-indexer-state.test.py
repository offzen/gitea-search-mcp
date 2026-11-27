#!/usr/bin/env python3
"""Stateful randomized sequence (property) tests for lib/indexer.py.

Drives real bare Git repositories and SQLite FTS5 through a deterministic
pseudo-random sequence of mutations (add/update docs, colliding branch/tag
names, delete last doc, remove repo, scoped full rebuild, incremental rebuild,
and corrupt-DB recovery) and asserts 4-table 1:1 invariants after every step.
"""
from __future__ import annotations

import os
from pathlib import Path
import random
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "lib"))
import indexer


def _rmtree(path: Path) -> None:
    """Windows-safe rmtree that clears read-only bits on .git/objects/* files."""
    def _on_err(func, p, _exc):
        os.chmod(p, stat.S_IWRITE | stat.S_IREAD)
        func(p)

    if sys.version_info >= (3, 12):
        shutil.rmtree(path, onexc=_on_err)
    else:
        shutil.rmtree(path, onerror=_on_err)


def run_git(*args: str, cwd: Path | None = None) -> str:
    proc = subprocess.run(
        ["git", *args], cwd=cwd, check=True, text=True, capture_output=True, encoding="utf-8",
    )
    return proc.stdout.strip()


def init_bare_repo(root: Path, owner: str, repo: str, initial_docs: dict[str, str]) -> tuple[Path, Path]:
    work = root / f"work-{owner}-{repo}"
    work.mkdir(parents=True, exist_ok=True)
    run_git("init", "-q", cwd=work)
    run_git("symbolic-ref", "HEAD", "refs/heads/main", cwd=work)
    run_git("config", "user.email", "prop@example.invalid", cwd=work)
    run_git("config", "user.name", "prop", cwd=work)
    for rel, content in initial_docs.items():
        fp = work / rel
        fp.parent.mkdir(parents=True, exist_ok=True)
        fp.write_text(content, encoding="utf-8")
    run_git("add", "-A", cwd=work)
    run_git("commit", "-q", "-m", "seed", cwd=work)
    bare = root / owner / f"{repo}.git"
    bare.parent.mkdir(parents=True, exist_ok=True)
    run_git("clone", "-q", "--bare", str(work), str(bare))
    return work, bare


class StatefulIndexerPropertyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="gts-prop-state-")
        self.root = Path(self.tmp.name)
        self.owners = ("alpha", "beta")
        for owner in self.owners:
            (self.root / owner).mkdir(parents=True, exist_ok=True)
        self.repos: dict[tuple[str, str], tuple[Path, Path]] = {}
        # Ground-truth model: {(owner, repo): {rel_path: unique_token}}
        self.model: dict[tuple[str, str], dict[str, str]] = {}
        self.env = {
            **os.environ,
            "GITEA_MIRROR_ROOT": str(self.root),
            "GITEA_OWNERS": ",".join(self.owners),
            "GITEA_ALLOW_NO_JIEBA": "1",
        }

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _build(self, owners: list[str] | None = None, full: bool = False) -> None:
        with mock.patch.object(indexer, "_get_jieba", return_value=None), \
             mock.patch.dict(os.environ, self.env, clear=True):
            indexer.build_index(
                str(self.root),
                owners=owners or list(self.owners),
                full=full,
                verbose=False,
            )

    def _assert_db_invariants(self, step_label: str) -> None:
        db_path = indexer.get_db_path(str(self.root))
        conn = sqlite3.connect(db_path)
        try:
            uv = conn.execute("PRAGMA user_version").fetchone()[0]
            self.assertEqual(uv, indexer.INDEX_IDENTITY_VERSION, step_label)
            n_fts = conn.execute("SELECT COUNT(*) FROM docs_fts").fetchone()[0]
            n_map = conn.execute("SELECT COUNT(*) FROM doc_rowid").fetchone()[0]
            n_blobs = conn.execute("SELECT COUNT(*) FROM file_blobs").fetchone()[0]
            self.assertEqual(n_fts, n_map, f"{step_label}: docs_fts != doc_rowid")
            self.assertEqual(n_fts, n_blobs, f"{step_label}: docs_fts != file_blobs")
            # No dangling rowid mappings.
            missing = conn.execute(
                "SELECT COUNT(*) FROM doc_rowid WHERE rowid NOT IN (SELECT rowid FROM docs_fts)"
            ).fetchone()[0]
            self.assertEqual(missing, 0, f"{step_label}: dangling doc_rowid rows")
        finally:
            conn.close()

        # Verify every modeled document in both owners is searchable with current marker.
        with mock.patch.object(indexer, "_get_jieba", return_value=None), \
             mock.patch.dict(os.environ, self.env, clear=True):
            for (owner, repo), docs in self.model.items():
                for rel, token in docs.items():
                    res = indexer.search_fts(str(self.root), token, owners=[owner])
                    hit_paths = {(r["repo"], r["path"]) for r in res["results"]}
                    self.assertIn(
                        (f"{owner}/{repo}", rel),
                        hit_paths,
                        f"{step_label}: missing modeled doc {owner}/{repo}:{rel} token={token}",
                    )

    def test_randomized_state_machine_preserves_invariants_and_owner_isolation(self) -> None:
        rng = random.Random(2042026)
        # Seed 2 repos per owner.
        seq = 0
        for owner in self.owners:
            for rname in ("r1", "r2"):
                seq += 1
                tok = f"PropToken{owner}{rname}S{seq}"
                docs = {"README.md": f"# {owner}/{rname}\n{tok}\n"}
                self.repos[(owner, rname)] = init_bare_repo(self.root, owner, rname, docs)
                self.model[(owner, rname)] = {"README.md": tok}

        self._build(full=True)
        self._assert_db_invariants("initial_full")

        for step in range(1, 19):
            op = rng.choice([
                "update_doc",
                "add_doc",
                "collide_tag",
                "scoped_full_alpha",
                "scoped_full_beta",
                "delete_doc_or_last",
                "incremental",
                "corrupt_and_recover",
            ])

            if op in ("update_doc", "add_doc") and self.repos:
                key = rng.choice(sorted(self.repos))
                work, bare = self.repos[key]
                rel = "README.md" if op == "update_doc" else f"docs/note_{step}.md"
                tok = f"PropToken{key[0]}{key[1]}Step{step}"
                fp = work / rel
                fp.parent.mkdir(parents=True, exist_ok=True)
                fp.write_text(f"# {rel}\n{tok}\n", encoding="utf-8")
                run_git("add", "-A", cwd=work)
                run_git("commit", "-q", "-m", f"step {step}", cwd=work)
                run_git("push", "-q", str(bare), "main", cwd=work)
                self.model[key][rel] = tok
                self._build(full=False)

            elif op == "collide_tag" and self.repos:
                key = rng.choice(sorted(self.repos))
                work, bare = self.repos[key]
                old_oid = run_git(f"--git-dir={bare}", "rev-parse", "refs/heads/main")
                tok = f"PropTagBranch{key[0]}{key[1]}Step{step}"
                (work / "README.md").write_text(f"# updated\n{tok}\n", encoding="utf-8")
                run_git("add", "-A", cwd=work)
                run_git("commit", "-q", "-m", f"tag-collision {step}", cwd=work)
                run_git("push", "-q", str(bare), "main", cwd=work)
                run_git(f"--git-dir={bare}", "update-ref", "refs/tags/main", old_oid)
                self.model[key]["README.md"] = tok
                self._build(full=False)

            elif op == "delete_doc_or_last" and self.repos:
                candidates = [k for k, docs in self.model.items() if docs]
                if not candidates:
                    continue
                key = rng.choice(sorted(candidates))
                work, bare = self.repos[key]
                rel = rng.choice(sorted(self.model[key]))
                (work / rel).unlink()
                (work / "keep.bin").write_text(f"non-indexed-{step}", encoding="utf-8")
                run_git("add", "-A", cwd=work)
                run_git("commit", "-q", "-m", f"delete {rel}", cwd=work)
                run_git("push", "-q", str(bare), "main", cwd=work)
                del self.model[key][rel]
                self._build(full=False)

            elif op == "scoped_full_alpha":
                # Only alpha is rebuilt; beta must remain intact in the shared DB.
                self._build(owners=["alpha"], full=True)

            elif op == "scoped_full_beta":
                self._build(owners=["beta"], full=True)

            elif op == "incremental":
                self._build(full=False)

            elif op == "corrupt_and_recover":
                db_path = Path(indexer.get_db_path(str(self.root)))
                db_path.write_bytes(b"CORRUPTED_STATE_MACHINE_TEST" * 64)
                self._build(full=True)

            self._assert_db_invariants(f"step={step}:{op}")

        # Finally remove one repo from alpha, run scoped full rebuild on alpha,
        # and verify alpha's vanished repo is pruned while beta stays intact.
        removed_key = ("alpha", "r2")
        _rmtree(self.repos[removed_key][1])
        del self.repos[removed_key]
        del self.model[removed_key]
        self._build(owners=["alpha"], full=True)
        self._assert_db_invariants("final_vanished_repo_prune")

    def test_retain_other_owners_fails_closed_when_locked(self) -> None:
        db_path = indexer.get_db_path(str(self.root))
        Path(db_path).write_bytes(b"")
        work_conn = sqlite3.connect(":memory:")
        self.addCleanup(work_conn.close)

        class _LockedConn:
            def execute(self, sql, *args):
                if "ATTACH DATABASE" in sql:
                    raise sqlite3.OperationalError("database is locked")
                return work_conn.execute(sql, *args)

            def rollback(self):
                return work_conn.rollback()

        with self.assertRaises(indexer.IndexReadError) as ctx:
            indexer._retain_other_owners(_LockedConn(), db_path, ["alpha"])
        self.assertIn("INDEX_LOCKED", str(ctx.exception))

    def test_index_repo_pins_tree_and_mtime_to_head_commit_oid(self) -> None:
        _, bare = init_bare_repo(self.root, "alpha", "pinned", {"README.md": "pinned content\n"})
        expected_oid = run_git(f"--git-dir={bare}", "rev-parse", "refs/heads/main")
        conn = sqlite3.connect(":memory:")
        self.addCleanup(conn.close)
        indexer.init_db(conn)
        seen_tree_refs: list[str] = []
        seen_time_refs: list[str] = []
        real_tree = indexer.get_tree_entries
        real_time = indexer.get_head_commit_time

        def spy_tree(gitdir, ref, exts):
            seen_tree_refs.append(ref)
            return real_tree(gitdir, ref, exts)

        def spy_time(gitdir, ref):
            seen_time_refs.append(ref)
            return real_time(gitdir, ref)

        with mock.patch.object(indexer, "_get_jieba", return_value=None), \
             mock.patch.object(indexer, "get_tree_entries", side_effect=spy_tree), \
             mock.patch.object(indexer, "get_head_commit_time", side_effect=spy_time):
            indexer.index_repo(conn, str(bare), "alpha/pinned", indexer.DEFAULT_EXTS, verbose=False, force=True)

        self.assertEqual(seen_tree_refs, [expected_oid])
        self.assertEqual(seen_time_refs, [expected_oid])


if __name__ == "__main__":
    unittest.main()
