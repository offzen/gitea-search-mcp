#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * test/search-budget.test.mjs — v2.0.7 B1（X-04、X-08）搜索输出预算契约。
 *
 * 进程内：对 budgetSearchResponse 逐字节扫描预算，验证上限、整体单元、状态行优先级与计数一致。
 * 真实 stdio：所有断言针对 wrap() 之后的最终 MCP 文本——从文本独立解析的条目数、首行 N 与审计 returnedCount
 * 三者一致；覆盖恰好装满、中文与 emoji、64B 极小预算（状态码保留）、错误响应经 wrap() 兜底截断。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { _internal } from '../lib/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX = process.platform !== 'win32';
const bytes = (s) => Buffer.byteLength(s);
const HEADER_N_RE = /(?:返回|命中) (\d+) (?:条|篇)/;

// ── 进程内：预算引擎 ─────────────────────────────────────────────────────────
function codeSpec(units) {
  return {
    tool: 'search_code',
    header: (n) => ({ full: `返回 ${n} 条 / 全库命中 ${units.length} 条 / 1 个仓（扫了 1 个镜像仓；镜像 last_sync: 2026-12-05）`, short: `返回 ${n} 条` }),
    pre: [
      { text: '⚠️ PARTIAL_RESULT(GIT_SEARCH_FAILED): 1 个仓搜索失败，下列结果不完整。', priority: 1, code: '⚠️ PARTIAL_RESULT' },
      { text: '⚠️ SYNC_MOVED: search_code 已是只读工具，不再支持 sync 参数。', priority: 2, code: 'SYNC_MOVED' },
      '（有仓命中触顶，命中总数是下界；请缩小 query 或限定 repo）',
    ],
    units,
    post: [
      '',
      '提示：用 read_file(repo, path, ref) 读上面命中的文件全文。',
      { text: '⚠️ 安全护栏：已自动脱敏 2 处疑似密钥（规则：generic）。', priority: 5, code: '⚠️ SECRET_REDACTED' },
    ],
  };
}

function docsSpec(units) {
  return {
    tool: 'search_docs',
    header: (n) => ({ full: `【文档/会话全文检索】${n < units.length ? `返回 ${n} 篇相关文档（还有更多）` : `命中 ${n} 篇相关文档`}（scope: default-branches；FTS5 相关度排序）：`, short: `${n < units.length ? `返回 ${n} 篇相关文档（还有更多）` : `命中 ${n} 篇相关文档`}：` }),
    pre: [{ text: '⚠️ VECTOR_DEGRADED: 向量检索未启用，已自动降级为 FTS5 词法检索。', priority: 1, code: '⚠️ VECTOR_DEGRADED' }],
    units,
    post: ['', '提示：用 read_file(repo, path, ref) 读上面命中文档的全文。'],
  };
}

function checkInvariants(out, budget, spec, unitLineRe, label) {
  assert.ok(bytes(out.text) <= budget, `${label}: ${bytes(out.text)} > ${budget}`);
  assert.doesNotMatch(out.text, /\uFFFD/, `${label}: no replacement characters`);
  if (out.lastResort) assert.doesNotMatch(out.text, /\n/, `${label}: the last-resort cut is only for a lone status line`);
  const visibleUnits = spec.units.filter((u) => out.text.includes(u)).length;
  const unitLines = out.text.split('\n').filter((l) => unitLineRe.test(l)).length;
  assert.equal(out.kept, visibleUnits, `${label}: kept == whole units visible`);
  if (spec.tool === 'search_docs') {
    // 不出现只有标题的条目：每个标题行后面紧跟它的摘要行。
    const lines = out.text.split('\n');
    lines.forEach((l, i) => {
      if (l.startsWith('• [')) assert.ok((lines[i + 1] || '').startsWith('  摘要: '), `${label}: orphan title at budget ${budget}`);
    });
    assert.equal(unitLines, out.kept, `${label}: title lines == kept`);
  } else {
    assert.equal(unitLines, out.kept, `${label}: hit lines == kept`);
  }
  const m = HEADER_N_RE.exec(out.text);
  if (m) assert.equal(Number(m[1]), out.kept, `${label}: header N == kept`);
  else assert.equal(out.kept, 0, `${label}: without a header no unit may survive`);
}

test('B1 engine: every budget from 1B to full keeps the byte cap, whole units and N == kept (search_code, CJK + emoji)', () => {
  const { budgetSearchResponse } = _internal;
  const units = [
    'acme/app@main:docs/说明.md:3:内存溢出排查 🚀 第一步',
    'acme/app@main:src/a.js:10:const 中文 = "😀😀😀";',
    'acme/app@main:src/b.js:20:plain ascii line',
    'acme/lib@main:README.md:1:多字节 ✅ 混合 émoji 👍🏽 text',
  ];
  const spec = codeSpec(units);
  const full = budgetSearchResponse(spec, 1 << 20);
  assert.equal(full.truncated, false);
  const fullBytes = bytes(full.text);
  assert.deepEqual(budgetSearchResponse(spec, fullBytes), full, 'exactly full keeps everything without a notice');
  const oneShort = budgetSearchResponse(spec, fullBytes - 1);
  assert.equal(oneShort.truncated, true);
  for (let b = 1; b <= fullBytes; b++) {
    checkInvariants(budgetSearchResponse(spec, b), b, spec, /^acme\/[a-z]+@main:/, `code b=${b}`);
  }
});

test('B1 engine: a budget that fits only a document title drops the whole document', () => {
  const { budgetSearchResponse } = _internal;
  const units = [
    '• [acme/docs@main] guide/oom.md (OOM 恢复指南)\n  摘要: ' + '内存 cgroup 排查步骤 '.repeat(20),
    '• [acme/docs@main] guide/caddy.md (Caddy 证书)\n  摘要: 证书续期说明 🔐',
  ];
  const spec = docsSpec(units);
  const fullBytes = bytes(budgetSearchResponse(spec, 1 << 20).text);
  let sawTitleOnlyBudget = false;
  for (let b = 1; b <= fullBytes; b++) {
    const out = budgetSearchResponse(spec, b);
    checkInvariants(out, b, spec, /^• \[/, `docs b=${b}`);
    // “预算恰好只够一个标题”：去掉这篇文档后剩余空间 ≥ 标题行但 < 整个单元。
    const titleLine = units[0].split('\n')[0];
    if (out.kept === 0 && b - bytes(out.text) >= bytes(titleLine) + 1) sawTitleOnlyBudget = true;
  }
  assert.ok(sawTitleOnlyBudget, 'the sweep must include a budget where the title alone would have fitted');
});

test('B1 engine: status lines degrade by priority (low first) and the highest one survives to the end', () => {
  const { budgetSearchResponse } = _internal;
  const spec = codeSpec(['acme/app@main:a.js:1:x']);
  const marks = [
    ['PARTIAL_RESULT', 1], ['SYNC_MOVED', 2], ['OUTPUT_TRUNCATED|输出护栏', 4], ['SECRET_REDACTED|已自动脱敏', 5],
  ];
  const fullBytes = bytes(budgetSearchResponse(spec, 1 << 20).text);
  for (let b = 1; b < fullBytes; b++) {
    const out = budgetSearchResponse(spec, b);
    const present = marks.map(([re, p]) => [p, new RegExp(re).test(out.text)]);
    for (const [pLow, isLow] of present) {
      if (!isLow) continue;
      for (const [pHigh, isHigh] of present) {
        if (pHigh < pLow) assert.ok(isHigh, `b=${b}: priority ${pLow} kept while ${pHigh} dropped:\n${out.text}`);
      }
    }
  }
  // 64B：首行改短，状态行缩写为状态码，最高优先级的状态码保留。
  const tiny = budgetSearchResponse(spec, 64);
  assert.ok(bytes(tiny.text) <= 64);
  assert.match(tiny.text, /PARTIAL_RESULT/);
  // 1B：连状态码都放不下时，只输出按字符边界截断的前缀（可能为空），绝不超限。
  for (const b of [1, 2, 3, 4, 5]) assert.ok(bytes(budgetSearchResponse(spec, b).text) <= b);
});

test('B1 engine: header reservation covers every N (wording may change with N) and units never appear without a header', () => {
  const { budgetSearchResponse } = _internal;
  // 首行长度随 N 非单调变化（N=1 最长）：预留必须取所有 N 的最大值，不能切开文档或挤掉高优先级状态行。
  const odd = {
    tool: 'search_docs',
    header: (n) => {
      const short = n === 1 ? `1${'.'.repeat(30)}` : String(n);
      return { full: `Results: ${short}`, short };
    },
    pre: [{ text: 'REPO_NOT_IN_MIRROR', priority: 3, code: 'REPO_NOT_IN_MIRROR' }],
    units: ['T\nS', 'XX\nY'],
    post: [{ text: 'ERR', priority: 1, code: 'ERR' }],
  };
  for (let b = 1; b <= 160; b++) {
    const out = budgetSearchResponse(odd, b);
    assert.ok(bytes(out.text) <= b, `odd b=${b}`);
    const lines = out.text.split('\n');
    const whole = odd.units.filter((u) => out.text.includes(u)).length;
    assert.equal(out.kept, whole, `odd b=${b}: kept == whole units\n${out.text}`);
    for (const piece of ['T', 'S', 'XX', 'Y']) {
      if (lines.includes(piece)) assert.ok(whole > 0 && odd.units.some((u) => u.split('\n').includes(piece) && out.text.includes(u)), `odd b=${b}: split unit`);
    }
    if (b >= 3) assert.match(out.text, /ERR/, `odd b=${b}: the priority-1 status survives whenever it fits`);
    if (out.lastResort) assert.doesNotMatch(out.text, /\n/, `odd b=${b}: the last-resort cut is only for a lone status line\n${out.text}`);
    // 只有剩下一行时才允许按字节截断；多行输出中的每一行都必须完整。
    if (lines.length > 1) {
      const allowed = new Set(['REPO_NOT_IN_MIRROR', 'ERR', 'T', 'S', 'XX', 'Y']);
      for (let n = 0; n <= 2; n++) { allowed.add(odd.header(n).full); allowed.add(odd.header(n).short); }
      for (const l of lines) {
        assert.ok(allowed.has(l) || /^⚠️ (输出护栏：.*|OUTPUT_TRUNCATED)$/.test(l), `odd b=${b}: incomplete line ${JSON.stringify(l)}`);
      }
    }
  }
  // 去掉首行之后，不得因为后续省略状态行而放入结果单元。
  const headerless = {
    tool: 'search_code',
    header: (n) => ({ full: `Results: ${n}`, short: String(n) }),
    pre: [{ text: 'ERROR details', code: 'ERR', priority: 1 }],
    units: ['x', 'abcdefgh'],
    post: [],
  };
  for (let b = 1; b <= 80; b++) {
    const out = budgetSearchResponse(headerless, b);
    assert.ok(bytes(out.text) <= b, `headerless b=${b}`);
    const lines = out.text.split('\n');
    if (lines.includes('x')) assert.match(lines[0], /^(Results: )?\d+$/, `headerless b=${b}: unit without a count header\n${out.text}`);
    const n = /^(?:Results: )?(\d+)$/.exec(lines[0]);
    if (n) assert.equal(Number(n[1]), out.kept, `headerless b=${b}`);
  }
});

test('B1 engine: guardrail guidance names GITEA_MAX_SEARCH_BYTES for both tools and files_only only for search_code', () => {
  const { budgetSearchResponse } = _internal;
  const long = 'z'.repeat(1500);
  const code = budgetSearchResponse({ ...codeSpec([`acme/app@main:a.js:1:${long}`, `acme/app@main:b.js:1:${long}`]) }, 2000);
  assert.match(code.text, /输出护栏/);
  assert.match(code.text, /GITEA_MAX_SEARCH_BYTES/);
  assert.match(code.text, /files_only=true/);
  const docs = budgetSearchResponse({ ...docsSpec([`• [a@main] x.md (t)\n  摘要: ${long}`, `• [a@main] y.md (t)\n  摘要: ${long}`]) }, 2000);
  assert.match(docs.text, /输出护栏/);
  assert.match(docs.text, /GITEA_MAX_SEARCH_BYTES/);
  assert.doesNotMatch(docs.text, /files_only/);
});

test('B1 engine: empty or whitespace-only units are dropped instead of silently counted', () => {
  const { budgetSearchResponse } = _internal;
  const onlyBlank = budgetSearchResponse(codeSpec(['', '   \n  ']), 1 << 20);
  assert.equal(onlyBlank.kept, 0);
  assert.match(onlyBlank.text, /^返回 0 条/);
  const mixed = budgetSearchResponse(codeSpec(['', 'acme/app@main:a.js:1:x', '  \n ']), 1 << 20);
  assert.equal(mixed.kept, 1);
  assert.match(mixed.text, /^返回 1 条/);
});

test('B1 engine: low-priority status lines omit before header, allowing units to survive', () => {
  const { budgetSearchResponse } = _internal;
  const spec = {
    tool: 'search_code',
    header: (n) => ({ full: `Results ${n} full header`, short: `N=${n}` }),
    pre: [{ text: 'ERROR_DETAIL', priority: 1, code: 'ERR' }],
    units: ['U1'],
    post: [{ text: '⚠️ 安全护栏：已自动脱敏 1 处疑似密钥', priority: 5, code: '⚠️ SECRET_REDACTED' }],
  };
  // Budget fits `N=1` (3) + `ERR` (3) + `U1` (2) + 2 newlines = 10B, but NOT with `⚠️ SECRET_REDACTED` (19B).
  const out = budgetSearchResponse(spec, 12);
  assert.equal(out.kept, 1);
  assert.match(out.text, /^N=1\nERR\nU1$/);
});

// ── 真实 stdio：wrap() 之后的最终 MCP 文本 ─────────────────────────────────────
function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-b1-budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });
  spawnSync('git', ['init', '-q', '--bare', path.join(mirror, 'acme', 'app.git')]);
  const codeJson = path.join(dir, 'code.json');
  const docsJson = path.join(dir, 'docs.json');
  const errFile = path.join(dir, 'fail.txt');
  const cli = path.join(dir, 'fake-gts');
  fs.writeFileSync(cli, [
    '#!/bin/sh',
    `if [ -f "${errFile}" ]; then cat "${errFile}" >&2; exit 2; fi`,
    `if [ "$1" = "-D" ]; then cat "${docsJson}"; else cat "${codeJson}"; fi`,
    '',
  ].join('\n'), { mode: 0o755 });
  const auditLog = path.join(dir, 'audit.jsonl');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    GITEA_MIRROR_ROOT: mirror, GITEA_OWNERS: 'acme',
  };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_|GITEA_AUDIT_|GITEA_MAX_)/.test(key)) delete env[key];
  }
  Object.assign(env, { GITEA_SEARCH_CLI: cli, GITEA_AUDIT_LOG: auditLog });
  return { env, codeJson, docsJson, errFile, auditLog };
}

async function call(fx, budget, name, args, extraEnv = {}) {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  fs.rmSync(fx.auditLog, { force: true });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path.join(ROOT, 'bin', 'mcp-server')],
    env: { ...fx.env, GITEA_MAX_SEARCH_BYTES: String(budget), ...extraEnv }, stderr: 'pipe',
  });
  const client = new Client({ name: 'b1-budget', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    const res = await client.callTool({ name, arguments: args });
    const lines = fs.existsSync(fx.auditLog) ? fs.readFileSync(fx.auditLog, 'utf8').trim().split('\n') : [];
    const rec = lines.length ? JSON.parse(lines[lines.length - 1]) : {};
    return { text: res.content[0].text, isError: Boolean(res.isError), rec };
  } finally {
    await client.close().catch(() => {});
  }
}

function assertConsistent(r, budget, unitRe, label) {
  assert.ok(bytes(r.text) <= budget, `${label}: ${bytes(r.text)}B > ${budget}B`);
  assert.doesNotMatch(r.text, /\uFFFD/, label);
  const visible = r.text.split('\n').filter((l) => unitRe.test(l)).length;
  const m = HEADER_N_RE.exec(r.text);
  const headerN = m ? Number(m[1]) : 0;
  assert.equal(headerN, visible, `${label}: header N vs visible units\n${r.text}`);
  assert.equal(r.rec.returned_count ?? 0, visible, `${label}: audit returned_count vs visible units`);
  return visible;
}

const CODE_ROWS = [
  { repo: 'acme/app', ref: 'main', path: 'docs/说明.md', line: 3, text: '内存溢出排查 🚀 第一步', commit: 'c1' },
  { repo: 'acme/app', ref: 'main', path: 'src/a.js', line: 10, text: 'const 中文 = "😀😀😀";', commit: 'c1' },
  { repo: 'acme/app', ref: 'main', path: 'src/b.js', line: 20, text: 'plain ascii line', commit: 'c1' },
  { repo: 'acme/app', ref: 'main', path: 'README.md', line: 1, text: '多字节 ✅ 混合 👍🏽 text', commit: 'c1' },
];
const DOCS_ROWS = [
  { repo: 'acme/app', ref: 'main', path: 'guide/oom.md', title: 'OOM 恢复指南', snippet: '内存 cgroup 排查步骤 '.repeat(12) },
  { repo: 'acme/app', ref: 'main', path: 'guide/caddy.md', title: 'Caddy 证书 🔐', snippet: '证书续期说明' },
];

test('B1 stdio: search_code final MCP text — exact fit, CJK/emoji budgets, 64B status code, counts agree', { skip: !POSIX && 'POSIX-only', timeout: 120000 }, async (t) => {
  const fx = makeFixture(t);
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: CODE_ROWS, total: CODE_ROWS.length, repos_hit: 1, repos_scanned: 1 }));
  const unitRe = /^acme\/app@main:/;
  const full = await call(fx, 131072, 'search_code', { query: 'x', max_results: 10 });
  assert.doesNotMatch(full.text, /输出护栏/);
  const fullBytes = bytes(full.text);
  assert.equal(assertConsistent(full, 131072, unitRe, 'full'), CODE_ROWS.length);
  const exact = await call(fx, fullBytes, 'search_code', { query: 'x', max_results: 10 });
  assert.equal(exact.text, full.text, 'a result that fits at the exact limit keeps all rows');
  for (const b of [fullBytes - 1, Math.floor(fullBytes * 0.8), Math.floor(fullBytes * 0.6), Math.floor(fullBytes * 0.4), 120]) {
    const r = await call(fx, b, 'search_code', { query: 'x', max_results: 10 });
    assertConsistent(r, b, unitRe, `b=${b}`);
    assert.match(r.text, /输出护栏|OUTPUT_TRUNCATED/, `b=${b}: truncation is announced`);
  }
  const tiny = await call(fx, 64, 'search_code', { query: 'x', max_results: 10, sync: true });
  assertConsistent(tiny, 64, unitRe, 'b=64');
  assert.match(tiny.text, /SYNC_MOVED/, '64B keeps the SYNC_MOVED status code');
});

test('B1 stdio: search_docs final MCP text — whole documents only, counts agree, 64B keeps the status code', { skip: !POSIX && 'POSIX-only', timeout: 120000 }, async (t) => {
  const fx = makeFixture(t);
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: DOCS_ROWS, total: DOCS_ROWS.length, total_relation: 'eq' }));
  const unitRe = /^• \[/;
  const full = await call(fx, 131072, 'search_docs', { query: 'x', mode: 'lexical' });
  const fullBytes = bytes(full.text);
  assert.equal(assertConsistent(full, 131072, unitRe, 'docs full'), DOCS_ROWS.length);
  const exact = await call(fx, fullBytes, 'search_docs', { query: 'x', mode: 'lexical' });
  assert.equal(exact.text, full.text);
  const firstUnit = full.text.split('\n').findIndex((l) => unitRe.test(l));
  const titleEnd = full.text.split('\n').slice(0, firstUnit + 1).join('\n');
  // 预算刚好覆盖首行到第一篇标题：标题单独放不下摘要，该文档整体丢弃。
  for (const b of [bytes(titleEnd) + 1, bytes(titleEnd) + 40, fullBytes - 1, 300]) {
    const r = await call(fx, b, 'search_docs', { query: 'x', mode: 'lexical' });
    assertConsistent(r, b, unitRe, `docs b=${b}`);
    const lines = r.text.split('\n');
    lines.forEach((l, i) => { if (unitRe.test(l)) assert.match(lines[i + 1] || '', /^ {2}摘要: /, `docs b=${b}: orphan title`); });
    assert.doesNotMatch(r.text, /files_only/, 'files_only guidance is search_code only');
  }
  // 向量关闭时 hybrid 回退带 VECTOR_DEGRADED 状态行；64B 时保留状态码。
  const tiny = await call(fx, 64, 'search_docs', { query: 'x', mode: 'hybrid' });
  assertConsistent(tiny, 64, unitRe, 'docs b=64');
  assert.match(tiny.text, /VECTOR_DEGRADED/);
});

test('B1 stdio: an oversized error response is capped by the wrap() fallback', { skip: !POSIX && 'POSIX-only', timeout: 60000 }, async (t) => {
  const fx = makeFixture(t);
  fs.writeFileSync(fx.errFile, `fatal: ${'失败原因 '.repeat(400)}\n`);
  for (const [name, args] of [['search_code', { query: 'x' }], ['search_docs', { query: 'x', mode: 'lexical' }]]) {
    const r = await call(fx, 256, name, args);
    assert.equal(r.isError, true, name);
    assert.ok(bytes(r.text) <= 256, `${name}: ${bytes(r.text)}B`);
    assert.doesNotMatch(r.text, /\uFFFD/, name);
  }
});

// ── V7-04：零可见单元时的预算与审计一致性（引擎级，跨平台；Windows 门禁同样执行）──────────
// 假 CLI 用 Node 脚本实现：POSIX 直接执行（shebang 指向当前 node），Windows 经 .cmd 包装，不依赖 POSIX stdio 信号。
function makeV704Fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-v704-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'acme'), { recursive: true });
  const init = spawnSync('git', ['init', '-q', '--bare', path.join(mirror, 'acme', 'app.git')], { encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const codeJson = path.join(dir, 'code.json');
  const docsJson = path.join(dir, 'docs.json');
  const script = path.join(dir, 'fake-gts.cjs');
  fs.writeFileSync(script, [
    `#!${process.execPath}`,
    "const fs = require('fs');",
    `const file = process.argv[2] === '-D' ? ${JSON.stringify(docsJson)} : ${JSON.stringify(codeJson)};`,
    "process.stdout.write(fs.readFileSync(file, 'utf8'));",
    '',
  ].join('\n'), { mode: 0o755 });
  let cli = script;
  if (!POSIX) {
    cli = path.join(dir, 'fake-gts.cmd');
    fs.writeFileSync(cli, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  const auditLog = path.join(dir, 'audit.jsonl');
  const env = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
    GITEA_MIRROR_ROOT: mirror, GITEA_OWNERS: 'acme',
  };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_|GITEA_AUDIT_|GITEA_MAX_)/.test(key)) delete env[key];
  }
  Object.assign(env, { GITEA_SEARCH_CLI: cli, GITEA_AUDIT_LOG: auditLog });
  return { env, codeJson, docsJson, auditLog };
}

// 超长 repo / ref：任何一条结果单元都放不进小预算（小行宽）。
const V704_REPO = `acme/${'very-long-repository-name-'.repeat(12)}x`;
const V704_REF = `refs/heads/${'feature-branch-segment-'.repeat(12)}y`;
const V704_BUDGET = 256;

function assertZeroBudgetConsistency(r, tool, unitRe, maxBytes = V704_BUDGET) {
  assert.equal(r.isError, false, `${tool}: response must succeed\n${r.text}`);
  assert.ok(bytes(r.text) <= maxBytes, `${tool}: ${bytes(r.text)}B > ${maxBytes}B`);
  assert.doesNotMatch(r.text, /�/, tool);
  assert.equal(r.rec.tool, tool, `${tool}: the audit entry for this call must exist`);
  assert.ok(Object.prototype.hasOwnProperty.call(r.rec, 'returned_count'), `${tool}: audit entry must carry returned_count`);
  assert.equal(r.rec.returned_count, 0, `${tool}: audit returned_count must be exactly 0`);
  assert.equal(r.rec.guardrail_truncated, true, `${tool}: guardrail truncation must be recorded`);
  const visible = r.text.split('\n').filter((l) => unitRe.test(l));
  assert.deepEqual(visible, [], `${tool}: no result unit may be visible\n${r.text}`);
  const m = HEADER_N_RE.exec(r.text);
  if (m) assert.equal(Number(m[1]), 0, `${tool}: header N must be 0\n${r.text}`);
  assert.ok(!r.text.includes(V704_REPO), `${tool}: the long repo must be dropped`);
  assert.ok(!r.text.includes(V704_REF), `${tool}: the long ref must be dropped`);
}

test('V7-04-code-zero-budget-consistency', { timeout: 60000 }, async (t) => {
  const fx = makeV704Fixture(t);
  const rows = [1, 2, 3].map((i) => ({ repo: V704_REPO, ref: V704_REF, path: `src/f${i}.js`, line: i, text: `needle ${i}`, commit: 'c1' }));
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: rows, total: rows.length, repos_hit: 1, repos_scanned: 1 }));
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: [], total: 0, total_relation: 'eq' }));
  const r = await call(fx, V704_BUDGET, 'search_code', { query: 'needle', max_results: 10 });
  assertZeroBudgetConsistency(r, 'search_code', /^acme\/very-long-repository-name-/);
  assert.equal(r.rec.matched_total, rows.length, 'search_code: matched_total keeps the pre-budget hit count');
  const rSmallLine = await call(fx, 64, 'search_code', { query: 'needle', max_results: 10 }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rSmallLine, 'search_code', /^acme\/very-long-repository-name-/, 64);
});

test('V7-04-docs-zero-budget-consistency', { timeout: 60000 }, async (t) => {
  const fx = makeV704Fixture(t);
  const rows = [1, 2].map((i) => ({ repo: V704_REPO, ref: V704_REF, path: `guide/doc${i}.md`, title: `Doc ${i}`, snippet: `needle snippet ${i}` }));
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: rows, total: rows.length, total_relation: 'eq' }));
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 1 }));
  const r = await call(fx, V704_BUDGET, 'search_docs', { query: 'needle', mode: 'lexical' });
  assertZeroBudgetConsistency(r, 'search_docs', /^• \[/);
  const rLine1 = await call(fx, V704_BUDGET, 'search_docs', { query: 'needle', mode: 'lexical' }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rLine1, 'search_docs', /^• \[/);
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: [{ repo: 'r', ref: 'x', path: 'docs/report final.md', title: 'a deliberately long title', snippet: 'needle' }], total: 1, total_relation: 'eq' }));
  const rSpace = await call(fx, 64, 'search_docs', { query: 'needle', mode: 'lexical' }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rSpace, 'search_docs', /^•/, 64);
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: rows, total: rows.length, total_relation: 'eq' }));
  const rLine5 = await call(fx, V704_BUDGET, 'search_docs', { query: 'needle', mode: 'lexical' }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rLine5, 'search_docs', /^•/);
  const rLine3 = await call(fx, V704_BUDGET, 'search_docs', { query: 'needle', mode: 'lexical' }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rLine3, 'search_docs', /^•/);
  const rSmallLine = await call(fx, 64, 'search_docs', { query: 'needle', mode: 'lexical' }, { GITEA_MAX_LINE_BYTES: '200' });
  assertZeroBudgetConsistency(rSmallLine, 'search_docs', /^• \[/, 64);
});

test('R7 MCP search_code keeps 200B multibyte suggestions and omits 201B lines intact', { timeout: 60000 }, async (t) => {
  const fx = makeV704Fixture(t);
  const exactRepo = 'acme/' + '仓'.repeat(60) + 'x';
  const longRepo = 'acme/' + '仓'.repeat(60) + 'xy';
  const exact = 'Did you mean: ' + exactRepo;
  assert.equal(bytes(exact), 200); assert.equal(bytes('Did you mean: ' + longRepo), 201);
  for (const repo of [exactRepo, longRepo]) {
    fs.writeFileSync(fx.codeJson, JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 1, repo_unmatched: ['acme/missing'], repo_suggestions: [repo], note: 'REPO_NOT_IN_MIRROR' }));
    const result = await call(fx, 131072, 'search_code', { query: 'needle', repo: 'acme/missing' }, { GITEA_MAX_LINE_BYTES: '200' });
    assert.equal(result.isError, false);
    if (repo === exactRepo) assert.ok(result.text.split('\n').includes(exact));
    else assert.ok(!result.text.split('\n').some(line => line.startsWith('Did you mean:')));
    assert.doesNotMatch(result.text, /输出护栏|OUTPUT_TRUNCATED/);
  }
});

test('R7 MCP search_docs keeps 200B multibyte suggestions and omits 201B lines intact', { timeout: 60000 }, async (t) => {
  const fx = makeV704Fixture(t);
  const exactRepo = 'acme/' + '仓'.repeat(60) + 'x';
  const longRepo = 'acme/' + '仓'.repeat(60) + 'xy';
  const exact = 'Did you mean: ' + exactRepo;
  assert.equal(bytes(exact), 200); assert.equal(bytes('Did you mean: ' + longRepo), 201);
  for (const repo of [exactRepo, longRepo]) {
    fs.writeFileSync(fx.docsJson, JSON.stringify({ results: [], total: 0, total_relation: 'eq', repo_unmatched: ['acme/missing'], repo_suggestions: [repo], note: 'REPO_NOT_IN_MIRROR' }));
    const result = await call(fx, 131072, 'search_docs', { query: 'needle', mode: 'lexical', repo: 'acme/missing' }, { GITEA_MAX_LINE_BYTES: '200' });
    assert.equal(result.isError, false);
    if (repo === exactRepo) assert.ok(result.text.split('\n').includes(exact));
    else assert.ok(!result.text.split('\n').some(line => line.startsWith('Did you mean:')));
    assert.doesNotMatch(result.text, /Did you mean:.*\[…201B\]/);
  }
});

// ── M1-5：suppressZeroScopeHint 经 budgetSearchResponse 与 wrap() 的最终 MCP 文本（跨平台假 CLI）────────
test('M1-5 stdio: KIND_NOT_INDEXED suppresses the reword hint only when every requested kind is missing, and survives small budgets', { timeout: 60000 }, async (t) => {
  const fx = makeV704Fixture(t);
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 1 }));
  const REWORD_RE = /FTS 仅覆盖每仓默认分支/;

  // 全部请求 kind 均缺失：报 KIND_NOT_INDEXED 且抑制换词提示。
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: [], total: 0, total_relation: 'eq', unindexed_kinds: ['session'] }));
  const suppressed = await call(fx, 131072, 'search_docs', { query: 'x', mode: 'lexical', kind: 'session' });
  assert.equal(suppressed.isError, false, suppressed.text);
  assert.match(suppressed.text, /KIND_NOT_INDEXED: .*kind=session.*换关键词重试不会产生命中/);
  assert.doesNotMatch(suppressed.text, REWORD_RE);
  assert.equal(suppressed.rec.returned_count ?? 0, 0);

  // 小预算：KIND_NOT_INDEXED 作为状态行缩写为状态码保留，最终文本不超上限。
  const small = await call(fx, 200, 'search_docs', { query: 'x', mode: 'lexical', kind: 'session' });
  assert.ok(bytes(small.text) <= 200, `${bytes(small.text)}B > 200B`);
  assert.match(small.text, /KIND_NOT_INDEXED/);
  assert.doesNotMatch(small.text, REWORD_RE);

  // 仅部分缺失：报 KIND_NOT_INDEXED（部分）并保留换词提示与分词诊断（正常提示）。
  fs.writeFileSync(fx.docsJson, JSON.stringify({
    results: [], total: 0, total_relation: 'eq', unindexed_kinds: ['session'], missing_term_positions: [1],
  }));
  const partial = await call(fx, 131072, 'search_docs', { query: 'zzz hello', mode: 'lexical', kind: 'doc,session' });
  assert.equal(partial.isError, false, partial.text);
  assert.match(partial.text, /KIND_NOT_INDEXED: .*kind=session.*其余已请求 kind 仍有索引/);
  assert.match(partial.text, /FTS5：第 1 个分词/);
  assert.match(partial.text, REWORD_RE);

  // 无 kind 缺失：正常零命中换词提示。
  fs.writeFileSync(fx.docsJson, JSON.stringify({ results: [], total: 0, total_relation: 'eq' }));
  const normal = await call(fx, 131072, 'search_docs', { query: 'x', mode: 'lexical', kind: 'doc' });
  assert.doesNotMatch(normal.text, /KIND_NOT_INDEXED/);
  assert.match(normal.text, REWORD_RE);
});

// ── v2.0.8 P5：search_docs 仓名建议是普通说明行，极小预算可整行省略，任何预算都不越 B1 上限 ──────────────
// Each check starts a fresh stdio server. Cover tiny budgets, status retention,
// and the full-reply boundary without sweeping dozens of server starts per mode.
function p5Budgets(fullText) {
  const fullBytes = bytes(fullText);
  return [16, 64, 72, 128, 160, fullBytes - 1, fullBytes];
}

test('P5 stdio: search_docs repo suggestions render as a plain context line, are omitted at tiny budgets, never exceed B1', { timeout: 120000 }, async (t) => {
  const fx = makeV704Fixture(t);
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 1 }));
  const hexSecret = ['ghp', '0123456789abcdef0123456789abcdef0123'].join('_');
  fs.writeFileSync(fx.docsJson, JSON.stringify({
    total: 0, results: [], repos_hit: 0, repos_scanned: 0,
    repo_unmatched: ['app-docz'],
    repo_suggestions: ['acme/app-docs', 'bad suggestion!', `acme/${hexSecret}`, 'acme/app', 'acme/extra4'],
    note: 'REPO_NOT_IN_MIRROR: 镜像里没有匹配该 -r 的仓；用 gts --repos 查看可用仓名',
  }));
  const SUGGEST_RE = /^Did you mean: (.+)$/m;
  for (const mode of ['lexical', 'hybrid']) {
    const full = await call(fx, 131072, 'search_docs', { query: 'x', mode, repo: 'app-docz' });
    assert.equal(full.isError, false, full.text);
    assert.match(full.text, /REPO_NOT_IN_MIRROR/);
    if (mode === 'hybrid') assert.match(full.text, /VECTOR_DEGRADED/);
    const list = SUGGEST_RE.exec(full.text)?.[1].split(', ');
    const fullLine = SUGGEST_RE.exec(full.text)[0];
    // 与 search_code 同一过滤/限额/脱敏：非法项丢弃、最多 3 个、hex 秘密形态被脱敏。
    assert.equal(list?.length, 3, full.text);
    assert.equal(list[0], 'acme/app-docs');
    assert.ok(!full.text.includes(hexSecret), `${mode}: secret-shaped suggestion must be redacted`);
    assert.doesNotMatch(full.text, /bad suggestion|extra4/);
    assert.equal(full.rec.zero_hit_reason, 'repo_unmatched');
    // 普通说明行优先级：先于状态码被省略；REPO_NOT_IN_MIRROR 状态（码）仍保留；任何预算都不越界。
    let omittedAt = null;
    for (const budget of p5Budgets(full.text)) {
      const r = await call(fx, budget, 'search_docs', { query: 'x', mode, repo: 'app-docz' });
      assert.equal(r.isError, false, r.text);
      assert.ok(bytes(r.text) <= budget, `${mode}@${budget}: ${bytes(r.text)}B > ${budget}B`);
      assert.doesNotMatch(r.text, /�/);
      if (budget >= 160) assert.match(r.text, /REPO_NOT_IN_MIRROR/, `${mode}@${budget}`);
      if (!SUGGEST_RE.test(r.text)) omittedAt = budget;
      else assert.ok(r.text.split('\n').includes(fullLine), `${mode}@${budget}: suggestion line must be complete or omitted`);
    }
    assert.ok(omittedAt !== null && omittedAt >= 64, `${mode}: small budgets must omit the suggestion line`);
  }
});

// ── v2.0.8 P5 修正：仓名形似状态码时建议行仍是普通说明行（不按内容升级为状态、不被缩成第二个状态码）；
//    并覆盖真实向量失败（嵌入端口拒绝连接）后回落词法结果的 hybrid。
test('P5-fix stdio: status-code-shaped repo suggestions stay plain context lines across budgets (lexical, vector-off hybrid, vector-failed hybrid)', { timeout: 180000 }, async (t) => {
  const fx = makeV704Fixture(t);
  fs.writeFileSync(fx.codeJson, JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 1 }));
  fs.writeFileSync(fx.docsJson, JSON.stringify({
    total: 0, results: [], repos_hit: 0, repos_scanned: 0,
    repo_unmatched: ['REPO_NOT_IN_MIRROX'],
    repo_suggestions: ['team-a/REPO_NOT_IN_MIRROR', 'team-a/KIND_NOT_INDEXED'],
    note: 'REPO_NOT_IN_MIRROR: 镜像里没有匹配该 -r 的仓；用 gts --repos 查看可用仓名',
  }));
  const deadPort = await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
  const vectorFailEnv = {
    GITEA_VECTOR_ENABLED: '1', GITEA_EMBED_PROVIDER: 'tei', GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${deadPort}/embed`,
    GITEA_EMBED_DIMENSION: '4', GITEA_VECTOR_URL: `http://127.0.0.1:${deadPort}`, GITEA_VECTOR_COLLECTION: 'p5_docs',
  };
  const fullLine = 'Did you mean: team-a/REPO_NOT_IN_MIRROR, team-a/KIND_NOT_INDEXED';
  // 向量失败用例的 repo 取镜像中存在的 acme/app，使向量路径真正发出嵌入请求并因端口拒绝连接而失败；
  // 词法侧（假 gts）仍报告未匹配与建议，从而覆盖“真实向量失败后回落词法结果”的渲染路径。
  const cases = [['lexical', {}, 'REPO_NOT_IN_MIRROX'], ['hybrid', {}, 'REPO_NOT_IN_MIRROX'], ['hybrid', vectorFailEnv, 'app']];
  for (const [mode, extraEnv, repo] of cases) {
    const label = `${mode}${extraEnv.GITEA_VECTOR_ENABLED ? '+vector-failed' : ''}`;
    const args = { query: 'x', mode, repo };
    const full = await call(fx, 131072, 'search_docs', args, extraEnv);
    assert.equal(full.isError, false, full.text);
    if (mode === 'hybrid') assert.match(full.text, /VECTOR_DEGRADED/, label);
    assert.ok(full.text.split('\n').includes(fullLine), `${label}: full suggestion line expected\n${full.text}`);
    assert.equal(full.rec.zero_hit_reason, 'repo_unmatched', label);
    let omittedAt = null;
    for (const budget of p5Budgets(full.text)) {
      const r = await call(fx, budget, 'search_docs', args, extraEnv);
      assert.equal(r.isError, false, r.text);
      assert.ok(bytes(r.text) <= budget, `${label}@${budget}: ${bytes(r.text)}B > ${budget}B`);
      const lines = r.text.split('\n');
      const sugg = lines.filter((l) => l.startsWith('Did you mean'));
      // 建议行要么整行原样保留，要么完全省略。
      assert.ok(sugg.length === 0 || (sugg.length === 1 && sugg[0] === fullLine), `${label}@${budget}: clipped suggestion ${JSON.stringify(sugg)}`);
      if (!sugg.length) omittedAt = budget;
      // 状态只来自真正的状态行：REPO_NOT_IN_MIRROR 状态至多一行，建议行绝不缩成 KIND_NOT_INDEXED 状态码。
      const statusLines = lines.filter((l) => !l.startsWith('Did you mean') && /REPO_NOT_IN_MIRROR/.test(l));
      assert.ok(statusLines.length <= 1, `${label}@${budget}: duplicate status ${JSON.stringify(statusLines)}`);
      assert.ok(!lines.some((l) => !l.startsWith('Did you mean') && /KIND_NOT_INDEXED/.test(l)), `${label}@${budget}: suggestion promoted to KIND_NOT_INDEXED status`);
      if (budget >= 160) assert.equal(statusLines.length, 1, `${label}@${budget}: real status must stay`);
    }
    assert.ok(omittedAt !== null && omittedAt >= 64, `${label}: small budgets must omit the suggestion line`);
  }
});
