'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {resolveExecutionTimeoutMs} = require('../src/execution/execution-timeout');

test('host defaults to 90 seconds when the timeout is missing or empty', () => {
  assert.equal(resolveExecutionTimeoutMs({}), 90_000);
  assert.equal(resolveExecutionTimeoutMs({OMA_EXECUTION_TIMEOUT_MS: ''}), 90_000);
});

test('host accepts explicit millisecond budgets and keeps the existing bounds', () => {
  const resolve = value => resolveExecutionTimeoutMs({OMA_EXECUTION_TIMEOUT_MS: value});
  for (const ms of [1_000, 30_000, 120_000, 300_000]) assert.equal(resolve(String(ms)), ms);
  for (const value of ['999', '300001']) assert.throws(() => resolve(value), RangeError);
  for (const value of ['90s', '1000.5']) assert.throws(() => resolve(value), TypeError);
});
