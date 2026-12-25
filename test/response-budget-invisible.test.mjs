// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { budgetSearchResponse } from '../lib/response-budget.mjs';

test('RB-INVISIBLE-UNIT ignores invisible bullet-only units in dropped count and notice', () => {
  const res = budgetSearchResponse({
    header: (n) => ({ full: `H(${n})`, short: `S(${n})` }),
    units: ['•', 'a'.repeat(300)],
    tool: 'search_code',
  }, 240);
  assert.equal(res.truncated, true);
  assert.equal(res.kept, 0);
  assert.match(res.text, /省略 1 项/);
  assert.doesNotMatch(res.text, /省略 2 项/);
});
