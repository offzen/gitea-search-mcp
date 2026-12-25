# Contributing to gitea-search-mcp

Thank you for your interest in contributing to `gitea-search-mcp` (formerly `dsh-gitea-search`)!

## Open Source Governance & Pipeline

This repository is maintained openly under the Apache-2.0 license.
We actively welcome community contributions, bug reports, and pull requests!

- **Public Repository & PR Mainline**: [https://github.com/offzen/gitea-search-mcp](https://github.com/offzen/gitea-search-mcp)
- **CI Automation**: Every Pull Request triggers automated GitHub Actions workflows running the 31-assertion E2E regression suite (31 on Linux/macOS; Windows Git Bash skips 3 POSIX-only checks) plus unit and packaging gates across supported Node.js and Python versions.
- **Release Discipline**: Pull requests are verified by the workflows in this repository. Merging a PR does **not** imply automatic synchronization or release to another forge; maintainers handle any downstream candidate or release step separately, without force-moving existing tags.

Start with the [developer handoff guide (中文)](docs/dev/DEVELOPER-HANDOFF.md) for the request paths, index lifecycle, and review cases.

## How to Contribute

1. **Fork & Clone**: Fork the repository on GitHub and clone your fork locally.
2. **Local Environment**:
   - Node.js >= 20.11 (tested on Node 20.x, 22.x)
   - Python 3.10+ with sqlite3, jieba and PyYAML (`python3 -m pip install jieba PyYAML` — runtime dependencies are listed in [README.md](README.md) and `pyproject.toml` `.[fts]`; `PyYAML` is test/CI-only)
   - Git 2.25+
   - E2E system tools (`scripts/run-e2e-test.sh`). The E2E suite calls these command-line tools directly; install them before `npm run test:all`:
     - **Linux (Debian/Ubuntu)**: `sudo apt-get install zstd sqlite3 jq` (the `sqlite3` CLI, not only the Python module). `flock` (util-linux) and GNU `timeout` (coreutils) are used when present; without them `scripts/sync.sh` falls back to a `python3` `fcntl.flock` / directory lock and a shell timeout.
     - **macOS**: `brew install zstd sqlite jq`. macOS ships no `flock` or GNU `timeout`; `scripts/sync.sh` uses the same fallbacks.
     - **Windows (Git Bash)**: `zstd` and `sqlite3` on `PATH`. The three POSIX-only checks (default `HOME` expansion, the `sync.sh` mock HTTP API, `quickstart-local.sh`) are explicitly skipped, so `jq` and `timeout` are not needed there.
3. **Run Tests Locally**:
   Before submitting changes, install Node dependencies and run the full test, packaging, and hygiene checks:
   ```bash
   npm ci
   PYTHONDONTWRITEBYTECODE=1 npm run test:all
   npm run test:pack
   npm run test:hygiene
   ```
   This runs Node tests, all explicit Python contract/regression suites, the 31-assertion E2E test, isolated `npm pack` verification, and public-tree hygiene checks. Missing `PyYAML` or `jieba` is a failure, not a skip. For the standardized 5-layer testing handbook (ShellCheck, coverage, property/fuzz invariants, mutation checks, and real-machine smoke), see [docs/dev/TESTING.md](docs/dev/TESTING.md); for maintainer release steps, see [docs/dev/RELEASE.md](docs/dev/RELEASE.md).
4. **Submit a Pull Request**:
   - Provide a clear summary of what was fixed or added.
   - Reference any related issues or discussions.
