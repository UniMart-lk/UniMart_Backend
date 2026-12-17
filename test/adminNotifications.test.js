import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import { notifyAdmins, adminInbox, readAdminInbox } from '../src/services/adminNotifications.service.js';

test('admin alerts target active admins and keep submitted text out of SQL', async t => {
  const execute = t.mock.method(prisma, '$executeRaw', async () => 2);
  for (const type of ['ADMIN_USER', 'ADMIN_PROVIDER', 'ADMIN_PRODUCT', 'ADMIN_RENTAL',
    'ADMIN_PRODUCT_REVIEW', 'ADMIN_RENTAL_REVIEW', 'ADMIN_PRODUCT_REPORT', 'ADMIN_RENTAL_REPORT', 'ADMIN_CHAT_REPORT']) {
    await notifyAdmins(type, 17, "Sam's listing");
    const [sql, title, content, ref, id] = execute.mock.calls.at(-1).arguments;
    assert.match(sql.join('?'), /FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE'/);
    assert.ok(title);
    assert.equal(content, "Sam's listing");
    assert.equal(ref, type);
    assert.equal(id, 17);
  }
});

test('admin inbox count, listing and bulk read are scoped to one recipient', async t => {
  const table = prisma.notification;
  for (const name of ['count', 'findMany', 'updateMany']) {
    const original = table[name];
    t.after(() => { table[name] = original; });
  }
  table.count = t.mock.fn(async () => 71);
  table.findMany = t.mock.fn(async () => [{ id: 7 }]);
  table.updateMany = t.mock.fn(async () => ({ count: 71 }));
  const req = { user: { id: 18 }, query: { countOnly: 'true' } };
  const res = { json: data => data };
  assert.equal((await adminInbox(req, res)).unread, 71);
  assert.equal(table.findMany.mock.callCount(), 0);
  req.query = {};
  assert.deepEqual(await adminInbox(req, res), { unread: 71, items: [{ id: 7 }] });
  await readAdminInbox(req, res);
  for (const method of [table.count, table.findMany, table.updateMany]) {
    const { where } = method.mock.calls[0].arguments[0];
    assert.equal(where.recipientId, 18);
    assert.ok(where.referenceType.in.includes('ADMIN_PRODUCT'));
    assert.ok(!where.referenceType.in.includes('CHAT'));
  }
  assert.equal(table.updateMany.mock.calls[0].arguments[0].data.isRead, true);
});
