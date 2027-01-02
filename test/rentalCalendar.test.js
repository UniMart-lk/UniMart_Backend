// Integration tests for GET /api/rentals/listings/:id/availability (UNI-306: provider availability calendar).
// Runs the real Express app; prisma.user.findUnique (authentication) and prisma.rentalListing.findUnique are replaced
// by in-memory stand-ins that evaluate the where / select shapes the calendar uses (and throw on any other shape),
// so no database is touched.
// Run: node --test test/rentalCalendar.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { BLOCKING_BOOKING_STATUSES } from '../src/services/rentalSearch.service.js';
import { DAY_STATUS, dayStatus, localMidnightUtc, monthDays } from '../src/services/rentalCalendar.service.js';

const D = (text) => new Date(text);

// ---------- users (authentication) ----------
const providers = { 7: { id: 7, userId: 1 }, 8: { id: 8, userId: 4 } };
const users = {
  1: { id: 1, email: 'provider@campus.ac.lk', passwordHash: 'x', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[7] },
  2: { id: 2, email: 'renter@campus.ac.lk', passwordHash: 'x', role: 'USER', status: 'ACTIVE', userProfile: null, providerProfile: null },
  3: { id: 3, email: 'suspended@campus.ac.lk', passwordHash: 'x', role: 'PROVIDER', status: 'SUSPENDED', userProfile: null, providerProfile: providers[7] },
  4: { id: 4, email: 'other@town.lk', passwordHash: 'x', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[8] },
};
const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret', { expiresIn: '1h', ...options });

// ---------- in-memory listings ----------
let listings = {};
let calls = [];
let failWith = null;
let bookingId = 1;
let blackoutId = 1;

const asset = (id, status = 'AVAILABLE') => ({ id, assetIdentifier: `Bike ${id}`, status, bookings: [], blackouts: [] });
function baseListings() {
  return {
    // Provider 7: three bikes
    40: { id: 40, providerId: 7, assets: [asset(401), asset(402), asset(403)], bookings: [] },
    // Provider 8's listing
    41: { id: 41, providerId: 8, assets: [asset(411)], bookings: [] },
    // Provider 7: no asset records (one rentable unit)
    42: { id: 42, providerId: 7, assets: [], bookings: [] },
    // Provider 7: one bike under maintenance, one in service
    43: { id: 43, providerId: 7, assets: [asset(431, 'MAINTENANCE'), asset(432)], bookings: [] },
  };
}
const book = (target, status, start, end, extra = {}) => {
  const booking = { id: bookingId++, status, startDate: D(start), endDate: D(end), userId: 99, totalPrice: 'secret-price', ...extra };
  target.bookings.push(booking);
  return booking;
};
const blackout = (target, start, end, reason = 'Maintenance') => {
  const row = { id: blackoutId++, startDate: D(start), endDate: D(end), reason };
  target.blackouts.push(row);
  return row;
};
const assetOf = (listingId, assetId) => listings[listingId].assets.find((a) => a.id === assetId);

// ---------- strict where / select evaluator ----------
const unknown = (obj, allowed, what) => {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new Error(`fake prisma: unsupported ${what} "${key}"`);
};
function periodMatches(row, where = {}) {
  unknown(where, ['status', 'startDate', 'endDate', 'rentalAssetId'], 'period filter');
  if (where.status && !where.status.in.includes(row.status)) return false;
  if (where.startDate && !(row.startDate < where.startDate.lt)) return false;
  if (where.endDate && !(row.endDate > where.endDate.gt)) return false;
  if ('rentalAssetId' in where && where.rentalAssetId !== null) throw new Error('fake prisma: only rentalAssetId: null');
  return true;
}
function applySelect(obj, select) {
  const out = {};
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) {
      out[key] = obj[key];
      continue;
    }
    unknown(spec, ['select', 'where', 'orderBy'], 'relation argument');
    let list = obj[key].filter((row) => (key === 'assets' ? true : periodMatches(row, spec.where)));
    if (spec.orderBy) list = [...list].sort((a, b) => a.id - b.id);
    out[key] = list.map((row) => applySelect(row, spec.select));
  }
  return out;
}
async function fakeFindUnique(args) {
  calls.push(args);
  if (failWith) throw failWith;
  unknown(args, ['where', 'select'], 'findUnique argument');
  const row = listings[args.where.id];
  return row ? applySelect(row, args.select) : null;
}

// ---------- server ----------
let server;
let baseUrl;
const originals = {};
const originalConsoleError = console.error;
before(async () => {
  originals.findUnique = prisma.rentalListing.findUnique;
  originals.userFindUnique = prisma.user.findUnique;
  prisma.rentalListing.findUnique = fakeFindUnique;
  prisma.user.findUnique = async (args) => users[args.where.id] ?? null;
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  prisma.rentalListing.findUnique = originals.findUnique;
  prisma.user.findUnique = originals.userFindUnique;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});
beforeEach(() => {
  listings = baseListings();
  calls = [];
  failWith = null;
  bookingId = 1;
  blackoutId = 1;
  console.error = originalConsoleError;
});

const calendar = async (id, query = { month: '12', year: '2026' }, { token = tokenFor(1) } = {}) => {
  const qs = new URLSearchParams(query).toString();
  const response = await fetch(`${baseUrl}/api/rentals/listings/${id}/availability${qs ? `?${qs}` : ''}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  return { response, body: await response.json() };
};
const day = (body, date) => body.data.days.find((d) => d.date === date);
const counts = (d) => ({ status: d.status, available: d.availableAssets, booked: d.bookedAssets, blackout: d.blackoutAssets, statusUnavailable: d.statusUnavailableAssets });
const NO_STATUS_UNAVAILABLE = { RENTED: 0, MAINTENANCE: 0, RETIRED: 0 };

// ================= retrieval =================
describe('GET /api/rentals/listings/:id/availability: retrieval', () => {
  test('returns every day of the month, all available when nothing is booked or blocked', async () => {
    const { response, body } = await calendar(40);
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    const { data } = body;
    assert.equal(data.listingId, 40);
    assert.equal(data.month, 12);
    assert.equal(data.year, 2026);
    assert.equal(data.timeZone, 'UTC');
    assert.equal(data.monthStart, '2026-12-01T00:00:00.000Z');
    assert.equal(data.monthEnd, '2027-01-01T00:00:00.000Z');
    assert.equal(data.unitTracking, 'ASSETS');
    assert.equal(data.totalAssets, 3);
    assert.deepEqual(data.assets, [
      { id: 401, assetIdentifier: 'Bike 401', status: 'AVAILABLE' },
      { id: 402, assetIdentifier: 'Bike 402', status: 'AVAILABLE' },
      { id: 403, assetIdentifier: 'Bike 403', status: 'AVAILABLE' },
    ]);
    assert.equal(data.days.length, 31);
    assert.equal(data.days[0].date, '2026-12-01');
    assert.equal(data.days[30].date, '2026-12-31');
    assert.deepEqual(data.days[0], {
      date: '2026-12-01',
      status: 'AVAILABLE',
      totalAssets: 3,
      availableAssets: 3,
      bookedAssets: 0,
      blackoutAssets: 0,
      statusUnavailableAssets: 0,
      assetStatusCounts: NO_STATUS_UNAVAILABLE,
      bookedAssetIds: [],
      blackoutAssetIds: [],
    });
    assert.ok(data.days.every((d) => d.status === 'AVAILABLE'));
    assert.deepEqual(data.bookings, []);
    assert.deepEqual(data.blackouts, []);
  });

  test('one database query per request (days are computed in memory), asking only for periods in the month', async () => {
    await calendar(40);
    assert.equal(calls.length, 1);
    const select = calls[0].select;
    assert.deepEqual(select.assets.select.bookings.where, {
      status: { in: ['PENDING', 'ACCEPTED'] },
      startDate: { lt: D('2027-01-01T00:00:00.000Z') },
      endDate: { gt: D('2026-12-01T00:00:00.000Z') },
    });
    assert.deepEqual(select.assets.select.blackouts.where, {
      startDate: { lt: D('2027-01-01T00:00:00.000Z') },
      endDate: { gt: D('2026-12-01T00:00:00.000Z') },
    });
    assert.deepEqual(BLOCKING_BOOKING_STATUSES, ['PENDING', 'ACCEPTED'], 'same statuses as booking creation and search');
  });

  test('February in a leap year has 29 days', async () => {
    const { body } = await calendar(40, { month: '2', year: '2028' });
    assert.equal(body.data.days.length, 29);
    assert.equal(body.data.days.at(-1).date, '2028-02-29');
  });

  test('a listing with assets and no bookings: in-service assets are available every day', async () => {
    const { body } = await calendar(43);
    assert.ok(
      body.data.days.every(
        (d) =>
          d.status === 'PARTIALLY_AVAILABLE' &&
          d.availableAssets === 1 &&
          d.statusUnavailableAssets === 1 &&
          JSON.stringify(d.assetStatusCounts) === JSON.stringify({ RENTED: 0, MAINTENANCE: 1, RETIRED: 0 })
      )
    );
    assert.equal(body.data.days[0].outOfServiceAssets, undefined, 'old field name is gone');
  });

  test('a listing without asset records is one unit; its own bookings make the day booked', async () => {
    let { body } = await calendar(42);
    assert.equal(body.data.unitTracking, 'LISTING');
    assert.equal(body.data.totalAssets, 1);
    assert.deepEqual(body.data.assets, []);
    assert.deepEqual(counts(day(body, '2026-12-05')), { status: 'AVAILABLE', available: 1, booked: 0, blackout: 0, statusUnavailable: 0 });

    book(listings[42], 'ACCEPTED', '2026-12-05T08:00:00Z', '2026-12-06T08:00:00Z', { rentalAssetId: null });
    ({ body } = await calendar(42));
    assert.deepEqual(counts(day(body, '2026-12-05')), { status: 'BOOKED', available: 0, booked: 1, blackout: 0, statusUnavailable: 0 });
    assert.equal(day(body, '2026-12-06').status, 'BOOKED');
    assert.equal(day(body, '2026-12-07').status, 'AVAILABLE');
    assert.deepEqual(day(body, '2026-12-05').bookedAssetIds, [], 'no asset to name');
    assert.deepEqual(day(body, '2026-12-05').assetStatusCounts, NO_STATUS_UNAVAILABLE, 'a listing-level unit has no asset status');
    assert.equal(body.data.bookings[0].rentalAssetId, null);
  });
});

// ================= access =================
describe('GET /api/rentals/listings/:id/availability: access', () => {
  for (const [name, token, status] of [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ]) {
    test(`${status} for ${name}`, async () => {
      const real = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await calendar(40, undefined, { token: real });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assert.equal(calls.length, 0);
    });
  }

  test('403 for a user without a provider profile, before any validation or query', async () => {
    const { response, body } = await calendar('abc', {}, { token: tokenFor(2) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to view rental calendars.' });
    assert.equal(calls.length, 0);
  });

  test("403 for another provider's listing, with nothing of its calendar returned", async () => {
    book(assetOf(41, 411), 'ACCEPTED', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    const { response, body } = await calendar(41);
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only view the calendar of your own rental listings.' });
  });

  test('404 when the listing does not exist', async () => {
    const { response, body } = await calendar(999);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
  });
});

// ================= validation =================
describe('GET /api/rentals/listings/:id/availability: validation', () => {
  const cases = [
    ['invalid listing id', 'abc', { month: '12', year: '2026' }, 'Rental ID must be a valid positive integer.'],
    ['listing id 0', '0', { month: '12', year: '2026' }, 'Rental ID must be a valid positive integer.'],
    ['listing id too large', '2147483648', { month: '12', year: '2026' }, 'Rental ID must be a valid positive integer.'],
    ['missing month', '40', { year: '2026' }, 'month is required.'],
    ['missing year', '40', { month: '12' }, 'year is required.'],
    ['month 0', '40', { month: '0', year: '2026' }, 'month must be a whole number between 1 and 12.'],
    ['month 13', '40', { month: '13', year: '2026' }, 'month must be a whole number between 1 and 12.'],
    ['month not a number', '40', { month: 'dec', year: '2026' }, 'month must be a whole number between 1 and 12.'],
    ['decimal month', '40', { month: '1.5', year: '2026' }, 'month must be a whole number between 1 and 12.'],
    ['year too early', '40', { month: '12', year: '1999' }, 'year must be a whole number between 2000 and 2100.'],
    ['year too late', '40', { month: '12', year: '2101' }, 'year must be a whole number between 2000 and 2100.'],
    ['year not a number', '40', { month: '12', year: 'next' }, 'year must be a whole number between 2000 and 2100.'],
    ['unknown time zone', '40', { month: '12', year: '2026', timeZone: 'Mars/Olympus' }, 'timeZone must be a valid IANA time zone, e.g. Asia/Colombo.'],
  ];
  for (const [name, id, query, message] of cases) {
    test(`400 for ${name}, before any query`, async () => {
      const { response, body } = await calendar(id, query);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assert.equal(calls.length, 0);
    });
  }

  test('400 for a repeated parameter', async () => {
    const response = await fetch(`${baseUrl}/api/rentals/listings/40/availability?month=1&month=2&year=2026`, {
      headers: { Authorization: `Bearer ${tokenFor(1)}` },
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: 'error', message: 'month must be given once.' });
  });
});

// ================= availability =================
describe('GET /api/rentals/listings/:id/availability: daily availability', () => {
  test('booked dates: a booking holds its asset on every day it overlaps; the end day is free (half-open)', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z');
    const { body } = await calendar(40);
    for (const date of ['2026-12-10', '2026-12-11']) {
      assert.deepEqual(counts(day(body, date)), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 1, blackout: 0, statusUnavailable: 0 });
      assert.deepEqual(day(body, date).bookedAssetIds, [401]);
    }
    assert.equal(day(body, '2026-12-12').status, 'AVAILABLE');
    assert.equal(day(body, '2026-12-09').status, 'AVAILABLE');
  });

  test('a booking of a few hours holds the asset for that whole day', async () => {
    book(assetOf(40, 402), 'PENDING', '2026-12-05T10:00:00Z', '2026-12-05T14:00:00Z');
    const { body } = await calendar(40);
    assert.equal(day(body, '2026-12-05').bookedAssets, 1);
    assert.equal(day(body, '2026-12-06').bookedAssets, 0);
  });

  test('PENDING and ACCEPTED bookings count; CANCELLED, REJECTED and COMPLETED do not', async () => {
    book(assetOf(40, 401), 'PENDING', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    book(assetOf(40, 402), 'ACCEPTED', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    for (const status of ['CANCELLED', 'REJECTED', 'COMPLETED']) book(assetOf(40, 403), status, '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(counts(day(body, '2026-12-03')), { status: 'PARTIALLY_AVAILABLE', available: 1, booked: 2, blackout: 0, statusUnavailable: 0 });
    assert.deepEqual(body.data.bookings.map((b) => b.status), ['PENDING', 'ACCEPTED']);
  });

  test('a booking without an assigned asset does not hold any asset of a multi-asset listing', async () => {
    book(listings[40], 'ACCEPTED', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z', { rentalAssetId: null });
    const { body } = await calendar(40);
    assert.equal(day(body, '2026-12-03').status, 'AVAILABLE');
  });

  test('blackout dates: a blackout blocks only its own asset', async () => {
    blackout(assetOf(40, 402), '2026-12-20T00:00:00Z', '2026-12-23T00:00:00Z', 'Brake repair');
    const { body } = await calendar(40);
    for (const date of ['2026-12-20', '2026-12-21', '2026-12-22']) {
      assert.deepEqual(counts(day(body, date)), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 0, blackout: 1, statusUnavailable: 0 });
      assert.deepEqual(day(body, date).blackoutAssetIds, [402]);
    }
    assert.equal(day(body, '2026-12-23').status, 'AVAILABLE');
    assert.deepEqual(body.data.blackouts, [
      { id: 1, startDate: '2026-12-20T00:00:00.000Z', endDate: '2026-12-23T00:00:00.000Z', rentalAssetId: 402, reason: 'Brake repair' },
    ]);
  });

  test('partially available: some assets free is never shown as fully booked', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z');
    blackout(assetOf(40, 402), '2026-12-08T00:00:00Z', '2026-12-09T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(counts(day(body, '2026-12-08')), { status: 'PARTIALLY_AVAILABLE', available: 1, booked: 1, blackout: 1, statusUnavailable: 0 });
  });

  test('every asset booked: BOOKED; every asset blacked out: BLACKOUT; mixed with none free: UNAVAILABLE', async () => {
    for (const id of [401, 402, 403]) book(assetOf(40, id), 'ACCEPTED', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
    for (const id of [401, 402, 403]) blackout(assetOf(40, id), '2026-12-02T00:00:00Z', '2026-12-03T00:00:00Z');
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    blackout(assetOf(40, 402), '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    blackout(assetOf(40, 403), '2026-12-03T00:00:00Z', '2026-12-04T00:00:00Z');
    const { body } = await calendar(40);
    assert.equal(day(body, '2026-12-01').status, 'BOOKED');
    assert.equal(day(body, '2026-12-02').status, 'BLACKOUT');
    assert.deepEqual(counts(day(body, '2026-12-03')), { status: 'UNAVAILABLE', available: 0, booked: 1, blackout: 2, statusUnavailable: 0 });
  });

  test('a booked asset that is also blacked out counts once, as booked; counts always add up to the total', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-15T00:00:00Z', '2026-12-16T00:00:00Z');
    blackout(assetOf(40, 401), '2026-12-15T00:00:00Z', '2026-12-17T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(counts(day(body, '2026-12-15')), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 1, blackout: 0, statusUnavailable: 0 });
    assert.deepEqual(counts(day(body, '2026-12-16')), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 0, blackout: 1, statusUnavailable: 0 });
    for (const d of body.data.days) {
      assert.equal(d.availableAssets + d.bookedAssets + d.blackoutAssets + d.statusUnavailableAssets, d.totalAssets);
    }
  });

  test('assets whose status is RENTED, MAINTENANCE or RETIRED are unavailable every day, counted by status', async () => {
    listings[40].assets[0].status = 'RETIRED';
    listings[40].assets[1].status = 'RENTED';
    listings[40].assets[2].status = 'MAINTENANCE';
    const { body } = await calendar(40);
    for (const d of body.data.days) {
      assert.equal(d.status, 'UNAVAILABLE');
      assert.equal(d.statusUnavailableAssets, 3);
      assert.equal(d.availableAssets, 0);
      assert.deepEqual(d.assetStatusCounts, { RENTED: 1, MAINTENANCE: 1, RETIRED: 1 });
    }
  });

  test('a RENTED asset stays unavailable on every day even with no booking (status is set by hand, not by bookings)', async () => {
    listings[40].assets[1].status = 'RENTED';
    const { body } = await calendar(40);
    for (const d of body.data.days) {
      assert.deepEqual(counts(d), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 0, blackout: 0, statusUnavailable: 1 });
      assert.deepEqual(d.assetStatusCounts, { RENTED: 1, MAINTENANCE: 0, RETIRED: 0 });
    }
  });

  test('status is checked before bookings and blackouts, and the breakdown always adds up', async () => {
    listings[40].assets[0].status = 'RENTED';
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z');
    blackout(assetOf(40, 401), '2026-12-11T00:00:00Z', '2026-12-12T00:00:00Z');
    book(assetOf(40, 402), 'ACCEPTED', '2026-12-10T00:00:00Z', '2026-12-11T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(counts(day(body, '2026-12-10')), { status: 'PARTIALLY_AVAILABLE', available: 1, booked: 1, blackout: 0, statusUnavailable: 1 });
    assert.deepEqual(day(body, '2026-12-10').bookedAssetIds, [402], 'the RENTED asset is not listed as booked');
    assert.deepEqual(counts(day(body, '2026-12-11')), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 0, blackout: 0, statusUnavailable: 1 });
    for (const d of body.data.days) {
      const breakdown = Object.values(d.assetStatusCounts).reduce((a, b) => a + b, 0);
      assert.equal(breakdown, d.statusUnavailableAssets);
    }
  });

  test('multiple bookings and blackouts across several assets', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-01T00:00:00Z', '2026-12-04T00:00:00Z');
    book(assetOf(40, 401), 'PENDING', '2026-12-06T00:00:00Z', '2026-12-07T00:00:00Z');
    book(assetOf(40, 402), 'ACCEPTED', '2026-12-02T12:00:00Z', '2026-12-03T12:00:00Z');
    blackout(assetOf(40, 403), '2026-12-03T00:00:00Z', '2026-12-05T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(counts(day(body, '2026-12-02')), { status: 'PARTIALLY_AVAILABLE', available: 1, booked: 2, blackout: 0, statusUnavailable: 0 });
    assert.deepEqual(counts(day(body, '2026-12-03')), { status: 'UNAVAILABLE', available: 0, booked: 2, blackout: 1, statusUnavailable: 0 });
    assert.deepEqual(counts(day(body, '2026-12-04')), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 0, blackout: 1, statusUnavailable: 0 });
    assert.deepEqual(counts(day(body, '2026-12-06')), { status: 'PARTIALLY_AVAILABLE', available: 2, booked: 1, blackout: 0, statusUnavailable: 0 });
    assert.deepEqual(body.data.bookings.map((b) => b.startDate), ['2026-12-01T00:00:00.000Z', '2026-12-02T12:00:00.000Z', '2026-12-06T00:00:00.000Z']);
  });
});

// ================= month boundaries and time zones =================
describe('GET /api/rentals/listings/:id/availability: month boundaries and time zones', () => {
  test('a booking starting in the previous month counts on the first days of this month', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-11-28T00:00:00Z', '2026-12-03T00:00:00Z');
    const { body } = await calendar(40);
    assert.equal(day(body, '2026-12-01').bookedAssets, 1);
    assert.equal(day(body, '2026-12-02').bookedAssets, 1);
    assert.equal(day(body, '2026-12-03').bookedAssets, 0);
    assert.equal(body.data.bookings[0].startDate, '2026-11-28T00:00:00.000Z', 'the full period is returned');
  });

  test('a blackout running into the next month counts on the last days of this month', async () => {
    blackout(assetOf(40, 403), '2026-12-30T00:00:00Z', '2027-01-05T00:00:00Z');
    const { body } = await calendar(40);
    assert.equal(day(body, '2026-12-29').blackoutAssets, 0);
    assert.equal(day(body, '2026-12-30').blackoutAssets, 1);
    assert.equal(day(body, '2026-12-31').blackoutAssets, 1);
  });

  test('a period covering the whole month counts on every day', async () => {
    blackout(assetOf(40, 401), '2026-11-01T00:00:00Z', '2027-02-01T00:00:00Z');
    const { body } = await calendar(40);
    assert.ok(body.data.days.every((d) => d.blackoutAssets === 1));
  });

  test('periods entirely outside the month, or touching only its edges, are not included', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-11-20T00:00:00Z', '2026-12-01T00:00:00Z'); // ends at the month start
    blackout(assetOf(40, 402), '2027-01-01T00:00:00Z', '2027-01-03T00:00:00Z'); // starts at the month end
    book(assetOf(40, 403), 'ACCEPTED', '2027-02-01T00:00:00Z', '2027-02-02T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(body.data.bookings, []);
    assert.deepEqual(body.data.blackouts, []);
    assert.ok(body.data.days.every((d) => d.status === 'AVAILABLE'));
  });

  test('days follow the requested time zone (Asia/Colombo, UTC+05:30)', async () => {
    // 20:00 UTC on 9 Dec to 02:00 UTC on 10 Dec = 01:30 to 07:30 on 10 Dec in Colombo
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-09T20:00:00Z', '2026-12-10T02:00:00Z');
    const utc = (await calendar(40)).body;
    assert.equal(day(utc, '2026-12-09').bookedAssets, 1);
    assert.equal(day(utc, '2026-12-10').bookedAssets, 1);

    const colombo = (await calendar(40, { month: '12', year: '2026', timeZone: 'Asia/Colombo' })).body;
    assert.equal(colombo.data.timeZone, 'Asia/Colombo');
    assert.equal(colombo.data.monthStart, '2026-11-30T18:30:00.000Z');
    assert.equal(colombo.data.monthEnd, '2026-12-31T18:30:00.000Z');
    assert.equal(day(colombo, '2026-12-09').bookedAssets, 0);
    assert.equal(day(colombo, '2026-12-10').bookedAssets, 1);
    assert.deepEqual(calls[1].select.assets.select.blackouts.where.startDate, { lt: D('2026-12-31T18:30:00.000Z') });
  });

  test('local midnight helper: UTC, Colombo and a daylight-saving zone', () => {
    assert.equal(new Date(localMidnightUtc(2026, 12, 1, 'UTC')).toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(new Date(localMidnightUtc(2026, 12, 1, 'Asia/Colombo')).toISOString(), '2026-11-30T18:30:00.000Z');
    assert.equal(new Date(localMidnightUtc(2026, 13, 1, 'UTC')).toISOString(), '2027-01-01T00:00:00.000Z', 'month overflow');
    // New York: standard time (-05:00) before 8 March 2026, daylight time (-04:00) after
    assert.equal(new Date(localMidnightUtc(2026, 3, 8, 'America/New_York')).toISOString(), '2026-03-08T05:00:00.000Z');
    assert.equal(new Date(localMidnightUtc(2026, 3, 9, 'America/New_York')).toISOString(), '2026-03-09T04:00:00.000Z');
    const march = monthDays(2026, 3, 'America/New_York').days;
    assert.equal(march.find((d) => d.date === '2026-03-08').end - march.find((d) => d.date === '2026-03-08').start, 23 * 3600e3, 'a 23-hour day');
  });
});

// ================= response and errors =================
describe('GET /api/rentals/listings/:id/availability: response and errors', () => {
  test('day status rule', () => {
    assert.equal(dayStatus({ totalAssets: 2, availableAssets: 2, bookedAssets: 0, blackoutAssets: 0 }), DAY_STATUS.AVAILABLE);
    assert.equal(dayStatus({ totalAssets: 2, availableAssets: 1, bookedAssets: 1, blackoutAssets: 0 }), DAY_STATUS.PARTIALLY_AVAILABLE);
    assert.equal(dayStatus({ totalAssets: 2, availableAssets: 0, bookedAssets: 2, blackoutAssets: 0 }), DAY_STATUS.BOOKED);
    assert.equal(dayStatus({ totalAssets: 2, availableAssets: 0, bookedAssets: 0, blackoutAssets: 2 }), DAY_STATUS.BLACKOUT);
    assert.equal(dayStatus({ totalAssets: 2, availableAssets: 0, bookedAssets: 1, blackoutAssets: 1 }), DAY_STATUS.UNAVAILABLE);
  });

  test('no renter or price details in the response', async () => {
    book(assetOf(40, 401), 'ACCEPTED', '2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z');
    const { body } = await calendar(40);
    assert.deepEqual(body.data.bookings, [
      { id: 1, startDate: '2026-12-10T00:00:00.000Z', endDate: '2026-12-12T00:00:00.000Z', rentalAssetId: 401, status: 'ACCEPTED' },
    ]);
    const text = JSON.stringify(body);
    for (const secret of ['userId', 'secret-price', 'providerId', 'email']) assert.ok(!text.includes(secret), secret);
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await calendar(40);
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failWith = new Error('secret failure at db.internal:4000');
    const { response, body } = await calendar(40);
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while loading the rental calendar' });
  });
});
