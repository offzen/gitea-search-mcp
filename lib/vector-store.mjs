// SPDX-License-Identifier: Apache-2.0
/**
 * lib/vector-store.mjs — Read-only HTTP VectorStore adapters (Qdrant & generic HTTP JSON).
 *
 * Enforces local-mirror whitelist authorization (non-symlink regular directories,
 * Python-identical fnmatchcase semantics), pre-flattening multi-line secret redaction,
 * legacy bare `repo` compatibility (fail-closed on unknown or multi-owner ambiguous names),
 * and canonical 3D doc key (`owner/repo\0ref\0path`) deduplication.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getSecurityPolicy, isSensitivePath, redactSecrets } from './security.mjs';

import { networkError, VectorAdapterError } from './vector-errors.mjs';
import { combineSignals } from './abort-signals.mjs';
import { assertSafeEndpointUrl } from './endpoint-url.mjs';
import { parseRetryAfter, runVectorUpstream, VECTOR_CALL_TIMEOUT_MS } from './vector-retry.mjs';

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

async function readBoundedText(res, maxBytes, providerLabel) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new VectorAdapterError('VECTOR_RESPONSE_TOO_LARGE', `${providerLabel} response exceeded ${maxBytes} bytes`);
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
        throw new VectorAdapterError('VECTOR_RESPONSE_TOO_LARGE', `${providerLabel} response exceeded ${maxBytes} bytes`);
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

/**
 * Compile a glob pattern into a linear-time O(|S|*|P|) matcher with exact Python
 * `fnmatch.fnmatchcase` semantics (zero RegExp backtracking and zero SyntaxError on
 * out-of-order character ranges like `[z-a]`):
 *   - `*` matches any chars (including `/`), with consecutive `*` collapsed;
 *   - `?` matches any single char;
 *   - `[!seq]` negates character class, while `[^seq]` matches literal `^` (NOT negated!).
 */
function parseFnmatchClass(pat, startIdx, endIdx) {
  const chars = Array.from(pat.slice(startIdx, endIdx));
  if (chars.length === 0) return { kind: 'never' };
  if (chars.length === 1 && chars[0] === '!') return { kind: 'any' };
  let k = 0;
  let negated = false;
  if (chars[0] === '!') {
    negated = true;
    k = 1;
  }
  const singles = new Set();
  const ranges = [];
  while (k < chars.length) {
    if (k + 2 < chars.length && chars[k + 1] === '-') {
      const lo = chars[k].codePointAt(0);
      const hi = chars[k + 2].codePointAt(0);
      if (lo <= hi) ranges.push([lo, hi]);
      k += 3;
    } else {
      singles.add(chars[k].codePointAt(0));
      k += 1;
    }
  }
  return { kind: 'class', negated, singles, ranges };
}

function matchFnmatchToken(tok, ch) {
  if (tok.kind === 'any') return true;
  if (tok.kind === 'lit') return ch === tok.ch;
  if (tok.kind === 'never') return false;
  if (tok.kind === 'class') {
    const cp = ch.codePointAt(0);
    let hit = tok.singles.has(cp);
    if (!hit) {
      for (let i = 0; i < tok.ranges.length; i += 1) {
        const [lo, hi] = tok.ranges[i];
        if (cp >= lo && cp <= hi) { hit = true; break; }
      }
    }
    return tok.negated ? !hit : hit;
  }
  return false;
}

function compileFnmatchPattern(pat) {
  const tokens = [];
  let i = 0;
  const n = pat.length;
  while (i < n) {
    const c = pat[i];
    if (c === '*') {
      i += 1;
      if (tokens.length === 0 || tokens[tokens.length - 1].kind !== 'star') {
        tokens.push({ kind: 'star' });
      }
    } else if (c === '?') {
      i += 1;
      tokens.push({ kind: 'any' });
    } else if (c === '[') {
      let j = i + 1;
      if (j < n && pat[j] === '!') j += 1;
      if (j < n && pat[j] === ']') j += 1;
      while (j < n && pat[j] !== ']') j += 1;
      if (j >= n) {
        i += 1;
        tokens.push({ kind: 'lit', ch: '[' });
      } else {
        tokens.push(parseFnmatchClass(pat, i + 1, j));
        i = j + 1;
      }
    } else {
      const cp = pat.codePointAt(i);
      const ch = String.fromCodePoint(cp);
      i += ch.length;
      tokens.push({ kind: 'lit', ch });
    }
  }
  return function matchTarget(target) {
    const sChars = Array.from(target);
    let si = 0;
    let ti = 0;
    let starTi = -1;
    let matchSi = 0;
    while (si < sChars.length) {
      const tok = ti < tokens.length ? tokens[ti] : null;
      if (tok && tok.kind === 'star') {
        starTi = ti;
        matchSi = si;
        ti += 1;
      } else if (tok && matchFnmatchToken(tok, sChars[si])) {
        si += 1;
        ti += 1;
      } else if (starTi !== -1) {
        ti = starTi + 1;
        matchSi += 1;
        si = matchSi;
      } else {
        return false;
      }
    }
    while (ti < tokens.length && tokens[ti].kind === 'star') ti += 1;
    return ti === tokens.length;
  };
}

function normalizeRepoPattern(rawPat) {
  const s = String(rawPat || '').trim();
  return IS_WIN ? s.replace(/\\/g, '/') : s;
}

function compileSingleRepoMatcher(rawPattern) {
  const pat = normalizeRepoPattern(rawPattern).toLowerCase();
  if (!pat) return () => false;
  const hasSlash = pat.includes('/');
  if (pat.startsWith('=')) {
    return (id) => (hasSlash ? id : id.slice(id.lastIndexOf('/') + 1)).toLowerCase() === pat.slice(1);
  }
  if (/[*?[]/.test(pat)) {
    const fnm = compileFnmatchPattern(pat);
    return (repoId) => {
      const target = hasSlash ? repoId.toLowerCase() : repoId.slice(repoId.lastIndexOf('/') + 1).toLowerCase();
      return fnm(target);
    };
  }
  return (repoId) => {
    const target = hasSlash ? repoId.toLowerCase() : repoId.slice(repoId.lastIndexOf('/') + 1).toLowerCase();
    return target.includes(pat);
  };
}

function excludedRepoMatcher(env = process.env) {
  const raw = String(env.GITEA_EXCLUDE_REPOS || '').trim();
  if (!raw) return () => false;
  const matchers = raw.split(',').map((s) => s.trim()).filter(Boolean).map(compileSingleRepoMatcher);
  if (!matchers.length) return () => false;
  return (repoId) => matchers.some((m) => m(repoId));
}

function listBareRepoNamesInOwnerDir(ownerDir, { allowSymlinks = false, onError = null } = {}) {
  try {
    const lst = fs.lstatSync(ownerDir);
    if (lst.isSymbolicLink()) {
      if (!allowSymlinks) return [];
      if (!fs.statSync(ownerDir).isDirectory()) return [];
    } else if (!lst.isDirectory()) {
      return [];
    }
    if (IS_WIN && ((lst.mode === undefined ? 0 : 0) || false)) return [];
  } catch (err) {
    if (err && err.code !== 'ENOENT' && typeof onError === 'function') onError(err);
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(ownerDir, { withFileTypes: true });
  } catch (err) {
    if (typeof onError === 'function') onError(err);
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
      } catch (err) {
        if (err && err.code !== 'ENOENT' && typeof onError === 'function') onError(err);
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
    ? owners.map((o) => String(o || '').trim()).filter((o) => o && o !== 'state' && o !== '.' && o !== '..' && SAFE_SEGMENT_RE.test(o))
    : [];
  const isExcluded = excludedRepoMatcher(env);

  // Conservative collision map includes symlinked, dot-prefixed, & unconfigured sibling owner dirs.
  // If mirrorRoot or any sibling owner dir cannot be inspected (e.g. EACCES), disable bare-name mapping fail-closed.
  const diskBareOwners = new Map();
  let collisionScanIncomplete = false;
  const markScanIncomplete = () => { collisionScanIncomplete = true; };
  const recordDiskOwner = (owner) => {
    if (!owner || owner === 'state' || owner === '.' || owner === '..') return;
    const bareNames = listBareRepoNamesInOwnerDir(path.join(mirrorRoot, owner), { allowSymlinks: true, onError: markScanIncomplete });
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
      if (ent.name === 'state' || ent.name === '.' || ent.name === '..') continue;
      if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
      recordDiskOwner(ent.name);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') collisionScanIncomplete = true;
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
      const matcher = compileSingleRepoMatcher(pat);
      let hit = false;
      for (const repoId of allRepos) {
        if (matcher(repoId)) {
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
  if (!collisionScanIncomplete) {
    for (const repoId of matchedRepos) {
      const slash = repoId.indexOf('/');
      const bare = slash !== -1 ? repoId.slice(slash + 1) : repoId;
      const ownersWithBare = diskBareOwners.get(bare);
      if (ownersWithBare && ownersWithBare.size === 1) {
        unambiguousBareToQualified.set(bare, repoId);
      }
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
  if (!p || /[\0\r\n]/.test(p) || p.startsWith('/')) return false;
  const segs = p.replace(/\\/g, '/').split('/');
  return !segs.some((seg) => !seg || seg === '.' || seg === '..');
}

function scoreOfHit(rawHit) {
  if (typeof rawHit?.score === 'number' && Number.isFinite(rawHit.score)) return rawHit.score;
  const ps = rawHit?.payload?.score;
  return typeof ps === 'number' && Number.isFinite(ps) ? ps : 0;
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

  const rawPath = String(payload.path ?? '').replace(/^\.\/+/, '');
  if (!isValidExternalPath(rawPath)) return null;

  const ref = String(payload.ref || payload.branch || 'main').trim() || 'main';
  if (!isValidExternalRef(ref)) return null;

  const score = scoreOfHit(rawHit);

  // Redact on full multi-line unclipped payload (including external ref) BEFORE whitespace flattening & length clipping
  const sec = getSecurityPolicy();
  const refRed = redactSecrets(ref, { enabled: sec.redactSecrets });
  const rawTitle = String(payload.title || path.posix.basename(rawPath.replace(/\\/g, '/')) || 'untitled');
  const rawBody = String(payload.snippet ?? payload.text ?? '');
  const titleRed = redactSecrets(rawTitle, { enabled: sec.redactSecrets });
  const bodyRed = redactSecrets(rawBody, { enabled: sec.redactSecrets });
  const ruleSet = new Set([...refRed.rules, ...titleRed.rules, ...bodyRed.rules]);

  const safeRef = refRed.text || 'main';
  const identityRef = refRed.count > 0
    ? `${safeRef}#${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 12)}`
    : safeRef;
  const canonicalKey = `${canonicalRepo}\0${identityRef}\0${rawPath}`;
  const isBackup = Boolean(payload.is_backup)
    || BACKUP_REPO_RE.test(canonicalRepo)
    || BACKUP_PATH_RE.test(rawPath);

  return {
    doc_key: canonicalKey,
    identity_ref: identityRef,
    owner: canonicalRepo.split('/', 1)[0],
    repo: canonicalRepo,
    ref: safeRef,
    path: rawPath,
    title: titleRed.text.replace(/\s+/g, ' ').trim().slice(0, 200) || 'untitled',
    kind: String(payload.kind || 'doc'),
    mtime: Number(payload.mtime) || 0,
    chunk_idx: Number(payload.chunk_idx) || 0,
    is_backup: isBackup,
    snippet: bodyRed.text.replace(/\s+/g, ' ').trim().slice(0, 320),
    redacted_count: refRed.count + titleRed.count + bodyRed.count,
    redacted_rules: [...ruleSet],
    score,
  };
}

function dedupeAndAuthorizeHits(rawHits, limit, mirrorInv, kinds, scoreThreshold, repoFilterMode = 'auto', { enforceMinScore = true } = {}) {
  const sec = getSecurityPolicy();
  const allowedKinds = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds) : null;
  const seenDoc = new Set();
  const seenBlockedDoc = new Set();
  const out = [];
  let blockedSensitive = 0;
  for (const h of rawHits) {
    const item = normalizeAndAuthorizeHit(h, mirrorInv, repoFilterMode);
    if (!item) continue;
    if (enforceMinScore && typeof scoreThreshold === 'number' && Number.isFinite(scoreThreshold) && item.score < scoreThreshold) {
      continue;
    }
    if (allowedKinds && !allowedKinds.has(item.kind)) continue;
    if (sec.blockSensitivePaths && isSensitivePath(item.path)) {
      if (!seenBlockedDoc.has(item.doc_key)) {
        seenBlockedDoc.add(item.doc_key);
        blockedSensitive += 1;
      }
      continue;
    }
    if (seenDoc.has(item.doc_key)) continue;
    seenDoc.add(item.doc_key);
    out.push(item);
    if (out.length >= limit) break;
  }
  return { results: out, blockedSensitive };
}

function detectAscendingQdrantMetric(groupsArr, ungroupedHits) {
  const groupTopScores = [];
  for (const g of groupsArr || []) {
    if (Array.isArray(g?.hits) && g.hits.length > 0) {
      groupTopScores.push(scoreOfHit(g.hits[0]));
      if (g.hits.length >= 2) {
        const s0 = scoreOfHit(g.hits[0]);
        const sLast = scoreOfHit(g.hits[g.hits.length - 1]);
        if (s0 < sLast) return true;
        if (s0 > sLast) return false;
      }
    }
  }
  if (groupTopScores.length >= 2) {
    if (groupTopScores[0] < groupTopScores[groupTopScores.length - 1]) return true;
    if (groupTopScores[0] > groupTopScores[groupTopScores.length - 1]) return false;
  }
  if (Array.isArray(ungroupedHits) && ungroupedHits.length >= 2) {
    const u0 = scoreOfHit(ungroupedHits[0]);
    const uLast = scoreOfHit(ungroupedHits[ungroupedHits.length - 1]);
    if (u0 < uLast) return true;
  }
  return false;
}

export class QdrantHttpStore {
  constructor(vectorConfig, opts = {}) {
    const store = vectorConfig?.store || {};
    this.rawUrl = String(store.url || '').trim();
    this.collection = String(store.collection || 'gitea_docs_v2').trim() || 'gitea_docs_v2';
    this.repoFilterMode = String(store.repo_filter_mode || 'auto').trim() || 'auto';
    this.timeoutMs = clampTimeoutMs(opts.timeoutMs || store.timeout_ms);
    this.env = opts.env || process.env;
    this.retryContext = opts.retryContext;
    this.now = opts.now || opts.retryContext?.now || (() => performance.now());
    this.wallNow = opts.wallNow;
  }

  _headers() {
    const headers = { 'Content-Type': 'application/json' };
    const apiKey = String(this.env.GITEA_VECTOR_API_KEY || '').trim();
    if (/[\r\n\0]/.test(apiKey)) {
      throw new VectorAdapterError('VECTOR_BAD_AUTH', 'GITEA_VECTOR_API_KEY contains invalid control characters');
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

  async _postJson(baseUrl, urlPath, payload, externalSignal, legTimeoutMs, headers = this._headers()) {
    const url = `${baseUrl}${urlPath}`;
    const request = async (retryTimeoutMs) => {
      let remaining = legTimeoutMs;
      if (this.retryContext) {
        remaining = this.retryContext.deadline - this.now();
        if (remaining <= 0) {
          throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', {
            beforeDispatch: this.retryContext.upstreamCalls <= 1,
          });
        }
      }
      const effTimeout = Math.max(1, Math.min(this.timeoutMs, legTimeoutMs, retryTimeoutMs, VECTOR_CALL_TIMEOUT_MS, remaining));
      const { signal, isTimedOut, cleanup } = combineSignals(effTimeout, externalSignal, (ms) => 'vector store request timed out after ' + ms + 'ms');
      let status;
      try {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal, redirect: 'error' });
        status = res.status;
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          return {
            ok: false,
            status: res.status,
            data: null,
            retryAfterMs: res.status === 429 ? parseRetryAfter(res.headers.get('retry-after'), this.wallNow?.()) : undefined,
          };
        }
        const text = await readBoundedText(res, MAX_VECTOR_RESP_BYTES, 'Qdrant');
        let data;
        try { data = JSON.parse(text); }
        catch { throw new VectorAdapterError('VECTOR_BAD_JSON', 'Qdrant endpoint returned invalid JSON'); }
        return { ok: true, status: res.status, data };
      } catch (err) {
        if (isTimedOut()) throw new VectorAdapterError('VECTOR_TIMEOUT', `Qdrant request timed out after ${effTimeout}ms`);
        if (externalSignal?.aborted) throw new VectorAdapterError('VECTOR_ABORTED', 'Qdrant request cancelled');
        if (err instanceof VectorAdapterError) throw err;
        throw networkError('VECTOR', 'Qdrant request failed', err, status);
      } finally {
        cleanup();
      }
    };
    const perform = async ({ timeoutMs }) => {
      const result = await request(timeoutMs);
      if (!result.ok && (result.status === 408 || (result.status >= 500 && result.status <= 599))) {
        throw new VectorAdapterError(`VECTOR_HTTP_${result.status}`, `Qdrant returned HTTP ${result.status}`, { status: result.status });
      }
      return result;
    };
    if (!this.retryContext) return perform({ timeoutMs: this.timeoutMs });
    // Grouped Qdrant search can require a second supplement/fallback request.
    // Keep each leg to one attempt so both legs fit the shared two-call budget.
    return runVectorUpstream(this.retryContext, perform, { signal: externalSignal, allowRetry: false, now: this.now });
  }

  async search({ vector, limit = 20, mirrorInv, kinds = [], scoreThreshold, signal } = {}) {
    const baseUrl = assertSafeEndpointUrl(this.rawUrl, 'vector.store.url', 'VECTOR').replace(/\/+$/, '');
    if (!mirrorInv || !mirrorInv.matchedSet || mirrorInv.matchedSet.size === 0) {
      return { results: [], blockedSensitive: 0, elapsedMs: 0, groupedServerSide: false };
    }
    const t0 = this.now();
    const deadline = t0 + this.timeoutMs;
    const headers = this._headers();
    const filter = this._buildFilter({ mirrorInv, kinds });
    const col = encodeURIComponent(this.collection);

    if (this.retryContext?.maxUpstreamCalls === 1) {
      const probeBody = {
        vector,
        limit: Math.min(Math.max(limit * 4, 24), 600),
        with_payload: true,
        ...(filter ? { filter } : {}),
        ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
      };
      const probeRes = await this._postJson(baseUrl, `/collections/${col}/points/search`, probeBody, signal, deadline - this.now(), headers);
      if (!probeRes.ok) {
        throw new VectorAdapterError(`VECTOR_HTTP_${probeRes.status}`, `Qdrant returned HTTP ${probeRes.status}`, {
          status: probeRes.status,
          retryAfterMs: probeRes.retryAfterMs,
        });
      }
      if (!Array.isArray(probeRes.data?.result)) throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant search response');
      const deduped = dedupeAndAuthorizeHits(probeRes.data.result, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode, { enforceMinScore: false });
      return {
        results: deduped.results,
        blockedSensitive: deduped.blockedSensitive,
        elapsedMs: Math.round(this.now() - t0),
        groupedServerSide: false,
      };
    }

    // 1. Prefer Qdrant server-side group_by="doc_key" when collection points carry doc_key.
    const groupSize = 12;
    const groupBody = {
      vector,
      group_by: 'doc_key',
      group_size: groupSize,
      limit: Math.min(Math.max(limit * 2, limit), 200),
      with_payload: true,
      ...(filter ? { filter } : {}),
      ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
    };
    const groupRes = await this._postJson(baseUrl, `/collections/${col}/points/search/groups`, groupBody, signal, deadline - this.now(), headers);
    if (groupRes.ok && !Array.isArray(groupRes.data?.result?.groups)) {
      throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant grouped search response');
    }
    const groupsArr = groupRes.ok ? groupRes.data.result.groups : null;
    if (groupsArr && groupsArr.length > 0) {
      const topHits = [];
      let anyGroupSaturated = false;
      for (const g of groupsArr) {
        if (!g || typeof g !== 'object' || !Array.isArray(g.hits)) {
          throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant grouped search response');
        }
        if (g.hits.length >= groupSize) anyGroupSaturated = true;
        for (const h of g.hits) {
          if (!h || typeof h !== 'object') {
            throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant grouped search hit');
          }
          topHits.push(h);
        }
      }
      // Supplement mixed collections (missing doc_key) or saturated legacy 2D doc_key groups
      if (this.retryContext && this.retryContext.deadline - this.now() <= 0) {
        throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', { beforeDispatch: false });
      }
      const remAfterGroups = deadline - this.now();
      if (remAfterGroups <= 0) {
        throw new VectorAdapterError('VECTOR_TIMEOUT', `Qdrant request timed out after ${this.timeoutMs}ms`);
      }
      const suppFilter = anyGroupSaturated
        ? filter
        : { must: [...(filter?.must || []), { is_empty: { key: 'doc_key' } }] };
      const ungroupedBody = {
        vector,
        limit: anyGroupSaturated ? Math.min(Math.max(limit * 4, 48), 600) : Math.min(Math.max(limit * 2, 16), 200),
        with_payload: true,
        ...(suppFilter ? { filter: suppFilter } : {}),
        ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
      };
      const ungroupedRes = await this._postJson(baseUrl, `/collections/${col}/points/search`, ungroupedBody, signal, remAfterGroups, headers);
      if (!ungroupedRes.ok && ![400, 404, 422].includes(ungroupedRes.status)) {
        throw new VectorAdapterError(`VECTOR_HTTP_${ungroupedRes.status}`, `Qdrant returned HTTP ${ungroupedRes.status}`, {
          status: ungroupedRes.status,
          retryAfterMs: ungroupedRes.retryAfterMs,
        });
      }
      if (ungroupedRes.ok && !Array.isArray(ungroupedRes.data?.result)) {
        throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant search response');
      }
      const ungroupedArr = ungroupedRes.ok ? ungroupedRes.data.result : [];
      for (const h of ungroupedArr) {
        if (!h || typeof h !== 'object') {
          throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant search hit');
        }
        if (anyGroupSaturated || !h?.payload?.doc_key) topHits.push(h);
      }
      const ascending = detectAscendingQdrantMetric(groupsArr, ungroupedArr);
      topHits.sort((a, b) => (ascending ? scoreOfHit(a) - scoreOfHit(b) : scoreOfHit(b) - scoreOfHit(a)));
      const deduped = dedupeAndAuthorizeHits(topHits, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode, { enforceMinScore: false });
      return {
        results: deduped.results,
        blockedSensitive: deduped.blockedSensitive,
        elapsedMs: Math.round(this.now() - t0),
        groupedServerSide: true,
      };
    }

    if (!groupRes.ok && ![400, 404, 422].includes(groupRes.status)) {
      throw new VectorAdapterError(`VECTOR_HTTP_${groupRes.status}`, `Qdrant returned HTTP ${groupRes.status}`, {
        status: groupRes.status,
        retryAfterMs: groupRes.retryAfterMs,
      });
    }

    // 2. Fallback to standard /points/search (handles 400/404/422 AND legacy collections without doc_key where groups=[]).
    // Never mask errors or timeouts here: when groups=[], /points/search is the authoritative query!
    if (this.retryContext && this.retryContext.deadline - this.now() <= 0) {
      throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', { beforeDispatch: false });
    }
    const remainingMs = deadline - this.now();
    if (remainingMs <= 0) {
      throw new VectorAdapterError('VECTOR_TIMEOUT', `Qdrant request timed out after ${this.timeoutMs}ms`);
    }
    const rawLimit = Math.min(Math.max(limit * 4, 24), 600);
    const searchBody = {
      vector,
      limit: rawLimit,
      with_payload: true,
      ...(filter ? { filter } : {}),
      ...(typeof scoreThreshold === 'number' ? { score_threshold: scoreThreshold } : {}),
    };
    const searchRes = await this._postJson(baseUrl, `/collections/${col}/points/search`, searchBody, signal, remainingMs, headers);
    if (!searchRes.ok) {
        throw new VectorAdapterError(`VECTOR_HTTP_${searchRes.status}`, `Qdrant returned HTTP ${searchRes.status}`, {
          status: searchRes.status,
          retryAfterMs: searchRes.retryAfterMs,
        });
    }
    if (!Array.isArray(searchRes.data?.result)) {
      throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'unexpected Qdrant search response');
    }
    const deduped = dedupeAndAuthorizeHits(searchRes.data.result, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode, { enforceMinScore: false });
    return {
      results: deduped.results,
      blockedSensitive: deduped.blockedSensitive,
      elapsedMs: Math.round(this.now() - t0),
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
    this.retryContext = opts.retryContext;
    this.now = opts.now || opts.retryContext?.now || (() => performance.now());
    this.wallNow = opts.wallNow;
  }

  _headers() {
    const headers = { 'Content-Type': 'application/json' };
    const apiKey = String(this.env.GITEA_VECTOR_API_KEY || '').trim();
    if (/[\r\n\0]/.test(apiKey)) {
      throw new VectorAdapterError('VECTOR_BAD_AUTH', 'GITEA_VECTOR_API_KEY contains invalid control characters');
    }
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  async search({ query = '', vector, limit = 20, mirrorInv, kinds = [], scoreThreshold, signal } = {}) {
    const endpointUrl = assertSafeEndpointUrl(this.rawUrl, 'vector.store.url', 'VECTOR');
    if (!mirrorInv || !mirrorInv.matchedSet || mirrorInv.matchedSet.size === 0) {
      return { results: [], blockedSensitive: 0, elapsedMs: 0, groupedServerSide: false };
    }
    const t0 = this.now();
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

    const perform = async ({ timeoutMs = this.timeoutMs } = {}) => {
      let remaining = timeoutMs;
      if (this.retryContext) {
        remaining = this.retryContext.deadline - this.now();
        if (remaining <= 0) {
          throw new VectorAdapterError('VECTOR_REQUEST_BUDGET', 'vector request budget exhausted', {
            beforeDispatch: this.retryContext.upstreamCalls <= 1,
          });
        }
      }
      const boundedTimeout = Math.max(1, Math.min(this.timeoutMs, timeoutMs, VECTOR_CALL_TIMEOUT_MS, remaining));
      const { signal: combinedSignal, isTimedOut, cleanup } = combineSignals(boundedTimeout, signal, (ms) => 'vector store request timed out after ' + ms + 'ms');
      let status;
      try {
        const res = await fetch(endpointUrl, { method: 'POST', headers: this._headers(), body: JSON.stringify(body), signal: combinedSignal, redirect: 'error' });
        status = res.status;
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          throw new VectorAdapterError(`VECTOR_HTTP_${res.status}`, `HTTP vector store returned HTTP ${res.status}`, {
            status,
            retryAfterMs: res.status === 429 ? parseRetryAfter(res.headers.get('retry-after'), this.wallNow?.()) : undefined,
          });
        }
        const text = await readBoundedText(res, MAX_VECTOR_RESP_BYTES, 'HTTP vector store');
        let data;
        try { data = JSON.parse(text); }
        catch { throw new VectorAdapterError('VECTOR_BAD_JSON', 'HTTP vector store returned invalid JSON'); }
        const rawHits = Array.isArray(data?.results)
          ? data.results
          : (Array.isArray(data?.hits) ? data.hits : (Array.isArray(data) ? data : null));
        if (!rawHits) throw new VectorAdapterError('VECTOR_BAD_RESPONSE', 'expected { results: [...] } from HTTP vector store');
        const deduped = dedupeAndAuthorizeHits(rawHits, limit, mirrorInv, kinds, scoreThreshold, this.repoFilterMode);
        return { results: deduped.results, blockedSensitive: deduped.blockedSensitive, elapsedMs: Math.round(this.now() - t0), groupedServerSide: false };
      } catch (err) {
        if (isTimedOut()) throw new VectorAdapterError('VECTOR_TIMEOUT', `HTTP vector store timed out after ${boundedTimeout}ms`);
        if (signal?.aborted) throw new VectorAdapterError('VECTOR_ABORTED', 'HTTP vector store request cancelled');
        if (err instanceof VectorAdapterError) throw err;
        throw networkError('VECTOR', 'HTTP vector store request failed', err, status);
      } finally {
        cleanup();
      }
    };
    if (!this.retryContext) return perform();
    return runVectorUpstream(this.retryContext, perform, { signal, now: this.now });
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
  throw new VectorAdapterError('VECTOR_UNSUPPORTED_STORE', `unsupported vector store provider`);
}
