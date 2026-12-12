#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const gate = fs.readFileSync(new URL('../scripts/ci/linux-gate.sh', import.meta.url), 'utf8');
const workflow = fs.readFileSync(new URL('../.gitea/workflows/ci.yml', import.meta.url), 'utf8');
const githubCi = fs.readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const windowsCi = fs.readFileSync(new URL('../.github/workflows/windows-ci.yml', import.meta.url), 'utf8');
const counts = fs.readFileSync(new URL('../scripts/collect-test-counts.py', import.meta.url), 'utf8');
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const releaseCi = fs.readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

test('gate2 workflow runs isolated Linux gate with full Python/Node test dependencies', () => {
  assert.match(workflow, /name: gate2 Linux CI/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /scripts\/ci\/linux-gate\.sh/);
  assert.match(workflow, /--upgrade build jieba PyYAML/);
  assert.doesNotMatch(workflow, /windows-latest|self-hosted|vtwsl/i);
});

test('Linux gate strips ambient config aliases and enforces four-cell packaging + hygiene', () => {
  for (const name of [
    'GITEA_MIRROR_ROOT', 'GITEA_MIRROR_PATH', 'GITQ_MIRROR_ROOT',
    'GITEA_OWNERS', 'GITEA_OWNER', 'GITQ_OWNER', 'GITEA_SEARCH_CONFIG',
  ]) {
    assert.match(gate, new RegExp(name));
  }
  assert.match(gate, /check-static-invariants\.py/);
  assert.match(gate, /collect-test-counts\.py/);
  assert.match(gate, /respawn-mcp\.sh --selftest/);
  assert.match(gate, /test-python-package\.py/);
  assert.match(gate, /test-npm-package\.mjs/);
  assert.match(gate, /check-public-hygiene\.py/);
});

test('C6: Linux gate runs the query contract against the fixed full-OID baseline without skipping', () => {
  const oid = 'c2a611c1ad350281e2d74f28fad26c552392d88b';
  assert.match(gate, new RegExp(`QUERY_CONTRACT_BASELINE_OID="${oid}"`));
  assert.match(gate, /cat-file -e "\$\{QUERY_CONTRACT_BASELINE_OID\}\^\{commit\}"[\s\S]*?exit 69/);
  assert.match(gate, /checkout -q --detach "\$QUERY_CONTRACT_BASELINE_OID"/);
  assert.match(gate, /node scripts\/ci\/compare-query-contract\.mjs "\$QC_BASELINE" \\\n\s+--expect-baseline-oid "\$QUERY_CONTRACT_BASELINE_OID" \\\n\s+--expect-baseline-version 2\.0\.7 --docs-description baseline\n/);
  const block = gate.slice(gate.indexOf('cat-file -e "${QUERY_CONTRACT_BASELINE_OID}'), gate.indexOf('--docs-description baseline'));
  assert.doesNotMatch(block, /\|\| true|SKIP|command -v/, 'baseline/contract step must not be skippable');
  const cmp = fs.readFileSync(new URL('../scripts/ci/compare-query-contract.mjs', import.meta.url), 'utf8');
  assert.match(cmp, /QUERY_CONTRACT_BASELINE_OID_MISMATCH/);
  assert.match(cmp, /\^\[0-9a-f\]\{40\}\$/);
});

test('GitHub workflows run Linux, macOS, and Windows gates via reusable workflow_call and attest releases', () => {
  assert.doesNotMatch(githubCi, /hosted-linux-receipt|hosted-macos-receipt|write-gate-receipt/);
  assert.doesNotMatch(windowsCi, /hosted-windows-receipt|write-gate-receipt/);
  assert.match(githubCi, /workflow_call:/);
  assert.match(githubCi, /collect-test-counts\.py/);
  assert.match(githubCi, /test-npm-package\.mjs/);
  assert.match(githubCi, /check-public-hygiene\.py/);
  assert.match(githubCi, /test-macos:/);
  assert.match(windowsCi, /workflow_call:/);
  for (const job of ['windows-pe:', 'windows-ps:', 'windows-tests:', 'windows-git-bash:']) {
    assert.match(windowsCi, new RegExp(job));
  }
  assert.match(windowsCi, /W9.*CRLF/);
  assert.match(releaseCi, /uses:\s*\.\/\.github\/workflows\/ci\.yml/);
  assert.match(releaseCi, /uses:\s*\.\/\.github\/workflows\/windows-ci\.yml/);
  assert.match(releaseCi, /actions\/attest-build-provenance@v2/);
});

test('private GitHub repositories default to macOS-only CI while public repositories run all platforms', () => {
  const guardPattern = /github\.event\.repository\.private == false \|\| inputs\.run_all_platforms == true/g;
  assert.equal((githubCi.match(guardPattern) || []).length, 3, 'ci.yml must guard test, git-minimum, and package jobs on private repos');
  assert.equal((windowsCi.match(guardPattern) || []).length, 4, 'windows-ci.yml must guard all 4 Windows jobs on private repos');
  const macosBlock = githubCi.slice(githubCi.indexOf('  test-macos:'));
  assert.doesNotMatch(macosBlock, /repository\.private == false/, 'test-macos must remain enabled in private repositories');
  assert.match(releaseCi, /windows-ci:[\s\S]*?github\.event\.repository\.private == false/);
  assert.match(releaseCi, /github\.event\.repository\.private == true && needs\.windows-ci\.result == 'skipped'/);
});

test('R1: Linux gate applies its Node floor through the host-neutral --linux-gate flag', () => {
  // v2.0.9 D3: the call may continue onto following lines (`\`) with the TAP/log output flags.
  const joined = gate.replace(/[ \t]*\\\n[ \t]*/g, ' ');
  assert.match(joined, /^python3 scripts\/collect-test-counts\.py --linux-gate(?: --(?:node-tap-out|python-log-out) "\$SCRATCH\/[^"\n]+")*$/m);
  assert.match(counts, /^LINUX_GATE_MIN_NODE_PASS = \d+$/m);
  assert.match(counts, /add_argument\("--linux-gate", action="store_true"/);
  assert.match(counts, /node_floor = LINUX_GATE_MIN_NODE_PASS if args\.linux_gate else MIN_NODE_PASS/);
  const defined = new Set([...counts.matchAll(/add_argument\("(--[a-z0-9-]+)"/g)].map((m) => m[1]));
  for (const m of joined.matchAll(/collect-test-counts\.py((?: --[a-z0-9-]+(?: "[^"\n]*")?)*)/g)) {
    for (const flag of [...m[1].matchAll(/--[a-z0-9-]+/g)].map((f) => f[0])) {
      assert.ok(defined.has(flag), `gate passes ${flag}, which collect-test-counts.py does not define`);
    }
  }
});

test('R6: Linux gate exports GS_P1_BASELINE_ENTRY from the baseline checkout before the suite and fails on a skipped P1-D-baseline', () => {
  const suite = gate.indexOf('python3 scripts/collect-test-counts.py --linux-gate');
  const checkout = gate.indexOf('checkout -q --detach "$QUERY_CONTRACT_BASELINE_OID"');
  const assign = gate.indexOf('GS_P1_BASELINE_ENTRY="$QC_BASELINE/lib/server.mjs"');
  const exported = gate.search(/^export GS_P1_BASELINE_ENTRY$/m);
  assert.ok(suite > 0 && checkout > 0 && assign > 0 && exported > 0, 'baseline checkout, entry, export and suite must all be present');
  assert.ok(checkout < assign && assign < exported && exported < suite, 'baseline must be materialized and exported before the suite runs');
  assert.match(gate, /if \[ ! -f "\$GS_P1_BASELINE_ENTRY" \]; then\n[^\n]*\n\s+exit 69\n/);
  assert.doesNotMatch(gate, /unset[^\n]*GS_P1_BASELINE_ENTRY|GS_P1_EXPECT/, 'gate must not unset the entry or switch to baseline mode');
  const check = gate.slice(suite, gate.indexOf('echo "P1-D-baseline PASS"'));
  assert.match(check, /--test-name-pattern="\^P1-D-baseline "[\s\S]*test\/eof-shutdown\.test\.mjs >"\$p1d_out" 2>&1 \|\| p1d_rc=\$\?/);
  assert.match(check, /if \[ "\$p1d_rc" -ne 0 \]; then\n[^\n]*\n\s+exit 1\n/);
  assert.ok(check.includes(`if ! grep -Eq '^[[:space:]]*ok [0-9]+ - P1-D-baseline [^#]*$' "$p1d_out"; then`),
    'only a plain ok line (no # SKIP / # TODO directive) may pass');
  assert.doesNotMatch(check, /\|\| true/);
  const eof = fs.readFileSync(new URL('./eof-shutdown.test.mjs', import.meta.url), 'utf8');
  assert.match(eof, /process\.env\.GS_P1_BASELINE_ENTRY/);
  assert.match(eof, /test\('P1-D-baseline /);
});

test('R5: Linux gate runs the Windows TAP fault controls before the suite', () => {
  const selftest = gate.indexOf('python3 scripts/collect-test-counts.py --selftest-windows-tap');
  assert.ok(selftest > 0 && selftest < gate.indexOf('collect-test-counts.py --linux-gate'));
});

test('R5: --windows-node-tap rejects truncated, concatenated and trailing-garbage TAP (synthetic fault controls)',
  { skip: process.platform === 'win32' ? 'python3 entry point is POSIX-only; the Linux gate runs this selftest' : false }, () => {
    const r = spawnSync('python3', ['scripts/collect-test-counts.py', '--selftest-windows-tap'],
      { cwd: repoRoot, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.error, undefined, `python3 failed to start: ${r.error}`);
    assert.equal(r.status, 0, `selftest failed:\n${r.stdout}${r.stderr}`);
    const verdicts = [...r.stdout.matchAll(/^WINDOWS_TAP_CONTROL (\S+) expected_rc=(\d) rc=(\d) (MATCH|MISMATCH)$/gm)];
    const names = verdicts.map((m) => m[1]);
    for (const name of ['complete-run', 'truncated-no-duration', 'truncated-mid-footer', 'truncated-no-plan', 'plan-mismatch',
      'concat-failing-then-passing', 'concat-truncated-then-passing', 'trailing-output-after-footer', 'footer-out-of-order',
      'complete-run-npm-banner', 'missing-tap-header', 'malformed-tap-header', 'empty-tap-header-version', 'header-after-test-points']) {
      assert.ok(names.includes(name), `fault control ${name} missing`);
    }
    for (const m of verdicts) {
      assert.equal(m[4], 'MATCH', `control ${m[1]}: expected rc=${m[2]}, got rc=${m[3]}`);
      assert.equal(m[2], m[1].startsWith('complete-run') ? '0' : '1', `control ${m[1]} has the wrong expectation`);
    }
    assert.match(r.stdout, new RegExp(`^WINDOWS_TAP_SELFTEST controls=${verdicts.length} mismatches=0$`, 'm'));
  });

const hygieneScript = fs.readFileSync(new URL('../scripts/check-public-hygiene.py', import.meta.url), 'utf8');
const runHygiene = (args, env) => spawnSync('python3', ['scripts/check-public-hygiene.py', ...args],
  { cwd: repoRoot, encoding: 'utf8', timeout: 60000, env });
const envWithout = (name) => Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== name));
const posixOnly = { skip: process.platform === 'win32' ? 'python3 entry point is POSIX-only; the Linux gate covers this' : false };

test('item 7: hygiene --require-env-rules fails closed without private patterns and keeps the selftest in the gate', posixOnly, () => {
  assert.match(gate, /^python3 scripts\/check-public-hygiene\.py --selftest-rules$/m);
  for (const value of [undefined, '', '   ']) {
    const env = envWithout('GITEA_HYGIENE_FORBIDDEN_REGEX');
    if (value !== undefined) env.GITEA_HYGIENE_FORBIDDEN_REGEX = value;
    const r = runHygiene(['--require-env-rules', '--worktree-only', '--allow-dirty'], env);
    assert.equal(r.error, undefined, String(r.error));
    assert.equal(r.status, 2, `env=${JSON.stringify(value)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /^HYGIENE_FAILED: --require-env-rules set but GITEA_HYGIENE_FORBIDDEN_REGEX is unset or empty$/m);
  }
  const bad = runHygiene(['--require-env-rules', '--worktree-only', '--allow-dirty'],
    { ...envWithout('GITEA_HYGIENE_FORBIDDEN_REGEX'), GITEA_HYGIENE_FORBIDDEN_REGEX: '(' });
  assert.equal(bad.status, 2, 'an uncompilable private pattern must fail closed');
  assert.doesNotMatch(bad.stderr, /Traceback/);
});

test('item 7: the private env rule also scans the hygiene script itself; built-in sk- rule ignores placeholders', posixOnly, () => {
  // A never-elsewhere token that only exists inside the script: the env rule must report the script itself.
  const r = runHygiene(['--require-env-rules', '--worktree-only', '--allow-dirty'],
    { ...envWithout('GITEA_HYGIENE_FORBIDDEN_REGEX'), GITEA_HYGIENE_FORBIDDEN_REGEX: 'ENV_RULE_LABEL = ' });
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^ {2}- scripts\/check-public-hygiene\.py:\d+: matched env-custom-forbidden$/m);
  const st = runHygiene(['--selftest-rules'], process.env);
  assert.equal(st.status, 0, `${st.stdout}${st.stderr}`);
  for (const [name, expected] of [['sk-random', 'sk-api-key'], ['sk-scoped-random', 'sk-api-key'], ['sk-short', '-'],
    ['sk-placeholder-fake', '-'], ['sk-placeholder-alpha', '-'], ['sk-placeholder-digits', '-'], ['sk-inside-word', '-']]) {
    assert.match(st.stdout, new RegExp(`^HYGIENE_RULE_CONTROL ${name} expected=${expected} hits=${expected} MATCH$`, 'm'));
  }
  assert.match(st.stdout, /^HYGIENE_RULE_SELFTEST controls=7 mismatches=0$/m);
  assert.match(hygieneScript, /"--worktree-only"/);
  assert.match(hygieneScript, /"--rev-range"/);
  assert.match(hygieneScript, /git\("log", "-1", "--format=%an <%ae>%n%cn <%ce>%n%B", rev\)/, '--rev-range must keep scanning commit messages');
});

// v2.0.9 impl-r1 P1 #1: in pwsh a later successful native command resets $LASTEXITCODE, so a
// GATE_OK step must check it right after every native command, not only once before the marker.
function uncheckedNativeCommands(runText) {
  const lines = runText.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return lines.filter((l, i) => /^(python|npm|node)\s/.test(l) && !/\$LASTEXITCODE -ne 0/.test(lines[i + 1] || ''));
}

function windowsStepRun(name) {
  const start = windowsCi.indexOf(`- name: ${name}`);
  assert.ok(start >= 0, `windows-ci.yml step not found: ${name}`);
  const end = windowsCi.indexOf('\n      - name:', start + 1);
  return windowsCi.slice(start, end < 0 ? undefined : end);
}

test('impl-r1 P1: win-package and win-pip-install check $LASTEXITCODE after every native command', () => {
  const masked = 'python -m build\npython scripts/test-python-package.py dist\nnpm ci\n'
    + 'if ((Test-Path -LiteralPath variable:\\LASTEXITCODE) -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n';
  assert.deepEqual(uncheckedNativeCommands(masked), ['python -m build', 'python scripts/test-python-package.py dist'],
    'reverse sample: a failure masked by a later success must be detected');
  for (const name of ['Build and validate wheel, sdist, and npm pack from a neutral directory', 'pip install .']) {
    assert.deepEqual(uncheckedNativeCommands(windowsStepRun(name)), [], `${name}: unchecked native command`);
  }
});
