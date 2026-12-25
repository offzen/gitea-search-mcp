// SPDX-License-Identifier: Apache-2.0
import { VectorAdapterError } from './vector-errors.mjs';

export const VECTOR_REQUEST_BUDGET_MS = 30_000;
export const VECTOR_CALL_TIMEOUT_MS = 15_000;
export const VECTOR_RETRY_BACKOFF_MS = 250;
export const MAX_RETRY_AFTER_MS = 3_600_000;
const NUMERIC_RETRY_AFTER_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const UPSTREAM_TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

export function parseRetryAfter(value, now = Date.now()) {
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (!trimmed) return 0;
  if (NUMERIC_RETRY_AFTER_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    if (seconds < 0 || Number.isNaN(seconds)) return 0;
    const ms = seconds * 1000;
    return Number.isFinite(ms) ? Math.min(Math.ceil(ms), MAX_RETRY_AFTER_MS) : MAX_RETRY_AFTER_MS;
  }
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date)) return 0;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - now));
}

function retryable(error) {
  if (error?.status === 408 || (error?.status >= 500 && error?.status <= 599)) return true;
  if (error?.code === 'EMBED_TIMEOUT' || error?.code === 'VECTOR_TIMEOUT') return true;
  if (UPSTREAM_TIMEOUT_CODES.has(error?.networkCode)) return true;
  return error?.networkCode === 'ECONNRESET' || error?.networkCode === 'UND_ERR_SOCKET';
}

function waitForRetry(ms, signal) {
  if (signal?.aborted) return Promise.reject(new VectorAdapterError('VECTOR_ABORTED', 'vector request cancelled'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', aborted);
    }
    function done() {
      cleanup();
      resolve();
    }
    function aborted() {
      cleanup();
      reject(new VectorAdapterError('VECTOR_ABORTED', 'vector request cancelled'));
    }
    signal?.addEventListener('abort', aborted, { once: true });
  });
}

export function createVectorRequest(runStage, config, signal, start, { now = () => performance.now() } = {}) {
  const startedAt = typeof start === 'number' ? start : now();
  const deadline = startedAt + VECTOR_REQUEST_BUDGET_MS;
  return (stage, operation) => runStage(stage, config, ({ env, halfOpen, beforeCall }) => operation({
    env,
    retryContext: createVectorRetryContext({ deadline, halfOpen, beforeCall, now }),
  }), { signal });
}

export function createVectorRetryContext({ deadline, halfOpen = false, beforeCall, now = () => performance.now() } = {}) {
  return { deadline, beforeCall, now, maxUpstreamCalls: halfOpen ? 1 : 2, upstreamCalls: 0, retries: 0 };
}

export async function runVectorUpstream(context, operation, {
  signal,
  allowRetry = true,
  now = context.now || (() => performance.now()),
} = {}) {
  let lastRetryableError;
  while (true) {
    signal?.throwIfAborted();
    const remaining = context.deadline - now();
    if (remaining <= 0 || context.upstreamCalls >= context.maxUpstreamCalls) {
      throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', {
        beforeDispatch: context.upstreamCalls === 0,
        ...(lastRetryableError ? { cause: lastRetryableError } : {}),
      });
    }
    context.beforeCall?.();
    context.upstreamCalls += 1;
    try {
      return await operation({ timeoutMs: Math.min(VECTOR_CALL_TIMEOUT_MS, remaining) });
    } catch (error) {
      if (error?.code === 'VECTOR_REQUEST_BUDGET' && lastRetryableError && !error.cause) {
        throw new VectorAdapterError(error.code, error.message, {
          beforeDispatch: false,
          cause: lastRetryableError,
        });
      }
      if (!allowRetry || context.retries >= 1 || !retryable(error) || context.upstreamCalls >= context.maxUpstreamCalls) throw error;
      lastRetryableError = error;
      const retryAt = now() + VECTOR_RETRY_BACKOFF_MS;
      if (retryAt >= context.deadline) {
        throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted before retry', {
          cause: error,
          beforeDispatch: false,
        });
      }
      context.retries += 1;
      // Timers can wake early. Recheck the monotonic deadline before dispatch.
      let delay = retryAt - now();
      while (delay > 0) {
        await waitForRetry(Math.ceil(delay), signal);
        delay = retryAt - now();
      }
    }
  }
}
