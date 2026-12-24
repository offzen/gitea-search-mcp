import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeEndpointUrl } from '../lib/endpoint-url.mjs';

test('I-2 shared endpoint validator rejects fragments and embedded credentials with stable stage prefixes', () => {
  assert.throws(() => assertSafeEndpointUrl('https://example.invalid/api#secret', 'vector.store.url', 'VECTOR'), (err) => {
    assert.equal(err.code, 'VECTOR_BAD_URL');
    assert.match(err.message, /must not contain URL fragments/);
    return true;
  });
  assert.throws(() => assertSafeEndpointUrl('https://user:pass@example.invalid/api', 'vector.embedding.query_url', 'EMBED'), (err) => {
    assert.equal(err.code, 'EMBED_BAD_URL');
    assert.match(err.message, /without embedded credentials/);
    return true;
  });
  assert.equal(assertSafeEndpointUrl('https://example.invalid/api', 'vector.store.url', 'VECTOR'), 'https://example.invalid/api');
});

import { VectorAdapterError } from '../lib/vector-errors.mjs';
import { embedQuery } from '../lib/vector-embed.mjs';
import { createVectorStore } from '../lib/vector-store.mjs';
import { spawnSync } from 'node:child_process';

test('I-2 all endpoint error branches keep exact type, code and message at embed, Qdrant and HTTP store entrypoints', async () => {
  const cases = [
    ['', 'NOT_CONFIGURED', 'is empty'],
    ['https://example.invalid/a b', 'BAD_URL', 'contains whitespace or control characters'],
    ['https://example.invalid/#x', 'BAD_URL', 'must not contain URL fragments (#)'],
    ['ftp://example.invalid/', 'BAD_URL', 'must use http:// or https://'],
    ['https://u:p@example.invalid/', 'BAD_URL', 'must include a hostname without embedded credentials'],
    ['https://[invalid', 'BAD_URL', 'is not a valid http(s) URL'],
    ['https://example.invalid/?api_key=canary', 'BAD_URL', 'must not contain embedded credentials in query parameters'],
    ['https://example.invalid/?q=ghp_0123456789abcdef', 'BAD_URL', 'must not contain embedded credentials in query parameters'],
  ];
  for (const [url, suffix, detail] of cases) {
    for (const provider of ['embed', 'qdrant', 'http']) {
      const prefix = provider === 'embed' ? 'EMBED' : 'VECTOR';
      const field = provider === 'embed' ? 'vector.embedding.query_url' : 'vector.store.url';
      const config = { embedding: { provider: 'tei', query_url: url }, store: { provider, url, collection: 'fixture' } };
      const run = () => provider === 'embed' ? embedQuery('needle', config) : createVectorStore(config).search({ vector: [1] });
      await assert.rejects(run, error => {
        assert.ok(error instanceof VectorAdapterError);
        assert.equal(error.code, prefix + '_' + suffix);
        assert.equal(error.message, prefix + '_' + suffix + ': ' + field + ' ' + detail);
        assert.ok(!error.message.includes('canary'));
        return true;
      });
    }
  }
});

test('I-2 imports and dump-schema stay lazy under absent and invalid URL configuration', () => {
  for (const url of ['', 'https://u:p@example.invalid/#canary']) {
    const env = { ...process.env, GITEA_EMBED_QUERY_URL: url, GITEA_VECTOR_URL: url };
    for (const args of [
      ['--input-type=module', '-e', "await import('./lib/server.mjs'); await import('./lib/vector-embed.mjs'); await import('./lib/vector-store.mjs');"],
      ['bin/mcp-server', '--dump-schema'],
    ]) {
      const result = spawnSync(process.execPath, args, { cwd: new URL('..', import.meta.url), env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stderr.includes('canary'));
    }
  }
});
