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
