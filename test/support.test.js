import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import sharp from 'sharp';
import { registerHooks } from 'node:module';
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith('/config/prisma.js'))
      return {
        shortCircuit: true,
        url: 'data:text/javascript,export default {user:{},notification:{},supportTicket:{},supportMessage:{}}',
      };
    return next(specifier, context);
  },
});
const { default: prisma } = await import('../src/config/prisma.js');
const { default: router } = await import('../src/routes/support.routes.js');
hooks.deregister();

// Keep this HTTP test entirely local. All database operations, including
// delivery to the admin inbox, run against the fixtures below.
test('private support threads, replies, read receipts and resolution', async (t) => {
  process.env.JWT_SECRET = 'isolated-support-test';
  const users = [null, { id: 1, role: 'USER' }, { id: 2, role: 'PROVIDER' }, { id: 3, role: 'ADMIN' }];
  const tickets = [],
    adminAlerts = [],
    alerts = [],
    events = [];
  const find = (where) =>
    tickets.find((row) => Object.entries(where).every(([k, v]) => String(row[k]) === String(v)));
  const stub = (target, key, fn) => {
    target[key] = fn;
  };
  stub(prisma.user, 'findUnique', ({ where }) => ({ ...users[where.id], status: 'ACTIVE' }));
  stub(prisma, '$executeRaw', async (...args) => adminAlerts.push(args));
  stub(prisma, '$transaction', async (fn) => fn(prisma));
  stub(prisma.notification, 'create', async ({ data }) => alerts.push(data));
  stub(prisma.supportTicket, 'create', async ({ data }) => {
    const ticket = {
      ...data,
      id: tickets.length + 1,
      status: 'OPEN',
      adminUnread: true,
      userUnread: false,
      updatedAt: new Date(),
      messages: [data.messages.create],
    };
    tickets.push(ticket);
    return { id: ticket.id };
  });
  stub(prisma.supportTicket, 'findFirst', async ({ where }) => find(where));
  stub(prisma.supportTicket, 'findMany', async ({ where }) =>
    tickets.filter((row) => !where.userId || where.userId === row.userId),
  );
  stub(prisma.supportTicket, 'updateMany', async ({ where, data }) => {
    const row = find(where);
    if (row) Object.assign(row, data);
    return { count: row ? 1 : 0 };
  });
  stub(prisma.supportMessage, 'create', async ({ data }) =>
    find({ id: data.ticketId }).messages.push(data),
  );
  const app = express();
  app.set('io', { to: (room) => ({ emit: (event) => events.push([room, event]) }) });
  app.use(express.json(), router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  async function call(user, path = '', method = 'GET', body, status = 200) {
    const form = body instanceof FormData;
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/' + path, {
      method,
      headers: {
        ...(user ? { Authorization: 'Bearer ' + jwt.sign({ id: user }, process.env.JWT_SECRET) } : {}),
        ...(!form ? { 'Content-Type': 'application/json' } : {}),
      },
      body: form ? body : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, result.message);
    return result;
  }
  await call(null, '', 'GET', undefined, 401);
  const form = new FormData();
  form.append('category', 'Marketplace');
  form.append('subject', 'Listing');
  form.append('body', 'Help');
  form.append(
    'screenshot',
    new Blob([
      await sharp({ create: { width: 5, height: 5, channels: 3, background: 'blue' } })
        .png()
        .toBuffer(),
    ]),
    'image.png',
  );
  await call(1, '', 'POST', form, 201);
  assert.equal(adminAlerts.length, 1);
  assert.equal((await call(2)).length, 0);
  await call(2, '1?image=true', 'GET', undefined, 404);
  await call(2, '1/messages', 'POST', { body: 'abc' }, 404);
  await call(1, '1', 'PATCH', { status: 'RESOLVED' }, 403);
  assert.equal((await call(3))[0].unread, true);
  const detail = await call(3, '1?image=true');
  assert.match(detail.image, /^data:image\/jpeg;base64,/);
  await call(3, '1/read', 'POST', { updatedAt: detail.updatedAt });
  assert.equal(tickets[0].adminUnread, false);
  await call(3, '1/messages', 'POST', { body: 'Can you explain?' });
  assert.equal((await call(1, '1')).status, 'IN_PROGRESS');
  assert.equal(alerts[0].recipientId, 1);
  assert.deepEqual(events[0], ['user:1', 'notifications:changed']);
  await call(1, '1/messages', 'POST', { body: 'Details' });
  assert.equal(adminAlerts.length, 2);
  assert.equal((await call(3, '1')).messages.length, 3);
  await call(3, '1', 'PATCH', { status: 'RESOLVED' });
  await call(1, '1/messages', 'POST', { body: 'Late' }, 409);
  await call(3, '1', 'PATCH', { status: 'OPEN' });
  await call(2, '', 'POST', { category: 'Rentals', subject: 'My rental', body: 'Hello' }, 201);
  assert.equal((await call(2)).length, 1);
  assert.equal((await call(3)).length, 2);
});
