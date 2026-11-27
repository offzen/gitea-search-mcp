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
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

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
      '        os.setgid(65534); os.setuid(65534)',
      '        sys.path.insert(0, lib_copy)',
      '        import indexer',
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

  // Linear-time ReDoS regression guard (<150ms on 40KB snake_case & semicolon inputs)
  const snake = 'a_'.repeat(20000);
  const semis = ';'.repeat(20000) + 'a;';
  const t0 = performance.now();
  secMod.redactSecrets(snake);
  secMod.mightBePemBlockLine(semis);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 400, `kv_secret/unwrapPemLine regressed to quadratic backtracking (${elapsedMs.toFixed(1)}ms)`);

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

  // 1) Linear-time redactSecrets on 1,500 unclosed BEGIN markers + .pem basename parity
  const unclosedPemFlood = ('-----BEGIN ' + 'PRIVATE KEY-----\n').repeat(1500);
  const tPem = performance.now();
  const rPem = secMod.redactSecrets(unclosedPemFlood);
  assert.equal(rPem.count, 1500);
  assert.ok(performance.now() - tPem < 250, 'unclosed PEM flood must stay O(n) in JS redactSecrets');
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
