#!/usr/bin/env python3
"""Python unit contracts for query-only vector configuration resolution."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path


def _force_utf8_stdio() -> None:
    for s in (sys.stdout, sys.stderr):
        if s is not None and hasattr(s, "reconfigure"):
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_force_utf8_stdio()

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "lib"))

from config import resolve_config  # noqa: E402

VECTOR_ENV_KEYS = (
    "GITEA_MIRROR_ROOT", "GITEA_MIRROR_PATH", "GITQ_MIRROR_ROOT",
    "GITEA_OWNERS", "GITEA_OWNER", "GITQ_OWNER", "GITEA_SEARCH_CONFIG",
    "XDG_CONFIG_HOME", "XDG_DATA_HOME", "APPDATA", "LOCALAPPDATA",
    "GITEA_VECTOR_ENABLED", "GITEA_VECTOR_DEFAULT_MODE",
    "GITEA_EMBED_PROVIDER", "GITEA_EMBED_QUERY_URL",
    "GITEA_EMBED_MODEL", "GITEA_EMBED_DIMENSION",
    "GITEA_EMBED_QUERY_PREFIX", "GITEA_EMBED_API_KEY",
    "GITEA_VECTOR_STORE", "GITEA_VECTOR_URL", "GITEA_VECTOR_COLLECTION",
    "GITEA_VECTOR_REPO_FILTER_MODE", "GITEA_VECTOR_API_KEY",
)


class VectorConfigTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_env = dict(os.environ)
        self._tmp = tempfile.TemporaryDirectory(prefix="gts-py-vec-cfg-")
        self.dir = Path(self._tmp.name)
        home = self.dir / "home"
        home.mkdir()
        for key in VECTOR_ENV_KEYS:
            os.environ.pop(key, None)
        os.environ["HOME"] = str(home)
        os.environ["USERPROFILE"] = str(home)

    def tearDown(self) -> None:
        os.environ.clear()
        os.environ.update(self._saved_env)
        self._tmp.cleanup()

    def test_defaults_opt_in_disabled(self) -> None:
        cfg_file = self.dir / "config.json"
        cfg_file.write_text(json.dumps({"gitea": {"owners": ["team"]}}), encoding="utf-8")
        r = resolve_config(config_path=str(cfg_file))
        self.assertTrue(r["valid"])
        self.assertFalse(r["vector"]["enabled"])
        self.assertEqual(r["vector"]["default_mode"], "lexical")
        self.assertEqual(r["vector"]["store"]["repo_filter_mode"], "auto")
        self.assertNotIn("chunking", r["vector"])
        self.assertNotIn("safety", r["vector"])

    def test_secret_in_config_rejected_without_echo(self) -> None:
        cfg_file = self.dir / "config.json"
        canary = "py-secret-canary-999"
        cfg_file.write_text(json.dumps({
            "gitea": {"owners": ["team"]},
            "vector": {"store": {"api_key": canary}},
        }), encoding="utf-8")
        r = resolve_config(config_path=str(cfg_file))
        self.assertFalse(r["valid"])
        self.assertIn("is not allowed in config.json", r["errors"][0])
        self.assertNotIn(canary, json.dumps(r))

    def test_bool_not_accepted_as_int(self) -> None:
        cfg_file = self.dir / "config.json"
        cfg_file.write_text(json.dumps({
            "gitea": {"owners": ["team"]},
            "vector": {"rrf_k": True, "embedding": {"dimension": False}},
        }), encoding="utf-8")
        r = resolve_config(config_path=str(cfg_file))
        self.assertFalse(r["valid"])
        joined = "\n".join(r["errors"])
        self.assertIn('"vector.rrf_k" must be an integer >= 1', joined)
        self.assertIn('"vector.embedding.dimension" must be an integer >= 1', joined)

    def test_env_override_and_zero_echo(self) -> None:
        os.environ["GITEA_OWNERS"] = "team"
        os.environ["GITEA_VECTOR_ENABLED"] = "true"
        os.environ["GITEA_EMBED_PROVIDER"] = "openai"
        os.environ["GITEA_EMBED_QUERY_URL"] = "http://127.0.0.1:18898/v1/embeddings"
        os.environ["GITEA_VECTOR_STORE"] = "http"
        os.environ["GITEA_VECTOR_URL"] = "http://127.0.0.1:16333/query"
        os.environ["GITEA_VECTOR_REPO_FILTER_MODE"] = "bare"
        os.environ["GITEA_EMBED_API_KEY"] = "secret-openai-zero-echo"
        os.environ["GITEA_VECTOR_API_KEY"] = "secret-qdrant-zero-echo"
        r = resolve_config()
        self.assertTrue(r["valid"])
        self.assertTrue(r["vector"]["enabled"])
        self.assertEqual(r["vector"]["default_mode"], "hybrid")
        self.assertEqual(r["vector"]["store"]["provider"], "http")
        self.assertEqual(r["vector"]["store"]["repo_filter_mode"], "bare")
        self.assertTrue(r["vector"]["embedding"]["api_key_configured"])
        self.assertTrue(r["vector"]["store"]["api_key_configured"])
        dumped = json.dumps(r)
        self.assertNotIn("secret-openai-zero-echo", dumped)
        self.assertNotIn("secret-qdrant-zero-echo", dumped)


if __name__ == "__main__":
    unittest.main()
