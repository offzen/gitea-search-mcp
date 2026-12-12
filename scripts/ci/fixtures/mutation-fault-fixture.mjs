/**
 * v2.0.8 C5 HOLD 合成故障对照夹具（仅供 scripts/ci/mutation-fault-controls.py 使用，不在默认测试 glob 内）。
 * 未变异时 FAULT = "none" 全通过；对照脚本把下一行替换成具体故障名，经变异门禁同一分类链路验证：
 * 只有 `assert`（正对照：领域断言失败）可记 KILLED，其余超时 / 信号 / 异常退出 / 异步崩溃均不得记 KILLED。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { awaitChildExit, requireCleanExit } from './child-exit.mjs';

const FAULT = "none";
const node = (src, opts = {}) => spawnSync(process.execPath, ['-e', src], { encoding: 'utf8', ...opts });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// v2.0.9 D5: the controller passes the hang length (GS_FAULT_HANG_MS = (timeout + 15) s), so `hang` always
// outlives the gate timeout whatever --timeout is; 0 when unset (only the `hang` case requires it).
const HANG_MS = Number.parseInt(process.env.GS_FAULT_HANG_MS || '0', 10);

/**
 * 与 test/eof-shutdown.test.mjs closeAndCollect 同一顺序：关闭子进程 stdin，经 awaitChildExit 等退出，
 * 之后才断言输出帧。onEof 为子进程在 stdin EOF 时执行的代码。
 */
async function eofCollect(onEof) {
  const child = spawn(process.execPath, ['-e', `process.stdin.resume(); process.stdin.on('end', () => { ${onEof} });`],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const exited = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString('utf8'); });
  child.stdin.end();
  const exit = await awaitChildExit(child, exited, 'async EOF child', 10000);
  return { exit, out };
}

const CASE_TIMEOUT = FAULT === 'test-timeout' ? 200 : (FAULT === 'hang' ? HANG_MS + 60000 : 20000);
test('fault fixture case', { timeout: CASE_TIMEOUT }, async () => {
  switch (FAULT) {
    case 'none':
      assert.equal(requireCleanExit(node('process.stdout.write("1")'), 'probe child').stdout, '1');
      assert.equal((await eofCollect("process.stdout.write('frame');")).out, 'frame');
      break;
    case 'assert':
      assert.equal(requireCleanExit(node('process.stdout.write("2")'), 'probe child').stdout, '1', 'positive control: domain assertion');
      break;
    case 'nested-timeout':
      requireCleanExit(node('setTimeout(() => {}, 10000)', { timeout: 300 }), 'nested child');
      break;
    case 'nested-signal':
      requireCleanExit(node('process.kill(process.pid, "SIGKILL")'), 'nested child');
      break;
    case 'nested-exit':
      requireCleanExit(node('process.exit(3)'), 'nested child');
      break;
    case 'async-eof-ok': {
      const { out } = await eofCollect("process.stdout.write('frame'); process.exitCode = 0;");
      assert.equal(out, 'frame');
      break;
    }
    case 'async-eof-assert': {
      // 正对照：子进程正常退出但没有帧 → 帧断言（领域断言）击杀。
      const { out } = await eofCollect('process.exitCode = 0;');
      assert.equal(out, 'frame', 'positive control: missing frame after async EOF');
      break;
    }
    case 'async-eof-signal': {
      // 子进程在 EOF 时被信号终止且没有帧：awaitChildExit 必须先抛基础设施失败，帧断言不得抢先。
      const { out } = await eofCollect("process.kill(process.pid, 'SIGKILL');");
      assert.equal(out, 'frame', 'missing frame must not be reached after a signalled EOF child');
      break;
    }
    case 'test-timeout':
      await sleep(3000);
      break;
    case 'hang': {
      // v2.0.9 D5：可被信号终止的定时等待（不再同步忙等）。时长由控制器给出，必大于门禁超时；
      // 超时后控制器杀掉整个进程组，不留孙进程。
      if (!Number.isInteger(HANG_MS) || HANG_MS <= 0) throw new Error('GS_FAULT_HANG_MS is not set by the controller');
      await sleep(HANG_MS);
      break;
    }
    case 'canary': {
      // v2.0.9 D5 脱敏反向证据：canary 由控制器在运行时生成（GS_FAULT_CANARY_TOKEN），在 stdout、stderr
      // 与断言消息中各出现一次；控制器的终端输出与全部落盘证据中都不得出现其原文。
      const canary = process.env.GS_FAULT_CANARY_TOKEN || '';
      process.stdout.write(`# canary-stdout ${canary}\n`);
      process.stderr.write(`canary-stderr ${canary}\n`);
      assert.equal(canary, '', `canary control: ${canary}`);
      break;
    }
    case 'runner-signal':
      process.kill(process.pid, 'SIGKILL');
      break;
    case 'runner-exit':
      process.exit(1);
      break;
    case 'uncaught':
      setTimeout(() => { assert.equal(1, 2, 'assertion thrown asynchronously outside the test flow'); }, 0);
      await sleep(500);
      break;
    case 'async-after-end':
      setTimeout(() => { assert.equal(1, 2, 'assertion after the test ended'); }, 50);
      break;
    default:
      throw new Error(`unknown FAULT ${FAULT}`);
  }
});

// 保持进程存活到 async-after-end 的定时器触发。
if (FAULT === 'async-after-end') test('keepalive', async () => { await sleep(500); });
