#!/usr/bin/env node
/**
 * gitea-search-mcp —— 把本地 Gitea / Forgejo / Git 裸镜像暴露成通用 MCP 工具。
 *
 * 为什么需要它：Gitea/Forgejo 服务端未开 repo indexer 时，网页/API 无法跨仓搜文件内容；
 * 本服务基于本地 bare mirror，让任意 MCP 宿主（Claude Desktop / Cursor / Cline /
 * Windsurf / Codex / DSH 等）直接搜到并读出可复用内容（代码、脚本、compose、runbook、
 * 排障记录、文档与导出会话）。
 *
 * 工具（v2.x 标准裸名；tools/call 透明兼容 v1.x search_gitea* 与历史 search_gitorca*）：
 *   search_code        内容 / 路径 / 提交信息搜索（跨全部镜像仓、全部本地分支）
 *   search_docs        文档 / 会话 / 配置 / 脚本 SQLite FTS5 + Jieba 全文检索
 *   read_file          按 仓+路径[+ref] 读文件全文（搜到之后直接取用）
 *   list_repositories  列出镜像里的仓（可按名字过滤）
 *   sync_mirror        显式同步镜像，并报告索引结果及仓单覆盖范围
 *
 * 依赖：Python 3.10+、jieba、gts CLI（bin/gts 或已安装的 gts / gts.exe）、
 *       本地 bare 镜像、@modelcontextprotocol/sdk（本目录 node_modules）。
 *
 * 注意：stdout 只能出现 JSON-RPC，日志与废弃告警一律走 stderr。
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from './config.mjs';
import { readSyncState } from './mirror-state.mjs';
import { createAuditLogger } from './audit.mjs';
import { findPrivateKeyLineIndices, getSecurityPolicy, isSensitivePath, mightBePemBlockLine, redactSecrets, redactSecretsByLine, stripCredentialEnv } from './security.mjs';
import { createVectorCircuit } from './vector-circuit.mjs';
import { embedQuery } from './vector-embed.mjs';
import { createVectorStore, matchLocalMirrorRepos } from './vector-store.mjs';
import { fuseRrf } from './vector-rrf.mjs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const MODULE_DIR = import.meta.dirname || path.dirname(fileURLToPath(import.meta.url));
const PKG_META = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SERVER_NAME = 'gitea-search-mcp';
const SERVER_VERSION = PKG_META.version || '0.0.0';

const SERVER_INSTRUCTIONS = [
  'gitea-search-mcp 使用准则（本地 Git 裸镜像混合检索）：',
  '1. 先定位再精读：先用 search_code(files_only:true) 或 search_docs（默认 max_results=5）定位 owner/repo、path 与行号，再用 read_file(repo, path, ref, offset, limit) 切片读取（需要精确行号时传 line_numbers:true），切勿盲目抓取整文件。',
  '2. 双层检索分工：中文短语、跨行多词、排障记录与历史会话优先用 search_docs（会话导出仅在其归档仓位于已配置 owners 内并已索引时可检索，否则 kind="session" 返回 KIND_NOT_INDEXED；默认 mode="lexical" 走 SQLite FTS5 + jieba，仅覆盖默认分支 scope: default-branches；启用外部只读向量服务时可选 mode="semantic"|"hybrid"；严禁手写脚本全量解压 .zstd 会话）；精确标识符、文件路径(mode="path")、提交记录(mode="message")、非默认分支或标签(include_tags:true)用 search_code。',
  '3. 同步写边界：search_code / search_docs / read_file / list_repositories 严格只读；sync_mirror 是唯一写镜像工具（会 prune 上游已删分支），仅在刚 push 且急需检索新提交时显式调用一次（支持传 repo 局部快刷），严禁在循环或每次查询前调用。',
  '4. 状态横幅语义：全库命中 ≥ N 条为单仓触顶下界；PARTIAL_RESULT 表示部分仓搜索失败（勿断言其余仓零命中）；PARTIAL_SYNC 表示部分仓/组织同步失败；SYNC_BUSY 表示已有同步运行中；SYNC_DEGRADED 表示枚举回退缓存/本地目录；SYNC_MOVED 表示 search_code 已忽略旧 sync 参数；VECTOR_DEGRADED / FTS_DEGRADED 表示 hybrid 降级单路召回；VECTOR_DISABLED / VECTOR_UNAVAILABLE 表示 semantic 向量端点未启用或不可用；MIRROR_STALE 表示距上次完整同步已超 24h；KIND_NOT_INDEXED 表示所请求的部分或全部 kind 在当前 owners 范围内没有任何文档：全部缺失时换词重试无效，应去掉 kind 过滤或改用宿主其它检索途径；仅部分缺失时可去掉缺失的 kind，或针对其余已索引 kind 换词重试（hybrid 向量与 FTS 双路均成功时不报此码）。',
].join('\n');

let _runtimeInitialized = false;
let EFFECTIVE_CONFIG = {
  mirror_root: '',
  owners: [],
  sources: { mirror_root: 'uninitialized', owners: 'missing' },
  config_path: null,
  valid: false,
  errors: ['config not initialized'],
  warnings: [],
};
let MIRROR_ROOT = '';
let OWNERS = [];
let OWNER = '';
let MIRROR = '';
let CONFIG_ERROR = '';
let MAX_READ_BYTES = 60000;
let READ_DEFAULT_LINES = 400;
let MAX_RESULTS = 200;
let MAX_SEARCH_BYTES = 131072;
let MAX_LINE_BYTES = 2000;
let MAX_CONCURRENCY = 4;
let MAX_BLOB_BYTES = 32 * 1024 * 1024;
let MAX_CHILD_OUTPUT_BYTES = 64 * 1024 * 1024;
let SYNC_TIMEOUT_MS = 900 * 1000;
const _WARNED_ENV = new Set();

function readEnvWithLegacy(primary, legacy) {
  if (process.env[primary] !== undefined && process.env[primary] !== '') {
    return process.env[primary];
  }
  if (legacy && process.env[legacy] !== undefined && process.env[legacy] !== '') {
    if (!_WARNED_ENV.has(legacy)) {
      _WARNED_ENV.add(legacy);
      log(`⚠️ 环境变量 ${legacy} 已废弃，请改用 ${primary}。`);
    }
    return process.env[legacy];
  }
  return undefined;
}

function ensureRuntimeConfig() {
  if (_runtimeInitialized) return EFFECTIVE_CONFIG;
  _runtimeInitialized = true;
  EFFECTIVE_CONFIG = resolveConfig({ projectDir: path.join(MODULE_DIR, '..') });
  MIRROR_ROOT = EFFECTIVE_CONFIG.mirror_root;
  OWNERS = EFFECTIVE_CONFIG.owners;
  OWNER = OWNERS[0] || '';
  MIRROR = OWNER ? path.join(MIRROR_ROOT, OWNER) : MIRROR_ROOT;
  CONFIG_ERROR = EFFECTIVE_CONFIG.valid ? '' : `CONFIG_ERROR: ${EFFECTIVE_CONFIG.errors.join('; ')}`;
  // Trigger legacy GITQ_* deprecation warnings when set, then bind runtime caps directly from
  // EFFECTIVE_CONFIG.runtime_policy so --show-effective-config and MCP enforcement share one SSOT.
  readEnvWithLegacy('GITEA_MAX_READ_BYTES', 'GITQ_MAX_READ_BYTES');
  readEnvWithLegacy('GITEA_READ_DEFAULT_LINES', 'GITQ_READ_DEFAULT_LINES');
  readEnvWithLegacy('GITEA_MAX_RESULTS', 'GITQ_MAX_RESULTS');
  readEnvWithLegacy('GITEA_MAX_SEARCH_BYTES', 'GITQ_MAX_SEARCH_BYTES');
  readEnvWithLegacy('GITEA_MAX_LINE_BYTES', 'GITQ_MAX_LINE_BYTES');
  const rp = EFFECTIVE_CONFIG.runtime_policy || {};
  MAX_READ_BYTES = rp.max_read_bytes || 60000;
  READ_DEFAULT_LINES = rp.read_default_lines || 400;
  MAX_RESULTS = rp.max_results || 200;
  MAX_SEARCH_BYTES = rp.max_search_bytes || 131072;
  MAX_LINE_BYTES = rp.max_line_bytes || 2000;
  MAX_CONCURRENCY = rp.max_concurrency || 4;
  MAX_BLOB_BYTES = rp.max_blob_bytes || 32 * 1024 * 1024;
  MAX_CHILD_OUTPUT_BYTES = rp.max_child_output_bytes || 64 * 1024 * 1024;
  SYNC_TIMEOUT_MS = (rp.sync_timeout_sec || 900) * 1000;
  return EFFECTIVE_CONFIG;
}

/** 截断到字节上限，并退掉残缺的 UTF-8 序列（**含孤立首字节**，否则切出半个汉字会漏 U+FFFD）。 */
function truncateUtf8(s, maxBytes) {
  const bytes = Buffer.from(s);
  let end = Math.min(bytes.length, Math.max(0, maxBytes));
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
}

/**
 * v2.0.7 B1：搜索输出的预算契约（search_code / search_docs 共用）。
 *
 * 输入：
 *   header(n)  → { full, short }：首行；n 是最终保留的结果单元数，预算完成后才生成。
 *   pre / post → 位于结果单元之前 / 之后的行，按原顺序输出。带 priority（1 最高 … 5）的是必保状态行，
 *                带 code（缩写时只剩状态码）；不带 priority 的是说明行，预算不足时静默省略。
 *   units      → 结果单元（search_code 一条命中、search_docs 一篇文档；可含多行），整体保留或整体丢弃。
 *   tool       → 决定输出护栏提示里的指引（files_only 只出现在 search_code）。
 *
 * 规则：首行、全部换行分隔符和提示行都计入 MAX_SEARCH_BYTES。状态行先于结果单元计入预算。
 * 预算不足时依次：首行改短格式 → 状态行按优先级从低到高缩写为状态码 → 再按同样顺序省略。
 * 首行和护栏提示按最大可能位数预留。字节上限是最高优先级：仍放不下时按 UTF-8 字符边界截断整段文本。
 */
const SEARCH_STATUS_PRIORITY = Object.freeze({ error: 1, syncMoved: 2, repoUnmatched: 3, guardrail: 4, security: 5 });

function clipSearchLine(line, counter) {
  const originalBytes = Buffer.byteLength(line);
  if (originalBytes <= MAX_LINE_BYTES) return line;
  counter.clipped += 1;
  const tag = `[…${originalBytes}B]`;
  const tagBytes = Buffer.byteLength(tag);
  if (tagBytes >= MAX_LINE_BYTES) return truncateUtf8(line, MAX_LINE_BYTES).toString('utf8');
  return truncateUtf8(line, MAX_LINE_BYTES - tagBytes).toString('utf8') + tag;
}

function searchGuardrailNotice(tool, clipped, dropped, budget) {
  const guide = tool === 'search_code'
    ? '要全部命中请缩小 max_results、限定 repo，或用 files_only=true 只列文件后再 read_file；护栏上限可经 env GITEA_MAX_SEARCH_BYTES 调大。'
    : '要全部命中请缩小 max_results 或限定 repo；护栏上限可经 env GITEA_MAX_SEARCH_BYTES 调大。';
  return `⚠️ 输出护栏：截断 ${clipped} 行，省略 ${dropped} 项（预算 ${budget}B）。${guide}`;
}

function budgetSearchResponse({ header, pre = [], units = [], post = [], tool }, budget = MAX_SEARCH_BYTES) {
  const counter = { clipped: 0 };
  const clipBlock = (text) => String(text).split('\n').map((line) => clipSearchLine(line, counter)).join('\n');
  const norm = (entry) => (typeof entry === 'string' ? { text: entry } : entry);
  const preE = pre.map(norm).map((e) => ({ ...e, text: clipBlock(e.text) }));
  const postE = post.map(norm).map((e) => ({ ...e, text: clipBlock(e.text) }));
  const rawUnits = units.map((u) => String(u)).filter((u) => u.trim().length > 0);
  const hasVisibleUnitContent = (u) => u.replace(/^[\s•]+/gm, '').trim().length > 0;
  const unitTexts = rawUnits.map((unit) => {
    const clipped = clipBlock(unit);
    // Keep the entire document label, including paths with spaces.
    const label = tool === 'search_docs' ? unit.split('\n', 1)[0] : null;
    return label && clipped.split('\n', 1)[0] !== label ? '' : clipped;
  }).filter(hasVisibleUnitContent);
  const bytes = (t) => Buffer.byteLength(t);
  const assemble = (headerText, preLines, unitLines, postLines, notice) => {
    const out = [];
    if (headerText !== null) out.push(headerText);
    out.push(...preLines, ...unitLines, ...postLines);
    if (notice !== null) out.push(notice);
    return out.join('\n');
  };

  // 全部放得下且没有截断任何行：原样输出，不加护栏提示。
  if (counter.clipped === 0) {
    const all = assemble(header(unitTexts.length).full, preE.map((e) => e.text), unitTexts, postE.map((e) => e.text), null);
    if (bytes(all) <= budget) return { text: all, kept: unitTexts.length, truncated: false };
  }

  // 需要护栏提示：它本身是 4 级状态行。
  const statusEntries = [...preE, ...postE].filter((e) => e.priority);
  const notice = { priority: SEARCH_STATUS_PRIORITY.guardrail, code: '⚠️ OUTPUT_TRUNCATED', text: null };
  statusEntries.push(notice);
  for (const e of statusEntries) e.state = 'full';
  let headerState = 'full';
  const maxUnits = unitTexts.length;
  const reservedNotice = searchGuardrailNotice(tool, counter.clipped, rawUnits.length, budget);
  const statusText = (e) => {
    if (e.state === 'omit') return null;
    if (e === notice) return e.state === 'full' ? reservedNotice : e.code;
    return e.state === 'full' ? e.text : e.code;
  };
  // 必保部分的字节数（不含结果单元和说明行）：每行加 1 个换行分隔，最后整体减 1。
  const headerText = (n) => (headerState === 'omit' ? null : header(n)[headerState]);
  // 首行按所有可能的 N（0…单元数）中最长的一种预留：位数和措辞（如“还有更多”）都可能随 N 变化。
  const headerMax = { full: 0, short: 0 };
  for (let n = 0; n <= maxUnits; n++) {
    const h = header(n);
    headerMax.full = Math.max(headerMax.full, bytes(h.full));
    headerMax.short = Math.max(headerMax.short, bytes(h.short));
  }
  const mandatoryCost = () => {
    let total = 0;
    let lines = 0;
    if (headerState !== 'omit') { total += headerMax[headerState]; lines += 1; }
    for (const e of statusEntries) {
      const t = statusText(e);
      if (t === null) continue;
      total += bytes(t); lines += 1;
    }
    return { total: total + Math.max(0, lines - 1), lines };
  };
  // 降级顺序：首行改短 → 状态行按优先级从低到高缩写为状态码 → 低优先级状态行（5..2）按优先级从低到高省略
  // → 去掉首行（此时已放不下任何结果单元，N 为 0）→ 最高优先级状态行（1），但至少留下优先级最高的一行，由最终的字节截断处理。
  const steps = [() => { headerState = 'short'; }];
  for (let p = 5; p >= 1; p--) {
    for (const e of statusEntries) if (e.priority === p) steps.push(() => { e.state = 'code'; });
  }
  for (let p = 5; p >= 2; p--) {
    for (const e of statusEntries) if (e.priority === p) steps.push(() => { e.state = 'omit'; });
  }
  steps.push(() => { headerState = 'omit'; });
  for (const e of statusEntries) if (e.priority === 1) steps.push(() => { e.state = 'omit'; });
  let cost = mandatoryCost();
  for (const step of steps) {
    if (cost.total <= budget || cost.lines <= 1) break;
    step();
    cost = mandatoryCost();
  }

  // 去掉了首行时不放入任何结果单元和说明行（没有首行就没有可见的 N）；之后若空间允许，恢复 N=0 的短首行。
  const headerless = headerState === 'omit';
  if (headerless && cost.total + bytes(header(0).short) + 1 <= budget) {
    headerState = 'short';
    cost = mandatoryCost();
  }
  // 结果单元按顺序整体放入（前缀语义）；放不下的单元连同其后的单元整体丢弃。
  let used = cost.total;
  const keptUnits = [];
  for (const u of headerless ? [] : unitTexts) {
    const add = bytes(u) + 1;
    if (used + add > budget) break;
    keptUnits.push(u);
    used += add;
  }
  // 说明行：剩余预算放得下就保留，放不下就省略。
  const keepContext = new Set();
  for (const e of headerless ? [] : [...preE, ...postE]) {
    if (e.priority) continue;
    const add = bytes(e.text) + 1;
    if (used + add > budget) continue;
    keepContext.add(e);
    used += add;
  }
  const kept = keptUnits.length;
  const dropped = rawUnits.length - kept;
  const realNotice = notice.state === 'full' ? searchGuardrailNotice(tool, counter.clipped, dropped, budget) : statusText(notice);
  const lineOf = (e) => (e.priority ? statusText(e) : (keepContext.has(e) ? e.text : null));
  const text = assemble(
    headerText(kept),
    preE.map(lineOf).filter((t) => t !== null),
    keptUnits,
    postE.map(lineOf).filter((t) => t !== null),
    realNotice,
  );
  if (bytes(text) <= budget) return { text, kept, truncated: true };
  // 字节上限是硬承诺：连状态码都放不下时（此时只剩一行状态，没有结果单元），按 UTF-8 字符边界截断。
  const mandatoryOnly = assemble(
    headerText(0),
    preE.filter((e) => e.priority).map(statusText).filter((t) => t !== null),
    [],
    postE.filter((e) => e.priority).map(statusText).filter((t) => t !== null),
    statusText(notice),
  );
  // lastResort 供测试断言：正确预留时，只有剩一行状态才会走到这里。
  return { text: truncateUtf8(mandatoryOnly, budget).toString('utf8'), kept: 0, truncated: true, lastResort: true };
}

function log(...a) {
  process.stderr.write(`[${SERVER_NAME}] ` + a.join(' ') + '\n');
}

function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// ── Windows 平台适配 ────────────────────────────────────────────────────────
// 背景（见 HANDOFF-2026-10-28 与 admin-input 两份分析）：
//   1) Windows 的 CreateProcess **只认 PE 文件**，没有 shebang 机制 ⇒ bin/gts（python 脚本、
//      无扩展名）在 Windows 上根本无法被 spawn 执行。必须有一个 .exe 入口
//      （pip install 生成的 console_scripts launcher，或 PyInstaller 产物）。
//   2) 旧代码 fs.accessSync(c, X_OK) 在 Windows 上**可执行性判定退化为存在性检查**，
//      会把 bin/gts 误判成「找到了」，随后 spawn 失败抛 EFTYPE/ENOEXEC —— 用户看到的
//      不是那条友好的「找不到 gts CLI」提示，而是莫名其妙的错误。这里改为按平台判定。
//   3) .cmd / .bat 是**批处理**，不在 CreateProcess 的直执行范围内，只能靠 shell:true
//      交给 cmd.exe 展开（见 run()）。因此 findSearchCli 必须把选中的类型带出去。
const IS_WIN = process.platform === 'win32';
let NEXT = null;
try { NEXT = await import('./next-actions.mjs'); } catch (error) { log('optional next-actions unavailable:', error?.message || error); }
const WIN_EXEC_EXTS = ['.exe', '.com'];
const WIN_SHELL_EXTS = ['.cmd', '.bat'];

/**
 * 平台感知的路径归一化：把用户传入的 path 转成 git tree object 内可定位的形式。
 *
 * git tree object 内部一律以 "/" 分隔，所以 Windows 侧传来的 "docs\readme.md"
 * 必须转成 "docs/readme.md" 才能命中。但反斜杠在两类文件系统上语义相反：
 *   - Windows (NTFS)："\" 是保留分隔符，文件名里不可能出现 → 见到即可安全转换
 *   - POSIX (ext4/APFS)："\" 是**合法文件名字符**，"a\b.md" 是真实存在的单文件名，
 *     Git 会如实保留。无脑转换会让 git show 静默返回另一个文件（"a/b.md"）的内容，
 *     且不报错 —— 调用方（含 LLM）会拿着错误内容继续推理。
 * 因此 POSIX 侧必须保持路径原样，只剥除首部 "/" 以对齐 git 的相对路径语义。
 */
function normalizeGitPath(p) {
  const s = String(p || '');
  return IS_WIN ? s.replace(/\\/g, '/').replace(/^\/+/, '') : s.replace(/^\/+/, '');
}

/** Windows 下判定该路径能否被 CreateProcess 直接执行（PE），或需 shell 展开（批处理）。 */
function classifyWinExecutable(p) {
  const ext = path.extname(String(p)).toLowerCase();
  if (WIN_EXEC_EXTS.includes(ext)) return 'direct';
  if (WIN_SHELL_EXTS.includes(ext)) return 'shell';
  return null; // .py / 无扩展名（bin/gts）等一律不可执行
}

/** 跨平台的可执行性判定。返回 'direct' | 'shell' | null。 */
function probeExecutable(c) {
  try {
    const st = fs.statSync(c);
    if (!st.isFile()) return null;
    if (IS_WIN) return classifyWinExecutable(c);
    fs.accessSync(c, fs.constants.X_OK);
    return 'direct';
  } catch {
    return null;
  }
}

/**
 * PATH 命中的「像不像本项目 CLI」启发式诊断 —— **不是安全边界，不构成身份校验**。
 *
 * 它只是跑一次 `--help` 再匹配文本：任何恶意/同名程序都可以印出 "gitea" 字样蒙混过关，
 * 而且「为了校验先执行它」本身就是在运行不可信程序。因此真正的安全约束是机械的、发生在
 * 执行任何候选之前：PATH 只接受绝对路径目录（safePathDirs），命中后做 realpath 并重新校验
 * 可执行性（见 resolveSearchCli）。
 *
 * 本函数保留的唯一用途是可用性提示：实测 Linux 上 22 个 PATH 目录 × 3 个基名会生成 63 个
 * 候选，其中恰好叫 gts 的别家程序（例如 libgts-bin 的 GNU Triangulated Surface 工具）
 * 会被「可执行」选中，随后报含糊的「输出无法解析」。命中该启发式失败时跳过并给出明确提示。
 * 固定安装位（/usr/local/bin、~/bin、dist 产物）属官方约定位置，不做诊断。
 */
const GTS_IDENTITY_RE = /gitea|gitq|dsh-search/i;

function looksLikeGtsCli(bin, kind, spawnSyncFn = spawnSync) {
  try {
    const r = spawnSyncFn(bin, ['--help'], {
      env: stripCredentialEnv(process.env, IS_WIN), // C11：探测不传凭据
      timeout: 5000,
      windowsHide: true,
      shell: IS_WIN && kind === 'shell',
      encoding: 'utf8',
      maxBuffer: 256 * 1024,
    });
    if (r.error || r.status === null) return false;
    return GTS_IDENTITY_RE.test(`${r.stdout || ''}\n${r.stderr || ''}`);
  } catch {
    return false;
  }
}

/**
 * 机械约束：PATH 只接受**绝对路径**目录。
 * 空项、`.`、相对路径（含 Windows 的 `C:foo`）一律拒绝——它们会让进程在当前工作目录
 * （可能是被检出的不可信仓库）里解析出同名可执行文件并运行。返回 { dirs, rejected }，
 * rejected 保留原文（空项用 '(空项)' 表示）以便给出可诊断的提示。
 */
function safePathDirs(rawPath) {
  const dirs = [];
  const rejected = [];
  if (rawPath === undefined || rawPath === null) return { dirs, rejected }; // PATH 未设置：没有任何项
  for (const raw of String(rawPath).split(path.delimiter)) {
    const d = raw.trim().replace(/^"|"$/g, '');
    if (d && path.isAbsolute(d)) dirs.push(d);
    else rejected.push(raw.trim() === '' ? '(空项)' : raw);
  }
  return { dirs, rejected };
}

/** 显式 GTS_BIN/GITQ_BIN 不可用时，给出具体原因。 */
function explainUnusable(c) {
  let st;
  try { st = fs.statSync(c); } catch (e) { return e.code === 'ENOENT' ? '文件不存在' : `无法访问（${e.code || e.message}）`; }
  if (!st.isFile()) return '不是普通文件';
  if (IS_WIN) return '在 Windows 上不是可执行文件（需要 .exe 或 .cmd）';
  return '没有执行权限';
}

// 探测结果缓存：候选已从 11 个膨胀到 69 个（含 PATH 派生），且全部是同步 statSync，
// 会阻塞事件循环。search/list/docs 每次工具调用都会触发一次，必须缓存。
// 例外：显式指定 GTS_BIN/GITQ_BIN 时不缓存——那是用户自救路径，改了应立即生效。
let _cachedSearchCli = null;
let _searchCliResolved = false;

// 固定安装根下的可信 .venv 探测：严格锚定服务端自身安装根（MODULE_DIR/..），
// 绝不读取 process.cwd() 或 GITEA_MIRROR_ROOT（防止不可信工作区/镜像植入恶意虚拟环境），
// 拒绝符号链接、POSIX 组/全局可写（0o022）或非当前用户/root 持有的目录与入口文件。
function isTrustedOwnedNode(st, isWin) {
  if (st.isSymbolicLink()) return false;
  if (!isWin) {
    if ((st.mode & 0o022) !== 0) return false;
    if (typeof process.getuid === 'function') {
      const uid = process.getuid();
      if (st.uid !== 0 && st.uid !== uid) return false;
    }
  }
  return true;
}

function hasExplicitCliEnv(env = process.env) {
  return Boolean(env && (env.GITEA_SEARCH_CLI || env.GTS_BIN || env.GITQ_BIN));
}

function hasExplicitVenvEnv(env = process.env) {
  return Object.prototype.hasOwnProperty.call(env, 'GITEA_VENV_PATH')
    || Object.prototype.hasOwnProperty.call(env, 'GITQ_VENV_PATH');
}

function resolveTrustedVenvDir(venvDir, isWin = IS_WIN) {
  try {
    if (!venvDir) return null;
    const st = fs.lstatSync(venvDir);
    if (!st.isDirectory() || !isTrustedOwnedNode(st, isWin)) return null;
    const subDir = path.join(venvDir, isWin ? 'Scripts' : 'bin');
    let hasTrustedSub = false;
    try {
      const subSt = fs.lstatSync(subDir);
      if (!subSt.isDirectory() || !isTrustedOwnedNode(subSt, isWin)) return null;
      hasTrustedSub = true;
    } catch (e) {
      if (e && e.code !== 'ENOENT') return null;
    }
    const libDir = path.join(venvDir, isWin ? 'Lib' : 'lib');
    let hasTrustedLib = false;
    try {
      const libSt = fs.lstatSync(libDir);
      if (!libSt.isDirectory() || !isTrustedOwnedNode(libSt, isWin)) return null;
      hasTrustedLib = true;
      if (isWin) {
        const sp = path.join(libDir, 'site-packages');
        let spSt = null;
        try {
          spSt = fs.lstatSync(sp);
        } catch (e) {
          if (!e || e.code !== 'ENOENT') return null;
        }
        if (spSt && (!spSt.isDirectory() || !isTrustedOwnedNode(spSt, isWin))) return null;
      } else {
        for (const ent of fs.readdirSync(libDir, { withFileTypes: true })) {
          if (!/^python3/i.test(ent.name)) continue;
          const pySub = path.join(libDir, ent.name);
          const pySt = fs.lstatSync(pySub);
          if (!pySt.isDirectory() || !isTrustedOwnedNode(pySt, isWin)) return null;
          const sp = path.join(pySub, 'site-packages');
          let spSt = null;
          try {
            spSt = fs.lstatSync(sp);
          } catch (e) {
            if (!e || e.code !== 'ENOENT') return null;
          }
          if (spSt && (!spSt.isDirectory() || !isTrustedOwnedNode(spSt, isWin))) return null;
        }
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') return null;
    }
    if (!hasTrustedSub && !hasTrustedLib) return null;
    return venvDir;
  } catch {
    return null;
  }
}

function resolveTrustedRepoVenv(repoRoot = path.resolve(MODULE_DIR, '..'), isWin = IS_WIN) {
  return resolveTrustedVenvDir(path.join(repoRoot, '.venv'), isWin);
}

function findEnclosingVenvRoot(binPath, repoRoot = path.resolve(MODULE_DIR, '..'), isWin = IS_WIN) {
  const resolved = path.resolve(binPath);
  const repoVenv = path.join(repoRoot, '.venv');
  const norm = (p) => (isWin ? p.toLowerCase() : p);
  const resNorm = norm(resolved);
  const repoVenvNorm = norm(repoVenv);
  if (resNorm === repoVenvNorm || resNorm.startsWith(repoVenvNorm + path.sep)) {
    return repoVenv;
  }
  const parentDir = path.dirname(resolved);
  const parentBase = path.basename(parentDir).toLowerCase();
  if (parentBase === (isWin ? 'scripts' : 'bin')) {
    const candRoot = path.dirname(parentDir);
    try {
      if (path.basename(candRoot) === '.venv' || fs.lstatSync(path.join(candRoot, 'pyvenv.cfg')).isFile()) {
        return candRoot;
      }
    } catch { /* not a venv */ }
  }
  return null;
}

function isTrustedVenvInterpreterPosix(exePath) {
  try {
    const lst = fs.lstatSync(exePath);
    if (typeof process.getuid === 'function') {
      const uid = process.getuid();
      if (lst.uid !== 0 && lst.uid !== uid) return false;
    }
    if (!lst.isSymbolicLink()) {
      return lst.isFile() && (lst.mode & 0o022) === 0 && Boolean(probeExecutable(exePath));
    }
    const rp = fs.realpathSync(exePath);
    const rst = fs.lstatSync(rp);
    if (!rst.isFile() || !isTrustedOwnedNode(rst, false) || !probeExecutable(rp)) return false;
    const parentSt = fs.lstatSync(path.dirname(rp));
    return parentSt.isDirectory() && isTrustedOwnedNode(parentSt, false);
  } catch {
    return false;
  }
}

function probeTrustedVenvCli(venvDir, relSegs, isWin = IS_WIN) {
  if (!venvDir) return null;
  const cand = path.join(venvDir, ...relSegs);
  try {
    const lst = fs.lstatSync(cand);
    if (!lst.isFile() || !isTrustedOwnedNode(lst, isWin)) return null;
    if (!probeExecutable(cand)) return null;
    if (!isWin) {
      for (const pyName of ['python3', 'python']) {
        const pyCand = path.join(venvDir, 'bin', pyName);
        let pyPresent = false;
        try {
          fs.lstatSync(pyCand);
          pyPresent = true;
        } catch (e) {
          if (!e || e.code !== 'ENOENT') return null;
        }
        if (pyPresent && !isTrustedVenvInterpreterPosix(pyCand)) return null;
      }
      const fd = fs.openSync(cand, 'r');
      let headBuf;
      try {
        headBuf = Buffer.alloc(256);
        const nRead = fs.readSync(fd, headBuf, 0, 256, 0);
        headBuf = headBuf.subarray(0, nRead);
      } finally {
        fs.closeSync(fd);
      }
      if (headBuf.length >= 2 && headBuf[0] === 0x23 && headBuf[1] === 0x21) {
        const firstLine = headBuf.toString('utf8').split(/\r?\n/, 1)[0].slice(2).trim();
        const parts = firstLine.split(/\s+/).filter(Boolean);
        const tok0 = parts[0] || '';
        if (!tok0 || !path.isAbsolute(tok0)) return null;
        if (!isTrustedVenvInterpreterPosix(tok0)) return null;
        if (path.basename(tok0) === 'env') {
          let argIdx = 1;
          while (argIdx < parts.length && parts[argIdx].startsWith('-')) {
            if (parts[argIdx].startsWith('-S') || parts[argIdx] === '--split-string') return null;
            argIdx += 1;
          }
          const envCmd = parts[argIdx] || '';
          if (!envCmd || envCmd.includes('=')) return null;
          if (envCmd.includes('/') && (!path.isAbsolute(envCmd) || !isTrustedVenvInterpreterPosix(envCmd))) {
            return null;
          }
        }
      }
    } else {
      const pyExe = path.join(venvDir, 'Scripts', 'python.exe');
      let pst = null;
      try {
        pst = fs.lstatSync(pyExe);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') return null;
      }
      if (pst && (!pst.isFile() || !isTrustedOwnedNode(pst, true))) return null;
    }
    return cand;
  } catch {
    return null;
  }
}

function isTrustedBundledGtsScript(scriptPath, isWin = IS_WIN) {
  try {
    if (!scriptPath || !path.isAbsolute(scriptPath)) return false;
    const lst = fs.lstatSync(scriptPath);
    if (!lst.isFile() || !isTrustedOwnedNode(lst, isWin)) return false;
    return true;
  } catch {
    return false;
  }
}

function hasNearbyPyvenvCfg(exePath) {
  const exeDir = path.dirname(exePath);
  return fs.existsSync(path.join(exeDir, 'pyvenv.cfg')) || fs.existsSync(path.join(exeDir, '..', 'pyvenv.cfg'));
}

function isWindowsAppsStubPath(exePath) {
  return /[/\\]Microsoft[/\\]WindowsApps[/\\]/i.test(exePath);
}

function probeTrustedWinPython(exePath, pyPrefixArgs = [], opts = {}) {
  const spawnSyncFn = opts.spawnSyncFn || spawnSync;
  const classifyFn = opts.classifyFn || classifyWinExecutable;
  try {
    if (!exePath || !path.isAbsolute(exePath)) return null;
    if (isWindowsAppsStubPath(exePath)) return null;
    if (classifyFn(exePath) !== 'direct') return null;
    if (!fs.statSync(exePath).isFile()) return null;
    const real = fs.realpathSync(exePath);
    if (!path.isAbsolute(real) || isWindowsAppsStubPath(real) || classifyFn(real) !== 'direct') return null;
    const stReal = fs.statSync(real);
    if (!stReal.isFile()) return null;
    const execTarget = hasNearbyPyvenvCfg(exePath) ? exePath : real;
    const r = spawnSyncFn(
      execTarget,
      [...pyPrefixArgs, '-c', 'import sys; sys.stdout.write("%d.%d\\n" % sys.version_info[:2])'],
      // C11：仅 Windows 调用，键名按不区分大小写过滤凭据
      { env: stripCredentialEnv(process.env, true), timeout: 5000, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 },
    );
    if (r.error || r.status !== 0) return null;
    const m = /^(\d+)\.(\d+)/.exec(String(r.stdout || '').trim());
    if (!m) return null;
    const major = Number(m[1]);
    const minor = Number(m[2]);
    if (!(major > 3 || (major === 3 && minor >= 10))) return null;
    if (fs.realpathSync(exePath) !== real) return null;
    return {
      ok: true,
      execBin: execTarget,
      candPath: exePath,
      realPath: real,
      size: stReal.size,
      mtimeMs: stReal.mtimeMs,
    };
  } catch {
    return null;
  }
}

function resolveWindowsPythonFallback(opts = {}) {
  const {
    repoRoot = path.resolve(MODULE_DIR, '..'),
    trustedVenv = null,
    pathDirs = [],
    winPyInterpreters = [],
    env = process.env,
    isWin = IS_WIN,
    spawnSyncFn = spawnSync,
    classifyFn = classifyWinExecutable,
  } = opts;
  const scriptPath = path.join(repoRoot, 'bin', 'gts');
  if (!isTrustedBundledGtsScript(scriptPath, isWin)) return null;

  if (trustedVenv) {
    const venvPy = probeTrustedVenvCli(trustedVenv, ['Scripts', 'python.exe'], isWin);
    if (venvPy && probeTrustedWinPython(venvPy, [], { spawnSyncFn, classifyFn })) {
      return {
        bin: venvPy,
        prefixArgs: [scriptPath],
        kind: 'direct',
        scriptPath,
        fromRepoVenv: true,
        venvDir: trustedVenv,
        relSegs: ['Scripts', 'python.exe'],
      };
    }
  }

  const rawExpVenv = (env && (env.GITEA_VENV_PATH || env.GITQ_VENV_PATH)) || '';
  if (rawExpVenv) {
    const expVenv = resolveTrustedVenvDir(path.resolve(expandHome(rawExpVenv)), isWin);
    if (expVenv) {
      const expPy = probeTrustedVenvCli(expVenv, ['Scripts', 'python.exe'], isWin);
      if (expPy && probeTrustedWinPython(expPy, [], { spawnSyncFn, classifyFn })) {
        return { bin: expPy, prefixArgs: [scriptPath], kind: 'direct', scriptPath };
      }
    }
  }

  const cands = [];
  for (const d of pathDirs) {
    cands.push([path.join(d, 'python.exe'), []]);
    cands.push([path.join(d, 'py.exe'), ['-3']]);
    cands.push([path.join(d, 'python3.exe'), []]);
  }
  for (const pyExe of winPyInterpreters) {
    cands.push([pyExe, []]);
  }
  if (env && env.SystemRoot && path.isAbsolute(env.SystemRoot)) {
    cands.push([path.join(env.SystemRoot, 'py.exe'), ['-3']]);
  }

  const seen = new Set();
  for (const [cand, pyPrefix] of cands) {
    const key = `${isWin ? cand.toLowerCase() : cand}\0${pyPrefix.join(' ')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const probed = probeTrustedWinPython(cand, pyPrefix, { spawnSyncFn, classifyFn });
    if (probed) {
      return {
        bin: probed.execBin,
        candPath: probed.candPath,
        binRealPath: probed.realPath,
        binSize: probed.size,
        binMtimeMs: probed.mtimeMs,
        prefixArgs: [...pyPrefix, scriptPath],
        kind: 'direct',
        scriptPath,
        pyLauncher: pyPrefix.length > 0,
        pyPrefixArgs: pyPrefix,
      };
    }
  }
  return null;
}

function isCachedSearchCliValid(entry, repoRoot = path.resolve(MODULE_DIR, '..'), isWin = IS_WIN) {
  if (!entry || entry.error || !entry.bin) return false;
  if (entry.scriptPath && !isTrustedBundledGtsScript(entry.scriptPath, isWin)) return false;
  if (entry.fromRepoVenv) {
    const curVenv = resolveTrustedRepoVenv(repoRoot, isWin);
    if (!curVenv || curVenv !== entry.venvDir) return false;
    return probeTrustedVenvCli(curVenv, entry.relSegs, isWin) === entry.bin;
  }
  if (entry.scriptPath) {
    if (resolveTrustedRepoVenv(repoRoot, isWin)) return false;
    if (entry.binRealPath) {
      try {
        const curCandReal = fs.realpathSync(entry.candPath || entry.bin);
        const curExecReal = fs.realpathSync(entry.bin);
        if (curCandReal !== entry.binRealPath || curExecReal !== entry.binRealPath) return false;
        const st = fs.statSync(curExecReal);
        if (!st.isFile() || st.mtimeMs !== entry.binMtimeMs || st.size !== entry.binSize) return false;
      } catch {
        return false;
      }
    }
    if (entry.pyLauncher) {
      return Boolean(probeTrustedWinPython(entry.candPath || entry.bin, entry.pyPrefixArgs || ['-3']));
    }
  }
  return Boolean(probeExecutable(entry.bin));
}

function findSearchCli() {
  const hasExplicit = hasExplicitCliEnv() || hasExplicitVenvEnv();
  if (hasExplicit) return resolveSearchCli();
  if (_searchCliResolved && isCachedSearchCliValid(_cachedSearchCli)) {
    return _cachedSearchCli;
  }
  _cachedSearchCli = resolveSearchCli();
  _searchCliResolved = true;
  return _cachedSearchCli;
}

function resolveSearchCli() {
  const home = os.homedir();
  // 显式指定（GITEA_SEARCH_CLI > GTS_BIN > GITQ_BIN）优先级最高：这是用户自救路径，也是官方文档推荐的
  // Windows 用法（把 GITEA_SEARCH_CLI / GTS_BIN 指向 gts.exe）。**显式设置了就必须可用**：
  // 不可用时返回 { error }（调用方作为结构化错误上报），绝不静默回落到固定位/PATH，
  // 否则用户会以为自己在用指定的版本。仅当三者都未设置才走后面的自动查找。
  // 相对路径按当前目录解析成绝对路径，保证「探测的文件」与「spawn 的文件」是同一个（裸名 spawn 会去 PATH 里找）。
  const explicitVar = process.env.GITEA_SEARCH_CLI
    ? 'GITEA_SEARCH_CLI'
    : (process.env.GTS_BIN ? 'GTS_BIN' : (process.env.GITQ_BIN ? 'GITQ_BIN' : null));
  if (explicitVar) {
    if (explicitVar === 'GITQ_BIN') {
      log('⚠️ 环境变量 GITQ_BIN 已废弃，请改用 GITEA_SEARCH_CLI（或 GTS_BIN）。');
    }
    const raw = process.env[explicitVar];
    const c = path.resolve(expandHome(raw));
    const repoRoot = path.resolve(MODULE_DIR, '..');
    const enclosingVenv = findEnclosingVenvRoot(c, repoRoot, IS_WIN);
    if (enclosingVenv) {
      const trustedVenvDir = resolveTrustedVenvDir(enclosingVenv, IS_WIN);
      const relFromVenv = path.relative(enclosingVenv, c).split(path.sep).filter(Boolean);
      const verifiedBin = trustedVenvDir && relFromVenv.length === 2
        ? probeTrustedVenvCli(trustedVenvDir, relFromVenv, IS_WIN)
        : null;
      const kind = verifiedBin ? probeExecutable(verifiedBin) : null;
      if (kind) return { bin: verifiedBin, kind };
      return {
        error: `错误：${explicitVar}=${raw} 指向的虚拟环境 CLI 未通过可信边界校验（${c}：要求虚拟环境目录、site-packages 与入口文件非符号链接、非组/全局可写且归属当前用户或 root）。\n`
          + `显式指定的 ${explicitVar} 不会静默回落到 PATH/固定安装位；请修复 ${enclosingVenv} 权限或取消设置 ${explicitVar}。`,
      };
    }
    const kind = probeExecutable(c);
    if (kind) return { bin: c, kind };
    return {
      error: `错误：${explicitVar}=${raw} 指向的 gts CLI 不可用（${c}：${explainUnusable(c)}）。\n`
        + `显式指定的 ${explicitVar} 不会静默回落到 PATH/固定安装位；请修正该路径，或取消设置 ${explicitVar} 以使用自动查找。`,
    };
  }

  const repoRoot = path.resolve(MODULE_DIR, '..');
  const trustedVenv = (!hasExplicitCliEnv() && !hasExplicitVenvEnv())
    ? resolveTrustedRepoVenv(repoRoot, IS_WIN)
    : null;
  if (trustedVenv) {
    const venvRelList = IS_WIN
      ? [['Scripts', 'gts.exe']]
      : [['bin', 'gts'], ['bin', 'gitq']];
    for (const relSegs of venvRelList) {
      const venvBin = probeTrustedVenvCli(trustedVenv, relSegs, IS_WIN);
      if (venvBin) {
        const kind = probeExecutable(venvBin);
        if (kind) return { bin: venvBin, kind, fromRepoVenv: true, venvDir: trustedVenv, relSegs };
      }
    }
  }
  const posix = [
    path.join(MODULE_DIR, '..', 'bin', 'gts'),
    path.join(MODULE_DIR, '..', 'bin', 'gitq'),
    path.join(MODULE_DIR, 'bin', 'gts'),
    path.join(MODULE_DIR, 'bin', 'gitq'),
    path.join(MODULE_DIR, 'gts'),
    path.join(MODULE_DIR, 'gitq'),
    '/usr/local/bin/gts',
    '/usr/local/bin/dsh-search',
    '/usr/local/bin/gitq',
    path.join(home, 'bin', 'gts'),
    path.join(home, 'bin', 'gitq'),
  ];
  // Windows 专属候选：PyInstaller 的 dist 产物、pip 的 Scripts 目录（含 Python3xx 版本子目录）、仓库根。
  const winPyScripts = [];
  const winPyInterpreters = [];
  if (IS_WIN) {
    const pyBases = [
      path.join(home, 'AppData', 'Roaming', 'Python'),
      ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'Python')] : []),
      path.join(home, 'AppData', 'Local', 'Programs', 'Python'),
      ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Python')] : []),
      ...(process.env.ProgramFiles ? [process.env.ProgramFiles] : []),
    ];
    const seenBases = new Set();
    for (const base of pyBases) {
      const normBase = path.resolve(base);
      if (seenBases.has(normBase)) continue;
      seenBases.add(normBase);
      try {
        const subdirs = fs.readdirSync(normBase, { withFileTypes: true })
          .filter((d) => d.isDirectory() && /^Python3\d+$/i.test(d.name))
          .map((d) => d.name)
          .sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
        for (const sub of subdirs) {
          winPyScripts.push(path.join(normBase, sub, 'Scripts', 'gts.exe'));
          winPyInterpreters.push(path.join(normBase, sub, 'python.exe'));
        }
      } catch { /* ignore */ }
    }
  }
  const win = [
    path.join(MODULE_DIR, '..', 'dist', 'gts', 'gts.exe'),
    path.join(MODULE_DIR, '..', 'dist', 'gts.exe'),
    path.join(MODULE_DIR, '..', 'bin', 'gts.exe'),
    path.join(MODULE_DIR, '..', 'bin', 'gts.cmd'),
    path.join(home, 'AppData', 'Roaming', 'Python', 'Scripts', 'gts.exe'),
    path.join(home, 'AppData', 'Local', 'Programs', 'Python', 'Scripts', 'gts.exe'),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Scripts', 'gts.exe')] : []),
    ...winPyScripts,
  ];
  // 同一目录里，Windows 还会尝试「gts + 各扩展名」的变体。
  const winVariants = IS_WIN
    ? [...WIN_EXEC_EXTS, ...WIN_SHELL_EXTS].map((e) => path.join(MODULE_DIR, '..', 'bin', 'gts' + e))
    : [];

  // 从 PATH 环境变量搜索（支持已配置进 PATH 的环境或已激活的 venv/conda）。
  // 只用绝对路径目录：空项/`.`/相对目录会在 cwd（可能是不可信仓库）里解析出植入的程序。
  const { dirs: pathDirs, rejected: pathRejected } = safePathDirs(process.env.PATH);
  const pathCands = [];
  const baseNames = ['gts', 'gitq', 'dsh-search'];
  for (const d of pathDirs) {
    for (const b of baseNames) {
      if (IS_WIN) {
        for (const ext of [...WIN_EXEC_EXTS, ...WIN_SHELL_EXTS]) {
          pathCands.push(path.join(d, b + ext));
        }
      } else {
        pathCands.push(path.join(d, b));
      }
    }
  }

  // 1) 固定安装位优先：官方约定位置，命中即用，零额外开销
  const fixed = [...posix, ...win, ...winVariants].filter(Boolean);
  for (const c of fixed) {
    const kind = probeExecutable(c);
    if (kind) return { bin: c, kind };
  }
  // 2) 固定位全未命中才动用 PATH：先拒绝非绝对路径项，命中后 realpath 并对解析结果重新校验，
  //    最后才做（非安全边界的）启发式诊断。采用并 spawn 的是 realpath 之后的真实文件。
  if (pathRejected.length) {
    log(`警告：PATH 含非绝对路径项，已忽略（相对目录/空项/当前目录会让仓库内植入的程序被执行）：${pathRejected.map((x) => JSON.stringify(x)).join(', ')}`);
  }
  for (const c of pathCands) {
    if (!probeExecutable(c)) continue;
    let real;
    try { real = fs.realpathSync(c); } catch (e) {
      log(`提示：PATH 中的 ${c} 无法解析真实路径（${e.code || e.message}），已跳过。`);
      continue;
    }
    const realKind = path.isAbsolute(real) ? probeExecutable(real) : null;
    if (!realKind) {
      log(`提示：PATH 中的 ${c} 解析为 ${real}，但它不是可执行的普通文件，已跳过。`);
      continue;
    }
    if (looksLikeGtsCli(real, realKind)) return { bin: real, kind: realKind };
    log(`提示：PATH 中的 ${c}（${real}）可执行，但其 --help 不含 Gitea/gitq/dsh-search 特征，不像是本项目的 gts CLI，已跳过（仅启发式提示，非安全判定）。`);
  }
  // 3) Windows 无 gts.exe 回退（v2.0.5 E3）：当包内含可信 bin/gts 脚本时，自动选用已校验的 Python >= 3.10
  //    解释器（shell:false 直执行 python.exe bin\gts），打通 npx <.tgz> 免装 gts.exe 直跑。
  if (IS_WIN) {
    const pyFallback = resolveWindowsPythonFallback({
      repoRoot,
      trustedVenv,
      pathDirs,
      winPyInterpreters,
      env: process.env,
      isWin: IS_WIN,
    });
    if (pyFallback) return pyFallback;
  }
  return null;
}

const findGts = findSearchCli;

/** 找不到 gts CLI 时的平台化提示。Python 3.10+ 与 gts CLI 为硬性必备依赖，缺失必须明确 fail-closed。 */
function missingCliMessage() {
  if (IS_WIN) {
    return '错误：找不到可执行的 gts CLI，也未找到可运行包内 bin\\gts 的 Python 3.10+ 解释器（本服务需要 Python 3.10+ 与 jieba，不提供无 Python 降级模式）。\n'
      + '请任选其一：\n'
      + '  1) 安装 Python 3.10+ 并执行 `python -m pip install jieba`（包内 bin\\gts 可经可信 Python 自动直跑），或在项目根目录执行 `python -m pip install ".[fts]"` 生成 <Python>\\Scripts\\gts.exe；\n'
      + '  2) 用 PyInstaller 打包：`pyinstaller --onedir --name gts --hidden-import=indexer --paths=lib bin\\gts`，\n'
      + '     再设 GITEA_SEARCH_CLI=<项目>\\dist\\gts\\gts.exe。\n'
      + '注意：GITEA_SEARCH_CLI / GTS_BIN 必须是单个可执行文件路径，不能写成 "python bin\\gts"（后者会 ENOENT）。';
  }
  return '错误：找不到 gts CLI（本服务需要 Python 3.10+、jieba 与 gts CLI，不提供无 Python 降级模式）。\n'
    + '请在项目根目录执行 `python3 -m pip install ".[fts]"`，或设 GITEA_SEARCH_CLI（兼容 GTS_BIN）指向可执行的 bin/gts。';
}

// Windows 下 shell:true 的引号处理：cmd.exe 会解释 & | < > ^ 等元字符，
// 而搜索模式（pattern）是用户/模型可控的任意字符串，必须逐参数加引号并转义，
// 否则一个 `a&b` 就能变成命令注入。这里只做「一个参数 → 一个带引号 token」。
//
// 前置拒绝：含 \r \n \0 的参数**不能**安全地放进 cmd.exe 命令行 —— 换行会在该处截断命令行
// （其后的内容被当作新命令或被丢弃），NUL 同理。pattern 是模型可控输入，所以这里明确抛错
// （err.code === 'ARG_REJECTED'）而不是静默截断/清洗。
function winQuoteArg(a) {
  const s = String(a);
  const ctrl = /[\r\n\0]/.exec(s);
  if (ctrl) {
    const err = new Error(`ARG_REJECTED: 参数 ${JSON.stringify(s.slice(0, 40))} 含换行/NUL 字符（${JSON.stringify(ctrl[0])}），cmd.exe 会在该处截断命令行，已拒绝（未构造命令行）。请去掉换行后重试。`);
    err.code = 'ARG_REJECTED';
    throw err;
  }
  // cmd.exe 的引号约定（与 CommandLineToArgvW 对齐）：
  //   1) 双引号内的 " 用 "" 表示（cmd 自身规则）；
  //   2) **紧贴收尾引号的反斜杠必须翻倍** —— 否则那个 \ 会把收尾引号转义掉，
  //      引号失配，后面的字符被当作命令的一部分。
  // 实测（2026-10-28，GitHub windows-latest W8-6）：
  //   参数 'trailing\' 直接拼成 "trailing\" 时往返失败，实际收到 'trailing""'。
  //   规则：字符串末尾连续的 N 个反斜杠，在收尾引号前要变成 2N 个。
  const trail = /\\+$/.exec(s);
  const escaped = trail ? s.slice(0, trail.index) + '\\'.repeat(trail[0].length * 2) : s;
  return '"' + escaped.replace(/"/g, '""') + '"';
}

// cmd.exe 命令行拼装：把已逐个加引号的参数用空格连成一条命令串。
// 只用于 shell 分支（.cmd/.bat），必须配合 cmd /d /s /c 使用 —— 见 run()。
// cmd /d /s /c 的命令串拼装。
//
// /s 的准确语义（微软文档 + 2026-10-28 windows-latest 实测）：
//   加上 /s 后，cmd 只在「整条命令**恰好被一对引号包裹**」时才剥掉最外层这对引号，
//   然后才解析内部元字符。若命令串没有外层包裹引号，/s 不生效，cmd 退回
//   「裸删首个引号 + 末个引号、其余引号当字面量」的朴素解析 —— 逐参数引号失去定界作用。
// 实测症状（未加外层引号时）：cmd 把 `-e"` 切成独立 token，
// 报 '-e" "process.stdout.write' is not recognized as an internal or external command。
//
// 因此这里必须做两层引用：
//   ① 每个参数各自用 winQuoteArg 包一层（字面量保真 + " 翻倍）
//   ② 整条串再包一层 "..."，供 /s 剥壳
//
// ⚠️ /s **不**解决 %VAR% 展开：/s 只改变「外层引号如何剥除」的规则；cmd 在解析阶段展开
// %VAR%，与引号、/s 都无关（W8-8 实测 %PATH% 仍被展开）。所以 % 的安全性不能指望 /s。
//
// 前置拒绝（先于任何命令行构造，参数可能来自模型）：
//   · 含 \r \n \0 的参数 —— 见 winQuoteArg；
//   · 目标是 .cmd/.bat 时，含 % ! ^ & | < > 的参数 —— 批处理经 %*（或 %1…）转发时会被
//     **二次解析**（BatBadBut 类），外层怎么加引号都挡不住，只能拒绝。.exe 直执行不经 cmd，
//     不受此限（run() 对 .exe 根本不走本函数）。
function cmdLine(binPath, args) {
  const all = [binPath, ...args].map(String);
  for (const a of all) winQuoteArg(a); // 仅用于触发控制字符校验；先全部校验再拼装
  if (/\.(cmd|bat)$/i.test(all[0])) {
    all.slice(1).forEach((a, i) => {
      const bad = [...new Set(a.match(/[%!^&|<>]/g) || [])];
      if (bad.length) {
        const err = new Error(`ARG_REJECTED: 参数 #${i + 1} ${JSON.stringify(a.slice(0, 40))} 含 cmd 元字符 ${bad.join(' ')}；目标 ${all[0]} 是 .cmd/.bat，经 %* 转发会被 cmd.exe 二次解析（BatBadBut 类），无法安全转义，已拒绝。请改用 gts.exe（pip install . 生成），或去掉这些字符。`);
        err.code = 'ARG_REJECTED';
        throw err;
      }
    });
  }
  const inner = [winQuoteArg(binPath), ...args.map(winQuoteArg)].join(' ');
  // 整串外层包裹：内部的 " 已经翻倍，这里不能再翻倍，否则 /s 剥壳后会多出引号。
  return `"${inner}"`;
}

function createRunImpl(deps = {}) {
  const useIsWin = deps.isWin !== undefined ? Boolean(deps.isWin) : IS_WIN;
  const spawnFn = deps.spawnFn || spawn;
  const carryFn = deps.carryFn || carry;
  const getMirrorRoot = deps.getMirrorRoot || (() => MIRROR_ROOT);
  const getOwners = deps.getOwners || (() => OWNERS);
  const getGiteaConfig = deps.getGiteaConfig || (() => EFFECTIVE_CONFIG.gitea);

  return function run(cmd, args, opts = {}) {
    const o = typeof opts === 'number' ? { timeoutMs: opts } : (opts || {});
    return new Promise((resolve) => {
      // ── Windows 适配（2026-10-28 + v2.0.5 E3）──────────────────────────────
      // run() 接收 bin 路径（字符串）或 { bin, prefixArgs?, kind } 规格。批处理（.cmd/.bat）在 Windows 上
      // 必须经 cmd.exe 才能执行，故只在「选了 shell 类型」时开 shell:true；.exe/PE（含 python.exe 回退）直执行。
      const spec = typeof cmd === 'string' ? { bin: cmd, kind: 'direct' } : cmd;
      const binPath = spec.bin;
      const fullArgs = Array.isArray(spec.prefixArgs) && spec.prefixArgs.length > 0
        ? [...spec.prefixArgs, ...args]
        : args;
      const useShell = useIsWin && spec.kind === 'shell';
      const mirrorRoot = getMirrorRoot();
      const ownersStr = getOwners().join(',');
      // C11：只读子进程（search/read/list/git）不继承凭据；仅 sync_mirror 主调用（opKind: 'sync'）保留。
      const inheritedEnv = o.opKind === 'sync' ? process.env : stripCredentialEnv(process.env, useIsWin);
      const baseEnv = { ...inheritedEnv, GITQ_MIRROR_ROOT: mirrorRoot, GITEA_MIRROR_ROOT: mirrorRoot, GITQ_OWNER: ownersStr, GITEA_OWNERS: ownersStr };
      for (const envKey of ['GITEA_URL', 'GITEA_API_BASE', 'GITQ_API_BASE', 'GITEA_REMOTE', 'GITQ_REMOTE', 'GITEA_GIT_USER', 'GITQ_GIT_USER']) {
        if (typeof baseEnv[envKey] === 'string' && !baseEnv[envKey].trim()) {
          delete baseEnv[envKey];
        }
      }
      const giteaConn = getGiteaConfig();
      if (giteaConn && typeof giteaConn === 'object') {
        if (!baseEnv.GITEA_URL && !baseEnv.GITEA_API_BASE && !baseEnv.GITQ_API_BASE && giteaConn.url) {
          baseEnv.GITEA_URL = giteaConn.url;
        }
        if (!baseEnv.GITEA_REMOTE && !baseEnv.GITQ_REMOTE && giteaConn.sources?.remote && giteaConn.sources.remote !== 'default') {
          baseEnv.GITEA_REMOTE = giteaConn.remote;
        }
        if (!baseEnv.GITEA_GIT_USER && !baseEnv.GITQ_GIT_USER && giteaConn.sources?.git_user && giteaConn.sources.git_user !== 'default') {
          baseEnv.GITEA_GIT_USER = giteaConn.git_user;
          baseEnv.GITQ_GIT_USER = giteaConn.git_user;
        }
      }
      const hasExplicitCli = hasExplicitCliEnv(process.env);
      const hasExplicitVenv = hasExplicitVenvEnv(process.env);
      if (!hasExplicitCli && !hasExplicitVenv) {
        const autoVenv = resolveTrustedRepoVenv(deps.repoRoot || path.resolve(MODULE_DIR, '..'), useIsWin);
        if (autoVenv) baseEnv.GITEA_VENV_PATH = autoVenv;
      }
      // 批处理分支：显式构造 `cmd /d /s /c "<已引号化的整形命令>"`。
      // **/s 并不阻止 %VAR% 展开**（cmd 在解析阶段展开，与引号、/s 无关；见 W8-8），
      // 所以含 % 的参数对 .cmd/.bat 目标由 cmdLine 前置拒绝，而不是靠 /s。
      if (useShell) {
        let shaped;
        try {
          shaped = cmdLine(binPath, fullArgs);
        } catch (e) {
          // 参数被拒绝：在构造命令行/spawn 之前就返回明确错误，绝不静默截断或清洗。
          return resolve({ code: -1, out: '', err: String((e && e.message) || e), timedOut: false });
        }
        const p = spawnFn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', shaped], {
          windowsVerbatimArguments: true,
          windowsHide: true,
          env: baseEnv,
        });
        return carryFn(p, o, resolve);
      }
      if (spec && spec.binRealPath) {
        try {
          const curCandReal = fs.realpathSync(spec.candPath || binPath);
          const curExecReal = fs.realpathSync(binPath);
          const st = fs.statSync(curExecReal);
          if (curCandReal !== spec.binRealPath || curExecReal !== spec.binRealPath || !st.isFile() || st.mtimeMs !== spec.binMtimeMs || st.size !== spec.binSize) {
            return resolve({ code: 127, out: '', err: 'CLI_CHANGED: verified interpreter path changed before spawn', timedOut: false, aborted: false, outputTruncated: false });
          }
          if (spec.scriptPath && !isTrustedBundledGtsScript(spec.scriptPath, useIsWin)) {
            return resolve({ code: 127, out: '', err: 'CLI_CHANGED: bundled bin/gts failed trust revalidation before spawn', timedOut: false, aborted: false, outputTruncated: false });
          }
        } catch {
          return resolve({ code: 127, out: '', err: 'CLI_CHANGED: verified interpreter disappeared before spawn', timedOut: false, aborted: false, outputTruncated: false });
        }
      }
      const p = spawnFn(binPath, fullArgs, {
        windowsHide: true,
        // POSIX：独立进程组，超时/取消时整组终止（gts 的 git grep / sync.sh 子孙进程不再变孤儿）。
        detached: !useIsWin,
        env: { ...baseEnv, GITEA_MANAGED_PGROUP: useIsWin ? '0' : '1' },
      });
      return carryFn(p, o, resolve);
    });
  };
}

const ACTIVE_CHILDREN = new Set();

/** 收集 POSIX 上某进程的全部后代 PID（用于在杀进程组前兜底捕获脱离进程组的子孙进程）。 */
function listDescendantPidsPosix(rootPid, isWin = IS_WIN) {
  if (isWin || !rootPid) return [];
  try {
    const out = spawnSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 2000 }).stdout || '';
    const children = new Map();
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const order = [];
    const stack = [rootPid];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (cur !== rootPid) order.push(cur);
      for (const ch of children.get(cur) || []) stack.push(ch);
    }
    return order.reverse();
  } catch {
    return [];
  }
}

function createCarryImpl(deps = {}) {
  const useIsWin = deps.isWin !== undefined ? Boolean(deps.isWin) : IS_WIN;
  const getMaxChildBytes = deps.maxChildOutputBytes !== undefined
    ? () => deps.maxChildOutputBytes
    : () => MAX_CHILD_OUTPUT_BYTES;
  const activeSet = deps.activeChildren || ACTIVE_CHILDREN;

  /** 终止子进程（POSIX 上终止整个进程组并兜底清理后代；Windows 上用 taskkill /T /F 终止整棵进程树）。 */
  function killTreeFn(p, sig = 'SIGKILL') {
    try {
      if (useIsWin && p.pid) {
        // cmd.exe → gts.exe(distlib 启动器) → python.exe → git.exe：仅 p.kill() 只会杀最外层，孙进程成孤儿。
        // 必须先 taskkill /T（此时父进程仍在，才能沿父子关系遍历整棵树），且同步执行以避免与 p.kill() 抢跑。
        const tk = spawnSync('taskkill', ['/pid', String(p.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
        if (tk.error || tk.status !== 0) p.kill(sig);
      } else if (p.pid) {
        // 先在父进程尚存时采样后代 PID，再终止整个进程组，最后补杀任何已另建进程组的后代。
        const descendants = listDescendantPidsPosix(p.pid, useIsWin);
        try { process.kill(-p.pid, sig); } catch { /* group may already be gone */ }
        for (const pid of descendants) {
          try { process.kill(pid, sig); } catch { /* already gone */ }
        }
        try { p.kill(sig); } catch { /* already gone */ }
      } else p.kill(sig);
    } catch {
      try { p.kill(sig); } catch { /* already gone */ }
    }
  }

  function isPgroupAlivePosix(pgid) {
    if (useIsWin || !pgid || pgid <= 1) return false;
    try {
      process.kill(-pgid, 0);
      return true;
    } catch (e) {
      return Boolean(e && e.code === 'EPERM');
    }
  }

  /**
   * 收集子进程输出并一次性解码（direct 与 shell 两条 spawn 路径共用）。
   */
  function carryFn(p, opts, resolve) {
    const o = typeof opts === 'number' ? { timeoutMs: opts } : (opts || {});
    const timeoutMs = o.timeoutMs > 0 ? o.timeoutMs : 120000;
    const maxBytes = o.maxBytes > 0 ? o.maxBytes : getMaxChildBytes();
    const gracefulCancelMs = (!useIsWin && o.gracefulCancelMs > 0) ? Number(o.gracefulCancelMs) : 0;
    const signal = o.signal;
    const ERR_CAP = 4 * 1024 * 1024;
    // 2026-10-15 修：**必须收 Buffer、最后一次性解码**（按块 toString 会在多字节字符边界产出 U+FFFD）。
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let done = false;
    let timedOut = false;
    let aborted = false;
    let outputTruncated = false;
    let force = null;
    let killTimer = null;
    let settleTimer = null;
    p._gracefulCancel = gracefulCancelMs > 0;
    // v2.0.8 P1：按操作类型（而非平台）区分同步与只读子进程；_gracefulCancel 在 Windows 恒为假，不能用来识别同步。
    p._opKind = o.opKind === 'sync' ? 'sync' : 'read';
    // 既有终止原因（超时、输出超限、请求取消信号）优先于 stdin EOF，供 EOF 打标时判断。
    p._hasTermReason = () => timedOut || aborted || outputTruncated || Boolean(signal && signal.aborted);
    activeSet.add(p);

    const decode = (chunks, limit) => {
      try {
        let b = Buffer.concat(chunks);
        if (limit && b.length > limit) b = b.subarray(0, limit);
        return b.toString('utf8');
      } catch {
        return '';
      }
    };
    function armForce() {
      if (force || done) return;
      force = setTimeout(() => finish(null), 5000);
      if (force.unref) force.unref();
    }
    function terminateChild() {
      if (gracefulCancelMs > 0) {
        killTreeFn(p, 'SIGTERM');
        if (!killTimer && !done) {
          killTimer = setTimeout(() => {
            killTimer = null;
            if (!done) {
              killTreeFn(p, 'SIGKILL');
              armForce();
            }
          }, gracefulCancelMs);
          if (killTimer.unref) killTimer.unref();
        }
      } else {
        killTreeFn(p, 'SIGKILL');
        armForce();
      }
    }
    const onAbort = () => { aborted = true; terminateChild(); };
    const finish = (code, extraErr = '') => {
      if (done) return;
      done = true;
      clearTimeout(t);
      if (force) { clearTimeout(force); force = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
      if (signal) signal.removeEventListener('abort', onAbort);
      activeSet.delete(p);
      // 被 stdin EOF 终止的只读子进程：仅当结束时仍无既有终止原因才改归 EOF 取消。
      const eofShutdown = Boolean(p._eofAborted) && !timedOut && !aborted && !outputTruncated;
      resolve({
        code,
        out: decode(outChunks, outputTruncated ? 1024 * 1024 : 0),
        err: extraErr + decode(errChunks, 0),
        timedOut,
        aborted: aborted || eofShutdown,
        outputTruncated,
        ...(eofShutdown ? { eofShutdown: true } : {}),
      });
    };
    // 超时：先打标记再终止子进程，close 事件里据此上报 timedOut。
    const t = setTimeout(() => { if (!done) { timedOut = true; terminateChild(); } }, timeoutMs);
    p.stdout.on('data', (d) => {
      outBytes += d.length;
      if (outBytes > maxBytes) {
        if (!outputTruncated) { outputTruncated = true; killTreeFn(p, 'SIGKILL'); armForce(); }
        return;
      }
      outChunks.push(d);
    });
    p.stderr.on('data', (d) => {
      errBytes += d.length;
      if (errBytes <= ERR_CAP) errChunks.push(d);
    });
    p.on('error', (e) => finish(-1, String(e)));
    p.on('close', (code) => {
      if (done) return;
      if (gracefulCancelMs > 0 && (aborted || timedOut) && p.pid && isPgroupAlivePosix(p.pid)) {
        const waitDeadline = Date.now() + gracefulCancelMs;
        const pollGroup = () => {
          if (done) return;
          if (!isPgroupAlivePosix(p.pid)) {
            finish(code);
            return;
          }
          if (Date.now() >= waitDeadline) {
            killTreeFn(p, 'SIGKILL');
            finish(code);
            return;
          }
          settleTimer = setTimeout(pollGroup, 15);
          if (settleTimer.unref) settleTimer.unref();
        };
        pollGroup();
        return;
      }
      finish(code);
    });
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  return { killTree: killTreeFn, carry: carryFn };
}

const { killTree, carry } = createCarryImpl();
const run = createRunImpl();

let _gracefulShutdownStarted = false;
function killAllChildren(graceful = false) {
  for (const p of ACTIVE_CHILDREN) {
    if (graceful && p._gracefulCancel) killTree(p, 'SIGTERM');
    else killTree(p, 'SIGKILL');
  }
  ACTIVE_CHILDREN.clear();
}

// v2.0.8 P1（选项 A）：stdin EOF 只改错误映射。在途只读子进程打 _eofAborted 标记（结果改为 CANCELLED），
// 执行槽封口（排队/未启动的请求返回 SHUTTING_DOWN）。清理、退出、同步与向量路径保持基线不变。
let _eofStarted = false;
const slotsSealed = () => _eofStarted;
const SLOT_SHUTDOWN = Symbol('slot-shutdown');
// 测试接口（v2.0.8 P1 场景 C）：GS_TEST_SLOT_TRACE=1 时，请求进入执行槽等待队列后向 stderr 写一行
// `[<SERVER_NAME>] test-trace slot-queued waiting=<N>`，供原始 stdio 测试确认排队；默认关闭，不影响行为。
const SLOT_TRACE = process.env.GS_TEST_SLOT_TRACE === '1';

/** 尚未启动子进程即因服务退出而放弃的统一结果。 */
function shutdownResult() {
  return { code: null, out: '', err: '', timedOut: false, aborted: true, outputTruncated: false, shuttingDown: true };
}

/** 给在途只读子进程打 EOF 标记；同步子进程（按 _opKind）与已有终止原因者不动。 */
function markEofAborted(children = ACTIVE_CHILDREN) {
  for (const p of children) {
    if (p._opKind !== 'read') continue;
    if (typeof p._hasTermReason === 'function' && p._hasTermReason()) continue;
    p._eofAborted = true;
  }
}

/** stdin EOF：先置位、打标、清退排队者，调用方随后照原样 killAllChildren(true)。 */
function beginEofShutdown(children = ACTIVE_CHILDREN) {
  _eofStarted = true;
  markEofAborted(children);
  sealSlotWaiters();
}

// 并发闸：每次工具调用都会起一个 Python/jieba 进程，不设上限时并行调用会拖垮宿主。
let _activeSlots = 0;
const _slotWaiters = [];

function pumpSlots() {
  if (slotsSealed()) return;
  while (_activeSlots < MAX_CONCURRENCY && _slotWaiters.length) {
    const w = _slotWaiters.shift();
    if (w.signal) w.signal.removeEventListener('abort', w.onAbort);
    w.grant();
  }
}

/** 封口后清退全部排队者：先移除 abort 监听，再以停机结果 resolve。 */
function sealSlotWaiters() {
  if (!slotsSealed()) return;
  for (const w of _slotWaiters.splice(0)) {
    if (w.signal) w.signal.removeEventListener('abort', w.onAbort);
    w.shutdown();
  }
}

function acquireSlot(signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(null);
    if (slotsSealed()) return resolve(SLOT_SHUTDOWN);
    const release = () => { _activeSlots -= 1; pumpSlots(); };
    const grant = () => { _activeSlots += 1; resolve(release); };
    if (_activeSlots < MAX_CONCURRENCY) return grant();
    const waiter = { grant, signal, shutdown: () => resolve(SLOT_SHUTDOWN) };
    waiter.onAbort = () => {
      const i = _slotWaiters.indexOf(waiter);
      if (i >= 0) _slotWaiters.splice(i, 1);
      resolve(null);
    };
    if (signal) signal.addEventListener('abort', waiter.onAbort, { once: true });
    _slotWaiters.push(waiter);
    if (SLOT_TRACE) log('test-trace slot-queued', `waiting=${_slotWaiters.length}`);
  });
}

/** 带并发闸的 run：排队期间被取消则直接返回 aborted；服务因 stdin EOF 退出时返回 shuttingDown。 */
async function runLimited(cmd, args, opts = {}) {
  const o = typeof opts === 'number' ? { timeoutMs: opts } : (opts || {});
  const release = await acquireSlot(o.signal);
  if (release === SLOT_SHUTDOWN) return shutdownResult();
  if (!release) return { code: null, out: '', err: '', timedOut: false, aborted: true, outputTruncated: false };
  try {
    // 已授槽、尚未 spawn 的间隙里发生 EOF：不启动子进程，finally 照常释放槽。
    if (slotsSealed()) return shutdownResult();
    return await run(cmd, args, o);
  } finally {
    release();
  }
}

// core.quotePath=false：否则非 ASCII（中文）路径会以 "\345\257\274…" 形式返回，
// 读文件时对不上号。core.pager/color.ui 是防非 tty 下的意外转义。
const GIT = ['git', '--no-replace-objects', '-c', 'core.pager=cat', '-c', 'color.ui=false', '-c', 'core.quotePath=false'];

function resolveRepo(repo) {
  // owner/repo 精确定位；裸 repo 仅在全局唯一时兼容，歧义必须 fail closed。
  const raw = IS_WIN ? String(repo || '').trim().replace(/\\/g, '/') : String(repo || '').trim();
  const parts = raw.split('/');
  if (![1, 2].includes(parts.length) || parts.some((p) => !p || p === '.' || p === '..' || !/^[A-Za-z0-9._-]+$/.test(p))) {
    return { error: `INVALID_REPO: 仓库名必须是 repo 或 owner/repo：${repo}` };
  }
  if (parts.length === 2) {
    const [owner, name] = parts;
    if (!OWNERS.includes(owner)) {
      return { error: `REPO_NOT_IN_MIRROR: ${owner}/${name} —— owner "${owner}" 不在 GITEA_OWNERS（${OWNERS.join(',') || '空'}）中，该 owner 的仓库不会被镜像；如需访问请在服务端配置中加入该 owner 后执行 sync_mirror` };
    }
    const dir = path.join(MIRROR_ROOT, owner, name + '.git');
    return fs.existsSync(dir)
      ? { repo: `${owner}/${name}`, dir }
      : { error: `REPO_NOT_IN_MIRROR: ${owner}/${name}${repoSuggestionSuffix(name)}` };
  }
  const matches = [];
  for (const owner of OWNERS) {
    const dir = path.join(MIRROR_ROOT, owner, parts[0] + '.git');
    if (fs.existsSync(dir)) matches.push({ repo: `${owner}/${parts[0]}`, dir });
  }
  if (matches.length > 1) {
    return { error: `AMBIGUOUS_REPO: 裸仓名 ${parts[0]} 匹配多个仓：${matches.map((m) => m.repo).join(', ')}；请使用 owner/repo` };
  }
  return matches[0] || { error: `REPO_NOT_IN_MIRROR: ${parts[0]}${repoSuggestionSuffix(parts[0])}` };
}

// 列出镜像中与给定仓名相近的 owner/repo（子串或共享 token），最多 5 个，用于错误提示。
function repoSuggestionSuffix(name) {
  const want = String(name || '').toLowerCase();
  const tokens = want.split(/[._-]+/).filter((t) => t.length >= 4);
  const found = [];
  for (const owner of OWNERS) {
    let entries = [];
    try { entries = fs.readdirSync(path.join(MIRROR_ROOT, owner)); } catch { continue; }
    for (const e of entries) {
      if (found.length >= 5) break;
      if (!e.endsWith('.git')) continue;
      const n = e.slice(0, -4).toLowerCase();
      if (!(n.includes(want) || want.includes(n) || tokens.some((t) => n.includes(t)))) continue;
      // Stage 1b P3-2：仅把目录形态的 *.git 条目视为镜像仓库，普通文件 / 断链不列入。
      let isDir = false;
      try { isDir = fs.statSync(path.join(MIRROR_ROOT, owner, e)).isDirectory(); } catch { isDir = false; }
      if (isDir) found.push(redactSecrets(`${owner}/${e.slice(0, -4)}`, { enabled: true }).text);
    }
  }
  return found.length ? `；相近仓库：${found.slice(0, 5).join(', ')}` : '';
}

function gitDir(repo) {
  return resolveRepo(repo).dir || null;
}

function mirrorInfo() {
  let last = '未知';
  try { last = fs.readFileSync(path.join(MIRROR_ROOT, 'last_sync'), 'utf8').trim(); } catch { /* ignore */ }
  let n = 0;
  for (const o of OWNERS) {
    try {
      n += fs.readdirSync(path.join(MIRROR_ROOT, o)).filter((e) => {
        if (!e.endsWith('.git')) return false;
        const b = e.slice(0, -4);
        return Boolean(b && b !== '.' && b !== '..' && /^[A-Za-z0-9._-]+$/.test(b));
      }).length;
    } catch { /* ignore */ }
  }
  const emptyWarn = n === 0
    ? `⚠️ 镜像目录为空或未就绪（当前 MIRROR_ROOT=${MIRROR_ROOT}，OWNERS=${OWNERS.join(',')}，已扫描 0 个 .git 镜像仓）。请检查环境变量 GITEA_MIRROR_ROOT / GITEA_OWNERS 是否仍为默认占位符，或先执行 scripts/sync.sh 同步镜像。`
    : '';
  const syncState = readSyncState(MIRROR_ROOT);
  const staleWarn = NEXT ? NEXT.staleNotice(syncState) : '';
  return { last, count: n, emptyWarn, staleWarn };
}

// ── 工具实现 ────────────────────────────────────────────────────────────────

/**
 * 把模型可控的查询和值参数与 gts 控制选项机械分隔。
 *
 * argparse 会把位置参数 `--sync` / `--reindex` 等重新解释为控制选项；选项值若以 `-` 开头，
 * 使用分离的 `--repo value` 形态也会被当成下一个选项。值选项统一绑定为 `--name=value`，
 * 查询前插入 `--`，保证查询永远只是数据。
 */
function buildSearchArgs(a, n) {
  const args = ['--json', '-n', String(n)];
  const mode = a.mode || 'content';
  if (mode === 'path') args.push('-p');
  else if (mode === 'message') args.push('-m');
  if (a.regex) args.push('-E');
  if (a.case_sensitive) args.push('-s');
  if (a.files_only) args.push('-l');
  if (a.include_tags) args.push('--include-tags');
  if (a.repo) args.push(`--repo=${a.repo}`);
  if (a.branch) args.push(`--branch=${a.branch}`);
  args.push('--', a.query);
  return args;
}

function buildListReposArgs(a = {}) {
  const args = ['--repos', '--json'];
  if (a.detail) args.push('--detail');
  if (a.filter) args.push(`--repo=${a.filter}`);
  return args;
}

function buildDocsArgs(a, n) {
  const args = ['-D', '--json', '-n', String(n)];
  if (a.repo) args.push(`--repo=${a.repo}`);
  if (a.kind) args.push(`--kind=${a.kind}`);
  args.push('--', a.query);
  return args;
}

function buildSyncArgs(a = {}) {
  const args = ['--sync-only', '--json'];
  if (a && Object.prototype.hasOwnProperty.call(a, 'repo') && a.repo !== undefined) {
    args.push(`--repo=${String(a.repo)}`);
  }
  return args;
}

/** aborted 结果的原因文案：服务退出未启动（SHUTTING_DOWN）、stdin EOF 终止、客户端取消。 */
function abortedText(res, what) {
  if (res && res.shuttingDown) return `SHUTTING_DOWN: ${what} 未开始执行，服务正在退出。`;
  if (res && res.eofShutdown) return `CANCELLED: ${what} 已终止：客户端关闭了输入（stdin EOF）。`;
  return `CANCELLED: ${what} 已被客户端取消，子进程已终止。`;
}

/** 子进程被取消 / 输出超限时的统一结构化结果；返回 null 表示正常。 */
function childFailure(res, what, hint) {
  if (res && res.aborted) {
    return { text: abortedText(res, what), isError: true };
  }
  if (res && res.outputTruncated) {
    return {
      text: `OUTPUT_TOO_LARGE: ${what} 的输出超过上限（${MAX_CHILD_OUTPUT_BYTES}B）已终止子进程。${hint || ''}`,
      isError: true,
    };
  }
  return null;
}

// ref 校验：允许合法 UTF-8 分支/标签名（如 功能/中文）与普通修订（HEAD~1），
// 不得以 '-' / '/' / '.' 开头，不含 ':'、空白、控制字符、'..' 与 '@{'。
const REF_BAD_RE = /[\x00-\x1f\x7f\s:\\?*\[]|\.\./;
const CTRL_PATH_RE = /[\x00-\x1f\x7f]/;

function formatDisplayPath(p) {
  const s = String(p ?? '');
  return (CTRL_PATH_RE.test(s) || s.startsWith('"')) ? JSON.stringify(s) : s;
}

function validRef(ref) {
  if (typeof ref !== 'string' || !ref) return false;
  if (/^[-/.]/.test(ref) || /[/.]$/.test(ref)) return false;
  if (ref.includes('//') || ref.includes('@{')) return false;
  return !REF_BAD_RE.test(ref);
}

async function resolveRefOid(gitdir, ref, signal, runner = runLimited) {
  const rev = await runner('git', [...GIT.slice(1), `--git-dir=${gitdir}`, 'rev-parse', '--verify', `${ref}^{}`], {
    signal,
    timeoutMs: 30000,
  });
  const cancelled = childFailure(rev, 'read_file');
  if (cancelled) return { cancelled };
  const oid = (rev.out || '').trim();
  if (rev.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) return { oid };
  const errText = (rev.err || '').trim();
  // Stage 1b P2-2：只有 git 针对有效仓库明确报“无此修订”（如 Needed a single revision）才算 ref 不存在；
  // 非 Git 仓库（not a git repository）、权限/dubious ownership、超时、启动失败等执行错误单独上报，不误标为 REF_NOT_FOUND。
  const missingRefErrRe = /Needed a single revision|Not a valid object name|ambiguous argument|invalid object name/i;
  if (!rev.timedOut && ((rev.code === 128 && missingRefErrRe.test(errText)) || (rev.code === 1 && (!errText || missingRefErrRe.test(errText))))) {
    return { notFound: true, error: errText };
  }
  const why = rev.timedOut ? 'timeout' : `rc=${rev.code === null || rev.code === undefined ? 'signal' : rev.code}`;
  return { execError: why, error: errText };
}

const STREAM_LINE_CAP = 65536;

function detachClippedUtf8(s, maxBytes = STREAM_LINE_CAP) {
  if (!s) return '';
  // Take at most maxBytes + 1 UTF-16 code units (preserving surrogate pairs while bounding transient copy),
  // then roundtrip through C++ Buffer in truncateUtf8 so the cached value is <= maxBytes UTF-8 bytes
  // AND a flat sequential V8 string (never a SLICED_*_STRING_TYPE view retaining a multi-MiB parent).
  return truncateUtf8(s.slice(0, maxBytes + 1), maxBytes).toString('utf8');
}

async function loadBlobCheckForHit(repo, commit, filePath, signal, cache, neededClippedLines = null, redactEnabled = true) {
  if (signal?.aborted) {
    return { status: 'cancelled', result: { text: 'CANCELLED: search_code 已被客户端取消，子进程已终止。', isError: true } };
  }
  const key = `blob\0${repo}\0${commit}\0${filePath}`;
  if (cache.has(key)) {
    const prev = cache.get(key);
    if (prev.status !== 'checked' || !neededClippedLines || neededClippedLines.size === 0) return prev;
    let missingLine = false;
    for (const lineNo of neededClippedLines) {
      if (
        Number.isInteger(lineNo)
        && lineNo >= 1
        && lineNo <= prev.lineCount
        && !prev.pkLines.has(lineNo - 1)
        && !prev.clippedRedacted.has(lineNo)
      ) {
        missingLine = true;
        break;
      }
    }
    if (!missingLine) return prev;
  }
  const failUnverified = (reason) => {
    const out = { status: 'unverified', reason };
    cache.set(key, out);
    return out;
  };
  if (typeof commit !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(commit)) {
    return failUnverified('invalid_commit');
  }
  const resolved = resolveRepo(repo);
  if (!resolved.dir) return failUnverified('repo_unresolved');
  const cleanPath = normalizeGitPath(filePath);
  if (!cleanPath) return failUnverified('invalid_path');
  const spec = `${commit}:${cleanPath}`;
  const gitArgs = [...GIT.slice(1), `--git-dir=${resolved.dir}`];
  const sizeRes = await runLimited('git', [...gitArgs, 'cat-file', '-s', spec], {
    signal,
    timeoutMs: 15000,
  });
  if (sizeRes.aborted) {
    return { status: 'cancelled', result: { text: abortedText(sizeRes, 'search_code'), isError: true } };
  }
  if (sizeRes.code !== 0 || sizeRes.timedOut) return failUnverified('size_failed');
  const size = Number((sizeRes.out || '').trim());
  if (!Number.isFinite(size) || size < 0) return failUnverified('size_invalid');
  if (size > MAX_BLOB_BYTES) return failUnverified('oversize');
  const blobRes = await runLimited('git', [...gitArgs, 'show', spec], {
    signal,
    timeoutMs: 30000,
    maxBytes: MAX_BLOB_BYTES + 1024 * 1024,
  });
  if (blobRes.aborted) {
    return { status: 'cancelled', result: { text: abortedText(blobRes, 'search_code'), isError: true } };
  }
  if (blobRes.code !== 0 || blobRes.timedOut || blobRes.outputTruncated) return failUnverified('read_failed');
  const rawLines = (blobRes.out || '').split('\n');
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const lineCount = rawLines.length;
  const clippedRedacted = new Map();
  let pkLines;
  if (neededClippedLines && neededClippedLines.size > 0) {
    const cleanLines = rawLines.map((ln) => (ln.endsWith('\r') ? ln.slice(0, -1) : ln));
    const blobRed = redactSecretsByLine(cleanLines, { enabled: redactEnabled });
    pkLines = blobRed.pkIndices;
    for (const lineNo of neededClippedLines) {
      if (Number.isInteger(lineNo) && lineNo >= 1 && lineNo <= lineCount && !pkLines.has(lineNo - 1)) {
        const idx = lineNo - 1;
        const hitMeta = blobRed.lineHits.get(idx);
        let c = hitMeta ? hitMeta.count : 0;
        const rSet = new Set(hitMeta ? hitMeta.rules : []);
        for (const [rStart, rEnd, rid] of blobRed.yamlRanges) {
          if (idx >= rStart && idx <= rEnd) {
            if (c === 0) c = 1;
            rSet.add(rid);
          }
        }
        clippedRedacted.set(lineNo, {
          text: detachClippedUtf8(blobRed.lines[idx] ?? '', STREAM_LINE_CAP),
          count: c,
          rules: [...rSet],
        });
      }
    }
  } else {
    pkLines = (!blobRes.out || !blobRes.out.includes('PRIVATE KEY'))
      ? new Set()
      : findPrivateKeyLineIndices(rawLines).indices;
  }
  const checked = { status: 'checked', lineCount, pkLines, clippedRedacted };
  cache.set(key, checked);
  return checked;
}

async function loadPrivateKeyLinesForHit(repo, commit, filePath, signal, cache, neededClippedLines = null, redactEnabled = true) {
  const loaded = await loadBlobCheckForHit(repo, commit, filePath, signal, cache, neededClippedLines, redactEnabled);
  if (loaded.status !== 'checked') return loaded;
  return { status: 'checked', lines: loaded.pkLines };
}

async function loadFullCommitSubject(repo, commitSha, signal, cache, redactEnabled = true) {
  if (signal?.aborted) {
    return { status: 'cancelled', result: { text: 'CANCELLED: search_code 已被客户端取消，子进程已终止。', isError: true } };
  }
  const key = `subj\0${repo}\0${commitSha}`;
  if (cache.has(key)) return cache.get(key);
  const failUnverified = (reason) => {
    const out = { status: 'unverified', reason };
    cache.set(key, out);
    return out;
  };
  if (typeof commitSha !== 'string' || !/^[0-9a-f]{7,64}$/i.test(commitSha)) {
    return failUnverified('invalid_commit');
  }
  const resolved = resolveRepo(repo);
  if (!resolved.dir) return failUnverified('repo_unresolved');
  const logRes = await runLimited('git', [...GIT.slice(1), `--git-dir=${resolved.dir}`, 'log', '-1', '--format=%s', commitSha], {
    signal,
    timeoutMs: 15000,
    maxBytes: MAX_BLOB_BYTES + 1024 * 1024,
  });
  if (logRes.aborted) {
    return { status: 'cancelled', result: { text: abortedText(logRes, 'search_code'), isError: true } };
  }
  if (logRes.code !== 0 || logRes.timedOut || logRes.outputTruncated) return failUnverified('clipped_subject');
  let subject = logRes.out || '';
  if (subject.endsWith('\n')) subject = subject.slice(0, -1);
  if (subject.endsWith('\r')) subject = subject.slice(0, -1);
  const red = redactSecrets(subject, { enabled: redactEnabled });
  const ok = {
    status: 'checked',
    text: detachClippedUtf8(red.text, STREAM_LINE_CAP),
    count: red.count,
    rules: [...red.rules],
  };
  cache.set(key, ok);
  return ok;
}

function guardToolArgsObject(a, toolName) {
  if (a !== undefined && (a === null || typeof a !== 'object' || Array.isArray(a))) {
    return { text: `INVALID_ARGS: ${toolName} 参数必须是 JSON 对象。`, isError: true };
  }
  return null;
}

async function searchCode(a, ctx = {}) {
  const argErr = guardToolArgsObject(a, 'search_code');
  if (argErr) return argErr;
  a = a ?? {};
  ensureRuntimeConfig();
  if (CONFIG_ERROR) return { text: `${CONFIG_ERROR}\nresolved_config=${JSON.stringify(EFFECTIVE_CONFIG)}`, isError: true };
  const gts = findGts();
  if (!gts || gts.error) return { text: gts ? gts.error : missingCliMessage(), isError: true };

  const mode = a.mode || 'content';
  // 条数硬夹（MAX_RESULTS）：模型可传大数，但护栏不让输出面无限放大。默认条数 5（先定位再精读）。
  const want = Number(a.max_results) > 0 ? Math.floor(Number(a.max_results)) : 5;
  const n = Math.min(want, MAX_RESULTS);
  const clampedNote = want > MAX_RESULTS ? `（请求 ${want} 条，已硬夹到 ${MAX_RESULTS}）` : '';

  // 2.0.3：search_code 严格只读，不再触发镜像同步（同步由独立的 sync_mirror 工具承担）。
  const res = await runLimited(gts, buildSearchArgs(a, n), { timeoutMs: 120000, signal: ctx.signal });
  const { code, out, err, timedOut } = res;
  const bad = childFailure(res, 'search_code', '请缩小 query / 限定 repo / 降低 max_results。');
  if (bad) return bad;
  const mi = mirrorInfo();
  let j;
  try { if (timedOut) throw new Error('timed out'); j = JSON.parse(out); } catch {
    const warn = mi.emptyWarn ? `\n${mi.emptyWarn}` : '';
    if (NEXT) return NEXT.failureResult({ code, out, err, timedOut }, 'search');
    return { text: `gts 输出无法解析（rc=${code}）：\n${out.slice(0, 800)}\n${err.slice(0, 400)}${warn}`, isError: true };
  }
  let partialWarn = '';
  if (code !== 0 && code !== 1) {
    const structured = Array.isArray(j?.errors) && j.errors.length > 0;
    // 2.0.3：部分仓失败但其余仓有命中时，返回命中并显式标注 PARTIAL，而不是整体丢弃（零命中仍 fail-closed）。
    const partial = code === 2 && structured && Array.isArray(j.results) && j.results.length > 0;
    if (partial) {
      partialWarn = `⚠️ PARTIAL_RESULT(GIT_SEARCH_FAILED): ${j.repos_failed ?? j.errors.length} 个仓搜索失败，下列结果不完整，` +
        `不可据此断言其余仓零命中。失败详情：` +
        j.errors.slice(0, 5).map((error) => `${error.repo}: ${error.stage} rc=${error.rc ?? 'unknown'}`).join('; ');
    }
    if (!partial) {
      const failureErr = structured ? `GIT_SEARCH_FAILED:\n${j.errors.map((error) => {
        const rc = error.rc === null || error.rc === undefined ? 'unknown' : error.rc;
        return `${error.repo}: ${error.stage} rc=${rc}: ${error.message}`;
      }).join('\n')}\n${err}` : err;
      if (NEXT) return NEXT.failureResult({ code, out, err: failureErr, timedOut }, 'search');
      return { text: `GIT_SEARCH_FAILED: search 失败（rc=${code}）\n${failureErr}`, isError: true };
    }
  }
  const rows = j.results || [];
  const sec = getSecurityPolicy();
  let blockedSensitive = 0;
  let redactedHits = 0;
  const redactedRules = new Set();
  const hitRepoSet = new Set();
  const safeRows = [];
  for (const r of rows) {
    if (sec.blockSensitivePaths && r.path && isSensitivePath(r.path)) {
      blockedSensitive += 1;
      continue;
    }
    if (r.repo) hitRepoSet.add(r.repo);
    safeRows.push(r);
  }
  const pre = [];
  const post = [];
  const units = [];
  const total = Number(j.total) || rows.length;
  const unmatchedRepos = Array.isArray(j.repo_unmatched) ? j.repo_unmatched
    .filter((s) => typeof s === 'string').flatMap((s) => s.split(',').map((p) => p.trim()).filter(Boolean)) : [];
  const moreNote = total > rows.length ? `，还有 ${total - rows.length} 条未显示（要更多请调大 max_results 或缩小 query）` : '';
  const fbNote = j.match_mode === 'line_and_fallback' ? '；原短语连写 0 命中，已自动回退为同行多词 AND 匹配' : '';
  const lowerBound = j.capped ? '≥ ' : '';
  const header = (n) => ({
    full: `返回 ${n} 条 / 全库命中 ${lowerBound}${total} 条 / ${j.repos_hit} 个仓（扫了 ${j.repos_scanned} 个镜像仓；` +
      `镜像 last_sync: ${j.mirror_last_sync || mi.last}${moreNote}${clampedNote}${fbNote}）`,
    short: `返回 ${n} 条`,
  });
  const P = SEARCH_STATUS_PRIORITY;
  if (partialWarn) pre.push({ text: partialWarn, priority: P.error, code: '⚠️ PARTIAL_RESULT' });
  // 旧版（≤2.0.2）调用方可能仍传 sync:true：不执行同步，但必须明确告知，避免把旧镜像结果当成最新。
  if (a.sync) {
    pre.push({
      text: '⚠️ SYNC_MOVED: search_code 已是只读工具，不再支持 sync 参数，本次未同步，结果基于当前镜像（可能略旧）；需要刷新镜像请先调用 sync_mirror。',
      priority: P.syncMoved,
      code: 'SYNC_MOVED',
    });
  }
  if (j.capped) pre.push('（有仓命中触顶，命中总数是下界；请缩小 query 或限定 repo）');
  if (mi.staleWarn) pre.push({ text: mi.staleWarn, priority: P.error, code: 'MIRROR_STALE' });
  if (!safeRows.length) {
    if (mi.emptyWarn) {
      pre.push({ text: mi.emptyWarn, priority: P.error, code: '⚠️ MIRROR_EMPTY' });
    }
    if (blockedSensitive > 0) {
      pre.push({ text: `⚠️ 安全护栏：已屏蔽 ${blockedSensitive} 条敏感路径命中（如 .env / 私钥 / 凭据文件）。`, priority: P.security, code: '⚠️ SENSITIVE_BLOCKED' });
    } else if (unmatchedRepos.length) {
      pre.push({
        text: redactSecrets(typeof j.note === 'string' && j.note ? j.note : 'REPO_NOT_IN_MIRROR', { enabled: true }).text,
        priority: P.repoUnmatched,
        code: 'REPO_NOT_IN_MIRROR',
      });
      pre.push('指定的 repo 过滤条件未匹配任何镜像仓；用 list_repositories 查看可用仓名。');
      const suggestionLine = repoSuggestionLine(j.repo_suggestions);
      if (suggestionLine) pre.push(suggestionLine);
    } else {
      pre.push('（无命中。）');
      if (mode === 'content' && !a.regex && total === 0 && j.repos_scanned > 0 && j.complete !== false && !mi.emptyWarn) {
        const hints = [];
        if (a.branch && String(a.branch).trim().toUpperCase() !== 'HEAD') hints.push('去掉 branch 限制以搜索全部 heads');
        hints.push(/\S\s+\S/.test(String(a.query || ''))
          ? '先搜一个最有区分度的词'
          : '试用更短的关键词');
        hints.push('跨行多词、中文文档或历史会话可用 search_docs');
        pre.push(`可试：${hints.join('；')}。`);
      }
    }
  }
  const pkCache = new Map();
  const neededClippedByBlob = new Map();
  const INDENTED_LINE_RE = /^[ \t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]/;
  const YAML_SECRET_KEY_LINE_RE = /^(-[ \t]+)?["']?(?:[A-Za-z0-9]+[_-]+)*(?:api[_-]?key|secret[_-]?access[_-]?key|(?:access|auth|refresh|bearer)[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|passphrase|passwd|password|pass|pwd|token|secret|(?:Proxy-)?Authorization)["']?[ \t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff]*:/i;
  if (mode === 'content' && !a.files_only && sec.redactSecrets) {
    for (const r of safeRows) {
      const needsBlobLine = Boolean(
        r.clipped || INDENTED_LINE_RE.test(r.text || '') || YAML_SECRET_KEY_LINE_RE.test(r.text || ''),
      );
      if (needsBlobLine && Number.isInteger(r.line) && r.line > 0) {
        const bKey = `blob\0${r.repo}\0${r.commit}\0${r.path}`;
        let lineSet = neededClippedByBlob.get(bKey);
        if (!lineSet) {
          lineSet = new Set();
          neededClippedByBlob.set(bKey, lineSet);
        }
        lineSet.add(r.line);
      }
    }
  }
  let unverifiedOmitted = 0;
  for (const r of safeRows) {
    let rawLine;
    if (mode === 'content') {
      let lineText;
      if (a.files_only) {
        lineText = '';
      } else {
        let handledByBlockCheck = false;
        const neededSet = neededClippedByBlob.get(`blob\0${r.repo}\0${r.commit}\0${r.path}`) || null;
        const needsBlobLine = Boolean(
          r.clipped || INDENTED_LINE_RE.test(r.text || '') || YAML_SECRET_KEY_LINE_RE.test(r.text || ''),
        );
        if (sec.redactSecrets && needsBlobLine) {
          if (!Number.isInteger(r.line) || r.line <= 0) {
            handledByBlockCheck = true;
            lineText = '[CONTENT_OMITTED:unverified_secret_scan:invalid_line]';
            unverifiedOmitted += 1;
          } else {
            const fullCheck = await loadBlobCheckForHit(
              r.repo, r.commit, r.path, ctx.signal, pkCache, neededSet, sec.redactSecrets,
            );
            if (fullCheck.status === 'cancelled') return fullCheck.result;
            if (fullCheck.status === 'unverified' || r.line > fullCheck.lineCount) {
              handledByBlockCheck = true;
              lineText = `[CONTENT_OMITTED:unverified_secret_scan:${fullCheck.reason || 'line_out_of_range'}]`;
              unverifiedOmitted += 1;
            } else if (fullCheck.pkLines.has(r.line - 1)) {
              handledByBlockCheck = true;
              lineText = '[SECRET_REDACTED:private_key]';
              redactedHits += 1;
              redactedRules.add('private_key_block');
            } else {
              handledByBlockCheck = true;
              const clippedEntry = fullCheck.clippedRedacted.get(r.line) || { text: '', count: 0, rules: [] };
              if (clippedEntry.count > 0) {
                redactedHits += clippedEntry.count;
                for (const id of clippedEntry.rules) redactedRules.add(id);
              }
              lineText = clippedEntry.text;
            }
          }
        } else if (sec.redactSecrets && Number.isInteger(r.line) && r.line > 0 && mightBePemBlockLine(r.text)) {
          const pkCheck = await loadPrivateKeyLinesForHit(
            r.repo, r.commit, r.path, ctx.signal, pkCache, neededSet, sec.redactSecrets,
          );
          if (pkCheck.status === 'cancelled') return pkCheck.result;
          if (pkCheck.status === 'unverified') {
            handledByBlockCheck = true;
            lineText = `[CONTENT_OMITTED:unverified_secret_scan:${pkCheck.reason}]`;
            unverifiedOmitted += 1;
          } else if (pkCheck.lines.has(r.line - 1)) {
            handledByBlockCheck = true;
            lineText = '[SECRET_REDACTED:private_key]';
            redactedHits += 1;
            redactedRules.add('private_key_block');
          }
        }
        if (!handledByBlockCheck) {
          const txt = r.text ?? '';
          const red = redactSecrets(txt, { enabled: sec.redactSecrets });
          if (red.count > 0) {
            redactedHits += red.count;
            for (const id of red.rules) redactedRules.add(id);
          }
          lineText = red.text;
        }
      }
      const dispPath = formatDisplayPath(r.path);
      rawLine = a.files_only ? `${r.repo}@${r.ref}:${dispPath}` : `${r.repo}@${r.ref}:${dispPath}:${r.line ?? ''}:${lineText}`;
    } else if (mode === 'path') {
      rawLine = `${r.repo}@${r.ref}:${formatDisplayPath(r.path)}`;
    } else {
      let subjOut;
      if (sec.redactSecrets && r.clipped) {
        const subjCheck = await loadFullCommitSubject(
          r.repo, r.commit_oid || r.commit, ctx.signal, pkCache, sec.redactSecrets,
        );
        if (subjCheck.status === 'cancelled') return subjCheck.result;
        if (subjCheck.status === 'unverified') {
          subjOut = `[CONTENT_OMITTED:unverified_secret_scan:${subjCheck.reason}]`;
          unverifiedOmitted += 1;
        } else {
          if (subjCheck.count > 0) {
            redactedHits += subjCheck.count;
            for (const id of subjCheck.rules) redactedRules.add(id);
          }
          subjOut = subjCheck.text;
        }
      } else {
        const red = redactSecrets(r.subject ?? '', { enabled: sec.redactSecrets });
        if (red.count > 0) {
          redactedHits += red.count;
          for (const id of red.rules) redactedRules.add(id);
        }
        subjOut = red.text;
      }
      rawLine = `${r.repo} ${r.commit} ${r.date} ${subjOut}`;
    }
    units.push(rawLine);
  }
  if (safeRows.length) {
    if (mode === 'content') post.push('');
    post.push('提示：用 read_file(repo, path, ref) 读上面命中的文件全文。');
  }
  if (blockedSensitive > 0 && safeRows.length > 0) {
    post.push({ text: `⚠️ 安全护栏：已屏蔽 ${blockedSensitive} 条敏感路径命中。`, priority: P.security, code: '⚠️ SENSITIVE_BLOCKED' });
  }
  if (unverifiedOmitted > 0) {
    post.push({
      text: `⚠️ 安全护栏：${unverifiedOmitted} 条命中因无法完整扫描对应文件（如超过 GITEA_MAX_BLOB_BYTES=${MAX_BLOB_BYTES}B 或对象读取失败），已保留仓/路径/行号并省略正文；如需查看请在客户端侧用 git 核查或调大上限。`,
      priority: P.security,
      code: '⚠️ CONTENT_OMITTED',
    });
  }
  if (redactedHits > 0) {
    post.push({ text: `⚠️ 安全护栏：已自动脱敏 ${redactedHits} 处疑似密钥（规则：${[...redactedRules].join(', ')}）。`, priority: P.security, code: '⚠️ SECRET_REDACTED' });
  }
  const budgeted = budgetSearchResponse({ header, pre, units, post, tool: 'search_code' });
  const guardrailTruncated = budgeted.truncated;
  const keptRowCount = budgeted.kept;
  const zeroHitReason = !safeRows.length
    ? (blockedSensitive > 0 ? 'blocked_sensitive' : (unmatchedRepos.length || j.repos_scanned === 0 ? 'repo_unmatched' : 'no_match'))
    : undefined;
  return {
    text: budgeted.text,
    _audit: {
      hits: total,
      matchedTotal: total,
      returnedCount: keptRowCount,
      ...(zeroHitReason ? { zeroHitReason } : {}),
      guardrailTruncated,
      truncated: guardrailTruncated,
      hitRepos: [...hitRepoSet],
      redactedHits,
      blockedSensitive,
    },
  };
}

// 错误提示辅助：列出少量分支/标签名（不含 SHA），失败时静默返回空串。
async function listRefHints(gitdir, signal, runner = runLimited) {
  const r = await runner('git', [...GIT.slice(1), `--git-dir=${gitdir}`, 'for-each-ref', '--count=12',
    '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads', 'refs/tags'], { signal, timeoutMs: 15000 });
  if (r.code !== 0 || r.timedOut || r.aborted || r.outputTruncated) return '';
  // Stage 1b P1-1：ref 名由仓库提供，进入错误响应前必须先对原始文本做凭据脱敏，再做显示转义。
  return (r.out || '').split('\n').map((x) => x.trim()).filter(Boolean)
    .map((x) => formatDisplayPath(redactSecrets(x, { enabled: true }).text))
    .join(', ');
}

// Stage 1b P1-2：把 `-z` 输出切成完整路径。每条记录都以 NUL 结束，最后一个 NUL 之后的内容
// 完整输出时为空串；输出被截断（outputTruncated）时是不完整片段，一律丢弃，不当作路径匹配或展示。
function splitNulRecords(out) {
  const parts = String(out || '').split('\0');
  parts.pop();
  return parts.filter(Boolean);
}

// 错误提示辅助：在该提交中找文件名相同（大小写不敏感）的最多 5 个路径，排除敏感路径。
async function listPathHints(gitdir, oid, wantPath, signal, runner = runLimited) {
  const r = await runner('git', [...GIT.slice(1), `--git-dir=${gitdir}`, 'ls-tree', '-r', '-z', '--name-only', oid],
    { signal, timeoutMs: 15000, maxBytes: 16 * 1024 * 1024 });
  if (r.aborted || r.timedOut) return '';
  // 截断时 git 被 SIGKILL，退出码非 0；仍可使用已收到的完整记录，但须丢弃末尾不完整片段。
  if (r.code !== 0 && !r.outputTruncated) return '';
  const base = path.posix.basename(String(wantPath)).toLowerCase();
  const sec = getSecurityPolicy();
  const all = splitNulRecords(r.out)
    .filter((f) => !(sec.blockSensitivePaths && isSensitivePath(f)));
  // Stage 1b P1-1：敏感路径黑名单之外，展示的路径名仍须先对原始路径做凭据脱敏，再做显示转义。
  return all.filter((f) => path.posix.basename(f).toLowerCase() === base)
    .slice(0, 5)
    .map((f) => formatDisplayPath(redactSecrets(f, { enabled: true }).text))
    .join(', ');
}

async function readFile(a, ctx = {}) {
  const argErr = guardToolArgsObject(a, 'read_file');
  if (argErr) return argErr;
  a = a ?? {};
  ensureRuntimeConfig();
  if (CONFIG_ERROR) return { text: `${CONFIG_ERROR}\nresolved_config=${JSON.stringify(EFFECTIVE_CONFIG)}`, isError: true };
  const resolved = resolveRepo(a.repo);
  if (!resolved.dir) return { text: `错误：${resolved.error}（用 list_repositories 看完整 owner/repo。）`, isError: true };
  const d = resolved.dir;
  const repoId = resolved.repo;
  // 平台感知归一化（POSIX 上反斜杠是合法文件名字符，禁止转换，详见 normalizeGitPath）
  const p = normalizeGitPath(a.path);
  if (!p) return { text: '错误：需要 path。', isError: true };
  const dispPath = formatDisplayPath(p);
  const sec = getSecurityPolicy();
  if (sec.blockSensitivePaths && isSensitivePath(p)) {
    return {
      text: `⚠️ 安全护栏：已拦截敏感路径读取（${repoId}:${dispPath}）。该路径匹配凭据/私钥/归档黑名单；若确需核查请改用零回显密钥工具，或在受控环境下显式设置 GITEA_BLOCK_SENSITIVE_PATHS=0。`,
      isError: true,
      _audit: { hits: 0, truncated: false, hitRepos: [repoId], blockedSensitive: 1 },
    };
  }

  let ref = a.ref;
  let resolveRef = ref;
  if (ref !== undefined && ref !== null && ref !== '' && !validRef(ref)) {
    // 2.0.3：以 '-' 开头的 ref 会被 git 当作选项，其余非法字符同样拒绝。
    return { text: `INVALID_REF: ref 含非法字符或以 '-' 开头：${JSON.stringify(String(ref).slice(0, 80))}（应为分支/tag/commit 名，如 main、v1.0、HEAD~1）。`, isError: true };
  }
  if (!ref) {
    // 2.0.4 sibling fix (SA-01): use full `symbolic-ref HEAD` (refs/heads/...) for OID resolution
    // so a same-name tag (refs/tags/main) never shadows the default branch when ref is omitted.
    const r = await runLimited('git', [...GIT.slice(1), `--git-dir=${d}`, 'symbolic-ref', 'HEAD'], { signal: ctx.signal, timeoutMs: 30000 });
    const symBad = childFailure(r, 'read_file');
    if (symBad) return symBad;
    const fullRef = (r.out || '').trim();
    if (r.code === 0 && fullRef.startsWith('refs/heads/') && validRef(fullRef)) {
      resolveRef = fullRef;
      ref = fullRef.slice('refs/heads/'.length);
    } else {
      resolveRef = 'HEAD';
      ref = 'HEAD';
    }
  }
  const spec = `${ref}:${dispPath}`;
  const rev = await resolveRefOid(d, resolveRef, ctx.signal);
  if (rev.cancelled) return rev.cancelled;
  if (!rev.oid && rev.execError) {
    return {
      text: `GIT_EXEC_ERROR: 读取失败：解析 ${repoId} 的 ref "${ref}" 时 git 执行异常（${rev.execError}），无法判断 ref 是否存在；请稍后重试，持续失败请检查服务端 git 与镜像状态。\n` +
            redactSecrets(String(rev.error || '').slice(0, 400), { enabled: true }).text,
      isError: true,
    };
  }
  if (!rev.oid) {
    const refs = await listRefHints(d, ctx.signal);
    return {
      text: `REF_NOT_FOUND: 读取失败：${repoId} 中不存在 ref "${ref}"（path=${dispPath}）。\n` +
            (refs ? `可用分支/标签（部分）：${refs}\n` : '') +
            `ref 可写分支名、tag、完整或缩写 commit SHA（至少 7 位，且须已同步进镜像）；省略 ref 则读默认分支。镜像可能落后，必要时先 sync_mirror。`,
      isError: true,
    };
  }
  // 本次调用的大小检查与正文读取共用一个 OID。两次 Git 调用之间，后台同步可能移动 ref。
  const gitSpec = `${rev.oid}:${p}`;
  // 先取对象大小：超过上限直接拒绝（旧实现把整个 blob 读进 Node 内存，>512M 字符会让进程崩溃）。
  const sizeRes = await runLimited('git', [...GIT.slice(1), `--git-dir=${d}`, 'cat-file', '-s', gitSpec], { signal: ctx.signal, timeoutMs: 30000 });
  const cancelled = childFailure(sizeRes, 'read_file');
  if (cancelled) return cancelled;
  if (sizeRes.code !== 0) {
    const errText = String(sizeRes.err || '');
    if (/does not exist|exists on disk, but not in|Not a valid object name/i.test(errText)) {
      const similar = await listPathHints(d, rev.oid, p, ctx.signal);
      return {
        text: `PATH_NOT_FOUND: 读取失败：${repoId}@${ref} 中不存在路径 "${dispPath}"（路径区分大小写，须为仓库根目录起的相对路径）。\n` +
              (similar ? `相近路径：${similar}\n` : '') +
              `可用 search_code(mode:"path") 按文件名查找确切路径；若文件只在其他分支，请传 ref。`,
        isError: true,
      };
    }
    return {
      text: `读取失败：${repoId}:${spec}\n${errText.trim().slice(0, 400)}\n` +
            `（路径区分大小写；用 search_code(mode:"path") 确认确切路径与 ref。）`,
      isError: true,
    };
  }
  const objectSize = Number((sizeRes.out || '').trim());
  if (Number.isFinite(objectSize) && objectSize > MAX_BLOB_BYTES) {
    return {
      text: `FILE_TOO_LARGE: ${repoId}:${spec} 共 ${objectSize} 字节，超过 read_file 可读上限 ${MAX_BLOB_BYTES}B（可经 GITEA_MAX_BLOB_BYTES 调整）。` +
            `请用 search_code 定位具体片段，或在客户端侧用 git 取该文件。`,
      isError: true,
    };
  }
  const res = await runLimited('git', [...GIT.slice(1), `--git-dir=${d}`, 'show', gitSpec], {
    timeoutMs: 60000, signal: ctx.signal, maxBytes: MAX_BLOB_BYTES + 1024 * 1024,
  });
  const gone = childFailure(res, 'read_file');
  if (gone) return gone;
  if (res.timedOut) {
    return { text: `读取失败：${repoId}:${spec} —— git show 超时（60s）已被终止；检查磁盘、仓库规模和进程状态后再重试。`, isError: true };
  }
  if (res.code !== 0) {
    return {
      text: `读取失败：${repoId}:${spec}\n${(res.err || '').trim().slice(0, 400)}\n` +
            `（路径区分大小写；用 search_code(mode:"path") 确认确切路径与 ref。）`,
      isError: true,
    };
  }
  const notes = [];
  const allLines = res.out.split('\n');
  // 2.0.3：结尾换行产生的空尾元素不算一行（旧实现 3 行文件显示「共 4 行」）。
  if (allLines.length > 1 && allLines[allLines.length - 1] === '') allLines.pop();
  const totalLines = res.out === '' ? 0 : allLines.length;
  if (totalLines === 0) {
    return { text: `# ${repoId}@${ref}:${dispPath}\n\n…（空文件）`, _audit: { hits: 1, truncated: false } };
  }
  // 审计 #5 + F02：先在完整文件内容上识别多行私钥块与跨行 YAML/标头凭据并按原始行号 1:1 映射，
  // 再执行分页与单行字节预算裁剪，确保跨页/块内切片（含 offset 直接落在缩进值行或块标量内）绝不漏脱敏。
  const blobRed = redactSecretsByLine(allLines, { enabled: sec.redactSecrets });
  const redactedAllLines = blobRed.lines;

  const wantLimit = a.limit === undefined || a.limit === null
    ? READ_DEFAULT_LINES
    : Math.floor(Number(a.limit));
  const limit = Number.isFinite(wantLimit) && wantLimit > 0 ? wantLimit : (wantLimit === 0 ? 0 : READ_DEFAULT_LINES);
  const offset = Math.max(0, Math.floor(Number(a.offset) || 0));
  if (offset >= totalLines) {
    return {
      text: `# ${repoId}@${ref}:${dispPath}\n\n…（offset=${offset} 已超出文件末尾，该文件共 ${totalLines} 行；有效 offset 范围 0-${totalLines - 1}）`,
      _audit: { hits: 1, truncated: false },
    };
  }
  const start = offset;
  const requestedEnd = limit > 0 ? Math.min(start + limit, totalLines) : totalLines;
  const withLineNumbers = Boolean(a.line_numbers);
  const padWidth = withLineNumbers ? String(requestedEnd).length : 0;
  const prefixBytes = withLineNumbers ? padWidth + Buffer.byteLength('→ ') : 0;
  let end = start;
  let bodyBytes = 0;
  let redCount = 0;
  const allRules = new Set();
  const redactedSlice = [];
  while (end < requestedEnd) {
    const lineText = redactedAllLines[end];
    const lineBytes = Buffer.byteLength(lineText) + prefixBytes;
    const separatorBytes = end > start ? 1 : 0;
    if (bodyBytes + separatorBytes + lineBytes > MAX_READ_BYTES) break;
    bodyBytes += separatorBytes + lineBytes;
    redactedSlice.push(lineText);
    const hitMeta = blobRed.lineHits.get(end);
    if (hitMeta) {
      redCount += hitMeta.count;
      for (const id of hitMeta.rules) allRules.add(id);
    }
    end += 1;
  }

  let body;
  let oversizedSingleLine = false;
  if (end === start && start < requestedEnd) {
    oversizedSingleLine = true;
    const hitMeta = blobRed.lineHits.get(start);
    if (hitMeta) {
      redCount += hitMeta.count;
      for (const id of hitMeta.rules) allRules.add(id);
    }
    const lineBudget = Math.max(1, MAX_READ_BYTES - prefixBytes);
    body = truncateUtf8(redactedAllLines[start], lineBudget).toString('utf8');
    end = start + 1;
    notes.push(`第 ${start + 1} 行超过 ${MAX_READ_BYTES} 字节，仅显示 partial 前缀，行内剩余内容无法通过 offset 续读`);
  } else {
    body = redactedSlice.join('\n');
  }
  for (const [rStart, rEnd, rid, countedHere] of blobRed.yamlRanges) {
    if (rEnd >= start && rStart < end) {
      allRules.add(rid);
      if (countedHere || (rStart - 1) < start) {
        redCount += 1;
      }
    }
  }
  const touchedPkBlocks = blobRed.pkRanges.filter(([rStart, rEnd]) => rEnd >= start && rStart < end).length;
  if (withLineNumbers) {
    if (oversizedSingleLine) {
      body = `${String(start + 1).padStart(padWidth, ' ')}→ ${body}`;
    } else {
      body = body
        .split('\n')
        .map((line, idx) => `${String(start + idx + 1).padStart(padWidth, ' ')}→ ${line}`)
        .join('\n');
    }
  }
  const totalRedacted = redCount + touchedPkBlocks;
  if (touchedPkBlocks > 0) allRules.add('private_key_block');
  if (totalRedacted > 0) {
    notes.push(`安全护栏已自动脱敏 ${totalRedacted} 处疑似密钥（${[...allRules].join(', ')}）`);
  }
  const paginated = end < totalLines;
  if (paginated) {
    notes.push(`已显示第 ${start + 1}-${end} 行，共 ${totalLines} 行（续读：offset=${end}；取全文：limit=0）`);
  }
  const note = notes.length ? `\n\n…（${notes.join('；')}）` : '';
  return {
    text: `# ${repoId}@${ref}:${dispPath} (lines ${start + 1}-${end} of ${totalLines})\n\n${body}${note}`,
    _audit: {
      hits: 1,
      returnedCount: 1,
      paginated,
      guardrailTruncated: oversizedSingleLine,
      truncated: oversizedSingleLine,
      hitRepos: [repoId],
      redactedHits: totalRedacted,
    },
  };
}

async function listRepositories(a, ctx = {}) {
  const argErr = guardToolArgsObject(a, 'list_repositories');
  if (argErr) return argErr;
  a = a ?? {};
  ensureRuntimeConfig();
  if (CONFIG_ERROR) return { text: `${CONFIG_ERROR}\nresolved_config=${JSON.stringify(EFFECTIVE_CONFIG)}`, isError: true };
  const gts = findGts();
  if (!gts || gts.error) return { text: gts ? gts.error : missingCliMessage(), isError: true };
  const res = await runLimited(gts, buildListReposArgs(a), { signal: ctx.signal });
  const { out, err, timedOut } = res;
  const bad = childFailure(res, 'list_repositories');
  if (bad) return bad;
  const mi = mirrorInfo();
  const warnSuffix = mi.emptyWarn ? `\n${mi.emptyWarn}` : '';
  let j;
  try { if (timedOut) throw new Error('timed out'); j = JSON.parse(out); } catch {
    if (NEXT) return NEXT.failureResult({ code: null, out, err, timedOut }, 'repos');
    return { text: `解析失败：${out.slice(0, 500)}${err.slice(0, 300)}${warnSuffix}`, isError: true };
  }
  const isStale = Boolean(j.stale || mi.staleWarn);
  const staleMeta = a.detail ? `；stale: ${isStale}` : '';
  const repoLines = (j.repos || []).map((r) => {
    if (!a.detail || !j.details || !j.details[r]) return r;
    const d = j.details[r];
    const idxAt = d.last_indexed_at
      ? new Date(d.last_indexed_at * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      : 'unindexed';
    return `${r}\tbranch=${d.default_branch || '-'} head=${d.head_sha || '-'} docs=${d.doc_count ?? 0} indexed=${idxAt}`;
  });
  const staleBanner = j.count && mi.staleWarn ? `\n⚠️ ${mi.staleWarn}` : '';
  return {
    text: `${j.count} 个仓（镜像 last_sync: ${j.mirror_last_sync || mi.last}${staleMeta}）\n`
      + repoLines.join('\n')
      + (!j.count ? warnSuffix : staleBanner),
    _audit: { hits: Number(j.count) || 0, truncated: false },
  };
}

const VALID_SEARCH_DOC_MODES = new Set(['lexical', 'semantic', 'hybrid']);

function formatDocsResponse({
  rows,
  maxRows,
  totalRelation = 'eq',
  headingPrefix,
  sortLabel,
  docsFallbackNote = '',
  perfNote = '',
  mi,
  emptyExtraLines = [],
  // M1-5：调用方确认换词重试无意义（全部请求 kind 均未索引）时置 true，省略零命中换词提示。
  suppressZeroScopeHint = false,
  repoUnmatched = false,
  notices = [],
  initialBlockedSensitive = 0,
  extraAudit = {},
}) {
  const sec = getSecurityPolicy();
  let blockedSensitive = Number(initialBlockedSensitive) || 0;
  let redactedHits = 0;
  const redactedRules = new Set();
  const hitRepoSet = new Set();
  const filteredRows = [];
  for (const r of rows) {
    if (sec.blockSensitivePaths && r.path && isSensitivePath(r.path)) {
      blockedSensitive += 1;
      continue;
    }
    filteredRows.push(r);
  }
  const hasMoreAfterSlice = typeof maxRows === 'number' && maxRows > 0 && filteredRows.length > maxRows;
  const safeRows = hasMoreAfterSlice ? filteredRows.slice(0, maxRows) : filteredRows;
  for (const r of safeRows) {
    if (r.repo) hitRepoSet.add(r.repo);
  }
  const effRelation = safeRows.length === 0
    ? 'eq'
    : ((totalRelation === 'eq' && hasMoreAfterSlice) ? 'gt' : totalRelation);
  // 首行在预算完成后按实际保留篇数 n 生成；预算丢弃了文档时，关系改为“还有更多”。
  const relationFor = (n) => (n < safeRows.length ? 'gt' : effRelation);
  const countText = (n) => {
    const rel = relationFor(n);
    if (rel === 'gt') return `返回 ${n} 篇相关文档（还有更多）`;
    if (rel === 'gte') return `返回 ${n} 篇相关文档（总数可能更多）`;
    return `命中 ${n} 篇相关文档`;
  };

  const scopeLabel = (extraAudit.searchMode === 'semantic' || extraAudit.ftsDegraded)
    ? 'scope: external-vector'
    : (extraAudit.searchMode === 'hybrid' && !extraAudit.vectorDegraded
      ? 'scope: default-branches + external-vector'
      : 'scope: default-branches');
  const P = SEARCH_STATUS_PRIORITY;
  const pre = [];
  const post = [];
  const units = [];
  const header = (n) => ({
    full: `${headingPrefix}${countText(n)}（${scopeLabel}；${sortLabel}${docsFallbackNote}${perfNote}）：`,
    short: `${countText(n)}：`,
  });
  const codeOf = (text, fallback) => {
    const m = /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/.exec(String(text));
    return m ? `⚠️ ${m[0]}` : fallback;
  };
  if (mi.staleWarn) pre.push({ text: mi.staleWarn, priority: P.error, code: 'MIRROR_STALE' });
  for (const note of notices) pre.push({ text: note, priority: P.error, code: codeOf(note, '⚠️ NOTICE') });
  if (!safeRows.length) {
    if (mi.emptyWarn) {
      pre.push({ text: mi.emptyWarn, priority: P.error, code: '⚠️ MIRROR_EMPTY' });
    }
    if (blockedSensitive > 0) {
      pre.push({ text: `⚠️ 安全护栏：已屏蔽 ${blockedSensitive} 篇敏感路径命中。`, priority: P.security, code: '⚠️ SENSITIVE_BLOCKED' });
    } else {
      for (const extra of emptyExtraLines) {
        if (extra && typeof extra === 'object' && extra.plain) {
          // v2.0.8 P5 修正：普通说明行（如 Did you mean）与 search_code 同优先级，不参与状态识别。
          pre.push(extra.text);
        } else if (repoUnmatched && /REPO_NOT_IN_MIRROR|未匹配/.test(extra)) {
          pre.push({ text: extra, priority: P.repoUnmatched, code: 'REPO_NOT_IN_MIRROR' });
        } else if (/^(?:⚠️ )?KIND_NOT_INDEXED:/.test(extra)) {
          // M1-5：KIND_NOT_INDEXED 是可操作的状态行，小预算下缩写为状态码而不是整行丢弃。
          pre.push({ text: extra, priority: P.error, code: '⚠️ KIND_NOT_INDEXED' });
        } else {
          pre.push(extra);
        }
      }
      const zeroScopeHint = extraAudit.searchMode === 'semantic'
        ? '（外部向量无命中；可试：换关键词 / 改用 mode="hybrid" 或 mode="lexical"，或用 search_code 搜全部 heads，指定分支用 search_code(branch=...)，再用 read_file(ref=...) 精读。）'
        : '（无命中。FTS 仅覆盖每仓默认分支；可试：换关键词 / 去掉 repo，或用 search_code 搜全部 heads，指定分支用 search_code(branch=...)，再用 read_file(ref=...) 精读。）';
      if (!suppressZeroScopeHint) pre.push(zeroScopeHint);
    }
  }
  for (const r of safeRows) {
    const preCount = sec.redactSecrets ? (Number(r.redacted_count) || 0) : 0;
    const preRules = sec.redactSecrets && Array.isArray(r.redacted_rules) ? r.redacted_rules : [];
    const refRed = redactSecrets(String(r.ref || 'main'), { enabled: sec.redactSecrets });
    const pathRed = redactSecrets(String(r.path ?? ''), { enabled: sec.redactSecrets });
    const dispDocPath = formatDisplayPath(pathRed.text);
    const titleRed = redactSecrets(r.title ?? '', { enabled: sec.redactSecrets });
    const snipRed = redactSecrets(r.snippet ?? '', { enabled: sec.redactSecrets });
    redactedHits += preCount + refRed.count + pathRed.count + titleRed.count + snipRed.count;
    for (const id of preRules) redactedRules.add(id);
    for (const id of refRed.rules) redactedRules.add(id);
    for (const id of pathRed.rules) redactedRules.add(id);
    for (const id of titleRed.rules) redactedRules.add(id);
    for (const id of snipRed.rules) redactedRules.add(id);
    const metaTag = r.fusion_tag
      ? ` [${r.fusion_tag}]`
      : (typeof r.score === 'number' && extraAudit.searchMode === 'semantic' ? ` [相似度=${r.score.toFixed(3)}]` : '');
    // 一篇文档是一个预算单元：标题与摘要整体保留或整体丢弃。
    units.push(`• [${r.repo}@${refRed.text}] ${dispDocPath} (${titleRed.text})${metaTag}\n  摘要: ${snipRed.text}`);
  }
  if (safeRows.length) {
    post.push('');
    post.push('提示：用 read_file(repo, path, ref) 读上面命中文档的全文。');
  }
  if (blockedSensitive > 0 && safeRows.length > 0) {
    post.push({ text: `⚠️ 安全护栏：已屏蔽 ${blockedSensitive} 篇敏感路径命中。`, priority: P.security, code: '⚠️ SENSITIVE_BLOCKED' });
  }
  if (redactedHits > 0) {
    post.push({ text: `⚠️ 安全护栏：已自动脱敏 ${redactedHits} 处疑似密钥（规则：${[...redactedRules].join(', ')}）。`, priority: P.security, code: '⚠️ SECRET_REDACTED' });
  }
  const budgeted = budgetSearchResponse({ header, pre, units, post, tool: 'search_docs' });
  const guardrailTruncated = budgeted.truncated;
  const keptDocCount = budgeted.kept;
  const zeroHitReason = !safeRows.length
    ? (blockedSensitive > 0 ? 'blocked_sensitive' : (repoUnmatched ? 'repo_unmatched' : 'no_match'))
    : undefined;
  return {
    text: budgeted.text,
    _audit: {
      hits: safeRows.length,
      ...(effRelation === 'eq' ? { matchedTotal: filteredRows.length } : {}),
      returnedCount: keptDocCount,
      ...(zeroHitReason ? { zeroHitReason } : {}),
      guardrailTruncated,
      truncated: guardrailTruncated,
      hitRepos: [...hitRepoSet],
      redactedHits,
      blockedSensitive,
      ...extraAudit,
    },
  };
}

async function runLexicalDocs(a, limit, ctx = {}) {
  const gts = findGts();
  if (!gts || gts.error) {
    return { errorResult: { text: gts ? gts.error : missingCliMessage(), isError: true } };
  }
  const res = await runLimited(gts, buildDocsArgs(a, limit), { signal: ctx.signal });
  const { code, out, err, timedOut } = res;
  const bad = childFailure(res, 'search_docs', '请缩小 query 或限定 repo。');
  if (bad) return { errorResult: bad };
  const mi = mirrorInfo();
  let j;
  try {
    if (timedOut) throw new Error('timed out');
    j = JSON.parse(out);
  } catch {
    const warn = mi.emptyWarn ? `\n${mi.emptyWarn}` : '';
    if (NEXT) return { errorResult: NEXT.failureResult({ code, out, err, timedOut }, 'docs') };
    return { errorResult: { text: `gts 文档搜索输出无法解析（rc=${code}）：\n${out.slice(0, 800)}\n${err.slice(0, 400)}${warn}`, isError: true } };
  }
  if (j.error) {
    const warn = mi.emptyWarn ? `\n${mi.emptyWarn}` : '';
    return { errorResult: { text: `搜索错误：${j.error}${warn}`, isError: true } };
  }
  return { data: j, mi };
}

const runVectorStage = createVectorCircuit();

/**
 * v2.0.8 P2：分支计时在调用 run() 的那一刻起算（成功与失败同一起点），返回
 * { ok, data | error, branchMs }。调用方须在需要起算的时刻才调用本函数。
 */
function startTimedBranch(run, now = () => performance.now()) {
  const start = now();
  let p;
  try { p = Promise.resolve(run()); } catch (err) { p = Promise.reject(err); }
  return p.then(
    (data) => ({ ok: true, data, branchMs: now() - start }),
    (err) => ({ ok: false, error: err?.message || String(err), branchMs: now() - start }),
  );
}

async function runVectorDocs(a, limit, vecCfg, ctx = {}) {
  const mirrorInv = matchLocalMirrorRepos(MIRROR_ROOT, OWNERS, a.repo, process.env);
  if (mirrorInv.mode === 'filtered' && mirrorInv.matchedRepos.length === 0) {
    return {
      results: [],
      embedMs: undefined,
      vectorMs: undefined,
      repoUnmatched: mirrorInv.unmatched,
      note: 'REPO_NOT_IN_MIRROR: 镜像里没有匹配该 repo 过滤条件的仓库；请用 list_repositories 查看可用仓名。',
    };
  }
  if (mirrorInv.matchedRepos.length === 0) {
    return {
      results: [],
      embedMs: undefined,
      vectorMs: undefined,
      repoUnmatched: [],
      note: '',
    };
  }
  const kinds = String(a.kind || '').split(',').map((k) => k.trim()).filter(Boolean);
  const { signal } = ctx;
  const embRes = await runVectorStage('embed', vecCfg, ({ env }) => embedQuery(a.query, vecCfg, { signal, env }), { signal });
  const scoreThreshold = typeof a.score_threshold === 'number' ? a.score_threshold : undefined;
  const storeRes = await runVectorStage('store', vecCfg, ({ env }) => {
    const store = createVectorStore(vecCfg, { env });
    return store.search({
      query: a.query,
      vector: embRes.vector,
      limit,
      mirrorInv,
      kinds,
      scoreThreshold,
      signal,
    });
  }, { signal });
  return {
    results: storeRes.results,
    blockedSensitive: storeRes.blockedSensitive || 0,
    embedMs: embRes.elapsedMs,
    vectorMs: storeRes.elapsedMs,
    repoUnmatched: mirrorInv.unmatched,
    note: '',
  };
}

/**
 * gts `repo_suggestions` 的统一渲染（search_code 与 search_docs 词法结果共用）：只收 owner/repo 形态、
 * 最多 3 个、逐项脱敏；无合法建议时返回空串。作为普通说明行，预算不足时由 B1 引擎整行省略。
 */
function repoSuggestionLine(raw) {
  const suggestions = Array.isArray(raw)
    ? raw.filter((s) => typeof s === 'string' && /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(s)).slice(0, 3)
    : [];
  return suggestions.length
    ? `Did you mean: ${suggestions.map((s) => redactSecrets(s, { enabled: true }).text).join(', ')}`
    : '';
}

const SAFE_KIND_RE = /^[a-z]{1,16}$/;

// includeKindDiagnostics=false 用于 hybrid 双路均成功的情形：KIND_NOT_INDEXED 仅是 FTS 侧结论，
// 不能代表整个混合检索范围，此时既不报 KIND_NOT_INDEXED 也不抑制换词提示（Stage 1b P2-1）。
function lexicalEmptyHints(data, requestedKind = '', { includeKindDiagnostics = true } = {}) {
  if (Array.isArray(data.repo_unmatched) && data.repo_unmatched.length && data.note) {
    // v2.0.8 P5：词法结果（lexical 与使用词法结果的 hybrid）带 gts 仓名建议时追加普通说明行。
    // 建议行显式标为普通说明（plain），渲染端不得按内容（仓名可能形似状态码）把它识别为状态行。
    const suggestionLine = repoSuggestionLine(data.repo_suggestions);
    return { lines: suggestionLine ? [data.note, { text: suggestionLine, plain: true }] : [data.note], suppressZeroScopeHint: false };
  }
  const hints = [];
  if (includeKindDiagnostics && Array.isArray(data.unindexed_kinds)) {
    const kinds = data.unindexed_kinds.filter((k) => typeof k === 'string' && SAFE_KIND_RE.test(k));
    if (kinds.length) {
      // Stage 1b P3-1：请求集合与展示集合用同一规则过滤，非法 kind 不计入“其余已请求 kind”。
      const requested = [...new Set(String(requestedKind || '').split(',').map((k) => k.trim())
        .filter((k) => k && SAFE_KIND_RE.test(k)))];
      const unindexedSet = new Set(kinds);
      const allKindsUnindexed = requested.length === 0 || requested.every((k) => unindexedSet.has(k));
      const list = kinds.map((k) => `kind=${k}`).join('、');
      const session = kinds.includes('session')
        ? '会话导出仓（如 dsh-session-archive）须位于 GITEA_OWNERS 覆盖的 owner 下并完成同步与索引。'
        : '';
      if (allKindsUnindexed) {
        hints.push(`⚠️ KIND_NOT_INDEXED: 当前索引在已配置 owners 范围内没有 ${list} 的文档，换关键词重试不会产生命中。${session}请去掉 kind 过滤，或改用宿主提供的其它检索途径。`);
        return { lines: hints, suppressZeroScopeHint: true };
      }
      hints.push(`⚠️ KIND_NOT_INDEXED: 当前索引在已配置 owners 范围内没有 ${list} 的文档（其余已请求 kind 仍有索引）。${session}可去掉未收录 kind 或改用宿主提供的其它检索途径，或针对已索引 kind 换关键词重试。`);
    }
  }
  if (Array.isArray(data.missing_term_positions)) {
    const positions = [1, 2].filter((position) => data.missing_term_positions.includes(position));
    hints.push(
      positions.length
        ? `FTS5：第 ${positions.join('、')} 个分词在当前搜索范围内没有命中，可调整该词后重试。`
        : 'FTS5：这两个分词各自有命中，但在当前搜索范围内未出现在同一篇文档中。',
    );
  }
  return { lines: hints, suppressZeroScopeHint: false };
}

// Stage 1b P2-1：hybrid 的零命中提示。vectorOk=true（双路均成功：零命中或向量有命中）时，
// FTS 侧的 kind 缺失不代表整个混合范围，不报 KIND_NOT_INDEXED、不抑制换词提示；
// vectorOk=false（向量未启用/不可用而实际降级为 FTS）时照常应用 FTS 的 KIND_NOT_INDEXED。
function hybridEmptyHints(lexData, requestedKind, { vectorOk }) {
  return lexicalEmptyHints(lexData, requestedKind, { includeKindDiagnostics: !vectorOk });
}

async function searchDocs(a, ctx = {}) {
  const argErr = guardToolArgsObject(a, 'search_docs');
  if (argErr) return argErr;
  a = a ?? {};
  ensureRuntimeConfig();
  if (CONFIG_ERROR) return { text: `${CONFIG_ERROR}\nresolved_config=${JSON.stringify(EFFECTIVE_CONFIG)}`, isError: true };

  const vecCfg = EFFECTIVE_CONFIG.vector || { enabled: false, default_mode: 'lexical', rrf_k: 60 };
  if (a.mode !== undefined && a.mode !== null && a.mode !== '') {
    if (typeof a.mode !== 'string' || !VALID_SEARCH_DOC_MODES.has(a.mode)) {
      return { text: `搜索错误：INVALID_MODE: mode 仅支持 lexical | semantic | hybrid（收到：${String(a.mode)}）`, isError: true };
    }
  }
  if (a.score_threshold !== undefined && a.score_threshold !== null) {
    if (typeof a.score_threshold !== 'number' || !Number.isFinite(a.score_threshold)) {
      return { text: '搜索错误：INVALID_SCORE_THRESHOLD: score_threshold 必须是有限数字', isError: true };
    }
  }

  const mode = (typeof a.mode === 'string' && a.mode)
    ? a.mode
    : (vecCfg.enabled ? (vecCfg.default_mode || 'hybrid') : 'lexical');

  const want = Number(a.max_results) > 0 ? Math.floor(Number(a.max_results)) : 5;
  const n = Math.min(want, MAX_RESULTS);

  if (mode === 'lexical') {
    const lex = await runLexicalDocs(a, n, ctx);
    if (lex.errorResult) return lex.errorResult;
    const { data: j, mi } = lex;
    const rows = j.results || [];
    const perfNote = j.perf && typeof j.perf.elapsed_ms === 'number'
      ? `；耗时 ${j.perf.elapsed_ms.toFixed(1)}ms [${j.perf.status || 'OK'}]`
      : '';
    const docsFallbackNote = j.match_mode === 'partial_or_fallback'
      ? '；原多词全匹配 0 命中，已自动回退相关度部分词匹配'
      : '';
    const emptyHintState = lexicalEmptyHints(j, a.kind);
    const repoUnmatched = Boolean(Array.isArray(j.repo_unmatched) && j.repo_unmatched.length);
    return formatDocsResponse({
      rows,
      maxRows: n,
      totalRelation: j.total_relation || 'eq',
      headingPrefix: '【文档/会话全文检索】',
      sortLabel: 'FTS5 相关度排序',
      docsFallbackNote,
      perfNote,
      mi,
      emptyExtraLines: emptyHintState.lines,
      suppressZeroScopeHint: emptyHintState.suppressZeroScopeHint,
      repoUnmatched,
      extraAudit: {
        internalMs: j.perf && typeof j.perf.elapsed_ms === 'number' ? j.perf.elapsed_ms : undefined,
        searchMode: 'lexical',
        vectorDegraded: false,
      },
    });
  }

  if (!vecCfg.enabled) {
    if (mode === 'semantic') {
      return {
        text: '搜索错误：VECTOR_DISABLED: 当前未启用向量检索。请在 config.json 配置 vector.enabled=true（或设置 GITEA_VECTOR_ENABLED=1、GITEA_EMBED_QUERY_URL、GITEA_VECTOR_URL）连接外部向量检索服务；或改用 mode="lexical"。',
        isError: true,
        _audit: { searchMode: 'semantic', vectorDegraded: true },
      };
    }
    const lex = await runLexicalDocs(a, n, ctx);
    if (lex.errorResult) return lex.errorResult;
    const { data: j, mi } = lex;
    const rows = j.results || [];
    const perfNote = j.perf && typeof j.perf.elapsed_ms === 'number'
      ? `；耗时 ${j.perf.elapsed_ms.toFixed(1)}ms [${j.perf.status || 'OK'}]`
      : '';
    const docsFallbackNote = j.match_mode === 'partial_or_fallback'
      ? '；原多词全匹配 0 命中，已自动回退相关度部分词匹配'
      : '';
    const emptyHintState = hybridEmptyHints(j, a.kind, { vectorOk: false });
    const repoUnmatched = Boolean(Array.isArray(j.repo_unmatched) && j.repo_unmatched.length);
    return formatDocsResponse({
      rows,
      maxRows: n,
      totalRelation: j.total_relation || 'eq',
      headingPrefix: '【文档/会话全文检索】',
      sortLabel: 'FTS5 相关度排序',
      docsFallbackNote,
      perfNote,
      mi,
      emptyExtraLines: emptyHintState.lines,
      suppressZeroScopeHint: emptyHintState.suppressZeroScopeHint,
      repoUnmatched,
      notices: ['⚠️ VECTOR_DEGRADED: 向量检索未启用，已自动降级为 FTS5 词法检索。'],
      extraAudit: {
        internalMs: j.perf && typeof j.perf.elapsed_ms === 'number' ? j.perf.elapsed_ms : undefined,
        searchMode: 'hybrid',
        vectorDegraded: true,
      },
    });
  }

  if (typeof a.query !== 'string' || !a.query.trim()) {
    return {
      text: '搜索错误：EMPTY_QUERY: query 不能为空字符串',
      isError: true,
      _audit: { searchMode: mode, vectorDegraded: false },
    };
  }

  if (mode === 'semantic') {
    const mi = mirrorInfo();
    try {
      const vec = await runVectorDocs(a, Math.min(Math.max(n * 2, 16), 200), vecCfg, ctx);
      const em = vec.embedMs ?? 0;
      const vm = vec.vectorMs ?? 0;
      const perfNote = vec.embedMs !== undefined ? `；耗时 ${(em + vm).toFixed(1)}ms (embed=${em}ms, vector=${vm}ms)` : '';
      const emptyExtraLines = vec.note ? [vec.note] : [];
      return formatDocsResponse({
        rows: vec.results,
        maxRows: n,
        totalRelation: 'eq',
        headingPrefix: '【文档/会话语义检索】',
        sortLabel: '向量相似度排序',
        perfNote,
        mi,
        emptyExtraLines,
        repoUnmatched: Boolean(vec.note),
        initialBlockedSensitive: vec.blockedSensitive || 0,
        extraAudit: {
          searchMode: 'semantic',
          vectorDegraded: false,
          embedMs: vec.embedMs,
          vectorMs: vec.vectorMs,
        },
      });
    } catch (err) {
      if (ctx.signal?.aborted) {
        return { text: 'CANCELLED: search_docs 已被客户端取消，请求已终止。', isError: true };
      }
      return {
        text: `搜索错误：VECTOR_UNAVAILABLE: ${err?.message || String(err)}（可改用 mode="lexical" 或 mode="hybrid" 自动降级）`,
        isError: true,
        _audit: { searchMode: 'semantic', vectorDegraded: true },
      };
    }
  }

  const cand = Math.min(Math.max(n * 3, 20), Math.max(n, 200));
  // v2.0.8 P2：降级分支用单调时钟量服务端经过时间（并行段起止），向量分支单独记到成功/失败为止的时长。
  // 各阶段耗时只分列展示，不相加冒充总耗时。
  const hybridStart = performance.now();
  // 数组元素按序求值：词法分支首个 await 之前的同步前置（CLI 探测等）先跑完，
  // 向量分支的计时在实际调用 runVectorDocs 时才起算，不把词法同步前置算进向量耗时。
  const [lexOutcome, vecOutcome] = await Promise.all([
    runLexicalDocs(a, cand, ctx).catch((err) => ({ errorResult: { text: `搜索错误：${err?.message || String(err)}`, isError: true } })),
    startTimedBranch(() => runVectorDocs(a, cand, vecCfg, ctx)),
  ]);
  const hybridElapsedMs = performance.now() - hybridStart;

  if (ctx.signal?.aborted) {
    return lexOutcome.errorResult || { text: 'CANCELLED: search_docs 已被客户端取消，子进程已终止。', isError: true };
  }

  if (lexOutcome.errorResult && !vecOutcome.ok) {
    return lexOutcome.errorResult;
  }

  const mi = lexOutcome.mi || mirrorInfo();
  if (!vecOutcome.ok) {
    const j = lexOutcome.data;
    const rows = j.results || [];
    // 有 FTS 内部 perf 时分列词法内部耗时与向量失败耗时；缺 perf 时只显示服务端经过时间。
    const perfNote = j.perf && typeof j.perf.elapsed_ms === 'number'
      ? `；耗时 ${hybridElapsedMs.toFixed(1)}ms（词法 ${j.perf.elapsed_ms.toFixed(1)}ms [${j.perf.status || 'OK'}]，向量失败 ${vecOutcome.branchMs.toFixed(1)}ms 后降级）`
      : `；耗时 ${hybridElapsedMs.toFixed(1)}ms`;
    const docsFallbackNote = j.match_mode === 'partial_or_fallback'
      ? '；原多词全匹配 0 命中，已自动回退相关度部分词匹配'
      : '';
    const emptyHintState = hybridEmptyHints(j, a.kind, { vectorOk: false });
    const repoUnmatched = Boolean(Array.isArray(j.repo_unmatched) && j.repo_unmatched.length);
    return formatDocsResponse({
      rows,
      maxRows: n,
      totalRelation: j.total_relation || 'eq',
      headingPrefix: '【文档/会话混合检索】',
      sortLabel: 'FTS5 降级排序',
      docsFallbackNote,
      perfNote,
      mi,
      emptyExtraLines: emptyHintState.lines,
      suppressZeroScopeHint: emptyHintState.suppressZeroScopeHint,
      repoUnmatched,
      notices: [`⚠️ VECTOR_DEGRADED: 向量检索不可用（${vecOutcome.error}），已自动降级为 FTS5 词法检索。`],
      extraAudit: {
        internalMs: j.perf && typeof j.perf.elapsed_ms === 'number' ? j.perf.elapsed_ms : undefined,
        searchMode: 'hybrid',
        vectorDegraded: true,
      },
    });
  }

  if (lexOutcome.errorResult) {
    const vec = vecOutcome.data;
    // 反向降级（向量成功、词法失败）：同样给出服务端经过时间与向量分支耗时，适配器分段只作明细。
    const stages = vec.embedMs !== undefined ? ` (embed=${vec.embedMs ?? 0}ms, vector=${vec.vectorMs ?? 0}ms)` : '';
    const perfNote = `；耗时 ${hybridElapsedMs.toFixed(1)}ms（向量 ${vecOutcome.branchMs.toFixed(1)}ms${stages}，词法失败后降级）`;
    const emptyExtraLines = vec.note ? [vec.note] : [];
    return formatDocsResponse({
      rows: vec.results,
      maxRows: n,
      totalRelation: 'eq',
      headingPrefix: '【文档/会话混合检索】',
      sortLabel: '向量降级排序',
      perfNote,
      mi,
      emptyExtraLines,
      repoUnmatched: Boolean(vec.note),
      notices: ['⚠️ FTS_DEGRADED: FTS5 词法检索不可用，已自动降级为纯向量检索。'],
      initialBlockedSensitive: vec.blockedSensitive || 0,
      extraAudit: {
        searchMode: 'hybrid',
        vectorDegraded: false,
        ftsDegraded: true,
        embedMs: vec.embedMs,
        vectorMs: vec.vectorMs,
      },
    });
  }

  const j = lexOutcome.data;
  const vec = vecOutcome.data;
  const fused = fuseRrf(j.results || [], vec.results || [], { k: vecCfg.rrf_k || 60, limit: cand });
  const ftsMs = j.perf && typeof j.perf.elapsed_ms === 'number' ? j.perf.elapsed_ms : 0;
  const perfNote = vec.embedMs !== undefined
    ? `；FTS ${ftsMs.toFixed(1)}ms / embed ${vec.embedMs}ms / vector ${vec.vectorMs}ms`
    : `；FTS ${ftsMs.toFixed(1)}ms`;
  // 双路均成功：分词诊断等词法提示保留，KIND_NOT_INDEXED 不适用（见 hybridEmptyHints）。
  const lexHintState = hybridEmptyHints(j, a.kind, { vectorOk: true });
  const emptyExtraLines = lexHintState.lines.length ? lexHintState.lines : (vec.note ? [vec.note] : []);
  const { suppressZeroScopeHint } = lexHintState;
  const repoUnmatched = Boolean((Array.isArray(j.repo_unmatched) && j.repo_unmatched.length) || vec.note);
  return formatDocsResponse({
    rows: fused.results,
    maxRows: n,
    totalRelation: 'eq',
    headingPrefix: '【文档/会话混合检索】',
    sortLabel: `FTS5 + 向量 RRF (k=${vecCfg.rrf_k || 60})`,
    perfNote,
    mi,
    emptyExtraLines,
    suppressZeroScopeHint,
    repoUnmatched,
    initialBlockedSensitive: vec.blockedSensitive || 0,
    extraAudit: {
      internalMs: ftsMs || undefined,
      searchMode: 'hybrid',
      vectorDegraded: false,
      embedMs: vec.embedMs,
      vectorMs: vec.vectorMs,
    },
  });
}

async function syncMirror(a, ctx = {}) {
  const argErr = guardToolArgsObject(a, 'sync_mirror');
  if (argErr) return argErr;
  a = a ?? {};
  ensureRuntimeConfig();
  if (CONFIG_ERROR) return { text: `${CONFIG_ERROR}\nresolved_config=${JSON.stringify(EFFECTIVE_CONFIG)}`, isError: true };
  if (Object.prototype.hasOwnProperty.call(a, 'repo') && a.repo !== undefined) {
    if (typeof a.repo !== 'string') {
      return {
        text: 'INVALID_REPO: sync_mirror 的 repo 参数必须是字符串（如 "owner/repo"）；如需同步全部已配置 owner 请省略 repo 参数。',
        isError: true,
      };
    }
    const repoItems = a.repo.split(',').map((s) => s.trim()).filter(Boolean);
    const validSeg = /^[A-Za-z0-9._-]+$/;
    const hasInvalidItem = repoItems.some((item) => {
      const parts = (IS_WIN ? item.replace(/\\/g, '/') : item).split('/');
      return (parts.length !== 1 && parts.length !== 2)
        || parts.some((p) => !p || p === '.' || p === '..' || !validSeg.test(p));
    });
    if (repoItems.length === 0 || hasInvalidItem) {
      return {
        text: 'INVALID_REPO: sync_mirror 的 repo 参数不能为空或含非法仓库名；如需同步全部已配置 owner 请省略 repo 参数。',
        isError: true,
      };
    }
  }
  const gts = findGts();
  if (!gts || gts.error) return { text: gts ? gts.error : missingCliMessage(), isError: true };

  // 超时必须覆盖同步时长（否则只杀 gts、留下孤儿同步）；取消/超时优先发 SIGTERM 等待 sync.sh 完成事务回滚。
  const res = await runLimited(gts, buildSyncArgs(a), {
    timeoutMs: SYNC_TIMEOUT_MS + 60000,
    signal: ctx.signal,
    gracefulCancelMs: 3500,
    opKind: 'sync',
  });
  const bad = childFailure(res, 'sync_mirror');
  if (bad) return bad;
  const { code, out, err, timedOut } = res;
  const mi = mirrorInfo();
  if (timedOut) {
    return { text: `SYNC_FAILED: 同步超时（${Math.round(SYNC_TIMEOUT_MS / 1000)}s），已终止同步进程组。`, isError: true };
  }
  let j = null;
  try { j = JSON.parse(out); } catch { /* fall through to generic failure */ }
  if (code !== 0 || !j) {
    const tail = String(err || out || '').trim().split('\n').slice(-6).join('\n').slice(0, 800);
    if (j && Number(j.ok) > 0) {
      const failedOwners = Array.isArray(j.owners_failed) && j.owners_failed.length
        ? `；失败 owner: ${j.owners_failed.join(',')}`
        : '';
      return {
        text: `⚠️ PARTIAL_SYNC: 部分仓库同步成功（ok=${j.ok}, fail=${j.fail ?? '?'}, total=${j.total ?? '?'}${failedOwners}，rc=${code}）\n${tail}`,
        isError: true,
      };
    }
    const ownerMiss = /CONFIG_ERROR: .*不在配置的 GITEA_OWNERS/.test(tail);
    if (ownerMiss) {
      return {
        text: `SYNC_FAILED: OWNER_NOT_CONFIGURED —— 请求同步的仓库所属 owner 不在服务端 GITEA_OWNERS（${OWNERS.join(',') || '空'}）中，镜像不会拉取该 owner；` +
              `这是服务端配置问题，重试无效。请让管理员将该 owner 加入 GITEA_OWNERS，或改用已配置 owner 下的仓库（list_repositories 查看）。\n${tail}`,
        isError: true,
      };
    }
    return { text: `SYNC_FAILED: 同步失败（rc=${code}）\n${tail}`, isError: true };
  }
  const busy = j.status === 'busy';
  const source = j.enum_source;
  const degraded = j.degraded === true || j.status === 'degraded' || source === 'cache' || source === 'disk';
  const ownersTag = Array.isArray(j.owners) && j.owners.length > 1 ? `（owners: ${j.owners.join(',')}）` : '';
  let head = `✅ 镜像同步完成${ownersTag}。`;
  if (busy) {
    head = '⚠️ SYNC_BUSY: 另一轮同步正在进行，本次未重复同步；检索将基于当前镜像（可能略旧），稍后可再调用 sync_mirror 或查看 state/last_status。';
  } else if (degraded) {
    const coverage = source === 'disk' ? '本地镜像目录' : source === 'cache'
      ? (j.cache_stale === true ? '过期仓库缓存' : '仓库缓存')
      : '已知仓库';
    head = `⚠️ SYNC_DEGRADED: 已知仓同步完成${ownersTag}，枚举范围为${coverage}（enum_source=${source || 'unknown'}${j.enum_issue ? ', enum_issue=' + j.enum_issue : ''}）。本轮未取得完整仓单，新推送的仓库可能未被发现。`;
  } else if (source === 'api' || source === 'ssh') {
    head += ` 已取得完整仓单（enum_source=${source}）。`;
  } else if (source === 'only') {
    head += ` 枚举范围为指定仓库（enum_source=only${a?.repo ? ', repo=' + a.repo : ''}）。`;
  }
  const warn = mi.staleWarn ? `\n${mi.staleWarn}` : '';
  return {
    text: `${head}\n镜像 ${mi.count} 个仓，last_sync: ${mi.last}${warn}`,
    _audit: { hits: mi.count, truncated: false },
  };
}

const TOOLS = [
  {
    name: 'search_code',
    description:
      '在本地 Gitea / Forgejo / Git 裸镜像里搜索代码内容 / 文件路径 / 提交信息，覆盖所有镜像仓的全部本地分支。' +
      '用来找回可复用的内容：脚本、docker-compose、runbook/手册、命令、排障记录、配置片段。' +
      'Gitea 服务端未开代码索引时，网页/API 无法跨仓搜内容，需用本工具。' +
      'mode=content 搜文件内容（默认，按字面量、不分大小写，多词短语 0 命中时自动回退同行多词 AND）；mode=path 搜文件路径；mode=message 搜提交信息。' +
      '只覆盖已推送并同步到镜像的内容，本机未推送的工作副本不在内；本工具严格只读，需要刷新镜像时请先调用 sync_mirror。' +
      '⚠️ 若查跨行多词组合、中文问题、历史故障或历史会话，请优先用 search_docs（SQLite FTS5 + jieba 分词），严禁手写脚本遍历解压 .dsh/sessions/*.zstd。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词。默认按字面量匹配；regex:true 时按扩展正则（egrep 语法）。' },
        mode: { type: 'string', enum: ['content', 'path', 'message'], description: '默认 content（搜文件内容）。' },
        repo: { type: 'string', description: '限定仓库，推荐 owner/repo（按完整身份子串匹配）；逗号分隔多个，支持 * ? 通配（整名匹配），如 "example-repo,myorg/app-*"。不含 / 的裸名按仓名子串匹配各 owner 的仓（`app` 会命中 `myapp`）。' },
        branch: { type: 'string', description: '限定分支（默认搜全部分支；HEAD=默认分支）。无通配符时精确匹配（`main` 不会命中 `maintenance`）；前缀/模糊请写 `main*`；逗号分隔多个。' },
        include_tags: { type: 'boolean', description: '同时检索本地标签，默认只搜分支。可用 branch=refs/tags/标签名 限定一个标签。' },
        regex: { type: 'boolean', description: '按扩展正则解释 query。' },
        case_sensitive: { type: 'boolean', description: '区分大小写（默认不区分）。' },
        files_only: { type: 'boolean', description: '只列命中文件，不显示行内容。' },
        max_results: { type: 'integer', description: '最多返回条数，默认 5（省上下文：先定位再精读）；超 GITEA_MAX_RESULTS(默认200) 会被硬夹并在首行标注。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'read_file',
    description:
      '从本地 Gitea / Forgejo / Git 镜像里读出一个文件（搜到之后直接取用内容，不必 clone）。' +
      'ref 省略时用该仓默认分支。**默认只返回前 400 行**（省上下文），' +
      '需要别的段落用 offset/limit 续读，取全文用 limit=0。' +
      '另有字节上限（默认 60KB，可经 GITEA_MAX_READ_BYTES 调整）；单个文件超过 GITEA_MAX_BLOB_BYTES（默认 32MiB）时返回 FILE_TOO_LARGE，请改用 search_code 定位片段。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '仓名，推荐完整 owner/repo；裸名仅在全局唯一时接受。' },
        path: { type: 'string', description: '仓内相对路径，如 "bin/gts"。' },
        ref: { type: 'string', description: '分支/tag/commit，默认该仓默认分支。必须是普通修订名（不得以 - 开头，不含 : 与空白），否则返回 INVALID_REF；当分支与标签同名时，Git 默认优先解析标签，显式传 heads/<分支名> 或 refs/heads/<分支名> 可精确锁定分支。' },
        offset: { type: 'integer', description: '从第几行开始（0 基，默认 0）。配合 limit 做分段读取。' },
        limit: { type: 'integer', description: '返回多少行，默认 400（GITEA_READ_DEFAULT_LINES 可调）；传 0 表示不限行数（仍受字节上限约束）。' },
        line_numbers: { type: 'boolean', description: '是否在每行前输出 1 基行号前缀（如 "42→ ..."，默认 false 保持原文便于直接复制）。标题行始终附带行区间。' },
      },
      required: ['repo', 'path'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_repositories',
    description: '列出本地 Gitea / Forgejo / Git 镜像里的仓名（可按名字过滤），用来确认仓名、同步新鲜度或索引盘点。',
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', description: '仓名子串或通配，如 "service"、"myorg/dsh-*"。省略则全列。' },
        detail: { type: 'boolean', description: '是否附带每仓默认分支、HEAD 短 SHA、已索引文档数与最近索引时间（基于本地 SQLite 元数据读取，零 git 子进程开销；默认 false 仅列仓名）。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'search_docs',
    description:
      '在本地 Gitea / Forgejo / Git 镜像所有仓库的默认分支中，对 Markdown 文档、会话导出（如 dsh-session-archive，仅当其仓位于已配置 owners 内并已索引）、配置模板（含 *.env.example）与手册执行 SQLite FTS5 全文检索（scope: default-branches），并支持按需切换只读外部向量或三维 RRF 混合检索（mode="lexical"|"semantic"|"hybrid"，异常自动降级词法）。' +
      'SQLite warm query 可毫秒级返回；MCP 端到端延迟还包含 Python/jieba 进程冷启动。' +
      '比普通代码搜索更适合查找历史排查记录、配置说明、决策原因与既往方案（多词长查询 0 命中时自动回退相关度部分词匹配）。' +
      '内置 jieba 中文分词与多词跨行检索（覆盖用户消息与助手回复）。当内置 session_search 查中文或多词返回 0 命中时，应首选本工具（可设 kind="session"；若返回 KIND_NOT_INDEXED，说明本镜像未收录会话导出，应改用宿主的其它会话检索途径），严禁手写脚本全量解压 .zstd 会话文件。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词或短语（如 "Caddy 证书"、"反向代理配置"）' },
        repo: { type: 'string', description: '可选：限定仓库（与 search_code 同一套规则：owner/repo 按完整身份、裸名按仓名子串、含 * ? 按整名通配，逗号分隔多个；如 "session*"、"myorg/app"）' },
        kind: { type: 'string', description: '可选：按内容类型过滤，逗号分隔。取值 doc（文档）/session（会话导出）/config（yml/conf/.env.example 等配置）/script（sh/service 等脚本）/code（仅当 GITEA_INDEX_EXTS 纳入源码后缀时可用）。不填=全部。' },
        mode: { type: 'string', enum: ['lexical', 'semantic', 'hybrid'], description: '可选：检索模式。lexical（默认，FTS5+jieba 词法检索）、semantic（只读外部向量语义检索，需启用 vector）、hybrid（FTS5+向量 RRF 融合，向量异常时自动降级词法）。' },
        score_threshold: { type: 'number', description: '可选：向量检索相似度前置阈值（仅 semantic/hybrid 模式生效，作用于向量相似度）。' },
        max_results: { type: 'integer', description: '最多返回条数，默认 5（省上下文：先定位再精读）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'sync_mirror',
    description:
      '增量同步本地镜像并更新 FTS 索引（git remote update --prune + 索引重建，支持多 owner 配置与 repo 单仓定向同步，上限 GITEA_SYNC_TIMEOUT）。' +
      '这是唯一会写镜像的工具：上游已删除的分支/标签会在本地镜像中被修剪，因此带 destructiveHint。' +
      '仅在“刚推送了提交、必须立刻检索到”时显式调用一次；镜像另有定时自动同步，不要在循环里调用。' +
      '若另一轮同步正在进行，不会重复同步并返回 SYNC_BUSY。搜索类工具（search_code / search_docs / read_file）永远只读。',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: '可选：仅同步指定仓库（推荐 "owner/repo"，单 owner 或本地唯一镜像时可传裸仓名；多个逗号分隔），省去全量遍历。省略则同步全部配置的 GITEA_OWNERS。' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];

const COMPACT_TOOL_DESCRIPTIONS = {
  search_code: '跨全仓全部分支 git grep 搜代码/路径(mode=path)/提交(mode=message)；只读。查中文多词文档或会话请优先用 search_docs。',
  read_file: '按 owner/repo + path [+ ref] 分页读取文件（默认前 400 行/60KB；line_numbers:true 显示行号）。只读。',
  list_repositories: '列出本地镜像中的 owner/repo（detail:true 附分支/SHA/文档数）。只读。',
  search_docs: '在每仓默认分支(scope: default-branches)用 SQLite FTS5 + jieba 检索中英文文档/会话/配置/脚本（可选 mode=lexical|semantic|hybrid）；只读。',
  sync_mirror: '显式增量同步本地镜像并刷新索引（支持多 owner 及 repo 单仓同步；唯一写工具，切勿循环调用）。',
};

function isCompactDescEnabled() {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env.GITEA_COMPACT_TOOL_DESC || '').trim().toLowerCase());
}

function getExposedTools(opts = {}) {
  const compactDesc = opts.compactDescriptions !== undefined ? Boolean(opts.compactDescriptions) : isCompactDescEnabled();
  if (!compactDesc) return TOOLS;
  return TOOLS.map((t) => ({
    ...t,
    description: COMPACT_TOOL_DESCRIPTIONS[t.name] || t.description,
  }));
}

// 向后兼容别名映射（承诺保留至 v3.0.0 前）：
// tools/list 仅暴露 5 个标准中性工具名；tools/call 同时透明转发 v1.x (search_gitea*)
// 与历史 (search_gitorca*) 两族旧名（含语义/混合别名默认注入 mode），并在 stderr 输出废弃告警。
const TOOL_ALIASES = {
  search_gitea: 'search_code',
  search_gitea_docs: 'search_docs',
  search_gitea_semantic: 'search_docs',
  search_gitea_hybrid: 'search_docs',
  read_gitea_file: 'read_file',
  list_gitea_repos: 'list_repositories',
  search_gitorca: 'search_code',
  search_gitorca_docs: 'search_docs',
  search_gitorca_semantic: 'search_docs',
  search_gitorca_hybrid: 'search_docs',
  read_gitorca_file: 'read_file',
  list_gitorca_repos: 'list_repositories',
};

const TOOL_ALIAS_DEFAULTS = {
  search_gitea_semantic: { mode: 'semantic' },
  search_gitea_hybrid: { mode: 'hybrid' },
  search_gitorca_semantic: { mode: 'semantic' },
  search_gitorca_hybrid: { mode: 'hybrid' },
};

// v2.0.7 A3（D-01）：search_code / search_docs 的 query 入口校验。
// 拒绝 undefined、null、布尔、对象、数组、非有限数字和去空白后为空的字符串；
// 有限数字（含 0）原值交给各工具已有分支，合法字符串不做 trim。
const QUERY_ERROR_TEXT = Object.freeze({
  search_code: 'INVALID_ARGS: search_code 需要非空字符串 query。',
  search_docs: '搜索错误：EMPTY_QUERY: query 不能为空字符串',
});
function invalidQueryResult(tool, query) {
  if (!Object.prototype.hasOwnProperty.call(QUERY_ERROR_TEXT, tool)) return null;
  if (typeof query === 'number' && Number.isFinite(query)) return null;
  if (typeof query === 'string' && query.trim() !== '') return null;
  return { text: QUERY_ERROR_TEXT[tool], isError: true };
}

const IMPLEMENTATIONS = {
  search_code: searchCode,
  read_file: readFile,
  list_repositories: listRepositories,
  search_docs: searchDocs,
  sync_mirror: syncMirror,
};

/**
 * 静态导出 Function Calling JSON Schema（面向非 stdio 编排框架与离线契约检查）。
 * 纯静态：不读配置/镜像、不连传输层、不 spawn 子进程。
 */
function dumpSchema(opts = {}) {
  const exposed = getExposedTools(opts);
  const functions = exposed.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema || { type: 'object', properties: {} },
  }));
  if (opts.compact) return { functions };
  return { service: SERVER_NAME, version: SERVER_VERSION, transport: 'stdio', functions };
}

/** 创建已注册工具的 MCP Server 实例（未连接传输层，便于单测与任意入口复用）。 */
function createServer(opts = {}) {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: SERVER_INSTRUCTIONS },
  );
  const audit = opts.auditLogger || createAuditLogger({ logError: (...m) => log(...m) });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: getExposedTools(opts) }));

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: rawArgs } = req.params || {};
    const t0 = Date.now();
    const targetName = (typeof name === 'string' && Object.prototype.hasOwnProperty.call(TOOL_ALIASES, name))
      ? TOOL_ALIASES[name]
      : undefined;
    const effectiveName = targetName || name;
    const deprecatedAlias = Boolean(targetName);
    const aliasDefaults = (deprecatedAlias && Object.prototype.hasOwnProperty.call(TOOL_ALIAS_DEFAULTS, name))
      ? TOOL_ALIAS_DEFAULTS[name]
      : null;
    const isPlainArgs = rawArgs === undefined || (rawArgs !== null && typeof rawArgs === 'object' && !Array.isArray(rawArgs));
    const a = isPlainArgs
      ? (aliasDefaults ? { ...aliasDefaults, ...(rawArgs ?? {}) } : (rawArgs ?? {}))
      : rawArgs;
    // 注意：MCP 的 CallToolResult 必须是 { content: [{type:'text',text}] }；
    // 写成 { text } 会被原样序列化，content 变成 []，客户端拿不到正文。
    const wrap = (r) => {
      // v2.0.7 B1：搜索响应的最终字节硬上限兜底（含超长错误文本），按 UTF-8 字符边界截断。
      if ((effectiveName === 'search_code' || effectiveName === 'search_docs') &&
          Buffer.byteLength(r.text) > MAX_SEARCH_BYTES) {
        r = { ...r, text: truncateUtf8(r.text, MAX_SEARCH_BYTES).toString('utf8'),
          _audit: { ...r._audit, guardrailTruncated: true, truncated: true } };
      }
      const elapsedMs = Date.now() - t0;
      if (elapsedMs > 5000) {
        log(`[PERF-CRITICAL] tool=${name} elapsed=${elapsedMs}ms (>5000ms)`);
      } else if (elapsedMs > 2000) {
        log(`[PERF-WARN] tool=${name} elapsed=${elapsedMs}ms (>2000ms)`);
      }
      const meta = r && r._audit && typeof r._audit === 'object' ? r._audit : {};
      audit.record({
        clientInfo: typeof server.getClientVersion === 'function' ? server.getClientVersion() : undefined,
        startedAt: new Date(t0),
        tool: effectiveName,
        rawTool: name,
        deprecatedAlias,
        args: isPlainArgs ? a : {},
        elapsedMs,
        internalMs: meta.internalMs,
        searchMode: meta.searchMode,
        vectorDegraded: meta.vectorDegraded,
        embedMs: meta.embedMs,
        vectorMs: meta.vectorMs,
        hits: meta.hits,
        matchedTotal: meta.matchedTotal,
        returnedCount: meta.returnedCount,
        zeroHitReason: meta.zeroHitReason,
        hitRepos: meta.hitRepos,
        redactedHits: meta.redactedHits,
        blockedSensitive: meta.blockedSensitive,
        respBytes: Buffer.byteLength(String(r?.text || ''), 'utf8'),
        paginated: Boolean(meta.paginated),
        guardrailTruncated: Boolean(meta.guardrailTruncated),
        truncated: Boolean(meta.truncated),
        isError: Boolean(r?.isError),
      });
      return {
        content: [{ type: 'text', text: r.text }],
        ...(r.isError ? { isError: true } : {}),
      };
    };
    try {
      if (deprecatedAlias) {
        log(`⚠️ 工具 ${name} 已废弃，请改用 ${targetName}`);
      }
      const impl = (typeof effectiveName === 'string' && Object.prototype.hasOwnProperty.call(IMPLEMENTATIONS, effectiveName))
        ? IMPLEMENTATIONS[effectiveName]
        : undefined;
      if (!impl) return wrap({ text: `未知工具：${name}`, isError: true });
      if (!isPlainArgs) {
        return wrap({ text: `INVALID_ARGS: ${effectiveName} 参数必须是 JSON 对象。`, isError: true });
      }
      // A3：JSON 对象检查之后、各工具自身检查（mode、score_threshold、向量开关等）之前，第一个失败即返回。
      // 只认参数对象自身的 query 属性（不读原型链）。
      const queryErr = invalidQueryResult(effectiveName, Object.prototype.hasOwnProperty.call(a, 'query') ? a.query : undefined);
      if (queryErr) return wrap(queryErr);
      return wrap(await impl(a, { signal: extra?.signal }));
    } catch (e) {
      log('tool error', name, String((e && e.stack) || e));
      return wrap({ text: `内部错误：${String((e && e.message) || e)}`, isError: true });
    }
  });

  return server;
}

/** 连接标准 MCP stdio 传输并打印启动诊断日志到 stderr。 */
function installShutdownHooks() {
  // 宿主退出/断开 stdio 时终止仍在运行的 gts / git / sync 进程组，避免孤儿进程；
  // 收到优雅退出信号或 stdin EOF 时，对 sync_mirror 子进程组优先发 SIGTERM 以完成事务回滚。
  process.on('exit', () => { if (!_gracefulShutdownStarted) killAllChildren(false); });
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(sig, () => { _gracefulShutdownStarted = true; killAllChildren(true); process.exit(0); });
  }
  // v2.0.8 P1：EOF 先置位、给在途只读子进程打标并清退排队者，再照原样 killAllChildren(true)。
  process.stdin.on('end', () => { _gracefulShutdownStarted = true; beginEofShutdown(); killAllChildren(true); });
}

async function startStdioServer() {
  ensureRuntimeConfig();
  installShutdownHooks();
  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const _gtsAtStart = findGts();
  const _gtsLabel = _gtsAtStart && !_gtsAtStart.error
    ? (_gtsAtStart.scriptPath ? `${_gtsAtStart.bin} -> ${_gtsAtStart.scriptPath} (${_gtsAtStart.kind})` : `${_gtsAtStart.bin} (${_gtsAtStart.kind})`)
    : '(未找到)';
  log(`started; mirror=${MIRROR}; config_sources=${JSON.stringify(EFFECTIVE_CONFIG.sources)}; platform=${process.platform}; gts=${_gtsLabel}`);
  if (CONFIG_ERROR) log(CONFIG_ERROR);
  if (_gtsAtStart?.error) {
    log(_gtsAtStart.error);
  } else if (!_gtsAtStart) {
    log(IS_WIN
      ? '提示：Windows 上未找到 gts.exe 也未找到可用的 Python 3.10+ 解释器。请安装 Python 3.10+（推荐 `pip install ".[fts]"` 生成 Scripts\\gts.exe），'
        + '或设 GITEA_SEARCH_CLI / GTS_BIN=C:\\path\\to\\gts.exe。详见 docs/OPERATIONS.md §1.3。'
      : '提示：请设 GITEA_SEARCH_CLI / GTS_BIN 或安装到 /usr/local/bin/gts。');
  }
  return server;
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(path.resolve(process.argv[1]));
  } catch {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  }
}

if (isDirectRun()) {
  await startStdioServer();
}

const _internal = Object.freeze({
  winQuoteArg,
  cmdLine,
  buildSearchArgs,
  buildListReposArgs,
  buildDocsArgs,
  buildSyncArgs,
  formatDisplayPath,
  createRunImpl,
  createCarryImpl,
  looksLikeGtsCli,
  findSearchCli,
  isCachedSearchCliValid,
  resolveTrustedRepoVenv,
  resolveWindowsPythonFallback,
  probeTrustedWinPython,
  isTrustedBundledGtsScript,
  getExposedTools,
  loadBlobCheckForHit,
  loadFullCommitSubject,
  invalidQueryResult,
  budgetSearchResponse,
  resolveRefOid,
  listRefHints,
  listPathHints,
  splitNulRecords,
  lexicalEmptyHints,
  hybridEmptyHints,
  repoSuggestionLine,
  startTimedBranch,
  childFailure,
  runLimited,
  markEofAborted,
  beginEofShutdown,
  slotState: () => ({ active: _activeSlots, waiting: _slotWaiters.length, sealed: slotsSealed() }),
});

export {
  SERVER_NAME,
  SERVER_VERSION,
  SERVER_INSTRUCTIONS,
  TOOLS,
  TOOL_ALIASES,
  _internal,
  createServer,
  dumpSchema,
  startStdioServer,
  searchCode,
  readFile,
  listRepositories,
  searchDocs,
  syncMirror,
};
