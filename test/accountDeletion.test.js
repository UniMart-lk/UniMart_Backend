import './support/offline-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import { deleteAccounts } from '../src/services/accountDeletion.service.js';

function fixture(t) {
  const calls = {};
  const tx = {};
  for (const [model, rows] of Object.entries({
    user: [{ id: 2, providerProfile: { id: 22 } }, { id: 3, providerProfile: null }],
    marketplaceProduct: [{ id: 5 }],
    rentalListing: [{ id: 6 }],
    rentalBooking: [
      { id: 10, rentalListingId: 6, status: 'ACCEPTED' },
      { id: 11, rentalListingId: 7, status: 'ACCEPTED' },
      { id: 12, rentalListingId: 8, status: 'PENDING' },
    ],
    review: [{ id: 44, providerId: 33 }, { id: 45, providerId: 22 }],
    conversation: [{ id: 9, participantOneId: 2, participantTwoId: 4 }], message: [], notification: [], report: [], providerProfile: [],
  })) {
    tx[model] = {};
    for (const method of ['findMany', 'deleteMany', 'update', 'updateMany', 'aggregate']) {
      tx[model][method] = args => {
        calls[model + '.' + method] = args.where;
        if (method === 'aggregate') return { _avg: { rating: null }, _count: { id: 0 } };
        return method === 'findMany' ? rows : { count: rows.length };
      };
    }
  }
  t.mock.method(prisma, '$transaction', fn => fn(tx));
  return { tx, calls };
}

test('scopes cleanup to eligible accounts and clears both sides of bookings before users', async t => {
  const { calls } = fixture(t);
  const cleanup = t.mock.fn(async () => true);
  assert.equal((await deleteAccounts([1, 2, 3, 4], 1, cleanup)).count, 2);
  assert.deepEqual(cleanup.mock.calls[0].arguments[0].userIds, [2, 3]);
  assert.equal(calls['user.findMany'].id.not, 1);
  assert.equal(calls['user.findMany'].role.not, 'ADMIN');
  assert.deepEqual(calls['rentalBooking.findMany'].OR, [{ userId: { in: [2, 3] } }, { rentalListingId: { in: [6] } }]);
  assert.deepEqual(calls['rentalBooking.deleteMany'].id.in, [10, 11, 12]);
  assert.deepEqual(calls['rentalListing.updateMany'], {
    id: { in: [7] }, status: 'BOOKED', bookings: { none: { status: 'ACCEPTED' } },
  });
  assert.deepEqual(calls['user.deleteMany'].id.in, [2, 3]);
  assert.deepEqual(calls['review.aggregate'], { providerId: 33, status: 'PUBLISHED' });
  assert.ok(Object.keys(calls).indexOf('rentalBooking.deleteMany') < Object.keys(calls).indexOf('user.deleteMany'));
  assert.deepEqual(calls['notification.deleteMany'].OR.find(x => x.referenceType === 'MARKETPLACE').referenceId.in, [5]);
});

test('no eligible users means no related deletions', async t => {
  const { tx, calls } = fixture(t);
  tx.user.findMany = () => [];
  assert.equal((await deleteAccounts([1], 1)).count, 0);
  assert.deepEqual(calls, {});
});

test('booking failure aborts the transaction before account deletion', async t => {
  const { tx, calls } = fixture(t);
  tx.rentalBooking.deleteMany = () => { throw Error('busy'); };
  await assert.rejects(deleteAccounts([2, 3], 1), /busy/);
  assert.equal(calls['user.deleteMany'], undefined);
});
