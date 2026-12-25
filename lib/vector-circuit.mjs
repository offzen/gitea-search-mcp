// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { VectorAdapterError } from './vector-errors.mjs';
import { MAX_RETRY_AFTER_MS } from './vector-retry.mjs';

const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 256;
const UPSTREAM_TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function tripThreshold(error, stage, provider) {
  if (error?.code === 'EMBED_EMPTY_QUERY' || error?.code === 'VECTOR_BAD_ARGS') return 0;
  if (error?.status === 429) return 1;
  if (error?.status === 401) return 1;
  if (error?.status === 403) return stage === 'store' && provider === 'http' ? 3 : 1;
  if (error?.status === 408 || (error?.status >= 500 && error?.status <= 599)) return 2;
  if (error?.code === 'EMBED_TIMEOUT' || error?.code === 'VECTOR_TIMEOUT') return 2;
  if (UPSTREAM_TIMEOUT_CODES.has(error?.networkCode)) return 2;
  return ['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(error?.networkCode) ? 2 : 0;
}

function failureCategory(error) {
  if (error?.status === 429 || error?.status === 401 || error?.status === 403 || error?.status === 408) return `HTTP_${error.status}`;
  if (error?.status >= 500 && error?.status <= 599) return `HTTP_${error.status}`;
  if (error?.code === 'EMBED_TIMEOUT' || error?.code === 'VECTOR_TIMEOUT') return 'TIMEOUT';
  if (UPSTREAM_TIMEOUT_CODES.has(error?.networkCode)) return 'TIMEOUT';
  return error?.networkCode || null;
}

export function createVectorCircuit({ cooldownMs = DEFAULT_COOLDOWN_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => performance.now() } = {}) {
  const circuits = new Map();
  const probesInFlight = new Set();
  const effectiveCooldownMs = Number.isFinite(cooldownMs)
    ? Math.max(DEFAULT_COOLDOWN_MS, cooldownMs)
    : DEFAULT_COOLDOWN_MS;
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_ENTRIES;

  function evictIfNeeded(currentTime) {
    if (circuits.size < limit) return;
    let fallbackKey = null;
    for (const [k, s] of circuits) {
      if (s.activeCount > 0) continue;
      if (s.openUntil === null || currentTime >= s.openUntil) {
        circuits.delete(k);
        return;
      }
      if (fallbackKey === null) fallbackKey = k;
    }
    if (fallbackKey !== null) circuits.delete(fallbackKey);
  }

  return async function run(stage, config, operation, { signal, env = process.env } = {}) {
    signal?.throwIfAborted();
    const isEmbed = stage === 'embed';
    const endpoint = isEmbed ? config.embedding?.query_url : config.store?.url;
    const provider = isEmbed ? config.embedding?.provider : config.store?.provider;
    const collection = config.store?.provider === 'qdrant' ? config.store.collection || '' : '';
    const envVar = isEmbed ? 'GITEA_EMBED_API_KEY' : 'GITEA_VECTOR_API_KEY';
    const apiKey = String(env?.[envVar] || '').trim();
    const credHash = apiKey ? createHash('sha256').update(apiKey).digest('hex') : 'none';
    const key = JSON.stringify([stage, endpoint, collection, credHash]);
    const probeKey = JSON.stringify([stage, endpoint]);
    const snapshotEnv = { ...env, [envVar]: apiKey };
    const started = now();
    let state = circuits.get(key);
    const checkProbe = () => {
      if (!probesInFlight.has(probeKey)) return;
      const code = isEmbed ? 'EMBED_CIRCUIT_OPEN' : 'VECTOR_CIRCUIT_OPEN';
      throw new VectorAdapterError(code, `${stage} circuit open; recovery probe in progress`);
    };
    checkProbe();
    if (!state) {
      evictIfNeeded(started);
      // When all slots are in flight, run this new key without retaining state,
      // but recheck live circuit and probe state before every subsequent dispatch.
      if (circuits.size >= limit) {
        const checkUnretained = () => {
          checkProbe();
          const live = circuits.get(key);
          if (live && (live.halfOpenInFlight || live.openUntil !== null)) {
            const code = isEmbed ? 'EMBED_CIRCUIT_OPEN' : 'VECTOR_CIRCUIT_OPEN';
            throw new VectorAdapterError(code, `${stage} circuit changed during request`);
          }
        };
        return operation({ apiKey, env: snapshotEnv, halfOpen: false, beforeCall: checkUnretained });
      }
      state = { epoch: 0, openUntil: null, halfOpenInFlight: false, failureType: null, streak: 0, activeCount: 0 };
      circuits.set(key, state);
    } else {
      circuits.delete(key);
      circuits.set(key, state);
    }
    const halfOpen = state.openUntil !== null;
    if (state.halfOpenInFlight || (halfOpen && started < state.openUntil)) {
      const code = isEmbed ? 'EMBED_CIRCUIT_OPEN' : 'VECTOR_CIRCUIT_OPEN';
      const retrySeconds = Math.max(1, Math.ceil((state.openUntil - started) / 1000));
      const detail = state.halfOpenInFlight ? ' (recovery probe in progress)' : '';
      throw new VectorAdapterError(code, `${stage} circuit open; retry in ${retrySeconds}s${detail}`);
    }

    const epoch = state.epoch;
    if (halfOpen) {
      state.halfOpenInFlight = true;
      probesInFlight.add(probeKey);
    }
    // A concurrent request can trip the circuit during backoff or between store legs.
    const beforeCall = () => {
      if (!halfOpen) checkProbe();
      if (state.epoch !== epoch) {
        const code = isEmbed ? 'EMBED_CIRCUIT_OPEN' : 'VECTOR_CIRCUIT_OPEN';
        throw new VectorAdapterError(code, `${stage} circuit changed during request`);
      }
    };
    state.activeCount += 1;
    try {
      const result = await operation({ apiKey, env: snapshotEnv, halfOpen, beforeCall });
      if (state.epoch === epoch && !signal?.aborted) {
        state.failureType = null;
        state.streak = 0;
        state.openUntil = null;
        if (halfOpen) state.epoch += 1;
      }
      return result;
    } catch (error) {
      if (!signal?.aborted && error?.name !== 'AbortError' && error?.status === 429) {
        const rawRetryAfter = Number(error.retryAfterMs);
        const retryAfterMs = Number.isFinite(rawRetryAfter) && rawRetryAfter > 0
          ? Math.min(rawRetryAfter, MAX_RETRY_AFTER_MS)
          : (rawRetryAfter === Infinity ? MAX_RETRY_AFTER_MS : 0);
        const openUntil = now() + Math.max(effectiveCooldownMs, retryAfterMs);
        state.openUntil = Math.max(state.openUntil || 0, openUntil);
        state.failureType = null;
        state.streak = 0;
        state.epoch += 1;
      } else if (state.epoch === epoch && !signal?.aborted && error?.name !== 'AbortError') {
        const budgetBeforeDispatch = error?.code === 'VECTOR_REQUEST_BUDGET' && error?.beforeDispatch === true;
        const countedError = error?.code === 'VECTOR_REQUEST_BUDGET' && error?.cause ? error.cause : error;
        const threshold = tripThreshold(countedError, stage, provider);
        if (threshold) {
          const type = failureCategory(countedError);
          state.streak = state.failureType === type ? state.streak + 1 : 1;
          state.failureType = type;
        }
        if ((halfOpen && !budgetBeforeDispatch) || (threshold && state.streak >= threshold)) {
          state.openUntil = now() + effectiveCooldownMs;
          state.epoch += 1;
        }
      }
      throw error;
    } finally {
      // Only this call can hold the half-open slot, even if it advanced the epoch.
      if (halfOpen) {
        state.halfOpenInFlight = false;
        probesInFlight.delete(probeKey);
      }
      state.activeCount -= 1;
      if (
        circuits.get(key) === state
        && state.activeCount === 0
        && state.openUntil === null
        && state.streak === 0
        && !state.halfOpenInFlight
      ) {
        circuits.delete(key);
      }
    }
  };
}
