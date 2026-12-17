import './support/offline-database.js';

import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';

import {
  decideRentalReport,
  getAdminRentalReport,
  listAdminRentalReports,
  parseRentalChatReport,
  parseDatabaseId,
  reviewAdminRentalQueueReport,
} from '../src/controllers/adminRentalReports.controller.js';

import {
  reviewAdminRentalReport,
  bulkDeleteAdminRentalListings,
  bulkUpdateAdminRentalListingStatus,
  listAdminRentalListings,
} from '../src/controllers/adminRentalListings.controller.js';

const when = new Date('2026-12-15T11:00:00Z');

const chat = {
  id: 20,
  entityType: 'USER',
  entityId: 9,
  reporterId: 4,
  reportedUserId: 9,
  description: 'Harassment or abuse [rental chat 11, booking 12]: Test report',
  status: 'PENDING',
  createdAt: when,
};

const listing = {
  id: 21,
  entityType: 'RENTAL_LISTING',
  entityId: 8,
  status: 'PENDING',
  description: 'Misleading photo',
};

// Replace and restore Prisma methods
function replace(t, model, name, implementation) {
  const original = model[name];
  const mock = t.mock.fn(implementation);

  model[name] = mock;

  t.after(() => {
    model[name] = original;
  });

  return mock;
}

// Mock Express response
function response() {
  return {
    code: 200,
    headers: {},

    set(key, value) {
      this.headers[key] = value;
      return this;
    },

    status(code) {
      this.code = code;
      return this;
    },

    json(data) {
      this.body = data;
      return this;
    },
  };
}

// Test chat report references
test('extracts the structured reference written by the mobile rental chat service', () => {
  assert.deepEqual(parseRentalChatReport(chat), {
    conversationId: 11,
    bookingId: 12,
  });

  assert.equal(
    parseRentalChatReport({ ...chat, entityId: 6 }),
    null
  );

  assert.equal(
    parseRentalChatReport({
      ...chat,
      description: 'unrelated report',
    }),
    null
  );

  assert.equal(
    parseRentalChatReport({
      ...chat,
      description: 'Fake report [rental chat 0, booking 12]',
    }),
    null
  );

  assert.equal(parseRentalChatReport(listing), null);
});

// Test report queue pagination
test('queue returns only requested type and status, supports pagination and total count', async (t) => {
  replace(t, prisma.report, 'count', async ({ where }) => {
    assert.equal(where.entityType, 'RENTAL_LISTING');

    assert.deepEqual(where.status, {
      in: ['PENDING', 'UNDER_REVIEW'],
    });

    return 11;
  });

  replace(t, prisma.report, 'findMany', async ({ skip, take }) => {
    assert.equal(skip, 10);
    assert.equal(take, 10);

    return [listing];
  });

  replace(t, prisma.rentalListing, 'findMany', async ({ where }) => {
    assert.deepEqual(where.id.in, [8]);

    return [{ id: 8, title: 'Bike' }];
  });

  const res = response();

  await listAdminRentalReports(
    {
      query: {
        type: 'listing',
        queue: 'open',
        page: '100',
      },
    },
    res
  );

  assert.equal(res.body.page, 2);
  assert.equal(res.body.total, 11);
  assert.equal(res.body.reports[0].listing.title, 'Bike');
  assert.equal(res.headers['Cache-Control'], 'no-store');

  const count = response();

  await listAdminRentalReports(
    { query: { countOnly: 'true' } },
    count
  );

  assert.deepEqual(count.body, { total: 11 });
});

// Test chat report filtering
test('chat queue includes USER reports created by rental chat, not marketplace reports', async (t) => {
  replace(t, prisma.report, 'count', async ({ where }) => {
    assert.equal(where.entityType, 'USER');
    assert.equal(where.description.contains, '[rental chat ');
    assert.equal(where.status, 'RESOLVED');

    return 1;
  });

  replace(t, prisma.report, 'findMany', async () => [chat]);

  const res = response();

  await listAdminRentalReports(
    {
      query: {
        type: 'chat',
        queue: 'approved',
      },
    },
    res
  );

  assert.equal(res.body.reports[0].type, 'chat');

  assert.deepEqual(res.body.reports[0].chatReference, {
    conversationId: 11,
    bookingId: 12,
  });

  const invalid = response();

  await listAdminRentalReports(
    { query: { queue: 'unrecognized' } },
    invalid
  );

  assert.equal(invalid.code, 400);
});

// Test private chat evidence protection
test('private evidence is limited to the reported booking and report time', async (t) => {
  replace(t, prisma.report, 'findFirst', async () => chat);

  replace(t, prisma.conversation, 'findFirst', async ({ where }) => {
    assert.deepEqual(where, {
      id: 11,
      itemType: 'RENTAL',
      itemId: 12,
      participantOneId: 4,
      participantTwoId: 9,
    });

    return { id: 11 };
  });

  replace(t, prisma.rentalBooking, 'findUnique', async () => ({
    id: 12,
    userId: 4,
    bookingNumber: 'BK-12',
    rentalListing: {
      provider: { userId: 9 },
    },
  }));

  const newest = {
    id: 2,
    messageContent: 'last',
    senderId: 9,
  };

  const oldest = {
    id: 1,
    messageContent: 'first',
    senderId: 4,
  };

  const messages = replace(
    t,
    prisma.message,
    'findMany',
    async ({ where, take }) => {
      assert.deepEqual(where, {
        conversationId: 11,
        createdAt: { lte: when },
        OR: [
          { senderId: 4, receiverId: 9 },
          { senderId: 9, receiverId: 4 },
        ],
      });

      assert.equal(take, 101);

      return [newest, oldest];
    }
  );

  const res = response();

  await getAdminRentalReport(
    { params: { reportId: '20' } },
    res
  );

  assert.equal(
    res.body.evidence.booking.bookingNumber,
    'BK-12'
  );

  assert.deepEqual(
    res.body.evidence.messages,
    [oldest, newest]
  );

  assert.equal(res.headers['Cache-Control'], 'no-store');

  // Reject unrelated booking evidence
  prisma.rentalBooking.findUnique = async () => ({
    id: 12,
    userId: 123,
    rentalListing: {
      provider: { userId: 9 },
    },
  });

  const unavailable = response();

  await getAdminRentalReport(
    { params: { reportId: '20' } },
    unavailable
  );

  assert.equal(unavailable.body.evidence, null);
  assert.equal(messages.mock.callCount(), 1);
});

// Test approving rental listing reports
test('approving a listing report deactivates only its listing and repeat decisions fail', async (t) => {
  let row = { ...listing };
  const changed = [];

  const tx = {
    report: {
      findFirst: async ({ where }) => {
        if (
          where.id !== row.id ||
          (
            where.entityId !== undefined &&
            where.entityId !== row.entityId
          )
        ) {
          return null;
        }

        return row;
      },

      updateMany: async ({ where, data }) => {
        if (!where.status.in.includes(row.status)) {
          return { count: 0 };
        }

        row = { ...row, ...data };

        return { count: 1 };
      },

      findUnique: async () => row,
    },

    rentalListing: {
      updateMany: async (args) => {
        changed.push(args);
      },
    },
  };

  t.mock.method(
    prisma,
    '$transaction',
    async (run) => run(tx)
  );

  const common = {
    id: 21,
    adminId: 1,
    decision: 'approve',
    note: '  Confirmed  ',
  };

  await assert.rejects(
    decideRentalReport({ ...common, listingId: 99 }),
    (error) => error.statusCode === 404
  );

  const result = await decideRentalReport({
    ...common,
    listingId: 8,
  });

  assert.equal(result.status, 'RESOLVED');
  assert.equal(result.adminNotes, 'Confirmed');
  assert.equal(result.resolvedByAdminId, 1);

  assert.deepEqual(changed, [
    {
      where: { id: 8 },
      data: { status: 'DEACTIVATED' },
    },
  ]);

  await assert.rejects(
    decideRentalReport({
      ...common,
      decision: 'dismiss',
    }),
    (error) => error.statusCode === 409
  );

  assert.equal(changed.length, 1);

  const bad = response();

  await reviewAdminRentalReport(
    {
      params: {
        id: '8',
        reportId: '21',
      },
      user: { id: 1 },
      body: { decision: 'invalid' },
    },
    bad
  );

  assert.equal(bad.code, 400);
});

// Test dismissing chat reports
test('a chat dismissal records the admin and leaves the account and listing unchanged', async (t) => {
  let row = { ...chat };

  t.mock.method(prisma, '$transaction', async (run) =>
    run({
      report: {
        findFirst: async () => row,

        updateMany: async ({ data }) => {
          row = { ...row, ...data };
          return { count: 1 };
        },

        findUnique: async () => row,
      },

      rentalListing: {
        updateMany: async () =>
          assert.fail('chat report must not change a listing'),
      },
    })
  );

  const res = response();

  await reviewAdminRentalQueueReport(
    {
      params: { reportId: '20' },
      user: { id: 1 },
      body: {
        decision: 'dismiss',
        note: 'Insufficient evidence',
      },
    },
    res
  );

  assert.equal(res.code, 200);

  assert.equal(
    res.body.data.report.status,
    'DISMISSED'
  );

  assert.equal(
    res.body.data.report.adminNotes,
    'Insufficient evidence'
  );

  assert.equal(
    res.body.data.report.resolvedByAdminId,
    1
  );

  await assert.rejects(
    decideRentalReport({
      id: 20,
      adminId: 1,
      decision: 'approve',
      note: 'x'.repeat(1001),
    }),
    (error) => error.statusCode === 400
  );
});

// Test authentication and admin authorization
test('admin routes require a valid ADMIN session for queue, evidence and decisions', async (t) => {
  const { default: express } = await import('express');
  const { default: jwt } = await import('jsonwebtoken');

  const { default: adminRoutes } = await import(
    '../src/routes/admin.routes.js'
  );

  const app = express();

  app.use(express.json());
  app.use('/api/admin', adminRoutes);

  const user = {
    id: 7,
    role: 'USER',
    status: 'ACTIVE',
    passwordHash: '',
  };

  replace(t, prisma.user, 'findUnique', async () => user);

  const count = replace(
    t,
    prisma.report,
    'count',
    async () => 2
  );

  const server = app.listen(0, '127.0.0.1');

  t.after(
    () => new Promise((resolve) => server.close(resolve))
  );

  await new Promise((resolve) =>
    server.once('listening', resolve)
  );

  const base =
    `http://127.0.0.1:${server.address().port}` +
    '/api/admin/rental-reports';

  const oldSecret = process.env.JWT_SECRET;

  t.after(() => {
    if (oldSecret === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = oldSecret;
    }
  });

  // Reject missing or default JWT secrets
  delete process.env.JWT_SECRET;

  assert.equal((await fetch(base)).status, 503);

  process.env.JWT_SECRET = 'unimart_default_jwt_secret';

  assert.equal((await fetch(base)).status, 503);

  process.env.JWT_SECRET = randomBytes(32).toString('hex');

  const token = jwt.sign(
    { id: 7 },
    process.env.JWT_SECRET,
    { expiresIn: '1h' }
  );

  for (const [path, method] of [
    ['', 'GET'],
    ['/20', 'GET'],
    ['/20', 'PATCH'],
  ]) {
    assert.equal(
      (await fetch(base + path, { method })).status,
      401
    );

    assert.equal(
      (
        await fetch(base + path, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
          },
        })
      ).status,
      403
    );
  }

  assert.equal(count.mock.callCount(), 0);

  user.role = 'ADMIN';

  const permitted = await fetch(
    base + '?countOnly=true',
    {
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  assert.equal(permitted.status, 200);

  assert.deepEqual(
    await permitted.json(),
    { total: 2 }
  );

  assert.equal(
    permitted.headers.get('Cache-Control'),
    'no-store'
  );
});

// Test invalid input
test('invalid IDs, arrays, boolean inputs and malformed pagination are rejected before queries', async (t) => {
  for (const bad of [
    0,
    -1,
    '0x14',
    '1e2',
    ' 20 ',
    '2147483648',
    ['20'],
    true,
    1.5,
  ]) {
    assert.equal(parseDatabaseId(bad), null);

    const res = response();

    await getAdminRentalReport(
      { params: { reportId: bad } },
      res
    );

    assert.equal(res.code, 400);
  }

  assert.equal(parseDatabaseId('20'), 20);

  const count = replace(
    t,
    prisma.report,
    'count',
    async () =>
      assert.fail('Invalid filters must not query reports')
  );

  for (const query of [
    { page: '1abc' },
    { page: '0' },
    { page: ['1', '2'] },
    { queue: ['open'] },
    { countOnly: 'yes' },
  ]) {
    const res = response();

    await listAdminRentalReports({ query }, res);

    assert.equal(res.code, 400);
  }

  assert.equal(count.mock.callCount(), 0);

  await assert.rejects(
    decideRentalReport({
      id: 20,
      decision: 'approve',
    }),
    { statusCode: 401 }
  );
});

// Test bulk operation validation
test('invalid bulk selection and oversized notes cannot cause partial writes', async (t) => {
  const transaction = t.mock.method(
    prisma,
    '$transaction',
    async () =>
      assert.fail('Invalid input must not write')
  );

  for (const handler of [
    bulkDeleteAdminRentalListings,
    bulkUpdateAdminRentalListingStatus,
  ]) {
    for (const body of [
      {
        ids: [1, true],
        status: 'ACTIVE',
      },
      {
        ids: [1, '0x20'],
        status: 'ACTIVE',
      },
      {
        ids: [1],
        status: 'ACTIVE',
        note: 'x'.repeat(1001),
      },
    ]) {
      const res = response();

      await handler({ body }, res);

      assert.equal(res.code, 400);
    }
  }

  assert.equal(transaction.mock.callCount(), 0);
});

// Test booking history protection
test('bulk deletion preserves booking history and reports a foreign-key conflict', async (t) => {
  t.mock.method(prisma, '$transaction', async (run) =>
    run({
      rentalListing: {
        findMany: async () => [
          {
            id: 8,
            title: 'Bike',
            provider: { userId: 9 },
          },
        ],

        deleteMany: async () => {
          throw Object.assign(
            new Error('Foreign key conflict'),
            { code: 'P2003' }
          );
        },
      },

      rentalBooking: {
        deleteMany: async () =>
          assert.fail('Booking history must not be deleted'),
      },

      notification: {
        createMany: async () =>
          assert.fail('No notification for rolled back deletion'),
      },
    })
  );

  const res = response();

  await bulkDeleteAdminRentalListings(
    { body: { ids: [8] } },
    res
  );

  assert.equal(res.code, 409);
  assert.match(res.body.message, /booking history/);
});

// Test fully available rental assets
test('fully available filter returns only listings with all assets available', async (t) => {
  replace(t, prisma.report, 'findMany', async () => []);
  replace(t, prisma.category, 'findMany', async () => []);

  replace(
    t,
    prisma.rentalListing,
    'findMany',
    async ({ include }) => {
      assert.deepEqual(
        include.provider.select.user.select.userProfile,
        { select: { fullName: true } }
      );

      return [
        {
          id: 1,
          status: 'ACTIVE',
          assets: [{ status: 'AVAILABLE' }],
        },
        {
          id: 2,
          status: 'ACTIVE',
          assets: [
            { status: 'AVAILABLE' },
            { status: 'RENTED' },
          ],
        },
        {
          id: 3,
          status: 'ACTIVE',
          assets: [],
        },
      ];
    }
  );

  const res = response();

  await listAdminRentalListings(
    { query: { availability: 'FULL' } },
    res
  );

  assert.equal(res.code, 200);

  assert.deepEqual(
    res.body.data.listings.map((row) => row.id),
    [1]
  );
});