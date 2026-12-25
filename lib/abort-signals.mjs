// SPDX-License-Identifier: Apache-2.0
export function combineSignals(timeoutMs, externalSignal, timeoutMessage) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(timeoutMessage(timeoutMs)));
  }, timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('request aborted'));
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort();
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const cleanup = () => {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };
  return { signal: controller.signal, isTimedOut: () => timedOut && !externalSignal?.aborted, cleanup };
}
