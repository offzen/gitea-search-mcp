#!/usr/bin/env python3
"""Tests for H-4: explicit -r not in mirror returns structured zero-hit instead of failing."""
from pathlib import Path
import importlib.machinery
import importlib.util
import json
import os
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(__file__).resolve().parents[1]


def _load_gts_module():
    loader = importlib.machinery.SourceFileLoader('gts_mod', str(SOURCE / 'bin' / 'gts'))
    spec = importlib.util.spec_from_loader('gts_mod', loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


class RepoZeroHitTest(unittest.TestCase):
    def test_explicit_repo_equality(self):
        gts = _load_gts_module()
        match = gts.fnmatch_any
        self.assertTrue(match("team/docs", " =docs "))
        for typo in ("=docz", "=team/docz"):
            self.assertEqual(gts.suggest_repos([typo], ["team/docs"]), ["team/docs"])
        self.assertTrue(match("team/docs", "=DOCS"))
        self.assertFalse(match("team/docs2", "=docs"))
        self.assertFalse(match("team/docs", "=other/docs"))
        self.assertFalse(match("team/docs", "=doc*"))
        self.assertTrue(match("team/docs2", "docs"))

    def test_suggest_repos_respects_dist_and_strict_cell_budget(self):
        gts_mod = _load_gts_module()
        self.assertEqual(
            gts_mod.suggest_repos(['a' * 20], ['o/' + ('a' * 4 + 'b' * 16), 'o/' + ('a' * 3 + 'b' * 17)]),
            ['o/' + ('a' * 4 + 'b' * 16)],
        )

        # 128-char filter against 120 128-char repos must never exceed _SUGGEST_MAX_CELLS (250,000)
        filt = 'o/' + ('x' * 126)
        inv = [f'o/{i:03d}' + ('y' * 123) for i in range(120)]
        total_cells = 0
        orig_ed = gts_mod._edit_distance_bounded

        def counting_ed(a, b, limit, budget):
            nonlocal total_cells
            res = orig_ed(a, b, limit, budget)
            total_cells += res[1]
            return res

        gts_mod._edit_distance_bounded = counting_ed
        try:
            gts_mod.suggest_repos([filt], inv)
        finally:
            gts_mod._edit_distance_bounded = orig_ed
        self.assertLessEqual(total_cells, gts_mod._SUGGEST_MAX_CELLS)

    def test_doc_search_with_nonexistent_repo_returns_zero_hit_json(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            app = root / 'app'
            (app / 'bin').mkdir(parents=True)
            shutil.copytree(SOURCE / 'lib', app / 'lib')
            shutil.copy2(SOURCE / 'bin/gts', app / 'bin/gts')
            mirror = root / 'mirror'
            (mirror / 'one').mkdir(parents=True)
            (mirror / 'one' / 'existing-repo.git').mkdir(parents=True)

            command = [
                os.sys.executable,
                str(app / 'bin/gts'),
                '--mirror-root', str(mirror),
                '--owners', 'one',
                '-D', '--json',
                '-r', 'nonexistent-owner/nope',
                'docker',
            ]
            res = subprocess.run(command, env={**os.environ}, text=True, capture_output=True, encoding='utf-8')
            self.assertEqual(res.returncode, 0, res.stderr)
            payload = json.loads(res.stdout)
            self.assertEqual(payload['total'], 0)
            self.assertEqual(payload['results'], [])
            self.assertEqual(payload['repos_hit'], 0)
            self.assertEqual(payload['repos_scanned'], 0)
            self.assertTrue(payload.get('repo_unmatched'))
            self.assertIn('nonexistent-owner/nope', payload['repo_unmatched'])
            self.assertTrue(payload.get('note', '').startswith('REPO_NOT_IN_MIRROR'))


if __name__ == '__main__':
    unittest.main()
