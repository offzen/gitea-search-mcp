// SPDX-License-Identifier: Apache-2.0
/**
 * lib/vector-embed.mjs — Zero-dependency read-only HTTP query embedding adapter (TEI & OpenAI).
 *
 * Uses Node.js built-in fetch + AbortSignal with redirect:'error' and bounded response bytes.
 * Reads GITEA_EMBED_API_KEY directly from process.env at request time and never echoes secrets.
 */

import { networkError, VectorAdapterError } from './vector-errors.mjs';
import { combineSignals } from './abort-signals.mjs';
import { assertSafeEndpointUrl } from './endpoint-url.mjs';
import { parseRetryAfter, runVectorUpstream, VECTOR_CALL_TIMEOUT_MS } from './vector-retry.mjs';

const MAX_EMBED_RESP_BYTES = 8 * 1024 * 1024;
async function readBoundedJson(res, maxBytes, provider) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new VectorAdapterError('EMBED_RESPONSE_TOO_LARGE', `${provider} response exceeded ${maxBytes} bytes`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new VectorAdapterError('EMBED_BAD_JSON', `${provider} endpoint returned invalid JSON`);
    }
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new VectorAdapterError('EMBED_RESPONSE_TOO_LARGE', `${provider} response exceeded ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  const text = Buffer.concat(chunks, total).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new VectorAdapterError('EMBED_BAD_JSON', `${provider} endpoint returned invalid JSON`);
  }
}

function validateVector(vec, expectedDim, provider) {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw new VectorAdapterError('EMBED_BAD_RESPONSE', `${provider} returned an empty or non-array embedding`);
  }
  if (expectedDim && vec.length !== expectedDim) {
    throw new VectorAdapterError('EMBED_DIM_MISMATCH', `expected dimension ${expectedDim}, got ${vec.length}`);
  }
  for (let i = 0; i < vec.length; i += 1) {
    if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
      throw new VectorAdapterError('EMBED_BAD_RESPONSE', `non-finite vector element at index ${i}`);
    }
  }
  return vec;
}

/**
 * Embed a single query string via configured HTTP provider (tei | openai).
 * @returns {Promise<{ vector: number[], elapsedMs: number }>}
 */
export async function embedQuery(queryText, vectorConfig, opts = {}) {
  const rawQuery = String(queryText ?? '');
  if (!rawQuery.trim()) {
    throw new VectorAdapterError('EMBED_EMPTY_QUERY', 'query cannot be empty');
  }
  const emb = vectorConfig?.embedding || {};
  const provider = emb.provider || 'tei';
  if (provider !== 'tei' && provider !== 'openai') {
    throw new VectorAdapterError('EMBED_UNSUPPORTED_PROVIDER', `unsupported embedding provider`);
  }
  const url = assertSafeEndpointUrl(emb.query_url, 'vector.embedding.query_url', 'EMBED');
  const rawTimeout = Number(opts.timeoutMs || emb.timeout_ms) || 15000;
  const timeoutMs = Math.min(Math.max(rawTimeout, 100), 600000);
  const maxChars = Number(emb.max_input_chars) || 1200;
  const prefix = typeof emb.query_prefix === 'string' ? emb.query_prefix : '';
  const input = `${prefix}${rawQuery}`.slice(0, maxChars);

  const env = opts.env || process.env;
  const apiKey = String(env.GITEA_EMBED_API_KEY || '').trim();
  if (/[\r\n\0]/.test(apiKey)) {
    throw new VectorAdapterError('EMBED_BAD_AUTH', 'GITEA_EMBED_API_KEY contains invalid control characters');
  }
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const body = provider === 'openai'
    ? JSON.stringify({ model: emb.model || 'bge-small-zh-v1.5', input: [input] })
    : JSON.stringify({ inputs: [input], truncate: true });

  const now = opts.now || opts.retryContext?.now || (() => performance.now());
  const t0 = now();
  const attempt = async (callTimeoutMs) => {
    const remainingMs = opts.retryContext ? opts.retryContext.deadline - now() : timeoutMs;
    if (remainingMs <= 0) {
      throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', {
        beforeDispatch: opts.retryContext ? opts.retryContext.upstreamCalls <= 1 : true,
      });
    }
    const boundedTimeout = Math.min(callTimeoutMs, timeoutMs, VECTOR_CALL_TIMEOUT_MS, remainingMs);
    const { signal, isTimedOut, cleanup } = combineSignals(boundedTimeout, opts.signal, (ms) => 'embedding request timed out after ' + ms + 'ms');
    let status;
    try {
      const res = await fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' });
      status = res.status;
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw new VectorAdapterError(`EMBED_HTTP_${res.status}`, `${provider} endpoint returned HTTP ${res.status}`, {
          status: res.status,
          retryAfterMs: res.status === 429 ? parseRetryAfter(res.headers.get('retry-after'), opts.wallNow?.()) : undefined,
        });
      }
      const data = await readBoundedJson(res, MAX_EMBED_RESP_BYTES, provider);
      let vec;
      if (provider === 'openai') vec = data?.data?.[0]?.embedding;
      else if (Array.isArray(data) && Array.isArray(data[0])) vec = data[0];
      else if (Array.isArray(data) && typeof data[0] === 'number') vec = data;
      else throw new VectorAdapterError('EMBED_BAD_RESPONSE', `unexpected ${provider} response shape`);
      return { vector: validateVector(vec, Number(emb.dimension) || 0, provider), elapsedMs: Math.round(now() - t0) };
    } catch (err) {
      if (isTimedOut()) throw new VectorAdapterError('EMBED_TIMEOUT', `${provider} request timed out after ${boundedTimeout}ms`);
      if (opts.signal?.aborted) throw new VectorAdapterError('EMBED_ABORTED', 'embedding request cancelled');
      if (err instanceof VectorAdapterError) throw err;
      throw networkError('EMBED', 'embedding request failed', err, status);
    } finally {
      cleanup();
    }
  };
  if (!opts.retryContext) return attempt(timeoutMs);
  return runVectorUpstream(opts.retryContext, ({ timeoutMs: callTimeoutMs }) => attempt(callTimeoutMs), { signal: opts.signal, now });
}
