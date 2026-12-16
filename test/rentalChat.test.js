// Integration tests for rental chat:
//   POST /api/rentals/requests/:bookingId/conversation
//   GET  /api/rentals/conversations/:id/messages[?after=]
//   POST /api/rentals/conversations/:id/messages
//   POST /api/rentals/conversations/:id/report
//   PUT  /api/rentals/conversations/:id/block | /mute
// Runs the real Express app; the Prisma calls these routes make are replaced by in-memory stand-ins,
// so no database is touched.
// Run: node --test test/rentalChat.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';
import { resetSafetyCheck } from '../src/services/rentalChat.service.js';

const RENTER = 11;
const PROVIDER = 22;
const STRANGER = 33;

const user = (id, fullName, providerProfile = null) => ({
  id,
  email: `user${id}@example.test`,
  role: 'USER',
  status: 'ACTIVE',
  passwordHash: 'not-used',
  userProfile: { fullName, profilePictureUrl: null, userType: 'STUDENT' },
  providerProfile,
});
const users = new Map([
  [RENTER, user(RENTER, 'Kasun Perera')],
  [PROVIDER, user(PROVIDER, 'Sahan Perera', { id: 7, providerType: 'STUDENT_PROVIDER', verificationStatus: 'VERIFIED' })],
  [STRANGER, user(STRANGER, 'Someone Else')],
]);

const bookings = new Map([
  [
    5,
    {
      id: 5,
      bookingNumber: 'UB-2026-000005',
      userId: RENTER,
      status: 'ACCEPTED',
      startDate: new Date('2027-01-05T03:30:00Z'),
      endDate: new Date('2027-01-08T03:30:00Z'),
      totalPrice: '7500.00',
      rentalListing: {
        id: 70,
        title: 'Honda CB150R',
        images: [{ imageUrl: 'https://example.test/honda.jpg' }],
        provider: { userId: PROVIDER, displayName: "Sahan's Rides" },
      },
    },
  ],
  // A second booking for the same listing by the same renter: gets its own conversation
  [
    6,
    {
      id: 6,
      bookingNumber: 'UB-2026-000006',
      userId: RENTER,
      status: 'PENDING',
      startDate: new Date('2027-02-01T03:30:00Z'),
      endDate: new Date('2027-02-02T03:30:00Z'),
      totalPrice: '2500.00',
      rentalListing: { id: 70, title: 'Honda CB150R', images: [], provider: { userId: PROVIDER, displayName: "Sahan's Rides" } },
    },
  ],
]);

let conversations;
let messages;
let nextConversationId;
let nextMessageId;
let failWith;
let reports;
let blocks;
let mutes;
let notifications;
let safetyFailure;
let server;
let baseUrl;
let originals;

const tokenFor = (userId) => jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret');

async function call(method, path, userId, body) {
  const response = await fetch(`${baseUrl}/api/rentals${path}`, {
    method,
    headers: {
      ...(userId ? { Authorization: `Bearer ${tokenFor(userId)}` } : {}),
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

function matchesWhere(conversation, where) {
  if (where.id !== undefined && conversation.id !== where.id) return false;
  if (where.itemType !== undefined && conversation.itemType !== where.itemType) return false;
  if (where.OR) {
    return where.OR.some((clause) =>
      Object.entries(clause).every(([key, value]) => conversation[key] === value)
    );
  }
  return true;
}

before(async () => {
  originals = {
    userFindUnique: prisma.user.findUnique,
    bookingFindUnique: prisma.rentalBooking.findUnique,
    conversationUpsert: prisma.conversation.upsert,
    conversationFindFirst: prisma.conversation.findFirst,
    conversationUpdate: prisma.conversation.update,
    messageFindMany: prisma.message.findMany,
    messageUpdateMany: prisma.message.updateMany,
    messageCreate: prisma.message.create,
    transaction: prisma.$transaction,
    reportFindFirst: prisma.report.findFirst,
    reportCreate: prisma.report.create,
    userBlock: prisma.userBlock,
    rentalChatMute: prisma.rentalChatMute,
    notificationCreate: prisma.notification.create,
  };
  const failSafety = () => {
    if (safetyFailure) throw safetyFailure;
  };
  prisma.userBlock = {
    findMany: async ({ where }) => {
      failSafety();
      return blocks.filter((b) => where.OR.some((c) => b.blockerId === c.blockerId && b.blockedId === c.blockedId));
    },
    upsert: async ({ create }) => {
      failSafety();
      if (!blocks.some((b) => b.blockerId === create.blockerId && b.blockedId === create.blockedId)) blocks.push({ ...create });
      return create;
    },
    deleteMany: async ({ where }) => {
      failSafety();
      const before = blocks.length;
      blocks = blocks.filter((b) => !(b.blockerId === where.blockerId && b.blockedId === where.blockedId));
      return { count: before - blocks.length };
    },
  };
  prisma.rentalChatMute = {
    findUnique: async ({ where }) => {
      failSafety();
      const key = where.userId_conversationId;
      return mutes.find((m) => m.userId === key.userId && m.conversationId === key.conversationId) || null;
    },
    upsert: async ({ create }) => {
      failSafety();
      if (!mutes.some((m) => m.userId === create.userId && m.conversationId === create.conversationId)) mutes.push({ ...create });
      return create;
    },
    deleteMany: async ({ where }) => {
      failSafety();
      const before = mutes.length;
      mutes = mutes.filter((m) => !(m.userId === where.userId && m.conversationId === where.conversationId));
      return { count: before - mutes.length };
    },
  };
  prisma.notification.create = async ({ data }) => {
    notifications.push({ ...data });
    return data;
  };
  prisma.report.findFirst = async ({ where }) =>
    reports.find(
      (r) =>
        r.reporterId === where.reporterId &&
        r.reportedUserId === where.reportedUserId &&
        where.status.in.includes(r.status) &&
        r.description.includes(where.description.contains)
    ) || null;
  prisma.report.create = async ({ data }) => {
    const report = { id: reports.length + 1, status: 'PENDING', createdAt: new Date(), ...data };
    reports.push(report);
    return report;
  };

  prisma.user.findUnique = async ({ where }) => users.get(where.id) || null;
  prisma.rentalBooking.findUnique = async ({ where }) => {
    if (failWith) throw failWith;
    return bookings.get(where.id) || null;
  };
  prisma.conversation.upsert = async ({ where, create }) => {
    const key = where.participantOneId_participantTwoId_itemType_itemId;
    let conversation = conversations.find(
      (c) =>
        c.participantOneId === key.participantOneId &&
        c.participantTwoId === key.participantTwoId &&
        c.itemType === key.itemType &&
        c.itemId === key.itemId
    );
    if (!conversation) {
      conversation = { id: nextConversationId++, ...create, lastMessageAt: new Date() };
      conversations.push(conversation);
    }
    return { id: conversation.id };
  };
  prisma.conversation.findFirst = async ({ where }) => conversations.find((c) => matchesWhere(c, where)) || null;
  prisma.conversation.update = async ({ where, data }) => {
    const conversation = conversations.find((c) => c.id === where.id);
    Object.assign(conversation, data);
    return conversation;
  };
  prisma.message.findMany = async ({ where, orderBy, take }) => {
    let rows = messages.filter((m) => m.conversationId === where.conversationId);
    if (where.id?.gt) rows = rows.filter((m) => m.id > where.id.gt);
    rows.sort((a, b) => (orderBy.id === 'desc' ? b.id - a.id : a.id - b.id));
    return rows.slice(0, take).map((m) => ({ ...m }));
  };
  prisma.message.updateMany = async ({ where, data }) => {
    let count = 0;
    for (const m of messages) {
      if (where.id.in.includes(m.id) && m.receiverId === where.receiverId) {
        Object.assign(m, data);
        count += 1;
      }
    }
    return { count };
  };
  prisma.message.create = async ({ data }) => {
    const message = { id: nextMessageId++, isRead: false, readAt: null, ...data };
    messages.push(message);
    return { ...message };
  };
  prisma.$transaction = async (operations) => Promise.all(operations);

  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(prisma.user, { findUnique: originals.userFindUnique });
  Object.assign(prisma.rentalBooking, { findUnique: originals.bookingFindUnique });
  Object.assign(prisma.conversation, {
    upsert: originals.conversationUpsert,
    findFirst: originals.conversationFindFirst,
    update: originals.conversationUpdate,
  });
  Object.assign(prisma.message, {
    findMany: originals.messageFindMany,
    updateMany: originals.messageUpdateMany,
    create: originals.messageCreate,
  });
  prisma.$transaction = originals.transaction;
  Object.assign(prisma.report, { findFirst: originals.reportFindFirst, create: originals.reportCreate });
  prisma.userBlock = originals.userBlock;
  prisma.rentalChatMute = originals.rentalChatMute;
  prisma.notification.create = originals.notificationCreate;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  conversations = [];
  messages = [];
  nextConversationId = 1;
  nextMessageId = 1;
  failWith = null;
  reports = [];
  blocks = [];
  mutes = [];
  notifications = [];
  safetyFailure = null;
  resetSafetyCheck();
});

describe('POST /api/rentals/requests/:bookingId/conversation', () => {
  test('the renter opens a RENTAL conversation about the booking, with the provider and booking', async () => {
    const res = await call('POST', '/requests/5/conversation', RENTER);
    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.conversationId, 1);
    assert.equal(data.role, 'RENTER');
    assert.deepEqual(data.otherParticipant, {
      id: PROVIDER,
      name: 'Sahan Perera',
      avatar: null,
      userType: 'STUDENT',
      providerId: 7,
      providerType: 'STUDENT_PROVIDER',
      verified: true,
      role: 'PROVIDER',
    });
    assert.deepEqual(data.booking, {
      id: 5,
      bookingNumber: 'UB-2026-000005',
      status: 'ACCEPTED',
      startDate: '2027-01-05T03:30:00.000Z',
      endDate: '2027-01-08T03:30:00.000Z',
      totalPrice: 7500,
      listing: { id: 70, title: 'Honda CB150R', imageUrl: 'https://example.test/honda.jpg' },
    });
    assert.deepEqual(data.messages, []);
    assert.deepEqual(conversations[0], {
      id: 1,
      participantOneId: RENTER,
      participantTwoId: PROVIDER,
      itemType: 'RENTAL',
      itemId: 5,
      lastMessageAt: conversations[0].lastMessageAt,
    });
  });

  test('the provider opens the same conversation and sees the renter', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    const res = await call('POST', '/requests/5/conversation', PROVIDER);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.conversationId, 1);
    assert.equal(res.body.data.role, 'PROVIDER');
    assert.equal(res.body.data.otherParticipant.name, 'Kasun Perera');
    assert.equal(res.body.data.otherParticipant.role, 'RENTER');
    // Renters have no public profile page
    assert.equal(res.body.data.otherParticipant.providerId, null);
    assert.equal(conversations.length, 1);
  });

  test('another booking for the same listing gets its own conversation', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    const res = await call('POST', '/requests/6/conversation', RENTER);
    assert.equal(res.body.data.conversationId, 2);
    assert.deepEqual(conversations.map((c) => c.itemId), [5, 6]);
    assert.equal((await call('POST', '/requests/5/conversation', RENTER)).body.data.conversationId, 1);
    assert.equal(res.body.data.booking.bookingNumber, 'UB-2026-000006');
    assert.equal(res.body.data.booking.listing.imageUrl, null);
  });

  test('someone else gets 403, and nothing is created', async () => {
    const res = await call('POST', '/requests/5/conversation', STRANGER);
    assert.equal(res.status, 403);
    assert.equal(conversations.length, 0);
  });

  test('unknown booking 404, bad id 400, no sign-in 401', async () => {
    assert.equal((await call('POST', '/requests/999/conversation', RENTER)).status, 404);
    for (const bad of ['abc', '0', '-1', '1.5', '99999999999']) {
      assert.equal((await call('POST', `/requests/${bad}/conversation`, RENTER)).status, 400, bad);
    }
    assert.equal((await call('POST', '/requests/5/conversation')).status, 401);
  });

  test('database unreachable gives 503', async () => {
    failWith = new (await import('@prisma/client')).Prisma.PrismaClientInitializationError('down', '5.22.0');
    const res = await call('POST', '/requests/5/conversation', RENTER);
    assert.equal(res.status, 503);
  });
});

describe('rental messages', () => {
  test('both sides send and read messages; reading marks them read for the sender', async () => {
    await call('POST', '/requests/5/conversation', RENTER);

    const sent = await call('POST', '/conversations/1/messages', RENTER, { text: '  Can I pick it up early?  ' });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.data.message.text, 'Can I pick it up early?');
    assert.equal(sent.body.data.message.mine, true);
    assert.equal(sent.body.data.message.isRead, false);
    assert.equal(messages[0].senderId, RENTER);
    assert.equal(messages[0].receiverId, PROVIDER);
    assert.ok(conversations[0].lastMessageAt.getTime() >= messages[0].createdAt.getTime());

    // The provider reads it: it is theirs to read, so it becomes read
    const providerView = await call('GET', '/conversations/1/messages', PROVIDER);
    assert.equal(providerView.status, 200);
    assert.equal(providerView.body.data.messages.length, 1);
    assert.equal(providerView.body.data.messages[0].mine, false);
    assert.equal(providerView.body.data.messages[0].isRead, true);

    await call('POST', '/conversations/1/messages', PROVIDER, { text: 'Sure, 7 AM works.' });

    // The renter sees both, oldest first; their own is now read, the reply gets read by this request
    const renterView = await call('GET', '/conversations/1/messages', RENTER);
    assert.deepEqual(
      renterView.body.data.messages.map((m) => [m.text, m.mine, m.isRead]),
      [
        ['Can I pick it up early?', true, true],
        ['Sure, 7 AM works.', false, true],
      ]
    );
    assert.ok(renterView.body.data.messages[0].readAt);
  });

  test('?after returns only newer messages', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    await call('POST', '/conversations/1/messages', RENTER, { text: 'one' });
    await call('POST', '/conversations/1/messages', PROVIDER, { text: 'two' });
    const res = await call('GET', '/conversations/1/messages?after=1', RENTER);
    assert.deepEqual(res.body.data.messages.map((m) => m.text), ['two']);
    assert.equal((await call('GET', '/conversations/1/messages?after=x', RENTER)).status, 400);
  });

  test('empty or too long text is rejected', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    for (const body of [{}, { text: '' }, { text: '   ' }, { text: 42 }, { text: 'x'.repeat(2001) }]) {
      assert.equal((await call('POST', '/conversations/1/messages', RENTER, body)).status, 400, JSON.stringify(body).slice(0, 30));
    }
    assert.equal((await call('POST', '/conversations/1/messages', RENTER, { text: 'x'.repeat(2000) })).status, 201);
    assert.equal(messages.length, 1);
  });

  test('outsiders and non-rental conversations are not found', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    assert.equal((await call('GET', '/conversations/1/messages', STRANGER)).status, 404);
    assert.equal((await call('POST', '/conversations/1/messages', STRANGER, { text: 'hi' })).status, 404);
    conversations.push({ id: 2, participantOneId: RENTER, participantTwoId: PROVIDER, itemType: 'MARKETPLACE', itemId: 1 });
    assert.equal((await call('GET', '/conversations/2/messages', RENTER)).status, 404);
    assert.equal((await call('POST', '/conversations/2/messages', RENTER, { text: 'hi' })).status, 404);
    assert.equal((await call('GET', '/conversations/abc/messages', RENTER)).status, 400);
    assert.equal((await call('GET', '/conversations/1/messages')).status, 401);
    assert.equal(messages.length, 0);
  });
});

describe('POST /api/rentals/conversations/:id/report', () => {
  test('the renter reports the provider: a PENDING USER report with the reason and details', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    const res = await call('POST', '/conversations/1/report', RENTER, { reason: 'SPAM_OR_SCAM', details: '  Asked me to pay outside the app.  ' });
    assert.equal(res.status, 201);
    assert.equal(res.body.data.report.status, 'PENDING');
    assert.deepEqual(
      { ...reports[0], createdAt: undefined },
      {
        id: 1,
        status: 'PENDING',
        createdAt: undefined,
        reporterId: RENTER,
        reportedUserId: PROVIDER,
        entityType: 'USER',
        entityId: PROVIDER,
        reasonType: 'FRAUD',
        description: 'Spam or scam [rental chat 1, booking 5]: Asked me to pay outside the app.',
      }
    );
  });

  test('details are optional; the provider can report the renter', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    const res = await call('POST', '/conversations/1/report', PROVIDER, { reason: 'IMPERSONATION' });
    assert.equal(res.status, 201);
    assert.equal(reports[0].reportedUserId, RENTER);
    assert.equal(reports[0].reasonType, 'MISLEADING');
    assert.equal(reports[0].description, 'Impersonation [rental chat 1, booking 5]');
  });

  test('a second report while the first is open is refused with 409', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    assert.equal((await call('POST', '/conversations/1/report', RENTER, { reason: 'OTHER' })).status, 201);
    assert.equal((await call('POST', '/conversations/1/report', RENTER, { reason: 'HARASSMENT' })).status, 409);
    reports[0].status = 'DISMISSED';
    assert.equal((await call('POST', '/conversations/1/report', RENTER, { reason: 'HARASSMENT' })).status, 201);
    assert.equal(reports.length, 2);
  });

  test('bad reason or details give 400; outsiders 404; nothing stored', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    for (const body of [{}, { reason: 'RUDE' }, { reason: 'OTHER', details: 5 }, { reason: 'OTHER', details: 'x'.repeat(1001) }]) {
      assert.equal((await call('POST', '/conversations/1/report', RENTER, body)).status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.equal((await call('POST', '/conversations/1/report', STRANGER, { reason: 'OTHER' })).status, 404);
    assert.equal((await call('POST', '/conversations/1/report', undefined, { reason: 'OTHER' })).status, 401);
    assert.equal(reports.length, 0);
  });
});

describe('block, mute and message notifications', () => {
  const tableMissing = Object.assign(new Error('The table `user_blocks` does not exist'), { code: 'P2021' });

  test('opening a chat reports the safety state', async () => {
    const opened = await call('POST', '/requests/5/conversation', RENTER);
    assert.deepEqual(opened.body.data.safety, { available: true, blockedByMe: false, blockedMe: false, muted: false });
  });

  test('a sent message notifies the receiver with a RENTAL_CHAT notification', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    assert.equal((await call('POST', '/conversations/1/messages', RENTER, { text: 'Hi, is it free?' })).status, 201);
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0], {
      recipientId: PROVIDER,
      type: 'NEW_MESSAGE',
      title: 'New rental message',
      content: 'Kasun Perera: Hi, is it free?',
      referenceType: 'RENTAL_CHAT',
      referenceId: 1,
    });
  });

  test('muting stops notifications for that person only; unmuting brings them back', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    const muted = await call('PUT', '/conversations/1/mute', PROVIDER, { muted: true });
    assert.equal(muted.status, 200);
    assert.equal(muted.body.data.safety.muted, true);
    await call('POST', '/conversations/1/messages', RENTER, { text: 'Hello' });
    assert.equal(notifications.length, 0, 'provider muted: no notification');
    await call('POST', '/conversations/1/messages', PROVIDER, { text: 'Hi' });
    assert.equal(notifications.length, 1, 'renter did not mute');
    assert.equal(notifications[0].recipientId, RENTER);
    assert.equal((await call('PUT', '/conversations/1/mute', PROVIDER, { muted: false })).body.data.safety.muted, false);
    await call('POST', '/conversations/1/messages', RENTER, { text: 'Again' });
    assert.equal(notifications.length, 2);
    // muting another conversation does not affect this one
    await call('POST', '/requests/6/conversation', RENTER);
    await call('PUT', '/conversations/2/mute', PROVIDER, { muted: true });
    await call('POST', '/conversations/1/messages', RENTER, { text: 'Still here' });
    assert.equal(notifications.length, 3);
  });

  test('a block stops both sides sending, in every rental chat between them, until unblocked', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    await call('POST', '/requests/6/conversation', RENTER);
    const blocked = await call('PUT', '/conversations/1/block', RENTER, { blocked: true });
    assert.equal(blocked.status, 200);
    assert.deepEqual(blocked.body.data.safety, { available: true, blockedByMe: true, blockedMe: false, muted: false });

    const mine = await call('POST', '/conversations/1/messages', RENTER, { text: 'x' });
    assert.equal(mine.status, 403);
    assert.match(mine.body.message, /Unblock/);
    const theirs = await call('POST', '/conversations/2/messages', PROVIDER, { text: 'x' });
    assert.equal(theirs.status, 403);
    assert.match(theirs.body.message, /no longer message/);
    assert.equal(messages.length, 0);
    assert.equal(notifications.length, 0);

    const providerView = await call('POST', '/requests/5/conversation', PROVIDER);
    assert.equal(providerView.body.data.safety.blockedMe, true);

    const unblocked = await call('PUT', '/conversations/1/block', RENTER, { blocked: false });
    assert.equal(unblocked.body.data.safety.blockedByMe, false);
    assert.equal((await call('POST', '/conversations/2/messages', PROVIDER, { text: 'Hi again' })).status, 201);
  });

  test('blocking twice is fine; bad bodies 400; outsiders 404; no sign-in 401', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    await call('PUT', '/conversations/1/block', RENTER, { blocked: true });
    await call('PUT', '/conversations/1/block', RENTER, { blocked: true });
    assert.equal(blocks.length, 1);
    for (const body of [{}, { blocked: 'yes' }, { blocked: 1 }]) {
      assert.equal((await call('PUT', '/conversations/1/block', RENTER, body)).status, 400);
    }
    assert.equal((await call('PUT', '/conversations/1/mute', RENTER, { muted: 'no' })).status, 400);
    assert.equal((await call('PUT', '/conversations/1/block', STRANGER, { blocked: true })).status, 404);
    assert.equal((await call('PUT', '/conversations/1/mute', STRANGER, { muted: true })).status, 404);
    assert.equal((await call('PUT', '/conversations/1/mute', undefined, { muted: true })).status, 401);
    assert.equal((await call('PUT', '/conversations/abc/block', RENTER, { blocked: true })).status, 400);
  });

  test('before the migration is applied: chat still works, block and mute say not available yet', async () => {
    safetyFailure = tableMissing;
    const opened = await call('POST', '/requests/5/conversation', RENTER);
    assert.equal(opened.status, 200);
    assert.equal(opened.body.data.safety.available, false);
    assert.equal((await call('POST', '/conversations/1/messages', RENTER, { text: 'Works' })).status, 201);
    assert.equal(notifications.length, 1, 'notifications still sent');
    for (const [path, body] of [['/conversations/1/block', { blocked: true }], ['/conversations/1/mute', { muted: true }]]) {
      const res = await call('PUT', path, RENTER, body);
      assert.equal(res.status, 503);
      assert.match(res.body.message, /not available yet/);
    }
  });

  test('a missing table is remembered, so later requests skip the failing queries', async () => {
    let tries = 0;
    const findMany = prisma.userBlock.findMany;
    prisma.userBlock.findMany = async (args) => {
      tries += 1;
      return findMany(args);
    };
    try {
      safetyFailure = tableMissing;
      await call('POST', '/requests/5/conversation', RENTER);
      await call('POST', '/requests/5/conversation', RENTER);
      await call('POST', '/conversations/1/messages', RENTER, { text: 'Hi' });
      assert.equal(tries, 1);
      safetyFailure = null;
      resetSafetyCheck(); // e.g. five minutes later, after the migration
      assert.equal((await call('POST', '/requests/5/conversation', RENTER)).body.data.safety.available, true);
    } finally {
      prisma.userBlock.findMany = findMany;
    }
  });

  test('without the generated Prisma models it behaves the same way', async () => {
    const saved = { blocks: prisma.userBlock, mutes: prisma.rentalChatMute };
    prisma.userBlock = undefined;
    try {
      const opened = await call('POST', '/requests/5/conversation', RENTER);
      assert.equal(opened.body.data.safety.available, false);
      assert.equal((await call('POST', '/conversations/1/messages', RENTER, { text: 'Works' })).status, 201);
      assert.equal((await call('PUT', '/conversations/1/block', RENTER, { blocked: true })).status, 503);
    } finally {
      prisma.userBlock = saved.blocks;
      prisma.rentalChatMute = saved.mutes;
    }
  });

  test('other database errors are not hidden as not available', async () => {
    await call('POST', '/requests/5/conversation', RENTER);
    safetyFailure = new Error('boom');
    assert.equal((await call('PUT', '/conversations/1/block', RENTER, { blocked: true })).status, 500);
  });
});
