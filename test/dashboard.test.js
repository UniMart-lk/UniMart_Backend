import './support/offline-database.js';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import prisma from '../src/config/prisma.js';

import {
  dashboardRange,
  loadDashboard,
  dashboardDetails,
} from '../src/controllers/dashboard.controller.js';

const now = new Date('2026-12-16T07:00:00Z');

// Test dashboard date range validation
test('Sri Lanka calendar days use inclusive local dates and an exclusive end', () => {
  const range = dashboardRange(
    { start: '2026-12-16' },
    now
  );

  assert.equal(range.days, 1);

  assert.equal(
    range.window.gte.toISOString(),
    '2026-12-15T18:30:00.000Z'
  );

  assert.equal(
    range.window.lt.toISOString(),
    '2026-12-16T18:30:00.000Z'
  );

  assert.equal(dashboardRange({}, now).days, 30);

  for (const query of [
    { start: ['2026-12-16'] },
    { end: {} },
    { start: '2026-02-30' },
    { start: '2025-01-01' },
    {
      start: '2026-12-16',
      end: '2026-12-15',
    },
    { end: '2026-12-17' },
  ]) {
    assert.throws(
      () => dashboardRange(query, now),
      { statusCode: 400 }
    );
  }
});

// Test dashboard statistics and report queues
test('dashboard keeps active status counts separate from period activity and open queues', async (t) => {
  function stub(model, method, data) {
    const original = model[method];

    model[method] = async (options) =>
      typeof data === 'function'
        ? data(options)
        : data;

    t.after(() => {
      model[method] = original;
    });
  }

  const createdAt = new Date('2026-12-15T18:30:00Z');
  const old = new Date('2026-11-01T12:00:00Z');

  const provider = {
    id: 7,
    userId: 4,
    displayName: 'Shop',
    verificationStatus: 'VERIFIED',
    createdAt: old,
    verifiedAt: createdAt,
  };

  const group = (status, n) => ({
    status,
    _count: { _all: n },
  });

  stub(prisma.user, 'count', 7);

  stub(prisma.user, 'findMany', [
    { id: 9, createdAt },
  ]);

  stub(prisma.providerProfile, 'count', 1);

  stub(prisma.providerProfile, 'findMany', (q) =>
    q.where?.verificationStatus
      ? [{ createdAt: old }]
      : [provider]
  );

  stub(prisma.marketplaceProduct, 'count', 1);

  stub(prisma.marketplaceProduct, 'groupBy', (q) => {
    if (q.by[0] === 'status') {
      return [
        group('AVAILABLE', 2),
        group('SOLD', 3),
        group('PENDING_REVIEW', 1),
      ];
    }

    if (q.by[0] === 'providerId') {
      return [];
    }

    assert.equal(q.where.status, 'AVAILABLE');

    return [
      {
        categoryId: 8,
        _count: { _all: 2 },
      },
    ];
  });

  stub(prisma.marketplaceProduct, 'findMany', [
    {
      id: 1,
      title: 'Book',
      providerId: 7,
      categoryId: 8,
      price: '150.50',
      soldAt: createdAt,
      createdAt: old,
      status: 'SOLD',
    },
    {
      id: 2,
      title: 'Bag',
      providerId: 7,
      categoryId: 8,
      price: 100,
      createdAt,
      status: 'AVAILABLE',
    },
  ]);

  stub(prisma.rentalListing, 'groupBy', (q) =>
    q.by[0] === 'status'
      ? [group('ACTIVE', 4)]
      : []
  );

  stub(prisma.rentalListing, 'findMany', []);

  stub(prisma.rentalBooking, 'groupBy', [
    group('COMPLETED', 1),
    group('CANCELLED', 1),
  ]);

  stub(
    prisma.rentalBooking,
    'findMany',
    ['COMPLETED', 'CANCELLED'].map((status) => ({
      status,
      totalPrice: 500,
      createdAt,

      rentalListing: {
        title: 'Bike',
        providerId: 7,
        categoryId: 9,
      },
    }))
  );

  stub(prisma.review, 'aggregate', {
    _avg: { rating: null },
    _count: { _all: 0 },
  });

  stub(prisma.review, 'findMany', (q) => {
    assert.equal(q.where.status, 'PUBLISHED');

    return [
      {
        rating: 4,
        providerId: 7,
        createdAt,
      },
    ];
  });

  // Mock rental listing and chat reports
  stub(prisma.report, 'findMany', (q) =>
    q.where.status
      ? [
          {
            reportedUserId: 4,
            entityType: 'MARKETPLACE_LISTING',
            createdAt: old,
          },
          {
            reportedUserId: 4,
            entityType: 'RENTAL_LISTING',
            createdAt,
          },
          {
            reportedUserId: 4,
            entityId: 4,
            entityType: 'USER',
            description:
              'Harassment or abuse [rental chat 1, booking 2]',
            createdAt,
          },
        ]
      : []
  );

  stub(prisma.category, 'findMany', [
    {
      id: 8,
      name: 'Books',
    },
    {
      id: 9,
      name: 'Vehicles',
    },
  ]);

  const data = await loadDashboard(
    { start: '2026-12-16' },
    now
  );

  // Validate dashboard statistics
  assert.equal(data.current.marketplace.AVAILABLE, 2);
  assert.equal(data.current.rental.ACTIVE, 4);

  assert.equal(data.queues[1][2], 1);
  assert.equal(data.queues[2][2], 0);

  assert.equal(data.series[0].products, 1);
  assert.equal(data.series[0].sold, 1);
  assert.equal(data.series[0].verified, 1);
  assert.equal(data.series[0].providers, 0);
  assert.equal(data.series[0].completed, 1);

  assert.equal(data.salesValue, 150.5);
  assert.equal(data.bookingValue, 500);

  assert.equal(data.top[0].transactions, 2);
  assert.equal(data.attention[0].reports, 3);

  // Validate rental chat report queue
  assert.deepEqual(data.queues[4], [
    'Rental chat reports',
    1,
    0,
    '/reports?type=chat',
  ]);

  assert.equal(
    data.queues[2][3],
    '/reports?type=rental'
  );

  assert.deepEqual(
    data.histogram,
    [0, 0, 0, 1, 0]
  );
});

// Test safe dashboard pagination
test('dashboard rejects malformed pages and avoids oversized database offsets', async (t) => {
  const originalCount = prisma.report.count;
  const originalFindMany = prisma.report.findMany;

  t.after(() => {
    prisma.report.count = originalCount;
    prisma.report.findMany = originalFindMany;
  });

  let counts = 0;

  prisma.report.count = async () => {
    counts++;
    return 2;
  };

  prisma.report.findMany = async () =>
    assert.fail(
      'Out-of-range pages must not query with large offsets'
    );

  const response = () => ({
    code: 200,

    status(code) {
      this.code = code;
      return this;
    },

    json(data) {
      this.body = data;
      return this;
    },
  });

  for (const page of [
    '1a',
    '0',
    ['1'],
    '9007199254740992',
  ]) {
    const res = response();

    await dashboardDetails(
      {
        params: { kind: 'reports' },
        query: { page },
      },
      res
    );

    assert.equal(res.code, 400);
  }

  assert.equal(counts, 0);

  const res = response();

  await dashboardDetails(
    {
      params: { kind: 'reports' },
      query: { page: '9007199254740991' },
    },
    res
  );

  assert.equal(res.code, 200);

  assert.deepEqual(res.body.data, {
    rows: [],
    total: 2,
    limit: 8,
  });

  assert.equal(counts, 1);
});