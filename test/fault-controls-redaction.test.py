#!/usr/bin/env python3
"""v2.0.9 D5: every output of scripts/ci/mutation-fault-controls.py goes through its redaction exit (closes R9).

The canary is generated at run time (never a literal in the repository) and named like a credential env var,
so the shared run-mutation-check redactor replaces it. The reverse sample swaps in an identity redactor and
requires the leak scanner to report every output; mutant d5-redact-bypass makes the same bypass in the
controller itself and must be killed by the positive test.
"""
from pathlib import Path
import importlib.util
import os
import secrets
import sys
import tempfile
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]


def load_controller():
    spec = importlib.util.spec_from_file_location("gs_fault_controls_under_test",
                                                  ROOT / "scripts" / "ci" / "mutation-fault-controls.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class FaultControlsRedactionTest(unittest.TestCase):
    def setUp(self):
        self.mod = load_controller()
        self.canary = "gsfc" + secrets.token_hex(16)
        self.rows = [{"id": "fault-canary", "expected": "KILLED", "status": "KILLED", "returncode": 1, "match": True,
                      "assertions": [{"title": "fault fixture case", "assertion_at": "x.mjs:1",
                                      "message": f"canary control: {self.canary}"}]}]
        self.synthetic = {"canary-copy": f"TAP version 13\nnot ok 1 - x\n  ---\n  actual: '{self.canary}'\n  ...\n"}

    def outputs(self, redact):
        with tempfile.TemporaryDirectory(prefix="gs-fault-redaction-") as td:
            ev = Path(td)
            printed = self.mod.render_rows(self.rows, redact)
            self.mod.write_evidence(ev, self.rows, self.synthetic, redact)
            return self.mod.leak_scan(self.canary, printed, ev)

    def test_canary_never_reaches_terminal_or_evidence(self):
        with mock.patch.dict(os.environ, {self.mod.CANARY_ENV: self.canary}):
            redact = self.mod.rmc._redactor()
        leaks, marker_seen = self.outputs(redact)
        self.assertEqual(leaks, [])
        self.assertTrue(marker_seen, "the redaction marker must replace the canary in the evidence")

    def test_reverse_identity_redactor_is_reported(self):
        leaks, marker_seen = self.outputs(lambda text: text)
        self.assertEqual(sorted(leaks), ["fault-controls.json", "synthetic-canary-copy/stdout.tap", "terminal"])
        self.assertFalse(marker_seen)


if __name__ == "__main__":
    unittest.main()
