import test from 'node:test';
import assert from 'node:assert/strict';
import { leftLevel, leftOf } from '../src/web/left';

test('what is left of a plan: from what is used, and red only when little is left', () => {
  assert.deepEqual([0, 46, 72.6, 100, 104].map(leftOf), [100, 54, 27, 0, 0]);
  assert.deepEqual([100, 80, 31, 30, 11, 10, 0].map(leftLevel), ['lo', 'lo', 'lo', 'mid', 'mid', 'hi', 'hi']);
});
