import test from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import rentals, { RentalForbiddenError } from '../src/services/rental.service.js';
import controller from '../src/controllers/rental.controller.js';

test('only the owner can mark a rental booked or available, and suspension cannot be overridden', async t => {
  const original = prisma.rentalListing.updateMany;
  t.after(() => { prisma.rentalListing.updateMany = original; });
  let status = 'ACTIVE';
  prisma.rentalListing.updateMany = async ({ where, data }) => {
    assert.deepEqual(Object.keys(data), ['status']);
    if (where.id !== 22 || where.providerId !== 7 || !where.status.in.includes(status)) return { count: 0 };
    status = data.status;
    return { count: 1 };
  };
  const change = async (providerId, available) => {
    const req = { params: { id: '22' }, user: { providerProfile: { id: providerId } }, body: { available, providerId: 7 } };
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
    await controller.setListingAvailability(req, res);
    return res.code;
  };
  assert.equal(await change(8, false), 403);
  assert.equal(await change(7, 'false'), 400);
  assert.equal(await change(7, false), 200);
  assert.equal(status, 'BOOKED');
  assert.equal(await change(7, true), 200);
  assert.equal(status, 'ACTIVE');
  status = 'DEACTIVATED';
  assert.equal(await change(7, true), 403);
  assert.equal(status, 'DEACTIVATED');
});

test('paused details require ownership and self-reporting is rejected', async t => {
  const original = prisma.rentalListing.findFirst;
  t.after(() => { prisma.rentalListing.findFirst = original; });
  const queries = [];
  prisma.rentalListing.findFirst = async ({ where }) => {
    queries.push(where);
    return null;
  };
  await rentals.getRentalById(22);
  await rentals.getRentalById(22, 7);
  assert.deepEqual(queries[0], { id: 22, status: { in: ['ACTIVE', 'BOOKED'] } });
  assert.deepEqual(queries[1], { id: 22, OR: [{ status: { in: ['ACTIVE', 'BOOKED'] } }, { providerId: 7, status: 'INACTIVE' }] });
  prisma.rentalListing.findFirst = async () => ({ provider: { userId: 91 } });
  await assert.rejects(rentals.reportListing(22, 91, { reason: 'OTHER' }), RentalForbiddenError);
});
