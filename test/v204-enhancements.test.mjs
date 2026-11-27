#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * test/v204-enhancements.test.mjs
 * End-to-end regressions for v2.0.4 enhancements:
 *   - B1: MCP initialize `instructions` + GITEA_COMPACT_TOOL_DESC / --compact-desc
 *   - A4: read_file header line range + optional `line_numbers: true` within byte budget
 *   - A3: list_repositories `detail: true` (SQLite metadata, zero git spawns) + `stale`
 *   - C1 + B2: FTS5 multi-word `AND -> bounded OR` fallback + `INDEX_NOT_BUILT:` prefix
 *   - C4 + A1 + C3: `.env.example` indexing, `GITEA_INDEX_EXTS` (+ `kind: "code"`), `GITEA_SESSION_PATHS` & incremental fingerprint invalidation
 *   - A2 + B3: multi-owner `sync.sh` / `sync_mirror` + targeted `sync_mirror({ repo })` + `PARTIAL_SYNC`
 *   - E + Extras: `scripts/import-local.sh` + `extras/clients/` & `extras/systemd/` validation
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
import { dumpSchema, SERVER_INSTRUCTIONS, TOOLS } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const PY = IS_WIN ? 'python' : 'python3';

function cleanEnv(home, overrides = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  for (const k of Object.keys(env)) {
    if (/^(GITEA_|GITQ_|GTS_)/.test(k)) delete env[k];
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'V204 Test',
    GIT_AUTHOR_EMAIL: 'v204@example.invalid',
    GIT_COMMITTER_NAME: 'V204 Test',
    GIT_COMMITTER_EMAIL: 'v204@example.invalid',
    ...overrides,
  };
}

function runGit(args, env, cwd) {
  const r = spawnSync('git', args, { env, cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

test('v2.0.4 B1: MCP initialize exposes SERVER_INSTRUCTIONS and compact descriptions are opt-in', { timeout: 30000 }, async (t) => {
  const full = dumpSchema();
  const compactDesc = dumpSchema({ compactDescriptions: true });
  const fullDescBytes = full.functions.reduce((sum, f) => sum + Buffer.byteLength(f.description, 'utf8'), 0);
  const compactDescBytes = compactDesc.functions.reduce((sum, f) => sum + Buffer.byteLength(f.description, 'utf8'), 0);
  assert.ok(compactDescBytes < fullDescBytes * 0.5, `compact descriptions (${compactDescBytes}B) should be <50% of full (${fullDescBytes}B)`);
  assert.deepEqual(
    full.functions.map((f) => f.description),
    TOOLS.map((tool) => tool.description),
  );

  const cliCompact = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp-server'), '--dump-schema', '--compact', '--compact-desc'], {
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(cliCompact.status, 0, cliCompact.stderr);
  assert.equal(JSON.parse(cliCompact.stdout).functions.length, 5);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-204-b1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const env = cleanEnv(home, {
    GITEA_MIRROR_ROOT: path.join(dir, 'mirror'),
    GITEA_OWNERS: 'acme',
    GITEA_COMPACT_TOOL_DESC: '1',
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server')],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'v204-b1-client', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const instructions = client.getInstructions();
    assert.equal(instructions, SERVER_INSTRUCTIONS);
    assert.match(instructions, /files_only/);
    assert.match(instructions, /default-branches/);
    assert.match(instructions, /sync_mirror/);
    assert.match(instructions, /PARTIAL_RESULT/);
    const listed = await client.listTools();
    const listedBytes = JSON.stringify(listed.tools).length;
    assert.ok(listedBytes < JSON.stringify(TOOLS).length * 0.85, 'GITEA_COMPACT_TOOL_DESC=1 must shorten tools/list descriptions');
  } finally {
    await client.close().catch(() => {});
  }
});

test('v2.0.4 A3/A4/B2/C1/C4/A1/C3: FTS fallback, .env.example, GITEA_INDEX_EXTS/SESSION_PATHS, line_numbers & repo detail', { timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-204-fts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });

  const env = cleanEnv(home, {
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'acme',
    GITEA_ALLOW_NO_JIEBA: '1',
    ...(IS_WIN ? {} : { GITEA_SEARCH_CLI: path.join(ROOT, 'bin', 'gts') }),
  });

  runGit(['init', '-q', work], env);
  runGit(['-C', work, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
  fs.mkdirSync(path.join(work, '复盘'), { recursive: true });
  fs.writeFileSync(path.join(work, '.env'), 'REAL_ENV_SECRET=sk-proj-abcdefghijklmnopqrstuvwxyz123456\n');
  fs.writeFileSync(path.join(work, '.env.example'), 'PORT=8080\nTEMPLATE_CONFIG_KEY=demo_placeholder\n');
  fs.writeFileSync(path.join(work, 'app.yaml.sample'), 'server:\n  listen_addr: 127.0.0.1\n  sample_flag: enabled_v204\n');
  fs.writeFileSync(path.join(work, 'runbook.md'), '# Proxy Runbook\ncaddy reverseproxy badgateway502 renewal handling\nnoisewordonly filler\n');
  fs.writeFileSync(path.join(work, 'unrelated.md'), '# Noise Doc\nnoisewordonly single term\n');
  fs.writeFileSync(path.join(work, '复盘', 'incident-01.md'), '# Postmortem\nretrospective_session_marker_v204 root cause\n');
  fs.writeFileSync(path.join(work, 'service.py'), 'def compute_py_docstring_marker():\n    """UniquePythonSourceDocstringV204"""\n    return 42\n');
  runGit(['-C', work, 'add', '.'], env);
  runGit(['-C', work, 'commit', '-q', '-m', 'seed v204 fixtures'], env);
  runGit(['clone', '-q', '--mirror', work, path.join(mirror, 'acme', 'ops.git')], env);

  // 1. Before index build: B2 INDEX_NOT_BUILT error code prefix
  const preCheck = spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'caddy', '--json'], {
    env,
    encoding: 'utf8',
  });
  const preJson = JSON.parse(preCheck.stdout);
  assert.match(preJson.error, /^INDEX_NOT_BUILT:/);

  // 2. Build default index -> .env.example & .yaml.sample indexed as config; .env excluded; .py excluded by default
  const build1 = spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '--build'], {
    env,
    encoding: 'utf8',
  });
  assert.equal(build1.status, 0, build1.stderr);

  const tplHit = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'TEMPLATE_CONFIG_KEY', '--kind', 'config', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(tplHit.total, 1, '.env.example must be indexed under kind=config');
  assert.equal(tplHit.results[0].path, '.env.example');

  const sampleHit = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'sample_flag', '--kind', 'config', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(sampleHit.total, 1, 'app.yaml.sample must be indexed under kind=config');

  const pyBefore = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'UniquePythonSourceDocstringV204', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(pyBefore.total, 0, '.py must not enter FTS by default');

  // 3. C1: 4-term query where only 3 terms exist in runbook.md -> triggers partial_or_fallback, excludes 1-term unrelated.md
  const fbHit = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'caddy reverseproxy badgateway502 nonexistent_extra_term', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(fbHit.match_mode, 'partial_or_fallback');
  assert.equal(fbHit.total, 1);
  assert.equal(fbHit.results[0].path, 'runbook.md');

  const oneTermNoise = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'noisewordonly absent_two absent_three', '--json'], {
    env, encoding: 'utf8',
  }).stdout);
  assert.equal(oneTermNoise.total, 0, 'single-term overlap must be rejected in OR fallback');

  // 4. A1 + C3: Enable GITEA_INDEX_EXTS=+.py and GITEA_SESSION_PATHS=复盘 incrementally (WITHOUT --full!)
  const envCustom = { ...env, GITEA_INDEX_EXTS: '+.py', GITEA_SESSION_PATHS: '复盘' };
  const build2 = spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '--build'], {
    env: envCustom,
    encoding: 'utf8',
  });
  assert.equal(build2.status, 0, build2.stderr);

  const pyAfter = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'UniquePythonSourceDocstringV204', '--kind', 'code', '--json'], {
    env: envCustom, encoding: 'utf8',
  }).stdout);
  assert.equal(pyAfter.total, 1, 'GITEA_INDEX_EXTS=+.py must index .py under kind=code incrementally without --full');
  assert.equal(pyAfter.results[0].path, 'service.py');

  const sessAfter = JSON.parse(spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--mirror-root', mirror, '-o', 'acme', '-q', 'retrospective_session_marker_v204', '--kind', 'session', '--json'], {
    env: envCustom, encoding: 'utf8',
  }).stdout);
  assert.equal(sessAfter.total, 1, 'GITEA_SESSION_PATHS=复盘 must reclassify 复盘/*.md as kind=session incrementally');

  // 5. MCP end-to-end check for A3 (list_repositories detail:true) and A4 (read_file line_numbers:true)
  if (!IS_WIN) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'bin', 'mcp-server')],
      env: envCustom,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'v204-e2e-client', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      const reposPlain = await client.callTool({ name: 'list_repositories', arguments: {} });
      assert.doesNotMatch(reposPlain.content[0].text, /branch=/);

      const reposDetail = await client.callTool({ name: 'list_repositories', arguments: { detail: true } });
      assert.match(reposDetail.content[0].text, /acme\/ops\tbranch=main head=[0-9a-f]{12} docs=6 indexed=20/);

      const readPlain = await client.callTool({ name: 'read_file', arguments: { repo: 'acme/ops', path: 'service.py' } });
      assert.match(readPlain.content[0].text, /^# acme\/ops@main:service\.py \(lines 1-3 of 3\)\n\ndef compute_py_docstring_marker/);

      const readNum = await client.callTool({ name: 'read_file', arguments: { repo: 'acme/ops', path: 'service.py', offset: 1, limit: 2, line_numbers: true } });
      assert.match(readNum.content[0].text, /^# acme\/ops@main:service\.py \(lines 2-3 of 3\)\n\n2→     """UniquePythonSourceDocstringV204"""\n3→     return 42$/);

      const docsFb = await client.callTool({ name: 'search_docs', arguments: { query: 'caddy reverseproxy badgateway502 nonexistent_extra_term' } });
      assert.match(docsFb.content[0].text, /已自动回退相关度部分词匹配/);
    } finally {
      await client.close().catch(() => {});
    }
  }
});

test('v2.0.4 A2/B3/E/Extras: multi-owner sync.sh, targeted sync_mirror(repo), import-local.sh & extras templates', { skip: IS_WIN, timeout: 45000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-204-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const srcA = path.join(dir, 'repo-alpha');
  const srcB = path.join(dir, 'repo-beta');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home);

  const env = cleanEnv(home, { GITEA_ALLOW_NO_JIEBA: '1' });
  for (const [src, marker] of [[srcA, 'AlphaMultiOwnerToken'], [srcB, 'BetaMultiOwnerToken']]) {
    fs.mkdirSync(src);
    runGit(['init', '-q', src], env);
    runGit(['-C', src, 'symbolic-ref', 'HEAD', 'refs/heads/main'], env);
    fs.writeFileSync(path.join(src, 'README.md'), `# Repo\n${marker}\n`);
    runGit(['-C', src, 'add', '.'], env);
    runGit(['-C', src, 'commit', '-q', '-m', 'init'], env);
  }

  // 1. E: import-local.sh imports local checkouts into two owners and indexes them
  const imp1 = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirror, '--owner', 'org-one', srcA], {
    env, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(imp1.status, 0, `${imp1.stdout}\n${imp1.stderr}`);
  assert.match(imp1.stdout, /mcpServers/);

  const imp2 = spawnSync('bash', [path.join(ROOT, 'scripts', 'import-local.sh'), '--mirror-root', mirror, '--owner', 'org-two', srcB], {
    env, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(imp2.status, 0, `${imp2.stdout}\n${imp2.stderr}`);

  // 2. Push new commits to both source repos, then run multi-owner sync_mirror & targeted sync_mirror({ repo })
  fs.writeFileSync(path.join(srcA, 'README.md'), '# Repo\nAlphaMultiOwnerToken\nAlphaFreshPushV204\n');
  runGit(['-C', srcA, 'commit', '-q', '-am', 'update alpha'], env);
  fs.writeFileSync(path.join(srcB, 'README.md'), '# Repo\nBetaMultiOwnerToken\nBetaFreshPushV204\n');
  runGit(['-C', srcB, 'commit', '-q', '-am', 'update beta'], env);

  const multiEnv = {
    ...env,
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'org-one,org-two',
    GITEA_SEARCH_CLI: path.join(ROOT, 'bin', 'gts'),
  };

  // Targeted single-repo sync first: only org-two/repo-beta should receive its new commit
  const singleSync = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--sync-only', '--json', '--repo=org-two/repo-beta'], {
    env: multiEnv, encoding: 'utf8', timeout: 25000,
  });
  assert.equal(singleSync.status, 0, `${singleSync.stdout}\n${singleSync.stderr}`);
  const singlePayload = JSON.parse(singleSync.stdout);
  assert.equal(singlePayload.enum_source, 'only');
  assert.equal(singlePayload.ok, 1);

  const checkBeta = JSON.parse(spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--json', '--', 'BetaFreshPushV204'], {
    env: multiEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(checkBeta.total, 1, 'targeted repo sync must fetch org-two/repo-beta');

  const checkAlphaBefore = JSON.parse(spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--json', '--', 'AlphaFreshPushV204'], {
    env: multiEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(checkAlphaBefore.total, 0, 'targeted sync on org-two/repo-beta must not touch org-one/repo-alpha');

  // Full multi-owner sync: brings org-one/repo-alpha up to date too
  const fullMulti = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--sync-only', '--json'], {
    env: multiEnv, encoding: 'utf8', timeout: 25000,
  });
  assert.equal(fullMulti.status, 0, `${fullMulti.stdout}\n${fullMulti.stderr}`);
  const fullPayload = JSON.parse(fullMulti.stdout);
  assert.deepEqual(fullPayload.owners, ['org-one', 'org-two']);
  assert.equal(fullPayload.ok, 2);

  const checkAlphaAfter = JSON.parse(spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '-D', '--json', '--', 'AlphaFreshPushV204'], {
    env: multiEnv, encoding: 'utf8',
  }).stdout);
  assert.equal(checkAlphaAfter.total, 1, 'multi-owner sync must update FTS index across all owners');

  // 3. Partial sync reporting: break org-two remote and verify PARTIAL_SYNC banner via MCP server
  fs.mkdirSync(path.join(mirror, 'org-two', 'broken.git'), { recursive: true });
  runGit(['init', '-q', '--bare', path.join(mirror, 'org-two', 'broken.git')], env);
  // multi-remote (0 remotes) triggers FAIL head broken :: HEAD_UNVERIFIED_REMOTE_COUNT while org-one succeeds
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server')],
    env: multiEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'v204-sync-client', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const partialRes = await client.callTool({ name: 'sync_mirror', arguments: {} });
    assert.equal(partialRes.isError, true);
    assert.match(partialRes.content[0].text, /PARTIAL_SYNC/);
    assert.match(partialRes.content[0].text, /失败 owner: org-two/);
  } finally {
    await client.close().catch(() => {});
  }

  // 4. Extras client templates & render-configs.sh validation
  const clientsDir = path.join(ROOT, 'extras', 'clients');
  for (const name of [
    '01-claude-desktop.jsonc',
    '02-antigravity.jsonc',
    '03-vscode-copilot.jsonc',
    '04-cline.jsonc',
    '05-zed.jsonc',
  ]) {
    const raw = fs.readFileSync(path.join(clientsDir, name), 'utf8');
    assert.doesNotMatch(raw, /^\s*#/m, `${name} must use standard // JSONC comments, not #`);
    const stripped = raw.replace(/^\s*\/\/.*$/gm, '').trim();
    const parsed = JSON.parse(stripped);
    const serialized = JSON.stringify(parsed);
    assert.doesNotMatch(serialized, /GITEA_SEARCH_CONFIG/, `${name} must not hardcode GITEA_SEARCH_CONFIG`);
    assert.doesNotMatch(serialized, /NODE_PATH/, `${name} must not include obsolete NODE_PATH`);
  }

  const renderedOut = path.join(dir, 'rendered-clients');
  const renderRes = spawnSync('bash', [
    path.join(clientsDir, 'render-configs.sh'),
    '--mirror-root', mirror,
    '--owners', 'org-one,org-two',
    '--out-dir', renderedOut,
  ], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(renderRes.status, 0, `${renderRes.stdout}\n${renderRes.stderr}`);
  for (const jsonName of [
    '01-claude-desktop.json',
    '02-antigravity.json',
    '03-vscode-copilot.json',
    '04-cline.json',
    '05-zed.json',
  ]) {
    const parsed = JSON.parse(fs.readFileSync(path.join(renderedOut, jsonName), 'utf8'));
    assert.ok(typeof parsed === 'object' && parsed !== null);
  }
});
