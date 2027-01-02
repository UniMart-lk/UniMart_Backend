// Integration tests for GET /api/rentals/my-listings: the signed-in provider's listings with
// rentalCount (accepted + completed bookings) and bookedNow (an accepted booking covering this moment).
// Runs the real Express app; the Prisma calls this route makes are replaced by in-memory stand-ins,
// so no database is touched.
// Run: node --test test/rentalMyListings.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';

const PROVIDER_USER = 41;
const RENTER_USER = 42;
const PROVIDER_ID = 9;
const HOUR = 60 * 60 * 1000;

const users = new Map(
  [PROVIDER_USER, RENTER_USER].map((id) => [
    id,
    { id, email: `u${id}@example.test`, role: id === RENTER_USER ? 'USER' : 'PROVIDER', status: 'ACTIVE', passwordHash: 'x', userProfile: { fullName: `User ${id}` } },
  ])
);

let listings;
let bookings;
let lastFindMany;
let groupByCalls;
let server;
let baseUrl;
let originals;

const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'unimart_default_jwt_secret');

const listing = (id, extra = {}) => ({
  id,
  providerId: PROVIDER_ID,
  title: `Listing ${id}`,
  description: null,
  condition: 'GOOD',
  rentalPrice: '2500.00',
  rentalPeriod: 'DAY',
  itemType: 'VEHICLE',
  status: 'ACTIVE',
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
  images: [],
  category: { id: 1, name: 'Vehicles', slug: 'vehicles' },
  provider: { id: PROVIDER_ID, displayName: 'P', providerType: 'STUDENT_PROVIDER', verificationStatus: 'VERIFIED', overallRating: '4.5', totalReviews: 2, createdAt: new Date() },
  vehicleDetail: null,
  equipmentDetail: null,
  assets: [{ id: id * 10, assetIdentifier: 'U1', status: 'AVAILABLE', notes: null, createdAt: new Date() }],
  ...extra,
});

const booking = (rentalListingId, status, startOffsetHours, endOffsetHours) => ({
  rentalListingId,
  status,
  startDate: new Date(Date.now() + startOffsetHours * HOUR),
  endDate: new Date(Date.now() + endOffsetHours * HOUR),
});

async function get(userId) {
  const response = await fetch(`${baseUrl}/api/rentals/my-listings`, {
    headers: userId ? { Authorization: `Bearer ${tokenFor(userId)}` } : {},
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  originals = {
    userFindUnique: prisma.user.findUnique,
    providerFindUnique: prisma.providerProfile.findUnique,
    listingFindMany: prisma.rentalListing.findMany,
    bookingGroupBy: prisma.rentalBooking.groupBy,
  };
  prisma.user.findUnique = async ({ where }) => users.get(where.id) || null;
  prisma.providerProfile.findUnique = async ({ where }) => (where.userId === PROVIDER_USER ? { id: PROVIDER_ID } : null);
  prisma.rentalListing.findMany = async (args) => {
    lastFindMany = args;
    const statuses = args.select._count.select.bookings.where.status.in;
    return listings
      .filter((l) => l.providerId === args.where.providerId)
      .map((l) => ({
        ...l,
        _count: { bookings: bookings.filter((b) => b.rentalListingId === l.id && statuses.includes(b.status)).length },
      }));
  };
  prisma.rentalBooking.groupBy = async ({ where }) => {
    groupByCalls += 1;
    const rows = bookings.filter(
      (b) =>
        where.rentalListingId.in.includes(b.rentalListingId) &&
        b.status === where.status &&
        b.startDate <= where.startDate.lte &&
        b.endDate > where.endDate.gt
    );
    return [...new Set(rows.map((b) => b.rentalListingId))].map((rentalListingId) => ({ rentalListingId, _count: { _all: 1 } }));
  };
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  prisma.user.findUnique = originals.userFindUnique;
  prisma.providerProfile.findUnique = originals.providerFindUnique;
  prisma.rentalListing.findMany = originals.listingFindMany;
  prisma.rentalBooking.groupBy = originals.bookingGroupBy;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  listings = [];
  bookings = [];
  lastFindMany = null;
  groupByCalls = 0;
});

describe('GET /api/rentals/my-listings', () => {
  test('counts accepted and completed bookings as rentals', async () => {
    listings = [listing(1), listing(2)];
    bookings = [
      booking(1, 'COMPLETED', -200, -150),
      booking(1, 'ACCEPTED', 100, 150),
      booking(1, 'PENDING', 300, 320),
      booking(1, 'REJECTED', 300, 320),
      booking(1, 'CANCELLED', 300, 320),
    ];
    const res = await get(PROVIDER_USER);
    assert.equal(res.status, 200);
    const [first, second] = res.body.data;
    assert.equal(first.rentalCount, 2);
    assert.equal(second.rentalCount, 0);
    assert.equal(first.bookedNow, false, 'the accepted booking is in the future');
    assert.equal('_count' in first, false, 'internal count field is not sent');
    assert.equal(first.rentalPrice, 2500);
  });

  test('bookedNow is true only while an accepted booking covers this moment', async () => {
    listings = [listing(1), listing(2), listing(3)];
    bookings = [
      booking(1, 'ACCEPTED', -2, 20), // ongoing
      booking(2, 'PENDING', -2, 20), // not accepted
      booking(3, 'ACCEPTED', -48, -1), // already over
    ];
    const items = (await get(PROVIDER_USER)).body.data;
    const list = items;
    assert.deepEqual(list.map((l) => l.bookedNow), [true, false, false]);
  });

  test('only this provider\'s listings; a renter account is refused', async () => {
    listings = [listing(1), listing(2, { providerId: 77 })];
    const mine = (await get(PROVIDER_USER)).body.data;
    assert.equal((mine).length, 1);
    assert.equal(lastFindMany.where.providerId, PROVIDER_ID);

    groupByCalls = 0;
    const renter = await get(RENTER_USER);
    assert.equal(renter.status, 403, 'a renter account is refused');
    assert.equal(groupByCalls, 0);
  });

  test('a provider with no listings skips the booking query', async () => {
    const res = await get(PROVIDER_USER);
    assert.deepEqual(res.body.data, []);
    assert.equal(groupByCalls, 0);
  });

  test('sign-in is required', async () => {
    assert.equal((await get(undefined)).status, 401);
  });
});
