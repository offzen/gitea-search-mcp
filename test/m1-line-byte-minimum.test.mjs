import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolveConfig } from '../lib/config.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PYTHON_REQUEST = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const PYTHON_PROBE = spawnSync(PYTHON_REQUEST, ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
assert.equal(PYTHON_PROBE.status, 0, PYTHON_PROBE.stderr);
const PYTHON = PYTHON_PROBE.stdout.trim();
const POLICY_KEYS = Object.keys(process.env).filter((key) => /^(GITEA_|GITQ_|GTS_|VECTOR_)/.test(key));
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-config-home-'));
after(() => fs.rmSync(isolatedHome, { recursive: true, force: true }));
const BASE_ENV = { ...process.env, HOME: isolatedHome, XDG_CONFIG_HOME: isolatedHome, APPDATA: isolatedHome };
for (const key of POLICY_KEYS) delete BASE_ENV[key];
Object.assign(BASE_ENV, { GITEA_MIRROR_ROOT: '/tmp/m1-line-byte-mirror', GITEA_OWNERS: 'team-a' });

function withEnv(env, fn) {
  const before = { ...process.env };
  for (const key of Object.keys(process.env)) if (/^(GITEA_|GITQ_|GTS_|VECTOR_)/.test(key)) delete process.env[key];
  Object.assign(process.env, env);
  try { return fn(); } finally {
    for (const key of Object.keys(process.env)) if (/^(GITEA_|GITQ_|GTS_|VECTOR_)/.test(key)) delete process.env[key];
    for (const [key, value] of Object.entries(before)) if (/^(GITEA_|GITQ_|GTS_|VECTOR_)/.test(key)) process.env[key] = value;
  }
}

function nodeResult(env) {
  return withEnv(env, () => {
    const config = resolveConfig({ projectDir: ROOT });
    return { valid: config.valid, errors: config.errors, value: config.runtime_policy.max_line_bytes, source: config.runtime_policy.sources.max_line_bytes };
  });
}

function pythonResult(env) {
  const code = "import json; from lib.config import resolve_config; r=resolve_config(project_dir='.'); print(json.dumps({'valid':r['valid'],'errors':r['errors'],'value':r['runtime_policy']['max_line_bytes'],'source':r['runtime_policy']['sources']['max_line_bytes']}))";
  const child = spawnSync(PYTHON, ['-c', code], { cwd: ROOT, env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('I-3 enforces the 200-byte minimum and matches Node/Python at primary, legacy, and default inputs', () => {
  const cases = [
    { name: 'below minimum', key: 'GITEA_MAX_LINE_BYTES', value: '199', expected: { valid: false, value: 199, source: 'env', errors: ['invalid env GITEA_MAX_LINE_BYTES: must be at least 200 bytes'] } },
    { name: 'minimum', key: 'GITEA_MAX_LINE_BYTES', value: '200', expected: { valid: true, value: 200, source: 'env', errors: [] } },
    { name: 'above minimum', key: 'GITEA_MAX_LINE_BYTES', value: '201', expected: { valid: true, value: 201, source: 'env', errors: [] } },
    { name: 'legacy below minimum', key: 'GITQ_MAX_LINE_BYTES', value: '199', expected: { valid: false, value: 199, source: 'env', errors: ['invalid env GITQ_MAX_LINE_BYTES: must be at least 200 bytes'] } },
    { name: 'legacy minimum', key: 'GITQ_MAX_LINE_BYTES', value: '200', expected: { valid: true, value: 200, source: 'env', errors: [] } },
    { name: 'default', expected: { valid: true, value: 2000, source: 'default', errors: [] } },
  ];
  for (const item of cases) {
    const env = { ...BASE_ENV };
    if (item.key) env[item.key] = item.value;
    const node = nodeResult(env);
    const python = pythonResult(env);
    assert.deepEqual(node, item.expected, item.name + ' Node');
    assert.deepEqual(python, item.expected, item.name + ' Python');
  }
});


test('I-3 keeps deterministic fallback and primary/legacy precedence across complete effective configs', () => {
  for (const overrides of [
    { GITEA_MAX_LINE_BYTES: '0' }, { GITEA_MAX_LINE_BYTES: '-1' },
    { GITEA_MAX_LINE_BYTES: '1.5' }, { GITEA_MAX_LINE_BYTES: 'invalid-policy-canary' },
    { GITEA_MAX_LINE_BYTES: '200', GITQ_MAX_LINE_BYTES: '100' },
    { GITEA_MAX_LINE_BYTES: '   ', GITQ_MAX_LINE_BYTES: '199' },
    { GITEA_MAX_LINE_BYTES: '', GITQ_MAX_LINE_BYTES: '199' },
  ]) {
    const env = { ...BASE_ENV, ...overrides };
    const js = spawnSync(process.execPath, ['bin/mcp-server', '--show-effective-config'], { cwd: ROOT, env, encoding: 'utf8' });
    const py = spawnSync(PYTHON, ['bin/gts', '--show-effective-config'], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(js.status, 0, js.stderr); assert.equal(py.status, 0, py.stderr);
    const a = JSON.parse(js.stdout), b = JSON.parse(py.stdout);
    for (const key of ['valid', 'errors', 'warnings', 'runtime_policy']) assert.deepEqual(a[key], b[key], key);
    const isError = overrides.GITEA_MAX_LINE_BYTES === '';
    assert.equal(a.valid, !isError);
    assert.equal(a.runtime_policy.max_line_bytes, isError ? 199 : overrides.GITEA_MAX_LINE_BYTES === '200' ? 200 : 2000);
    assert.ok(!JSON.stringify(a.errors).includes('invalid-policy-canary'));
    assert.ok(!js.stderr.includes('invalid-policy-canary') && !py.stderr.includes('invalid-policy-canary'));
  }
});

test('I-3 rejects below-minimum configuration at MCP, gts and indexer entrypoints without echoing the value', () => {
  for (const key of ['GITEA_MAX_LINE_BYTES', 'GITQ_MAX_LINE_BYTES']) {
    const env = { ...BASE_ENV, [key]: '199' };
    for (const args of [['bin/gts', '--repos', '--json'], ['lib/indexer.py', '--stats']]) {
      const child = spawnSync(PYTHON, args, { cwd: ROOT, env, encoding: 'utf8' });
      assert.notEqual(child.status, 0);
      assert.match(child.stdout + child.stderr, /CONFIG_ERROR/);
      assert.ok(!(child.stdout + child.stderr).includes('199'));
    }
    const code = "import { searchCode } from './lib/server.mjs'; const r=await searchCode({query:'x'}); console.log(JSON.stringify(r));";
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.isError, true); assert.match(result.text, /CONFIG_ERROR/);
    assert.ok(!result.text.includes('199'));
    assert.doesNotMatch(result.text, /resolved_config/, key);
  }
});
