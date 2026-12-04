#!/usr/bin/env node
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = path.join(ROOT, 'scripts', 'probe-stdio.mjs');

function makeServer(dir, source) {
  const file = path.join(dir, 'fake-mcp-server.mjs');
  fs.writeFileSync(file, source);
  return file;
}

function runProbe(server) {
  return spawnSync(process.execPath, [PROBE, server, 'gitea'], {
    encoding: 'utf8',
    timeout: 5000,
    env: { ...process.env, GITQ_MIRROR_ROOT: '/tmp/test-mirror' },
  });
}

test('probe reports child stderr and request phase when MCP child exits before replying', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-stdio-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = makeServer(dir, `
    process.stderr.write('fixture child failure\\n');
    process.exit(23);
  `);

  const result = runProbe(server);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /阶段=initialize/);
  assert.match(result.stderr, /fixture child failure/);
  assert.match(result.stderr, /code=23/);
  assert.match(result.stderr, /子进程退出：code=23/);
});

test('a missing positional entrypoint does not fall back to another server', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = runProbe(path.join(dir, 'missing.mjs'));
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /入口不存在/);
});

test('probe rejects oversized unterminated stdout promptly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-frame-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = makeServer(dir, `
    process.stdin.once('data', () => process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 65)));
  `);
  const result = runProbe(server);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /stdout frame exceeds byte limit/);
});

test('Node reports spawn ENOENT via the error event without an unhandled exception', () => {
  const result = spawnSync(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const child = spawn('definitely-not-a-real-executable-rc5', []);
    child.once('error', (error) => {
      console.error('spawn error: ' + error.code);
      process.exitCode = 2;
    });
    child.once('close', () => {});
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /spawn error: ENOENT/);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event/);
});

test('explicit probe and doctor preserve literal arguments and keep wrapper output private', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe entrypoint '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const args = ['arg with spaces', '', '引号 "literal" & | %'];
  const canary = 'fixture-wrapper-output-canary';
  const query = 'fixture "docs"';
  const server = makeServer(dir, `
    import assert from 'node:assert/strict';
    import { createInterface } from 'node:readline';
    assert.deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined) continue;
      let result;
      if (method === 'initialize') result = { serverInfo: { name: '${canary}' } };
      if (method === 'tools/list') result = {
        tools: ['search_code', 'search_docs', 'list_repositories', 'read_file', 'sync_mirror'].map(name => ({ name })),
      };
      if (method === 'tools/call') {
        assert.equal(params.arguments.query, ${JSON.stringify(query)});
        result = { content: [{ text: '全库命中 0 条 ${canary}' }] };
      }
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    }
  `);
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    storage: { mirror_root: dir }, gitea: { owners: ['fixture'] }, vector: { enabled: true },
  }));
  const options = {
    encoding: 'utf8',
    timeout: 8000,
    env: {
      ...process.env,
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      GITEA_MIRROR_ROOT: dir,
      GITEA_SEARCH_CONFIG: configPath,
      GITEA_VECTOR_ENABLED: '1',
      GITEA_EMBED_QUERY_URL: 'invalid',
      GITEA_EMBED_API_KEY: canary,
      GITEA_VECTOR_API_KEY: ' ',
    },
  };
  const encoded = Buffer.from(JSON.stringify([server, query, ...args]), 'utf8').toString('base64');
  for (const result of [
    spawnSync(process.execPath, [PROBE, '--entrypoint', server, query, '--', ...args], options),
    spawnSync(process.execPath, [PROBE, '--entrypoint', path.basename(process.execPath), query, '--', server, ...args], options),
    spawnSync(process.execPath, [PROBE, '--entrypoint-stdin'], { ...options, input: encoded + '\r\n' }),
  ]) {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /7 绿 \/ 0 红/);
    assert.ok(!(result.stdout + result.stderr).includes(canary));
  }
  if (process.platform === 'win32') {
    const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
    const doctorPath = path.join(ROOT, 'scripts', 'doctor-mcp.ps1');
    const script = [
      `& ${quote(doctorPath)} -Verify -Entrypoint ${quote(server)} -Query ${quote(query)}`,
      `-EntrypointArgs @(${args.map(quote).join(',')}); exit $LASTEXITCODE`,
    ].join(' ');
    const doctor = spawnSync('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ], { ...options, timeout: 20000 });
    assert.equal(doctor.status, 0, doctor.stderr || doctor.error?.message);
    assert.ok(!(doctor.stdout + doctor.stderr).includes(canary));
  } else {
    const doctor = spawnSync('bash', [
      path.join(ROOT, 'scripts', 'doctor-mcp.sh'), '--entrypoint', server, '--query', query,
      ...args.flatMap((arg) => ['--entrypoint-arg', arg]),
    ], options);
    assert.equal(doctor.status, 0, doctor.stderr);
    assert.match(doctor.stdout, /before wrapper injection/);
    assert.match(doctor.stdout, /Credentials \(current shell\): GITEA_EMBED_API_KEY=set, GITEA_VECTOR_API_KEY=unset/);
    assert.ok(!(doctor.stdout + doctor.stderr).includes(canary));

    const envProbeServer = makeServer(dir, `
      import assert from 'node:assert/strict';
      import { createInterface } from 'node:readline';
      assert.deepEqual(process.argv.slice(2), ['--', 'after']);
      assert.equal(process.env.GITEA_SEARCH_CLI, undefined);
      assert.equal(process.env.GTS_BIN, undefined);
      assert.equal(process.env.GITEA_VENV_PATH, undefined);
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) continue;
        let result;
        if (method === 'initialize') result = { serverInfo: { name: 'env-probe' } };
        if (method === 'tools/list') result = {
          tools: ['search_code', 'search_docs', 'list_repositories', 'read_file', 'sync_mirror'].map(name => ({ name })),
        };
        if (method === 'tools/call') {
          assert.equal(params.arguments.query, '--');
          result = { content: [{ text: '全库命中 0 条' }] };
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      }
    `);
    const cleanEnv = { ...options.env };
    delete cleanEnv.GITEA_SEARCH_CLI;
    delete cleanEnv.GTS_BIN;
    delete cleanEnv.GITEA_VENV_PATH;
    delete cleanEnv.GITQ_BIN;
    delete cleanEnv.GITQ_VENV_PATH;
    const dashDoc = spawnSync('bash', [
      path.join(ROOT, 'scripts', 'doctor-mcp.sh'),
      '--entrypoint', envProbeServer,
      '--query', '--',
      '--entrypoint-arg', '--',
      '--entrypoint-arg', 'after',
    ], { ...options, env: cleanEnv });
    assert.equal(dashDoc.status, 0, dashDoc.stderr);
    assert.match(dashDoc.stdout, /7 绿 \/ 0 红/);
  }
});

test('explicit launch fails with status 2 for missing paths and PATH commands', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-missing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = 'fixture-missing-stdio-345805';
  for (const [command, diagnostic] of [[path.join(dir, missing), /入口不存在/], [missing, /spawn error: ENOENT/]]) {
    const result = spawnSync(process.execPath, [PROBE, '--entrypoint', command], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.ok(!result.stderr.includes(command));
  }
});

test('explicit entrypoint failure does not forward wrapper stderr', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-wrapper-stderr-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const canary = 'fixture-wrapper-stderr-canary';
  const server = makeServer(dir, `process.stderr.write('${canary}'); process.exit(23);`);
  const result = spawnSync(process.execPath, [PROBE, '--entrypoint', server], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /阶段=initialize.*code=23/);
  assert.ok(!(result.stdout + result.stderr).includes(canary));
});

test('explicit POSIX commands resolve via PATH and doctor preserves query arguments', { skip: process.platform === 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-bare-mjs-'));
  const pathDir = path.join(dir, 'bin');
  const cwdDir = path.join(dir, 'cwd');
  fs.mkdirSync(pathDir, { recursive: true });
  fs.mkdirSync(cwdDir, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const server = makeServer(dir, `
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result;
  if (method === 'initialize') result = { serverInfo: { name: 'fixture' } };
  if (method === 'tools/list') result = { tools: ['search_code', 'search_docs', 'list_repositories', 'read_file', 'sync_mirror'].map((name) => ({ name })) };
  if (method === 'tools/call') {
    if (params.arguments.query !== 'gitea') process.exit(24);
    result = { content: [{ text: '全库命中 0 条' }] };
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
`);
  const makeExeServer = (filePath) => {
    fs.writeFileSync(filePath, '#!/bin/sh\nexec node "$GS_PROBE_FIXTURE_PATH"\n', { mode: 0o755 });
  };

  const pathEnv = {
    ...process.env,
    GS_PROBE_FIXTURE_PATH: server,
    PATH: [pathDir, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  };
  for (const command of ['host.mjs', 'x:host.mjs', 'host\\fixture.mjs']) {
    makeExeServer(path.join(pathDir, command));
    fs.writeFileSync(path.join(cwdDir, command), 'process.exit(23);\n');
    const bareRes = spawnSync(process.execPath, [PROBE, '--entrypoint', command], {
      encoding: 'utf8', timeout: 5000, cwd: cwdDir, env: pathEnv,
    });
    assert.equal(bareRes.status, 0, `${command}: ${bareRes.stderr}`);
    assert.match(bareRes.stdout, /7 绿 \/ 0 红/);
  }
  makeExeServer(path.join(pathDir, '-fixture'));

  // Verify wrong cwd target was NOT executed when PATH has no matching bare .mjs
  const missEnv = { ...process.env, PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter) };
  const missRes = spawnSync(process.execPath, [PROBE, '--entrypoint', 'host.mjs'], {
    encoding: 'utf8', timeout: 5000, cwd: cwdDir, env: missEnv,
  });
  assert.equal(missRes.status, 2);
  assert.match(missRes.stderr, /spawn error: ENOENT/);

  const dashDoc = spawnSync('bash', [
    path.join(ROOT, 'scripts', 'doctor-mcp.sh'), '--entrypoint', '-fixture',
  ], { encoding: 'utf8', timeout: 8000, cwd: cwdDir, env: pathEnv });
  assert.equal(dashDoc.status, 0, dashDoc.stderr);
  assert.match(dashDoc.stdout, /7 绿 \/ 0 红/);

  const emptyStdin = Buffer.from(JSON.stringify([server, '']), 'utf8').toString('base64');
  const emptyRes = spawnSync(process.execPath, [PROBE, '--entrypoint-stdin'], {
    encoding: 'utf8', timeout: 5000, input: emptyStdin,
  });
  assert.equal(emptyRes.status, 2);
  const emptyDoc = spawnSync('bash', [
    path.join(ROOT, 'scripts', 'doctor-mcp.sh'), '--entrypoint', server, '--query', '   ',
  ], { encoding: 'utf8', timeout: 5000, env: pathEnv });
  assert.equal(emptyDoc.status, 2);
});
