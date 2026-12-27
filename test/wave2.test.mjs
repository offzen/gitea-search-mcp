import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../lib/config.mjs';
import { fuseRrf } from '../lib/vector-rrf.mjs';
import { matchLocalMirrorRepos } from '../lib/vector-store.mjs';

const contract = JSON.parse(readFileSync(new URL('./config-contract.json', import.meta.url)));
test('numeric policy boundaries in both resolvers', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'policy-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const original = process.env;
  t.after(() => { process.env = original; });
  const clean = Object.fromEntries(Object.entries(original).filter(([k]) => !/^(GITEA_|GITQ_)/.test(k)));
  Object.assign(clean, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GITEA_OWNERS: 'team' });
  const cases = [];
  for (const spec of contract) {
    const { env, alias, clamp, min, field, type } = spec;
    const add = (input, value, status = 'env') => cases.push({ input, value, status, field, spec });
    add({}, spec.default, 'default');
    add({ [env]: String(min ?? 0.5) }, min ?? 0.5);
    add({ [env]: String(Number.MAX_SAFE_INTEGER) }, clamp ?? Number.MAX_SAFE_INTEGER);
    if (clamp) for (const n of [clamp, clamp + 1]) add({ [env]: String(n) }, clamp);
    if (spec.scope === 'vector') {
      add({ [env]: ' ' }, spec.default, 'default');
      add({ [env]: '\ufeff8\ufeff' }, 8);
      for (const ws of ['\x85', '\x1c', '\x1d', '\x1e', '\x1f']) {
        add({ [env]: ws }, spec.default, 'error');
        add({ [env]: ws + '8' }, spec.default, 'error');
      }
      add({ [env]: '0'.repeat(5000) + '8' }, 8);
      for (const bad of ['0', '-1', '.5', 'invalid-canary', '9007199254740992', '9'.repeat(5000)]) {
        add({ [env]: bad }, spec.default, 'error');
      }
      continue;
    }
    if (spec.error) add({ [env]: String(min - 1) }, min - 1, 'error');
    for (const bad of ['0', '-1', ' ', '9007199254740992', '9007199254740991.5', '1e3', 'invalid-canary', ...(type === 'integer' ? ['.5'] : [])]) {
      add({ [env]: bad }, spec.default, 'warning');
    }
    if (alias) {
      add({ [alias]: ' 333 ', [env]: '' }, 333);
      add({ [alias]: '333', [env]: '222' }, 222);
      add({ [alias]: '333', [env]: ' ' }, spec.default, 'warning');
    }
  }
  const py = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `
import json, os, sys
from config import resolve_config
base = os.environ.copy()
for overrides in json.loads(sys.stdin.buffer.read().decode("utf-8")):
    os.environ.clear()
    os.environ.update(base)
    os.environ.update(overrides)
    c = resolve_config()
    print(json.dumps([c["runtime_policy"], c["warnings"], c["errors"], c["vector"]]))
`], { env: clean, cwd: fileURLToPath(new URL('../lib/', import.meta.url)), encoding: 'utf8',
    input: JSON.stringify(cases.map(c => c.input)) });
  assert.equal(py.status, 0, py.stderr);
  const rows = py.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, cases.length);
  for (const [i, { input, value, status, field, spec }] of cases.entries()) {
    process.env = { ...clean, ...input };
    const c = resolveConfig();
    for (const [policy, warnings, errors, vector] of [rows[i], [c.runtime_policy, c.warnings, c.errors, c.vector]]) {
      const isVector = spec.scope === 'vector';
      assert.equal(isVector ? vector.embedding.dimension : policy[field], value, field);
      assert.equal((isVector ? vector : policy).sources[field], status === 'env' || (!isVector && status === 'error') ? 'env' : 'default');
      assert.equal(warnings.some(w => w.includes(spec.env)), status === 'warning', field);
      assert.deepEqual(errors, status === 'error' ? ['invalid env ' + spec.env + ': ' + spec.error] : []);
      assert.doesNotMatch(JSON.stringify([warnings, errors]), /invalid-canary/);
    }
  }
});

test('explicit repo equality and lexical tie break', t => {
  const dir = mkdtempSync(join(tmpdir(), 'repos-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const id of ['a/docs', 'a/docs2', 'b/docs']) mkdirSync(join(dir, id + '.git'), { recursive: true });
  const match = pattern => matchLocalMirrorRepos(dir, ['a', 'b'], pattern, {}).matchedRepos;
  assert.deepEqual(match('docs'), ['a/docs', 'a/docs2', 'b/docs']);
  assert.deepEqual(match('=Docs'), ['a/docs', 'b/docs']);
  assert.deepEqual(match('=a/docs'), ['a/docs']);
  assert.deepEqual(match('=a/doc*'), []);
  const row = path => ({ repo: 'a/docs', path });
  const tied = fuseRrf([row('z'), row('b'), row('a')], [row('a'), row('b'), row('z')]);
  assert.ok(tied.results.findIndex(r => r.path === 'z') < tied.results.findIndex(r => r.path === 'a'));
  const fused = fuseRrf([row('z'), row('shared')], [row('a'), row('shared')]);
  assert.deepEqual(fused.results.map(x => x.path), ['shared', 'z', 'a']);
});

test('hybrid hydration keeps lexical ranks after vector promotion and degradation', async () => {
  const { _internal: { selectLexicalRanks } } = await import('../lib/server.mjs');
  const rows = ['a', 'b', 'c'].map(path => ({ repo: 'team/docs', path }));
  assert.deepEqual(selectLexicalRanks(rows, [rows[2]], 1, 20, 60), [3]);
  assert.deepEqual(selectLexicalRanks(rows, null, 2, 20, 60), [1, 2]);
  assert.deepEqual(selectLexicalRanks(rows, [], 1, 20, 60), [1]);
});

test('hybrid pipe consumes a split identity frame and returns only ranks', async () => {
  const { _internal: { runLimited } } = await import('../lib/server.mjs');
  const code = `
    process.stdout.write('[');
    setTimeout(() => console.log('{"repo":"team/docs","path":"doc.md"}]'), 20);
    process.stdin.once('data', d => console.log(JSON.stringify({ ranks: JSON.parse(d) })));
  `;
  const result = await runLimited(process.execPath, ['-e', code], {
    timeoutMs: 3000,
    selectRanks: async rows => rows[0].path === 'doc.md' ? [1] : [],
  });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), { ranks: [1] });
});

test('hybrid pipe pauses lexical timeout while awaiting selectRanks', async () => {
  const { _internal: { runLimited } } = await import('../lib/server.mjs');
  const code = `
    console.log(JSON.stringify([{ repo: 'team/docs', path: 'doc.md' }]));
    process.stdin.once('data', d => console.log(JSON.stringify({ ok: true, ranks: JSON.parse(d) })));
  `;
  const result = await runLimited(process.execPath, ['-e', code], {
    timeoutMs: 250,
    selectRanks: async () => {
      await new Promise(resolve => setTimeout(resolve, 450));
      return [1];
    },
  });
  assert.equal(result.timedOut, false);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.out), { ok: true, ranks: [1] });
});
