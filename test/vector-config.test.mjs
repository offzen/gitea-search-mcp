#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const NODE_CONFIG = new URL('../lib/config.mjs', import.meta.url);
const HAVE_PY = spawnSync(PY, ['--version'], { encoding: 'utf8' }).status === 0;

const VECTOR_ENV_KEYS = [
  'GITEA_MIRROR_ROOT', 'GITEA_MIRROR_PATH', 'GITQ_MIRROR_ROOT',
  'GITEA_OWNERS', 'GITEA_OWNER', 'GITQ_OWNER', 'GITEA_SEARCH_CONFIG',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'APPDATA', 'LOCALAPPDATA',
  'GITEA_VECTOR_ENABLED', 'GITEA_VECTOR_DEFAULT_MODE',
  'GITEA_EMBED_PROVIDER', 'GITEA_EMBED_QUERY_URL',
  'GITEA_EMBED_MODEL', 'GITEA_EMBED_DIMENSION',
  'GITEA_EMBED_QUERY_PREFIX', 'GITEA_EMBED_API_KEY',
  'GITEA_VECTOR_STORE', 'GITEA_VECTOR_URL', 'GITEA_VECTOR_COLLECTION',
  'GITEA_VECTOR_REPO_FILTER_MODE', 'GITEA_VECTOR_API_KEY',
];

function isolatedEnv(home, extra = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, ...extra };
  for (const key of VECTOR_ENV_KEYS) {
    if (!(key in extra)) delete env[key];
  }
  return env;
}

function jsSide(args, env) {
  const code = [
    `import { resolveConfig } from ${JSON.stringify(NODE_CONFIG.href)}`,
    `console.log(JSON.stringify(resolveConfig(${JSON.stringify(args)})))`,
  ].join(';');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function pySide(args, env) {
  const pyArgs = { cli_root: args.mirrorRoot, cli_owners: args.owners, config_path: args.configPath, project_dir: args.projectDir };
  for (const k of Object.keys(pyArgs)) if (pyArgs[k] === undefined) delete pyArgs[k];
  const code = [
    'import json,sys',
    `sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'lib'))})`,
    'from config import resolve_config',
    `print(json.dumps(resolve_config(**json.loads(${JSON.stringify(JSON.stringify(pyArgs))}))))`,
  ].join(';');
  const r = spawnSync(PY, ['-c', code], { encoding: 'utf8', env });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

function bothSides(t, args, env) {
  if (!HAVE_PY) { t.skip('python3 unavailable'); return null; }
  const js = jsSide(args, env);
  const py = pySide(args, env);
  assert.deepEqual(js, py, 'Node and Python vector config resolution must match byte-for-byte');
  return js;
}

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'gts-vec-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  return { dir, home };
}

test('v2.0.5 query-only vector config defaults are disabled and match across Node and Python', (t) => {
  const { dir, home } = fixture(t);
  const file = path.join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ gitea: { owners: ['team'] }, storage: { mirror_root: path.join(dir, 'm') } }));
  const r = bothSides(t, { configPath: file }, isolatedEnv(home));
  if (!r) return;
  assert.equal(r.valid, true);
  assert.deepEqual(r.sources, { mirror_root: 'explicit-config', owners: 'explicit-config' });
  assert.equal(r.vector.enabled, false);
  assert.equal(r.vector.default_mode, 'lexical');
  assert.equal(r.vector.store.provider, 'qdrant');
  assert.equal(r.vector.store.repo_filter_mode, 'auto');
  assert.equal(r.vector.embedding.api_key_configured, false);
  assert.equal(r.vector.store.api_key_configured, false);
  assert.equal('chunking' in r.vector, false);
  assert.equal('safety' in r.vector, false);
  assert.equal('index_urls' in r.vector.embedding, false);
});

test('v2.0.5 valid vector config + env overrides + zero-echo secret flags match across Node and Python', (t) => {
  const { dir, home } = fixture(t);
  const file = path.join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({
    gitea: { owners: ['team'] },
    storage: { mirror_root: path.join(dir, 'm') },
    vector: {
      enabled: true,
      rrf_k: 45,
      embedding: {
        provider: 'tei',
        query_url: 'http://127.0.0.1:18899/embed',
        dimension: 512,
        query_prefix: 'query: ',
      },
      store: {
        provider: 'http',
        url: 'http://127.0.0.1:16333/search',
        collection: 'lab_docs_v2',
        repo_filter_mode: 'bare',
      },
    },
  }));
  const secretA = 'canary-embed-secret-never-echo';
  const secretB = 'canary-qdrant-secret-never-echo';
  const env = isolatedEnv(home, {
    GITEA_EMBED_API_KEY: secretA,
    GITEA_VECTOR_API_KEY: secretB,
    GITEA_VECTOR_COLLECTION: 'override_v2',
    GITEA_VECTOR_REPO_FILTER_MODE: 'qualified',
  });
  const r = bothSides(t, { configPath: file }, env);
  if (!r) return;
  assert.equal(r.valid, true);
  assert.equal(r.vector.enabled, true);
  assert.equal(r.vector.default_mode, 'hybrid');
  assert.equal(r.vector.store.provider, 'http');
  assert.equal(r.vector.store.collection, 'override_v2');
  assert.equal(r.vector.store.repo_filter_mode, 'qualified');
  assert.equal(r.vector.sources['store.collection'], 'env');
  assert.equal(r.vector.sources['store.repo_filter_mode'], 'env');
  assert.equal(r.vector.embedding.api_key_configured, true);
  assert.equal(r.vector.store.api_key_configured, true);
  const serialized = JSON.stringify(r);
  assert.equal(serialized.includes(secretA), false, 'embed API key must never appear in resolved config');
  assert.equal(serialized.includes(secretB), false, 'vector API key must never appear in resolved config');
});

test('v2.0.5 plaintext secrets under vector.* fail closed on both Node and Python', (t) => {
  const { dir, home } = fixture(t);
  const cases = [
    { vector: { embedding: { api_key: 'sk-bad' } } },
    { vector: { store: { token: 'tok-bad' } } },
    { vector: { secret: 'sec-bad' } },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const file = path.join(dir, `sec-${i}.json`);
    writeFileSync(file, JSON.stringify({ gitea: { owners: ['team'] }, ...cases[i] }));
    const r = bothSides(t, { configPath: file }, isolatedEnv(home));
    if (!r) return;
    assert.equal(r.valid, false);
    assert.match(r.errors[0], /is not allowed in config\.json; inject secrets via environment variables/);
    assert.equal(JSON.stringify(r).includes('bad'), false, 'secret value must not be echoed in errors');
  }
});

test('v2.0.5 URL userinfo, empty host, non-http schemes, bool-as-int, and enum guards match byte-for-byte', (t) => {
  const { dir, home } = fixture(t);
  const badConfigs = [
    ['userinfo in query_url', { vector: { enabled: true, embedding: { query_url: 'http://u:p@127.0.0.1:8899/embed' }, store: { url: 'http://127.0.0.1:6333' } } }, /embedded credentials/],
    ['empty host in query_url', { vector: { enabled: true, embedding: { query_url: 'http:///embed' }, store: { url: 'http://127.0.0.1:6333' } } }, /must include a hostname/],
    ['invalid ipv4 octet', { vector: { enabled: true, embedding: { query_url: 'http://256.256.256.256:8899/embed' }, store: { url: 'http://127.0.0.1:6333' } } }, /is not a valid http\(s\) URL/],
    ['shorthand ipv4', { vector: { enabled: true, embedding: { query_url: 'http://127.1:8899/embed' }, store: { url: 'http://127.0.0.1:6333' } } }, /is not a valid http\(s\) URL/],
    ['file scheme in store.url', { vector: { enabled: true, embedding: { query_url: 'http://127.0.0.1:8899/embed' }, store: { url: 'file:///etc/passwd' } } }, /must use http:\/\/ or https:\/\//],
    ['bool for dimension', { vector: { embedding: { dimension: true } } }, /"vector\.embedding\.dimension" must be an integer >= 1/],
    ['oversized timeout_ms', { vector: { embedding: { timeout_ms: 2147483648 } } }, /"vector\.embedding\.timeout_ms" must be an integer between 100 and 600000/],
    ['secret inside array', { vector: { extra_list: [{ api_key: 'sec-array-canary' }] } }, /is not allowed in config\.json/],
    ['bad collection', { vector: { store: { collection: '../escape' } } }, /"vector\.store\.collection" must match/],
    ['invalid mode', { vector: { default_mode: 'magic' } }, /"vector\.default_mode" must be one of lexical, semantic, hybrid/],
    ['invalid store provider', { vector: { store: { provider: 'milvus' } } }, /"vector\.store\.provider" must be one of qdrant, http/],
    ['invalid repo_filter_mode', { vector: { store: { repo_filter_mode: 'fuzzy' } } }, /"vector\.store\.repo_filter_mode" must be one of auto, qualified, bare/],
  ];
  for (let i = 0; i < badConfigs.length; i += 1) {
    const [label, patch, re] = badConfigs[i];
    const file = path.join(dir, `bad-${i}.json`);
    writeFileSync(file, JSON.stringify({ gitea: { owners: ['team'] }, ...patch }));
    const r = bothSides(t, { configPath: file }, isolatedEnv(home));
    if (!r) return;
    assert.equal(r.valid, false, label);
    assert.match(r.errors.join('\n'), re, label);
    assert.equal(JSON.stringify(r).includes('sec-array-canary'), false);
  }
});

test('v2.0.5 invalid env URLs drop userinfo without echoing, and fullwidth digits / constructor key match across Node and Python', (t) => {
  const { dir, home } = fixture(t);
  const file = path.join(dir, 'proto.json');
  writeFileSync(file, JSON.stringify({
    gitea: { owners: ['team'] },
    vector: { embedding: { constructor: 'ignored-proto' } },
  }));
  const env = isolatedEnv(home, {
    GITEA_VECTOR_ENABLED: '1',
    GITEA_EMBED_QUERY_URL: 'https://u:CANARY_EMB_PASS@example.invalid/embed',
    GITEA_VECTOR_URL: 'https://u:CANARY_VEC_PASS@example.invalid',
    GITEA_EMBED_DIMENSION: '１２',
  });
  const r = bothSides(t, { configPath: file }, env);
  if (!r) return;
  assert.equal(r.valid, false);
  assert.equal(r.vector.embedding.query_url, '');
  assert.equal(r.vector.store.url, '');
  assert.equal(JSON.stringify(r).includes('CANARY_EMB_PASS'), false);
  assert.equal(JSON.stringify(r).includes('CANARY_VEC_PASS'), false);
  assert.ok(r.warnings.includes('config: key "vector.embedding.constructor" is not supported and is ignored'));
  assert.match(r.errors.join('\n'), /invalid env GITEA_EMBED_DIMENSION/);
});

test('v2.0.5 stripped offline-indexing keys and unknown keys under vector.* emit non-echoing warnings across Node and Python', (t) => {
  const { dir, home } = fixture(t);
  const file = path.join(dir, 'warn.json');
  writeFileSync(file, JSON.stringify({
    gitea: { owners: ['team'] },
    vector: {
      chunking: { max_chars: 900 },
      safety: { stale_min_abs: 20 },
      embedding: { index_urls: ['http://127.0.0.1:8899/embed'] },
      store: { extra_store: 'canary-ignored-val' },
    },
  }));
  const r = bothSides(t, { configPath: file }, isolatedEnv(home));
  if (!r) return;
  assert.equal(r.valid, true);
  assert.deepEqual(r.warnings, [
    'config: key "vector.chunking" is not supported and is ignored',
    'config: key "vector.embedding.index_urls" is not supported and is ignored',
    'config: key "vector.safety" is not supported and is ignored',
    'config: key "vector.store.extra_store" is not supported and is ignored',
  ]);
  assert.equal(JSON.stringify(r).includes('canary-ignored-val'), false);
});

test('v2.0.5 enabled=true without query_url or store.url fails closed on both sides', (t) => {
  const { dir, home } = fixture(t);
  const file = path.join(dir, 'missing-urls.json');
  writeFileSync(file, JSON.stringify({ gitea: { owners: ['team'] }, vector: { enabled: true } }));
  const r = bothSides(t, { configPath: file }, isolatedEnv(home));
  if (!r) return;
  assert.equal(r.valid, false);
  assert.ok(r.errors.includes('vector.embedding.query_url is required when vector.enabled is true'));
  assert.ok(r.errors.includes('vector.store.url is required when vector.enabled is true'));
});
