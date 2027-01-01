// Tests for the Add Rental form extras:
//   validateListingExtras (photos, security deposit, availability range -> blackout periods)
//   POST /api/rentals with images, securityDeposit, availableFrom/availableUntil
//   GET  /api/rentals/form-options, POST /api/rentals/images (refusals only: no real upload is made)
// Runs the real Express app; Prisma calls are replaced by in-memory stand-ins, so no database or storage is touched.
// Run: node --test test/rentalAddForm.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { RentalValidationError } from '../src/services/rental.service.js';
import {
  AVAILABILITY_BLACKOUT_REASON,
  resetTermsCheck,
  uploadedImagePrefix,
  validateListingExtras,
} from '../src/services/rentalListingExtras.service.js';

const PROVIDER_USER = 51;
const RENTER_USER = 52;
const PROVIDER_ID = 8;
const NOW = new Date('2026-12-14T10:00:00Z');
const D = (text) => new Date(`${text}T00:00:00.000Z`);

const savedEnv = {};
let prefix;
let created;
let blackoutRows;
let terms;
let termsFailure;
let server;
let baseUrl;
let originals;

const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET || 'unimart_default_jwt_secret');
const photo = (name = 'a1b2c3d4-0000-4000-8000-000000000001.jpg') => `${prefix}${name}`;

const validBody = (extra = {}) => ({
  title: 'Canon 200D camera',
  description: 'DSLR with kit lens',
  condition: 'Excellent',
  rentalPrice: 3000,
  itemType: 'EQUIPMENT',
  categoryId: 2,
  equipment: { equipmentType: 'EVENT', pickupLocationName: 'Pambahinna junction' },
  assets: [{ assetIdentifier: 'EOS-01' }, { assetIdentifier: 'EOS-02' }],
  ...extra,
});

async function call(method, path, userId, body) {
  const response = await fetch(`${baseUrl}/api/rentals${path}`, {
    method,
    headers: { ...(userId ? { Authorization: `Bearer ${tokenFor(userId)}` } : {}), 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

const expectInvalid = (body, pattern) =>
  assert.throws(() => validateListingExtras(body, PROVIDER_USER, NOW), (error) => error instanceof RentalValidationError && pattern.test(error.message));

const adminAlerts = [];
before(async () => {
  for (const key of ['SUPABASE_URL', 'SUPABASE_STORAGE_BUCKET']) savedEnv[key] = process.env[key];
  process.env.SUPABASE_URL = 'https://storage-test.supabase.co';
  process.env.SUPABASE_STORAGE_BUCKET = 'unimart-test';
  prefix = uploadedImagePrefix(PROVIDER_USER);

  const users = {
    [PROVIDER_USER]: { id: PROVIDER_USER, role: 'PROVIDER', status: 'ACTIVE', providerProfile: { id: PROVIDER_ID } },
    [RENTER_USER]: { id: RENTER_USER, role: 'USER', status: 'ACTIVE', providerProfile: null },
  };
  originals = {
    userFindUnique: prisma.user.findUnique,
    transaction: prisma.$transaction,
    execute: prisma.$executeRaw,
    terms: prisma.rentalListingTerms,
  };
  prisma.user.findUnique = async ({ where }) => {
    const u = users[where.id];
    return u ? { email: `u${u.id}@example.test`, passwordHash: 'x', userProfile: { fullName: 'P' }, ...u } : null;
  };
  prisma.$executeRaw = async (...args) => adminAlerts.push(args.slice(-2));
  prisma.$transaction = async (run) => {
    const assets = [];
    const tx = {
      category: { findUnique: async () => ({ id: 2, name: 'Equipment', slug: 'equipment', type: 'RENTAL', isActive: true }) },
      rentalListing: {
        create: async ({ data }) => {
          created = data;
          return { id: 700 };
        },
        findUnique: async () => ({
          id: 700,
          title: created.title,
          description: created.description,
          condition: created.condition,
          rentalPrice: created.rentalPrice,
          rentalPeriod: created.rentalPeriod,
          itemType: created.itemType,
          status: 'ACTIVE',
          createdAt: NOW,
          updatedAt: NOW,
          images: (created.images?.create ?? []).map((img, i) => ({ id: i + 1, ...img })),
          category: { id: 2, name: 'Equipment', slug: 'equipment' },
          provider: null,
          vehicleDetail: null,
          equipmentDetail: created.equipmentDetail?.create ?? null,
          assets: assets.map((a) => ({ ...a, notes: null, createdAt: NOW })),
        }),
      },
      rentalAsset: {
        createMany: async ({ data }) => {
          data.forEach((a, i) => assets.push({ id: 900 + i, assetIdentifier: a.assetIdentifier, status: a.status }));
          return { count: data.length };
        },
        findMany: async () => assets.map((a) => ({ id: a.id })),
      },
      rentalAssetBlackout: {
        createMany: async ({ data }) => {
          blackoutRows.push(...data);
          return { count: data.length };
        },
      },
    };
    return run(tx);
  };
  prisma.rentalListingTerms = {
    findFirst: async () => {
      if (termsFailure) throw termsFailure;
      return null;
    },
    upsert: async ({ create }) => {
      if (termsFailure) throw termsFailure;
      terms.push(create);
      return create;
    },
    findUnique: async () => null,
  };
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  prisma.user.findUnique = originals.userFindUnique;
  prisma.$executeRaw = originals.execute;
  prisma.$transaction = originals.transaction;
  prisma.rentalListingTerms = originals.terms;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  adminAlerts.length = 0;
  created = null;
  blackoutRows = [];
  terms = [];
  termsFailure = null;
  resetTermsCheck();
});

describe('validateListingExtras', () => {
  test('nothing sent: no photos, deposit or availability', () => {
    assert.deepEqual(validateListingExtras({}, PROVIDER_USER, NOW), { images: [], securityDeposit: null, availability: null });
    assert.deepEqual(validateListingExtras(undefined, PROVIDER_USER, NOW), { images: [], securityDeposit: null, availability: null });
  });

  test('photos must be this user\'s uploads, at most 5, no duplicates', () => {
    const ok = validateListingExtras({ images: [photo(), photo('b2.png')] }, PROVIDER_USER, NOW);
    assert.deepEqual(ok.images, [photo(), photo('b2.png')]);
    expectInvalid({ images: 'x' }, /list of photo URLs/);
    expectInvalid({ images: [1, 2, 3, 4, 5, 6].map((n) => photo(`p${n}.jpg`)) }, /at most 5 photos/);
    expectInvalid({ images: ['https://evil.example/a.jpg'] }, /Photo 1: upload the photo/);
    expectInvalid({ images: [uploadedImagePrefix(RENTER_USER) + 'a.jpg'] }, /Photo 1/); // someone else's upload
    expectInvalid({ images: [photo('../x.jpg')] }, /Photo 1/);
    expectInvalid({ images: [photo('a.gif')] }, /Photo 1/);
    expectInvalid({ images: [photo(), photo()] }, /Photo 2 is added twice/);
  });

  test('photos need storage to be configured', () => {
    const url = process.env.SUPABASE_URL;
    delete process.env.SUPABASE_URL;
    try {
      expectInvalid({ images: ['https://x/a.jpg'] }, /not configured/);
      assert.deepEqual(validateListingExtras({ images: [] }, PROVIDER_USER, NOW).images, []);
    } finally {
      process.env.SUPABASE_URL = url;
    }
  });

  test('security deposit: amount with at most 2 decimals, 0 means none', () => {
    assert.equal(validateListingExtras({ securityDeposit: 5000 }, PROVIDER_USER, NOW).securityDeposit, '5000.00');
    assert.equal(validateListingExtras({ securityDeposit: '2500.5' }, PROVIDER_USER, NOW).securityDeposit, '2500.50');
    assert.equal(validateListingExtras({ securityDeposit: 0 }, PROVIDER_USER, NOW).securityDeposit, null);
    assert.equal(validateListingExtras({ securityDeposit: '' }, PROVIDER_USER, NOW).securityDeposit, null);
    for (const bad of [-1, '1.234', 'abc', true, '1e3']) expectInvalid({ securityDeposit: bad }, /Security deposit must be/);
    expectInvalid({ securityDeposit: 10000001 }, /at most LKR 10,000,000/);
  });

  test('availability becomes blackouts before "from" and for a year after "until"', () => {
    const { availability } = validateListingExtras({ availableFrom: '2026-12-20', availableUntil: '2027-01-31' }, PROVIDER_USER, NOW);
    assert.equal(availability.reason, AVAILABILITY_BLACKOUT_REASON);
    assert.deepEqual(availability.blackouts, [
      { startDate: D('2026-12-14'), endDate: D('2026-12-20') },
      { startDate: D('2027-02-01'), endDate: D('2028-02-02') },
    ]);
    const fromToday = validateListingExtras({ availableFrom: '2026-12-14', availableUntil: '2026-12-14' }, PROVIDER_USER, NOW).availability;
    assert.deepEqual(fromToday.blackouts, [{ startDate: D('2026-12-15'), endDate: D('2027-12-16') }], 'no blackout before today');
  });

  test('availability rules', () => {
    expectInvalid({ availableFrom: '2026-12-20' }, /both the first and the last/);
    expectInvalid({ availableUntil: '2026-12-20' }, /both the first and the last/);
    expectInvalid({ availableFrom: '2026-02-30', availableUntil: '2026-12-31' }, /Available from must be a date/);
    expectInvalid({ availableFrom: '2026-12-13', availableUntil: '2026-12-31' }, /cannot be in the past/);
    expectInvalid({ availableFrom: '2026-12-20', availableUntil: '2026-12-19' }, /on or after/);
    expectInvalid({ availableFrom: '2028-01-01', availableUntil: '2028-01-05' }, /at most 366 days from today/);
    expectInvalid({ availableFrom: '2026-12-20', availableUntil: '2029-01-01' }, /at most 2 years/);
  });
});

describe('POST /api/rentals with Add Rental extras', () => {
  test('photos, deposit and availability are saved with the listing', async () => {
    const res = await call(
      'POST',
      '',
      PROVIDER_USER,
      validBody({ images: [photo(), photo('b2.webp')], securityDeposit: 5000, availableFrom: '2027-01-01', availableUntil: '2027-01-31' })
    );
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(adminAlerts, [['ADMIN_RENTAL', 700]]);
    assert.deepEqual(created.images.create, [
      { imageUrl: photo(), isPrimary: true },
      { imageUrl: photo('b2.webp'), isPrimary: false },
    ]);
    assert.equal(res.body.data.primaryImageUrl, photo());
    assert.equal(res.body.data.securityDeposit, 5000);
    assert.equal(res.body.data.availableFrom, '2027-01-01');
    assert.equal(res.body.data.availableUntil, '2027-01-31');
    assert.deepEqual(res.body.data.notices, []);
    assert.deepEqual(terms, [{ rentalListingId: 700, securityDeposit: '5000.00' }]);
    // 2 blackouts on each of the 2 units
    assert.equal(blackoutRows.length, 4);
    assert.deepEqual(new Set(blackoutRows.map((b) => b.rentalAssetId)), new Set([900, 901]));
    assert.ok(blackoutRows.every((b) => b.reason === AVAILABILITY_BLACKOUT_REASON));
  });

  test('without extras nothing extra is written', async () => {
    const res = await call('POST', '', PROVIDER_USER, validBody());
    assert.equal(res.status, 201);
    assert.equal(created.images, undefined);
    assert.equal(blackoutRows.length, 0);
    assert.equal(terms.length, 0);
    assert.equal(res.body.data.securityDeposit, null);
  });

  test('before the terms migration: the rental is published and the deposit is reported as not saved', async () => {
    termsFailure = Object.assign(new Error('The table `rental_listing_terms` does not exist'), { code: 'P2021' });
    const res = await call('POST', '', PROVIDER_USER, validBody({ securityDeposit: 2000 }));
    assert.equal(res.status, 201);
    assert.equal(res.body.data.securityDeposit, null);
    assert.equal(res.body.data.notices.length, 1);
    assert.match(res.body.data.notices[0], /security deposit could not be saved yet/);
  });

  test('bad extras give 400 and nothing is created', async () => {
    const res = await call('POST', '', PROVIDER_USER, validBody({ images: ['https://evil.example/a.jpg'] }));
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Photo 1/);
    assert.equal(created, null);
  });
});

describe('form options and photo upload', () => {
  test('form-options says whether deposits can be saved', async () => {
    const ok = await call('GET', '/form-options', PROVIDER_USER);
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.data, { maxPhotos: 5, securityDepositAvailable: true });
    termsFailure = Object.assign(new Error('missing'), { code: 'P2021' });
    resetTermsCheck();
    assert.equal((await call('GET', '/form-options', PROVIDER_USER)).body.data.securityDepositAvailable, false);
    assert.equal((await call('GET', '/form-options')).status, 401);
  });

  test('photo upload: sign-in, provider and a file are required', async () => {
    assert.equal((await call('POST', '/images')).status, 401);
    assert.equal((await call('POST', '/images', RENTER_USER)).status, 403);
    const res = await call('POST', '/images', PROVIDER_USER);
    assert.equal(res.status, 400);
    assert.match(res.body.message, /Select a photo/);
  });
});
