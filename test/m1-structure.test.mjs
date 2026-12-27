import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checkerSrc = path.join(root, 'scripts/ci/check-m1-structure.cjs');
const require = createRequire(import.meta.url);

test('M1 structure has one process entry, response outlet, clipping implementation and no duplicate top-level functions', () => {
  const args = ['scripts/ci/check-m1-structure.cjs'];
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /M1_STRUCTURE_OK/);
});

test('M1-CHECKER-HARDEN rejects synthetic bypasses c1 through c7', (t) => {
  const probes = [
    ['c1-getBuiltinModule-named', 'lib/foo.mjs', "import { getBuiltinModule } from 'node:process';\nexport const x = getBuiltinModule;\n", 'SPLIT-1'],
    ['c2-dynamic-import-module', 'lib/foo.mjs', "export async function f() { const { createRequire } = await import('node:module'); return createRequire; }\n", 'SPLIT-1'],
    ['c3-nested-readFile-context', 'lib/server.mjs', "function outer() { function readFile() { return truncateUtf8('abc', 1); } return readFile(); }\nouter();\n", 'SPLIT-3'],
    ['c4-alias-createCallToolResult', 'lib/foo.mjs', "import { createCallToolResult as mk } from './mcp-response.mjs';\nexport const x = () => mk();\n", 'SPLIT-2'],
    ['c5-default-export-clipSearchLine', 'lib/foo.mjs', "export default function clipSearchLine() { return ''; }\n", 'SPLIT-3'],
    ['c6-json-parse-content', 'lib/foo.mjs', "export const x = JSON.parse('{\"content\":[]}');\n", 'SPLIT-2'],
    ['c7-alias-truncateUtf8', 'lib/server.mjs', "import { truncateUtf8 as t } from './utf8.mjs';\nfunction helper() { return t('abc', 1); }\nhelper();\n", 'SPLIT-3'],
  ];
  const acornDir = path.dirname(require.resolve('acorn/package.json'));
  for (const [name, relPath, code, expectedCode] of probes) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm1-probe-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    for (const dir of ['scripts/ci', 'lib', 'src', 'bin', 'node_modules']) fs.mkdirSync(path.join(tmp, dir), { recursive: true });
    fs.copyFileSync(checkerSrc, path.join(tmp, 'scripts/ci/check-m1-structure.cjs'));
    fs.symlinkSync(acornDir, path.join(tmp, 'node_modules/acorn'), 'junction');
    fs.writeFileSync(path.join(tmp, 'bin/mcp-server'), 'export {};\n');
    fs.writeFileSync(path.join(tmp, 'lib/server.mjs'), "import { createCallToolResult } from './mcp-response.mjs';\ncreateCallToolResult();\n");
    fs.writeFileSync(path.join(tmp, 'lib/mcp-response.mjs'), 'export function createCallToolResult() { return { content: [] }; }\n');
    fs.writeFileSync(path.join(tmp, relPath), code);
    const result = spawnSync(process.execPath, ['scripts/ci/check-m1-structure.cjs'], {
      cwd: tmp,
      encoding: 'utf8',
    });
    assert.equal(result.status, 1, `${name}: expected checker failure, got stdout=${result.stdout}`);
    assert.match(result.stderr, new RegExp(expectedCode), `${name}: expected ${expectedCode} in stderr=${result.stderr}`);
  }
});
