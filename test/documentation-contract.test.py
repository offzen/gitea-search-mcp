#!/usr/bin/env python3
"""Static contracts keeping repository documentation layout, links, and capability boundaries aligned with code."""
from __future__ import annotations

import importlib.util
import json
import pathlib
import re
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent

FENCED_BLOCK_RE = re.compile(r"```[\s\S]*?```")
MARKDOWN_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")


def strip_fenced_code(text: str) -> str:
    return FENCED_BLOCK_RE.sub("", text)


def github_heading_slugs(text: str) -> set[str]:
    body = strip_fenced_code(text)
    slugs: set[str] = set()
    counts: dict[str, int] = {}
    for match in re.finditer(r"^(#{1,6})\s+(.+?)\s*$", body, re.MULTILINE):
        raw = match.group(2).strip()
        raw = re.sub(r"`([^`]*)`", r"\1", raw)
        raw = re.sub(r"!\[([^\]]*)\]\([^)]*\)", r"\1", raw)
        raw = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", raw)
        chars: list[str] = []
        for ch in raw.lower():
            if ch in (" ", "-"):
                chars.append("-")
            elif ch.isalnum() or ch == "_":
                chars.append(ch)
        slug = "".join(chars)
        seen = counts.get(slug, 0)
        counts[slug] = seen + 1
        slugs.add(slug if seen == 0 else f"{slug}-{seen}")
    return slugs


class DocumentationContractTest(unittest.TestCase):
    def read(self, relative: str) -> str:
        return (ROOT / relative).read_text(encoding="utf-8")

    def test_native_node_instructions(self) -> None:
        guide = self.read("docs/dev/TESTING.md")
        for command in ("python scripts/collect-test-counts.py --native-node-out win.tap",
                        "timeout 120 python3 scripts/collect-test-counts.py --native-node-out wsl.tap"):
            self.assertIn(command, guide)
        self.assertNotIn("--windows-node-tap out-full/node-full-tap.txt --skip-e2e", guide)

    def test_root_markdown_layout_stays_minimal_and_clean(self) -> None:
        root_mds = sorted(p.name for p in ROOT.glob("*.md"))
        self.assertEqual(
            root_mds,
            ["CHANGELOG.md", "CONTRIBUTING.md", "README.md", "UPGRADING.md"],
            f"Root directory should keep only the 4 standard open-source .md files; found: {root_mds}",
        )
        for retired in ("RELEASE-NOTES.md", "PROJECT-STATE.md", "MANUAL.md", "WINDOWS-PORT.md", "WIKI.md", "CODE-INDEX.md"):
            self.assertFalse((ROOT / retired).exists(), f"Retired root document must not return: {retired}")
        for expected in (
            "docs/GETTING-STARTED.md",
            "docs/USAGE.md",
            "docs/POST-INSTALL.md",
            "docs/OPERATIONS.md",
            "docs/BOUNDARIES.md",
            "docs/TOOL-NAMING.md",
            "docs/dev/RELEASE.md",
            "docs/dev/ENGINEERING-NOTES.md",
            "docs/dev/DEVELOPER-HANDOFF.md",
            "docs/dev/TESTING.md",
            "docs/dev/SIBLING-AUDIT-LEDGER.md",
        ):
            self.assertTrue((ROOT / expected).is_file(), f"Missing expected doc: {expected}")

    def test_all_relative_markdown_links_and_anchors_resolve(self) -> None:
        doc_files = [
            ROOT / "README.md",
            ROOT / "CHANGELOG.md",
            ROOT / "UPGRADING.md",
            ROOT / "CONTRIBUTING.md",
            *sorted((ROOT / "docs").glob("*.md")),
            *sorted((ROOT / "docs" / "dev").glob("*.md")),
            *sorted((ROOT / "extras").rglob("*.md")),
        ]
        shipped_mds = {
            (ROOT / "README.md").resolve(),
            (ROOT / "CHANGELOG.md").resolve(),
            (ROOT / "UPGRADING.md").resolve(),
            *(p.resolve() for p in (ROOT / "docs").glob("*.md")),
            *(p.resolve() for p in (ROOT / "extras").rglob("*.md")),
        }
        slug_cache: dict[pathlib.Path, set[str]] = {
            doc.resolve(): github_heading_slugs(doc.read_text(encoding="utf-8"))
            for doc in doc_files
        }
        for doc in doc_files:
            doc_resolved = doc.resolve()
            is_shipped = doc_resolved in shipped_mds
            body = strip_fenced_code(doc.read_text(encoding="utf-8"))
            for raw_target in MARKDOWN_LINK_RE.findall(body):
                target = raw_target.strip().split()[0]
                if target.startswith(("http://", "https://", "mailto:")):
                    continue
                rel_path, sep, fragment = target.partition("#")
                resolved = doc_resolved if not rel_path else (doc.parent / rel_path).resolve()
                self.assertTrue(
                    resolved.exists(),
                    f"Broken relative link in {doc.relative_to(ROOT)}: {raw_target!r} -> {resolved}",
                )
                if is_shipped:
                    rel_from_root = resolved.relative_to(ROOT).as_posix()
                    self.assertFalse(
                        rel_from_root == "CONTRIBUTING.md" or rel_from_root.startswith(("docs/dev/", "test/", "scripts/ci/")),
                        f"Shipped npm doc {doc.relative_to(ROOT)} links relatively to excluded path {rel_from_root!r}; use an absolute GitHub URL",
                    )
                if sep and fragment and resolved.suffix.lower() == ".md":
                    slugs = slug_cache.setdefault(
                        resolved,
                        github_heading_slugs(resolved.read_text(encoding="utf-8")),
                    )
                    self.assertIn(
                        fragment.lower(),
                        slugs,
                        f"Broken heading anchor in {doc.relative_to(ROOT)}: {raw_target!r} (available: {sorted(slugs)})",
                    )

    def test_readme_badge_and_changelog_header_match_package_version(self) -> None:
        pkg = json.loads(self.read("package.json"))
        version = pkg["version"]
        readme = self.read("README.md")
        changelog = self.read("CHANGELOG.md")
        self.assertIn(f"Version-v{version}-blue", readme)
        self.assertRegex(changelog, rf"(?m)^## \[{re.escape(version)}\](?:\s|$)")

    def test_v208_changelog_records_the_two_c5_review_corrections(self) -> None:
        """The shipped CHANGELOG must keep the two C5 review-correction rules of the 2.0.8 gate.

        CHANGELOG.md is inside the published npm package (package.json "files"), so an omitted rule
        ships to users and cannot be corrected without a new release OID. This asserts semantic
        markers only (error codes / API identifiers), never exact prose, so editorial rewording of
        the section does not fail the gate while dropping a rule does.
        """
        changelog = self.read("CHANGELOG.md")
        section = re.search(r"(?ms)^## \[2\.0\.8\](.*?)(?=^## \[|\Z)", changelog)
        self.assertIsNotNone(section, "CHANGELOG.md must contain a [2.0.8] section")
        body = section.group(1)

        # Rule 1: each bullet must bind marker <-> rule description in the same entry (B2).
        bullets = [m.group(0) for m in re.finditer(r"(?ms)^- .*?(?=^- |\Z)", body)]
        self.assertTrue(
            any("incomplete_tap" in b and re.search(r"(?i)yaml", b) for b in bullets),
            "The [2.0.8] CHANGELOG section must bind incomplete_tap and TAP YAML diagnostics "
            "in the same bullet entry (C5 review correction).",
        )

        # Rule 2: async fixtures await the child exit before asserting frames in the same entry.
        self.assertTrue(
            any("ERR_FIXTURE_INFRA" in b and ("awaitChildExit" in b or "child exit" in b.lower()) for b in bullets),
            "The [2.0.8] CHANGELOG section must bind ERR_FIXTURE_INFRA and awaitChildExit/child exit "
            "in the same bullet entry (C5 review correction).",
        )

    def test_v208_changelog_states_where_repo_suggestions_are_redacted(self) -> None:
        """`gts -D --json` prints raw `repo_suggestions`; only the MCP server redacts them when rendering.

        The original [2.0.8] P5 entry claimed the CLI applied "the same ... redaction as `search_code`",
        which the CLI does not do. The entry must say the CLI JSON carries raw repository names and
        that redaction happens at MCP rendering, and must not reintroduce the CLI redaction claim.
        """
        changelog = self.read("CHANGELOG.md")
        section = re.search(r"(?ms)^## \[2\.0\.8\](.*?)(?=^## \[|\Z)", changelog)
        self.assertIsNotNone(section, "CHANGELOG.md must contain a [2.0.8] section")
        body = section.group(1)
        p5 = next((ln for ln in body.splitlines() if "repo_suggestions" in ln and "gts -D --json" in ln), None)
        self.assertIsNotNone(p5, "The [2.0.8] P5 entry must describe `gts -D --json` `repo_suggestions`")
        self.assertNotRegex(
            p5,
            r"(?i)limit\s+and\s+redaction\s+as\s+`search_code`",
            "The [2.0.8] P5 entry must not claim the `gts -D --json` CLI output is redacted (R2).",
        )
        # Semantic markers, not verbatim prose: rewording passes, dropping either claim fails.
        self.assertRegex(
            p5,
            r"(?i)\bCLI\b[^.;]*\braw\b[^.;]*\brepository names\b",
            "The [2.0.8] P5 entry must state that the CLI JSON output carries raw repository names (R2).",
        )
        self.assertRegex(
            p5,
            r"(?i)\bredact\w*\b[^.;]*\bMCP\b[^.;]*\brender",
            "The [2.0.8] P5 entry must state that redaction happens when the MCP server renders it (R2).",
        )

    def test_readme_and_changelog_stay_free_of_retired_governance_jargon(self) -> None:
        readme = self.read("README.md")
        for retired_phrase in ("exact-SHA 的 provenance", "私有 GitHub staging", "重新冻结 D/P", "版本号本身不证明工作树已通过发布门禁"):
            self.assertNotIn(retired_phrase, readme)
        changelog_top = self.read("CHANGELOG.md").split("## [1.2.2]", 1)[0]
        self.assertNotIn("not their live publication status", changelog_top)
        self.assertNotIn("provenance-only commit", changelog_top)

    def test_no_zero_python_fallback_and_neutral_tools_documented(self) -> None:
        readme = self.read("README.md")
        boundaries = self.read("docs/BOUNDARIES.md")
        naming = self.read("docs/TOOL-NAMING.md")
        forbidden = ("node" + "-fallback", "GITEA_FORCE_" + "NODE_FALLBACK", "needs" + "Fallback")
        for doc in (readme, boundaries, naming):
            for token in forbidden:
                self.assertNotIn(token, doc)
            for tool in ("search_code", "search_docs", "read_file", "list_repositories", "sync_mirror"):
                self.assertIn(tool, doc)
        self.assertIn("--dump-schema", readme)
        self.assertIn("UPGRADING.md", readme)

    def test_windows_and_user_boundary_claims_stay_truthful(self) -> None:
        operations = self.read("docs/OPERATIONS.md")
        eng_notes = self.read("docs/dev/ENGINEERING-NOTES.md")
        readme = self.read("README.md")
        usage = self.read("docs/USAGE.md")
        post_install = self.read("docs/POST-INSTALL.md")
        contributing = self.read("CONTRIBUTING.md")

        self.assertIn("拒绝 NUL、CR/LF", operations)
        self.assertIn("拒绝 NUL、CR 与 LF", eng_notes)
        self.assertNotIn("彻底防御搜索词中恶意注入", operations)
        self.assertIn("不会扫描或导入", readme)
        self.assertIn("不会递归探测或导入已有本地 Git 仓库", operations)
        self.assertIn("已有不同配置、软链接或非普通文件会被拒绝且保持不动", readme)
        self.assertIn("当前默认分类器把 `*.py` 归入 `code`", usage)
        self.assertIn("做一次真实端到端调用", post_install)
        self.assertIn("安装器有意不自动复制", post_install)
        self.assertIn("npm run test:all", contributing)
        self.assertIn("PyYAML", contributing)
        handoff = self.read("docs/dev/DEVELOPER-HANDOFF.md")
        boundaries = self.read("docs/BOUNDARIES.md")
        upgrading = self.read("UPGRADING.md")
        self.assertNotIn("PR 触发目标目前为 `main` 和 `release/**`", handoff)
        self.assertIn("policy_fp", handoff)
        self.assertIn("--only-repos", handoff)
        self.assertIn("GITEA_PERF_LOG", operations)
        self.assertIn("GITEA_PERF_LOG=0", boundaries)
        self.assertIn("v2.0.4", upgrading)
        # v2.0.8 stdin EOF: CANCELLED only covers started children; the upgrade note must keep the
        # SHUTTING_DOWN split and the documented hybrid / read_file exceptions (cross-family D2-01/D2-02).
        eof_note = next((ln for ln in upgrading.splitlines() if ln.startswith("> 注（v2.0.8）")), "")
        for marker in ("CANCELLED", "SHUTTING_DOWN", "FTS_DEGRADED", "REF_NOT_FOUND", "PATH_NOT_FOUND"):
            self.assertIn(marker, eof_note, f"UPGRADING.md v2.0.8 note must mention {marker} for stdin EOF")
        cancelled_row = next((ln for ln in usage.splitlines() if ln.startswith("| `CANCELLED` |")), "")
        self.assertIn("子进程已启动", cancelled_row, "USAGE.md CANCELLED row must scope stdin EOF to started children")
        self.assertIn("SHUTTING_DOWN", cancelled_row, "USAGE.md CANCELLED row must point not-started requests to SHUTTING_DOWN")
        self.assertIn("v2.0.5", upgrading)
        self.assertIn("GITEA_GIT_USER", operations)
        self.assertIn("runtime_policy", operations)
        self.assertIn("GITEA_VECTOR_ENABLED", operations)
        self.assertIn("gitea.url", usage)
        self.assertNotIn("有意不支持 `gitea.url`", operations)
        self.assertNotIn("`config.json` 有意不读取 `gitea.url`", usage)
        self.assertNotIn("npm install 不提供 Python CLI", boundaries)
        self.assertIn("VECTOR_DEGRADED", boundaries)
        self.assertIn("vector_indexer", boundaries)
        self.assertIn("fuseRrf", handoff)
        skill = self.read("extras/dsh-skill/gitea-search/SKILL.md")
        self.assertLess(len(skill), 8192, "Bundled SKILL.md must stay strictly under 8,192 chars")
        self.assertIn("VECTOR_DEGRADED", skill)
        self.assertIn("hybrid", skill)
        self.assertIn("gitea.url", skill)
        server_mjs = self.read("lib/server.mjs")
        self.assertIn("VECTOR_DEGRADED", server_mjs)
        self.assertIn("mode=lexical|semantic|hybrid", server_mjs)
        for gh_tpl in (
            ".github/ISSUE_TEMPLATE/bug_report.yml",
            ".github/ISSUE_TEMPLATE/feature_request.yml",
            ".github/ISSUE_TEMPLATE/config.yml",
            ".github/PULL_REQUEST_TEMPLATE.md",
        ):
            p = ROOT / gh_tpl
            self.assertTrue(p.is_file() and p.stat().st_size > 80, f"Missing or empty GitHub template: {gh_tpl}")
        changelog = self.read("CHANGELOG.md")
        self.assertIn('leading-`"` paths reversibly', changelog)
        self.assertIn("FTS_DB_BUSY:", changelog)
        self.assertIn('以双引号 `"` 开头', usage)
        self.assertIn("FTS_DB_BUSY", usage)
        self.assertIn('以双引号 `"` 开头', upgrading)
        self.assertIn("PRAGMA wal_checkpoint(TRUNCATE)", operations)
        self.assertNotIn("dsh-archive-viewer", operations)
        self.assertIn("agent-archive-viewer", operations)
        self.assertIn("archive-viewer mcp link", operations)
        self.assertIn("scripts/import-local.sh", boundaries)
        self.assertIn("state/last_ok", changelog)
        self.assertIn("state/last_ok", handoff)
        testing_doc = self.read("docs/dev/TESTING.md")
        ledger = self.read("docs/dev/SIBLING-AUDIT-LEDGER.md")
        self.assertIn("T-01..T-09", ledger)
        rmc_spec = importlib.util.spec_from_file_location("rmc_doc_chk", ROOT / "scripts/ci/run-mutation-check.py")
        assert rmc_spec and rmc_spec.loader
        rmc_mod = importlib.util.module_from_spec(rmc_spec)
        sys.modules["rmc_doc_chk"] = rmc_mod
        rmc_spec.loader.exec_module(rmc_mod)
        mutant_count = len(rmc_mod.MUTANTS)
        mutant_targets = sorted({m.rel_path for m in rmc_mod.MUTANTS})
        self.assertIn(f"{mutant_count} 个靶向变异体", ledger)
        self.assertIn(f"{mutant_count} targeted mutants", changelog)
        self.assertIn(f"共 {len(mutant_targets)} 个核心模块/脚本", testing_doc)
        for target_rel in mutant_targets:
            self.assertIn(f"`{target_rel}`", testing_doc)

    def test_package_python_suites_match_collect_test_counts_inventory(self) -> None:
        pkg = json.loads(self.read("package.json"))
        cmd = pkg["scripts"]["test:python"]
        pkg_suites = tuple(
            part.strip().removeprefix("python3 ").strip()
            for part in cmd.split("&&")
            if part.strip().startswith("python3 ")
        )
        spec = importlib.util.spec_from_file_location("collect_test_counts", ROOT / "scripts/collect-test-counts.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        self.assertEqual(pkg_suites, tuple(mod.PYTHON_SUITES))


if __name__ == "__main__":
    unittest.main()
