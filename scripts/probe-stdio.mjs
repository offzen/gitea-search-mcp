#!/usr/bin/env node
/**
 * probe-stdio.mjs —— 不依赖 DSH 的 MCP stdio 冒烟探针。
 *
 * 用途：验证某一份 MCP server 副本能正常启动并完成真实检索。
 * 退出码：0=断言通过；1=协议/断言失败；2=用法或进程启动错误。
 */
import { spawn } from 'node:child_process';
import { existsSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { launchSpec } from './launch-spec.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
function resolveDefaultCmd() {
  const cands = [
    join(__dirname, '..', 'bin', 'mcp-server'),
    join(__dirname, 'bin', 'mcp-server-gitea-search'),
    join(homedir(), 'gitea-search', 'bin', 'mcp-server-gitea-search'),
  ].filter(Boolean);
  for (const c of cands) {
    if (existsSync(c)) return c;
  }
  return cands[0];
}

function parseEntrypoint(argv) {
  if (argv[0] === '--entrypoint-stdin' || argv[0] === '--positional-stdin') {
    // Windows PowerShell 5.1 native argv can strip quotes and empty strings.
    if (argv.length !== 1) throw new Error('invalid entrypoint input');
    const input = Buffer.alloc(1024 * 1024 + 1);
    let bytes = 0;
    while (bytes < input.length) {
      const count = readSync(0, input, bytes, input.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes === input.length) throw new Error('entrypoint input exceeds byte limit');
    const values = JSON.parse(Buffer.from(input.toString('utf8', 0, bytes).trim(), 'base64').toString('utf8'));
    if (!Array.isArray(values) || values.length < 2 || values.some((value) => typeof value !== 'string')) {
      throw new Error('invalid entrypoint input');
    }
    if (argv[0] === '--positional-stdin' && values.length !== 2) throw new Error('invalid positional input');
    const [command, query, ...args] = values;
    return { command, query, args };
  }
  const [, command, ...rest] = argv;
  const separator = rest.indexOf('--');
  const query = separator < 0 ? rest : rest.slice(0, separator);
  if (query.length > 1) throw new Error('invalid entrypoint input');
  return { command, query: query[0], args: separator < 0 ? [] : rest.slice(separator + 1) };
}

const argv = process.argv.slice(2);
const explicit = argv[0] === '--entrypoint' || argv[0] === '--entrypoint-stdin';
const positionalStdin = argv[0] === '--positional-stdin';
let entrypoint;
try {
  if (!explicit && !positionalStdin && argv.length > 2) throw new Error('invalid positional input');
  entrypoint = explicit || positionalStdin
    ? parseEntrypoint(argv)
    : { command: argv[0] ?? resolveDefaultCmd(), query: argv[1], args: [] };
  if (!entrypoint.command?.trim()
    || (entrypoint.query !== undefined && !entrypoint.query.trim())
    || [entrypoint.command, entrypoint.query, ...entrypoint.args].some((arg) => arg?.includes('\0'))) {
    throw new Error('invalid entrypoint input');
  }
} catch {
  console.error('Usage: probe-stdio.mjs [CMD] [QUERY] | --entrypoint CMD [QUERY] [-- ARGS...]');
  process.exit(2);
}

const CMD = entrypoint.command;
const QUERY = entrypoint.query === undefined ? 'gitea' : entrypoint.query;
const MAX_OUT_BYTES = 131072;
const MAX_FRAME_BYTES = 8 * MAX_OUT_BYTES;
const CALL_TIMEOUT_MS = 90_000;
const windowsPath = process.platform === 'win32' && (CMD.includes('\\') || /^[a-z]:/i.test(CMD));
const pathLike = !explicit || CMD.includes('/') || windowsPath || CMD === '.' || CMD === '..';

if (pathLike && !existsSync(CMD)) {
  console.error(explicit ? '入口不存在：指定的入口路径' : `入口不存在：${CMD}`);
  process.exit(2);
}

const spec = (!explicit || pathLike)
  ? launchSpec(resolve(CMD), entrypoint.args)
  : { command: CMD, args: entrypoint.args, kind: 'executable' };
let p;
try {
  p = spawn(spec.command, spec.args, {
    stdio: ['pipe', 'pipe', explicit ? 'ignore' : 'pipe'],
    env: { ...process.env },
    shell: false,
    windowsHide: true,
  });
} catch {
  console.error('spawn error: invalid entrypoint');
  process.exit(2);
}
const frame = Buffer.alloc(MAX_FRAME_BYTES);
let frameBytes = 0;
const stderrDecoder = new StringDecoder('utf8');
let stderrText = '';
let spawnError;
let frameError;
let closeInfo;
let activeMethod = '启动';
let pass = 0;
let fail = 0;
const waiters = new Map();
const closed = new Promise((resolve) => p.once('close', (code, signal) => {
  const tail = stderrDecoder.end();
  if (tail) stderrText = (stderrText + tail).slice(-8192);
  closeInfo = { code, signal };
  resolve(closeInfo);
  for (const [id, resolveWaiter] of waiters) {
    waiters.delete(id);
    resolveWaiter({ __closed: true, code, signal });
  }
}));
const started = new Promise((resolve, reject) => {
  p.once('spawn', resolve);
  p.once('error', reject);
});
p.on('error', (error) => {
  spawnError = error;
  for (const [id, resolve] of waiters) {
    waiters.delete(id);
    resolve({ __spawnError: error });
  }
});
p.stderr?.on('data', (chunk) => {
  stderrText = (stderrText + stderrDecoder.write(chunk)).slice(-8192);
});
p.stdout.on('data', (chunk) => {
  if (frameError) return;
  for (let offset = 0; offset < chunk.length;) {
    const newline = chunk.indexOf(0x0a, offset);
    const end = newline < 0 ? chunk.length : newline;
    if (frameBytes + end - offset > MAX_FRAME_BYTES) {
      frameError = new Error('MCP stdout frame exceeds byte limit');
      frameBytes = 0;
      for (const [id, resolveWaiter] of waiters) {
        waiters.delete(id);
        resolveWaiter({ __frameError: frameError });
      }
      return;
    }
    chunk.copy(frame, frameBytes, offset, end);
    frameBytes += end - offset;
    if (newline < 0) return;
    const line = frame.toString('utf8', 0, frameBytes);
    frameBytes = 0;
    offset = newline + 1;
    if (!line.trim()) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const resolve = waiters.get(message.id);
    if (resolve) {
      waiters.delete(message.id);
      resolve(message);
    }
  }
});

function call(id, method, params) {
  activeMethod = method;
  if (frameError) return Promise.reject(frameError);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiters.delete(id);
      reject(new Error(`${method} 超时 ${CALL_TIMEOUT_MS}ms`));
    }, CALL_TIMEOUT_MS);
    waiters.set(id, (message) => {
      clearTimeout(timer);
      if (message?.__spawnError) reject(message.__spawnError);
      else if (message?.__frameError) reject(message.__frameError);
      else if (message?.__closed) reject(new Error(`${method} 子进程提前退出 (code=${message.code}, signal=${message.signal || 'none'})`));
      else resolve(message);
    });
    if (closeInfo) {
      waiters.delete(id);
      clearTimeout(timer);
      reject(new Error(`${method} 子进程已关闭`));
      return;
    }
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\n', (error) => {
      if (error && waiters.has(id)) {
        waiters.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

/**
 * 解析 search_code / search_gitea 首行的命中统计，供标准名与旧别名断言共用。
 * 接受：精确数字（`全库命中 5 条`）、零命中（`全库命中 0 条`）、
 * 以及 server 在 j.capped 时发出的下界形式（`全库命中 ≥ 200 条`，亦容忍 `>=`）。
 * 工具报错（isError）、缺失文本、或首行没有「命中 … N 条」统计时一律判失败。
 */
function parseHitSummary(reply) {
  if (!reply || reply.error || reply.result?.isError) return { ok: false, reason: 'tool-error' };
  const text = reply.result?.content?.[0]?.text;
  if (typeof text !== 'string' || !text.length) return { ok: false, reason: 'empty' };
  const m = /命中\s*(≥|>=)?\s*(\d+)\s*条/.exec(text.split('\n')[0] ?? '');
  if (!m) return { ok: false, reason: 'no-summary', text };
  return { ok: true, count: Number(m[2]), lowerBound: Boolean(m[1]), text };
}

const ok = (condition, message) => {
  if (condition) {
    pass += 1;
    console.log(`  ✓ ${message}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${message}`);
  }
};

try {
  await started;
  console.log(explicit ? '探针目标：操作员指定的入口' : `探针目标：${CMD}`);
  if (!explicit) console.log(`cwd=${process.cwd()}  mirror=${process.env.GITEA_MIRROR_ROOT || process.env.GITEA_MIRROR_PATH || process.env.GITQ_MIRROR_ROOT || '(未设)'}\n`);

  const init = await call(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'probe-stdio', version: '1.0.0' },
  });
  const serverLabel = explicit ? '' : `（server=${init.result?.serverInfo?.name ?? '?'} v${init.result?.serverInfo?.version ?? '?'}）`;
  ok(!!init.result, `initialize 有响应${serverLabel}`);
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const list = await call(2, 'tools/list');
  const names = (list.result?.tools ?? []).map((tool) => tool.name).sort();
  const expectedNames = ['list_repositories', 'read_file', 'search_code', 'search_docs', 'sync_mirror'];
  ok(
    JSON.stringify(names) === JSON.stringify(expectedNames),
    `tools/list 仅暴露 5 个中性工具名${explicit ? '' : `：${names.join(', ') || '(空)'}`}`,
  );

  const result = await call(3, 'tools/call', { name: 'search_code', arguments: { query: QUERY } });
  const text = result.result?.content?.[0]?.text ?? '';
  const bytes = Buffer.byteLength(text, 'utf8');
  const replacements = (text.match(/\uFFFD/g) ?? []).length;
  const firstLine = text.split('\n')[0] ?? '';
  if (!explicit) console.log(`      查询 "${QUERY}" ⇒ ${bytes}B / ${text.split('\n').length} 行；首行：${firstLine.slice(0, 120)}`);
  ok(text.length > 0 && !result.result?.isError, 'search_code 返回了有效内容');
  const hit = parseHitSummary(result);
  ok(hit.ok, '首行是「命中 N 条 / ≥ N 条」统计（走的是真实检索路径，不是空壳）');
  ok(replacements === 0, `输出无 U+FFFD（本次 ${replacements} 个）`);
  ok(bytes <= MAX_OUT_BYTES, `输出 ${bytes}B 在上限 ${MAX_OUT_BYTES}B 内（护栏生效）`);

  const aliasResult = await call(4, 'tools/call', { name: 'search_gitea', arguments: { query: QUERY } });
  const aliasText = aliasResult.result?.content?.[0]?.text ?? '';
  ok(parseHitSummary(aliasResult).ok, '旧别名 search_gitea 仍可透明转发并返回成功（命中统计与标准名同口径）');
  p.stdin.end();
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 100))]);
} catch (error) {
  fail += 1;
  if (spawnError) activeMethod = '启动';
  console.error(`  ✗ 探针异常（阶段=${activeMethod}）：${spawnError && explicit ? '无法启动指定的入口' : error.message}`);
  if (spawnError) console.error(`      spawn error: ${spawnError.code || ''}${explicit ? '' : ` ${spawnError.message}`}`);
  if (stderrText) console.error(`      子进程 stderr（尾部最多 8KB）：\n${stderrText}`);
} finally {
  if (p.exitCode === null && p.signalCode === null) {
    p.kill('SIGTERM');
    const terminated = await Promise.race([
      closed.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);
    if (!terminated) p.kill('SIGKILL');
  }
}

if (frameError && fail === 0) {
  fail += 1;
  console.error(`  ✗ 探针异常（阶段=${activeMethod}）：${frameError.message}`);
}

if (closeInfo && (closeInfo.code !== 0 || closeInfo.signal)) {
  console.error(`      子进程退出：code=${closeInfo.code} signal=${closeInfo.signal || '(none)'}`);
}
console.log(`\n结果：${pass} 绿 / ${fail} 红`);
process.exitCode = spawnError ? 2 : fail ? 1 : 0;
