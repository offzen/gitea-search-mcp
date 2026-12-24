import test from 'node:test';
import assert from 'node:assert/strict';
import { clipSearchLine } from '../lib/line-clipping.mjs';

test('R7 drops an oversized whole suggestion line instead of exposing a partial line', () => {
  const counter = { clipped: 0 };
  const line = 'Did you mean: owner/' + '仓库'.repeat(120);
  assert.equal(clipSearchLine(line, counter, 200, true), null);
  assert.equal(counter.clipped, 0);
});
