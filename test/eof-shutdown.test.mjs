#!/usr/bin/env node
/**
 * v2.0.8 P1（选项 A）：stdin EOF 只改错误映射。
 *
 * - 在途只读请求被 EOF 终止 → 一帧 `CANCELLED: <工具> 已终止：客户端关闭了输入（stdin EOF）。`（不再是 rc=null）
 * - 排队 / 已授槽未 spawn 的请求 → `SHUTTING_DOWN: <工具> 未开始执行，服务正在退出。`，子进程从未启动
 * - 活动 sync_mirror：按 opKind 排除，信号与结果文本与基线一致（Windows 上 _gracefulCancel 恒为假，不能据此判断）
 * - EOF 前已有终止原因（超时 / 输出超限 / 客户端取消）保持原结果
 *
 * 原始 stdio 场景（A/B/C/D）按请求 ID 断言恰好一帧。基线对照：同一夹具设
 *   GS_P1_SERVER_ENTRY=<c2a611c 检出>/lib/server.mjs GS_P1_EXPECT=baseline
 * 即改为断言基线签名（单元场景 C2/C-queue/D-unit/E 在基线模式下跳过，基线没有被测接口）。
 * 场景 D 的同夹具基线对照：候选模式另设 GS_P1_BASELINE_ENTRY=<c2a611c 检出>/lib/server.mjs，
 *   P1-D-baseline 对两个入口跑同一夹具并断言结果文本与信号逐字一致；未设置时该用例显式 skip（不静默）。
 * 屏障均为显式观测（启动日志、GS_TEST_SLOT_TRACE 排队日志）；等待上限只是防挂死护栏，不作为断言依据。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FixtureInfraError, awaitChildExit, requireCleanExit } from '../scripts/ci/fixtures/child-exit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const SERVER_ENTRY = process.env.GS_P1_SERVER_ENTRY
  ? path.resolve(process.env.GS_P1_SERVER_ENTRY)
  : path.join(ROOT, 'lib', 'server.mjs');
const BASELINE = process.env.GS_P1_EXPECT === 'baseline';
const BASELINE_ENTRY = process.env.GS_P1_BASELINE_ENTRY ? path.resolve(process.env.GS_P1_BASELINE_ENTRY) : '';
const GUARD_MS = 20000;

const EOF_CANCEL_RE = (tool) => new RegExp(`^CANCELLED: ${tool} 已终止：客户端关闭了输入（stdin EOF）。`);
const SHUTDOWN_RE = (tool) => new RegExp(`^SHUTTING_DOWN: ${tool} 未开始执行，服务正在退出。`);

// ── 夹具：跨平台假 gts（POSIX 经 sh 包装，Windows 经 .cmd 包装），行为由参数与环境变量决定 ──────────
const FAKE_GTS_SRC = `
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.P1_FAKE_DIR;
const args = process.argv.slice(2);
const kind = args.includes('--sync-only') ? 'sync' : (args.includes('-D') ? 'docs' : 'code');
if (kind === 'sync') {
  process.on('SIGTERM', () => {
    fs.appendFileSync(path.join(dir, 'signals.log'), 'SIGTERM\\n');
    process.stderr.write('fixture sync rolled back\\n');
    process.exit(143);
  });
}
fs.appendFileSync(path.join(dir, 'starts.log'), kind + '\\n');
if (kind === 'code' && process.env.P1_FAKE_CODE_MODE === 'quick') {
  process.stdout.write(JSON.stringify({ results: [], total: 0, repos_hit: 0, repos_scanned: 0 }));
  process.exit(0);
}
if (kind === 'code') process.stderr.write('GIT_SEARCH_FAILED: fixture own/app: grep rc=pending\\n');

setInterval(() => {}, 1000);
`;

function makeFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-p1-eof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const mirror = path.join(dir, 'mirror');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(mirror, 'own'), { recursive: true });
  const script = path.join(dir, 'fake-gts.mjs');
  fs.writeFileSync(script, FAKE_GTS_SRC);
  let bin;
  if (IS_WIN) {
    bin = path.join(dir, 'fake-gts.cmd');
    fs.writeFileSync(bin, `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    bin = path.join(dir, 'fake-gts');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  }
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GITEA_|GITQ_|GTS_|GS_TEST_|P1_)/i.test(k)) delete env[k];
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    GITEA_MIRROR_ROOT: mirror,
    GITEA_OWNERS: 'own',
    GTS_BIN: bin,
    P1_FAKE_DIR: dir,
  });
  const starts = () => {
    try { return fs.readFileSync(path.join(dir, 'starts.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  };
  const signals = () => {
    try { return fs.readFileSync(path.join(dir, 'signals.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; }
  };
  return { dir, env, starts, signals };
}

/** 原始 stdio MCP 会话：按换行分帧，按 id 归档全部帧。 */
function startServer(fx, extraEnv = {}, entry = SERVER_ENTRY) {
  const child = spawn(process.execPath, [entry], {
    env: { ...fx.env, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const frames = [];
  const waiters = [];
  let buf = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      frames.push(msg);
      for (const w of [...waiters]) if (w.id === msg.id) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));
  const send = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  const waitFor = (id) => {
    const hit = frames.find((f) => f.id === id);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve) => waiters.push({ id, resolve }));
  };
  return { child, frames, send, waitFor, exited, stderr: () => stderr };
}

async function guarded(promise, what) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`guard: ${what} not observed within ${GUARD_MS}ms`)), GUARD_MS);
  });
  try { return await Promise.race([promise, guard]); } finally { clearTimeout(timer); }
}

async function waitUntil(pred, what) {
  const deadline = Date.now() + GUARD_MS;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`guard: barrier ${what} not reached within ${GUARD_MS}ms`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function initialize(srv) {
  srv.send({ id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p1-eof', version: '0' } } });
  await guarded(srv.waitFor(0), 'initialize reply');
  srv.send({ method: 'notifications/initialized' });
}

function callTool(srv, id, name, args) {
  srv.send({ id, method: 'tools/call', params: { name, arguments: args } });
}

/**
 * 关闭 stdin 后等进程退出，返回 id → 帧数组。
 * 退出超时 / 信号终止 / 无退出状态 / 退出码非 0 在返回前即抛 FixtureInfraError（任何 onlyFrame 帧断言之前），
 * 服务端崩溃（如 exit=1）后的缺帧不能抢先记为 ERR_ASSERTION 而计为击杀；只有预期退出（code 0）返回，
 * assertExit / D-baseline 仍按基线比较完整退出状态。
 */
async function closeAndCollect(srv, t) {
  srv.child.stdin.end();
  let exit;
  try {
    exit = await awaitChildExit(srv.child, srv.exited, 'server exit after stdin EOF', GUARD_MS, [0]);
  } finally {
    t.diagnostic(`exit=${JSON.stringify(exit ?? null)} signalCode=${srv.child.signalCode}`);
  }
  const byId = new Map();
  for (const f of srv.frames) {
    if (f.id === undefined) continue;
    if (!byId.has(f.id)) byId.set(f.id, []);
    byId.get(f.id).push(f);
  }
  return { exit, byId };
}

function onlyFrame(byId, id) {
  const list = byId.get(id) || [];
  assert.equal(list.length, 1, `request ${id} must receive exactly one frame, got ${list.length}`);
  const frame = list[0];
  assert.ok(frame.result, `request ${id} must be a tool result: ${JSON.stringify(frame)}`);
  return { isError: frame.result.isError === true, text: String(frame.result.content?.[0]?.text ?? '') };
}

function assertExit(exit) {
  // 退出码与基线一致（基线模式跑同一断言即为对照）；Windows 只记录。
  // 信号终止已在 closeAndCollect 内（帧断言之前）按基础设施失败抛出；此处保留同一兜底。退出码仍按基线断言。
  if (exit?.signal) throw new FixtureInfraError(`server terminated by ${exit.signal}`);
  if (!IS_WIN) assert.deepEqual(exit, { code: 0, signal: null });
}

// ── 场景 A：search_docs 在途时 stdin EOF ─────────────────────────────────────────────────────────
test('P1-A search_docs in flight at stdin EOF yields one EOF CANCELLED frame (no rc=null)', { timeout: 60000 }, async (t) => {
  const fx = makeFixture(t);
  const srv = startServer(fx);
  await initialize(srv);
  callTool(srv, 1, 'search_docs', { query: 'p1eof', mode: 'lexical' });
  await waitUntil(() => fx.starts().includes('docs'), 'gts docs child started');
  const { exit, byId } = await closeAndCollect(srv, t);
  const r = onlyFrame(byId, 1);
  t.diagnostic(`A text=${JSON.stringify(r.text.split('\n')[0])}`);
  assert.equal(r.isError, true);
  if (BASELINE) {
    if (!IS_WIN) assert.match(r.text, /^UNKNOWN_FAILURE: docs 失败（rc=null）/);
    else assert.doesNotMatch(r.text, /^CANCELLED:/);
  } else {
    assert.match(r.text, EOF_CANCEL_RE('search_docs'));
    assert.doesNotMatch(r.text, /UNKNOWN_FAILURE|rc=null/);
  }
  assertExit(exit);
});

// ── 场景 B：search_code 在途时 stdin EOF（stderr 控制为 GIT_SEARCH_FAILED，使基线稳定） ───────────
test('P1-B search_code in flight at stdin EOF yields one EOF CANCELLED frame (no GIT_SEARCH_FAILED rc=null)', { timeout: 60000, skip: IS_WIN }, async (t) => {
  const fx = makeFixture(t);
  const srv = startServer(fx);
  await initialize(srv);
  callTool(srv, 1, 'search_code', { query: 'p1eof' });
  await waitUntil(() => fx.starts().includes('code'), 'gts code child started');
  const { exit, byId } = await closeAndCollect(srv, t);
  const r = onlyFrame(byId, 1);
  t.diagnostic(`B text=${JSON.stringify(r.text.split('\n')[0])}`);
  assert.equal(r.isError, true);
  if (BASELINE) {
    assert.match(r.text, /^GIT_SEARCH_FAILED: search 失败（rc=null）/);
  } else {
    assert.match(r.text, EOF_CANCEL_RE('search_code'));
    assert.doesNotMatch(r.text, /GIT_SEARCH_FAILED|rc=null/);
  }
  assertExit(exit);
});

// ── 场景 C：并发 1，在途 + 排队，EOF 后排队请求从未启动 ────────────────────────────────────────────
test('P1-C with concurrency 1 the in-flight call is CANCELLED and the queued call is SHUTTING_DOWN without spawning', { timeout: 60000 }, async (t) => {
  const fx = makeFixture(t);
  const srv = startServer(fx, { GITEA_MAX_CONCURRENCY: '1', P1_FAKE_CODE_MODE: 'quick', GS_TEST_SLOT_TRACE: '1' });
  await initialize(srv);
  callTool(srv, 1, 'search_docs', { query: 'p1eof', mode: 'lexical' });
  await waitUntil(() => fx.starts().includes('docs'), 'in-flight docs child started');
  callTool(srv, 2, 'search_code', { query: 'p1eof' });
  if (BASELINE) {
    // 基线没有排队日志接口：退而用 ping 往返（只说明已分派，不证明已入队）；基线判据是 EOF 后排队子进程被启动。
    srv.send({ id: 3, method: 'ping' });
    await guarded(srv.waitFor(3), 'ping reply after queued call');
  } else {
    // 屏障：服务端在 acquireSlot 把请求放入 _slotWaiters 后写出排队日志（GS_TEST_SLOT_TRACE），直接确认已入队。
    await waitUntil(() => /test-trace slot-queued waiting=1\b/.test(srv.stderr()), 'queued call entered the acquireSlot wait queue');
  }
  assert.deepEqual(fx.starts(), ['docs'], 'the queued call must still be waiting for the only slot');
  const { exit, byId } = await closeAndCollect(srv, t);
  const inflight = onlyFrame(byId, 1);
  const queued = onlyFrame(byId, 2);
  t.diagnostic(`C inflight=${JSON.stringify(inflight.text.split('\n')[0])} queued=${JSON.stringify(queued.text.split('\n')[0])} starts=${JSON.stringify(fx.starts())}`);
  if (BASELINE) {
    // 基线：排队请求在杀子进程释放槽后被授槽并启动。
    assert.ok(fx.starts().includes('code'), 'baseline starts the queued child after EOF');
  } else {
    assert.equal(inflight.isError, true);
    assert.match(inflight.text, EOF_CANCEL_RE('search_docs'));
    assert.equal(queued.isError, true);
    assert.match(queued.text, SHUTDOWN_RE('search_code'));
    assert.deepEqual(fx.starts(), ['docs'], 'the queued child must never start');
  }
  assertExit(exit);
});

// ── 场景 D：活动 sync_mirror 不受 EOF 映射影响 ──────────────────────────────────────────────────────
async function syncAtEof(t, entry) {
  const fx = makeFixture(t);
  const srv = startServer(fx, {}, entry);
  await initialize(srv);
  callTool(srv, 1, 'sync_mirror', {});
  await waitUntil(() => fx.starts().includes('sync'), 'sync child started');
  const { exit, byId } = await closeAndCollect(srv, t);
  const r = onlyFrame(byId, 1);
  return { ...r, text: r.text.split(fx.dir).join('<FIXTURE>'), signals: fx.signals(), exit };
}

function assertSyncNotRelabelled(r) {
  assert.equal(r.isError, true);
  assert.doesNotMatch(r.text, /^(CANCELLED|SHUTTING_DOWN):/, 'an active sync_mirror must never be relabelled at EOF');
  assert.match(r.text, /^SYNC_FAILED: 同步失败（rc=/);
  if (!IS_WIN) {
    // POSIX 基线：EOF 对同步进程组先发 SIGTERM（事务回滚），结果文本带回滚尾部。
    assert.deepEqual(r.signals, ['SIGTERM']);
    assert.match(r.text, /^SYNC_FAILED: 同步失败（rc=143）\nfixture sync rolled back/);
  }
}

test('P1-D an active sync_mirror keeps its baseline signal and result text at stdin EOF', { timeout: 60000 }, async (t) => {
  const r = await syncAtEof(t, SERVER_ENTRY);
  t.diagnostic(`D text=${JSON.stringify(r.text.split('\n')[0])} signals=${JSON.stringify(r.signals)}`);
  // Windows 上 _gracefulCancel 恒为假：本断言即原生击杀“用 _gracefulCancel 代替 _opKind”的变异体 ③。
  assertSyncNotRelabelled(r);
  assertExit(r.exit);
});

// 同夹具基线对照：同一测试内先后用基线入口与候选入口跑 D，结果文本（夹具目录归一化）、isError、信号、退出状态逐项相等。
const D_BASELINE_SKIP = BASELINE
  ? 'baseline mode already runs P1-D against the baseline entry'
  : (BASELINE_ENTRY ? false : 'GS_P1_BASELINE_ENTRY not set: same-fixture baseline comparison not run (gate must set it)');
test('P1-D-baseline active sync_mirror result at stdin EOF is identical to the c2a611c baseline', { skip: D_BASELINE_SKIP, timeout: 120000 }, async (t) => {
  const base = await syncAtEof(t, BASELINE_ENTRY);
  const cand = await syncAtEof(t, SERVER_ENTRY);
  t.diagnostic(`D-baseline base=${JSON.stringify(base.text.split('\n')[0])} cand=${JSON.stringify(cand.text.split('\n')[0])}`);
  assertSyncNotRelabelled(base);
  assert.equal(cand.isError, base.isError);
  assert.equal(cand.text, base.text, 'candidate sync_mirror text must equal the baseline text');
  assert.deepEqual(cand.signals, base.signals, 'candidate must send the same signals to the sync child');
  assert.deepEqual(cand.exit, base.exit, 'candidate exit status must equal the baseline');
});

// ── 单元场景（基线无被测接口，基线模式跳过） ──────────────────────────────────────────────────────
const UNIT_SKIP = BASELINE ? 'unit scenarios target the candidate implementation only' : false;

/** 子环境删除全部 GITEA_* / GITQ_* / GTS_* / GS_* 变量，避免宿主配置（并发、镜像、追踪开关）渗入单元场景。 */
function isolatedEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(GITEA_|GITQ_|GTS_|GS_)/i.test(k)) delete env[k];
  return env;
}

function runIsolated(body) {
  const src = `const { _internal } = await import(${JSON.stringify(pathToFileURL(SERVER_ENTRY).href)});\n${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', src], {
    encoding: 'utf8',
    timeout: GUARD_MS,
    env: isolatedEnv(),
  });
  // 超时 / 信号 / 非零退出是夹具基础设施失败，不得记为 ERR_ASSERTION（C5 HOLD）。
  requireCleanExit(r, 'isolated unit script');
  const last = r.stdout.trim().split('\n').pop();
  return JSON.parse(last);
}

test('P1-C2 EOF between slot grant and run() does not spawn, releases the slot and returns SHUTTING_DOWN', { skip: UNIT_SKIP, timeout: 60000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-p1-c2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'spawned');
  const out = runIsolated(`
    const fs = await import('node:fs');
    const marker = ${JSON.stringify(marker)};
    // acquireSlot 在调用时同步授槽；continuation 尚未运行即注入 EOF，命中“已授槽、尚未 spawn”的间隙。
    const pending = _internal.runLimited(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "x")', marker], { timeoutMs: 10000 });
    const granted = _internal.slotState();
    _internal.beginEofShutdown(new Set());
    const res = await pending;
    const after = _internal.slotState();
    const late = await _internal.runLimited(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "x")', marker], { timeoutMs: 10000 });
    console.log(JSON.stringify({ granted, res, after, late, spawned: fs.existsSync(marker),
      text: _internal.childFailure(res, 'search_code')?.text }));
  `);
  assert.equal(out.granted.active, 1, 'the slot must be granted before EOF is injected');
  assert.equal(out.spawned, false, 'no child may start after EOF');
  assert.equal(out.res.shuttingDown, true);
  assert.equal(out.res.aborted, true);
  assert.equal(out.res.code, null);
  assert.match(out.text, SHUTDOWN_RE('search_code'));
  assert.deepEqual(out.after, { active: 0, waiting: 0, sealed: true }, 'the granted slot must be released');
  assert.equal(out.late.shuttingDown, true, 'acquireSlot after EOF returns the shutdown result immediately');
});

test('P1-C queued waiters are drained at EOF: abort listener removed first, never granted, SHUTTING_DOWN', { skip: UNIT_SKIP, timeout: 60000 }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gs-p1-cq-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'spawned');
  const out = runIsolated(`
    const fs = await import('node:fs');
    const marker = ${JSON.stringify(marker)};
    const busy = [];
    for (let i = 0; i < 4; i += 1) busy.push(_internal.runLimited(process.execPath, ['-e', 'setTimeout(() => {}, 800)'], { timeoutMs: 10000 }));
    await new Promise((r) => setImmediate(r));
    const events = [];
    const signal = {
      aborted: false,
      addEventListener(type, fn) { this.fn = fn; events.push('add:' + type); },
      removeEventListener(type, fn) { events.push(fn === this.fn ? 'remove:' + type : 'remove:other'); },
    };
    const queued = _internal.runLimited(process.execPath, ['-e', 'require("fs").writeFileSync(process.argv[1], "x")', marker], { timeoutMs: 10000, signal });
    const before = _internal.slotState();
    _internal.beginEofShutdown(new Set());
    const res = await queued;
    events.push('resolved');
    await Promise.all(busy);
    console.log(JSON.stringify({ before, res, events, after: _internal.slotState(), spawned: fs.existsSync(marker) }));
  `);
  assert.deepEqual(out.before, { active: 4, waiting: 1, sealed: false });
  assert.equal(out.res.shuttingDown, true);
  assert.deepEqual(out.events, ['add:abort', 'remove:abort', 'resolved']);
  assert.equal(out.spawned, false, 'a drained waiter must never start its child');
  assert.deepEqual(out.after, { active: 0, waiting: 0, sealed: true });
});

// 进程内单元：桩子进程 + 独立 activeChildren 集合；markEofAborted 只作用于传入集合，不改模块封口状态。
let internals = null;
async function loadInternals() {
  if (!internals) {
    const mod = await import(pathToFileURL(SERVER_ENTRY).href);
    const next = await import(pathToFileURL(path.join(ROOT, 'lib', 'next-actions.mjs')).href);
    internals = { ...mod._internal, failureResult: next.failureResult };
  }
  return internals;
}

function stubProc() {
  const p = new EventEmitter();
  p.stdout = new EventEmitter();
  p.stderr = new EventEmitter();
  p.kills = [];
  p.kill = (sig) => { p.kills.push(sig); return true; };
  return p;
}

test('P1-D-unit sync is excluded by opKind even when _gracefulCancel is false (forced isWin)', { skip: UNIT_SKIP }, async () => {
  const I = await loadInternals();
  for (const isWin of [true, false]) {
    const set = new Set();
    const { carry } = I.createCarryImpl({ isWin, activeChildren: set, maxChildOutputBytes: 1024 * 1024 });
    const syncP = stubProc();
    const readP = stubProc();
    const syncRes = new Promise((resolve) => carry(syncP, { opKind: 'sync', gracefulCancelMs: 3500, timeoutMs: 60000 }, resolve));
    const readRes = new Promise((resolve) => carry(readP, { timeoutMs: 60000 }, resolve));
    assert.equal(syncP._gracefulCancel, !isWin, 'fixture: _gracefulCancel is always false on Windows');
    assert.equal(syncP._opKind, 'sync');
    assert.equal(readP._opKind, 'read');
    I.markEofAborted(set);
    syncP.emit('close', 1, null);
    readP.emit('close', 1, null);
    const s = await syncRes;
    const r = await readRes;
    assert.equal(s.aborted, false, `isWin=${isWin}: an active sync must not be relabelled as cancelled`);
    assert.equal(s.eofShutdown, undefined);
    assert.equal(I.childFailure(s, 'sync_mirror'), null);
    assert.equal(r.eofShutdown, true);
    assert.match(I.childFailure(r, 'search_docs').text, EOF_CANCEL_RE('search_docs'));
  }
});

test('P1-E earlier termination reasons (timeout, output cap, client cancel) win over stdin EOF', { skip: UNIT_SKIP }, async () => {
  const I = await loadInternals();
  const set = new Set();
  const { carry } = I.createCarryImpl({ isWin: false, activeChildren: set, maxChildOutputBytes: 16 });

  // 超时先触发 → 仍为 PROCESS_TIMEOUT
  const tp = stubProc();
  let killed;
  const killedP = new Promise((r) => { killed = r; });
  tp.kill = (sig) => { tp.kills.push(sig); killed(); return true; };
  const tRes = new Promise((resolve) => carry(tp, { timeoutMs: 10 }, resolve));
  await killedP;
  I.markEofAborted(set);
  assert.equal(tp._eofAborted, undefined);
  tp.emit('close', null, 'SIGKILL');
  const tr = await tRes;
  assert.equal(tr.timedOut, true);
  assert.equal(tr.aborted, false);
  assert.ok(I.failureResult(tr, 'docs').text.startsWith('PROCESS_TIMEOUT:'));

  // 输出超限先触发 → 仍为 OUTPUT_TOO_LARGE
  const op = stubProc();
  const oRes = new Promise((resolve) => carry(op, { timeoutMs: 60000 }, resolve));
  op.stdout.emit('data', Buffer.alloc(64, 65));
  I.markEofAborted(set);
  assert.equal(op._eofAborted, undefined);
  op.emit('close', null, 'SIGKILL');
  const or = await oRes;
  assert.equal(or.outputTruncated, true);
  assert.match(I.childFailure(or, 'search_code').text, /^OUTPUT_TOO_LARGE:/);

  // 客户端先取消 → 仍为客户端取消文案
  const cp = stubProc();
  const ac = new AbortController();
  const cRes = new Promise((resolve) => carry(cp, { timeoutMs: 60000, signal: ac.signal }, resolve));
  ac.abort();
  I.markEofAborted(set);
  assert.equal(cp._eofAborted, undefined);
  cp.emit('close', null, 'SIGKILL');
  const cr = await cRes;
  assert.equal(cr.eofShutdown, undefined);
  assert.match(I.childFailure(cr, 'search_docs').text, /^CANCELLED: search_docs 已被客户端取消，子进程已终止。/);

  // 对照：无既有原因 → EOF 取消
  const np = stubProc();
  const nRes = new Promise((resolve) => carry(np, { timeoutMs: 60000 }, resolve));
  I.markEofAborted(set);
  np.emit('close', null, 'SIGKILL');
  const nr = await nRes;
  assert.equal(nr.eofShutdown, true);
  assert.match(I.childFailure(nr, 'search_docs').text, EOF_CANCEL_RE('search_docs'));
});

test('P1-helper search_code blob/subject helper calls reuse the EOF and SHUTTING_DOWN wording', { skip: UNIT_SKIP }, () => {
  const src = fs.readFileSync(SERVER_ENTRY, 'utf8');
  for (const v of ['sizeRes', 'blobRes', 'logRes']) {
    assert.ok(src.includes(`text: abortedText(${v}, 'search_code')`), `${v} must reuse abortedText()`);
  }
  const out = runIsolated(`
    const r = (extra) => ({ code: null, out: '', err: '', timedOut: false, aborted: true, outputTruncated: false, ...extra });
    console.log(JSON.stringify({
      eof: _internal.childFailure(r({ eofShutdown: true }), 'search_code').text,
      down: _internal.childFailure(r({ shuttingDown: true }), 'search_code').text,
      client: _internal.childFailure(r({}), 'search_code').text,
    }));
  `);
  assert.match(out.eof, EOF_CANCEL_RE('search_code'));
  assert.match(out.down, SHUTDOWN_RE('search_code'));
  assert.equal(out.client, 'CANCELLED: search_code 已被客户端取消，子进程已终止。');
});

// ── 夹具自检：意外退出码必须是基础设施失败，且先于帧断言（R4） ──────────────────────────────────────
/** 与 closeAndCollect 同一顺序：关 stdin → awaitChildExit → 才读输出。子进程在 EOF 时按 onEof 退出且不写帧。 */
async function eofChild(onEof, expectedCodes) {
  const child = spawn(process.execPath, ['-e', `process.stdin.resume(); process.stdin.on('end', () => { ${onEof} });`],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
  child.stdin.end();
  return awaitChildExit(child, exited, 'fixture self-check child', GUARD_MS, expectedCodes);
}

test('P1-fixture awaitChildExit rejects an unexpected exit code as ERR_FIXTURE_INFRA before any frame assertion', { timeout: 60000 }, async () => {
  await assert.rejects(eofChild('process.exit(1);'), (err) => {
    assert.equal(err.code, 'ERR_FIXTURE_INFRA');
    assert.ok(err instanceof FixtureInfraError);
    assert.match(err.message, /unexpected exit code=1 \(expected 0\)/);
    return true;
  });
  // 默认预期集合同样只有 0。
  await assert.rejects(eofChild('process.exitCode = 1;'), { code: 'ERR_FIXTURE_INFRA' });
  // 显式声明的预期退出码原样返回；预期 0 时正常退出通过。
  assert.deepEqual(await eofChild('process.exit(1);', [1]), { code: 1, signal: null });
  assert.deepEqual(await eofChild('process.exitCode = 0;', [0]), { code: 0, signal: null });
});
