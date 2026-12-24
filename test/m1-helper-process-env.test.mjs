import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { decompressZstd } from '../lib/zstd.mjs';
import { spawnSyncReadOnly } from '../lib/process-runtime.mjs';
import { _internal } from '../lib/server.mjs';

const KEYS = ['GITEA_VECTOR_TOKEN', 'GITEA_EMBED_API_KEY'];
function withCanaries(t) {
  const saved = new Map(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) process.env[key] = key + '-canary';
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}
function assertCleanEnv(options, label) {
  for (const key of KEYS) assert.equal(options.env[key], undefined, label + ' received ' + key);
}

test('I-4 zstd helper receives a clean environment at both decompress routes and compress', { skip: process.platform === 'win32' && 'zstd CLI stubs use POSIX scripts' }, async (t) => {
  withCanaries(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-zstd-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'zstd');
  const script = ['#!/bin/sh', "env | grep -E '(GITEA_VECTOR_TOKEN|GITEA_EMBED_API_KEY)=' >/dev/null && exit 9", 'if [ \"$1\" = \"-c\" ]; then printf COMPRESSED; else printf CLEAN; fi'].join(String.fromCharCode(10));
  fs.writeFileSync(fake, script, { mode: 0o755 });
  assert.equal(decompressZstd(Buffer.from('fixture'), { forceCli: true, zstdBin: fake }).toString(), 'CLEAN');
  if (typeof zlib.zstdDecompressSync === 'function') t.mock.method(zlib, 'zstdDecompressSync', () => { throw new Error('native canary'); });
  assert.equal(decompressZstd(Buffer.from('fixture'), { zstdBin: fake }).toString(), 'CLEAN', 'native framing failure reaches filtered CLI fallback');
  const compressed = (await import('../lib/zstd.mjs')).compressZstd(Buffer.from('fixture'), { forceCli: true, zstdBin: fake });
  assert.equal(compressed.toString(), 'COMPRESSED');
  assert.throws(() => decompressZstd(Buffer.from('fixture'), { forceCli: true, zstdBin: path.join(dir, 'missing-zstd') }), (error) => {
    assert.match(error.message, /Failed to decompress/);
    assert.ok(!error.message.includes('canary'));
    return true;
  });
});

test('I-4 ps and taskkill receive filtered environments, including the taskkill failure fallback', (t) => {
  withCanaries(t);
  const seen = [];
  const psMock = (_command, _args, options) => { seen.push(['ps', options]); return { status: 0, stdout: '11 10' + String.fromCharCode(10) }; };
  assert.deepEqual(_internal.listDescendantPidsPosix(10, false, psMock), [11]);
  assertCleanEnv(seen[0][1], 'ps');
  let killed = false;
  const good = _internal.createCarryImpl({ isWin: true, spawnSyncFn: (command, _args, options) => { seen.push([command, options]); return { status: 0 }; } });
  good.killTree({ pid: 99, kill: () => { killed = true; } });
  assert.equal(seen[1][0], 'taskkill');
  assertCleanEnv(seen[1][1], 'taskkill');
  assert.equal(killed, false);
  const fallback = _internal.createCarryImpl({ isWin: true, spawnSyncFn: (_command, _args, options) => { seen.push(['taskkill-failure', options]); return { status: 1, error: new Error('missing taskkill') }; } });
  fallback.killTree({ pid: 101, kill: () => { killed = true; } });
  assertCleanEnv(seen[2][1], 'taskkill failure');
  assert.equal(killed, true);
});

test('I-4 real helper probes strip suffix credentials and missing executables do not echo values', (t) => {
  withCanaries(t);
  const probe = spawnSyncReadOnly(process.execPath, ['-e', 'process.stdout.write(process.env.GITEA_VECTOR_TOKEN || process.env.GITEA_EMBED_API_KEY || "CLEAN")'], { encoding: 'utf8' });
  assert.equal(probe.status, 0);
  assert.equal(probe.stdout, 'CLEAN');
  const missing = spawnSyncReadOnly(path.join(os.tmpdir(), 'm1-no-such-helper'), [], { encoding: 'utf8' });
  assert.ok(missing.error);
  assert.ok(!String(missing.error.message).includes('canary'));
});

test('I-4 process module filters explicit env overrides and permits only explicit sync credentials', () => {
  const env = { ...process.env, GITEA_VECTOR_TOKEN: 'm1-explicit-env-canary' };
  const args = ['-e', 'process.stdout.write(process.env.GITEA_VECTOR_TOKEN || "CLEAN")'];
  assert.equal(spawnSyncReadOnly(process.execPath, args, { env, encoding: 'utf8' }).stdout, 'CLEAN');
  assert.equal(spawnSyncReadOnly(process.execPath, args, { env, encoding: 'utf8', allowSyncCredentials: true }).stdout, 'm1-explicit-env-canary');
  assert.equal(env.GITEA_VECTOR_TOKEN, 'm1-explicit-env-canary');
});

test('I-4 CLI and Windows Python probes receive filtered child environments', (t) => {
  withCanaries(t);
  let seen;
  _internal.looksLikeGtsCli(process.execPath, 'direct', (_bin, _args, options) => { seen = options; return { status: 0, stdout: 'not a gts cli' }; });
  assertCleanEnv(seen, 'gts CLI probe');
  seen = null;
  const python = _internal.probeTrustedWinPython(process.execPath, [], {
    classifyFn: () => 'direct',
    spawnSyncFn: (_bin, _args, options) => { seen = options; return { status: 0, stdout: '3.13\n' }; },
  });
  assert.ok(python);
  assertCleanEnv(seen, 'Windows Python probe');
});

test('I-4 Windows .cmd helper wrapper receives filtered environment', { skip: process.platform !== 'win32' && 'Windows cmd.exe only' }, (t) => {
  withCanaries(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-cmd-helper-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'probe.cmd');
  fs.writeFileSync(script, '@echo off\r\nif defined GITEA_VECTOR_TOKEN exit /b 9\r\nif defined GITEA_EMBED_API_KEY exit /b 9\r\necho CLEAN\r\n');
  // Keep the temporary path out of cmd.exe's command string, including spaces.
  const result = spawnSyncReadOnly(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '.\\probe.cmd'], {
    cwd: dir, encoding: 'utf8', windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /CLEAN/);
});
