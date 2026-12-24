#!/usr/bin/env node
/**
 * v2.0.8 C11：只读子进程与探测子进程不继承 Gitea 凭据变量。
 *
 * - run()（opKind 默认 read）：子进程环境不含 GITEA_TOKEN / GITEA_API_TOKEN / GITQ_API_TOKEN /
 *   API_TOKEN / GITQ_ASKPASS_TOKEN；Windows 键名按不区分大小写过滤（强制 isWin 夹具）。
 * - run({ opKind: 'sync' })：sync_mirror 主调用对照组仍收到全部凭据变量。
 * - 绕过 run() 的探测：looksLikeGtsCli（`gts --help`）、probeTrustedWinPython（Windows Python 版本探测）。
 * - process.env 不被修改；`--show-effective-config` 的 token_configured 语义不变。
 *
 * 所有凭据值都是每次运行随机生成的合成 canary；断言消息只给变量名，不回显值。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_ENV_KEYS, stripCredentialEnv } from '../lib/security.mjs';
import { _internal } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const { createRunImpl, looksLikeGtsCli, probeTrustedWinPython } = _internal;

const CANARY = `c11-canary-${crypto.randomBytes(12).toString('hex')}`;
const KEYS = ['GITEA_TOKEN', 'GITEA_API_TOKEN', 'GITQ_API_TOKEN', 'API_TOKEN', 'GITQ_ASKPASS_TOKEN'];

function withCanaryEnv(t, keys = KEYS) {
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) process.env[k] = `${CANARY}-${k}`;
  t.after(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

// Windows 环境变量名不区分大小写：process.env 读 PATH 会命中 Path，但复制出的普通对象保留原键名（常为 Path）。
// 按 isWin 语义查键，避免在 Windows 上把 o.env.PATH（undefined）与 process.env.PATH 比较造成假红。
function envGet(env, name, isWin = IS_WIN) {
  if (!env) return undefined;
  if (!isWin) return env[name];
  const want = name.toUpperCase();
  const hit = Object.keys(env).find((k) => k.toUpperCase() === want);
  return hit === undefined ? undefined : env[hit];
}

function assertNoCanary(env, label) {
  for (const [k, v] of Object.entries(env || {})) {
    assert.ok(!String(v).includes(CANARY), `${label}: credential canary leaked via ${k}`);
  }
}

function captureRun(isWin) {
  const calls = [];
  const run = createRunImpl({
    isWin,
    spawnFn: (bin, args, options) => { calls.push({ bin, args, options }); return {}; },
    carryFn: (_p, _o, resolve) => resolve({ code: 0, out: '', err: '', timedOut: false }),
    getMirrorRoot: () => '/tmp/c11-mirror',
    getOwners: () => ['c11own'],
    getGiteaConfig: () => null,
    repoRoot: path.join(os.tmpdir(), 'c11-no-venv'),
  });
  return { run, calls };
}

test('C11 key list matches the plan exactly', () => {
  assert.deepEqual([...CREDENTIAL_ENV_KEYS].sort(), [...KEYS].sort());
});

test('C11 stripCredentialEnv: POSIX exact match, Windows case-insensitive, input not mutated', () => {
  const env = {
    PATH: '/usr/bin',
    GITEA_TOKEN: `${CANARY}-a`,
    Gitea_Api_Token: `${CANARY}-b`,
    gitq_askpass_token: `${CANARY}-c`,
    api_TOKEN: `${CANARY}-d`,
    GITQ_API_TOKEN: `${CANARY}-e`,
    GITEA_TOKEN_FILE: 'keep-me',
  };
  const before = { ...env };
  const posix = stripCredentialEnv(env, false);
  assert.equal(posix.GITEA_TOKEN, undefined);
  assert.equal(posix.GITQ_API_TOKEN, undefined);
  // POSIX 区分大小写：小写/混合大小写名是不同变量，按精确名匹配
  assert.ok('Gitea_Api_Token' in posix && 'gitq_askpass_token' in posix && !('api_TOKEN' in posix));
  assert.equal(posix.GITEA_TOKEN_FILE, 'keep-me');
  const win = stripCredentialEnv(env, true);
  assertNoCanary(win, 'win-strip');
  assert.deepEqual(Object.keys(win).sort(), ['GITEA_TOKEN_FILE', 'PATH']);
  assert.deepEqual(env, before, 'input env must not be mutated');
});

for (const isWin of [false, true]) {
  test(`C11 run(): read child has no credential env, sync child keeps it (isWin=${isWin})`, async (t) => {
    withCanaryEnv(t);
    const { run, calls } = captureRun(isWin);
    await run('/bin/gts-fake', ['--repos']);
    await run('/bin/gts-fake', ['--repos'], { opKind: 'read' });
    await run({ bin: 'C:\\gts.cmd', kind: 'shell' }, ['--repos']); // shell 分支（仅 isWin 生效）
    await run('/bin/gts-fake', ['--sync'], { opKind: 'sync' });
    assert.equal(calls.length, 4);
    for (const c of calls.slice(0, 3)) {
      assertNoCanary(c.options.env, 'read child');
      for (const k of KEYS) assert.ok(!(k in c.options.env), `read child must not inherit ${k}`);
      assert.equal(c.options.env.GITEA_OWNERS, 'c11own'); // 非凭据注入保持
    }
    const syncEnv = calls[3].options.env;
    for (const k of KEYS) assert.equal(syncEnv[k], `${CANARY}-${k}`, `sync child must receive ${k}`);
    for (const k of KEYS) assert.equal(process.env[k], `${CANARY}-${k}`, `process.env.${k} must stay intact`);
  });
}

test('C11 run(): Windows mixed-case credential keys are stripped for read children', async (t) => {
  // 用注入 env 键模拟 Windows 保留原始大小写的情况；POSIX 上 process.env 区分大小写，可直接设置。
  if (IS_WIN) { t.skip('POSIX-only fixture: Windows process.env folds key case'); return; }
  withCanaryEnv(t, ['Gitea_Token', 'gitq_api_token', 'Api_Token']);
  const { run, calls } = captureRun(true);
  await run('C:\\gts.exe', ['--repos']);
  await run('C:\\gts.exe', ['--sync'], { opKind: 'sync' });
  assertNoCanary(calls[0].options.env, 'win read child');
  assert.equal(calls[1].options.env.Gitea_Token, `${CANARY}-Gitea_Token`);
});

test('C11 run(): real spawned read child does not see canary; real sync-kind child does', async (t) => {
  withCanaryEnv(t);
  const run = createRunImpl({
    getMirrorRoot: () => os.tmpdir(), getOwners: () => ['c11own'], getGiteaConfig: () => null,
    repoRoot: path.join(os.tmpdir(), 'c11-no-venv'),
  });
  const probe = `const ks=${JSON.stringify(KEYS)};process.stdout.write(ks.filter(k=>process.env[k]&&process.env[k].includes(${JSON.stringify(CANARY)})).join(','))`;
  const readRes = await run(process.execPath, ['-e', probe], { timeoutMs: 15000 });
  assert.equal(readRes.code, 0, readRes.err);
  assert.equal(readRes.out.trim(), '', 'real read child saw credential keys');
  const syncRes = await run(process.execPath, ['-e', probe], { timeoutMs: 15000, opKind: 'sync' });
  assert.equal(syncRes.code, 0, syncRes.err);
  assert.equal(syncRes.out.trim(), KEYS.join(','));
});

test('C11 looksLikeGtsCli: --help probe child does not inherit credentials (real spawn)', { skip: IS_WIN && 'POSIX shell fixture' }, (t) => {
  withCanaryEnv(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c11-probe-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'gts');
  // 只在没有任何凭据变量时才自称 gitea；继承了凭据则自称别的程序 → 探测返回 false。
  const checks = KEYS.map((k) => `[ -z "\${${k}+x}" ]`).join(' && ');
  fs.writeFileSync(bin, `#!/bin/sh\nif ${checks}; then echo "gitea-search cli"; else echo "other"; fi\n`, { mode: 0o755 });
  assert.equal(looksLikeGtsCli(bin, 'direct'), true, 'probe child inherited credential env');
});

test('C11 looksLikeGtsCli / probeTrustedWinPython pass a filtered env to spawnSync', (t) => {
  withCanaryEnv(t);
  const seen = [];
  const fakeSpawnSync = (bin, args, options) => { seen.push(options); return { status: 0, stdout: '3.12\ngitea\n', stderr: '' }; };
  looksLikeGtsCli('/bin/gts-fake', 'direct', fakeSpawnSync);
  const r = probeTrustedWinPython(process.execPath, [], { spawnSyncFn: fakeSpawnSync, classifyFn: () => 'direct' });
  assert.ok(r && r.ok, 'probe fixture must reach spawnSync and succeed');
  assert.equal(seen.length, 2);
  for (const o of seen) {
    assert.ok(o.env && typeof o.env === 'object', 'probe must pass explicit env');
    assertNoCanary(o.env, 'probe child');
    for (const k of KEYS) {
      assert.ok(!(k in o.env), `probe must not pass ${k}`);
      assert.equal(envGet(o.env, k), undefined, `probe must not pass ${k} in any case form`);
    }
    assert.equal(envGet(o.env, 'PATH'), process.env.PATH, 'probe keeps PATH (case-insensitive key on Windows)');
  }
});

test('C11 envGet helper: Path key form under Windows semantics', () => {
  const fixture = { Path: 'C:\\Windows\\System32', Gitea_Token: 'x', HOME: '/h' };
  assert.equal(envGet(fixture, 'PATH', true), 'C:\\Windows\\System32');
  assert.equal(envGet(fixture, 'PATH', false), undefined, 'POSIX semantics stay case-sensitive');
  const out = stripCredentialEnv(fixture, true);
  assert.equal(envGet(out, 'PATH', true), 'C:\\Windows\\System32', 'Path survives stripping under its original key');
  assert.ok(Object.hasOwn(out, 'Path'));
  assert.equal(envGet(out, 'GITEA_TOKEN', true), undefined);
});

test('C11 probeTrustedWinPython strips mixed-case keys (Windows semantics)', (t) => {
  if (IS_WIN) { t.skip('POSIX-only fixture: Windows process.env folds key case'); return; }
  withCanaryEnv(t, ['Gitea_Api_Token', 'api_token']);
  let env = null;
  probeTrustedWinPython(process.execPath, [], {
    spawnSyncFn: (_b, _a, o) => { env = o.env; return { status: 0, stdout: '3.12\n' }; },
    classifyFn: () => 'direct',
  });
  assert.ok(env);
  assertNoCanary(env, 'win probe child');
});

function showEffectiveConfig(extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'c11-home-'));
  try {
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GITEA_OWNERS: 'c11own', GITEA_MIRROR_ROOT: home, ...extraEnv };
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'mcp-server'), '--show-effective-config'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0, 'show-effective-config failed');
    assert.ok(!`${r.stdout}\n${r.stderr}`.includes(CANARY), 'show-effective-config echoed a credential');
    return JSON.parse(r.stdout).gitea;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('C11 --show-effective-config token_configured semantics unchanged', () => {
  assert.equal(showEffectiveConfig({}).token_configured, false);
  for (const k of ['GITEA_TOKEN', 'GITEA_API_TOKEN', 'GITQ_API_TOKEN']) {
    const g = showEffectiveConfig({ [k]: `${CANARY}-${k}` });
    assert.equal(g.token_configured, true, `${k} must still count as configured`);
    assert.equal(g.sources.token, 'env');
  }
  // API_TOKEN / GITQ_ASKPASS_TOKEN 从来不计入 token_configured（基线语义）
  assert.equal(showEffectiveConfig({ API_TOKEN: `${CANARY}-x`, GITQ_ASKPASS_TOKEN: `${CANARY}-y` }).token_configured, false);
});

test('C11 --show-effective-config honours mixed-case key on Windows', { skip: !IS_WIN && 'Windows-only: native case-insensitive env' }, () => {
  assert.equal(showEffectiveConfig({ Gitea_Token: `${CANARY}-w` }).token_configured, true);
});
