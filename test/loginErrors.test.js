import './support/offline-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import prisma from '../src/config/prisma.js';
import auth from '../src/services/auth.service.js';

function mockLookup(t, fn) {
  const original = prisma.user.findUnique;
  t.after(() => { prisma.user.findUnique = original; });
  prisma.user.findUnique = t.mock.fn(fn);
  return prisma.user.findUnique;
}

const credentials = { email: ' Test@Example.com ', password: 'wrong' };

test('mobile login uses a generic error for an unregistered or deleted email', async t => {
  const lookup = mockLookup(t, async () => null);
  await assert.rejects(auth.login(credentials), {
    statusCode: 401, message: 'Invalid email or password',
  });
  assert.equal(lookup.mock.calls[0].arguments[0].where.email, 'test@example.com');
});

test('an incorrect password retains the original error', async t => {
  mockLookup(t, async () => ({
    status: 'ACTIVE', passwordHash: await bcrypt.hash('correct', 4),
  }));
  await assert.rejects(auth.login(credentials), { statusCode: 401, message: 'Invalid email or password' });
});

test('admin login keeps its generic error for unknown emails', async t => {
  mockLookup(t, async () => null);
  await assert.rejects(auth.login({ ...credentials, requiredRole: 'ADMIN' }), {
    statusCode: 401, message: 'Invalid email or password',
  });
});

test('missing @ is rejected before account lookup', async t => {
  const lookup = mockLookup(t, async () => null);
  await assert.rejects(auth.login({ ...credentials, email: 'example.com' }), {
    statusCode: 400, message: 'Incomplete email address. Please enter a valid email address',
  });
  assert.equal(lookup.mock.callCount(), 0);
});
