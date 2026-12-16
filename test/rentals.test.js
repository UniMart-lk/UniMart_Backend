// Integration tests for GET /api/rentals (UNI-307 rental feed), GET /api/rentals/:id (rental details),
// POST /api/rentals (create a listing with its physical assets), PATCH /api/rentals/:id (update a listing),
// PATCH /api/rentals/:id/location (update the pickup location),
// POST /api/rentals/:id/assets (add assets to a listing), PATCH /api/rentals/:id/assets/:assetId (update one asset)
// and DELETE /api/rentals/:id/assets/:assetId (delete one asset).
// Runs the real Express app; the Prisma calls these routes make (rentalListing.findMany / findFirst, user.findUnique
// for authentication, and $transaction for creating, adding, updating and deleting) are replaced by in-memory stand-ins that follow Prisma's
// documented semantics, so no database is needed and nothing is written anywhere.
// Run: node --test test/rentals.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';

// ---------- in-memory rental_listings ----------
let rows = [];
let lastQuery = null;
let failWith = null;

function listing(id, overrides = {}) {
  const isVehicle = overrides.itemType !== 'EQUIPMENT';
  return {
    id,
    title: `Rental ${id}`,
    description: 'Long description that the feed must not send',
    condition: 'Good',
    rentalPrice: new Prisma.Decimal('1500.00'),
    rentalPeriod: 'DAILY',
    itemType: 'VEHICLE',
    status: 'ACTIVE',
    images: [
      { id: id * 10 + 1, imageUrl: `https://cdn.unimart.lk/r/${id}-old.jpg`, isPrimary: false },
      { id: id * 10 + 2, imageUrl: `https://cdn.unimart.lk/r/${id}-primary.jpg`, isPrimary: true },
    ],
    vehicleDetail: isVehicle
      ? {
          vehicleType: 'MOTORCYCLE',
          makeModel: 'Honda Dio',
          specifications: 'Long specifications that the feed must not send',
          pickupLocationName: 'Main Gate',
          latitude: new Prisma.Decimal('6.9022000'),
          longitude: new Prisma.Decimal('79.8612000'),
        }
      : null,
    ...overrides,
  };
}

const pick = (obj, select) =>
  Object.fromEntries(Object.entries(select).filter(([, v]) => v).map(([k, v]) => [k, v === true ? obj[k] : applyRelation(obj[k], v)]));

function applyRelation(value, spec) {
  if (value == null) return null;
  if (!Array.isArray(value)) return pick(value, spec.select);
  let list = [...value];
  for (const order of [...(spec.orderBy || [])].reverse()) {
    const [[field, dir]] = Object.entries(order);
    list.sort((a, b) => (a[field] === b[field] ? 0 : (a[field] > b[field] ? 1 : -1) * (dir === 'desc' ? -1 : 1)));
  }
  if (spec.take !== undefined) list = list.slice(0, spec.take);
  return list.map((item) => pick(item, spec.select));
}

// Prisma findMany for this model: filter, sort by id, cursor (+ skip), take, select
async function fakeFindMany(args) {
  lastQuery = args;
  if (failWith) throw failWith;
  let result = rows.filter((row) => {
    const where = args.where || {};
    if (where.status && !where.status.in?.includes(row.status) && row.status !== where.status) return false;
    if (where.id?.lt !== undefined && !(row.id < where.id.lt)) return false;
    return true;
  });
  const dir = args.orderBy?.id === 'asc' ? 1 : -1;
  result.sort((a, b) => (a.id - b.id) * dir);
  if (args.cursor) {
    // "Using a nonexistent cursor returns null" / "does not try to locate adjacent values" (Prisma docs)
    const cursorRow = rows.find((row) => row.id === args.cursor.id);
    if (!cursorRow) return [];
    // rows from the cursor's position onwards, in sort order
    result = result.filter((row) => (dir === -1 ? row.id <= cursorRow.id : row.id >= cursorRow.id));
  }
  if (args.skip) result = result.slice(args.skip);
  if (args.take !== undefined) result = result.slice(0, args.take);
  return result.map((row) => pick(row, args.select));
}

// Prisma findFirst for this model: the first row matching where (id, status), with select applied, or null
async function fakeFindFirst(args) {
  lastQuery = args;
  if (failWith) throw failWith;
  const where = args.where || {};
  const row = rows.find((r) => (where.id === undefined || r.id === where.id) && (where.status === undefined || where.status.in?.includes(r.status) || r.status === where.status));
  return row ? pick(row, args.select) : null;
}

// A listing row with every relation the details endpoint reads, plus private columns it must never return
function detailListing(id, overrides = {}) {
  const base = listing(id, overrides);
  return {
    ...base,
    providerId: 7,
    categoryId: 1,
    createdAt: new Date('2026-11-01T08:00:00.000Z'),
    updatedAt: new Date('2026-11-10T09:30:00.000Z'),
    category: { id: 1, name: 'Vehicles', slug: 'vehicles', type: 'RENTAL', description: 'Motorcycles, Bicycles, Cars', isActive: true },
    provider: {
      id: 7,
      userId: 42,
      providerType: 'STUDENT_PROVIDER',
      displayName: 'Campus Rides',
      description: 'Private profile text',
      verificationStatus: 'VERIFIED',
      verificationDocUrl: 'https://private.unimart.lk/docs/student-id.pdf',
      rejectionReason: 'internal admin note',
      overallRating: new Prisma.Decimal('4.50'),
      totalReviews: 12,
      createdAt: new Date('2025-01-15T00:00:00.000Z'),
      user: { id: 42, email: 'owner@campus.ac.lk', passwordHash: '$2b$10$secret' },
    },
    equipmentDetail: null,
    assets: [
      { id: 503, rentalListingId: id, assetIdentifier: 'Bike 03', status: 'MAINTENANCE', notes: 'Brake service', createdAt: new Date('2026-11-03T10:00:00.000Z'), bookings: [] },
      { id: 501, rentalListingId: id, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: null, createdAt: new Date('2026-11-01T10:00:00.000Z'), bookings: [] },
      { id: 502, rentalListingId: id, assetIdentifier: 'Bike 02', status: 'RENTED', notes: 'Basket fitted', createdAt: new Date('2026-11-02T10:00:00.000Z'), bookings: [] },
    ],
    ...overrides,
  };
}

// ---------- in-memory users, categories and providers (for POST /api/rentals) ----------
// Provider 7 carries private columns that must never appear in a response
const providers = {
  7: {
    id: 7,
    userId: 1,
    providerType: 'STUDENT_PROVIDER',
    displayName: 'Campus Rides',
    description: 'Private profile text',
    verificationStatus: 'PENDING',
    verificationDocUrl: 'https://private.unimart.lk/docs/student-id.pdf',
    rejectionReason: 'internal admin note',
    overallRating: new Prisma.Decimal('0.00'),
    totalReviews: 0,
  },
  // A second provider, who owns none of the test listings (for ownership checks)
  8: {
    id: 8,
    userId: 4,
    providerType: 'EXTERNAL_PROVIDER',
    displayName: 'Town Rentals',
    description: 'Private profile text',
    verificationStatus: 'VERIFIED',
    verificationDocUrl: null,
    rejectionReason: null,
    overallRating: new Prisma.Decimal('4.00'),
    totalReviews: 3,
  },
};
const users = {
  1: { id: 1, email: 'provider@campus.ac.lk', passwordHash: '$2b$10$secret', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[7] },
  2: { id: 2, email: 'renter@campus.ac.lk', passwordHash: '$2b$10$secret', role: 'USER', status: 'ACTIVE', userProfile: null, providerProfile: null },
  3: { id: 3, email: 'suspended@campus.ac.lk', passwordHash: '$2b$10$secret', role: 'PROVIDER', status: 'SUSPENDED', userProfile: null, providerProfile: providers[7] },
  4: { id: 4, email: 'other@town.lk', passwordHash: '$2b$10$secret', role: 'PROVIDER', status: 'ACTIVE', userProfile: null, providerProfile: providers[8] },
};
const categories = [
  { id: 1, name: 'Vehicles', slug: 'vehicles', type: 'RENTAL', isActive: true },
  { id: 2, name: 'Event & Camping Equipment', slug: 'equipment', type: 'RENTAL', isActive: true },
  { id: 3, name: 'Books', slug: 'books', type: 'MARKETPLACE', isActive: true },
  { id: 4, name: 'Old rentals', slug: 'old-rentals', type: 'RENTAL', isActive: false },
];

// What authenticate looks up: the user with their profiles
async function fakeUserFindUnique(args) {
  return users[args.where.id] ?? null;
}

// ---------- in-memory interactive transaction ----------
// Like Prisma's $transaction(fn): fn gets a client whose writes only become visible (in `rows`) if fn resolves.
// If fn throws, everything it wrote is discarded and the error is passed on. The tx client has only the methods
// the create, update and asset flows should use, so any other call fails the test.
let transactionCalls = 0;
let txLog = [];
let lastCreateData = null;
let lastCreateManyData = null;
let failTransactionStartWith = null;
let failAssetsWith = null;
let lastUpdateArgs = null;
let failAssetUpdateWith = null;
let failAssetDeleteWith = null;
let lastListingUpdateArgs = null;
let failListingUpdateWith = null;
// in-memory rental_bookings: { id, rentalListingId, rentalAssetId, status }
let bookings = [];
let nextListingId = 1000;
let nextAssetId = 9000;
const NOW = new Date('2026-12-05T09:00:00.000Z');

async function fakeTransaction(fn) {
  transactionCalls++;
  if (failTransactionStartWith) throw failTransactionStartWith;
  const staged = [...rows];
  let stagedBookings = bookings;
  const tx = {
    rentalBooking: {
      async count({ where }) {
        txLog.push('rentalBooking.count');
        return stagedBookings.filter((booking) => booking.rentalAssetId === where.rentalAssetId).length;
      },
    },
    category: {
      async findUnique({ where, select }) {
        txLog.push('category.findUnique');
        const category = categories.find((c) => c.id === where.id);
        return category ? pick(category, select) : null;
      },
    },
    rentalListing: {
      async create({ data, select }) {
        txLog.push('rentalListing.create');
        lastCreateData = data;
        const vehicle = data.vehicleDetail?.create;
        const row = {
          id: nextListingId++,
          providerId: data.providerId,
          categoryId: data.categoryId,
          title: data.title,
          description: data.description,
          condition: data.condition,
          rentalPrice: new Prisma.Decimal(data.rentalPrice),
          rentalPeriod: data.rentalPeriod ?? 'DAILY',
          itemType: data.itemType,
          status: data.status ?? 'ACTIVE', // schema default
          createdAt: NOW,
          updatedAt: NOW,
          images: [],
          category: categories.find((c) => c.id === data.categoryId),
          provider: providers[data.providerId],
          vehicleDetail: vehicle
            ? { ...vehicle, latitude: new Prisma.Decimal(vehicle.latitude), longitude: new Prisma.Decimal(vehicle.longitude) }
            : null,
          equipmentDetail: data.equipmentDetail?.create ?? null,
          assets: [],
        };
        staged.push(row);
        return pick(row, select);
      },
      // where: { id }; scalar fields plus nested vehicleDetail / equipmentDetail { update }, applied to a copy
      async update({ where, data, select }) {
        txLog.push('rentalListing.update');
        lastListingUpdateArgs = { where, data };
        if (failListingUpdateWith) throw failListingUpdateWith;
        const index = staged.findIndex((r) => r.id === where.id);
        const notFound = () => new Prisma.PrismaClientKnownRequestError('Record to update not found.', { code: 'P2025', clientVersion: '6.0.0' });
        if (index === -1) throw notFound();
        const { vehicleDetail, equipmentDetail, ...scalars } = data;
        const row = { ...staged[index], ...scalars, updatedAt: NOW };
        if (scalars.rentalPrice !== undefined) row.rentalPrice = new Prisma.Decimal(scalars.rentalPrice);
        if (scalars.categoryId !== undefined) row.category = categories.find((c) => c.id === scalars.categoryId);
        if (vehicleDetail) {
          if (!row.vehicleDetail) throw notFound();
          row.vehicleDetail = { ...row.vehicleDetail, ...vehicleDetail.update };
        }
        if (equipmentDetail) {
          if (!row.equipmentDetail) throw notFound();
          row.equipmentDetail = { ...row.equipmentDetail, ...equipmentDetail.update };
        }
        staged[index] = row;
        return pick(row, select);
      },
      async findUnique({ where, select }) {
        txLog.push('rentalListing.findUnique');
        const row = staged.find((r) => r.id === where.id);
        return row ? pick(row, select) : null;
      },
    },
    rentalAsset: {
      async createMany({ data }) {
        txLog.push('rentalAsset.createMany');
        lastCreateManyData = data;
        if (failAssetsWith) throw failAssetsWith;
        for (const asset of data) {
          // Copy the listing before changing it, so a rolled-back transaction leaves the stored listing untouched
          const index = staged.findIndex((r) => r.id === asset.rentalListingId);
          const row = staged[index];
          staged[index] = {
            ...row,
            assets: [...row.assets, { id: nextAssetId++, status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [], ...asset }],
          };
        }
        return { count: data.length };
      },
      // where: rentalListingId and optionally id: { notIn } or id: { not }; orderBy id; select
      async findMany({ where, select, orderBy }) {
        txLog.push('rentalAsset.findMany');
        const row = staged.find((r) => r.id === where.rentalListingId);
        let list = (row?.assets ?? [])
          .filter((asset) => !where.id?.notIn || !where.id.notIn.includes(asset.id))
          .filter((asset) => where.id?.not === undefined || asset.id !== where.id.not);
        if (orderBy) list = [...list].sort((a, b) => a.id - b.id);
        return list.map((asset) => pick(asset, select));
      },
      // where: id and rentalListingId; the first match with select applied, or null
      async findFirst({ where, select }) {
        txLog.push('rentalAsset.findFirst');
        const row = staged.find((r) => r.id === where.rentalListingId);
        const asset = row?.assets.find((a) => a.id === where.id);
        return asset ? pick(asset, select) : null;
      },
      // where: { id }; changes the asset (copying its listing first, so a rollback leaves the stored one untouched)
      async update({ where, data, select }) {
        txLog.push('rentalAsset.update');
        lastUpdateArgs = { where, data };
        if (failAssetUpdateWith) throw failAssetUpdateWith;
        const index = staged.findIndex((r) => r.assets.some((a) => a.id === where.id));
        if (index === -1) {
          throw new Prisma.PrismaClientKnownRequestError('Record to update not found.', { code: 'P2025', clientVersion: '6.0.0' });
        }
        const updated = { ...staged[index].assets.find((a) => a.id === where.id), ...data };
        staged[index] = { ...staged[index], assets: staged[index].assets.map((a) => (a.id === where.id ? updated : a)) };
        return pick(updated, select);
      },
      async count({ where }) {
        txLog.push('rentalAsset.count');
        return staged.find((r) => r.id === where.rentalListingId)?.assets.length ?? 0;
      },
      // where: { id }; removes the asset and, like the schema's onDelete: SetNull, unlinks its bookings
      async delete({ where, select }) {
        txLog.push('rentalAsset.delete');
        if (failAssetDeleteWith) throw failAssetDeleteWith;
        const index = staged.findIndex((r) => r.assets.some((a) => a.id === where.id));
        if (index === -1) {
          throw new Prisma.PrismaClientKnownRequestError('Record to delete does not exist.', { code: 'P2025', clientVersion: '6.0.0' });
        }
        const removed = staged[index].assets.find((a) => a.id === where.id);
        staged[index] = { ...staged[index], assets: staged[index].assets.filter((a) => a.id !== where.id) };
        stagedBookings = stagedBookings.map((b) => (b.rentalAssetId === where.id ? { ...b, rentalAssetId: null } : b));
        return pick(removed, select);
      },
    },
  };
  const result = await fn(tx); // throws -> staged writes are dropped
  rows = staged; // commit
  bookings = stagedBookings;
  return result;
}

// ---------- server ----------
let server;
let baseUrl;
let originalFindMany;
let originalFindFirst;
let originalUserFindUnique;
let originalTransaction;
const originalConsoleError = console.error;

before(async () => {
  originalFindMany = prisma.rentalListing.findMany;
  originalFindFirst = prisma.rentalListing.findFirst;
  originalUserFindUnique = prisma.user.findUnique;
  originalTransaction = prisma.$transaction;
  prisma.rentalListing.findMany = fakeFindMany;
  prisma.rentalListing.findFirst = fakeFindFirst;
  prisma.user.findUnique = fakeUserFindUnique;
  prisma.$transaction = fakeTransaction;
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  prisma.rentalListing.findMany = originalFindMany;
  prisma.rentalListing.findFirst = originalFindFirst;
  prisma.user.findUnique = originalUserFindUnique;
  prisma.$transaction = originalTransaction;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

beforeEach(() => {
  rows = Array.from({ length: 45 }, (_, i) => listing(i + 1));
  lastQuery = null;
  failWith = null;
  transactionCalls = 0;
  txLog = [];
  lastCreateData = null;
  lastCreateManyData = null;
  failTransactionStartWith = null;
  failAssetsWith = null;
  lastUpdateArgs = null;
  failAssetUpdateWith = null;
  failAssetDeleteWith = null;
  lastListingUpdateArgs = null;
  failListingUpdateWith = null;
  bookings = [];
  nextListingId = 1000;
  nextAssetId = 9000;
  console.error = originalConsoleError;
});

const get = async (path, headers = {}) => {
  const response = await fetch(`${baseUrl}${path}`, { headers });
  return { response, body: await response.json() };
};
const ids = (body) => body.data.rentals.map((r) => r.id);
const activeIdsNewestFirst = () => rows.filter((row) => row.status === 'ACTIVE').map((row) => row.id).sort((a, b) => b - a);

// Follow nextCursor from the first page to the end, like the app does. `beforeNextPage` can change the data
// between requests (it gets the cursor about to be requested). Returns every id seen and every nextCursor.
async function walkAllPages(limit, beforeNextPage = () => {}) {
  const seen = [];
  const cursors = [];
  let cursor = null;
  for (let page = 0; page < 100; page++) {      // guard against an endless loop; limit=1 needs 45 pages
    const { response, body } = await get(`/api/rentals?limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(response.status, 200);
    const pageIds = ids(body);
    assert.ok(pageIds.length <= limit, 'page not larger than limit');
    assert.deepEqual(pageIds, [...pageIds].sort((a, b) => b - a), 'newest first within the page');
    if (seen.length && pageIds.length) assert.ok(pageIds[0] < seen[seen.length - 1], 'every page is older than the one before');
    seen.push(...pageIds);
    cursor = body.data.nextCursor;
    cursors.push(cursor);
    if (cursor === null) return { seen, cursors };
    assert.equal(cursor, pageIds[pageIds.length - 1], 'nextCursor is the last id on the page');
    await beforeNextPage(cursor);
  }
  throw new Error('pagination did not end');
}

// No rental missing, none repeated
function assertEveryRentalOnce(seen, expected) {
  assert.equal(new Set(seen).size, seen.length, `duplicates: ${seen.filter((id, i) => seen.indexOf(id) !== i)}`);
  assert.deepEqual(seen, expected, `missing: ${expected.filter((id) => !seen.includes(id))}`);
}

// ---------- response structure ----------
describe('GET /api/rentals response', () => {
  test('wraps the page in { status: "success", data: { rentals, nextCursor } }', async () => {
    const { response, body } = await get('/api/rentals');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.deepEqual(Object.keys(body).sort(), ['data', 'status']);
    assert.equal(body.status, 'success');
    assert.deepEqual(Object.keys(body.data).sort(), ['nextCursor', 'rentals']);
    assert.ok(Array.isArray(body.data.rentals));
  });

  test('each rental has exactly the fields the app uses, with numbers for price and coordinates', async () => {
    const { body } = await get('/api/rentals?limit=1');
    const [rental] = body.data.rentals;
    assert.deepEqual(Object.keys(rental).sort(), ['condition', 'id', 'itemType', 'primaryImageUrl', 'rentalPeriod', 'rentalPrice', 'status', 'title', 'vehicle']);
    assert.deepEqual(rental, {
      id: 45, title: 'Rental 45', condition: 'Good', rentalPrice: 1500, rentalPeriod: 'DAILY', itemType: 'VEHICLE', status: 'ACTIVE',
      primaryImageUrl: 'https://cdn.unimart.lk/r/45-primary.jpg',
      vehicle: { vehicleType: 'MOTORCYCLE', makeModel: 'Honda Dio', pickupLocationName: 'Main Gate', latitude: 6.9022, longitude: 79.8612 },
    });
  });

  test('large text fields are not selected (description, specifications)', async () => {
    await get('/api/rentals');
    assert.equal(lastQuery.select.description, undefined);
    assert.equal(lastQuery.select.vehicleDetail.select.specifications, undefined);
    assert.deepEqual(lastQuery.select.images, { select: { imageUrl: true }, orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }], take: 1 });
  });

  test('only ACTIVE listings, newest first', async () => {
    rows[44] = listing(45, { status: 'INACTIVE' });
    rows[43] = listing(44, { status: 'RENTED' });
    const { body } = await get('/api/rentals?limit=3');
    assert.deepEqual(ids(body), [43, 42, 41]);
    assert.deepEqual(lastQuery.where.status, { in: ['ACTIVE', 'BOOKED'] });
  });

  test('coordinates are finite numbers within range; equipment rentals have vehicle: null', async () => {
    rows[44] = listing(45, { itemType: 'EQUIPMENT' });
    rows[43] = listing(44, { vehicleDetail: { ...listing(44).vehicleDetail, latitude: new Prisma.Decimal('-33.8688000'), longitude: new Prisma.Decimal('151.2093000') } });
    const { body } = await get('/api/rentals?limit=3');
    assert.equal(body.data.rentals[0].vehicle, null);
    for (const rental of body.data.rentals.slice(1)) {
      const { latitude, longitude } = rental.vehicle;
      assert.equal(typeof latitude, 'number');
      assert.equal(typeof longitude, 'number');
      assert.ok(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180);
    }
    assert.deepEqual([body.data.rentals[1].vehicle.latitude, body.data.rentals[1].vehicle.longitude], [-33.8688, 151.2093]);
  });

  test('image: primary image first, otherwise the oldest image, otherwise null', async () => {
    rows[44] = listing(45);                                             // has a primary image
    rows[43] = listing(44, { images: [{ id: 2, imageUrl: 'https://cdn.unimart.lk/r/b.jpg', isPrimary: false }, { id: 1, imageUrl: 'https://cdn.unimart.lk/r/a.jpg', isPrimary: false }] });
    rows[42] = listing(43, { images: [] });
    const { body } = await get('/api/rentals?limit=3');
    assert.deepEqual(body.data.rentals.map((r) => r.primaryImageUrl), ['https://cdn.unimart.lk/r/45-primary.jpg', 'https://cdn.unimart.lk/r/a.jpg', null]);
  });

  test('prices with cents stay exact numbers', async () => {
    rows[44] = listing(45, { rentalPrice: new Prisma.Decimal('1234.50') });
    const { body } = await get('/api/rentals?limit=1');
    assert.equal(body.data.rentals[0].rentalPrice, 1234.5);
  });
});

// ---------- limit ----------
describe('limit parameter', () => {
  test('defaults to 20 and asks the database for one extra row', async () => {
    const { body } = await get('/api/rentals');
    assert.equal(body.data.rentals.length, 20);
    assert.equal(lastQuery.take, 21);
  });

  test('accepts 1 and 50', async () => {
    assert.equal((await get('/api/rentals?limit=1')).body.data.rentals.length, 1);
    assert.equal((await get('/api/rentals?limit=50')).body.data.rentals.length, 45);
  });

  for (const bad of ['0', '51', '-1', '1.5', 'abc', '', '20&limit=30']) {
    test(`rejects limit=${bad} with 400`, async () => {
      const { response, body } = await get(`/api/rentals?limit=${bad}`);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'limit must be a whole number between 1 and 50.' });
      assert.equal(lastQuery, null, 'database not queried');
    });
  }
});

// ---------- cursor pagination ----------
describe('cursor pagination', () => {
  test('pages follow nextCursor without gaps or duplicates, and the last page has nextCursor: null', async () => {
    const { seen, cursors } = await walkAllPages(20);
    assert.deepEqual(cursors, [26, 6, null], 'nextCursor values across pages');
    assertEveryRentalOnce(seen, Array.from({ length: 45 }, (_, i) => 45 - i));
  });

  for (const limit of [1, 7, 44, 45, 50]) {
    test(`walking every page with limit=${limit} returns each rental exactly once`, async () => {
      const { seen, cursors } = await walkAllPages(limit);
      // another page is reported only when more than `limit` rentals remain, so no empty trailing page
      assert.equal(cursors.length, Math.ceil(45 / limit), 'number of pages');
      assertEveryRentalOnce(seen, activeIdsNewestFirst());
    });
  }

  test('inactive rentals mixed in are never returned and never break the walk', async () => {
    rows = rows.map((row) => (row.id % 4 === 0 ? { ...row, status: 'INACTIVE' } : row));
    const { seen } = await walkAllPages(10);
    assertEveryRentalOnce(seen, activeIdsNewestFirst());
    assert.ok(seen.every((id) => id % 4 !== 0));
  });

  test('a page that exactly fills the limit with nothing after it has nextCursor: null', async () => {
    rows = Array.from({ length: 20 }, (_, i) => listing(i + 1));
    const { body } = await get('/api/rentals?limit=20');
    assert.equal(body.data.rentals.length, 20);
    assert.equal(body.data.nextCursor, null);
  });

  test('empty results: rentals [] and nextCursor null', async () => {
    rows = [];
    const { response, body } = await get('/api/rentals');
    assert.equal(response.status, 200);
    assert.deepEqual(body, { status: 'success', data: { rentals: [], nextCursor: null } });
  });

  test('the cursor becomes an "older than" id filter (no Prisma cursor/skip)', async () => {
    const { response, body } = await get('/api/rentals?limit=5&cursor=30');
    assert.equal(response.status, 200);
    assert.deepEqual(ids(body), [29, 28, 27, 26, 25]);
    assert.deepEqual(lastQuery.where, { status: { in: ['ACTIVE', 'BOOKED'] }, id: { lt: 30 } });
    assert.equal(lastQuery.cursor, undefined);
    assert.equal(lastQuery.skip, undefined);
    assert.deepEqual((await get('/api/rentals?limit=5')).body.data.rentals.length, 5);
    assert.deepEqual(lastQuery.where, { status: { in: ['ACTIVE', 'BOOKED'] } }, 'first page has no id filter');
  });

  test('cursor past the oldest rental returns an empty last page', async () => {
    const { body } = await get('/api/rentals?cursor=1');
    assert.deepEqual(body.data, { rentals: [], nextCursor: null });
  });

  test('the next page still loads if the cursor rental was deleted meanwhile', async () => {
    const first = (await get('/api/rentals?limit=20')).body.data;        // nextCursor = 26
    rows = rows.filter((row) => row.id !== first.nextCursor);              // provider deletes listing 26
    const { body } = await get(`/api/rentals?limit=20&cursor=${first.nextCursor}`);
    assert.deepEqual(ids(body), Array.from({ length: 20 }, (_, i) => 25 - i), 'continues with 25..6');
    assert.equal(body.data.nextCursor, 6);
  });

  test('deleted cursor rental: walking all pages returns every remaining rental once, with correct cursors', async () => {
    const { seen, cursors } = await walkAllPages(20, (cursor) => {
      if (cursor === 26) rows = rows.filter((row) => row.id !== 26);      // deleted after page 1 was shown
    });
    assert.deepEqual(cursors, [26, 6, null]);
    // 26 was already shown on page 1 before it was deleted; every other rental appears once
    assertEveryRentalOnce(seen, Array.from({ length: 45 }, (_, i) => 45 - i));
  });

  test('cursor rental deleted before EVERY page: nothing missing or repeated among the rest', async () => {
    const deleted = [];
    const { seen, cursors } = await walkAllPages(10, (cursor) => {
      rows = rows.filter((row) => row.id !== cursor);
      deleted.push(cursor);
    });
    assert.deepEqual(cursors, [36, 26, 16, 6, null]);
    assert.deepEqual(deleted, [36, 26, 16, 6]);
    assertEveryRentalOnce(seen, Array.from({ length: 45 }, (_, i) => 45 - i));
  });

  test('no rental is skipped if the cursor rental stopped being ACTIVE meanwhile', async () => {
    const first = (await get('/api/rentals?limit=20')).body.data;        // nextCursor = 26
    rows = rows.map((row) => (row.id === first.nextCursor ? { ...row, status: 'RENTED' } : row));
    const { body } = await get(`/api/rentals?limit=20&cursor=${first.nextCursor}`);
    assert.equal(ids(body)[0], 25, 'rental 25 is not skipped');
    assert.equal(body.data.rentals.length, 20);
    assert.equal(body.data.nextCursor, 6);
  });

  test('cursor rental no longer ACTIVE: walking all pages misses nothing and repeats nothing', async () => {
    const { seen, cursors } = await walkAllPages(20, (cursor) => {
      rows = rows.map((row) => (row.id === cursor ? { ...row, status: 'RENTED' } : row));   // each cursor gets rented
    });
    assert.deepEqual(cursors, [26, 6, null]);
    assertEveryRentalOnce(seen, Array.from({ length: 45 }, (_, i) => 45 - i));
  });

  test('a rental further down becoming inactive or deleted mid-walk is simply not shown', async () => {
    const { seen } = await walkAllPages(20, (cursor) => {
      if (cursor === 26) {
        rows = rows.filter((row) => row.id !== 10).map((row) => (row.id === 15 ? { ...row, status: 'INACTIVE' } : row));
      }
    });
    assertEveryRentalOnce(seen, Array.from({ length: 45 }, (_, i) => 45 - i).filter((id) => id !== 10 && id !== 15));
  });

  test('rentals added at the top while paging do not shift or repeat older pages', async () => {
    const first = (await get('/api/rentals?limit=20')).body.data;
    rows.push(listing(46), listing(47));
    const { body } = await get(`/api/rentals?limit=20&cursor=${first.nextCursor}`);
    assert.deepEqual(ids(body), Array.from({ length: 20 }, (_, i) => 25 - i));
  });

  for (const bad of ['0', '-5', '1.5', 'abc', '']) {
    test(`rejects cursor=${bad} with 400`, async () => {
      const { response, body } = await get(`/api/rentals?cursor=${encodeURIComponent(bad)}`);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'cursor must be a positive whole number.' });
      assert.equal(lastQuery, null, 'database not queried');
    });
  }
});

// ---------- errors ----------
describe('errors', () => {
  test('database unreachable -> 503 with a friendly message', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError("Can't reach database server at `localhost:3306`", '5.22.0');
    const { response, body } = await get('/api/rentals');
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('any other failure -> 500 without leaking details', async () => {
    console.error = () => {};
    failWith = new Error('SELECT ... secret table detail');
    const { response, body } = await get('/api/rentals');
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while loading rentals' });
  });
});

// ---------- what the app sends and reads ----------
describe('frontend contract', () => {
  test('the app\'s requests (/api + /rentals?limit=20[&cursor=N]) hit this endpoint', async () => {
    const first = await get('/api/rentals?limit=20');
    assert.equal(first.response.status, 200);
    const next = await get(`/api/rentals?limit=20&cursor=${first.body.data.nextCursor}`);
    assert.equal(next.response.status, 200);
  });

  test('works with the headers the app sends (JSON content type, bearer token) and allows CORS', async () => {
    const { response } = await get('/api/rentals', { 'Content-Type': 'application/json', Authorization: 'Bearer test-token', Origin: 'http://localhost:8081' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
  });

  test('nextCursor is always a positive whole number or null (what the app accepts)', async () => {
    for (const path of ['/api/rentals?limit=7', '/api/rentals?limit=50', '/api/rentals?cursor=3']) {
      const { nextCursor } = (await get(path)).body.data;
      assert.ok(nextCursor === null || (Number.isInteger(nextCursor) && nextCursor > 0), `${path}: ${nextCursor}`);
    }
  });

  test('responses are gzip-compressed when the client accepts it', async () => {
    const { response } = await get('/api/rentals?limit=20', { 'Accept-Encoding': 'gzip' });
    assert.equal(response.headers.get('content-encoding'), 'gzip');
  });
});

// ---------- GET /api/rentals/:id ----------
describe('GET /api/rentals/:id', () => {
  const expectedDetail = {
    id: 12,
    title: 'Rental 12',
    description: 'Long description that the feed must not send',
    condition: 'Good',
    rentalPrice: 1500,
    rentalPeriod: 'DAILY',
    itemType: 'VEHICLE',
    status: 'ACTIVE',
    createdAt: '2026-11-01T08:00:00.000Z',
    updatedAt: '2026-11-10T09:30:00.000Z',
    primaryImageUrl: 'https://cdn.unimart.lk/r/12-primary.jpg',
    images: [
      { id: 122, imageUrl: 'https://cdn.unimart.lk/r/12-primary.jpg', isPrimary: true },
      { id: 121, imageUrl: 'https://cdn.unimart.lk/r/12-old.jpg', isPrimary: false },
    ],
    category: { id: 1, name: 'Vehicles', slug: 'vehicles' },
    provider: { id: 7, displayName: 'Campus Rides', providerType: 'STUDENT_PROVIDER', verificationStatus: 'VERIFIED', overallRating: 4.5, totalReviews: 12, createdAt: '2025-01-15T00:00:00.000Z' },
    vehicle: {
      vehicleType: 'MOTORCYCLE',
      makeModel: 'Honda Dio',
      specifications: 'Long specifications that the feed must not send',
      pickupLocationName: 'Main Gate',
      latitude: 6.9022,
      longitude: 79.8612,
    },
    equipment: null,
    assets: [
      { id: 501, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: null, createdAt: '2026-11-01T10:00:00.000Z' },
      { id: 502, assetIdentifier: 'Bike 02', status: 'RENTED', notes: 'Basket fitted', createdAt: '2026-11-02T10:00:00.000Z' },
      { id: 503, assetIdentifier: 'Bike 03', status: 'MAINTENANCE', notes: 'Brake service', createdAt: '2026-11-03T10:00:00.000Z' },
    ],
  };

  beforeEach(() => {
    rows = [detailListing(11), detailListing(12), detailListing(13)];
  });

  test('valid ID returns the complete rental in { status: "success", data }', async () => {
    const { response, body } = await get('/api/rentals/12');
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /application\/json/);
    assert.deepEqual(Object.keys(body).sort(), ['data', 'status']);
    assert.equal(body.status, 'success');
    assert.deepEqual(body.data, { ...expectedDetail, securityDeposit: null });
  });

  test('queries one ACTIVE listing by id with findFirst', async () => {
    await get('/api/rentals/12');
    assert.deepEqual(lastQuery.where, { id: 12, status: { in: ['ACTIVE', 'BOOKED'] } });
    assert.equal(lastQuery.where.id, 12, 'id passed as a number');
  });

  test('physical assets: every status, ordered by id, with id, identifier, status, notes and createdAt only', async () => {
    rows = [detailListing(12, {
      assets: [
        { id: 9, rentalListingId: 12, assetIdentifier: 'Bike 09', status: 'RETIRED', notes: null, createdAt: new Date('2026-10-01T00:00:00.000Z') },
        { id: 4, rentalListingId: 12, assetIdentifier: 'Bike 04', status: 'AVAILABLE', notes: 'New tyres', createdAt: new Date('2026-10-02T00:00:00.000Z') },
        { id: 6, rentalListingId: 12, assetIdentifier: 'Bike 06', status: 'RENTED', notes: null, createdAt: new Date('2026-10-03T00:00:00.000Z') },
        { id: 5, rentalListingId: 12, assetIdentifier: 'Bike 05', status: 'MAINTENANCE', notes: 'Chain', createdAt: new Date('2026-10-04T00:00:00.000Z') },
      ],
    })];
    const { body } = await get('/api/rentals/12');
    assert.deepEqual(body.data.assets.map((a) => a.id), [4, 5, 6, 9]);
    assert.deepEqual(body.data.assets.map((a) => a.status), ['AVAILABLE', 'MAINTENANCE', 'RENTED', 'RETIRED']);
    for (const asset of body.data.assets) {
      assert.deepEqual(Object.keys(asset).sort(), ['assetIdentifier', 'createdAt', 'id', 'notes', 'status']);
    }
    assert.equal(body.data.assets[0].notes, 'New tyres');
    assert.equal(body.data.assets[3].notes, null);
    assert.equal(body.data.assets[0].createdAt, '2026-10-02T00:00:00.000Z');
  });

  test('a rental with no physical assets returns assets: []', async () => {
    rows = [detailListing(12, { assets: [] })];
    const { response, body } = await get('/api/rentals/12');
    assert.equal(response.status, 200);
    assert.deepEqual(body.data.assets, []);
  });

  test('Decimal values become numbers: coordinates, price and provider rating', async () => {
    rows = [detailListing(12, {
      rentalPrice: new Prisma.Decimal('1234.50'),
      vehicleDetail: { ...listing(12).vehicleDetail, latitude: new Prisma.Decimal('-33.8688000'), longitude: new Prisma.Decimal('151.2093000') },
    })];
    const { body } = await get('/api/rentals/12');
    const { latitude, longitude } = body.data.vehicle;
    assert.equal(typeof latitude, 'number');
    assert.equal(typeof longitude, 'number');
    assert.deepEqual([latitude, longitude], [-33.8688, 151.2093]);
    assert.equal(body.data.rentalPrice, 1234.5);
    assert.equal(body.data.provider.overallRating, 4.5);
  });

  test('uses "vehicle" and "equipment" in the response, never the Prisma relation names', async () => {
    const { body } = await get('/api/rentals/12');
    assert.ok('vehicle' in body.data && 'equipment' in body.data);
    assert.equal(body.data.vehicleDetail, undefined);
    assert.equal(body.data.equipmentDetail, undefined);
  });

  test('equipment rental: equipment details returned, vehicle: null', async () => {
    rows = [detailListing(14, {
      itemType: 'EQUIPMENT',
      equipmentDetail: { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' },
    })];
    const { body } = await get('/api/rentals/14');
    assert.equal(body.data.vehicle, null);
    assert.deepEqual(body.data.equipment, { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' });
  });

  test('images: primary first, then oldest; none -> images [] and primaryImageUrl null', async () => {
    rows = [detailListing(12), detailListing(15, { images: [] })];
    assert.deepEqual((await get('/api/rentals/12')).body.data.images.map((i) => i.id), [122, 121]);
    const { body } = await get('/api/rentals/15');
    assert.deepEqual(body.data.images, []);
    assert.equal(body.data.primaryImageUrl, null);
  });

  test('never exposes provider account data, private provider fields or internal ids', async () => {
    const { body } = await get('/api/rentals/12');
    const text = JSON.stringify(body);
    for (const secret of ['passwordHash', '$2b$10$secret', 'owner@campus.ac.lk', 'student-id.pdf', 'internal admin note', 'Private profile text', '"userId"', '"providerId"', '"categoryId"', '"rentalListingId"', '"bookings"']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
    assert.deepEqual(Object.keys(lastQuery.select.provider.select).sort(), ['createdAt', 'displayName', 'id', 'overallRating', 'providerType', 'totalReviews', 'verificationStatus']);
    assert.equal(lastQuery.select.provider.select.user, undefined, 'user account not even selected');
  });

  for (const bad of ['abc', '0', '-1', '1.5', '1e3', '0x1A', '%205', '12abc', '2147483648', '99999999999999999999']) {
    test(`invalid ID "${bad}" -> 400 and the database is not queried`, async () => {
      const { response, body } = await get(`/api/rentals/${bad}`);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assert.equal(lastQuery, null, 'database not queried');
    });
  }

  test('largest 32-bit id is accepted and simply not found', async () => {
    const { response } = await get('/api/rentals/2147483647');
    assert.equal(response.status, 404);
    assert.equal(lastQuery.where.id, 2147483647);
  });

  test('nonexistent rental -> 404', async () => {
    const { response, body } = await get('/api/rentals/999');
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
  });

  for (const status of ['INACTIVE', 'DEACTIVATED']) {
    test(`${status} rental -> 404, the same response as a missing one`, async () => {
      rows = [detailListing(12, { status })];
      const { response, body } = await get('/api/rentals/12');
      assert.equal(response.status, 404);
      assert.deepEqual(body, { status: 'error', message: 'Rental with ID 12 was not found.' });
    });
  }

  test('database unreachable -> 503 without connection details', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError("Can't reach database server at `gateway01.example.tidbcloud.com:4000`", '5.22.0');
    const { response, body } = await get('/api/rentals/12');
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
    assert.ok(!JSON.stringify(body).includes('tidbcloud'));
  });

  test('unexpected error -> 500 without leaking details', async () => {
    console.error = () => {};
    failWith = new Error('SELECT ... secret table detail');
    const { response, body } = await get('/api/rentals/12');
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while loading the rental' });
  });

  test('the feed route is unchanged: /api/rentals still returns the page shape', async () => {
    const { response, body } = await get('/api/rentals?limit=2');
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(body.data).sort(), ['nextCursor', 'rentals']);
    assert.deepEqual(ids(body), [13, 12]);
  });
});

// ---------- POST /api/rentals ----------
describe('POST /api/rentals', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const post = async (body, { token = tokenFor(1), headers = {} } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    return { response, body: await response.json() };
  };

  // What the app's create form sends, plus a category
  const validBody = () => ({
    title: 'Honda bikes for rent',
    description: 'Three scooters, helmets included',
    condition: 'Good',
    rentalPrice: 1500,
    rentalPeriod: 'DAILY',
    itemType: 'VEHICLE',
    categoryId: 1,
    vehicle: {
      vehicleType: 'MOTORCYCLE',
      makeModel: 'Honda Dio 110cc',
      specifications: null,
      pickupLocationName: 'Sabaragamuwa Uni Main Gate',
      latitude: 6.7146683,
      longitude: 80.7871215,
    },
    assets: [{ assetIdentifier: 'Bike 01', notes: null }],
  });
  const withChanges = (changes) => ({ ...validBody(), ...changes });
  const withVehicle = (changes) => ({ ...validBody(), vehicle: { ...validBody().vehicle, ...changes } });

  beforeEach(() => {
    rows = [];
  });

  // Nothing was written and (when validation fails early) the database was never asked
  const assertNothingCreated = ({ transactionStarted = false } = {}) => {
    assert.equal(rows.length, 0, 'no listing stored');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
  };

  // 1. Successful creation
  test('creates a listing: 201 with the listing in the GET /api/rentals/:id shape', async () => {
    const { response, body } = await post(validBody());
    assert.equal(response.status, 201);
    assert.equal(body.status, 'success');
    assert.equal(body.message, 'Rental listing created successfully.');
    assert.deepEqual(body.data, {
      id: 1000,
      title: 'Honda bikes for rent',
      description: 'Three scooters, helmets included',
      condition: 'Good',
      rentalPrice: 1500,
      rentalPeriod: 'DAILY',
      itemType: 'VEHICLE',
      status: 'ACTIVE',
      createdAt: '2026-12-05T09:00:00.000Z',
      updatedAt: '2026-12-05T09:00:00.000Z',
      primaryImageUrl: null,
      images: [],
      category: { id: 1, name: 'Vehicles', slug: 'vehicles' },
      provider: { id: 7, displayName: 'Campus Rides', providerType: 'STUDENT_PROVIDER', verificationStatus: 'PENDING', overallRating: 0, totalReviews: 0 },
      vehicle: {
        vehicleType: 'MOTORCYCLE',
        makeModel: 'Honda Dio 110cc',
        specifications: null,
        pickupLocationName: 'Sabaragamuwa Uni Main Gate',
        latitude: 6.7146683,
        longitude: 80.7871215,
      },
      equipment: null,
      assets: [{ id: 9000, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: null, createdAt: '2026-12-05T09:00:00.000Z' }],
      // Add Rental form extras: none sent
      securityDeposit: null,
      availableFrom: null,
      availableUntil: null,
      notices: [],
    });
  });

  test('the created rental is stored and GET /api/rentals/:id returns exactly the same data', async () => {
    const created = (await post(validBody())).body.data;
    assert.equal(rows.length, 1);
    const { response, body } = await get(`/api/rentals/${created.id}`);
    assert.equal(response.status, 200);
    const { availableFrom, availableUntil, notices, ...createdListing } = created; // fields only the create response has
    assert.deepEqual(body.data, createdListing);
  });

  test('writes inside one transaction: category check, listing (+ vehicle details), assets, read back', async () => {
    await post(validBody());
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['category.findUnique', 'rentalListing.create', 'rentalAsset.createMany', 'rentalListing.findUnique']);
    assert.equal(lastCreateData.providerId, 7, 'provider from the token, not the body');
    assert.equal(lastCreateData.status, undefined, 'listing status left to the schema default (ACTIVE)');
    assert.equal(lastCreateData.rentalPrice, '1500', 'price passed as exact decimal text');
    assert.deepEqual(lastCreateData.vehicleDetail.create, {
      vehicleType: 'MOTORCYCLE', makeModel: 'Honda Dio 110cc', specifications: null,
      pickupLocationName: 'Sabaragamuwa Uni Main Gate', latitude: '6.7146683', longitude: '80.7871215',
    });
    assert.equal(lastCreateData.equipmentDetail, undefined);
  });

  test('text is trimmed, coordinates rounded to 7 decimals, rental period defaults to DAILY', async () => {
    const body = withChanges({ title: '  Honda bikes  ', condition: ' Good ', rentalPeriod: undefined, rentalPrice: '1250.50' });
    body.vehicle = { ...body.vehicle, makeModel: ' Honda Dio ', pickupLocationName: ' Main Gate ', latitude: 6.92712345678, longitude: 79.86123456789 };
    const { response, body: res } = await post(body);
    assert.equal(response.status, 201);
    assert.equal(res.data.title, 'Honda bikes');
    assert.equal(res.data.condition, 'Good');
    assert.equal(res.data.rentalPeriod, 'DAILY');
    assert.equal(res.data.rentalPrice, 1250.5);
    assert.deepEqual([res.data.vehicle.makeModel, res.data.vehicle.pickupLocationName], ['Honda Dio', 'Main Gate']);
    assert.deepEqual([res.data.vehicle.latitude, res.data.vehicle.longitude], [6.9271235, 79.8612346]);
  });

  // 2. Multiple physical assets
  test('creates several physical assets with the listing', async () => {
    const { response, body } = await post(withChanges({
      assets: [
        { assetIdentifier: '  Bike 01 ', notes: '  Red frame  ' },
        { assetIdentifier: 'Bike 02', notes: '' },
        { assetIdentifier: 'Bike 03', notes: null, status: 'MAINTENANCE' },
        { assetIdentifier: 'Bike 04' },
      ],
    }));
    assert.equal(response.status, 201);
    assert.deepEqual(body.data.assets.map(({ id, assetIdentifier, status, notes }) => ({ id, assetIdentifier, status, notes })), [
      { id: 9000, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: 'Red frame' },
      { id: 9001, assetIdentifier: 'Bike 02', status: 'AVAILABLE', notes: null },
      { id: 9002, assetIdentifier: 'Bike 03', status: 'MAINTENANCE', notes: null },
      { id: 9003, assetIdentifier: 'Bike 04', status: 'AVAILABLE', notes: null },
    ]);
    assert.deepEqual(lastCreateManyData, [
      { assetIdentifier: 'Bike 01', notes: 'Red frame', status: 'AVAILABLE', rentalListingId: 1000 },
      { assetIdentifier: 'Bike 02', notes: null, status: 'AVAILABLE', rentalListingId: 1000 },
      { assetIdentifier: 'Bike 03', notes: null, status: 'MAINTENANCE', rentalListingId: 1000 },
      { assetIdentifier: 'Bike 04', notes: null, status: 'AVAILABLE', rentalListingId: 1000 },
    ], 'all assets in one createMany, each linked to the new listing');
  });

  test('accepts the largest allowed values: 100 assets, 100-character identifier, 255-character notes', async () => {
    const assets = Array.from({ length: 100 }, (_, i) => ({ assetIdentifier: `Bike ${i + 1}`, notes: null }));
    assets[0] = { assetIdentifier: 'x'.repeat(100), notes: 'n'.repeat(255) };
    const { response, body } = await post(withChanges({ assets }));
    assert.equal(response.status, 201);
    assert.equal(body.data.assets.length, 100);
  });

  test('equipment listing: equipment details stored, vehicle null', async () => {
    const { response, body } = await post(withChanges({
      itemType: 'EQUIPMENT', categoryId: 2, vehicle: undefined,
      equipment: { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' },
      assets: [{ assetIdentifier: 'Tent A' }, { assetIdentifier: 'Tent B' }],
    }));
    assert.equal(response.status, 201);
    assert.equal(body.data.vehicle, null);
    assert.deepEqual(body.data.equipment, { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' });
    assert.equal(body.data.assets.length, 2);
  });

  test('OTHER listing needs no vehicle or equipment details', async () => {
    const { response, body } = await post(withChanges({ itemType: 'OTHER', vehicle: null }));
    assert.equal(response.status, 201);
    assert.equal(body.data.vehicle, null);
    assert.equal(body.data.equipment, null);
  });

  // 3. Missing required fields
  for (const [field, message] of [
    ['title', 'Title is required.'],
    ['description', 'Description is required.'],
    ['condition', 'Condition is required.'],
    ['rentalPrice', 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['itemType', 'Item type must be one of: VEHICLE, EQUIPMENT, OTHER.'],
    ['categoryId', 'categoryId must be a positive whole number.'],
    ['vehicle', 'Vehicle details are required for VEHICLE listings.'],
    ['assets', 'At least one physical asset is required.'],
  ]) {
    test(`missing ${field} -> 400 "${message}"`, async () => {
      const body = validBody();
      delete body[field];
      const { response, body: res } = await post(body);
      assert.equal(response.status, 400);
      assert.deepEqual(res, { status: 'error', message });
      assertNothingCreated();
    });
  }

  for (const [field, message] of [
    ['vehicleType', 'Vehicle type must be one of: MOTORCYCLE, CAR, THREE_WHEELER, BICYCLE.'],
    ['makeModel', 'Make and model is required.'],
    ['pickupLocationName', 'Pickup location name is required.'],
    ['latitude', 'Latitude must be a number between -90 and 90.'],
    ['longitude', 'Longitude must be a number between -180 and 180.'],
  ]) {
    test(`missing vehicle.${field} -> 400`, async () => {
      const body = validBody();
      delete body.vehicle[field];
      const { response, body: res } = await post(body);
      assert.equal(response.status, 400);
      assert.deepEqual(res, { status: 'error', message });
      assertNothingCreated();
    });
  }

  for (const [label, body, message] of [
    ['blank title', withChanges({ title: '   ' }), 'Title is required.'],
    ['title over 200 characters', withChanges({ title: 't'.repeat(201) }), 'Title must be 200 characters or fewer.'],
    ['condition over 100 characters', withChanges({ condition: 'c'.repeat(101) }), 'Condition must be 100 characters or fewer.'],
    ['description not text', withChanges({ description: 42 }), 'Description is required.'],
    ['description over the TEXT size', withChanges({ description: 'd'.repeat(65536) }), 'Description is too long.'],
    ['price 0', withChanges({ rentalPrice: 0 }), 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['negative price', withChanges({ rentalPrice: -5 }), 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['price with 3 decimals', withChanges({ rentalPrice: 10.555 }), 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['price above Decimal(10,2)', withChanges({ rentalPrice: 100000000 }), 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['price not numeric', withChanges({ rentalPrice: 'abc' }), 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).'],
    ['unknown rental period', withChanges({ rentalPeriod: 'YEARLY' }), 'Rental period must be one of: HOURLY, DAILY, WEEKLY, MONTHLY.'],
    ['unknown item type', withChanges({ itemType: 'vehicle' }), 'Item type must be one of: VEHICLE, EQUIPMENT, OTHER.'],
    ['unknown vehicle type', withVehicle({ vehicleType: 'SCOOTER' }), 'Vehicle type must be one of: MOTORCYCLE, CAR, THREE_WHEELER, BICYCLE.'],
    ['make/model over 150 characters', withVehicle({ makeModel: 'm'.repeat(151) }), 'Make and model must be 150 characters or fewer.'],
    ['pickup name over 255 characters', withVehicle({ pickupLocationName: 'p'.repeat(256) }), 'Pickup location name must be 255 characters or fewer.'],
    ['latitude 91', withVehicle({ latitude: 91 }), 'Latitude must be a number between -90 and 90.'],
    ['longitude -181', withVehicle({ longitude: -181 }), 'Longitude must be a number between -180 and 180.'],
    ['latitude as text', withVehicle({ latitude: '6.9' }), 'Latitude must be a number between -90 and 90.'],
    ['0,0 placeholder coordinates', withVehicle({ latitude: 0, longitude: 0 }), 'Pickup location coordinates are required.'],
    ['vehicle details on an EQUIPMENT listing', withChanges({ itemType: 'EQUIPMENT', categoryId: 2 }), 'Vehicle details are only allowed for VEHICLE listings.'],
    ['equipment details on a VEHICLE listing', withChanges({ equipment: { equipmentType: 'CAMPING', pickupLocationName: 'Hostel B' } }), 'Equipment details are only allowed for EQUIPMENT listings.'],
    ['EQUIPMENT listing without equipment details', withChanges({ itemType: 'EQUIPMENT', categoryId: 2, vehicle: undefined }), 'Equipment details are required for EQUIPMENT listings.'],
    ['unknown equipment type', withChanges({ itemType: 'EQUIPMENT', categoryId: 2, vehicle: undefined, equipment: { equipmentType: 'TOOLS', pickupLocationName: 'Hostel B' } }), 'Equipment type must be one of: CAMPING, SPORTS, EVENT, ACADEMIC, OTHER.'],
    ['body is an array', [validBody()], 'Request body must be a JSON object.'],
  ]) {
    test(`invalid field (${label}) -> 400`, async () => {
      const { response, body: res } = await post(body);
      assert.equal(response.status, 400);
      assert.deepEqual(res, { status: 'error', message });
      assertNothingCreated();
    });
  }

  // 4. Invalid category
  for (const [label, categoryId] of [['nonexistent', 999], ['a MARKETPLACE category', 3], ['an inactive rental category', 4]]) {
    test(`category ${label} -> 400, nothing created`, async () => {
      const { response, body } = await post(withChanges({ categoryId }));
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'categoryId must refer to an active rental category.' });
      assertNothingCreated({ transactionStarted: true });
      assert.deepEqual(txLog, ['category.findUnique'], 'stopped before writing anything');
    });
  }

  // A category holds one kind of listing: vehicles in Vehicles, equipment in Event & Camping Equipment
  const equipmentDetails = { equipmentType: 'CAMPING', specifications: null, pickupLocationName: 'Hostel B' };
  for (const [label, changes, message] of [
    ['a VEHICLE listing in the equipment category', { categoryId: 2 },
      'The "Event & Camping Equipment" category is for EQUIPMENT listings, not VEHICLE listings.'],
    ['an EQUIPMENT listing in the vehicles category', { itemType: 'EQUIPMENT', categoryId: 1, vehicle: undefined, equipment: equipmentDetails },
      'The "Vehicles" category is for VEHICLE listings, not EQUIPMENT listings.'],
  ]) {
    test(`${label} -> 400, nothing created`, async () => {
      const { response, body } = await post(withChanges(changes));
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingCreated({ transactionStarted: true });
      assert.deepEqual(txLog, ['category.findUnique'], 'stopped before writing anything');
    });
  }

  test('OTHER listings may use either seeded category', async () => {
    for (const categoryId of [1, 2]) {
      const { response } = await post(withChanges({ itemType: 'OTHER', vehicle: null, categoryId }));
      assert.equal(response.status, 201);
    }
  });

  for (const categoryId of ['1', 0, -1, 1.5, null, 2147483648]) {
    test(`categoryId ${JSON.stringify(categoryId)} -> 400 without querying the database`, async () => {
      const { response, body } = await post(withChanges({ categoryId }));
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'categoryId must be a positive whole number.' });
      assertNothingCreated();
    });
  }

  // 5. Invalid asset data
  for (const [label, assets, message] of [
    ['empty list', [], 'At least one physical asset is required.'],
    ['not a list', { assetIdentifier: 'Bike 01' }, 'At least one physical asset is required.'],
    ['more than 100 assets', Array.from({ length: 101 }, (_, i) => ({ assetIdentifier: `Bike ${i}` })), 'A listing can have at most 100 physical assets.'],
    ['entry is not an object', ['Bike 01'], 'Asset 1: must be an object with an assetIdentifier.'],
    ['entry is null', [{ assetIdentifier: 'Bike 01' }, null], 'Asset 2: must be an object with an assetIdentifier.'],
    ['missing identifier', [{ notes: 'x' }], 'Asset 1: Asset identifier is required.'],
    ['blank identifier', [{ assetIdentifier: 'Bike 01' }, { assetIdentifier: '   ' }], 'Asset 2: Asset identifier is required.'],
    ['identifier not text', [{ assetIdentifier: 7 }], 'Asset 1: Asset identifier is required.'],
    ['identifier over 100 characters', [{ assetIdentifier: 'x'.repeat(101) }], 'Asset 1: Asset identifier must be 100 characters or fewer.'],
    ['notes over 255 characters', [{ assetIdentifier: 'Bike 01', notes: 'n'.repeat(256) }], 'Asset 1: Notes must be 255 characters or fewer.'],
    ['notes not text', [{ assetIdentifier: 'Bike 01', notes: 5 }], 'Asset 1: Notes must be text.'],
    ['unknown status', [{ assetIdentifier: 'Bike 01', status: 'BOOKED' }], 'Asset 1: Status must be one of: AVAILABLE, RENTED, MAINTENANCE, RETIRED.'],
    ['lower-case status', [{ assetIdentifier: 'Bike 01', status: 'available' }], 'Asset 1: Status must be one of: AVAILABLE, RENTED, MAINTENANCE, RETIRED.'],
  ]) {
    test(`invalid assets (${label}) -> 400, nothing created`, async () => {
      const { response, body } = await post(withChanges({ assets }));
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingCreated();
    });
  }

  test('identifiers and notes are counted in characters like the database (emoji = 1)', async () => {
    const { response } = await post(withChanges({ assets: [{ assetIdentifier: '🚲'.repeat(100), notes: '🔧'.repeat(255) }] }));
    assert.equal(response.status, 201);
  });

  // 6. Duplicate asset identifiers
  for (const [label, second] of [['different letter case', 'BIKE 01'], ['surrounding spaces', '  bike 01 ']]) {
    test(`duplicate identifiers (${label}) -> 400, nothing created`, async () => {
      const { response, body } = await post(withChanges({ assets: [{ assetIdentifier: 'Bike 01' }, { assetIdentifier: 'Bike 02' }, { assetIdentifier: second }] }));
      assert.equal(response.status, 400);
      assert.deepEqual(body, {
        status: 'error',
        message: `Asset 3: Asset identifier "${second.trim()}" is already used by Asset 1. Identifiers must be unique within a listing.`,
      });
      assertNothingCreated();
    });
  }

  test('identifiers that differ only in inner spacing are different assets', async () => {
    const { response } = await post(withChanges({ assets: [{ assetIdentifier: 'Bike 01' }, { assetIdentifier: 'Bike  01' }] }));
    assert.equal(response.status, 201);
  });

  // 7. Unauthenticated requests
  for (const [label, token, status, message] of [
    ['no token', null, 401, 'Access denied. No token provided.'],
    ['malformed token', 'not-a-jwt', 401, 'Invalid or malformed token.'],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401, 'Invalid or malformed token.'],
    ['expired token', 'EXPIRED', 401, 'Token has expired. Please login again.'],
    ['user no longer exists', 'DELETED_USER', 401, 'Invalid token: User no longer exists.'],
    ['suspended account', 'SUSPENDED_USER', 403, 'Account is suspended. Access denied.'],
  ]) {
    test(`${label} -> ${status}, nothing created`, async () => {
      const resolved = { EXPIRED: tokenFor(1, { expiresIn: -10 }), DELETED_USER: tokenFor(404), SUSPENDED_USER: tokenFor(3) }[token] ?? token;
      const { response, body } = await post(validBody(), { token: resolved });
      assert.equal(response.status, status);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingCreated();
    });
  }

  // 8. User without a provider profile
  test('authenticated user without a provider profile -> 403, nothing created', async () => {
    const { response, body } = await post(validBody(), { token: tokenFor(2) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to create rental listings.' });
    assertNothingCreated();
  });

  test('provider profile is checked before the body, so a non-provider learns nothing about validation', async () => {
    const { response } = await post({}, { token: tokenFor(2) });
    assert.equal(response.status, 403);
  });

  // 9. Transaction rollback when asset creation fails
  test('asset creation fails -> listing written earlier in the transaction is rolled back, 500', async () => {
    console.error = () => {};
    failAssetsWith = new Error('Deadlock found when trying to get lock; try restarting transaction');
    const { response, body } = await post(withChanges({ assets: [{ assetIdentifier: 'Bike 01' }, { assetIdentifier: 'Bike 02' }] }));
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while creating the rental' });
    assert.deepEqual(txLog, ['category.findUnique', 'rentalListing.create', 'rentalAsset.createMany'], 'the listing was created inside the transaction first');
    assert.equal(rows.length, 0, 'no listing left behind');
    assert.equal((await get('/api/rentals/1000')).response.status, 404, 'the rolled-back listing cannot be fetched');
  });

  test('after a rolled-back attempt, the next request creates exactly one complete listing', async () => {
    console.error = () => {};
    failAssetsWith = new Error('write conflict');
    await post(validBody());
    failAssetsWith = null;
    const { response, body } = await post(validBody());
    assert.equal(response.status, 201);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].assets.length, 1);
    assert.equal(body.data.assets.length, 1);
  });

  // 10. Safe error responses
  test('unexpected database error -> 500 with a generic message, no internal details', async () => {
    console.error = () => {};
    failAssetsWith = new Error("Duplicate entry 'x' for key 'rental_assets.secret_index' at gateway01.example.tidbcloud.com");
    const { response, body } = await post(validBody());
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while creating the rental' });
    assert.ok(!JSON.stringify(body).match(/tidbcloud|secret_index|Duplicate/));
  });

  test('database unreachable -> 503', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server at `gateway01.example.tidbcloud.com:4000`", '5.22.0');
    const { response, body } = await post(validBody());
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
    assert.equal(rows.length, 0);
  });

  test('transaction could not start or timed out (P2028) -> 503', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error: Unable to start a transaction in the given time.', { code: 'P2028', clientVersion: '5.22.0' });
    const { response, body } = await post(validBody());
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('response never exposes private provider or account data', async () => {
    const { body } = await post(validBody());
    const text = JSON.stringify(body);
    for (const secret of ['passwordHash', '$2b$10$secret', 'provider@campus.ac.lk', 'student-id.pdf', 'internal admin note', 'Private profile text', '"userId"', '"providerId"', '"categoryId"', '"rentalListingId"', '"bookings"']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  test('client cannot choose the provider, listing status or id', async () => {
    const { response, body } = await post(withChanges({ providerId: 999, status: 'INACTIVE', id: 5, assets: [{ assetIdentifier: 'Bike 01', id: 77, rentalListingId: 3 }] }));
    assert.equal(response.status, 201);
    assert.equal(lastCreateData.providerId, 7);
    assert.equal(lastCreateData.status, undefined);
    assert.equal(lastCreateData.id, undefined);
    assert.deepEqual(lastCreateManyData, [{ assetIdentifier: 'Bike 01', notes: null, status: 'AVAILABLE', rentalListingId: 1000 }]);
    assert.equal(body.data.status, 'ACTIVE');
    assert.equal(body.data.id, 1000);
  });

  test('GET routes are unchanged and stay public (no token needed)', async () => {
    rows = [detailListing(12)];
    assert.equal((await get('/api/rentals')).response.status, 200);
    assert.equal((await get('/api/rentals/12')).response.status, 200);
  });
});

describe('POST /api/rentals/:id/assets', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const addAssets = async (rentalId, body, { token = tokenFor(1) } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals/${rentalId}/assets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    return { response, body: await response.json() };
  };
  const validBody = () => ({
    assets: [
      { assetIdentifier: 'Bike 04', notes: null },
      { assetIdentifier: 'Bike 05', notes: 'New helmet' },
    ],
  });
  const assetsOf = (id) => rows.find((row) => row.id === id).assets;
  const identifiersOf = (id) => assetsOf(id).map((asset) => asset.assetIdentifier);

  // Listing 12 belongs to provider 7 (user 1) and has Bike 01-03; listing 13 also belongs to provider 7
  beforeEach(() => {
    rows = [
      detailListing(12),
      detailListing(13, {
        assets: [{ id: 601, rentalListingId: 13, assetIdentifier: 'Scooter A', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] }],
      }),
    ];
  });

  // Listing 12 still has exactly its original three assets, and (when the request failed early) the database was never asked
  const assertNothingAdded = ({ transactionStarted = false } = {}) => {
    assert.deepEqual(identifiersOf(12), ['Bike 03', 'Bike 01', 'Bike 02'], 'listing 12 assets unchanged');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
    assert.ok(!txLog.includes('rentalAsset.createMany') || failAssetsWith, 'no assets inserted');
  };

  // ---------- success ----------
  test('adds several assets: 201 with only the new assets', async () => {
    const { response, body } = await addAssets(12, validBody());
    assert.equal(response.status, 201);
    assert.deepEqual(body, {
      status: 'success',
      message: '2 assets added successfully.',
      data: {
        rentalId: 12,
        assets: [
          { id: 9000, assetIdentifier: 'Bike 04', status: 'AVAILABLE', notes: null, createdAt: '2026-12-05T09:00:00.000Z' },
          { id: 9001, assetIdentifier: 'Bike 05', status: 'AVAILABLE', notes: 'New helmet', createdAt: '2026-12-05T09:00:00.000Z' },
        ],
      },
    });
  });

  test('the new assets are stored and GET /api/rentals/:id shows them after the existing ones', async () => {
    const created = (await addAssets(12, validBody())).body.data.assets;
    const { body } = await get('/api/rentals/12');
    assert.deepEqual(
      body.data.assets.map((asset) => asset.assetIdentifier),
      ['Bike 01', 'Bike 02', 'Bike 03', 'Bike 04', 'Bike 05']
    );
    assert.deepEqual(body.data.assets.slice(3), created);
  });

  test('a single asset gets a singular message', async () => {
    const { response, body } = await addAssets(12, { assets: [{ assetIdentifier: 'Bike 04' }] });
    assert.equal(response.status, 201);
    assert.equal(body.message, '1 asset added successfully.');
    assert.equal(body.data.assets.length, 1);
  });

  test('steps run in one transaction: find listing, read its assets, insert, read back', async () => {
    await addAssets(12, validBody());
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findMany', 'rentalAsset.createMany', 'rentalAsset.findMany']);
  });

  test('trims text, stores blank notes as null, defaults status to AVAILABLE and keeps an explicit status', async () => {
    const { response } = await addAssets(12, {
      assets: [
        { assetIdentifier: '  Bike 04  ', notes: '   ' },
        { assetIdentifier: 'Bike 05', notes: '  Flat tyre  ', status: 'MAINTENANCE' },
      ],
    });
    assert.equal(response.status, 201);
    assert.deepEqual(lastCreateManyData, [
      { assetIdentifier: 'Bike 04', notes: null, status: 'AVAILABLE', rentalListingId: 12 },
      { assetIdentifier: 'Bike 05', notes: 'Flat tyre', status: 'MAINTENANCE', rentalListingId: 12 },
    ]);
  });

  test('client cannot choose asset ids or move assets to another listing', async () => {
    const { response, body } = await addAssets(12, { assets: [{ assetIdentifier: 'Bike 04', id: 77, rentalListingId: 13 }] });
    assert.equal(response.status, 201);
    assert.deepEqual(lastCreateManyData, [{ assetIdentifier: 'Bike 04', notes: null, status: 'AVAILABLE', rentalListingId: 12 }]);
    assert.equal(body.data.assets[0].id, 9000);
    assert.deepEqual(identifiersOf(13), ['Scooter A']);
  });

  test('works for a listing that has no assets yet', async () => {
    rows = [detailListing(12, { assets: [] })];
    const { response, body } = await addAssets(12, validBody());
    assert.equal(response.status, 201);
    assert.equal(body.data.assets.length, 2);
    assert.deepEqual(identifiersOf(12), ['Bike 04', 'Bike 05']);
  });

  test('the owner can add assets to an INACTIVE listing', async () => {
    rows = [detailListing(12, { status: 'INACTIVE' })];
    const { response } = await addAssets(12, validBody());
    assert.equal(response.status, 201);
    assert.equal(assetsOf(12).length, 5);
  });

  test('an identifier used by another listing is allowed (unique per listing)', async () => {
    const { response } = await addAssets(12, { assets: [{ assetIdentifier: 'Scooter A' }] });
    assert.equal(response.status, 201);
    assert.deepEqual(identifiersOf(12), ['Bike 03', 'Bike 01', 'Bike 02', 'Scooter A']);
  });

  test('different inner spacing is a different identifier', async () => {
    const { response } = await addAssets(12, { assets: [{ assetIdentifier: 'Bike  01' }] });
    assert.equal(response.status, 201);
  });

  // ---------- listing size limit ----------
  const listingWithAssets = (count) =>
    detailListing(12, {
      assets: Array.from({ length: count }, (_, i) => ({
        id: 100 + i, rentalListingId: 12, assetIdentifier: `Old ${i + 1}`, status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [],
      })),
    });
  const newAssets = (count) => ({ assets: Array.from({ length: count }, (_, i) => ({ assetIdentifier: `New ${i + 1}` })) });

  test('a listing can reach exactly 100 assets', async () => {
    rows = [listingWithAssets(97)];
    const { response, body } = await addAssets(12, newAssets(3));
    assert.equal(response.status, 201);
    assert.equal(body.data.assets.length, 3);
    assert.equal(assetsOf(12).length, 100);
  });

  test('400 when the listing would go over 100 assets; nothing is added', async () => {
    rows = [listingWithAssets(98)];
    const { response, body } = await addAssets(12, newAssets(3));
    assert.equal(response.status, 400);
    assert.deepEqual(body, { status: 'error', message: 'This listing already has 98 physical assets. A listing can have at most 100.' });
    assert.equal(assetsOf(12).length, 98);
    assert.ok(!txLog.includes('rentalAsset.createMany'));
  });

  // ---------- invalid rental id ----------
  for (const badId of ['abc', '0', '-1', '1.5', '1e3', '0x1A', '2147483648', '99999999999999999999']) {
    test(`400 for rental id ${badId}, before any database access`, async () => {
      const { response, body } = await addAssets(badId, validBody());
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assertNothingAdded();
    });
  }

  // ---------- invalid body ----------
  const invalidBodies = [
    ['body is an array', [{ assetIdentifier: 'Bike 04' }], 'Request body must be a JSON object.'],
    ['assets missing', {}, 'At least one physical asset is required.'],
    ['assets empty', { assets: [] }, 'At least one physical asset is required.'],
    ['assets not a list', { assets: { assetIdentifier: 'Bike 04' } }, 'At least one physical asset is required.'],
    ['more than 100 assets', newAssets(101), 'A listing can have at most 100 physical assets.'],
    ['asset not an object', { assets: ['Bike 04'] }, 'Asset 1: must be an object with an assetIdentifier.'],
    ['asset is null', { assets: [{ assetIdentifier: 'Bike 04' }, null] }, 'Asset 2: must be an object with an assetIdentifier.'],
    ['identifier missing', { assets: [{ notes: 'x' }] }, 'Asset 1: Asset identifier is required.'],
    ['identifier blank', { assets: [{ assetIdentifier: '   ' }] }, 'Asset 1: Asset identifier is required.'],
    ['identifier not text', { assets: [{ assetIdentifier: 4 }] }, 'Asset 1: Asset identifier is required.'],
    ['identifier too long', { assets: [{ assetIdentifier: 'x'.repeat(101) }] }, 'Asset 1: Asset identifier must be 100 characters or fewer.'],
    ['notes not text', { assets: [{ assetIdentifier: 'Bike 04', notes: 5 }] }, 'Asset 1: Notes must be text.'],
    ['notes too long', { assets: [{ assetIdentifier: 'Bike 04', notes: 'n'.repeat(256) }] }, 'Asset 1: Notes must be 255 characters or fewer.'],
    ['unknown status', { assets: [{ assetIdentifier: 'Bike 04', status: 'LOST' }] }, 'Asset 1: Status must be one of: AVAILABLE, RENTED, MAINTENANCE, RETIRED.'],
    ['lower-case status', { assets: [{ assetIdentifier: 'Bike 04', status: 'available' }] }, 'Asset 1: Status must be one of: AVAILABLE, RENTED, MAINTENANCE, RETIRED.'],
    [
      'duplicate in the request (case)',
      { assets: [{ assetIdentifier: 'Bike 04' }, { assetIdentifier: 'BIKE 04' }] },
      'Asset 2: Asset identifier "BIKE 04" is already used by Asset 1. Identifiers must be unique within a listing.',
    ],
    [
      'duplicate in the request (surrounding spaces)',
      { assets: [{ assetIdentifier: 'Bike 04' }, { assetIdentifier: 'Bike 05' }, { assetIdentifier: '  Bike 04 ' }] },
      'Asset 3: Asset identifier "Bike 04" is already used by Asset 1. Identifiers must be unique within a listing.',
    ],
  ];
  for (const [name, requestBody, message] of invalidBodies) {
    test(`400 when ${name}, before any database access`, async () => {
      const { response, body } = await addAssets(12, requestBody);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingAdded();
    });
  }

  test('identifier length counts an emoji as one character', async () => {
    const { response } = await addAssets(12, { assets: [{ assetIdentifier: '🚲'.repeat(100) }] });
    assert.equal(response.status, 201);
  });

  // ---------- duplicates against existing assets ----------
  const conflicts = [
    ['same text', 'Bike 01', 'Asset 1: Asset identifier "Bike 01" is already used by another asset of this listing.'],
    ['different case', 'bike 02', 'Asset 1: Asset identifier "bike 02" is already used by another asset of this listing.'],
    ['surrounding spaces', '  BIKE 03  ', 'Asset 1: Asset identifier "BIKE 03" is already used by another asset of this listing.'],
  ];
  for (const [name, identifier, message] of conflicts) {
    test(`409 when an identifier matches an existing asset (${name}); nothing is added`, async () => {
      const { response, body } = await addAssets(12, { assets: [{ assetIdentifier: 'Bike 04' }, { assetIdentifier: identifier }] });
      assert.equal(response.status, 409);
      assert.deepEqual(body, { status: 'error', message: message.replace('Asset 1', 'Asset 2') });
      assertNothingAdded({ transactionStarted: true });
      assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findMany']);
    });
  }

  test('409 also matches an existing identifier stored with stray spaces or another case', async () => {
    rows = [detailListing(12, { assets: [{ id: 501, rentalListingId: 12, assetIdentifier: ' Bike 09 ', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] }] })];
    const { response } = await addAssets(12, { assets: [{ assetIdentifier: 'BIKE 09' }] });
    assert.equal(response.status, 409);
    assert.equal(assetsOf(12).length, 1);
  });

  // ---------- authentication ----------
  const authCases = [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ];
  for (const [name, token, status] of authCases) {
    test(`${status} for ${name}; nothing is added`, async () => {
      const realToken = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await addAssets(12, validBody(), { token: realToken });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assertNothingAdded();
    });
  }

  test('403 for a user without a provider profile, checked before the id and body', async () => {
    for (const [id, requestBody] of [[12, validBody()], ['abc', {}]]) {
      const { response, body } = await addAssets(id, requestBody, { token: tokenFor(2) });
      assert.equal(response.status, 403);
      assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to manage rental assets.' });
    }
    assertNothingAdded();
  });

  // ---------- ownership and missing listings ----------
  test("403 when another provider tries to add assets to the listing; nothing is added", async () => {
    const { response, body } = await addAssets(12, validBody(), { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only add assets to your own rental listings.' });
    assertNothingAdded({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  test('404 when the rental listing does not exist', async () => {
    const { response, body } = await addAssets(999, validBody());
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
    assertNothingAdded({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  // ---------- atomicity and database errors ----------
  test('rolls back when inserting the assets fails: nothing is kept, and the next request works', async () => {
    console.error = () => {};
    failAssetsWith = new Error('connection lost mid-insert');
    const { response, body } = await addAssets(12, validBody());
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while adding rental assets' });
    assert.ok(txLog.includes('rentalAsset.createMany'), 'the insert was attempted');
    assertNothingAdded({ transactionStarted: true });
    assert.equal((await get('/api/rentals/12')).body.data.assets.length, 3);

    failAssetsWith = null;
    const retry = await addAssets(12, validBody());
    assert.equal(retry.response.status, 201);
    assert.equal(assetsOf(12).length, 5);
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failTransactionStartWith = new Error('secret internal failure at db.internal:4000');
    const { response, body } = await addAssets(12, validBody());
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret internal failure'));
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await addAssets(12, validBody());
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('503 when the transaction cannot start or times out (P2028)', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6.0.0' });
    const { response } = await addAssets(12, validBody());
    assert.equal(response.status, 503);
  });

  test('response never exposes private or internal fields', async () => {
    const { body } = await addAssets(12, validBody());
    const text = JSON.stringify(body);
    for (const secret of ['"rentalListingId"', '"bookings"', '"providerId"', 'passwordHash', 'provider@campus.ac.lk', 'student-id.pdf', 'internal admin note']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  // ---------- existing endpoints ----------
  test('GET /api/rentals, GET /api/rentals/:id and POST /api/rentals keep working', async () => {
    assert.equal((await get('/api/rentals')).response.status, 200);
    const details = await get('/api/rentals/12');
    assert.equal(details.response.status, 200);
    assert.equal(details.body.data.assets.length, 3);

    rows = [];
    const created = await fetch(`${baseUrl}/api/rentals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
      body: JSON.stringify({
        title: 'Bikes', description: 'Two bikes', condition: 'Good', rentalPrice: 500, itemType: 'OTHER', categoryId: 1,
        assets: [{ assetIdentifier: 'Bike 01' }],
      }),
    });
    assert.equal(created.status, 201);
  });
});

describe('PATCH /api/rentals/:id/assets/:assetId', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const patch = async (rentalId, assetId, body, { token = tokenFor(1) } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals/${rentalId}/assets/${assetId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    return { response, body: await response.json() };
  };
  const assetOf = (rentalId, assetId) => rows.find((row) => row.id === rentalId).assets.find((asset) => asset.id === assetId);
  const publicFields = ({ id, assetIdentifier, status, notes }) => ({ id, assetIdentifier, status, notes });

  // Listing 12 (provider 7): 503 Bike 03 MAINTENANCE 'Brake service', 501 Bike 01 AVAILABLE, 502 Bike 02 RENTED 'Basket fitted'.
  // Listing 13 (provider 7): 601 Scooter A.
  beforeEach(() => {
    rows = [
      detailListing(12),
      detailListing(13, {
        assets: [{ id: 601, rentalListingId: 13, assetIdentifier: 'Scooter A', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] }],
      }),
    ];
  });

  const ORIGINAL_501 = { id: 501, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: null };
  // Asset 501 is exactly as it was, nothing was written, and (when the request failed early) the database was never asked
  const assertNothingUpdated = ({ transactionStarted = false } = {}) => {
    assert.deepEqual(publicFields(assetOf(12, 501)), ORIGINAL_501, 'asset 501 unchanged');
    assert.equal(rows.find((row) => row.id === 12).assets.length, 3, 'listing 12 still has 3 assets');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
    assert.ok(!txLog.includes('rentalAsset.update') || failAssetUpdateWith, 'no update written');
  };

  // ---------- success ----------
  test('updates only the status: 200 with the updated asset', async () => {
    const { response, body } = await patch(12, 501, { status: 'MAINTENANCE' });
    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      status: 'success',
      message: 'Asset updated successfully.',
      data: {
        rentalId: 12,
        asset: { id: 501, assetIdentifier: 'Bike 01', status: 'MAINTENANCE', notes: null, createdAt: '2026-11-01T10:00:00.000Z' },
      },
    });
    assert.deepEqual(lastUpdateArgs, { where: { id: 501 }, data: { status: 'MAINTENANCE' } });
  });

  test('a status-only change skips the duplicate check', async () => {
    await patch(12, 501, { status: 'RETIRED' });
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalAsset.update']);
  });

  test('an identifier change runs every step in one transaction, including the duplicate check', async () => {
    await patch(12, 501, { assetIdentifier: 'Bike 10' });
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalAsset.findMany', 'rentalAsset.update']);
  });

  test('updates only the notes, leaving identifier and status as they were', async () => {
    const { response, body } = await patch(12, 502, { notes: '  New basket  ' });
    assert.equal(response.status, 200);
    assert.deepEqual(lastUpdateArgs.data, { notes: 'New basket' });
    assert.deepEqual(publicFields(body.data.asset), { id: 502, assetIdentifier: 'Bike 02', status: 'RENTED', notes: 'New basket' });
  });

  for (const [name, notes] of [['null', null], ['empty', ''], ['blank', '   ']]) {
    test(`${name} notes clear the notes`, async () => {
      const { response, body } = await patch(12, 502, { notes });
      assert.equal(response.status, 200);
      assert.deepEqual(lastUpdateArgs.data, { notes: null });
      assert.equal(body.data.asset.notes, null);
      assert.equal(assetOf(12, 502).notes, null);
    });
  }

  test('updates only the identifier (trimmed)', async () => {
    const { response, body } = await patch(12, 501, { assetIdentifier: '  Bike 10  ' });
    assert.equal(response.status, 200);
    assert.deepEqual(lastUpdateArgs.data, { assetIdentifier: 'Bike 10' });
    assert.deepEqual(publicFields(body.data.asset), { ...ORIGINAL_501, assetIdentifier: 'Bike 10' });
  });

  test('updates all three fields at once', async () => {
    const { response, body } = await patch(12, 503, { assetIdentifier: 'Bike 03B', status: 'AVAILABLE', notes: 'Brakes fixed' });
    assert.equal(response.status, 200);
    assert.deepEqual(publicFields(body.data.asset), { id: 503, assetIdentifier: 'Bike 03B', status: 'AVAILABLE', notes: 'Brakes fixed' });
  });

  test('GET /api/rentals/:id shows the change; other assets and listings are untouched', async () => {
    const updated = (await patch(12, 501, { status: 'MAINTENANCE', notes: 'Chain' })).body.data.asset;
    const { body } = await get('/api/rentals/12');
    assert.deepEqual(body.data.assets.find((asset) => asset.id === 501), updated);
    assert.deepEqual(
      body.data.assets.filter((asset) => asset.id !== 501).map(publicFields),
      [
        { id: 502, assetIdentifier: 'Bike 02', status: 'RENTED', notes: 'Basket fitted' },
        { id: 503, assetIdentifier: 'Bike 03', status: 'MAINTENANCE', notes: 'Brake service' },
      ]
    );
    assert.deepEqual(publicFields(assetOf(13, 601)), { id: 601, assetIdentifier: 'Scooter A', status: 'AVAILABLE', notes: null });
  });

  // ---------- the asset's own identifier is not a duplicate ----------
  for (const [name, identifier, stored] of [
    ['the same identifier', 'Bike 01', 'Bike 01'],
    ['its own identifier in another case', 'BIKE 01', 'BIKE 01'],
    ['its own identifier with surrounding spaces', '  bike 01 ', 'bike 01'],
  ]) {
    test(`allows ${name}`, async () => {
      const { response, body } = await patch(12, 501, { assetIdentifier: identifier, notes: 'checked' });
      assert.equal(response.status, 200);
      assert.equal(body.data.asset.assetIdentifier, stored);
    });
  }

  test("an identifier used by another listing's asset is allowed (unique per listing)", async () => {
    const { response } = await patch(12, 501, { assetIdentifier: 'Scooter A' });
    assert.equal(response.status, 200);
  });

  test('the owner can update an asset of an INACTIVE listing', async () => {
    rows = [detailListing(12, { status: 'INACTIVE' })];
    const { response } = await patch(12, 501, { status: 'RETIRED' });
    assert.equal(response.status, 200);
    assert.equal(assetOf(12, 501).status, 'RETIRED');
  });

  test('every asset status can be set', async () => {
    for (const status of ['AVAILABLE', 'RENTED', 'MAINTENANCE', 'RETIRED']) {
      const { response } = await patch(12, 501, { status });
      assert.equal(response.status, 200);
      assert.equal(assetOf(12, 501).status, status);
    }
  });

  test('identifier length counts an emoji as one character', async () => {
    const { response } = await patch(12, 501, { assetIdentifier: '🚲'.repeat(100) });
    assert.equal(response.status, 200);
  });

  // ---------- read-only fields ----------
  test('client cannot change the asset id, its listing or createdAt', async () => {
    const { response, body } = await patch(12, 501, {
      id: 999, rentalListingId: 13, createdAt: '2030-01-01T00:00:00.000Z', bookings: [], status: 'RENTED',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(lastUpdateArgs, { where: { id: 501 }, data: { status: 'RENTED' } });
    assert.equal(body.data.asset.id, 501);
    assert.equal(body.data.asset.createdAt, '2026-11-01T10:00:00.000Z');
    assert.equal(assetOf(12, 501).status, 'RENTED');
    assert.deepEqual(rows.find((row) => row.id === 13).assets.map((asset) => asset.id), [601]);
  });

  // ---------- invalid ids ----------
  for (const badId of ['abc', '0', '-1', '1.5', '1e3', '2147483648']) {
    test(`400 for rental id ${badId}, before any database access`, async () => {
      const { response, body } = await patch(badId, 501, { status: 'RENTED' });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assertNothingUpdated();
    });
    test(`400 for asset id ${badId}, before any database access`, async () => {
      const { response, body } = await patch(12, badId, { status: 'RENTED' });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Asset ID must be a valid positive integer.' });
      assertNothingUpdated();
    });
  }

  // ---------- invalid body ----------
  const NO_FIELDS = 'Provide at least one field to update: assetIdentifier, status, notes.';
  const STATUS_RULE = 'Status must be one of: AVAILABLE, RENTED, MAINTENANCE, RETIRED.';
  const invalidBodies = [
    ['body is an array', [{ status: 'RENTED' }], 'Request body must be a JSON object.'],
    ['body is empty', {}, NO_FIELDS],
    ['only read-only fields', { id: 5, rentalListingId: 13 }, NO_FIELDS],
    ['identifier null', { assetIdentifier: null }, 'Asset identifier is required.'],
    ['identifier empty', { assetIdentifier: '' }, 'Asset identifier is required.'],
    ['identifier blank', { assetIdentifier: '   ' }, 'Asset identifier is required.'],
    ['identifier not text', { assetIdentifier: 7 }, 'Asset identifier is required.'],
    ['identifier too long', { assetIdentifier: 'x'.repeat(101) }, 'Asset identifier must be 100 characters or fewer.'],
    ['status null', { status: null }, STATUS_RULE],
    ['status unknown', { status: 'LOST' }, STATUS_RULE],
    ['status lower-case', { status: 'rented' }, STATUS_RULE],
    ['notes not text', { notes: 5 }, 'Notes must be text.'],
    ['notes an object', { notes: { text: 'x' } }, 'Notes must be text.'],
    ['notes too long', { notes: 'n'.repeat(256) }, 'Notes must be 255 characters or fewer.'],
    ['one valid and one invalid field', { status: 'RENTED', notes: 5 }, 'Notes must be text.'],
  ];
  for (const [name, requestBody, message] of invalidBodies) {
    test(`400 when ${name}, before any database access`, async () => {
      const { response, body } = await patch(12, 501, requestBody);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingUpdated();
    });
  }

  // ---------- duplicate identifiers ----------
  for (const [name, identifier, shown] of [
    ['same text', 'Bike 02', 'Bike 02'],
    ['different case', 'bike 02', 'bike 02'],
    ['surrounding spaces', '  BIKE 03  ', 'BIKE 03'],
  ]) {
    test(`409 when the new identifier matches another asset of the listing (${name}); nothing is updated`, async () => {
      const { response, body } = await patch(12, 501, { assetIdentifier: identifier, status: 'RETIRED' });
      assert.equal(response.status, 409);
      assert.deepEqual(body, { status: 'error', message: `Asset identifier "${shown}" is already used by another asset of this listing.` });
      assertNothingUpdated({ transactionStarted: true });
      assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalAsset.findMany']);
    });
  }

  test('409 also matches another identifier stored with stray spaces', async () => {
    rows = [
      detailListing(12, {
        assets: [
          { id: 501, rentalListingId: 12, assetIdentifier: 'Bike 01', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] },
          { id: 509, rentalListingId: 12, assetIdentifier: ' Bike 09 ', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] },
        ],
      }),
    ];
    const { response } = await patch(12, 501, { assetIdentifier: 'bike 09' });
    assert.equal(response.status, 409);
    assert.equal(assetOf(12, 501).assetIdentifier, 'Bike 01');
  });

  // ---------- missing listing or asset ----------
  test('404 when the rental listing does not exist', async () => {
    const { response, body } = await patch(999, 501, { status: 'RENTED' });
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  test('404 when the asset does not exist', async () => {
    const { response, body } = await patch(12, 999, { status: 'RENTED' });
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Asset with ID 999 was not found in rental 12.' });
    assertNothingUpdated({ transactionStarted: true });
  });

  test("404 when the asset belongs to another listing; that listing's asset is untouched", async () => {
    const { response, body } = await patch(12, 601, { status: 'RETIRED' });
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Asset with ID 601 was not found in rental 12.' });
    assert.equal(assetOf(13, 601).status, 'AVAILABLE');
    assertNothingUpdated({ transactionStarted: true });
  });

  // ---------- authentication and ownership ----------
  const authCases = [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ];
  for (const [name, token, status] of authCases) {
    test(`${status} for ${name}; nothing is updated`, async () => {
      const realToken = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await patch(12, 501, { status: 'RETIRED' }, { token: realToken });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assertNothingUpdated();
    });
  }

  test('403 for a user without a provider profile, checked before the ids and body', async () => {
    for (const [rentalId, assetId, requestBody] of [[12, 501, { status: 'RETIRED' }], ['abc', 'xyz', {}]]) {
      const { response, body } = await patch(rentalId, assetId, requestBody, { token: tokenFor(2) });
      assert.equal(response.status, 403);
      assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to manage rental assets.' });
    }
    assertNothingUpdated();
  });

  test("403 when another provider tries to update the listing's asset; nothing is updated", async () => {
    const { response, body } = await patch(12, 501, { status: 'RETIRED' }, { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only update assets of your own rental listings.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  // ---------- database errors ----------
  test('rolls back when the update fails: nothing changes, and the next request works', async () => {
    console.error = () => {};
    failAssetUpdateWith = new Error('connection lost mid-update');
    const { response, body } = await patch(12, 501, { assetIdentifier: 'Bike 10', status: 'RETIRED' });
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while updating the rental asset' });
    assert.ok(txLog.includes('rentalAsset.update'), 'the update was attempted');
    assertNothingUpdated({ transactionStarted: true });

    failAssetUpdateWith = null;
    const retry = await patch(12, 501, { assetIdentifier: 'Bike 10', status: 'RETIRED' });
    assert.equal(retry.response.status, 200);
    assert.deepEqual(publicFields(assetOf(12, 501)), { ...ORIGINAL_501, assetIdentifier: 'Bike 10', status: 'RETIRED' });
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failTransactionStartWith = new Error('secret internal failure at db.internal:4000');
    const { response, body } = await patch(12, 501, { status: 'RETIRED' });
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret internal failure'));
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await patch(12, 501, { status: 'RETIRED' });
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('503 when the transaction cannot start or times out (P2028)', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6.0.0' });
    const { response } = await patch(12, 501, { status: 'RETIRED' });
    assert.equal(response.status, 503);
  });

  test('response never exposes private or internal fields', async () => {
    const { body } = await patch(12, 501, { notes: 'ok' });
    const text = JSON.stringify(body);
    for (const secret of ['"rentalListingId"', '"bookings"', '"providerId"', 'passwordHash', 'provider@campus.ac.lk', 'student-id.pdf', 'internal admin note']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  // ---------- existing endpoints ----------
  test('GET /api/rentals, GET /api/rentals/:id, POST /api/rentals and POST /api/rentals/:id/assets keep working', async () => {
    assert.equal((await get('/api/rentals')).response.status, 200);
    assert.equal((await get('/api/rentals/12')).response.status, 200);

    const send = (path, body) =>
      fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
        body: JSON.stringify(body),
      });
    const added = await send('/api/rentals/12/assets', { assets: [{ assetIdentifier: 'Bike 04' }] });
    assert.equal(added.status, 201);

    const created = await send('/api/rentals', {
      title: 'Bikes', description: 'Two bikes', condition: 'Good', rentalPrice: 500, itemType: 'OTHER', categoryId: 1,
      assets: [{ assetIdentifier: 'Bike 01' }],
    });
    assert.equal(created.status, 201);
  });
});

describe('DELETE /api/rentals/:id/assets/:assetId', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const remove = async (rentalId, assetId, { token = tokenFor(1) } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals/${rentalId}/assets/${assetId}`, {
      method: 'DELETE',
      headers: { ...(token && { Authorization: `Bearer ${token}` }) },
    });
    return { response, body: await response.json() };
  };
  const assetIdsOf = (rentalId) => rows.find((row) => row.id === rentalId).assets.map((asset) => asset.id).sort((a, b) => a - b);

  // Listing 12 (provider 7): assets 501, 502, 503. Listing 13 (provider 7): asset 601 only.
  beforeEach(() => {
    rows = [
      detailListing(12),
      detailListing(13, {
        assets: [{ id: 601, rentalListingId: 13, assetIdentifier: 'Scooter A', status: 'AVAILABLE', notes: null, createdAt: NOW, bookings: [] }],
      }),
    ];
  });

  // Every asset is still there, and (when the request failed early) the database was never asked
  const assertNothingDeleted = ({ transactionStarted = false } = {}) => {
    assert.deepEqual(assetIdsOf(12), [501, 502, 503], 'listing 12 assets unchanged');
    assert.deepEqual(assetIdsOf(13), [601], 'listing 13 assets unchanged');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
    assert.ok(!txLog.includes('rentalAsset.delete') || failAssetDeleteWith, 'no delete written');
  };

  // ---------- success ----------
  test('deletes the asset: 200 with the deleted asset', async () => {
    const { response, body } = await remove(12, 502);
    assert.equal(response.status, 200);
    assert.deepEqual(body, {
      status: 'success',
      message: 'Asset deleted successfully.',
      data: {
        rentalId: 12,
        asset: { id: 502, assetIdentifier: 'Bike 02', status: 'RENTED', notes: 'Basket fitted', createdAt: '2026-11-02T10:00:00.000Z' },
      },
    });
  });

  test('deletes only the requested asset; other assets and listings are untouched', async () => {
    await remove(12, 502);
    assert.deepEqual(assetIdsOf(12), [501, 503]);
    assert.deepEqual(assetIdsOf(13), [601]);
    const { body } = await get('/api/rentals/12');
    assert.deepEqual(body.data.assets.map((asset) => asset.assetIdentifier), ['Bike 01', 'Bike 03']);
  });

  test('steps run in one transaction: find listing, find asset, check bookings, count assets, delete', async () => {
    await remove(12, 501);
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalBooking.count', 'rentalAsset.count', 'rentalAsset.delete']);
  });

  test('deleting the same asset twice gives 404 the second time', async () => {
    assert.equal((await remove(12, 501)).response.status, 200);
    const { response, body } = await remove(12, 501);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Asset with ID 501 was not found in rental 12.' });
    assert.deepEqual(assetIdsOf(12), [502, 503]);
  });

  test('assets can be deleted one by one until one is left', async () => {
    assert.equal((await remove(12, 501)).response.status, 200);
    assert.equal((await remove(12, 503)).response.status, 200);
    assert.deepEqual(assetIdsOf(12), [502]);
    assert.equal((await remove(12, 502)).response.status, 409);
    assert.deepEqual(assetIdsOf(12), [502]);
  });

  test('the owner can delete an asset of an INACTIVE listing', async () => {
    rows = [detailListing(12, { status: 'INACTIVE' })];
    const { response } = await remove(12, 501);
    assert.equal(response.status, 200);
    assert.deepEqual(assetIdsOf(12), [502, 503]);
  });

  test('a request body is ignored', async () => {
    const response = await fetch(`${baseUrl}/api/rentals/12/assets/501`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
      body: JSON.stringify({ id: 502, rentalListingId: 13 }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(assetIdsOf(12), [502, 503]);
    assert.deepEqual(assetIdsOf(13), [601]);
  });

  test('bookings of other assets do not block the delete and are left untouched', async () => {
    bookings = [{ id: 70, rentalListingId: 12, rentalAssetId: 502, status: 'ACCEPTED' }];
    const { response } = await remove(12, 501);
    assert.equal(response.status, 200);
    assert.deepEqual(bookings, [{ id: 70, rentalListingId: 12, rentalAssetId: 502, status: 'ACCEPTED' }]);
  });

  // ---------- refused deletes ----------
  for (const status of ['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'COMPLETED']) {
    test(`409 when the asset has a ${status} booking; the asset and booking are kept`, async () => {
      bookings = [{ id: 70, rentalListingId: 12, rentalAssetId: 501, status }];
      const { response, body } = await remove(12, 501);
      assert.equal(response.status, 409);
      assert.deepEqual(body, {
        status: 'error',
        message: 'This asset has bookings and cannot be deleted. Set its status to RETIRED to stop it being rented.',
      });
      assertNothingDeleted({ transactionStarted: true });
      assert.deepEqual(bookings, [{ id: 70, rentalListingId: 12, rentalAssetId: 501, status }], 'booking still linked to the asset');
      assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalAsset.findFirst', 'rentalBooking.count']);
    });
  }

  test("409 when deleting the listing's only asset; it is kept", async () => {
    const { response, body } = await remove(13, 601);
    assert.equal(response.status, 409);
    assert.deepEqual(body, {
      status: 'error',
      message: "A rental listing must keep at least one physical asset. Set this asset's status to RETIRED instead.",
    });
    assertNothingDeleted({ transactionStarted: true });
  });

  test('the booking check comes before the last-asset check', async () => {
    bookings = [{ id: 71, rentalListingId: 13, rentalAssetId: 601, status: 'COMPLETED' }];
    const { body } = await remove(13, 601);
    assert.match(body.message, /has bookings/);
  });

  // ---------- invalid ids ----------
  for (const badId of ['abc', '0', '-1', '1.5', '1e3', '2147483648']) {
    test(`400 for rental id ${badId}, before any database access`, async () => {
      const { response, body } = await remove(badId, 501);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assertNothingDeleted();
    });
    test(`400 for asset id ${badId}, before any database access`, async () => {
      const { response, body } = await remove(12, badId);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Asset ID must be a valid positive integer.' });
      assertNothingDeleted();
    });
  }

  // ---------- missing listing or asset ----------
  test('404 when the rental listing does not exist', async () => {
    const { response, body } = await remove(999, 501);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
    assertNothingDeleted({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  test('404 when the asset does not exist', async () => {
    const { response, body } = await remove(12, 999);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Asset with ID 999 was not found in rental 12.' });
    assertNothingDeleted({ transactionStarted: true });
  });

  test('404 when the asset belongs to another listing; it is not deleted', async () => {
    const { response, body } = await remove(12, 601);
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Asset with ID 601 was not found in rental 12.' });
    assertNothingDeleted({ transactionStarted: true });
  });

  // ---------- authentication and ownership ----------
  const authCases = [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ];
  for (const [name, token, status] of authCases) {
    test(`${status} for ${name}; nothing is deleted`, async () => {
      const realToken = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await remove(12, 501, { token: realToken });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assertNothingDeleted();
    });
  }

  test('403 for a user without a provider profile, checked before the ids', async () => {
    for (const [rentalId, assetId] of [[12, 501], ['abc', 'xyz']]) {
      const { response, body } = await remove(rentalId, assetId, { token: tokenFor(2) });
      assert.equal(response.status, 403);
      assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to manage rental assets.' });
    }
    assertNothingDeleted();
  });

  test("403 when another provider tries to delete the listing's asset; nothing is deleted", async () => {
    const { response, body } = await remove(12, 501, { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only delete assets of your own rental listings.' });
    assertNothingDeleted({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  // ---------- database errors ----------
  test('rolls back when the delete fails: the asset is kept, and the next request works', async () => {
    console.error = () => {};
    failAssetDeleteWith = new Error('connection lost mid-delete');
    const { response, body } = await remove(12, 501);
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while deleting the rental asset' });
    assert.ok(txLog.includes('rentalAsset.delete'), 'the delete was attempted');
    assertNothingDeleted({ transactionStarted: true });

    failAssetDeleteWith = null;
    assert.equal((await remove(12, 501)).response.status, 200);
    assert.deepEqual(assetIdsOf(12), [502, 503]);
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failTransactionStartWith = new Error('secret internal failure at db.internal:4000');
    const { response, body } = await remove(12, 501);
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret internal failure'));
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await remove(12, 501);
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('503 when the transaction cannot start or times out (P2028)', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6.0.0' });
    const { response } = await remove(12, 501);
    assert.equal(response.status, 503);
  });

  test('response never exposes private or internal fields', async () => {
    const { body } = await remove(12, 501);
    const text = JSON.stringify(body);
    for (const secret of ['"rentalListingId"', '"bookings"', '"providerId"', 'passwordHash', 'provider@campus.ac.lk', 'student-id.pdf', 'internal admin note']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  // ---------- existing endpoints ----------
  test('every other rental endpoint keeps working', async () => {
    assert.equal((await get('/api/rentals')).response.status, 200);
    assert.equal((await get('/api/rentals/12')).response.status, 200);

    const send = (method, path, body) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
        body: JSON.stringify(body),
      });
    assert.equal((await send('POST', '/api/rentals/12/assets', { assets: [{ assetIdentifier: 'Bike 04' }] })).status, 201);
    assert.equal((await send('PATCH', '/api/rentals/12/assets/501', { status: 'MAINTENANCE' })).status, 200);
    const created = await send('POST', '/api/rentals', {
      title: 'Bikes', description: 'Two bikes', condition: 'Good', rentalPrice: 500, itemType: 'OTHER', categoryId: 1,
      assets: [{ assetIdentifier: 'Bike 01' }],
    });
    assert.equal(created.status, 201);
  });
});

describe('PATCH /api/rentals/:id', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const patch = async (rentalId, body, { token = tokenFor(1) } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals/${rentalId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    return { response, body: await response.json() };
  };
  const rowOf = (id) => rows.find((row) => row.id === id);

  // 12: VEHICLE (provider 7), 14: EQUIPMENT (provider 7), 15: OTHER (provider 7)
  beforeEach(() => {
    rows = [
      detailListing(12),
      detailListing(14, {
        itemType: 'EQUIPMENT',
        vehicleDetail: null,
        equipmentDetail: { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' },
      }),
      detailListing(15, { itemType: 'OTHER', vehicleDetail: null }),
    ];
  });

  // Every listing is exactly as it was, and (when the request failed early) the database was never asked.
  // Compared as JSON: Prisma Decimals cannot be structuredClone'd, and JSON keeps every stored value.
  let snapshot;
  beforeEach(() => {
    snapshot = JSON.stringify(rows);
  });
  const assertNothingUpdated = ({ transactionStarted = false } = {}) => {
    assert.equal(JSON.stringify(rows), snapshot, 'no listing changed');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
    assert.ok(!txLog.includes('rentalListing.update') || failListingUpdateWith, 'no update written');
  };

  // ---------- success ----------
  test('updates only the title: 200 with the listing in the GET /api/rentals/:id shape', async () => {
    const before = (await get('/api/rentals/12')).body.data;
    const { response, body } = await patch(12, { title: '  Honda Dio scooters  ' });
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    assert.equal(body.message, 'Rental listing updated successfully.');
    assert.deepEqual(body.data, { ...before, title: 'Honda Dio scooters', updatedAt: '2026-12-05T09:00:00.000Z' });
    assert.deepEqual(lastListingUpdateArgs.data, { title: 'Honda Dio scooters' });
    assert.deepEqual(lastListingUpdateArgs.where, { id: 12 });
  });

  test('the change is stored: GET /api/rentals/:id returns exactly the updated listing', async () => {
    const updated = (await patch(12, { condition: 'Excellent', rentalPrice: 1800 })).body.data;
    const { body } = await get('/api/rentals/12');
    assert.deepEqual(body.data, updated);
  });

  test('steps run in one transaction: find listing, then update', async () => {
    await patch(12, { title: 'New title' });
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalListing.update']);
  });

  test('updates every listing field at once, with the category checked in the same transaction', async () => {
    // Listing 14 is EQUIPMENT, so it may use the equipment category (a VEHICLE listing may not; tested below)
    const { response, body } = await patch(14, {
      title: 'Camping kit',
      description: '  Tent and stove  ',
      condition: 'Like new',
      rentalPrice: '2500.50',
      rentalPeriod: 'WEEKLY',
      categoryId: 2,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, {
      title: 'Camping kit',
      description: 'Tent and stove',
      condition: 'Like new',
      rentalPrice: '2500.50',
      rentalPeriod: 'WEEKLY',
      categoryId: 2,
    });
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'category.findUnique', 'rentalListing.update']);
    assert.equal(body.data.rentalPrice, 2500.5);
    assert.equal(body.data.rentalPeriod, 'WEEKLY');
    assert.deepEqual(body.data.category, { id: 2, name: 'Event & Camping Equipment', slug: 'equipment' });
  });

  for (const [sent, stored, shown] of [[1500, '1500', 1500], [99.9, '99.9', 99.9], ['0.01', '0.01', 0.01], [99999999.99, '99999999.99', 99999999.99]]) {
    test(`rentalPrice ${JSON.stringify(sent)} is stored exactly as ${stored}`, async () => {
      const { response, body } = await patch(12, { rentalPrice: sent });
      assert.equal(response.status, 200);
      assert.equal(lastListingUpdateArgs.data.rentalPrice, stored);
      assert.equal(body.data.rentalPrice, shown);
    });
  }

  test('updates vehicle details; the pickup location and coordinates are unchanged', async () => {
    const { response, body } = await patch(12, { vehicle: { vehicleType: 'CAR', makeModel: ' Toyota Vitz ', specifications: 'Automatic' } });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { vehicleType: 'CAR', makeModel: 'Toyota Vitz', specifications: 'Automatic' } } });
    assert.deepEqual(body.data.vehicle, {
      vehicleType: 'CAR',
      makeModel: 'Toyota Vitz',
      specifications: 'Automatic',
      pickupLocationName: 'Main Gate',
      latitude: 6.9022,
      longitude: 79.8612,
    });
  });

  test('null or blank specifications clear them', async () => {
    for (const specifications of [null, '   ']) {
      const { response, body } = await patch(12, { vehicle: { specifications } });
      assert.equal(response.status, 200);
      assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { specifications: null } } });
      assert.equal(body.data.vehicle.specifications, null);
    }
  });

  test('pickup location and coordinates sent with vehicle details are ignored', async () => {
    const { response, body } = await patch(12, {
      vehicle: { makeModel: 'Honda Dio 2024', pickupLocationName: 'Somewhere else', latitude: 7.1, longitude: 80.1 },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { makeModel: 'Honda Dio 2024' } } });
    assert.equal(body.data.vehicle.pickupLocationName, 'Main Gate');
    assert.equal(body.data.vehicle.latitude, 6.9022);
  });

  test('updates equipment details of an EQUIPMENT listing; its pickup location is unchanged', async () => {
    const { response, body } = await patch(14, { equipment: { equipmentType: 'EVENT', specifications: 'PA system', pickupLocationName: 'Elsewhere' } });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { equipmentDetail: { update: { equipmentType: 'EVENT', specifications: 'PA system' } } });
    assert.deepEqual(body.data.equipment, { equipmentType: 'EVENT', specifications: 'PA system', pickupLocationName: 'Hostel B' });
    assert.equal(body.data.vehicle, null);
  });

  test('listing fields and details can change in the same request', async () => {
    const { response, body } = await patch(12, { title: 'Two scooters', vehicle: { makeModel: 'Honda Dio' } });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { title: 'Two scooters', vehicleDetail: { update: { makeModel: 'Honda Dio' } } });
    assert.equal(body.data.title, 'Two scooters');
  });

  test('an OTHER listing can update its listing fields', async () => {
    const { response, body } = await patch(15, { rentalPeriod: 'HOURLY' });
    assert.equal(response.status, 200);
    assert.equal(body.data.rentalPeriod, 'HOURLY');
  });

  test('physical assets and images are preserved', async () => {
    const before = (await get('/api/rentals/12')).body.data;
    const { body } = await patch(12, { title: 'New title', description: 'New description' });
    assert.deepEqual(body.data.assets, before.assets);
    assert.deepEqual(body.data.images, before.images);
    assert.equal(JSON.stringify(rowOf(12).assets), JSON.stringify(JSON.parse(snapshot).find((row) => row.id === 12).assets));
  });

  test('protected fields are ignored: id, provider, item type, status, dates, assets, images', async () => {
    const { response, body } = await patch(12, {
      id: 99, providerId: 8, provider: { id: 8 }, itemType: 'EQUIPMENT', status: 'DEACTIVATED',
      createdAt: '2030-01-01T00:00:00.000Z', updatedAt: '2030-01-01T00:00:00.000Z',
      assets: [{ assetIdentifier: 'Injected' }], images: [{ imageUrl: 'https://evil.example/x.jpg' }],
      title: 'Only this changes',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs, { where: { id: 12 }, data: { title: 'Only this changes' } });
    assert.equal(body.data.id, 12);
    assert.equal(body.data.provider.id, 7);
    assert.equal(body.data.itemType, 'VEHICLE');
    assert.equal(body.data.status, 'ACTIVE');
    assert.equal(body.data.createdAt, '2026-11-01T08:00:00.000Z');
    assert.equal(body.data.assets.length, 3);
    assert.equal(body.data.images.length, 2);
  });

  test('the owner can update an INACTIVE listing; it stays INACTIVE', async () => {
    rows = [detailListing(12, { status: 'INACTIVE' })];
    const { response, body } = await patch(12, { title: 'Back soon' });
    assert.equal(response.status, 200);
    assert.equal(body.data.status, 'INACTIVE');
  });

  test('maximum lengths are accepted (an emoji counts as one character)', async () => {
    const { response } = await patch(12, {
      title: '🚲'.repeat(200),
      condition: 'c'.repeat(100),
      vehicle: { makeModel: 'm'.repeat(150) },
    });
    assert.equal(response.status, 200);
  });

  // ---------- invalid rental id ----------
  for (const badId of ['abc', '0', '-1', '1.5', '1e3', '0x1A', '2147483648']) {
    test(`400 for rental id ${badId}, before any database access`, async () => {
      const { response, body } = await patch(badId, { title: 'x' });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assertNothingUpdated();
    });
  }

  // ---------- invalid body (rejected before any database access) ----------
  const NO_FIELDS =
    'Provide at least one field to update: title, description, condition, rentalPrice, rentalPeriod, categoryId, ' +
    'vehicle (vehicleType, makeModel, specifications) or equipment (equipmentType, specifications).';
  const PRICE_RULE = 'Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).';
  const invalidBodies = [
    ['body is an array', [{ title: 'x' }], 'Request body must be a JSON object.'],
    ['body is empty', {}, NO_FIELDS],
    ['only protected fields', { id: 5, providerId: 8, status: 'INACTIVE', itemType: 'OTHER' }, NO_FIELDS],
    ['only the pickup location', { vehicle: { pickupLocationName: 'X', latitude: 7, longitude: 80 } }, NO_FIELDS],
    ['empty vehicle details', { vehicle: {} }, NO_FIELDS],
    ['vehicle details null', { vehicle: null }, 'Vehicle details must be an object.'],
    ['vehicle details an array', { vehicle: [] }, 'Vehicle details must be an object.'],
    ['equipment details text', { equipment: 'tent' }, 'Equipment details must be an object.'],
    ['title null', { title: null }, 'Title is required.'],
    ['title blank', { title: '   ' }, 'Title is required.'],
    ['title too long', { title: 't'.repeat(201) }, 'Title must be 200 characters or fewer.'],
    ['description empty', { description: '' }, 'Description is required.'],
    ['description not text', { description: 5 }, 'Description is required.'],
    ['description too long', { description: 'd'.repeat(65536) }, 'Description is too long.'],
    ['condition blank', { condition: ' ' }, 'Condition is required.'],
    ['condition too long', { condition: 'c'.repeat(101) }, 'Condition must be 100 characters or fewer.'],
    ['price zero', { rentalPrice: 0 }, PRICE_RULE],
    ['price negative', { rentalPrice: -5 }, PRICE_RULE],
    ['price with 3 decimals', { rentalPrice: 1.234 }, PRICE_RULE],
    ['price not a number', { rentalPrice: 'abc' }, PRICE_RULE],
    ['price too large', { rentalPrice: 100000000 }, PRICE_RULE],
    ['price null', { rentalPrice: null }, PRICE_RULE],
    ['rental period lower-case', { rentalPeriod: 'daily' }, 'Rental period must be one of: HOURLY, DAILY, WEEKLY, MONTHLY.'],
    ['categoryId text', { categoryId: '1' }, 'categoryId must be a positive whole number.'],
    ['categoryId zero', { categoryId: 0 }, 'categoryId must be a positive whole number.'],
    ['categoryId decimal', { categoryId: 1.5 }, 'categoryId must be a positive whole number.'],
    ['categoryId too large', { categoryId: 2147483648 }, 'categoryId must be a positive whole number.'],
    ['vehicle type unknown', { vehicle: { vehicleType: 'TRUCK' } }, 'Vehicle type must be one of: MOTORCYCLE, CAR, THREE_WHEELER, BICYCLE.'],
    ['make and model blank', { vehicle: { makeModel: '' } }, 'Make and model is required.'],
    ['make and model too long', { vehicle: { makeModel: 'm'.repeat(151) } }, 'Make and model must be 150 characters or fewer.'],
    ['specifications not text', { vehicle: { specifications: 5 } }, 'Specifications must be text.'],
    ['equipment type unknown', { equipment: { equipmentType: 'TOOLS' } }, 'Equipment type must be one of: CAMPING, SPORTS, EVENT, ACADEMIC, OTHER.'],
    ['one valid and one invalid field', { title: 'Fine', rentalPrice: -1 }, PRICE_RULE],
  ];
  for (const [name, requestBody, message] of invalidBodies) {
    test(`400 when ${name}, before any database access`, async () => {
      const { response, body } = await patch(12, requestBody);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingUpdated();
    });
  }

  // ---------- rules checked inside the transaction ----------
  const inTransaction = [
    ['vehicle details on an EQUIPMENT listing', 14, { vehicle: { makeModel: 'x' } }, 'Vehicle details can only be updated on VEHICLE listings.'],
    ['vehicle details on an OTHER listing', 15, { vehicle: { makeModel: 'x' } }, 'Vehicle details can only be updated on VEHICLE listings.'],
    ['equipment details on a VEHICLE listing', 12, { equipment: { equipmentType: 'EVENT' } }, 'Equipment details can only be updated on EQUIPMENT listings.'],
    ['a category that does not exist', 12, { categoryId: 99 }, 'categoryId must refer to an active rental category.'],
    ['a marketplace category', 12, { categoryId: 3 }, 'categoryId must refer to an active rental category.'],
    ['an inactive rental category', 12, { categoryId: 4 }, 'categoryId must refer to an active rental category.'],
    ['a VEHICLE listing moved to the equipment category', 12, { categoryId: 2 },
      'The "Event & Camping Equipment" category is for EQUIPMENT listings, not VEHICLE listings.'],
    ['an EQUIPMENT listing moved to the vehicles category', 14, { categoryId: 1 },
      'The "Vehicles" category is for VEHICLE listings, not EQUIPMENT listings.'],
  ];
  for (const [name, rentalId, requestBody, message] of inTransaction) {
    test(`400 for ${name}; nothing is updated`, async () => {
      const { response, body } = await patch(rentalId, { title: 'Changed', ...requestBody });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingUpdated({ transactionStarted: true });
    });
  }

  test('a listing may keep or move to a category of its own kind, and OTHER listings are not restricted', async () => {
    assert.equal((await patch(12, { categoryId: 1 })).response.status, 200);
    assert.equal((await patch(14, { categoryId: 2 })).response.status, 200);
    assert.equal((await patch(15, { categoryId: 2 })).response.status, 200);
    assert.equal((await patch(15, { categoryId: 1 })).response.status, 200);
  });

  // ---------- missing listing, authentication and ownership ----------
  test('404 when the rental listing does not exist', async () => {
    const { response, body } = await patch(999, { title: 'x' });
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  const authCases = [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ];
  for (const [name, token, status] of authCases) {
    test(`${status} for ${name}; nothing is updated`, async () => {
      const realToken = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await patch(12, { title: 'Hacked' }, { token: realToken });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assertNothingUpdated();
    });
  }

  test('403 for a user without a provider profile, checked before the id and body', async () => {
    for (const [rentalId, requestBody] of [[12, { title: 'x' }], ['abc', {}]]) {
      const { response, body } = await patch(rentalId, requestBody, { token: tokenFor(2) });
      assert.equal(response.status, 403);
      assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to update rental listings.' });
    }
    assertNothingUpdated();
  });

  test('403 when another provider tries to update the listing; nothing is updated', async () => {
    const { response, body } = await patch(12, { title: 'Hacked' }, { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only update your own rental listings.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  // ---------- database errors ----------
  test('rolls back when the update fails: nothing changes, and the next request works', async () => {
    console.error = () => {};
    failListingUpdateWith = new Error('connection lost mid-update');
    const { response, body } = await patch(12, { title: 'New title', vehicle: { makeModel: 'New model' } });
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while updating the rental' });
    assert.ok(txLog.includes('rentalListing.update'), 'the update was attempted');
    assertNothingUpdated({ transactionStarted: true });

    failListingUpdateWith = null;
    const retry = await patch(12, { title: 'New title', vehicle: { makeModel: 'New model' } });
    assert.equal(retry.response.status, 200);
    assert.equal(rowOf(12).title, 'New title');
    assert.equal(rowOf(12).vehicleDetail.makeModel, 'New model');
  });

  test('a VEHICLE listing with no vehicle details row: 500, nothing changes', async () => {
    console.error = () => {};
    rows = [detailListing(12, { vehicleDetail: null })];
    snapshot = JSON.stringify(rows);
    const { response } = await patch(12, { title: 'x', vehicle: { makeModel: 'y' } });
    assert.equal(response.status, 500);
    // The update was attempted and failed (Prisma P2025), so the transaction kept nothing
    assert.ok(txLog.includes('rentalListing.update'));
    assert.equal(JSON.stringify(rows), snapshot, 'no listing changed');
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failTransactionStartWith = new Error('secret internal failure at db.internal:4000');
    const { response, body } = await patch(12, { title: 'x' });
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret internal failure'));
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await patch(12, { title: 'x' });
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('503 when the transaction cannot start or times out (P2028)', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6.0.0' });
    const { response } = await patch(12, { title: 'x' });
    assert.equal(response.status, 503);
  });

  test('response never exposes private provider or account data', async () => {
    const { body } = await patch(12, { title: 'x' });
    const text = JSON.stringify(body);
    for (const secret of ['passwordHash', '$2b$10$secret', 'owner@campus.ac.lk', 'student-id.pdf', 'internal admin note', 'Private profile text', '"userId"', '"providerId"', '"categoryId"', '"rentalListingId"', '"bookings"']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  // ---------- existing endpoints ----------
  test('every other rental endpoint keeps working', async () => {
    assert.equal((await get('/api/rentals')).response.status, 200);
    assert.equal((await get('/api/rentals/12')).response.status, 200);

    const send = (method, path, body) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
        ...(body && { body: JSON.stringify(body) }),
      });
    assert.equal((await send('POST', '/api/rentals/12/assets', { assets: [{ assetIdentifier: 'Bike 04' }] })).status, 201);
    assert.equal((await send('PATCH', '/api/rentals/12/assets/501', { status: 'MAINTENANCE' })).status, 200);
    assert.equal((await send('DELETE', '/api/rentals/12/assets/502')).status, 200);
    const created = await send('POST', '/api/rentals', {
      title: 'Bikes', description: 'Two bikes', condition: 'Good', rentalPrice: 500, itemType: 'OTHER', categoryId: 1,
      assets: [{ assetIdentifier: 'Bike 01' }],
    });
    assert.equal(created.status, 201);
  });
});

describe('PATCH /api/rentals/:id/location', () => {
  const jwtSecret = () => process.env.JWT_SECRET || 'unimart_default_jwt_secret';
  const tokenFor = (userId, options = {}) => jwt.sign({ id: userId }, jwtSecret(), { expiresIn: '1h', ...options });
  const patchLocation = async (rentalId, body, { token = tokenFor(1), raw } = {}) => {
    const response = await fetch(`${baseUrl}/api/rentals/${rentalId}/location`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: raw ?? JSON.stringify(body),
    });
    return { response, body: await response.json() };
  };
  const rowOf = (id) => rows.find((row) => row.id === id);

  // 12: VEHICLE at Main Gate (6.9022, 79.8612); 14: EQUIPMENT at Hostel B; 15: OTHER (no location). All provider 7.
  beforeEach(() => {
    rows = [
      detailListing(12),
      detailListing(14, {
        itemType: 'EQUIPMENT',
        vehicleDetail: null,
        equipmentDetail: { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Hostel B' },
      }),
      detailListing(15, { itemType: 'OTHER', vehicleDetail: null }),
    ];
  });

  // Every listing is exactly as it was (compared as JSON: Prisma Decimals cannot be structuredClone'd),
  // and (when the request failed early) the database was never asked
  let snapshot;
  beforeEach(() => {
    snapshot = JSON.stringify(rows);
  });
  const assertNothingUpdated = ({ transactionStarted = false } = {}) => {
    assert.equal(JSON.stringify(rows), snapshot, 'no listing changed');
    assert.equal(transactionCalls, transactionStarted ? 1 : 0, transactionStarted ? 'one transaction' : 'no transaction started');
    assert.ok(!txLog.includes('rentalListing.update') || failListingUpdateWith, 'no update written');
  };

  // ---------- successful updates ----------
  test('full update of a vehicle listing: 200 with the listing in the GET /api/rentals/:id shape', async () => {
    const before = (await get('/api/rentals/12')).body.data;
    const { response, body } = await patchLocation(12, {
      pickupLocationName: '  Sabaragamuwa Uni Main Gate  ',
      latitude: 6.7146683,
      longitude: 80.7871215,
    });
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    assert.equal(body.message, 'Pickup location updated successfully.');
    assert.deepEqual(body.data, {
      ...before,
      updatedAt: '2026-12-05T09:00:00.000Z',
      vehicle: { ...before.vehicle, pickupLocationName: 'Sabaragamuwa Uni Main Gate', latitude: 6.7146683, longitude: 80.7871215 },
    });
    assert.deepEqual(lastListingUpdateArgs, {
      where: { id: 12 },
      data: { vehicleDetail: { update: { pickupLocationName: 'Sabaragamuwa Uni Main Gate', latitude: '6.7146683', longitude: '80.7871215' } } },
    });
  });

  test('the change is stored: GET /api/rentals/:id returns exactly the updated listing', async () => {
    const updated = (await patchLocation(12, { latitude: 7.2906, longitude: 80.6337 })).body.data;
    assert.deepEqual((await get('/api/rentals/12')).body.data, updated);
  });

  test('steps run in one transaction: find listing, read current location, update', async () => {
    await patchLocation(12, { latitude: 7.2906 });
    assert.equal(transactionCalls, 1);
    assert.deepEqual(txLog, ['rentalListing.findUnique', 'rentalListing.findUnique', 'rentalListing.update']);
  });

  test('partial update: only the name; coordinates are preserved', async () => {
    const { response, body } = await patchLocation(12, { pickupLocationName: 'Library entrance' });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { pickupLocationName: 'Library entrance' } } });
    assert.deepEqual(
      { name: body.data.vehicle.pickupLocationName, lat: body.data.vehicle.latitude, lng: body.data.vehicle.longitude },
      { name: 'Library entrance', lat: 6.9022, lng: 79.8612 }
    );
  });

  test('partial update: only the latitude; the name and longitude are preserved', async () => {
    const { response, body } = await patchLocation(12, { latitude: 7.5 });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { latitude: '7.5000000' } } });
    assert.deepEqual(
      { name: body.data.vehicle.pickupLocationName, lat: body.data.vehicle.latitude, lng: body.data.vehicle.longitude },
      { name: 'Main Gate', lat: 7.5, lng: 79.8612 }
    );
  });

  test('partial update: only the longitude; the name and latitude are preserved', async () => {
    const { response, body } = await patchLocation(12, { longitude: 81.25 });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { longitude: '81.2500000' } } });
    assert.equal(body.data.vehicle.latitude, 6.9022);
    assert.equal(body.data.vehicle.longitude, 81.25);
  });

  test('coordinates are stored to 7 decimal places', async () => {
    const { body } = await patchLocation(12, { latitude: 6.123456789, longitude: -0.000000049 });
    assert.deepEqual(lastListingUpdateArgs.data, { vehicleDetail: { update: { latitude: '6.1234568', longitude: '-0.0000000' } } });
    assert.equal(body.data.vehicle.latitude, 6.1234568);
  });

  test('an EQUIPMENT listing can update its pickup location name', async () => {
    const { response, body } = await patchLocation(14, { pickupLocationName: 'Sports complex' });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs.data, { equipmentDetail: { update: { pickupLocationName: 'Sports complex' } } });
    assert.deepEqual(body.data.equipment, { equipmentType: 'CAMPING', specifications: '4-person tent', pickupLocationName: 'Sports complex' });
  });

  test('the owner can update the location of an INACTIVE listing; it stays INACTIVE', async () => {
    rows = [detailListing(12, { status: 'INACTIVE' })];
    const { response, body } = await patchLocation(12, { latitude: 7 });
    assert.equal(response.status, 200);
    assert.equal(body.data.status, 'INACTIVE');
  });

  test('a 255-character name is accepted (an emoji counts as one character)', async () => {
    const { response } = await patchLocation(12, { pickupLocationName: '📍'.repeat(255) });
    assert.equal(response.status, 200);
  });

  // ---------- boundaries ----------
  for (const [latitude, longitude] of [[90, 180], [-90, -180], [90, -180], [-90, 180], [0, 1], [1, 0], [0.0000001, 0]]) {
    test(`accepts latitude ${latitude} and longitude ${longitude}`, async () => {
      const { response, body } = await patchLocation(12, { latitude, longitude });
      assert.equal(response.status, 200);
      assert.equal(body.data.vehicle.latitude, latitude);
      assert.equal(body.data.vehicle.longitude, longitude);
    });
  }

  // ---------- preservation of everything else ----------
  test('assets, images, listing information and vehicle details are preserved', async () => {
    const before = (await get('/api/rentals/12')).body.data;
    const { body } = await patchLocation(12, { pickupLocationName: 'New place', latitude: 7.1, longitude: 80.2 });
    const { vehicle, updatedAt, ...rest } = body.data;
    const { vehicle: beforeVehicle, updatedAt: beforeUpdatedAt, ...beforeRest } = before;
    assert.deepEqual(rest, beforeRest, 'everything outside the pickup location is unchanged');
    assert.deepEqual(
      { vehicleType: vehicle.vehicleType, makeModel: vehicle.makeModel, specifications: vehicle.specifications },
      { vehicleType: beforeVehicle.vehicleType, makeModel: beforeVehicle.makeModel, specifications: beforeVehicle.specifications }
    );
    assert.equal(JSON.stringify(rowOf(12).assets), JSON.stringify(JSON.parse(snapshot).find((row) => row.id === 12).assets));
    assert.equal(JSON.stringify(rowOf(14)), JSON.stringify(JSON.parse(snapshot).find((row) => row.id === 14)));
  });

  test('listing fields, details, assets and protected fields sent in the body are ignored', async () => {
    const { response, body } = await patchLocation(12, {
      latitude: 7.25,
      id: 99, providerId: 8, status: 'DEACTIVATED', itemType: 'OTHER', title: 'Changed', rentalPrice: 1,
      vehicleType: 'CAR', makeModel: 'Changed', assets: [], images: [], createdAt: '2030-01-01T00:00:00.000Z',
      vehicle: { pickupLocationName: 'Nested is ignored' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(lastListingUpdateArgs, { where: { id: 12 }, data: { vehicleDetail: { update: { latitude: '7.2500000' } } } });
    assert.equal(body.data.id, 12);
    assert.equal(body.data.title, 'Rental 12');
    assert.equal(body.data.status, 'ACTIVE');
    assert.equal(body.data.rentalPrice, 1500);
    assert.equal(body.data.vehicle.makeModel, 'Honda Dio');
    assert.equal(body.data.vehicle.pickupLocationName, 'Main Gate');
    assert.equal(body.data.assets.length, 3);
  });

  // ---------- invalid coordinates and names (rejected before any database access) ----------
  const LAT_RULE = 'Latitude must be a number between -90 and 90.';
  const LNG_RULE = 'Longitude must be a number between -180 and 180.';
  const NO_FIELDS = 'Provide at least one field to update: pickupLocationName, latitude, longitude.';
  const invalidBodies = [
    ['latitude above 90', { latitude: 90.0000001 }, LAT_RULE],
    ['latitude below -90', { latitude: -91 }, LAT_RULE],
    ['longitude above 180', { longitude: 180.5 }, LNG_RULE],
    ['longitude below -180', { longitude: -181 }, LNG_RULE],
    ['latitude as text', { latitude: '6.9' }, LAT_RULE],
    ['longitude as text', { longitude: '79.8' }, LNG_RULE],
    ['latitude null', { latitude: null }, LAT_RULE],
    ['longitude null', { longitude: null }, LNG_RULE],
    ['latitude true', { latitude: true }, LAT_RULE],
    ['latitude an object', { latitude: { value: 6.9 } }, LAT_RULE],
    ['latitude an array', { latitude: [6.9] }, LAT_RULE],
    ['both coordinates 0', { latitude: 0, longitude: 0 }, 'Pickup location coordinates are required.'],
    ['valid latitude, invalid longitude', { latitude: 7, longitude: 200 }, LNG_RULE],
    ['name null', { pickupLocationName: null }, 'Pickup location name is required.'],
    ['name empty', { pickupLocationName: '' }, 'Pickup location name is required.'],
    ['name blank', { pickupLocationName: '    ' }, 'Pickup location name is required.'],
    ['name not text', { pickupLocationName: 42 }, 'Pickup location name is required.'],
    ['name too long', { pickupLocationName: 'n'.repeat(256) }, 'Pickup location name must be 255 characters or fewer.'],
    ['valid coordinates, invalid name', { pickupLocationName: '', latitude: 7, longitude: 80 }, 'Pickup location name is required.'],
    ['body empty', {}, NO_FIELDS],
    ['only unrelated fields', { title: 'x', status: 'INACTIVE' }, NO_FIELDS],
    ['only nested vehicle location', { vehicle: { latitude: 7, longitude: 80 } }, NO_FIELDS],
    ['body is an array', [{ latitude: 7 }], 'Request body must be a JSON object.'],
  ];
  for (const [name, requestBody, message] of invalidBodies) {
    test(`400 when ${name}, before any database access`, async () => {
      const { response, body } = await patchLocation(12, requestBody);
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message });
      assertNothingUpdated();
    });
  }

  for (const value of ['Infinity', 'NaN', '1e999']) {
    test(`400 when latitude is ${value} in the raw JSON`, async () => {
      const raw = value === '1e999' ? '{"latitude": 1e999}' : JSON.stringify({ latitude: value });
      const { response, body } = await patchLocation(12, null, { raw });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: LAT_RULE });
      assertNothingUpdated();
    });
  }

  // ---------- rules checked inside the transaction ----------
  test('400 when one coordinate is changed to 0 while the other is already 0', async () => {
    rows = [detailListing(12, { vehicleDetail: { ...detailListing(12).vehicleDetail, latitude: new Prisma.Decimal('0.0000000'), longitude: new Prisma.Decimal('79.8612000') } })];
    snapshot = JSON.stringify(rows);
    const { response, body } = await patchLocation(12, { longitude: 0 });
    assert.equal(response.status, 400);
    assert.deepEqual(body, { status: 'error', message: 'Pickup location coordinates are required.' });
    assertNothingUpdated({ transactionStarted: true });
  });

  test('400 when sending coordinates for an EQUIPMENT listing', async () => {
    const { response, body } = await patchLocation(14, { pickupLocationName: 'Gym', latitude: 7, longitude: 80 });
    assert.equal(response.status, 400);
    assert.deepEqual(body, { status: 'error', message: 'Equipment listings have no map coordinates; only pickupLocationName can be updated.' });
    assertNothingUpdated({ transactionStarted: true });
  });

  test('400 for an OTHER listing, which has no pickup location', async () => {
    const { response, body } = await patchLocation(15, { pickupLocationName: 'Somewhere' });
    assert.equal(response.status, 400);
    assert.deepEqual(body, { status: 'error', message: 'This listing has no pickup location to update.' });
    assertNothingUpdated({ transactionStarted: true });
  });

  test('409 when a VEHICLE listing has no vehicle details row; nothing changes', async () => {
    rows = [detailListing(12, { vehicleDetail: null })];
    snapshot = JSON.stringify(rows);
    const { response, body } = await patchLocation(12, { latitude: 7 });
    assert.equal(response.status, 409);
    assert.deepEqual(body, { status: 'error', message: 'This listing has no pickup location details to update.' });
    assertNothingUpdated({ transactionStarted: true });
  });

  // ---------- invalid rental id ----------
  for (const badId of ['abc', '0', '-1', '1.5', '1e3', '0x1A', '%20', '2147483648']) {
    test(`400 for rental id ${JSON.stringify(badId)}, before any database access`, async () => {
      const { response, body } = await patchLocation(badId, { latitude: 7 });
      assert.equal(response.status, 400);
      assert.deepEqual(body, { status: 'error', message: 'Rental ID must be a valid positive integer.' });
      assertNothingUpdated();
    });
  }

  // ---------- missing listing, authentication and ownership ----------
  test('404 when the rental listing does not exist', async () => {
    const { response, body } = await patchLocation(999, { latitude: 7 });
    assert.equal(response.status, 404);
    assert.deepEqual(body, { status: 'error', message: 'Rental with ID 999 was not found.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  const authCases = [
    ['no token', null, 401],
    ['malformed token', 'not-a-jwt', 401],
    ['token signed with another secret', jwt.sign({ id: 1 }, 'some-other-secret'), 401],
    ['expired token', jwt.sign({ id: 1, exp: Math.floor(Date.now() / 1000) - 60 }, process.env.JWT_SECRET || 'unimart_default_jwt_secret'), 401],
    ['deleted user', 'user:999', 401],
    ['suspended account', 'user:3', 403],
  ];
  for (const [name, token, status] of authCases) {
    test(`${status} for ${name}; nothing is updated`, async () => {
      const realToken = typeof token === 'string' && token.startsWith('user:') ? tokenFor(Number(token.slice(5))) : token;
      const { response, body } = await patchLocation(12, { latitude: 7 }, { token: realToken });
      assert.equal(response.status, status);
      assert.equal(body.status, 'error');
      assertNothingUpdated();
    });
  }

  test('403 for a user without a provider profile, checked before the id and body', async () => {
    for (const [rentalId, requestBody] of [[12, { latitude: 7 }], ['abc', {}]]) {
      const { response, body } = await patchLocation(rentalId, requestBody, { token: tokenFor(2) });
      assert.equal(response.status, 403);
      assert.deepEqual(body, { status: 'error', message: 'You need a provider profile to update rental listings.' });
    }
    assertNothingUpdated();
  });

  test("403 when another provider tries to move the listing's location; nothing is updated", async () => {
    const { response, body } = await patchLocation(12, { latitude: 7 }, { token: tokenFor(4) });
    assert.equal(response.status, 403);
    assert.deepEqual(body, { status: 'error', message: 'You can only update your own rental listings.' });
    assertNothingUpdated({ transactionStarted: true });
    assert.deepEqual(txLog, ['rentalListing.findUnique']);
  });

  // ---------- database errors ----------
  test('rolls back when the update fails: nothing changes, and the next request works', async () => {
    console.error = () => {};
    failListingUpdateWith = new Error('connection lost mid-update');
    const { response, body } = await patchLocation(12, { pickupLocationName: 'Library', latitude: 7, longitude: 80 });
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while updating the pickup location' });
    assert.ok(txLog.includes('rentalListing.update'), 'the update was attempted');
    assertNothingUpdated({ transactionStarted: true });

    failListingUpdateWith = null;
    const retry = await patchLocation(12, { pickupLocationName: 'Library', latitude: 7, longitude: 80 });
    assert.equal(retry.response.status, 200);
    assert.equal(rowOf(12).vehicleDetail.pickupLocationName, 'Library');
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failTransactionStartWith = new Error('secret internal failure at db.internal:4000');
    const { response, body } = await patchLocation(12, { latitude: 7 });
    assert.equal(response.status, 500);
    assert.ok(!JSON.stringify(body).includes('secret internal failure'));
  });

  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await patchLocation(12, { latitude: 7 });
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('503 when the transaction cannot start or times out (P2028)', async () => {
    console.error = () => {};
    failTransactionStartWith = new Prisma.PrismaClientKnownRequestError('Transaction API error', { code: 'P2028', clientVersion: '6.0.0' });
    const { response } = await patchLocation(12, { latitude: 7 });
    assert.equal(response.status, 503);
  });

  test('response never exposes private provider or account data', async () => {
    const { body } = await patchLocation(12, { latitude: 7 });
    const text = JSON.stringify(body);
    for (const secret of ['passwordHash', '$2b$10$secret', 'owner@campus.ac.lk', 'student-id.pdf', 'internal admin note', 'Private profile text', '"userId"', '"providerId"', '"categoryId"', '"rentalListingId"', '"bookings"']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  // ---------- existing endpoints ----------
  test('every other rental endpoint keeps working', async () => {
    assert.equal((await get('/api/rentals')).response.status, 200);
    assert.equal((await get('/api/rentals/12')).response.status, 200);

    const send = (method, path, body) =>
      fetch(`${baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
        ...(body && { body: JSON.stringify(body) }),
      });
    assert.equal((await send('PATCH', '/api/rentals/12', { title: 'Still works' })).status, 200);
    assert.equal((await send('POST', '/api/rentals/12/assets', { assets: [{ assetIdentifier: 'Bike 04' }] })).status, 201);
    assert.equal((await send('PATCH', '/api/rentals/12/assets/501', { status: 'MAINTENANCE' })).status, 200);
    assert.equal((await send('DELETE', '/api/rentals/12/assets/502')).status, 200);
    const created = await send('POST', '/api/rentals', {
      title: 'Bikes', description: 'Two bikes', condition: 'Good', rentalPrice: 500, itemType: 'OTHER', categoryId: 1,
      assets: [{ assetIdentifier: 'Bike 01' }],
    });
    assert.equal(created.status, 201);
  });

  test('PATCH /api/rentals/:id still cannot change the pickup location', async () => {
    const { response } = await fetch(`${baseUrl}/api/rentals/12`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(1)}` },
      body: JSON.stringify({ title: 'x', vehicle: { latitude: 1, longitude: 1 } }),
    }).then(async (r) => ({ response: r }));
    assert.equal(response.status, 200);
    assert.equal(rowOf(12).vehicleDetail.latitude.toString(), '6.9022');
  });
});
