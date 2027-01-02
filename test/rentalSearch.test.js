// Integration tests for GET /api/rentals/search (UNI-305: rental search, filters, date availability and ranking).
// Runs the real Express app; prisma.rentalListing.findMany is replaced by an in-memory table that evaluates the
// Prisma where / select shapes the search uses (and throws on any other shape), so no database is touched.
// Run: node --test test/rentalSearch.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import {
  AVAILABILITY_CAP,
  BLOCKING_BOOKING_STATUSES,
  RANKING_WEIGHTS,
  KEYWORD_MAX_LENGTH,
  PAST_START_GRACE_MS,
  distanceKm,
  matchEnumValues,
  toKeywordTerms,
  ratingScore,
  validateSearchQuery,
} from '../src/services/rentalSearch.service.js';

const D = (text) => new Date(text);
const dec = (text) => new Prisma.Decimal(text);

// ---------- in-memory data ----------
const categories = {
  1: { id: 1, name: 'Vehicles', slug: 'vehicles' },
  2: { id: 2, name: 'Event & Camping Equipment', slug: 'equipment' },
};
// Provider 3 has never been reviewed: its stored overallRating is the schema default 0.00
const providers = {
  1: { id: 1, userId: 11, displayName: 'Campus Rides', providerType: 'STUDENT_PROVIDER', overallRating: dec('4.80'), totalReviews: 20, verificationDocUrl: 'https://private/doc.pdf', rejectionReason: 'secret note' },
  2: { id: 2, userId: 12, displayName: 'Kandy Cars', providerType: 'EXTERNAL_PROVIDER', overallRating: dec('3.00'), totalReviews: 2, verificationDocUrl: null, rejectionReason: null },
  3: { id: 3, userId: 13, displayName: 'New Camper', providerType: 'STUDENT_PROVIDER', overallRating: dec('0.00'), totalReviews: 0, verificationDocUrl: null, rejectionReason: null },
  4: { id: 4, userId: 14, displayName: 'Bike Hub', providerType: 'STUDENT_PROVIDER', overallRating: dec('4.50'), totalReviews: 10, verificationDocUrl: null, rejectionReason: null },
};

let rows = [];
let calls = [];
let failWith = null;

function asset(id, status = 'AVAILABLE', bookings = [], blackouts = []) {
  return { id, assetIdentifier: `Unit ${id}`, status, notes: null, bookings, blackouts };
}

function listing(id, { providerId = 1, categoryId = 1, itemType = 'VEHICLE', price = '1500.00', period = 'DAILY', status = 'ACTIVE', vehicle, equipment, assets }) {
  return {
    id,
    title: `Rental ${id}`,
    description: 'Long description the search must not send',
    condition: 'Good',
    rentalPrice: dec(price),
    rentalPeriod: period,
    itemType,
    status,
    providerId,
    categoryId,
    category: categories[categoryId],
    provider: providers[providerId],
    images: [{ id: id * 10, imageUrl: `https://cdn.unimart.lk/r/${id}.jpg`, isPrimary: true }],
    vehicleDetail: vehicle
      ? { vehicleType: vehicle.type, makeModel: 'Model', specifications: 'private specs', pickupLocationName: 'Gate', latitude: dec(vehicle.lat), longitude: dec(vehicle.lng) }
      : null,
    equipmentDetail: equipment ? { equipmentType: equipment.type, specifications: 'specs', pickupLocationName: 'Hostel B' } : null,
    assets,
    // Bookings of the listing itself (used for listings without asset records)
    bookings: [],
  };
}

// Colombo / Kandy pickup points; the search user stands in Colombo
const COLOMBO = { lat: '6.9271000', lng: '79.8612000' };
const KANDY = { lat: '7.2906000', lng: '80.6337000' };
const USER = { latitude: 6.9271, longitude: 79.8612 };

function baseRows() {
  return [
    listing(1, { providerId: 1, price: '1500.00', vehicle: { type: 'MOTORCYCLE', ...COLOMBO }, assets: [asset(101), asset(102)] }),
    listing(2, { providerId: 2, price: '5000.00', vehicle: { type: 'CAR', ...KANDY }, assets: [asset(201)] }),
    listing(3, { providerId: 3, categoryId: 2, itemType: 'EQUIPMENT', price: '800.00', equipment: { type: 'CAMPING' }, assets: [asset(301), asset(302, 'MAINTENANCE')] }),
    // Never bookable: its only asset is retired
    listing(4, { providerId: 4, price: '300.00', vehicle: { type: 'BICYCLE', ...COLOMBO }, assets: [asset(401, 'RETIRED')] }),
    // Never shown: not ACTIVE
    listing(5, { providerId: 1, status: 'INACTIVE', vehicle: { type: 'MOTORCYCLE', ...COLOMBO }, assets: [asset(501)] }),
    listing(6, { providerId: 1, itemType: 'OTHER', price: '200.00', period: 'HOURLY', assets: [asset(601)] }),
  ];
}

// ---------- strict Prisma where / select evaluator ----------
const unknown = (where, allowed, what) => {
  for (const key of Object.keys(where)) {
    if (!allowed.includes(key)) throw new Error(`fake prisma: unsupported ${what} filter "${key}"`);
  }
};
// Prisma scalar filter on one value: in / lt / lte / gt / gte (numbers, Decimals and Dates compared as Decimals)
const toDecimal = (x) => (x instanceof Prisma.Decimal ? x : new Prisma.Decimal(x instanceof Date ? x.getTime() : String(x)));
const cmp = (value, filter) => {
  if (typeof filter === 'string') return value === filter;
  for (const [op, target] of Object.entries(filter)) {
    if (op === 'in') {
      if (!target.includes(value)) return false;
      continue;
    }
    const a = toDecimal(value);
    const b = toDecimal(target);
    if (op === 'lt' && !a.lt(b)) return false;
    if (op === 'lte' && !a.lte(b)) return false;
    if (op === 'gt' && !a.gt(b)) return false;
    if (op === 'gte' && !a.gte(b)) return false;
    if (!['lt', 'lte', 'gt', 'gte'].includes(op)) throw new Error(`fake prisma: unsupported operator ${op}`);
  }
  return true;
};
function bookingMatches(b, w) {
  unknown(w, ['status', 'startDate', 'endDate'], 'booking');
  return (!w.status || cmp(b.status, w.status)) && (!w.startDate || cmp(b.startDate, w.startDate)) && (!w.endDate || cmp(b.endDate, w.endDate));
}
function blackoutMatches(b, w) {
  unknown(w, ['startDate', 'endDate'], 'blackout');
  return (!w.startDate || cmp(b.startDate, w.startDate)) && (!w.endDate || cmp(b.endDate, w.endDate));
}
function assetMatches(a, w = {}) {
  unknown(w, ['status', 'bookings', 'blackouts'], 'asset');
  if (w.status !== undefined && a.status !== w.status) return false;
  if (w.bookings) {
    unknown(w.bookings, ['none'], 'asset.bookings');
    if (a.bookings.some((b) => bookingMatches(b, w.bookings.none))) return false;
  }
  if (w.blackouts) {
    unknown(w.blackouts, ['none'], 'asset.blackouts');
    if (a.blackouts.some((b) => blackoutMatches(b, w.blackouts.none))) return false;
  }
  return true;
}
// contains, case-insensitive like the utf8mb4_unicode_ci collation every table uses
function textMatches(value, filter) {
  unknown(filter, ['contains'], 'text');
  return typeof value === 'string' && value.toLowerCase().includes(filter.contains.toLowerCase());
}
// vehicleDetail / equipmentDetail { is: { ... } }: enum equality or { in }, text { contains }
function detailMatches(detail, is) {
  if (!detail) return false;
  unknown(is, ['vehicleType', 'equipmentType', 'makeModel', 'specifications'], 'detail');
  return Object.entries(is).every(([field, f]) => {
    if (field === 'vehicleType' || field === 'equipmentType') {
      return typeof f === 'string' ? detail[field] === f : (unknown(f, ['in'], 'enum'), f.in.includes(detail[field]));
    }
    return textMatches(detail[field], f);
  });
}
function listingMatches(r, w) {
  unknown(w, ['status', 'itemType', 'categoryId', 'rentalPrice', 'vehicleDetail', 'equipmentDetail', 'provider', 'assets', 'bookings', 'id', 'OR', 'AND', 'title', 'description', 'category'], 'listing');
  if (w.OR && !w.OR.some((branch) => listingMatches(r, branch))) return false;
  if (w.AND && !w.AND.every((part) => listingMatches(r, part))) return false;
  if (w.title && !textMatches(r.title, w.title)) return false;
  if (w.description && !textMatches(r.description, w.description)) return false;
  if (w.category) {
    unknown(w.category.is, ['name'], 'category');
    if (!textMatches(r.category?.name, w.category.is.name)) return false;
  }
  if (w.bookings) {
    unknown(w.bookings, ['none'], 'listing.bookings');
    if (r.bookings.some((b) => bookingMatches(b, w.bookings.none))) return false;
  }
  if (w.status !== undefined && !cmp(r.status, w.status)) return false;
  if (w.itemType !== undefined && r.itemType !== w.itemType) return false;
  if (w.categoryId !== undefined && r.categoryId !== w.categoryId) return false;
  if (w.id && !cmp(r.id, w.id)) return false;
  if (w.rentalPrice && !cmp(r.rentalPrice, w.rentalPrice)) return false;
  if (w.vehicleDetail && !detailMatches(r.vehicleDetail, w.vehicleDetail.is)) return false;
  if (w.equipmentDetail && !detailMatches(r.equipmentDetail, w.equipmentDetail.is)) return false;
  if (w.provider) {
    const p = r.provider; const f = w.provider.is;
    unknown(f, ['totalReviews', 'overallRating'], 'provider');
    if (f.totalReviews && !cmp(p.totalReviews, f.totalReviews)) return false;
    if (f.overallRating && !cmp(p.overallRating, f.overallRating)) return false;
  }
  if (w.assets) {
    unknown(w.assets, ['some', 'none'], 'listing.assets');
    if (w.assets.some && !r.assets.some((a) => assetMatches(a, w.assets.some))) return false;
    if (w.assets.none && r.assets.some((a) => assetMatches(a, w.assets.none))) return false;
  }
  return true;
}
function applySelect(obj, select) {
  const out = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    if (key === '_count') {
      out._count = Object.fromEntries(
        Object.entries(spec.select).map(([rel, relSpec]) => [
          rel,
          relSpec === true ? obj[rel].length : obj[rel].filter((item) => assetMatches(item, relSpec.where)).length,
        ])
      );
    } else if (spec === true) {
      out[key] = obj[key];
    } else if (Array.isArray(obj[key])) {
      let list = obj[key].filter((item) => (key === 'assets' ? assetMatches(item, spec.where) : true));
      if (spec.take !== undefined) list = list.slice(0, spec.take);
      out[key] = list.map((item) => applySelect(item, spec.select));
    } else {
      out[key] = obj[key] == null ? null : applySelect(obj[key], spec.select);
    }
  }
  return out;
}
async function fakeFindMany(args) {
  calls.push(args);
  if (failWith) throw failWith;
  unknown(args, ['where', 'select'], 'findMany argument');
  // Database order is not guaranteed; reversing proves the service sorts for itself
  return rows.filter((r) => listingMatches(r, args.where)).reverse().map((r) => applySelect(r, args.select));
}

// ---------- server ----------
let server;
let baseUrl;
let originalFindMany;
const originalConsoleError = console.error;

before(async () => {
  originalFindMany = prisma.rentalListing.findMany;
  prisma.rentalListing.findMany = fakeFindMany;
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  prisma.rentalListing.findMany = originalFindMany;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});
beforeEach(() => {
  rows = baseRows();
  calls = [];
  failWith = null;
  console.error = originalConsoleError;
});

const search = async (params = {}) => {
  const qs = new URLSearchParams(params).toString();
  const response = await fetch(`${baseUrl}/api/rentals/search${qs ? `?${qs}` : ''}`);
  return { response, body: await response.json() };
};
const ids = (body) => body.data.rentals.map((r) => r.id);
const sortedIds = (body) => [...ids(body)].sort((a, b) => a - b);
const expect400 = async (params, message) => {
  const { response, body } = await search(params);
  assert.equal(response.status, 400, JSON.stringify(body));
  assert.equal(body.status, 'error');
  if (message) assert.equal(body.message, message);
  assert.equal(calls.length, 0, 'no database query for an invalid request');
};
const range = { startDate: '2030-10-01', endDate: '2030-10-03' };
const booking = (status, start, end) => ({ status, startDate: D(start), endDate: D(end) });
const blackout = (start, end) => ({ startDate: D(start), endDate: D(end), reason: 'Servicing' });
const rowOf = (id) => rows.find((r) => r.id === id);
const assetOf = (listingId, assetId) => rowOf(listingId).assets.find((a) => a.id === assetId);

// ================= API =================
describe('GET /api/rentals/search: filters and response', () => {
  test('a manually booked listing remains visible with zero bookable units', async () => {
    rowOf(1).status = 'BOOKED';
    const { body } = await search();
    const booked = body.data.rentals.find(rental => rental.id === 1);
    assert.equal(booked.status, 'BOOKED');
    assert.equal(booked.search.availabilityBasis, 'BOOKED');
    assert.equal(booked.search.availableAssets, 0);
    const dates = await search({
      startDate: new Date(Date.now() + 86400000).toISOString(),
      endDate: new Date(Date.now() + 172800000).toISOString(),
    });
    assert.equal(dates.response.status, 200);
    assert.ok(!sortedIds(dates.body).includes(1));
  });

  test('no filters: every ACTIVE listing with a bookable asset, in the response format with pagination', async () => {
    const { response, body } = await search();
    assert.equal(response.status, 200);
    assert.equal(body.status, 'success');
    assert.deepEqual(sortedIds(body), [1, 2, 3, 6], 'inactive listing 5 and retired-only listing 4 are excluded');
    assert.deepEqual(body.data.pagination, { page: 1, limit: 20, total: 4, totalPages: 1, hasNextPage: false });
    assert.equal(body.data.sortBy, 'relevance');
  });

  test('result shape: feed card fields, category, public provider summary and search details only', async () => {
    const { body } = await search({ vehicleType: 'MOTORCYCLE' });
    assert.deepEqual(body.data.rentals[0], {
      id: 1,
      title: 'Rental 1',
      rentalPrice: 1500,
      rentalPeriod: 'DAILY',
      itemType: 'VEHICLE',
      condition: 'Good',
      status: 'ACTIVE',
      primaryImageUrl: 'https://cdn.unimart.lk/r/1.jpg',
      category: { id: 1, name: 'Vehicles', slug: 'vehicles' },
      provider: { id: 1, displayName: 'Campus Rides', providerType: 'STUDENT_PROVIDER', overallRating: 4.8, totalReviews: 20 },
      vehicle: { vehicleType: 'MOTORCYCLE', makeModel: 'Model', pickupLocationName: 'Gate', latitude: 6.9271, longitude: 79.8612 },
      equipment: null,
      search: {
        score: body.data.rentals[0].search.score,
        availabilityBasis: 'CURRENT_STATUS',
        availableAssets: 2,
        totalAssets: 2,
        unitTracking: 'ASSETS',
        distanceKm: null,
      },
    });
    const text = JSON.stringify(body);
    for (const secret of ['verificationDocUrl', 'private/doc.pdf', 'secret note', 'userId', 'providerId', 'description', 'private specs']) {
      assert.ok(!text.includes(secret), `response contains ${secret}`);
    }
  });

  test('is public: no token needed, and /search is not mistaken for a rental id', async () => {
    const response = await fetch(`${baseUrl}/api/rentals/search`);
    assert.equal(response.status, 200);
  });

  test('uses two queries whatever the number of results (no N+1), and one when nothing matches', async () => {
    await search(range);
    assert.equal(calls.length, 2);
    calls = [];
    await search({ minPrice: '999999' });
    assert.equal(calls.length, 1);
  });

  test('type filter', async () => {
    assert.deepEqual(sortedIds((await search({ type: 'VEHICLE' })).body), [1, 2]);
    assert.deepEqual(sortedIds((await search({ type: 'equipment' })).body), [3], 'case-insensitive');
    assert.deepEqual(sortedIds((await search({ type: 'OTHER' })).body), [6]);
  });

  test('category filter', async () => {
    assert.deepEqual(sortedIds((await search({ categoryId: '2' })).body), [3]);
    assert.deepEqual(sortedIds((await search({ categoryId: '1' })).body), [1, 2, 6]);
    assert.deepEqual(ids((await search({ categoryId: '99' })).body), []);
  });

  test('vehicle type filter (implies VEHICLE listings)', async () => {
    assert.deepEqual(ids((await search({ vehicleType: 'CAR' })).body), [2]);
    assert.deepEqual(ids((await search({ vehicleType: 'motorcycle', type: 'VEHICLE' })).body), [1]);
    assert.deepEqual(ids((await search({ vehicleType: 'BICYCLE' })).body), [], 'the only bicycle has no bookable asset');
    assert.equal(calls.at(-1).where.itemType, 'VEHICLE');
  });

  test('equipment type filter (implies EQUIPMENT listings)', async () => {
    assert.deepEqual(ids((await search({ equipmentType: 'CAMPING' })).body), [3]);
    assert.deepEqual(ids((await search({ equipmentType: 'SPORTS' })).body), []);
  });

  test('minimum price', async () => {
    assert.deepEqual(sortedIds((await search({ minPrice: '1000' })).body), [1, 2]);
    assert.deepEqual(sortedIds((await search({ minPrice: '1500' })).body), [1, 2], 'inclusive');
  });

  test('maximum price', async () => {
    assert.deepEqual(sortedIds((await search({ maxPrice: '800' })).body), [3, 6], 'inclusive');
    assert.deepEqual(sortedIds((await search({ maxPrice: '0' })).body), []);
  });

  test('price range', async () => {
    assert.deepEqual(sortedIds((await search({ minPrice: '500', maxPrice: '1500.00' })).body), [1, 3]);
    assert.deepEqual(sortedIds((await search({ minPrice: '1500', maxPrice: '1500' })).body), [1]);
  });

  test('minimum provider rating uses the stored rating and leaves unrated providers out', async () => {
    assert.deepEqual(sortedIds((await search({ minRating: '4' })).body), [1, 6]);
    assert.deepEqual(sortedIds((await search({ minRating: '3' })).body), [1, 2, 6], 'unrated provider 3 excluded');
    assert.deepEqual(sortedIds((await search({ minRating: '0' })).body), [1, 2, 3, 6], '0 means no rating filter');
  });

  test('filters combine', async () => {
    const { body } = await search({ ...range, type: 'VEHICLE', maxPrice: '2000', minRating: '4.5' });
    assert.deepEqual(ids(body), [1]);
  });

  test('unknown query parameters are ignored', async () => {
    assert.deepEqual(sortedIds((await search({ foo: 'bar' })).body), [1, 2, 3, 6]);
  });
});

describe('GET /api/rentals/search: sorting and pagination', () => {
  test('sort by price ascending (default) and descending', async () => {
    assert.deepEqual(ids((await search({ sortBy: 'price' })).body), [6, 3, 1, 2]);
    const desc = await search({ sortBy: 'price', order: 'desc' });
    assert.deepEqual(ids(desc.body), [2, 1, 3, 6]);
    assert.equal(desc.body.data.order, 'desc');
  });

  test('sort by provider rating: highest first, unrated last', async () => {
    // 1 and 6 share provider 1 (4.8, 20 reviews); the tie is broken by relevance score
    const result = ids((await search({ sortBy: 'rating' })).body);
    assert.deepEqual(result.slice(2), [2, 3]);
    assert.deepEqual([...result.slice(0, 2)].sort(), [1, 6]);
  });

  test('sort by distance: nearest first, listings without coordinates last, distance in km returned', async () => {
    const { body } = await search({ sortBy: 'distance', latitude: String(USER.latitude), longitude: String(USER.longitude) });
    const result = ids(body);
    assert.deepEqual(result.slice(0, 2), [1, 2]);
    assert.deepEqual([...result.slice(2)].sort(), [3, 6]);
    assert.equal(body.data.rentals[0].search.distanceKm, 0);
    const kandyKm = body.data.rentals[1].search.distanceKm;
    assert.ok(kandyKm > 90 && kandyKm < 100, `Colombo-Kandy is ~94 km, got ${kandyKm}`);
    assert.equal(body.data.rentals[2].search.distanceKm, null);
  });

  test('sort by availability: more free units first', async () => {
    assert.equal(ids((await search({ sortBy: 'availability' })).body)[0], 1);
  });

  test('sortBy is case-insensitive', async () => {
    assert.deepEqual(ids((await search({ sortBy: 'PRICE' })).body), [6, 3, 1, 2]);
  });

  test('pagination: pages are consecutive slices of one stable order', async () => {
    const all = ids((await search({ sortBy: 'price' })).body);
    const p1 = (await search({ sortBy: 'price', limit: '3', page: '1' })).body.data;
    const p2 = (await search({ sortBy: 'price', limit: '3', page: '2' })).body.data;
    assert.deepEqual([...p1.rentals, ...p2.rentals].map((r) => r.id), all);
    assert.deepEqual(p1.pagination, { page: 1, limit: 3, total: 4, totalPages: 2, hasNextPage: true });
    assert.deepEqual(p2.pagination, { page: 2, limit: 3, total: 4, totalPages: 2, hasNextPage: false });
  });

  test('a page past the end is empty, with the real totals', async () => {
    const { response, body } = await search({ page: '5', limit: '2' });
    assert.equal(response.status, 200);
    assert.deepEqual(body.data.rentals, []);
    assert.deepEqual(body.data.pagination, { page: 5, limit: 2, total: 4, totalPages: 2, hasNextPage: false });
  });

  test('a listing deactivated between the two queries is skipped, keeping the ranked order', async () => {
    const real = prisma.rentalListing.findMany;
    let call = 0;
    prisma.rentalListing.findMany = async (args) => {
      call++;
      if (call === 2) rowOf(1).status = 'INACTIVE';
      return fakeFindMany(args);
    };
    try {
      const { body } = await search({ sortBy: 'price' });
      assert.deepEqual(ids(body), [6, 3, 2]);
    } finally {
      prisma.rentalListing.findMany = real;
    }
  });
});

describe('GET /api/rentals/search: validation', () => {
  const cases = [
    ['invalid date format', { startDate: '01/10/2026', endDate: '2030-10-03' }, 'startDate must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.'],
    ['impossible calendar date', { startDate: '2030-02-30', endDate: '2030-03-03' }, 'startDate is not a valid date.'],
    ['date-time without time zone', { startDate: '2030-10-01T10:00', endDate: '2030-10-03' }],
    ['only a start date', { startDate: '2030-10-01' }, 'startDate and endDate must be given together.'],
    ['only an end date', { endDate: '2030-10-03' }, 'startDate and endDate must be given together.'],
    ['end date before start date', { startDate: '2030-10-03', endDate: '2030-10-01' }, 'startDate must be before endDate.'],
    ['equal dates', { startDate: '2030-10-01', endDate: '2030-10-01' }, 'startDate must be before endDate.'],
    ['period over a year', { startDate: '2030-01-01', endDate: '2031-01-03' }, 'The rental period can be at most 365 days.'],
    ['non-numeric price', { minPrice: 'abc' }, 'minPrice must be a number.'],
    ['hex price', { maxPrice: '0x10' }, 'maxPrice must be a number.'],
    ['exponent price', { maxPrice: '1e3' }, 'maxPrice must be a number.'],
    ['negative price', { minPrice: '-1' }, 'minPrice must be between 0 and 99999999.99.'],
    ['price too large', { maxPrice: '100000000' }, 'maxPrice must be between 0 and 99999999.99.'],
    ['min price above max price', { minPrice: '2000', maxPrice: '1000' }, 'minPrice cannot be greater than maxPrice.'],
    ['invalid type', { type: 'BOAT' }, 'type must be one of: VEHICLE, EQUIPMENT, OTHER.'],
    ['invalid vehicle type', { vehicleType: 'TRUCK' }, 'vehicleType must be one of: MOTORCYCLE, CAR, THREE_WHEELER, BICYCLE.'],
    ['invalid equipment type', { equipmentType: 'TOOLS' }, 'equipmentType must be one of: CAMPING, SPORTS, EVENT, ACADEMIC, OTHER.'],
    ['vehicle type with another listing type', { type: 'EQUIPMENT', vehicleType: 'CAR' }, 'vehicleType can only be used with type VEHICLE.'],
    ['equipment type with another listing type', { type: 'VEHICLE', equipmentType: 'CAMPING' }, 'equipmentType can only be used with type EQUIPMENT.'],
    ['vehicle and equipment type together', { vehicleType: 'CAR', equipmentType: 'CAMPING' }, 'vehicleType and equipmentType cannot be used together.'],
    ['invalid category id', { categoryId: '1.5' }, 'categoryId must be a positive whole number.'],
    ['invalid minRating', { minRating: '6' }, 'minRating must be between 0 and 5.'],
    ['invalid sortBy', { sortBy: 'popularity' }, 'sortBy must be one of: relevance, price, rating, distance, availability.'],
    ['bidding sort is not a thing', { sortBy: 'bid' }, 'sortBy must be one of: relevance, price, rating, distance, availability.'],
    ['order without price sort', { sortBy: 'rating', order: 'desc' }, 'order can only be used with sortBy=price.'],
    ['invalid order', { sortBy: 'price', order: 'up' }, 'order must be asc or desc.'],
    ['latitude out of range', { latitude: '91', longitude: '80' }, 'latitude must be between -90 and 90.'],
    ['longitude out of range', { latitude: '7', longitude: '-181' }, 'longitude must be between -180 and 180.'],
    ['non-numeric coordinate', { latitude: 'north', longitude: '80' }, 'latitude must be a number.'],
    ['only one coordinate', { latitude: '7' }, 'latitude and longitude must be given together.'],
    ['distance sort without coordinates', { sortBy: 'distance' }, 'Sorting by distance needs latitude and longitude.'],
    ['page 0', { page: '0' }, 'page must be a whole number between 1 and 10000.'],
    ['limit above 50', { limit: '51' }, 'limit must be a whole number between 1 and 50.'],
    ['decimal limit', { limit: '2.5' }, 'limit must be a whole number between 1 and 50.'],
  ];
  for (const [name, params, message] of cases) {
    test(`400 for ${name}`, () => expect400(params, message));
  }

  test('400 for a repeated parameter', async () => {
    const response = await fetch(`${baseUrl}/api/rentals/search?type=VEHICLE&type=EQUIPMENT`);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: 'error', message: 'type must be given once.' });
  });

  test('ISO date-times with a time zone are accepted', async () => {
    const { response } = await search({ startDate: '2030-10-01T09:00:00+05:30', endDate: '2030-10-01T18:00:00Z' });
    assert.equal(response.status, 200);
  });
});

// ================= availability =================
describe('GET /api/rentals/search: date availability (asset level)', () => {
  test('the database filter matches the booking module: PENDING/ACCEPTED, strict overlap, AVAILABLE assets, no blackout', async () => {
    await search(range);
    const assetFilter = calls[0].where.OR[0].assets.some;
    assert.deepEqual(assetFilter, {
      status: 'AVAILABLE',
      bookings: {
        none: {
          status: { in: ['PENDING', 'ACCEPTED'] },
          startDate: { lt: D('2030-10-03T00:00:00.000Z') },
          endDate: { gt: D('2030-10-01T00:00:00.000Z') },
        },
      },
      blackouts: {
        none: {
          startDate: { lt: D('2030-10-03T00:00:00.000Z') },
          endDate: { gt: D('2030-10-01T00:00:00.000Z') },
        },
      },
    });
    assert.deepEqual(BLOCKING_BOOKING_STATUSES, ['PENDING', 'ACCEPTED']);
  });

  test('listing whose only asset is in a provider blackout for the dates is excluded', async () => {
    assetOf(2, 201).blackouts.push(blackout('2030-10-02T00:00:00Z', '2030-10-05T00:00:00Z'));
    assert.deepEqual(sortedIds((await search(range)).body), [1, 3, 6]);
  });

  test('a blackout on one asset leaves the listing with its other free asset', async () => {
    assetOf(1, 101).blackouts.push(blackout('2030-09-28T00:00:00Z', '2030-10-02T00:00:00Z'));
    const { body } = await search({ ...range, vehicleType: 'MOTORCYCLE' });
    assert.deepEqual(ids(body), [1]);
    assert.equal(body.data.rentals[0].search.availableAssets, 1);
    assert.equal(body.data.rentals[0].search.totalAssets, 2);
  });

  test('blackouts touching the requested period only at its edges do not conflict', async () => {
    // Ends exactly at the requested start / starts exactly at the requested end (half-open periods)
    assetOf(2, 201).blackouts.push(blackout('2030-09-28T00:00:00Z', '2030-10-01T00:00:00Z'), blackout('2030-10-03T00:00:00Z', '2030-10-06T00:00:00Z'));
    assert.ok(sortedIds((await search(range)).body).includes(2));
  });

  test('without dates, blackouts are not checked (current status only)', async () => {
    assetOf(2, 201).blackouts.push(blackout('2030-10-02T00:00:00Z', '2030-10-05T00:00:00Z'));
    const { body } = await search({ vehicleType: 'CAR' });
    assert.deepEqual(ids(body), [2]);
    assert.equal(calls[0].where.OR[0].assets.some.blackouts, undefined);
  });

  test('listing with no conflicting bookings is returned with all its units free', async () => {
    const { body } = await search({ ...range, vehicleType: 'CAR' });
    assert.deepEqual(ids(body), [2]);
    assert.deepEqual(body.data.rentals[0].search, { ...body.data.rentals[0].search, availableAssets: 1, totalAssets: 1 });
  });

  test('listing whose only asset has a conflicting booking is excluded', async () => {
    assetOf(2, 201).bookings.push(booking('ACCEPTED', '2030-10-02T00:00:00Z', '2030-10-04T00:00:00Z'));
    assert.deepEqual(sortedIds((await search(range)).body), [1, 3, 6]);
  });

  test('one booked asset does not hide a listing that still has a free asset', async () => {
    assetOf(1, 101).bookings.push(booking('PENDING', '2030-09-30T00:00:00Z', '2030-10-02T00:00:00Z'));
    const { body } = await search({ ...range, vehicleType: 'MOTORCYCLE' });
    assert.deepEqual(ids(body), [1]);
    assert.equal(body.data.rentals[0].search.availableAssets, 1);
    assert.equal(body.data.rentals[0].search.totalAssets, 2);
  });

  test('listing where every asset has a conflicting booking is excluded', async () => {
    assetOf(1, 101).bookings.push(booking('PENDING', '2030-10-01T00:00:00Z', '2030-10-02T00:00:00Z'));
    assetOf(1, 102).bookings.push(booking('ACCEPTED', '2030-10-02T12:00:00Z', '2030-10-05T00:00:00Z'));
    assert.deepEqual(ids((await search({ ...range, vehicleType: 'MOTORCYCLE' })).body), []);
  });

  for (const status of ['CANCELLED', 'REJECTED', 'COMPLETED']) {
    test(`${status} booking does not block availability`, async () => {
      assetOf(2, 201).bookings.push(booking(status, '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
      assert.deepEqual(ids((await search({ ...range, vehicleType: 'CAR' })).body), [2]);
    });
  }

  for (const status of ['PENDING', 'ACCEPTED']) {
    test(`${status} booking blocks availability`, async () => {
      assetOf(2, 201).bookings.push(booking(status, '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
      assert.deepEqual(ids((await search({ ...range, vehicleType: 'CAR' })).body), []);
    });
  }

  const boundaries = [
    ['ends exactly when the requested period starts', '2030-09-29T00:00:00Z', '2030-10-01T00:00:00Z', true],
    ['starts exactly when the requested period ends', '2030-10-03T00:00:00Z', '2030-10-05T00:00:00Z', true],
    ['ends 1 ms after the requested start', '2030-09-29T00:00:00Z', '2030-10-01T00:00:00.001Z', false],
    ['starts 1 ms before the requested end', '2030-10-02T23:59:59.999Z', '2030-10-05T00:00:00Z', false],
    ['lies inside the requested period', '2030-10-01T10:00:00Z', '2030-10-01T12:00:00Z', false],
    ['covers the whole requested period', '2030-09-01T00:00:00Z', '2030-11-01T00:00:00Z', false],
  ];
  for (const [name, start, end, available] of boundaries) {
    test(`boundary: a booking that ${name} ${available ? 'does not conflict' : 'conflicts'}`, async () => {
      assetOf(2, 201).bookings.push(booking('ACCEPTED', start, end));
      assert.deepEqual(ids((await search({ ...range, vehicleType: 'CAR' })).body), available ? [2] : []);
    });
  }

  test('multiple overlapping bookings across assets: only the unit free for the whole period counts', async () => {
    rows = [listing(7, { vehicle: { type: 'MOTORCYCLE', ...COLOMBO }, assets: [asset(701), asset(702), asset(703)] })];
    assetOf(7, 701).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-01T12:00:00Z'), booking('PENDING', '2030-10-02T00:00:00Z', '2030-10-02T06:00:00Z'));
    assetOf(7, 702).bookings.push(booking('PENDING', '2030-10-02T20:00:00Z', '2030-10-03T08:00:00Z'), booking('CANCELLED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assetOf(7, 703).bookings.push(booking('REJECTED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'), booking('ACCEPTED', '2030-10-03T00:00:00Z', '2030-10-04T00:00:00Z'));
    const { body } = await search(range);
    assert.deepEqual(ids(body), [7]);
    assert.deepEqual(body.data.rentals[0].search.availableAssets, 1, 'only unit 703 is free for the whole period');
  });

  test('assets under maintenance or retired never count as available', async () => {
    assetOf(3, 301).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-02T00:00:00Z'));
    assert.deepEqual(ids((await search({ ...range, type: 'EQUIPMENT' })).body), [], 'only the maintenance unit is left');
  });

  test('without dates, bookings do not filter (current asset status only)', async () => {
    assetOf(2, 201).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(ids((await search({ vehicleType: 'CAR' })).body), [2]);
    assert.equal(calls[0].where.OR[0].assets.some.bookings, undefined);
  });
});

// ================= ranking =================
describe('GET /api/rentals/search: ranking', () => {
  const twin = (id, overrides = {}) =>
    listing(id, { providerId: 4, price: '1000.00', vehicle: { type: 'MOTORCYCLE', ...COLOMBO }, assets: [asset(id * 10 + 1)], ...overrides });

  test('weights are documented and sum to 1', () => {
    for (const weights of Object.values(RANKING_WEIGHTS)) {
      assert.equal(Math.round(Object.values(weights).reduce((a, b) => a + b, 0) * 1e9) / 1e9, 1);
    }
  });

  test('more units available for the period ranks higher', async () => {
    rows = [twin(10), twin(11, { assets: [asset(111), asset(112), asset(113)] })];
    assert.deepEqual(ids((await search(range)).body), [11, 10]);
  });

  test('a unit booked for the requested dates lowers the ranking, a fully booked listing drops out', async () => {
    rows = [twin(10, { assets: [asset(101), asset(102)] }), twin(11, { assets: [asset(111), asset(112)] })];
    assetOf(10, 101).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(ids((await search(range)).body), [11, 10]);
    assetOf(10, 102).bookings.push(booking('PENDING', '2030-10-02T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(ids((await search(range)).body), [11]);
  });

  test(`availability stops adding after ${AVAILABILITY_CAP} units`, async () => {
    rows = [twin(10, { assets: [1, 2, 3].map((n) => asset(100 + n)) }), twin(11, { assets: [1, 2, 3, 4, 5, 6].map((n) => asset(110 + n)) })];
    const { body } = await search();
    assert.equal(body.data.rentals[0].search.score, body.data.rentals[1].search.score);
    assert.deepEqual(ids(body), [11, 10], 'equal score: newer listing (higher id) first');
  });

  test('higher provider rating ranks higher', async () => {
    rows = [twin(10, { providerId: 2 }), twin(11, { providerId: 1 })];
    assert.deepEqual(ids((await search()).body), [11, 10]);
  });

  test('lower price ranks higher among listings with the same rental period', async () => {
    rows = [twin(10, { price: '900.00' }), twin(11, { price: '1200.00' }), twin(12, { price: '1500.00' })];
    assert.deepEqual(ids((await search()).body), [10, 11, 12]);
  });

  test('prices are compared within the same rental period (an hourly price is not "cheaper" than a daily one)', async () => {
    rows = [twin(10, { price: '200.00', period: 'HOURLY' }), twin(11, { price: '1500.00', period: 'DAILY' })];
    const { body } = await search();
    assert.equal(body.data.rentals[0].search.score, body.data.rentals[1].search.score);
  });

  test('equal scores use deterministic tie-breaking (higher id first) and repeat identically', async () => {
    rows = [twin(10), twin(12), twin(11)];
    const first = ids((await search()).body);
    assert.deepEqual(first, [12, 11, 10]);
    for (let i = 0; i < 3; i++) assert.deepEqual(ids((await search()).body), first);
  });

  test('missing provider rating is neutral: no NaN, ranked between low and high ratings', async () => {
    rows = [twin(10, { providerId: 2 }), twin(11, { providerId: 3 }), twin(12, { providerId: 1 })];
    // provider 2 has 3.0 from only 2 reviews, which the Bayesian average pulls to 3.0 as well
    providers[5] = { ...providers[2], id: 5, overallRating: dec('1.50'), totalReviews: 8 };
    rows.push(twin(13, { providerId: 5 }));
    const { body } = await search();
    for (const r of body.data.rentals) assert.ok(Number.isFinite(r.search.score));
    const order = ids(body);
    assert.equal(order[0], 12, 'best rated first');
    assert.equal(order.at(-1), 13, 'poorly rated last');
    assert.ok(order.indexOf(11) < order.indexOf(13), 'unrated is not treated as 0 stars');
    delete providers[5];
  });

  test('rating score: Bayesian average with a neutral prior', () => {
    assert.equal(ratingScore(dec('0.00'), 0), 0.6);
    assert.equal(ratingScore(null, undefined), 0.6);
    assert.ok(ratingScore(dec('5.00'), 1) < ratingScore(dec('4.80'), 50), 'one 5-star review does not beat many 4.8s');
    assert.ok(Number.isFinite(ratingScore('not a number', 3)));
  });

  test('distance joins the ranking only with a valid user location', async () => {
    rows = [twin(10, { vehicle: { type: 'MOTORCYCLE', ...KANDY } }), twin(11, { vehicle: { type: 'MOTORCYCLE', ...KANDY }, price: '1100.00' })];
    rows.push(twin(12, { price: '1100.00' })); // same price as 11, but in Colombo
    const near = ids((await search({ latitude: String(USER.latitude), longitude: String(USER.longitude) })).body);
    assert.ok(near.indexOf(12) < near.indexOf(11), 'closer listing ranks above an otherwise identical farther one');
    const noLocation = (await search()).body.data.rentals;
    assert.equal(noLocation.find((r) => r.id === 11).search.score, noLocation.find((r) => r.id === 12).search.score);
  });

  test('distance helper: haversine, null for missing coordinates', () => {
    assert.equal(distanceKm(USER, { latitude: 6.9271, longitude: 79.8612 }), 0);
    assert.equal(distanceKm(USER, null), null);
    assert.equal(distanceKm(USER, { latitude: 'x', longitude: 1 }), null);
  });

  test('no bidding, offer or negotiation logic: price is only the listing price, offer parameters do nothing', async () => {
    const source = readFileSync(new URL('../src/services/rentalSearch.service.js', import.meta.url), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//') && !line.trim().startsWith('*'))
      .join('\n');
    assert.ok(!/bid|offer|negotiat|proposed/i.test(source), 'search code has no bidding/offer/negotiation logic');
    const plain = ids((await search()).body);
    assert.deepEqual(ids((await search({ bidPrice: '1', offer: '100', proposedPrice: '50' })).body), plain);
  });
});

describe('GET /api/rentals/search: review fixes (UNI-305 final review)', () => {
  const legacy = (id, overrides = {}) =>
    listing(id, { providerId: 4, price: '700.00', vehicle: { type: 'BICYCLE', ...COLOMBO }, assets: [], ...overrides });

  test('a listing with no asset records is one rentable unit, as in the booking module', async () => {
    rows = [legacy(20)];
    const { body } = await search();
    assert.deepEqual(ids(body), [20]);
    assert.deepEqual(
      { availableAssets: body.data.rentals[0].search.availableAssets, totalAssets: body.data.rentals[0].search.totalAssets, unitTracking: body.data.rentals[0].search.unitTracking },
      { availableAssets: 1, totalAssets: 1, unitTracking: 'LISTING' }
    );
  });

  test('a listing with no asset records is hidden only by a blocking booking of the listing for the dates', async () => {
    rows = [legacy(20)];
    assert.deepEqual(ids((await search(range)).body), [20]);
    rowOf(20).bookings.push(booking('CANCELLED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(ids((await search(range)).body), [20], 'cancelled does not block');
    rowOf(20).bookings.push(booking('ACCEPTED', '2030-10-03T00:00:00Z', '2030-10-04T00:00:00Z'));
    assert.deepEqual(ids((await search(range)).body), [20], 'touching booking does not block');
    rowOf(20).bookings.push(booking('PENDING', '2030-10-02T00:00:00Z', '2030-10-02T05:00:00Z'));
    assert.deepEqual(ids((await search(range)).body), []);
    assert.deepEqual(ids((await search()).body), [20], 'without dates, bookings do not filter');
  });

  test('listing-level bookings do not affect listings that track assets', async () => {
    rowOf(2).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(ids((await search({ ...range, vehicleType: 'CAR' })).body), [2]);
  });

  test('a listing whose assets all exist but none is AVAILABLE stays hidden', async () => {
    rows = [listing(21, { vehicle: { type: 'CAR', ...COLOMBO }, assets: [asset(211, 'MAINTENANCE'), asset(212, 'RENTED'), asset(213, 'RETIRED')] })];
    assert.deepEqual(ids((await search()).body), []);
    assert.deepEqual(ids((await search(range)).body), []);
  });

  test('a period that has already ended is rejected; one ending in the future is accepted', async () => {
    await expect400({ startDate: '2020-01-01', endDate: '2020-01-03' }, 'The requested rental period has already ended.');
    const now = Date.now();
    const { response } = await search({ startDate: new Date(now + 60e3).toISOString(), endDate: new Date(now + 3600e3).toISOString() });
    assert.equal(response.status, 200);
  });

  test('the response says what availability is based on', async () => {
    const withDates = (await search(range)).body.data;
    assert.deepEqual(withDates.dateRange, {
      startDate: '2030-10-01T00:00:00.000Z',
      endDate: '2030-10-03T00:00:00.000Z',
      startClampedToNow: false,
    });
    assert.ok(withDates.rentals.every((r) => r.search.availabilityBasis === 'REQUESTED_DATES'));
    const withoutDates = (await search()).body.data;
    assert.equal(withoutDates.dateRange, null);
    assert.ok(withoutDates.rentals.every((r) => r.search.availabilityBasis === 'CURRENT_STATUS'));
  });

  test('the ranking query loads no asset rows and reads coordinates only when a location is given', async () => {
    await search(range);
    const select = calls[0].select;
    assert.equal(select.assets, undefined, 'bookable assets are counted, not loaded');
    assert.ok(select._count.select.assets.where, 'filtered count of bookable assets');
    assert.equal(select.vehicleDetail, undefined);
    assert.equal(select.title, undefined, 'display fields are not part of the ranking query');
    calls = [];
    await search({ latitude: '6.9', longitude: '79.8' });
    assert.deepEqual(calls[0].select.vehicleDetail, { select: { latitude: true, longitude: true } });
  });

  test('display totals count every asset record while ranking uses only bookable ones', async () => {
    const { body } = await search({ type: 'EQUIPMENT' });
    assert.deepEqual(
      { available: body.data.rentals[0].search.availableAssets, total: body.data.rentals[0].search.totalAssets },
      { available: 1, total: 2 },
      'one unit under maintenance'
    );
  });
});

// ================= date consistency with booking creation =================
describe('date rules (fixed clock): exact start times follow booking creation, calendar days mean "from now on"', () => {
  const NOW = new Date('2030-06-15T10:00:00.000Z');
  const at = (ms) => new Date(NOW.getTime() + ms).toISOString();
  const MIN = 60e3;
  const check = (startDate, endDate = '2030-06-20', now = NOW) => validateSearchQuery({ startDate, endDate }, now).dateRange;
  const rejects = (startDate, endDate = '2030-06-20', now = NOW, message = 'Start date cannot be in the past.') =>
    assert.throws(() => validateSearchQuery({ startDate, endDate }, now), { message });

  test('the grace period is the same 5 minutes as booking creation', () => {
    assert.equal(PAST_START_GRACE_MS, 5 * 60 * 1000);
  });

  test('timed start 10 minutes ago is rejected with the booking creation message', () => rejects(at(-10 * MIN)));

  test('timed start 4 minutes ago is accepted and checked from that exact time (not clamped)', () => {
    assert.deepEqual(check(at(-4 * MIN)), { startDate: new Date(at(-4 * MIN)), endDate: new Date('2030-06-20T00:00:00.000Z'), startClampedToNow: false });
  });

  test('grace boundary: exactly 5 minutes ago is accepted, 1 ms earlier is rejected', () => {
    assert.equal(check(at(-5 * MIN)).startDate.toISOString(), at(-5 * MIN));
    rejects(new Date(NOW.getTime() - 5 * MIN - 1).toISOString().replace(/\.(\d{3})Z$/, '.$1Z'));
  });

  test('timed start now or later is accepted unchanged', () => {
    assert.equal(check(at(0)).startDate.toISOString(), at(0));
    assert.equal(check(at(3600e3)).startClampedToNow, false);
  });

  test('time-zone offsets are compared as exact instants', () => {
    rejects('2030-06-15T15:20:00+05:30'); // 09:50Z, 10 minutes ago
    assert.equal(check('2030-06-15T15:26:00+05:30').startDate.toISOString(), '2030-06-15T09:56:00.000Z'); // 4 minutes ago
    assert.equal(check('2030-06-15T05:00:00-05:00').startDate.toISOString(), '2030-06-15T10:00:00.000Z'); // now
    rejects('2030-06-15T04:00:00-05:00'); // 09:00Z, an hour ago
  });

  test("date-only search for today is accepted and starts at the current time", () => {
    assert.deepEqual(check('2030-06-15'), { startDate: NOW, endDate: new Date('2030-06-20T00:00:00.000Z'), startClampedToNow: true });
  });

  test('date-only start one UTC day before today is accepted and clamped to now', () => {
    assert.deepEqual(check('2030-06-14'), { startDate: NOW, endDate: new Date('2030-06-20T00:00:00.000Z'), startClampedToNow: true });
  });

  test('date-only start two days ago is rejected', () => rejects('2030-06-13'));

  test('date-only start in the future keeps midnight UTC', () => {
    assert.deepEqual(check('2030-06-16'), { startDate: new Date('2030-06-16T00:00:00.000Z'), endDate: new Date('2030-06-20T00:00:00.000Z'), startClampedToNow: false });
  });

  test('UTC day boundaries: "one day before today" follows the UTC date of now', () => {
    const justAfterMidnight = new Date('2030-06-15T00:00:30.000Z');
    assert.equal(check('2030-06-14', '2030-06-16', justAfterMidnight).startClampedToNow, true);
    rejects('2030-06-13', '2030-06-16', justAfterMidnight);
    const justBeforeMidnight = new Date('2030-06-15T23:59:59.999Z');
    assert.equal(check('2030-06-14', '2030-06-16', justBeforeMidnight).startDate.toISOString(), '2030-06-15T23:59:59.999Z');
    rejects('2030-06-13', '2030-06-16', justBeforeMidnight);
    // One millisecond later it is the 16th in UTC, so the 14th becomes two days ago
    rejects('2030-06-14', '2030-06-17', new Date('2030-06-16T00:00:00.000Z'));
  });

  test('an end that has already passed is rejected first, even with a valid start', () => {
    rejects('2030-06-15', '2030-06-15T09:59:59Z', NOW, 'The requested rental period has already ended.');
    rejects('2030-06-16', '2030-06-15T12:00:00Z', NOW, 'startDate must be before endDate.');
    rejects('2030-06-14', '2030-06-15', NOW, 'The requested rental period has already ended.');
    rejects('2030-06-14', '2030-06-15T10:00:00Z', NOW, 'The requested rental period has already ended.');
  });

  test('a date-only start can be combined with an exact end time (and the reverse)', () => {
    assert.deepEqual(check('2030-06-15', '2030-06-15T18:00:00+05:30'), {
      startDate: NOW,
      endDate: new Date('2030-06-15T12:30:00.000Z'),
      startClampedToNow: true,
    });
    assert.equal(check(at(-MIN), '2030-06-16').startClampedToNow, false);
  });
});

describe('GET /api/rentals/search: date consistency (real clock)', () => {
  const utcDay = (offsetDays) => new Date(Date.now() + offsetDays * 864e5).toISOString().slice(0, 10);

  test('timed start 10 minutes ago: 400 with the booking creation message', async () => {
    await expect400(
      { startDate: new Date(Date.now() - 10 * 60e3).toISOString(), endDate: new Date(Date.now() + 864e5).toISOString() },
      'Start date cannot be in the past.'
    );
  });

  test('timed start 4 minutes ago: accepted within the grace period and checked from that time', async () => {
    const start = new Date(Date.now() - 4 * 60e3).toISOString();
    const { response, body } = await search({ startDate: start, endDate: new Date(Date.now() + 864e5).toISOString() });
    assert.equal(response.status, 200);
    assert.equal(body.data.dateRange.startDate, start);
    assert.equal(body.data.dateRange.startClampedToNow, false);
  });

  test("date-only search for today: accepted, and the checked period starts now", async () => {
    const before = Date.now();
    const { response, body } = await search({ startDate: utcDay(0), endDate: utcDay(2) });
    assert.equal(response.status, 200);
    const checked = new Date(body.data.dateRange.startDate).getTime();
    assert.ok(checked >= before && checked <= Date.now(), 'clamped to the time of the request');
    assert.equal(body.data.dateRange.startClampedToNow, true);
    assert.equal(body.data.dateRange.endDate, `${utcDay(2)}T00:00:00.000Z`);
    assert.ok(body.data.rentals.every((r) => r.search.availabilityBasis === 'REQUESTED_DATES'));
  });

  test('a booking that ended earlier today does not hide a listing in a date-only search', async () => {
    // Searching from yesterday (UTC) means the requested day certainly contains the finished booking
    assetOf(2, 201).bookings.push(booking('ACCEPTED', new Date(Date.now() - 3 * 3600e3).toISOString(), new Date(Date.now() - 3600e3).toISOString()));
    const { body } = await search({ startDate: utcDay(-1), endDate: utcDay(2), vehicleType: 'CAR' });
    assert.deepEqual(ids(body), [2]);
    // ... while a booking still running now does hide it
    assetOf(2, 201).bookings.push(booking('PENDING', new Date(Date.now() - 3600e3).toISOString(), new Date(Date.now() + 3600e3).toISOString()));
    assert.deepEqual(ids((await search({ startDate: utcDay(-1), endDate: utcDay(2), vehicleType: 'CAR' })).body), []);
  });

  test('the database query uses the checked (clamped) start', async () => {
    const before = Date.now();
    await search({ startDate: utcDay(0), endDate: utcDay(2) });
    const overlap = calls[0].where.OR[0].assets.some.bookings.none;
    assert.ok(overlap.endDate.gt.getTime() >= before, 'bookings that ended before now do not count');
  });

  test('date-only start two days ago: 400', async () => {
    await expect400({ startDate: utcDay(-2), endDate: utcDay(2) }, 'Start date cannot be in the past.');
  });

  test('without dates the response still says CURRENT_STATUS and dateRange is null', async () => {
    const { body } = await search();
    assert.equal(body.data.dateRange, null);
    assert.ok(body.data.rentals.every((r) => r.search.availabilityBasis === 'CURRENT_STATUS' && r.search.unitTracking));
  });
});

// ================= keyword search (q) =================
describe('GET /api/rentals/search: keyword search (q)', () => {
  // A small catalogue with distinctive words in each searchable field
  const withText = (row, { title, description, makeModel, specifications } = {}) => {
    if (title) row.title = title;
    if (description) row.description = description;
    if (row.vehicleDetail) {
      if (makeModel) row.vehicleDetail.makeModel = makeModel;
      if (specifications !== undefined) row.vehicleDetail.specifications = specifications;
    }
    if (row.equipmentDetail && specifications !== undefined) row.equipmentDetail.specifications = specifications;
    return row;
  };
  beforeEach(() => {
    rows = [
      withText(listing(30, { providerId: 1, price: '1500.00', vehicle: { type: 'MOTORCYCLE', ...COLOMBO }, assets: [asset(3001), asset(3002)] }), {
        title: 'Scooter for daily trips', description: 'Helmet included', makeModel: 'Honda Dio 110cc', specifications: 'Automatic',
      }),
      withText(listing(31, { providerId: 2, price: '6000.00', vehicle: { type: 'CAR', ...KANDY }, assets: [asset(3101)] }), {
        title: 'Toyota Vitz hatchback', description: 'Air conditioned, fuel not included', makeModel: 'Toyota Vitz', specifications: null,
      }),
      withText(listing(32, { providerId: 3, categoryId: 2, itemType: 'EQUIPMENT', price: '2500.00', equipment: { type: 'EVENT' }, assets: [asset(3201)] }), {
        title: 'Epson projector', description: 'Full HD with HDMI cable', specifications: 'Brightness 3600 lumens',
      }),
      withText(listing(33, { providerId: 4, categoryId: 2, itemType: 'EQUIPMENT', price: '3500.00', equipment: { type: 'ACADEMIC' }, assets: [asset(3301)] }), {
        title: 'DSLR kit for events', description: 'Canon camera with two lenses', specifications: '24 MP',
      }),
      withText(listing(34, { providerId: 1, categoryId: 2, itemType: 'EQUIPMENT', price: '900.00', equipment: { type: 'CAMPING' }, assets: [asset(3401)] }), {
        title: '4-person tent', description: 'Waterproof, easy setup', specifications: null,
      }),
      withText(listing(35, { providerId: 4, price: '700.00', vehicle: { type: 'THREE_WHEELER', ...COLOMBO }, assets: [asset(3501)] }), {
        title: 'Tuk tuk with driver option', description: 'Seats three', makeModel: 'Bajaj RE', specifications: null,
      }),
    ];
  });
  const q = async (keyword, params = {}) => sortedIds((await search({ q: keyword, ...params })).body);

  test('matches the rental title', async () => assert.deepEqual(await q('hatchback'), [31]));
  test('matches the description', async () => assert.deepEqual(await q('camera'), [33]));
  test('matches the category name', async () => assert.deepEqual(await q('Equipment'), [32, 33, 34]));
  test('matches vehicle make and model', async () => assert.deepEqual(await q('Honda'), [30]));
  test('matches vehicle specifications', async () => assert.deepEqual(await q('automatic'), [30]));
  test('matches the vehicle type by its label, singular or plural', async () => {
    assert.deepEqual(await q('motorcycle'), [30]);
    assert.deepEqual(await q('Motorcycles'), [30]);
    assert.deepEqual(await q('three-wheeler'), [35]);
    assert.deepEqual(await q('car'), [31]);
  });
  test('matches equipment information: specifications and equipment type label', async () => {
    assert.deepEqual(await q('lumens'), [32]);
    assert.deepEqual(await q('projector'), [32], 'title');
    // "camping" is also in the category name "Event & Camping Equipment", so every equipment listing matches
    assert.deepEqual(await q('camping'), [32, 33, 34], 'equipment type and category name');
    assert.deepEqual(await q('academic'), [33]);
  });
  test('is case-insensitive', async () => {
    assert.deepEqual(await q('HONDA'), [30]);
    assert.deepEqual(await q('pRoJeCtOr'), [32]);
  });
  test('ignores leading and trailing whitespace', async () => {
    assert.deepEqual(await q('   Honda   '), [30]);
    const { body } = await search({ q: '  Honda ' });
    assert.equal(body.data.q, 'Honda');
  });
  test('an empty or whitespace-only keyword behaves exactly like no keyword', async () => {
    const plain = (await search()).body.data;
    for (const keyword of ['', '   ']) {
      calls = [];
      const { body } = await search({ q: keyword });
      assert.deepEqual(ids(body), ids({ data: plain }));
      assert.equal(body.data.q, null);
      assert.equal(calls[0].where.AND, undefined);
    }
  });
  test('every word must match (in any field)', async () => {
    assert.deepEqual(await q('Honda scooter'), [30], 'make in one field, word in the title');
    assert.deepEqual(await q('Honda projector'), [], 'no listing has both');
    assert.deepEqual(await q('canon lenses'), [33]);
  });
  test('no matching results: an empty page with real pagination', async () => {
    const { response, body } = await search({ q: 'submarine' });
    assert.equal(response.status, 200);
    assert.deepEqual(body.data.rentals, []);
    assert.deepEqual(body.data.pagination, { page: 1, limit: 20, total: 0, totalPages: 1, hasNextPage: false });
  });
  test('combined with rental type', async () => {
    assert.deepEqual(await q('projector', { type: 'EQUIPMENT' }), [32]);
    assert.deepEqual(await q('projector', { type: 'VEHICLE' }), []);
    assert.deepEqual(await q('included', { type: 'VEHICLE' }), [30, 31], 'description match, vehicles only');
  });
  test('combined with date availability: a fully booked match is still excluded', async () => {
    assert.deepEqual(await q('Honda', range), [30]);
    assetOf(30, 3001).bookings.push(booking('ACCEPTED', '2030-10-01T00:00:00Z', '2030-10-03T00:00:00Z'));
    assert.deepEqual(await q('Honda', range), [30], 'one unit still free');
    assetOf(30, 3002).bookings.push(booking('PENDING', '2030-10-02T00:00:00Z', '2030-10-04T00:00:00Z'));
    assert.deepEqual(await q('Honda', range), []);
  });
  test('combined with listing status and bookable assets: an inactive or unbookable match stays hidden', async () => {
    rowOf(31).status = 'INACTIVE';
    assetOf(32, 3201).status = 'MAINTENANCE';
    assert.deepEqual(await q('Toyota'), []);
    assert.deepEqual(await q('Epson'), []);
  });
  test('combined with price range', async () => {
    assert.deepEqual(await q('included', { maxPrice: '2000' }), [30]);
    assert.deepEqual(await q('equipment', { minPrice: '1000', maxPrice: '3000' }), [32]);
  });
  test('combined with category', async () => {
    // 33 by its title, 32 by its EVENT equipment type ("events" is the plural of the label)
    assert.deepEqual(await q('events', { categoryId: '2' }), [32, 33]);
    assert.deepEqual(await q('lenses', { categoryId: '1' }), []);
    assert.deepEqual(await q('included', { categoryId: '2' }), []);
  });
  test('combined with pagination and sorting', async () => {
    const all = ids((await search({ q: 'equipment', sortBy: 'price' })).body);
    assert.deepEqual(all, [34, 32, 33]);
    const p1 = (await search({ q: 'equipment', sortBy: 'price', limit: '2', page: '1' })).body.data;
    const p2 = (await search({ q: 'equipment', sortBy: 'price', limit: '2', page: '2' })).body.data;
    assert.deepEqual([...p1.rentals, ...p2.rentals].map((r) => r.id), all);
    assert.deepEqual(p1.pagination, { page: 1, limit: 2, total: 3, totalPages: 2, hasNextPage: true });
  });
  test('keyword is a filter only: scores of matching listings do not change', async () => {
    const without = Object.fromEntries((await search({ type: 'EQUIPMENT' })).body.data.rentals.map((r) => [r.id, r.search.score]));
    const withQ = (await search({ type: 'EQUIPMENT', q: 'equipment' })).body.data.rentals;
    for (const r of withQ) assert.equal(r.search.score, without[r.id]);
  });
  test(`invalid keywords: over ${KEYWORD_MAX_LENGTH} characters, too many words, repeated`, async () => {
    await expect400({ q: 'x'.repeat(KEYWORD_MAX_LENGTH + 1) }, 'q must be 100 characters or fewer.');
    await expect400({ q: 'one two three four five six' }, 'q can have at most 5 words.');
    const response = await fetch(`${baseUrl}/api/rentals/search?q=honda&q=toyota`);
    assert.equal(response.status, 400);
    assert.equal((await search({ q: '🚲'.repeat(100) })).response.status, 200, 'emoji count as one character');
  });
  test('LIKE wildcards in the keyword are not wildcards: % and _ are removed', async () => {
    assert.deepEqual(toKeywordTerms('100% _honda\\'), ['100', 'honda']);
    assert.deepEqual(await q('%'), sortedIds((await search()).body), 'only wildcards = no keyword');
    calls = [];
    await search({ q: 'Hon%da' });
    assert.ok(JSON.stringify(calls[0].where.AND).includes('"contains":"Hon"'), 'split into plain words');
  });
  test('keyword filter is built only from Prisma filters on real fields', async () => {
    await search({ q: 'Honda' });
    const fields = JSON.stringify(calls[0].where.AND);
    for (const f of ['title', 'description', 'category', 'makeModel', 'specifications']) assert.ok(fields.includes(`"${f}"`), f);
    assert.ok(!/raw|\$queryRaw/.test(fields));
  });
  test('enum label matching helper', () => {
    assert.deepEqual(matchEnumValues('bi', ['BICYCLE']), [], 'too short');
    assert.deepEqual(matchEnumValues('cycle', ['MOTORCYCLE', 'CAR', 'THREE_WHEELER', 'BICYCLE']), ['MOTORCYCLE', 'BICYCLE']);
    assert.deepEqual(matchEnumValues('Three-Wheelers', ['THREE_WHEELER']), ['THREE_WHEELER']);
  });
  test('searches without q are unchanged (no keyword filter in the query)', async () => {
    rows = baseRows();
    await search({ type: 'VEHICLE' });
    assert.equal(calls[0].where.AND, undefined);
    assert.deepEqual(sortedIds((await search()).body), [1, 2, 3, 6]);
  });
});

describe('GET /api/rentals/search: errors', () => {
  test('503 when the database cannot be reached', async () => {
    console.error = () => {};
    failWith = new Prisma.PrismaClientInitializationError("Can't reach database server", '6.0.0');
    const { response, body } = await search();
    assert.equal(response.status, 503);
    assert.deepEqual(body, { status: 'error', message: 'Rental service is temporarily unavailable. Please try again later.' });
  });

  test('500 without internal details for an unexpected error', async () => {
    console.error = () => {};
    failWith = new Error('secret failure at db.internal:4000');
    const { response, body } = await search();
    assert.equal(response.status, 500);
    assert.deepEqual(body, { status: 'error', message: 'Internal server error while searching rentals' });
  });
});
