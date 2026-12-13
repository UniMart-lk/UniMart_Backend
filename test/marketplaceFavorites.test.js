// Integration tests for authenticated marketplace favorites; Prisma delegates are backed by in-memory data.
import './support/offline-database.js';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';

const products = new Map([
  [41, {
    id: 41,
    title: 'Scientific Calculator',
    description: 'Scientific calculator in good condition.',
    condition: 'LIKE_NEW',
    price: 6500,
    location: 'Campus',
    status: 'AVAILABLE',
    buyerId: null,
    soldAt: null,
    details: [],
    locationDetails: null,
    allowNegotiation: true,
    viewsCount: 0,
    inquiriesCount: 0,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
    category: { id: 1, name: 'Electronics', slug: 'electronics' },
    images: [{ id: 1, imageUrl: 'https://example.test/calculator.jpg', isPrimary: true }],
    provider: {
      id: 8,
      userId: 18,
      displayName: 'Seller',
      providerType: 'STUDENT_PROVIDER',
      overallRating: 0,
      totalReviews: 0,
      verificationStatus: 'VERIFIED',
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      user: { contactNumber: null, userProfile: { fullName: 'Seller', profilePictureUrl: null } },
      reviewsReceived: [],
    },
  }],
]);

let favorites = [];
let server;
let baseUrl;
let originalUserFindUnique;
let originalProductFindUnique;
let originalProductUpdate;
let originalFavoriteFindMany;
let originalFavoriteFindUnique;
let originalFavoriteUpsert;
let originalFavoriteDeleteMany;
let originalDisconnect;

const tokenFor = (userId) =>
  jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret');

async function request(method, path, userId = 11) {
  const response = await fetch(`${baseUrl}/api/marketplace${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${tokenFor(userId)}`,
      'Content-Type': 'application/json',
    },
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  originalUserFindUnique = prisma.user.findUnique;
  originalProductFindUnique = prisma.marketplaceProduct.findUnique;
  originalProductUpdate = prisma.marketplaceProduct.update;
  originalFavoriteFindMany = prisma.marketplaceFavorite.findMany;
  originalFavoriteFindUnique = prisma.marketplaceFavorite.findUnique;
  originalFavoriteUpsert = prisma.marketplaceFavorite.upsert;
  originalFavoriteDeleteMany = prisma.marketplaceFavorite.deleteMany;
  originalDisconnect = prisma.$disconnect;

  prisma.user.findUnique = async ({ where }) => ({
    id: where.id,
    email: `user${where.id}@example.test`,
    role: 'USER',
    status: 'ACTIVE',
    passwordHash: 'not-used',
    userProfile: null,
    providerProfile: null,
  });
  prisma.marketplaceProduct.findUnique = async ({ where }) => products.get(where.id) || null;
  prisma.marketplaceProduct.update = async ({ where, data }) => {
    const product = products.get(where.id);
    if (!product) throw new Error('Product not found');
    product.viewsCount += data.viewsCount.increment;
    return { viewsCount: product.viewsCount };
  };
  prisma.marketplaceFavorite.findMany = async ({ where }) =>
    favorites
      .filter((favorite) => favorite.userId === where.userId)
      .map((favorite) => ({ ...favorite, product: products.get(favorite.productId) }));
  prisma.marketplaceFavorite.findUnique = async ({ where }) =>
    favorites.find(
      (favorite) =>
        favorite.userId === where.userId_productId.userId &&
        favorite.productId === where.userId_productId.productId
    ) || null;
  prisma.marketplaceFavorite.upsert = async ({ where, create }) => {
    let favorite = favorites.find(
      (item) =>
        item.userId === where.userId_productId.userId &&
        item.productId === where.userId_productId.productId
    );
    if (!favorite) {
      favorite = { ...create, createdAt: new Date() };
      favorites.push(favorite);
    }
    return favorite;
  };
  prisma.marketplaceFavorite.deleteMany = async ({ where }) => {
    const beforeCount = favorites.length;
    favorites = favorites.filter(
      (favorite) => favorite.userId !== where.userId || favorite.productId !== where.productId
    );
    return { count: beforeCount - favorites.length };
  };

  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  prisma.user.findUnique = originalUserFindUnique;
  prisma.marketplaceProduct.findUnique = originalProductFindUnique;
  prisma.marketplaceProduct.update = originalProductUpdate;
  prisma.marketplaceFavorite.findMany = originalFavoriteFindMany;
  prisma.marketplaceFavorite.findUnique = originalFavoriteFindUnique;
  prisma.marketplaceFavorite.upsert = originalFavoriteUpsert;
  prisma.marketplaceFavorite.deleteMany = originalFavoriteDeleteMany;
  prisma.$disconnect = originalDisconnect;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});

beforeEach(() => {
  favorites = [];
  products.get(41).viewsCount = 0;
});

test('favorites are authenticated, persisted per user, and removable', async () => {
  const unauthenticated = await fetch(`${baseUrl}/api/marketplace/favorites`);
  assert.equal(unauthenticated.status, 401);

  const missing = await request('POST', '/favorites/99');
  assert.equal(missing.status, 404);

  const added = await request('POST', '/favorites/41');
  assert.equal(added.body.data.isFavorite, true);

  const duplicateAdd = await request('POST', '/favorites/41');
  assert.equal(duplicateAdd.body.data.isFavorite, true);

  const userStatus = await request('GET', '/favorites/41', 11);
  const otherUserStatus = await request('GET', '/favorites/41', 12);
  assert.equal(userStatus.body.data.isFavorite, true);
  assert.equal(otherUserStatus.body.data.isFavorite, false);

  const userFavorites = await request('GET', '/favorites', 11);
  const otherUserFavorites = await request('GET', '/favorites', 12);
  assert.equal(userFavorites.body.data.length, 1);
  assert.equal(userFavorites.body.data[0].title, 'Scientific Calculator');
  assert.equal(otherUserFavorites.body.data.length, 0);

  const removed = await request('DELETE', '/favorites/41', 11);
  assert.equal(removed.body.data.isFavorite, false);
  const finalStatus = await request('GET', '/favorites/41', 11);
  assert.equal(finalStatus.body.data.isFavorite, false);
});

test('only explicit marketplace card clicks increment views and owners are excluded', async () => {
  const details = await request('GET', '/41');
  assert.equal(details.status, 200);
  assert.equal(products.get(41).viewsCount, 0);

  const ownerView = await request('POST', '/41/view', 18);
  assert.equal(ownerView.body.data.counted, false);
  assert.equal(products.get(41).viewsCount, 0);

  const buyerView = await request('POST', '/41/view', 11);
  assert.equal(buyerView.body.data.counted, true);
  assert.equal(buyerView.body.data.viewsCount, 1);
  assert.equal(products.get(41).viewsCount, 1);

  const guestViewResponse = await fetch(`${baseUrl}/api/marketplace/41/view`, {
    method: 'POST',
  });
  const guestView = await guestViewResponse.json();
  assert.equal(guestView.data.counted, true);
  assert.equal(guestView.data.viewsCount, 2);
});
