import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PLACEHOLDER_OWNERS = new Set(['myorg', 'example-org', 'your-org', 'your-owner']);
const SUPPORTED_TOP_LEVEL_KEYS = new Set(['gitea', 'storage', 'mirror_root', 'owners', 'vector']);
const SUPPORTED_KEY_TREE = {
  gitea: {
    owners: null,
    url: null,
    remote: null,
    git_user: null,
  },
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
const GIT_USER_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const MAX_TIMEOUT_MS = 600000;
const DISABLED_POLICY_VALUES = new Set(['0', 'false', 'off', 'no', 'none']);
const ENABLED_POLICY_VALUES = new Set(['1', 'true', 'yes', 'on']);
const DEFAULT_INDEX_EXTS = [
  '.bash', '.cfg', '.conf', '.env', '.ini', '.json', '.markdown', '.md',
  '.properties', '.rst', '.service', '.sh', '.socket', '.sql', '.timer',
  '.toml', '.txt', '.yaml', '.yml',
];
const SENSITIVE_INDEX_EXTS = new Set([
  '.pem', '.key', '.p12', '.pfx', '.jks', '.kdbx', '.ppk', '.ovpn', '.token',
  '.tar', '.tgz', '.zip',
]);
const DEFAULT_SESSION_PATHS = ['sessions/', 'session-summaries.md'];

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

const SECRET_QUERY_KEY_RE = /(?:^|[_.-])(?:token|key|apikey|secret|pass(?:word|wd)?|pwd|auth(?:orization)?|bearer|cred(?:ential)?s?|sig(?:nature)?)s?(?:$|[_.-])/i;
const SECRET_QUERY_VAL_RE = /(?:^(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|^(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|^glpat-[A-Za-z0-9_-]{8,}|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^AIza[0-9A-Za-z_-]{20,}|^Bearer\s+)/i;

function validateHttpUrl(raw, label, prefix) {
  const s = String(raw).trim();
  if (!s) return null;
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    return `${prefix}"${label}" must be a valid http(s) URL without whitespace`;
  }
  if (s.includes('#')) {
    return `${prefix}"${label}" must not contain URL fragments (#)`;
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
  for (const [qk, qv] of parsed.searchParams.entries()) {
    const normKey = String(qk || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    if (SECRET_QUERY_KEY_RE.test(normKey) || SECRET_QUERY_VAL_RE.test(qv)) {
      return `${prefix}"${label}" must not contain embedded credentials in query parameters`;
    }
  }
  const rawHost = authority.startsWith('[') ? `${authority.split(']', 1)[0]}]` : authority.split(':', 1)[0];
  if (!rawHost.startsWith('[')) {
    if (!/^[A-Za-z0-9._\-\u0080-\uffff]+$/.test(rawHost)) {
      return `${prefix}"${label}" is not a valid http(s) URL`;
    }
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

function validateRemote(raw, label, prefix) {
  const s = String(raw).trim();
  if (!s) return null;
  if (/[\s\x00-\x1f\x7f]/.test(s)) {
    return `${prefix}"${label}" must not contain whitespace or control characters`;
  }
  if (s.startsWith('-')) {
    return `${prefix}"${label}" must not start with "-"`;
  }
  if (s.includes(':')) {
    return `${prefix}"${label}" must be an SSH host or alias without ":" or URL scheme`;
  }
  return null;
}

function validateGitUser(raw, label, prefix) {
  const s = String(raw).trim();
  if (!s) return null;
  if (!GIT_USER_RE.test(s)) {
    return `${prefix}"${label}" must match ^[A-Za-z0-9._][A-Za-z0-9._-]*$`;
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
  if (gitea.url !== undefined && gitea.url !== null) {
    if (typeof gitea.url !== 'string') {
      errors.push(`${prefix}"gitea.url" must be a string, got ${jsonType(gitea.url)}`);
    } else {
      const urlErr = validateHttpUrl(gitea.url, 'gitea.url', prefix);
      if (urlErr) errors.push(urlErr);
    }
  }
  if (gitea.remote !== undefined && gitea.remote !== null) {
    if (typeof gitea.remote !== 'string') {
      errors.push(`${prefix}"gitea.remote" must be a string, got ${jsonType(gitea.remote)}`);
    } else {
      const remErr = validateRemote(gitea.remote, 'gitea.remote', prefix);
      if (remErr) errors.push(remErr);
    }
  }
  if (gitea.git_user !== undefined && gitea.git_user !== null) {
    if (typeof gitea.git_user !== 'string') {
      errors.push(`${prefix}"gitea.git_user" must be a string, got ${jsonType(gitea.git_user)}`);
    } else {
      const usrErr = validateGitUser(gitea.git_user, 'gitea.git_user', prefix);
      if (usrErr) errors.push(usrErr);
    }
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
    let rawTxt;
    try {
      rawTxt = fs.readFileSync(full, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      return { data: {}, path: full, source, errors: [`invalid config file ${full}: unable to read file`], migrationWarning: null };
    }
    let data;
    try {
      data = JSON.parse(rawTxt);
    } catch {
      return { data: {}, path: full, source, errors: [`invalid config file ${full}: malformed JSON syntax`], migrationWarning: null };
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
    const rawFileQueryUrl = fileEmb.query_url.trim();
    if (validateHttpUrl(rawFileQueryUrl, 'vector.embedding.query_url', '')) {
      hadQueryUrlErr = true;
      queryUrl = '';
    } else {
      queryUrl = rawFileQueryUrl;
    }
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
    const rawFileStoreUrl = fileStore.url.trim();
    if (validateHttpUrl(rawFileStoreUrl, 'vector.store.url', '')) {
      hadStoreUrlErr = true;
      storeUrl = '';
    } else {
      storeUrl = rawFileStoreUrl;
    }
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

function hasSyncTokenFile(mirrorRoot) {
  if (!mirrorRoot) return false;
  const tokenPath = path.join(mirrorRoot, '.sync-token');
  try {
    const lst = fs.lstatSync(tokenPath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size <= 0) return false;
    const fd = fs.openSync(tokenPath, 'r');
    let buf;
    try {
      buf = Buffer.alloc(Math.min(lst.size, 4096));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      buf = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
    return buf.toString('utf8').replace(/[\r\n ]+/g, '').length > 0;
  } catch {
    return false;
  }
}

function firstNonEmptyEnv(keys) {
  for (const key of keys) {
    const val = (process.env[key] || '').trim();
    if (val) return [key, val];
  }
  return [null, ''];
}

function resolveGiteaConnection(loadedData, fileSource, resolvedMirrorRoot, errors) {
  const fileGitea = isPlainObject(loadedData.gitea) ? loadedData.gitea : {};
  const sources = {};

  const [envUrlKey, envUrlVal] = firstNonEmptyEnv(['GITEA_URL', 'GITEA_API_BASE', 'GITQ_API_BASE']);
  let url;
  if (envUrlKey) {
    const err = validateHttpUrl(envUrlVal, envUrlKey, 'invalid env: ');
    if (err) {
      errors.push(err);
      url = '';
    } else {
      url = envUrlVal.replace(/\/+$/, '');
    }
    sources.url = 'env';
  } else if (typeof fileGitea.url === 'string' && fileGitea.url.trim()) {
    const rawFileUrl = fileGitea.url.trim();
    url = validateHttpUrl(rawFileUrl, 'gitea.url', '') ? '' : rawFileUrl.replace(/\/+$/, '');
    sources.url = fileSource;
  } else {
    url = '';
    sources.url = 'default';
  }

  const [envRemKey, envRemVal] = firstNonEmptyEnv(['GITEA_REMOTE', 'GITQ_REMOTE']);
  let remote;
  if (envRemKey) {
    const err = validateRemote(envRemVal, envRemKey, 'invalid env: ');
    if (err) {
      errors.push(err);
      remote = 'gitea';
    } else {
      remote = envRemVal;
    }
    sources.remote = 'env';
  } else if (typeof fileGitea.remote === 'string' && fileGitea.remote.trim()) {
    const rawFileRem = fileGitea.remote.trim();
    remote = validateRemote(rawFileRem, 'gitea.remote', '') ? 'gitea' : rawFileRem;
    sources.remote = fileSource;
  } else {
    remote = 'gitea';
    sources.remote = 'default';
  }

  const [envUsrKey, envUsrVal] = firstNonEmptyEnv(['GITEA_GIT_USER', 'GITQ_GIT_USER']);
  let gitUser;
  if (envUsrKey) {
    const err = validateGitUser(envUsrVal, envUsrKey, 'invalid env: ');
    if (err) {
      errors.push(err);
      gitUser = 'git';
    } else {
      gitUser = envUsrVal;
    }
    sources.git_user = 'env';
  } else if (typeof fileGitea.git_user === 'string' && fileGitea.git_user.trim()) {
    const rawFileUsr = fileGitea.git_user.trim();
    gitUser = validateGitUser(rawFileUsr, 'gitea.git_user', '') ? 'git' : rawFileUsr;
    sources.git_user = fileSource;
  } else {
    gitUser = 'git';
    sources.git_user = 'default';
  }

  const [envTokKey] = firstNonEmptyEnv(['GITEA_TOKEN', 'GITEA_API_TOKEN', 'GITQ_API_TOKEN']);
  let tokenConfigured = false;
  if (envTokKey) {
    tokenConfigured = true;
    sources.token = 'env';
  } else if (hasSyncTokenFile(resolvedMirrorRoot)) {
    tokenConfigured = true;
    sources.token = 'sync-token-file';
  } else {
    sources.token = 'unset';
  }

  return {
    url,
    remote,
    git_user: gitUser,
    token_configured: tokenConfigured,
    sources,
  };
}

function parsePolicyPosInt(warnings, primaryKey, legacyKey, defaultVal, clampMax = null) {
  const usedKey = process.env[primaryKey] ? primaryKey : legacyKey;
  const raw = usedKey ? process.env[usedKey] : undefined;
  if (!raw) return [defaultVal, 'default'];
  const trimmed = raw.trim();
  const num = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(num) || num < 1) {
    warnings.push(`invalid env ${usedKey}: expected positive integer; falling back to default`);
    return [defaultVal, 'default'];
  }
  return [clampMax !== null ? Math.min(num, clampMax) : num, 'env'];
}

function parsePolicyPosNumber(warnings, key, defaultVal) {
  const raw = process.env[key];
  if (!raw) return [defaultVal, 'default'];
  const trimmed = raw.trim();
  const num = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isFinite(num) || num <= 0 || num > Number.MAX_SAFE_INTEGER) {
    warnings.push(`invalid env ${key}: expected positive number; falling back to default`);
    return [defaultVal, 'default'];
  }
  return [num, 'env'];
}

function parsePolicyOptOutBool(key) {
  const raw = (process.env[key] || '').trim();
  if (!raw) return [true, 'default'];
  return [!DISABLED_POLICY_VALUES.has(raw.toLowerCase()), 'env'];
}

function parsePolicyOptInBool(primaryKey, legacyKey = null) {
  const primary = (process.env[primaryKey] || '').trim();
  const raw = primary || (legacyKey ? (process.env[legacyKey] || '').trim() : '');
  if (!raw) return [false, 'default'];
  return [ENABLED_POLICY_VALUES.has(raw.toLowerCase()), 'env'];
}

function normalizeExtToken(tok) {
  let t = String(tok || '').trim().toLowerCase();
  if (!t) return null;
  if (!t.startsWith('.')) t = `.${t}`;
  if (t.includes('/') || t.includes('\\') || t.length < 2) return null;
  return t;
}

function resolveEffectiveIndexExts(blockSensitivePaths) {
  const rawOrig = (process.env.GITEA_INDEX_EXTS || '').trim();
  if (!rawOrig) return [[...DEFAULT_INDEX_EXTS], 'default'];
  let raw = rawOrig;
  const result = new Set(DEFAULT_INDEX_EXTS);
  if (raw.startsWith('=')) {
    result.clear();
    raw = raw.slice(1);
  }
  for (const item of raw.split(',')) {
    let s = item.trim();
    if (!s) continue;
    let op = '+';
    if (s[0] === '+' || s[0] === '-') {
      op = s[0];
      s = s.slice(1).trim();
    }
    const ext = normalizeExtToken(s);
    if (!ext) continue;
    if (op === '-') {
      result.delete(ext);
    } else if (!(blockSensitivePaths && SENSITIVE_INDEX_EXTS.has(ext))) {
      result.add(ext);
    }
  }
  return [[...result].sort(), 'env'];
}

function resolveEffectiveSessionPaths() {
  const rawOrig = (process.env.GITEA_SESSION_PATHS || '').trim();
  if (!rawOrig) return [[...DEFAULT_SESSION_PATHS], 'default'];
  let raw = rawOrig;
  const replaceDefaults = raw.startsWith('=');
  if (replaceDefaults) raw = raw.slice(1);
  const extra = [];
  const isWin = process.platform === 'win32';
  for (const item of raw.split(',')) {
    let p = item.trim();
    if (!p) continue;
    if (isWin) p = p.replace(/\\/g, '/');
    extra.push(p);
  }
  return [replaceDefaults ? extra : [...DEFAULT_SESSION_PATHS, ...extra], 'env'];
}

function resolveRuntimePolicy(warnings, errors) {
  const sources = {};
  const [redactSecrets, sRedact] = parsePolicyOptOutBool('GITEA_REDACT_SECRETS');
  sources.redact_secrets = sRedact;
  const [blockSensitivePaths, sBlock] = parsePolicyOptOutBool('GITEA_BLOCK_SENSITIVE_PATHS');
  sources.block_sensitive_paths = sBlock;
  const [compactToolDesc, sCompact] = parsePolicyOptInBool('GITEA_COMPACT_TOOL_DESC');
  sources.compact_tool_desc = sCompact;

  const [maxResults, sMaxRes] = parsePolicyPosInt(warnings, 'GITEA_MAX_RESULTS', 'GITQ_MAX_RESULTS', 200, 1000);
  sources.max_results = sMaxRes;
  const [maxSearchBytes, sMaxSearch] = parsePolicyPosInt(warnings, 'GITEA_MAX_SEARCH_BYTES', 'GITQ_MAX_SEARCH_BYTES', 131072);
  sources.max_search_bytes = sMaxSearch;
  const [maxLineBytes, sMaxLine] = parsePolicyPosInt(warnings, 'GITEA_MAX_LINE_BYTES', 'GITQ_MAX_LINE_BYTES', 2000);
  const maxLineKey = process.env.GITEA_MAX_LINE_BYTES ? 'GITEA_MAX_LINE_BYTES' : (process.env.GITQ_MAX_LINE_BYTES ? 'GITQ_MAX_LINE_BYTES' : '');
  if (maxLineKey && sMaxLine === 'env' && maxLineBytes < 200) errors.push('invalid env ' + maxLineKey + ': must be at least 200 bytes');
  sources.max_line_bytes = sMaxLine;
  const [maxReadBytes, sMaxRead] = parsePolicyPosInt(warnings, 'GITEA_MAX_READ_BYTES', 'GITQ_MAX_READ_BYTES', 60000);
  sources.max_read_bytes = sMaxRead;
  const [readDefaultLines, sReadLines] = parsePolicyPosInt(warnings, 'GITEA_READ_DEFAULT_LINES', 'GITQ_READ_DEFAULT_LINES', 400);
  sources.read_default_lines = sReadLines;
  const [maxBlobBytes, sMaxBlob] = parsePolicyPosInt(warnings, 'GITEA_MAX_BLOB_BYTES', null, 33554432);
  sources.max_blob_bytes = sMaxBlob;
  const [maxChildOutputBytes, sMaxChild] = parsePolicyPosInt(warnings, 'GITEA_MAX_CHILD_OUTPUT_BYTES', null, 67108864);
  sources.max_child_output_bytes = sMaxChild;
  const [maxConcurrency, sMaxConc] = parsePolicyPosInt(warnings, 'GITEA_MAX_CONCURRENCY', null, 4, 64);
  sources.max_concurrency = sMaxConc;
  const [syncTimeoutSec, sSyncTimeout] = parsePolicyPosNumber(warnings, 'GITEA_SYNC_TIMEOUT', 900);
  sources.sync_timeout_sec = sSyncTimeout;

  const [indexExts, sIndexExts] = resolveEffectiveIndexExts(blockSensitivePaths);
  sources.index_exts = sIndexExts;
  const [sessionPaths, sSessionPaths] = resolveEffectiveSessionPaths();
  sources.session_paths = sSessionPaths;
  const excludeRepos = splitCsv(process.env.GITEA_EXCLUDE_REPOS);
  sources.exclude_repos = excludeRepos.length > 0 ? 'env' : 'default';

  const rawAllowPrimary = process.env.GITEA_ALLOW_NO_JIEBA;
  const effAllowRaw = (rawAllowPrimary !== undefined && rawAllowPrimary !== '')
    ? rawAllowPrimary
    : (process.env.GITQ_ALLOW_NO_JIEBA || '');
  const allowNoJieba = effAllowRaw === '1';
  sources.allow_no_jieba = effAllowRaw !== '' ? 'env' : 'default';
  const [perfLogEnabled, sPerfLog] = parsePolicyOptOutBool('GITEA_PERF_LOG');
  sources.perf_log_enabled = sPerfLog;

  const auditRaw = (process.env.GITEA_AUDIT_LOG || '').trim();
  const auditLogEnabled = auditRaw ? !DISABLED_POLICY_VALUES.has(auditRaw.toLowerCase()) : false;
  sources.audit_log_enabled = auditRaw ? 'env' : 'default';
  const [auditIncludeQuery, sAuditQuery] = parsePolicyOptInBool('GITEA_AUDIT_INCLUDE_QUERY');
  sources.audit_include_query = sAuditQuery;

  return {
    redact_secrets: redactSecrets,
    block_sensitive_paths: blockSensitivePaths,
    compact_tool_desc: compactToolDesc,
    max_results: maxResults,
    max_search_bytes: maxSearchBytes,
    max_line_bytes: maxLineBytes,
    max_read_bytes: maxReadBytes,
    read_default_lines: readDefaultLines,
    max_blob_bytes: maxBlobBytes,
    max_child_output_bytes: maxChildOutputBytes,
    max_concurrency: maxConcurrency,
    sync_timeout_sec: syncTimeoutSec,
    index_exts: indexExts,
    session_paths: sessionPaths,
    exclude_repos: excludeRepos,
    allow_no_jieba: allowNoJieba,
    perf_log_enabled: perfLogEnabled,
    audit_log_enabled: auditLogEnabled,
    audit_include_query: auditIncludeQuery,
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

  const absMirrorRoot = path.resolve(String(resolvedRoot).replace(/^~(?=$|[\\/])/, os.homedir()));
  const gitea = resolveGiteaConnection(loaded.data, loaded.source, absMirrorRoot, errors);
  const vector = resolveVectorConfig(loaded.data, loaded.source, errors);
  const runtimePolicy = resolveRuntimePolicy(warnings, errors);

  return {
    mirror_root: absMirrorRoot,
    owners: resolvedOwners,
    sources: { mirror_root: rootSource, owners: ownersSource },
    config_path: loaded.path,
    valid: errors.length === 0,
    errors,
    warnings,
    gitea,
    vector,
    runtime_policy: runtimePolicy,
  };
}
