# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.3] - 2026-12-27

### Changed

- Supersedes the unreleased `v2.1.2` tag with the CI-passing `v2.1.2` candidate (`5f0a69a`, including the Windows UTF-8 Python stdin decoding fix in `test/wave2.test.mjs`).
- Rewrites the linear history from the `v2.0.7` stage 1B commit onward solely to remove an unintended `Co-Authored-By` commit trailer while keeping every commit tree identical.

## [2.1.2] - 2026-12-27

### Changed

- Defer hybrid snippet rendering until ranking with the bundled CLI.
- Support explicit repository equality with `=name` and `=owner/name`. Prefer lexical results on equal RRF score and best rank.
- Avoid loading jieba for plain ASCII alphanumeric queries. Reuse full-document redaction for titles and snippets and index kind diagnostics during offline builds.
- Check numeric runtime policy boundaries in both configuration resolvers.

### Fixed

- Align vector dimension whitespace handling across runtimes.
- Restore repository suggestions for mistyped exact filters in `bin/gts` on Python 3.8.
- Avoid duplicate-key errors when backfilling the kind lookup in older indexes by taking the kind from the latest row for each document identity.
- Verify kind lookup misses against the FTS index before reporting `KIND_NOT_INDEXED`, so searchable legacy rows with duplicate identities still count.
- Pause the lexical timeout while the bundled hybrid search waits for vector ranking. Restore the remaining lexical budget only if the child is still active.
- M1 structure checks use a locked Acorn development dependency across Node.js versions.

### Known limitations

- With the bundled CLI and hybrid ranking enabled, lexical ranking and snippet rendering share a SQLite read snapshot. When lexical candidates wait for vector ranking, the open snapshot can delay WAL checkpoint truncation until the search releases it. The vector request budget and cancellation bound the wait. Separating ranking from hydration is deferred to a future release.
- **Bounded circuit cache eviction (F04, v2.1.0 carryover)**: default-reachable only when `> 256` distinct stage/endpoint/collection/credential keys are active; trigger: cache reaches 256 slots while all slots are cooling idle or actively in flight; consequence: oldest cooling idle slot is evicted (may retry early) or overflow calls run unretained while rechecking live circuit and probe state; mitigation: keep distinct key cardinality bounded (`F04` regression tests enforced); target: keep 256-slot cap unless deployment telemetry warrants resizing.
- **X-01: the sync worker environment still exposes the API token**: carried over from `v2.1.0`; `scripts/sync.sh` credential handling is unchanged; default-reachable on sync runs; trigger: untrusted git extensions or hooks execute in the sync environment; consequence: API token exposure; mitigation: use a least-privilege read-only token and avoid untrusted git extensions on the sync host; target: `E-SYNC`.
- **Hybrid stdin-EOF draining remains outside this release (R8)**: carried over from `v2.1.0`; default-reachable on hybrid searches; trigger: client closes stdin while vector work is in flight; consequence: in-flight vector work is not guaranteed to be cancelled immediately; mitigation: rely on the vector request budget and server shutdown bounds; target: future release.
- **Search and indexer follow-up issues remain deferred (C1, C2, C3, C10, C12, P5)**: carried over from `v2.1.0`; default-reachable when using affected options; trigger: count mode for message/path searches, cross-branch commit deduplication, sensitive-path filtering order, lock-conflict classification, invalid-mode handling, or pure-semantic repository suggestions; consequence: unchanged from `v2.1.1`; mitigation: use documented flags and lexical/hybrid fallbacks where applicable; target: future release.
- **Output and sync follow-up issues remain deferred (C8, C13, C14, D-03)**: carried over from `v2.1.0`; default-reachable under those inputs/failures; trigger: very small search budgets, non-UTF-8 content in `search_code`, multi-owner `sync.sh --list` read failures, or skipped index updates after a successful mirror fetch; consequence: crowded output, missing non-UTF-8 hint, misleading success on `--list`, or `SYNC_FAILED` status; mitigation: inspect stderr/index state and avoid overly tight budgets; target: future release.
- **Windows sync cleanup remains deferred (X-07)**: carried over from `v2.1.0`; default-reachable on Windows during active sync; trigger: stopping the server while a sync is running; consequence: no guaranteed bound for reclaiming remaining sync processes and the sync lock; mitigation: wait for sync completion before stopping or clear stale processes/locks manually; target: future release.
- **Remaining jieba cold-start cost (JB-1)**: default-reachable on fresh lexical document queries outside the plain ASCII fast path; trigger: queries containing prefixes, hyphenated identifiers, paths, Chinese, or mixed-language text (plain ASCII letters, digits and spaces bypass jieba during lexical query tokenization); consequence: tokenizer initialization latency in a fresh process; mitigation: keep lexical queries plain ASCII where applicable; target: future release (separate persistent lexical worker track).

Note: `v2.1.2` retains the patch version number by explicit owner exception despite adding the backwards-compatible `=name`/`=owner/name` repository filter syntax and adjusting RRF equal-score tie-breaking.

## [2.1.1] - 2026-12-25

### Fixed

- **Vector `Retry-After` upper bound (`RETRY-AFTER-CAP`)**: `parseRetryAfter` and `createVectorCircuit` now cap numeric overflows (`1e306`, `1e308`, `1e309`), far-future HTTP-dates, and non-finite `retryAfterMs` at `3600s` (`3,600,000 ms`), and reject negative numeric strings without falling through to `Date.parse`.
- **Half-open budget semantics (`F06` / `A4`)**: `runVectorUpstream` tags `VECTOR_REQUEST_BUDGET` with `beforeDispatch` and preserves any retryable upstream `cause`; pre-dispatch budget exhaustion in half-open state releases the probe slot without reopening for 60s, while post-timeout exhaustion still counts the underlying cause. Qdrant second-leg budget expiry now reports `VECTOR_REQUEST_BUDGET` when the shared 30s request budget is exhausted.
- **Response budget invisible-unit count (`RB-INVISIBLE-UNIT`)**: `budgetSearchResponse` counts filtered visible units instead of `rawUnits.length` when calculating `reservedNotice` and `dropped`.
- **NFD repository suggestions (`REPO-SUGG-UNICODE`)**: `repoSuggestionLine` allows Unicode combining marks (`\p{M}`) so NFD-decomposed repository names receive `Did you mean` suggestions.
- **Structured I-3 config-failure suppression (`R21-CONFIG-STRUCT`)**: `configFailureText()` checks `EFFECTIVE_CONFIG.runtime_policy` structurally instead of relying on an error-message regex.
- **External abort precedence (`W2-ABORT`)**: `combineSignals().isTimedOut()` returns `false` whenever the external signal has already aborted.
- **Test/gate hardening (`F05`, `F07`, `M1-CHECKER-HARDEN`, `MUT-M2-R2`, `MUT-EVIDENCE-DIR`, `DOC-CONTRACT-LINK`, `A9`)**: fixed the half-open overflow test to invoke `checkUnretained()` directly; removed dead `splitException` and hardened `check-m1-structure.cjs` against `c1`–`c7` synthetic bypasses; added 7 M2/R2 targeted mutants (suite total: 88 targeted mutants); cleared stale `result.json` and wrote `BASELINE_FAILED` in `summary.json` on mutation baseline failure; upgraded `[2.0.8]` changelog contract checks to bullet-scoped bindings; registered new test IDs in `required-tests.json`; scoped `TMPDIR` in Audit #13 so `gitq-workers.*` directories are cleaned up.
- **Native Node checks**: propagate Windows suite and TAP failures and reject shared dependency links in focused Linux runs.

### Known limitations

- **Bounded circuit cache eviction (`F04`, `v2.1.0` carryover)**: default-reachable only when `> 256` distinct stage/endpoint/collection/credential keys are active; trigger: cache reaches 256 slots while all slots are cooling idle or actively in flight; consequence: oldest cooling idle slot is evicted (may retry early) or overflow calls run unretained while rechecking live circuit and probe state; mitigation: keep distinct key cardinality bounded (`F04` regression tests enforced); target: keep 256-slot cap unless deployment telemetry warrants resizing.
- **X-01: the sync worker environment still exposes the API token**: carried over from `v2.1.0`; `scripts/sync.sh` credential handling is unchanged; use a least-privilege read-only token and avoid untrusted git extensions on the sync host (target: `E-SYNC`).
- **Hybrid stdin-EOF draining remains outside this release (R8)**: carried over from `v2.1.0`; in-flight vector work is not guaranteed to be cancelled when the client closes stdin.
- **Search and indexer follow-up issues remain deferred (C1, C2, C3, C10, C12, P5)**: carried over from `v2.1.0`; count mode for message/path searches, cross-branch commit deduplication, sensitive-path filtering order, lock-conflict classification, invalid-mode handling, and pure-semantic repository suggestions are unchanged.
- **Output and sync follow-up issues remain deferred (C8, C13, C14, D-03)**: carried over from `v2.1.0`; very small search budgets may crowd out results; non-UTF-8 content has no `search_code` hint; multi-owner `sync.sh --list` read failures may return success; and `sync_mirror` may report `SYNC_FAILED` after a successful mirror fetch when index update is skipped.
- **Windows sync cleanup remains deferred (X-07)**: carried over from `v2.1.0`; stopping the server during a sync has no guaranteed bound for reclaiming remaining sync processes and the sync lock.
- **ASCII lexical queries still pay jieba start-up cost (JB-1)**: carried over from `v2.1.0`; no resident worker or fast path is introduced in `v2.1.1` (target: wave 2 / `v2.1.2`).

### Documentation

- `W0-DOCS`: aligned `TESTING.md` (macOS historical run binding `cac3e089` / `49799217356`, private `summary_regex` consumer, `13` Python suites / `109` static `def test_` methods), `OPERATIONS.md` (HTTP-date wall-clock note, half-open Qdrant probe parameters, same-epoch completion-order streak updates, silent omission of oversized suggestion lines, and `A3` `gts --reindex --full --owners` stale-row warning), and `README.md` / `CONTRIBUTING.md` runtime-vs-test dependency cross-links.
- Known-limitations convention (`MTH-06`): new or updated `Known limitations` entries in `v2.1.1+` should state five elements — default reachability, trigger condition, visible consequence, mitigation, and target version.

## [2.1.0] - 2026-12-18

### M1 verification

- **M1 mutation controls**: The current candidate registers 81 targeted mutants covering the structure split and D1 R7/I-1/I-3/I-4/I-2 boundaries.
- **Search line width**: `GITEA_MAX_LINE_BYTES` and `GITQ_MAX_LINE_BYTES` reject positive values below 200; the default remains 2000.
- **Read-only helper environments**: credential-suffix variables are filtered from read-only child processes and helper probes; sync children retain the inherited environment for sync compatibility and may expose the API token (I-1, I-4, X-01). Search suggestion lines over the 200-byte boundary are omitted whole rather than truncated (R7).

### M2 implementation

- Vector store deadlines and retry delays use monotonic time (injected uniformly across `embedQuery`, `QdrantHttpStore`, and `GenericHttpVectorStore`). Overflow unretained calls recheck live circuit and probe state before later dispatches. A different counted failure breaks the preceding streak, including a change of HTTP 5xx status.

- **Vector retry and circuit policy**: vector embedding and storage requests use a 30-second shared request budget, a 15-second per-call timeout, at most two upstream calls per stage, and a 250 ms retry backoff. Single-leg stages retry eligible timeout, HTTP 408/5xx and connection-reset failures once; Qdrant grouped and supplement/fallback legs each use at most one call to preserve the two-call stage cap. HTTP 429 is not retried and concurrent responses can only extend the circuit cooldown. Half-open recovery is limited to one upstream probe.

### Known limitations

- **X-01: the sync worker environment still exposes the API token**: the v2.1.0 changes do not redesign `scripts/sync.sh` credential handling; use a least-privilege read-only token and avoid untrusted git extensions on the sync host.
- **Hybrid stdin-EOF draining remains outside this release (R8)**: in-flight vector work is not guaranteed to be cancelled when the client closes stdin.
- **Search and indexer follow-up issues remain deferred (C1, C2, C3, C10, C12, P5)**: count mode for message/path searches, cross-branch commit deduplication, sensitive-path filtering order, lock-conflict classification, invalid-mode handling, and pure-semantic repository suggestions are unchanged.
- **Output and sync follow-up issues remain deferred (C8, C13, C14, D-03)**: very small search budgets may crowd out results; non-UTF-8 content has no `search_code` hint; multi-owner `sync.sh --list` read failures may return success; and `sync_mirror` may report `SYNC_FAILED` after a successful mirror fetch when index update is skipped.
- **Windows sync cleanup remains deferred (X-07)**: stopping the server during a sync has no guaranteed bound for reclaiming remaining sync processes and the sync lock.
- **ASCII lexical queries still pay jieba start-up cost (JB-1)**: no resident worker or fast path is introduced in v2.1.0.

## [2.0.9] - 2026-12-12

This release changes only tests, CI gates and documentation. Runtime behaviour of the MCP server, `gts` and the sync scripts is unchanged.

### Changed

- **Gate registry (W2)**: `scripts/ci/gates.json` registers every step of `ci.yml`, `windows-ci.yml` and `release.yml` as `gate:<id>`, `setup` or `publish`, plus every gate script and its entry points. The new static invariant INV-27 re-derives each step's class from its content (a step that runs tests, gate scripts or fail-closed checks must be a gate; `setup` is limited to listed actions and install commands), and fails on an unregistered or removed step, a gate missing from its declared entry, `continue-on-error`, an unrecorded `if:` condition, an unregistered `scripts/ci/` file or `test:*` script, and a manual gate missing from the TESTING.md table. Each gate step and each `scripts/ci/linux-gate.sh` gate now prints `GATE_OK id=<id>` after it succeeds, so release evidence can show that it actually ran.
- **Required tests and skip allowlist (D3)**: the Linux gate now checks `scripts/ci/required-tests.json`. Every name produced by the `linux-gate.sh` and mutant test selectors, plus the shim-sensitive tests, must be a plain `ok` in the full run; a missing, skipped, TODO or failing required test fails the gate, as does a skip that is not allowlisted with a reason. The aggregate pass floor stays as a secondary check and the gate prints the runner identity it was measured on.
- **Reviewed CI scripts (W2)**: INV-27 checks the SHA-256 of every registered workflow gate body and the Linux gate script. Script changes require updating the reviewed digest. Release acceptance uses actual runner output.
- **Fault controls (D5)**: the `hang` control now waits for a controller-supplied time (`--timeout` + 15 s) instead of a fixed 25 s busy loop, so it is classified `TIMEOUT` for any `--timeout`; a timed-out mutation or control run is killed as a whole process group.

### Fixed

- **pyenv/asdf shim false failures (C4)**: tests that narrow `PATH` now resolve the real Python interpreter (`sys.executable`) instead of the `command -v python3` result, which can be a shell shim that needs its version manager on `PATH`.
- **Fault-control evidence is redacted (closes R9)**: normal diagnostics and evidence use the shared redactor, including string values before JSON escaping. Invalid configuration and controller exceptions give fixed diagnostics and exit nonzero. A runtime canary control fails the run if the raw value reaches the terminal or evidence; mutant `d5-redact-bypass` (suite total: 71 targeted mutants) checks that bypassing the redaction is detected.

### Known limitations

- **Slow vector failures do not open the circuit breaker (VC-1; fix planned for v2.1)**: only 401, 403 and repeated `ECONNREFUSED` open the vector circuit. Timeouts, 5xx, 429 and connection resets do not, so while the vector service hangs every `hybrid` or `semantic` query waits up to one stage timeout (`vector.embedding.timeout_ms` / `vector.store.timeout_ms`, default 15000 ms) before degrading. Results stay correct. Mitigation: lower the stage timeouts.
- **Read-only child processes still inherit some credentials (I-1, I-4; fix planned for v2.1)**: the C11 filter removes the Gitea tokens only. Read-only children (`git grep`, the Python indexer, `gts`) still inherit `GITEA_EMBED_API_KEY` and `GITEA_VECTOR_API_KEY`, and the `zstd`, `ps` and `taskkill` helpers inherit the full environment, Gitea tokens included. They are trusted local binaries. Mitigation: do not install untrusted wrappers for these tools on the server host.
- **`GITEA_MAX_LINE_BYTES` has no lower bound (I-3, with R7; fix planned for v2.1)**: any positive value is accepted, and a very small value truncates result and suggestion lines.
- **X-01: the sync worker environment still exposes the API token (unchanged from 2.0.8; fix planned for v2.1)**: `scripts/sync.sh` still exports `API_TOKEN` to the sync worker and the processes it starts. Mitigation: a least-privilege read-only token and no untrusted git extensions on the sync host (see 2.0.8).

### Known issues

These are deferred to v2.1.

- **`gts -c` with `-m` or `-p` counts 0 (C1)**: the count mode reads the wrong field for commit-message and path searches.
- **Commit-message search can report the hit limit too early across branches (C2)**: commits reached from several branches are counted before deduplication.
- **Sensitive paths are filtered after truncation (C3)**: `search_code` can return fewer visible results than the limit when sensitive paths were cut first.
- **A lock conflict during a query is reported as `FTS_QUERY_ERROR` (C10)** instead of the index-lock error and its hint.
- **An invalid `search_code` `mode` falls back to content search (C12)** instead of returning `INVALID_ARGS`.
- **Pure `semantic` `search_docs` gives no repository suggestions (P5)**; `lexical` and `hybrid` do.
- **A `Did you mean` line can be truncated (R7, unchanged from 2.0.8)**: the per-line byte cap applies to the repository suggestion line, so a long line can be cut instead of being kept or omitted as a whole.
- **`hybrid` `search_docs` under stdin EOF is not guaranteed to return `CANCELLED` (R8, unchanged from 2.0.8)**: the vector request is not cancelled on stdin EOF, so a successful vector branch can still return an `FTS_DEGRADED` vector-only result; more generally, results that are already in flight are still delivered after stdin EOF instead of being drained.
- **A very small search budget can crowd out results (C8)**: when the search budget is set very low, status and hint lines use it up before any result line is shown. Not reachable with the default budget. Mitigation: keep the default budget. Planned for v2.1.
- **No `search_code` hint for non-UTF-8 content (C13)**: when a document hit contains U+FFFD because the file is not valid UTF-8, `search_docs` does not suggest switching to `search_code`. Reachable with default settings, depending on repository content. Mitigation: use `search_code` for such files. Planned for v2.1.
- **`sync.sh --list` returns 0 after a parent-level read failure with several owners (C14)**: scripts that rely on the exit code can treat a failed listing as success. Mitigation: check the output, not only the exit code. Planned for v2.1.
- **`sync_mirror` reports `SYNC_FAILED` although the mirror was updated (D-03)**: this happens when the index lock is held by another process. The mirror fetch has succeeded; only the index update was skipped. Mitigation: run `sync_mirror` again once the lock is free. Planned for v2.1.
- **Windows: stopping the server during a sync has no guaranteed cleanup bound (X-07)**: on Windows, shutting the server down while a sync is running force-terminates it, and there is no Job Object to reclaim the remaining sync processes or the sync lock, so they can outlive the server. POSIX is not affected. Mitigation: avoid stopping the server during a sync on Windows and check for leftover `gts` processes afterwards. Planned for v2.1.
- **Each lexical `search_docs` query pays the jieba start-up cost (JB-1)**: every query initialises the jieba dictionary again, which adds about 0.7–1.1 s of latency. Results are correct. Reachable with default settings. Planned for v2.1 (resident worker, subject to measurement).

## [2.0.8] - 2026-12-08

### Added

- **`search_docs` repository suggestions (P5)**: when the `repo` filter matches no mirrored repository, `gts -D --json` returns `repo_suggestions` with `rc=0`, using the same `GITEA_OWNERS` scope, edit-distance algorithm and three-item limit as `search_code`. The CLI JSON output carries the raw repository names, as `gts --repos` already does; secret-shaped text in a suggestion is redacted only when the MCP server renders it. MCP `search_docs` shows them as a plain `Did you mean` line in `lexical` mode and in `hybrid` mode when lexical results are used (including `VECTOR_DEGRADED`); under a tight output budget the line is omitted as a whole.

### Changed

- **stdin EOF maps in-flight and queued requests to explicit errors (P1)**: when the client closes stdin, in-flight read-only requests return `CANCELLED` with the message `已终止：客户端关闭了输入（stdin EOF）` instead of `UNKNOWN_FAILURE` / `GIT_SEARCH_FAILED … rc=null`. Requests still waiting for an execution slot, or holding a slot without a started child, return `SHUTTING_DOWN` and never start a child; this includes a queued `sync_mirror`. Cleanup signals, exit timing, active `sync_mirror` behaviour and results already decided by timeout, output limit or client cancellation are unchanged. Response delivery time is not guaranteed. In `hybrid` `search_docs` the result is not guaranteed to be `CANCELLED` (see Known issues).
- **Hybrid degradation timing (P2)**: the first line of `VECTOR_DEGRADED` and `FTS_DEGRADED` results reports server elapsed time measured with a monotonic clock, and lists lexical and vector branch times separately without adding them, e.g. `耗时 Xms（词法 Yms [OK]，向量失败 Zms 后降级）`. When FTS reports no internal timing only the elapsed time is shown. Vector-disabled degradation, `semantic`, successful hybrid timing and audit fields are unchanged.

### Known limitations

- **X-01: the sync worker environment still exposes the API token (fix planned for v2.1)**: `scripts/sync.sh` still exports `API_TOKEN` to the sync worker. The worker and the `git`, `ssh`, proxy and credential-helper processes it starts can read the token from their environment. The v2.0.7 A2 change only disables credential helpers on the matching token path; it does not clear the variable. The C11 change below narrows the MCP server's read-only and probe children only and does not change what `sync.sh` and its worker inherit. Mitigation: use a least-privilege read-only token, and do not configure or run untrusted git extensions (custom credential helpers, `core.sshCommand`, proxy commands, hooks) on the sync host. The full credential redesign is planned for v2.1 (OPERATIONS §4.1).

### Known issues

These are deferred to v2.1.

- **A `Did you mean` line can be truncated (R7)**: the per-line byte cap (`GITEA_MAX_LINE_BYTES`, default 2000) applies to the repository suggestion line, so a long suggestion line can be cut instead of being kept or omitted as a whole.
- **`hybrid` `search_docs` under stdin EOF is not guaranteed to return `CANCELLED` (R8)**: the stdin EOF mapping only covers the lexical child process; the vector request is not cancelled. If the lexical child is terminated by stdin EOF and the vector branch fails, the result is `CANCELLED`. If the vector branch succeeds, the request can instead return an `FTS_DEGRADED` vector-only result.
- **Fault-control evidence is not redacted (R9)**: `scripts/ci/mutation-fault-controls.py` writes its synthetic TAP and `fault-controls.json` evidence without the credential-value redaction that `scripts/ci/run-mutation-check.py --evidence-dir` applies.

### Fixed

- **Targeted mutants for this release; `--only` no longer ignores unknown IDs (C5-min)**: `scripts/ci/run-mutation-check.py` adds six mutants for P1 (`p1-eof-mark`, `p1-slot-seal`, `p1-sync-by-opkind`), P2 (`p2-elapsed-wall-clock`), P5 (`p5-docs-repo-suggestions`) and C11 (`c11-read-env-filter`), bringing the suite to 70 targeted mutants. `--only` now fails with exit code 2 on an unregistered ID instead of silently skipping it, and the run fails if the number of executed mutants differs from the number selected.
- **Mutation kills require an attributed assertion (C5 review correction)**: a kill now needs a complete TAP stream (one terminal plan matching the top-level points, runner summary, no cancelled tests), runner exit 1, and every failing leaf to be an in-flow `ERR_ASSERTION` whose stack frame lies in the test file. Timeouts, signals, other exit codes, `Bail out!`, incomplete TAP, uncaught or post-test asynchronous errors and fixture infrastructure failures (nested `spawnSync` timeout/signal/non-zero exit in the P1 and P5 fixtures, now raised as `ERR_FIXTURE_INFRA`) are recorded as `TIMEOUT` / `INVALID`. Unmutated pinned runs must report at least one pass and no failures. `--evidence-dir` keeps the per-ID baseline and mutated raw TAP, the diff, and each assertion's location, message, expected and actual. `scripts/ci/mutation-fault-controls.py` runs synthetic timeout, signal, abnormal-exit, uncaught, incomplete-TAP and Bail out controls through the same path. Node `--test` runs are pinned to the TAP reporter.
- **Unterminated TAP YAML diagnostics are incomplete (C5 review correction)**: every `---` diagnostics block attached to a TAP point, at any nesting depth, must be closed by its matching `...` terminator; an unterminated block makes the TAP stream incomplete and is classified as `INVALID(incomplete_tap)`. `tap_structure()` records `yaml_unterminated` and folds it into `complete`, `_parse_tap_failed_cases()` stops at the scanned block boundary and marks the case, and `classify_nonzero_test_output()` rejects such output before the loader, async and case analysis in `scripts/ci/run-mutation-check.py`, so a missing terminator can no longer hide later points or the footer and be counted as a kill. `scripts/ci/mutation-fault-controls.py` verifies that deleting one `...` terminator from either real positive control reclassifies it as `INVALID(incomplete_tap)`.
- **Async fixtures await the child exit before asserting frames (C5 review correction)**: `closeAndCollect()` in `test/eof-shutdown.test.mjs` calls the shared `awaitChildExit()` from `scripts/ci/fixtures/child-exit.mjs` before any frame assertion, so a guard timeout (the child is killed first), a signal termination, a missing exit status or an exit code outside the caller's expected set (default `0`, on every platform) raises `ERR_FIXTURE_INFRA` and is classified as `INVALID(fixture_infra_failure)` instead of letting a missing-frame `ERR_ASSERTION` be counted as a kill. Only an expected exit is returned; `assertExit` and the D-baseline control still compare the exit status against the baseline. `scripts/ci/mutation-fault-controls.py` adds the `async-eof-assert` (KILLED), `async-eof-signal` and `async-eof-exit1` (both `INVALID(fixture_infra_failure)`) controls.
- **Nested TAP plans and the footer fail count are checked**: a kill also requires every nesting level to end with exactly one plan equal to its point count, and the footer `# fail` to equal the failing points parsed from the stream (counted as the node runner counts them). A mismatch is `INVALID(incomplete_tap)`. `scripts/ci/mutation-fault-controls.py` re-classifies each real positive control nested one level deeper (`KILLED`) and with a wrong or missing nested plan or a wrong footer fail count (`INVALID(incomplete_tap)`).
- **Strict Windows TAP summary**: `scripts/collect-test-counts.py --windows-node-tap` accepts only one TAP run whose node summary is the trailing contiguous footer (`# tests` … `# duration_ms`, each exactly once) after exactly one top-level plan matching the top-level points; truncated, concatenated or trailing-output TAP fails. `--selftest-windows-tap` checks the parser against synthetic controls.
- **The Linux gate enforces `P1-D-baseline`**: `scripts/ci/linux-gate.sh` checks out the fixed baseline before the test suite, exports `GS_P1_BASELINE_ENTRY` (exit 69 if the baseline entry is missing) and runs `P1-D-baseline` on its own; a skipped, failed or missing result fails the gate.
- **Windows TAP header is required (cross-family review R5)**: `scripts/collect-test-counts.py --windows-node-tap` now requires exactly one `TAP version` header before any top-level test point or plan (an npm banner may precede it); the header must be exactly `TAP version 13`; a missing, malformed or misplaced header fails. `--selftest-windows-tap` adds `complete-run-npm-banner`, `missing-tap-header`, `malformed-tap-header`, `empty-tap-header-version` and `header-after-test-points` controls.
- **Mutation evidence redaction covers titles, internal hosts and private IPs (cross-family review D2-06)**: `scripts/ci/run-mutation-check.py` now redacts the printed `killed-by` test title and assertion location, replaces matches of `GITEA_HYGIENE_FORBIDDEN_REGEX` (exit code 2 if it does not compile) with `<redacted:internal-host>` and private IPv4 literals with `<redacted:private-ip>` in printed and written evidence.
- **Public hygiene rules**: `scripts/check-public-hygiene.py --require-env-rules` fails with exit code 2 when `GITEA_HYGIENE_FORBIDDEN_REGEX` is unset, empty or does not compile. Private host patterns are supplied only through that variable, whose rule also scans the script itself. A built-in rule reports `sk-`-style API keys (obvious test placeholders excepted), and `--selftest-rules` checks the built-in rules against synthetic controls.

### Security

- **Read-only and probe child processes no longer inherit Gitea credentials (C11)**: `search_code`, `search_docs`, `list_repositories` and `read_file` child processes, the `gts --help` identity probe, and the Windows Python version probe now run with `GITEA_TOKEN`, `GITEA_API_TOKEN`, `GITQ_API_TOKEN`, `API_TOKEN` and `GITQ_ASKPASS_TOKEN` removed from their environment. On Windows the names match case-insensitively (`Gitea_Token` is removed too). The `sync_mirror` child keeps receiving the credentials. `process.env` is not modified, so `--show-effective-config` reports `token_configured` exactly as before. This narrows, but does not replace, the X-01 credential redesign planned for v2.1.

## [2.0.7] - 2026-12-07

### Added

- **Actionable `read_file` and `sync_mirror` error hints**: `read_file` reports `REF_NOT_FOUND` with up to 12 recent branch/tag names instead of raw Git errors, and `PATH_NOT_FOUND` with up to 5 case-insensitive same-name non-sensitive path candidates. `REPO_NOT_IN_MIRROR` explicitly names unconfigured owners and suggests similar mirrored repositories for unknown names, while `sync_mirror` surfaces `OWNER_NOT_CONFIGURED` when the requested owner is outside `GITEA_OWNERS`.
- **`search_docs` `KIND_NOT_INDEXED` diagnostic**: when a `kind`-filtered query returns no hits, `search_docs` reports `KIND_NOT_INDEXED` for each requested `kind` that has zero documents within the configured `GITEA_OWNERS` scope. All requested kinds are checked with one `SELECT DISTINCT` query. If **every** requested kind is missing, rewording cannot help, so the generic "reword the query" hint is suppressed. If only **some** are missing (for example `kind: "doc,session"` with no session exports), the response names the missing kinds, keeps the reword hint and the two-term tokenization diagnostics, and rewording still applies to the indexed kinds. In `mode="hybrid"` the code is reported only when the vector path is disabled or unavailable and the search actually degraded to FTS; when both the vector and FTS paths succeed (with or without vector hits) the FTS-only conclusion does not cover the hybrid scope, so neither `KIND_NOT_INDEXED` nor hint suppression applies. Tool descriptions, `SERVER_INSTRUCTIONS`, and `docs/USAGE.md` (§2.2, §2.6, scenarios 2 and 4) document the owner-scope prerequisite for session exports.
- **Error-hint hardening**: branch/tag names and same-name path candidates shown in `REF_NOT_FOUND` / `PATH_NOT_FOUND` are passed through the secret redactor (the sensitive-path denylist still applies first). Path candidates come from NUL-separated `ls-tree -z` records, and when that output hits its size cap the trailing incomplete record is discarded instead of being shown as a path. A `git rev-parse` timeout or spawn failure while resolving `ref` is reported as `GIT_EXEC_ERROR` rather than `REF_NOT_FOUND`. Similar-repository suggestions list only `*.git` directories, and invalid `kind` values no longer count as "other requested kinds" in the partial `KIND_NOT_INDEXED` hint.

### Changed

- `search_code` and `search_docs` validate `query` at dispatch, before any other argument check, and reject missing, `null`, boolean, object, array, non-finite and blank values without starting a process or issuing a network call. Previously a missing `query` searched for the literal `undefined`. Errors: `INVALID_ARGS: search_code 需要非空字符串 query。` and `搜索错误：EMPTY_QUERY: query 不能为空字符串`. Finite numbers, including `0`, are passed on unchanged, and valid strings are not trimmed. Tool schemas and aliases are unchanged.
- The search output budget counts UTF-8 bytes in the final text, including the first line, line separators and notices. A result that fits at the exact limit keeps its rows and carries no notice. `truncateUtf8` now cuts on a UTF-8 character boundary without dropping a complete trailing character, and an oversized `search_code` / `search_docs` response (including error text) is capped at `GITEA_MAX_SEARCH_BYTES` as a final fallback.
- Search output budgeting works in whole units: a `search_code` hit, or a `search_docs` document with its title and snippet, is kept or dropped as a whole, so a document never appears as a title alone. Status lines are charged before results. Under a small budget they are abbreviated to their status code and then omitted, lowest priority first: error codes, `SYNC_MOVED`, unmatched repo, output guardrail, redaction. The "返回 N 条/篇" count is generated after budgeting and equals the rows actually shown, matching the audit `returned_count` (including `0` when no row fits). The guardrail notice again recommends raising `GITEA_MAX_SEARCH_BYTES` and, for `search_code`, `files_only=true`. Below 256B even status codes may be cut; 1024B or more is recommended.

### Fixed

- Search budgets discard document units whose clipped label no longer preserves the complete document label, including paths containing spaces; the 5-byte line-width regression checks response and audit counts. Validation now independently checks credential-helper persistence, legacy aliases, explicit Windows POSIX skips, and internal Python package versions.
- Token-authenticated HTTPS fetches and clones run Git with `-c credential.helper=`. Configured credential helpers (`store`, `osxkeychain`, Git Credential Manager) are neither consulted nor written on that path, so the sync token is never persisted by a helper and a stale helper entry cannot replace it. Without a token, or for a remote whose origin does not match `GITEA_URL`, helpers work as before.
- Documentation states that the FTS index supports UTF-8 text only. Non-UTF-8 documents (GBK, Shift_JIS, UTF-16) are indexed lossily, with undecodable bytes replaced by U+FFFD, so their content is not searchable and each hit costs extra object reads (README, USAGE §2.2). Indexing behaviour is unchanged.

## [2.0.6] - 2026-12-04

### Fixed
- **`search_code` unmatched-repo pass-through, `Did you mean` suggestions & zero-hit hints**: `bin/gts` now computes up to 3 bounded Levenshtein `repo_suggestions` (at most 5 literal filters, length `<= 128`, up to 2,000 repositories, edit distance `<= 16`, total DP cell budget `<= 250,000`) while reusing the single mirror inventory scan; `lib/server.mjs` surfaces sanitized `j.note` and valid `owner/repo` suggestions without echoing raw unmatched filter inputs, and adds concise `branch`/rewrite guidance on healthy literal zero-hit `content` queries.
- **Structured non-leaking vector adapter errors (`lib/vector-errors.mjs`)**: `lib/vector-embed.mjs` and `lib/vector-store.mjs` now preserve sanitized `stage`, `code` (`EMBED_*` / `VECTOR_*`), HTTP `status`, and allowlisted runtime `networkCode` without leaking upstream URLs, headers, or bodies; malformed JSON responses raise `VECTOR_BAD_JSON` and malformed Qdrant grouped/supplemental payloads raise `VECTOR_BAD_RESPONSE`.
- **`search_docs` zero-hit branch guidance & audit telemetry accuracy**: `search_docs` empty-result hints in `lib/server.mjs` and `docs/USAGE.md` now reference `search_code(branch=...)` and `read_file(ref=...)`; `lib/audit.mjs` / `lib/server.mjs` track post-guardrail `returned_count`, scope `token_estimate` to effective search episodes (`hits > 0`), fix Codex `exec` top-level JS object parsing and server attribution, and `scripts/audit-usage.mjs` tracks `zero_returned_with_hits_calls` separately from `zero_hit_calls` while excluding error calls from `search_zero_hit_rate_pct`.
- **CPU-time linearity test stability**: `test/v203-postfix-audit.test.mjs` now asserts warmed `time.process_time()` `1x`/`4x` scaling ratios (`floor_ms`: `16` on `win32`, `2` on POSIX) for the Python redaction N1 test instead of wall-clock thresholds.
- **Operator diagnostics and vector recovery**: Invalid runtime-policy numbers now report sanitized fallback warnings. `doctor-mcp` accepts an explicit host entrypoint and reports current-shell credential presence. Vector calls fast-fail during a per-stage cooldown after qualifying authentication or connection failures. Two-term FTS5 searches with no hits report missing term positions when the bounded diagnostic can determine them in the active search scope.
- **Release verification**: Doctor uses the specified server and bounds stdout frames. Release assets are verified on the draft before publication. Added PowerShell 5.1 entrypoint coverage and expanded the mutation suite to 64 targeted mutants.

## [2.0.5] - 2026-11-29

### Added
- **Opt-in read-only vector & 3D RRF hybrid search adapters (`I1`, `I2`)**: `search_docs` now accepts optional `mode` (`"lexical"` default | `"semantic"` | `"hybrid"`) and `score_threshold` parameters (with legacy `tools/call` aliases `search_gitea_{semantic,hybrid}` and `search_gitorca_{semantic,hybrid}` forwarding transparently), while keeping the repository strictly decoupled from any offline vector chunking/indexing pipeline (BYO Index):
  - `lib/vector-embed.mjs`: zero-dependency Node `fetch` + `AbortSignal` query embedding client supporting `tei` (`POST /embed`) and `openai` (`POST /v1/embeddings`) protocols with strict dimension validation, `redirect: 'error'` SSRF/credential-leak protection, and environment-only Bearer authentication (`GITEA_EMBED_API_KEY`).
  - `lib/vector-store.mjs`: read-only `QdrantHttpStore` (server-side `/points/search/groups` with automatic `/points/search` client-side deduplication fallback when payload indexes are absent) and generic JSON `HttpVectorStore` (`provider: "http"`), enforcing local bare-mirror `owner/repo` whitelist scoping across both qualified `owner/repo` payloads and bare repository names (`repo_filter_mode: "auto" | "qualified" | "bare"`), plus secondary `isSensitivePath` and `redactSecrets` output filtering.
  - `lib/vector-rrf.mjs`, `lib/audit.mjs`, `scripts/audit-usage.mjs` & `scripts/doctor-mcp.{sh,ps1}`: 3D `owner/repo\0ref\0path` Reciprocal Rank Fusion (`rrf_k` configurable, automatic graceful degradation to FTS5 `lexical` with `VECTOR_DEGRADED` on external errors), opt-in vector latency/mode audit fields (`search_mode`, `vector_degraded`, `embed_ms`, `vector_ms`) aggregated by `gts-audit`, and zero-echo read-only vector health probes in `doctor-mcp` when `vector.enabled=true`.
- **Non-sensitive sync connection fields in `config.json` (`E1`)**: `lib/config.mjs`, `lib/config.py`, `lib/server.mjs`, `bin/gts`, and `scripts/sync.sh` now resolve `gitea.url`, `gitea.remote`, and `gitea.git_user` (plus `GITEA_GIT_USER`) directly from `config.json` when environment overrides are unset—eliminating `SYNC_DEGRADED` fallback in `sync_mirror` when host MCP `env` blocks omit `GITEA_URL`, while rejecting embedded URL credentials (`userinfo@`), SSH option-injection prefixes, and credential-smuggling characters fail-closed, and preserving R5 non-echoing ignored-key warnings on `gitea.token`.
- **Self-explanatory `--show-effective-config` runtime policy & provenance output (`E2`)**: `gts --show-effective-config`, `indexer.py --show-effective-config`, and `bin/mcp-server --show-effective-config` now expose `gitea`, `vector`, and `runtime_policy` (redaction/sensitive-path switches, output/resource caps, effective `index_exts`, `session_paths`, `exclude_repos`, `allow_no_jieba`, and perf/audit switches) alongside per-field `sources` dictionaries while representing all credentials strictly as boolean `*_configured` flags (retaining full backward compatibility with existing top-level keys).
- **Windows verified-Python `bin/gts` fallback & GitHub collaboration templates (`E3`)**: when native `gts.exe` is not installed on Windows, `lib/server.mjs` now automatically locates and validates a trusted Python ≥ 3.10 `.exe` interpreter (preferring trusted repo-local `.venv\Scripts\python.exe`, rejecting relative `PATH` entries and Microsoft Store `WindowsApps` stubs) to execute `<pkgRoot>\bin\gts` directly with `shell: false`, enabling zero-wrapper `npx <.tgz>` execution across Linux, macOS, and Windows; calibrated `docs/BOUNDARIES.md` and added `.github/ISSUE_TEMPLATE/` & `.github/PULL_REQUEST_TEMPLATE.md`.

### Fixed
- **Pre-drop module import in privilege-drop test & CPU-ratio regex linearity assertions (`F1`, `F2`)**: `test/gs204-audit.test.mjs` now imports `lib/indexer.py` prior to `os.setgid(65534)` / `os.setuid(65534)` so Python runtimes installed under `0700` `/root` directories never fail `import argparse` after dropping privileges; linear-time redaction/regex checks in `test/v203-postfix-audit.test.mjs`, `test/gs204-audit.test.mjs`, and `test/property-invariants.test.mjs` now assert warmed CPU-time scaling ratios `T(4N)/max(T(N), floor_ms)` instead of brittle wall-clock thresholds; `lib/indexer.py` `_get_jieba()` suppresses upstream `pkg_resources` `UserWarning` noise; static invariants (`INV-01..INV-23`, including unique target-match checks across all 62 targeted mutants) lock the v2.0.5 vector/config/Windows-fallback guards (`V205-M01..V205-M04` and `SA-M13`).

## [2.0.4] - 2026-11-28

### Added
- **Built-in MCP `instructions` & optional compact tool descriptions**: `lib/server.mjs` now advertises concise usage instructions during MCP `initialize` ("locate first with `files_only`, then slice-read", default-branch vs all-branch routing, no-loop `sync_mirror` rule, and status banner semantics) so every MCP host benefits without requiring an external skill file. Set `GITEA_COMPACT_TOOL_DESC=1` (or `mcp-server --dump-schema --compact-desc`) for token-lean tool descriptions.
- **Multi-owner & targeted single-repo `sync_mirror` (`repo` parameter)**: `sync_mirror`, `gts --sync` / `--sync-only`, and `scripts/sync.sh` now natively iterate across comma-separated `GITEA_OWNERS` under a single global lock and run one unified incremental FTS build (`gts --sync-only --json` reports `status: "partial"`, surfaced as `PARTIAL_SYNC` by MCP `sync_mirror`, when a subset of repos/owners fail). `sync_mirror({ repo })` and `gts --sync-only -r <owner/repo>` scope both Git updates and incremental FTS indexing (`--only-repos`) strictly to the resolved repository set without scanning unrelated owners or repos.
- **Local Git repository one-command importer (`scripts/import-local.sh`) & PEP-668 `.venv` auto-discovery**: `scripts/import-local.sh` imports one or more local Git checkouts or remote Git URLs into `<mirror_root>/<owner>/<repo>.git`, builds the SQLite FTS5 index for the imported repositories (`--no-global-prune --only-repos`), and prints a ready-to-paste MCP snippet without overwriting existing `config.json` files; `lib/server.mjs`, `quickstart-local.sh`, `import-local.sh`, `extras/clients/render-configs.sh`, `doctor-mcp`, and `onboarding` automatically detect a trusted repo-local `.venv` (`GITEA_SEARCH_CLI` + `GITEA_VENV_PATH`, and `sync.sh` auto-selects `.venv`'s Python interpreter on direct runs) on PEP-668 systems without overriding explicit CLI or venv environment settings.
- **Configurable FTS extensions & session paths (`GITEA_INDEX_EXTS`, `GITEA_SESSION_PATHS`, `GITEA_PERF_LOG`)**: `lib/indexer.py` unifies extension classification into a single source of truth, supports additive/subtractive `GITEA_INDEX_EXTS` overrides (enabling `kind: "code"` in `search_docs` when source extensions are opted in) and custom `GITEA_SESSION_PATHS` directories (such as Chinese `会话记录,复盘`), binds policy fingerprints (`repo_heads.policy_fp`) atomically to each repository snapshot so multi-owner shared indexes and simultaneous deletions converge incrementally without `--full`, and adds `GITEA_PERF_LOG=0|<path>` alongside read-only SQLite opening (`?mode=ro` / `?immutable=1`) for read-only mirror mounts.
- **Line-numbered `read_file` & zero-subprocess `list_repositories(detail: true)`**: `read_file` always includes the exact 1-based line window in its header and accepts `line_numbers: true` (default `false`) for `N→ ` line prefixes; `list_repositories` accepts `detail: true` (and `gts --repos --detail`) to return per-repo `default_branch`, `head_sha`, `doc_count`, and `last_indexed_at` from a single read-only SQLite session alongside mirror-level `stale` status from `state/last_ok` / `state/last_status` (zero `git` subprocesses, without creating `state/` on unindexed roots).
- **Ready-to-use client & systemd templates (`extras/clients/`, `extras/systemd/`)**: bundled commented `.jsonc` guides plus `render-configs.sh` for Claude Desktop, Antigravity, VS Code Copilot, Cline, and Zed, alongside user-level `systemd` templates for periodic sync (`gitea-search-sync.{service,timer}`) and localhost-bound `mcp-proxy` (`gitea-search-mcp-proxy.service`).

### Changed
- **Two-stage FTS5 multi-word recall fallback**: when a `>= 3`-term `search_docs` query returns 0 hits under strict `AND`, `lib/indexer.py` automatically runs a bounded `OR` fallback verifying at least 2 distinct matched FTS5 query/prefix terms within the same read snapshot (rejecting embedded substring noise and preserving `FTS_QUERY_ERROR:` on SQLite errors), sorted by matched-term count and BM25 rank and reporting `match_mode: "partial_or_fallback"`.
- **Standardized FTS error prefixes & direct test imports**: unbuilt-index and SQLite query failures in `search_fts` now carry stable `INDEX_NOT_BUILT:` / `FTS_QUERY_ERROR:` prefixes; `lib/server.mjs` exports `_internal` helpers directly so unit tests no longer slice source text via `new Function(...)`; `search_code` scans identical branch tips once per repo and `search_docs` loads `body_raw` only after ranking/deduplication.

### Fixed
- **Template files in FTS5 index & full-context pre-transform secret redaction**: `lib/indexer.py` peels safe template suffixes (`*.env.example`, `*.sample`, `*.template`) before checking indexable extensions while keeping output redaction active; `search_docs`, `read_file`, and `search_code` now run full-document / full-blob line-preserving secret redaction (`redactSecretsByLine`) *before* Markdown title extraction, snippet windowing, `【...】` highlighting, line-offset pagination, or oversized single-line UTF-8 byte truncation (verifying stored `body_raw` completeness against recorded Git blob OIDs and reloading full blobs or failing closed when unverified), with linear-time `O(n)` `kv_secret` / `unwrapPemLine` / unclosed-quote `Authorization` guards (disjoint ASCII/Unicode horizontal whitespace across primary and fallback exporters), horizontal-only key/value delimiter matching (preventing cross-line YAML child-key swallowing while redacting unquoted Base64 `=`/`==` tokens, YAML `|`/`>` block scalars, and multi-line indented plain scalar continuations), quoted & stringified-JSON (`\"...\"`) `Authorization` / `kv_secret` handling, shared-line/unclosed multiline PEM parity, and dual POSIX/Windows sensitive-path denylist parity (including `.mcp.json`, `claude_desktop_config.json`, `archive-viewer.local.json`) across `lib/security.mjs`, `lib/indexer.py`, and `scripts/session-export-incremental.py`.
- **Scoped full FTS rebuilds & tag-shadowing protection**: scoped `--reindex --full` preserves rows belonging to other owners, publishes snapshots safely to concurrent WAL readers under bounded lock timeouts, and recovers cleanly from corrupt SQLite files; branch searches, indexing, and default-ref `read_file` pin exact `refs/heads/*` tips even when a same-name tag exists (`search_code.include_tags` searches local tags too, peeling annotated tags via `for-each-ref` and skipping blob tags).
- **Incomplete API pagination guard, NUL-framed `git grep -n -z` & cross-platform sibling hardening**: `scripts/sync.sh` accepts only a valid empty API page as pagination end (preserving the last complete cache and reporting `enum_issue` on incomplete pages), enforces strict `^[A-Za-z0-9._-]+$` repository/owner hygiene, stages new clones in dedicated `mktemp -d` directories and publishes them exclusively via kernel-atomic no-replace syscalls (`renameat2(RENAME_NOREPLACE)` / `renamex_np(RENAME_EXCL)` / `MoveFileExW(..., 0)`, without `mv` or `rename(2)` fallbacks) while refusing to overwrite or delete pre-existing non-directory paths (`scripts/sync.sh` & `scripts/import-local.sh`), restores pre-fetch ref and `config` snapshots on failed or `SIGTERM`-cancelled sync/import runs (including graceful `SIGTERM` drain in `gts --sync-only` and MCP `sync_mirror` before `SIGKILL`), and passes `--mirror-root` + Python venv context cleanly into `indexer.py`; `bin/gts` frames `git grep -n -z` records strictly by NUL/LF (`_stream_grep_nz` without oversized-chunk splicing) and formats control-character or leading-`"` paths reversibly as JSON strings; `get_stats` (`gts --fts-stats` / `indexer.py --stats`) surfaces `FTS_DB_BUSY:` / `FTS_QUERY_ERROR:` cleanly instead of an unhandled traceback when the SQLite index is locked or unreadable; UTF-8 stdio reconfiguration, Windows PowerShell 5.1 stderr/encoding guards, read-only SQLite `?immutable=1` busy-lock safety (with single-FD `O_NOFOLLOW` `fstat` + header change-counter snapshots), unpublished-commit public-hygiene scanning (`check-public-hygiene.py`), and green-baseline mutation verification are locked by 23 static invariants (`INV-01..INV-23`) and 58 targeted mutants (details in [`docs/dev/SIBLING-AUDIT-LEDGER.md`](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/SIBLING-AUDIT-LEDGER.md)).

## [2.0.3] - 2026-11-26

Comprehensive fix release from the independent 2.0.2 audit (15 findings), the independent 2.0.3 audit (18 findings + 2 follow-ups, #19/#20), the post-fix audit of `b5269d7` (N1–N8), and the re-audit of `ce6ae17` (cross-tool PEM parity, pinned Git objects, upgrade-time sensitive-path purge, sync coverage visibility, `sync_mirror` usage accounting, stale `.reclaim` lock takeover, root-mount redaction boundary, and private RC workflow handling). One MCP contract change: `search_code` is now strictly read-only and the mirror sync moved to a new `sync_mirror` tool (see N3 and `UPGRADING.md`). No configuration change is required.

### Fixed (2.0.3 Independent Audit, #1–#18)
- **Shared-index owner scoping (#1)**: `search_docs`, `gts -D`, and `indexer.py -q` now intersect every FTS query (unfiltered, bare repo, or glob) with the active `GITEA_OWNERS` set so a client configured for a subset of owners on a shared `mirror_root` never receives documents from other owners.
- **Empty-upstream protection before prune (#2)**: `sync.sh` now probes remote refs and snapshots local refs *before* running `git remote update --prune` on existing mirrors with history, refusing to prune if the remote turned empty (and restoring refs if an empty-remote race occurs mid-fetch), and passes `--skip-repos` to `indexer.py` so failed repos keep their previous FTS documents intact.
- **Fail-closed `--reindex --full` on missing owner directories (#3)**: if any configured owner directory is temporarily missing (e.g. unmounted volume), atomic `--full` discards the partial candidate database and exits with `INDEX_INPUT_INCOMPLETE` instead of replacing the healthy index; existing empty directories remain valid.
- **Origin-bound HTTPS credentials in `sync.sh` (#4)**: `GITQ_ASKPASS` now parses Git's `Username/Password for '<url>'` prompt and binds credentials strictly to the normalized `GITEA_URL` scheme/host/port (and path prefix when configured), rejecting unknown prompts or foreign hosts; existing mirrors whose remote URL points elsewhere never receive `GIT_ASKPASS`.
- **Context-aware multiline private-key redaction (#5)**: `read_file` identifies PEM private-key line ranges on the full blob before line/byte pagination (preserving 1:1 original line numbers outside the block), `search_code` checks matching content lines against the file's protected ranges, and `indexer.py` `make_snippet()` masks private-key blocks before windowing.
- **POSIX cancellation of `sync_mirror` / `gts --sync` (#6)**: `lib/server.mjs` sets `GITEA_MANAGED_PGROUP=1` so `gts --sync` keeps `sync.sh` inside the MCP-owned process group; `sync.sh` runs git under `timeout --foreground -k 5` when GNU timeout supports it (otherwise a same-process-group soft timeout) so MCP cancellation reaches the git workers; `killTree` additionally samples POSIX descendants before killing the group; the lock fd is no longer closed for `xargs` workers so the lock covers them until they exit.
- **Accurate MCP annotations (#7, superseded by N3)**: tool annotations now describe real side effects. `search_code`, `read_file`, `list_repositories` and `search_docs` declare `readOnlyHint: true, destructiveHint: false, openWorldHint: false`; the only mirror-writing tool, `sync_mirror`, declares `readOnlyHint: false, destructiveHint: true, openWorldHint: true`.
- **No raw query text in `state/perf-metrics.jsonl` by default (#8)**: `indexer.py` now records `query_len` and aggregate dimensions only, gating truncated raw `query`/`repo` behind the same `GITEA_AUDIT_INCLUDE_QUERY=1` opt-in switch as the audit logger.
- **Incremental `GITEA_EXCLUDE_REPOS` pruning (#9)**: adding an already-indexed repo to `GITEA_EXCLUDE_REPOS` now prunes its existing FTS rows during incremental `--reindex` (while keeping `search_code` intact), and removing it restores FTS indexing incrementally.
- **First-run pure-API sync from non-existent `mirror_root` (#10)**: `sync.sh` creates `$ROOT/$OWNER` and `$ROOT/state` before enumeration (reporting `MIRROR_ROOT_NOT_WRITABLE` on permission errors) and falls back to `${TMPDIR:-/tmp}` for `--list` temp files.
- **SSH → HTTPS clone fallback exit status (#11)**: `sync.sh` resets `rc=0` before the HTTPS fallback attempt in `GITQ_TRANSPORT=auto` so a successful HTTPS fallback is reported as `ok clone` and runs `converge_default_head`.
- **Per-owner, per-forge enumeration cache (#12)**: `sync.sh` partitions default cache files by forge origin + owner (`state/repos.<forge>_<owner>.cache`), writes them atomically with `owner=`/`api=` headers, and rejects legacy/foreign caches in favor of on-disk mirror enumeration.
- **Race-free lock without `flock` (#13)**: `sync.sh` falls back to `python3` `fcntl.flock` on fd 9 when `flock(1)` is unavailable, and hardens the `mkdir` fallback so initializing locks (missing `pid` within grace window) are treated as `SYNC_BUSY` (75), stale reclaim uses atomic rename, and EXIT cleanup verifies lock ownership.
- **Codex CLI MCP configuration docs (#14)**: `README.md` and `docs/GETTING-STARTED.md` now provide Codex CLI's `[mcp_servers.<name>]` TOML snippet and verified `codex mcp add` command separately from `mcpServers` JSON clients.
- **`probe-stdio.mjs` accepts capped lower-bound hits (#15)**: standard-name and alias assertions share a unified hit-summary parser accepting exact counts, zero hits, and `全库命中 ≥ N 条` lower bounds while still failing on `isError`/invalid responses.
- **UTF-8 branch names in `read_file` & `gts --read` (#16)**: `validRef`/`valid_ref` now allow valid UTF-8 refs (e.g. `功能/中文`) while blocking option injection (`-`), `:`, whitespace, control chars, `..`, and `@{`, and resolve refs to exact object IDs via `git rev-parse --verify --end-of-options` before reading.
- **Per-call `--since` windowing in `gts-audit` (#17)**: `scripts/audit-usage.mjs` preserves pre-window events for call/result pairing and turn context, then filters calls by call-start timestamp (`tsMs >= sinceMs`, excluding missing-timestamp calls when a window is set) so T3, DSH, Codex, and server audit logs reconcile identically.
- **Exact-SHA 3-platform release gate (#18)**: `.github/workflows/ci.yml` and `.github/workflows/windows-ci.yml` are now reusable (`workflow_call`) workflows with diagonal Python/Node matrices and `concurrency` cancellation on PRs, and `.github/workflows/release.yml` orchestrates `preflight` (version alignment + public hygiene) → parallel `ci` (Ubuntu + macOS + packaging) & `windows-ci` (W5–W10) on the exact tagged SHA → artifact build, Sigstore attestation, and GitHub Release upload (fail-closed without API polling or duplicate tag runs).
- **Multi-remote mirrors fail closed before any write (#19)**: `sync_one` rejects mirrors without exactly one remote (`HEAD_UNVERIFIED_REMOTE_COUNT`) before `ls-remote` / `remote update --prune`.
- **Git 2.25-compatible forge auth (#20)**: `run_git_with_https_auth` injects `-c credential.useHttpPath=true` instead of depending on `GIT_CONFIG_COUNT` (Git ≥ 2.31).

### Fixed (post-fix audit of b5269d7, N1–N8)
- **Linear-time PEM private-key scanning (N1)**: `findPrivateKeyLineIndices` (`lib/security.mjs`) and `_mask_private_key_blocks` (`lib/indexer.py`) collect END markers once and advance a pointer instead of rescanning to end-of-file for every unclosed BEGIN. A 1.1 MB file of repeated BEGIN lines took 22 s of event-loop-blocking CPU before; it now takes ~16 ms (Python: 3.9 s → 0.03 s).
- **Broader single-line secret redaction (N2)**: `*_PASSWORD` / `*_PASS` / `*_SECRET` / `*_TOKEN` / `AWS_SECRET_ACCESS_KEY` style keys (any `FOO_BAR_` prefix), JSON/YAML quoted keys (`"password": "…"`), quoted values containing `,` `;` or spaces, and PGP `PRIVATE KEY BLOCK` armour are now redacted. Code-shaped values (`token = next_token()`, `secret_key = os.environ[...]`, `password = password_input`, `api_key = config.api_key`) and placeholders are left alone. This is a best-effort, high-confidence guard, not a complete DLP.
- **`search_code` is read-only; new `sync_mirror` tool (N3)**: Codex-style hosts force an approval prompt for every call of a tool annotated `destructiveHint: true`, which made the primary search tool unusable without approvals. Mirror sync (which prunes upstream-deleted refs) now lives in `sync_mirror` (`gts --sync-only`). `search_code` no longer advertises or honours `sync`; legacy callers passing `sync:true` get a normal result plus a `SYNC_MOVED` notice. `tools/list` now exposes 5 tools.
- **Sensitive-path denylist (N6)**: `.aws/credentials`, `.docker/config.json`, `.kube/config`, `.pgpass`, `.htpasswd`, `.dockercfg`, `kubeconfig` and `*.tfstate[.backup]` are blocked from search/read/indexing (both `security.mjs` and `indexer.py`).
- **Fewer git spawns in `search_code` (N8)**: the per-file whole-blob scan for multi-line key blocks only runs when the hit line can belong to a PEM block (marker, PEM header or pure base64 line); ordinary code hits no longer cost three `git` subprocesses each.
- **No detached gc holding the sync lock (N8)**: mirror repositories get `gc.autoDetach=false` so a daemonised `git gc --auto` cannot inherit fd 9 and keep `sync.lock` after `sync.sh` exits.

### Fixed (re-audit of ce6ae17)
- **Cross-language unclosed/wrapped PEM parity**: aligned JavaScript (`lib/security.mjs`) and Python (`lib/indexer.py`) on a single in-block continuation grammar (comment/quote/assignment-wrapped lines, blank lines, and short base64 tails) so `read_file` (full & paginated), `search_code`, and `search_docs` mask identical ranges and preserve the first non-PEM line after each block.
- **Pinned Git object verification for search, read & FTS**: `bin/gts`, `lib/server.mjs`, and `lib/indexer.py` uniformly run Git with `--no-replace-objects`, resolve and peel refs (`^{commit}` / `^{}`) to immutable OIDs across `content`/`path`/`message` search, `read_file`, and `gts --read`, and pass `commit` to `lib/server.mjs` so redaction checks always scan the exact searched snapshot; legacy FTS indexes (without `body_raw`) read the indexed `blob_sha` directly under the same unreplaced view, failing closed when unverifiable.
- **Upgrade-time purge of newly denied sensitive paths**: `lib/indexer.py` tracks `index_meta.sensitive_filter_version` and removes newly excluded paths (such as `.docker/config.json`, `.aws/credentials`, `.kube/config`) from `docs_fts`, `doc_rowid`, and `file_blobs` before the unchanged-HEAD fast skip, keeping upgrades rebuild-free.
- **Degraded enumeration visibility & executor failure status in `sync_mirror`**: `scripts/sync.sh` emits the current run's structured status record, `bin/gts --sync-only --json` exposes `degraded` / `enum_source` / `cache_stale` / `complete_repo_list`, MCP `sync_mirror` surfaces `SYNC_DEGRADED` when enumeration falls back to cache or local disk (and passes curl `Authorization` via here-string to avoid `pipefail` SIGPIPE races), and `mirror-state.{mjs,py}` treat non-`ok` `sync_status` (e.g. `executor_failed`) as `failed`.
- **`sync_mirror` usage accounting in `gts-audit`**: `lib/audit.mjs` marks ignored `search_code(sync:true)` calls as `sync_ignored` and `sync_mirror` as `sync: true`; `scripts/audit-usage.mjs` normalizes `sync_mirror` across all four log sources (`audit_log`, T3, DSH v4, Codex), preserves `args_meta` across tool call/result pairing, unwraps structured `{content}` tool outputs (both array and string forms so `SYNC_MOVED` banners, `isZeroHit`, `isError`, and `internalMs` extract accurately across all hosts), anchors `⚠️ SYNC_MOVED:` banner detection so search hits echoing `SYNC_MOVED` do not mask legacy inline syncs, and preserves pre-2.0.3 inline sync accounting.
- **Instance-bound stale `.reclaim` & `.takeover` directory-lock recovery**: `scripts/sync.sh` `mkdir` fallback claims a stale `.reclaim` lock via generation-numbered atomic `.takeover.<token>[.<gen>]` directories with PID/owner metadata (strict positive-PID validation and decimal generation parsing), re-verifies ownership before renaming, recovers stale/orphaned takeover directories (including old-token orphans) without wedging on `SYNC_BUSY` while keeping live holders fail-closed, and cleans up failed lock initializations immediately.
- **Root-level single-segment mount paths vs leading-slash secrets**: `lib/security.mjs` preserves short lowercase root mount assignments (e.g. `private_key=/identity`, `private_key=/tls.key`) while continuing to redact leading-slash base64 and high-entropy secrets.
- **Private RC release workflow clarity**: `.github/workflows/release.yml` runs the `preflight` metadata/hygiene check, reusable 3-platform `workflow_call` CI gate, packaging checks, and `SHA256SUMS` on private RC repositories while keeping Sigstore provenance attestation and GitHub Release upload mandatory on public release repositories.

### Fixed (2.0.2 Independent Audit, F1–F15)
- **Windows cancel/timeout now kills the whole process tree**: `killTree()` used `p.kill()` on Windows, leaving `gts.exe → python.exe → git.exe` grandchildren orphaned; it now runs `taskkill /T /F`.
- **Test portability**: `indexer-resilience` no longer shells out to `rm -rf` (uses `shutil.rmtree`); the CLI-level F1 regression test is hermetic w.r.t. jieba (`GITEA_ALLOW_NO_JIEBA=1`), fixing Windows W7/W8 CI runners without jieba; `collect-test-counts.py` prefers Git Bash over the WSL `System32\bash.exe` launcher on Windows.
- **Empty repositories no longer abort the FTS build (F1)**: a freshly created, commit-less mirror (unborn `HEAD`) made `ls-tree` fail and aborted the whole incremental/full index, so every later repo stayed unindexed and every sync was recorded as `INDEX_UPDATE_FAILED`. Empty repos (zero refs) are now skipped (and stale rows purged); a dangling `HEAD` falls back to the first local branch; real read failures are isolated **per repository** and reported together at the end (non-zero exit) while all other repos are still indexed.
- **Index builds are no longer bricked by a partial run (F2)**: an index left by an interrupted build whose rows are all `owner/repo`-shaped is recognised as identity v2 and self-heals (no `--full` required); true v1 (bare-name) indexes still require `--full`. `--full` now rebuilds into `gitea-fts.sqlite.new` and atomically swaps it in, so searches keep working during the rebuild and a failed/killed rebuild leaves the previous index intact.
- **`read_file` can no longer crash the MCP process (F3)**: object size is checked first (`GITEA_MAX_BLOB_BYTES`, default 32 MiB → `FILE_TOO_LARGE`), child output is capped (`GITEA_MAX_CHILD_OUTPUT_BYTES`, default 64 MiB → `OUTPUT_TOO_LARGE`), and decoding errors can no longer be thrown from a child-process event callback.
- **`search_code mode:"message"` literal queries (F4)**: the query is only compiled as a regex when `regex:true`; `fix(auth` / `[WIP` no longer fail with "正则不合法". Invalid regexes are rejected up front with a clear error. Message hits keep `git log` (newest-first) order instead of commit-hash order.
- **`search_docs` repo filter is consistent (F5)**: `repo` now uses the same matcher as `gts --repos`, `--reindex -r` and git search (owner/repo exact identity, bare name = basename substring, globs via fnmatch). Previously a bare `app` passed the existence pre-check but silently matched only repo-name *prefixes* in SQL.
- **`branch` filter is exact (F6)**: a plain branch name now matches exactly (`main` no longer also searches `maintenance`/`main-old`); use `main*` for prefix matching.
- **Session export no longer marks failures as exported (F7)**: a failed/missing `zstd` previously wrote no file but still stamped the session in the state file, so it was skipped forever. Failures are now left unstamped, reported on stderr (`EXPORT_FAILED`) and the script exits `1`.
- **Broader secret redaction in exported sessions (F8)**: quoted JSON/YAML key-values, bare `sk-…` API keys, AWS access keys, Google API keys, Slack tokens, JWTs and credentials embedded in URLs are redacted; the private-key rule no longer swallows text between two keys.
- **`read_file` ref hardening (F9)**: `ref` must be a plain revision (no leading `-`, no `:`/whitespace/control characters); `gts --read` applies the same rule. Output line length in `gts` results is also hard-capped before it reaches Node.
- **Cancellation, timeouts and concurrency (F10)**: tool calls honour the MCP request `AbortSignal`; children run in their own process group and are killed as a group on timeout/cancel/exit; concurrent tool calls are bounded (`GITEA_MAX_CONCURRENCY`, default 4); `sync:true` gets a timeout that covers the sync (`GITEA_SYNC_TIMEOUT`, default 900 s) and `gts --sync` terminates the whole `sync.sh` group on timeout.
- **`sync.sh` global lock (F11)**: overlapping runs (cron + `sync:true`) no longer race; the loser exits `75` (`SYNC_BUSY`) and `gts --sync` continues on the current mirror with a warning. Index output is written to `state/index-last.log` instead of `/dev/null`. API repo enumeration pages until an empty page (no longer assumes "<50 items = last page").
- **`dsh-session-health.mjs --fix` skips active sessions (F12)**: sessions whose `session.lock` is held (or cannot be probed) are not rewritten and their `session-query.sqlite` rows are left alone (`skipped_active` in the report).
- **Empty *remote* repositories no longer fail `sync.sh` (live-test finding, completes F1)**: for a remote with no commits, `ls-remote --symref` yields no HEAD OID, so `converge_default_head` recorded `FAIL head … HEAD_UNVERIFIED_REMOTE_HEAD` every round (exit 1, `state/last_ok` never refreshed) even though the indexer now skips empty repos. A remote with zero refs is now a success **when the local mirror has never held any objects** (a brand-new forge repository); the repo is searchable after its first commit. A mirror that already has history whose remote turns empty (wiped / wrong instance) still fails closed and keeps its previous `HEAD`, and `GITQ_EMPTY_REMOTE=fail` restores the 2.0.2 "empty remote always fails" behaviour. This deliberately changes the `C4 fails closed after cloning an empty upstream` contract for fresh empty repositories — maintainers please review.
- **`SYNC_BUSY` is visible to the caller (live-test finding)**: `gts --sync` only printed it on stderr, which the MCP server discards on success; `search_code` now surfaces a `SYNC_BUSY` banner in the result.
- **`read_file` line accounting (F14)**: a trailing newline is no longer counted as an extra line; an `offset` past EOF and empty files now return an explicit note instead of an empty body.

### Documentation
- Documented the U2-main features that were previously undocumented: `GITEA_REDACT_SECRETS`, `GITEA_BLOCK_SENSITIVE_PATHS`, `GITEA_EXCLUDE_REPOS`, the `readOnlyHint` annotations and the optional audit fields `hit_repos` / `redacted_hits` / `blocked_sensitive`.
- Aligned `USAGE.md` (exact `branch`, unified `repo` rules, `ref` constraints, size cap, new §2.5 banner/error cheat-sheet), `OPERATIONS.md` (built-in sync lock replaces the external `flock` cron wrapper, exit codes, resource guards, fault-tolerant/atomic index builds, troubleshooting rows), `BOUNDARIES.md`, `POST-INSTALL.md`, the DSH skill, `docs/dev/ENGINEERING-NOTES.md` (process-group lifecycle, test-slicer constraints) and `docs/dev/RELEASE.md` (release gate), plus the MCP tool descriptions served by `tools/list`.

### Changed
- **`search_code` result honesty (F13)**: when a repo hit the per-repo cap the headline shows `全库命中 ≥N`; when some repos fail but others hit, hits are returned with a prominent `PARTIAL_RESULT` warning instead of discarding everything (zero hits + errors still fail closed).
- **Release gate (F15)**: `release.yml` enforces fail-fast `preflight` and reusable 3-platform `workflow_call` CI (`collect-test-counts.py`, `respawn-mcp.sh --selftest`, macOS, and Windows W5–W10) on the exact tagged SHA before building/attesting artifacts.
- **Behaviour changes to be aware of**: exact `branch` matching (F6), `search_docs repo` semantics (F5), `gts --sync` returning to search after `SYNC_BUSY` (F11), `gts --reindex` / `indexer.py --build` now print a one-line error and exit `1` instead of a Python traceback.

## [2.0.2] - 2026-11-24

### Fixed
- **Multi-frame `.zstd` silent truncation on Node.js 22+ (`lib/zstd.mjs`)**: Node.js 22's built-in `zlib.zstdDecompressSync(buf)` stops silently after Frame #1 on concatenated multi-frame `.zstd` archives (such as append-only DSH session logs). Added an exact RFC 8878 frame boundary scanner (`lib/zstd.mjs`) shared by `scripts/dsh-session-health.mjs` and `scripts/audit-usage.mjs` so Node 22.15+ natively decompresses every frame (including skipping RFC 8878 skippable frames) with zero external CLI dependency, while older Node / `forceCli` paths route through `zstd -dc` and fail closed instead of ever falling back to single-frame truncation.
- **Multi-frame E2E regression gate**: Upgraded Phase 5 synthetic DSH fixtures in `scripts/run-e2e-test.sh` to 3-frame concatenated `.zstd` archives and asserted all 3 frames survive `dsh-session-health.mjs --fix` intact.

### Added
- **Opt-in MCP Server JSONL audit telemetry (`lib/audit.mjs` + `lib/server.mjs`)**: Disabled by default (zero disk I/O); enabled via `GITEA_AUDIT_LOG=1|auto|<path>` with privacy-first default redaction (`query_len` + `query_sha8`; raw query logged only when `GITEA_AUDIT_INCLUDE_QUERY=1`). Emits a stable `schema: 1` JSONL contract and never leaks internal `_audit` metadata onto MCP wire results.
- **Offline usage & net time-savings CLI (`scripts/audit-usage.mjs` / `bin.gts-audit`)**: Aggregates Layer-1 `audit-*.jsonl` logs alongside local host transcripts (T3/Antigravity, DSH v4, Codex), strips lazy MCP schema reads, clusters adjacent calls into Search Episodes (`E1`/`E2`/`E3`), and reports conservative / baseline / optimistic net time savings in text, `--json`, and `--markdown` formats.
- **Zero-prerequisite newcomer onboarding guide ([`docs/GETTING-STARTED.md`](docs/GETTING-STARTED.md))**: Merged the step-by-step getting-started guide into the repository and `README.md` navigation, and documented the `audit-YYYY-MM.jsonl` (`schema: 1`) contract plus companion read-only MCP Inspector usage in [`docs/OPERATIONS.md`](docs/OPERATIONS.md).

## [2.0.1]

### Fixed
- **Colon-containing file paths in `git grep` (`D6`)**: switched content search in `bin/gts` to `git grep -n -z` (`\0`-delimited fields) and preserved full paths in `-l` (`files_only`) mode so POSIX filenames containing `:` (such as ISO-8601 session timestamps) are never split across path/line/text fields.
- **`gts --doctor` `Overall` status aggregation (`D7`)**: degraded `overall_status` to `WARN` when `mirror_sync` reports `failed` or `invalid`, while keeping `unrecorded` mirrors (manual bare clones / Zero-Gitea demo) at `OK`.
- **Hermetic test sandboxes (`P1④`)**: isolated `HOME`, `XDG_CONFIG_HOME`, `APPDATA`, and fixed `/usr/local/bin` CLI lookup probes across Node and Python tests so host installations never leak into or skip negative test cases.
- **v2.x helper script parity**: updated `scripts/respawn-mcp.sh` to match `bin/mcp-server` and `src/index.js` entrypoints alongside `server.mjs`, aligned `GITEA_SEARCH_CLI` lookup in `scripts/onboarding.{sh,ps1}`, and unified placeholder-owner guards in `scripts/setup-macos.sh`.

### Changed
- **Simplified release governance**: retired the in-tree `PROVENANCE.json` (`D → P`) dual-commit lock, private staging requirement, and duplicate `hosted-*-receipt` jobs in favor of public GitHub Actions Linux/macOS/Windows gates plus official Sigstore build provenance attestation (`.github/workflows/release.yml`), cutting CI runtime in half while retaining fail-closed test count floors (`scripts/collect-test-counts.py`).
- **Four-cell artifact & public-hygiene gates (`P0③`)**: added `scripts/test-npm-package.mjs` (verifying `npm pack` tarballs outside the source checkout alongside Python `wheel` and `sdist`, and guarding against Python bytecode or CI-only script leakage via an explicit `package.json#files` allowlist) and `scripts/check-public-hygiene.py`.
- **Documentation layout & deduplication**: kept four standard root documents (`README.md`, `CHANGELOG.md`, `UPGRADING.md`, `CONTRIBUTING.md`), consolidated `RELEASE-NOTES.md` into `CHANGELOG.md`, distilled `MANUAL.md` into [`docs/OPERATIONS.md`](docs/OPERATIONS.md), and moved maintainer/architecture notes under [`docs/dev/`](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/ENGINEERING-NOTES.md) (excluded from published npm tarballs).

## [2.0.0] - 2026-11-21

### Added
- Universal MCP Server packaging & entrypoint separation (`gitea-search-mcp`):
  decoupled `lib/server.mjs` (`createServer()`, `dumpSchema()`, `startStdioServer()`
  with a direct-run guard for backward-compatible `node lib/server.mjs` invocations)
  and added `src/index.js` stdio bootstrap plus `bin/mcp-server --dump-schema [--compact]`
  pure static Function Calling JSON Schema export.
- Neutral MCP tool names exposed on `tools/list`: `search_code`, `search_docs`,
  `read_file`, and `list_repositories`, with full backward-compatible `tools/call`
  alias forwarding and stderr deprecation warnings for both `search_gitea*` and
  `search_gitorca*` families (retained until `v3.0.0`).
- Smooth `v1.2.x → v2.0.0` migration guide (`UPGRADING.md`), dual user-config path
  fallback (`~/.config/gitea-search-mcp/config.json` → `~/.config/dsh-gitea-search/config.json`),
  dual platform default mirror-root fallback, dual `share/gitea-search-mcp` /
  `share/dsh-gitea-search` Python data lookup, and read-only SQLite `PRAGMA user_version`
  precheck in `scripts/doctor-mcp.{sh,ps1}`.
- New Node test suites (`test/dump-schema.test.mjs`, `test/protocol-mock.test.mjs`,
  `test/tool-aliases.test.mjs`) alongside all 12 Python contract/regression files.

### Changed
- Unified package, Python distribution, MCP server identity, and repository metadata
  to `gitea-search-mcp` (`offzen/gitea-search-mcp`), keeping Python 3.10+ and `jieba`
  as explicit required runtime dependencies (no Zero-Python fallback).
- Consolidated runtime environment variables under `GITEA_*` (`GITEA_SEARCH_CLI`,
  `GITEA_VENV_PATH`, `GITEA_ALLOW_NO_JIEBA`, etc.) while keeping `GTS_BIN` and
  legacy `GITQ_*` fallbacks with one-time stderr deprecation notices.
- Refreshed `README.md` for universal MCP hosts (Claude Desktop, Cursor, Cline,
  Windsurf, Codex, DSH) and documented local bare Git mirror onboarding.

## [1.2.3] - 2026-11-15

### Fixed
- Align npm, Python, lockfile and MCP version metadata to v1.2.3; distinguish
  version content, historical evidence and live publication status in release
  documentation and its contracts.
- Connect all 12 Python contract/regression files to the default test and receipt
  chains, including the FTS result-contract suite added after v1.2.2.
- Propagate sync/index failures and preserve last-success state; fail closed on
  incomplete Git tree/blob reads and prune vanished repositories only after a
  complete trusted build.
- Distinguish Git/regex search failures from no hits, converge validated mirror
  default-branch HEAD, and make FTS pagination report returned/has-more truth.
- Harden query/control separation, file-reading windows, repository filters,
  selected-branch commit search and effective config-key warnings. R5 warning
  parity is limited to ordinary ASCII ignored keys; arbitrary Unicode key-text
  parity and MCP warning visibility are not claimed.

## [1.2.2] - 2026-11-11

> **Published stable release.** The public tag and Release were confirmed at
> commit `fa1ebfa8d68643a101ab26ab05f60eb4bdcf1f58`. Earlier private forges
> retain a different, immutable legacy `v1.2.2` tag (exact P `9db7010…`), which is
> not moved, deleted or recreated here. Cross-forge consumers must compare full
> commit/tree identities rather than assuming equal bytes from the tag name.

Closes the remaining rc6 audit findings. The default verifier is fail-closed and
can only report `verified` when all four schema-3 receipts, deep forge evidence,
GitHub artifact digests, an exact expected ref, and an externally held four-file
trust anchor agree. The result remains explicitly capped at `same-party`; it is
not an independent attestation.

### Added
- Deep schema-2 forge evidence: repository, workflow path, event, branch,
  run-attempt, complete paginated job lists, hosted-runner signals, artifacts,
  fetch time, and artifact digests.
- Negative tests for `collect-test-counts.py` and `fetch-remote-evidence.py`, plus
  a static no-PyYAML workflow/needs/artifact-name contract test.
- Schema-3 receipts bind the exact test-counts bytes, counter script, and actual
  receipt writer; GitHub artifact zips must carry byte-identical receipts and
  their sha256 must match the forge record.

### Changed
- Clean-hosted release evidence is collected from an explicitly approved private GitHub staging repository before publication. Receipt writers record the actual repository; `release-preflight.py --expected-hosted-repository` independently pins the accepted staging identity. Public refs remain unchanged until strict preflight is verified and publication is separately authorized.
- `release-preflight.py` now defaults to `configured-unverified` unless evidence,
  external anchor, expected ref, and GitHub artifacts are complete. Relaxation
  switches can never produce `verified`.
- The trust anchor is an out-of-tree directory containing pinned copies of the
  preflight, provenance checker, evidence fetcher, and count collector; symlink,
  hardlink/self-compare, in-tree, missing, and mismatched anchors are rejected.
- Workflow/ref/repository/run-attempt comparisons are exact; required `needs`
  and load-bearing jobs are fixed sets rather than optional checks.
- Test counts record pass/fail/cancelled/skipped/todo, per-suite Python counts,
  and e2e failures; bool, negative, inconsistent, zero, or below-floor counts fail.
- All git subprocesses strip ambient `GIT_*`. Ignored inputs are allowlisted, and
  the three legacy entrypoints are accepted only as exact compatibility symlinks.

### Fixed
- Pass effective CLI/JSON mirror and owner settings to `--sync`; reject multiple
  owners before starting the single-owner synchronizer instead of silently syncing
  only the first owner.
- Windows setup installs the FTS extra when indexing, installs and imports the MCP
  SDK before profile registration, and validates Python >= 3.10 / Node >= 20.11.
- Post-install verification keeps stderr diagnostics out of JSON and supports CLI
  paths containing spaces or non-ASCII characters. Added executable regressions
  and a clean Windows installer gate without preinstalled jieba or node_modules.
- Gitea gate2 no longer requires the GitHub-only `GITHUB_WORKFLOW_REF` variable. GitHub still
  requires the native value exactly; Gitea derives the same canonical value only when its
  Actions marker and event payload independently match repository, ref and exact checkout SHA,
  with negative tests for missing markers and identity mismatches.
- CLI configuration, MCP configuration, empty-owner semantics, malformed config
  handling, explicit `GTS_BIN`, safe PATH resolution, Windows cmd/batch argument
  rejection, timeout attribution, and the early `mirror_state` import.
- The default release `test:preflight`/receipt chain now executes all 11 Python contract/regression files,
  including gate-context, dependency-missing, profile-YAML, unknown-repository and
  documentation guards. All receipt jobs provision PyYAML; missing optional test
  dependencies fail the measured suite instead of silently skipping coverage. Release/manual/Windows/index documentation now matches 1.2.2 contracts,
  and the superseded dirty-tree `RC5-REVIEW` record moved to the private audit archive.

## [1.2.2-rc6] - Unreleased

Hardens the release evidence chain. Every item below closes a finding from the
2026-11-07 external audit of the rc5 candidate; none of them changes product
behaviour.

### Added
- `scripts/fetch-remote-evidence.py` captures the forge's own record of a gate run
  (head_sha, run conclusion, every job's conclusion) so a receipt can be checked
  against something other than itself.
- `scripts/collect-test-counts.py` runs the suites and records real counts, so a
  receipt states how many tests ran instead of asserting success.
- `release-preflight.py --remote-evidence` / `--require-remote-evidence` cross-check
  receipts against that forge record; `--trust-anchor` requires the in-tree verifier
  to be byte-identical to an externally pinned copy.

### Changed
- Receipts are schema 2. `status` is derived from the upstream `needs` results rather
  than hardcoded, `started_at`/`gate_started_at` come from the real gate start (no
  `now()` fallback) with a computed `duration_seconds`, and `test_counts` is required.
- `workflow_ref` must name the gate's own workflow *and* the same ref the receipt
  claims, so a run on a side branch cannot mint a receipt for a released ref.
- Runner label and `toolchain.os` platform family are validated for Linux and macOS
  too, not only Windows.
- Run identity is deduplicated on `workflow_run_id`; gates that legitimately share a
  run (`github-linux` + `github-macos`) are allowed, different workflows sharing one
  run are rejected.
- The gate2 receipt declares `trust: same-party` and carries repository/workflow/
  event/ref, so its scope (regression coverage, not independent trust) is explicit.
- Untracked files in the checkout are rejected; `git diff --quiet` cannot see them.

### Fixed
- Release preflight no longer treats a receipt's internal consistency as proof that a
  run happened. Floors on test counts stop a silently weakened suite from verifying.

## [1.2.2-rc5] - Unreleased

### Added
- Read-only post-install and MCP stdio diagnostic entry points, plus a five-minute verification guide and user-facing capability boundaries.
- A non-blocking mirror freshness notice based on recorded successful syncs and clearer CLI failure attribution.

### Fixed
- Missing-jieba errors no longer masquerade as empty FTS results; repository-filtered zero hits stay a successful empty result.
- Profile YAML values reject control characters, escape apostrophes, normalize Windows paths and preserve unrelated profile entries.
- Corrected sync script discovery/failure reporting, wheel packaging of the sync script dependency and Python/Node timestamp parsing parity.
- Fixed malformed JSON examples and removed the unsupported macOS `--make-demo` hint.
- Fixed a hosted-receipt test that assumed a Linux runner, which made the macOS gate fail before reaching its assertion; the test now derives the gate from the running platform.

### Documentation
- Added explicit first-sync, index verification, host reload, rollback, npm/Python installation and support-boundary guidance.
- Documented the four-receipt gate set (gate2 Linux, hosted GitHub Linux/macOS/Windows) for this candidate.

## [1.2.2-rc4] - 2026-11-05

Tagged as `v1.2.2-rc4` (annotated tag object `6c4c516`, peeled commit `a78e456`). The tag is immutable; any subsequent correction requires a new `rc5` candidate.

### Fixed
- Isolated the Node/Python explicit-config parity test from ambient `GITEA_*` and legacy `GITQ_*` variables, so release smoke remains deterministic when it supplies a valid isolated runtime configuration.

### Release evidence
- Fresh-clone full smoke on the tag passed all 17 required checks: identity, provenance (`PROVENANCE_OK files=60`), `npm ci`, 50 node tests (46 pass / 0 fail / 4 platform skip), python release-preflight and hosted-receipt suites, wheel + sdist build, `[fts]` jieba, three console scripts, effective-config, reindex against a real bare mirror, FTS stats, Chinese FTS search, doctor, MCP `initialize`/`tools/list` (4 tools), and the rc2→rc4 upgrade path.
- Windows receipt under the hosted-only contract remains deferred to v1.3; the `github-windows` gate is intentionally unsatisfied for rc4 and the release is promoted with `--allow-partial`.

## [1.2.2-rc3] - Unreleased

### Fixed
- Unified effective configuration across MCP server, CLI, indexer, and doctor; missing/placeholder owners now fail closed.
- Made Windows setup BOM-safe for PowerShell 5.1, interpreter-aware for `gts.exe`, profile-selectable, idempotent, and dry-run capable.
- Unified Linux/macOS profile selection on the shared idempotent patcher; `Auto` now requires exactly one discovered profile.
- Made Git Bash E2E use native temporary paths and Node script launchers instead of direct `.mjs` spawn.
- Included the shared Python config resolver in both wheel and sdist artifacts, with isolated install gates for all three console aliases.

### Changed
- Document search reports `scope: default-branches`; all-ref FTS remains a v1.3 feature.
- Documentation distinguishes warm SQLite query time from end-to-end Python/jieba cold start.
- MCP naming documentation separates server bare names, host registration names, and GUI display labels.
- Added an optional DSH skill under `extras/`; installers do not install it automatically.

## [1.2.2-rc2]

> **Release Scope**：修复 1.2.2-rc 早期候选引入的 POSIX（Linux / macOS）回归。Windows 侧能力全部保留，
> 本版本只把"无条件 Windows 化"的共享代码改回**按平台分流**。

### Fixed
- **P0 路径归一化按平台分流（`lib/server.mjs`, `bin/gts`）**：新增 `normalizeGitPath()`，
  Windows 侧继续把 `\` 转成 `/`（NTFS 上反斜杠是保留分隔符，安全）；
  **POSIX 侧保持路径原样**（ext4 / APFS 上反斜杠是合法文件名字符）。
  修复前 `read_gitea_file(path:"a\\b.md")` 会静默返回 `a/b.md` 的内容且不报错。
- **P1 PATH 探测不再误命中同名无关命令（`lib/server.mjs`）**：PATH 是内容不可控的搜索面，
  实测 Linux 上 22 个 PATH 目录 × 3 个基名会生成 63 个候选，其中任何一个恰好叫 `gts`
  （如 `libgts-bin` 的 GNU Triangulated Surface 工具）都会被"可执行"这一条判据选中，
  随后报出含糊的"输出无法解析"。现在固定安装位优先命中，PATH 命中须通过一次性
  身份校验（`--help` 输出含 Gitea / gitq / dsh-search 特征）才被采用。
- **P2 行尾处理不再吞掉行内容尾部的 CR（`bin/gts`）**：`rstrip('\r\n')` 会把
  `'abc\r\r\n'` 削成 `'abc'`。改为只剥除行终止符本身。
- **P2 `classify_kind()` 扩展名判定（`lib/indexer.py`）**：归一化按 `IS_WINDOWS` 分流后，
  `foo\.md` 在 POSIX 上正确识别为 `.md` → `kind=doc`，不再漏召回。

### Changed
- **探测结果与开销（`lib/server.mjs`）**：`findSearchCli()` 结果缓存（显式 `GTS_BIN` /
  `GITQ_BIN` 时不缓存，保证改了立即生效）。候选数已从 11 膨胀到 69 且全为同步 `statSync`，
  每次工具调用都触发一次，缓存后启动期外不再重复探测。
- **`npm test` 语义变更**：由"仅 3 个 Windows 用例文件"改为 `node --test` 自动递归发现
  `test/*.test.mjs`（不带 glob 参数，兼容 Node 20/22/24），消除此前 Linux 只跑 e2e、Windows 只跑单测的覆盖割裂。
  完整组合仍用 `npm run test:all`（单测 + e2e）。

### Added
- **`test/posix-path.test.mjs`**：5 项 POSIX 路径语义回归用例。
  实测在 1.2.2-rc上 5/5 失败、在 1.2.2-rc2 上 5/5 通过，可锁死此类回归。
- **macOS CI runner（`.github/workflows/ci.yml`）**：新增 `test-macos` job。
  本项目 v1.2.0 起就带 BSD 兼容代码，但一直没有 macOS runner，
  Apple Silicon / APFS 侧的路径语义从未被验证过。

### Documentation
- 更正 `WINDOWS-PORT.md` 中"过滤目录穿越符号 `..`"的**虚假安全声明**（代码里并无此逻辑）。
- 更正 `PROVENANCE.json` 的 `source_commit`：原先写的是 `6712a7b`（v1.2.1），
  但文件哈希取自 1.2.2-rc，溯源链断裂。
- 更正 CHANGELOG / RELEASE-NOTES 中"保持 Linux / macOS 完整兼容""100% 向后兼容"的表述。

### Acknowledgements
- 特别感谢外部开发者 **@uaisu** 敏锐发现并详尽复现 v1.2.2-rc 在 POSIX 环境下的路径反斜杠静默串读缺陷（PR #3），并提供了关键的测试用例思路。

## [1.2.2-RC] - 2026-10-28

> **Release Scope / 版本说明**：本次发布为**原生 Windows 跨平台支持与稳健性加固里程碑**。彻底打破以往 Windows 下 4 个 MCP 工具 3 个无法运行的限制，提供原生 PE launcher、PATH 自动探测与命令注入安全防护；全面建立覆盖路径归一化、参数防注入、并发锁对齐与环境探测的生产级防护体系，并在 GitHub Actions 真实 Windows Runner 上通过 7/7 jobs 及 21/21 tests（100% 通过、0 skipped、0 failed）。
>
> ⚠️ **升级警示（1.2.2-rc 存在 POSIX 侧回归，已在 1.2.2-rc2 修复）**
>
> 本版本**并非**"保持 Linux / macOS 完整兼容"，也**不是** 100% 向后兼容。
> 由于共享代码里的路径归一化未做平台分流，Linux / macOS 上出现以下行为变更：
>
> - `read_gitea_file`（MCP）与 `gts --read`（CLI）在读取**文件名含反斜杠**的文件时，
>   会静默返回另一个文件的内容（如 `a\b.md` 读到 `a/b.md`），**且不报错**；
> - `classify_kind()` 对这类文件判不出扩展名，`kind` 从 `doc` 落入 `code`，检索漏召回。
>
> 若你的镜像仓中存在含反斜杠的文件名，请勿停留在 1.2.2-rc，直接升级到 **1.2.2-rc2**。

### Added
- **Windows 原生平台架构支持**:
  - **原生 PE Launcher 与打包支持 (`pyproject.toml`, `gts_cli.py`)**：通过 setuptools 的 `[project.scripts]` 生成 Windows 原生 PE 启动器 `Scripts\gts.exe`，解决 Windows `CreateProcess` 无法直接运行 shebang 脚本的底层限制；数据文件采用 `share/dsh-gitea-search/{bin,lib}` 独立隔离路径，消除与 console_scripts 同名启动器的覆盖冲突。
  - **Windows 一键自动化配置脚本 (`scripts/setup-windows.ps1`)**：支持依赖安装、镜像目录准备、对已有镜像构建 FTS5 索引，以及 DSH `cordis.patch.yml` 自动注册；仓库获取仍需 Git Bash 或既有镜像流程。
  - **Windows CI 全矩阵工作流 (`.github/workflows/windows-ci.yml`)**：新增覆盖 W5（PE 结构与执行）、W6（PowerShell AST 语法）、W7（文件区间排他锁）、W8（命令行防注入与边界转义）、W9（CRLF 检索与换行）的 7 个专项测试任务，覆盖 Python 3.11/3.12 与 Node 20/22 组合矩阵。
  - **跨平台测试套件 (`test/windows-adapt.test.mjs`, `windows-lock.test.mjs`, `windows-quote.test.mjs`)**：提供 21 项跨平台与 Windows 行为回归断言，`npm test` 自动采用原生 `node --test` 执行。

### Changed (行为变更 —— 影响 POSIX 侧，请务必评估)
- **Git 路径反斜杠归一化 (`lib/server.mjs`, `bin/gts`)**：`readGiteaFile`、`gitDir` 以及 CLI `gts --read` 将路径中的反斜杠统一归一化为正斜杠 `/`（**不再区分平台**）。
  - Windows：消除 `fatal: path '...' does not exist in 'HEAD'`，属预期修复；
  - Linux / macOS：**行为回归**。反斜杠在 ext4 / APFS 上是合法文件名字符，
    `a\b.md` 是一个真实文件名，归一化后会被改写为 `a/b.md`，导致读到另一个文件的内容。
  - 详见 1.2.2-rc2 的修复条目。

### Fixed (跨平台与运行环境稳健性加固)
- **CLI 同步跨平台容错与前缀规范 (`bin/gts`)**：`gts --sync` 增加 `shutil.which('bash')` 动态探测与友好的跨平台回退提示；统一 `die()` 报错前缀为 `gts:`。
- **PATH 环境变量引号安全剥离 (`lib/server.mjs`)**：增强 `findSearchCli()` 对 Windows 系统 `PATH` 中包含双引号目录项的清洗处理，防止路径拼接残损。
- **Gitea Actions 队列卡滞防护 (`.github/workflows/windows-ci.yml`)**：为 Windows CI 工作流任务增设 `if: github.server_url == 'https://github.com'` 守卫，避免在缺少 Windows runner 的自建 Gitea Actions 环境中触发永久 queued 队列堆积。
- **PowerShell YAML 路径转义安全 (`scripts/setup-windows.ps1`)**：改用 `.Replace('\', '/')` 正斜杠进行 DSH 配置插值，彻底杜绝 Windows 路径反斜杠在 YAML 解析器中触发 `\U` / `\b` 等非法转义错误。
- **CRLF 换行符尾部截断残留 (`bin/gts`, `lib/indexer.py`)**：文本流读取升级为 `.rstrip('\r\n')`，索引摘要生成器彻底规整孤立 `\r`，消除 Windows 文本在终端与 Web UI 渲染时的光标跳行与显示混乱。
- **Windows 文件排他锁区间一致性 (`lib/indexer.py`)**：`IndexLock` 在 Windows `msvcrt.locking` 加锁前显式执行 `seek(0)`，与 `_release()` 保持严格对称，确保多进程并发构建索引时的严格互斥。
- **系统 `PATH` 环境变量自动探测 (`lib/server.mjs`)**：自动遍历系统 `process.env.PATH` 并智能匹配可执行后缀，支持全局 PATH、虚拟环境 (venv) 与 Scoop 开箱免配置识别 `gts.exe`。
- **用户级安装路径兼容 (`gts_cli.py`)**：在 `_script_candidates()` 候选路径中加入 `site.USER_BASE` 与 `sys.prefix`，全面支持 `pip install --user .` 免管理员提权安装。
- **PyPI 分类器规范化 (`pyproject.toml`)**：修正 Trove Classifier 为标准规范的 `"Operating System :: MacOS :: MacOS X"`。
- **文档体系手册化重构与断言数字对齐 (`README.md`, `MANUAL.md`, `WINDOWS-PORT.md`)**：响应精简化规范，将全部环境安装部署细节从 `README.md` 迁移至 `MANUAL.md §3` 与 `WINDOWS-PORT.md`；将合成测试断言数精确校准为实测一致的 31 项，并补充 21 项跨平台行为测试说明。

### Changed
- **Node.js 子进程平台分支 (`lib/server.mjs`)**：`.exe` / `.com` 直执行不经 shell；`.cmd` / `.bat` 经 `cmd.exe` 时显式构造 `cmd /d /s /c "<已引号化命令>"` 并逐参数加引号，封堵 `& | < > ^` 命令注入通道。
- **Python 跨平台底层兼容 (`lib/indexer.py`)**：`fcntl` 与 `resource` 改为条件导入，在 Windows 下优雅降级。
- **版本号升级**：升级至 `1.2.2-rc`。

---

## [1.2.1] - 2026-10-27

> **Release Scope / 版本说明**：本次发布为纯文档与使用规范升级（对现有代码无破坏、无新代码特性，但包含了文档相关的必要修订）。重点强化 LLM 上下文预算保护、防注意力稀释与模型失忆、MCP 命名空间防冲突及生产权限安全加固。

### Added
- **Dedicated Usage Guide (`docs/USAGE.md`)**:
  - Detailed parameter cheat sheets for all 4 foundational MCP tools (`search_gitea`, `search_gitea_docs`, `read_gitea_file`, `list_gitea_repos`).
  - Added 5 real-world workflow scenarios demonstrating two-step lookup, session incident retrieval, and `files_only: true` blast-radius detection.
  - Added Agent Context Guard Checklist for humans and prompts.
- **MCP Tool Naming Guide (`docs/TOOL-NAMING.md`)**:
  - Deep-dive into MCP protocol namespace specification ("within the server's namespace").
  - Analyzed 4 typical multi-server collision failure modes: unknown tool, registration override, silent routing errors, and schema mismatches.
  - Added standard System Prompt / Skill declaration templates for Agent instructions.
- **Production Credential Hardening**:
  - Added read-only least-privilege token / deploy key guidelines (`repo:read`) for enterprise Gitea integration in `MANUAL.md`.

### Changed
- **User-Centric README Overhaul (`README.md`)**:
  - Refocused the project pitch on **Token & Context Conservation** and cognitive attention protection (mitigating the critical pain point where massive context bloat from 80k tokens causes attention dilution and model amnesia; slashing usage to 1.5k - 3k tokens per task via two-step targeted retrieval).
  - Promoted the "Zero-Gitea 30-Second Quickstart" to primary position.
  - Upgraded common integration gotchas into professional callouts ("💡 核心接入避坑指南") highlighting `transport: stdio` requirement and host namespace prefixes.
  - Cleaned and standardized public naming conventions (`gitea-search` / `mcp__gitea-search__*`).
- **Comprehensive Operations Manual (`MANUAL.md`)**:
  - Standardized structure covering dual deployment modes (Zero-Gitea vs. Enterprise), Cron synchronization, 4-layer context guards, and FTS5 engine internals.
- **Version Bump**: Bumped package version to `1.2.1`.

---

## [1.2.0] - 2026-10-26

### Added
- **Zero-Gitea Local Demo**: Added `scripts/quickstart-local.sh`, which creates a synthetic `demo-project.git` in a dedicated output directory and builds a local index without an external Gitea service. It does not import existing local repositories.
- **macOS & BSD Native Compatibility ([PR #2](https://github.com/offzen/dsh-gitea-search/pull/2)):**
  - Added `scripts/setup-macos.sh` supporting macOS default Bash 3.2 and Homebrew dependency installation.
  - Implemented non-blocking subshell timeout mechanism for platforms without GNU `timeout`.
  - Added compatibility wrappers for BSD `stat` and `awk`.
- **Automatic `config.json` Resolution**: `lib/server.mjs` now automatically resolves and loads `config.json` hierarchically from current or parent directories, removing the need for verbose environment variable exports.
- **Node.js `< 22.15` CLI Fallback**: Added seamless fallback to system `sqlite3` and `zstd` CLI when native `node:sqlite` or `zlib.zstdCompressSync` are unavailable in Node.js `20.11 ~ 22.14`.
- **Extended E2E Test Suite**: Expanded `scripts/run-e2e-test.sh` to 31 assertion calls across 5 phases, including assertions for `config.json` resolution and the Zero-Gitea demo.
- **Multi-Environment CI Matrix**: Expanded the historical workflows to validate Node 20 / 22 and Python 3.11/3.12 combinations.
- **Open Source Governance**: Added `CONTRIBUTING.md` documenting contribution workflow, testing requirements, and upstream synchronization disciplines.

### Fixed
- Fixed process hang / deadlock caused by pipe buffering in fallback `timeout()` on macOS and BSD systems.
- Fixed unhandled exception when launching MCP server with empty or unconfigured mirror directories; now issues actionable warnings.
- Unified environment variable precedence: `GITEA_*` standard variables take precedence with full backward compatibility for legacy `GITQ_*` variables.
- Fixed path resolution in `sync.sh` where indexer script path check failed under certain directory layouts.

### Changed
- Refactored `README.md` and `MANUAL.md` to highlight local quickstart, macOS guides, `config.json` schema, and standardized `gitea_search` naming conventions.
- Enforced `engines.node >= 20.11.0` in `package.json`.

---

## [1.1.0] - 2026-10-23

### Added
- **SQLite FTS5 + Jieba Full-Text Search Engine**: Millisecond document and session full-text search with BM25 ranking and content kind segmentation (`doc`, `session`, `config`, `script`).
- **Smart `--and` Intersection Fallback**: Bare mirror `git grep` automatically falls back to same-line token intersection matching when multi-word literal queries yield zero hits.
- **4-Layer Context Guards**:
  - Max results clamp (default 5, hard limit 200).
  - Single-line clamp (2,000 bytes) with UTF-8 byte boundary preservation.
  - Search buffer budget clamp (128 KB total output).
  - Paged file reading window (`read_gitea_file` default 400 lines / 60 KB).
- **BlobReader Optimization**: Batch reading via persistent `git cat-file --batch` processes, eliminating `git show` subshell overhead.
- **DSH Session Health Diagnostic**: Added `scripts/dsh-session-health.mjs` supporting v1~v4 session archive inspection and online WAL truncation (`PRAGMA wal_checkpoint(TRUNCATE)`).
- **GitHub Actions CI Automation**: Initial 28-assertion testbed workflow on Ubuntu runners.

---

## [0.1.1] - 2026-10-15

### Added
- Initial standalone Node.js MCP server prototype with basic `git grep` bridging.
- Basic stdio MCP communication.
