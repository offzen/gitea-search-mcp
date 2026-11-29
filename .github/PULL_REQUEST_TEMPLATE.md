## Summary

<!-- Briefly describe what this PR fixes or adds and why. -->

Fixes #

## Key Changes

- Describe key changes here

## Cross-Platform & Safety Checklist

- [ ] Read-only tools (`search_code`, `search_docs`, `read_file`, `list_repositories`) remain strictly read-only and create no directories on unindexed or read-only mounts
- [ ] Secret redaction (`lib/security.mjs` & `lib/indexer.py`), sensitive-path denylists, and `config.json` / CLI parity (`lib/config.mjs` & `lib/config.py`) stay aligned
- [ ] Cross-platform compatibility preserved (POSIX literal backslashes, macOS Bash 3.2, Windows UTF-8 stdio & `shell: false` execution)
- [ ] User and developer documentation (`README.md`, `CHANGELOG.md`, `docs/`) updated to match behavior changes

## Verification

```bash
npm run test:invariants
PYTHONDONTWRITEBYTECODE=1 npm run test:all
npm run test:pack
npm run test:hygiene
```
