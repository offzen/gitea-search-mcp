// SPDX-License-Identifier: Apache-2.0
// v2.0.8 P2：hybrid 降级首行计时口径。
// 服务端经过时间用单调时钟量并行段起止；词法内部耗时与向量分支耗时分列，不相加；
// FTS 缺 perf 时只显示经过时间；反向 FTS_DEGRADED 显示经过时间与向量耗时；向量关闭分支不变。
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
const SKIP = !POSIX && 'POSIX-only: fake gts is a node shebang script';
const bytes = (t) => Buffer.byteLength(t);

const ROW = { repo: 'team-a/app-docs', ref: 'main', path: 'docs/a.md', title: 'A', snippet: 'alpha' };
const PERF = { status: 'OK', elapsed_ms: 1.5 };

async function startVectorServer(t, state) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/embed') {
        state.embedCalls += 1;
        if (state.embed === 'http_503') { res.writeHead(503); res.end('{}'); return; }
        if (state.embed === 'http_401') { res.writeHead(401); res.end('{}'); return; }
        const reply = () => {
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify([[0.5, 0.5, 0.5, 0.5]]));
        };
        if (state.embed === 'slow') setTimeout(reply, 1500); else reply();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url.endsWith('/groups') ? { result: { groups: [] } } : { result: [] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  return server.address().port;
}

// gts 替身：每次调用按控制文件延迟后输出给定 JSON。
function makeFixture(t, { port, vector = true, embedTimeoutMs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-p2-timing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(path.join(mirror, 'team-a'), { recursive: true });
  spawnSync('git', ['init', '-q', '--bare', path.join(mirror, 'team-a', 'app-docs.git')]);
  const control = path.join(dir, 'control.json');
  const cli = path.join(dir, 'fake-gts');
  fs.writeFileSync(cli, `#!${process.execPath}
const c = JSON.parse(require('fs').readFileSync(${JSON.stringify(control)}, 'utf8'));
setTimeout(() => process.stdout.write(JSON.stringify(c.out) + '\\n'), c.sleepMs || 0);
`, { mode: 0o755 });
  if (embedTimeoutMs) {
    const cfgDir = path.join(home, '.config', 'gitea-search-mcp');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ vector: { embedding: { timeout_ms: embedTimeoutMs } } }));
  } else {
    fs.mkdirSync(home, { recursive: true });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), GITEA_MIRROR_ROOT: mirror, GITEA_OWNERS: 'team-a' };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_|GITEA_AUDIT_|GITEA_MAX_SEARCH)/.test(key)) delete env[key];
  }
  env.GITEA_SEARCH_CLI = cli;
  if (vector) {
    Object.assign(env, {
      GITEA_VECTOR_ENABLED: '1', GITEA_EMBED_PROVIDER: 'tei', GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${port}/embed`,
      GITEA_EMBED_DIMENSION: '4', GITEA_VECTOR_URL: `http://127.0.0.1:${port}`, GITEA_VECTOR_COLLECTION: 'p2_docs',
    });
  }
  const setGts = (out, sleepMs = 0) => fs.writeFileSync(control, JSON.stringify({ out, sleepMs }));
  setGts({ results: [ROW], total: 1, perf: PERF });
  return { env, setGts };
}

async function withClient(env, fn) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin', 'mcp-server')], env, stderr: 'pipe' });
  const client = new Client({ name: 'p2-timing', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    return await fn(async (args) => {
      const r = await client.callTool({ name: 'search_docs', arguments: { query: 'alpha', mode: 'hybrid', ...args } });
      return { isError: Boolean(r.isError), text: r.content?.[0]?.text ?? '' };
    });
  } finally {
    await client.close().catch(() => {});
  }
}

const VEC_FAIL_RE = /；耗时 (\d+\.\d)ms（词法 (\d+\.\d)ms \[OK\]，向量失败 (\d+\.\d)ms 后降级）/;
const parseVecFail = (text) => {
  const m = VEC_FAIL_RE.exec(text.split('\n', 1)[0]);
  assert.ok(m, `header lacks split timing: ${text.split('\n', 1)[0]}`);
  return { elapsed: Number(m[1]), lexical: Number(m[2]), vector: Number(m[3]) };
};

test('P2-timing-slow-vector-timeout: elapsed covers the vector wait; lexical internal and vector failure listed separately', { skip: SKIP, timeout: 60000 }, async (t) => {
  const state = { embed: 'slow', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port, embedTimeoutMs: 300 });
  await withClient(fx.env, async (call) => {
    const r = await call({});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /VECTOR_DEGRADED: .*EMBED_TIMEOUT/);
    const tm = parseVecFail(r.text);
    assert.equal(tm.lexical, 1.5, 'lexical shows FTS internal perf only');
    assert.ok(tm.vector >= 250, `vector failure time reflects the timeout: ${tm.vector}`);
    assert.ok(tm.elapsed >= tm.vector, `elapsed ${tm.elapsed} must cover the vector wait ${tm.vector}`);
  });
});

test('P2-timing-fast-vector-failure: elapsed is wall clock, not lexical internal plus vector time', { skip: SKIP, timeout: 60000 }, async (t) => {
  const state = { embed: 'http_503', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port });
  fx.setGts({ results: [ROW], total: 1, perf: PERF }, 600);
  await withClient(fx.env, async (call) => {
    const r = await call({});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /VECTOR_DEGRADED/);
    const tm = parseVecFail(r.text);
    assert.equal(tm.lexical, 1.5);
    assert.ok(tm.elapsed >= 550, `elapsed must include waiting for the lexical child: ${tm.elapsed}`);
    assert.ok(tm.elapsed > tm.lexical + tm.vector, `elapsed ${tm.elapsed} must not be the sum ${tm.lexical}+${tm.vector}`);
    assert.ok(tm.vector < tm.elapsed, 'fast vector failure finishes before the lexical branch');
  });
});

test('P2-timing-circuit-short-circuit: open circuit fails the vector branch without an embed call', { skip: SKIP, timeout: 60000 }, async (t) => {
  const state = { embed: 'http_401', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port });
  fx.setGts({ results: [ROW], total: 1, perf: PERF }, 300);
  await withClient(fx.env, async (call) => {
    const first = await call({});
    assert.match(first.text, /VECTOR_DEGRADED/);
    const callsAtTrip = state.embedCalls;
    const r = await call({});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /VECTOR_DEGRADED: .*EMBED_CIRCUIT_OPEN/);
    assert.equal(state.embedCalls, callsAtTrip, 'short-circuit must not reach the embed endpoint');
    const tm = parseVecFail(r.text);
    assert.ok(tm.elapsed >= 250, `elapsed includes the lexical wait: ${tm.elapsed}`);
    assert.ok(tm.vector < tm.elapsed, `short-circuit vector time ${tm.vector} < elapsed ${tm.elapsed}`);
  });
});

test('P2-timing-reverse-fts-degraded: vector success + lexical failure shows elapsed and vector time', { skip: SKIP, timeout: 60000 }, async (t) => {
  const state = { embed: 'ok', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port });
  fx.setGts({ error: 'fixture fts failure' }, 300);
  await withClient(fx.env, async (call) => {
    const r = await call({});
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /FTS_DEGRADED/);
    const head = r.text.split('\n', 1)[0];
    const m = /；耗时 (\d+\.\d)ms（向量 (\d+\.\d)ms(?: \(embed=\d+ms, vector=\d+ms\))?，词法失败后降级）/.exec(head);
    assert.ok(m, `reverse header lacks timing: ${head}`);
    assert.ok(Number(m[1]) >= 250, `elapsed waits for the failing lexical child: ${m[1]}`);
    assert.ok(Number(m[2]) <= Number(m[1]), 'vector branch time never exceeds elapsed');
  });
});

test('P2-timing-no-perf-and-vector-off: missing perf shows elapsed only; vector-disabled header unchanged', { skip: SKIP, timeout: 60000 }, async (t) => {
  const state = { embed: 'http_503', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port });
  fx.setGts({ results: [ROW], total: 1 });
  await withClient(fx.env, async (call) => {
    const head = (await call({})).text.split('\n', 1)[0];
    assert.match(head, /；FTS5 降级排序；耗时 \d+\.\dms）：$/);
    assert.doesNotMatch(head, /词法|向量失败/);
  });
  const off = makeFixture(t, { port, vector: false });
  await withClient(off.env, async (call) => {
    const r = await call({});
    assert.match(r.text, /VECTOR_DEGRADED: 向量检索未启用/);
    assert.match(r.text.split('\n', 1)[0], /；耗时 1\.5ms \[OK\]）：$/, 'vector-disabled branch keeps the baseline perf note');
  });
});

test('P2-timing-b1-budget: the longer degraded first line stays inside the B1 byte budget', { skip: SKIP, timeout: 90000 }, async (t) => {
  const state = { embed: 'http_503', embedCalls: 0 };
  const port = await startVectorServer(t, state);
  const fx = makeFixture(t, { port });
  const full = await withClient(fx.env, (call) => call({}));
  parseVecFail(full.text);
  const fullBytes = bytes(full.text);
  const headBytes = bytes(full.text.split('\n', 1)[0]);
  for (const b of [64, headBytes - 1, headBytes + 40, fullBytes - 1]) {
    const r = await withClient({ ...fx.env, GITEA_MAX_SEARCH_BYTES: String(b) }, (call) => call({}));
    assert.equal(r.isError, false, `b=${b}: ${r.text}`);
    assert.ok(bytes(r.text) <= b, `b=${b}: ${bytes(r.text)}B exceeds budget`);
    assert.match(r.text, /VECTOR_DEGRADED/, `b=${b}: status code kept`);
    assert.doesNotMatch(r.text, /�/, `b=${b}`);
  }
});

// ── P2 复核修正：向量分支起点与契约比对归一化范围（进程内，跨平台）────────────────────────────
test('P2-timing-vector-clock-excludes-lexical-sync-prelude: vector branchMs starts at runVectorDocs, success and failure alike', async () => {
  const { _internal } = await import('../lib/server.mjs');
  const busy = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* sync prelude */ } };
  for (const outcome of ['fail', 'ok', 'throw']) {
    const t0 = performance.now();
    // 与 hybrid 相同的求值顺序：词法分支先同步忙等 200ms（模拟首个 await 前的 CLI 探测），再起向量分支。
    const lexical = (async () => { busy(200); await null; return 'lex'; })();
    const vector = _internal.startTimedBranch(() => {
      if (outcome === 'throw') throw new Error('VECTOR_SYNC_THROW');
      return outcome === 'ok' ? Promise.resolve({ hits: 1 }) : Promise.reject(new Error('VECTOR_HTTP_503'));
    });
    const [, vec] = await Promise.all([lexical, vector]);
    const total = performance.now() - t0;
    assert.ok(total >= 195, `${outcome}: lexical prelude must have run (${total})`);
    assert.equal(vec.ok, outcome === 'ok');
    if (outcome === 'fail') assert.equal(vec.error, 'VECTOR_HTTP_503');
    if (outcome === 'throw') assert.equal(vec.error, 'VECTOR_SYNC_THROW');
    assert.ok(vec.branchMs < 100, `${outcome}: vector branchMs ${vec.branchMs} must exclude the 200ms lexical prelude`);
  }
  // 接线：hybrid 只经 startTimedBranch 起算向量分支，不再以 hybridStart 为向量起点。
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'server.mjs'), 'utf8');
  assert.match(src, /startTimedBranch\(\(\) => runVectorDocs\(a, cand, vecCfg, ctx\)\)/);
  assert.doesNotMatch(src, /branchMs: performance\.now\(\) - hybridStart/);
});

test('P2-contract-normTiming: only the hybrid degraded first-line timing fields with the fixed number format are normalized', async () => {
  const { normTiming } = await import('../scripts/ci/norm-timing.mjs');
  const H = '【文档/会话混合检索】命中 1 篇相关文档（scope: default-branches；FTS5 降级排序';
  const vecFail = (e, v) => `${H}；耗时 ${e}ms（词法 1.5ms [OK]，向量失败 ${v}ms 后降级））：`;
  const body = '• [team-a/app-docs@main] docs/oom.md';
  // 正例：降级首行的经过时间与向量失败耗时差异被归一化。
  assert.equal(normTiming(`${vecFail('612.3', '0.4')}\n${body}`), normTiming(`${vecFail('640.0', '12.9')}\n${body}`));
  const rev = (e, v) => `【文档/会话混合检索】命中 1 篇相关文档（scope: external-vector；向量；耗时 ${e}ms（向量 ${v}ms (embed=1ms, vector=2ms)，词法失败后降级））：`;
  assert.equal(normTiming(rev('30.0', '12.0')), normTiming(rev('31.5', '29.9')));
  // 词法内部耗时属于既定字段，不归一化。
  assert.notEqual(normTiming(vecFail('1.0', '1.0').replace('词法 1.5ms', '词法 2.5ms')), normTiming(vecFail('1.0', '1.0')));
  // 反证 1：正文 / 提示行中同形数值不归一化。
  assert.notEqual(normTiming(`${vecFail('1.0', '1.0')}\n说明：耗时 12.3ms）`), normTiming(`${vecFail('1.0', '1.0')}\n说明：耗时 45.6ms）`));
  assert.notEqual(normTiming(`${vecFail('1.0', '1.0')}\n•；耗时 12.3ms（x）`), normTiming(`${vecFail('1.0', '1.0')}\n•；耗时 45.6ms（x）`));
  // 反证 2：非法数字格式（前导零、两位小数、无小数）不得被归一化成合法格式。
  for (const bad of ['01.0', '1.00', '1']) {
    assert.notEqual(normTiming(vecFail(bad, '1.0')), normTiming(vecFail('1.0', '1.0')), `elapsed ${bad}`);
    assert.notEqual(normTiming(vecFail('1.0', bad)), normTiming(vecFail('1.0', '1.0')), `vector ${bad}`);
  }
  // 反证 3：非 hybrid 或非降级首行原样保留（基线 / 词法 / 双路成功）。
  const lexical = '【文档/会话全文检索】命中 1 篇相关文档（scope: default-branches；FTS5 相关度排序；耗时 1.5ms [OK]）：';
  assert.equal(normTiming(lexical), lexical);
  const both = '【文档/会话混合检索】命中 1 篇相关文档（scope: default-branches + external-vector；FTS5 + 向量 RRF (k=60)；耗时 12.3ms）：';
  assert.equal(normTiming(both), both);
});
