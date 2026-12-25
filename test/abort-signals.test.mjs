// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { combineSignals } from '../lib/abort-signals.mjs';

test('W2-ABORT external abort never reports timeout even if already aborted or racing timer', async () => {
  const preAborted = new AbortController();
  const reason = new Error('client cancel');
  preAborted.abort(reason);
  const c1 = combineSignals(5, preAborted.signal, (ms) => `timed out after ${ms}ms`);
  assert.equal(c1.signal.aborted, true);
  assert.equal(c1.signal.reason, reason);
  assert.equal(c1.isTimedOut(), false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(c1.isTimedOut(), false, 'timer firing after external abort must not flip isTimedOut');
  c1.cleanup();

  // Pure timeout still reports isTimedOut() === true.
  const active = new AbortController();
  const c2 = combineSignals(10, active.signal, (ms) => `timed out after ${ms}ms`);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(c2.signal.aborted, true);
  assert.equal(c2.isTimedOut(), true);
  assert.match(c2.signal.reason.message, /timed out after 10ms/);
  // If external signal aborts afterward, external cancellation takes precedence.
  active.abort(new Error('late cancel'));
  assert.equal(c2.isTimedOut(), false);
  c2.cleanup();
});
