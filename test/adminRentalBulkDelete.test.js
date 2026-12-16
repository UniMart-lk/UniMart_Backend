import './support/offline-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import { bulkDeleteAdminRentalListings } from '../src/controllers/adminRentalListings.controller.js';

test('bulk removal batches notices and refreshes each owner once after commit', async t => {
  const original = prisma.$transaction;
  t.after(() => { prisma.$transaction = original; });
  const events = [];
  const rows = [1, 2, 3].map(id => ({ id, title: 'Item ' + id, provider: { userId: id === 3 ? 8 : 7 } }));
  prisma.$transaction = async (run, options) => {
    assert.ok(options.timeout > 5000);
    const result = await run({
      rentalListing: { findMany: async () => rows, deleteMany: async () => ({ count: 3 }) },
      rentalBooking: { deleteMany: async () => ({ count: 0 }) },
      notification: { createMany: async ({ data }) => {
        assert.deepEqual(data.map(n => n.recipientId), [7, 7, 8]);
        assert.match(data[0].content, /Item 1.*\nReason: duplicate/);
        events.push('batch');
      } },
    });
    events.push('commit');
    return result;
  };
  const io = { to: room => ({ emit: name => events.push([room, name]) }) };
  const req = { body: { ids: [1, 2, 3], note: 'duplicate' }, app: { get: () => io } };
  const res = { status: code => ({ json: body => ({ code, body }) }) };
  const response = await bulkDeleteAdminRentalListings(req, res);
  assert.equal(response.code, 200);
  assert.equal(response.body.data.deletedCount, 3);
  assert.deepEqual(events, ['batch', 'commit', ['user:7', 'notifications:changed'], ['user:8', 'notifications:changed']]);
});
