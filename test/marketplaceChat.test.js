import './support/offline-database.js';
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import jwt from 'jsonwebtoken';
import { io as createSocketClient } from 'socket.io-client';
import app from '../src/app.js';
import { attachChatSocket } from '../src/socket/chat.socket.js';
import prisma from '../src/config/prisma.js';

const users = new Map([
  [11, {
    id: 11,
    email: 'buyer@example.test',
    role: 'USER',
    status: 'ACTIVE',
    passwordHash: 'not-used',
    userProfile: { fullName: 'Buyer', profilePictureUrl: null },
    providerProfile: null,
  }],
  [22, {
    id: 22,
    email: 'seller@example.test',
    role: 'PROVIDER',
    status: 'ACTIVE',
    passwordHash: 'not-used',
    userProfile: { fullName: 'Seller', profilePictureUrl: null },
    providerProfile: { verificationStatus: 'VERIFIED' },
  }],
  [33, {
    id: 33,
    email: 'other@example.test',
    role: 'USER',
    status: 'ACTIVE',
    passwordHash: 'not-used',
    userProfile: { fullName: 'Other User', profilePictureUrl: null },
    providerProfile: null,
  }],
]);

const product = {
  id: 41,
  title: 'Used Camera',
  description: 'Camera in good condition.',
  price: 25000,
  condition: 'GOOD',
  location: 'Campus',
  provider: { userId: 22 },
  category: { name: 'Electronics' },
  images: [{ imageUrl: 'https://example.test/camera.jpg', isPrimary: true }],
};

let conversations;
let messages;
let notifications;
let nextConversationId;
let nextMessageId;
let nextNotificationId;
let server;
let ioServer;
let baseUrl;
let originalMethods;

const tokenFor = (userId) =>
  jwt.sign({ id: userId }, process.env.JWT_SECRET || 'unimart_default_jwt_secret');

async function request(method, path, userId, body) {
  const response = await fetch(`${baseUrl}/api/chat${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${tokenFor(userId)}`,
      'Content-Type': 'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: await response.json() };
}

function includedConversation(conversation, include = {}) {
  const result = {
    ...conversation,
    participantOne: users.get(conversation.participantOneId),
    participantTwo: users.get(conversation.participantTwoId),
  };
  if (include.messages) {
    const { take = messages.length } = include.messages;
    result.messages = messages
      .filter((message) => message.conversationId === conversation.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, take);
  }
  return result;
}

before(async () => {
  originalMethods = {
    userFindUnique: prisma.user.findUnique,
    productFindUnique: prisma.marketplaceProduct.findUnique,
    conversationUpsert: prisma.conversation.upsert,
    conversationFindMany: prisma.conversation.findMany,
    conversationFindFirst: prisma.conversation.findFirst,
    conversationUpdate: prisma.conversation.update,
    messageCount: prisma.message.count,
    messageUpdateMany: prisma.message.updateMany,
    notificationCreate: prisma.notification.create,
    notificationFindMany: prisma.notification.findMany,
    notificationFindFirst: prisma.notification.findFirst,
    notificationUpdateMany: prisma.notification.updateMany,
    transaction: prisma.$transaction,
  };

  prisma.user.findUnique = async ({ where }) => users.get(where.id) || null;
  prisma.marketplaceProduct.findUnique = async ({ where }) =>
    where.id === product.id ? product : null;
  prisma.conversation.upsert = async ({ where, create, include }) => {
    const keys = where.participantOneId_participantTwoId_itemType_itemId;
    let conversation = conversations.find(
      (item) =>
        item.participantOneId === keys.participantOneId &&
        item.participantTwoId === keys.participantTwoId &&
        item.itemType === keys.itemType &&
        item.itemId === keys.itemId
    );
    if (!conversation) {
      conversation = {
        id: nextConversationId++,
        ...create,
        lastMessageAt: new Date(),
        createdAt: new Date(),
      };
      conversations.push(conversation);
    }
    return includedConversation(conversation, include);
  };
  prisma.conversation.findMany = async ({ where, include }) =>
    conversations
      .filter(
        (conversation) =>
          where.AND[0].OR.some(f => f.itemType === conversation.itemType &&
          (!f.itemId || conversation.itemId < f.itemId.lt)) &&
          (conversation.participantOneId === where.OR[0].participantOneId ||
            conversation.participantTwoId === where.OR[1].participantTwoId)
      )
      .map((conversation) => includedConversation(conversation, include));
  prisma.conversation.findFirst = async ({ where, include }) => {
    const row = conversations.find(
      (conversation) =>
        conversation.id === where.id &&
        where.AND[0].OR.some(f => f.itemType === conversation.itemType &&
          (!f.itemId || conversation.itemId < f.itemId.lt)) &&
        (conversation.participantOneId === where.OR[0].participantOneId ||
          conversation.participantTwoId === where.OR[1].participantTwoId)
    );
    return row ? includedConversation(row, include) : null;
  };
  prisma.conversation.update = async ({ where, data }) => {
    const conversation = conversations.find((item) => item.id === where.id);
    Object.assign(conversation, data);
    return conversation;
  };
  prisma.message.count = async ({ where }) =>
    messages.filter(
      (message) =>
        message.conversationId === where.conversationId &&
        message.receiverId === where.receiverId &&
        message.isRead === where.isRead
    ).length;
  prisma.message.updateMany = async ({ where, data }) => {
    const matched = messages.filter(
      (message) =>
        message.conversationId === where.conversationId &&
        message.receiverId === where.receiverId &&
        message.isRead === where.isRead
    );
    matched.forEach((message) => Object.assign(message, data));
    return { count: matched.length };
  };
  prisma.notification.findMany = async ({ where, orderBy, take, select }) =>
    notifications
      .filter((notification) => notification.recipientId === where.recipientId)
      .sort((a, b) => (orderBy.createdAt === 'desc' ? b.createdAt - a.createdAt : a.createdAt - b.createdAt))
      .slice(0, take)
      .map((notification) =>
        select ? Object.fromEntries(Object.keys(select).map((key) => [key, notification[key]])) : notification
      );
  prisma.notification.findFirst = async ({ where }) =>
    notifications.find(
      (notification) =>
        notification.id === where.id && notification.recipientId === where.recipientId
    ) || null;
  prisma.notification.updateMany = async ({ where, data }) => {
    const matched = notifications.filter(
      (notification) =>
        notification.id === where.id &&
        notification.recipientId === where.recipientId &&
        notification.isRead === where.isRead
    );
    matched.forEach((notification) => Object.assign(notification, data));
    return { count: matched.length };
  };
  prisma.notification.create = async ({ data }) => {
    const notification = {
      id: nextNotificationId++,
      ...data,
      isRead: false,
      createdAt: new Date(),
    };
    notifications.push(notification);
    return notification;
  };
  prisma.$transaction = async (callback) =>
    callback({
      message: {
        create: async ({ data, include }) => {
          const created = {
            id: nextMessageId++,
            ...data,
            isRead: false,
            readAt: null,
            createdAt: new Date(),
          };
          messages.push(created);
          return {
            ...created,
            ...(include?.sender ? { sender: users.get(created.senderId) } : {}),
          };
        },
      },
      conversation: {
        update: async ({ where, data }) => {
          const conversation = conversations.find((item) => item.id === where.id);
          Object.assign(conversation, data);
          return conversation;
        },
      },
      notification: {
        create: async ({ data }) => {
          const notification = {
            id: nextNotificationId++,
            ...data,
            isRead: false,
            createdAt: new Date(),
          };
          notifications.push(notification);
          return notification;
        },
      },
    });

  server = createServer(app);
  ioServer = attachChatSocket(server);
  app.set('io', ioServer);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  Object.assign(prisma.user, { findUnique: originalMethods.userFindUnique });
  Object.assign(prisma.marketplaceProduct, {
    findUnique: originalMethods.productFindUnique,
  });
  Object.assign(prisma.conversation, {
    upsert: originalMethods.conversationUpsert,
    findMany: originalMethods.conversationFindMany,
    findFirst: originalMethods.conversationFindFirst,
    update: originalMethods.conversationUpdate,
  });
  Object.assign(prisma.message, {
    count: originalMethods.messageCount,
    updateMany: originalMethods.messageUpdateMany,
  });
  Object.assign(prisma.notification, {
    create: originalMethods.notificationCreate,
    findMany: originalMethods.notificationFindMany,
    findFirst: originalMethods.notificationFindFirst,
    updateMany: originalMethods.notificationUpdateMany,
  });
  prisma.$transaction = originalMethods.transaction;
  await new Promise((resolve) => ioServer.close(resolve));
});

beforeEach(() => {
  conversations = [];
  messages = [];
  notifications = [];
  nextConversationId = 1;
  nextMessageId = 1;
  nextNotificationId = 1;
});

test('marketplace chats use the listing provider and deliver messages in real time', async () => {
  const created = await request('POST', '/marketplace/41', 11);
  assert.equal(created.status, 200);
  assert.equal(created.body.data.participantOneId, 11);
  assert.equal(created.body.data.participantTwoId, 22);
  assert.equal(created.body.data.product.title, 'Used Camera');

  const duplicate = await request('POST', '/marketplace/41', 11);
  assert.equal(duplicate.body.data.id, created.body.data.id);
  assert.equal(conversations.length, 1);

  const forbidden = await request('GET', `/${created.body.data.id}`, 33);
  assert.equal(forbidden.status, 404);

  const sellerSocket = createSocketClient(baseUrl, {
    auth: { token: tokenFor(22) },
    transports: ['websocket'],
  });
  await new Promise((resolve, reject) => {
    sellerSocket.once('connect', resolve);
    sellerSocket.once('connect_error', reject);
  });

  const incomingMessage = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out waiting for chat message.')), 3000);
    sellerSocket.once('chat:new-message', (message) => {
      clearTimeout(timeout);
      resolve(message);
    });
  });
  const incomingNotification = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error('Timed out waiting for message notification.')),
      3000
    );
    sellerSocket.once('notification:new', (notification) => {
      clearTimeout(timeout);
      resolve(notification);
    });
  });

  const sent = await request(
    'POST',
    `/${created.body.data.id}/messages`,
    11,
    { text: 'Is the camera available?' }
  );
  assert.equal(sent.status, 201);
  assert.equal(sent.body.data.receiverId, 22);

  const received = await incomingMessage;
  assert.equal(received.messageContent, 'Is the camera available?');
  assert.equal(received.senderId, 11);
  assert.equal(received.receiverId, 22);
  const receivedNotification = await incomingNotification;
  assert.equal(receivedNotification.recipientId, 22);
  assert.equal(receivedNotification.type, 'NEW_MESSAGE');
  assert.match(receivedNotification.content, /Buyer: Is the camera available\?/);

  const notificationResponse = await fetch(`${baseUrl}/api/notifications`, {
    headers: { Authorization: `Bearer ${tokenFor(22)}` },
  });
  const notificationBody = await notificationResponse.json();
  assert.equal(notificationResponse.status, 200);
  assert.equal(notificationBody.data.length, 1);
  assert.equal(notificationBody.data[0].isRead, false);

  const markNotificationRead = await fetch(
    `${baseUrl}/api/notifications/${receivedNotification.id}/read`,
    {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenFor(22)}` },
    }
  );
  assert.equal(markNotificationRead.status, 200);
  assert.equal(notifications[0].isRead, true);

  const markedRead = await request('PATCH', `/${created.body.data.id}/read`, 22);
  assert.equal(markedRead.body.data.updatedCount, 1);
  sellerSocket.disconnect();
});

test('marketplace listing owners cannot start conversations with themselves', async () => {
  const response = await request('POST', '/marketplace/41', 22);
  assert.equal(response.status, 400);
  assert.equal(conversations.length, 0);
});

test('listing and request buttons share one chat, separate from legacy booking threads', async t => {
  const originalBooking = prisma.rentalBooking.findUnique;
  t.after(() => { prisma.rentalBooking.findUnique = originalBooking; });
  prisma.rentalBooking.findUnique = async ({ where }) => [65, 66].includes(where.id)
    ? { userId: 11, rentalListingId: 41, rentalListing: { provider: { userId: 22 } } } : null;
  const original = prisma.rentalListing.findUnique;
  t.after(() => { prisma.rentalListing.findUnique = original; });
  prisma.rentalListing.findUnique = async ({ where }) => where.id === 41
    ? { id: 41, provider: { userId: 22 }, title: 'Mouse' } : null;
  conversations.push({ id: 99, itemType: 'RENTAL', itemId: 41, participantOneId: 11, participantTwoId: 22 });
  assert.equal((await request('POST', '/rental/41', 22)).status, 400);
  assert.equal((await request('POST', '/rental/42', 11)).status, 404);
  const opened = await request('POST', '/rental/41', 11);
  assert.equal(opened.status, 200);
  const { id, rentalListing } = opened.body.data;
  assert.equal(rentalListing.id, 41);
  assert.notEqual(id, 99);
  assert.equal((await request('POST', '/rental/41', 11)).body.data.id, id);
  const path = '/' + id;
  assert.equal((await request('POST', '/99/messages', 11, { text: 'test' })).status, 404);
  assert.equal((await request('POST', path + '/messages', 33, { text: 'test' })).status, 404);
  const sent = await request('POST', path + '/messages', 11, { text: 'Available?' });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.data.receiverId, 22);
  assert.equal((await request('POST', '/booking/65', 33)).status, 404);
  assert.equal((await request('POST', '/booking/0', 11)).status, 400);
  assert.equal((await request('POST', '/booking/65', 11)).body.data.id, id);
  const providerChat = await request('POST', '/booking/66', 22);
  assert.equal(providerChat.body.data.id, id);
  assert.equal(providerChat.body.data.messages[0].messageContent, 'Available?');
  assert.equal(notifications[0].referenceType, 'CHAT');
  assert.equal(notifications[0].referenceId, id);
  assert.equal((await request('GET', '/', 22)).body.data.length, 1);
  assert.equal((await request('GET', path, 22)).body.data.unreadCount, 1);
  assert.equal((await request('PATCH', path + '/read', 22)).status, 200);
  const reply = await request('POST', path + '/messages', 22, { text: 'Yes' });
  assert.equal(reply.body.data.receiverId, 11);
  assert.equal((await request('GET', path, 11)).body.data.messages.length, 2);

  const previousBookings = prisma.rentalBooking.findMany;
  const previousMessages = prisma.message.findMany;
  t.after(() => {
    prisma.rentalBooking.findMany = previousBookings;
    prisma.message.findMany = previousMessages;
  });
  prisma.rentalBooking.findMany = async ({ where }) => {
    assert.deepEqual(where, { rentalListingId: 41, userId: { in: [11, 22] } });
    return [{ id: 65 }, { id: 66 }];
  };
  prisma.message.findMany = async ({ where, orderBy }) => {
    assert.deepEqual(where.OR, [{ conversationId: id }, { conversation: {
      participantOneId: 11, participantTwoId: 22, itemType: 'RENTAL', itemId: { in: [65, 66] },
    } }]);
    assert.deepEqual(orderBy, [{ createdAt: 'asc' }, { id: 'asc' }]);
    return [...Array.from({ length: 101 }, (_, i) => ({
      id: 1000 + i, conversationId: 88, messageContent: 'Earlier rental ' + i,
    })), ...messages];
  };
  const repeat = await request('POST', '/booking/66', 11);
  assert.equal(repeat.body.data.id, id);
  const history = await request('GET', path + '?history=full', 11);
  assert.equal(history.body.data.messages.length, 103);
  assert.equal(history.body.data.messages[0].messageContent, 'Earlier rental 0');
  assert.equal(history.body.data.messages.at(-1).messageContent, 'Yes');
  const accepted = await request('POST', '/booking/65', 22);
  assert.equal(accepted.body.data.id, id);
  const providerHistory = await request('GET', '/' + accepted.body.data.id + '?history=full', 22);
  assert.deepEqual(providerHistory.body.data.messages, history.body.data.messages);
  assert.equal(conversations.length, 2); // One existing legacy thread and one shared listing thread.
  assert.equal((await request('GET', path + '?history=full', 33)).status, 404);
});
