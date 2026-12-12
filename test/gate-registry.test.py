#!/usr/bin/env python3
"""v2.0.9 W2: INV-27 gate registry reverse samples (each must FAIL) and the real-tree positive control."""
from pathlib import Path
import copy
import importlib.util
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]


def load_checker():
    spec = importlib.util.spec_from_file_location("gs_static_invariants_under_test",
                                                  ROOT / "scripts" / "ci" / "check-static-invariants.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


CI_SUITE = "ci.yml::test::Run Full Test Suite with Fail-Closed Count Floors"
WIN_PE = "windows-ci.yml::windows-pe::断言 gts.exe 存在且为 PE（MZ 头）"


class GateRegistryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = load_checker()
        cls.inputs = cls.mod.load_gate_registry_inputs()

    def run_check(self, mutate=None):
        registry, workflows, linux_gate, testing_md, ci_files, pkg = copy.deepcopy(self.inputs)
        box = {"registry": registry, "workflows": workflows, "linux_gate": linux_gate,
               "testing_md": testing_md, "ci_files": ci_files, "pkg": pkg}
        if mutate:
            mutate(box)
        return self.mod.check_gate_registry(box["registry"], box["workflows"], box["linux_gate"],
                                            box["testing_md"], box["ci_files"], box["pkg"])

    def step(self, box, wf, job, name):
        return next(s for s in box["workflows"][wf]["jobs"][job]["steps"] if s.get("name") == name)

    def assert_fails(self, mutate, needle):
        errs = self.run_check(mutate)
        self.assertTrue(any(needle in e for e in errs), f"expected a failure containing {needle!r}, got {errs}")

    def test_real_tree_passes(self):
        self.assertEqual(self.run_check(), [])

    def test_gate_step_relabelled_setup_or_publish(self):
        for key in (CI_SUITE, WIN_PE):
            for cls in ("setup", "publish"):
                with self.subTest(key=key, cls=cls):
                    self.assert_fails(lambda b, k=key, c=cls: b["registry"]["steps"].__setitem__(k, c),
                                      "content classifies as gate")

    def test_unlisted_or_local_action_as_setup(self):
        def add(action):
            def mutate(b):
                b["workflows"]["ci.yml"]["jobs"]["test"]["steps"].append({"name": "x", "uses": action})
                b["registry"]["steps"]["ci.yml::test::x"] = "setup"
            return mutate
        for action in ("./.github/actions/run-gates", "someone/test-action@v1"):
            with self.subTest(action=action):
                self.assert_fails(add(action), "content classifies as gate")

    def test_setup_pattern_with_gate_feature(self):
        self.assert_fails(lambda b: b["registry"]["setup_patterns"].append(r"npm ci && npm test"),
                          "setup_patterns entry contains a gate feature")

    def test_unregistered_new_step(self):
        self.assert_fails(lambda b: b["workflows"]["ci.yml"]["jobs"]["test"]["steps"].append(
            {"name": "new", "run": "echo hi"}), "workflow step not registered: ci.yml::test::new")

    def test_registered_step_removed(self):
        def mutate(b):
            steps = b["workflows"]["ci.yml"]["jobs"]["package"]["steps"]
            steps[:] = [s for s in steps if s.get("name") != "Check public-tree hygiene"]
        self.assert_fails(mutate, "registered step no longer exists")

    def test_auto_gate_removed_from_ci(self):
        def mutate(b):
            st = self.step(b, "ci.yml", "test", "Run Full Test Suite with Fail-Closed Count Floors")
            st["run"] = st["run"].replace("python3 scripts/ci/check-static-invariants.py\n", "")
        self.assert_fails(mutate, "gate static-invariants")

    def test_continue_on_error(self):
        def mutate(b):
            self.step(b, "ci.yml", "test", "Run Full Test Suite with Fail-Closed Count Floors")["continue-on-error"] = True
        self.assert_fails(mutate, "continue-on-error")

    def test_condition_changed(self):
        def mutate(b):
            self.step(b, "release.yml", "release", "Attach verified artifacts to GitHub Release")["if"] = "${{ true }}"
        self.assert_fails(mutate, "recorded verbatim in conditions")

    def test_gate_step_marker_removed(self):
        def mutate(b):
            st = self.step(b, "ci.yml", "package", "Check public-tree hygiene")
            st["run"] = st["run"].replace('echo "GATE_OK id=ci-hygiene"', "")
        self.assert_fails(mutate, "does not print GATE_OK id=ci-hygiene")

    def test_workflow_gate_body_cannot_be_bypassed_under_reviewed_digest(self):
        command = "python3 scripts/check-public-hygiene.py --require-history"
        marker = 'echo "GATE_OK id=ci-hygiene"'
        for replacement in (f"# {command}\n{marker}", marker, f"{marker}\n{command}"):
            with self.subTest(replacement=replacement):
                def mutate(box):
                    self.step(box, "ci.yml", "package", "Check public-tree hygiene")["run"] = replacement + "\n"
                self.assert_fails(mutate, "gate body differs from its reviewed SHA-256")

    def test_linux_gate_body_cannot_bypass_a_command_under_reviewed_digest(self):
        command = "bash scripts/ci/check-shellcheck.sh"
        self.assert_fails(lambda box: box.__setitem__(
            "linux_gate", box["linux_gate"].replace(command, f"true || {command}", 1)),
            "scripts/ci/linux-gate.sh: gate body differs from its reviewed SHA-256")

    def test_unregistered_ci_script(self):
        self.assert_fails(lambda b: b["ci_files"].append("scripts/ci/x.py"), "scripts/ci/x.py: not registered")

    def test_manual_gate_missing_from_testing_md(self):
        self.assert_fails(lambda b: b.__setitem__("testing_md", b["testing_md"].replace("| `mutation` |", "| mutation |")),
                          "gate mutation: manual gate missing")

    def test_linux_gate_marker_set_equality(self):
        self.assert_fails(lambda b: b.__setitem__("linux_gate", b["linux_gate"].replace('echo "GATE_OK id=v7-04"\n', "")),
                          "linux-gate entry v7-04 has no GATE_OK line")
        self.assert_fails(lambda b: b.__setitem__("linux_gate", b["linux_gate"] + 'echo "GATE_OK id=extra"\n'),
                          "GATE_OK id=extra but no registered")

    def test_package_test_script_unregistered(self):
        self.assert_fails(lambda b: b["pkg"].__setitem__("test:new", "bash scripts/new-gate.sh"),
                          "package.json test:new: scripts/new-gate.sh not registered")


if __name__ == "__main__":
    unittest.main()
