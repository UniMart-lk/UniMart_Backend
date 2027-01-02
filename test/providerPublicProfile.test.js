import './support/offline-database.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import providerController from '../src/controllers/provider.controller.js';
import marketplaceService from '../src/services/marketplace.service.js';
import prisma from '../src/config/prisma.js';

const originalRentals = prisma.rentalListing.findMany;
const originalBookings = prisma.rentalBooking.count;
const originalFindUnique = prisma.providerProfile.findUnique;
const originalGetProviderProducts = marketplaceService.getProviderProducts;

after(() => {
  prisma.rentalListing.findMany = originalRentals;
  prisma.rentalBooking.count = originalBookings;
  prisma.providerProfile.findUnique = originalFindUnique;
  marketplaceService.getProviderProducts = originalGetProviderProducts;
});

test('public provider profile includes ratings, reviews, and available products', async () => {
  prisma.rentalListing.findMany = async () => [];
  prisma.rentalBooking.count = async () => 0;
  const createdAt = new Date('2024-06-15T00:00:00.000Z');
  prisma.providerProfile.findUnique = async ({ where }) => {
    assert.deepEqual(where, { id: 8 });
    return {
      id: 8,
      providerType: 'EXTERNAL_PROVIDER',
      displayName: 'Campus Store',
      description: 'Student essentials',
      verificationStatus: 'VERIFIED',
      overallRating: '4.75',
      totalReviews: 1,
      createdAt,
      user: {
        userProfile: {
          fullName: 'A. Provider',
          profilePictureUrl: 'https://example.test/avatar.jpg',
          university: null,
        },
      },
      reviewsReceived: [
        {
          id: 91,
          rating: 5,
          comment: 'Great service.',
          transactionType: 'MARKETPLACE',
          createdAt,
          user: {
            userProfile: {
              fullName: 'Buyer Name',
              profilePictureUrl: null,
            },
          },
        },
      ],
    };
  };
  marketplaceService.getProviderProducts = async (providerId) => {
    assert.equal(providerId, 8);
    return [{ id: '101', numericId: 101, title: 'Notebook' }];
  };

  let statusCode;
  let responseBody;
  const response = {
    status(code) {
      statusCode = code;
      return this;
    },
    json(body) {
      responseBody = body;
      return this;
    },
  };

  await providerController.getProviderById({ params: { id: '8' } }, response);

  assert.equal(statusCode, 200);
  assert.equal(responseBody.data.provider.fullName, 'A. Provider');
  assert.equal(responseBody.data.provider.rating, 4.75);
  assert.equal(responseBody.data.provider.reviews[0].reviewerName, 'Buyer Name');
  assert.equal(responseBody.data.products[0].title, 'Notebook');
});
