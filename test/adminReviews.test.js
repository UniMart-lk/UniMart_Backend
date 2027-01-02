import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import service from '../src/services/review.service.js';
import controller from '../src/controllers/review.controller.js';

function stub(t, object, name, fn) {
  const original = object[name];
  object[name] = fn;
  t.after(() => { object[name] = original; });
}

test('product, stars and status apply before pagination and deleted products retain their IDs', async t => {
  const filters = { transactionType: 'MARKETPLACE', transactionId: 12, rating: 4, status: 'HIDDEN' };
  stub(t, prisma.review, 'count', async ({ where }) => { assert.deepEqual(where, filters); return 1; });
  stub(t, prisma.review, 'groupBy', async ({ where }) => {
    assert.deepEqual(where, { transactionType: 'MARKETPLACE' });
    return [{ transactionId: 12 }, { transactionId: 13 }];
  });
  stub(t, prisma.marketplaceProduct, 'findMany', async () => [{ id: 13, title: 'TV' }]);
  stub(t, prisma.review, 'findMany', async ({ where, skip, take }) => {
    assert.deepEqual(where, filters);
    assert.equal(skip, 0);
    assert.equal(take, 6);
    return [filters];
  });
  const result = await service.listForAdmin({ listingId: '12', status: 'HIDDEN', rating: '4', page: '2' });
  assert.equal(result.page, 1);
  assert.deepEqual(result.listings, [{ id: 12, title: 'Deleted listing' }, { id: 13, title: 'TV' }]);
});

test('invalid filters and permanent deletion through PATCH are rejected', async () => {
  for (const query of [{ rating: '6' }, { rating: '0' }, { type: 'INVALID' }, { listingId: '-1' }, { status: 'INVALID' }]) {
    await assert.rejects(service.listForAdmin(query), { statusCode: 400 });
  }
  const res = { status(code) { this.code = code; return this; }, json() {} };
  await controller.adminReviews({ method: 'PATCH', body: { action: 'delete' } }, res);
  assert.equal(res.code, 400);
});

function setup(t) {
  const rows = [
    { id: 1, providerId: 3, rating: 5, status: 'PUBLISHED', updatedAt: new Date(1000) },
    { id: 2, providerId: 3, rating: 1, status: 'PUBLISHED', updatedAt: new Date(1000) },
  ];
  const matches = where => r => Object.entries(where).every(([key, val]) =>
    key === 'updatedAt' ? r[key].getTime() === val.getTime() : r[key] === val);
  stub(t, prisma.review, 'findUnique', async ({ where }) => rows.find(matches(where)));
  stub(t, prisma, '$transaction', async fn => fn({
    $queryRaw: async () => [],
    review: {
      updateMany: async ({ where, data }) => {
        const row = rows.find(matches(where));
        if (!row) return { count: 0 };
        Object.assign(row, data, { updatedAt: new Date(+row.updatedAt + 1) });
        return { count: 1 };
      },
      deleteMany: async ({ where }) => {
        const index = rows.findIndex(matches(where));
        return { count: index === -1 ? 0 : rows.splice(index, 1).length };
      },
      aggregate: async ({ where }) => {
        assert.deepEqual(where, { providerId: 3, status: 'PUBLISHED' });
        const active = rows.filter(matches(where));
        const average = active.length ? active.reduce((s, r) => s + r.rating, 0) / active.length : null;
        return { _avg: { rating: average }, _count: { id: active.length } };
      },
    },
    providerProfile: { update: async ({ where }) => assert.equal(where.id, 3) },
  }));
  return rows;
}

test('hide, republish, and permanent deletion recalculate published ratings', async t => {
  const rows = setup(t);
  const moderate = action => service.moderate(2, action, rows[1].updatedAt.toISOString());
  const original = rows[1].updatedAt.toISOString();
  assert.deepEqual(await moderate('hide'), { overallRating: 5, totalReviews: 1 });
  assert.equal(rows[1].status, 'HIDDEN');
  await assert.rejects(service.moderate(2, 'delete', original), { statusCode: 409 });
  assert.deepEqual(await moderate('publish'), { overallRating: 3, totalReviews: 2 });
  assert.deepEqual(await moderate('delete'), { overallRating: 5, totalReviews: 1 });
  assert.deepEqual(rows.map(row => row.id), [1]);
  assert.deepEqual(await service.moderate(1, 'delete', original), { overallRating: 0, totalReviews: 0 });
});

test('admins cannot republish an author-withdrawn review', async t => {
  const rows = setup(t);
  rows[1].status = 'REMOVED';
  await assert.rejects(service.moderate(2, 'publish', rows[1].updatedAt.toISOString()), { statusCode: 409 });
  assert.equal(rows[1].status, 'REMOVED');
});

test('rental filters group repeat bookings under the same listing', async t => {
  const filters = { transactionType: 'RENTAL', rentalListingId: 4 };
  stub(t, prisma.review, 'count', async ({ where }) => { assert.deepEqual(where, filters); return 2; });
  stub(t, prisma.review, 'groupBy', async ({ by }) => {
    assert.deepEqual(by, ['rentalListingId']);
    return [{ rentalListingId: 4 }];
  });
  stub(t, prisma.rentalListing, 'findMany', async () => [{ id: 4, title: 'Bike' }]);
  stub(t, prisma.review, 'findMany', async ({ where, select }) => {
    assert.deepEqual(where, filters);
    assert.ok(select.rentalListingId);
    return [10, 11].map(transactionId => ({ ...filters, transactionId }));
  });
  const result = await service.listForAdmin({ type: 'RENTAL', listingId: '4' });
  assert.deepEqual(result.listings, [{ id: 4, title: 'Bike' }]);
  assert.equal(result.reviews.length, 2);
});
