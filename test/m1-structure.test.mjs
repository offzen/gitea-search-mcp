import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
const root = new URL('..', import.meta.url);
test('M1 structure has one process entry, response outlet, clipping implementation and no duplicate top-level functions', () => {
  const args = ['--expose-internals', 'scripts/ci/check-m1-structure.cjs'];
  if (!fs.existsSync(new URL('../lib/endpoint-url.mjs', import.meta.url))) args.push('--split');
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /M1_STRUCTURE_OK/);
});
