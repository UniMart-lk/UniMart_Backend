// Integration tests for UNI-306 Task 4: blackout periods in booking availability.
//   POST /api/bookings                      (createBookingWithConcurrencyLock)
//   GET  /api/bookings/check-availability   (checkAvailability)
// Runs the real Express app; the Prisma calls these routes make are replaced by in-memory stand-ins that evaluate the
// where / include shapes used (and throw on any other shape). Writes inside $transaction are kept only when the
// transaction succeeds. No database is touched.
// rentalBooking.create checks every field the booking module's include selects against the generated Prisma schema
// (Prisma.dmmf), then returns only the selected fields, so the response mapping is tested on schema-shaped rows.
// Run: node --test test/booking.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { findBlackedOutAssetIds } from '../src/services/rentalBlackout.service.js';

const D = (text) => new Date(text);

// Requested window used by most tests: 10 June 2030 09:00 to 12 June 2030 09:00 (UTC).
const REQ = { start: '2030-06-10T09:00:00.000Z', end: '2030-06-12T09:00:00.000Z' };

// ---------- users ----------
const users = {
  1: { id: 1, email: 'owner@campus.ac.lk', passwordHash: 'x', role: 'PROVIDER', status: 'ACTIVE', userProfile: { isCompleted: true }, providerProfile: { id: 7, userId: 1 } },
  2: { id: 2, email: 'renter@campus.ac.lk', passwordHash: 'x', role: 'USER', status: 'ACTIVE', userProfile: { isCompleted: true }, providerProfile: null },
};
const tokenFor = (userId) => jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret', { expiresIn: '1h' });

// ---------- schema check and select evaluation ----------
const schemaModels = Object.fromEntries(Prisma.dmmf.datamodel.models.map((m) => [m.name, m]));
/** Field paths in an include/select that do not exist in the Prisma schema. */
function unknownSchemaFields(modelName, spec, path = modelName) {
  const model = schemaModels[modelName];
  const missing = [];
  for (const [key, value] of Object.entries(spec)) {
    const field = model.fields.find((f) => f.name === key);
    if (!field) {
      missing.push(`${path}.${key}`);
      continue;
    }
    if (field.kind === 'object' && value && typeof value === 'object' && value.select) {
      missing.push(...unknownSchemaFields(field.type, value.select, `${path}.${key}`));
    }
  }
  return missing;
}
/** Returns only the selected fields of a plain object (nested selects, arrays). */
function pickSelected(row, select) {
  if (row == null) return null;
  if (Array.isArray(row)) return row.map((item) => pickSelected(item, select));
  const out = {};
  for (const [key, value] of Object.entries(select)) {
    if (value === true) out[key] = row[key] ?? null;
    else if (value && value.select) out[key] = pickSelected(row[key], value.select);
  }
  return out;
}

// ---------- in-memory tables ----------
let listings;
let assets;
let bookings;
let blackouts;
let calls;
let failCreateWith;
let nextBookingId;
let createIncludes;

function reset() {
  const provider = {
    id: 7,
    userId: 1,
    displayName: 'Campus Wheels',
    overallRating: '4.50', // Prisma Decimal arrives as a decimal value; formatBooking converts it with Number()
    user: { contactNumber: '0771234567', email: 'owner@campus.ac.lk', userProfile: { fullName: 'Owner Name', profilePictureUrl: null } },
  };
  const base = { status: 'ACTIVE', title: 'Listing', rentalPrice: '1000.00', rentalPeriod: 'DAILY', itemType: 'VEHICLE', condition: 'GOOD', images: [], vehicleDetail: null, equipmentDetail: null, provider };
  const bikeDetail = { vehicleType: 'MOTORCYCLE', makeModel: 'Honda Dio', pickupLocationName: 'Main Gate', latitude: '6.9271000', longitude: '79.8612000' };
  listings = {
    40: { id: 40, ...base, title: 'Scooters', vehicleDetail: bikeDetail, images: [{ imageUrl: 'https://img/1.jpg', isPrimary: true }] }, // three bikes
    41: { id: 41, ...base, title: 'Car', vehicleDetail: { ...bikeDetail, vehicleType: 'CAR', makeModel: 'Toyota Aqua' } }, // one car (another listing)
    42: { id: 42, ...base, title: 'Projector', itemType: 'EQUIPMENT', equipmentDetail: { equipmentType: 'PROJECTOR', pickupLocationName: 'Library' } }, // no asset records: single-unit listing
    43: { id: 43, ...base }, // assets exist but none AVAILABLE
    44: { id: 44, ...base, status: 'INACTIVE' },
  };
  assets = [
    { id: 403, rentalListingId: 40, assetIdentifier: 'Bike 03', status: 'AVAILABLE' },
    { id: 401, rentalListingId: 40, assetIdentifier: 'Bike 01', status: 'AVAILABLE' },
    { id: 402, rentalListingId: 40, assetIdentifier: 'Bike 02', status: 'AVAILABLE' },
    { id: 411, rentalListingId: 41, assetIdentifier: 'Car 01', status: 'AVAILABLE' },
    { id: 431, rentalListingId: 43, assetIdentifier: 'Tent 01', status: 'MAINTENANCE' },
    { id: 432, rentalListingId: 43, assetIdentifier: 'Tent 02', status: 'RETIRED' },
  ];
  bookings = [];
  blackouts = [];
  calls = [];
  failCreateWith = null;
  nextBookingId = 1;
  createIncludes = [];
}
const addBlackout = (rentalAssetId, start, end) => {
  blackouts.push({ id: 900 + blackouts.length, rentalAssetId, startDate: D(start), endDate: D(end), reason: 'Service' });
};
const addBooking = (rentalListingId, rentalAssetId, status, start, end) => {
  bookings.push({ id: nextBookingId++, bookingNumber: `UB-OLD-${nextBookingId}`, rentalListingId, rentalAssetId, status, startDate: D(start), endDate: D(end) });
};
const setAssetStatus = (id, status) => {
  assets.find((a) => a.id === id).status = status;
};

// ---------- strict stand-ins ----------
const unknown = (obj, allowed, what) => {
  for (const key of Object.keys(obj ?? {})) if (!allowed.includes(key)) throw new Error(`fake prisma: unsupported ${what} "${key}"`);
};

function findListing(client, args) {
  calls.push([`${client}:rentalListing.findUnique`, args]);
  unknown(args, ['where', 'include'], 'listing argument');
  unknown(args.where, ['id'], 'listing filter');
  unknown(args.include, ['assets', '_count', 'provider', 'vehicleDetail', 'equipmentDetail'], 'listing include');
  const row = listings[args.where.id];
  if (!row) return null;
  const { provider, vehicleDetail, equipmentDetail, ...listing } = row;
  const out = { ...listing };
  const inc = args.include ?? {};
  if (inc.assets) {
    unknown(inc.assets, ['where', 'orderBy'], 'assets include');
    assert.deepEqual(inc.assets.where, { status: 'AVAILABLE' });
    let list = assets.filter((a) => a.rentalListingId === row.id && a.status === 'AVAILABLE');
    if (inc.assets.orderBy) {
      assert.deepEqual(inc.assets.orderBy, [{ id: 'asc' }]);
      list = [...list].sort((a, b) => a.id - b.id);
    }
    out.assets = list.map((a) => ({ ...a }));
  }
  if (inc._count) {
    assert.deepEqual(inc._count, { select: { assets: true } });
    out._count = { assets: assets.filter((a) => a.rentalListingId === row.id).length };
  }
  if (inc.provider) {
    assert.equal(inc.provider, true);
    out.provider = { ...provider };
  }
  for (const detailName of ['vehicleDetail', 'equipmentDetail']) {
    if (!inc[detailName]) continue;
    unknown(inc[detailName], ['select'], `${detailName} include`);
    unknown(inc[detailName].select, ['specifications'], `${detailName} select`);
    out[detailName] = pickSelected(
      detailName === 'vehicleDetail' ? vehicleDetail : equipmentDetail,
      inc[detailName].select
    );
  }
  return out;
}

function findOverlappingBookings(client, args, table) {
  calls.push([`${client}:rentalBooking.findMany`, args]);
  unknown(args, ['where', 'select'], 'booking argument');
  unknown(args.where, ['rentalListingId', 'status', 'AND'], 'booking filter');
  assert.deepEqual(args.where.status, { in: ['ACCEPTED', 'PENDING'] });
  const [{ startDate }, { endDate }] = args.where.AND;
  return table
    .filter((b) => b.rentalListingId === args.where.rentalListingId)
    .filter((b) => args.where.status.in.includes(b.status))
    .filter((b) => b.startDate < startDate.lt && b.endDate > endDate.gt)
    .map((b) => ({ ...b }));
}

function findBlackouts(client, args) {
  calls.push([`${client}:rentalAssetBlackout.findMany`, args]);
  unknown(args, ['where', 'select'], 'blackout argument');
  unknown(args.where, ['rentalAssetId', 'startDate', 'endDate'], 'blackout filter');
  assert.deepEqual(args.select, { rentalAssetId: true });
  unknown(args.where.rentalAssetId, ['in'], 'blackout asset filter');
  unknown(args.where.startDate, ['lt'], 'blackout start filter');
  unknown(args.where.endDate, ['gt'], 'blackout end filter');
  return blackouts
    .filter((r) => args.where.rentalAssetId.in.includes(r.rentalAssetId))
    .filter((r) => r.startDate < args.where.startDate.lt && r.endDate > args.where.endDate.gt)
    .map((r) => ({ rentalAssetId: r.rentalAssetId }));
}

async function fakeTransaction(fn) {
  calls.push(['$transaction']);
  let staged = [...bookings];
  const tx = {
    $queryRaw: async (parts, id) => {
      assert.match(parts.join('?'), /FROM rental_listings WHERE id = \? FOR UPDATE/);
      assert.ok(Number.isInteger(id));
      return [];
    },
    notification: { create: async ({ data }) => { assert.equal(data.type, 'BOOKING_REQUEST'); } },
    rentalListing: { findUnique: async (args) => findListing('tx', args) },
    rentalBooking: {
      findMany: async (args) => findOverlappingBookings('tx', args, staged),
      create: async ({ data, include }) => {
        calls.push(['tx:rentalBooking.create', data]);
        assert.ok(include, 'create returns the booking include');
        if (failCreateWith) throw failCreateWith;
        unknown(data, ['bookingNumber', 'userId', 'rentalListingId', 'rentalAssetId', 'startDate', 'endDate', 'totalPrice', 'status', 'requestNote'], 'booking data');
        const row = { id: nextBookingId++, ...data, createdAt: new Date(), updatedAt: new Date() };
        staged = [...staged, row];
        createIncludes.push(include);
        const missing = unknownSchemaFields('RentalBooking', include);
        if (missing.length) throw new Error(`fake prisma: unknown schema fields ${missing.join(', ')}`);
        const asset = assets.find((a) => a.id === row.rentalAssetId);
        const renter = users[row.userId];
        return {
          ...row,
          rentalListing: pickSelected(listings[row.rentalListingId], include.rentalListing.select),
          rentalAsset: asset ? pickSelected({ ...asset, notes: null }, include.rentalAsset.select) : null,
          user: renter ? pickSelected({ ...renter, contactNumber: null, userProfile: null }, include.user.select) : null,
        };
      },
    },
    rentalAssetBlackout: { findMany: async (args) => findBlackouts('tx', args) },
  };
  const result = await fn(tx);
  bookings = staged; // commit only when the callback succeeded
  return result;
}

// ---------- server ----------
let server;
let baseUrl;
const originals = {};
const originalConsoleError = console.error;
before(async () => {
  originals.listingFindUnique = prisma.rentalListing.findUnique;
  originals.bookingFindMany = prisma.rentalBooking.findMany;
  originals.blackoutFindMany = prisma.rentalAssetBlackout.findMany;
  originals.userFindUnique = prisma.user.findUnique;
  originals.transaction = prisma.$transaction;
  prisma.rentalListing.findUnique = async (args) => findListing('root', args);
  prisma.rentalBooking.findMany = async (args) => findOverlappingBookings('root', args, bookings);
  prisma.rentalAssetBlackout.findMany = async (args) => findBlackouts('root', args);
  prisma.user.findUnique = async (args) => users[args.where.id] ?? null;
  prisma.$transaction = fakeTransaction;
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  prisma.rentalListing.findUnique = originals.listingFindUnique;
  prisma.rentalBooking.findMany = originals.bookingFindMany;
  prisma.rentalAssetBlackout.findMany = originals.blackoutFindMany;
  prisma.user.findUnique = originals.userFindUnique;
  prisma.$transaction = originals.transaction;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});
beforeEach(() => {
  reset();
  console.error = originalConsoleError;
});

const book = async (rentalListingId, window = REQ, token = tokenFor(2)) => {
  const response = await fetch(`${baseUrl}/api/bookings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ rentalListingId, startDate: window.start, endDate: window.end, requestNote: window.note, calendarDays: window.calendarDays }),
  });
  return { response, body: await response.json() };
};
const check = async (rentalListingId, window = REQ) => {
  const qs = new URLSearchParams({ rentalListingId: String(rentalListingId), startDate: window.start, endDate: window.end });
  const response = await fetch(`${baseUrl}/api/bookings/check-availability?${qs}`);
  return { response, body: await response.json() };
};
const createdBookings = () => bookings.filter((b) => !String(b.bookingNumber).startsWith('UB-OLD-'));
const blackOutAll = (ids, start, end) => ids.forEach((id) => addBlackout(id, start, end));

// ================= helper =================
describe('findBlackedOutAssetIds', () => {
  test('returns an empty Set without querying when there are no asset ids', async () => {
    const client = { rentalAssetBlackout: { findMany: async () => { throw new Error('should not query'); } } };
    const result = await findBlackedOutAssetIds(client, [], D(REQ.start), D(REQ.end));
    assert.ok(result instanceof Set);
    assert.equal(result.size, 0);
  });

  test('uses the given client with a half-open overlap filter and returns a Set of ids', async () => {
    let seen;
    const client = { rentalAssetBlackout: { findMany: async (args) => { seen = args; return [{ rentalAssetId: 2 }, { rentalAssetId: 2 }, { rentalAssetId: 5 }]; } } };
    const start = D(REQ.start);
    const end = D(REQ.end);
    const result = await findBlackedOutAssetIds(client, [1, 2, 5], start, end);
    assert.deepEqual(seen, {
      where: { rentalAssetId: { in: [1, 2, 5] }, startDate: { lt: end }, endDate: { gt: start } },
      select: { rentalAssetId: true },
    });
    assert.deepEqual([...result].sort(), [2, 5]);
  });
});

// ================= POST /api/bookings =================
describe('POST /api/bookings with blackout periods', () => {
  test('books the lowest-id free asset when no blackout overlaps', async () => {
    const { response, body } = await book(40);
    assert.equal(response.status, 201);
    assert.equal(body.status, 'success');
    assert.equal(body.data.booking.rentalAssetId, 401);
    assert.equal(body.data.booking.status, 'PENDING');
    assert.equal(createdBookings().length, 1);
  });

  test('the blackout query runs on the transaction client, not the root client', async () => {
    await book(40);
    assert.ok(calls.some(([name]) => name === 'tx:rentalAssetBlackout.findMany'));
    assert.ok(!calls.some(([name]) => name === 'root:rentalAssetBlackout.findMany'));
    const blackoutCall = calls.find(([name]) => name === 'tx:rentalAssetBlackout.findMany')[1];
    assert.deepEqual(blackoutCall.where.rentalAssetId.in, [401, 402, 403]);
  });

  test('assigns by ascending asset id even when assets are stored out of order', async () => {
    addBlackout(401, '2030-06-01T00:00:00.000Z', '2030-06-30T00:00:00.000Z');
    const { body } = await book(40);
    assert.equal(body.data.booking.rentalAssetId, 402); // not 403, which is stored first
  });

  for (const [label, start, end] of [
    ['requested dates fully inside the blackout', '2030-06-09T00:00:00.000Z', '2030-06-13T00:00:00.000Z'],
    ['blackout overlaps the start of the request', '2030-06-08T00:00:00.000Z', '2030-06-10T12:00:00.000Z'],
    ['blackout overlaps the end of the request', '2030-06-12T08:00:00.000Z', '2030-06-15T00:00:00.000Z'],
    ['blackout inside (covered by) the request', '2030-06-10T12:00:00.000Z', '2030-06-11T12:00:00.000Z'],
    ['blackout exactly equal to the request', REQ.start, REQ.end],
  ]) {
    test(`409 and no booking when the only asset is blacked out: ${label}`, async () => {
      addBlackout(411, start, end);
      const { response, body } = await book(41);
      assert.equal(response.status, 409);
      assert.equal(body.code, 'CONCURRENCY_CONFLICT');
      assert.equal(body.message, 'This rental is unavailable for the selected dates. All units are booked or blocked by the provider.');
      assert.equal(body.details.blackedOutCount, 1);
      assert.equal(body.details.overlappingCount, 0);
      assert.equal(createdBookings().length, 0);
      assert.equal(blackouts.length, 1); // blackout untouched
    });
  }

  test('a booking ending exactly when a blackout starts is allowed', async () => {
    addBlackout(411, REQ.end, '2030-06-20T00:00:00.000Z');
    const { response, body } = await book(41);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, 411);
  });

  test('a booking starting exactly when a blackout ends is allowed', async () => {
    addBlackout(411, '2030-06-01T00:00:00.000Z', REQ.start);
    const { response, body } = await book(41);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, 411);
  });

  test('a blackout 1 ms into the window blocks the asset', async () => {
    addBlackout(411, '2030-06-12T08:59:59.999Z', '2030-06-20T00:00:00.000Z');
    const { response } = await book(41);
    assert.equal(response.status, 409);
  });

  test('a blackout on another asset does not block the selected listing: the next free asset is used', async () => {
    addBlackout(401, '2030-06-01T00:00:00.000Z', '2030-06-30T00:00:00.000Z');
    const { response, body } = await book(40);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, 402);
  });

  test("another listing's blackout does not block this listing", async () => {
    addBlackout(401, '2030-06-01T00:00:00.000Z', '2030-06-30T00:00:00.000Z'); // listing 40
    const { response, body } = await book(41);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, 411);
    const blackoutCall = calls.find(([name]) => name === 'tx:rentalAssetBlackout.findMany')[1];
    assert.deepEqual(blackoutCall.where.rentalAssetId.in, [411]);
  });

  test('booked and blacked-out assets are combined: the remaining free asset is assigned', async () => {
    addBooking(40, 401, 'ACCEPTED', REQ.start, REQ.end);
    addBlackout(402, REQ.start, REQ.end);
    const { response, body } = await book(40);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, 403);
  });

  test('409 only when no asset remains: one booked, two blacked out', async () => {
    addBooking(40, 401, 'PENDING', REQ.start, REQ.end);
    blackOutAll([402, 403], REQ.start, REQ.end);
    const { response, body } = await book(40);
    assert.equal(response.status, 409);
    assert.equal(body.message, 'This rental is unavailable for the selected dates. All units are booked or blocked by the provider.');
    assert.deepEqual({ overlappingCount: body.details.overlappingCount, blackedOutCount: body.details.blackedOutCount }, { overlappingCount: 1, blackedOutCount: 2 });
    assert.equal(createdBookings().length, 0);
  });

  test('all assets booked with no blackout keeps the original 409 message', async () => {
    for (const id of [401, 402, 403]) addBooking(40, id, 'ACCEPTED', REQ.start, REQ.end);
    const { response, body } = await book(40);
    assert.equal(response.status, 409);
    assert.equal(body.message, 'Concurrency Conflict: All units for this rental are already booked for the selected time window.');
    assert.equal(body.details.blackedOutCount, 0);
  });

  test('cancelled and rejected bookings still do not block (existing rule kept)', async () => {
    addBooking(41, 411, 'CANCELLED', REQ.start, REQ.end);
    addBooking(41, 411, 'REJECTED', REQ.start, REQ.end);
    const { response } = await book(41);
    assert.equal(response.status, 201);
  });

  test('two bookings in a row fill the free assets, then 409', async () => {
    addBlackout(401, REQ.start, REQ.end);
    assert.equal((await book(40)).body.data.booking.rentalAssetId, 402);
    assert.equal((await book(40)).body.data.booking.rentalAssetId, 403);
    const third = await book(40);
    assert.equal(third.response.status, 409);
    assert.equal(createdBookings().length, 2);
  });

  test('a failed booking insert creates no record and leaves blackouts unchanged', async () => {
    failCreateWith = new Error('insert failed');
    console.error = () => {};
    addBlackout(401, REQ.start, REQ.end);
    const before = JSON.stringify(blackouts);
    const { response, body } = await book(40);
    assert.equal(response.status, 500);
    assert.equal(body.message, 'Failed to create booking.');
    assert.equal(createdBookings().length, 0);
    assert.equal(JSON.stringify(blackouts), before);
  });

  test('listing whose assets all have a non-AVAILABLE status: 409, never booked as a single unit', async () => {
    const { response, body } = await book(43);
    assert.equal(response.status, 409);
    assert.equal(body.message, 'No units of this rental are currently available for booking.');
    assert.equal(createdBookings().length, 0);
    assert.ok(!calls.some(([name]) => name === 'tx:rentalAssetBlackout.findMany'), 'no blackout query for zero assets');
  });

  test('listing whose only AVAILABLE asset went to maintenance: 409', async () => {
    setAssetStatus(411, 'MAINTENANCE');
    const { response } = await book(41);
    assert.equal(response.status, 409);
    assert.equal(createdBookings().length, 0);
  });

  test('a listing with no asset records is still booked as a single unit (unchanged)', async () => {
    const { response, body } = await book(42);
    assert.equal(response.status, 201);
    assert.equal(body.data.booking.rentalAssetId, null);
  });

  test('single-unit listing still conflicts with an overlapping booking (unchanged)', async () => {
    addBooking(42, null, 'PENDING', REQ.start, REQ.end);
    const { response, body } = await book(42);
    assert.equal(response.status, 409);
    assert.match(body.message, /already booked/);
  });

  test('existing validations are unchanged: inactive listing 404, own listing 400, past start 400, bad dates 400', async () => {
    assert.equal((await book(44)).response.status, 404);
    assert.equal((await book(40, REQ, tokenFor(1))).response.status, 400);
    assert.equal((await book(40, { start: '2020-01-01T00:00:00.000Z', end: '2020-01-02T00:00:00.000Z' })).response.status, 400);
    assert.equal((await book(40, { start: REQ.end, end: REQ.start })).response.status, 400);
    assert.equal((await book(40, { start: 'nope', end: REQ.end })).response.status, 400);
    assert.equal(createdBookings().length, 0);
  });

  test('unauthenticated requests are rejected before any booking query', async () => {
    const response = await fetch(`${baseUrl}/api/bookings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rentalListingId: 40, startDate: REQ.start, endDate: REQ.end }),
    });
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });
});

// ================= GET /api/bookings/check-availability =================
describe('GET /api/bookings/check-availability with blackout periods', () => {
  test('counts all free assets when nothing overlaps', async () => {
    const { response, body } = await check(40);
    assert.equal(response.status, 200);
    assert.equal(body.data.available, true);
    assert.equal(body.data.totalAssets, 3);
    assert.equal(body.data.availableCount, 3);
    assert.equal(body.data.conflictingBookingCount, 0);
    assert.equal(body.data.blackedOutCount, 0);
    assert.equal(body.data.priceCalculation.totalPrice, 2000);
  });

  test('excludes blacked-out assets from availableCount', async () => {
    addBlackout(402, REQ.start, REQ.end);
    const { body } = await check(40);
    assert.equal(body.data.availableCount, 2);
    assert.equal(body.data.blackedOutCount, 1);
    assert.equal(body.data.available, true);
  });

  test('matches creation: booked plus blacked out leaves one free', async () => {
    addBooking(40, 401, 'ACCEPTED', REQ.start, REQ.end);
    addBlackout(403, REQ.start, REQ.end);
    const { body } = await check(40);
    assert.equal(body.data.availableCount, 1);
    const created = await book(40);
    assert.equal(created.body.data.booking.rentalAssetId, 402);
  });

  test('not available when every asset is booked or blacked out', async () => {
    addBooking(40, 401, 'ACCEPTED', REQ.start, REQ.end);
    blackOutAll([402, 403], '2030-06-11T00:00:00.000Z', '2030-06-11T06:00:00.000Z');
    const { body } = await check(40);
    assert.equal(body.data.available, false);
    assert.equal(body.data.availableCount, 0);
    assert.equal(body.data.blackedOutCount, 2);
  });

  test('touching blackouts do not reduce the count', async () => {
    addBlackout(401, '2030-06-01T00:00:00.000Z', REQ.start);
    addBlackout(402, REQ.end, '2030-06-30T00:00:00.000Z');
    const { body } = await check(40);
    assert.equal(body.data.availableCount, 3);
    assert.equal(body.data.blackedOutCount, 0);
  });

  test("another listing's blackout is ignored", async () => {
    addBlackout(411, REQ.start, REQ.end);
    const { body } = await check(40);
    assert.equal(body.data.availableCount, 3);
  });

  test('listing with assets but none AVAILABLE is reported unavailable, not as a free single unit', async () => {
    const { body } = await check(43);
    assert.equal(body.data.available, false);
    assert.equal(body.data.totalAssets, 0);
    assert.equal(body.data.availableCount, 0);
  });

  test('listing with no asset records still reports one unit (unchanged)', async () => {
    const { body } = await check(42);
    assert.deepEqual(
      { available: body.data.available, totalAssets: body.data.totalAssets, availableCount: body.data.availableCount, blackedOutCount: body.data.blackedOutCount },
      { available: true, totalAssets: 1, availableCount: 1, blackedOutCount: 0 },
    );
  });

  test('existing validations are unchanged: missing id 400, inactive 404, start after end 400', async () => {
    const missing = await fetch(`${baseUrl}/api/bookings/check-availability?startDate=${REQ.start}&endDate=${REQ.end}`);
    assert.equal(missing.status, 400);
    assert.equal((await check(44)).response.status, 404);
    assert.equal((await check(40, { start: REQ.end, end: REQ.start })).response.status, 400);
  });
});

// ================= response mapping (schema fields) =================
describe('booking response mapping uses real schema fields', () => {
  test('the booking include selects only fields that exist in the Prisma schema', async () => {
    const { response } = await book(40);
    assert.equal(response.status, 201);
    assert.equal(createIncludes.length, 1);
    assert.deepEqual(unknownSchemaFields('RentalBooking', createIncludes[0]), []);
    const listingSelect = createIncludes[0].rentalListing.select;
    assert.deepEqual(Object.keys(listingSelect.equipmentDetail.select).sort(), ['equipmentType', 'pickupLocationName']);
    assert.equal(listingSelect.provider.select.overallRating, true);
    assert.equal('rating' in listingSelect.provider.select, false);
  });

  test('the schema check itself rejects the three old field names', () => {
    assert.deepEqual(unknownSchemaFields('RentalBooking', {
      rentalListing: { select: { equipmentDetail: { select: { latitude: true, longitude: true } }, provider: { select: { rating: true } } } },
    }), [
      'RentalBooking.rentalListing.equipmentDetail.latitude',
      'RentalBooking.rentalListing.equipmentDetail.longitude',
      'RentalBooking.rentalListing.provider.rating',
    ]);
  });

  test('provider.rating in the response comes from overallRating', async () => {
    const { body } = await book(40);
    const provider = body.data.booking.rentalListing.provider;
    assert.equal(provider.rating, 4.5);
    assert.equal('overallRating' in provider, false);
    assert.deepEqual(provider, {
      id: 7,
      userId: 1,
      displayName: 'Campus Wheels',
      rating: 4.5,
      contactNumber: '0771234567',
      email: 'owner@campus.ac.lk',
      fullName: 'Owner Name',
      avatar: null,
    });
  });

  test('an unrated provider (0.00) gives rating 0', async () => {
    listings[40].provider = { ...listings[40].provider, overallRating: '0.00' };
    const { body } = await book(40);
    assert.equal(body.data.booking.rentalListing.provider.rating, 0);
  });

  test('vehicle listings keep numeric coordinates', async () => {
    const { body } = await book(40);
    const listing = body.data.booking.rentalListing;
    assert.deepEqual(listing.vehicleDetail, { vehicleType: 'MOTORCYCLE', makeModel: 'Honda Dio', pickupLocationName: 'Main Gate', latitude: 6.9271, longitude: 79.8612 });
    assert.equal(listing.equipmentDetail, null);
    assert.equal(listing.pickupLocationName, 'Main Gate');
    assert.equal(listing.primaryImageUrl, 'https://img/1.jpg');
  });

  test('equipment listings keep latitude and longitude keys, as null', async () => {
    const { body } = await book(42);
    const listing = body.data.booking.rentalListing;
    assert.deepEqual(listing.equipmentDetail, { equipmentType: 'PROJECTOR', pickupLocationName: 'Library', latitude: null, longitude: null });
    assert.equal(listing.vehicleDetail, null);
    assert.equal(listing.pickupLocationName, 'Library');
  });

  test('the rest of the booking response keeps its shape', async () => {
    const { body } = await book(40);
    const booking = body.data.booking;
    assert.equal(typeof booking.totalPrice, 'number');
    assert.equal(booking.totalPrice, 2000);
    assert.deepEqual(booking.rentalAsset, { id: 401, assetIdentifier: 'Bike 01', notes: null });
    assert.equal(booking.renter.id, 2);
    assert.equal('user' in booking, false);
    assert.deepEqual(Object.keys(booking.rentalListing).sort(), [
      'condition', 'equipmentDetail', 'id', 'images', 'itemType', 'pickupLocationName', 'primaryImageUrl', 'provider',
      'rentalPeriod', 'rentalPrice', 'status', 'title', 'vehicleDetail',
    ]);
  });
});

test('incomplete profiles cannot submit requests', async () => {
  users[2].userProfile.isCompleted = false;
  try {
    assert.equal((await book(40)).response.status, 403);
    assert.equal(bookings.length, 0);
  } finally { users[2].userProfile.isCompleted = true; }
});

test('calendar bookings include the last day and a bounded renter note', async () => {
  assert.equal((await book(40, { ...REQ, note: 'x'.repeat(201) })).response.status, 400);
  const { body } = await book(40, { ...REQ, calendarDays: true, note: ' Early pickup? ' });
  assert.equal(body.data.booking.totalPrice, 3000);
  assert.equal(body.data.booking.requestNote, 'Early pickup?');
});
