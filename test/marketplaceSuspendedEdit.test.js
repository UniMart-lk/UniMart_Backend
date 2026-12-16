import './support/offline-database.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import marketplaceService from '../src/services/marketplace.service.js';

let originalTransaction;
let product;
let category;
let transactionCalls;
let updateCalls;

const makeProduct = (status = 'DEACTIVATED') => ({
  id: 41,
  providerId: 8,
  title: 'Router',
  description: 'Old description',
  condition: 'LIKE_NEW',
  price: 15000,
  location: 'Campus',
  status,
  buyerId: null,
  soldAt: null,
  details: [{ label: 'Brand', value: 'Dialog' }],
  locationDetails: { address: 'Campus, Campus Area' },
  allowNegotiation: true,
  viewsCount: 2,
  inquiriesCount: 1,
  createdAt: new Date('2026-12-01T00:00:00.000Z'),
  updatedAt: new Date('2026-12-02T00:00:00.000Z'),
  category: { id: 1, name: 'Electronics', slug: 'electronics' },
  images: [{ id: 1, imageUrl: 'https://example.test/old.jpg', isPrimary: true }],
  provider: {
    id: 8,
    userId: 18,
    displayName: 'Seller',
    providerType: 'STUDENT_PROVIDER',
    overallRating: 0,
    totalReviews: 0,
    verificationStatus: 'VERIFIED',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    user: {
      contactNumber: null,
      userProfile: { fullName: 'Seller', profilePictureUrl: null },
    },
    reviewsReceived: [],
  },
});

const payload = {
  title: 'Updated Router',
  description: 'Updated description',
  price: 12000,
  condition: 'Good',
  location: 'Campus',
  detailedAddress: 'Library',
  category: 'Electronics',
  photos: [
    'https://example.test/new-primary.jpg',
    'https://example.test/new-secondary.jpg',
  ],
  details: [{ label: 'Brand', value: 'Dialog' }],
  allowNegotiation: false,
};

before(() => {
  originalTransaction = prisma.$transaction;
  prisma.$transaction = async (callback) => {
    transactionCalls += 1;
    return callback({
      marketplaceProduct: {
        findUnique: async () => product,
        updateMany: async ({ where, data }) => {
          updateCalls += 1;
          if (
            where.id !== product.id ||
            where.providerId !== product.providerId ||
            where.status !== product.status
          ) {
            return { count: 0 };
          }
          Object.assign(product, data);
          return { count: 1 };
        },
      },
      category: {
        findFirst: async () => category,
        create: async ({ data }) => {
          category = { id: 2, ...data };
          return category;
        },
      },
      productImage: {
        deleteMany: async () => {
          product.images = [];
          return { count: 1 };
        },
        createMany: async ({ data }) => {
          product.images = data.map((image, index) => ({
            ...image,
            id: index + 2,
          }));
          return { count: data.length };
        },
      },
    });
  };
});

after(() => {
  prisma.$transaction = originalTransaction;
});

beforeEach(() => {
  product = makeProduct();
  category = { id: 1, name: 'Electronics', slug: 'electronics' };
  transactionCalls = 0;
  updateCalls = 0;
});

test('updates a provider-owned suspended listing and submits replacement photos for review', async () => {
  const updated = await marketplaceService.updateProductDetails(41, 18, payload);

  assert.equal(updated.id, '41');
  assert.equal(updated.status, 'pending_review');
  assert.equal(updated.title, 'Updated Router');
  assert.equal(updated.numericPrice, 12000);
  assert.equal(updated.allowNegotiation, false);
  assert.deepEqual(updated.images, payload.photos);
  assert.equal(product.images[0].isPrimary, true);
  assert.equal(product.images[1].isPrimary, false);
  assert.equal(updateCalls, 1);
});

test('rejects edits from anyone other than the listing provider', async () => {
  await assert.rejects(
    marketplaceService.updateProductDetails(41, 99, payload),
    (error) => error.statusCode === 403
  );
  assert.equal(updateCalls, 0);
});

test('does not republish a listing that is no longer suspended', async () => {
  product = makeProduct('AVAILABLE');

  await assert.rejects(
    marketplaceService.updateProductDetails(41, 18, payload),
    (error) => error.statusCode === 409
  );
  assert.equal(updateCalls, 0);
});

test('requires replacement photos before republishing', async () => {
  await assert.rejects(
    marketplaceService.updateProductDetails(41, 18, { ...payload, photos: [] }),
    (error) => error.statusCode === 400
  );
  assert.equal(transactionCalls, 0);
});

test('My Listings flags open reports once without changing availability or exposing report details', async t => {
  const original = [prisma.providerProfile.findUnique, prisma.marketplaceProduct.findMany, prisma.report.findMany];
  t.after(() => {
    [prisma.providerProfile.findUnique, prisma.marketplaceProduct.findMany, prisma.report.findMany] = original;
  });
  prisma.providerProfile.findUnique = async () => ({ id: 8 });
  prisma.marketplaceProduct.findMany = async ({ where }) => {
    assert.equal(where.providerId, 8);
    return [makeProduct('AVAILABLE'), { ...makeProduct('REPORTED'), id: 42 }];
  };
  let reports = [{ entityId: 41 }, { entityId: 41 }, { entityId: 42 }];
  prisma.report.findMany = async ({ where, select }) => {
    assert.equal(where.entityType, 'MARKETPLACE_LISTING');
    assert.deepEqual(where.entityId.in, [41, 42]);
    assert.deepEqual(where.status.in, ['PENDING', 'UNDER_REVIEW']);
    assert.deepEqual(select, { entityId: true });
    return reports;
  };
  const listings = await marketplaceService.getMyListings(18);
  assert.deepEqual(listings.map(p => [p.status, p.hasPendingReport]), [['active', true], ['reported', false]]);
  reports = [];
  assert.equal((await marketplaceService.getMyListings(18))[0].hasPendingReport, false);
});

test('owner edits an active listing in place and cannot bypass suspension', async () => {
  const changes = { ...payload, expectedStatus: 'AVAILABLE' };
  product = makeProduct('AVAILABLE');
  await assert.rejects(marketplaceService.updateProductDetails(41, 99, changes), { statusCode: 403 });
  const updated = await marketplaceService.updateProductDetails(41, 18, changes);
  assert.equal(updated.id, '41');
  assert.equal(updated.status, 'active');
  assert.equal(updated.title, payload.title);
  assert.deepEqual(updated.images, payload.photos);
  for (const status of ['DEACTIVATED', 'SOLD', 'PENDING_REVIEW', 'REPORTED']) {
    product = makeProduct(status);
    await assert.rejects(marketplaceService.updateProductDetails(41, 18, changes), { statusCode: 409 });
  }
  assert.equal(updateCalls, 1);
});
