import test from 'node:test';
import assert from 'node:assert/strict';
import { stripCredentialEnv } from '../lib/security.mjs';
import { _internal } from '../lib/server.mjs';

const SUFFIX_KEYS = ['GITEA_VECTOR_TOKEN', 'GITEA_EMBED_API_KEY'];

test('I-1 filters token and API key suffixes case-sensitively on POSIX and case-insensitively on Windows', () => {
  const posixInput = { GITEA_VECTOR_TOKEN: 'token-canary', GITEA_EMBED_API_KEY: 'key-canary', GITEA_TOKEN_FILE: 'keep' };
  assert.deepEqual(stripCredentialEnv(posixInput, false), { GITEA_TOKEN_FILE: 'keep' });
  const winInput = { GiTeA_VeCtOr_ToKeN: 'token-canary', gItEa_EmBeD_aPi_kEy: 'key-canary', GITEA_TOKEN_FILE: 'keep' };
  assert.deepEqual(stripCredentialEnv(winInput, true), { GITEA_TOKEN_FILE: 'keep' });
  assert.equal(posixInput.GITEA_VECTOR_TOKEN, 'token-canary');
});

test('I-1 read-only children strip suffix credentials while explicit sync children retain them', async () => {
  const saved = new Map(SUFFIX_KEYS.map((key) => [key, process.env[key]]));
  for (const key of SUFFIX_KEYS) process.env[key] = key + '-canary';
  const calls = [];
  const run = _internal.createRunImpl({
    isWin: false,
    spawnFn: (_bin, _args, options) => { calls.push(options); return {}; },
    carryFn: (_child, _opts, resolve) => resolve({ code: 0, out: '', err: '' }),
    getMirrorRoot: () => '/tmp/m1-mirror',
    getOwners: () => ['team-a'],
    getGiteaConfig: () => null,
    repoRoot: '/tmp/m1-no-venv',
  });
  try {
    await run('/bin/false', []);
    await run('/bin/false', [], { opKind: 'sync' });
    assert.equal(calls.length, 2);
    for (const key of SUFFIX_KEYS) {
      assert.equal(calls[0].env[key], undefined, 'read child received ' + key);
      assert.equal(calls[1].env[key], key + '-canary', 'sync child lost ' + key);
      assert.equal(process.env[key], key + '-canary', 'process.env changed for ' + key);
    }
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
