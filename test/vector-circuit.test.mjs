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

test('failure categories keep separate streaks; invalid input and abort do not trip', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  const attempt = (operation, options) => run('store', config, operation, options);
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  assert.equal(await attempt(ok), 'ok', 'one connection refusal must not trip');
  await assert.rejects(attempt(timeout), { code: 'VECTOR_TIMEOUT' });
  assert.equal(await attempt(ok), 'ok', 'one timeout must not trip');
  await assert.rejects(attempt(failure('VECTOR_BAD_ARGS', { status: 401 })), { code: 'VECTOR_BAD_ARGS' });
  const ctl = new AbortController();
  await assert.rejects(attempt(async () => {
    ctl.abort();
    await auth(401)();
  }, { signal: ctl.signal }), { status: 401 });
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN', message: /retry in 60s/ });

  const timeoutConfig = { ...config, store: { ...config.store, collection: 'timeout' } };
  await assert.rejects(run('store', timeoutConfig, timeout), { code: 'VECTOR_TIMEOUT' });
  await assert.rejects(run('store', timeoutConfig, timeout), { code: 'VECTOR_TIMEOUT' });
  await assert.rejects(run('store', timeoutConfig, ok), { code: 'VECTOR_CIRCUIT_OPEN', message: /retry in 60s/ });

  const serverErrorConfig = { ...config, store: { ...config.store, collection: 'server-error' } };
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_500', { status: 500 })), { status: 500 });
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_503', { status: 503 })), { status: 503 });
  assert.equal(await run('store', serverErrorConfig, ok), 'ok', 'different 5xx statuses must keep independent streaks');

  const resetConfig = { ...config, store: { ...config.store, collection: 'reset' } };
  const reset = () => run('store', resetConfig, failure('VECTOR_NETWORK_ERROR', { networkCode: 'ECONNRESET' }));
  await assert.rejects(reset(), { networkCode: 'ECONNRESET' });
  await assert.rejects(reset(), { networkCode: 'ECONNRESET' });
  await assert.rejects(run('store', resetConfig, ok), { code: 'VECTOR_CIRCUIT_OPEN', message: /retry in 60s/ });
});

test('one half-open probe runs; stale success and stale auth failure cannot alter a newer epoch', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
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
  time = 60_000;
  const probe = attempt(() => recovery.promise);
  await assert.rejects(attempt(() => assert.fail('second half-open probe ran')), {
    code: 'EMBED_CIRCUIT_OPEN',
    message: /recovery probe in progress/,
  });
  const otherCollection = { ...config, store: { ...config.store, collection: 'other' } };
  await assert.rejects(run('embed', otherCollection, () => assert.fail('same endpoint bypassed the recovery probe slot')), {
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
  const run = createVectorCircuit({ now: () => time });
  const attempt = (operation, options) => run('store', config, operation, options);
  await assert.rejects(attempt(auth(401)), { status: 401 });
  time = 60_000;
  await assert.rejects(attempt(timeout), { code: 'VECTOR_TIMEOUT' });
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN' });

  time = 120_000;
  const ctl = new AbortController();
  await assert.rejects(attempt(async () => {
    ctl.abort();
    await auth(401)();
  }, { signal: ctl.signal }), { status: 401 });

  time = 180_000;
  await assert.rejects(attempt(refused), { networkCode: 'ECONNREFUSED' });
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN' });
  time = 240_000;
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

test('429 opens immediately for max(60s, Retry-After), stale concurrent responses extend cooling, and distinct 5xx statuses keep separate streaks', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  await assert.rejects(run('embed', config, failure('EMBED_HTTP_429', { status: 429, retryAfterMs: 90_000 })), { status: 429 });
  await assert.rejects(run('embed', config, ok), { code: 'EMBED_CIRCUIT_OPEN', message: /retry in 90s/ });
  time = 60_000;
  await assert.rejects(run('embed', config, ok), { code: 'EMBED_CIRCUIT_OPEN' });
  time = 90_000;
  assert.equal(await run('embed', config, ok), 'ok');

  const first429 = deferred();
  const later429 = deferred();
  const firstRequest = run('embed', config, () => first429.promise);
  const laterRequest = run('embed', config, () => later429.promise);
  first429.reject(new VectorAdapterError('EMBED_HTTP_429', 'fixture', { status: 429, retryAfterMs: 60_000 }));
  await assert.rejects(firstRequest, { status: 429 });
  time = 91_000;
  later429.reject(new VectorAdapterError('EMBED_HTTP_429', 'fixture', { status: 429, retryAfterMs: 300_000 }));
  await assert.rejects(laterRequest, { status: 429 });
  time = 150_000;
  await assert.rejects(run('embed', config, ok), { code: 'EMBED_CIRCUIT_OPEN', message: /retry in 241s/ });
  time = 391_000;
  assert.equal(await run('embed', config, ok), 'ok');

  const serverErrorConfig = { ...config, store: { ...config.store, collection: 'server-error' } };
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_503', { status: 503 })), { status: 503 });
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_500', { status: 500 })), { status: 500 });
  assert.equal(await run('store', serverErrorConfig, ok), 'ok', 'different 5xx statuses must keep independent streaks');
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_503', { status: 503 })), { status: 503 });
  await assert.rejects(run('store', serverErrorConfig, failure('VECTOR_HTTP_503', { status: 503 })), { status: 503 });
  await assert.rejects(run('store', serverErrorConfig, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('any failed half-open probe reopens for at least 60 seconds', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  await assert.rejects(run('store', config, auth(401)), { status: 401 });
  time = 60_000;
  await assert.rejects(run('store', config, failure('VECTOR_BAD_RESPONSE')), { code: 'VECTOR_BAD_RESPONSE' });
  await assert.rejects(run('store', config, ok), { code: 'VECTOR_CIRCUIT_OPEN', message: /retry in 60s/ });
  time = 120_000;
  assert.equal(await run('store', config, ok), 'ok');
});

test('interleaved failures break a streak and successful recovery resets it', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  const attempt = (operation) => run('store', config, operation);
  const fail = (status) => assert.rejects(attempt(auth(status)), { status });
  await fail(503);
  await fail(500);
  await fail(503);
  await fail(503);
  await assert.rejects(attempt(ok), { code: 'VECTOR_CIRCUIT_OPEN' });
  time += 60000;
  assert.equal(await attempt(ok), 'ok');
  await fail(503);
  assert.equal(await attempt(ok), 'ok');
});

test('unretained overflow call rechecks live circuit and probe state before later dispatch', async () => {
  const run = createVectorCircuit({ maxEntries: 1, now: () => 0 });
  const overflow = { ...config, store: { ...config.store, collection: 'overflow' } };
  const active = deferred();
  const slotHolder = run('store', config, () => active.promise);

  // Start overflow while the sole slot is active (unretained).
  await assert.rejects(
    run('store', overflow, async ({ beforeCall }) => {
      active.resolve('done');
      await slotHolder;
      // Another call for the same key now claims the freed slot and trips the circuit.
      await assert.rejects(run('store', overflow, auth(401)), { status: 401 });
      beforeCall();
      assert.fail('unretained call must not dispatch after the same key opened');
    }),
    { code: 'VECTOR_CIRCUIT_OPEN' },
  );

  // F05: Verify same-endpoint half-open probe blocks an already-entered unretained overflow call via checkUnretained().
  const other = { ...config, store: { ...config.store, collection: 'other' } };
  let now = 0;
  const run3 = createVectorCircuit({ maxEntries: 1, now: () => now });
  const holder = deferred();
  const held = run3('store', config, () => holder.promise);
  let probe;
  let probing;
  await assert.rejects(
    run3('store', other, async ({ beforeCall }) => {
      holder.resolve('done');
      await held;
      await assert.rejects(run3('store', config, auth(401)), { status: 401 });
      now = 60_000;
      probe = deferred();
      probing = run3('store', config, () => probe.promise);
      beforeCall();
      assert.fail('unretained overflow call must be blocked by checkUnretained() during half-open probe');
    }),
    { code: 'VECTOR_CIRCUIT_OPEN', message: /recovery probe in progress/ },
  );
  probe.resolve('recovered');
  assert.equal(await probing, 'recovered');
});

test('F04 circuit cache protects cooling entries ahead of expired/idle entries and evicts oldest cooling only when all cool', async () => {
  let time = 0;
  const run = createVectorCircuit({ maxEntries: 2, now: () => time });
  const coolingA = { ...config, store: { ...config.store, collection: 'cooling-a' } };
  const idleB = { ...config, store: { ...config.store, collection: 'idle-b' } };
  const newC = { ...config, store: { ...config.store, collection: 'new-c' } };
  await assert.rejects(run('store', coolingA, auth(401)), { status: 401 });
  // idleB has a single non-tripping 503 (openUntil === null, streak === 1) so it stays retained as idle non-cooling.
  await assert.rejects(run('store', idleB, failure('VECTOR_HTTP_503', { status: 503 })), { status: 503 });
  assert.equal(await run('store', newC, ok), 'ok');
  // coolingA must still be open because idleB (non-cooling) was evicted first.
  await assert.rejects(run('store', coolingA, ok), { code: 'VECTOR_CIRCUIT_OPEN' });

  // When every slot is cooling and idle, the oldest cooling entry is evicted so newC can proceed.
  const coolingB = { ...config, store: { ...config.store, collection: 'cooling-b' } };
  const run2 = createVectorCircuit({ maxEntries: 2, now: () => time });
  await assert.rejects(run2('store', coolingA, auth(401)), { status: 401 });
  time = 1000;
  await assert.rejects(run2('store', coolingB, auth(401)), { status: 401 });
  await assert.rejects(run2('store', newC, auth(401)), { status: 401 });
  assert.equal(await run2('store', coolingA, ok), 'ok', 'oldest cooling entry should be evicted when all slots cool');
});

test('F06 half-open pre-dispatch budget exhaustion releases probe without reopening; post-timeout budget preserves cause', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  await assert.rejects(run('store', config, auth(401)), { status: 401 });
  time = 60_000;
  // Pre-dispatch budget exhaustion must NOT reopen for another 60s.
  await assert.rejects(
    run('store', config, async () => {
      throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'exhausted before dispatch', { beforeDispatch: true });
    }),
    { code: 'VECTOR_REQUEST_BUDGET' },
  );
  assert.equal(await run('store', config, ok), 'ok', 'probe slot should recover without 60s reopen');

  // Post-timeout budget exhaustion counts the wrapped timeout cause toward the streak.
  const c2 = { ...config, store: { ...config.store, collection: 'cause' } };
  await assert.rejects(
    run('store', c2, async () => {
      throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'before retry', {
        beforeDispatch: false,
        cause: new VectorAdapterError('VECTOR_TIMEOUT', 'timed out'),
      });
    }),
    { code: 'VECTOR_REQUEST_BUDGET' },
  );
  await assert.rejects(run('store', c2, timeout), { code: 'VECTOR_TIMEOUT' });
  await assert.rejects(run('store', c2, ok), { code: 'VECTOR_CIRCUIT_OPEN' });
});

test('RETRY-AFTER-CAP clamps non-finite and oversized 429 cooldowns to 3600s', async () => {
  let time = 0;
  const run = createVectorCircuit({ now: () => time });
  for (const [col, retryAfterMs] of [['inf', Infinity], ['huge', 9_999_999_999]]) {
    const cfg = { ...config, store: { ...config.store, collection: col } };
    await assert.rejects(run('store', cfg, failure('VECTOR_HTTP_429', { status: 429, retryAfterMs })), { status: 429 });
    await assert.rejects(run('store', cfg, ok), {
      code: 'VECTOR_CIRCUIT_OPEN',
      message: /retry in 3600s/,
    });
  }
  time = 3_600_000;
  assert.equal(await run('store', { ...config, store: { ...config.store, collection: 'inf' } }, ok), 'ok');
});
