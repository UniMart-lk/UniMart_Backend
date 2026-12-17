// Integration tests for the renter-facing extras of the rental details screen:
//   GET /api/rentals/:id/availability  (free units per day, no sign-in)
//   GET /api/rentals/:id/reviews       (published reviews of the listing's provider, no sign-in)
// Runs the real Express app; prisma.rentalListing.findFirst, prisma.review.count and prisma.review.findMany are
// replaced by in-memory stand-ins, so no database is touched.
// Run: node --test test/rentalDetailsExtras.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { BLOCKING_BOOKING_STATUSES } from '../src/services/rentalSearch.service.js';

const D = (text) => new Date(text);

// ---------- in-memory data ----------
let listings = [];
let reviews = [];
let calls = [];
let failWith = null;

const asset = (id, status = 'AVAILABLE', extra = {}) => ({ id, assetIdentifier: `Unit ${id}`, status, bookings: [], blackouts: [], ...extra });
const booking = (id, status, start, end) => ({ id, status, startDate: D(start), endDate: D(end), userId: 99, totalPrice: 'secret-price' });

function baseListings() {
  return [
    // Two bikes: bike 1 booked 10-12 Jan, bike 2 blacked out 11-13 Jan, so only 11 Jan has no free unit
    {
      id: 50,
      providerId: 7,
      status: 'ACTIVE',
      assets: [
        asset(501, 'AVAILABLE', {
          bookings: [
            booking(1, 'ACCEPTED', '2027-01-10T00:00:00Z', '2027-01-12T00:00:00Z'),
            // Cancelled: frees its days again
            booking(3, 'CANCELLED', '2027-01-20T00:00:00Z', '2027-01-25T00:00:00Z'),
          ],
        }),
        asset(502, 'AVAILABLE', { blackouts: [{ id: 9, startDate: D('2027-01-11T00:00:00Z'), endDate: D('2027-01-13T00:00:00Z'), reason: 'Owner holiday' }] }),
      ],
      bookings: [],
    },
    // No asset records: the listing is one unit, its own bookings count
    { id: 51, providerId: 8, status: 'ACTIVE', assets: [], bookings: [booking(2, 'PENDING', '2027-01-05T00:00:00Z', '2027-01-06T00:00:00Z')] },
    // Not ACTIVE: hidden from renters
    { id: 52, providerId: 7, status: 'INACTIVE', assets: [asset(521)], bookings: [] },
    // One unit under maintenance: never free
    { id: 53, providerId: 9, status: 'ACTIVE', assets: [asset(531, 'MAINTENANCE')], bookings: [] },
  ];
}

const review = (id, providerId, rating, createdAt, extra = {}) => ({
  id,
  providerId,
  rating,
  comment: `Comment ${id}`,
  transactionType: 'RENTAL',
  status: 'PUBLISHED',
  createdAt: D(createdAt),
  userId: 100 + id,
  user: { id: 100 + id, email: `reviewer${id}@campus.ac.lk`, passwordHash: 'hash', userProfile: { fullName: `Reviewer ${id}`, profilePictureUrl: 'https://example.test/avatar.jpg', userType: 'STUDENT', university: 'UoM' } },
  ...extra,
});
function baseReviews() {
  return [
    review(1, 7, 5, '2026-11-01T00:00:00Z'),
    review(2, 7, 4, '2026-12-01T00:00:00Z', { transactionType: 'MARKETPLACE' }),
    review(3, 7, 1, '2026-12-05T00:00:00Z', { status: 'HIDDEN' }),
    review(4, 7, 3, '2026-10-01T00:00:00Z', { user: { id: 104, userProfile: null } }),
    review(5, 8, 5, '2026-12-10T00:00:00Z'),
  ];
}

// ---------- Prisma stand-ins ----------
const overlaps = (row, where) => row.startDate < where.startDate.lt && row.endDate > where.endDate.gt;

function pickSelect(row, select) {
  const out = {};
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) out[key] = row[key];
    else if (spec.select) {
      const value = row[key];
      if (Array.isArray(value)) out[key] = value.map((item) => pickSelect(item, spec.select));
      else out[key] = value == null ? null : pickSelect(value, spec.select);
    }
  }
  return out;
}

// Evaluates the calendar select: assets with their bookings / blackouts filtered by the month, and the listing's own
// bookings without an asset. Throws on any filter the calendar does not use.
function selectCalendar(row, select) {
  const filterPeriods = (list, where) =>
    list.filter((p) => {
      for (const key of Object.keys(where)) {
        if (!['status', 'startDate', 'endDate', 'rentalAssetId'].includes(key)) throw new Error(`fake prisma: unsupported filter ${key}`);
      }
      if (where.status && !where.status.in.includes(p.status)) return false;
      return overlaps(p, where);
    });
  const out = { id: row.id, providerId: row.providerId };
  out.assets = row.assets.map((a) => ({
    id: a.id,
    assetIdentifier: a.assetIdentifier,
    status: a.status,
    bookings: filterPeriods(a.bookings, select.assets.select.bookings.where),
    blackouts: filterPeriods(a.blackouts, select.assets.select.blackouts.where),
  }));
  out.bookings = filterPeriods(row.bookings, select.bookings.where);
  return out;
}

async function fakeListingFindFirst(args) {
  calls.push({ model: 'rentalListing', args });
  if (failWith) throw failWith;
  const { id, status, ...rest } = args.where;
  assert.deepEqual(rest, {}, 'only id and status filters');
  const row = listings.find((l) => l.id === id && (status === undefined || status.in?.includes(l.status) || l.status === status));
  if (!row) return null;
  return args.select.assets ? selectCalendar(row, args.select) : pickSelect(row, args.select);
}

const reviewMatches = (row, where) => row.providerId === where.providerId && row.status === where.status;

async function fakeReviewCount(args) {
  calls.push({ model: 'review.count', args });
  return reviews.filter((r) => reviewMatches(r, args.where)).length;
}

async function fakeReviewFindMany(args) {
  calls.push({ model: 'review.findMany', args });
  return reviews
    .filter((r) => reviewMatches(r, args.where))
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
    .slice(args.skip, args.skip + args.take)
    .map((r) => pickSelect(r, args.select));
}

// ---------- server ----------
let server;
let baseUrl;
const originals = {};
const originalConsoleError = console.error;

before(async () => {
  originals.findFirst = prisma.rentalListing.findFirst;
  originals.count = prisma.review.count;
  originals.findMany = prisma.review.findMany;
  prisma.rentalListing.findFirst = fakeListingFindFirst;
  prisma.review.count = fakeReviewCount;
  prisma.review.findMany = fakeReviewFindMany;
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  prisma.rentalListing.findFirst = originals.findFirst;
  prisma.review.count = originals.count;
  prisma.review.findMany = originals.findMany;
  console.error = originalConsoleError;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

beforeEach(() => {
  listings = baseListings();
  reviews = baseReviews();
  calls = [];
  failWith = null;
  console.error = originalConsoleError;
});

const get = async (path) => {
  const response = await fetch(`${baseUrl}${path}`);
  return { response, body: await response.json() };
};
const day = (body, date) => body.data.days.find((d) => d.date === date);

describe('GET /api/rentals/:id/availability', () => {
  test('works without signing in and counts free units per day', async () => {
    const { response, body } = await get('/api/rentals/50/availability?month=1&year=2027');
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    assert.equal(body.data.listingId, 50);
    assert.equal(body.data.totalAssets, 2);
    assert.equal(body.data.timeZone, 'UTC');
    assert.equal(body.data.days.length, 31);
    assert.deepEqual(day(body, '2027-01-09'), { date: '2027-01-09', available: true, availableAssets: 2, totalAssets: 2 });
    assert.deepEqual(day(body, '2027-01-10'), { date: '2027-01-10', available: true, availableAssets: 1, totalAssets: 2 });
    assert.deepEqual(day(body, '2027-01-11'), { date: '2027-01-11', available: false, availableAssets: 0, totalAssets: 2 });
    assert.deepEqual(day(body, '2027-01-12'), { date: '2027-01-12', available: true, availableAssets: 1, totalAssets: 2 });
    assert.deepEqual(day(body, '2027-01-13'), { date: '2027-01-13', available: true, availableAssets: 2, totalAssets: 2 });
    assert.equal(day(body, '2027-01-21').availableAssets, 2, 'a cancelled booking holds no unit');
  });

  test('only blocking booking statuses and ACTIVE or BOOKED listings are read', async () => {
    await get('/api/rentals/50/availability?month=1&year=2027');
    const { args } = calls.find((c) => c.model === 'rentalListing');
    assert.deepEqual(args.where, { id: 50, status: { in: ['ACTIVE', 'BOOKED'] } });
    assert.deepEqual(args.select.assets.select.bookings.where.status.in, BLOCKING_BOOKING_STATUSES);
  });

  test('reveals no unit names, booking or blackout periods, reasons or renter data', async () => {
    const { body } = await get('/api/rentals/50/availability?month=1&year=2027');
    const text = JSON.stringify(body);
    for (const secret of ['Unit 501', 'Owner holiday', 'secret-price', '"userId"', '"providerId"', '"bookings"', '"blackouts"', '"assets"', 'bookedAssetIds', 'blackoutAssetIds']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
    for (const d of body.data.days) assert.deepEqual(Object.keys(d).sort(), ['available', 'availableAssets', 'date', 'totalAssets']);
  });

  test('a listing without asset records is one unit, held by its own bookings', async () => {
    const { body } = await get('/api/rentals/51/availability?month=1&year=2027');
    assert.equal(body.data.totalAssets, 1);
    assert.equal(day(body, '2027-01-05').available, false);
    assert.equal(day(body, '2027-01-06').available, true);
  });

  test('a unit that is not AVAILABLE by status is never free', async () => {
    const { body } = await get('/api/rentals/53/availability?month=1&year=2027');
    assert.ok(body.data.days.every((d) => d.available === false && d.availableAssets === 0));
  });

  test('days follow the requested time zone', async () => {
    const { body } = await get('/api/rentals/50/availability?month=1&year=2027&timeZone=Asia/Colombo');
    assert.equal(body.data.timeZone, 'Asia/Colombo');
    // Colombo midnight is 18:30 UTC the day before
    assert.equal(body.data.monthStart, '2026-12-31T18:30:00.000Z');
  });

  test('a listing that is not ACTIVE or does not exist is 404', async () => {
    for (const id of [52, 999]) {
      const { response, body } = await get(`/api/rentals/${id}/availability?month=1&year=2027`);
      assert.equal(response.status, 404);
      assert.equal(body.status, 'error');
    }
  });

  test('invalid id, month, year or time zone is 400', async () => {
    for (const path of [
      '/api/rentals/abc/availability?month=1&year=2027',
      '/api/rentals/0/availability?month=1&year=2027',
      '/api/rentals/50/availability?month=13&year=2027',
      '/api/rentals/50/availability?year=2027',
      '/api/rentals/50/availability?month=1&year=1999',
      '/api/rentals/50/availability?month=1&year=2027&timeZone=Mars/Base',
    ]) {
      const { response } = await get(path);
      assert.equal(response.status, 400, path);
    }
    assert.equal(calls.length, 0, 'no query for an invalid request');
  });

  test('a database outage is 503, other failures 500', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError('down', '5.22.0');
    assert.equal((await get('/api/rentals/50/availability?month=1&year=2027')).response.status, 503);
    failWith = new Error('boom');
    assert.equal((await get('/api/rentals/50/availability?month=1&year=2027')).response.status, 500);
  });
});

describe('GET /api/rentals/:id/reviews', () => {
  test('returns the provider\'s published reviews, newest first, without sign-in', async () => {
    const { response, body } = await get('/api/rentals/50/reviews');
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    assert.equal(body.data.total, 3, 'hidden review not counted');
    assert.deepEqual(body.data.reviews.map((r) => r.id), [2, 1, 4]);
    assert.deepEqual(body.data.reviews[0], {
      id: 2,
      rating: 4,
      comment: 'Comment 2',
      transactionType: 'MARKETPLACE',
      createdAt: '2026-12-01T00:00:00.000Z',
      reviewer: { avatarUrl: 'https://example.test/avatar.jpg', name: 'Reviewer 2', userType: 'STUDENT' },
    });
  });

  test('pages through provider reviews', async () => {
    const { body } = await get('/api/rentals/50/reviews?limit=2&offset=2');
    assert.deepEqual(body.data.reviews.map(r => r.id), [4]);
  });

  test('a reviewer without a profile is shown as "UniMart user"', async () => {
    const { body } = await get('/api/rentals/50/reviews');
    assert.deepEqual(body.data.reviews[2].reviewer, { avatarUrl: null, name: 'UniMart user', userType: null });
  });

  test('reveals no reviewer email, account, university or ids', async () => {
    const { body } = await get('/api/rentals/50/reviews');
    const text = JSON.stringify(body);
    for (const secret of ['@campus.ac.lk', 'hash', 'UoM', '"userId"', '"providerId"', '"user"']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
    const { args } = calls.find((c) => c.model === 'review.findMany');
    assert.deepEqual(args.select.user, { select: { userProfile: { select: { fullName: true, userType: true, profilePictureUrl: true } } } });
    assert.deepEqual(args.where, { providerId: 7, status: 'PUBLISHED' });
  });

  test('limit caps the list but not the total', async () => {
    const { body } = await get('/api/rentals/50/reviews?limit=1');
    assert.equal(body.data.total, 3);
    assert.deepEqual(body.data.reviews.map((r) => r.id), [2]);
    const { args } = calls.find((c) => c.model === 'review.findMany');
    assert.equal(args.take, 1);
  });

  test('default limit is 10', async () => {
    await get('/api/rentals/50/reviews');
    assert.equal(calls.find((c) => c.model === 'review.findMany').args.take, 10);
  });

  test('a provider without reviews gets an empty list', async () => {
    const { body } = await get('/api/rentals/53/reviews');
    assert.deepEqual(body.data, { total: 0, reviews: [] });
  });

  test('a listing that is not ACTIVE or does not exist is 404, and reviews are not read', async () => {
    for (const id of [52, 999]) {
      const { response } = await get(`/api/rentals/${id}/reviews`);
      assert.equal(response.status, 404);
    }
    assert.ok(!calls.some((c) => c.model.startsWith('review')));
  });

  test('invalid id or limit is 400', async () => {
    for (const path of ['/api/rentals/abc/reviews', '/api/rentals/0/reviews', '/api/rentals/50/reviews?limit=0', '/api/rentals/50/reviews?limit=21', '/api/rentals/50/reviews?limit=2.5', '/api/rentals/50/reviews?limit=1&limit=2']) {
      const { response } = await get(path);
      assert.equal(response.status, 400, path);
    }
    assert.equal(calls.length, 0);
  });

  test('a database outage is 503, other failures 500', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError('down', '5.22.0');
    assert.equal((await get('/api/rentals/50/reviews')).response.status, 503);
    failWith = new Error('boom');
    assert.equal((await get('/api/rentals/50/reviews')).response.status, 500);
  });
});
