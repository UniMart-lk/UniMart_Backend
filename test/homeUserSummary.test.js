import './support/offline-database.js';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import homeService from '../src/services/home.service.js';

const originalMethods = {
  userFindUnique: prisma.user.findUnique,
  notificationCount: prisma.notification.count,
  messageCount: prisma.message.count,
};

after(() => {
  prisma.user.findUnique = originalMethods.userFindUnique;
  prisma.notification.count = originalMethods.notificationCount;
  prisma.message.count = originalMethods.messageCount;
});

test('home summary uses provider display name and saved profile photo', async () => {
  prisma.user.findUnique = async () => ({
    id: 8,
    email: '22cse0371@example.test',
    role: 'PROVIDER',
    userProfile: {
      fullName: '22cse0371',
      userType: 'STUDENT',
      profilePictureUrl: 'https://example.test/profile.jpg',
    },
    providerProfile: {
      displayName: 'Warapitiya Store',
    },
  });
  prisma.notification.count = async () => 0;
  prisma.message.count = async () => 0;

  const summary = await homeService.getUserSummary(8);

  assert.equal(summary.fullName, 'Warapitiya Store');
  assert.equal(summary.avatarUrl, 'https://example.test/profile.jpg');
  assert.equal(summary.isProvider, true);
});

test('Home reuses the authenticated account and avoids invented names and user types', async () => {
  prisma.user.findUnique = async () => assert.fail('unexpected second profile query');
  prisma.notification.count = async () => 3;
  prisma.message.count = async () => 1;
  const user = { id: 14, role: 'USER', email: 'buyer14@example.test', userProfile: null };
  const summary = await homeService.getUserSummary(14, user);
  assert.equal(summary.fullName, 'buyer14');
  assert.equal(summary.userType, null);
  assert.equal(summary.isProvider, false);
  assert.equal(summary.unreadNotifications, 3);
  assert.equal(summary.unreadMessages, 1);
});

test('Home can skip unused totals while preserving the default feed', async t => {
  for (const name of ['getFeaturedMarketplace', 'getFeaturedRentals', 'getCategories']) {
    t.mock.method(homeService, name, async () => []);
  }
  const stats = t.mock.method(homeService, 'getPlatformStats', async () => ({ totalProducts: 2 }));
  const feed = await homeService.getHomeFeed(null, { includeStats: false });
  assert.equal(feed.userSummary, null);
  assert.equal(stats.mock.callCount(), 0);
  assert.equal((await homeService.getHomeFeed(null)).stats.totalProducts, 2);
});
