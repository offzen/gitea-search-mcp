#!/usr/bin/env python3
"""Unit contracts for scripts/collect-test-counts.py."""
from __future__ import annotations

import importlib.util
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("collect_test_counts", ROOT / "scripts/collect-test-counts.py")
assert SPEC and SPEC.loader
mod = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(mod)


def completed(stdout: str = "", stderr: str = "", rc: int = 0) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], rc, stdout, stderr)


class CollectCountsTest(unittest.TestCase):
    TAP = "\n".join(["# tests 124", "# pass 120", "# fail 0", "# cancelled 0", "# skipped 4", "# todo 0"])
    DEFAULT = "\n".join(["ℹ tests 124", "ℹ pass 120", "ℹ fail 0", "ℹ cancelled 0", "ℹ skipped 4", "ℹ todo 0"])

    def test_native_windows_requires_both_exit_codes_and_real_points(self) -> None:
        good = "\n".join(mod._synthetic_tap(mod.WINDOWS_MIN_NODE_PASS))
        for i, label in enumerate(["W7-2", "W8-6", "W8-7", "W8-8", "W8-9",
                                  "explicit probe and doctor preserve literal arguments and keep wrapper output private"], 1):
            good = good.replace(f"ok {i} - t{i}\n", f"ok {i} - {label}\n")
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(sys, "platform", "win32"):
            tap = pathlib.Path(tmp) / "win.tap"
            for idx, (data, rc, expected) in enumerate([(good, 0, 0), (good, 7, 7), ("", 0, 1),
                    (good.replace("W7-2", "missing"), 0, 1), (good.replace("W8-9", "W8-9 # SKIP"), 0, 1)]):
                def emit(command, **kwargs):
                    kwargs["stdout"].write(data.encode())
                    return completed(rc=rc)
                with self.subTest(idx=idx), mock.patch.object(subprocess, "run", side_effect=emit):
                    self.assertEqual(mod.run_native_node(tap.with_suffix(f".{idx}")), expected)

    def test_native_linux_requires_local_modules(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            if sys.platform == "linux":
                (root / "node_modules").symlink_to(root)
            with (mock.patch.object(sys, "platform", "linux"),
                  mock.patch.object(mod, "__file__", str(root / "scripts/count.py")),
                  mock.patch.object(subprocess, "run") as run):
                with self.assertRaisesRegex(SystemExit, "npm ci"):
                    mod.run_native_node(root / "linux.tap")
                run.assert_not_called()

    def test_parses_tap_and_default_summaries(self) -> None:
        for output, patterns in ((self.TAP, mod.TAP_SUMMARY), (self.DEFAULT, mod.SPEC_SUMMARY)):
            with self.subTest(output=output[:5]):
                counts = mod.parse_node_summary(output, patterns)
                self.assertEqual(counts, {"total": 124, "pass": 120, "fail": 0, "cancelled": 0, "skipped": 4, "todo": 0})
                self.assertIsNone(mod.validate_node(counts))

    def test_falls_back_only_when_tap_is_unparseable(self) -> None:
        with mock.patch.object(mod, "run", side_effect=[completed("not a summary"), completed(self.DEFAULT)]):
            counts, reporter, ok = mod.node_counts()
        self.assertEqual(reporter, "default")
        self.assertTrue(ok)
        self.assertEqual(counts["skipped"], 4)
        with mock.patch.object(mod, "run", return_value=completed(self.TAP, rc=1)) as runner:
            _, reporter, ok = mod.node_counts()
        self.assertEqual(runner.call_count, 1)
        self.assertEqual(reporter, "tap")
        self.assertFalse(ok)

    def test_rejects_zero_bool_negative_and_inconsistent_counts(self) -> None:
        good = {"total": 124, "pass": 120, "fail": 0, "cancelled": 0, "skipped": 4, "todo": 0}
        cases = [
            ({**good, "total": 0, "pass": 0, "skipped": 0}, "0 tests"),
            ({**good, "pass": True}, "not a non-negative integer"),
            ({**good, "skipped": -1}, "not a non-negative integer"),
            ({**good, "total": 123}, "do not add up"),
        ]
        for value, text in cases:
            with self.subTest(text=text):
                self.assertIn(text, mod.validate_node(value) or "")

    def test_suite_inventory_includes_all_product_regressions(self) -> None:
        self.assertEqual(len(mod.PYTHON_SUITES), 13)
        for suite in (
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
        ):
            self.assertIn(suite, mod.PYTHON_SUITES)

    def test_python_suites_reject_missing_dependency_or_skipped_tests(self) -> None:
        skipped = completed(stderr="Ran 4 tests in 0.001s\n\nOK (skipped=4)\n")
        missing = completed(stderr="ModuleNotFoundError: No module named 'yaml'\n", rc=1)
        with mock.patch.object(mod, "PYTHON_SUITES", ("test/profile-yaml.test.py",)), \
             mock.patch.object(mod, "run", side_effect=[skipped]):
            records, ok = mod.python_suites()
        self.assertFalse(ok)
        self.assertEqual(records[0]["tests"], 4)
        self.assertFalse(records[0]["ok"])
        with mock.patch.object(mod, "PYTHON_SUITES", ("test/profile-yaml.test.py",)), \
             mock.patch.object(mod, "run", side_effect=[missing]):
            records, ok = mod.python_suites()
        self.assertFalse(ok)
        self.assertFalse(records[0]["ran"])

    def test_main_runs_without_output_and_writes_schema2_when_requested(self) -> None:
        node = {"total": mod.MIN_NODE_PASS + 4, "pass": mod.MIN_NODE_PASS, "fail": 0, "cancelled": 0, "skipped": 4, "todo": 0}
        python = [{"suite": f"suite-{i}", "ran": True, "ok": True, "tests": i + 1} for i in range(len(mod.PYTHON_SUITES))]
        with mock.patch.object(mod, "node_counts", return_value=(node, "tap", True)), \
             mock.patch.object(mod, "python_suites", return_value=(python, True)), \
             mock.patch.object(mod, "e2e_count", return_value=({"pass": 31, "fail": 0}, True)), \
             mock.patch.object(sys, "argv", ["collect-test-counts.py"]):
            self.assertEqual(mod.main(), 0)

        with tempfile.TemporaryDirectory() as td, \
             mock.patch.object(mod, "node_counts", return_value=(node, "tap", True)), \
             mock.patch.object(mod, "python_suites", return_value=(python, True)), \
             mock.patch.object(mod, "e2e_count", return_value=({"pass": 31, "fail": 0}, True)), \
             mock.patch.object(sys, "argv", ["collect-test-counts.py", "--output", str(pathlib.Path(td) / "counts.json")]):
            self.assertEqual(mod.main(), 0)
            data = json.loads((pathlib.Path(td) / "counts.json").read_text())
        self.assertEqual(data["schema"], 2)
        self.assertEqual(data["node_skipped"], 4)
        self.assertEqual(data["python_suites"], len(mod.PYTHON_SUITES))
        self.assertEqual(data["e2e"], {"pass": 31, "fail": 0})

    def test_main_refuses_zero_or_below_floor_suites(self) -> None:
        low_node = {"total": 14, "pass": 10, "fail": 0, "cancelled": 0, "skipped": 4, "todo": 0}
        python = [{"suite": f"suite-{i}", "ran": True, "ok": True, "tests": 1} for i in range(7)]
        with mock.patch.object(mod, "node_counts", return_value=(low_node, "tap", True)), \
             mock.patch.object(mod, "python_suites", return_value=(python, True)), \
             mock.patch.object(mod, "e2e_count", return_value=({"pass": 31, "fail": 0}, True)), \
             mock.patch.object(sys, "argv", ["collect-test-counts.py"]):
            self.assertEqual(mod.main(), 1)

    def test_print_runner_identity_standalone(self) -> None:
        with mock.patch.object(mod, "runner_identity", return_value="RUNNER_IDENTITY fixture"), \
             mock.patch.object(sys, "argv", ["collect-test-counts.py", "--print-runner-identity"]), \
             mock.patch("builtins.print") as printer:
            self.assertEqual(mod.main(), 0)
        printer.assert_called_once_with("RUNNER_IDENTITY fixture")


if __name__ == "__main__":
    unittest.main()
