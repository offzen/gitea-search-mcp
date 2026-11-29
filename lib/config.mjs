import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLACEHOLDER_OWNERS = new Set(['myorg', 'example-org', 'your-org', 'your-owner']);
const SUPPORTED_TOP_LEVEL_KEYS = new Set(['gitea', 'storage', 'mirror_root', 'owners', 'vector']);
const SUPPORTED_KEY_TREE = {
  gitea: { owners: null },
  storage: { mirror_root: null },
  vector: {
    enabled: null,
    default_mode: null,
    rrf_k: null,
    embedding: {
      provider: null,
      query_url: null,
      model: null,
      dimension: null,
      query_prefix: null,
      max_input_chars: null,
      timeout_ms: null,
    },
    store: {
      provider: null,
      url: null,
      collection: null,
      repo_filter_mode: null,
      timeout_ms: null,
    },
  },
};

const FORBIDDEN_VECTOR_SECRET_KEYS = new Set([
  'api_key', 'apikey', 'token', 'secret', 'password', 'passwd',
  'authorization', 'bearer', 'access_key', 'private_key',
]);
const VECTOR_MODES = new Set(['lexical', 'semantic', 'hybrid']);
const EMBED_PROVIDERS = new Set(['tei', 'openai']);
const STORE_PROVIDERS = new Set(['qdrant', 'http']);
const REPO_FILTER_MODES = new Set(['auto', 'qualified', 'bare']);
const COLLECTION_RE = /^[A-Za-z0-9._-]+$/;
const MAX_TIMEOUT_MS = 600000;

const WARNED_LEGACY_ENV = new Set();
const WARNED_MIGRATIONS = new Set();

function warnOnce(store, key, message) {
  if (store.has(key)) return;
  store.add(key);
  process.stderr.write(`[gitea-search-mcp] ⚠️ ${message}\n`);
}

function safeConfigKey(keyPath) {
  return keyPath && /^[A-Za-z0-9_.-]+$/.test(keyPath) ? keyPath : '<invalid-key-name>';
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function collectUnknownPaths(obj, schema, prefix, out) {
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(schema, key)) {
      out.push(fullKey);
      continue;
    }
    const childSchema = schema[key];
    if (childSchema && isPlainObject(value)) {
      collectUnknownPaths(value, childSchema, fullKey, out);
    }
  }
}

function configWarnings(data) {
  if (!isPlainObject(data)) return [];
  const paths = [];
  for (const [key, value] of Object.entries(data)) {
    if (!SUPPORTED_TOP_LEVEL_KEYS.has(key)) {
      paths.push(key);
      continue;
    }
    const sectionSchema = SUPPORTED_KEY_TREE[key];
    if (sectionSchema && isPlainObject(value)) {
      collectUnknownPaths(value, sectionSchema, key, paths);
    }
  }
  return paths.sort().map((keyPath) => `config: key "${safeConfigKey(keyPath)}" is not supported and is ignored`);
}

function platformDataBase() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support');
  }
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
}

function platformDefaultRoot() {
  const base = platformDataBase();
  const preferred = path.join(base, 'gitea-search-mcp', 'mirror');
  const legacy = path.join(base, 'dsh-gitea-search', 'mirror');
  if (!fs.existsSync(preferred) && fs.existsSync(legacy)) {
    const notice = `config: using legacy default mirror directory ${legacy}; migrate to ${preferred}`;
    warnOnce(WARNED_MIGRATIONS, `mirror:${legacy}`, notice);
    return { root: legacy, warning: notice };
  }
  return { root: preferred, warning: null };
}

function jsonType(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value === 'object' ? 'object' : typeof value;
}

function isStrictInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function validateHttpUrl(raw, label, prefix) {
  const s = String(raw).trim();
  if (!s) return null;
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    return `${prefix}"${label}" must be a valid http(s) URL without whitespace`;
  }
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(s);
  if (!schemeMatch || !['http', 'https'].includes(schemeMatch[1].toLowerCase())) {
    return `${prefix}"${label}" must use http:// or https://`;
  }
  const afterScheme = s.slice(schemeMatch[0].length);
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (!authority) {
    return `${prefix}"${label}" must include a hostname`;
  }
  if (authority.includes('@')) {
    return `${prefix}"${label}" must not contain embedded credentials (userinfo@)`;
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return `${prefix}"${label}" is not a valid http(s) URL`;
  }
  if (!parsed.hostname) {
    return `${prefix}"${label}" must include a hostname`;
  }
  if (parsed.username || parsed.password) {
    return `${prefix}"${label}" must not contain embedded credentials (userinfo@)`;
  }
  const rawHost = authority.startsWith('[') ? `${authority.split(']', 1)[0]}]` : authority.split(':', 1)[0];
  if (!rawHost.startsWith('[')) {
    const labels = rawHost.replace(/\.+$/, '').split('.');
    if (labels.length > 0 && /^[0-9]+$/.test(labels[labels.length - 1])) {
      const ipv4Ok = labels.length === 4 && labels.every((lbl) => /^[0-9]+$/.test(lbl) && Number(lbl) >= 0 && Number(lbl) <= 255);
      if (!ipv4Ok) {
        return `${prefix}"${label}" is not a valid http(s) URL`;
      }
    }
  }
  return null;
}

function collectForbiddenSecretKeys(node, prefixPath, out) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      if (isPlainObject(item) || Array.isArray(item)) {
        collectForbiddenSecretKeys(item, `${prefixPath}.${i}`, out);
      }
    }
    return;
  }
  if (!isPlainObject(node)) return;
  for (const key of Object.keys(node).sort()) {
    const value = node[key];
    const fullKey = `${prefixPath}.${key}`;
    if (FORBIDDEN_VECTOR_SECRET_KEYS.has(key.toLowerCase())) {
      out.push(fullKey);
      continue;
    }
    if (isPlainObject(value) || Array.isArray(value)) {
      collectForbiddenSecretKeys(value, fullKey, out);
    }
  }
}

function validateVectorSection(vector, prefix, errors) {
  const secretKeys = [];
  collectForbiddenSecretKeys(vector, 'vector', secretKeys);
  for (const keyPath of secretKeys) {
    errors.push(`${prefix}"${safeConfigKey(keyPath)}" is not allowed in config.json; inject secrets via environment variables (GITEA_EMBED_API_KEY / GITEA_VECTOR_API_KEY)`);
  }

  if (vector.enabled !== undefined && vector.enabled !== null && typeof vector.enabled !== 'boolean') {
    errors.push(`${prefix}"vector.enabled" must be a boolean, got ${jsonType(vector.enabled)}`);
  }
  if (vector.default_mode !== undefined && vector.default_mode !== null) {
    if (typeof vector.default_mode !== 'string') {
      errors.push(`${prefix}"vector.default_mode" must be a string, got ${jsonType(vector.default_mode)}`);
    } else if (!VECTOR_MODES.has(vector.default_mode)) {
      errors.push(`${prefix}"vector.default_mode" must be one of lexical, semantic, hybrid`);
    }
  }
  if (vector.rrf_k !== undefined && vector.rrf_k !== null) {
    if (!isStrictInt(vector.rrf_k) || vector.rrf_k < 1) {
      errors.push(`${prefix}"vector.rrf_k" must be an integer >= 1`);
    }
  }

  for (const sub of ['embedding', 'store']) {
    const val = vector[sub];
    if (val !== undefined && val !== null && !isPlainObject(val)) {
      errors.push(`${prefix}"vector.${sub}" must be an object, got ${jsonType(val)}`);
    }
  }

  const emb = isPlainObject(vector.embedding) ? vector.embedding : {};
  if (emb.provider !== undefined && emb.provider !== null) {
    if (typeof emb.provider !== 'string') {
      errors.push(`${prefix}"vector.embedding.provider" must be a string, got ${jsonType(emb.provider)}`);
    } else if (!EMBED_PROVIDERS.has(emb.provider)) {
      errors.push(`${prefix}"vector.embedding.provider" must be one of tei, openai`);
    }
  }
  if (emb.query_url !== undefined && emb.query_url !== null) {
    if (typeof emb.query_url !== 'string') {
      errors.push(`${prefix}"vector.embedding.query_url" must be a string, got ${jsonType(emb.query_url)}`);
    } else {
      const urlErr = validateHttpUrl(emb.query_url, 'vector.embedding.query_url', prefix);
      if (urlErr) errors.push(urlErr);
    }
  }
  for (const [field, val] of [
    ['vector.embedding.model', emb.model],
    ['vector.embedding.query_prefix', emb.query_prefix],
  ]) {
    if (val !== undefined && val !== null && typeof val !== 'string') {
      errors.push(`${prefix}"${field}" must be a string, got ${jsonType(val)}`);
    }
  }
  for (const [field, val, min] of [
    ['vector.embedding.dimension', emb.dimension, 1],
    ['vector.embedding.max_input_chars', emb.max_input_chars, 1],
  ]) {
    if (val !== undefined && val !== null && (!isStrictInt(val) || val < min)) {
      errors.push(`${prefix}"${field}" must be an integer >= ${min}`);
    }
  }
  if (emb.timeout_ms !== undefined && emb.timeout_ms !== null && (!isStrictInt(emb.timeout_ms) || emb.timeout_ms < 100 || emb.timeout_ms > MAX_TIMEOUT_MS)) {
    errors.push(`${prefix}"vector.embedding.timeout_ms" must be an integer between 100 and ${MAX_TIMEOUT_MS}`);
  }

  const store = isPlainObject(vector.store) ? vector.store : {};
  if (store.provider !== undefined && store.provider !== null) {
    if (typeof store.provider !== 'string') {
      errors.push(`${prefix}"vector.store.provider" must be a string, got ${jsonType(store.provider)}`);
    } else if (!STORE_PROVIDERS.has(store.provider)) {
      errors.push(`${prefix}"vector.store.provider" must be one of qdrant, http`);
    }
  }
  if (store.url !== undefined && store.url !== null) {
    if (typeof store.url !== 'string') {
      errors.push(`${prefix}"vector.store.url" must be a string, got ${jsonType(store.url)}`);
    } else {
      const urlErr = validateHttpUrl(store.url, 'vector.store.url', prefix);
      if (urlErr) errors.push(urlErr);
    }
  }
  if (store.collection !== undefined && store.collection !== null) {
    if (typeof store.collection !== 'string') {
      errors.push(`${prefix}"vector.store.collection" must be a string, got ${jsonType(store.collection)}`);
    } else if (store.collection.trim() && !COLLECTION_RE.test(store.collection.trim())) {
      errors.push(`${prefix}"vector.store.collection" must match ^[A-Za-z0-9._-]+$`);
    }
  }
  if (store.repo_filter_mode !== undefined && store.repo_filter_mode !== null) {
    if (typeof store.repo_filter_mode !== 'string') {
      errors.push(`${prefix}"vector.store.repo_filter_mode" must be a string, got ${jsonType(store.repo_filter_mode)}`);
    } else if (!REPO_FILTER_MODES.has(store.repo_filter_mode)) {
      errors.push(`${prefix}"vector.store.repo_filter_mode" must be one of auto, qualified, bare`);
    }
  }
  if (store.timeout_ms !== undefined && store.timeout_ms !== null && (!isStrictInt(store.timeout_ms) || store.timeout_ms < 100 || store.timeout_ms > MAX_TIMEOUT_MS)) {
    errors.push(`${prefix}"vector.store.timeout_ms" must be an integer between 100 and ${MAX_TIMEOUT_MS}`);
  }
}

/**
 * Structural validation of a parsed config file; returns a list of error strings.
 * Messages are kept byte-identical with lib/config.py (_validate_config).
 */
function validateConfig(data, full) {
  const prefix = `invalid config file ${full}: `;
  if (!isPlainObject(data)) {
    return [`${prefix}top-level value must be a JSON object, got ${jsonType(data)}`];
  }
  const errors = [];
  for (const section of ['storage', 'gitea', 'vector']) {
    const value = data[section];
    if (value !== undefined && value !== null && !isPlainObject(value)) {
      errors.push(`${prefix}"${section}" must be an object, got ${jsonType(value)}`);
    }
  }
  const storage = isPlainObject(data.storage) ? data.storage : {};
  const gitea = isPlainObject(data.gitea) ? data.gitea : {};
  for (const [label, value] of [['storage.mirror_root', storage.mirror_root], ['mirror_root', data.mirror_root]]) {
    if (value !== undefined && value !== null && typeof value !== 'string') {
      errors.push(`${prefix}"${label}" must be a string, got ${jsonType(value)}`);
    }
  }
  for (const [label, value] of [['gitea.owners', gitea.owners], ['owners', data.owners]]) {
    if (value === undefined || value === null || typeof value === 'string') continue;
    if (!Array.isArray(value)) {
      errors.push(`${prefix}"${label}" must be a string or an array of strings, got ${jsonType(value)}`);
      continue;
    }
    const bad = value.findIndex((item) => typeof item !== 'string');
    if (bad !== -1) errors.push(`${prefix}"${label}" items must be strings, item ${bad} is ${jsonType(value[bad])}`);
  }
  if (isPlainObject(data.vector)) {
    validateVectorSection(data.vector, prefix, errors);
  }
  return errors;
}

/**
 * Lazily read the effective config file. Never throws: failures come back in `errors`.
 *
 * Contract (single source of truth, mirrored in lib/config.py):
 *   - an explicitly requested file (explicitPath / GITEA_SEARCH_CONFIG) that is missing or not a
 *     regular file is an error and NEVER falls back to the user/project config;
 *   - fallback to user/project config only happens when nothing was requested explicitly;
 *   - unreadable / non-JSON / wrongly-typed content is reported in `errors`.
 */
function readConfig(explicitPath, projectDir) {
  const preferredUserConfig = path.join(os.homedir(), '.config', 'gitea-search-mcp', 'config.json');
  const legacyUserConfig = path.join(os.homedir(), '.config', 'dsh-gitea-search', 'config.json');
  const candidates = [];
  if (explicitPath) candidates.push([explicitPath, 'explicit-config', false]);
  else if (process.env.GITEA_SEARCH_CONFIG) candidates.push([process.env.GITEA_SEARCH_CONFIG, 'env-config', false]);
  candidates.push([preferredUserConfig, 'user-config', false]);
  candidates.push([legacyUserConfig, 'user-config', true]);
  if (projectDir) candidates.push([path.join(projectDir, 'config.json'), 'project-config', false]);
  for (const [candidate, source, isLegacyUser] of candidates) {
    const full = path.resolve(String(candidate).replace(/^~(?=$|[\\/])/, os.homedir()));
    const explicit = source === 'explicit-config' || source === 'env-config';
    let isFile = false;
    let exists = false;
    try { isFile = fs.statSync(full).isFile(); exists = true; } catch { /* missing or unreadable: treated as not existing */ }
    if (!isFile) {
      if (explicit) {
        const origin = source === 'explicit-config' ? '--config' : 'GITEA_SEARCH_CONFIG';
        const kind = exists ? 'is not a regular file' : 'does not exist';
        return { data: {}, path: null, source, errors: [`${origin} points to a config file that ${kind}: ${full} (an explicitly specified config never falls back to user/project config)`], migrationWarning: null };
      }
      continue;
    }
    let data;
    try {
      data = JSON.parse(fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, ''));
    } catch (error) {
      return { data: {}, path: full, source, errors: [`invalid config file ${full}: ${error.message}`], migrationWarning: null };
    }
    const errors = validateConfig(data, full);
    if (errors.length) return { data: {}, path: full, source, errors, migrationWarning: null };
    let migrationWarning = null;
    if (isLegacyUser) {
      migrationWarning = `config: using legacy user config path ${full}; migrate to ${path.resolve(preferredUserConfig)}`;
      warnOnce(WARNED_MIGRATIONS, `user-config:${full}`, migrationWarning);
    }
    return { data, path: full, source, errors: [], migrationWarning };
  }
  return { data: {}, path: null, source: null, errors: [], migrationWarning: null };
}

function splitCsv(raw) {
  const values = Array.isArray(raw) ? raw : String(raw || '').split(',');
  return values.map((value) => String(value).trim()).filter(Boolean);
}

/**
 * First layer whose *normalized* list is non-empty wins.
 * Single cross-language contract: an empty array / empty string / " , " is an empty set,
 * equivalent to "not set", so the next layer is consulted (lib/config.py does the same).
 */
function pickOwners(layers) {
  for (const [raw, source] of layers) {
    const names = splitCsv(raw);
    if (names.length) return [names, source];
  }
  return [[], 'missing'];
}

function parseBoolEnv(name, errors) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return undefined;
  const norm = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(norm)) return true;
  if (['0', 'false', 'no', 'off'].includes(norm)) return false;
  errors.push(`invalid env ${name}: must be a boolean (1/true/0/false)`);
  return undefined;
}

function parseIntEnv(name, min, errors) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return undefined;
  const trimmed = String(raw).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    errors.push(`invalid env ${name}: must be an integer >= ${min}`);
    return undefined;
  }
  const num = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(num) || num < min) {
    errors.push(`invalid env ${name}: must be an integer >= ${min}`);
    return undefined;
  }
  return num;
}

function resolveVectorConfig(loadedData, fileSource, errors) {
  const fileVec = isPlainObject(loadedData.vector) ? loadedData.vector : {};
  const fileEmb = isPlainObject(fileVec.embedding) ? fileVec.embedding : {};
  const fileStore = isPlainObject(fileVec.store) ? fileVec.store : {};
  const sources = {};

  const envEnabled = parseBoolEnv('GITEA_VECTOR_ENABLED', errors);
  let enabled;
  if (envEnabled !== undefined) { enabled = envEnabled; sources.enabled = 'env'; }
  else if (typeof fileVec.enabled === 'boolean') { enabled = fileVec.enabled; sources.enabled = fileSource; }
  else { enabled = false; sources.enabled = 'default'; }

  const envModeRaw = (process.env.GITEA_VECTOR_DEFAULT_MODE || '').trim();
  let defaultMode;
  if (envModeRaw) {
    if (!VECTOR_MODES.has(envModeRaw)) {
      errors.push('invalid env GITEA_VECTOR_DEFAULT_MODE: must be one of lexical, semantic, hybrid');
      defaultMode = enabled ? 'hybrid' : 'lexical';
    } else {
      defaultMode = envModeRaw;
    }
    sources.default_mode = 'env';
  } else if (typeof fileVec.default_mode === 'string' && fileVec.default_mode) {
    defaultMode = fileVec.default_mode;
    sources.default_mode = fileSource;
  } else {
    defaultMode = enabled ? 'hybrid' : 'lexical';
    sources.default_mode = 'default';
  }

  let rrfK;
  if (isStrictInt(fileVec.rrf_k)) {
    rrfK = fileVec.rrf_k;
    sources.rrf_k = fileSource;
  } else {
    rrfK = 60;
    sources.rrf_k = 'default';
  }

  const envEmbProvider = (process.env.GITEA_EMBED_PROVIDER || '').trim();
  let embProvider;
  if (envEmbProvider) {
    if (!EMBED_PROVIDERS.has(envEmbProvider)) {
      errors.push('invalid env GITEA_EMBED_PROVIDER: must be one of tei, openai');
      embProvider = 'tei';
    } else {
      embProvider = envEmbProvider;
    }
    sources['embedding.provider'] = 'env';
  } else if (typeof fileEmb.provider === 'string' && fileEmb.provider) {
    embProvider = fileEmb.provider;
    sources['embedding.provider'] = fileSource;
  } else {
    embProvider = 'tei';
    sources['embedding.provider'] = 'default';
  }

  const envQueryUrl = (process.env.GITEA_EMBED_QUERY_URL || '').trim();
  let queryUrl;
  let hadQueryUrlErr = false;
  if (envQueryUrl) {
    const err = validateHttpUrl(envQueryUrl, 'GITEA_EMBED_QUERY_URL', 'invalid env: ');
    if (err) {
      errors.push(err);
      hadQueryUrlErr = true;
      queryUrl = '';
    } else {
      queryUrl = envQueryUrl;
    }
    sources['embedding.query_url'] = 'env';
  } else if (typeof fileEmb.query_url === 'string' && fileEmb.query_url.trim()) {
    queryUrl = fileEmb.query_url.trim();
    sources['embedding.query_url'] = fileSource;
  } else {
    queryUrl = '';
    sources['embedding.query_url'] = 'default';
  }

  const envModel = (process.env.GITEA_EMBED_MODEL || '').trim();
  let model;
  if (envModel) {
    model = envModel;
    sources['embedding.model'] = 'env';
  } else if (typeof fileEmb.model === 'string' && fileEmb.model.trim()) {
    model = fileEmb.model.trim();
    sources['embedding.model'] = fileSource;
  } else {
    model = 'bge-small-zh-v1.5';
    sources['embedding.model'] = 'default';
  }

  const envDim = parseIntEnv('GITEA_EMBED_DIMENSION', 1, errors);
  let dimension;
  if (envDim !== undefined) {
    dimension = envDim;
    sources['embedding.dimension'] = 'env';
  } else if (isStrictInt(fileEmb.dimension)) {
    dimension = fileEmb.dimension;
    sources['embedding.dimension'] = fileSource;
  } else {
    dimension = 512;
    sources['embedding.dimension'] = 'default';
  }

  let queryPrefix;
  if (process.env.GITEA_EMBED_QUERY_PREFIX !== undefined) {
    queryPrefix = String(process.env.GITEA_EMBED_QUERY_PREFIX);
    sources['embedding.query_prefix'] = 'env';
  } else if (typeof fileEmb.query_prefix === 'string') {
    queryPrefix = fileEmb.query_prefix;
    sources['embedding.query_prefix'] = fileSource;
  } else {
    queryPrefix = '';
    sources['embedding.query_prefix'] = 'default';
  }

  const maxInputChars = isStrictInt(fileEmb.max_input_chars) ? fileEmb.max_input_chars : 1200;
  const embTimeoutMs = isStrictInt(fileEmb.timeout_ms) ? fileEmb.timeout_ms : 15000;

  const envStoreProvider = (process.env.GITEA_VECTOR_STORE || '').trim();
  let storeProvider;
  if (envStoreProvider) {
    if (!STORE_PROVIDERS.has(envStoreProvider)) {
      errors.push('invalid env GITEA_VECTOR_STORE: must be one of qdrant, http');
      storeProvider = 'qdrant';
    } else {
      storeProvider = envStoreProvider;
    }
    sources['store.provider'] = 'env';
  } else if (typeof fileStore.provider === 'string' && fileStore.provider) {
    storeProvider = fileStore.provider;
    sources['store.provider'] = fileSource;
  } else {
    storeProvider = 'qdrant';
    sources['store.provider'] = 'default';
  }

  const envStoreUrl = (process.env.GITEA_VECTOR_URL || '').trim();
  let storeUrl;
  let hadStoreUrlErr = false;
  if (envStoreUrl) {
    const err = validateHttpUrl(envStoreUrl, 'GITEA_VECTOR_URL', 'invalid env: ');
    if (err) {
      errors.push(err);
      hadStoreUrlErr = true;
      storeUrl = '';
    } else {
      storeUrl = envStoreUrl;
    }
    sources['store.url'] = 'env';
  } else if (typeof fileStore.url === 'string' && fileStore.url.trim()) {
    storeUrl = fileStore.url.trim();
    sources['store.url'] = fileSource;
  } else {
    storeUrl = '';
    sources['store.url'] = 'default';
  }

  const envCollection = (process.env.GITEA_VECTOR_COLLECTION || '').trim();
  let collection;
  if (envCollection) {
    if (!COLLECTION_RE.test(envCollection)) {
      errors.push('invalid env GITEA_VECTOR_COLLECTION: must match ^[A-Za-z0-9._-]+$');
    }
    collection = envCollection;
    sources['store.collection'] = 'env';
  } else if (typeof fileStore.collection === 'string' && fileStore.collection.trim()) {
    collection = fileStore.collection.trim();
    sources['store.collection'] = fileSource;
  } else {
    collection = 'gitea_docs_v2';
    sources['store.collection'] = 'default';
  }

  const envRepoFilterMode = (process.env.GITEA_VECTOR_REPO_FILTER_MODE || '').trim();
  let repoFilterMode;
  if (envRepoFilterMode) {
    if (!REPO_FILTER_MODES.has(envRepoFilterMode)) {
      errors.push('invalid env GITEA_VECTOR_REPO_FILTER_MODE: must be one of auto, qualified, bare');
      repoFilterMode = 'auto';
    } else {
      repoFilterMode = envRepoFilterMode;
    }
    sources['store.repo_filter_mode'] = 'env';
  } else if (typeof fileStore.repo_filter_mode === 'string' && fileStore.repo_filter_mode) {
    repoFilterMode = fileStore.repo_filter_mode;
    sources['store.repo_filter_mode'] = fileSource;
  } else {
    repoFilterMode = 'auto';
    sources['store.repo_filter_mode'] = 'default';
  }

  const storeTimeoutMs = isStrictInt(fileStore.timeout_ms) ? fileStore.timeout_ms : 15000;

  if (enabled) {
    if (!queryUrl && !hadQueryUrlErr) {
      errors.push('vector.embedding.query_url is required when vector.enabled is true');
    }
    if (!storeUrl && !hadStoreUrlErr) {
      errors.push('vector.store.url is required when vector.enabled is true');
    }
  }

  return {
    enabled,
    default_mode: defaultMode,
    rrf_k: rrfK,
    embedding: {
      provider: embProvider,
      query_url: queryUrl,
      model,
      dimension,
      query_prefix: queryPrefix,
      max_input_chars: maxInputChars,
      timeout_ms: embTimeoutMs,
      api_key_configured: Boolean((process.env.GITEA_EMBED_API_KEY || '').trim()),
    },
    store: {
      provider: storeProvider,
      url: storeUrl,
      collection,
      repo_filter_mode: repoFilterMode,
      timeout_ms: storeTimeoutMs,
      api_key_configured: Boolean((process.env.GITEA_VECTOR_API_KEY || '').trim()),
    },
    sources,
  };
}

export function resolveConfig({ mirrorRoot, owners, configPath, projectDir } = {}) {
  const loaded = readConfig(configPath, projectDir);
  const fileRoot = loaded.data.storage?.mirror_root || loaded.data.mirror_root;
  const primaryEnvRoot = process.env.GITEA_MIRROR_ROOT || process.env.GITEA_MIRROR_PATH;
  const legacyEnvRoot = !primaryEnvRoot ? process.env.GITQ_MIRROR_ROOT : undefined;
  if (legacyEnvRoot) {
    warnOnce(WARNED_LEGACY_ENV, 'GITQ_MIRROR_ROOT', '环境变量 GITQ_MIRROR_ROOT 已废弃，请改用 GITEA_MIRROR_ROOT。');
  }
  const envRoot = primaryEnvRoot || legacyEnvRoot;

  const primaryEnvOwners = process.env.GITEA_OWNERS || process.env.GITEA_OWNER;
  const legacyEnvOwners = !primaryEnvOwners ? process.env.GITQ_OWNER : undefined;
  if (legacyEnvOwners) {
    warnOnce(WARNED_LEGACY_ENV, 'GITQ_OWNER', '环境变量 GITQ_OWNER 已废弃，请改用 GITEA_OWNERS。');
  }
  const envOwners = primaryEnvOwners || legacyEnvOwners;

  const warnings = [...configWarnings(loaded.data)];
  if (loaded.migrationWarning) warnings.push(loaded.migrationWarning);

  let rootSource;
  let resolvedRoot;
  if (mirrorRoot) [resolvedRoot, rootSource] = [mirrorRoot, 'cli'];
  else if (envRoot) [resolvedRoot, rootSource] = [envRoot, 'env'];
  else if (fileRoot) [resolvedRoot, rootSource] = [fileRoot, loaded.source];
  else {
    const fallback = platformDefaultRoot();
    [resolvedRoot, rootSource] = [fallback.root, 'platform-default'];
    if (fallback.warning) warnings.push(fallback.warning);
  }

  const [resolvedOwners, ownersSource] = pickOwners([
    [owners, 'cli'],
    [envOwners, 'env'],
    [loaded.data.gitea?.owners, loaded.source],
    [loaded.data.owners, loaded.source],
  ]);

  const errors = [...loaded.errors];
  if (!resolvedOwners.length) {
    if (!errors.length) errors.push('owners are not configured');
  } else if (resolvedOwners.some((owner) => PLACEHOLDER_OWNERS.has(owner.toLowerCase()))) {
    errors.push('owners contain a placeholder value');
  }

  const vector = resolveVectorConfig(loaded.data, loaded.source, errors);

  return {
    mirror_root: path.resolve(String(resolvedRoot).replace(/^~(?=$|[\\/])/, os.homedir())),
    owners: resolvedOwners,
    sources: { mirror_root: rootSource, owners: ownersSource },
    config_path: loaded.path,
    valid: errors.length === 0,
    errors,
    warnings,
    vector,
  };
}
