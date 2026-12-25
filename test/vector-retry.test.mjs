// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVectorRequest, createVectorRetryContext, parseRetryAfter, runVectorUpstream } from '../lib/vector-retry.mjs';
import { VectorAdapterError } from '../lib/vector-errors.mjs';
import { embedQuery } from '../lib/vector-embed.mjs';
import { createVectorCircuit } from '../lib/vector-circuit.mjs';
import { createVectorStore } from '../lib/vector-store.mjs';

test('transient upstream failure retries once with bounded call count', async () => {
  const context = createVectorRetryContext({ deadline: performance.now() + 5000 });
  let calls = 0;
  const start = performance.now();
  let result;
  await assert.doesNotReject(async () => {
    result = await runVectorUpstream(context, async () => {
      calls += 1;
      if (calls === 1) throw new VectorAdapterError('VECTOR_HTTP_503', 'fixture', { status: 503 });
      return 'ok';
    });
  }, 'HTTP 503 must be retried instead of failing the stage');
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.equal(context.upstreamCalls, 2);
  assert.equal(context.retries, 1);
  assert.ok(performance.now() - start >= 250, 'retry must respect the 250ms backoff');
});

test('429 is never retried and retains Retry-After seconds or HTTP-date', async () => {
  const context = createVectorRetryContext({ deadline: performance.now() + 5000 });
  let calls = 0;
  await assert.rejects(runVectorUpstream(context, async () => {
    calls += 1;
    throw new VectorAdapterError('VECTOR_HTTP_429', 'fixture', { status: 429, retryAfterMs: 75_000 });
  }), { status: 429, retryAfterMs: 75_000 });
  assert.equal(calls, 1);
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 0), 10_000);
});

test('connection reset retries once, while connection refusal does not retry', async () => {
  const makeContext = () => createVectorRetryContext({ deadline: performance.now() + 5000 });
  let resetCalls = 0;
  const resetResult = await runVectorUpstream(makeContext(), async () => {
    resetCalls += 1;
    if (resetCalls === 1) throw new VectorAdapterError('VECTOR_NETWORK_ERROR', 'fixture', { networkCode: 'ECONNRESET' });
    return 'ok';
  });
  assert.equal(resetResult, 'ok');
  assert.equal(resetCalls, 2);

  let refusedCalls = 0;
  await assert.rejects(runVectorUpstream(makeContext(), async () => {
    refusedCalls += 1;
    throw new VectorAdapterError('VECTOR_NETWORK_ERROR', 'fixture', { networkCode: 'ECONNREFUSED' });
  }), { networkCode: 'ECONNREFUSED' });
  assert.equal(refusedCalls, 1);
});

test('half-open gets one upstream probe and no retry', async () => {
  const context = createVectorRetryContext({ deadline: performance.now() + 5000, halfOpen: true });
  let calls = 0;
  await assert.rejects(runVectorUpstream(context, async () => {
    calls += 1;
    throw new VectorAdapterError('VECTOR_TIMEOUT', 'fixture');
  }), { code: 'VECTOR_TIMEOUT' });
  assert.equal(calls, 1);
  assert.equal(context.upstreamCalls, 1);
});

test('budget shorter than retry backoff refuses a second upstream call', async () => {
  let now = 100;
  const context = createVectorRetryContext({ deadline: 300 });
  let calls = 0;
  await assert.rejects(runVectorUpstream(context, async () => {
    calls += 1;
    now = 100;
    throw new VectorAdapterError('VECTOR_HTTP_503', 'fixture', { status: 503 });
  }, { now: () => now }), { code: 'VECTOR_REQUEST_BUDGET' });
  assert.equal(calls, 1);
});

test('embedding retries one 503 and a 429 Retry-After opens the stage without a second request', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let now = 0;
  let calls = 0;
  const config = { embedding: { provider: 'tei', query_url: 'http://127.0.0.1:9000/embed', dimension: 2 } };
  const retryContext = (halfOpen = false) => createVectorRetryContext({ deadline: performance.now() + 5000, halfOpen });
  const run = createVectorCircuit({ now: () => now });
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response('temporary', { status: 503 });
    return new Response(JSON.stringify([[0.25, 0.75]]), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const embedded = await run('embed', config, ({ halfOpen }) => embedQuery('query', config, { retryContext: retryContext(halfOpen) }));
  assert.deepEqual(embedded.vector, [0.25, 0.75]);
  assert.equal(calls, 2);

  globalThis.fetch = async () => {
    calls += 1;
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '90' } });
  };
  await assert.rejects(run('embed', config, ({ halfOpen }) => embedQuery('query', config, { retryContext: retryContext(halfOpen) })), {
    status: 429,
    retryAfterMs: 90_000,
  });
  const beforeOpenCheck = calls;
  await assert.rejects(run('embed', config, async () => assert.fail('open circuit must not call upstream')), { code: 'EMBED_CIRCUIT_OPEN' });
  assert.equal(calls, beforeOpenCheck);
  now = 90_000;
  globalThis.fetch = async () => new Response(JSON.stringify([[0.25, 0.75]]), { status: 200 });
  assert.deepEqual((await run('embed', config, ({ halfOpen }) => embedQuery('query', config, { retryContext: retryContext(halfOpen) }))).vector, [0.25, 0.75]);
});

test('generic HTTP store retries one 408, but no more than two upstream calls', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  const config = { store: { provider: 'http', url: 'http://127.0.0.1:9000/search' } };
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  const store = createVectorStore(config, {
    retryContext: createVectorRetryContext({ deadline: performance.now() + 5000 }),
  });
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 2) return new Response('temporary', { status: 408 });
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  await assert.rejects(store.search({ query: 'query', vector: [0.1], mirrorInv }), { status: 408 });
  assert.equal(calls, 2, 'a second transient failure must not trigger a third request');

  calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response('temporary', { status: 503 });
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };
  const successfulStore = createVectorStore(config, {
    retryContext: createVectorRetryContext({ deadline: performance.now() + 5000 }),
  });
  const result = await successfulStore.search({ query: 'query', vector: [0.1], mirrorInv });
  assert.deepEqual(result.results, []);
  assert.equal(calls, 2);
});

test('a slow embedding call times out, waits before one retry, and respects the remaining budget', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const keepAlive = setTimeout(() => {}, 2000);
  t.after(() => clearTimeout(keepAlive));
  let calls = 0;
  const config = { embedding: { provider: 'tei', query_url: 'http://127.0.0.1:9000/embed', dimension: 2 } };
  globalThis.fetch = (_url, { signal }) => new Promise((resolve, reject) => {
    calls += 1;
    if (calls === 2) {
      resolve(new Response(JSON.stringify([[0.5, 0.5]]), { status: 200 }));
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const context = createVectorRetryContext({ deadline: performance.now() + 1000 });
  const result = await embedQuery('query', config, { timeoutMs: 20, retryContext: context });
  assert.deepEqual(result.vector, [0.5, 0.5]);
  assert.equal(calls, 2);
  assert.equal(context.upstreamCalls, 2);
  assert.equal(context.retries, 1);

  calls = 0;
  const shortContext = createVectorRetryContext({ deadline: performance.now() + 180 });
  await assert.rejects(embedQuery('query', config, { timeoutMs: 20, retryContext: shortContext }), { code: 'VECTOR_REQUEST_BUDGET' });
  assert.equal(calls, 1, 'a retry is forbidden when backoff would exceed the remaining request budget');
});

test('a half-open Qdrant probe makes one upstream request even on 503', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('temporary', { status: 503 });
  };
  const config = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
  const store = createVectorStore(config, {
    retryContext: createVectorRetryContext({ deadline: performance.now() + 5000, halfOpen: true }),
  });
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  await assert.rejects(store.search({ vector: [0.1], mirrorInv }), { status: 503 });
  assert.equal(calls, 1);
});

test('Qdrant grouped and fallback legs fit two calls without an implicit third retry', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const config = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  const successfulContext = createVectorRetryContext({ deadline: performance.now() + 5000 });
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const body = calls === 1 ? { result: { groups: [] } } : { result: [] };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const store = createVectorStore(config, { retryContext: successfulContext });
  assert.deepEqual((await store.search({ vector: [0.1], mirrorInv })).results, []);
  assert.equal(calls, 2, 'the grouped request and its fallback each use one call');
  assert.equal(successfulContext.upstreamCalls, 2);

  calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('temporary', { status: 503 });
  };
  const failedContext = createVectorRetryContext({ deadline: performance.now() + 5000 });
  const failedStore = createVectorStore(config, { retryContext: failedContext });
  await assert.rejects(failedStore.search({ vector: [0.1], mirrorInv }), { status: 503 });
  assert.equal(calls, 1, 'a failed grouped leg must not consume the fallback reservation as a retry');
  assert.equal(failedContext.upstreamCalls, 1);
});

test('embed and store share 30000ms with a 15000ms call ceiling and no call at expiry', async () => {
  const start = 123;
  const config = { embedding: { query_url: 'https://example.invalid' }, store: { url: 'https://example.invalid' } };
  const request = createVectorRequest(createVectorCircuit(), config, undefined, start);
  const call = (ctx, elapsed) => runVectorUpstream(ctx, async ({ timeoutMs }) => timeoutMs,
    { now: () => start + elapsed });
  await request('embed', async ({ retryContext }) => {
    assert.equal(await call(retryContext, 0), 15000);
    assert.equal(await call(retryContext, 15000), 15000);
  });
  await request('store', async ({ retryContext }) => {
    assert.equal(await call(retryContext, 15001), 14999);
    assert.equal(await call(retryContext, 29999), 1);
  });
  const expired = createVectorRetryContext({ deadline: start + 30000 });
  await assert.rejects(call(expired, 30000), { code: 'VECTOR_REQUEST_BUDGET' });
  assert.equal(expired.upstreamCalls, 0);
});

test('retry waits through early timer wakeups and needs more than 250ms remaining', async (t) => {
  let time = 0;
  const waits = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    waits.push(ms);
    time += waits.length === 1 ? 210 : ms;
    queueMicrotask(callback);
  });
  const run = (deadline) => runVectorUpstream(createVectorRetryContext({ deadline }), async ({ timeoutMs }) => {
    if (!time) throw new VectorAdapterError('VECTOR_HTTP_503', 'fixture', { status: 503 });
    return timeoutMs;
  }, { now: () => time });
  await assert.rejects(run(250), { code: 'VECTOR_REQUEST_BUDGET' });
  assert.deepEqual(waits, []);
  assert.equal(await run(251), 1);
  assert.deepEqual(waits, [250, 40]);
});

test('Qdrant fallback budget survives a forward wall-clock jump', async (t) => {
  const retryContext = createVectorRetryContext({ deadline: performance.now() + 5000 });
  let wall = Date.now();
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(globalThis, 'fetch', async () => {
    wall += 900000;
    return Response.json({ result: retryContext.upstreamCalls === 1 ? { groups: [] } : [] });
  });
  const config = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
  const store = createVectorStore(config, { retryContext });
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  const result = await store.search({ vector: [0.1], mirrorInv });
  assert.equal(retryContext.upstreamCalls, 2);
  assert.ok(result.elapsedMs >= 0 && result.elapsedMs < 5000);
});

test('concurrent 429 blocks a pending retry and a Qdrant fallback before dispatch', async (t) => {
  const config = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  for (const grouped of [false, true]) {
    const run = createVectorCircuit();
    let calls = 0;
    const request = createVectorRequest(run, config);
    const pending = request('store', async ({ retryContext }) => {
      if (grouped) {
        t.mock.method(globalThis, 'fetch', async () => {
          calls++;
          return Response.json({ result: calls === 1 ? { groups: [] } : [] });
        });
        return createVectorStore(config, { retryContext }).search({ vector: [0.1], mirrorInv });
      }
      return runVectorUpstream(retryContext, async () => {
        calls++;
        throw new VectorAdapterError('VECTOR_HTTP_503', 'fixture', { status: 503 });
      });
    });
    assert.equal(calls, 1);
    await assert.rejects(run('store', config, async () => {
      throw new VectorAdapterError('VECTOR_HTTP_429', 'fixture', { status: 429 });
    }), { status: 429 });
    await assert.rejects(pending, { code: 'VECTOR_CIRCUIT_OPEN' });
    assert.equal(calls, 1);
  }
});

test('injected monotonic clock flows end-to-end across embed and store 30s shared budget', async (t) => {
  let mono = 1000;
  let wall = 1_700_000_000_000;
  const now = () => mono;
  const wallNow = () => wall;
  let fetchCalls = 0;
  const config = {
    embedding: { provider: 'tei', query_url: 'http://127.0.0.1:9000/embed', dimension: 2 },
    store: { provider: 'http', url: 'http://127.0.0.1:9000/search' },
  };
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  t.mock.method(globalThis, 'fetch', async (url) => {
    fetchCalls += 1;
    if (String(url).endsWith('/embed')) {
      mono += 22_000;
      return Response.json([[0.25, 0.75]]);
    }
    mono += 1_000;
    return Response.json({ results: [] });
  });

  const runStage = createVectorRequest(createVectorCircuit({ now }), config, undefined, undefined, { now });
  const embRes = await runStage('embed', ({ env, retryContext }) => embedQuery('query', config, { env, retryContext, wallNow }));
  assert.equal(embRes.elapsedMs, 22_000);
  const storeRes = await runStage('store', ({ env, retryContext }) => {
    const store = createVectorStore(config, { env, retryContext, wallNow });
    return store.search({ query: 'query', vector: embRes.vector, mirrorInv });
  });
  assert.equal(storeRes.elapsedMs, 1_000);
  assert.equal(fetchCalls, 2);

  // Exhaust full 30s budget during embed; store must fail with VECTOR_REQUEST_BUDGET without dispatching fetch.
  mono = 1000;
  fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    fetchCalls += 1;
    if (String(url).endsWith('/embed')) {
      mono += 30_000;
      return Response.json([[0.25, 0.75]]);
    }
    assert.fail('store must not dispatch after shared 30s budget is exhausted');
  });
  const exhausted = createVectorRequest(createVectorCircuit({ now }), config, undefined, undefined, { now });
  const emb2 = await exhausted('embed', ({ env, retryContext }) => embedQuery('query', config, { env, retryContext, wallNow }));
  await assert.rejects(
    exhausted('store', ({ env, retryContext }) => createVectorStore(config, { env, retryContext, wallNow }).search({ query: 'query', vector: emb2.vector, mirrorInv })),
    { code: 'VECTOR_REQUEST_BUDGET' },
  );
  assert.equal(fetchCalls, 1);

  // HTTP-date Retry-After uses injected wallNow, not live Date.now().
  mono = 1000;
  const retryDate = new Date(wall + 90_000).toUTCString();
  t.mock.method(globalThis, 'fetch', async () => new Response('limited', { status: 429, headers: { 'retry-after': retryDate } }));
  const store429 = createVectorStore(config, { wallNow, now });
  await assert.rejects(store429.search({ query: 'query', vector: [0.1], mirrorInv }), {
    status: 429,
    retryAfterMs: 90_000,
  });
});

test('RETRY-AFTER-CAP bounds numeric overflow, far-future dates, and negative values', () => {
  assert.equal(parseRetryAfter('1e306', 0), 3_600_000);
  assert.equal(parseRetryAfter('1e308', 0), 3_600_000);
  assert.equal(parseRetryAfter('1e309', 0), 3_600_000);
  assert.equal(parseRetryAfter('Infinity', 0), 0);
  assert.equal(parseRetryAfter('Fri, 31 Dec 9999 23:59:59 GMT', 0), 3_600_000);
  assert.equal(parseRetryAfter('-1', 0), 0);
  assert.equal(parseRetryAfter('-1'), 0);
  assert.equal(parseRetryAfter('   '), 0);
  assert.equal(parseRetryAfter(''), 0);
});

test('F06 budget exhaustion tags beforeDispatch and preserves retryable cause', async () => {
  const expired = createVectorRetryContext({ deadline: 0 });
  await assert.rejects(
    runVectorUpstream(expired, async () => 'ok', { now: () => 0 }),
    (err) => err.code === 'VECTOR_REQUEST_BUDGET' && err.beforeDispatch === true,
  );
  const short = createVectorRetryContext({ deadline: 100 });
  await assert.rejects(
    runVectorUpstream(short, async () => {
      throw new VectorAdapterError('VECTOR_TIMEOUT', 'upstream timeout');
    }, { now: () => 0 }),
    (err) => err.code === 'VECTOR_REQUEST_BUDGET' && err.beforeDispatch === false && err.cause?.code === 'VECTOR_TIMEOUT',
  );
});

test('A4 Qdrant second leg reports VECTOR_REQUEST_BUDGET when shared 30s budget is exhausted', async (t) => {
  for (const groups of [[], [{ id: 'g1', hits: [] }]]) {
    let mono = 0;
    let fetches = 0;
    const now = () => mono;
    const retryContext = createVectorRetryContext({ deadline: 1000, now });
    t.mock.method(globalThis, 'fetch', async () => {
      fetches += 1;
      mono = 1000;
      return Response.json({ result: { groups } });
    });
    const config = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
    const store = createVectorStore(config, { retryContext, now, timeoutMs: 1000 });
    const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
    await assert.rejects(
      store.search({ vector: [0.1], mirrorInv }),
      (err) => err.code === 'VECTOR_REQUEST_BUDGET' && err.beforeDispatch === false,
    );
    assert.equal(fetches, 1);
    t.mock.restoreAll();
  }
});

test('P2-01 adapters mark pre-dispatch budget exhaustion before fetch and do not reopen half-open circuit', async (t) => {
  const mirrorInv = { owners: ['owner'], matchedRepos: ['owner/repo'], matchedSet: new Set(['owner/repo']) };
  const adapters = [
    {
      name: 'embed',
      cfg: { embedding: { provider: 'openai', url: 'http://127.0.0.1:8080/v1/embeddings', dimension: 2, timeout_ms: 1000 } },
      run: (cfg, opts) => embedQuery('q', cfg, opts),
    },
    {
      name: 'qdrant',
      cfg: { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs', timeout_ms: 1000 } },
      run: (cfg, opts) => createVectorStore(cfg, opts).search({ vector: [0.1, 0.2], mirrorInv }),
    },
    {
      name: 'http-store',
      cfg: { store: { provider: 'http', url: 'http://127.0.0.1:6334/search', timeout_ms: 1000 } },
      run: (cfg, opts) => createVectorStore(cfg, opts).search({ vector: [0.1, 0.2], mirrorInv }),
    },
  ];
  for (const adapter of adapters) {
    let fetches = 0;
    let upstreamAtThrow = -1;
    let rc;
    const now = () => (rc && rc.upstreamCalls >= 1 ? 1 : 0);
    t.mock.method(globalThis, 'fetch', async () => {
      fetches += 1;
      return Response.json({ ok: true });
    });
    const circuit = createVectorCircuit({ now: () => 0 });
    await assert.rejects(
      circuit.runStage(adapter.name === 'embed' ? 'embed' : 'store', adapter.cfg, ({ env, halfOpen, beforeCall }) => {
        rc = createVectorRetryContext({ deadline: 1, halfOpen, beforeCall, now });
        return adapter.run(adapter.cfg, { env, retryContext: rc, now, timeoutMs: 1000 });
      }),
      (err) => {
        upstreamAtThrow = rc.upstreamCalls;
        return err.code === 'VECTOR_REQUEST_BUDGET' && err.beforeDispatch === true;
      },
    );
    assert.equal(upstreamAtThrow, 1, `${adapter.name} must hit adapter pre-dispatch check after upstreamCalls=1`);
    assert.equal(fetches, 0, `${adapter.name} must not call fetch after budget expires`);
    t.mock.restoreAll();
  }
  // Verify half-open probe slot is released and circuit does NOT reopen for 60s
  let clock = 0;
  let calls = 0;
  let probeRc;
  const stageNow = () => (probeRc && probeRc.upstreamCalls >= 1 ? 1 : 0);
  const cfg = { embedding: { provider: 'openai', url: 'http://127.0.0.1:8080/v1/embeddings', dimension: 2, timeout_ms: 1000 } };
  const circuit = createVectorCircuit({ now: () => clock });
  await assert.rejects(circuit.runStage('embed', cfg, () => {
    throw new VectorAdapterError('EMBED_HTTP_401', 'unauth', { status: 401 });
  }), { code: 'EMBED_HTTP_401' });
  clock = 60_000;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return Response.json({ data: [{ embedding: [0.1, 0.2] }] });
  });
  await assert.rejects(
    circuit.runStage('embed', cfg, ({ env, halfOpen, beforeCall }) => {
      probeRc = createVectorRetryContext({ deadline: 1, halfOpen, beforeCall, now: stageNow });
      return embedQuery('q', cfg, { env, retryContext: probeRc, now: stageNow, timeoutMs: 1000 });
    }),
    (err) => err.code === 'VECTOR_REQUEST_BUDGET' && err.beforeDispatch === true,
  );
  assert.equal(probeRc.upstreamCalls, 1);
  assert.equal(calls, 0);
  // Immediately after, another half-open probe is still allowed (circuit did not reopen for another 60s)
  const ok = await circuit.runStage('embed', cfg, ({ env, halfOpen, beforeCall }) => {
    const retryContext = createVectorRetryContext({ deadline: 5000, halfOpen, beforeCall, now: () => 0 });
    return embedQuery('q', cfg, { env, retryContext, now: () => 0, timeoutMs: 1000 });
  });
  assert.equal(calls, 1);
  assert.deepEqual(ok.vector, [0.1, 0.2]);
});

test('P2-02 late timer wakeup preserves retryable cause and counts toward circuit streak', async () => {
  const cfg = { store: { provider: 'qdrant', url: 'http://127.0.0.1:6333', collection: 'docs' } };
  const circuit = createVectorCircuit({ now: () => 0 });
  for (let i = 0; i < 2; i += 1) {
    let mono = 0;
    const now = () => mono;
    const err = await assert.rejects(
      circuit.runStage('store', cfg, ({ halfOpen, beforeCall }) => {
        const retryContext = createVectorRetryContext({ deadline: 251, halfOpen, beforeCall, now });
        return runVectorUpstream(retryContext, async () => {
          mono = 0;
          throw new VectorAdapterError('VECTOR_HTTP_503', 'busy', { status: 503 });
        }, {
          now: () => {
            // After retry wait is scheduled (calls >= 3), simulate late wakeup past deadline
            if (mono === 0 && retryContext.retries === 1) {
              mono = 252;
              return 252;
            }
            return mono;
          },
        });
      }),
      (e) => e.code === 'VECTOR_REQUEST_BUDGET' && e.beforeDispatch === false && e.cause?.status === 503,
    );
    void err;
  }
  await assert.rejects(
    circuit.runStage('store', cfg, async () => 'ok'),
    { code: 'VECTOR_CIRCUIT_OPEN' },
  );
});
