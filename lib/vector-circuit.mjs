// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { VectorAdapterError } from './vector-errors.mjs';

const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_ENTRIES = 256;

function tripThreshold(error, stage, provider) {
  if (error?.code === 'EMBED_EMPTY_QUERY' || error?.code === 'VECTOR_BAD_ARGS') return 0;
  if (error?.status === 401) return 1;
  if (error?.status === 403) return stage === 'store' && provider === 'http' ? 3 : 1;
  return error?.networkCode === 'ECONNREFUSED' ? 2 : 0;
}

export function createVectorCircuit({ cooldownMs = DEFAULT_COOLDOWN_MS, maxEntries = DEFAULT_MAX_ENTRIES, now = () => performance.now() } = {}) {
  const circuits = new Map();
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
    const snapshotEnv = { ...env, [envVar]: apiKey };
    const started = now();
    let state = circuits.get(key);
    if (!state) {
      evictIfNeeded(started);
      // When all slots are in flight, run this new key without retaining state.
      if (circuits.size >= limit) return operation({ apiKey, env: snapshotEnv });
      state = { epoch: 0, openUntil: null, halfOpenInFlight: false, failures: 0, failureType: null, activeCount: 0 };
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
    if (halfOpen) state.halfOpenInFlight = true;
    state.activeCount += 1;
    try {
      const result = await operation({ apiKey, env: snapshotEnv });
      if (state.epoch === epoch && !signal?.aborted) {
        state.failures = 0;
        state.failureType = null;
        state.openUntil = null;
        if (halfOpen) state.epoch += 1;
      }
      return result;
    } catch (error) {
      if (state.epoch === epoch && !signal?.aborted && error?.name !== 'AbortError') {
        const threshold = tripThreshold(error, stage, provider);
        const failureType = threshold ? (error.status || error.networkCode) : null;
        state.failures = threshold ? (state.failureType === failureType ? state.failures + 1 : 1) : 0;
        state.failureType = failureType;
        if (threshold && (halfOpen || state.failures >= threshold)) {
          state.openUntil = now() + cooldownMs;
          state.epoch += 1;
        }
      }
      throw error;
    } finally {
      // Only this call can hold the half-open slot, even if it advanced the epoch.
      if (halfOpen) state.halfOpenInFlight = false;
      state.activeCount -= 1;
      if (
        circuits.get(key) === state
        && state.activeCount === 0
        && state.openUntil === null
        && state.failures === 0
        && !state.halfOpenInFlight
      ) {
        circuits.delete(key);
      }
    }
  };
}
