import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import service from '../src/services/review.service.js';

function fixture(t) {
  const now = Date.UTC(2026, 11, 16, 6);
  t.mock.method(Date, 'now', () => now);
  const row = { id: 4, userId: 10, providerId: 7, rating: 3, status: 'PUBLISHED', createdAt: new Date(now - 3599999) };
  const originals = [prisma.review.findFirst, prisma.review.findMany, prisma.$transaction];
  t.after(() => {
    [prisma.review.findFirst, prisma.review.findMany, prisma.$transaction] = originals;
  });
  const matches = where => Object.entries(where).every(([key, value]) =>
    key === 'createdAt' ? row.createdAt > value.gt : row[key] === value);
  prisma.review.findFirst = async ({ where }) => matches(where) ? row : null;
  prisma.review.findMany = async ({ where }) => matches(where) ? [row] : [];
  prisma.$transaction = async fn => fn({
    $queryRaw: async () => [],
    review: {
      updateMany: async ({ where, data }) => {
        if (!matches(where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      aggregate: async ({ where }) => {
        assert.deepEqual(where, { providerId: 7, status: 'PUBLISHED' });
        return { _avg: { rating: matches(where) ? row.rating : null }, _count: { id: Number(matches(where)) } };
      },
    },
    providerProfile: { update: async ({ where, data }) => {
      assert.equal(where.id, 7);
      row.totals = data;
    } },
  });
  return row;
}

test('author edits at 59:59.999 without renewing the deadline', async t => {
  const row = fixture(t);
  const published = row.createdAt;
  assert.deepEqual(await service.editableReviews(10), [{ id: 4, remainingMs: 1 }]);
  await service.changeOwnReview(10, 4, { rating: 5, comment: '  Great  ', status: 'HIDDEN' });
  assert.equal(row.comment, 'Great');
  assert.equal(row.createdAt, published);
  assert.deepEqual(row.totals, { overallRating: 5, totalReviews: 1 });
  Date.now.mock.mockImplementation(() => published.getTime() + 3600000);
  assert.deepEqual(await service.editableReviews(10), []);
  for (const changes of [null, { rating: 2 }]) {
    await assert.rejects(service.changeOwnReview(10, 4, changes), { statusCode: 409 });
  }
});

test('other users and hidden reviews cannot be changed', async t => {
  const row = fixture(t);
  assert.deepEqual(await service.editableReviews(12), []);
  for (const changes of [null, { rating: 1 }]) {
    await assert.rejects(service.changeOwnReview(12, 4, changes), { statusCode: 404 });
  }
  row.status = 'HIDDEN';
  await assert.rejects(service.changeOwnReview(10, 4, { rating: 4 }), { statusCode: 404 });
});

test('removing last review resets totals and prevents further edits', async t => {
  const row = fixture(t);
  await service.changeOwnReview(10, 4, null);
  assert.equal(row.status, 'REMOVED');
  assert.deepEqual(row.totals, { overallRating: 0, totalReviews: 0 });
  await assert.rejects(service.changeOwnReview(10, 4, { rating: 4 }), { statusCode: 404 });
});

test('invalid rating or comment is rejected', async t => {
  fixture(t);
  for (const changes of [{ rating: 0 }, { rating: 6 }, { rating: 2.5 }, { rating: 4, comment: 'x'.repeat(501) }]) {
    await assert.rejects(service.changeOwnReview(10, 4, changes), { statusCode: 400 });
  }
});
