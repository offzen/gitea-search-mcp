#!/usr/bin/env python3
"""Stage 6 FTS result correctness contracts."""
from pathlib import Path
import hashlib
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "lib"))
import indexer


class FtsResultContractTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = self.tmp.name
        self.conn = sqlite3.connect(indexer.get_db_path(self.root))
        indexer.init_db(self.conn)

    def tearDown(self):
        self.conn.close()

    def insert_doc(self, repo, path, body, blob_sha, *, mtime=1700000000, kind="doc"):
        with self.conn:
            cur = self.conn.execute(
                "INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (repo, "main", path, path, body, kind, mtime, body),
            )
            self.conn.execute(
                "INSERT INTO doc_rowid(repo, ref, path, rowid) VALUES (?, ?, ?, ?)",
                (repo, "main", path, cur.lastrowid),
            )
            self.conn.execute(
                "INSERT INTO file_blobs(repo, ref, path, blob_sha, updated_at) VALUES (?, ?, ?, ?, ?)",
                (repo, "main", path, blob_sha, mtime),
            )

    def test_kind_lookup_migration_and_updates(self):
        self.insert_doc("team/a", "a.md", "alpha", "one")
        indexer._install_kind_lookup(self.conn)
        self.insert_doc("other/b", "b.md", "beta", "two", kind="session")
        plan = list(self.conn.execute(
            "EXPLAIN QUERY PLAN SELECT DISTINCT kind FROM doc_kind AS docs_fts "
            "WHERE kind IN (?,?) AND (substr(docs_fts.repo,1,5)=? OR substr(docs_fts.repo,1,6)=?)",
            ("session", "doc", "team/", "other/")))
        with self.conn:
            rid = self.conn.execute("SELECT rowid FROM doc_rowid WHERE repo='team/a'").fetchone()[0]
            self.conn.execute("UPDATE docs_fts SET kind='config' WHERE rowid=?", (rid,))
            self.conn.execute("INSERT OR REPLACE INTO doc_rowid VALUES ('team/a','main','a.md',?)", (rid,))
        self.assertEqual(self.conn.execute("SELECT kind FROM doc_kind WHERE repo='team/a'").fetchone(), ("config",))
        self.assertIn("doc_kind_lookup", str(plan))
        with self.conn:
            self.conn.execute("DELETE FROM docs_fts WHERE repo='team/a'")
            self.conn.execute("DELETE FROM doc_rowid WHERE repo='team/a'")
        self.assertEqual(self.conn.execute("SELECT kind FROM doc_kind").fetchall(), [("session",)])
        self.conn.close()
        for owners, missing in [(["team"], ["session", "doc"]), (["other"], ["doc"]), (["team", "other"], ["doc"]), ([], ["session", "doc"])]:
            result = indexer.search_fts(self.root, "absent", owners=owners, kind="session,doc", repo="=team/a")
            self.assertEqual(result["unindexed_kinds"], missing)

    def test_ascii_query_and_exact_repository(self):
        with mock.patch.object(indexer, "_get_jieba", side_effect=AssertionError):
            self.assertEqual(indexer._tokenize_fts_query_terms("abc DEF 42"), [("abc", False), ("DEF", False), ("42", False)])
        for pat, expected in [("=team/a", True), ("=A", True), ("=a*", False), ("=other/a", False), ("a*", True)]:
            self.assertEqual(indexer._match_repo_any("team/a", [pat]), expected)
        self.assertFalse(indexer._match_repo_any("team/ab", ["=a"]))
        self.assertTrue(indexer._match_repo_any("team/ab", ["a"]))

    def test_render_once_preserves_metadata(self):
        for raw in ["", "# heading", "literal [SECRET_REDACTED:sample] heading", "password=example123456 heading"]:
            title, snippet = indexer._render_hit("a.md", raw, ["heading"])
            self.assertEqual(title, indexer._extract_redacted_title("a.md", raw))
            self.assertEqual(snippet, indexer.make_snippet(raw, ["heading"], return_meta=True))

    def test_hybrid_only_reads_selected_body_in_original_snapshot(self):
        for i in range(4):
            body = f"needle document {i}"
            oid = hashlib.sha1(f"blob {len(body)}\0{body}".encode()).hexdigest()
            self.insert_doc("team/a", f"{i}.md", body, oid)
        baseline = indexer.search_fts(self.root, "needle")["results"]
        self.assertEqual(len(baseline), 4)
        traced = []
        connect = indexer._connect_readonly_db

        def trace(*args, **kwargs):
            db = connect(*args, **kwargs)
            db.set_trace_callback(traced.append)
            return db

        def choose(rows):
            self.assertEqual([r["path"] for r in rows], [r["path"] for r in baseline])
            self.assertTrue(all(set(r) == {"repo", "ref", "path", "is_backup"} for r in rows))
            with self.conn:
                self.conn.execute("UPDATE docs_fts SET body_raw='changed'")
            return {3}

        with mock.patch.object(indexer, "_connect_readonly_db", trace):
            rows = indexer.search_fts(self.root, "needle", select_ranks=choose)["results"]
        self.assertEqual(rows[2], baseline[2])
        self.assertIn("document", rows[2]["snippet"])
        self.assertEqual([i for i, row in enumerate(rows) if "snippet" in row], [2])
        self.assertEqual(sum(sql.startswith("SELECT body_raw") for sql in traced), 1)

    def test_query_equivalence_for_both_tokenizer_modes(self):
        original = indexer.pretokenize
        queries = ["nftables", "ABC123", "hello world", "123", "FTS5", "a/b.md", "doc*",
                   "a-b", "RENAME_NOREPLACE", "中文 query", "かな", "한글", "𠀀"]
        for jb in (indexer._get_jieba(), None):
            with mock.patch.object(indexer, "_get_jieba", return_value=jb):
                for query in queries:
                    # Reference the pre-fast-path token stream without changing index construction.
                    for split in (False, True):
                        expected = original(query).split()
                        if query.isascii() and query.replace(" ", "").isalnum():
                            self.assertEqual(query.split(), expected)
                        else:
                            with mock.patch.object(indexer, "pretokenize", wraps=original) as cut:
                                indexer._tokenize_fts_query_terms(query, split)
                                cut.assert_called_once_with(query)

    def test_two_term_diagnostics_reuse_strict_scope_and_keep_zero_hits(self):
        self.insert_doc("team/a", "a.md", "circuit configuration", "one")
        self.insert_doc("team/a", "b.md", "timeout", "two", kind="config")
        self.insert_doc("team/b", "c.md", "timeout", "three")
        self.insert_doc("other/a", "d.md", "circuit timeout", "four")
        self.conn.close()

        cases = [
            ("circu* timeout", {"owners": ["team"]}, []),
            ("circu* timeout", {"owners": ["team"], "repo": "a", "kind": "doc"}, [2]),
            ("circuit absentword", {"owners": ["team"], "repo": "b"}, [1, 2]),
            ("circuit absentword", {"owners": []}, [1, 2]),
            ("absentword timeout", {"owners": ["team"]}, [1]),
        ]
        for query, scope, missing in cases:
            with self.subTest(query=query, scope=scope):
                result = indexer.search_fts(self.root, query, **scope)
                self.assertEqual(result["results"], [])
                self.assertEqual(result["match_mode"], "all_terms_and")
                self.assertEqual(result["missing_term_positions"], missing)

        matching = indexer.search_fts(self.root, "circuit timeout")
        self.assertEqual(matching["total"], 1)
        self.assertNotIn("missing_term_positions", matching)
        one_term = indexer.search_fts(self.root, "absentword")
        self.assertNotIn("missing_term_positions", one_term)

    def test_unindexed_kinds_reported_only_for_kinds_absent_from_owner_scope(self):
        self.insert_doc("team/a", "a.md", "alpha beta", "k1")
        self.insert_doc("team/a", "sessions/s.md", "gamma", "k2", kind="session")
        self.insert_doc("other/x", "sessions/t.md", "delta", "k3", kind="session")
        self.insert_doc("other/x", "c.yml", "epsilon", "k4", kind="config")
        self.conn.close()

        cases = [
            # (query, scope, expected unindexed_kinds or None when the key must be absent)
            ("zzzabsent", {"owners": ["team"], "kind": "session"}, None),
            ("zzzabsent", {"owners": ["team"], "kind": "config"}, ["config"]),
            ("zzzabsent", {"owners": ["team"], "kind": "config,doc,config,script"}, ["config", "script"]),
            ("zzzabsent", {"owners": ["team"], "kind": "session", "repo": "nomatch"}, None),
            ("zzzabsent", {"owners": [], "kind": "doc"}, ["doc"]),
            ("zzzabsent", {"owners": [], "kind": "doc,session"}, ["doc", "session"]),
            ("zzzabsent", {"owners": ["team"]}, None),
            ("alpha", {"owners": ["team"], "kind": "doc"}, None),
        ]
        for query, scope, expected in cases:
            with self.subTest(query=query, scope=scope):
                result = indexer.search_fts(self.root, query, **scope)
                if expected is None:
                    self.assertNotIn("unindexed_kinds", result)
                else:
                    self.assertEqual(result["results"], [])
                    self.assertEqual(result["unindexed_kinds"], expected)
        # Kinds held only by another owner do not count for this host scope.
        only_other = indexer.search_fts(self.root, "zzzabsent", owners=["other"], kind="doc")
        self.assertEqual(only_other["unindexed_kinds"], ["doc"])

    def test_unindexed_kind_diagnostic_issues_at_most_one_query(self):
        """Stage 1b P2-1: the kind diagnostic is one SELECT DISTINCT across all requested kinds, never one scan per kind."""
        self.insert_doc("team/a", "a.md", "alpha beta", "k1")
        self.insert_doc("team/a", "sessions/s.md", "gamma", "k2", kind="session")
        self.conn.close()

        real_connect = indexer._connect_readonly_db
        traced = []

        def traced_connect(*args, **kwargs):
            conn = real_connect(*args, **kwargs)
            conn.set_trace_callback(traced.append)
            return conn

        def diag_statements(sql_list):
            out = []
            for sql in sql_list:
                norm = " ".join(str(sql).split())
                if norm.startswith("SELECT DISTINCT docs_fts.kind FROM docs_fts") or norm.startswith(
                    "SELECT 1 FROM docs_fts WHERE docs_fts.kind"
                ):
                    out.append(norm)
            return out

        cases = [
            # (scope, expected diagnostic statement count, expected statement prefix or None)
            ({"owners": ["team"], "kind": "config,doc,script,session,code"}, 1, "SELECT DISTINCT docs_fts.kind"),
            ({"owners": ["team"], "kind": "config,doc"}, 1, "SELECT DISTINCT docs_fts.kind"),
            ({"owners": ["team"], "kind": "config"}, 1, "SELECT 1 FROM docs_fts WHERE docs_fts.kind"),
            ({"owners": [], "kind": "config,doc,script"}, 0, None),
            ({"owners": ["team"]}, 0, None),
        ]
        with mock.patch.object(indexer, "_connect_readonly_db", traced_connect):
            for scope, expected_count, prefix in cases:
                with self.subTest(scope=scope):
                    traced.clear()
                    indexer.search_fts(self.root, "zzzabsent", **scope)
                    diag = diag_statements(traced)
                    self.assertEqual(len(diag), expected_count, diag)
                    if prefix:
                        self.assertTrue(diag[0].startswith(prefix), diag)
            # A query with hits never runs the diagnostic.
            traced.clear()
            hit = indexer.search_fts(self.root, "alpha", owners=["team"], kind="doc,session")
            self.assertTrue(hit["results"])
            self.assertEqual(diag_statements(traced), [])

    def test_two_term_diagnostics_respect_sensitive_path_filter(self):
        self.insert_doc("team/a", ".env", "SensitiveDiagOnlyToken NormalDocToken", "sec-blob")
        self.insert_doc("team/a", "README.md", "NormalDocToken", "pub-blob")
        self.conn.close()

        import os
        prev = os.environ.get("GITEA_BLOCK_SENSITIVE_PATHS")
        try:
            os.environ.pop("GITEA_BLOCK_SENSITIVE_PATHS", None)
            blocked_pair = indexer.search_fts(self.root, "SensitiveDiagOnlyToken AbsentDiagToken", owners=["team"])
            self.assertEqual(blocked_pair["results"], [])
            self.assertEqual(blocked_pair["missing_term_positions"], [1, 2])

            both_in_env = indexer.search_fts(self.root, "SensitiveDiagOnlyToken NormalDocToken", owners=["team"])
            self.assertEqual(both_in_env["results"], [])
            self.assertEqual(both_in_env["missing_term_positions"], [1])

            os.environ["GITEA_BLOCK_SENSITIVE_PATHS"] = "0"
            unblocked = indexer.search_fts(self.root, "SensitiveDiagOnlyToken AbsentDiagToken", owners=["team"])
            self.assertEqual(unblocked["missing_term_positions"], [2])
        finally:
            if prev is None:
                os.environ.pop("GITEA_BLOCK_SENSITIVE_PATHS", None)
            else:
                os.environ["GITEA_BLOCK_SENSITIVE_PATHS"] = prev

    def test_two_term_diagnostics_bound_sensitive_scan(self):
        for i in range(260):
            self.insert_doc("team/a", f"dir_{i:03d}/.env", "BoundedSensitiveToken", f"sec-{i}")
        self.conn.close()

        import os
        prev = os.environ.get("GITEA_BLOCK_SENSITIVE_PATHS")
        try:
            os.environ.pop("GITEA_BLOCK_SENSITIVE_PATHS", None)
            result = indexer.search_fts(self.root, "BoundedSensitiveToken AbsentDiagToken", owners=["team"])
            self.assertEqual(result["results"], [])
            self.assertNotIn("missing_term_positions", result)
        finally:
            if prev is None:
                os.environ.pop("GITEA_BLOCK_SENSITIVE_PATHS", None)
            else:
                os.environ["GITEA_BLOCK_SENSITIVE_PATHS"] = prev

    def test_c6_identical_blob_remains_visible_in_each_repository(self):
        body = "CrossRepoDuplicateSentinel shared runbook"
        self.insert_doc("team/a", "RUNBOOK.md", body, "same-blob-sha")
        self.insert_doc("team/b", "RUNBOOK.md", body, "same-blob-sha")
        self.conn.close()

        result = indexer.search_fts(self.root, "CrossRepoDuplicateSentinel", limit=10)

        self.assertNotIn("error", result)
        self.assertEqual(
            [row["repo"] for row in result["results"]],
            ["team/a", "team/b"],
            "content dedupe must not collapse repository identity",
        )
        self.assertEqual(result["total"], 2)

    def test_c6_dedupe_continues_past_a_full_candidate_window(self):
        body = "CandidateWindowSentinel repeated content"
        for index in range(22):
            self.insert_doc(
                "team/a", f"backup/{index:02d}.md", body, "repeated-blob",
                mtime=2000000100 - index,
            )
        self.insert_doc("team/b", "UNIQUE.md", body, "unique-blob", mtime=1)
        self.conn.close()

        result = indexer.search_fts(self.root, "CandidateWindowSentinel", limit=2)

        self.assertNotIn("error", result)
        self.assertEqual(len(result["results"]), 2, "dedupe must keep scanning available candidates")
        self.assertEqual({row["repo"] for row in result["results"]}, {"team/a", "team/b"})

    def test_r3_pagination_metadata_is_truthful_without_redefining_total(self):
        body = "PaginationTruthSentinel"
        for index in range(3):
            self.insert_doc("team/page", f"UNIQUE-{index}.md", body, f"unique-{index}")
        self.conn.close()

        limited = indexer.search_fts(self.root, "PaginationTruthSentinel", limit=1)
        complete = indexer.search_fts(self.root, "PaginationTruthSentinel", limit=10)

        self.assertEqual(limited["total"], 1, "legacy total remains returned page length")
        self.assertEqual(limited["returned"], 1)
        self.assertIs(limited["has_more"], True)
        self.assertEqual(limited["total_relation"], "gt")
        self.assertEqual(complete["total"], 3)
        self.assertEqual(complete["returned"], 3)
        self.assertIs(complete["has_more"], False)
        self.assertEqual(complete["total_relation"], "eq")

    def test_r3_saturated_dedupe_window_reports_unknown_more(self):
        body = "PaginationUncertainSentinel"
        for index in range(25):
            self.insert_doc(
                "team/page", f"backup/{index:02d}.md", body, "same-blob",
                mtime=2000000100 - index,
            )
        self.conn.close()

        result = indexer.search_fts(self.root, "PaginationUncertainSentinel", limit=1)

        self.assertEqual(result["total"], 1)
        self.assertEqual(result["returned"], 1)
        self.assertIsNone(result["has_more"])
        self.assertEqual(result["total_relation"], "gte")

    def test_c7_repo_filter_treats_underscore_and_percent_as_literals(self):
        body = "LiteralRepoFilterSentinel"
        for index, repo in enumerate((
            "team/foo_bar", "team/fooXbar", "team/foo%bar", "team/fooZZbar",
        )):
            self.insert_doc(repo, "README.md", body, f"blob-{index}")
        self.conn.close()

        underscore = indexer.search_fts(
            self.root, "LiteralRepoFilterSentinel", repo="team/foo_bar", limit=10,
        )
        percent = indexer.search_fts(
            self.root, "LiteralRepoFilterSentinel", repo="team/foo%bar", limit=10,
        )
        explicit_glob = indexer.search_fts(
            self.root, "LiteralRepoFilterSentinel", repo="team/foo*bar", limit=10,
        )

        self.assertEqual([row["repo"] for row in underscore["results"]], ["team/foo_bar"])
        self.assertEqual([row["repo"] for row in percent["results"]], ["team/foo%bar"])
        self.assertEqual(
            {row["repo"] for row in explicit_glob["results"]},
            {"team/foo_bar", "team/fooXbar", "team/foo%bar", "team/fooZZbar"},
            "documented '*' wildcard behavior must remain available",
        )

    def test_install_kind_lookup_handles_duplicate_identities_latest_wins(self):
        self.conn.execute("DROP TRIGGER IF EXISTS doc_kind_insert")
        self.conn.execute("DROP TRIGGER IF EXISTS doc_kind_delete")
        self.conn.execute("DROP TABLE IF EXISTS doc_kind")
        self.conn.execute(
            "INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw) VALUES (?,?,?,?,?,?,?,?)",
            ("team/a", "main", "doc.md", "T1", "hello", "doc", 1, "hello"),
        )
        rid1 = self.conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        self.conn.execute(
            "INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw) VALUES (?,?,?,?,?,?,?,?)",
            ("team/a", "main", "doc.md", "T2", "world", "script", 2, "world"),
        )
        rid2 = self.conn.execute("SELECT last_insert_rowid()").fetchone()[0]
        # Equal row counts bypass the _build_index_locked dedup guard.
        self.conn.execute("DELETE FROM doc_rowid")
        self.conn.execute("INSERT INTO doc_rowid(repo, ref, path, rowid) VALUES (?,?,?,?)", ("team/a", "main", "doc.md", rid1))
        self.conn.execute("INSERT INTO doc_rowid(repo, ref, path, rowid) VALUES (?,?,?,?)", ("team/b", "main", "other.md", rid2))
        self.conn.commit()

        indexer._install_kind_lookup(self.conn)
        row = self.conn.execute(
            "SELECT kind FROM doc_kind WHERE repo=? AND ref=? AND path=?",
            ("team/a", "main", "doc.md"),
        ).fetchone()
        self.assertEqual(row, ("script",), "latest rowid must win when backfilling duplicate identities")
        self.conn.close()

        cases = [
            (["team"], "doc", []),
            (["team"], "session,doc,script,config", ["session", "config"]),
            (["team"], "script,doc", []),
            (["other"], "doc,script", ["doc", "script"]),
            ([], "doc", ["doc"]),
        ]
        for owners, kinds, missing in cases:
            with self.subTest(owners=owners, kinds=kinds):
                result = indexer.search_fts(self.root, "absent", owners=owners, kind=kinds, repo="=team/a")
                self.assertNotIn("error", result)
                self.assertEqual(result["results"], [])
                self.assertEqual(result.get("unindexed_kinds", []), missing)

        hit = indexer.search_fts(self.root, "hello", owners=["team"], kind="doc", repo="=team/a")
        self.assertEqual([row["path"] for row in hit["results"]], ["doc.md"])
        self.assertNotIn("unindexed_kinds", hit)


if __name__ == "__main__":
    unittest.main()
