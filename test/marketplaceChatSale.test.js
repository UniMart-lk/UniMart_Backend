import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import marketplace from '../src/services/marketplace.service.js';
import chat from '../src/services/chat.service.js';

test('a marketplace sale notifies only the chat buyer and closes the sale in every chat', async t => {
  function stub(model, method, implementation) {
    const previous = model[method];
    model[method] = implementation;
    t.after(() => { model[method] = previous; });
  }
  const product = { id: 41, title: 'Camera', price: 200, status: 'AVAILABLE', provider: { userId: 22 } };
  stub(prisma.marketplaceProduct, 'findMany', async ({ where, orderBy }) => {
    assert.deepEqual(orderBy, [{ soldAt: 'desc' }, { id: 'desc' }]);
    assert.equal(where.status, 'SOLD');
    return product.buyerId === where.buyerId && product.status === where.status ? [product] : [];
  });
  assert.deepEqual(await marketplace.getPurchases(33), []);
  const notifications = [];
  const conversations = [11, 33].map(buyer => ({
    id: buyer + 100, itemType: 'MARKETPLACE', itemId: 41,
    participantOneId: Math.min(buyer, 22), participantTwoId: Math.max(buyer, 22),
  }));
  stub(prisma.marketplaceProduct, 'findUnique', async () => ({ ...product }));
  stub(prisma.message, 'count', async () => 0);
  stub(prisma.user, 'findUnique', async ({ where }) => ({ id: where.id }));
  stub(prisma.conversation, 'findFirst', async ({ where }) => conversations.find(c =>
    (where.AND ? where.AND[0].OR.some(f => f.itemType === c.itemType) : where.itemType === c.itemType) && (where.id ?? c.id) === c.id && (where.itemId ?? c.itemId) === c.itemId &&
    where.OR.some(pair => Object.entries(pair).every(([key, id]) => c[key] === id))
  ));
  const tx = {
    marketplaceProduct: { update: async ({ where, data }) => {
      assert.deepEqual(where, { id: 41, status: 'AVAILABLE' });
      return Object.assign(product, data);
    } },
    notification: { create: async ({ data }) => { notifications.push(data); return data; } },
  };
  const original = prisma.$transaction;
  prisma.$transaction = async callback => callback(tx);
  t.after(() => { prisma.$transaction = original; });

  assert.equal((await chat.getConversation(11, 111)).product.isOwner, false);
  assert.equal((await chat.getConversation(22, 111)).product.isOwner, true);
  await assert.rejects(marketplace.updateProductStatus(41, 11, 'sold', 22), /permission/);
  await assert.rejects(marketplace.updateProductStatus(41, 22, 'sold', 44), /chatted/);
  const result = await marketplace.updateProductStatus(41, 22, 'sold', 33);
  assert.equal(result.status, 'sold');
  assert.equal(result.buyerId, 33);
  const purchases = await marketplace.getPurchases(33);
  assert.equal(purchases.length, 1);
  assert.equal(purchases[0].id, 41);
  assert.ok(purchases[0].soldAt);
  assert.deepEqual(await marketplace.getPurchases(11), []);
  assert.deepEqual(await marketplace.getPurchases(22), []);
  assert.equal(result.reviewNotification.recipientId, 33);
  assert.equal(result.reviewNotification.referenceId, 41);
  for (const c of conversations) assert.equal((await chat.getConversation(22, c.id)).product.status, 'SOLD');
  await assert.rejects(marketplace.updateProductStatus(41, 22, 'sold', 11), /already been sold/);
  assert.equal(product.buyerId, 33);
  assert.equal(notifications.length, 1);
});
