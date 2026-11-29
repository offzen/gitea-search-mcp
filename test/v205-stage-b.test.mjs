#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * Stage B regression & parity suite for v2.0.5:
 *   - E1: config.json gitea.{url, remote, git_user} Node/Python byte-identical resolution,
 *         credential/option-injection fail-closed guards, R5 gitea.token warning preservation,
 *         .sync-token boolean flag, and end-to-end sync_mirror -> gts -> sync.sh forwarding.
 *   - E2: --show-effective-config full runtime_policy + sources dictionary across bin/gts,
 *         lib/indexer.py, and bin/mcp-server with zero secret echo.
 *   - E3: Windows verified-Python <pkgRoot>/bin/gts fallback (shell:false, Store alias skip,
 *         Python >= 3.10 floor, symlinked bin/gts rejection, and cache revalidation).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const IS_WIN = process.platform === 'win32';
const NODE_CONFIG = new URL('../lib/config.mjs', import.meta.url);

const CLEAN_ENV_KEYS = [
  'GITEA_MIRROR_ROOT', 'GITEA_MIRROR_PATH', 'GITQ_MIRROR_ROOT',
  'GITEA_OWNERS', 'GITEA_OWNER', 'GITQ_OWNER', 'GITEA_SEARCH_CONFIG',
  'GITEA_URL', 'GITEA_API_BASE', 'GITQ_API_BASE',
  'GITEA_REMOTE', 'GITQ_REMOTE', 'GITEA_GIT_USER', 'GITQ_GIT_USER',
  'GITEA_TOKEN', 'GITEA_API_TOKEN', 'GITQ_API_TOKEN',
  'GITEA_SEARCH_CLI', 'GTS_BIN', 'GITQ_BIN', 'GITEA_VENV_PATH', 'GITQ_VENV_PATH',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA',
  'GITEA_VECTOR_ENABLED', 'GITEA_VECTOR_DEFAULT_MODE',
  'GITEA_EMBED_PROVIDER', 'GITEA_EMBED_QUERY_URL', 'GITEA_EMBED_MODEL',
  'GITEA_EMBED_DIMENSION', 'GITEA_EMBED_QUERY_PREFIX', 'GITEA_EMBED_API_KEY',
  'GITEA_VECTOR_STORE', 'GITEA_VECTOR_URL', 'GITEA_VECTOR_COLLECTION',
  'GITEA_VECTOR_REPO_FILTER_MODE', 'GITEA_VECTOR_API_KEY',
  'GITEA_REDACT_SECRETS', 'GITEA_BLOCK_SENSITIVE_PATHS', 'GITEA_COMPACT_TOOL_DESC',
  'GITEA_MAX_RESULTS', 'GITQ_MAX_RESULTS', 'GITEA_MAX_SEARCH_BYTES', 'GITQ_MAX_SEARCH_BYTES',
  'GITEA_MAX_LINE_BYTES', 'GITQ_MAX_LINE_BYTES', 'GITEA_MAX_READ_BYTES', 'GITQ_MAX_READ_BYTES',
  'GITEA_READ_DEFAULT_LINES', 'GITQ_READ_DEFAULT_LINES', 'GITEA_MAX_BLOB_BYTES',
  'GITEA_MAX_CHILD_OUTPUT_BYTES', 'GITEA_MAX_CONCURRENCY', 'GITEA_SYNC_TIMEOUT',
  'GITEA_INDEX_EXTS', 'GITEA_SESSION_PATHS', 'GITEA_EXCLUDE_REPOS',
  'GITEA_ALLOW_NO_JIEBA', 'GITQ_ALLOW_NO_JIEBA', 'GITEA_PERF_LOG',
  'GITEA_AUDIT_LOG', 'GITEA_AUDIT_INCLUDE_QUERY',
];

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-v205-b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { dir, home };
}

function cleanEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
  for (const k of CLEAN_ENV_KEYS) {
    if (!(k in extra)) delete env[k];
  }
  return env;
}

function resolveBoth(args, env) {
  const jsCode = [
    `import { resolveConfig } from ${JSON.stringify(NODE_CONFIG.href)}`,
    `console.log(JSON.stringify(resolveConfig(${JSON.stringify(args)})))`,
  ].join(';');
  const jsRes = spawnSync(process.execPath, ['--input-type=module', '-e', jsCode], { encoding: 'utf8', env });
  assert.equal(jsRes.status, 0, jsRes.stderr);

  const pyArgs = {
    cli_root: args.mirrorRoot,
    cli_owners: args.owners,
    config_path: args.configPath,
    project_dir: args.projectDir,
  };
  for (const k of Object.keys(pyArgs)) if (pyArgs[k] === undefined) delete pyArgs[k];
  const pyCode = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'from config import resolve_config',
    `print(json.dumps(resolve_config(**json.loads(${JSON.stringify(JSON.stringify(pyArgs))}))))`,
  ].join(';');
  const pyRes = spawnSync(PY, ['-c', pyCode], { encoding: 'utf8', env });
  assert.equal(pyRes.status, 0, pyRes.stderr);

  const jsObj = JSON.parse(jsRes.stdout);
  const pyObj = JSON.parse(pyRes.stdout);
  assert.deepEqual(jsObj, pyObj, 'Node and Python resolveConfig must match byte-for-byte');
  return jsObj;
}

test('v2.0.5 E1: gitea.{url, remote, git_user} parity, env precedence, sync-token boolean, and credential guards', (t) => {
  const { dir, home } = makeSandbox(t);
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(mirror, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  const tokCanary = ['SYNC', 'TOKEN', 'CANARY', '9911'].join('-');

  fs.writeFileSync(cfgPath, JSON.stringify({
    gitea: {
      owners: ['acme'],
      url: 'https://git.acme.invalid/forge/',
      remote: 'forgejo-acme',
      git_user: 'oauth2',
      token: tokCanary,
    },
    storage: { mirror_root: mirror },
  }));

  // 1) File values + R5 non-echoing warning on gitea.token + unset token boolean
  const fromFile = resolveBoth({ configPath: cfgPath }, cleanEnv(home));
  assert.equal(fromFile.valid, true);
  assert.deepEqual(fromFile.sources, { mirror_root: 'explicit-config', owners: 'explicit-config' });
  assert.deepEqual(fromFile.gitea, {
    url: 'https://git.acme.invalid/forge',
    remote: 'forgejo-acme',
    git_user: 'oauth2',
    token_configured: false,
    sources: {
      url: 'explicit-config',
      remote: 'explicit-config',
      git_user: 'explicit-config',
      token: 'unset',
    },
  });
  assert.deepEqual(fromFile.warnings, ['config: key "gitea.token" is not supported and is ignored']);
  assert.equal(JSON.stringify(fromFile).includes(tokCanary), false, 'gitea.token value must never be echoed');

  // 2) <mirror_root>/.sync-token regular file sets token_configured=true (sync-token-file) without echoing secret
  const syncTokPath = path.join(mirror, '.sync-token');
  const fileSecret = ['FILE', 'SECRET', '8822'].join('-');
  fs.writeFileSync(syncTokPath, `${fileSecret}\n`);
  const withSyncTokFile = resolveBoth({ configPath: cfgPath }, cleanEnv(home));
  assert.equal(withSyncTokFile.gitea.token_configured, true);
  assert.equal(withSyncTokFile.gitea.sources.token, 'sync-token-file');
  assert.equal(JSON.stringify(withSyncTokFile).includes(fileSecret), false);

  // 3) Environment overrides take precedence over config.json and .sync-token
  const envSecret = ['ENV', 'SECRET', '7733'].join('-');
  const fromEnv = resolveBoth({ configPath: cfgPath }, cleanEnv(home, {
    GITEA_URL: 'https://env.acme.invalid/',
    GITEA_REMOTE: 'git@env.acme.invalid',
    GITEA_GIT_USER: 'ci_bot',
    GITEA_TOKEN: envSecret,
  }));
  assert.equal(fromEnv.valid, true);
  assert.deepEqual(fromEnv.gitea, {
    url: 'https://env.acme.invalid',
    remote: 'git@env.acme.invalid',
    git_user: 'ci_bot',
    token_configured: true,
    sources: {
      url: 'env',
      remote: 'env',
      git_user: 'env',
      token: 'env',
    },
  });
  assert.equal(JSON.stringify(fromEnv).includes(envSecret), false);

  // 4) Malformed / credential-bearing gitea.{url, remote, git_user} fail closed identically on both sides
  const badCases = [
    ['userinfo in gitea.url', { url: `https://u:${tokCanary}@git.acme.invalid` }, /embedded credentials/],
    ['ssh scheme in gitea.url', { url: 'ssh://git@git.acme.invalid/repo' }, /must use http:\/\/ or https:\/\//],
    ['percent-encoded host in gitea.url', { url: 'https://example%zz.invalid' }, /"gitea\.url" is not a valid http\(s\) URL/],
    ['non-string gitea.url', { url: 42 }, /"gitea\.url" must be a string, got number/],
    ['option-injection gitea.remote', { remote: '-oProxyCommand=evil' }, /"gitea\.remote" must not start with "-"/],
    ['url/colon in gitea.remote', { remote: `https://u:${tokCanary}@evil.invalid` }, /without ":" or URL scheme/],
    ['whitespace in gitea.remote', { remote: 'gitea evil' }, /must not contain whitespace/],
    ['password in gitea.git_user', { git_user: `git:${tokCanary}` }, /"gitea\.git_user" must match/],
    ['leading dash in gitea.git_user', { git_user: '-baduser' }, /"gitea\.git_user" must match/],
    ['authority hijack in gitea.git_user', { git_user: 'evil@host/path' }, /"gitea\.git_user" must match/],
  ];
  for (let i = 0; i < badCases.length; i += 1) {
    const [label, patch, re] = badCases[i];
    const badFile = path.join(dir, `bad-${i}.json`);
    fs.writeFileSync(badFile, JSON.stringify({ gitea: { owners: ['acme'], ...patch } }));
    const r = resolveBoth({ configPath: badFile }, cleanEnv(home));
    assert.equal(r.valid, false, label);
    assert.match(r.errors.join('\n'), re, label);
    assert.equal(JSON.stringify(r).includes(tokCanary), false, `must not echo canary (${label})`);
  }

  // 5) Invalid env GITEA_URL / GITEA_REMOTE / GITEA_GIT_USER also fail closed without echoing
  const badEnvRes = resolveBoth({ configPath: cfgPath }, cleanEnv(home, {
    GITEA_URL: `https://u:${tokCanary}@env.acme.invalid`,
    GITEA_REMOTE: '-oProxyCommand=evil',
    GITEA_GIT_USER: `git:${tokCanary}`,
  }));
  assert.equal(badEnvRes.valid, false);
  assert.equal(badEnvRes.gitea.url, '');
  assert.equal(badEnvRes.gitea.remote, 'gitea');
  assert.equal(badEnvRes.gitea.git_user, 'git');
  assert.equal(JSON.stringify(badEnvRes).includes(tokCanary), false);
});

test('v2.0.5 E1 end-to-end: MCP sync_mirror forwards config.json gitea.{url,git_user} to sync.sh without SYNC_DEGRADED', { skip: IS_WIN, timeout: 45000 }, async (t) => {
  const { dir, home } = makeSandbox(t);
  const upstreamWork = path.join(dir, 'up-work');
  const upstreamBareRoot = path.join(dir, 'up-bare', 'acme');
  fs.mkdirSync(upstreamBareRoot, { recursive: true });
  spawnSync('git', ['init', '-q', upstreamWork], { encoding: 'utf8' });
  spawnSync('git', ['-C', upstreamWork, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(upstreamWork, 'README.md'), '# E1 Config Sync Smoke\nConfigUrlSyncMarker205\n');
  spawnSync('git', ['-C', upstreamWork, 'add', 'README.md'], { encoding: 'utf8' });
  spawnSync('git', ['-C', upstreamWork, '-c', 'user.name=t', '-c', 'user.email=t@e.invalid', 'commit', '-qm', 'init'], { encoding: 'utf8' });
  const bareRepo = path.join(upstreamBareRoot, 'alpha.git');
  spawnSync('git', ['clone', '--bare', '-q', upstreamWork, bareRepo], { encoding: 'utf8' });
  spawnSync('git', ['--git-dir', bareRepo, 'update-server-info'], { encoding: 'utf8' });

  let sawAuthHeader = '';
  let sawBasicUser = '';
  const gitHttpBackend = spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
  const backendBin = path.join(gitHttpBackend, 'git-http-backend');
  const hasHttpBackend = fs.existsSync(backendBin);

  // Serve Gitea /api/v1/orgs/acme/repos AND clone an existing mirror to verify API enumeration via config.json gitea.url!
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });
  spawnSync('git', ['clone', '--mirror', '-q', bareRepo, path.join(mirror, 'acme', 'alpha.git')], { encoding: 'utf8' });

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (u.pathname === '/api/v1/orgs/acme/repos' || u.pathname === '/api/v1/users/acme/repos') {
      sawAuthHeader = String(req.headers.authorization || '');
      const page = Number(u.searchParams.get('page') || '1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(page === 1 ? [{ name: 'alpha' }] : []));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  // Point existing mirror origin to bareRepo so fetch succeeds while API enum hits http://127.0.0.1:<port> via config.json!
  void hasHttpBackend;
  void sawBasicUser;
  fs.writeFileSync(path.join(mirror, '.sync-token'), 'e1-readonly-api-token\n', { mode: 0o600 });
  const cfgPath = path.join(home, '.config', 'gitea-search-mcp', 'config.json');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    gitea: {
      owners: ['acme'],
      url: `http://127.0.0.1:${port}`,
      remote: 'custom-ssh-alias',
      git_user: 'custom_bot',
    },
    storage: { mirror_root: mirror },
  }));

  // Host MCP env intentionally omits GITEA_URL, GITEA_MIRROR_ROOT, GITEA_OWNERS, GITEA_TOKEN
  // (and sets whitespace-only GITEA_URL="   " to verify whitespace env values do not mask config.json)!
  const mcpEnv = cleanEnv(home, { GITEA_ALLOW_NO_JIEBA: '1', GITQ_ENUM: 'api', GITEA_URL: '   ' });
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server')],
    env: mcpEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'v205-e1-test', version: '1.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const syncRes = await client.callTool({ name: 'sync_mirror', arguments: {} });
    assert.equal(Boolean(syncRes.isError), false, syncRes.content?.[0]?.text);
    const text = syncRes.content[0].text;
    assert.match(text, /enum_source=api/, `Expected full API enumeration via config.json gitea.url, got:\n${text}`);
    assert.doesNotMatch(text, /SYNC_DEGRADED/);
    assert.equal(sawAuthHeader, 'token e1-readonly-api-token');
  } finally {
    await client.close().catch(() => {});
  }

  // Also verify direct cron entrypoint `bash scripts/sync.sh -q` (without gts/MCP wrapper) reads config.json!
  // Use async execFile so the in-process HTTP server event loop can answer sync.sh's curl enumeration.
  sawAuthHeader = '';
  const directSync = await execFileAsync('bash', [path.join(ROOT, 'scripts', 'sync.sh'), '-q'], {
    encoding: 'utf8',
    env: cleanEnv(home, { GITEA_ALLOW_NO_JIEBA: '1', GITQ_ENUM: 'api', GITEA_URL: '  ', GITQ_SYNC_STATUS_STDOUT: '1' }),
    timeout: 25000,
  });
  assert.equal(sawAuthHeader, 'token e1-readonly-api-token', 'Direct sync.sh cron entrypoint must honor config.json gitea.url');
  assert.match(directSync.stdout, /enum_source=api/);
});

test('v2.0.5 E2: --show-effective-config exposes full runtime_policy & sources identically across CLI and MCP entrypoint', (t) => {
  const { dir, home } = makeSandbox(t);
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    gitea: { owners: ['team-x'], url: 'https://git.example.invalid' },
    storage: { mirror_root: path.join(dir, 'm') },
  }));

  const secretKey = ['VEC', 'SECRET', '5544'].join('-');
  const env = cleanEnv(home, {
    GITEA_REDACT_SECRETS: '0',
    GITEA_BLOCK_SENSITIVE_PATHS: '1',
    GITEA_COMPACT_TOOL_DESC: '1',
    GITEA_MAX_RESULTS: '5000',       // clamped to 1000
    GITEA_MAX_CONCURRENCY: '200',    // clamped to 64
    GITEA_SYNC_TIMEOUT: '120',
    GITEA_INDEX_EXTS: '+.py,+.pem,-.sql', // .pem must be filtered while block_sensitive_paths=true
    GITEA_SESSION_PATHS: '会话记录,复盘',
    GITEA_EXCLUDE_REPOS: 'archive-a, team-x/old-*',
    GITEA_ALLOW_NO_JIEBA: '1',
    GITEA_PERF_LOG: '0',
    GITEA_AUDIT_LOG: 'auto',
    GITEA_AUDIT_INCLUDE_QUERY: '1',
    GITEA_EMBED_API_KEY: secretKey,
  });

  const gtsOut = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--config', cfgPath, '--show-effective-config'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(gtsOut.status, 0, gtsOut.stderr);
  const mcpOut = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp-server'), '--config', cfgPath, '--show-effective-config'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(mcpOut.status, 0, mcpOut.stderr);
  const idxOut = spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--config', cfgPath, '--show-effective-config'], {
    encoding: 'utf8',
    env,
  });
  assert.equal(idxOut.status, 0, idxOut.stderr);

  const gtsCfg = JSON.parse(gtsOut.stdout);
  const mcpCfg = JSON.parse(mcpOut.stdout);
  const idxCfg = JSON.parse(idxOut.stdout);
  assert.deepEqual(mcpCfg, gtsCfg, 'bin/mcp-server and bin/gts --show-effective-config must match byte-for-byte');
  assert.deepEqual(idxCfg, gtsCfg, 'lib/indexer.py and bin/gts --show-effective-config must match byte-for-byte');

  const rp = gtsCfg.runtime_policy;
  assert.equal(rp.redact_secrets, false);
  assert.equal(rp.block_sensitive_paths, true);
  assert.equal(rp.compact_tool_desc, true);
  assert.equal(rp.max_results, 1000);
  assert.equal(rp.max_concurrency, 64);
  assert.equal(rp.sync_timeout_sec, 120);
  assert.equal(rp.index_exts.includes('.py'), true);
  assert.equal(rp.index_exts.includes('.sql'), false);
  assert.equal(rp.index_exts.includes('.pem'), false, 'sensitive .pem must stay excluded when block_sensitive_paths=true');
  assert.deepEqual(rp.session_paths, ['sessions/', 'session-summaries.md', '会话记录', '复盘']);
  assert.deepEqual(rp.exclude_repos, ['archive-a', 'team-x/old-*']);
  assert.equal(rp.allow_no_jieba, true);
  assert.equal(rp.perf_log_enabled, false);
  assert.equal(rp.audit_log_enabled, true);
  assert.equal(rp.audit_include_query, true);
  assert.equal(rp.sources.max_results, 'env');
  assert.equal(rp.sources.max_read_bytes, 'default');
  assert.equal(gtsCfg.vector.embedding.api_key_configured, true);
  assert.equal(gtsOut.stdout.includes(secretKey), false, 'secret must never appear in --show-effective-config output');

  // Verify exact runtime policy edge-case parity:
  // - GITEA_ALLOW_NO_JIEBA=true -> false (indexer requires exact '1')
  // - GITEA_ALLOW_NO_JIEBA=0 overrides GITQ_ALLOW_NO_JIEBA=1 -> false
  // - GITEA_AUDIT_LOG=/tmp/custom.jsonl -> true
  // - GITEA_AUDIT_INCLUDE_QUERY=auto -> false
  // - GITEA_MAX_RESULTS=1e2 -> 200 (default, strict decimal integer)
  const edgeRes = resolveBoth({ configPath: cfgPath }, cleanEnv(home, {
    GITEA_ALLOW_NO_JIEBA: 'true',
    GITQ_ALLOW_NO_JIEBA: '1',
    GITEA_AUDIT_LOG: path.join(dir, 'custom-audit.jsonl'),
    GITEA_AUDIT_INCLUDE_QUERY: 'auto',
    GITEA_MAX_RESULTS: '1e2',
  }));
  assert.equal(edgeRes.runtime_policy.allow_no_jieba, false);
  assert.equal(edgeRes.runtime_policy.sources.allow_no_jieba, 'env');
  assert.equal(edgeRes.runtime_policy.audit_log_enabled, true);
  assert.equal(edgeRes.runtime_policy.audit_include_query, false);
  assert.equal(edgeRes.runtime_policy.max_results, 200);
  assert.equal(edgeRes.runtime_policy.sources.max_results, 'default');
});

test('v2.0.5 E3: Windows Python bin/gts fallback enforces trust boundaries and runs shell:false with prefixArgs', async (t) => {
  const { dir } = makeSandbox(t);
  const srvMod = await import('../lib/server.mjs');
  const {
    resolveWindowsPythonFallback,
    isCachedSearchCliValid,
    createRunImpl,
  } = srvMod._internal;

  const pkgRoot = path.join(dir, 'pkg');
  const binDir = path.join(pkgRoot, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gtsScript = path.join(binDir, 'gts');
  fs.writeFileSync(gtsScript, '#!/usr/bin/env python3\nprint("ok")\n', { mode: 0o755 });

  // Create fake Windows Python directories:
  // 1) Microsoft\WindowsApps\python.exe (must be skipped WITHOUT even spawning!)
  // 2) Old Python 3.9 (must be rejected by >= 3.10 floor)
  // 3) Valid Python 3.12 (must win with shell:false direct kind and prefixArgs=[gtsScript])
  const winAppsDir = path.join(dir, 'LocalAppData', 'Microsoft', 'WindowsApps');
  const py39Dir = path.join(dir, 'Py39');
  const py312Dir = path.join(dir, 'Py312');
  for (const d of [winAppsDir, py39Dir, py312Dir]) fs.mkdirSync(d, { recursive: true });

  const storePy = path.join(winAppsDir, 'python.exe');
  const py39Exe = path.join(py39Dir, 'python.exe');
  const py312Exe = path.join(py312Dir, 'python.exe');
  for (const f of [storePy, py39Exe, py312Exe]) fs.writeFileSync(f, 'MZ-fake-pe', { mode: 0o755 });

  const spawnedProbes = [];
  const fakeSpawnSync = (exe, argv) => {
    spawnedProbes.push([exe, argv]);
    if (exe === storePy) throw new Error('WindowsApps stub must NEVER be spawned');
    if (exe === py39Exe) return { status: 0, stdout: '3.9\n', stderr: '' };
    if (exe === py312Exe || exe === fs.realpathSync(py312Exe)) return { status: 0, stdout: '3.12\n', stderr: '' };
    return { status: 1, stdout: '', stderr: 'not found' };
  };

  const resolved = resolveWindowsPythonFallback({
    repoRoot: pkgRoot,
    pathDirs: [winAppsDir, py39Dir, py312Dir],
    env: {},
    isWin: true,
    spawnSyncFn: fakeSpawnSync,
  });
  assert.ok(resolved, 'Expected Python 3.12 fallback to resolve');
  assert.equal(resolved.bin, fs.realpathSync(py312Exe));
  assert.deepEqual(resolved.prefixArgs, [gtsScript]);
  assert.equal(resolved.kind, 'direct');
  assert.equal(resolved.scriptPath, gtsScript);
  assert.equal(spawnedProbes.some(([exe]) => exe === storePy), false, 'WindowsApps stub was never spawned');

  // Cache revalidation: valid while bin/gts and verified realpath/stat match; invalidated if directory junction/symlink retargets to another file with identical mtime!
  const realNode = fs.realpathSync(process.execPath);
  const stNode = fs.statSync(realNode);
  const dirA = path.join(dir, 'py-dir-a');
  const dirB = path.join(dir, 'py-dir-b');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  const targetA = path.join(dirA, 'python.exe');
  const targetB = path.join(dirB, 'python.exe');
  fs.copyFileSync(realNode, targetA);
  fs.copyFileSync(realNode, targetB);
  const fixedTime = new Date(1700000000000);
  fs.utimesSync(targetA, fixedTime, fixedTime);
  fs.utimesSync(targetB, fixedTime, fixedTime);
  const linkDir = path.join(dir, 'retarget-bin');
  fs.symlinkSync(dirA, linkDir, IS_WIN ? 'junction' : 'dir');
  const linkExe = path.join(linkDir, 'python.exe');
  const stTargetA = fs.statSync(targetA);
  const cachedViaLink = {
    ...resolved,
    bin: fs.realpathSync(targetA),
    candPath: linkExe,
    binRealPath: fs.realpathSync(targetA),
    binSize: stTargetA.size,
    binMtimeMs: stTargetA.mtimeMs,
  };
  assert.equal(isCachedSearchCliValid(cachedViaLink, pkgRoot, IS_WIN), true);
  fs.rmSync(linkDir, { recursive: true, force: true });
  fs.symlinkSync(dirB, linkDir, IS_WIN ? 'junction' : 'dir');
  assert.equal(
    isCachedSearchCliValid(cachedViaLink, pkgRoot, IS_WIN),
    false,
    'Retargeting PATH symlink/junction to another interpreter with identical mtime & size must invalidate cache',
  );
  void stNode;

  const symTarget = path.join(dir, 'outside-gts.py');
  fs.writeFileSync(symTarget, 'print(1)\n');
  fs.unlinkSync(gtsScript);
  if (IS_WIN) {
    // On Windows without SeCreateSymbolicLinkPrivilege, file symlinks throw EPERM while directory junctions always work;
    // test missing/non-file bin/gts on Windows and symlinked bin/gts when supported.
    fs.symlinkSync(dirA, gtsScript, 'junction');
  } else {
    fs.symlinkSync(symTarget, gtsScript);
  }
  assert.equal(
    resolveWindowsPythonFallback({ repoRoot: pkgRoot, pathDirs: [py312Dir], env: {}, isWin: true, spawnSyncFn: fakeSpawnSync }),
    null,
    'Symlinked/junction bin/gts must be rejected fail-closed',
  );
  assert.equal(isCachedSearchCliValid({ ...resolved, bin: realNode, candPath: realNode, binRealPath: realNode, binSize: stNode.size, binMtimeMs: stNode.mtimeMs }, pkgRoot, IS_WIN), false, 'Cache must invalidate when bin/gts turns into a symlink/junction');

  // Restore regular bin/gts and verify createRunImpl prepends prefixArgs with shell:false (preserving %PATH% & metacharacters!)
  fs.rmSync(gtsScript, { recursive: true, force: true });
  fs.writeFileSync(gtsScript, '#!/usr/bin/env python3\n', { mode: 0o755 });
  let capturedSpawn = null;
  const runImpl = createRunImpl({
    isWin: true,
    getMirrorRoot: () => path.join(dir, 'mirror'),
    getOwners: () => ['acme'],
    getGiteaConfig: () => ({
      url: 'https://git.acme.invalid',
      remote: 'forgejo-acme',
      git_user: 'bot',
      sources: { url: 'user-config', remote: 'user-config', git_user: 'user-config' },
    }),
    spawnFn(bin, argv, opts) {
      capturedSpawn = { bin, argv, opts };
      return { pid: 1 };
    },
    carryFn(_p, _o, done) {
      done({ code: 0, out: '{}', err: '', timedOut: false });
    },
  });
  await runImpl(resolved, ['--json', '--', '%PATH% & calc | echo !bang!']);
  assert.ok(capturedSpawn);
  assert.equal(capturedSpawn.bin, resolved.bin, 'Must spawn python.exe directly, NEVER cmd.exe');
  assert.deepEqual(capturedSpawn.argv, [gtsScript, '--json', '--', '%PATH% & calc | echo !bang!']);
  assert.equal(capturedSpawn.opts.windowsVerbatimArguments, undefined, 'Direct PE spawn must not use cmd verbatim shell mode');
  assert.equal(capturedSpawn.opts.env.GITEA_URL, 'https://git.acme.invalid');
  assert.equal(capturedSpawn.opts.env.GITEA_REMOTE, 'forgejo-acme');
  assert.equal(capturedSpawn.opts.env.GITEA_GIT_USER, 'bot');
});

test('v2.0.5 Stage C disproof guards: query-string credential zero-echo & direct sync.sh fail-closed on malformed default config.json', { timeout: 30000 }, (t) => {
  const { dir, home } = makeSandbox(t);
  const qCanary = 'QPARAM_SECRET_CANARY_998877';
  const badCfgPath = path.join(home, '.config', 'gitea-search-mcp', 'config.json');
  fs.mkdirSync(path.dirname(badCfgPath), { recursive: true });
  fs.writeFileSync(badCfgPath, JSON.stringify({
    gitea: { owners: ['acme'], url: `https://git.acme.invalid?apiKey=${qCanary}` },
    storage: { mirror_root: path.join(dir, 'mirror') },
    vector: {
      enabled: true,
      embedding: { query_url: `http://127.0.0.1:8899/embed?accessToken=${qCanary}` },
      store: { url: `http://127.0.0.1:6333#frag-${qCanary}` },
    },
  }));
  const mcpShow = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp-server'), '--show-effective-config'], {
    env: cleanEnv(home),
    encoding: 'utf8',
  });
  assert.equal(mcpShow.status, 0);
  assert.equal(JSON.parse(mcpShow.stdout).valid, false);
  assert.match(mcpShow.stderr, /CONFIG_ERROR:/);
  assert.equal(mcpShow.stdout.includes(qCanary), false, 'MCP --show-effective-config must never echo query/fragment secrets');
  assert.equal(mcpShow.stderr.includes(qCanary), false);

  const gtsShow = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--show-effective-config'], {
    env: cleanEnv(home),
    encoding: 'utf8',
  });
  assert.equal(gtsShow.status, 0);
  assert.equal(JSON.parse(gtsShow.stdout).valid, false);
  assert.match(gtsShow.stderr, /CONFIG_ERROR:/);
  assert.equal(gtsShow.stdout.includes(qCanary), false, 'CLI --show-effective-config must never echo query/fragment secrets');
  assert.equal(gtsShow.stderr.includes(qCanary), false);

  if (!IS_WIN) {
    // Malformed default config.json MUST fail closed in direct scripts/sync.sh even when all 5 env groups are populated!
    fs.writeFileSync(badCfgPath, '{ "gitea": { "token": "RAW_SYNC_SECRET" ');
    const cronSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh')], {
      env: cleanEnv(home, {
        GITEA_MIRROR_ROOT: path.join(dir, 'mirror'),
        GITEA_OWNERS: 'acme',
        GITEA_URL: 'http://127.0.0.1:9',
        GITEA_REMOTE: 'origin',
        GITEA_GIT_USER: 'git',
      }),
      encoding: 'utf8',
    });
    assert.equal(cronSync.status, 2, `Direct sync.sh must exit 2 on malformed default config.json even when env vars are set: ${cronSync.stderr}`);
    assert.match(cronSync.stderr, /malformed JSON syntax/);
    assert.equal(cronSync.stderr.includes('RAW_SYNC_SECRET'), false);

    // Explicit --config must NOT read or fail on malformed default ~/.config/gitea-search-mcp/config.json
    const explicitGoodCfg = path.join(dir, 'explicit-good.json');
    const explicitMirror = path.join(dir, 'explicit-mirror');
    fs.mkdirSync(path.join(explicitMirror, 'acme'), { recursive: true });
    fs.writeFileSync(explicitGoodCfg, JSON.stringify({
      gitea: { owners: ['acme'] },
      storage: { mirror_root: explicitMirror },
    }));
    const gtsExplicitSync = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), '--config', explicitGoodCfg, '--sync-only', '--json'], {
      env: cleanEnv(home, { GITEA_ALLOW_NO_JIEBA: '1' }),
      encoding: 'utf8',
    });
    assert.equal(gtsExplicitSync.stderr.includes('malformed JSON syntax'), false, `gts --config must isolate from default config.json: ${gtsExplicitSync.stderr}`);

    // Direct sync.sh with NO config.json on disk must still fail closed on invalid env GITEA_URL
    fs.rmSync(badCfgPath, { force: true });
    const badEnvSync = spawnSync('bash', [path.join(ROOT, 'scripts', 'sync.sh')], {
      env: cleanEnv(home, {
        GITEA_MIRROR_ROOT: path.join(dir, 'mirror'),
        GITEA_OWNERS: 'acme',
        GITEA_URL: `http://bot:${qCanary}@git.acme.invalid`,
      }),
      encoding: 'utf8',
    });
    assert.equal(badEnvSync.status, 2, `Direct sync.sh must reject invalid env GITEA_URL even without config.json: ${badEnvSync.stderr}`);
    assert.equal(badEnvSync.stderr.includes(qCanary), false);
  }
});
