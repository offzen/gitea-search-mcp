// SPDX-License-Identifier: Apache-2.0
/**
 * lib/vector-embed.mjs — Zero-dependency read-only HTTP query embedding adapter (TEI & OpenAI).
 *
 * Uses Node.js built-in fetch + AbortSignal with redirect:'error' and bounded response bytes.
 * Reads GITEA_EMBED_API_KEY directly from process.env at request time and never echoes secrets.
 */

import { networkError, VectorAdapterError } from './vector-errors.mjs';

const MAX_EMBED_RESP_BYTES = 8 * 1024 * 1024;
const SECRET_QUERY_KEY_RE = /(?:^|[_.-])(?:token|key|apikey|secret|pass(?:word|wd)?|pwd|auth(?:orization)?|bearer|cred(?:ential)?s?|sig(?:nature)?)s?(?:$|[_.-])/i;
const SECRET_QUERY_VAL_RE = /(?:^(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|^(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|^glpat-[A-Za-z0-9_-]{8,}|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^AIza[0-9A-Za-z_-]{20,}|^Bearer\s+)/i;

function assertSafeEndpointUrl(rawUrl, fieldLabel) {
  const s = String(rawUrl || '').trim();
  if (!s) {
    throw new VectorAdapterError('EMBED_NOT_CONFIGURED', `${fieldLabel} is empty`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} contains whitespace or control characters`);
  }
  if (s.includes('#')) {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} must not contain URL fragments (#)`);
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
  if (!schemeMatch || !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} must use http:// or https://`);
  }
  const authority = s.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} must include a hostname without embedded credentials`);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} is not a valid http(s) URL`);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} must include a hostname without embedded credentials`);
  }
  for (const [qk, qv] of parsed.searchParams.entries()) {
    const normKey = String(qk || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    if (SECRET_QUERY_KEY_RE.test(normKey) || SECRET_QUERY_VAL_RE.test(qv)) {
      throw new VectorAdapterError('EMBED_BAD_URL', `${fieldLabel} must not contain embedded credentials in query parameters`);
    }
  }
  return s;
}

function combineSignals(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`embedding request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason || new Error('request aborted'));
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };
  return { signal: controller.signal, isTimedOut: () => timedOut, cleanup };
}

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
  const url = assertSafeEndpointUrl(emb.query_url, 'vector.embedding.query_url');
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

  const t0 = Date.now();
  const { signal, isTimedOut, cleanup } = combineSignals(timeoutMs, opts.signal);
  let status;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal,
      redirect: 'error',
    });
    status = res.status;
    if (!res.ok) {
      await res.body?.cancel?.().catch(() => {});
      throw new VectorAdapterError(`EMBED_HTTP_${res.status}`, `${provider} endpoint returned HTTP ${res.status}`, { status: res.status });
    }
    const data = await readBoundedJson(res, MAX_EMBED_RESP_BYTES, provider);
    let vec;
    if (provider === 'openai') {
      vec = data?.data?.[0]?.embedding;
    } else if (Array.isArray(data) && Array.isArray(data[0])) {
      vec = data[0];
    } else if (Array.isArray(data) && typeof data[0] === 'number') {
      vec = data;
    } else {
      throw new VectorAdapterError('EMBED_BAD_RESPONSE', `unexpected ${provider} response shape`);
    }
    const validated = validateVector(vec, Number(emb.dimension) || 0, provider);
    return { vector: validated, elapsedMs: Date.now() - t0 };
  } catch (err) {
    if (isTimedOut()) {
      throw new VectorAdapterError('EMBED_TIMEOUT', `${provider} request timed out after ${timeoutMs}ms`);
    }
    if (opts.signal?.aborted) {
      throw new VectorAdapterError('EMBED_ABORTED', 'embedding request cancelled');
    }
    if (err instanceof VectorAdapterError) throw err;
    throw networkError('EMBED', 'embedding request failed', err, status);
  } finally {
    cleanup();
  }
}
