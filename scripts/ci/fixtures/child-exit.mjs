/**
 * v2.0.8 C5 HOLD 修正：测试夹具子进程的基础设施失败不得表现为 ERR_ASSERTION。
 *
 * spawnSync 夹具超时、被信号终止、启动失败或非零退出时抛 FixtureInfraError（name=Error、
 * code=ERR_FIXTURE_INFRA），变异门禁据此记为 INVALID(fixture_infra_failure)，不计 KILLED；
 * 领域断言仍由调用方在子进程正常退出后用 node:assert 做出。
 *
 * 异步子进程（spawn）用 awaitChildExit：在任何帧/输出断言之前等待退出，超时、信号终止、无退出状态或
 * 退出码不在调用方声明的预期集合内（默认仅 0）一律抛 FixtureInfraError，避免崩溃（如 exit=1）后的缺帧
 * 断言抢先记为 ERR_ASSERTION 而被计为击杀。
 */
export class FixtureInfraError extends Error {
  constructor(message) {
    super(`FIXTURE_INFRA_FAILURE: ${message}`);
    this.name = 'Error';
    this.code = 'ERR_FIXTURE_INFRA';
  }
}

/** spawnSync 结果必须是正常退出且退出码为 0，否则抛 FixtureInfraError。返回原结果。 */
export function requireCleanExit(r, what) {
  const tail = `\n--- stdout ---\n${String(r?.stdout ?? '').slice(-2000)}\n--- stderr ---\n${String(r?.stderr ?? '').slice(-2000)}`;
  if (r?.error) throw new FixtureInfraError(`${what}: ${r.error.code || 'spawn error'} ${r.error.message}${tail}`);
  if (r?.signal) throw new FixtureInfraError(`${what}: terminated by ${r.signal}${tail}`);
  if (r?.status !== 0) throw new FixtureInfraError(`${what}: abnormal exit status=${r?.status}${tail}`);
  return r;
}

/**
 * 等待异步子进程退出（exited 为 child 'close' 事件的 {code, signal} Promise）。超过 guardMs、被信号终止、
 * 无退出状态或退出码不在 expectedCodes（默认 [0]）内时抛 FixtureInfraError（超时会先 SIGKILL 子进程）。
 * 退出码检查先于调用方的任何帧断言；只返回预期退出。调用方必须先调用本函数，再对子进程输出做领域断言。
 */
export async function awaitChildExit(child, exited, what, guardMs, expectedCodes = [0]) {
  if (!Array.isArray(expectedCodes) || expectedCodes.length === 0 || !expectedCodes.every(Number.isInteger)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    throw new FixtureInfraError(`${what}: expectedCodes must be a non-empty integer array`);
  }
  let timer;
  const guard = new Promise((resolve) => { timer = setTimeout(() => resolve(null), guardMs); });
  let exit;
  try {
    exit = await Promise.race([exited, guard]);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  if (!exit) throw new FixtureInfraError(`${what}: no exit within ${guardMs}ms`);
  if (exit.signal) throw new FixtureInfraError(`${what}: terminated by ${exit.signal}`);
  if (exit.code === null || exit.code === undefined) throw new FixtureInfraError(`${what}: no exit status`);
  if (!expectedCodes.includes(exit.code)) {
    throw new FixtureInfraError(`${what}: unexpected exit code=${exit.code} (expected ${expectedCodes.join('|')})`);
  }
  return exit;
}
