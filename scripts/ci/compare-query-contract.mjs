#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
/**
 * v2.0.7 A3 契约比较：把当前源码树与基线源码树（v2.0.6 检出，已 npm ci）逐项比较。
 *
 *   node scripts/ci/compare-query-contract.mjs <baseline-root> [--expect-baseline-version 2.0.6] [--docs-description auto|approved|baseline]
 *     [--expect-baseline-oid <40-hex>]
 *
 * 0. 给出 --expect-baseline-oid 时，基线根必须是 Git 检出：HEAD 完整 OID 与之相等且已跟踪文件无改动，
 *    否则立即失败（不跳过、不降级为只核对版本号）；
 *
 * 1. 完整 --dump-schema：单独断言 version；锁定所有工具名、入参 schema 与其他工具描述与基线一致，
 *    并对已批准的 search_docs.description 变更（M1-5 / 88409ba）作显式正向断言；
 * 2. --dump-schema --compact：与基线逐字节一致（若 compact 未变更）；
 * 3. 同一 fixture 上，有限数字 query（0、123）在 search_code 与 search_docs 的 lexical / semantic / hybrid /
 *    向量关闭回退分支，以及 search_code {query:"x", sync:true}，isError 与 CLI argv 与基线一致，
 *    并对 B1 输出格式变化（M1-3）作显式正向断言。
 * 4. 候选的别名与标准调用比较只归一化 v2.0.8 P2 新增的 hybrid 降级耗时数值（两次独立执行必然不同）；
 *    与基线的比较不做任何归一化。
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normTiming } from './norm-timing.mjs';

const CURRENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const args = process.argv.slice(2);
const BASELINE = args[0] ? path.resolve(args[0]) : '';
const vIdx = args.indexOf('--expect-baseline-version');
const BASELINE_VERSION = vIdx >= 0 ? args[vIdx + 1] : '2.0.6';
const dIdx = args.indexOf('--docs-description');
const DOCS_DESC_MODE = dIdx >= 0 ? args[dIdx + 1] : 'approved';
const oIdx = args.indexOf('--expect-baseline-oid');
const BASELINE_OID = oIdx >= 0 ? String(args[oIdx + 1] ?? '') : '';
if (!BASELINE || !fs.existsSync(path.join(BASELINE, 'bin', 'mcp-server'))) {
  console.error('usage: compare-query-contract.mjs <baseline-root> [--expect-baseline-version X.Y.Z] [--docs-description auto|approved|baseline] [--expect-baseline-oid <40-hex>]');
  process.exit(2);
}
if (oIdx >= 0) {
  if (!/^[0-9a-f]{40}$/.test(BASELINE_OID)) {
    console.error(`QUERY_CONTRACT_BASELINE_OID_INVALID: expected full 40-hex OID, got ${JSON.stringify(BASELINE_OID)}`);
    process.exit(2);
  }
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const git = (...a) => spawnSync('git', ['--no-pager', '-c', 'core.fsmonitor=', '-C', BASELINE, ...a], { encoding: 'utf8', env: gitEnv, timeout: 20000 });
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const actual = head.status === 0 ? head.stdout.trim() : '';
  if (actual !== BASELINE_OID) {
    console.error(`QUERY_CONTRACT_BASELINE_OID_MISMATCH: expected ${BASELINE_OID} actual ${actual || '<not a git checkout>'}`);
    process.exit(3);
  }
  const dirty = git('status', '--porcelain', '--untracked-files=no');
  if (dirty.status !== 0 || dirty.stdout.trim() !== '') {
    console.error(`QUERY_CONTRACT_BASELINE_DIRTY: tracked files differ from ${BASELINE_OID}`);
    process.exit(3);
  }
  console.log(`QUERY_CONTRACT_BASELINE_OID_OK ${BASELINE_OID}`);
}
if (!['auto', 'approved', 'baseline'].includes(DOCS_DESC_MODE)) {
  console.error(`invalid --docs-description: ${DOCS_DESC_MODE}`);
  process.exit(2);
}
const CURRENT_VERSION = JSON.parse(fs.readFileSync(path.join(CURRENT, 'package.json'), 'utf8')).version;

const APPROVED_SEARCH_DOCS_DESC =
  '在本地 Gitea / Forgejo / Git 镜像所有仓库的默认分支中，对 Markdown 文档、会话导出（如 dsh-session-archive，仅当其仓位于已配置 owners 内并已索引）、配置模板（含 *.env.example）与手册执行 SQLite FTS5 全文检索（scope: default-branches），并支持按需切换只读外部向量或三维 RRF 混合检索（mode="lexical"|"semantic"|"hybrid"，异常自动降级词法）。' +
  'SQLite warm query 可毫秒级返回；MCP 端到端延迟还包含 Python/jieba 进程冷启动。' +
  '比普通代码搜索更适合查找历史排查记录、配置说明、决策原因与既往方案（多词长查询 0 命中时自动回退相关度部分词匹配）。' +
  '内置 jieba 中文分词与多词跨行检索（覆盖用户消息与助手回复）。当内置 session_search 查中文或多词返回 0 命中时，应首选本工具（可设 kind="session"；若返回 KIND_NOT_INDEXED，说明本镜像未收录会话导出，应改用宿主的其它会话检索途径），严禁手写脚本全量解压 .zstd 会话文件。';

const problems = [];
const note = (msg) => problems.push(msg);

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}

function dump(root, compact) {
  const r = spawnSync(process.execPath, [path.join(root, 'bin', 'mcp-server'), '--dump-schema', ...(compact ? ['--compact'] : [])], {
    encoding: 'utf8', timeout: 20000, env: { ...process.env, GITEA_COMPACT_TOOL_DESC: '' },
  });
  if (r.status !== 0) note(`${root}: --dump-schema${compact ? ' --compact' : ''} exit ${r.status}: ${r.stderr}`);
  return r.stdout;
}

// 1 + 2. schema
{
  const base = JSON.parse(dump(BASELINE, false));
  const cur = JSON.parse(dump(CURRENT, false));
  if (base.version !== BASELINE_VERSION) note(`baseline version ${base.version} != ${BASELINE_VERSION}`);
  if (cur.version !== CURRENT_VERSION) note(`current version ${cur.version} != package.json ${CURRENT_VERSION}`);
  delete base.version;
  delete cur.version;

  const baseDocs = Array.isArray(base.functions) ? base.functions.find((t) => t.name === 'search_docs') : null;
  const curDocs = Array.isArray(cur.functions) ? cur.functions.find((t) => t.name === 'search_docs') : null;
  let baseDesc = '';
  let curDesc = '';
  if (!baseDocs || !curDocs) {
    note('missing search_docs function in schema');
  } else {
    baseDesc = baseDocs.description;
    curDesc = curDocs.description;
    const matchesApproved = curDesc === APPROVED_SEARCH_DOCS_DESC;
    const matchesBaseline = curDesc === baseDesc;
    if (DOCS_DESC_MODE === 'approved' && !matchesApproved) {
      note('search_docs.description does not match approved M1-5 (88409ba) text');
    } else if (DOCS_DESC_MODE === 'baseline' && !matchesBaseline) {
      note('search_docs.description differs from baseline in baseline mode');
    } else if (DOCS_DESC_MODE === 'auto' && !matchesApproved && !matchesBaseline) {
      note('search_docs.description matches neither baseline nor approved M1-5 text');
    }
    baseDocs.description = '<CHECKED_SEPARATELY>';
    curDocs.description = '<CHECKED_SEPARATELY>';
  }

  if (JSON.stringify(sortKeys(base)) !== JSON.stringify(sortKeys(cur))) {
    note('full schema (version and search_docs.description excluded) differs from baseline');
  }
  const baseCompact = dump(BASELINE, true);
  const curCompact = dump(CURRENT, true);
  const normCompact = (raw, ver, desc) => {
    const obj = JSON.parse(raw);
    obj.version = '<VER>';
    const fn = Array.isArray(obj.functions) ? obj.functions.find((t) => t.name === 'search_docs') : null;
    if (fn) fn.description = '<DESC>';
    return JSON.stringify(obj);
  };
  if (normCompact(baseCompact, BASELINE_VERSION, baseDesc) !== normCompact(curCompact, CURRENT_VERSION, curDesc)) {
    note('compact schema (excluding version and approved search_docs.description) differs from baseline');
  }
}

// 3. behaviour on numeric queries + B1 output format assertion
function makeFixture(dir, embedPort, vector) {
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'team-a'), { recursive: true });
  spawnSync('git', ['init', '-q', '--bare', path.join(mirror, 'team-a', 'app-docs.git')]);
  const spawnLog = path.join(dir, 'spawn.log');
  const cli = path.join(dir, 'fake-gts');
  fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${spawnLog}"\necho '{"results":[],"total":0,"repos_hit":0,"repos_scanned":1}'\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), GITEA_MIRROR_ROOT: mirror, GITEA_OWNERS: 'team-a' };
  for (const key of Object.keys(env)) {
    if (/^(GITQ_|GTS_|GITEA_SEARCH_|GITEA_VECTOR_|GITEA_EMBED_|GITEA_AUDIT_)/.test(key)) delete env[key];
  }
  env.GITEA_SEARCH_CLI = cli;
  if (vector) {
    Object.assign(env, {
      GITEA_VECTOR_ENABLED: '1', GITEA_EMBED_PROVIDER: 'tei', GITEA_EMBED_QUERY_URL: `http://127.0.0.1:${embedPort}/embed`,
      GITEA_EMBED_DIMENSION: '4', GITEA_VECTOR_URL: `http://127.0.0.1:${embedPort}`, GITEA_VECTOR_COLLECTION: 'a3_docs',
    });
  }
  return { env, spawnLog, dir };
}

// Alias maps and injected defaults are part of the compatibility contract,
// including non-search aliases which are absent from tools/list.
for (const name of ['TOOL_ALIASES', 'TOOL_ALIAS_DEFAULTS']) {
  const declaration = (root) => {
    const source = fs.readFileSync(path.join(root, 'lib', 'server.mjs'), 'utf8');
    const start = source.indexOf(`const ${name} = {`);
    const end = source.indexOf('\n};', start);
    if (start < 0 || end < 0) throw new Error(`Missing ${name} in ${root}`);
    return source.slice(start, end);
  };
  if (declaration(BASELINE) !== declaration(CURRENT)) note(`${name} differs from baseline`);
}

const CASES = [];
for (const q of [0, 123]) {
  CASES.push({ vector: true, name: 'search_code', arguments: { query: q } });
  for (const mode of ['lexical', 'semantic', 'hybrid']) CASES.push({ vector: true, name: 'search_docs', arguments: { query: q, mode } });
  for (const mode of ['hybrid', 'semantic']) CASES.push({ vector: false, name: 'search_docs', arguments: { query: q, mode } });
  CASES.push({ vector: false, name: 'search_docs', arguments: { query: q } });
}
CASES.push({ vector: false, name: 'search_code', arguments: { query: 'x', sync: true } });
for (const family of ['gitea', 'gitorca']) {
  for (const suffix of ['', '_docs', '_semantic', '_hybrid']) {
    CASES.push({ vector: true, name: `search_${family}${suffix}`, arguments: { query: 'needle' } });
  }
}

CASES.push({ vector: true, name: 'search_code', arguments: { query: 'needle' } });
for (const mode of [undefined, 'semantic', 'hybrid']) {
  CASES.push({ vector: true, name: 'search_docs', arguments: { query: 'needle', ...(mode ? { mode } : {}) } });
}

async function runCases(root, embedPort) {
  const { Client } = await import(path.join(CURRENT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'index.js'));
  const { StdioClientTransport } = await import(path.join(CURRENT, 'node_modules', '@modelcontextprotocol', 'sdk', 'dist', 'esm', 'client', 'stdio.js'));
  const out = [];
  for (const c of CASES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gts-a3-contract-'));
    try {
      // Each sample gets a fresh server: simulated 5xx failures otherwise trip the
      // stateful vector circuit and make later alias comparisons depend on order.
      const fx = makeFixture(dir, embedPort, c.vector);
      const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'bin', 'mcp-server')], env: fx.env, stderr: 'pipe' });
      const client = new Client({ name: 'a3-contract', version: '1.0.0' }, { capabilities: {} });
      await client.connect(transport);
      try {
        const res = await client.callTool({ name: c.name, arguments: c.arguments });
        const argv = fs.existsSync(fx.spawnLog) ? fs.readFileSync(fx.spawnLog, 'utf8') : '';
        const norm = (s) => String(s).split(dir).join('<FIXTURE>');
        out.push({ case: c, isError: Boolean(res.isError), text: norm(res.content?.[0]?.text ?? ''), argv: norm(argv) });
      } finally {
        await client.close().catch(() => {});
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return out;
}

const embedCalls = [];
const embed = http.createServer((req, res) => { embedCalls.push(req.url); res.writeHead(503); res.end('{}'); });
await new Promise((r) => embed.listen(0, '127.0.0.1', r));
try {
  const port = embed.address().port;
  const base = await runCases(BASELINE, port);
  const cur = await runCases(CURRENT, port);
  // v2.0.8 P2：hybrid 降级首行新增服务端经过时间与向量分支耗时，别名与标准调用是两次独立执行，
  // 数值必然不同。只在候选的别名 vs 标准调用比较中归一化这些新增耗时数值；
  // 基线比较不归一化，格式、isError、argv、schema、别名默认值与 B1 断言保持原样。
  // Successful lexical work and semantic failures must remain distinguishable.
  for (const family of ['gitea', 'gitorca']) {
    for (const suffix of ['', '_docs', '_semantic', '_hybrid']) {
      const alias = cur.find((r) => r.case.name === `search_${family}${suffix}`);
      const name = suffix ? 'search_docs' : 'search_code';
      const mode = ['_semantic', '_hybrid'].includes(suffix) ? suffix.slice(1) : undefined;
      const canonical = cur.find((r) => r.case.name === name && r.case.arguments.query === 'needle' && r.case.arguments.mode === mode);
      if (!alias || !canonical || alias.isError !== canonical.isError || alias.argv !== canonical.argv || normTiming(alias.text) !== normTiming(canonical.text)) {
        note(`alias runtime behaviour differs: search_${family}${suffix}`);
      }
    }
  }
  const semantic = cur.find((r) => r.case.name === 'search_docs' && r.case.arguments.query === 'needle' && r.case.arguments.mode === 'semantic');
  const hybrid = cur.find((r) => r.case.name === 'search_docs' && r.case.arguments.query === 'needle' && r.case.arguments.mode === 'hybrid');
  if (semantic.isError === hybrid.isError && semantic.argv === hybrid.argv) note('fixture does not distinguish semantic and hybrid');
  for (let i = 0; i < base.length; i++) {
    const a = base[i];
    const b = cur[i];
    if (a.isError !== b.isError || a.argv !== b.argv) {
      note(`isError/argv differs for ${JSON.stringify(a.case)}:\n  baseline isError=${a.isError} argv=${JSON.stringify(a.argv)}\n  current  isError=${b.isError} argv=${JSON.stringify(b.argv)}`);
    }
    if (!b.isError) {
      // B1 output format positive assertions: never "undefined", expected B1 zero-hit header present
      if (b.text.includes('"undefined"')) {
        note(`B1 output contains "undefined" for ${JSON.stringify(a.case)}: ${JSON.stringify(b.text.slice(0, 200))}`);
      }
      if (a.case.name === 'search_code' && !b.text.includes('返回 0 条')) {
        note(`B1 search_code output missing "返回 0 条" for ${JSON.stringify(a.case)}: ${JSON.stringify(b.text.slice(0, 200))}`);
      }
      if (a.case.name === 'search_docs' && !b.text.includes('命中 0 篇相关文档')) {
        note(`B1 search_docs output missing "命中 0 篇相关文档" for ${JSON.stringify(a.case)}: ${JSON.stringify(b.text.slice(0, 200))}`);
      }
      if (a.case.arguments.sync === true && !b.text.includes('SYNC_MOVED')) {
        note(`search_code sync:true missing SYNC_MOVED banner: ${JSON.stringify(b.text.slice(0, 200))}`);
      }
    }
  }
  console.log(`compared ${base.length} behaviour cases; embed calls observed: ${embedCalls.length}`);
} finally {
  embed.close();
}

if (problems.length) {
  for (const p of problems) console.error(`QUERY_CONTRACT_DIFF: ${p}`);
  process.exit(1);
}
console.log(`QUERY_CONTRACT_OK baseline=${BASELINE_VERSION} current=${CURRENT_VERSION}`);
