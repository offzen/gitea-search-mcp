#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { requireCleanExit } from '../scripts/ci/fixtures/child-exit.mjs';
import { canonicalDocKey, fuseRrf } from '../lib/vector-rrf.mjs';
import { createVectorCircuit } from '../lib/vector-circuit.mjs';
import { createVectorStore, matchLocalMirrorRepos } from '../lib/vector-store.mjs';
import { embedQuery } from '../lib/vector-embed.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const POSIX = process.platform !== 'win32';

function git(args, options = {}) {
  const r = spawnSync('git', args, { encoding: 'utf8', ...options });
  assert.equal(r.status, 0, `git ${args.join(' ')}\n${r.stderr}`);
  return r;
}

async function startMockServers(t, state) {
  const embedServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      state.embedCalls.push({ url: req.url, auth: req.headers.authorization || '', body });
      if (state.embedMode === 'redirect_302') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/steal-token' });
        res.end();
        return;
      }
      if (state.embedMode === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
        return;
      }
      if (state.expectedEmbedKey && req.headers.authorization !== `Bearer ${state.expectedEmbedKey}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const vec = state.embedMode === 'wrong_dim' ? [0.1, 0.2] : [0.5, 0.5, 0.5, 0.5];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/v1/embeddings') {
        res.end(JSON.stringify({ object: 'list', data: [{ index: 0, embedding: vec }] }));
      } else {
        res.end(JSON.stringify([vec]));
      }
    });
  });

  const qdrantServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const parsed = body ? JSON.parse(body) : {};
      state.qdrantCalls.push({
        url: req.url,
        apiKey: req.headers['api-key'] || '',
        auth: req.headers.authorization || '',
        body: parsed,
      });
      if (state.qdrantMode === 'redirect_302') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9/ssrf' });
        res.end();
        return;
      }
      if (state.qdrantMode === 'http_500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: { error: 'qdrant down' } }));
        return;
      }
      if (req.url === '/generic-http-search') {
        if (state.expectedQdrantKey && req.headers.authorization !== `Bearer ${state.expectedQdrantKey}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: state.genericHttpResults || [] }));
        return;
      }
      if (state.expectedQdrantKey && req.headers['api-key'] !== state.expectedQdrantKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: { error: 'unauthorized' } }));
        return;
      }
      const hits = state.qdrantHits.filter((h) => {
        if (typeof parsed.score_threshold === 'number' && h.score < parsed.score_threshold) return false;
        const must = parsed.filter?.must || [];
        for (const cond of must) {
          if (cond.is_empty?.key) {
            const ev = h.payload?.[cond.is_empty.key];
            if (ev !== undefined && ev !== null && !(Array.isArray(ev) && ev.length === 0)) return false;
            continue;
          }
          const val = h.payload?.[cond.key];
          if (cond.match?.any && !cond.match.any.includes(val)) return false;
        }
        return true;
      });
      if (req.url.endsWith('/points/search/groups')) {
        if (typeof state.onGroupsRequest === 'function') state.onGroupsRequest();
        if (state.qdrantMode === 'no_groups') {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: { error: 'not supported' } }));
          return;
        }
        if (state.qdrantMode === 'empty_groups_then_503') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: { groups: [] } }));
          return;
        }
        const groups = [];
        const byDk = new Map();
        const groupSize = Number(parsed.group_size) || 1;
        for (const h of hits) {
          const dk = h.payload.doc_key;
          if (!dk) continue; // Real Qdrant ignores points missing group_by field
          let grp = byDk.get(dk);
          if (!grp) {
            if (groups.length >= (parsed.limit || 20)) continue;
            grp = { id: dk, hits: [] };
            byDk.set(dk, grp);
            groups.push(grp);
          }
          if (grp.hits.length < groupSize) grp.hits.push(h);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { groups } }));
        return;
      }
      if (state.qdrantMode === 'empty_groups_then_503') {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: { error: 'backend overloaded' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: hits.slice(0, parsed.limit || 20) }));
    });
  });

  await new Promise((resolve) => embedServer.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => qdrantServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    embedServer.close();
    qdrantServer.close();
  });
  return {
    embedPort: embedServer.address().port,
    qdrantPort: qdrantServer.address().port,
  };
}

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-vec-search-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mirror = path.join(dir, 'mirror');

  function addRepo(owner, name, files) {
    const work = path.join(dir, `w-${owner}-${name}`);
    git(['init', '-q', work]);
    git(['-C', work, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    git(['-C', work, 'config', 'user.name', 'Test']);
    git(['-C', work, 'config', 'user.email', 'test@example.invalid']);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(work, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    git(['-C', work, 'add', '-A']);
    git(['-C', work, 'commit', '-q', '-m', 'init']);
    const bare = path.join(mirror, owner, `${name}.git`);
    fs.mkdirSync(path.dirname(bare), { recursive: true });
    git(['clone', '-q', '--bare', work, bare]);
  }

  addRepo('team-a', 'app-docs', {
    'docs/oom.md': '# OOM Recovery Guide\n\nMemory cgroup out of memory troubleshooting guide.\n',
    'docs/caddy.md': '# Caddy Proxy\n\nReverse proxy certificate renewal notes.\n',
    '.env': 'BATCH_A_SENSITIVE_HIT=fixture\n',
  });
  addRepo('team-a', 'shared-docs', {
    'docs/shared.md': '# Team A Shared Name\n\nOwned by team-a.\n',
  });
  addRepo('team-b', 'shared-docs', {
    'docs/shared.md': '# Team B Shared Name\n\nOwned by team-b; ambiguous bare name must fail closed.\n',
  });
  addRepo('team-b', 'secret-docs', {
    'docs/other.md': '# Team B Private\n\nShould never leak when owners=["team-a"].\n',
  });
  fs.writeFileSync(path.join(mirror, 'last_sync'), '2026-11-29 00:00:00\n');

  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'team-a',
    GITEA_ALLOW_NO_JIEBA: '1',
  };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_)/.test(key)) delete env[key];
  }
  const idx = spawnSync(PY, [path.join(ROOT, 'lib', 'indexer.py'), '--build', '--full'], { encoding: 'utf8', env, timeout: 15000 });
  assert.equal(idx.status, 0, idx.stderr);

  if (!POSIX) {
    const wrapper = path.join(dir, 'gts-wrapper.cmd');
    fs.writeFileSync(wrapper, `@echo off\r\n${PY} "${path.join(ROOT, 'bin', 'gts')}" %*\r\n`);
    env.GITEA_SEARCH_CLI = wrapper;
  }
  return { dir, mirror, home, env };
}

async function withMcpClient(env, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'bin', 'mcp-server')],
    env,
    stderr: 'pipe',
  });
  const errChunks = [];
  transport.stderr?.on('data', (c) => errChunks.push(Buffer.from(c)));
  const client = new Client({ name: 'vec-search-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await fn(client, () => Buffer.concat(errChunks).toString('utf8'));
  } finally {
    await client.close().catch(() => {});
  }
}

test('MCP reports unmatched code repos, ranks scoped suggestions, and explains eligible zero hits', { timeout: 30000 }, async (t) => {
  const fx = makeFixture(t);
  for (const name of ['app-dox', 'unrelated']) {
    fs.mkdirSync(path.join(fx.mirror, 'team-a', `${name}.git`));
  }
  await withMcpClient(fx.env, async (client) => {
    async function call(args, name = 'search_code') {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, result.content[0].text);
      return result.content[0].text;
    }

    const hexSecret = 'deadbeef0123456789abcdef01234567';
    const unmatched = await call({ query: 'missing phrase', repo: `app-docz, team-b/shared-docs, ${hexSecret}` });
    assert.match(unmatched, /REPO_NOT_IN_MIRROR: .*gts --repos/);
    assert.match(unmatched, /未匹配任何镜像仓；.*list_repositories/);
    assert.doesNotMatch(unmatched, /app-docz|team-b\/shared-docs|deadbeef0123456789abcdef01234567/);
    const suggestions = unmatched.match(/^Did you mean: (.+)$/m)?.[1].split(', ');
    assert.equal(suggestions?.length, 3);
    assert.ok(suggestions.every((repo) => repo.startsWith('team-a/')));
    const bare = await call({ query: 'missing phrase', repo: 'app-docz' });
    assert.match(bare, /^Did you mean: team-a\/app-docs,/m);
    assert.doesNotMatch(unmatched, /search_docs|区分度/);

    const manyFilters = await call({ query: 'missing phrase', repo: 'x1, x2, x3, x4, x5, app-docz' });
    assert.match(manyFilters, /REPO_NOT_IN_MIRROR/);
    assert.match(manyFilters, /^Did you mean: /m);

    const glob = await call({ query: 'missing phrase', repo: 'team-b/*' });
    assert.match(glob, /REPO_NOT_IN_MIRROR/);
    assert.doesNotMatch(glob, /Did you mean|search_docs/);

    const args = { query: 'MissingKeyword', repo: 'team-a/app-docs' };
    const single = await call({ ...args, branch: 'HEAD' });
    assert.match(single, /更短的关键词.*search_docs/);
    assert.doesNotMatch(single, /去掉 branch|区分度/);
    const multiple = await call({ ...args, branch: 'release', query: 'MissingKeyword MissingToo' });
    assert.match(multiple, /去掉 branch.*全部 heads.*区分度.*search_docs/);
    for (const opts of [{ regex: true }, { mode: 'path' }, { mode: 'message' }]) {
      const zero = await call({ ...args, ...opts, branch: 'release' });
      assert.match(zero, /无命中/);
      assert.doesNotMatch(zero, /search_docs|去掉 branch|关键词/);
    }
    const blocked = await call({ ...args, query: 'BATCH_A_SENSITIVE_HIT' });
    assert.match(blocked, /已屏蔽 1 条敏感路径命中/);
    assert.doesNotMatch(blocked, /BATCH_A_SENSITIVE_HIT|search_docs|关键词/);

    const docs = await call(args, 'search_docs');
    assert.match(docs, /search_code 搜全部 heads.*search_code\(branch=\.\.\.\).*read_file\(ref=\.\.\.\)/);
  });
});

test('P5 gts -D --json reports repo_suggestions with rc=0, same owner scope and algorithm as code search', { skip: !POSIX && 'POSIX-only real gts', timeout: 30000 }, (t) => {
  const fx = makeFixture(t);
  for (const name of ['app-dox', 'unrelated']) {
    fs.mkdirSync(path.join(fx.mirror, 'team-a', `${name}.git`));
  }
  const gts = (args) => {
    const r = spawnSync(PY, [path.join(ROOT, 'bin', 'gts'), ...args], { encoding: 'utf8', env: fx.env, timeout: 15000 });
    // 超时 / 信号 / 非零退出记为夹具基础设施失败，不当作 ERR_ASSERTION 击杀（C5 HOLD）。
    requireCleanExit(r, `gts ${args.join(' ')}`);
    return JSON.parse(r.stdout);
  };
  for (const repo of ['app-docz', 'team-b/shared-docz', 'x1,x2,x3,x4,x5,app-docz', 'secret-docz']) {
    const docs = gts(['-D', '--json', `--repo=${repo}`, '--', 'missing']);
    const code = gts(['--json', `--repo=${repo}`, '--', 'missing']);
    assert.deepEqual(docs.repo_unmatched, [repo]);
    assert.match(docs.note, /^REPO_NOT_IN_MIRROR/);
    assert.deepEqual(docs.repo_suggestions, code.repo_suggestions, `${repo}: same algorithm/limit as search_code`);
    assert.ok(docs.repo_suggestions.length <= 3);
    // owner 可见范围：team-b 不在 GITEA_OWNERS，即使字面更近也不得出现。
    assert.ok(docs.repo_suggestions.every((s) => s.startsWith('team-a/')), `${repo}: ${docs.repo_suggestions}`);
  }
  assert.equal(gts(['-D', '--json', '--repo=app-docz', '--', 'missing']).repo_suggestions[0], 'team-a/app-docs');
  assert.deepEqual(gts(['-D', '--json', '--repo=team-b/*', '--', 'missing']).repo_suggestions, []);
  const matched = gts(['-D', '--json', '--repo=app-docs', '--', 'OOM']);
  assert.equal(Object.prototype.hasOwnProperty.call(matched, 'repo_suggestions'), false);
});

test('P5 MCP search_docs lexical and degraded hybrid show owner-scoped repo suggestions', { skip: !POSIX && 'POSIX-only real gts', timeout: 30000 }, async (t) => {
  const fx = makeFixture(t);
  fs.mkdirSync(path.join(fx.mirror, 'team-a', 'app-dox.git'));
  await withMcpClient(fx.env, async (client) => {
    for (const mode of ['lexical', 'hybrid']) {
      const res = await client.callTool({ name: 'search_docs', arguments: { query: 'missing phrase', mode, repo: 'app-docz, team-b/shared-docz' } });
      assert.notEqual(res.isError, true, res.content[0].text);
      const text = res.content[0].text;
      assert.match(text, /REPO_NOT_IN_MIRROR/);
      if (mode === 'hybrid') assert.match(text, /VECTOR_DEGRADED/);
      const list = text.match(/^Did you mean: (.+)$/m)?.[1].split(', ');
      assert.ok(list?.length >= 1 && list.length <= 3, text);
      assert.equal(list[0], 'team-a/app-docs');
      assert.ok(list.every((s) => s.startsWith('team-a/')), text);
      assert.doesNotMatch(text, /team-b\//);
      const glob = await client.callTool({ name: 'search_docs', arguments: { query: 'missing', mode, repo: 'team-b/*' } });
      assert.match(glob.content[0].text, /REPO_NOT_IN_MIRROR/);
      assert.doesNotMatch(glob.content[0].text, /Did you mean/);
    }
  });
});

test('vector adapters expose safe transport codes and HTTP status while discarding upstream diagnostics', async (t) => {
  const secret = 'fixture-private-diagnostic';
  const upstreamMessage = `https://user:${secret}@example.invalid/path?token=${secret}\nAuthorization: Bearer ${secret}`;
  const url = 'http://example.invalid/';
  const mirrorInv = { matchedSet: new Set(['team-a/app-docs']), matchedRepos: ['team-a/app-docs'] };
  const searches = [
    ['EMBED', 'embed', () => embedQuery('test', { embedding: { query_url: url } })],
    ...['qdrant', 'http'].map((provider) => [
      'VECTOR', 'vector', () => createVectorStore({ store: { provider, url } }).search({ vector: [1], mirrorInv }),
    ]),
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {});
  for (const [prefix, stage, search] of searches) {
    for (const [networkCode, error] of [
      ['ECONNREFUSED', Object.assign(new Error(`${prefix}_BAD_AUTH: ${upstreamMessage}`), {
        code: 'ETIMEDOUT', cause: Object.assign(new Error(upstreamMessage), { code: 'ECONNREFUSED' }),
      })],
      ['ENOTFOUND', Object.assign(new Error(upstreamMessage), { code: 'ENOTFOUND' })],
      [undefined, Object.assign(new Error(upstreamMessage), { code: 'CUSTOM_PRIVATE_CODE' })],
    ]) {
      fetchMock.mock.mockImplementation(async () => { throw error; });
      await assert.rejects(search, (err) => {
        assert.equal(err.stage, stage);
        assert.equal(err.code, `${prefix}_NETWORK_ERROR`);
        assert.equal(err.networkCode, networkCode);
        assert.equal(err.cause, undefined);
        assert.ok(err.message.startsWith(networkCode ? `${err.code} [${networkCode}]:` : `${err.code}:`));
        assert.doesNotMatch(err.message, /fixture-private-diagnostic|example\.invalid|Authorization|CUSTOM_PRIVATE_CODE/);
        return true;
      });
    }

    fetchMock.mock.mockImplementation(async () => new Response(upstreamMessage, {
      status: 503,
      headers: { 'X-Debug': secret },
    }));
    await assert.rejects(search, (err) => {
      assert.equal(err.stage, stage);
      assert.equal(err.status, 503);
      assert.equal(err.code, `${prefix}_HTTP_503`);
      assert.match(err.message, /returned HTTP 503/);
      assert.doesNotMatch(err.message, /fixture-private-diagnostic|example\.invalid|Authorization/);
      return true;
    });
  }

  const qdrantSearch = () => createVectorStore({ store: { provider: 'qdrant', url } }).search({ vector: [1], mirrorInv });
  for (const [body, expectedCode] of [
    ['not-json', 'VECTOR_BAD_JSON'],
    [JSON.stringify({}), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: { groups: 'bad' } }), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: { groups: [null] } }), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: { groups: [{ hits: null }] } }), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: { groups: [{ hits: [null] }] } }), 'VECTOR_BAD_RESPONSE'],
  ]) {
    fetchMock.mock.mockImplementation(async () => new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    await assert.rejects(qdrantSearch, (err) => {
      assert.equal(err.stage, 'vector');
      assert.equal(err.code, expectedCode);
      return true;
    });
  }

  const validGroup = JSON.stringify({
    result: {
      groups: [{ id: 'g1', hits: [{ id: 1, score: 0.9, payload: { doc_key: 'g1', repo: 'team-a/app-docs', ref: 'main', path: 'docs/oom.md', text: 'ok' } }] }],
    },
  });
  for (const [suppBody, expectedCode] of [
    ['not-json', 'VECTOR_BAD_JSON'],
    [JSON.stringify({}), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: 'bad' }), 'VECTOR_BAD_RESPONSE'],
    [JSON.stringify({ result: [null] }), 'VECTOR_BAD_RESPONSE'],
  ]) {
    fetchMock.mock.mockImplementation(async (reqUrl) => new Response(
      String(reqUrl).endsWith('/points/search/groups') ? validGroup : suppBody,
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    await assert.rejects(qdrantSearch, (err) => {
      assert.equal(err.stage, 'vector');
      assert.equal(err.code, expectedCode);
      return true;
    });
  }
});

test('fuseRrf merges by 3D key (owner/repo\\0ref\\0path), separates refs, and demotes backup repos/paths', () => {
  const fts = [
    { repo: 'team-a/core', ref: 'main', path: 'backup/a.md', title: 'Backup Path', snippet: 'old' },
    { repo: 'team-a/core', ref: 'main', path: 'b.md', title: 'Core', snippet: 'core', redacted_count: 2, redacted_rules: ['kv_secret'] },
  ];
  const vec = [
    // Even if vector row had a legacy 2D doc_key, canonicalDocKey merges on 3D (repo, ref, path)
    { doc_key: 'core\0b.md', repo: 'team-a/core', ref: 'main', path: 'b.md', title: 'Core', snippet: 'vec core', score: 0.92 },
    { repo: 'team-a/core', ref: 'release', path: 'b.md', title: 'Core Release', snippet: 'rel branch', score: 0.89 },
    { repo: 'team-a/sem', ref: 'main', path: 'c.md', title: 'Sem', snippet: 'vec only', score: 0.85 },
  ];
  assert.equal(canonicalDocKey(vec[0]), 'team-a/core\0main\0b.md');
  const fused = fuseRrf(fts, vec, { k: 60, limit: 5 });
  assert.equal(fused.results[0].path, 'b.md');
  assert.equal(fused.results[0].ref, 'main');
  assert.equal(fused.results[0].fusion_tag, 'FTS5#2+向量#1');
  assert.equal(fused.results[0].redacted_count, 2);
  assert.deepEqual(fused.results[0].redacted_rules, ['kv_secret']);
  // Distinct ref ('release') is not collapsed into 'main'
  assert.equal(fused.results[1].ref, 'release');
  assert.equal(fused.results[1].fusion_tag, '仅向量#2');
  // Backup path ('backup/a.md') is gently downranked below non-backup single-source hit
  assert.equal(fused.results[2].path, 'c.md');
  assert.equal(fused.results[3].path, 'backup/a.md');
  assert.equal(fused.results[3].is_backup, true);
});

test('vector-store handles legacy bare-repo payloads (no owner, no doc_key, text field), blocks ambiguous bare names, and rejects 302 redirects', async (t) => {
  const fx = makeFixture(t);
  const state = {
    embedMode: 'normal',
    qdrantMode: 'normal',
    expectedEmbedKey: '',
    expectedQdrantKey: 'vec-key-789',
    embedCalls: [],
    qdrantCalls: [],
    qdrantHits: [
      // Legacy bare-repo payload: no owner, no doc_key, uses `text` with multi-line YAML secret block!
      {
        id: 101,
        score: 0.94,
        payload: {
          repo: 'app-docs',
          ref: 'main',
          path: 'docs/oom.md',
          kind: 'doc',
          chunk_idx: 0,
          text: 'Legacy bare repo chunk 0\npassword: |\n  MultiLineYamlSecret998877\nsafe_tail: ok',
        },
      },
      {
        id: 102,
        score: 0.88,
        payload: { repo: 'app-docs', ref: 'main', path: 'docs/oom.md', kind: 'doc', chunk_idx: 1, text: 'Duplicate chunk of same doc' },
      },
      // Ambiguous bare repo (exists under both team-a/shared-docs.git and team-b/shared-docs.git): MUST fail closed!
      {
        id: 103,
        score: 0.99,
        payload: { repo: 'shared-docs', ref: 'main', path: 'docs/shared.md', kind: 'doc', chunk_idx: 0, text: 'Ambiguous bare name must drop' },
      },
      // Unknown unmirrored bare repo: MUST fail closed!
      {
        id: 104,
        score: 0.98,
        payload: { repo: 'unmirrored-repo', ref: 'main', path: 'docs/x.md', kind: 'doc', chunk_idx: 0, text: 'Unmirrored must drop' },
      },
    ],
    genericHttpResults: [
      { repo: 'app-docs', ref: 'main', path: 'docs/caddy.md', kind: 'doc', text: 'Generic HTTP adapter hit', score: 0.91 },
      { repo: 'shared-docs', ref: 'main', path: 'docs/shared.md', kind: 'doc', text: 'Ambiguous bare drop', score: 0.99 },
      { repo: 'team-a/shared-docs', ref: 'main', path: 'docs/shared.md', kind: 'doc', text: 'Qualified shared allowed', score: 0.87 },
    ],
  };
  const { embedPort, qdrantPort } = await startMockServers(t, state);
  const mirrorInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], '', fx.env);
  assert.equal(mirrorInv.unambiguousBareToQualified.get('app-docs'), 'team-a/app-docs');
  assert.equal(mirrorInv.unambiguousBareToQualified.has('shared-docs'), false, 'colliding bare name must not be auto-mapped');

  // 1) Legacy Qdrant collection without doc_key returns groups:[], transparently falls back to /points/search,
  //    canonicalizes app-docs -> team-a/app-docs, deduplicates chunk_idx 0/1, and drops ambiguous/unmirrored hits
  const qdrantStore = createVectorStore(
    { store: { provider: 'qdrant', url: `http://127.0.0.1:${qdrantPort}`, collection: 'legacy_docs_v1', repo_filter_mode: 'auto' } },
    { env: { GITEA_VECTOR_API_KEY: 'vec-key-789' } },
  );
  const qRes = await qdrantStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 5, mirrorInv });
  assert.equal(qRes.groupedServerSide, false);
  assert.equal(qRes.results.length, 1);
  assert.equal(qRes.results[0].repo, 'team-a/app-docs');
  assert.equal(qRes.results[0].doc_key, 'team-a/app-docs\0main\0docs/oom.md');
  assert.equal(qRes.results[0].snippet.includes('MultiLineYamlSecret998877'), false, 'multi-line YAML block secret must be redacted before flattening');
  assert.match(qRes.results[0].snippet, /\[SECRET_REDACTED:kv_secret\]/);
  assert.ok(qRes.results[0].redacted_count >= 1);

  // 1b) repo_filter_mode="qualified" strictly rejects ownerless bare payloads even when locally unique
  const strictStore = createVectorStore(
    { store: { provider: 'qdrant', url: `http://127.0.0.1:${qdrantPort}`, collection: 'legacy_docs_v1', repo_filter_mode: 'qualified' } },
    { env: { GITEA_VECTOR_API_KEY: 'vec-key-789' } },
  );
  const strictRes = await strictStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 5, mirrorInv });
  assert.equal(strictRes.results.length, 0);

  // 1c) Python fnmatch parity (`[^a]*` treats `^` literally: matches leading `^` or `a`, NOT negated like JS regex) & symlinked .git rejection
  const fnmInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], '', { ...fx.env, GITEA_EXCLUDE_REPOS: '[^a]*' });
  assert.equal(fnmInv.matchedRepos.includes('team-a/app-docs'), false, 'Python fnmatch [^a]* matches leading "a" and excludes app-docs');
  assert.equal(fnmInv.matchedRepos.includes('team-a/shared-docs'), true, 'Python fnmatch [^a]* must not negate like JS regex to exclude shared-docs');
  if (POSIX) {
    const symGit = path.join(fx.mirror, 'team-a', 'sym-escape.git');
    fs.symlinkSync(path.join(fx.mirror, 'team-b', 'secret-docs.git'), symGit);
    try {
      const symInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], '', fx.env);
      assert.equal(symInv.matchedRepos.includes('team-a/sym-escape'), false, 'symlinked .git must not be whitelisted');
    } finally {
      fs.unlinkSync(symGit);
    }
  }

  // 2) Generic HTTP store provider ("http") with Bearer auth + whitelist canonicalization
  const httpStore = createVectorStore(
    { store: { provider: 'http', url: `http://127.0.0.1:${qdrantPort}/generic-http-search`, collection: 'custom' } },
    { env: { GITEA_VECTOR_API_KEY: 'vec-key-789' } },
  );
  const hRes = await httpStore.search({ query: 'caddy', vector: [0.5, 0.5, 0.5, 0.5], limit: 5, mirrorInv });
  assert.deepEqual(hRes.results.map((r) => r.repo), ['team-a/app-docs', 'team-a/shared-docs']);

  // 3) 302 redirect SSRF / credential-leak guard on both embedQuery and VectorStore
  state.embedMode = 'redirect_302';
  await assert.rejects(
    () => embedQuery('test', { embedding: { provider: 'tei', query_url: `http://127.0.0.1:${embedPort}/embed`, dimension: 4 } }),
    /EMBED_NETWORK_ERROR/,
  );
  state.embedMode = 'normal';
  state.qdrantMode = 'redirect_302';
  await assert.rejects(
    () => qdrantStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 5, mirrorInv }),
    /VECTOR_NETWORK_ERROR/,
  );

  // 4) Pre-CI disproof regressions:
  //    a) Pathological 48-wildcard glob & reversed range [z-a]* complete in linear time without SyntaxError
  const tGlob = performance.now();
  const pathologicalPat = `${'*a'.repeat(48)}*zzz,[z-a]*`;
  const globInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], pathologicalPat, fx.env);
  const globElapsedMs = performance.now() - tGlob;
  assert.equal(globInv.matchedRepos.length, 0);
  assert.ok(globElapsedMs < 200, `Expected linear-time glob matching (<200ms), got ${globElapsedMs.toFixed(1)}ms`);

  //    b) Empty /points/search/groups followed by HTTP 503 on /points/search MUST throw VECTOR_HTTP_503 (never masked as 0 hits)
  state.qdrantMode = 'empty_groups_then_503';
  await assert.rejects(
    () => qdrantStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 5, mirrorInv }),
    /VECTOR_HTTP_503/,
  );

  //    c) Legacy 2D doc_key shared across branches + sensitive-path non-exhaustion + external ref secret redaction
  state.qdrantMode = 'normal';
  const refSecret = ['ghp', 'abcdef0123456789abcdef0123456789abcd'].join('_');
  state.qdrantHits = [
    { id: 201, score: 0.99, payload: { doc_key: 'team-a/app-docs:env', repo: 'team-a/app-docs', ref: 'main', path: '.env', kind: 'doc', text: 'env1' } },
    { id: 202, score: 0.98, payload: { doc_key: 'team-a/app-docs:kube', repo: 'team-a/app-docs', ref: 'main', path: '.kube/config', kind: 'doc', text: 'env2' } },
    { id: 203, score: 0.95, payload: { doc_key: 'app-docs:docs/oom.md', repo: 'team-a/app-docs', ref: 'main', path: 'docs/oom.md', kind: 'doc', text: 'main branch doc' } },
    { id: 204, score: 0.93, payload: { doc_key: 'app-docs:docs/oom.md', repo: 'team-a/app-docs', ref: `rel/${refSecret}`, path: 'docs/oom.md', kind: 'doc', text: 'release branch doc' } },
  ];
  const grpRes = await qdrantStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 2, mirrorInv });
  assert.equal(grpRes.groupedServerSide, true);
  assert.equal(grpRes.blockedSensitive, 2, 'Sensitive paths must be counted without entering results or starving limit');
  assert.equal(grpRes.results.length, 2, 'Both branches sharing legacy 2D doc_key must survive group_by with limit=2');
  assert.equal(grpRes.results[0].ref, 'main');
  assert.equal(grpRes.results[1].ref.includes(refSecret), false, 'External ref secret must be redacted');
  assert.match(grpRes.results[1].ref, /\[SECRET_REDACTED:github_token\]/);
});

test('search_docs hybrid/semantic/aliases, bare-repo RRF fusion, owner isolation, redaction, and degradation over MCP stdio', { timeout: 30000 }, async (t) => {
  const fx = makeFixture(t);
  const fakeSecret = ['ghp', '0123456789abcdef0123456789abcdef0123'].join('_');
  const state = {
    embedMode: 'normal',
    qdrantMode: 'normal',
    expectedEmbedKey: 'emb-secret-123',
    expectedQdrantKey: 'qdr-secret-456',
    embedCalls: [],
    qdrantCalls: [],
    qdrantHits: [
      // Legacy bare repo hit matching FTS5 team-a/app-docs@main:docs/oom.md!
      {
        id: 1,
        score: 0.95,
        payload: {
          repo: 'app-docs',
          ref: 'main',
          path: 'docs/oom.md',
          kind: 'doc',
          text: `Memory cgroup OOM troubleshooting token ${fakeSecret}`,
        },
      },
      // Sensitive path hit must be blocked at MCP exit
      {
        id: 2,
        score: 0.91,
        payload: {
          repo: 'team-a/app-docs',
          ref: 'main',
          path: '.env',
          kind: 'config',
          text: 'SHOULD_BE_BLOCKED_SENSITIVE_PATH',
        },
      },
      // Cross-tenant team-b hit must never leak
      {
        id: 3,
        score: 0.99,
        payload: {
          owner: 'team-b',
          repo: 'team-b/secret-docs',
          ref: 'main',
          path: 'docs/other.md',
          kind: 'doc',
          text: 'Team B leak check',
        },
      },
    ],
  };
  const { embedPort, qdrantPort } = await startMockServers(t, state);

  const auditLogPath = path.join(fx.dir, 'audit-test.jsonl');
  const envEnabled = {
    ...fx.env,
    GITEA_AUDIT_LOG: auditLogPath,
    GITEA_VECTOR_ENABLED: '1',
    GITEA_EMBED_PROVIDER: 'tei',
    GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${embedPort}/embed`,
    GITEA_EMBED_DIMENSION: '4',
    GITEA_EMBED_API_KEY: 'emb-secret-123',
    GITEA_VECTOR_URL: `http://127.0.0.1:${qdrantPort}`,
    GITEA_VECTOR_COLLECTION: 'lab_v2',
    GITEA_VECTOR_API_KEY: 'qdr-secret-456',
  };

  await withMcpClient(envEnabled, async (client, getStderr) => {
    // 1. Hybrid search: bare-repo payload canonicalizes to team-a/app-docs and RRF-fuses with FTS5#1+向量#1!
    const hyb = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'hybrid' } });
    assert.notEqual(hyb.isError, true, hyb.content?.[0]?.text);
    const hybText = hyb.content[0].text;
    assert.match(hybText, /FTS5 \+ 向量 RRF/);
    // v2.0.8 P5：双路均成功的 hybrid 仍使用词法结果的仓名建议（owner 范围内）。
    const hybMiss = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'hybrid', repo: 'app-docz' } });
    assert.notEqual(hybMiss.isError, true, hybMiss.content?.[0]?.text);
    assert.match(hybMiss.content[0].text, /REPO_NOT_IN_MIRROR/);
    assert.match(hybMiss.content[0].text, /^Did you mean: team-a\/app-docs/m);
    // 纯 semantic 有独立仓过滤路径，本版不给仓名建议（已知限制）。
    const semMiss = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic', repo: 'app-docz' } });
    assert.match(semMiss.content[0].text, /REPO_NOT_IN_MIRROR/);
    assert.doesNotMatch(semMiss.content[0].text, /Did you mean/);
    assert.match(hybText, /\[team-a\/app-docs@main\] docs\/oom\.md/);
    assert.match(hybText, /FTS5#1\+向量#1/);
    assert.equal(hybText.includes('team-b/secret-docs'), false, 'must isolate owners');
    assert.equal(hybText.includes('SHOULD_BE_BLOCKED_SENSITIVE_PATH'), false);
    assert.match(hybText, /已屏蔽 1 篇敏感路径命中/);

    assert.equal(state.embedCalls[0].auth, 'Bearer emb-secret-123');
    const sentRepoAny = state.qdrantCalls[0].body.filter.must[0].match.any;
    assert.ok(sentRepoAny.includes('team-a/app-docs') && sentRepoAny.includes('app-docs'));
    assert.equal(sentRepoAny.includes('shared-docs'), false, 'colliding bare name must not be sent in server filter');

    // 2. Semantic search via legacy alias + score_threshold + secret redaction on vector snippet
    state.qdrantMode = 'no_groups';
    const sem = await client.callTool({ name: 'search_gitorca_semantic', arguments: { query: 'container crash', score_threshold: 0.8 } });
    assert.notEqual(sem.isError, true, sem.content?.[0]?.text);
    assert.match(sem.content[0].text, /文档\/会话语义检索/);
    assert.match(sem.content[0].text, /\[SECRET_REDACTED:github_token\]/);
    assert.equal(sem.content[0].text.includes(fakeSecret), false);
    await new Promise((r) => setTimeout(r, 20));
    assert.match(getStderr(), /工具 search_gitorca_semantic 已废弃，请改用 search_docs/);

    // 3. Non-object arguments on alias fail closed (Zod transport schema or handler INVALID_ARGS)
    await assert.rejects(
      () => client.callTool({ name: 'search_gitorca_semantic', arguments: ['not-an-object'] }),
      /expected record|INVALID_ARGS/i,
    );

    // 4. Repo wildcard filter & REPO_NOT_IN_MIRROR short-circuit
    state.qdrantMode = 'normal';
    const missRepo = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic', repo: 'nonexistent-*' } });
    assert.notEqual(missRepo.isError, true);
    assert.match(missRepo.content[0].text, /REPO_NOT_IN_MIRROR/);

    // 5. Invalid mode fails closed
    const badMode = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'invalid' } });
    assert.equal(badMode.isError, true);
    assert.match(badMode.content[0].text, /INVALID_MODE/);

    const lexicalEmpty = await client.callTool({
      name: 'search_docs', arguments: { query: 'OOM absentfixtureword', mode: 'lexical' },
    });
    assert.notEqual(lexicalEmpty.isError, true);
    assert.match(lexicalEmpty.content[0].text, /FTS5：第 2 个分词在当前搜索范围内没有命中/);
    assert.doesNotMatch(lexicalEmpty.content[0].text, /absentfixtureword/);

    const auditLines = fs.readFileSync(auditLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const missRepoAudit = auditLines.find((e) => e.tool === 'search_docs' && e.search_mode === 'semantic' && e.hits === 0);
    const lexicalZeroAudit = auditLines.find((e) => e.tool === 'search_docs' && e.search_mode === 'lexical' && e.hits === 0);
    assert.equal(missRepoAudit?.zero_hit_reason, 'repo_unmatched');
    assert.equal(lexicalZeroAudit?.zero_hit_reason, 'no_match');

    // 6. Qdrant outage -> hybrid gracefully degrades to lexical, semantic returns VECTOR_UNAVAILABLE
    state.qdrantMode = 'http_500';
    const deg = await client.callTool({ name: 'search_gitea_hybrid', arguments: { query: 'OOM' } });
    assert.notEqual(deg.isError, true, deg.content?.[0]?.text);
    assert.match(deg.content[0].text, /VECTOR_DEGRADED/);
    assert.match(deg.content[0].text, /docs\/oom\.md/);

    const semFail = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic' } });
    assert.equal(semFail.isError, true);
    assert.match(semFail.content[0].text, /VECTOR_UNAVAILABLE/);

    state.qdrantMode = 'normal';
    state.expectedQdrantKey = 'rotated-fixture-key';
    await withMcpClient(envEnabled, async (freshClient) => {
      const authFail = await freshClient.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic' } });
      assert.equal(authFail.isError, true);
      assert.match(authFail.content[0].text, /VECTOR_UNAVAILABLE.*VECTOR_HTTP_401/);
      const callsAtTrip = state.qdrantCalls.length;
      const circuitHybrid = await freshClient.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'hybrid' } });
      assert.notEqual(circuitHybrid.isError, true);
      assert.match(circuitHybrid.content[0].text, /VECTOR_DEGRADED.*VECTOR_CIRCUIT_OPEN/);
      assert.match(circuitHybrid.content[0].text, /docs\/oom\.md/);
      const circuitSemantic = await freshClient.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic' } });
      assert.equal(circuitSemantic.isError, true);
      assert.match(circuitSemantic.content[0].text, /VECTOR_UNAVAILABLE.*VECTOR_CIRCUIT_OPEN/);
      assert.equal(state.qdrantCalls.length, callsAtTrip);
    });
    state.expectedQdrantKey = envEnabled.GITEA_VECTOR_API_KEY;
  });

  // 7. Disabled vector -> hybrid degrades cleanly, semantic returns VECTOR_DISABLED (without --embed-sync)
  await withMcpClient(fx.env, async (client) => {
    const deg = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'hybrid' } });
    assert.notEqual(deg.isError, true);
    assert.match(deg.content[0].text, /VECTOR_DEGRADED/);
    assert.match(deg.content[0].text, /docs\/oom\.md/);

    const semDis = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic' } });
    assert.equal(semDis.isError, true);
    assert.match(semDis.content[0].text, /VECTOR_DISABLED/);
    assert.equal(semDis.content[0].text.includes('--embed-sync'), false);
  });

  // 8. Pure semantic mode works with OpenAI provider even when GITEA_SEARCH_CLI points to missing path
  state.qdrantMode = 'normal';
  const envOpenAiNoGts = {
    ...envEnabled,
    GITEA_EMBED_PROVIDER: 'openai',
    GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${embedPort}/v1/embeddings`,
    GITEA_SEARCH_CLI: path.join(fx.dir, 'no-gts-needed'),
  };
  await withMcpClient(envOpenAiNoGts, async (client) => {
    const sem = await client.callTool({ name: 'search_docs', arguments: { query: 'OOM', mode: 'semantic' } });
    assert.notEqual(sem.isError, true, sem.content?.[0]?.text);
    assert.match(sem.content[0].text, /scope: external-vector/);
    assert.match(sem.content[0].text, /docs\/oom\.md/);
  });

  // 9. Stage C disproof regressions:
  //    a) Dot-prefixed sibling owner (.archive/app-docs.git) blocks bare "app-docs" cross-owner attribution
  fs.mkdirSync(path.join(fx.mirror, '.archive', 'app-docs.git'), { recursive: true });
  const dotCollisionInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], 'team-a/app-docs', fx.env);
  assert.equal(dotCollisionInv.unambiguousBareToQualified.has('app-docs'), false, 'dot-prefixed sibling owner must register bare-name collision');
  fs.rmSync(path.join(fx.mirror, '.archive'), { recursive: true, force: true });

  //    b) Grouped Qdrant preserves descending similarity order across groups AND recalls doc_key-less points in mixed collections
  const freshInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], '', fx.env);
  const mixedStore = createVectorStore({
    store: { provider: 'qdrant', url: `http://127.0.0.1:${qdrantPort}`, collection: 'mixed_col', timeout_ms: 5000 },
  }, { env: { GITEA_VECTOR_API_KEY: 'qdr-secret-456' } });
  const secRefA = ['ghp', '111111111111111111111111111111111111'].join('_');
  const secRefB = ['ghp', '222222222222222222222222222222222222'].join('_');
  state.qdrantHits = [
    { id: 301, score: 0.99, payload: { doc_key: 'grp-1', repo: 'team-a/app-docs', ref: `rel/${secRefA}`, path: 'docs/guide.md', kind: 'doc', text: 'branch A' } },
    { id: 302, score: 0.50, payload: { doc_key: 'grp-1', repo: 'team-a/app-docs', ref: `rel/${secRefB}`, path: 'docs/guide.md', kind: 'doc', text: 'branch B' } },
    { id: 303, score: 0.98, payload: { doc_key: 'grp-2', repo: 'team-a/app-docs', ref: 'main', path: 'docs/guide.md ', kind: 'doc', text: 'trailing-space path' } },
    { id: 304, score: 0.97, payload: { repo: 'team-a/app-docs', ref: 'main', path: 'docs/legacy-no-dk.md', kind: 'doc', text: 'mixed point without doc_key' } },
  ];
  const mixedRes = await mixedStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 4, mirrorInv: freshInv });
  assert.deepEqual(
    mixedRes.results.map((r) => r.score),
    [0.99, 0.98, 0.97, 0.50],
    'Grouped Qdrant hits + ungrouped mixed hits must be ordered strictly by similarity score',
  );
  assert.equal(mixedRes.results[1].path, 'docs/guide.md ', 'Trailing space in Git path must not be trimmed');
  assert.equal(mixedRes.results[2].path, 'docs/legacy-no-dk.md', 'Mixed collection point without doc_key must not vanish');
  const fusedRedactedRefs = fuseRrf([], mixedRes.results, { limit: 4 });
  assert.equal(fusedRedactedRefs.results.length, 4, 'Distinct secret-bearing refs and trailing-space paths must not collapse in RRF');

  //    c) Same document on a secret-bearing branch in BOTH FTS (raw ref) and Vector (redacted+identity_ref) fuses into ONE hit
  const sameBranchHybrid = fuseRrf(
    [{ repo: 'team-a/app-docs', ref: `rel/${secRefA}`, path: 'docs/guide.md', title: 'Guide', snippet: 'fts snip' }],
    [mixedRes.results[0]],
    { limit: 5 },
  );
  assert.equal(sameBranchHybrid.results.length, 1, 'Same document on a redacted branch must fuse across FTS and vector legs');
  assert.match(sameBranchHybrid.results[0].fusion_tag, /FTS5#1\+向量#1/);

  //    d) Euclidean distance Qdrant collections (smaller score = closer) preserve ascending relevance & server-side threshold
  state.qdrantHits = [
    { id: 401, score: 0.12, payload: { doc_key: 'euc-1', repo: 'team-a/app-docs', ref: 'main', path: 'docs/closest.md', kind: 'doc', text: 'closest' } },
    { id: 402, score: 0.85, payload: { doc_key: 'euc-1', repo: 'team-a/app-docs', ref: 'dev', path: 'docs/closest.md', kind: 'doc', text: 'farther branch' } },
    { id: 403, score: 0.25, payload: { doc_key: 'euc-2', repo: 'team-a/app-docs', ref: 'main', path: 'docs/second.md', kind: 'doc', text: 'second closest' } },
  ];
  const eucRes = await mixedStore.search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 3, mirrorInv: freshInv });
  assert.deepEqual(eucRes.results.map((r) => r.score), [0.12, 0.25, 0.85], 'Euclidean ascending scores must stay ordered closest-first');

  //    e) Unreadable sibling owner directory disables bare-name auto-mapping fail-closed (preserving qualified owner/repo)
  const unreadOwner = path.join(fx.mirror, 'unreadable-sibling');
  fs.mkdirSync(unreadOwner, { recursive: true });
  const origReaddirSync = fs.readdirSync;
  fs.readdirSync = function patchedReaddirSync(p, ...rest) {
    if (String(p) === unreadOwner) {
      const e = new Error('EACCES: permission denied');
      e.code = 'EACCES';
      throw e;
    }
    return origReaddirSync.call(fs, p, ...rest);
  };
  try {
    const unreadInv = matchLocalMirrorRepos(fx.mirror, ['team-a'], '', fx.env);
    assert.equal(unreadInv.matchedSet.has('team-a/app-docs'), true, 'Qualified owner/repo must still resolve');
    assert.equal(unreadInv.unambiguousBareToQualified.size, 0, 'Unreadable sibling owner must disable bare-name mapping fail-closed');
  } finally {
    fs.readdirSync = origReaddirSync;
    fs.rmSync(unreadOwner, { recursive: true, force: true });
  }

  //    f) Mid-stage credential rotation between Qdrant /points/search/groups and /points/search keeps snapshotted key
  const origVecKey = process.env.GITEA_VECTOR_API_KEY;
  t.after(() => {
    if (origVecKey === undefined) delete process.env.GITEA_VECTOR_API_KEY;
    else process.env.GITEA_VECTOR_API_KEY = origVecKey;
  });
  process.env.GITEA_VECTOR_API_KEY = 'qdr-old';
  state.qdrantCalls.length = 0;
  state.qdrantMode = 'normal';
  state.expectedQdrantKey = 'qdr-old';
  state.qdrantHits = [
    { id: 501, score: 0.9, payload: { doc_key: 'grp-snap', repo: 'team-a/app-docs', ref: 'main', path: 'docs/oom.md', kind: 'doc', text: 'ok' } },
  ];
  state.onGroupsRequest = () => {
    process.env.GITEA_VECTOR_API_KEY = 'qdr-new';
  };
  const stageRun = createVectorCircuit({ now: () => 0 });
  const snapCfg = {
    embedding: { query_url: `http://127.0.0.1:${embedPort}/embed`, provider: 'tei' },
    store: { provider: 'qdrant', url: `http://127.0.0.1:${qdrantPort}`, collection: 'snap_col', timeout_ms: 5000 },
  };
  const snapRes = await stageRun('store', snapCfg, ({ env }) => (
    createVectorStore(snapCfg, { env }).search({ vector: [0.5, 0.5, 0.5, 0.5], limit: 2, mirrorInv: freshInv })
  ));
  assert.equal(snapRes.results.length, 1);
  assert.equal(state.qdrantCalls.length, 2);
  assert.deepEqual(state.qdrantCalls.map((c) => c.apiKey), ['qdr-old', 'qdr-old']);
  state.onGroupsRequest = null;
});
