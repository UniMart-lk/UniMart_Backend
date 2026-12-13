import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatProductUpdateTime } from '../src/services/marketplace.service.js';

const DAY_MS = 24 * 60 * 60 * 1000;

test('formats marketplace product age by elapsed 24-hour periods', () => {
  const now = Date.now();

  assert.equal(formatProductUpdateTime(new Date(now - 23 * 60 * 60 * 1000)), 'Today');
  assert.equal(formatProductUpdateTime(new Date(now - DAY_MS - 5000)), '1 day ago');
  assert.equal(formatProductUpdateTime(new Date(now - 2 * DAY_MS - 5000)), '2 days ago');
  assert.equal(formatProductUpdateTime(new Date(now - 3 * DAY_MS - 5000)), '3 days ago');
});

test('uses creation time when update time is missing and handles invalid timestamps', () => {
  const now = Date.now();

  assert.equal(
    formatProductUpdateTime(null, new Date(now - DAY_MS - 5000)),
    '1 day ago'
  );
  assert.equal(formatProductUpdateTime('invalid', null), 'Recently');
});
