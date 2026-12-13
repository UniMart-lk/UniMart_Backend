// Integration tests for the UNI-306 blackout APIs:
//   POST   /api/rentals/listings/:id/blackout-dates
//   GET    /api/rentals/listings/:id/blackout-dates
//   DELETE /api/rentals/listings/:id/blackout-dates/:blackoutId
// Runs the real Express app; the Prisma calls these routes make are replaced by in-memory stand-ins that evaluate the
// where / select shapes used (and throw on any other shape). Writes inside $transaction are kept only when the
// transaction succeeds. No database is touched.
// Run: node --test test/rentalBlackout.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { BLACKOUT_REASON_MAX_LENGTH, validateCreateBlackoutInput } from '../src/services/rentalBlackout.service.js';

const D = (text) => new Date(text);
const NOW = D('2026-12-12T09:00:00.000Z');

// ---------- users ----------
const providers = { 7: { id: 7, userId: 1 }, 8: { id: 8, userId: 4 } };
const users = {
  1: { id: 1, email: 'p@campus.ac.lk', passwordHash: 'x', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[7] },
  2: { id: 2, email: 'r@campus.ac.lk', passwordHash: 'x', role: 'USER', status: 'ACTIVE', userProfile: null, providerProfile: null },
  3: { id: 3, email: 's@campus.ac.lk', passwordHash: 'x', role: 'PROVIDER', status: 'SUSPENDED', userProfile: null, providerProfile: providers[7] },
  4: { id: 4, email: 'o@town.lk', passwordHash: 'x', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[8] },
};
const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret', { expiresIn: '1h', ...options });

// ---------- in-memory tables ----------
let listings;
let assets;
let bookings;
let blackouts;
let nextBlackoutId;
let calls;
let txLog;
let failWith;
let failCreateWith;
let failDeleteWith;

const FUTURE = { start: '2030-06-10T00:00:00.000Z', end: '2030-06-13T00:00:00.000Z' };
function reset() {
  listings = { 40: { id: 40, providerId: 7, itemType: 'VEHICLE' }, 41: { id: 41, providerId: 8, itemType: 'VEHICLE' } };
  assets = {
    401: { id: 401, rentalListingId: 40, assetIdentifier: 'Bike 01', status: 'AVAILABLE' },
    402: { id: 402, rentalListingId: 40, assetIdentifier: 'Bike 02', status: 'MAINTENANCE' },
    411: { id: 411, rentalListingId: 41, assetIdentifier: 'Car 01', status: 'AVAILABLE' },
  };
  bookings = [];
  blackouts = [];
  nextBlackoutId = 900;
  calls = [];
  txLog = [];
  failWith = null;
  failCreateWith = null;
  failDeleteWith = null;
}
const addBlackout = (rentalAssetId, start, end, reason = 'Service') => {
  const row = { id: nextBlackoutId++, rentalAssetId, startDate: D(start), endDate: D(end), reason, createdAt: NOW };
  blackouts.push(row);
  return row;
};
const addBooking = (rentalAssetId, status, start, end) => {
  const row = { id: bookings.length + 1, rentalAssetId, status, startDate: D(start), endDate: D(end), userId: 99, totalPrice: 'secret' };
  bookings.push(row);
  return row;
};

// ---------- strict evaluator ----------
const unknown = (obj, allowed, what) => {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw new Error(`fake prisma: unsupported ${what} "${key}"`);
};
function rangeMatches(row, where) {
  if (where.startDate && !(row.startDate < where.startDate.lt)) return false;
  if (where.endDate && !(row.endDate > where.endDate.gt)) return false;
  return true;
}
function blackoutMatches(row, where) {
  unknown(where, ['id', 'rentalAssetId', 'startDate', 'endDate', 'rentalAsset'], 'blackout filter');
  if (where.id !== undefined && row.id !== where.id) return false;
  if (where.rentalAssetId !== undefined && row.rentalAssetId !== where.rentalAssetId) return false;
  if (where.rentalAsset) {
    unknown(where.rentalAsset.is, ['rentalListingId'], 'blackout.rentalAsset');
    if (assets[row.rentalAssetId]?.rentalListingId !== where.rentalAsset.is.rentalListingId) return false;
  }
  return rangeMatches(row, where);
}
function bookingMatches(row, where) {
  unknown(where, ['rentalAssetId', 'status', 'startDate', 'endDate'], 'booking filter');
  if (row.rentalAssetId !== where.rentalAssetId) return false;
  if (where.status && !where.status.in.includes(row.status)) return false;
  return rangeMatches(row, where);
}
function pick(row, select) {
  const out = {};
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) out[key] = row[key];
    else if (key === 'rentalAsset') out.rentalAsset = pick(assets[row.rentalAssetId], spec.select);
    else throw new Error(`fake prisma: unsupported select ${key}`);
  }
  return out;
}
const byStart = (a, b) => a.startDate - b.startDate || a.id - b.id;

async function listingFindUnique(args) {
  calls.push(['rentalListing.findUnique', args]);
  if (failWith) throw failWith;
  const row = listings[args.where.id];
  return row ? pick(row, args.select) : null;
}

async function fakeTransaction(fn) {
  calls.push(['$transaction']);
  if (failWith) throw failWith;
  let staged = [...blackouts];
  const tx = {
    rentalListing: {
      findUnique: async (args) => {
        txLog.push('rentalListing.findUnique');
        const row = listings[args.where.id];
        return row ? pick(row, args.select) : null;
      },
    },
    rentalAsset: {
      findFirst: async ({ where, select }) => {
        txLog.push('rentalAsset.findFirst');
        unknown(where, ['id', 'rentalListingId'], 'asset filter');
        const row = assets[where.id];
        return row && row.rentalListingId === where.rentalListingId ? pick(row, select) : null;
      },
    },
    rentalAssetBlackout: {
      findFirst: async ({ where, select, orderBy }) => {
        txLog.push('rentalAssetBlackout.findFirst');
        const list = staged.filter((row) => blackoutMatches(row, where));
        if (orderBy) list.sort(byStart);
        return list[0] ? pick(list[0], select) : null;
      },
      create: async ({ data, select }) => {
        txLog.push('rentalAssetBlackout.create');
        if (failCreateWith) throw failCreateWith;
        unknown(data, ['rentalAssetId', 'startDate', 'endDate', 'reason'], 'blackout data');
        const row = { id: nextBlackoutId++, ...data, createdAt: NOW };
        staged = [...staged, row];
        return pick(row, select);
      },
      delete: async ({ where, select }) => {
        txLog.push('rentalAssetBlackout.delete');
        if (failDeleteWith) throw failDeleteWith;
        const row = staged.find((r) => r.id === where.id);
        staged = staged.filter((r) => r.id !== where.id);
        return pick(row, select);
      },
    },
    rentalBooking: {
      findFirst: async ({ where, select, orderBy }) => {
        txLog.push('rentalBooking.findFirst');
        const list = bookings.filter((row) => bookingMatches(row, where));
        if (orderBy) list.sort(byStart);
        return list[0] ? pick(list[0], select) : null;
      },
    },
  };
  const result = await fn(tx);
  blackouts = staged; // commit only when fn resolved
  return result;
}

async function blackoutFindMany({ where, select, orderBy }) {
  calls.push(['rentalAssetBlackout.findMany', { where, select, orderBy }]);
  const list = blackouts.filter((row) => blackoutMatches(row, where)).sort(byStart);
  return list.map((row) => pick(row, select));
}

// ---------- server ----------
let server;
let baseUrl;
const originals = {};
const originalConsoleError = console.error;
before(async () => {
  originals.listingFindUnique = prisma.rentalListing.findUnique;
  originals.userFindUnique = prisma.user.findUnique;
  originals.transaction = prisma.$transaction;
  originals.blackoutFindMany = prisma.rentalAssetBlackout.findMany;
  prisma.rentalListing.findUnique = listingFindUnique;
  prisma.user.findUnique = async (args) => users[args.where.id] ?? null;
  prisma.$transaction = fakeTransaction;
  prisma.rentalAssetBlackout.findMany = blackoutFindMany;
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  prisma.rentalListing.findUnique = originals.listingFindUnique;
  prisma.user.findUnique = originals.userFindUnique;
  prisma.$transaction = originals.transaction;
  prisma.rentalAssetBlackout.findMany = originals.blackoutFindMany;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});
beforeEach(() => {
  reset();
  console.error = originalConsoleError;
});

const request = async (method, path, { body, token = tokenFor(1) } = {}) => {
  const response = await fetch(`${baseUrl}/api/rentals/listings/${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { response, body: await response.json() };
};
const create = (listingId, body, options) => request('POST', `${listingId}/blackout-dates`, { body, ...options });
const list = (listingId, query = {}, options) => {
  const qs = new URLSearchParams(query).toString();
  return request('GET', `${listingId}/blackout-dates${qs ? `?${qs}` : ''}`, options);
};
const remove = (listingId, blackoutId, options) => request('DELETE', `${listingId}/blackout-dates/${blackoutId}`, options);
const validBody = (changes = {}) => ({ assetId: 401, startDate: FUTURE.start, endDate: FUTURE.end, reason: 'Brake repair', ...changes });
const assertNoWrite = () => assert.ok(!txLog.includes('rentalAssetBlackout.create') && !txLog.includes('rentalAssetBlackout.delete'));

// ================= POST =================
describe('POST /api/rentals/listings/:id/blackout-dates', () => {
  test('creates a blackout for one asset: 201 with the period and its asset', async () => {
    const { response, body } = await create(40, validBody({ reason: '  Brake repair  ' }));
    assert.equal(response.status, 201);
    assert.deepEqual(body, {
      status: 'success',
      message: 'Blackout period created successfully.',
      data: {
        rentalId: 40,
        blackout: {
          id: 900,
          rentalAssetId: 401,
          startDate: '2030-06-10T00:00:00.000Z',
          endDate: '2030-06-13T00:00:00.000Z',
          reason: 'Brake repair',
          createdAt: NOW.toISOString(),
          asset: { id: 401, assetIdentifier: 'Bike 01', status: 'AVAILABLE' },
        },
      },
    });
    assert.equal(blackouts.length, 1);
    assert.deepEqual(blackouts[0].startDate, D(FUTURE.start));
  });

  test('checks run in one transaction: owner, asset in listing, blackout overlap, booking overlap, create', async () => {
    await create(40, validBody());
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalAssetBlackout.findFirst', 'rentalBooking.findFirst', 'rentalAssetBlackout.create']);
  });

  test('ISO date-times with a time zone are stored as the same instant; a plain date means midnight UTC', async () => {
    await create(40, validBody({ startDate: '2030-06-10T09:00:00+05:30', endDate: '2030-06-10T18:00:00+05:30' }));
    assert.deepEqual([blackouts[0].startDate.toISOString(), blackouts[0].endDate.toISOString()], ['2030-06-10T03:30:00.000Z', '2030-06-10T12:30:00.000Z']);
    await create(40, validBody({ assetId: 402, startDate: '2030-07-01', endDate: '2030-07-02' }));
    assert.equal(blackouts[1].startDate.toISOString(), '2030-07-01T00:00:00.000Z');
  });

  test('a period that started earlier but ends in the future is accepted (e.g. a repair under way)', async () => {
    const { response } = await create(40, validBody({ startDate: new Date(Date.now() - 3600e3).toISOString(), endDate: new Date(Date.now() + 3600e3).toISOString() }));
    assert.equal(response.status, 201);
  });

  test('blackouts are per asset: the same dates on another asset of the listing are allowed', async () => {
    addBlackout(401, FUTURE.start, FUTURE.end);
    const { response } = await create(40, validBody({ assetId: 402 }));
    assert.equal(response.status, 201);
    assert.equal(blackouts.length, 2);
  });

  test('adjacent periods do not overlap ([start, end)): ending when another starts, or starting when it ends', async () => {
    addBlackout(401, '2030-06-13T00:00:00Z', '2030-06-15T00:00:00Z');
    addBlackout(401, '2030-06-05T00:00:00Z', '2030-06-10T00:00:00Z');
    const { response } = await create(40, validBody());
    assert.equal(response.status, 201);
  });

  for (const [name, start, end] of [
    ['identical', FUTURE.start, FUTURE.end],
    ['inside the new period', '2030-06-11T00:00:00Z', '2030-06-12T00:00:00Z'],
    ['covering the new period', '2030-06-01T00:00:00Z', '2030-06-30T00:00:00Z'],
    ['overlapping its start', '2030-06-08T00:00:00Z', '2030-06-10T00:00:01Z'],
    ['overlapping its end', '2030-06-12T23:59:59Z', '2030-06-20T00:00:00Z'],
  ]) {
    test(`409 for an existing blackout of the same asset ${name}; nothing is created`, async () => {
      addBlackout(401, start, end);
      const { response, body } = await create(40, validBody());
      assert.equal(response.status, 409);
      assert.equal(body.status, 'error');
      assert.match(body.message, /^This asset already has a blackout period from .+ that overlaps the requested dates\.$/);
      assert.equal(blackouts.length, 1);
      assertNoWrite();
    });
  }

  for (const status of ['PENDING', 'ACCEPTED']) {
    test(`409 for an overlapping ${status} booking of the asset; nothing is created`, async () => {
      addBooking(401, status, '2030-06-12T00:00:00Z', '2030-06-14T00:00:00Z');
      const { response, body } = await create(40, validBody());
      assert.equal(response.status, 409);
      assert.equal(
        body.message,
        `This asset has a ${status.toLowerCase()} booking from 2030-06-12T00:00:00.000Z to 2030-06-14T00:00:00.000Z that overlaps the requested dates.`
      );
      assert.equal(blackouts.length, 0);
      assertNoWrite();
      assert.ok(!JSON.stringify(body).includes('secret'), 'no booking details beyond the period');
    });
  }

  test('CANCELLED, REJECTED and COMPLETED bookings, other assets\' bookings and adjacent bookings do not conflict', async () => {
    for (const status of ['CANCELLED', 'REJECTED', 'COMPLETED']) addBooking(401, status, FUTURE.start, FUTURE.end);
    addBooking(402, 'ACCEPTED', FUTURE.start, FUTURE.end);
    addBooking(401, 'ACCEPTED', '2030-06-13T00:00:00Z', '2030-06-14T00:00:00Z');
    const before = JSON.stringify(bookings);
    const { response } = await create(40, validBody());
    assert.equal(response.status, 201);
    assert.equal(JSON.stringify(bookings), before, 'bookings are never changed');
  });

  test('404 when the asset belongs to another listing, or does not exist; nothing is created', async () => {
    for (const assetId of [411, 999]) {
      const { response, body } = await create(40, validBody({ assetId }));
      assert.equal(response.status, 404);
      assert.deepEqual(body, { status: 'error', message: `Asset with ID ${assetId} was not found in rental 40.` });
    }
    assert.equal(blackouts.length, 0);
  });

  const invalid = [
    ['body is an array', [validBody()], 'Request body must be a JSON object.'],
    ['assetId missing', { ...validBody(), assetId: undefined }, 'assetId is required.'],
    ['assetId as text', validBody({ assetId: '401' }), 'assetId must be a valid positive integer.'],
    ['assetId 0', validBody({ assetId: 0 }), 'assetId must be a valid positive integer.'],
    ['assetId decimal', validBody({ assetId: 1.5 }), 'assetId must be a valid positive integer.'],
    ['startDate missing', { ...validBody(), startDate: undefined }, 'startDate is required.'],
    ['endDate missing', { ...validBody(), endDate: undefined }, 'endDate is required.'],
    ['startDate not a date', validBody({ startDate: '10/06/2030' }), 'startDate must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.'],
    ['date-time without a time zone', validBody({ endDate: '2030-06-13T10:00' }), 'endDate must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.'],
    ['impossible date', validBody({ startDate: '2030-02-30' }), 'startDate is not a valid date.'],
    ['end before start', validBody({ startDate: FUTURE.end, endDate: FUTURE.start }), 'endDate must be later than startDate.'],
    ['end equal to start', validBody({ endDate: FUTURE.start }), 'endDate must be later than startDate.'],
    ['longer than 366 days', validBody({ startDate: '2030-01-01', endDate: '2031-01-03' }), 'A blackout period can be at most 366 days.'],
    ['already ended', validBody({ startDate: '2020-01-01', endDate: '2020-01-05' }), 'The blackout period has already ended.'],
    ['reason missing', { ...validBody(), reason: undefined }, 'reason is required.'],
    ['reason blank', validBody({ reason: '   ' }), 'reason is required.'],
    ['reason not text', validBody({ reason: 5 }), 'reason is required.'],
    ['reason too long', validBody({ reason: 'r'.repeat(BLACKOUT_REASON_MAX_LENGTH + 1) }), 'reason must be 255 characters or fewer.'],
  ];
  for (const [name, body, message] of invalid) {
    test(`400 when ${name}, before any database access`, async () => {
      const result = await create(40, body);
      assert.equal(result.response.status, 400);
      assert.deepEqual(result.body, { status: 'error', message });
      assert.equal(calls.length, 0);
    });
  }

  test('a 255-character reason is accepted (an emoji counts as one character)', async () => {
    const { response } = await create(40, validBody({ reason: '🔧'.repeat(255) }));
    assert.equal(response.status, 201);
  });

  test('400 for an invalid listing id', async () => {
    const { response, body } = await create('abc', validBody());
    assert.equal(response.status, 400);
    assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
  });

  test('rolls back when saving fails: 500, nothing created, and the next request works', async () => {
    console.error = () => {};
    failCreateWith = new Error('connection lost');
    const { response, body } = await create(40, validBody());
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while creating the blackout period' });
    assert.equal(blackouts.length, 0);
    failCreateWith = null;
    assert.equal((await create(40, validBody())).response.status, 201);
  });

  test('validation helper uses the given clock', () => {
    assert.throws(() => validateCreateBlackoutInput(validBody({ endDate: '2030-06-13T00:00:00Z' }), D('2030-06-13T00:00:00Z')), /already ended/);
    assert.equal(validateCreateBlackoutInput(validBody(), D('2030-06-12T23:59:59Z')).assetId, 401);
  });
});

// ================= GET =================
describe('GET /api/rentals/listings/:id/blackout-dates', () => {
  beforeEach(() => {
    addBlackout(402, '2030-06-20T00:00:00Z', '2030-06-22T00:00:00Z', 'Tyres');
    addBlackout(401, '2030-06-01T00:00:00Z', '2030-06-03T00:00:00Z', 'Service');
    addBlackout(411, '2030-06-01T00:00:00Z', '2030-06-30T00:00:00Z', 'Other listing');
  });

  test("returns the listing's blackouts, oldest first, with their asset; other listings' are left out", async () => {
    const { response, body } = await list(40);
    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      status: 'success',
      data: {
        listingId: 40,
        blackouts: [
          { id: 901, rentalAssetId: 401, startDate: '2030-06-01T00:00:00.000Z', endDate: '2030-06-03T00:00:00.000Z', reason: 'Service', createdAt: NOW.toISOString(), asset: { id: 401, assetIdentifier: 'Bike 01', status: 'AVAILABLE' } },
          { id: 900, rentalAssetId: 402, startDate: '2030-06-20T00:00:00.000Z', endDate: '2030-06-22T00:00:00.000Z', reason: 'Tyres', createdAt: NOW.toISOString(), asset: { id: 402, assetIdentifier: 'Bike 02', status: 'MAINTENANCE' } },
        ],
      },
    });
  });

  test('date-range filter returns periods touching [from, to); edges that only meet are left out', async () => {
    let { body } = await list(40, { from: '2030-06-02', to: '2030-06-21' });
    assert.deepEqual(body.data.blackouts.map((b) => b.id), [901, 900]);
    assert.equal(body.data.from, '2030-06-02T00:00:00.000Z');
    ({ body } = await list(40, { from: '2030-06-03', to: '2030-06-20' }));
    assert.deepEqual(body.data.blackouts, [], 'one ends at from, the other starts at to');
    ({ body } = await list(40, { from: '2030-06-21T00:00:00+05:30' }));
    assert.deepEqual(body.data.blackouts.map((b) => b.id), [900]);
    ({ body } = await list(40, { to: '2030-06-02' }));
    assert.deepEqual(body.data.blackouts.map((b) => b.id), [901]);
  });

  test('assetId filter; an asset of another listing matches nothing', async () => {
    assert.deepEqual((await list(40, { assetId: '402' })).body.data.blackouts.map((b) => b.id), [900]);
    assert.deepEqual((await list(40, { assetId: '411' })).body.data.blackouts, []);
  });

  test('a listing without blackouts returns an empty list', async () => {
    blackouts = [];
    assert.deepEqual((await list(40)).body.data, { listingId: 40, blackouts: [] });
  });

  test('two queries: ownership, then the blackouts', async () => {
    await list(40);
    assert.deepEqual(calls.map((c) => c[0]), ['rentalListing.findUnique', 'rentalAssetBlackout.findMany']);
  });

  for (const [name, query, message] of [
    ['invalid from', { from: 'soon' }, 'from must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.'],
    ['to not after from', { from: '2030-06-05', to: '2030-06-05' }, 'to must be later than from.'],
    ['invalid assetId', { assetId: 'x' }, 'assetId must be a valid positive integer.'],
  ]) {
    test(`400 for ${name}`, async () => {
      const { response, body } = await list(40, query);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assert.equal(calls.length, 0);
    });
  }

  test('400 for a repeated filter', async () => {
    const response = await fetch(`${baseUrl}/api/rentals/listings/40/blackout-dates?from=2030-06-01&from=2030-06-02`, { headers: { Authorization: `Bearer ${tokenFor(1)}` } });
    assert.equal(response.status, 400);
  });

  test("403 for another provider's listing; 404 for a missing listing", async () => {
    assert.equal((await list(41)).response.status, 403);
    const missing = await list(999);
    assert.equal(missing.response.status, 404);
    assert.deepEqual(missing.body, { status: 'error', message: 'Rental with ID 999 was not found.' });
  });
});

// ================= DELETE =================
describe('DELETE /api/rentals/listings/:id/blackout-dates/:blackoutId', () => {
  test('removes the blackout: 200 with the deleted period', async () => {
    const row = addBlackout(401, FUTURE.start, FUTURE.end, 'Service');
    addBlackout(402, FUTURE.start, FUTURE.end, 'Keep');
    const { response, body } = await remove(40, row.id);
    assert.equal(response.status, 200);
    assert.equal(body.message, 'Blackout period deleted successfully.');
    assert.deepEqual(body.data, {
      rentalId: 40,
      blackout: { id: 900, rentalAssetId: 401, startDate: FUTURE.start, endDate: FUTURE.end, reason: 'Service', createdAt: NOW.toISOString(), asset: { id: 401, assetIdentifier: 'Bike 01', status: 'AVAILABLE' } },
    });
    assert.deepEqual(blackouts.map((b) => b.reason), ['Keep'], 'only the requested period is removed');
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAssetBlackout.findFirst', 'rentalAssetBlackout.delete']);
  });

  test('404 for a blackout of another listing, which stays untouched', async () => {
    const other = addBlackout(411, FUTURE.start, FUTURE.end);
    const { response, body } = await remove(40, other.id);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: `Blackout with ID ${other.id} was not found in rental 40.` });
    assert.equal(blackouts.length, 1);
    assertNoWrite();
  });

  test('404 for a missing blackout, and the second delete of the same one', async () => {
    const row = addBlackout(401, FUTURE.start, FUTURE.end);
    assert.equal((await remove(40, 12345)).response.status, 404);
    assert.equal((await remove(40, row.id)).response.status, 200);
    assert.equal((await remove(40, row.id)).response.status, 404);
  });

  test('400 for invalid ids', async () => {
    assert.deepEqual((await remove(40, 'abc')).body, { status: 'error', message: 'Blackout ID must be a valid positive integer.' });
    assert.deepEqual((await remove('x', 1)).body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
    assert.equal(calls.length, 0);
  });

  test("403 for another provider's listing; the blackout is kept", async () => {
    const row = addBlackout(401, FUTURE.start, FUTURE.end);
    const { response } = await remove(40, row.id, { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.equal(blackouts.length, 1);
  });

  test('rolls back when deleting fails: 500 and the blackout is kept', async () => {
    console.error = () => {};
    const row = addBlackout(401, FUTURE.start, FUTURE.end);
    failDeleteWith = new Error('connection lost');
    const { response, body } = await remove(40, row.id);
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while deleting the blackout period' });
    assert.equal(blackouts.length, 1);
  });
});

// ================= access and errors (all three endpoints) =================
describe('blackout APIs: authentication, ownership and errors', () => {
  const endpoints = [
    ['POST', () => create(40, validBody())],
    ['GET', () => list(40)],
    ['DELETE', () => remove(40, addBlackout(401, FUTURE.start, FUTURE.end).id)],
  ];
  for (const [method] of endpoints) {
    for (const [name, token, status] of [
      ['no token', null, 401],
      ['malformed token', 'nope', 401],
      ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
      ['deleted user', 'user:999', 401],
      ['suspended account', 'user:3', 403],
      ['user without a provider profile', 'user:2', 403],
      ["another provider (listing owned by provider 7)", 'user:4', 403],
    ]) {
      test(`${method}: ${status} for ${name}`, async () => {
        const real = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
        const row = addBlackout(401, '2030-08-01T00:00:00Z', '2030-08-02T00:00:00Z');
        const options = { token: real };
        const result =
          method === 'POST' ? await create(40, validBody(), options) : method === 'GET' ? await list(40, {}, options) : await remove(40, row.id, options);
        assert.equal(result.response.status, status);
        assert.equal(result.body.status, 'error');
        assert.equal(blackouts.length, 1, 'nothing created or deleted');
      });
    }
  }

  test('provider-profile check comes before validation', async () => {
    const { response, body } = await create('abc', {}, { token: tokenFor(2) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to manage blackout dates.' });
  });

  test("ownership messages", async () => {
    assert.deepEqual((await create(41, validBody({ assetId: 411 }))).body, { status: 'error', message: 'You can only manage blackout dates of your own rental listings.' });
    assert.equal((await create(999, validBody())).response.status, 404);
  });

  test('503 when the database cannot be reached; 500 without internal details otherwise', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    for (const call of [() => create(40, validBody()), () => list(40), () => remove(40, 1)]) {
      const { response, body } = await call();
      assert.equal(response.status, 503);
      assert.equal(body.message, 'Rental service is temporarily unavailable. Please try again later.');
    }
    failWith = new Error('secret failure at db.internal');
    const { response, body } = await list(40);
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret failure'));
  });
});
