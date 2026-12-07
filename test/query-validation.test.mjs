#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * test/query-validation.test.mjs — v2.0.7 A3（D-01）query 入口校验。
 *
 * 全部经真实 tools/call 执行：拒绝输入不启动子进程、不发网络请求，并以合规的 MCP content + isError 返回；
 * query 校验先于 mode / score_threshold / 向量开关；有限数字原值交给既有分支；sync:true 仍提示 SYNC_MOVED。
 * NaN / Infinity 无法经 JSON 传输，用同一 tools/call 处理函数在进程内覆盖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX = process.platform !== 'win32';
const CODE_ERR = 'INVALID_ARGS: search_code 需要非空字符串 query。';
const DOCS_ERR = '搜索错误：EMPTY_QUERY: query 不能为空字符串';
const CODE_TOOLS = ['search_code', 'search_gitea', 'search_gitorca'];
const DOCS_TOOLS = [
  'search_docs', 'search_gitea_docs', 'search_gitea_semantic', 'search_gitea_hybrid',
  'search_gitorca_docs', 'search_gitorca_semantic', 'search_gitorca_hybrid',
];

async function startEmbed(t) {
  const calls = [];
  const srv = http.createServer((req, res) => {
    calls.push(req.url);
    res.writeHead(503, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  return { port: srv.address().port, calls };
}

function makeFixture(t, { vector, embedPort }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-a3-query-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'team-a'), { recursive: true });
  const bare = spawnSync('git', ['init', '-q', '--bare', path.join(mirror, 'team-a', 'app-docs.git')], { encoding: 'utf8' });
  assert.equal(bare.status, 0, bare.stderr);
  const spawnLog = path.join(dir, 'spawn.log');
  const cli = path.join(dir, 'fake-gts');
  fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${spawnLog}"\necho '{"results":[],"total":0,"repos_hit":0,"repos_scanned":1}'\n`, { mode: 0o755 });
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'team-a',
  };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_|GITEA_AUDIT_)/.test(key)) delete env[key];
  }
  env.GITEA_SEARCH_CLI = cli;
  if (vector) {
    Object.assign(env, {
      GITEA_VECTOR_ENABLED: '1',
      GITEA_EMBED_PROVIDER: 'tei',
      GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${embedPort}/embed`,
      GITEA_EMBED_DIMENSION: '4',
      GITEA_VECTOR_URL: `http://127.0.0.1:${embedPort}`,
      GITEA_VECTOR_COLLECTION: 'a3_docs',
    });
  }
  const spawned = () => (fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, 'utf8').split('\n').filter(Boolean) : []);
  const resetSpawns = () => fs.rmSync(spawnLog, { force: true });
  return { env, spawned, resetSpawns };
}

async function withClient(env, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin', 'mcp-server')], env, stderr: 'pipe' });
  const client = new Client({ name: 'a3-query-test', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function assertWellFormedError(res, expected, label) {
  assert.equal(res.isError, true, label);
  assert.ok(Array.isArray(res.content) && res.content.length === 1, label);
  assert.equal(res.content[0].type, 'text', label);
  assert.equal(res.content[0].text, expected, label);
}

// JSON 可表达的拒绝输入（undefined 即省略 query）。
const REJECTED = [
  ['missing', {}],
  ['null', { query: null }],
  ['true', { query: true }],
  ['false', { query: false }],
  ['object', { query: { q: 'x' } }],
  ['array', { query: ['x'] }],
  ['empty', { query: '' }],
  ['blank', { query: '  \t\n ' }],
];

test('A3 rejected query inputs over stdio: no spawn, no network, compliant error for every tool and alias', { skip: !POSIX && 'POSIX-only', timeout: 60000 }, async (t) => {
  const embed = await startEmbed(t);
  for (const vector of [true, false]) {
    const fx = makeFixture(t, { vector, embedPort: embed.port });
    await withClient(fx.env, async (client) => {
      for (const name of [...CODE_TOOLS, ...DOCS_TOOLS]) {
        const expected = CODE_TOOLS.includes(name) ? CODE_ERR : DOCS_ERR;
        for (const [label, args] of REJECTED) {
          const res = await client.callTool({ name, arguments: args });
          assertWellFormedError(res, expected, `${name} ${label} vector=${vector}`);
        }
        // query 校验优先于各工具已有检查（缺 query 且 mode / score_threshold 非法）。
        for (const extra of [{ mode: 'bogus' }, { score_threshold: 'high' }, { mode: 'semantic' }, { mode: 'hybrid' }]) {
          const res = await client.callTool({ name, arguments: extra });
          assertWellFormedError(res, expected, `${name} missing query + ${JSON.stringify(extra)} vector=${vector}`);
        }
      }
      // 参数整体缺省（arguments 省略）
      const bare = await client.request({ method: 'tools/call', params: { name: 'search_code' } }, (await import('@modelcontextprotocol/sdk/types.js')).CallToolResultSchema);
      assertWellFormedError(bare, CODE_ERR, 'search_code without arguments');
    });
    assert.deepEqual(fx.spawned(), [], `no child process may start (vector=${vector})`);
  }
  assert.deepEqual(embed.calls, [], 'no network call may be issued');
});

test('A3 finite numeric queries pass through unchanged to the existing branches', { skip: !POSIX && 'POSIX-only', timeout: 60000 }, async (t) => {
  const embed = await startEmbed(t);
  const on = makeFixture(t, { vector: true, embedPort: embed.port });
  await withClient(on.env, async (client) => {
    for (const q of [0, 123]) {
      on.resetSpawns();
      const code = await client.callTool({ name: 'search_code', arguments: { query: q } });
      assert.notEqual(code.content[0].text, CODE_ERR);
      assert.equal(on.spawned().length, 1, 'search_code runs the CLI');
      assert.match(on.spawned()[0], new RegExp(`-- ${q}$`), 'the numeric query reaches the CLI as-is');

      on.resetSpawns();
      const lex = await client.callTool({ name: 'search_docs', arguments: { query: q, mode: 'lexical' } });
      assert.notEqual(lex.content[0].text, DOCS_ERR);
      assert.equal(on.spawned().length, 1, 'lexical search_docs runs the CLI');

      // 向量开启时 semantic / hybrid 对非字符串 query 的既有行为（v2.0.6）就是 EMPTY_QUERY，且不发网络请求。
      for (const mode of ['semantic', 'hybrid']) {
        on.resetSpawns();
        const r = await client.callTool({ name: 'search_docs', arguments: { query: q, mode } });
        assertWellFormedError(r, DOCS_ERR, `search_docs ${mode} query=${q}`);
        assert.deepEqual(on.spawned(), []);
      }
    }
  });
  assert.deepEqual(embed.calls, []);

  const off = makeFixture(t, { vector: false, embedPort: embed.port });
  await withClient(off.env, async (client) => {
    for (const q of [0, 123]) {
      off.resetSpawns();
      const r = await client.callTool({ name: 'search_docs', arguments: { query: q, mode: 'hybrid' } });
      assert.match(r.content[0].text, /VECTOR_DEGRADED/, 'vector-off fallback keeps the lexical branch');
      assert.equal(off.spawned().length, 1);
      const sem = await client.callTool({ name: 'search_docs', arguments: { query: q, mode: 'semantic' } });
      assert.match(sem.content[0].text, /VECTOR_DISABLED/);
    }
  });
});

test('A3 search_code {query:"x", sync:true} stays read-only and shows SYNC_MOVED', { skip: !POSIX && 'POSIX-only', timeout: 30000 }, async (t) => {
  const fx = makeFixture(t, { vector: false });
  await withClient(fx.env, async (client) => {
    const r = await client.callTool({ name: 'search_code', arguments: { query: 'x', sync: true } });
    assert.match(r.content[0].text, /SYNC_MOVED/);
  });
  const argv = fx.spawned();
  assert.equal(argv.length, 1);
  assert.doesNotMatch(argv[0], /--sync/);
});

test('A3 non-finite numbers are rejected through the same tools/call handler', async () => {
  const { createServer, _internal } = await import('../lib/server.mjs');
  for (const q of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.deepEqual(_internal.invalidQueryResult('search_code', q), { text: CODE_ERR, isError: true });
    assert.deepEqual(_internal.invalidQueryResult('search_docs', q), { text: DOCS_ERR, isError: true });
  }
  for (const ok of [0, -1, 1.5, 'x', ' padded ']) {
    assert.equal(_internal.invalidQueryResult('search_code', ok), null);
    assert.equal(_internal.invalidQueryResult('search_docs', ok), null);
  }
  assert.equal(_internal.invalidQueryResult('read_file', undefined), null, 'other tools are unaffected');
  const server = createServer();
  const call = server._requestHandlers.get('tools/call');
  for (const [name, expected] of [['search_gitea', CODE_ERR], ['search_gitea_semantic', DOCS_ERR]]) {
    for (const q of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = await call({ method: 'tools/call', params: { name, arguments: { query: q, mode: 'bogus' } } }, {});
      assertWellFormedError(res, expected, `${name} ${q}`);
    }
  }
  // 只认自身属性：原型链上的 query 视为缺失。
  const inherited = Object.create({ query: 'x' });
  const res = await call({ method: 'tools/call', params: { name: 'search_code', arguments: inherited } }, {});
  assertWellFormedError(res, CODE_ERR, 'inherited query is treated as missing');
});
