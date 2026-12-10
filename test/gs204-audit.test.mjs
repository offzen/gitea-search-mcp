#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * test/gs204-audit.test.mjs
 * Comprehensive regression & real-stdio verification suite for the GS204 v2.0.4 static audit:
 *   - #1: GITEA_SESSION_PATHS change + simultaneous Git file deletion + retry + read-failure rollback
 *   - #2: Shared-index multi-owner per-repo policy_fp isolation (A->B, B->A, revert to default)
 *   - #3: Targeted sync_mirror({ repo }) / sync.sh -r / import-local.sh exact --only-repos scoping
 *   - #4: Full-context secret redaction BEFORE snippet slicing/highlighting & oversized single-line read_file truncation
 *   - #5: NUL-framed git grep -n -z for paths containing LF/Tab/colon/Unicode + reversible single-line display
 *   - #6: FTS bounded OR fallback exact token/prefix counting (rejects substring noise) & FTS_QUERY_ERROR propagation
 *   - #7: Read-only mirror root & missing state/ directory safety across FTS/metadata/doctor read paths
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { redactSecrets } from '../lib/security.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const PY = IS_WIN ? 'python' : 'python3';
const INDEXER = path.join(ROOT, 'lib', 'indexer.py');
const GTS = path.join(ROOT, 'bin', 'gts');

// Construct synthetic tokens dynamically so public-tree hygiene scanners stay green.
const FAKE_SK = ['sk', 'proj', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5k4'].join('-');
const FAKE_QUOTED_SECRET = ['SuperSecret', 'QuotedValue', '987654'].join('_');
const FAKE_SLICED_SECRET = ['OversizedLine', 'SecretValue', '1122334455'].join('_');
const FAKE_WINDOW_SECRET = ['WindowBoundary', 'SecretValue', '654321'].join('_');

function makeEnv(home, dir, overrides = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    PYTHONDONTWRITEBYTECODE: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: IS_WIN ? 'NUL' : '/dev/null',
    GIT_AUTHOR_NAME: 'GS204 Audit',
    GIT_AUTHOR_EMAIL: 'gs204@example.invalid',
    GIT_COMMITTER_NAME: 'GS204 Audit',
    GIT_COMMITTER_EMAIL: 'gs204@example.invalid',
  };
  for (const k of Object.keys(env)) {
    if (/^(GITEA_|GITQ_|GTS_)/.test(k)) delete env[k];
  }
  if (IS_WIN) {
    const wrapper = path.join(dir, 'gts-gs204.cmd');
    if (!fs.existsSync(wrapper)) {
      fs.writeFileSync(wrapper, `@echo off\r\npython "${GTS}" %*\r\n`);
    }
    env.GITEA_SEARCH_CLI = wrapper;
  } else {
    env.GITEA_SEARCH_CLI = GTS;
  }
  return { ...env, ...overrides };
}

function runGit(args, env, cwd) {
  const r = spawnSync('git', args, { env, cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function initRepoMain(repoDir, env) {
  runGit(['init', '-q', repoDir], env);
  runGit(['-C', repoDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
}

async function withStdioMcp(env, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server')],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'gs204-stdio-client', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

test('GS204 #1/#2: session-rule deletion reconciliation, failure rollback, and multi-owner per-repo policy_fp isolation', { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-12-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  const srcA = path.join(dir, 'src-a');
  const srcB = path.join(dir, 'src-b');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'org-a'), { recursive: true });
  fs.mkdirSync(path.join(mirror, 'org-b'), { recursive: true });
  fs.mkdirSync(srcA, { recursive: true });
  fs.mkdirSync(srcB, { recursive: true });

  const baseEnv = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  // Seed org-a/alpha and org-b/beta
  initRepoMain(srcA, baseEnv);
  fs.mkdirSync(path.join(srcA, '复盘'), { recursive: true });
  fs.writeFileSync(path.join(srcA, 'obsolete.md'), '# Obsolete\nDeletedDuringRuleChangeMarkerAlpha\n');
  fs.writeFileSync(path.join(srcA, '复盘', 'retro.md'), '# Retro A\nSessionRuleAlphaMarker\n');
  fs.writeFileSync(path.join(srcA, 'alpha_mod.py'), 'def alpha():\n    """AlphaPythonPolicyMarker"""\n    return 1\n');
  runGit(['-C', srcA, 'add', '.'], baseEnv);
  runGit(['-C', srcA, 'commit', '-qm', 'seed alpha'], baseEnv);
  const bareA = path.join(mirror, 'org-a', 'alpha.git');
  runGit(['clone', '-q', '--mirror', srcA, bareA], baseEnv);

  initRepoMain(srcB, baseEnv);
  fs.mkdirSync(path.join(srcB, '复盘'), { recursive: true });
  fs.writeFileSync(path.join(srcB, '复盘', 'retro-b.md'), '# Retro B\nSessionRuleBetaMarker\n');
  fs.writeFileSync(path.join(srcB, 'beta_mod.py'), 'def beta():\n    """BetaPythonPolicyMarker"""\n    return 2\n');
  runGit(['-C', srcB, 'add', '.'], baseEnv);
  runGit(['-C', srcB, 'commit', '-qm', 'seed beta'], baseEnv);
  const bareB = path.join(mirror, 'org-b', 'beta.git');
  runGit(['clone', '-q', '--mirror', srcB, bareB], baseEnv);

  // Initial default index across both owners
  const b0 = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a,org-b', '--build'], { env: baseEnv, encoding: 'utf8' });
  assert.equal(b0.status, 0, b0.stderr);

  // Verify obsolete.md is searchable initially
  const preObs = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '-q', 'DeletedDuringRuleChangeMarkerAlpha', '--json'], {
    env: baseEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(preObs.total, 1);

  // Delete obsolete.md in srcA and push to bareA
  fs.unlinkSync(path.join(srcA, 'obsolete.md'));
  runGit(['-C', srcA, 'add', '-A'], baseEnv);
  runGit(['-C', srcA, 'commit', '-qm', 'remove obsolete'], baseEnv);
  runGit(['--git-dir', bareA, 'remote', 'update', '--prune'], baseEnv);

  // Inject temporary read failure on bareA while changing GITEA_SESSION_PATHS + GITEA_INDEX_EXTS:
  // Point refs/heads/main to a bogus OID temporarily, verify rollback keeps 4-table 1:1 alignment!
  const realHeadA = runGit(['--git-dir', bareA, 'rev-parse', 'refs/heads/main'], baseEnv);
  fs.writeFileSync(path.join(bareA, 'refs', 'heads', 'main'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');

  const policyEnv = { ...baseEnv, GITEA_SESSION_PATHS: '复盘', GITEA_INDEX_EXTS: '+.py' };
  const failBuild = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '--build'], {
    env: policyEnv, encoding: 'utf8',
  });
  assert.notEqual(failBuild.status, 0, 'corrupt ref must fail isolatedly');
  const docAfterFail = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a,org-b', '--doctor', '--json'], {
    env: policyEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(docAfterFail.fts_index.aligned_1to1, true, 'failed repo must NOT wipe file_blobs or break 1:1 alignment');

  // Restore real HEAD on bareA and rebuild ONLY org-a twice (verifying deletion + unchanged-HEAD retry)
  fs.writeFileSync(path.join(bareA, 'refs', 'heads', 'main'), `${realHeadA}\n`);
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const okA = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '--build'], {
      env: policyEnv, encoding: 'utf8',
    });
    assert.equal(okA.status, 0, `attempt ${attempt}: ${okA.stderr}`);
  }

  const postObs = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '-q', 'DeletedDuringRuleChangeMarkerAlpha', '--json'], {
    env: policyEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(postObs.total, 0, 'GS204 #1: deleted document must be removed even when GITEA_SESSION_PATHS changes simultaneously');

  const alphaPy = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '-q', 'AlphaPythonPolicyMarker', '--kind', 'code', '--json'], {
    env: policyEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(alphaPy.total, 1, 'org-a .py indexed');

  const alphaSess = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '-q', 'SessionRuleAlphaMarker', '--kind', 'session', '--json'], {
    env: policyEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(alphaSess.total, 1, 'org-a session path reclassified');

  // GS204 #2: Now build ONLY org-b under the SAME policyEnv WITHOUT changing org-b HEAD and WITHOUT --full!
  const okB = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-b', '--build'], {
    env: policyEnv, encoding: 'utf8',
  });
  assert.equal(okB.status, 0, okB.stderr);

  await withStdioMcp({ ...policyEnv, GITEA_OWNERS: 'org-a,org-b' }, async (client) => {
    const betaPyMcp = await client.callTool({
      name: 'search_docs',
      arguments: { query: 'BetaPythonPolicyMarker', repo: 'org-b/beta', kind: 'code' },
    });
    assert.equal(betaPyMcp.isError, undefined);
    assert.match(betaPyMcp.content[0].text, /beta_mod\.py/, 'GS204 #2: org-b must NOT be skipped after org-a stamped its policy_fp');

    const betaSessMcp = await client.callTool({
      name: 'search_docs',
      arguments: { query: 'SessionRuleBetaMarker', repo: 'org-b/beta', kind: 'session' },
    });
    assert.match(betaSessMcp.content[0].text, /retro-b\.md/, 'GS204 #2: org-b session path must reclassify independently');
  });

  // Revert policy back to defaults in reverse order (org-b then org-a) and confirm .py is pruned & 1:1 aligned
  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-b', '--build'], { env: baseEnv, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a', '--build'], { env: baseEnv, encoding: 'utf8' }).status, 0);

  const betaPyReverted = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-b', '-q', 'BetaPythonPolicyMarker', '--json'], {
    env: baseEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(betaPyReverted.total, 0, 'reverting GITEA_INDEX_EXTS to default must remove .py from FTS');

  const finalDoc = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'org-a,org-b', '--doctor', '--json'], {
    env: baseEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(finalDoc.fts_index.aligned_1to1, true);
});

test('GS204 #3: targeted sync_mirror({ repo }) scopes indexing strictly to exact owner/repo and isolates sibling errors', { skip: IS_WIN, timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });

  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'org-one,org-two',
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  const makeRepo = (name, docText) => {
    const src = path.join(dir, name);
    fs.mkdirSync(src, { recursive: true });
    initRepoMain(src, env);
    fs.writeFileSync(path.join(src, 'README.md'), `# ${name}\n${docText}\n`);
    runGit(['-C', src, 'add', '.'], env);
    runGit(['-C', src, 'commit', '-qm', 'init'], env);
    return src;
  };

  const srcOneApp = makeRepo('one-app', 'InitialOneApp');
  const srcTwoApp = makeRepo('two-app', 'InitialTwoApp');
  const srcTwoExtra = makeRepo('two-app-extra', 'InitialTwoAppExtra');

  // Import via import-local.sh
  assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirror, '--owner', 'org-one', srcOneApp], { env, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirror, '--owner', 'org-two', srcTwoApp], { env, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirror, '--owner', 'org-two', srcTwoExtra], { env, encoding: 'utf8' }).status, 0);

  // Advance local bare mirrors of org-one/one-app and org-two/two-app-extra WITHOUT indexing them,
  // AND create a corrupt mirror org-one/corrupt.git that would raise IndexReadError if scanned!
  fs.writeFileSync(path.join(srcOneApp, 'README.md'), '# one-app\nInitialOneApp\nUnindexedSiblingOwnerMarker\n');
  runGit(['-C', srcOneApp, 'commit', '-qam', 'unindexed one-app'], env);
  runGit(['--git-dir', path.join(mirror, 'org-one', 'one-app.git'), 'remote', 'update', '--prune'], env);

  fs.writeFileSync(path.join(srcTwoExtra, 'README.md'), '# two-app-extra\nInitialTwoAppExtra\nUnindexedSubstringRepoMarker\n');
  runGit(['-C', srcTwoExtra, 'commit', '-qam', 'unindexed two-app-extra'], env);
  runGit(['--git-dir', path.join(mirror, 'org-two', 'two-app-extra.git'), 'remote', 'update', '--prune'], env);

  const corruptBare = path.join(mirror, 'org-one', 'corrupt.git');
  runGit(['init', '-q', '--bare', corruptBare], env);
  fs.mkdirSync(path.join(corruptBare, 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(corruptBare, 'refs', 'heads', 'main'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n');

  // Push new commit to srcTwoApp and invoke targeted sync_mirror({ repo: "org-two/two-app" }) over real stdio!
  fs.writeFileSync(path.join(srcTwoApp, 'README.md'), '# two-app\nInitialTwoApp\nTargetedTwoAppFreshMarker\n');
  runGit(['-C', srcTwoApp, 'commit', '-qam', 'fresh two-app'], env);

  await withStdioMcp(env, async (client) => {
    const syncRes = await client.callTool({ name: 'sync_mirror', arguments: { repo: 'org-two/two-app' } });
    assert.equal(syncRes.isError, undefined, `targeted sync_mirror must not fail due to unrelated broken repo: ${syncRes.content[0].text}`);
    assert.match(syncRes.content[0].text, /enum_source=only/);

    const hitTarget = await client.callTool({ name: 'search_docs', arguments: { query: 'TargetedTwoAppFreshMarker' } });
    assert.match(hitTarget.content[0].text, /org-two\/two-app@main/);

    const hitOtherOwner = await client.callTool({ name: 'search_docs', arguments: { query: 'UnindexedSiblingOwnerMarker' } });
    assert.match(hitOtherOwner.content[0].text, /无命中/, 'unrelated owner repo must NOT be indexed during targeted sync');

    const hitSubstring = await client.callTool({ name: 'search_docs', arguments: { query: 'UnindexedSubstringRepoMarker' } });
    assert.match(hitSubstring.content[0].text, /无命中/, 'substring-named repo two-app-extra must NOT be indexed when syncing two-app');
  });
});

test('GS204 #4: full-source secret redaction precedes snippet windowing/highlighting and oversized single-line truncation', { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  // Tight GITEA_MAX_READ_BYTES=140 so a single ~260B line slices right inside the quoted secret if unredacted!
  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
    GITEA_MAX_READ_BYTES: '140',
  });

  initRepoMain(work, env);
  const pad70 = 'x'.repeat(70);
  fs.writeFileSync(
    path.join(work, 'handbook.md'),
    [
      '# Deployment Secret Check',
      `MYSQL_ROOT_PASSWORD="${FAKE_QUOTED_SECRET}"`,
      `OPENAI_API_KEY=${FAKE_SK}`,
      `AnchorLeadWord ${pad70} "client_secret": "${FAKE_WINDOW_SECRET}" trailing_note`,
      '',
    ].join('\n'),
  );
  // Single line where `"client_secret": "<FAKE_SLICED_SECRET>"` crosses byte 140
  const prefixPad = 'a'.repeat(108);
  fs.writeFileSync(
    path.join(work, 'singleline.txt'),
    `${prefixPad} "client_secret": "${FAKE_SLICED_SECRET}" tail_marker\n`,
  );
  runGit(['-C', work, 'add', '.'], env);
  runGit(['-C', work, 'commit', '-qm', 'seed redaction order fixtures'], env);
  runGit(['clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'sec-order.git')], env);

  const b = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], { env, encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);

  await withStdioMcp(env, async (client) => {
    // 1) Querying "PASSWORD" highlights MYSQL_ROOT_【PASSWORD】; secret value must already be redacted!
    const rPass = await client.callTool({ name: 'search_docs', arguments: { query: 'PASSWORD' } });
    const txtPass = rPass.content[0].text;
    assert.equal(txtPass.includes(FAKE_QUOTED_SECRET), false, `highlighted key leaked quoted secret: ${txtPass}`);
    assert.equal(txtPass.includes('SuperSecret'), false);
    assert.match(txtPass, /\[SECRET_REDACTED:kv_secret\]/);
    assert.match(txtPass, /已自动脱敏/);

    // 2) Window slicing ending mid-secret when querying AnchorLeadWord must never expose partial secret characters
    const rWin = await client.callTool({ name: 'search_docs', arguments: { query: 'AnchorLeadWord' } });
    const txtWin = rWin.content[0].text;
    assert.equal(txtWin.includes('WindowBoundary'), false, `snippet window slice leaked partial secret: ${txtWin}`);
    assert.equal(txtWin.includes(FAKE_WINDOW_SECRET), false);

    // 3) Oversized single line in read_file truncated at 140B must redact full line BEFORE UTF-8 byte slicing!
    const rOver = await client.callTool({
      name: 'read_file',
      arguments: { repo: 'acme/sec-order', path: 'singleline.txt', offset: 0, limit: 1 },
    });
    const txtOver = rOver.content[0].text;
    assert.equal(txtOver.includes('OversizedLine'), false, `oversized single-line truncation leaked partial secret: ${txtOver}`);
    assert.equal(txtOver.includes(FAKE_SLICED_SECRET), false);
    assert.match(txtOver, /仅显示 partial 前缀/);
    assert.match(txtOver, /已自动脱敏/);
  });
});

test('GS204 #5: content search frames git grep -n -z by NUL so paths with LF/Tab/colon/Unicode round-trip cleanly', { skip: IS_WIN, timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  const bare = path.join(mirror, 'acme', 'weird-paths.git');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
  });

  // Construct bare Git commit directly via hash-object + mktree + commit-tree (cleanly embeds LF & Tab in tree names)
  runGit(['init', '-q', '--bare', bare], env);
  const mkBlob = (content) => {
    const r = spawnSync('git', ['--git-dir', bare, 'hash-object', '-w', '--stdin'], {
      env, input: content, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const bPlain = mkBlob('line1\nGrepFrameNeedle plain\n');
  const bColon = mkBlob('GrepFrameNeedle colon unicode\n');
  const bTab = mkBlob('first\nsecond\nGrepFrameNeedle tab\n');
  const bNewline = mkBlob('header\nGrepFrameNeedle newline-path\nfooter\n');

  // git mktree -z accepts `<mode> blob <sha>\t<name>\0`
  const treeInput = [
    `100644 blob ${bPlain}\tnormal.txt`,
    `100644 blob ${bColon}\t中文:冒号.txt`,
    `100644 blob ${bTab}\ttab\tfile.txt`,
    `100644 blob ${bNewline}\tline1\nline2.txt`,
  ].join('\0') + '\0';
  const treeRes = spawnSync('git', ['--git-dir', bare, 'mktree', '-z'], {
    env, input: treeInput, encoding: 'utf8',
  });
  assert.equal(treeRes.status, 0, treeRes.stderr);
  const commitRes = spawnSync('git', ['--git-dir', bare, 'commit-tree', treeRes.stdout.trim(), '-m', 'weird paths'], {
    env, encoding: 'utf8',
  });
  assert.equal(commitRes.status, 0, commitRes.stderr);
  runGit(['--git-dir', bare, 'update-ref', 'refs/heads/main', commitRes.stdout.trim()], env);
  runGit(['--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);

  // 1. Structured JSON from bin/gts: exact 4 hits, exact paths and line numbers, zero bogus split hits
  const cliJson = JSON.parse(spawnSync(PY, [GTS, '--json', '--', 'GrepFrameNeedle'], { env, encoding: 'utf8' }).stdout);
  assert.equal(cliJson.total, 4, `expected exactly 4 hits, got ${JSON.stringify(cliJson.results)}`);
  const nlHit = cliJson.results.find((r) => r.path === 'line1\nline2.txt');
  assert.ok(nlHit, 'must preserve exact LF-containing path in JSON');
  assert.equal(nlHit.line, 2);
  assert.equal(nlHit.text, 'GrepFrameNeedle newline-path');

  // 2. Count mode (-c) must also count 4 hits (not 5!)
  const cliCnt = spawnSync(PY, [GTS, '-c', '--', 'GrepFrameNeedle'], { env, encoding: 'utf8' });
  assert.equal(cliCnt.status, 0, cliCnt.stderr);
  assert.match(cliCnt.stdout, /^\s*4\s+acme\/weird-paths/m);

  // 3. MCP stdio search_code & read_file round-trip on newline path
  await withStdioMcp(env, async (client) => {
    const searchRes = await client.callTool({ name: 'search_code', arguments: { query: 'GrepFrameNeedle', max_results: 10 } });
    const searchText = searchRes.content[0].text;
    assert.match(searchText, /返回 4 条 \/ 全库命中 4 条/);
    assert.match(searchText, /acme\/weird-paths@main:"line1\\nline2\.txt":2:GrepFrameNeedle newline-path/);
    assert.match(searchText, /acme\/weird-paths@main:"tab\\tfile\.txt":3:GrepFrameNeedle tab/);
    assert.match(searchText, /acme\/weird-paths@main:中文:冒号\.txt:1:GrepFrameNeedle colon unicode/);

    const readRes = await client.callTool({
      name: 'read_file',
      arguments: { repo: 'acme/weird-paths', path: 'line1\nline2.txt' },
    });
    assert.equal(readRes.isError, undefined, readRes.content[0].text);
    assert.match(readRes.content[0].text, /^# acme\/weird-paths@main:"line1\\nline2\.txt" \(lines 1-3 of 3\)/);
    assert.match(readRes.content[0].text, /GrepFrameNeedle newline-path/);
  });
});

test('GS204 #6: FTS bounded OR fallback enforces true token/prefix matching (rejecting substring noise) and surfaces FTS_QUERY_ERROR', { timeout: 30000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  initRepoMain(work, env);
  // "api" appears ONLY inside "rapidly" -> only 1 true FTS term ("caddy"), must NOT pass >=2 term threshold!
  fs.writeFileSync(path.join(work, 'substr-noise.md'), '# Caddy Notes\nSystem deployed rapidly without downtime.\n');
  // True 2-term match across separate lines ("caddy" + "api")
  fs.writeFileSync(path.join(work, 'true-two.md'), '# Caddy Proxy\nLine one caddy.\nLine two api endpoint.\n');
  // Prefix test: "dockerized" matches "dock*" but NOT exact "dock"
  fs.writeFileSync(path.join(work, 'prefix-only.md'), '# Caddy Container\nService is dockerized cleanly.\n');
  runGit(['-C', work, 'add', '.'], env);
  runGit(['-C', work, 'commit', '-qm', 'seed fts fallback fixtures'], env);
  runGit(['clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'fts-fb.git')], env);

  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], { env, encoding: 'utf8' }).status, 0);

  // 1. Substring noise ("api" inside "rapidly") rejected; true-two.md accepted
  const rSub = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'caddy api absentthirdterm', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(rSub.match_mode, 'partial_or_fallback');
  assert.deepEqual(rSub.results.map((x) => x.path), ['true-two.md'], 'embedded substring "api" in "rapidly" must not count as a matched FTS term');

  // 2. Without '*', "dock" does NOT match "dockerized"
  const rNoWild = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'caddy dock absentthirdterm', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(rNoWild.total, 0);

  // 3. With explicit 'dock*', "dockerized" DOES match as 2nd term!
  const rWild = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'caddy dock* absentthirdterm', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(rWild.match_mode, 'partial_or_fallback');
  assert.deepEqual(rWild.results.map((x) => x.path), ['prefix-only.md']);

  // 4. Controlled OperationalError during OR fallback preserves FTS_QUERY_ERROR contract
  const errProbe = spawnSync(PY, ['-c', [
    'import json, os, sqlite3, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'import indexer',
    'orig_connect = indexer._connect_readonly_db',
    'class FailOnOrCursor:',
    '    def __init__(self, cur): self._cur = cur',
    '    def execute(self, sql, params=()):',
    '        if params and isinstance(params[0], str) and " OR " in params[0]:',
    '            raise sqlite3.OperationalError("simulated OR fallback lock failure")',
    '        return self._cur.execute(sql, params)',
    '    def fetchall(self): return self._cur.fetchall()',
    '    def fetchone(self): return self._cur.fetchone()',
    'class WrapConn:',
    '    def __init__(self, c): self._c = c',
    '    def execute(self, *a, **kw): return self._c.execute(*a, **kw)',
    '    def cursor(self): return FailOnOrCursor(self._c.cursor())',
    '    def close(self): return self._c.close()',
    'indexer._connect_readonly_db = lambda *a, **kw: WrapConn(orig_connect(*a, **kw))',
    `res = indexer.search_fts(${JSON.stringify(mirror)}, "alpha beta gamma", owners=["acme"])`,
    'print(json.dumps(res))',
  ].join('\n')], { env, encoding: 'utf8' });
  assert.equal(errProbe.status, 0, errProbe.stderr);
  const errPayload = JSON.parse(errProbe.stdout);
  assert.match(errPayload.error || '', /^FTS_QUERY_ERROR:.*simulated OR fallback lock failure/);
});

test('GS204 #7: read paths never create state/ on unindexed roots and succeed on read-only mounted mirrors', { timeout: 30000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gs204-7-'));
  const restorePerms = [];
  t.after(() => {
    for (const [p, mode] of restorePerms.reverse()) {
      try { fs.chmodSync(p, mode); } catch { /* ignore */ }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const unindexedMirror = path.join(dir, 'unindexed-mirror');
  const indexedMirror = path.join(dir, 'indexed-mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(unindexedMirror, 'acme'), { recursive: true });
  fs.mkdirSync(path.join(indexedMirror, 'acme'), { recursive: true });

  const envUnindexed = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: unindexedMirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  initRepoMain(work, envUnindexed);
  fs.writeFileSync(path.join(work, 'README.md'), '# ReadOnlyMountDoc\nReadOnlySentinelToken204\n');
  runGit(['-C', work, 'add', '.'], envUnindexed);
  runGit(['-C', work, 'commit', '-qm', 'init ro fixture'], envUnindexed);
  runGit(['clone', '-q', '--mirror', work, path.join(unindexedMirror, 'acme', 'ro.git')], envUnindexed);
  runGit(['clone', '-q', '--mirror', work, path.join(indexedMirror, 'acme', 'ro.git')], envUnindexed);

  // Case 1: Unindexed mirror (even chmod 0555 on POSIX non-root or checked via state/ non-existence on root!)
  if (!IS_WIN) {
    fs.chmodSync(unindexedMirror, 0o555);
    restorePerms.push([unindexedMirror, 0o755]);
  }
  await withStdioMcp(envUnindexed, async (client) => {
    const rList = await client.callTool({ name: 'list_repositories', arguments: { detail: true } });
    assert.equal(rList.isError, undefined, rList.content[0].text);
    assert.match(rList.content[0].text, /acme\/ro\tbranch=-\s+head=-\s+docs=0\s+indexed=unindexed/);

    const rDocs = await client.callTool({ name: 'search_docs', arguments: { query: 'ReadOnlySentinelToken204' } });
    assert.equal(rDocs.isError, true);
    assert.match(rDocs.content[0].text, /INDEX_NOT_BUILT:/);
  });
  assert.equal(
    fs.existsSync(path.join(unindexedMirror, 'state')),
    false,
    'GS204 #7: read-only tools must NEVER create <mirror_root>/state on an unindexed mirror',
  );

  // Case 2: Indexed mirror with GITEA_PERF_LOG=0 (and 0555/0444 permissions on POSIX) produces zero new files/writes
  const envIndexed = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: indexedMirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
    GITEA_PERF_LOG: '0',
  });
  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', indexedMirror, '-o', 'acme', '--build'], { env: envIndexed, encoding: 'utf8' }).status, 0);
  const perfFile = path.join(indexedMirror, 'state', 'perf-metrics.jsonl');
  assert.equal(fs.existsSync(perfFile), false, 'GITEA_PERF_LOG=0 must suppress perf-metrics.jsonl creation');

  if (!IS_WIN) {
    fs.chmodSync(dir, 0o755);
    const stateDir = path.join(indexedMirror, 'state');
    for (const f of fs.readdirSync(stateDir)) {
      const fp = path.join(stateDir, f);
      fs.chmodSync(fp, 0o444);
      restorePerms.push([fp, 0o644]);
    }
    fs.chmodSync(stateDir, 0o555);
    restorePerms.push([stateDir, 0o755]);
    fs.chmodSync(indexedMirror, 0o555);
    restorePerms.push([indexedMirror, 0o755]);
  }

  await withStdioMcp(envIndexed, async (client) => {
    const rDocs = await client.callTool({ name: 'search_docs', arguments: { query: 'ReadOnlySentinelToken204' } });
    assert.equal(rDocs.isError, undefined, rDocs.content[0].text);
    assert.match(rDocs.content[0].text, /ReadOnlyMountDoc/);

    const rDetail = await client.callTool({ name: 'list_repositories', arguments: { detail: true } });
    assert.equal(rDetail.isError, undefined, rDetail.content[0].text);
    assert.match(rDetail.content[0].text, /acme\/ro\tbranch=main.*docs=1/);
  });

  const docRo = spawnSync(PY, [INDEXER, '--mirror-root', indexedMirror, '-o', 'acme', '--doctor', '--json'], {
    env: envIndexed, encoding: 'utf8',
  });
  assert.equal(docRo.status, 0, docRo.stderr);
  assert.equal(JSON.parse(docRo.stdout).fts_index.aligned_1to1, true);

  // When running as root on POSIX (e.g. container CI where CAP_DAC_OVERRIDE bypasses 0555),
  // also verify under unprivileged UID 65534 so deferred WAL -shm EACCES is always exercised!
  if (!IS_WIN && typeof process.getuid === 'function' && process.getuid() === 0) {
    const dropProbe = spawnSync(PY, ['-c', [
      'import json, os, shutil, sys, tempfile',
      'td = tempfile.mkdtemp(dir="/tmp", prefix="gts-ro-uid-")',
      'try:',
      '    os.chmod(td, 0o755)',
      '    lib_copy = os.path.join(td, "lib")',
      `    shutil.copytree(${JSON.stringify(path.join(ROOT, 'lib'))}, lib_copy)`,
      '    for root_d, dirs, files in os.walk(lib_copy):',
      '        os.chmod(root_d, 0o755)',
      '        for fn in files: os.chmod(os.path.join(root_d, fn), 0o644)',
      '    ro_mirror = os.path.join(td, "ro-mirror")',
      '    os.makedirs(os.path.join(ro_mirror, "state"), exist_ok=True)',
      `    shutil.copy2(${JSON.stringify(path.join(indexedMirror, 'state', 'gitea-fts.sqlite'))}, os.path.join(ro_mirror, "state", "gitea-fts.sqlite"))`,
      '    os.chmod(os.path.join(ro_mirror, "state", "gitea-fts.sqlite"), 0o444)',
      '    os.chmod(os.path.join(ro_mirror, "state"), 0o555)',
      '    os.chmod(ro_mirror, 0o555)',
      '    pid = os.fork()',
      '    if pid == 0:',
      '        sys.path.insert(0, lib_copy)',
      '        import indexer',
      '        indexer._get_jieba()',
      '        os.setgid(65534); os.setuid(65534)',
      '        res = indexer.search_fts(ro_mirror, "ReadOnlySentinelToken204", owners=["acme"])',
      '        meta = indexer.get_repos_metadata(ro_mirror, ["acme/ro"])',
      '        assert not res.get("error") and res["total"] == 1, res',
      '        assert meta["repos"]["acme/ro"]["doc_count"] == 1, meta',
      '        os._exit(0)',
      '    _, st = os.waitpid(pid, 0)',
      '    os.chmod(ro_mirror, 0o755); os.chmod(os.path.join(ro_mirror, "state"), 0o755)',
      '    assert st == 0, f"child failed status={st}"',
      'finally:',
      '    shutil.rmtree(td, ignore_errors=True)',
    ].join('\n')], { env: envIndexed, encoding: 'utf8' });
    assert.equal(dropProbe.status, 0, `unprivileged WAL ro probe failed: ${dropProbe.stderr}`);
  }

  assert.equal(fs.existsSync(perfFile), false);
});

test('Multi-dim v2.0.4 RC2: O(n) kv_secret + escaped quotes, shared-line PEM, POSIX backslash/LF sensitive paths, and ISO stale parity', async () => {
  const secMod = await import('../lib/security.mjs');
  const pemBegin = '-----BEGIN ' + 'PRIVATE KEY-----';
  const pemEnd = '-----END ' + 'PRIVATE KEY-----';
  const sharedLines = [
    pemBegin,
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC',
    `${pemEnd} ${pemBegin}`,
    'SECOND_KEY_BODY_MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBK',
    pemEnd,
  ];
  const pkJs = secMod.findPrivateKeyLineIndices(sharedLines);
  assert.deepEqual([...pkJs.indices].sort((a, b) => a - b), [0, 1, 2, 3, 4], 'JS must mask second PEM block sharing END+BEGIN line');

  // Escaped-quote secrets must be redacted in full without leaking tail characters
  const escJson = '{"password": "ab\\"cdefgh123456"}';
  const escTail = '{"password": "abcdef\\"gh123456"}';
  const r1 = secMod.redactSecrets(escJson);
  const r2 = secMod.redactSecrets(escTail);
  assert.equal(r1.count, 1);
  assert.doesNotMatch(r1.text, /cdefgh123456/);
  assert.equal(r2.count, 1);
  assert.doesNotMatch(r2.text, /gh123456/);

  // Linear-time ReDoS regression guard (interleaved CPU-time scaling ratio on snake_case & semicolon inputs)
  secMod.redactSecrets('a_'.repeat(2000));
  secMod.mightBePemBlockLine(';'.repeat(2000) + 'a;');
  const snake1 = 'a_'.repeat(15000);
  const semis1 = ';'.repeat(15000) + 'a;';
  const snake4 = 'a_'.repeat(60000);
  const semis4 = ';'.repeat(60000) + 'a;';
  const sSnake1 = [];
  const sSnake4 = [];
  for (let i = 0; i < 5; i += 1) {
    let u0 = process.cpuUsage();
    secMod.redactSecrets(snake1);
    secMod.mightBePemBlockLine(semis1);
    let du = process.cpuUsage(u0);
    sSnake1.push((du.user + du.system) / 1000);

    u0 = process.cpuUsage();
    secMod.redactSecrets(snake4);
    secMod.mightBePemBlockLine(semis4);
    du = process.cpuUsage(u0);
    sSnake4.push((du.user + du.system) / 1000);
  }
  const tSnake1 = Math.min(...sSnake1);
  const tSnake4 = Math.min(...sSnake4);
  const snakeRatio = tSnake4 / Math.max(tSnake1, process.platform === 'win32' ? 16 : 2);
  assert.ok(snakeRatio < 10 && tSnake4 < 10000, `kv_secret/unwrapPemLine regressed to quadratic backtracking (ratio=${snakeRatio.toFixed(2)}, t1=${tSnake1.toFixed(1)}ms, t4=${tSnake4.toFixed(1)}ms)`);

  // Sensitive-path parity across POSIX backslashes and trailing/embedded LF
  const trickyPaths = ['.env.prod\\notes.md', 'service-account\\prod.json', 'tls.pem\\', 'id_rsa\n', 'service-account\nprod.json'];
  for (const tp of trickyPaths) {
    assert.equal(secMod.isSensitivePath(tp), true, `JS isSensitivePath must block ${JSON.stringify(tp)}`);
  }
  assert.equal(secMod.isSensitivePath('docs/kubeconfig/README.md'), false);
  assert.equal(secMod.isSensitivePath('.env.example'), false);

  // Python 1:1 verification for redaction, sensitive paths, FTS prefix boundary, and ISO timestamp epoch
  const pyCheck = spawnSync(PY, ['-c', [
    'import json, sys, time',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'import indexer, mirror_state',
    `tricky = ${JSON.stringify(trickyPaths)}`,
    'for p in tricky:',
    '    assert indexer.is_sensitive_path(p) is True, f"Python failed to block {p!r}"',
    'assert indexer.is_sensitive_path("docs/kubeconfig/README.md") is False',
    'assert indexer.is_sensitive_path(".env.example") is False',
    `out1, c1, _ = indexer.redact_secrets_text(${JSON.stringify(escJson)})`,
    `out2, c2, _ = indexer.redact_secrets_text(${JSON.stringify(escTail)})`,
    'assert c1 == 1 and "cdefgh123456" not in out1, out1',
    'assert c2 == 1 and "gh123456" not in out2, out2',
    'q_and, _ = indexer.build_fts_query("port export* absent")',
    'assert "\\"port\\"*" not in q_and and "\\"export\\"*" in q_and, q_and',
    '_, or_parts, _ = indexer._extract_fts_or_parts("port export* absent")',
    'assert "\\"port\\"*" not in or_parts and "\\"export\\"*" in or_parts, or_parts',
    'ts = mirror_state.parse_timestamp_epoch("2020-01-01T00:00:00Z")',
    'assert ts is not None and (time.time() - ts) > 86400 * 365, ts',
  ].join('\n')], { encoding: 'utf8' });
  assert.equal(pyCheck.status, 0, pyCheck.stderr);

  if (!IS_WIN) {
    const rcRender = spawnSync('bash', [
      path.join(ROOT, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', '/tmp/m',
      '--owners', 'acme,MYORG',
    ], { encoding: 'utf8' });
    assert.equal(rcRender.status, 2, 'render-configs.sh must reject comma-embedded uppercase placeholder owners');
  }
});

test('GPT second-opinion RC3: boundary-clipped secret redaction, username-only URL scrub + HEAD convergence, non-corrupt retention abort, and .pem/literal-count parity', { timeout: 60000 }, async (t) => {
  const secMod = await import('../lib/security.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-gpt-rc3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  // 1) Linear-time redactSecrets CPU-time scaling ratio on unclosed BEGIN markers + .pem basename parity
  const pemFlood1 = ('-----BEGIN ' + 'PRIVATE KEY-----\n').repeat(800);
  const pemFlood4 = ('-----BEGIN ' + 'PRIVATE KEY-----\n').repeat(3200);
  secMod.redactSecrets(('-----BEGIN ' + 'PRIVATE KEY-----\n').repeat(150));
  const sPem1 = [];
  const sPem4 = [];
  for (let i = 0; i < 5; i += 1) {
    let u0 = process.cpuUsage();
    const r1p = secMod.redactSecrets(pemFlood1);
    let du = process.cpuUsage(u0);
    sPem1.push((du.user + du.system) / 1000);
    assert.equal(r1p.count, 800);

    u0 = process.cpuUsage();
    const r4p = secMod.redactSecrets(pemFlood4);
    du = process.cpuUsage(u0);
    sPem4.push((du.user + du.system) / 1000);
    assert.equal(r4p.count, 3200);
  }
  const tPem1 = Math.min(...sPem1);
  const tPem4 = Math.min(...sPem4);
  const pemRatio = tPem4 / Math.max(tPem1, process.platform === 'win32' ? 16 : 2);
  assert.ok(pemRatio < 10 && tPem4 < 10000, `unclosed PEM flood must stay O(n) in JS redactSecrets (ratio=${pemRatio.toFixed(2)}, t1=${tPem1.toFixed(1)}ms, t4=${tPem4.toFixed(1)}ms)`);
  assert.equal(secMod.isSensitivePath('.pem'), true);
  assert.equal(secMod.isSensitivePath('sub/.pem'), true);

  // 2) Boundary-crossing quoted secrets at 65,536 chars (search_code) and 500 KiB (search_docs) + literal marker count
  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
  });
  initRepoMain(work, env);
  const boundarySecret64k = ['Clip64kBoundarySecret', 'Value99887766'].join('_');
  const boundarySecret500k = ['Clip500kBoundarySecret', 'Value55443322'].join('_');
  const realElsewhereSecret = ['RealElsewhereSecret', 'Value11223344'].join('_');
  const prefix64k = 'Clip64kNeedle ' + 'x'.repeat(65536 - 'Clip64kNeedle '.length - '"password": "Clip64k'.length);
  fs.writeFileSync(path.join(work, 'longline.js'), `${prefix64k}"password": "${boundarySecret64k}"\n`);

  const pad500k = 'Clip500kNeedle ' + ('lorem ipsum dolor sit amet consectetur\n'.repeat(13473));
  const exactPrefix500k = pad500k.slice(0, 512000 - '"password": "Clip500k'.length);
  fs.writeFileSync(path.join(work, 'bigdoc.md'), `# BigDoc\n${exactPrefix500k}"password": "${boundarySecret500k}"\n`);

  // Document with a real secret far away AND a literal `[SECRET_REDACTED:kv_secret]` near the query hit
  fs.writeFileSync(
    path.join(work, 'literal-marker.md'),
    `# Literal Marker Doc\nLiteralMarkerHit example output shows [SECRET_REDACTED:kv_secret] literally.\n${'filler line\n'.repeat(40)}MYSQL_ROOT_PASSWORD="${realElsewhereSecret}"\n`,
  );
  fs.writeFileSync(path.join(work, 'settings.yaml.sample'), 'sample_token_marker: SampleTemplateEligible204\n');
  runGit(['-C', work, 'add', '.'], env);
  runGit(['-C', work, 'commit', '-qm', 'seed boundary & literal fixtures'], env);
  runGit(['clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'boundary.git')], env);

  const b = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], { env, encoding: 'utf8' });
  assert.equal(b.status, 0, b.stderr);

  // Check literal marker snippet does NOT inflate redacted_count when real secret is outside snippet
  const litJson = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'LiteralMarkerHit', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(litJson.total, 1);
  assert.equal(litJson.results[0].redacted_count, undefined, `literal marker in snippet must not count as live redaction: ${JSON.stringify(litJson.results[0])}`);
  assert.match(litJson.results[0].snippet, /\[SECRET_REDACTED:kv_secret\]/);

  // Simulate v2.0.3 legacy DB upgrade (drop policy_fp column & delete settings.yaml.sample row) -> incremental build must reconcile once
  const upgCheck = spawnSync(PY, ['-c', [
    'import os, sqlite3, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'import indexer',
    'assert indexer.is_sensitive_path(".pem") is True',
    'assert indexer.is_sensitive_path("dir/.pem") is True',
    // Check --only-repos rejects bare/empty filters instead of falling back to global prune
    'try:',
    '    indexer._parse_exact_repo_set(" , ")',
    '    raise AssertionError("expected ValueError on whitespace --only-repos")',
    'except ValueError:',
    '    pass',
    'try:',
    '    indexer._parse_exact_repo_set("bare-repo-only")',
    '    raise AssertionError("expected ValueError on unqualified --only-repos")',
    'except ValueError:',
    '    pass',
    // Check _retain_other_owners fails closed on non-corruption OperationalError instead of returning True
    'class _PermFailConn:',
    '    def execute(self, sql, *args):',
    '        if sql.startswith("ATTACH"):',
    '            raise sqlite3.OperationalError("unable to open database file")',
    `db_p = indexer.get_db_path(${JSON.stringify(mirror)}, create_dir=False)`,
    'try:',
    '    indexer._retain_other_owners(_PermFailConn(), db_p, ["acme"])',
    '    raise AssertionError("expected IndexReadError on non-corrupt OperationalError")',
    'except indexer.IndexReadError as exc:',
    '    assert "INDEX_RETENTION_FAILED" in str(exc), exc',
  ].join('\n')], { env, encoding: 'utf8' });
  assert.equal(upgCheck.status, 0, upgCheck.stderr);

  await withStdioMcp(env, async (client) => {
    const codeRes = await client.callTool({ name: 'search_code', arguments: { query: 'Clip64kNeedle' } });
    const codeTxt = codeRes.content[0].text;
    assert.equal(codeTxt.includes('Clip64kBoundarySecret'), false, `64KiB clipped search_code leaked secret prefix: ${codeTxt.slice(-200)}`);
    assert.equal(codeTxt.includes('"password": "Clip64k'), false);
    assert.match(codeTxt, /已自动脱敏/);

    const docRes = await client.callTool({ name: 'search_docs', arguments: { query: 'Clip500kNeedle' } });
    const docTxt = docRes.content[0].text;
    assert.equal(docTxt.includes('Clip500kBoundarySecret'), false, `500KiB clipped search_docs leaked secret prefix: ${docTxt}`);

    const badSync = await client.callTool({ name: 'sync_mirror', arguments: { repo: ' , ' } });
    assert.equal(badSync.isError, true, 'sync_mirror(repo=" , ") must fail closed instead of syncing all repos');
  });

  if (!IS_WIN) {
    // 3) import-local.sh redacts username-only token URL on clone failure AND updates bare mirror HEAD when upstream switches default branch
    const badUrlToken = ['ghp', 'SecretUserOnlyToken1234567890abcd'].join('_');
    const failClone = spawnSync('bash', [
      path.join(ROOT, 'scripts', 'import-local.sh'),
      '--mirror-root', path.join(dir, 'm-url'),
      '--owner', 'local',
      `https://${badUrlToken}@127.0.0.1:1/org/nope.git`,
    ], { env: { ...env, GIT_HTTP_CONNECT_TIMEOUT: '1' }, encoding: 'utf8', timeout: 15000 });
    assert.notEqual(failClone.status, 0);
    assert.equal((failClone.stdout + failClone.stderr).includes(badUrlToken), false, 'import-local.sh leaked username-only URL token');
    assert.match(failClone.stdout + failClone.stderr, /\[REDACTED\]@/);

    const srcSwitch = path.join(dir, 'src-switch');
    const mirrorSwitch = path.join(dir, 'm-switch');
    fs.mkdirSync(srcSwitch, { recursive: true });
    initRepoMain(srcSwitch, env);
    fs.writeFileSync(path.join(srcSwitch, 'README.md'), '# Switch\nMainBranchTokenOld\n');
    runGit(['-C', srcSwitch, 'add', '.'], env);
    runGit(['-C', srcSwitch, 'commit', '-qm', 'main init'], env);
    assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirrorSwitch, '--owner', 'local', srcSwitch], {
      env, encoding: 'utf8',
    }).status, 0);

    runGit(['-C', srcSwitch, 'checkout', '-qb', 'trunk'], env);
    fs.writeFileSync(path.join(srcSwitch, 'README.md'), '# Switch\nTrunkDefaultBranchFreshMarker\n');
    runGit(['-C', srcSwitch, 'commit', '-qam', 'switch default to trunk'], env);
    assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirrorSwitch, '--owner', 'local', srcSwitch], {
      env, encoding: 'utf8',
    }).status, 0);
    const trunkHit = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirrorSwitch, '-o', 'local', '-q', 'TrunkDefaultBranchFreshMarker', '--json'], {
      env, encoding: 'utf8',
    }).stdout);
    assert.equal(trunkHit.total, 1, 're-import must update bare mirror HEAD and index new default branch');
  }
});

test('SA01-03 audit closure (SA-01..SA-03): get_stats locked/corrupt guard, YAML dash-list redaction parity, and leading-quote display path', { timeout: 45000 }, async (t) => {
  const secMod = await import('../lib/security.mjs');
  const srvMod = await import('../lib/server.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-sa0103-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  // SA-01: unbuilt index exits 0; locked or corrupt/table-less SQLite returns clean FTS_DB_BUSY / FTS_QUERY_ERROR without Python traceback
  const unbuiltGts = spawnSync(PY, [GTS, '--fts-stats'], { env, encoding: 'utf8' });
  assert.equal(unbuiltGts.status, 0, unbuiltGts.stderr);
  assert.match(unbuiltGts.stdout, /索引库不存在/);

  const stateDir = path.join(mirror, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'gitea-fts.sqlite');
  fs.writeFileSync(dbPath, 'not a valid sqlite3 database header');

  const corruptGts = spawnSync(PY, [GTS, '--fts-stats'], { env, encoding: 'utf8' });
  assert.equal(corruptGts.status, 1, 'gts --fts-stats must exit 1 on unreadable/corrupt SQLite index');
  assert.doesNotMatch(corruptGts.stderr + corruptGts.stdout, /Traceback/);
  assert.match(corruptGts.stderr, /FTS_QUERY_ERROR:/);

  const corruptIdx = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--stats'], { env, encoding: 'utf8' });
  assert.equal(corruptIdx.status, 1, 'indexer.py --stats must exit 1 on unreadable/corrupt SQLite index');
  assert.doesNotMatch(corruptIdx.stderr + corruptIdx.stdout, /Traceback/);
  assert.match(corruptIdx.stderr, /FTS_QUERY_ERROR:/);

  // SA-01 + SA-02 + SA-03 Python & cross-language parity verification
  const yamlRedactCases = [
    ['- token: abcdefgh1', '- token: [SECRET_REDACTED:kv_secret]', 1],
    ['- token: "abcdefgh"', '- token: "[SECRET_REDACTED:kv_secret]"', 1],
    ['- api_key: abcdefgh', '- api_key: [SECRET_REDACTED:kv_secret]', 1],
    ['- password: abcdefgh', '- password: [SECRET_REDACTED:kv_secret]', 1],
    ['  - GITHUB_TOKEN: abcdefgh', '  - GITHUB_TOKEN: [SECRET_REDACTED:kv_secret]', 1],
    ['- "token": "abcdefgh"', '- "token": "[SECRET_REDACTED:kv_secret]"', 1],
    // Intentional code-identifier exemption: unprefixed ambiguous key + unquoted pure-alpha identifier without digits
    ['- token: authToken', '- token: authToken', 0],
    ['token: authToken', 'token: authToken', 0],
  ];
  for (const [input, expected, expCount] of yamlRedactCases) {
    const r = secMod.redactSecrets(input);
    assert.equal(r.count, expCount, `JS redactSecrets count mismatch for ${JSON.stringify(input)}`);
    assert.equal(r.text, expected, `JS redactSecrets output mismatch for ${JSON.stringify(input)}`);
  }

  // SA-03: leading-quote and control-char display paths encode as reversible JSON strings; inner quotes stay literal
  assert.equal(srvMod._internal.formatDisplayPath('"leading-quote.md'), '"\\"leading-quote.md"');
  assert.equal(JSON.parse(srvMod._internal.formatDisplayPath('"leading-quote.md')), '"leading-quote.md');
  assert.equal(srvMod._internal.formatDisplayPath('docs/inner"quote.md'), 'docs/inner"quote.md');

  const pySaCheck = spawnSync(PY, ['-c', [
    'import importlib.machinery, importlib.util, json, sqlite3, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'scripts'))})`,
    'import indexer',
    `spec_sei = importlib.util.spec_from_file_location("sei_mod", ${JSON.stringify(path.join(ROOT, 'scripts', 'session-export-incremental.py'))})`,
    'sei_mod = importlib.util.module_from_spec(spec_sei)',
    'spec_sei.loader.exec_module(sei_mod)',
    `loader_gts = importlib.machinery.SourceFileLoader("_gts_sa03", ${JSON.stringify(GTS)})`,
    'spec_gts = importlib.util.spec_from_loader("_gts_sa03", loader_gts)',
    'gts_mod = importlib.util.module_from_spec(spec_gts)',
    'loader_gts.exec_module(gts_mod)',
    // 1) SA-01 locked DB simulation in get_stats()
    'orig_ro = indexer._connect_readonly_db',
    'def _raise_locked(*_a, **_kw):',
    '    raise sqlite3.OperationalError("database is locked")',
    'indexer._connect_readonly_db = _raise_locked',
    'try:',
    `    locked_out = indexer.get_stats(${JSON.stringify(mirror)})`,
    'finally:',
    '    indexer._connect_readonly_db = orig_ro',
    'assert locked_out.startswith("FTS_DB_BUSY:"), f"expected FTS_DB_BUSY prefix, got: {locked_out!r}"',
    // 2) SA-02 Python indexer + session-export parity on YAML dash-list items
    `cases = ${JSON.stringify(yamlRedactCases)}`,
    'for inp, exp_txt, exp_cnt in cases:',
    '    out, cnt, _ = indexer.redact_secrets_text(inp)',
    '    assert cnt == exp_cnt and out == exp_txt, f"Python mismatch for {inp!r}: cnt={cnt} out={out!r}"',
    '    if exp_cnt > 0:',
    '        sei_out = sei_mod.redact(inp)',
    '        assert "abcdefgh" not in sei_out, f"session-export leaked YAML dash secret: {sei_out!r}"',
    // 3) SA-03 Python fmt_display_path parity with JS formatDisplayPath
    'assert gts_mod.fmt_display_path(\'"leading-quote.md\') == \'"\\\\"leading-quote.md"\'',
    'assert json.loads(gts_mod.fmt_display_path(\'"leading-quote.md\')) == \'"leading-quote.md\'',
    'assert gts_mod.fmt_display_path(\'docs/inner"quote.md\') == \'docs/inner"quote.md\'',
  ].join('\n')], { env, encoding: 'utf8' });
  assert.equal(pySaCheck.status, 0, pySaCheck.stderr);
});

test('Post-RC3 tail sign-off & Boundary 5-Pack (T-01..T-09): 512017..512023 blob reader, clipped commit subject/title/legacy FTS, non-string sync_mirror repo, policy_fp sensitive toggle, re-import empty guard, and unclosed PEM parity', { timeout: 180000 }, async (t) => {
  const secMod = await import('../lib/security.mjs');
  const srvMod = await import('../lib/server.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-rc4-tail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  const env = makeEnv(home, dir, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
  });

  // T-09 + SA-03 + SA-07 + Boundary 5-Pack: JS redactSecrets <-> Python redact_secrets_text 1:1 parity on shared adversarial fixtures, unclosed multiline PEM (LF & CRLF), PEM count parity, idempotency, and 40-hex Git SHA preservation
  const pemHdr = '-----BEGIN ' + 'RSA PRIVATE KEY-----';
  const pemFtr = '-----END ' + 'RSA PRIVATE KEY-----';
  const unclosedLf = `intro = 1\n${pemHdr}\nMIIEpAIBAAKCAQEA79qW1234567890abcdef+\nQ1w2E3r4T5y6U7i8O9p0AaBbCcDdEeFf==\nplain_after = 42\n`;
  const unclosedCrlf = unclosedLf.replace(/\n/g, '\r\n');
  const rLf = secMod.redactSecrets(unclosedLf);
  const rCrlf = secMod.redactSecrets(unclosedCrlf);
  assert.equal(rLf.text.includes('MIIEpAIBAAKCAQEA'), false, 'JS redactSecrets must mask unclosed multiline PEM body');
  assert.equal(rLf.text.includes('plain_after = 42'), true, 'JS redactSecrets must preserve non-PEM trailing line');
  assert.equal(rCrlf.text.includes('MIIEpAIBAAKCAQEA'), false, 'JS redactSecrets CRLF must mask unclosed multiline PEM body');
  assert.equal(rCrlf.text.includes('\r\nplain_after = 42\r\n'), true);

  // SA-03 shared adversarial fixtures (RED-02) & sensitive-path policy
  const red02 = '{"Authorization": "Bearer opaque_demo_bearer_772199"}';
  const rRed02 = secMod.redactSecrets(red02);
  assert.equal(rRed02.text.includes('opaque_demo_bearer_772199'), false, 'RED-02 quoted JSON Authorization must be redacted');
  assert.equal(rRed02.text.includes('Authorization'), true);
  assert.equal(secMod.redactSecrets(rRed02.text).text, rRed02.text, 'RED-02 output must be idempotent');
  assert.equal(secMod.redactSecrets(rRed02.text).count, 0, 'RED-02 second pass must report count=0');

  for (const blockedPath of ['.mcp.json', 'sub/.mcp.json', 'claude_desktop_config.json', 'archive-viewer.local.json']) {
    assert.equal(secMod.isSensitivePath(blockedPath), true, `JS isSensitivePath must block ${blockedPath}`);
  }
  for (const allowedPath of ['.mcp.json.example', 'claude_desktop_config.json.sample', 'archive-viewer.local.json.template']) {
    assert.equal(secMod.isSensitivePath(allowedPath), false, `JS isSensitivePath must allow template ${allowedPath}`);
  }

  // SA-07: PEM block count parity when blocks already contain pre-existing [SECRET_REDACTED:...] markers
  const twoPemWithMarkers = `${pemHdr}\n[SECRET_REDACTED:kv_secret]\nMIIEpAIBAAKCAQEA1111==\n${pemFtr}\nmid\n${pemHdr}\n[SECRET_REDACTED:auth_header]\nMIIEpAIBAAKCAQEA2222==\n${pemFtr}\n`;
  const rTwoPem = secMod.redactSecrets(twoPemWithMarkers);
  assert.equal(rTwoPem.count, 2);
  assert.deepEqual(rTwoPem.rules, ['private_key_block']);

  // Idempotency (RED-08) & Git SHA anti-false-positive (RED-09)
  const idemOnce = secMod.redactSecrets('token=demo_idempotent_secret_4455');
  const idemTwice = secMod.redactSecrets(idemOnce.text);
  assert.equal(idemTwice.text, idemOnce.text);
  assert.equal(idemTwice.count, 0);
  const shaSample = 'commit: 0299255a3e1f359e3fe37882cc9dbcaa08c093b6';
  assert.equal(secMod.redactSecrets(shaSample).count, 0);

  // T-01 + T-02 + T-03 + SA-01 + T-05 fixtures: exact 512,017 / 512,020 / 512,023-byte blobs, >500 KiB heading-crossing secret, PEM-enclosed headings (short & >500 KiB), and >64 KiB commit subject secret
  initRepoMain(work, env);
  for (const exactBytes of [512017, 512020, 512023]) {
    const marker = `ExactSize_${exactBytes}_Marker\n`;
    const body = marker + 'a'.repeat(exactBytes - marker.length - 1) + '\n';
    assert.equal(Buffer.byteLength(body, 'utf8'), exactBytes);
    fs.writeFileSync(path.join(work, `band-${exactBytes}.md`), body);
  }
  const headingCrossSecret = ['SuperSecretBoundaryVal', '9988776655'].join('_');
  const headingPad = '# BigHeadingCrossNeedle ' + 'h'.repeat(512000 - '# BigHeadingCrossNeedle '.length - '"password": "SuperSecret'.length);
  fs.writeFileSync(path.join(work, 'heading-cross.md'), `${headingPad}"password": "${headingCrossSecret}"\nbody line after huge heading\n`);

  // SA-01: headings inside PEM blocks must NOT leak as FTS titles in either short or >500 KiB reloaded documents
  fs.writeFileSync(
    path.join(work, 'pem-title-short.md'),
    `${pemHdr}\n# ShortPemHeadingLeakSentinel\nMIIEpAIBAAKCAQEAshort==\n${pemFtr}\nShortPemPublicBodyNeedle\n`,
  );
  const hugePemPad = ('MIIEpAIBAAKCAQEAhuge0123456789abcdef0123456789abcdef0123456789ab\n').repeat(8100);
  fs.writeFileSync(
    path.join(work, 'pem-title-huge.md'),
    `HugePemPublicBodyNeedle intro\n${pemHdr}\n# HugePemHeadingLeakSentinel\n${hugePemPad}${pemFtr}\ntrailer\n`,
  );

  fs.mkdirSync(path.join(work, 'secrets'), { recursive: true });
  fs.writeFileSync(path.join(work, 'secrets', 'auth.json'), '{"note": "ToggleSensitivePolicyMarker204"}\n');
  runGit(['-C', work, 'add', '.'], env);

  const subjCrossSecret = ['CommitSubj64kSecret', '4433221100'].join('_');
  // Subject length >65,536 (and also exercises full_h\th\td\tsubj prefix accounting) with a quoted secret crossing 64 KiB
  const subjPad = 'CommitSubj64kNeedle ' + 'm'.repeat(65536 - 'CommitSubj64kNeedle '.length - '"password": "CommitSubj'.length);
  const longCommitMsg = `${subjPad}"password": "${subjCrossSecret}"`;
  const msgFile = path.join(dir, 'commit-msg.txt');
  fs.writeFileSync(msgFile, longCommitMsg);
  runGit(['-C', work, 'commit', '-q', '-F', msgFile], env);

  // Also commit a second commit whose subject alone is 65,530 chars (<65,536) while raw git log line (>65,590) previously got clipped by _stream!
  const midSecret = ['Subj65530WindowSecret', '7766554433'].join('_');
  const midPad = 'Subj65530Needle ' + 'w'.repeat(65530 - 'Subj65530Needle '.length - `"password": "${midSecret}"`.length);
  const midMsg = `${midPad}"password": "${midSecret}"`;
  assert.equal(midMsg.length, 65530);
  fs.writeFileSync(path.join(work, 'touch.md'), '# Touch\n');
  runGit(['-C', work, 'add', 'touch.md'], env);
  const midMsgFile = path.join(dir, 'commit-msg-mid.txt');
  fs.writeFileSync(midMsgFile, midMsg);
  runGit(['-C', work, 'commit', '-q', '-F', midMsgFile], env);

  runGit(['clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'tail.git')], env);

  // T-01: must complete within 15s (previously hung forever on 512,017..512,023 bytes)
  const buildRes = spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], {
    env, encoding: 'utf8', timeout: 15000,
  });
  assert.equal(buildRes.status, 0, `indexer hung or failed on 512017..512023 blobs: ${buildRes.stderr} (signal=${buildRes.signal})`);

  // T-03 + SA-04: when GITEA_MAX_BLOB_BYTES prevents loading the >500 KiB blob, BOTH snippet AND title fail closed (no secret prefix in title)
  const tinyBlobEnv = { ...env, GITEA_MAX_BLOB_BYTES: '1024' };
  const unverifiedFts = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'BigHeadingCrossNeedle', '--json'], {
    env: tinyBlobEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(unverifiedFts.total, 1);
  assert.equal(unverifiedFts.results[0].snippet, '[SNIPPET_OMITTED:unverified_truncated_blob]');
  assert.equal(unverifiedFts.results[0].title, 'heading-cross.md');
  assert.equal(JSON.stringify(unverifiedFts).includes('SuperSecret'), false, 'unverified truncated FTS hit leaked heading secret prefix');

  // When full blob CAN be loaded, heading & snippet are redacted on full source while preserving benign heading prefix
  const verifiedFts = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'BigHeadingCrossNeedle', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(verifiedFts.total, 1);
  assert.equal(JSON.stringify(verifiedFts).includes('SuperSecret'), false, 'verified full-blob FTS hit leaked heading secret');
  assert.equal(verifiedFts.results[0].title.startsWith('BigHeadingCrossNeedle '), true);
  assert.match(verifiedFts.results[0].title, /\[SECRET_REDACTED:kv_secret\]/);

  // SA-01: verify short and >500 KiB PEM-enclosed headings never leak in FTS title
  const shortPemFts = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'ShortPemPublicBodyNeedle', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(shortPemFts.total, 1);
  assert.equal(shortPemFts.results[0].title, 'pem-title-short.md');
  assert.equal(JSON.stringify(shortPemFts).includes('ShortPemHeadingLeakSentinel'), false);
  assert.ok(shortPemFts.results[0].redacted_count >= 1);

  const hugePemFts = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'HugePemPublicBodyNeedle', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(hugePemFts.total, 1);
  assert.equal(hugePemFts.results[0].title, 'pem-title-huge.md');
  assert.equal(JSON.stringify(hugePemFts).includes('HugePemHeadingLeakSentinel'), false);

  const hugePemUnverified = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'HugePemPublicBodyNeedle', '--json'], {
    env: tinyBlobEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(hugePemUnverified.total, 1);
  assert.equal(hugePemUnverified.results[0].title, 'pem-title-huge.md');
  assert.equal(hugePemUnverified.results[0].snippet, '[SNIPPET_OMITTED:unverified_truncated_blob]');

  // SA-04 (RC4-M01 direct sentinel check) + SA-03 + SA-06 (isolated WAL checkpoint with concurrent open handle) + SA-07 + legacy 4-byte cut check
  fs.writeFileSync(path.join(work, 'wal-inc.md'), '# WalInc\nWalCheckpointProbeToken\n');
  runGit(['-C', work, 'add', 'wal-inc.md'], env);
  runGit(['-C', work, 'commit', '-qm', 'wal incremental probe'], env);
  runGit(['-C', path.join(mirror, 'acme', 'tail.git'), 'fetch', '-q', work, '+refs/*:refs/*'], env);

  const pyTailCheck = spawnSync(PY, ['-c', [
    'import importlib.util, os, sqlite3, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'import indexer',
    `spec_se = importlib.util.spec_from_file_location("sess_exp", ${JSON.stringify(path.join(ROOT, 'scripts', 'session-export-incremental.py'))})`,
    'sess_exp = importlib.util.module_from_spec(spec_se)',
    'spec_se.loader.exec_module(sess_exp)',
    `u_lf = ${JSON.stringify(unclosedLf)}`,
    `u_crlf = ${JSON.stringify(unclosedCrlf)}`,
    'py_lf, py_lf_cnt, _ = indexer.redact_secrets_text(u_lf)',
    'py_crlf, py_crlf_cnt, _ = indexer.redact_secrets_text(u_crlf)',
    `assert py_lf == ${JSON.stringify(rLf.text)} and py_lf_cnt == ${rLf.count}, (py_lf, py_lf_cnt)`,
    `assert py_crlf == ${JSON.stringify(rCrlf.text)} and py_crlf_cnt == ${rCrlf.count}, (py_crlf, py_crlf_cnt)`,
    // SA-07: exact 1:1 (text, count, rules) parity on pre-marked PEM blocks
    `two_pem = ${JSON.stringify(twoPemWithMarkers)}`,
    'py_tp_txt, py_tp_cnt, py_tp_rules = indexer.redact_secrets_text(two_pem)',
    `assert (py_tp_txt, py_tp_cnt, py_tp_rules) == (${JSON.stringify(rTwoPem.text)}, ${rTwoPem.count}, ${JSON.stringify(rTwoPem.rules)}), (py_tp_cnt, py_tp_rules)`,
    // SA-03: RED-02 quoted JSON Authorization + sensitive-path parity in Python
    `red02 = ${JSON.stringify(red02)}`,
    'py_r02, py_r02_cnt, py_r02_rules = indexer.redact_secrets_text(red02)',
    `assert (py_r02, py_r02_cnt, py_r02_rules) == (${JSON.stringify(rRed02.text)}, ${rRed02.count}, ${JSON.stringify(rRed02.rules)}), (py_r02, py_r02_cnt, py_r02_rules)`,
    'assert indexer.redact_secrets_text(py_r02)[1] == 0',
    'assert "opaque_demo_bearer_772199" not in sess_exp.redact(red02)',
    // RED-10 + exporter coverage parity: verify session-export-incremental.py (<50ms CPU) and Unicode NBSP + short/path/URL secret masking in both shared and fallback modes
    'for mode in ("shared", "fallback"):',
    '    if mode == "fallback": sess_exp._indexer = None',
    '    assert "[ADMIN_TOKEN]" in sess_exp.redact("/etc/gitea/.admin-token")',
    '    cov = sess_exp.redact(\'{"password": "ab12", "Authorization": "Bearer\\u00a0qtok,with;punct!"} Authorization: Bearer unq,tok;99} Proxy-Authorization:\\u00a0Bearer\\u00a0nbsp_tok_7788,tail! password=/sec/p1/p2 https://u:pw@example.com\')',
    '    for leak in ("ab12", "qtok", "punct!", "unq", "99}", "nbsp_tok_7788", "tail!", "/sec/p1/p2", ":pw@"):',
    '        assert leak not in cov, (mode, leak, cov)',
    '    for vec in (("a_" * 8000) + "x", (";" * 8000) + "a;", ("-----BEGIN SYNTHETIC PRIVATE KEY-----\\n" * 500)):',
    '        import time as _tm',
    '        _t0 = _tm.process_time(); _ = sess_exp.redact(vec); _dt = (_tm.process_time() - _t0) * 1000.0',
    '        assert _dt < 50.0, (mode, _dt)',
    'sess_exp._indexer = indexer',
    // Verify classifier rejects unittest errors-only/mixed-errors, signaled child workers, crashed wrappers, & unrelated TAP ERR_ASSERTION strings while accepting pure assertion kills
    `spec_mc = importlib.util.spec_from_file_location("mut_chk", ${JSON.stringify(path.join(ROOT, 'scripts', 'ci', 'run-mutation-check.py'))})`,
    'mut_chk = importlib.util.module_from_spec(spec_mc); sys.modules["mut_chk"] = mut_chk; spec_mc.loader.exec_module(mut_chk)',
    'assert mut_chk.classify_nonzero_test_output("AssertionError mentioned in print\\n", "Ran 1 test in 0.01s\\n\\nFAILED (errors=1)\\n", ("python3", "test/x.py")) == "INVALID(non_assertion_failure)"',
    'assert mut_chk.classify_nonzero_test_output("", "Ran 2 tests in 0.01s\\n\\nFAILED (failures=1, errors=1)\\n", ("python3", "test/x.py")) == "INVALID(non_assertion_failure)"',
    'assert mut_chk.classify_nonzero_test_output("", "Ran 2 tests in 0.01s\\n\\nFAILED (failures=1)\\n", ("python3", "test/x.py")) == "KILLED"',
    'fake_tap = "TAP version 13\\n# ERR_ASSERTION in diagnostic comment\\nnot ok 1 - handles ERR_ASSERTION\\n  ---\\n  failureType: \'testCodeFailure\'\\n  error: \'ERR_ASSERTION\'\\n  name: \'Error\'\\n  ...\\n"',
    'assert mut_chk.classify_nonzero_test_output(fake_tap, "", ("node", "--test", "test/x.mjs")) == "INVALID(non_assertion_failure)"',
    'sig_tap = "TAP version 13\\nnot ok 1 - assertion in file1\\n  ---\\n  failureType: \'testCodeFailure\'\\n  code: \'ERR_ASSERTION\'\\n  name: \'AssertionError\'\\n  ...\\nnot ok 2 - test/file2.mjs\\n  ---\\n  failureType: \'testCodeFailure\'\\n  exitCode: ~\\n  signal: \'SIGSEGV\'\\n  code: \'ERR_TEST_FAILURE\'\\n  ...\\n"',
    'assert mut_chk.classify_nonzero_test_output(sig_tap, "", ("node", "--test", "test/file1.mjs", "test/file2.mjs")) == "INVALID(child_signal=SIGSEGV)"',
    'worker_crash_tap = "TAP version 13\\nnot ok 1 - assertion in file1\\n  ---\\n  failureType: \'testCodeFailure\'\\n  code: \'ERR_ASSERTION\'\\n  name: \'AssertionError\'\\n  ...\\nnot ok 2 - test/file2.mjs\\n  ---\\n  failureType: \'testCodeFailure\'\\n  code: \'ERR_TEST_FAILURE\'\\n  ...\\n"',
    'assert mut_chk.classify_nonzero_test_output(worker_crash_tap, "", ("node", "--test", "test/file1.mjs", "test/file2.mjs")) == "INVALID(worker_failure)"',
    'real_tap = "TAP version 13\\nnot ok 1 - real assertion kill\\n  ---\\n  failureType: \'testCodeFailure\'\\n  code: \'ERR_ASSERTION\'\\n  name: \'AssertionError\'\\n  stack: |-\\n    TestContext.<anonymous> (file:///tmp/r/test/x.mjs:5:10)\\n  ...\\nnot ok 2 - test/x.mjs\\n  ---\\n  failureType: \'subtestsFailed\'\\n  signal: ~\\n  code: \'ERR_TEST_FAILURE\'\\n  ...\\n"',
    'real_tail = "1..2\\n# tests 2\\n# suites 0\\n# pass 0\\n# fail 2\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 12.5\\n"',
    'assert mut_chk.classify_nonzero_test_output(real_tap + real_tail, "", ("node", "--test", "test/x.mjs"), 1) == "KILLED"',
    'assert mut_chk.assertion_details(real_tap + real_tail, ("node", "--test", "test/x.mjs"))[0]["assertion_at"] == "test/x.mjs:5:10"',
    // C5 HOLD: incomplete / Bail out / abnormal runner exit / async crash / fixture infra / unattributed must never be KILLED
    'assert mut_chk.classify_nonzero_test_output(real_tap, "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(incomplete_tap)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap + real_tail.split("# skipped")[0], "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(incomplete_tap)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap + real_tail.replace("# fail 2", "# fail 1"), "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(incomplete_tap)"',
    // C5 HOLD round1 P2: removing any single YAML `...` terminator is incomplete TAP, never KILLED
    '_full = (real_tap + real_tail).splitlines(True); _ends = [i for i, ln in enumerate(_full) if ln.strip() == "..."]',
    'assert len(_ends) == 2, _ends',
    'for _i in _ends:',
    '    assert mut_chk.classify_nonzero_test_output("".join(_full[:_i] + _full[_i + 1:]), "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(incomplete_tap)", _i',
    '    assert mut_chk.tap_structure("".join(_full[:_i] + _full[_i + 1:]))["complete"] is False, _i',
    'assert mut_chk.classify_nonzero_test_output("Bail out! x\\n" + real_tap + real_tail, "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(tap_bailout)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap + real_tail, "", ("node", "--test", "test/x.mjs"), 7) == "INVALID(abnormal_exit=7)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap.replace("testCodeFailure", "uncaughtException", 1) + real_tail, "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(async_crash)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap.replace("code: \'ERR_ASSERTION\'\\n  name: \'AssertionError\'", "error: \'FIXTURE_INFRA_FAILURE: nested child: terminated by SIGKILL\'\\n  code: \'ERR_FIXTURE_INFRA\'", 1) + real_tail, "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(fixture_infra_failure)"',
    'assert mut_chk.classify_nonzero_test_output(real_tap.replace("(file:///tmp/r/test/x.mjs:5:10)", "(node:internal/x:1:1)", 1) + real_tail, "", ("node", "--test", "test/x.mjs"), 1) == "INVALID(unattributed_assertion)"',
    'timeout_tap = "TAP version 13\\nnot ok 1 - timed out case\\n  ---\\n  failureType: \'testTimeoutFailure\'\\n  code: \'ERR_TEST_FAILURE\'\\n  ...\\n"',
    'assert mut_chk.classify_nonzero_test_output(timeout_tap, "", ("node", "--test", "test/x.mjs")) == "TIMEOUT"',
    'for bp in (".mcp.json", "sub/.mcp.json", "claude_desktop_config.json", "archive-viewer.local.json"):',
    '    assert indexer.is_sensitive_path(bp) is True, bp',
    'for ap in (".mcp.json.example", "claude_desktop_config.json.sample", "archive-viewer.local.json.template"):',
    '    assert indexer.is_sensitive_path(ap) is False, ap',
    // SA-04: assert explicit _TRUNCATED_BODY_PREFIX in stored body_raw so RC4-M01 cannot survive via legacy size heuristic
    `db_p = indexer.get_db_path(${JSON.stringify(mirror)}, create_dir=False)`,
    'con = sqlite3.connect(db_p)',
    'trunc_row = con.execute("SELECT body_raw FROM docs_fts WHERE path=?", ("heading-cross.md",)).fetchone()',
    'assert trunc_row is not None and trunc_row[0].startswith(indexer._TRUNCATED_BODY_PREFIX), "missing explicit _TRUNCATED_BODY_PREFIX"',
    // SA-06 / T-07: keep an idle connection open so close() cannot unlink -wal; build_index must still TRUNCATE -wal to 0 bytes
    'con.execute("SELECT count(*) FROM doc_rowid").fetchall()',
    `wal_p = db_p + "-wal"`,
    `indexer.build_index(${JSON.stringify(mirror)}, owners=["acme"], verbose=False)`,
    'assert os.path.exists(wal_p), "open peer handle must keep -wal file present to isolate checkpoint from close unlink"',
    'assert os.path.getsize(wal_p) == 0, f"expected 0-byte -wal after TRUNCATE checkpoint, got {os.path.getsize(wal_p)}"',
    // T-07 busy-WAL check (cross-platform + POSIX 0555): verify _checkpoint_wal detects busy != 0 when a reader holds a snapshot,
    // and _connect_readonly_db refuses ?immutable=1 fallback (FTS_WAL_UNCHECKPOINTED) whenever -wal is non-empty!
    'import io, shutil, tempfile, unittest.mock as _umock',
    'snap_reader = sqlite3.connect(db_p)',
    'snap_reader.execute("BEGIN")',
    'snap_reader.execute("SELECT count(*) FROM doc_rowid").fetchall()',
    'con.execute("PRAGMA wal_autocheckpoint=0")',
    'with con:',
    '    con.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES (\'busy_ckpt_probe\', \'1\')")',
    'err_buf = io.StringIO()',
    'with _umock.patch.object(indexer, "_write_stderr_utf8", side_effect=lambda s: err_buf.write(s)):',
    '    cp_ok = indexer._build_index_locked.__code__  # keep reference sanity',
    `    indexer.build_index(${JSON.stringify(mirror)}, owners=["acme"], verbose=False)`,
    'assert "WAL 暂保留未截断帧" in err_buf.getvalue(), err_buf.getvalue()',
    'assert os.path.getsize(wal_p) > 0, "active reader snapshot must keep committed frame in -wal"',
    'real_connect = sqlite3.connect',
    'def _ro_fail_connect(target, *a, **kw):',
    '    if "?mode=ro" in str(target):',
    '        raise sqlite3.OperationalError("unable to open database file")',
    '    if "?immutable=1" in str(target):',
    '        raise AssertionError("must NEVER open ?immutable=1 when -wal is non-empty")',
    '    return real_connect(target, *a, **kw)',
    'with _umock.patch.object(sqlite3, "connect", side_effect=_ro_fail_connect):',
    '    try:',
    '        indexer._connect_readonly_db(db_p).close()',
    '        raise AssertionError("expected FTS_WAL_UNCHECKPOINTED")',
    '    except sqlite3.OperationalError as exc:',
    '        assert "FTS_WAL_UNCHECKPOINTED" in str(exc), exc',
    // Also verify EACCES during WAL lstat against an independently empty (0-byte) WAL fixture refuses ?immutable=1 fallback!
    'eacces_dir = tempfile.mkdtemp(prefix="gts-wal-eacces-")',
    'try:',
    '    eacces_db = os.path.join(eacces_dir, "eacces.sqlite")',
    '    eacces_wal = eacces_db + "-wal"',
    '    ew_peer = sqlite3.connect(eacces_db)',
    '    ew_peer.execute("PRAGMA journal_mode=WAL")',
    '    ew_peer.execute("CREATE TABLE t(v INT)"); ew_peer.execute("INSERT INTO t VALUES (1)"); ew_peer.commit()',
    '    ew_peer.execute("PRAGMA wal_checkpoint(TRUNCATE)")',
    '    assert os.path.exists(eacces_wal) and os.path.getsize(eacces_wal) == 0, "fixture must have an empty 0-byte -wal"',
    '    real_lstat = os.lstat',
    '    wal_lstat_calls = []',
    '    def _wal_eacces_lstat(target, *a, **kw):',
    '        if str(target).endswith("-wal"):',
    '            wal_lstat_calls.append(str(target))',
    '            raise PermissionError(13, "Permission denied", str(target))',
    '        return real_lstat(target, *a, **kw)',
    '    with _umock.patch.object(os, "lstat", side_effect=_wal_eacces_lstat), _umock.patch.object(sqlite3, "connect", side_effect=_ro_fail_connect):',
    '        try:',
    '            indexer._connect_readonly_db(eacces_db).close()',
    '            raise AssertionError("expected FTS_WAL_UNCHECKPOINTED on WAL EACCES")',
    '        except sqlite3.OperationalError as exc:',
    '            assert "FTS_WAL_UNCHECKPOINTED" in str(exc) and "Permission denied" in str(exc), exc',
    '    assert len(wal_lstat_calls) >= 1, "os.lstat mock must actually be exercised on -wal"',
    '    ew_peer.close()',
    '    if os.name != "nt":',
    '        os.unlink(eacces_wal) if os.path.lexists(eacces_wal) else None',
    '        os.symlink("/dev/null", eacces_wal)',
    '        with _umock.patch.object(sqlite3, "connect", side_effect=_ro_fail_connect):',
    '            try:',
    '                indexer._connect_readonly_db(eacces_db).close()',
    '                raise AssertionError("expected FTS_WAL_UNCHECKPOINTED on symlink -wal")',
    '            except sqlite3.OperationalError as exc:',
    '                assert "FTS_WAL_UNCHECKPOINTED" in str(exc) and "非常规 -wal" in str(exc), exc',
    '        os.unlink(eacces_wal)',
    '        sym_target = eacces_db + ".real"',
    '        os.rename(eacces_db, sym_target)',
    '        os.symlink(sym_target, eacces_db)',
    '        try:',
    '            indexer._snapshot_immutable_sigs(eacces_db, eacces_wal)',
    '            raise AssertionError("expected O_NOFOLLOW rejection on un-resolved symlink db path")',
    '        except sqlite3.OperationalError as exc:',
    '            assert "unable to stat database file" in str(exc), exc',
    'finally:',
    '    shutil.rmtree(eacces_dir, ignore_errors=True)',
    // Also verify symlinked/aliased db_path checks the resolved target WAL rather than the alias-side WAL!
    'if os.name != "nt":',
    '    alias_dir = tempfile.mkdtemp(dir="/tmp", prefix="gts-wal-alias-")',
    '    try:',
    '        alias_db = os.path.join(alias_dir, "alias.sqlite")',
    '        os.symlink(db_p, alias_db)',
    '        with _umock.patch.object(sqlite3, "connect", side_effect=_ro_fail_connect):',
    '            try:',
    '                indexer._connect_readonly_db(alias_db).close()',
    '                raise AssertionError("expected FTS_WAL_UNCHECKPOINTED via symlinked DB")',
    '            except sqlite3.OperationalError as exc:',
    '                assert "FTS_WAL_UNCHECKPOINTED" in str(exc), exc',
    '    finally:',
    '        shutil.rmtree(alias_dir, ignore_errors=True)',
    // SA-04 TOCTOU race check: writer commits to -wal AFTER pre-open WAL stat and BEFORE ?immutable=1 connect/read -> all 3 readers must reject stale snapshot!
    'race_dir = tempfile.mkdtemp(prefix="gts-wal-race-")',
    'try:',
    '    race_db = os.path.join(race_dir, "race.sqlite")',
    '    wcon = sqlite3.connect(race_db)',
    '    wcon.execute("PRAGMA journal_mode=WAL")',
    '    wcon.execute("PRAGMA user_version=1")',
    '    wcon.execute("CREATE TABLE t(v INTEGER)"); wcon.execute("INSERT INTO t VALUES (1)"); wcon.commit()',
    '    wcon.execute("PRAGMA wal_checkpoint(TRUNCATE)")',
    '    def _race_connect(target, *a, **kw):',
    '        s = str(target)',
    '        if "?mode=ro" in s:',
    '            raise sqlite3.OperationalError("unable to open database file")',
    '        if "?immutable=1" in s:',
    '            wcon.execute("PRAGMA wal_autocheckpoint=0")',
    '            wcon.execute("PRAGMA user_version=2")',
    '            wcon.execute("UPDATE t SET v=2"); wcon.commit()',
    '        return real_connect(target, *a, **kw)',
    '    with _umock.patch.object(sqlite3, "connect", side_effect=_race_connect):',
    '        try:',
    '            indexer._connect_readonly_db(race_db).close()',
    '            raise AssertionError("indexer must reject TOCTOU WAL commit before immutable read")',
    '        except sqlite3.OperationalError as exc:',
    '            assert "FTS_WAL_UNCHECKPOINTED" in str(exc), exc',
    '    wcon.close()',
    'finally:',
    '    shutil.rmtree(race_dir, ignore_errors=True)',
    'if os.name != "nt":',
    '    ro_wal_dir = tempfile.mkdtemp(dir="/tmp", prefix="gts-busy-wal-")',
    '    try:',
    '        os.chmod(ro_wal_dir, 0o755)',
    '        shutil.copy2(db_p, os.path.join(ro_wal_dir, "gitea-fts.sqlite"))',
    '        shutil.copy2(wal_p, os.path.join(ro_wal_dir, "gitea-fts.sqlite-wal"))',
    '        os.chmod(os.path.join(ro_wal_dir, "gitea-fts.sqlite"), 0o444)',
    '        os.chmod(os.path.join(ro_wal_dir, "gitea-fts.sqlite-wal"), 0o444)',
    '        os.chmod(ro_wal_dir, 0o555)',
    '        if os.geteuid() == 0:',
    '            lib_cp = tempfile.mkdtemp(dir="/tmp", prefix="gts-lib-cp-")',
    `            shutil.copytree(${JSON.stringify(path.join(ROOT, 'lib'))}, os.path.join(lib_cp, "lib"))`,
    '            for rd, _, fns in os.walk(lib_cp):',
    '                os.chmod(rd, 0o755)',
    '                for fn in fns: os.chmod(os.path.join(rd, fn), 0o644)',
    '            pid = os.fork()',
    '            if pid == 0:',
    '                os.setgid(65534); os.setuid(65534)',
    '                sys.path.insert(0, os.path.join(lib_cp, "lib"))',
    '                import indexer as _idx_ro',
    '                try:',
    '                    _idx_ro._connect_readonly_db(os.path.join(ro_wal_dir, "gitea-fts.sqlite")).close()',
    '                    os._exit(2)',
    '                except sqlite3.OperationalError as exc:',
    '                    os._exit(0 if "FTS_WAL_UNCHECKPOINTED" in str(exc) else 3)',
    '            _, st = os.waitpid(pid, 0)',
    '            shutil.rmtree(lib_cp, ignore_errors=True)',
    '            assert st == 0, f"unprivileged FTS_WAL_UNCHECKPOINTED child failed st={st}"',
    '        else:',
    '            try:',
    '                indexer._connect_readonly_db(os.path.join(ro_wal_dir, "gitea-fts.sqlite")).close()',
    '                raise AssertionError("expected FTS_WAL_UNCHECKPOINTED")',
    '            except sqlite3.OperationalError as exc:',
    '                assert "FTS_WAL_UNCHECKPOINTED" in str(exc), exc',
    '    finally:',
    '        try: os.chmod(ro_wal_dir, 0o755)',
    '        except OSError: pass',
    '        shutil.rmtree(ro_wal_dir, ignore_errors=True)',
    'snap_reader.rollback()',
    'snap_reader.close()',
    'con.execute("PRAGMA wal_checkpoint(TRUNCATE)")',
    // Legacy rows shorter than MAX_FILE_BYTES - 4 (e.g. 511,936 B after legacy continuation-byte stripping)
    // must use recorded Git blob OID to detect incompleteness: reload full blob when present, or fail closed when missing!
    'pad_511936 = "z\\n" * 255930',
    'tail_pfx_511936 = \'# LegacyReload511936Needle "password": "Legacy511936ReloadSecret\'',
    'legacy_prefix_511936 = pad_511936 + tail_pfx_511936 + ("y" * (511936 - len(pad_511936) - len(tail_pfx_511936)))',
    'assert len(legacy_prefix_511936.encode("utf-8")) == 511936',
    'legacy_full_src = legacy_prefix_511936 + \'Tail99"\\n\'',
    `git_tail = ${JSON.stringify(path.join(mirror, 'acme', 'tail.git'))}`,
    'import subprocess as _sp',
    'real_511936_oid = _sp.check_output(["git", f"--git-dir={git_tail}", "hash-object", "-w", "--stdin"], input=legacy_full_src.encode("utf-8")).decode("ascii").strip()',
    'missing_511936_body = "Legacy511936MissingNeedle " + ("z" * (511936 - len("Legacy511936MissingNeedle ") - len(\'"password": "LegacyPart\'))) + \'"password": "LegacyPart\'',
    'assert len(missing_511936_body.encode("utf-8")) == 511936',
    'with con:',
    '    cur1 = con.execute("INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("acme/tail", "main", "legacy-reload-511936.md", "Legacy511936ReloadSecret", legacy_prefix_511936, "doc", 1, legacy_prefix_511936))',
    '    con.execute("INSERT OR REPLACE INTO doc_rowid(repo, ref, path, rowid) VALUES (?, ?, ?, ?)", ("acme/tail", "main", "legacy-reload-511936.md", cur1.lastrowid))',
    '    con.execute("INSERT OR REPLACE INTO file_blobs(repo, ref, path, blob_sha, updated_at) VALUES (?, ?, ?, ?, ?)", ("acme/tail", "main", "legacy-reload-511936.md", real_511936_oid, 1))',
    '    cur = con.execute("INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ("acme/tail", "main", "legacy-cut.md", "LegacyPartSecretTitle", missing_511936_body, "doc", 1, missing_511936_body))',
    '    rid = cur.lastrowid',
    '    con.execute("INSERT OR REPLACE INTO doc_rowid(repo, ref, path, rowid) VALUES (?, ?, ?, ?)", ("acme/tail", "main", "legacy-cut.md", rid))',
    '    con.execute("INSERT OR REPLACE INTO file_blobs(repo, ref, path, blob_sha, updated_at) VALUES (?, ?, ?, ?, ?)", ("acme/tail", "main", "legacy-cut.md", "deadbeef" * 5, 1))',
    'con.close()',
    `res_rel2 = indexer.search_fts(${JSON.stringify(mirror)}, "LegacyReload511936Needle", owners=["acme"])`,
    'assert res_rel2["total"] == 1, res_rel2',
    'assert "Legacy511936ReloadSecret" not in res_rel2["results"][0]["snippet"] and "[SECRET_REDACTED:kv_secret]" in res_rel2["results"][0]["snippet"], res_rel2["results"][0]',
    'assert "Legacy511936ReloadSecret" not in res_rel2["results"][0]["title"] and "[SECRET_REDACTED:kv_secret]" in res_rel2["results"][0]["title"], res_rel2["results"][0]',
    `res_leg = indexer.search_fts(${JSON.stringify(mirror)}, "Legacy511936MissingNeedle", owners=["acme"])`,
    'assert res_leg["total"] == 1, res_leg',
    'assert res_leg["results"][0]["snippet"] == "[SNIPPET_OMITTED:unverified_truncated_blob]", res_leg["results"][0]',
    'assert res_leg["results"][0]["title"] == "legacy-cut.md", res_leg["results"][0]',
  ].join('\n')], { env, encoding: 'utf8' });
  assert.equal(pyTailCheck.status, 0, pyTailCheck.stderr);

  // T-05: toggling GITEA_BLOCK_SENSITIVE_PATHS=0 <-> 1 on unchanged HEAD triggers incremental rescan in both directions
  const envAllowSens = { ...env, GITEA_BLOCK_SENSITIVE_PATHS: '0', GITEA_INDEX_EXTS: '+.json' };
  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], { env: envAllowSens, encoding: 'utf8' }).status, 0);
  const sensShown = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'ToggleSensitivePolicyMarker204', '--json'], {
    env: envAllowSens, encoding: 'utf8',
  }).stdout);
  assert.equal(sensShown.total, 1, 'disabling GITEA_BLOCK_SENSITIVE_PATHS must trigger incremental rescan on unchanged HEAD');

  // Pre-seed sensitive_filter_version in index_meta so _purge_sensitive_index_paths is a no-op, proving 0 -> 1 runs index_repo rescan!
  const seedMeta = spawnSync(PY, ['-c', [
    'import sqlite3, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'import indexer',
    `db_p = indexer.get_db_path(${JSON.stringify(mirror)}, create_dir=False)`,
    'ver = str(indexer.SENSITIVE_FILTER_VERSION)',
    'con = sqlite3.connect(db_p)',
    'fp0 = con.execute("SELECT policy_fp FROM repo_heads WHERE repo=?", ("acme/tail",)).fetchone()[0]',
    'assert "\\"block_sensitive\\": false" in fp0, fp0',
    'with con:',
    '    con.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)", ("sensitive_filter_version", ver))',
    '    con.execute("INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)", ("sensitive_filter_version:acme", ver))',
    'con.close()',
  ].join('\n')], { env, encoding: 'utf8' });
  assert.equal(seedMeta.status, 0, seedMeta.stderr);

  const envBlockSens = { ...env, GITEA_BLOCK_SENSITIVE_PATHS: '1', GITEA_INDEX_EXTS: '+.json' };
  assert.equal(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '--build'], { env: envBlockSens, encoding: 'utf8' }).status, 0);
  const sensHidden = JSON.parse(spawnSync(PY, [INDEXER, '--mirror-root', mirror, '-o', 'acme', '-q', 'ToggleSensitivePolicyMarker204', '--json'], {
    env: envAllowSens, encoding: 'utf8',
  }).stdout);
  assert.equal(sensHidden.total, 0, 're-enabling GITEA_BLOCK_SENSITIVE_PATHS must incrementally rescan & purge sensitive rows even when index_meta is pre-stamped');

  // SA-05 / T-08: dsh-session-health.mjs --fix must honor explicit --dsh-home (never fall back to HOME/.dsh) and exit 1 on ENOTDIR
  const fakeHome = path.join(dir, 'fake-home-with-dsh');
  fs.mkdirSync(path.join(fakeHome, '.dsh', 'sessions'), { recursive: true });
  const badDshHome = path.join(dir, 'bad-dsh');
  fs.mkdirSync(badDshHome, { recursive: true });
  fs.writeFileSync(path.join(badDshHome, 'sessions'), 'not-a-directory\n');
  const dshFixBad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dsh-session-health.mjs'), '--dsh-home', badDshHome, '--fix', '--json'], {
    env: { ...env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: 'utf8',
  });
  assert.equal(dshFixBad.status, 1, `expected exit 1 on ENOTDIR sessions root, got ${dshFixBad.status}: ${dshFixBad.stderr}`);
  const dshFixReport = JSON.parse(dshFixBad.stdout);
  assert.equal(dshFixReport.dsh_home, badDshHome, 'explicit --dsh-home must never fall back to HOME/.dsh');
  assert.equal(dshFixReport.status, 'WARN');
  assert.equal(dshFixReport.sessions.scan_errors, 1, 'sessions.scan_errors must record ENOTDIR');

  // Also verify missing explicit --dsh-home stays anchored to badMissingHome rather than falling back to fakeHome/.dsh
  const missingExplicitHome = path.join(dir, 'missing-explicit-dsh');
  const dshMissingExplicit = JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dsh-session-health.mjs'), '--dsh-home', missingExplicitHome, '--json'], {
    env: { ...env, HOME: fakeHome, USERPROFILE: fakeHome }, encoding: 'utf8',
  }).stdout);
  assert.equal(dshMissingExplicit.dsh_home, missingExplicitHome, 'missing explicit --dsh-home must not fall back to HOME/.dsh');

  // T-02 + T-04 + SA-04: MCP search_code(mode="message") clipped subject full redaction, sync_mirror invalid repo types, & non-object arguments at both exported-handler and SDK protocol boundaries
  assert.deepEqual(srvMod._internal.buildSyncArgs({ repo: false }), ['--sync-only', '--json', '--repo=false']);
  assert.deepEqual(srvMod._internal.buildSyncArgs({ repo: null }), ['--sync-only', '--json', '--repo=null']);

  const { CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const directSrv = srvMod.createServer();
  const callHandler = directSrv._requestHandlers.get(CallToolRequestSchema.shape.method.value);
  for (const badTopArgs of [null, [], 'not-an-object', 42]) {
    for (const [fnName, fn] of [
      ['sync_mirror', srvMod.syncMirror],
      ['search_code', srvMod.searchCode],
      ['read_file', srvMod.readFile],
      ['search_docs', srvMod.searchDocs],
      ['list_repositories', srvMod.listRepositories],
    ]) {
      const appRes = await fn(badTopArgs);
      assert.equal(appRes.isError, true, `${fnName}(${JSON.stringify(badTopArgs)}) must return isError:true`);
      assert.match(appRes.text, /INVALID_ARGS/);
    }
    await assert.rejects(
      async () => callHandler({ method: 'tools/call', params: { name: 'sync_mirror', arguments: badTopArgs } }, {}),
      /invalid_type|Expected object|ZodError/i,
    );
  }

  await withStdioMcp(env, async (client) => {
    const msgRes = await client.callTool({ name: 'search_code', arguments: { query: 'CommitSubj64kNeedle', mode: 'message' } });
    const msgTxt = msgRes.content[0].text;
    assert.equal(msgRes.isError, undefined, msgTxt);
    assert.equal(msgTxt.includes('CommitSubj64kSecret'), false, '64KiB clipped commit subject leaked secret');
    assert.equal(msgTxt.includes('"password": "CommitSubj'), false, '64KiB clipped commit subject leaked partial secret prefix');
    assert.match(msgTxt, /已自动脱敏/);

    const midRes = await client.callTool({ name: 'search_code', arguments: { query: 'Subj65530Needle', mode: 'message' } });
    const midTxt = midRes.content[0].text;
    assert.equal(midTxt.includes('Subj65530WindowSecret'), false, '65,530-char commit subject leaked secret');
    assert.match(midTxt, /已自动脱敏/);

    for (const badRepo of [null, false, 0, [], {}, '../escape', 'acme/..']) {
      const syncBad = await client.callTool({ name: 'sync_mirror', arguments: { repo: badRepo } });
      assert.equal(syncBad.isError, true, `sync_mirror(repo=${JSON.stringify(badRepo)}) must fail closed`);
      assert.match(syncBad.content[0].text, /INVALID_REPO/);
    }
  });

  if (!IS_WIN) {
    // T-06 + SA-02: re-import scopes fetch to validated remote (ignoring unrelated remotes) & refuses --prune when upstream becomes empty even with stderr warnings
    const upEmpty = path.join(dir, 'up-empty');
    const mEmpty = path.join(dir, 'm-empty');
    fs.mkdirSync(upEmpty, { recursive: true });
    initRepoMain(upEmpty, env);
    fs.writeFileSync(path.join(upEmpty, 'README.md'), '# KeepMe\nKeepExistingRefToken\n');
    runGit(['-C', upEmpty, 'add', '.'], env);
    runGit(['-C', upEmpty, 'commit', '-qm', 'initial'], env);
    assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mEmpty, '--owner', 'local', upEmpty], {
      env, encoding: 'utf8',
    }).status, 0);

    const destBare = path.join(mEmpty, 'local', 'up-empty.git');
    // Unrelated broken remote on existing bare mirror must not be touched by scoped origin fetch
    runGit([`--git-dir=${destBare}`, 'remote', 'add', 'unrelated-broken', path.join(dir, 'does-not-exist.git')], env);
    assert.equal(spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mEmpty, '--owner', 'local', upEmpty], {
      env, encoding: 'utf8',
    }).status, 0, 're-import must scope fetch to origin rather than remote update across unrelated remotes');

    fs.rmSync(upEmpty, { recursive: true, force: true });
    fs.mkdirSync(upEmpty, { recursive: true });
    runGit(['init', '--bare', '-q', upEmpty], env);
    const warnEnv = {
      ...env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'transfer.unpackLimit',
      GIT_CONFIG_VALUE_0: '1',
      GIT_TRACE: '2',
    };
    const reimp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mEmpty, '--owner', 'local', upEmpty], {
      env: warnEnv, encoding: 'utf8',
    });
    assert.notEqual(reimp.status, 0, 're-import from emptied upstream must fail even when stderr has trace/warning output');
    assert.match(reimp.stderr, /IMPORT_ERROR: 上游仓库当前为空/);
    const keptRef = spawnSync('git', [`--git-dir=${destBare}`, 'show-ref', '--verify', 'refs/heads/main'], {
      env, encoding: 'utf8',
    });
    assert.equal(keptRef.status, 0, 'existing mirror refs/heads/main must not be pruned when upstream becomes empty');

    // SA-02 empty-snapshot rollback: pre-existing empty bare mirror updated from repo with unresolvable/tag-only HEAD rolls back fetched refs back to zero!
    const tagOnlyUp = path.join(dir, 'tag-only-up');
    const emptyPreMirror = path.join(dir, 'm-empty-pre');
    fs.mkdirSync(tagOnlyUp, { recursive: true });
    initRepoMain(tagOnlyUp, env);
    fs.writeFileSync(path.join(tagOnlyUp, 'README.md'), '# TagOnly\n');
    runGit(['-C', tagOnlyUp, 'add', '.'], env);
    runGit(['-C', tagOnlyUp, 'commit', '-qm', 'tag-commit'], env);
    runGit(['-C', tagOnlyUp, 'tag', 'v0.0.1'], env);
    const bareTagUp = path.join(dir, 'tag-only-bare.git');
    runGit(['clone', '-q', '--bare', tagOnlyUp, bareTagUp], env);
    runGit([`--git-dir=${bareTagUp}`, 'update-ref', '-d', 'refs/heads/main'], env);
    // Pre-create destination bare mirror with an initial local branch so snapshot has 1 ref,
    // then verify tag-only upstream fails specifically at HEAD convergence (`rc=1` + diagnostic) and rolls back cleanly.
    const preEmptyDest = path.join(emptyPreMirror, 'local', 'tag-only-bare.git');
    fs.mkdirSync(path.dirname(preEmptyDest), { recursive: true });
    runGit(['init', '--bare', '-q', preEmptyDest], env);
    const failHeadImp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', emptyPreMirror, '--owner', 'local', bareTagUp], {
      env, encoding: 'utf8',
    });
    assert.equal(failHeadImp.status, 1, `tag-only upstream without valid HEAD branch must exit 1, got ${failHeadImp.status}: ${failHeadImp.stderr}`);
    assert.match(
      `${failHeadImp.stdout}\n${failHeadImp.stderr}`,
      /IMPORT_HEAD_UNVERIFIED|HEAD|默认分支|branch/i,
      `expected HEAD verification diagnostic, got: ${failHeadImp.stdout} ${failHeadImp.stderr}`,
    );
    const leftoverRefs = spawnSync('git', [`--git-dir=${preEmptyDest}`, 'for-each-ref', '--format=%(refname)'], {
      env, encoding: 'utf8',
    }).stdout.trim();
    assert.equal(leftoverRefs, '', `empty-snapshot rollback must remove fetched tags/refs on HEAD validation failure, got: ${leftoverRefs}`);

    // Finding 3 + SA-01 (sync.sh & import-local.sh failed fetch rollback with symbolic refs):
    // non-atomic `remote update --prune` mutating/pruning direct & symbolic refs before exiting nonzero must restore exact direct & symbolic ref state!
    const syncRbDir = path.join(dir, 'sync-rb');
    const syncRbMirror = path.join(syncRbDir, 'mirror');
    const syncRbBin = path.join(syncRbDir, 'bin');
    fs.mkdirSync(syncRbBin, { recursive: true });
    const rbUp = path.join(syncRbDir, 'rb-up');
    fs.mkdirSync(rbUp, { recursive: true });
    initRepoMain(rbUp, env);
    fs.writeFileSync(path.join(rbUp, 'README.md'), '# SyncRb\n');
    runGit(['-C', rbUp, 'add', '.'], env);
    runGit(['-C', rbUp, 'commit', '-qm', 'c1'], env);
    const origMainOid = spawnSync('git', ['-C', rbUp, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();
    runGit(['-C', rbUp, 'branch', 'keep-branch', origMainOid], env);
    fs.writeFileSync(path.join(rbUp, 'README.md'), '# SyncRb v2\n');
    runGit(['-C', rbUp, 'add', '.'], env);
    runGit(['-C', rbUp, 'commit', '-qm', 'c2'], env);
    const newCommitOid = spawnSync('git', ['-C', rbUp, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();
    runGit(['-C', rbUp, 'update-ref', 'refs/heads/main', origMainOid], env);

    const rbMirrorBare = path.join(syncRbMirror, 'acme', 'rb.git');
    fs.mkdirSync(path.dirname(rbMirrorBare), { recursive: true });
    runGit(['clone', '-q', '--mirror', rbUp, rbMirrorBare], env);
    // Create single-hop, multi-hop chained (HEAD -> chain-a -> chain-b -> main), dangling chained (dang-a -> dang-b -> unborn), and pruned symbolic refs!
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/sym-keep', 'refs/heads/main'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/sym-pruned', 'refs/heads/keep-branch'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/chain-b', 'refs/heads/main'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/chain-a', 'refs/heads/chain-b'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/chain-a'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/dang-b', 'refs/heads/unborn-branch'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/dang-a', 'refs/heads/dang-b'], env);
    fs.symlinkSync('refs/heads/partial-new', path.join(rbMirrorBare, 'refs', 'heads', 'legacy-os-sym'));
    fs.writeFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'tab-sym'), 'ref:\trefs/heads/partial-new\n');
    fs.writeFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'nospace-sym'), 'ref:refs/heads/partial-new\r\n');
    // Ensure newCommitOid exists in rbMirrorBare object store so partial ref mutation succeeds before fetch fails
    runGit(['-C', rbUp, 'push', '-q', rbMirrorBare, `${newCommitOid}:refs/tags/temp-obj`], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'update-ref', '-d', 'refs/tags/temp-obj'], env);

    const realGitPath = spawnSync('which', ['git'], { env, encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(syncRbBin, 'ssh'), '#!/bin/sh\nprintf "/srv/git/acme/rb.git\\n"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(syncRbBin, 'git'), [
      '#!/bin/sh',
      'gitdir=""',
      'for a in "$@"; do case "$a" in --git-dir=*) gitdir="${a#--git-dir=}" ;; esac; done',
      'case " $* " in',
      '  *" ls-remote -- origin "*)',
      `    printf '%s\\trefs/heads/main\\n' "${newCommitOid}"`,
      '    exit 0 ;;',
      '  *" remote update --prune "*)',
      `    "${realGitPath}" --git-dir="$gitdir" update-ref --no-deref refs/heads/main "${newCommitOid}"`,
      `    "${realGitPath}" --git-dir="$gitdir" update-ref --no-deref -d refs/heads/keep-branch`,
      `    "${realGitPath}" --git-dir="$gitdir" update-ref --no-deref -d refs/heads/sym-pruned`,
      `    "${realGitPath}" --git-dir="$gitdir" symbolic-ref HEAD refs/heads/main`,
      `    "${realGitPath}" --git-dir="$gitdir" symbolic-ref refs/heads/chain-a refs/heads/main`,
      `    "${realGitPath}" --git-dir="$gitdir" symbolic-ref refs/heads/dang-a refs/heads/unborn-branch`,
      `    "${realGitPath}" --git-dir="$gitdir" update-ref refs/heads/partial-new "${newCommitOid}"`,
      `    "${realGitPath}" --git-dir="$gitdir" symbolic-ref refs/heads/partial-sym refs/heads/main`,
      '    echo "fatal: simulated mid-fetch disconnect" >&2',
      '    exit 1 ;;',
      '  *" update-ref "*)',
      '    [ "${FAIL_SYNC_RB_UPDATE_REF:-0}" = "1" ] && exit 1',
      `    exec "${realGitPath}" "$@" ;;`,
      'esac',
      `exec "${realGitPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });

    const noopPyBin = path.join(syncRbBin, 'noop-python');
    fs.writeFileSync(noopPyBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const syncRbEnv = {
      ...env,
      PATH: `${syncRbBin}${path.delimiter}${env.PATH || process.env.PATH}`,
      GITEA_MIRROR_ROOT: syncRbMirror,
      GITEA_OWNERS: 'acme',
      GITQ_JOBS: '1',
      GITQ_PYTHON: noopPyBin,
    };
    const syncFailRb = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'rb'], {
      env: syncRbEnv, encoding: 'utf8',
    });
    const syncFailRbOut = `${syncFailRb.stdout}\n${syncFailRb.stderr}`;
    assert.equal(syncFailRb.status, 1, `failed remote update --prune must exit 1, got ${syncFailRb.status}: ${syncFailRbOut}`);
    assert.match(syncFailRbOut, /FAIL fetch rb ::/);
    assert.doesNotMatch(syncFailRbOut, /ROLLBACK_FAILED/, syncFailRbOut);
    const restoredMain = spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();
    const restoredKeep = spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'rev-parse', 'refs/heads/keep-branch'], { env, encoding: 'utf8' }).stdout.trim();
    for (const mustExistRel of ['sym-keep', 'sym-pruned', 'chain-a', 'chain-b', 'dang-a', 'dang-b']) {
      assert.equal(fs.existsSync(path.join(rbMirrorBare, 'refs', 'heads', mustExistRel)), true, `missing restored ref ${mustExistRel}`);
    }
    const symKeepTarget = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'sym-keep'), 'utf8').trim();
    const symPrunedTarget = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'sym-pruned'), 'utf8').trim();
    const headRaw = fs.readFileSync(path.join(rbMirrorBare, 'HEAD'), 'utf8').trim();
    const chainARaw = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'chain-a'), 'utf8').trim();
    const chainBRaw = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'chain-b'), 'utf8').trim();
    const dangARaw = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'dang-a'), 'utf8').trim();
    const dangBRaw = fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'dang-b'), 'utf8').trim();
    const partialCheck = spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'show-ref', '--verify', '--quiet', 'refs/heads/partial-new'], { env, encoding: 'utf8' });
    const partialSymCheck = spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'symbolic-ref', '-q', 'refs/heads/partial-sym'], { env, encoding: 'utf8' });
    assert.equal(restoredMain, origMainOid, 'failed remote update --prune must roll back refs/heads/main to pre-fetch OID even when symref points to it');
    assert.equal(restoredKeep, origMainOid, 'failed remote update --prune must restore pruned refs/heads/keep-branch');
    assert.equal(symKeepTarget, 'ref: refs/heads/main');
    assert.equal(symPrunedTarget, 'ref: refs/heads/keep-branch');
    assert.equal(headRaw, 'ref: refs/heads/chain-a', 'chained HEAD -> chain-a must not be flattened');
    assert.equal(chainARaw, 'ref: refs/heads/chain-b', 'chained chain-a -> chain-b must not be flattened');
    assert.equal(chainBRaw, 'ref: refs/heads/main');
    assert.equal(dangARaw, 'ref: refs/heads/dang-b', 'dangling chain dang-a -> dang-b must not be flattened');
    assert.equal(dangBRaw, 'ref: refs/heads/unborn-branch');
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/legacy-os-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/heads/partial-new',
      'dangling OS-symlink symref temporarily resolved during failed fetch must survive rollback',
    );
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/tab-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/heads/partial-new',
      'dangling tab-delimited ref:\\t... symref temporarily resolved during failed fetch must survive rollback',
    );
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${rbMirrorBare}`, 'symbolic-ref', 'refs/heads/nospace-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/heads/partial-new',
      'dangling ref:... (no space) symref temporarily resolved during failed fetch must survive rollback',
    );
    assert.equal(partialCheck.status !== 0, true, 'failed remote update --prune must delete newly created refs/heads/partial-new');
    assert.equal(partialSymCheck.status !== 0, true, 'failed remote update --prune must delete newly created symbolic ref without deleting target');

    // Verify ROLLBACK_FAILED surfaces on both quiet (stderr) and non-quiet (stdout) sync runs
    const syncFailRbBroken = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'rb'], {
      env: { ...syncRbEnv, FAIL_SYNC_RB_UPDATE_REF: '1' }, encoding: 'utf8',
    });
    assert.equal(syncFailRbBroken.status, 1);
    assert.match(syncFailRbBroken.stdout, /ROLLBACK_FAILED/);

    // SA-01a: (1) fresh empty files-backend mirror update via import-local.sh & sync.sh, and
    // (2) rollback when failed remote update --prune deletes the LAST direct ref (leaving 0 resolved refs)
    const emptyUp = path.join(syncRbDir, 'empty-up.git');
    runGit(['init', '--bare', '-q', emptyUp], env);
    const emptyFilesImpMirror = path.join(syncRbDir, 'empty-files-imp');
    const emptyFilesDest = path.join(emptyFilesImpMirror, 'local', 'rb-up.git');
    fs.mkdirSync(path.dirname(emptyFilesDest), { recursive: true });
    runGit(['init', '--bare', '-q', emptyFilesDest], env);
    runGit([`--git-dir=${emptyFilesDest}`, 'remote', 'add', 'origin', rbUp], env);
    const impEmptyFilesOk = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', emptyFilesImpMirror, '--owner', 'local', rbUp], {
      env, encoding: 'utf8',
    });
    assert.equal(impEmptyFilesOk.status, 0, `empty files mirror import failed: ${impEmptyFilesOk.stderr}`);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${emptyFilesDest}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);

    // SA-01 sibling defect (RC13): when `find` fails during loose-ref enumeration, both sync.sh and import-local.sh must fail closed BEFORE fetch/prune (and fail rollback if post-fetch enumeration fails) so dangling symrefs are never silently dropped!
    const failFindBin = path.join(syncRbDir, 'bin-fail-find');
    fs.mkdirSync(failFindBin, { recursive: true });
    fs.writeFileSync(path.join(failFindBin, 'find'), '#!/bin/sh\necho "find: simulated permission denied" >&2\nexit 1\n', { mode: 0o755 });
    const failFindEnv = { ...syncRbEnv, PATH: `${failFindBin}${path.delimiter}${syncRbEnv.PATH}` };
    const failFindSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'rb'], {
      env: failFindEnv, encoding: 'utf8',
    });
    const failFindSyncOut = `${failFindSync.stdout}\n${failFindSync.stderr}`;
    assert.equal(failFindSync.status, 1, failFindSyncOut);
    assert.match(failFindSyncOut, /HEAD_UNVERIFIED_LOCAL_SNAPSHOT/);
    assert.equal(fs.readFileSync(path.join(rbMirrorBare, 'refs', 'heads', 'dang-a'), 'utf8').trim(), 'ref: refs/heads/dang-b');

    const failFindImpEnv = { ...env, PATH: `${failFindBin}${path.delimiter}${env.PATH || process.env.PATH}` };
    const failFindImp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', emptyFilesImpMirror, '--owner', 'local', rbUp], {
      env: failFindImpEnv, encoding: 'utf8',
    });
    assert.notEqual(failFindImp.status, 0);
    assert.match(failFindImp.stderr, /IMPORT_ERROR: 无法读取现有裸镜像引用快照/);

    const lastRefBin = path.join(syncRbDir, 'bin-last-ref');
    fs.mkdirSync(lastRefBin, { recursive: true });
    const lastRefStub = path.join(lastRefBin, 'git');
    fs.writeFileSync(lastRefStub, [
      '#!/usr/bin/env bash',
      'for ((i=1; i<=$#; i++)); do',
      '  if [ "${!i}" = "remote" ]; then',
      '    next=$((i+1))',
      '    if [ "${!next:-}" = "update" ]; then',
      '      gitdir=""',
      '      for arg in "$@"; do',
      '        case "$arg" in --git-dir=*) gitdir="${arg#--git-dir=}" ;; esac',
      '      done',
      `      "${realGitPath}" --git-dir="$gitdir" update-ref -d refs/heads/main`,
      '      echo "fatal: simulated abort after pruning last direct ref" >&2',
      '      exit 128',
      '    fi',
      '  fi',
      'done',
      `exec "${realGitPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    const lastRefMirror = path.join(syncRbDir, 'last-ref-mirror');
    const lastRefBare = path.join(lastRefMirror, 'acme', 'single.git');
    fs.mkdirSync(path.dirname(lastRefBare), { recursive: true });
    runGit(['init', '--bare', '-q', lastRefBare], env);
    runGit([`--git-dir=${lastRefBare}`, 'remote', 'add', '--mirror=fetch', 'origin', rbUp], env);
    runGit([`--git-dir=${lastRefBare}`, 'fetch', '-q', rbUp, `${origMainOid}:refs/heads/main`], env);
    runGit([`--git-dir=${lastRefBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
    const lastRefSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'single'], {
      env: { ...syncRbEnv, PATH: `${lastRefBin}${path.delimiter}${env.PATH || process.env.PATH}`, GITEA_MIRROR_ROOT: lastRefMirror },
      encoding: 'utf8',
    });
    const lastRefOut = `${lastRefSync.stdout}\n${lastRefSync.stderr}`;
    assert.equal(lastRefSync.status, 1, lastRefOut);
    assert.doesNotMatch(lastRefOut, /ROLLBACK_FAILED/, lastRefOut);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${lastRefBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    assert.equal(fs.readFileSync(path.join(lastRefBare, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/main');

    // SA-01c: >5,001 advertised branches (>350 KiB ls-remote output) must not trigger SIGPIPE (141) under pipefail
    const manyUp = path.join(syncRbDir, 'many-up.git');
    runGit(['init', '--bare', '-q', manyUp], env);
    runGit(['-C', rbUp, 'push', '-q', manyUp, `${newCommitOid}:refs/heads/main`], env);
    runGit([`--git-dir=${manyUp}`, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
    const bulkLines = [];
    for (let bi = 1; bi <= 5005; bi++) {
      bulkLines.push(`create refs/heads/branch-bulk-${String(bi).padStart(5, '0')}-padding-segment ${newCommitOid}`);
    }
    const bulkCreate = spawnSync(realGitPath, [`--git-dir=${manyUp}`, 'update-ref', '--stdin'], {
      env, input: `${bulkLines.join('\n')}\n`, encoding: 'utf8',
    });
    assert.equal(bulkCreate.status, 0, bulkCreate.stderr);
    const manyImpMirror = path.join(syncRbDir, 'many-imp-mirror');
    const manyImpDest = path.join(manyImpMirror, 'local', 'many-up.git');
    fs.mkdirSync(path.dirname(manyImpDest), { recursive: true });
    runGit(['init', '--bare', '-q', manyImpDest], env);
    runGit([`--git-dir=${manyImpDest}`, 'remote', 'add', 'origin', manyUp], env);
    runGit([`--git-dir=${manyImpDest}`, 'fetch', '-q', rbUp, `${origMainOid}:refs/heads/main`], env);
    runGit([`--git-dir=${manyImpDest}`, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
    const manyImpRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', manyImpMirror, '--owner', 'local', manyUp], {
      env, encoding: 'utf8',
    });
    assert.equal(manyImpRes.status, 0, `5005-branch import must not fail with SIGPIPE empty-upstream error: ${manyImpRes.stderr}`);
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${manyImpDest}`, 'rev-parse', 'refs/heads/branch-bulk-05005-padding-segment'], { env, encoding: 'utf8' }).stdout.trim(),
      newCommitOid,
    );
    const manySyncMirror = path.join(syncRbDir, 'many-sync-mirror');
    const manySyncDest = path.join(manySyncMirror, 'acme', 'many.git');
    fs.mkdirSync(path.dirname(manySyncDest), { recursive: true });
    runGit(['init', '--bare', '-q', manySyncDest], env);
    runGit([`--git-dir=${manySyncDest}`, 'remote', 'add', '--mirror=fetch', 'origin', manyUp], env);
    runGit([`--git-dir=${manySyncDest}`, 'fetch', '-q', rbUp, `${origMainOid}:refs/heads/main`], env);
    runGit([`--git-dir=${manySyncDest}`, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
    const manySyncOk = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'many'], {
      env: { ...env, GITEA_MIRROR_ROOT: manySyncMirror, GITEA_OWNERS: 'acme', GITQ_JOBS: '1', GITQ_PYTHON: noopPyBin },
      encoding: 'utf8',
    });
    assert.equal(manySyncOk.status, 0, `5005-branch sync must not fail with SIGPIPE: ${manySyncOk.stdout}\n${manySyncOk.stderr}`);
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${manySyncDest}`, 'rev-parse', 'refs/heads/branch-bulk-05005-padding-segment'], { env, encoding: 'utf8' }).stdout.trim(),
      newCommitOid,
    );

    // Also verify import-local.sh preserves & restores multi-hop chained + dangling symbolic refs on failed HEAD validation!
    const impSymMirror = path.join(syncRbDir, 'imp-sym-mirror');
    const impSymDest = path.join(impSymMirror, 'local', 'tag-only-bare.git');
    fs.mkdirSync(path.dirname(impSymDest), { recursive: true });
    runGit(['clone', '-q', '--mirror', rbUp, impSymDest], env);
    runGit([`--git-dir=${impSymDest}`, 'remote', 'set-url', 'origin', bareTagUp], env);
    runGit([`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-b', 'refs/heads/main'], env);
    runGit([`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-a', 'refs/heads/imp-b'], env);
    runGit([`--git-dir=${impSymDest}`, 'symbolic-ref', 'HEAD', 'refs/heads/imp-a'], env);
    runGit([`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-dang-b', 'refs/heads/missing-ref'], env);
    runGit([`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-dang-a', 'refs/heads/imp-dang-b'], env);
    fs.symlinkSync('refs/tags/v0.0.1', path.join(impSymDest, 'refs', 'heads', 'imp-os-sym'));
    fs.writeFileSync(path.join(impSymDest, 'refs', 'heads', 'imp-tab-sym'), 'ref:\trefs/tags/v0.0.1\n');
    fs.writeFileSync(path.join(impSymDest, 'refs', 'heads', 'imp-nospace-sym'), 'ref:refs/tags/v0.0.1\r\n');
    const impSymFail = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', impSymMirror, '--owner', 'local', bareTagUp], {
      env, encoding: 'utf8',
    });
    assert.notEqual(impSymFail.status, 0);
    assert.doesNotMatch(impSymFail.stderr, /IMPORT_ROLLBACK_FAILED/, impSymFail.stderr);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${impSymDest}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    assert.equal(fs.readFileSync(path.join(impSymDest, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/imp-a');
    assert.equal(fs.readFileSync(path.join(impSymDest, 'refs', 'heads', 'imp-a'), 'utf8').trim(), 'ref: refs/heads/imp-b');
    assert.equal(fs.readFileSync(path.join(impSymDest, 'refs', 'heads', 'imp-b'), 'utf8').trim(), 'ref: refs/heads/main');
    assert.equal(fs.readFileSync(path.join(impSymDest, 'refs', 'heads', 'imp-dang-a'), 'utf8').trim(), 'ref: refs/heads/imp-dang-b');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${impSymDest}`, 'show-ref', '--verify', '--quiet', 'refs/tags/v0.0.1'], { env, encoding: 'utf8' }).status, 0);
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-os-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/tags/v0.0.1',
      'dangling OS-symlink symref temporarily resolved during failed import must survive rollback',
    );
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-tab-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/tags/v0.0.1',
      'dangling ref:\\t... symref temporarily resolved during failed import must survive rollback',
    );
    assert.equal(
      spawnSync(realGitPath, [`--git-dir=${impSymDest}`, 'symbolic-ref', 'refs/heads/imp-nospace-sym'], { env, encoding: 'utf8' }).stdout.trim(),
      'refs/tags/v0.0.1',
      'dangling ref:... (no space) symref temporarily resolved during failed import must survive rollback',
    );

    // RC14 fail-closed awk inside _restore_mirror_refs & _restore_import_refs (where errexit is disabled under `if !`)
    const realAwkPath = spawnSync('which', ['awk'], { env, encoding: 'utf8' }).stdout.trim();
    const failAwkBin = path.join(syncRbDir, 'bin-fail-awk');
    fs.mkdirSync(failAwkBin, { recursive: true });
    fs.writeFileSync(path.join(failAwkBin, 'awk'), [
      '#!/bin/sh',
      'case "$*" in',
      '  *snap_kind*) exit 2 ;;',
      'esac',
      `exec "${realAwkPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    const failAwkSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'rb'], {
      env: { ...syncRbEnv, PATH: `${failAwkBin}${path.delimiter}${syncRbEnv.PATH}` },
      encoding: 'utf8',
    });
    assert.equal(failAwkSync.status, 1);
    assert.match(`${failAwkSync.stdout}\n${failAwkSync.stderr}`, /ROLLBACK_FAILED/);
    // Restore clean rbMirrorBare state after intentionally broken rollback test
    runGit([`--git-dir=${rbMirrorBare}`, 'update-ref', '-d', 'refs/heads/partial-new'], env);
    runGit([`--git-dir=${rbMirrorBare}`, 'update-ref', '--no-deref', '-d', 'refs/heads/partial-sym'], env);

    const failAwkImp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', impSymMirror, '--owner', 'local', bareTagUp], {
      env: { ...env, PATH: `${failAwkBin}${path.delimiter}${env.PATH || process.env.PATH}` },
      encoding: 'utf8',
    });
    assert.notEqual(failAwkImp.status, 0);
    assert.match(failAwkImp.stderr, /IMPORT_ROLLBACK_FAILED/);

    // RC15/RC16 SA-03: pre-created bare mirror (without `origin`, and with previously-fetched ordinary `origin` + duplicate `mirror=false` entries)
    // imported via import-local.sh must migrate cleanly, advance on subsequent sync.sh -r, and roll back `config` untouched on failed import!
    const advUp = path.join(syncRbDir, 'adv');
    fs.mkdirSync(advUp, { recursive: true });
    initRepoMain(advUp, env);
    fs.writeFileSync(path.join(advUp, 'README.md'), '# Adv v1\n');
    runGit(['-C', advUp, 'add', '.'], env);
    runGit(['-C', advUp, 'commit', '-qm', 'adv-c1'], env);
    const advC1 = spawnSync(realGitPath, ['-C', advUp, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();
    const advMirrorA = path.join(syncRbDir, 'adv-mirror-no-origin');
    const advBareA = path.join(advMirrorA, 'acme', 'adv.git');
    fs.mkdirSync(path.dirname(advBareA), { recursive: true });
    runGit(['init', '--bare', '-q', advBareA], env);
    // Partial [remote "origin"] section without `url` must also migrate cleanly without `remote add` rc=3!
    runGit([`--git-dir=${advBareA}`, 'config', 'remote.origin.mirror', 'false'], env);
    const advMirrorB = path.join(syncRbDir, 'adv-mirror-plain-origin');
    const advBareB = path.join(advMirrorB, 'acme', 'adv.git');
    fs.mkdirSync(path.dirname(advBareB), { recursive: true });
    runGit(['init', '--bare', '-q', advBareB], env);
    runGit([`--git-dir=${advBareB}`, 'remote', 'add', '--no-tags', 'origin', advUp], env);
    // Previously-fetched tracking ref + tracking HEAD symref + local main + duplicate remote.origin.mirror=false entries (RC16 Subcases 1 & 2)
    runGit([`--git-dir=${advBareB}`, 'fetch', '-q', 'origin'], env);
    runGit([`--git-dir=${advBareB}`, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], env);
    runGit([`--git-dir=${advBareB}`, 'update-ref', 'refs/heads/main', advC1], env);
    runGit([`--git-dir=${advBareB}`, 'config', '--add', 'remote.origin.mirror', 'false'], env);
    runGit([`--git-dir=${advBareB}`, 'config', '--add', 'remote.origin.mirror', 'false'], env);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${advBareB}`, 'rev-parse', 'refs/remotes/origin/main'], { env, encoding: 'utf8' }).stdout.trim(), advC1);

    fs.writeFileSync(path.join(advUp, 'README.md'), '# Adv v2\n');
    runGit(['-C', advUp, 'add', '.'], env);
    runGit(['-C', advUp, 'commit', '-qm', 'adv-c2'], env);
    const advC2 = spawnSync(realGitPath, ['-C', advUp, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();

    for (const mRoot of [advMirrorA, advMirrorB]) {
      const impAdv = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', mRoot, '--owner', 'acme', advUp], {
        env, encoding: 'utf8',
      });
      assert.equal(impAdv.status, 0, impAdv.stderr);
    }
    assert.equal(spawnSync(realGitPath, [`--git-dir=${advBareA}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), advC2);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${advBareB}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), advC2);
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${advBareB}`, 'show-ref', '--verify', '--quiet', 'refs/remotes/origin/main'], { env, encoding: 'utf8' }).status, 0);
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${advBareB}`, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], { env, encoding: 'utf8' }).status, 0);

    fs.writeFileSync(path.join(advUp, 'README.md'), '# Adv v3\n');
    runGit(['-C', advUp, 'add', '.'], env);
    runGit(['-C', advUp, 'commit', '-qm', 'adv-c3'], env);
    const advC3 = spawnSync(realGitPath, ['-C', advUp, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim();
    for (const [mRoot, barePath] of [[advMirrorA, advBareA], [advMirrorB, advBareB]]) {
      const syncAdv = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'adv'], {
        env: { ...env, GITEA_MIRROR_ROOT: mRoot, GITEA_OWNERS: 'acme', GITQ_JOBS: '1', GITQ_PYTHON: noopPyBin },
        encoding: 'utf8',
      });
      assert.equal(syncAdv.status, 0, `scheduled sync after import-local must succeed: ${syncAdv.stdout}\n${syncAdv.stderr}`);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${barePath}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), advC3);
    }

    // RC16 Subcase 2: failed import-local.sh must restore `$dest/config` verbatim so fetch policy is never left mutated!
    const cfgRbMirror = path.join(syncRbDir, 'cfg-rb-mirror');
    const cfgRbBare = path.join(cfgRbMirror, 'acme', 'tag-only-bare.git');
    fs.mkdirSync(path.dirname(cfgRbBare), { recursive: true });
    runGit(['init', '--bare', '-q', cfgRbBare], env);
    runGit(['-C', advUp, 'push', '-q', cfgRbBare, `${advC1}:refs/heads/main`], env);
    runGit([`--git-dir=${cfgRbBare}`, 'remote', 'add', 'origin', bareTagUp], env);
    runGit([`--git-dir=${cfgRbBare}`, 'config', '--add', 'remote.origin.mirror', 'false'], env);
    runGit([`--git-dir=${cfgRbBare}`, 'config', '--add', 'remote.origin.mirror', 'false'], env);
    const origCfgRaw = fs.readFileSync(path.join(cfgRbBare, 'config'), 'utf8');
    const cfgRbFail = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', cfgRbMirror, '--owner', 'acme', bareTagUp], {
      env, encoding: 'utf8',
    });
    assert.notEqual(cfgRbFail.status, 0);
    assert.doesNotMatch(cfgRbFail.stderr, /IMPORT_ROLLBACK_FAILED/, cfgRbFail.stderr);
    assert.equal(fs.readFileSync(path.join(cfgRbBare, 'config'), 'utf8'), origCfgRaw, 'failed import must restore bare mirror config verbatim');
    assert.equal(spawnSync(realGitPath, [`--git-dir=${cfgRbBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), advC1);

    // RC17 signal cancellation: SIGTERM arriving right after `fetch --prune` / `remote update --prune` (before HEAD validation)
    // must restore config, direct/tracking refs, and symbolic refs on BOTH import-local.sh and sync.sh without leaking temp snapshots!
    const sigGitBin = path.join(syncRbDir, 'bin-sigterm-git');
    const sigTmpDir = path.join(syncRbDir, 'tmp-sigterm');
    const impPidFile = path.join(syncRbDir, 'imp-shell.pid');
    fs.mkdirSync(sigGitBin, { recursive: true });
    fs.mkdirSync(sigTmpDir, { recursive: true });
    fs.writeFileSync(path.join(sigGitBin, 'git'), [
      '#!/bin/sh',
      'case " $* " in',
      '  *" fetch --prune "*)',
      `    "${realGitPath}" "$@"`,
      '    rc=$?',
      '    if [ -n "${IMP_PID_FILE:-}" ] && [ -f "$IMP_PID_FILE" ]; then',
      '      kill -TERM "$(cat "$IMP_PID_FILE")" 2>/dev/null || true',
      '    fi',
      '    exit "$rc" ;;',
      '  *" remote update --prune"*)',
      `    "${realGitPath}" "$@"`,
      '    rc=$?',
      '    if [ -n "${GTS_PID_FILE:-}" ] && [ -f "$GTS_PID_FILE" ]; then',
      '      kill -TERM "$(cat "$GTS_PID_FILE")" 2>/dev/null || true',
      '      exit "$rc"',
      '    fi',
      '    if [ -n "${MCP_PRUNED_MARKER:-}" ]; then',
      '      echo pruned > "$MCP_PRUNED_MARKER"',
      '      exit "$rc"',
      '    fi',
      '    cur=$$',
      '    worker_pid=""',
      '    while [ -n "$cur" ] && [ "$cur" -gt 1 ] 2>/dev/null; do',
      '      pp=$(ps -o ppid= -p "$cur" 2>/dev/null | tr -d " ")',
      '      pcomm=$(ps -o comm= -p "${pp:-0}" 2>/dev/null | tr -d " ")',
      '      case "$pcomm" in',
      '        *xargs*) worker_pid="$cur"; break ;;',
      '      esac',
      '      cur="$pp"',
      '    done',
      '    if [ -n "$worker_pid" ]; then',
      '      kill -TERM "$worker_pid" 2>/dev/null || true',
      '    fi',
      '    exit "$rc" ;;',
      '  *" ls-remote --symref "*)',
      '    if [ -n "${MCP_PRUNED_MARKER:-}" ] && [ -f "$MCP_PRUNED_MARKER" ]; then',
      '      sleep 2',
      '    fi',
      `    exec "${realGitPath}" "$@" ;;`,
      '  *" clone --mirror "*)',
      '    if [ -n "${CLONE_TAG_ONLY_UP:-}" ]; then',
      '      dest=""',
      '      for arg in "$@"; do dest="$arg"; done',
      `      "${realGitPath}" clone --mirror -q "$CLONE_TAG_ONLY_UP" "$dest"`,
      '      rc=$?',
      '      if [ "${SIG_AFTER_CLONE:-0}" = "1" ]; then',
      '        cur=$$',
      '        worker_pid=""',
      '        while [ -n "$cur" ] && [ "$cur" -gt 1 ] 2>/dev/null; do',
      '          pp=$(ps -o ppid= -p "$cur" 2>/dev/null | tr -d " ")',
      '          pcomm=$(ps -o comm= -p "${pp:-0}" 2>/dev/null | tr -d " ")',
      '          case "$pcomm" in',
      '            *xargs*) worker_pid="$cur"; break ;;',
      '          esac',
      '          cur="$pp"',
      '        done',
      '        if [ -n "$worker_pid" ]; then',
      '          kill -TERM "$worker_pid" 2>/dev/null || true',
      '        fi',
      '      fi',
      '      exit "$rc"',
      '    fi',
      `    exec "${realGitPath}" "$@" ;;`,
      'esac',
      `exec "${realGitPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });

    const sigImpMirror = path.join(syncRbDir, 'sig-imp-mirror');
    const sigImpBare = path.join(sigImpMirror, 'acme', 'tag-only-bare.git');
    fs.mkdirSync(path.dirname(sigImpBare), { recursive: true });
    runGit(['init', '--bare', '-q', sigImpBare], env);
    runGit([`--git-dir=${sigImpBare}`, 'remote', 'add', '--no-tags', 'origin', advUp], env);
    runGit([`--git-dir=${sigImpBare}`, 'fetch', '-q', 'origin'], env);
    runGit([`--git-dir=${sigImpBare}`, 'remote', 'set-url', 'origin', bareTagUp], env);
    runGit([`--git-dir=${sigImpBare}`, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], env);
    runGit([`--git-dir=${sigImpBare}`, 'update-ref', 'refs/heads/main', advC3], env);
    runGit([`--git-dir=${sigImpBare}`, 'symbolic-ref', 'refs/heads/sym-keep', 'refs/heads/main'], env);
    runGit([`--git-dir=${sigImpBare}`, 'symbolic-ref', 'refs/heads/dang-keep', 'refs/heads/missing-branch'], env);
    runGit([`--git-dir=${sigImpBare}`, 'config', '--add', 'remote.origin.mirror', 'false'], env);
    const sigImpOrigCfg = fs.readFileSync(path.join(sigImpBare, 'config'), 'utf8');
    const sigImpRes = spawnSync('bash', [
      '-c',
      'echo $$ > "$IMP_PID_FILE"; exec bash "$1" --no-index --mirror-root "$2" --owner acme "$3"',
      '_',
      path.join(ROOT, 'scripts', 'import-local.sh'),
      sigImpMirror,
      bareTagUp,
    ], {
      env: { ...env, PATH: `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`, IMP_PID_FILE: impPidFile, TMPDIR: sigTmpDir },
      encoding: 'utf8',
    });
    assert.ok(sigImpRes.status === 143 || sigImpRes.signal === 'SIGTERM', `expected SIGTERM exit 143, got status=${sigImpRes.status} signal=${sigImpRes.signal}`);
    assert.doesNotMatch(`${sigImpRes.stdout}\n${sigImpRes.stderr}`, /IMPORT_ROLLBACK_FAILED/);
    assert.equal(fs.readFileSync(path.join(sigImpBare, 'config'), 'utf8'), sigImpOrigCfg, 'SIGTERM after fetch --prune must restore bare mirror config verbatim');
    assert.equal(spawnSync(realGitPath, [`--git-dir=${sigImpBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), advC3);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${sigImpBare}`, 'rev-parse', 'refs/remotes/origin/main'], { env, encoding: 'utf8' }).stdout.trim(), advC3);
    assert.equal(fs.readFileSync(path.join(sigImpBare, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8').trim(), 'ref: refs/remotes/origin/main');
    assert.equal(fs.readFileSync(path.join(sigImpBare, 'refs', 'heads', 'sym-keep'), 'utf8').trim(), 'ref: refs/heads/main');
    assert.equal(fs.readFileSync(path.join(sigImpBare, 'refs', 'heads', 'dang-keep'), 'utf8').trim(), 'ref: refs/heads/missing-branch');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${sigImpBare}`, 'show-ref', '--verify', '--quiet', 'refs/tags/v0.0.1'], { env, encoding: 'utf8' }).status, 0);
    assert.deepEqual(fs.readdirSync(sigTmpDir), [], 'SIGTERM cleanup must leave zero temp snapshot files in TMPDIR');

    const sigSyncMirror = path.join(syncRbDir, 'sig-sync-mirror');
    const sigSyncBare = path.join(sigSyncMirror, 'acme', 'sig-rb.git');
    fs.mkdirSync(path.dirname(sigSyncBare), { recursive: true });
    runGit(['init', '--bare', '-q', sigSyncBare], env);
    runGit([`--git-dir=${sigSyncBare}`, 'remote', 'add', '--mirror=fetch', 'origin', rbUp], env);
    runGit([`--git-dir=${sigSyncBare}`, 'fetch', '-q', rbUp, '+refs/*:refs/*'], env);
    runGit([`--git-dir=${sigSyncBare}`, 'symbolic-ref', 'refs/heads/chain-b', 'refs/heads/main'], env);
    runGit([`--git-dir=${sigSyncBare}`, 'symbolic-ref', 'refs/heads/chain-a', 'refs/heads/chain-b'], env);
    runGit([`--git-dir=${sigSyncBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/chain-a'], env);
    runGit([`--git-dir=${sigSyncBare}`, 'symbolic-ref', 'refs/heads/dang-a', 'refs/heads/unborn-branch'], env);
    runGit([`--git-dir=${sigSyncBare}`, 'remote', 'set-url', 'origin', bareTagUp], env);
    const sigSyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'sig-rb'], {
      env: { ...env, PATH: `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`, GITEA_MIRROR_ROOT: sigSyncMirror, GITEA_OWNERS: 'acme', GITQ_JOBS: '1', GITQ_PYTHON: noopPyBin },
      encoding: 'utf8',
    });
    const sigSyncOut = `${sigSyncRes.stdout}\n${sigSyncRes.stderr}`;
    assert.notEqual(sigSyncRes.status, 0, sigSyncOut);
    assert.doesNotMatch(sigSyncOut, /ROLLBACK_FAILED/, sigSyncOut);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${sigSyncBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    assert.equal(fs.readFileSync(path.join(sigSyncBare, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/chain-a');
    assert.equal(fs.readFileSync(path.join(sigSyncBare, 'refs', 'heads', 'chain-a'), 'utf8').trim(), 'ref: refs/heads/chain-b');
    assert.equal(fs.readFileSync(path.join(sigSyncBare, 'refs', 'heads', 'dang-a'), 'utf8').trim(), 'ref: refs/heads/unborn-branch');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${sigSyncBare}`, 'show-ref', '--verify', '--quiet', 'refs/tags/v0.0.1'], { env, encoding: 'utf8' }).status, 0);

    // RC18/RC19 entrypoint & clone closure:
    // (a) standalone `gts --sync-only` SIGTERM cancellation must wait for worker rollback instead of immediate SIGKILL;
    // (b) MCP `syncMirror` AbortController cancellation must send SIGTERM first and wait for rollback;
    // (c) new `[clone]` in `sync.sh` must remove unverified bare repo on BOTH post-clone SIGTERM and HEAD validation failure!
    const gtsPidFile = path.join(syncRbDir, 'gts-cli.pid');
    const gtsSigMirror = path.join(syncRbDir, 'sig-gts-mirror');
    const gtsSigBare = path.join(gtsSigMirror, 'acme', 'gts-rb.git');
    fs.mkdirSync(path.dirname(gtsSigBare), { recursive: true });
    runGit(['init', '--bare', '-q', gtsSigBare], env);
    runGit([`--git-dir=${gtsSigBare}`, 'remote', 'add', '--mirror=fetch', 'origin', rbUp], env);
    runGit([`--git-dir=${gtsSigBare}`, 'fetch', '-q', rbUp, '+refs/*:refs/*'], env);
    runGit([`--git-dir=${gtsSigBare}`, 'symbolic-ref', 'refs/heads/chain-b', 'refs/heads/main'], env);
    runGit([`--git-dir=${gtsSigBare}`, 'symbolic-ref', 'refs/heads/chain-a', 'refs/heads/chain-b'], env);
    runGit([`--git-dir=${gtsSigBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/chain-a'], env);
    runGit([`--git-dir=${gtsSigBare}`, 'symbolic-ref', 'refs/heads/dang-a', 'refs/heads/unborn-branch'], env);
    runGit([`--git-dir=${gtsSigBare}`, 'remote', 'set-url', 'origin', bareTagUp], env);
    const gtsSigRes = spawnSync('bash', [
      '-c',
      'echo $$ > "$GTS_PID_FILE"; exec "$1" "$2" --sync-only --json --repo=acme/gts-rb',
      '_',
      PY,
      GTS,
    ], {
      env: {
        ...env,
        PATH: `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        GTS_PID_FILE: gtsPidFile,
        GITEA_MIRROR_ROOT: gtsSigMirror,
        GITEA_OWNERS: 'acme',
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.ok(gtsSigRes.status === 143 || gtsSigRes.signal === 'SIGTERM', `expected gts --sync-only SIGTERM exit 143, got status=${gtsSigRes.status} signal=${gtsSigRes.signal}`);
    assert.equal(spawnSync(realGitPath, [`--git-dir=${gtsSigBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    assert.equal(fs.readFileSync(path.join(gtsSigBare, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/chain-a');
    assert.equal(fs.readFileSync(path.join(gtsSigBare, 'refs', 'heads', 'dang-a'), 'utf8').trim(), 'ref: refs/heads/unborn-branch');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${gtsSigBare}`, 'show-ref', '--verify', '--quiet', 'refs/tags/v0.0.1'], { env, encoding: 'utf8' }).status, 0);

    const mcpSigMirror = path.join(syncRbDir, 'sig-mcp-mirror');
    const mcpSigBare = path.join(mcpSigMirror, 'acme', 'mcp-rb.git');
    const mcpPrunedMarker = path.join(syncRbDir, 'mcp-pruned.marker');
    fs.mkdirSync(path.dirname(mcpSigBare), { recursive: true });
    runGit(['init', '--bare', '-q', mcpSigBare], env);
    runGit([`--git-dir=${mcpSigBare}`, 'remote', 'add', '--mirror=fetch', 'origin', rbUp], env);
    runGit([`--git-dir=${mcpSigBare}`, 'fetch', '-q', rbUp, '+refs/*:refs/*'], env);
    runGit([`--git-dir=${mcpSigBare}`, 'symbolic-ref', 'refs/heads/chain-b', 'refs/heads/main'], env);
    runGit([`--git-dir=${mcpSigBare}`, 'symbolic-ref', 'refs/heads/chain-a', 'refs/heads/chain-b'], env);
    runGit([`--git-dir=${mcpSigBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/chain-a'], env);
    runGit([`--git-dir=${mcpSigBare}`, 'symbolic-ref', 'refs/heads/dang-a', 'refs/heads/unborn-branch'], env);
    runGit([`--git-dir=${mcpSigBare}`, 'remote', 'set-url', 'origin', bareTagUp], env);
    const savedCancelEnv = {};
    const cancelEnvKeys = ['PATH', 'GITEA_MIRROR_ROOT', 'GITQ_MIRROR_ROOT', 'GITEA_OWNERS', 'GITQ_OWNER', 'GTS_BIN', 'GITEA_SEARCH_CLI', 'GITQ_JOBS', 'GITQ_PYTHON', 'MCP_PRUNED_MARKER', 'GITEA_SEARCH_CONFIG'];
    for (const k of cancelEnvKeys) savedCancelEnv[k] = process.env[k];
    try {
      process.env.PATH = `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`;
      process.env.GITEA_MIRROR_ROOT = mcpSigMirror;
      process.env.GITQ_MIRROR_ROOT = mcpSigMirror;
      process.env.GITEA_OWNERS = 'acme';
      process.env.GITQ_OWNER = 'acme';
      process.env.GTS_BIN = GTS;
      process.env.GITEA_SEARCH_CLI = GTS;
      process.env.GITQ_JOBS = '1';
      process.env.GITQ_PYTHON = noopPyBin;
      process.env.MCP_PRUNED_MARKER = mcpPrunedMarker;
      delete process.env.GITEA_SEARCH_CONFIG;
      const cancelSrv = await import(`${pathToFileURL(path.join(ROOT, 'lib', 'server.mjs')).href}?rc19=${Date.now()}`);
      const mcpAc = new AbortController();
      const mcpPending = cancelSrv.syncMirror({ repo: 'acme/mcp-rb' }, { signal: mcpAc.signal });
      for (let i = 0; i < 200 && !fs.existsSync(mcpPrunedMarker); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(fs.existsSync(mcpPrunedMarker), true, 'syncMirror must reach post-prune stage before abort');
      mcpAc.abort();
      const mcpRes = await mcpPending;
      assert.equal(mcpRes.isError, true);
      assert.match(mcpRes.text, /^CANCELLED:/, mcpRes.text);
    } finally {
      for (const k of cancelEnvKeys) {
        if (savedCancelEnv[k] === undefined) delete process.env[k];
        else process.env[k] = savedCancelEnv[k];
      }
    }
    assert.equal(spawnSync(realGitPath, [`--git-dir=${mcpSigBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    assert.equal(fs.readFileSync(path.join(mcpSigBare, 'HEAD'), 'utf8').trim(), 'ref: refs/heads/chain-a');
    assert.equal(fs.readFileSync(path.join(mcpSigBare, 'refs', 'heads', 'dang-a'), 'utf8').trim(), 'ref: refs/heads/unborn-branch');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${mcpSigBare}`, 'show-ref', '--verify', '--quiet', 'refs/tags/v0.0.1'], { env, encoding: 'utf8' }).status, 0);

    const newCloneMirror = path.join(syncRbDir, 'new-clone-rb-mirror');
    const newCloneSigDest = path.join(newCloneMirror, 'acme', 'new-sig.git');
    const newCloneFailDest = path.join(newCloneMirror, 'acme', 'new-fail.git');
    const cloneSigRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'new-sig'], {
      env: {
        ...env,
        PATH: `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        CLONE_TAG_ONLY_UP: bareTagUp,
        SIG_AFTER_CLONE: '1',
        GITEA_MIRROR_ROOT: newCloneMirror,
        GITEA_OWNERS: 'acme',
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.notEqual(cloneSigRes.status, 0);
    assert.equal(fs.existsSync(newCloneSigDest), false, 'post-clone SIGTERM must remove unverified bare repository');
    assert.deepEqual(fs.readdirSync(path.join(newCloneMirror, 'acme')), [], 'post-clone SIGTERM must not leak staged clone directories');

    const cloneHeadFailRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'new-fail'], {
      env: {
        ...env,
        PATH: `${sigGitBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        CLONE_TAG_ONLY_UP: bareTagUp,
        SIG_AFTER_CLONE: '0',
        GITEA_MIRROR_ROOT: newCloneMirror,
        GITEA_OWNERS: 'acme',
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(cloneHeadFailRes.status, 1, `${cloneHeadFailRes.stdout}\n${cloneHeadFailRes.stderr}`);
    assert.match(`${cloneHeadFailRes.stdout}\n${cloneHeadFailRes.stderr}`, /HEAD_UNVERIFIED_REMOTE_HEAD/);
    assert.equal(fs.existsSync(newCloneFailDest), false, 'failed clone HEAD validation must remove unverified bare repository');
    assert.deepEqual(fs.readdirSync(path.join(newCloneMirror, 'acme')), [], 'failed clone HEAD validation must not leak staged clone directories');

    // RC20: Pre-existing non-directory paths (regular file, dangling symlink, or plain non-Git directory) at
    // `<mirror>/<owner>/<repo>.git` must NEVER be deleted or overwritten when clone/import fails!
    const preExistMirror = path.join(syncRbDir, 'pre-existing-nondir-mirror');
    const validCloneUp = path.join(syncRbDir, 'up');
    runGit(['clone', '--bare', '-q', rbUp, validCloneUp], env);
    fs.mkdirSync(path.join(preExistMirror, 'local'), { recursive: true });
    const preExistFile = path.join(preExistMirror, 'local', 'up.git');
    const fileSentinel = 'PREEXISTING_REGULAR_FILE_SENTINEL_DO_NOT_DELETE\n';
    fs.writeFileSync(preExistFile, fileSentinel);

    const syncOnFile = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'up'], {
      env: {
        ...env,
        GITEA_MIRROR_ROOT: preExistMirror,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(syncOnFile.status, 1, `${syncOnFile.stdout}\n${syncOnFile.stderr}`);
    assert.match(`${syncOnFile.stdout}\n${syncOnFile.stderr}`, /DESTINATION_EXISTS_NOT_DIR/);
    assert.equal(fs.lstatSync(preExistFile).isFile(), true, 'sync.sh must preserve pre-existing regular file at destination');
    assert.equal(fs.readFileSync(preExistFile, 'utf8'), fileSentinel);

    const impOnFile = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', preExistMirror, '--owner', 'local', validCloneUp], {
      env,
      encoding: 'utf8',
    });
    assert.equal(impOnFile.status, 1, `${impOnFile.stdout}\n${impOnFile.stderr}`);
    assert.match(impOnFile.stderr, /IMPORT_ERROR: 目标路径已存在且不是裸镜像目录/);
    assert.equal(fs.lstatSync(preExistFile).isFile(), true, 'import-local.sh must preserve pre-existing regular file at destination');
    assert.equal(fs.readFileSync(preExistFile, 'utf8'), fileSentinel);

    const dangUp = path.join(syncRbDir, 'dang-up');
    runGit(['clone', '--bare', '-q', rbUp, dangUp], env);
    const preExistDangLink = path.join(preExistMirror, 'local', 'dang-up.git');
    const missingLinkTarget = path.join(syncRbDir, 'missing-symlink-target');
    fs.symlinkSync(missingLinkTarget, preExistDangLink);

    const syncOnDang = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'dang-up'], {
      env: {
        ...env,
        GITEA_MIRROR_ROOT: preExistMirror,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(syncOnDang.status, 1, `${syncOnDang.stdout}\n${syncOnDang.stderr}`);
    assert.match(`${syncOnDang.stdout}\n${syncOnDang.stderr}`, /DESTINATION_EXISTS_NOT_DIR/);
    assert.equal(fs.lstatSync(preExistDangLink).isSymbolicLink(), true, 'sync.sh must preserve pre-existing dangling symlink');
    assert.equal(fs.readlinkSync(preExistDangLink), missingLinkTarget);

    const impOnDang = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', preExistMirror, '--owner', 'local', dangUp], {
      env,
      encoding: 'utf8',
    });
    assert.equal(impOnDang.status, 1, `${impOnDang.stdout}\n${impOnDang.stderr}`);
    assert.match(impOnDang.stderr, /IMPORT_ERROR: 目标路径已存在且不是裸镜像目录/);
    assert.equal(fs.lstatSync(preExistDangLink).isSymbolicLink(), true, 'import-local.sh must preserve pre-existing dangling symlink');
    assert.equal(fs.readlinkSync(preExistDangLink), missingLinkTarget);

    const plainDirUp = path.join(syncRbDir, 'plain-dir');
    runGit(['clone', '--bare', '-q', rbUp, plainDirUp], env);
    const preExistPlainDir = path.join(preExistMirror, 'local', 'plain-dir.git');
    fs.mkdirSync(preExistPlainDir, { recursive: true });
    fs.writeFileSync(path.join(preExistPlainDir, 'config'), 'keep-non-git-config\n');
    const impOnPlainDir = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', preExistMirror, '--owner', 'local', plainDirUp], {
      env,
      encoding: 'utf8',
    });
    assert.equal(impOnPlainDir.status, 1);
    assert.match(impOnPlainDir.stderr, /IMPORT_ERROR: 目标目录已存在且不是有效的裸 Git 仓库/);
    assert.equal(fs.readFileSync(path.join(preExistPlainDir, 'config'), 'utf8'), 'keep-non-git-config\n');

    // RC21: Competing destination bare repo created during promotion (after pre-move existence check, before rename completes)
    // must fail closed without nesting `repo.tmp` inside the competing directory or reporting false success!
    const realMvPath = spawnSync('which', ['mv'], { env, encoding: 'utf8' }).stdout.trim();
    const raceMvBin = path.join(syncRbDir, 'bin-race-mv');
    fs.mkdirSync(raceMvBin, { recursive: true });
    fs.writeFileSync(path.join(raceMvBin, 'mv'), [
      '#!/bin/sh',
      'last=""',
      'for arg in "$@"; do last="$arg"; done',
      'case "$last" in',
      '  */race-up.git)',
      '    if [ ! -e "$last" ] && [ ! -L "$last" ]; then',
      `      "${realGitPath}" init --bare -q "$last"`,
      '    fi ;;',
      'esac',
      `exec "${realMvPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });

    const raceUp = path.join(syncRbDir, 'race-up');
    runGit(['clone', '--bare', '-q', rbUp, raceUp], env);
    fs.writeFileSync(path.join(raceMvBin, 'git'), [
      '#!/bin/sh',
      'case " $* " in',
      '  *" clone --mirror -q "*)',
      '    dest=""',
      '    for arg in "$@"; do dest="$arg"; done',
      `    exec "${realGitPath}" clone --mirror -q "${raceUp}" "$dest" ;;`,
      'esac',
      `exec "${realGitPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });
    const raceBarePyHook = path.join(syncRbDir, 'py-race-bare-hook');
    fs.mkdirSync(raceBarePyHook, { recursive: true });
    fs.writeFileSync(path.join(raceBarePyHook, 'sitecustomize.py'), [
      'import os, subprocess, sys',
      'if len(sys.argv) == 3 and sys.argv[2].endswith("race-up.git"):',
      '    d = sys.argv[2]',
      '    if not os.path.exists(d):',
      `        subprocess.run([${JSON.stringify(realGitPath)}, "init", "--bare", "-q", d], check=True)`,
      '',
    ].join('\n'));
    const raceMirrorSync = path.join(syncRbDir, 'race-mirror-sync');
    fs.mkdirSync(path.join(raceMirrorSync, 'local'), { recursive: true });
    const raceSyncDest = path.join(raceMirrorSync, 'local', 'race-up.git');
    const syncRaceRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'race-up'], {
      env: {
        ...env,
        PATH: `${raceMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: raceBarePyHook,
        GITEA_MIRROR_ROOT: raceMirrorSync,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(syncRaceRes.status, 1, `${syncRaceRes.stdout}\n${syncRaceRes.stderr}`);
    assert.match(`${syncRaceRes.stdout}\n${syncRaceRes.stderr}`, /DESTINATION_CONFLICT/);
    assert.equal(fs.existsSync(path.join(raceSyncDest, 'repo.tmp')), false, 'sync.sh promotion race must never nest repo.tmp inside competing bare repo');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${raceSyncDest}`, 'show-ref', '--verify', '--quiet', 'refs/heads/main'], { env, encoding: 'utf8' }).status, 0);
    assert.deepEqual(fs.readdirSync(path.join(raceMirrorSync, 'local')), ['race-up.git'], 'sync.sh promotion race must clean up staged directory');

    const raceMirrorImp = path.join(syncRbDir, 'race-mirror-imp');
    fs.mkdirSync(path.join(raceMirrorImp, 'local'), { recursive: true });
    const raceImpDest = path.join(raceMirrorImp, 'local', 'race-up.git');
    const impRaceRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', raceMirrorImp, '--owner', 'local', raceUp], {
      env: {
        ...env,
        PATH: `${raceMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: raceBarePyHook,
      },
      encoding: 'utf8',
    });
    assert.equal(impRaceRes.status, 1, `${impRaceRes.stdout}\n${impRaceRes.stderr}`);
    assert.match(impRaceRes.stderr, /IMPORT_ERROR: 目标路径已存在/);
    assert.equal(fs.existsSync(path.join(raceImpDest, 'repo.tmp')), false, 'import-local.sh promotion race must never nest repo.tmp inside competing bare repo');
    assert.notEqual(spawnSync(realGitPath, [`--git-dir=${raceImpDest}`, 'show-ref', '--verify', '--quiet', 'refs/heads/main'], { env, encoding: 'utf8' }).status, 0);
    assert.deepEqual(fs.readdirSync(path.join(raceMirrorImp, 'local')), ['race-up.git'], 'import-local.sh promotion race must clean up staged directory');

    // RC22 (a): Valid `GIT_TEMPLATE_DIR` containing a regular file named `repo.tmp` must succeed on BOTH
    // `sync.sh` and `import-local.sh` without false conflict or deleting the template file from the mirror!
    const tplDir = path.join(syncRbDir, 'git-tpl-dir');
    fs.mkdirSync(tplDir, { recursive: true });
    const tplSentinel = 'VALID_GIT_TEMPLATE_REPO_TMP_FILE\n';
    fs.writeFileSync(path.join(tplDir, 'repo.tmp'), tplSentinel);

    const tplSyncBin = path.join(syncRbDir, 'bin-tpl-git');
    fs.mkdirSync(tplSyncBin, { recursive: true });
    fs.writeFileSync(path.join(tplSyncBin, 'git'), [
      '#!/bin/sh',
      'case " $* " in',
      '  *" clone --mirror -q "*)',
      '    dest=""',
      '    for arg in "$@"; do dest="$arg"; done',
      `    exec "${realGitPath}" clone --mirror -q "${raceUp}" "$dest" ;;`,
      'esac',
      `exec "${realGitPath}" "$@"`,
      '',
    ].join('\n'), { mode: 0o755 });

    const tplMirrorSync = path.join(syncRbDir, 'tpl-mirror-sync');
    const tplSyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'tpl-up'], {
      env: {
        ...env,
        PATH: `${tplSyncBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        GIT_TEMPLATE_DIR: tplDir,
        GITEA_MIRROR_ROOT: tplMirrorSync,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(tplSyncRes.status, 0, `sync.sh with GIT_TEMPLATE_DIR/repo.tmp failed: ${tplSyncRes.stdout}\n${tplSyncRes.stderr}`);
    assert.equal(fs.readFileSync(path.join(tplMirrorSync, 'local', 'tpl-up.git', 'repo.tmp'), 'utf8'), tplSentinel);

    const tplMirrorImp = path.join(syncRbDir, 'tpl-mirror-imp');
    const tplImpRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', tplMirrorImp, '--owner', 'local', raceUp], {
      env: {
        ...env,
        GIT_TEMPLATE_DIR: tplDir,
      },
      encoding: 'utf8',
    });
    assert.equal(tplImpRes.status, 0, `import-local.sh with GIT_TEMPLATE_DIR/repo.tmp failed: ${tplImpRes.stdout}\n${tplImpRes.stderr}`);
    assert.equal(fs.readFileSync(path.join(tplMirrorImp, 'local', 'race-up.git', 'repo.tmp'), 'utf8'), tplSentinel);

    // RC22 (b) & RC23: Pure kernel-exclusive `ctypes` promotion (`renamex_np(RENAME_EXCL)` on macOS / `renameat2(RENAME_NOREPLACE)` on Linux):
    // 1. BusyBox `mv -n -T` trap (an `mv` in PATH that creates an empty competing dir and calls plain POSIX `os.rename`, which overwrites empty dirs)
    //    must NEVER be invoked by `_publish_staged_clone`, preserving the competing empty directory's inode!
    // 2. Competing empty directory created right before `ctypes` must fail closed (`EEXIST`) and preserve the competing directory's inode!
    // 3. Simulated `EOPNOTSUPP` from `renameat2` / `renamex_np` (with or without a competing empty directory) must fail closed without falling back
    //    to `rename(2)` / `renameat(2)`, preserving any competing empty directory's inode!
    const busyboxMvBin = path.join(syncRbDir, 'bin-busybox-mv');
    fs.mkdirSync(busyboxMvBin, { recursive: true });
    fs.copyFileSync(path.join(tplSyncBin, 'git'), path.join(busyboxMvBin, 'git'));
    fs.chmodSync(path.join(busyboxMvBin, 'git'), 0o755);
    const realPyPath = spawnSync('which', ['python3'], { env, encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(busyboxMvBin, 'mv'), [
      '#!/bin/sh',
      'src=""; dst=""',
      'for arg in "$@"; do',
      '  case "$arg" in -*) ;; *) if [ -z "$src" ]; then src="$arg"; else dst="$arg"; fi ;; esac',
      'done',
      `exec "${realPyPath}" -I -c 'import os, sys`,
      's, d = sys.argv[1], sys.argv[2]',
      'if not os.path.exists(d):',
      '    os.mkdir(d)',
      '    rec = os.environ.get("CTYPES_RACE_INO_FILE", "")',
      '    if rec:',
      '        open(rec, "w").write(str(os.lstat(d).st_ino))',
      'os.rename(s, d)',
      `' "$src" "$dst"`,
      '',
    ].join('\n'), { mode: 0o755 });

    const pyHookDir = path.join(syncRbDir, 'py-race-hook');
    fs.mkdirSync(pyHookDir, { recursive: true });
    const inoRecordSync = path.join(syncRbDir, 'comp-sync.ino');
    const inoRecordImp = path.join(syncRbDir, 'comp-imp.ino');
    const inoEopSync = path.join(syncRbDir, 'eop-sync.ino');
    const inoEopImp = path.join(syncRbDir, 'eop-imp.ino');
    fs.writeFileSync(path.join(pyHookDir, 'sitecustomize.py'), [
      'import ctypes, errno, os, sys',
      'def _record_empty_dir(d):',
      '    if not os.path.exists(d):',
      '        os.mkdir(d)',
      '        rec = os.environ.get("CTYPES_RACE_INO_FILE", "")',
      '        if rec:',
      '            with open(rec, "w", encoding="utf-8") as fh:',
      '                fh.write(str(os.lstat(d).st_ino))',
      'if len(sys.argv) == 3:',
      '    target_d = sys.argv[2]',
      '    if target_d.endswith("ctypes-race.git"):',
      '        _record_empty_dir(target_d)',
      '    elif target_d.endswith("eopnotsupp-race.git") or target_d.endswith("eopnotsupp-nodst.git"):',
      '        _orig_cdll = ctypes.CDLL',
      '        class _ProxyCDLL:',
      '            def __init__(self, *a, **kw):',
      '                self._lib = _orig_cdll(*a, **kw)',
      '            def __getattr__(self, name):',
      '                if name in ("renameat2", "renamex_np"):',
      '                    def _fail_eop(*_fa):',
      '                        if target_d.endswith("eopnotsupp-race.git"):',
      '                            _record_empty_dir(target_d)',
      '                        ctypes.set_errno(getattr(errno, "EOPNOTSUPP", errno.EINVAL))',
      '                        return -1',
      '                    return _fail_eop',
      '                return getattr(self._lib, name)',
      '        ctypes.CDLL = _ProxyCDLL',
      '',
    ].join('\n'));

    const ctypesRaceUp = path.join(syncRbDir, 'ctypes-race');
    runGit(['clone', '--bare', '-q', rbUp, ctypesRaceUp], env);
    const ctypesSyncMirror = path.join(syncRbDir, 'ctypes-race-sync');
    const ctypesSyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'ctypes-race'], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
        CTYPES_RACE_INO_FILE: inoRecordSync,
        GITEA_MIRROR_ROOT: ctypesSyncMirror,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(ctypesSyncRes.status, 1, `${ctypesSyncRes.stdout}\n${ctypesSyncRes.stderr}`);
    assert.match(`${ctypesSyncRes.stdout}\n${ctypesSyncRes.stderr}`, /DESTINATION_CONFLICT/);
    const syncCompDest = path.join(ctypesSyncMirror, 'local', 'ctypes-race.git');
    assert.equal(String(fs.lstatSync(syncCompDest).ino), fs.readFileSync(inoRecordSync, 'utf8').trim(), 'sync.sh must never invoke BusyBox mv or replace competing empty directory inode');
    assert.deepEqual(fs.readdirSync(syncCompDest), []);

    const ctypesImpMirror = path.join(syncRbDir, 'ctypes-race-imp');
    const ctypesImpRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', ctypesImpMirror, '--owner', 'local', ctypesRaceUp], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
        CTYPES_RACE_INO_FILE: inoRecordImp,
      },
      encoding: 'utf8',
    });
    assert.equal(ctypesImpRes.status, 1, `${ctypesImpRes.stdout}\n${ctypesImpRes.stderr}`);
    assert.match(ctypesImpRes.stderr, /IMPORT_ERROR: 目标路径已存在/);
    const impCompDest = path.join(ctypesImpMirror, 'local', 'ctypes-race.git');
    assert.equal(String(fs.lstatSync(impCompDest).ino), fs.readFileSync(inoRecordImp, 'utf8').trim(), 'import-local.sh must never invoke BusyBox mv or replace competing empty directory inode');
    assert.deepEqual(fs.readdirSync(impCompDest), []);

    const eopRaceUp = path.join(syncRbDir, 'eopnotsupp-race');
    runGit(['clone', '--bare', '-q', rbUp, eopRaceUp], env);
    const eopSyncMirror = path.join(syncRbDir, 'eop-race-sync');
    const eopSyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'eopnotsupp-race'], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
        CTYPES_RACE_INO_FILE: inoEopSync,
        GITEA_MIRROR_ROOT: eopSyncMirror,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(eopSyncRes.status, 1, `${eopSyncRes.stdout}\n${eopSyncRes.stderr}`);
    assert.match(`${eopSyncRes.stdout}\n${eopSyncRes.stderr}`, /DESTINATION_CONFLICT/);
    const eopSyncDest = path.join(eopSyncMirror, 'local', 'eopnotsupp-race.git');
    assert.equal(String(fs.lstatSync(eopSyncDest).ino), fs.readFileSync(inoEopSync, 'utf8').trim(), 'sync.sh EOPNOTSUPP must fail closed without rename fallback');
    assert.deepEqual(fs.readdirSync(eopSyncDest), []);

    const eopImpMirror = path.join(syncRbDir, 'eop-race-imp');
    const eopImpRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', eopImpMirror, '--owner', 'local', eopRaceUp], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
        CTYPES_RACE_INO_FILE: inoEopImp,
      },
      encoding: 'utf8',
    });
    assert.equal(eopImpRes.status, 1, `${eopImpRes.stdout}\n${eopImpRes.stderr}`);
    assert.match(eopImpRes.stderr, /IMPORT_ERROR: 目标路径已存在/);
    const eopImpDest = path.join(eopImpMirror, 'local', 'eopnotsupp-race.git');
    assert.equal(String(fs.lstatSync(eopImpDest).ino), fs.readFileSync(inoEopImp, 'utf8').trim(), 'import-local.sh EOPNOTSUPP must fail closed without rename fallback');
    assert.deepEqual(fs.readdirSync(eopImpDest), []);

    const eopNoDstUp = path.join(syncRbDir, 'eopnotsupp-nodst');
    runGit(['clone', '--bare', '-q', rbUp, eopNoDstUp], env);
    const eopNoDstSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q', '-r', 'eopnotsupp-nodst'], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
        GITEA_MIRROR_ROOT: eopSyncMirror,
        GITEA_OWNERS: 'local',
        GITEA_REMOTE: syncRbDir,
        GITQ_JOBS: '1',
        GITQ_PYTHON: noopPyBin,
      },
      encoding: 'utf8',
    });
    assert.equal(eopNoDstSync.status, 1);
    assert.match(`${eopNoDstSync.stdout}\n${eopNoDstSync.stderr}`, /PUBLISH_EXCLUSIVE_RENAME_FAILED/);
    assert.equal(fs.existsSync(path.join(eopSyncMirror, 'local', 'eopnotsupp-nodst.git')), false);

    const eopNoDstImp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', eopImpMirror, '--owner', 'local', eopNoDstUp], {
      env: {
        ...env,
        PATH: `${busyboxMvBin}${path.delimiter}${env.PATH || process.env.PATH}`,
        PYTHONPATH: pyHookDir,
      },
      encoding: 'utf8',
    });
    assert.equal(eopNoDstImp.status, 1);
    assert.match(eopNoDstImp.stderr, /IMPORT_ERROR: 无法以排他原子重命名发布新克隆裸镜像/);
    assert.equal(fs.existsSync(path.join(eopImpMirror, 'local', 'eopnotsupp-nodst.git')), false);

    t.diagnostic(`RC22_NATIVE_PUBLISH_BRANCH platform=${process.platform} tpl_sync=ok tpl_imp=ok busybox_mv_trap=ignored ctypes_excl_race=rejected_same_ino eopnotsupp_race=rejected_same_ino`);

    // SA-01b + reftable restore: verify empty & populated reftable mirrors on BOTH sync.sh and import-local.sh when Git >= 2.45 supports --ref-format=reftable!
    const rtProbeDir = path.join(syncRbDir, 'rt-probe');
    const rtInit = spawnSync(realGitPath, ['init', '--bare', '-q', '--ref-format=reftable', rtProbeDir], { env, encoding: 'utf8' });
    if (rtInit.status === 0) {
      const rtEmptyMirror = path.join(syncRbDir, 'rt-empty-mirror');
      const rtEmptySyncDest = path.join(rtEmptyMirror, 'acme', 'empty.git');
      fs.mkdirSync(path.dirname(rtEmptySyncDest), { recursive: true });
      runGit(['init', '--bare', '-q', '--ref-format=reftable', rtEmptySyncDest], env);
      runGit([`--git-dir=${rtEmptySyncDest}`, 'remote', 'add', '--mirror=fetch', 'origin', emptyUp], env);
      const rtEmptySyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'empty'], {
        env: { ...env, GITEA_MIRROR_ROOT: rtEmptyMirror, GITEA_OWNERS: 'acme', GITQ_JOBS: '1', GITQ_PYTHON: noopPyBin },
        encoding: 'utf8',
      });
      assert.equal(rtEmptySyncRes.status, 0, `empty reftable mirror sync must succeed on empty upstream: ${rtEmptySyncRes.stdout}\n${rtEmptySyncRes.stderr}`);

      const rtEmptyImpDest = path.join(rtEmptyMirror, 'local', 'empty-up.git');
      fs.mkdirSync(path.dirname(rtEmptyImpDest), { recursive: true });
      runGit(['init', '--bare', '-q', '--ref-format=reftable', rtEmptyImpDest], env);
      runGit([`--git-dir=${rtEmptyImpDest}`, 'remote', 'add', 'origin', emptyUp], env);
      const rtEmptyImpRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', rtEmptyMirror, '--owner', 'local', emptyUp], {
        env, encoding: 'utf8',
      });
      assert.equal(rtEmptyImpRes.status, 0, `empty reftable mirror import must not fail with empty-upstream refusal: ${rtEmptyImpRes.stderr}`);

      const rtPopImpDest = path.join(rtEmptyMirror, 'local', 'tag-only-bare.git');
      runGit(['init', '--bare', '-q', '--ref-format=reftable', rtPopImpDest], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'remote', 'add', 'origin', bareTagUp], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'fetch', '-q', rbUp, '+refs/*:refs/*'], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'symbolic-ref', 'refs/heads/imp-b', 'refs/heads/main'], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'symbolic-ref', 'refs/heads/imp-a', 'refs/heads/imp-b'], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'symbolic-ref', 'HEAD', 'refs/heads/imp-a'], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'symbolic-ref', 'refs/heads/imp-dang-b', 'refs/heads/missing-ref'], env);
      runGit([`--git-dir=${rtPopImpDest}`, 'symbolic-ref', 'refs/heads/imp-dang-a', 'refs/heads/imp-dang-b'], env);
      const rtImpFail = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', rtEmptyMirror, '--owner', 'local', bareTagUp], {
        env, encoding: 'utf8',
      });
      assert.notEqual(rtImpFail.status, 0);
      assert.doesNotMatch(`${rtImpFail.stdout}\n${rtImpFail.stderr}`, /IMPORT_ROLLBACK_FAILED/);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtPopImpDest}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtPopImpDest}`, 'symbolic-ref', '--no-recurse', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/imp-a');
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtPopImpDest}`, 'symbolic-ref', '--no-recurse', 'refs/heads/imp-dang-a'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/imp-dang-b');

      const rtSyncMirror = path.join(syncRbDir, 'rt-mirror');
      const rtBare = path.join(rtSyncMirror, 'acme', 'rb.git');
      fs.mkdirSync(path.dirname(rtBare), { recursive: true });
      runGit(['init', '--bare', '-q', '--ref-format=reftable', rtBare], env);
      runGit([`--git-dir=${rtBare}`, 'remote', 'add', '--mirror=fetch', 'origin', rbUp], env);
      runGit([`--git-dir=${rtBare}`, 'fetch', '-q', rbUp, '+refs/*:refs/*'], env);
      runGit(['-C', rbUp, 'push', '-q', rtBare, `${newCommitOid}:refs/tags/temp-obj`], env);
      runGit([`--git-dir=${rtBare}`, 'update-ref', '-d', 'refs/tags/temp-obj'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'refs/heads/chain-b', 'refs/heads/main'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'refs/heads/chain-a', 'refs/heads/chain-b'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'HEAD', 'refs/heads/chain-a'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'refs/heads/dang-b', 'refs/heads/unborn-branch'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'refs/heads/dang-a', 'refs/heads/dang-b'], env);
      runGit([`--git-dir=${rtBare}`, 'symbolic-ref', 'refs/heads/sym-pruned', 'refs/heads/keep-branch'], env);
      const rtSyncRes = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'rb'], {
        env: { ...syncRbEnv, GITEA_MIRROR_ROOT: rtSyncMirror }, encoding: 'utf8',
      });
      const rtSyncOut = `${rtSyncRes.stdout}\n${rtSyncRes.stderr}`;
      assert.equal(rtSyncRes.status, 1, rtSyncOut);
      assert.doesNotMatch(rtSyncOut, /ROLLBACK_FAILED/, rtSyncOut);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'symbolic-ref', '--no-recurse', 'HEAD'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/chain-a');
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'symbolic-ref', '--no-recurse', 'refs/heads/chain-a'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/chain-b');
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'symbolic-ref', '--no-recurse', 'refs/heads/dang-a'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/dang-b');
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'symbolic-ref', '--no-recurse', 'refs/heads/sym-pruned'], { env, encoding: 'utf8' }).stdout.trim(), 'refs/heads/keep-branch');

      // RC15 SA-01: partial/nonzero `tar` exit during reftable snapshot must fail closed BEFORE fetch/prune in BOTH sync.sh worker and import-local.sh!
      const realTarPath = spawnSync('which', ['tar'], { env, encoding: 'utf8' }).stdout.trim();
      const failTarBin = path.join(syncRbDir, 'bin-fail-tar');
      fs.mkdirSync(failTarBin, { recursive: true });
      fs.writeFileSync(path.join(failTarBin, 'tar'), [
        '#!/bin/sh',
        'case " $* " in',
        '  *" reftable "*)',
        '    dir=""; out=""',
        '    while [ $# -gt 0 ]; do',
        '      case "$1" in',
        '        -C) dir="$2"; shift 2 ;;',
        '        -cf) out="$2"; shift 2 ;;',
        '        *) shift ;;',
        '      esac',
        '    done',
        '    if [ -n "$dir" ] && [ -n "$out" ] && [ -f "$dir/reftable/tables.list" ]; then',
        `      "${realTarPath}" -C "$dir" -cf "$out" reftable/tables.list 2>/dev/null || true`,
        '    fi',
        '    exit 1 ;;',
        'esac',
        `exec "${realTarPath}" "$@"`,
        '',
      ].join('\n'), { mode: 0o755 });
      runGit([`--git-dir=${rtBare}`, 'remote', 'set-url', 'origin', bareTagUp], env);
      const rtFailTarSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-r', 'rb'], {
        env: { ...env, PATH: `${failTarBin}${path.delimiter}${env.PATH || process.env.PATH}`, GITEA_MIRROR_ROOT: rtSyncMirror, GITEA_OWNERS: 'acme', GITQ_JOBS: '1', GITQ_PYTHON: noopPyBin },
        encoding: 'utf8',
      });
      const rtFailTarSyncOut = `${rtFailTarSync.stdout}\n${rtFailTarSync.stderr}`;
      assert.equal(rtFailTarSync.status, 1, rtFailTarSyncOut);
      assert.match(rtFailTarSyncOut, /HEAD_UNVERIFIED_LOCAL_SNAPSHOT/);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtBare}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);

      const rtFailTarImp = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--no-index', '--mirror-root', rtEmptyMirror, '--owner', 'local', bareTagUp], {
        env: { ...env, PATH: `${failTarBin}${path.delimiter}${env.PATH || process.env.PATH}` },
        encoding: 'utf8',
      });
      assert.notEqual(rtFailTarImp.status, 0);
      assert.match(rtFailTarImp.stderr, /IMPORT_ERROR: 无法读取现有裸镜像引用快照/);
      assert.equal(spawnSync(realGitPath, [`--git-dir=${rtPopImpDest}`, 'rev-parse', 'refs/heads/main'], { env, encoding: 'utf8' }).stdout.trim(), origMainOid);
    }
  }

  // SA-03: verify search_code blob/subject cache never retains raw split `lines`, V8 SlicedString backing views, or >65,536 UTF-8 bytes
  runGit(['-C', work, 'checkout', '-q', 'main'], env);
  fs.writeFileSync(path.join(work, 'cjk-clipped.txt'), '中'.repeat(70000) + '\n');
  const cjkMsgFile = path.join(dir, 'cjk-subj.txt');
  fs.writeFileSync(cjkMsgFile, '中'.repeat(70000));
  runGit(['-C', work, 'add', 'cjk-clipped.txt'], env);
  runGit(['-C', work, 'commit', '-q', '-F', cjkMsgFile], env);
  runGit(['-C', path.join(mirror, 'acme', 'tail.git'), 'fetch', '-q', work, '+refs/*:refs/*'], env);
  const headOidTail = spawnSync('git', [`--git-dir=${path.join(mirror, 'acme', 'tail.git')}`, 'rev-parse', 'refs/heads/main'], {
    env, encoding: 'utf8',
  }).stdout.trim();
  const prevMirrorEnv = process.env.GITEA_MIRROR_ROOT;
  const prevOwnersEnv = process.env.GITEA_OWNERS;
  try {
    process.env.GITEA_MIRROR_ROOT = mirror;
    process.env.GITEA_OWNERS = 'acme';
    const freshSrvUrl = `${pathToFileURL(path.join(ROOT, 'lib', 'server.mjs')).href}?sa03=${Date.now()}`;
    const freshSrv = await import(freshSrvUrl);
    await freshSrv.listRepositories({}); // initializes runtime config cleanly
    const memCache = new Map();
    const pkOnlyRes = await freshSrv._internal.loadBlobCheckForHit('acme/tail', headOidTail, 'heading-cross.md', undefined, memCache, null, true);
    assert.equal(pkOnlyRes.status, 'checked');
    assert.equal('lines' in pkOnlyRes, false, 'pkCache must never retain split blob lines array');
    assert.equal(pkOnlyRes.clippedRedacted.size, 0, 'non-clipped hit must retain zero line text in pkCache');
    const cjkBlobRes = await freshSrv._internal.loadBlobCheckForHit('acme/tail', headOidTail, 'cjk-clipped.txt', undefined, memCache, new Set([1]), true);
    assert.equal(cjkBlobRes.status, 'checked');
    const cjkLine = cjkBlobRes.clippedRedacted.get(1).text;
    assert.ok(Buffer.byteLength(cjkLine, 'utf8') <= 65536, `clipped UTF-8 bytes exceeded 65536: ${Buffer.byteLength(cjkLine, 'utf8')}`);
    assert.equal(cjkLine.includes('\uFFFD'), false, 'clipped UTF-8 truncation must not produce U+FFFD');
    const subjCacheRes = await freshSrv._internal.loadFullCommitSubject('acme/tail', headOidTail, undefined, memCache, true);
    assert.equal(subjCacheRes.status, 'checked');
    assert.equal('subject' in subjCacheRes, false, 'pkCache must never retain raw unredacted/unsliced commit subject');
    assert.ok(Buffer.byteLength(subjCacheRes.text, 'utf8') <= 65536, `subject UTF-8 bytes exceeded 65536: ${Buffer.byteLength(subjCacheRes.text, 'utf8')}`);
    assert.equal(subjCacheRes.text.includes('\uFFFD'), false);
  } finally {
    if (prevMirrorEnv === undefined) delete process.env.GITEA_MIRROR_ROOT;
    else process.env.GITEA_MIRROR_ROOT = prevMirrorEnv;
    if (prevOwnersEnv === undefined) delete process.env.GITEA_OWNERS;
    else process.env.GITEA_OWNERS = prevOwnersEnv;
  }
});

test('PEP-668 & YAML v2.0.4 RC24: PEP-668 .venv discovery/trust boundary + cross-line YAML & escaped JSON redaction parity', { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs204-rc24-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const srvMod = await import(`${pathToFileURL(path.join(ROOT, 'lib', 'server.mjs')).href}?rc24=${Date.now()}`);
  const { resolveTrustedRepoVenv, isCachedSearchCliValid, createRunImpl } = srvMod._internal;

  // 1. Trust boundary checks on resolveTrustedRepoVenv & cached .venv CLI revalidation
  const fakeRepo = path.join(dir, 'fake-repo');
  fs.mkdirSync(fakeRepo, { recursive: true });
  assert.equal(resolveTrustedRepoVenv(fakeRepo, IS_WIN), null, 'missing .venv returns null');

  const outsideVenv = path.join(dir, 'outside-venv');
  fs.mkdirSync(path.join(outsideVenv, IS_WIN ? 'Scripts' : 'bin'), { recursive: true });
  fs.symlinkSync(outsideVenv, path.join(fakeRepo, '.venv'), IS_WIN ? 'junction' : 'dir');
  assert.equal(resolveTrustedRepoVenv(fakeRepo, IS_WIN), null, 'symlink/junction .venv must be rejected');
  fs.rmSync(path.join(fakeRepo, '.venv'), { recursive: true, force: true });

  if (IS_WIN) {
    fs.mkdirSync(path.join(fakeRepo, '.venv', 'Lib', 'site-packages'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, '.venv', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, '.venv', 'Scripts', 'gts.exe'), 'MZ-stub', { mode: 0o755 });
  } else {
    fs.mkdirSync(path.join(fakeRepo, '.venv', 'lib', 'python3.12', 'site-packages'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, '.venv', 'bin', 'gts'), '#!/usr/bin/env python3\n', { mode: 0o755 });
  }
  assert.equal(resolveTrustedRepoVenv(fakeRepo, IS_WIN), path.join(fakeRepo, '.venv'), 'trusted .venv is accepted');
  const fakeRelSegs = IS_WIN ? ['Scripts', 'gts.exe'] : ['bin', 'gts'];
  const fakeCliEntry = {
    bin: path.join(fakeRepo, '.venv', ...fakeRelSegs),
    kind: 'direct',
    fromRepoVenv: true,
    venvDir: path.join(fakeRepo, '.venv'),
    relSegs: fakeRelSegs,
  };
  assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, IS_WIN), true, 'valid .venv CLI cache entry passes');

  if (!IS_WIN) {
    fs.chmodSync(path.join(fakeRepo, '.venv'), 0o775);
    assert.equal(resolveTrustedRepoVenv(fakeRepo, false), null, 'group/world-writable .venv must be rejected on POSIX');
    assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, false), false, 'cached .venv CLI must be invalidated when .venv becomes group-writable');
    fs.chmodSync(path.join(fakeRepo, '.venv'), 0o755);
      fs.chmodSync(path.join(fakeRepo, '.venv', 'lib', 'python3.12', 'site-packages'), 0o775);
      assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, false), false, 'cached .venv CLI must be invalidated when site-packages becomes group-writable');
      fs.chmodSync(path.join(fakeRepo, '.venv', 'lib', 'python3.12', 'site-packages'), 0o755);
      // Shebang interpreter validation: a launcher pointing to an untrusted /tmp interpreter must be rejected
      const badPy = path.join(dir, 'untrusted-py');
      fs.writeFileSync(badPy, '#!/bin/sh\nexit 0\n', { mode: 0o777 });
      fs.chmodSync(badPy, 0o775);
      fs.writeFileSync(path.join(fakeRepo, '.venv', 'bin', 'gts'), `#!${badPy}\n`, { mode: 0o755 });
      assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, false), false, 'launcher with group-writable shebang interpreter must be rejected');
      const pyCfgBadShebang = spawnSync('python3', [
        '-c',
        'import json, os, sys; sys.path.insert(0, os.path.join(sys.argv[1], "lib")); import config; print(json.dumps(config.resolve_trusted_venv_details(os.path.join(sys.argv[2], ".venv"))))',
        ROOT,
        fakeRepo,
      ], { encoding: 'utf8' });
      assert.equal(pyCfgBadShebang.status, 0, pyCfgBadShebang.stderr);
      assert.equal(JSON.parse(pyCfgBadShebang.stdout.trim()).cli_path, '', 'config.py must also reject launcher with untrusted shebang');
      fs.writeFileSync(path.join(fakeRepo, '.venv', 'bin', 'gts'), '#!/usr/bin/env -S PYTHONPATH=/tmp python3\n', { mode: 0o755 });
      assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, false), false, 'launcher with env -S split-string shebang must be rejected');
      fs.writeFileSync(path.join(fakeRepo, '.venv', 'bin', 'gts'), '#!/usr/bin/env python3\n', { mode: 0o755 });
      assert.equal(isCachedSearchCliValid(fakeCliEntry, fakeRepo, false), true);
      // Dangling site-packages symlink must be rejected identically by server.mjs and config.py
      const realSp = path.join(fakeRepo, '.venv', 'lib', 'python3.12', 'site-packages');
      const savedSp = path.join(dir, 'saved-sp');
      fs.renameSync(realSp, savedSp);
      fs.symlinkSync(path.join(dir, 'missing-sp-target'), realSp);
      assert.equal(resolveTrustedRepoVenv(fakeRepo, false), null, 'dangling site-packages symlink must be rejected');
      fs.unlinkSync(realSp);
      fs.renameSync(savedSp, realSp);
      assert.equal(resolveTrustedRepoVenv(fakeRepo, false), path.join(fakeRepo, '.venv'));
    }
  // End-to-end findSearchCli() cache revalidation in an isolated server sandbox
  const srvSandbox = path.join(dir, 'srv-sandbox');
  fs.mkdirSync(srvSandbox, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(srvSandbox, 'package.json'));
  fs.cpSync(path.join(ROOT, 'lib'), path.join(srvSandbox, 'lib'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(srvSandbox, 'node_modules'), IS_WIN ? 'junction' : 'dir');
  if (IS_WIN) {
    fs.mkdirSync(path.join(srvSandbox, '.venv', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(srvSandbox, '.venv', 'Scripts', 'gts.exe'), 'MZ-stub', { mode: 0o755 });
  } else {
    fs.mkdirSync(path.join(srvSandbox, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(srvSandbox, '.venv', 'bin', 'gts'), '#!/usr/bin/env python3\n', { mode: 0o755 });
  }
  const savedSbCli = process.env.GITEA_SEARCH_CLI;
  const savedSbGts = process.env.GTS_BIN;
  const savedSbGitq = process.env.GITQ_BIN;
  const savedSbVenv = process.env.GITEA_VENV_PATH;
  const savedSbLegacy = process.env.GITQ_VENV_PATH;
  const savedSbPath = process.env.PATH;
  try {
    delete process.env.GITEA_SEARCH_CLI;
    delete process.env.GTS_BIN;
    delete process.env.GITQ_BIN;
    delete process.env.GITEA_VENV_PATH;
    delete process.env.GITQ_VENV_PATH;
    process.env.PATH = '';
    const sbMod = await import(`${pathToFileURL(path.join(srvSandbox, 'lib', 'server.mjs')).href}?sb=${Date.now()}`);
    const firstCli = sbMod._internal.findSearchCli();
    assert.equal(firstCli.fromRepoVenv, true);
    assert.equal(firstCli.bin, path.join(fs.realpathSync(srvSandbox), '.venv', ...fakeRelSegs));
    if (!IS_WIN) {
      const srvAlias = path.join(dir, 'srv-alias');
      fs.symlinkSync(srvSandbox, srvAlias, 'dir');
      fs.chmodSync(path.join(srvSandbox, '.venv'), 0o775);
      const afterChmod = sbMod._internal.findSearchCli();
      assert.notEqual(afterChmod?.bin, firstCli.bin, 'findSearchCli() must drop cached .venv CLI once .venv turns untrusted');
      // F04: Even when rendered config turns .venv/bin/gts into explicit GITEA_SEARCH_CLI (real or symlinked parent prefix), server.mjs must still fail closed!
      for (const candBin of [firstCli.bin, path.join(srvAlias, '.venv', ...fakeRelSegs)]) {
        process.env.GITEA_SEARCH_CLI = candBin;
        const expUntrusted = sbMod._internal.findSearchCli();
        assert.ok(expUntrusted?.error, `explicit GITEA_SEARCH_CLI (${candBin}) inside untrusted .venv must fail closed, got ${JSON.stringify(expUntrusted)}`);
      }
      delete process.env.GITEA_SEARCH_CLI;
      fs.chmodSync(path.join(srvSandbox, '.venv'), 0o755);
    }
    fs.rmSync(path.join(srvSandbox, '.venv'), { recursive: true, force: true });
    const afterRm = sbMod._internal.findSearchCli();
    assert.notEqual(afterRm?.bin, firstCli.bin, 'findSearchCli() must drop cached .venv CLI once .venv is removed');
  } finally {
    if (savedSbCli === undefined) delete process.env.GITEA_SEARCH_CLI; else process.env.GITEA_SEARCH_CLI = savedSbCli;
    if (savedSbGts === undefined) delete process.env.GTS_BIN; else process.env.GTS_BIN = savedSbGts;
    if (savedSbGitq === undefined) delete process.env.GITQ_BIN; else process.env.GITQ_BIN = savedSbGitq;
    if (savedSbVenv === undefined) delete process.env.GITEA_VENV_PATH; else process.env.GITEA_VENV_PATH = savedSbVenv;
    if (savedSbLegacy === undefined) delete process.env.GITQ_VENV_PATH; else process.env.GITQ_VENV_PATH = savedSbLegacy;
    if (savedSbPath === undefined) delete process.env.PATH; else process.env.PATH = savedSbPath;
  }
  fs.rmSync(path.join(fakeRepo, '.venv', ...(IS_WIN ? ['Scripts'] : ['bin'])), { recursive: true, force: true });
  assert.equal(resolveTrustedRepoVenv(fakeRepo, IS_WIN), path.join(fakeRepo, '.venv'), 'jieba-only .venv without bin/gts is accepted for GITEA_VENV_PATH');

  // 2. createRunImpl auto-wires GITEA_VENV_PATH only when neither CLI nor VENV env is explicitly supplied
  const savedCli = process.env.GITEA_SEARCH_CLI;
  const savedGts = process.env.GTS_BIN;
  const savedGitq = process.env.GITQ_BIN;
  const savedVenv = process.env.GITEA_VENV_PATH;
  const savedLegacyVenv = process.env.GITQ_VENV_PATH;
  try {
    delete process.env.GITEA_SEARCH_CLI;
    delete process.env.GTS_BIN;
    delete process.env.GITQ_BIN;
    delete process.env.GITEA_VENV_PATH;
    delete process.env.GITQ_VENV_PATH;

    let capturedEnv = null;
    const runAuto = createRunImpl({
      isWin: IS_WIN,
      repoRoot: fakeRepo,
      getMirrorRoot: () => path.join(dir, 'm'),
      getOwners: () => ['acme'],
      spawnFn: (_bin, _args, opts) => {
        capturedEnv = opts.env;
        return { fake: true };
      },
      carryFn: (_p, _o, resolve) => resolve({ code: 0, out: 'ok', err: '', timedOut: false }),
    });
    await runAuto('/usr/local/bin/gts', ['--repos']);
    assert.equal(capturedEnv.GITEA_VENV_PATH, path.join(fakeRepo, '.venv'), 'trusted repo-local .venv must auto-wire GITEA_VENV_PATH');

    // Explicit empty GITEA_VENV_PATH="" must NOT be overwritten (preserves negative missing-jieba isolation)
    process.env.GITEA_VENV_PATH = '';
    capturedEnv = null;
    await runAuto('/usr/local/bin/gts', ['--repos']);
    assert.equal(capturedEnv.GITEA_VENV_PATH, '', 'explicit empty GITEA_VENV_PATH must not be overwritten by repo .venv');

    // Explicit GITEA_SEARCH_CLI must NOT inject repo .venv
    delete process.env.GITEA_VENV_PATH;
    process.env.GITEA_SEARCH_CLI = '/custom/gts';
    capturedEnv = null;
    await runAuto('/custom/gts', ['--repos']);
    assert.equal(capturedEnv.GITEA_VENV_PATH, undefined, 'explicit GITEA_SEARCH_CLI must not silently inject repo .venv');
  } finally {
    if (savedCli === undefined) delete process.env.GITEA_SEARCH_CLI; else process.env.GITEA_SEARCH_CLI = savedCli;
    if (savedGts === undefined) delete process.env.GTS_BIN; else process.env.GTS_BIN = savedGts;
    if (savedGitq === undefined) delete process.env.GITQ_BIN; else process.env.GITQ_BIN = savedGitq;
    if (savedVenv === undefined) delete process.env.GITEA_VENV_PATH; else process.env.GITEA_VENV_PATH = savedVenv;
    if (savedLegacyVenv === undefined) delete process.env.GITQ_VENV_PATH; else process.env.GITQ_VENV_PATH = savedLegacyVenv;
  }

  // 3. render-configs.sh emits GITEA_VENV_PATH & GITEA_SEARCH_CLI when repo .venv is present
  if (process.platform !== 'win32') {
    const projCopy = path.join(dir, 'proj-render');
    fs.mkdirSync(path.join(projCopy, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(projCopy, 'extras', 'clients'), { recursive: true });
    fs.writeFileSync(path.join(projCopy, 'bin', 'mcp-server'), '#!/usr/bin/env node\n', { mode: 0o755 });
    fs.copyFileSync(path.join(ROOT, 'extras', 'clients', 'render-configs.sh'), path.join(projCopy, 'extras', 'clients', 'render-configs.sh'));
    fs.mkdirSync(path.join(projCopy, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(projCopy, '.venv', 'bin', 'gts'), '#!/usr/bin/env python3\n', { mode: 0o755 });
    const outCfgDir = path.join(dir, 'rendered-cfgs');
    const cleanRenderEnv = { ...process.env };
    delete cleanRenderEnv.GITEA_VENV_PATH;
    delete cleanRenderEnv.GITQ_VENV_PATH;
    delete cleanRenderEnv.GITEA_SEARCH_CLI;
    delete cleanRenderEnv.GTS_BIN;
    delete cleanRenderEnv.GITQ_BIN;
    const rc = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outCfgDir,
    ], { env: cleanRenderEnv, encoding: 'utf8' });
    assert.equal(rc.status, 0, rc.stderr);
    const claudeCfg = JSON.parse(fs.readFileSync(path.join(outCfgDir, '01-claude-desktop.json'), 'utf8'));
    const srvEnv = claudeCfg.mcpServers['gitea-search'].env;
    assert.equal(srvEnv.GITEA_VENV_PATH, path.join(projCopy, '.venv'));
    assert.equal(srvEnv.GITEA_SEARCH_CLI, path.join(projCopy, '.venv', 'bin', 'gts'));

    // Explicit empty GITEA_VENV_PATH="" must be preserved in rendered JSON so server.mjs keeps opt-out
    const outEmptyVenvDir = path.join(dir, 'rendered-empty-venv');
    const rcEmptyVenv = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outEmptyVenvDir,
    ], { env: { ...cleanRenderEnv, GITEA_VENV_PATH: '' }, encoding: 'utf8' });
    assert.equal(rcEmptyVenv.status, 0, rcEmptyVenv.stderr);
    const emptyVenvRendered = JSON.parse(fs.readFileSync(path.join(outEmptyVenvDir, '01-claude-desktop.json'), 'utf8')).mcpServers['gitea-search'].env;
    assert.equal(emptyVenvRendered.GITEA_VENV_PATH, '', 'render-configs.sh must preserve explicit empty GITEA_VENV_PATH opt-out');
    assert.equal(emptyVenvRendered.GITEA_SEARCH_CLI, undefined, 'render-configs.sh must not auto-select .venv CLI when GITEA_VENV_PATH=""');

    // Group-writable .venv/lib/python3.12/site-packages must be rejected by render-configs.sh (matches server.mjs depth)
    fs.mkdirSync(path.join(projCopy, '.venv', 'lib', 'python3.12', 'site-packages'), { recursive: true });
    fs.chmodSync(path.join(projCopy, '.venv', 'lib', 'python3.12', 'site-packages'), 0o775);
    const outUntrustedSpDir = path.join(dir, 'rendered-untrusted-sp');
    const rcUntrustedSp = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outUntrustedSpDir,
    ], { env: cleanRenderEnv, encoding: 'utf8' });
    assert.equal(rcUntrustedSp.status, 0, rcUntrustedSp.stderr);
    const untrustedSpEnv = JSON.parse(fs.readFileSync(path.join(outUntrustedSpDir, '01-claude-desktop.json'), 'utf8')).mcpServers['gitea-search'].env;
    assert.equal(untrustedSpEnv.GITEA_VENV_PATH, undefined, 'group-writable site-packages must be rejected by render-configs.sh');
    assert.equal(untrustedSpEnv.GITEA_SEARCH_CLI, undefined);
    fs.chmodSync(path.join(projCopy, '.venv', 'lib', 'python3.12', 'site-packages'), 0o755);

    // Explicit GITEA_SEARCH_CLI must NOT pair with repo .venv in render-configs.sh
    const outExpCliDir = path.join(dir, 'rendered-exp-cli');
    const rcExp = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outExpCliDir,
    ], { env: { ...cleanRenderEnv, GITEA_SEARCH_CLI: '/opt/custom/gts' }, encoding: 'utf8' });
    assert.equal(rcExp.status, 0, rcExp.stderr);
    const expCliEnv = JSON.parse(fs.readFileSync(path.join(outExpCliDir, '01-claude-desktop.json'), 'utf8')).mcpServers['gitea-search'].env;
    assert.equal(expCliEnv.GITEA_SEARCH_CLI, '/opt/custom/gts');
    assert.equal(expCliEnv.GITEA_VENV_PATH, undefined, 'render-configs.sh must not inject repo .venv when explicit CLI is set');

    // F05: Explicit empty GITEA_VENV_PATH="" MUST stay serialized even when explicit GITEA_SEARCH_CLI is also set
    const outBothExpDir = path.join(dir, 'rendered-both-exp');
    const rcBothExp = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outBothExpDir,
    ], { env: { ...cleanRenderEnv, GITEA_SEARCH_CLI: '/opt/custom/gts', GITEA_VENV_PATH: '' }, encoding: 'utf8' });
    assert.equal(rcBothExp.status, 0, rcBothExp.stderr);
    const bothExpEnv = JSON.parse(fs.readFileSync(path.join(outBothExpDir, '01-claude-desktop.json'), 'utf8')).mcpServers['gitea-search'].env;
    assert.equal(bothExpEnv.GITEA_SEARCH_CLI, '/opt/custom/gts');
    assert.equal(bothExpEnv.GITEA_VENV_PATH, '', 'render-configs.sh must preserve GITEA_VENV_PATH="" alongside explicit GITEA_SEARCH_CLI');

    // F05b: Explicit empty GITEA_VENV_PATH="" must take precedence over populated legacy GITQ_VENV_PATH
    const outLegacyConflict = path.join(dir, 'rendered-legacy-conflict');
    const rcLegacyConflict = spawnSync('bash', [
      path.join(projCopy, 'extras', 'clients', 'render-configs.sh'),
      '--mirror-root', path.join(dir, 'mirror'),
      '--owners', 'acme',
      '--out-dir', outLegacyConflict,
    ], { env: { ...cleanRenderEnv, GITEA_VENV_PATH: '', GITQ_VENV_PATH: '/opt/legacy/venv' }, encoding: 'utf8' });
    assert.equal(rcLegacyConflict.status, 0, rcLegacyConflict.stderr);
    const legacyConflictEnv = JSON.parse(fs.readFileSync(path.join(outLegacyConflict, '01-claude-desktop.json'), 'utf8')).mcpServers['gitea-search'].env;
    assert.equal(legacyConflictEnv.GITEA_VENV_PATH, '', 'explicit empty GITEA_VENV_PATH must not be overridden by legacy GITQ_VENV_PATH');

    // respawn-mcp.sh via piped stdin (`bash -s`) without explicit target must exit 2 instead of using caller pwd
    const respawnStdin = spawnSync('bash', ['-s'], {
      cwd: dir,
      input: fs.readFileSync(path.join(ROOT, 'scripts', 'respawn-mcp.sh'), 'utf8'),
      env: (() => {
        const e = { ...cleanRenderEnv };
        delete e.TARGET_DIR;
        return e;
      })(),
      encoding: 'utf8',
    });
    assert.equal(respawnStdin.status, 2, `piped respawn-mcp.sh without TARGET_DIR must exit 2, got ${respawnStdin.status}`);
    assert.match(respawnStdin.stderr, /TARGET_DIR|stdin/);
  }

  // 4. Cross-language redaction parity on P1-4 / F01 / F02 / F03 (Base64 '=', multiline YAML & block scalars, escaped JSON comma, NBSP linear time)
  const ejDepth2 = JSON.stringify({ outer: JSON.stringify({ msg: JSON.stringify({ api_key: 'abc"def123XYZsecret' }) }) });
  const ejDepth2Expected = JSON.stringify({ outer: JSON.stringify({ msg: JSON.stringify({ api_key: '[SECRET_REDACTED:kv_secret]' }) }) });
  const cases = [
    ['secret:\n  api_key: supersecretvalue123456', 'secret:\n  api_key: [SECRET_REDACTED:kv_secret]', 1],
    ['secret:\n  "api_key": "supersecretvalue123456"', 'secret:\n  "api_key": "[SECRET_REDACTED:kv_secret]"', 1],
    ['password:\n  Hunter2LongValue9', 'password:\n  [SECRET_REDACTED:kv_secret]', 1],
    ['password:\n  FirstSecretLine123\n  SecondSecretLine456\nnext_key: safe_val_123456', 'password:\n  [SECRET_REDACTED:kv_secret]\n  [SECRET_REDACTED:kv_secret]\nnext_key: safe_val_123456', 1],
    ['api_secret: |-\n  BlockSecretOne123\n  BlockSecretTwo456\npublic_name: demo', 'api_secret: |-\n  [SECRET_REDACTED:kv_secret]\n  [SECRET_REDACTED:kv_secret]\npublic_name: demo', 1],
    ['api_secret: |2\n    MoreIndentedLine123\n  DeclaredIndentLine456\npublic_name: demo', 'api_secret: |2\n    [SECRET_REDACTED:kv_secret]\n  [SECRET_REDACTED:kv_secret]\npublic_name: demo', 1],
    ['- api_secret: |2\n      SeqMoreIndented123\n    SeqDeclaredIndent456\n  public_name: demo', '- api_secret: |2\n      [SECRET_REDACTED:kv_secret]\n    [SECRET_REDACTED:kv_secret]\n  public_name: demo', 1],
    ['- api_secret: |-\n    SeqBlockSecret123\n    SeqBlockSecret456\n  public_name: demo', '- api_secret: |-\n    [SECRET_REDACTED:kv_secret]\n    [SECRET_REDACTED:kv_secret]\n  public_name: demo', 1],
    ['password: FirstInlineSecret123\n  SecondContinuation456\npublic_name: demo', 'password: [SECRET_REDACTED:kv_secret]\n  [SECRET_REDACTED:kv_secret]\npublic_name: demo', 1],
    ['password: FirstFoldedSecret123\n\n  FoldedAfterBlankLine456\npublic_name: demo', 'password: [SECRET_REDACTED:kv_secret]\n\n  [SECRET_REDACTED:kv_secret]\npublic_name: demo', 1],
    ['{"Authorization": "Bearer tok\u2028secret1234"}', '{"Authorization": "Bearer [SECRET_REDACTED:auth_header]"}', 1],
    ['api_key: supersecret\u2028public_tail', 'api_key: [SECRET_REDACTED:kv_secret]\u2028public_tail', 1],
    [`api_key: /etc/A${'a'.repeat(2000)}!`, `api_key: /etc/A${'a'.repeat(2000)}!`, 0],
    ['{"password": "🔑abcd"}', '{"password": "🔑abcd"}', 0],
    ['Authorization:\n  Bearer supersecrettoken12345', 'Authorization:\n  Bearer [SECRET_REDACTED:auth_header]', 1],
    ['api_key: SYNTHETIC123=', 'api_key: [SECRET_REDACTED:kv_secret]', 1],
    ['GITHUB_TOKEN=dGVzdC1zZWNyZXQtMTIzNA==', 'GITHUB_TOKEN=[SECRET_REDACTED:kv_secret]', 1],
    ['api_token:\n  prod_api_key: supersecretvalue123456', 'api_token:\n  prod_api_key: [SECRET_REDACTED:kv_secret]', 1],
    ['{\\"api_key\\": \\"supersecretvalue123456\\"}', '{\\"api_key\\": \\"[SECRET_REDACTED:kv_secret]\\"}', 1],
    ['{\\"api_key\\": \\"abc\\\\\\"def123456\\"}', '{\\"api_key\\": \\"[SECRET_REDACTED:kv_secret]\\"}', 1],
    [ejDepth2, ejDepth2Expected, 1],
    ['{\\"Authorization\\": \\"Bearer supersecretvalue123456\\"}', '{\\"Authorization\\": \\"Bearer [SECRET_REDACTED:auth_header]\\"}', 1],
    ['{\\"Authorization\\": \\"Bearer tok12345,part2secret\\"}', '{\\"Authorization\\": \\"Bearer [SECRET_REDACTED:auth_header]\\"}', 1],
    ['pa\u017fword=Hunter2LongValue9', 'pa\u017fword=Hunter2LongValue9', 0],
    ['api_key:\ufeffsecretvalue12', 'api_key:\ufeff[SECRET_REDACTED:kv_secret]', 1],
    ['api_key:\u0085secretvalue12', 'api_key:[SECRET_REDACTED:kv_secret]', 1],
  ];
  for (const [input, expected, expCount] of cases) {
    const jsRes = redactSecrets(input, { enabled: true });
    assert.equal(jsRes.text, expected, `JS mismatch for ${JSON.stringify(input)}`);
    assert.equal(jsRes.count, expCount, `JS count mismatch for ${JSON.stringify(input)}`);
  }
  const pyCheck = spawnSync(PY, [
    '-c',
    [
      'import importlib.util, json, os, sqlite3, stat, sys, tempfile, time',
      `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
      'import indexer',
      `sp = importlib.util.spec_from_file_location('sei', ${JSON.stringify(path.join(ROOT, 'scripts', 'session-export-incremental.py'))})`,
      'sei = importlib.util.module_from_spec(sp); sp.loader.exec_module(sei)',
      'cases = json.loads(sys.stdin.buffer.read().decode("utf-8"))',
      'out = []',
      'for inp, _, _ in cases:',
      '    t, c, r = indexer.redact_secrets_text(inp)',
      '    out.append([t, c, r])',
      // F03: Verify fallback NBSP & unclosed escaped-quote backslash flood run in linear time (<40ms CPU) and redact escaped JSON/Base64/YAML
      'sei._indexer = None',
      't_nbsp = time.process_time()',
      'sei.redact(\'"Authorization": "Bearer\' + ("\\u00a0" * 4000))',
      'sei.redact(\'{\\\\"api_key\\\\": \\\\"\' + ("\\\\\\\\a" * 4000))',
      'sei.redact(\'api_key: "\' + (\'api_key: "\' * 2000))',
      'nbsp_ms = (time.process_time() - t_nbsp) * 1000.0',
      'assert nbsp_ms < 40.0, f"fallback linear-time scanner regressed: {nbsp_ms:.2f}ms"',
      'fb_cov = sei.redact("api_key: SYNTHETIC123=\\nAuthorization:\\n  Bearer multilinebearer99\\n- api_secret: |-\\n    BlockVal99\\n  public_name: demo\\npassword: InlineStart1\\n  InlineCont2\\n{\\\\\\"Authorization\\\\\\": \\\\\\"Bearer escauthval88,part2\\\\\\"}")',
      'for leak in ("SYNTHETIC123=", "multilinebearer99", "BlockVal99", "InlineStart1", "InlineCont2", "escauthval88", "part2"):',
      '    assert leak not in fb_cov, (leak, fb_cov)',
      'assert "  public_name: demo" in fb_cov, fb_cov',
      // F04: Verify indexer._get_jieba rejects group-writable intermediate .venv/lib on POSIX
      'if os.name != "nt":',
      '    with tempfile.TemporaryDirectory() as td:',
      '        bad_lib = os.path.join(td, "lib")',
      '        sp_dir = os.path.join(bad_lib, "python3.12", "site-packages")',
      '        os.makedirs(sp_dir, exist_ok=True)',
      '        os.chmod(bad_lib, 0o775)',
      '        old_v = os.environ.get("GITEA_VENV_PATH")',
      '        old_tried = indexer._JIEBA_TRIED',
      '        try:',
      '            os.environ["GITEA_VENV_PATH"] = td',
      '            indexer._JIEBA_TRIED = False',
      '            indexer._get_jieba()',
      '            assert sp_dir not in sys.path, "group-writable .venv/lib must not enter sys.path"',
      '        finally:',
      '            indexer._JIEBA_TRIED = old_tried',
      '            if old_v is None: os.environ.pop("GITEA_VENV_PATH", None)',
      '            else: os.environ["GITEA_VENV_PATH"] = old_v',
      // F09: Verify _snapshot_immutable_sigs detects header [24:40] change counter mutation even when size & mtime stay identical
      'with tempfile.TemporaryDirectory() as td:',
      '    db_f = os.path.join(td, "idx.sqlite")',
      '    c = sqlite3.connect(db_f); c.execute("CREATE TABLE t(x INT)"); c.execute("INSERT INTO t VALUES (1)"); c.commit(); c.close()',
      '    sig_before = indexer._snapshot_immutable_sigs(db_f, db_f + "-wal")',
      '    st0 = os.stat(db_f)',
      '    raw_b = bytearray(open(db_f, "rb").read())',
      '    raw_b[27] = (raw_b[27] + 1) & 0xFF',
      '    with open(db_f, "wb") as wf: wf.write(raw_b)',
      '    os.utime(db_f, ns=(st0.st_atime_ns, st0.st_mtime_ns))',
      '    sig_after = indexer._snapshot_immutable_sigs(db_f, db_f + "-wal")',
      '    assert sig_before != sig_after, "SQLite header change counter mutation must invalidate immutable signature"',
      'sys.stdout.buffer.write((json.dumps(out) + "\\n").encode("utf-8"))',
    ].join('\n'),
  ], {
    input: JSON.stringify(cases),
    encoding: 'utf8',
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  assert.equal(pyCheck.status, 0, pyCheck.stderr);
  const pyOut = JSON.parse(pyCheck.stdout);
  for (let i = 0; i < cases.length; i += 1) {
    assert.equal(pyOut[i][0], cases[i][1], `Python mismatch at case #${i}`);
    assert.equal(pyOut[i][1], cases[i][2], `Python count mismatch at case #${i}`);
  }

  // 5. F02: End-to-end MCP `read_file` (including offset starting on indented value line & block scalars) and `search_code` redaction
  const f02Mirror = path.join(dir, 'f02-mirror');
  const f02Work = path.join(dir, 'f02-work');
  const f02Home = path.join(dir, 'f02-home');
  fs.mkdirSync(path.join(f02Mirror, 'acme'), { recursive: true });
  fs.mkdirSync(f02Work, { recursive: true });
  fs.mkdirSync(f02Home, { recursive: true });
  const f02Env = makeEnv(f02Home, dir, { GITEA_MIRROR_ROOT: f02Mirror, GITEA_OWNERS: 'acme' });
  initRepoMain(f02Work, f02Env);
  fs.writeFileSync(
    path.join(f02Work, 'secrets-multiline.yaml'),
    [
      'password:',
      '  PlainMultilineSecret9988',
      '  PlainContinuationLine7766',
      'api_secret: |-',
      '  LiteralBlockSecretOne5544',
      '  LiteralBlockSecretTwo3322',
      'Authorization:',
      '  Bearer IndentedBearerSecret1122',
      'safe_tail: public_ok_value',
      '',
    ].join('\n'),
  );
  runGit(['-C', f02Work, 'add', '.'], f02Env);
  runGit(['-C', f02Work, 'commit', '-qm', 'add multiline secrets'], f02Env);
  runGit(['clone', '-q', '--bare', f02Work, path.join(f02Mirror, 'acme', 'cfg.git')], f02Env);
  runGit([`--git-dir=${path.join(f02Mirror, 'acme', 'cfg.git')}`, 'symbolic-ref', 'HEAD', 'refs/heads/main'], f02Env);

  const prevMir = process.env.GITEA_MIRROR_ROOT;
  const prevOwn = process.env.GITEA_OWNERS;
  const prevCli = process.env.GITEA_SEARCH_CLI;
  try {
    process.env.GITEA_MIRROR_ROOT = f02Mirror;
    process.env.GITEA_OWNERS = 'acme';
    process.env.GITEA_SEARCH_CLI = f02Env.GITEA_SEARCH_CLI;
    const mcpMod = await import(`${pathToFileURL(path.join(ROOT, 'lib', 'server.mjs')).href}?f02mcp=${Date.now()}`);
    const pageFromValue = await mcpMod.readFile({ repo: 'acme/cfg', path: 'secrets-multiline.yaml', offset: 1, limit: 5 });
    assert.equal(pageFromValue.isError, undefined, pageFromValue.text);
    for (const leaked of ['PlainMultilineSecret9988', 'PlainContinuationLine7766', 'LiteralBlockSecretOne5544', 'LiteralBlockSecretTwo3322']) {
      assert.equal(pageFromValue.text.includes(leaked), false, `read_file paginated from value line leaked ${leaked}: ${pageFromValue.text}`);
    }
    assert.ok(pageFromValue._audit.redactedHits >= 2, `expected redactedHits >= 2 on paginated read, got ${JSON.stringify(pageFromValue._audit)}`);

    const searchIndented = await mcpMod.searchCode({ query: 'LiteralBlockSecretTwo3322', repo: 'acme/cfg' });
    assert.equal(searchIndented.isError, undefined, searchIndented.text);
    assert.equal(searchIndented.text.includes('LiteralBlockSecretTwo3322'), false, `search_code leaked indented block scalar secret: ${searchIndented.text}`);
    assert.match(searchIndented.text, /\[SECRET_REDACTED:kv_secret\]/);
  } finally {
    if (prevMir === undefined) delete process.env.GITEA_MIRROR_ROOT; else process.env.GITEA_MIRROR_ROOT = prevMir;
    if (prevOwn === undefined) delete process.env.GITEA_OWNERS; else process.env.GITEA_OWNERS = prevOwn;
    if (prevCli === undefined) delete process.env.GITEA_SEARCH_CLI; else process.env.GITEA_SEARCH_CLI = prevCli;
  }

  const floodBuilders = [
    ['bearer_space', (s) => '"Authorization": "Bearer ' + ' '.repeat(50_000 * s)],
    ['bearer_nbsp', (s) => '"Authorization": "Bearer' + '\u00a0'.repeat(15_000 * s)],
    ['escaped_json_quote', (s) => '{\\"api_key\\": \\"' + '\\\\a'.repeat(8_000 * s)],
    ['repeated_kv_quote', (s) => 'api_key: "' + 'api_key: "'.repeat(3_000 * s)],
    ['drive_backslash', (s) => 'C:' + '\\'.repeat(8_000 * s) + '"'],
    ['unclosed_backslash_quote', (s) => 'api_key: ' + '\\'.repeat(4_000 * s) + '"' + '\\'.repeat(4_000 * s)],
  ];
  for (const [label, build] of floodBuilders) {
    const inp1 = build(1);
    const inp4 = build(4);
    redactSecrets(inp1, { enabled: true }); // JIT warm-up
    const s1 = [];
    const s4 = [];
    for (let i = 0; i < 5; i += 1) {
      let u0 = process.cpuUsage();
      redactSecrets(inp1, { enabled: true });
      let du = process.cpuUsage(u0);
      s1.push((du.user + du.system) / 1000);

      u0 = process.cpuUsage();
      redactSecrets(inp4, { enabled: true });
      du = process.cpuUsage(u0);
      s4.push((du.user + du.system) / 1000);
    }
    const tFlood1 = Math.min(...s1);
    const tFlood4 = Math.min(...s4);
    const floodRatio = tFlood4 / Math.max(tFlood1, process.platform === 'win32' ? 16 : 2);
    assert.ok(floodRatio < 10 && tFlood4 < 10000, `${label} flood regressed (ratio=${floodRatio.toFixed(2)}, t1=${tFlood1.toFixed(1)}ms, t4=${tFlood4.toFixed(1)}ms)`);
  }
});
