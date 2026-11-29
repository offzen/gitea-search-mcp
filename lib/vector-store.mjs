// SPDX-License-Identifier: Apache-2.0
/**
 * lib/vector-store.mjs — Read-only HTTP VectorStore adapters (Qdrant & generic HTTP JSON).
 *
 * Enforces local-mirror whitelist authorization (non-symlink regular directories,
 * Python-identical fnmatchcase semantics), pre-flattening multi-line secret redaction,
 * legacy bare `repo` compatibility (fail-closed on unknown or multi-owner ambiguous names),
 * and canonical 3D doc key (`owner/repo\0ref\0path`) deduplication.
 */
import fs from 'node:fs';
import path from 'node:path';
import { getSecurityPolicy, redactSecrets } from './security.mjs';

const IS_WIN = process.platform === 'win32';
const MAX_VECTOR_RESP_BYTES = 16 * 1024 * 1024;
const MAX_SERVER_REPO_FILTER_ITEMS = 1024;
const MAX_TIMEOUT_MS = 600000;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const BACKUP_REPO_RE = /(?:^|\/|[-_])(?:backup|archive|legacy|old)(?:$|[-_])/i;
const BACKUP_PATH_RE = /(?:^|\/)(?:backup|backups|archive|archives)\//i;

function clampTimeoutMs(raw) {
  const n = Number(raw) || 15000;
  return Math.min(Math.max(n, 100), MAX_TIMEOUT_MS);
}

function assertSafeEndpointUrl(rawUrl, fieldLabel) {
  const s = String(rawUrl || '').trim();
  if (!s) {
    throw new Error(`VECTOR_NOT_CONFIGURED: ${fieldLabel} is empty`);
  }
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`VECTOR_BAD_URL: ${fieldLabel} contains whitespace or control characters`);
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
  if (!schemeMatch || !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
    throw new Error(`VECTOR_BAD_URL: ${fieldLabel} must use http:// or https://`);
  }
  const authority = s.slice(schemeMatch[0].length).split(/[/?#]/, 1)[0];
  if (!authority || authority.includes('@')) {
    throw new Error(`VECTOR_BAD_URL: ${fieldLabel} must include a hostname without embedded credentials`);
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`VECTOR_BAD_URL: ${fieldLabel} is not a valid http(s) URL`);
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    throw new Error(`VECTOR_BAD_URL: ${fieldLabel} must include a hostname without embedded credentials`);
  }
  return s;
}

function combineSignals(timeoutMs, externalSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`vector store request timed out after ${timeoutMs}ms`));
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

async function readBoundedText(res, maxBytes, providerLabel) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`VECTOR_RESPONSE_TOO_LARGE: ${providerLabel} response exceeded ${maxBytes} bytes`);
    }
    return text;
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
        throw new Error(`VECTOR_RESPONSE_TOO_LARGE: ${providerLabel} response exceeded ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Translate a glob pattern with exact Python `fnmatch.fnmatchcase` semantics:
 *   - `*` matches any chars (including `/`);
 *   - `?` matches any single char;
 *   - `[!seq]` negates character class, while `[^seq]` matches literal `^` (NOT negated!).
 */
function fnmatchCaseToRegExp(pat) {
  let i = 0;
  const n = pat.length;
  let res = '^';
  while (i < n) {
    const c = pat[i];
    i += 1;
    if (c === '*') {
      res += '[\\s\\S]*';
    } else if (c === '?') {
      res += '[\\s\\S]';
    } else if (c === '[') {
      let j = i;
      if (j < n && pat[j] === '!') j += 1;
      if (j < n && pat[j] === ']') j += 1;
      while (j < n && pat[j] !== ']') j += 1;
      if (j >= n) {
        res += '\\[';
      } else {
        let stuff = pat.slice(i, j);
        if (!stuff.includes('--')) {
          stuff = stuff.replace(/\\/g, '\\\\');
        } else {
          const chunks = [];
          let k = pat[i] === '!' ? i + 1 : i;
          while (true) {
            const dashIdx = pat.indexOf('-', k);
            if (dashIdx === -1 || dashIdx >= j) break;
            chunks.push(pat.slice(k, dashIdx));
            i = dashIdx + 1;
            k = dashIdx + 3;
          }
          const chunk = pat.slice(i, j);
          if (chunk) chunks.push(chunk);
          else if (chunks.length) chunks[chunks.length - 1] += '-';
          for (let m = chunks.length - 1; m > 0; m -= 1) {
            if (chunks[m - 1].slice(-1) > chunks[m][0]) {
              chunks[m - 1] = chunks[m - 1].slice(0, -1) + chunks[m].slice(1);
              chunks.splice(m, 1);
            }
          }
          stuff = chunks.map((s) => s.replace(/\\/g, '\\\\').replace(/-/g, '\\-')).join('-');
        }
        stuff = stuff.replace(/([&~|])/g, '\\$1');
        i = j + 1;
        if (!stuff) {
          res += '(?!)';
        } else if (stuff === '!') {
          res += '[\\s\\S]';
        } else {
          if (stuff[0] === '!') stuff = `^${stuff.slice(1)}`;
          else if (stuff[0] === '^' || stuff[0] === '[') stuff = `\\${stuff}`;
          res += `[${stuff}]`;
        }
      }
    } else if (/[.+^${}()|\\]/.test(c)) {
      res += `\\${c}`;
    } else {
      res += c;
    }
  }
  res += '$';
  return new RegExp(res, 's');
}

function normalizeRepoPattern(rawPat) {
  const s = String(rawPat || '').trim();
  return IS_WIN ? s.replace(/\\/g, '/') : s;
}

function matchSinglePattern(repoId, rawPattern) {
  const pat = normalizeRepoPattern(rawPattern).toLowerCase();
  if (!pat) return false;
  const target = pat.includes('/') ? repoId.toLowerCase() : repoId.slice(repoId.lastIndexOf('/') + 1).toLowerCase();
  if (/[*?[]/.test(pat)) {
    return fnmatchCaseToRegExp(pat).test(target);
  }
  return target.includes(pat);
}

function excludedRepoMatcher(env = process.env) {
  const raw = String(env.GITEA_EXCLUDE_REPOS || env.GITQ_EXCLUDE_REPOS || '').trim();
  if (!raw) return () => false;
  const pats = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (!pats.length) return () => false;
  return (repoId) => pats.some((p) => matchSinglePattern(repoId, p));
}

function listBareRepoNamesInOwnerDir(ownerDir, { allowSymlinks = false } = {}) {
  try {
    const lst = fs.lstatSync(ownerDir);
    if (lst.isSymbolicLink()) {
      if (!allowSymlinks) return [];
      if (!fs.statSync(ownerDir).isDirectory()) return [];
    } else if (!lst.isDirectory()) {
      return [];
    }
    if (IS_WIN && ((lst.mode === undefined ? 0 : 0) || false)) return [];
  } catch {
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(ownerDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = [];
  for (const ent of entries) {
    if (!ent.name.endsWith('.git') || ent.name === '.git') continue;
    const bare = ent.name.slice(0, -4);
    if (!SAFE_SEGMENT_RE.test(bare)) continue;
    if (ent.isSymbolicLink()) {
      if (!allowSymlinks) continue;
      try {
        if (!fs.statSync(path.join(ownerDir, ent.name)).isDirectory()) continue;
      } catch {
        continue;
      }
      names.push(bare);
      continue;
    }
    if (!ent.isDirectory()) continue;
    names.push(bare);
  }
  return names;
}

/**
 * Enumerate local bare mirror repositories under <mirrorRoot>/<owner>/*.git,
 * track cross-owner bare-name collisions across the whole mirrorRoot (fail-closed
 * against bare-name misattribution), reject symlinked owner/.git directories for
 * whitelist admission, and resolve `repoExpr` with Python `indexer.py` parity.
 */
export function matchLocalMirrorRepos(mirrorRoot, owners, repoExpr, env = process.env) {
  const ownerList = Array.isArray(owners)
    ? owners.map((o) => String(o || '').trim()).filter((o) => o && SAFE_SEGMENT_RE.test(o))
    : [];
  const isExcluded = excludedRepoMatcher(env);

  // Conservative collision map includes symlinked & unconfigured sibling owner dirs
  const diskBareOwners = new Map();
  const recordDiskOwner = (owner) => {
    if (!owner || owner === 'state' || owner.startsWith('.')) return;
    const bareNames = listBareRepoNamesInOwnerDir(path.join(mirrorRoot, owner), { allowSymlinks: true });
    for (const bare of bareNames) {
      let set = diskBareOwners.get(bare);
      if (!set) {
        set = new Set();
        diskBareOwners.set(bare, set);
      }
      set.add(owner);
    }
  };
  for (const owner of ownerList) recordDiskOwner(owner);
  try {
    const topEntries = fs.readdirSync(mirrorRoot, { withFileTypes: true });
    for (const ent of topEntries) {
      if (ent.name === 'state' || ent.name.startsWith('.')) continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      recordDiskOwner(ent.name);
    }
  } catch {
    // mirrorRoot may not exist yet
  }

  // Strict whitelist admission requires non-symlink owner and .git directories
  const allRepos = [];
  for (const owner of ownerList) {
    const bareNames = listBareRepoNamesInOwnerDir(path.join(mirrorRoot, owner), { allowSymlinks: false });
    for (const bare of bareNames) {
      const repoId = `${owner}/${bare}`;
      if (!isExcluded(repoId)) allRepos.push(repoId);
    }
  }
  allRepos.sort();

  const rawExpr = String(repoExpr || '').trim();
  let mode = 'all_owners';
  let matchedRepos = allRepos;
  const unmatched = [];
  if (rawExpr) {
    mode = 'filtered';
    const patterns = rawExpr.split(',').map((s) => s.trim()).filter(Boolean);
    const matchedSet = new Set();
    for (const pat of patterns) {
      let hit = false;
      for (const repoId of allRepos) {
        if (matchSinglePattern(repoId, pat)) {
          matchedSet.add(repoId);
          hit = true;
        }
      }
      if (!hit) unmatched.push(pat);
    }
    matchedRepos = [...matchedSet].sort();
  }

  const matchedSet = new Set(matchedRepos);
  const unambiguousBareToQualified = new Map();
  for (const repoId of matchedRepos) {
    const slash = repoId.indexOf('/');
    const bare = slash !== -1 ? repoId.slice(slash + 1) : repoId;
    const ownersWithBare = diskBareOwners.get(bare);
    if (ownersWithBare && ownersWithBare.size === 1) {
      unambiguousBareToQualified.set(bare, repoId);
    }
  }

  return {
    mode,
    owners: ownerList,
    allRepos,
    matchedRepos,
    matchedSet,
    unmatched,
    unambiguousBareToQualified,
  };
}

export function buildServerRepoFilterValues(mirrorInv, repoFilterMode = 'auto') {
  const qualified = mirrorInv?.matchedRepos || [];
  const bareMap = mirrorInv?.unambiguousBareToQualified || new Map();
  if (repoFilterMode === 'qualified') {
    return [...qualified];
  }
  if (repoFilterMode === 'bare') {
    const out = [];
    const seen = new Set();
    for (const repoId of qualified) {
      const bare = repoId.slice(repoId.indexOf('/') + 1);
      const token = bareMap.has(bare) ? bare : repoId;
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
    }
    return out;
  }
  const out = [];
  const seen = new Set();
  for (const repoId of qualified) {
    if (!seen.has(repoId)) {
      seen.add(repoId);
      out.push(repoId);
    }
    const bare = repoId.slice(repoId.indexOf('/') + 1);
    if (bareMap.get(bare) === repoId && !seen.has(bare)) {
      seen.add(bare);
      out.push(bare);
    }
  }
  return out;
}

function isValidExternalRef(ref) {
  if (!ref || ref.length > 256) return false;
  if (/[\s\0-\x1f\x7f:~^?*\[\\]/.test(ref)) return false;
  if (ref.startsWith('-') || ref.startsWith('/') || ref.endsWith('/') || ref.endsWith('.')) return false;
  if (ref.includes('..') || ref.includes('//') || ref.includes('@{')) return false;
  return true;
}

function isValidExternalPath(p) {
  if (!p || p.includes('\0') || p.startsWith('/')) return false;
  const segs = p.replace(/\\/g, '/').split('/');
  return !segs.some((seg) => !seg || seg === '.' || seg === '..');
}

function canonicalizeHitRepo(payload, mirrorInv, repoFilterMode = 'auto') {
  if (!mirrorInv || !mirrorInv.matchedSet || mirrorInv.matchedSet.size === 0) return null;
  const rawRepo = String(payload?.repo || '').trim();
  const rawOwner = String(payload?.owner || '').trim();
  if (!rawRepo || rawRepo.includes('\0')) return null;

  if (rawRepo.includes('/')) {
    const parts = rawRepo.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    if (rawOwner && rawOwner !== parts[0]) return null;
    return mirrorInv.matchedSet.has(rawRepo) ? rawRepo : null;
  }

  if (rawOwner) {
    const cand = `${rawOwner}/${rawRepo}`;
    return mirrorInv.matchedSet.has(cand) ? cand : null;
  }

  if (repoFilterMode === 'qualified') {
    return null;
  }

  const mapped = mirrorInv.unambiguousBareToQualified?.get(rawRepo);
  return mapped && mirrorInv.matchedSet.has(mapped) ? mapped : null;
}

function normalizeAndAuthorizeHit(rawHit, mirrorInv, repoFilterMode = 'auto') {
  if (!rawHit || typeof rawHit !== 'object') return null;
  const payload = rawHit.payload && typeof rawHit.payload === 'object' ? rawHit.payload : rawHit;
  const canonicalRepo = canonicalizeHitRepo(payload, mirrorInv, repoFilterMode);
  if (!canonicalRepo) return null;

  const rawPath = String(payload.path || '').replace(/^\.\/+/, '').trim();
  if (!isValidExternalPath(rawPath)) return null;

  const ref = String(payload.ref || payload.branch || 'main').trim() || 'main';
  if (!isValidExternalRef(ref)) return null;

  const score = typeof rawHit.score === 'number' && Number.isFinite(rawHit.score)
    ? rawHit.score
    : (typeof payload.score === 'number' && Number.isFinite(payload.score) ? payload.score : 0);

  // Redact on full multi-line unclipped payload BEFORE whitespace flattening & length clipping
  const sec = getSecurityPolicy();
  const rawTitle = String(payload.title || path.posix.basename(rawPath.replace(/\\/g, '/')) || 'untitled');
  const rawBody = String(payload.snippet ?? payload.text ?? '');
  const titleRed = redactSecrets(rawTitle, { enabled: sec.redactSecrets });
  const bodyRed = redactSecrets(rawBody, { enabled: sec.redactSecrets });
  const ruleSet = new Set([...titleRed.rules, ...bodyRed.rules]);

  const canonicalKey = `${canonicalRepo}\0${ref}\0${rawPath}`;
  const isBackup = Boolean(payload.is_backup)
    || BACKUP_REPO_RE.test(canonicalRepo)
    || BACKUP_PATH_RE.test(rawPath);

  return {
    doc_key: canonicalKey,
    owner: canonicalRepo.split('/', 1)[0],
    repo: canonicalRepo,
    ref,
    path: rawPath,
    title: titleRed.text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'untitled',
    kind: String(payload.kind || 'doc'),
    mtime: Number(payload.mtime) || 0,
    chunk_idx: Number(payload.chunk_idx) || 0,
    is_backup: isBackup,
    snippet: bodyRed.text.replace(/\s+/g, ' ').trim().slice(0, 320),
    redacted_count: titleRed.count + bodyRed.count,
    redacted_rules: [...ruleSet],
    score,
  };
}

function dedupeAndAuthorizeHits(rawHits, limit, mirrorInv, kinds, scoreThreshold, repoFilterMode = 'auto') {
  const allowedKinds = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
  const seenDoc = new Set();
  const out = [];
  for (const h of rawHits) {
    const item = normalizeAndAuthorizeHit(h, mirrorInv, repoFilterMode);
    if (!item) continue;
    if (typeof scoreThreshold === 'number' && Number.isFinite(scoreThreshold) && item.score < scoreThreshold) {
      continue;
    }
    if (allowedKinds && !allowedKinds.has(item.kind)) continue;
    if (seenDoc.has(item.doc_key)) continue;
    seenDoc.add(item.doc_key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

export class QdrantHttpStore {
  constructor(vectorConfig, opts = {}) {
    const store = vectorConfig?.store || {};
    this.rawUrl = String(store.url || '').trim();
    this.collection = String(store.collection || 'gitea_docs_v2').trim() || 'gitea_docs_v2';
    this.repoFilterMode = String(store.repo_filter_mode || 'auto').trim() || 'auto';
    this.timeoutMs = clampTimeoutMs(opts.timeoutMs || store.timeout_ms);
    this.env = opts.env || process.env;
  }

  _headers() {
    const headers = { 'Content-Type': 'application/json' };
    const apiKey = String(this.env.GITEA_VECTOR_API_KEY || '').trim();
    if (/[\r\n\0]/.test(apiKey)) {
      throw new Error('VECTOR_BAD_AUTH: GITEA_VECTOR_API_KEY contains invalid control characters');
    }
    if (apiKey) headers['api-key'] = apiKey;
    return headers;
  }

  _buildFilter({ mirrorInv, kinds }) {
    const must = [];
    const repoValues = buildServerRepoFilterValues(mirrorInv, this.repoFilterMode);
    if (repoValues.length > 0 && repoValues.length <= MAX_SERVER_REPO_FILTER_ITEMS) {
      must.push({ key: 'repo', match: { any: repoValues } });
    } else if (this.repoFilterMode === 'qualified' && Array.isArray(mirrorInv?.owners) && mirrorInv.owners.length > 0) {
      must.push({ key: 'owner', match: { any: mirrorInv.owners } });
    }
    if (Array.isArray(kinds) && kinds.length > 0) {
      must.push({ key: 'kind', match: { any: kinds } });
    }
    return must.length > 0 ? { must } : undefined;
  }

  async _postJson(baseUrl, urlPath, payload, externalSignal, legTimeoutMs) {
    const url = `${baseUrl}${urlPath}`;
    const effTimeout = Math.max(100, Math.min(this.timeoutMs, legTimeoutMs));
    const { signal, isTimedOut, cleanup } = combineSignals(effTimeout, externalSignal);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(payload),
        signal,
        redirect: 'error',
      });
      const text = await readBoundedText(res, MAX_VECTOR_RESP_BYTES, 'Qdrant');
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { /* checked by caller */ }
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      if (isTimedOut()) {
        throw new Error(`VECTOR_TIMEOUT: Qdrant request timed out after ${this.timeoutMs}ms`);
      }
      if (externalSignal?.aborted) {
        throw new Error('VECTOR_ABORTED: Qdrant request cancelled');
      }
      if (err instanceof Error && /^VECTOR_/.test(err.message)) throw err;
      throw new Error(`VECTOR_NETWORK_ERROR: ${err?.message || String(err)}`);
    } finally {
      cleanup();
    }
  }

  async search({ vector, limit = 20, mirrorInv, kinds = [], scoreThreshold, signal } = {}) {
    const baseUrl = assertSafeEndpointUrl(this.rawUrl, 'vector.store.url').replace(/\/+$/, '');
    if (!mirrorInv || !mirrorInv.matchedSet || mirrorInv.matchedSet.size === 0) {
      return { results: [], elapsedMs: 0, groupedServerSide: false };
    }
    const t0 = Date.now();
    const deadline = t0 + this.timeoutMs;
    const filter = this._buildFilter({ mirrorInv, kinds });
    const col = encodeURIComponent(this.collection);

    // 1. Prefer Qdrant server-side group_by="doc_key" when collection points carry doc_key.
    const groupBody = {
      vector,
      group_by: 'doc_key',
      group_size: 1,
      limit: Math.min(Math.max(limit * 2, limit), 200),
      with_payload: true,
      ...(filter ? { filter } : {}),
      ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
    };
    const groupRes = await this._postJson(baseUrl, `/collections/${col}/points/search/groups`, groupBody, signal, deadline - Date.now());
    const groupsArr = groupRes.ok && Array.isArray(groupRes.data?.result?.groups) ? groupRes.data.result.groups : null;
    if (groupsArr && groupsArr.length > 0) {
      const topHits = [];
      for (const g of groupsArr) {
        if (Array.isArray(g.hits) && g.hits.length > 0) topHits.push(g.hits[0]);
      }
      return {
        results: dedupeAndAuthorizeHits(topHits, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode),
        elapsedMs: Date.now() - t0,
        groupedServerSide: true,
      };
    }

    if (!groupRes.ok && ![400, 404, 422].includes(groupRes.status)) {
      throw new Error(`VECTOR_HTTP_${groupRes.status}: Qdrant returned HTTP ${groupRes.status}`);
    }

    // 2. Fallback to standard /points/search (handles 400/404/422 AND legacy collections without doc_key where groups=[])
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      if (groupsArr) return { results: [], elapsedMs: Date.now() - t0, groupedServerSide: true };
      throw new Error(`VECTOR_TIMEOUT: Qdrant request timed out after ${this.timeoutMs}ms`);
    }
    const rawLimit = Math.min(Math.max(limit * 4, 24), 600);
    const searchBody = {
      vector,
      limit: rawLimit,
      with_payload: true,
      ...(filter ? { filter } : {}),
      ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
    };
    let searchRes;
    try {
      searchRes = await this._postJson(baseUrl, `/collections/${col}/points/search`, searchBody, signal, remainingMs);
    } catch (err) {
      if (groupsArr && !signal?.aborted) {
        return { results: [], elapsedMs: Date.now() - t0, groupedServerSide: true };
      }
      throw err;
    }
    if (!searchRes.ok) {
      if (groupsArr) {
        return { results: [], elapsedMs: Date.now() - t0, groupedServerSide: true };
      }
      throw new Error(`VECTOR_HTTP_${searchRes.status}: Qdrant returned HTTP ${searchRes.status}`);
    }
    if (!Array.isArray(searchRes.data?.result)) {
      throw new Error('VECTOR_BAD_RESPONSE: unexpected Qdrant search response');
    }
    return {
      results: dedupeAndAuthorizeHits(searchRes.data.result, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode),
      elapsedMs: Date.now() - t0,
      groupedServerSide: false,
    };
  }
}

export class GenericHttpVectorStore {
  constructor(vectorConfig, opts = {}) {
    const store = vectorConfig?.store || {};
    this.rawUrl = String(store.url || '').trim();
    this.collection = String(store.collection || 'gitea_docs_v2').trim() || 'gitea_docs_v2';
    this.repoFilterMode = String(store.repo_filter_mode || 'auto').trim() || 'auto';
    this.timeoutMs = clampTimeoutMs(opts.timeoutMs || store.timeout_ms);
    this.env = opts.env || process.env;
  }

  _headers() {
    const headers = { 'Content-Type': 'application/json' };
    const apiKey = String(this.env.GITEA_VECTOR_API_KEY || '').trim();
    if (/[\r\n\0]/.test(apiKey)) {
      throw new Error('VECTOR_BAD_AUTH: GITEA_VECTOR_API_KEY contains invalid control characters');
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async search({ query = '', vector, limit = 20, mirrorInv, kinds = [], scoreThreshold, signal } = {}) {
    const endpointUrl = assertSafeEndpointUrl(this.rawUrl, 'vector.store.url');
    if (!mirrorInv || !mirrorInv.matchedSet || mirrorInv.matchedSet.size === 0) {
      return { results: [], elapsedMs: 0, groupedServerSide: false };
    }
    const t0 = Date.now();
    const repoValues = buildServerRepoFilterValues(mirrorInv, this.repoFilterMode);
    const body = {
      query: String(query || ''),
      vector,
      collection: this.collection,
      limit: Math.min(Math.max(limit * 3, 20), 600),
      owners: mirrorInv.owners || [],
      repos: repoValues.length <= MAX_SERVER_REPO_FILTER_ITEMS ? repoValues : [],
      kinds,
      ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
    };

    const { signal: combinedSignal, isTimedOut, cleanup } = combineSignals(this.timeoutMs, signal);
    try {
      const res = await fetch(endpointUrl, {
        method: 'POST',
        headers: this._headers(),
        body: JSON.stringify(body),
        signal: combinedSignal,
        redirect: 'error',
      });
      if (!res.ok) {
        throw new Error(`VECTOR_HTTP_${res.status}: HTTP vector store returned HTTP ${res.status}`);
      }
      const text = await readBoundedText(res, MAX_VECTOR_RESP_BYTES, 'HTTP vector store');
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error('VECTOR_BAD_JSON: HTTP vector store returned invalid JSON');
      }
      const rawHits = Array.isArray(data?.results)
        ? data.results
        : (Array.isArray(data?.hits) ? data.hits : (Array.isArray(data) ? data : null));
      if (!rawHits) {
        throw new Error('VECTOR_BAD_RESPONSE: expected { results: [...] } from HTTP vector store');
      }
      return {
        results: dedupeAndAuthorizeHits(rawHits, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode),
        elapsedMs: Date.now() - t0,
        groupedServerSide: false,
      };
    } catch (err) {
      if (isTimedOut()) {
        throw new Error(`VECTOR_TIMEOUT: HTTP vector store timed out after ${this.timeoutMs}ms`);
      }
      if (signal?.aborted) {
        throw new Error('VECTOR_ABORTED: HTTP vector store request cancelled');
      }
      if (err instanceof Error && /^VECTOR_/.test(err.message)) throw err;
      throw new Error(`VECTOR_NETWORK_ERROR: ${err?.message || String(err)}`);
    } finally {
      cleanup();
    }
  }
}

export function createVectorStore(vectorConfig, opts = {}) {
  const provider = vectorConfig?.store?.provider || 'qdrant';
  if (provider === 'qdrant') {
    return new QdrantHttpStore(vectorConfig, opts);
  }
  if (provider === 'http') {
    return new GenericHttpVectorStore(vectorConfig, opts);
  }
  throw new Error(`VECTOR_UNSUPPORTED_STORE: unsupported vector store provider "${provider}"`);
}
