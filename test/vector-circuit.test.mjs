// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVectorCircuit } from '../lib/vector-circuit.mjs';
import { VectorAdapterError } from '../lib/vector-errors.mjs';

const endpoint = 'http://example.invalid';
const config = {
  embedding: { query_url: endpoint, provider: 'tei' },
  store: { url: endpoint, provider: 'qdrant', collection: 'docs' },
};
const ok = async () => 'ok';
const failure = (code, fields = {}) => async () => { throw new VectorAdapterError(code, 'fixture', fields); };
const auth = (status) => failure(`FIXTURE_HTTP_${status}`, { status });
const refused = failure('FIXTURE_NETWORK', { networkCode: 'ECONNREFUSED' });
const timeout = failure('VECTOR_TIMEOUT');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onSuccess, onFailure) => {
    resolve = onSuccess;
    reject = onFailure;
  });
  return { promise, resolve, reject };
}

test('401 opens immediately and isolates stage, endpoint, Qdrant collection, and trimmed credential', async (t) => {
  const original = process.env.GITEA_VECTOR_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.GITEA_VECTOR_API_KEY;
    else process.env.GITEA_VECTOR_API_KEY = original;
  });
  process.env.GITEA_VECTOR_API_KEY = '  fixture-alpha  ';
  const run = createVectorCircuit({ now: () => 0 });
  await assert.rejects(run('store', config, auth(401)), { status: 401 });
  process.env.GITEA_VECTOR_API_KEY = 'fixture-alpha';
  await assert.rejects(run('store', config, ok), {
    code: 'VECTOR_CIRCUIT_OPEN',
    message: 'VECTOR_CIRCUIT_OPEN: store circuit open; retry in 60s',
  });
  assert.equal(await run('embed', config, ok), 'ok');
  assert.equal(await run('store', { ...config, store: { ...config.store, url: endpoint + '/elsewhere' } }, ok), 'ok');
  assert.equal(await run('store', { ...config, store: { ...config.store, collection: 'other' } }, ok), 'ok');
  process.env.GITEA_VECTOR_API_KEY = 'fixture-beta';
  assert.equal(await run('store', config, ok), 'ok');
  process.env.GITEA_VECTOR_API_KEY = 'fixture-alpha';
  await assert.rejects(run('store', config, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('403 is immediate for embedding and Qdrant and trips on the third consecutive HTTP store failure', async () => {
  const run = createVectorCircuit();
  await assert.rejects(run('embed', config, auth(403)), { status: 403 });
  await assert.rejects(run('embed', config, ok), { code: 'EMBED_CIRCUIT_OPEN' });
  await assert.rejects(run('store', config, auth(403)), { status: 403 });
  await assert.rejects(run('store', config, ok), { code: 'VECTOR_CIRCUIT_OPEN' });

  const http = { ...config, store: { ...config.store, provider: 'http' } };
  await assert.rejects(run('store', http, auth(403)), { status: 403 });
  assert.equal(await run('store', http, ok), 'ok');
  await assert.rejects(run('store', http, auth(403)), { status: 403 });
  await assert.rejects(run('store', http, auth(403)), { status: 403 });
  await assert.rejects(run('store', http, auth(403)), { status: 403 });
  const changedCollection = { ...http, store: { ...http.store, collection: 'unused' } };
  await assert.rejects(run('store', changedCollection, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('a different error interrupts the refusal streak; invalid input, timeout, and abort do not trip', async () => {
  const run = createVectorCircuit();
  const attempt = (operation, options) => run('store', config, operation, options);
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(timeout), { code: 'VECTOR_TIMEOUT' });
  await assert.rejects(attempt(failure('VECTOR_BAD_ARGS', { status: 401 })), { code: 'VECTOR_BAD_ARGS' });
  const ctl = new AbortController();
  await assert.rejects(attempt(async () => {
    ctl.abort();
    await auth(401)();
  }, { signal: ctl.signal }), { status: 401 });
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('one half-open probe runs; stale success and stale auth failure cannot alter a newer epoch', async () => {
  let time = 0;
  const run = createVectorCircuit({ cooldownMs: 1000, now: () => time });
  const attempt = (operation) => run('embed', config, operation);
  const staleSuccess = deferred();
  const staleFailure = deferred();
  const recovery = deferred();
  const oldOk = attempt(() => staleSuccess.promise);
  const oldError = assert.rejects(attempt(() => staleFailure.promise), { status: 401 });
  await assert.rejects(attempt(auth(401)), { status: 401 });
  staleSuccess.resolve('old');
  assert.equal(await oldOk, 'old');
  await assert.rejects(attempt(ok), { code: 'EMBED_CIRCUIT_OPEN' });
  time = 1000;
  const probe = attempt(() => recovery.promise);
  await assert.rejects(attempt(() => assert.fail('second half-open probe ran')), {
    code: 'EMBED_CIRCUIT_OPEN',
    message: /recovery probe in progress/,
  });
  recovery.resolve('recovered');
  assert.equal(await probe, 'recovered');
  staleFailure.reject(new VectorAdapterError('EMBED_HTTP_401', 'fixture', { status: 401 }));
  await oldError;
  assert.equal(await attempt(ok), 'ok');
});

test('half-open probe releases its slot on timeout or abort and reopens on a qualifying failure', async () => {
  let time = 0;
  const run = createVectorCircuit({ cooldownMs: 1000, now: () => time });
  const attempt = (operation, options) => run('store', config, operation, options);
  await assert.rejects(attempt(auth(401)), { status: 401 });
  time = 1000;
  await assert.rejects(attempt(timeout), { code: 'VECTOR_TIMEOUT' });

  const ctl = new AbortController();
  await assert.rejects(attempt(async () => {
    ctl.abort();
    await auth(401)();
  }, { signal: ctl.signal }), { status: 401 });

  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN' });
  time = 2000;
  assert.equal(await attempt(ok), 'ok');
});

test('in-flight credential rotation keeps the stage snapshot aligned with the circuit key', async (t) => {
  const original = process.env.GITEA_VECTOR_API_KEY;
  t.after(() => {
    if (original === undefined) delete process.env.GITEA_VECTOR_API_KEY;
    else process.env.GITEA_VECTOR_API_KEY = original;
  });
  process.env.GITEA_VECTOR_API_KEY = 'fixture-old';
  const run = createVectorCircuit({ now: () => 0 });
  const observedKeys = [];
  await assert.rejects(
    run('store', config, async ({ env }) => {
      observedKeys.push(env.GITEA_VECTOR_API_KEY);
      process.env.GITEA_VECTOR_API_KEY = 'fixture-new';
      observedKeys.push(env.GITEA_VECTOR_API_KEY);
      throw new VectorAdapterError('VECTOR_HTTP_401', 'fixture', { status: 401 });
    }),
    { status: 401 },
  );
  assert.deepEqual(observedKeys, ['fixture-old', 'fixture-old']);
  assert.equal(await run('store', config, ok), 'ok', '401 on old snapshot must not trip new credential circuit');
  process.env.GITEA_VECTOR_API_KEY = 'fixture-old';
  await assert.rejects(run('store', config, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('circuit cache evicts an idle entry before an in-flight entry', async () => {
  const run = createVectorCircuit({ maxEntries: 2, now: () => 0 });
  const inFlight = deferred();
  const activeRun = run('store', { ...config, store: { ...config.store, collection: 'active' } }, () => inFlight.promise);

  await assert.rejects(run('store', { ...config, store: { ...config.store, collection: 'fail-1' } }, auth(401)), { status: 401 });
  await assert.rejects(run('store', { ...config, store: { ...config.store, collection: 'fail-2' } }, auth(401)), { status: 401 });
  // Check the retained circuit before another cache miss can evict it.
  await assert.rejects(run('store', { ...config, store: { ...config.store, collection: 'fail-2' } }, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
  assert.equal(await run('store', { ...config, store: { ...config.store, collection: 'fail-1' } }, ok), 'ok');

  inFlight.resolve('done');
  assert.equal(await activeRun, 'done');
});

test('a full cache preserves in-flight state and runs new keys without retaining them', async () => {
  const run = createVectorCircuit({ maxEntries: 1, now: () => 0 });
  const overflow = { ...config, store: { ...config.store, collection: 'overflow' } };
  const inFlight = deferred();
  const activeRun = run('store', config, async () => {
    await inFlight.promise;
    return auth(401)();
  });

  await assert.rejects(run('store', overflow, auth(401)), { status: 401 });
  assert.equal(await run('store', overflow, ok), 'ok');
  inFlight.resolve();
  await assert.rejects(activeRun, { status: 401 });
  await assert.rejects(run('store', config, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});
