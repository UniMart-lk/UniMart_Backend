import test from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import rentals, { RentalNotFoundError } from '../src/services/rental.service.js';
import search, { validateSearchQuery } from '../src/services/rentalSearch.service.js';

// Prisma delegate methods are provided by a proxy.
function stub(t, delegate, method, replacement) {
  const original = delegate[method];
  delegate[method] = replacement;
  t.after(() => { delegate[method] = original; });
}

test('rental favourites use both user and listing IDs for saves and removals', async t => {
  const key = { userId: 10, rentalListingId: 22 };
  stub(t, prisma.rentalListing, 'findFirst', async ({ where }) => {
    assert.deepEqual(where.status, { in: ['ACTIVE', 'BOOKED'] });
    return where.id === 22 ? { id: 22 } : null;
  });
  stub(t, prisma.rentalFavorite, 'upsert', async ({ where, create }) => {
    assert.deepEqual(where, { userId_rentalListingId: key });
    assert.deepEqual(create, key);
  });
  stub(t, prisma.rentalFavorite, 'findMany', async ({ where }) => {
    assert.deepEqual(where, { userId: 10 });
    return [key];
  });
  stub(t, prisma.rentalFavorite, 'deleteMany', async ({ where }) => {
    assert.deepEqual(where, key);
  });
  await rentals.setFavorite(10, 22, true);
  assert.deepEqual(await rentals.getFavoriteIds(10), [22]);
  await rentals.setFavorite(10, 22, false);
  await assert.rejects(rentals.setFavorite(10, 33, true), RentalNotFoundError);
});

test('only authenticated favourites search filters the candidates by account before pagination', async t => {
  const queries = [];
  stub(t, prisma.rentalListing, 'findMany', async ({ where }) => {
    queries.push(where);
    return [];
  });
  const options = validateSearchQuery({ type: 'VEHICLE', favoriteUserId: '99' });
  await search.searchRentals(options, 10);
  await search.searchRentals(options, 11);
  await search.searchRentals(options);
  assert.deepEqual(queries.map(query => query.favorites), [
    { some: { userId: 10 } }, { some: { userId: 11 } }, undefined,
  ]);
  assert.ok(queries.every(query => query.itemType === 'VEHICLE' && query.status.in.includes('ACTIVE')));
});
