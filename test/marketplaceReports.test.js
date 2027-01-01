import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import marketplace from '../src/services/marketplace.service.js';
import admin from '../src/controllers/admin.controller.js';
import { listMarketplaceReports, submitReport, reviewReport } from '../src/controllers/marketplaceReports.controller.js';

function fixture(t, status = 'AVAILABLE') {
  const alerts = [];
  const execute = prisma.$executeRaw;
  prisma.$executeRaw = async (...params) => alerts.push(params.slice(-2));
  t.after(() => { prisma.$executeRaw = execute; });
  const product = { id: 5, title: 'Desk', status, provider: { userId: 3 } };
  const reports = [];
  const notifications = [];
  const tx = {
    $queryRaw: async () => [],
    marketplaceProduct: {
      findUnique: async () => product,
      update: async ({ data }) => Object.assign(product, data),
    },
    report: {
      findFirst: async ({ where }) => reports.find(r => r.reporterId === where.reporterId && where.status.in.includes(r.status)),
      create: async ({ data }) => { reports.push({ ...data, id: 11, status: 'PENDING' }); return reports.at(-1); },
      updateMany: async ({ where, data }) => {
        const report = reports.find(r => r.entityId === where.entityId && r.id === where.id && where.status.in.includes(r.status));
        if (report) Object.assign(report, data);
        return { count: report ? 1 : 0 };
      },
    },
    notification: { create: async ({ data }) => { notifications.push(data); return data; } },
  };
  const transaction = prisma.$transaction;
  const find = prisma.marketplaceProduct.findUnique;
  prisma.$transaction = async fn => fn(tx);
  prisma.marketplaceProduct.findUnique = async () => product;
  t.after(() => {
    prisma.$transaction = transaction;
    prisma.marketplaceProduct.findUnique = find;
  });
  const call = async (handler, body, userId = 8) => {
    const req = {
      params: { id: '5', reportId: '11' }, user: { id: userId }, body,
      method: handler === submitReport ? 'POST' : 'PATCH', app: { get: () => null },
    };
    const res = { status: code => ({ json: () => code }) };
    return handler(req, res);
  };
  return { call, product, reports, notifications, alerts };
}

const report = { reasonType: 'MISLEADING', note: '  Photo differs  ' };

test('only a valid buyer report notifies the owner and the listing stays available', async t => {
  const { call, product, reports, notifications, alerts } = fixture(t);
  assert.equal(await call(submitReport, report, 3), 403);
  assert.equal(await call(submitReport, { reasonType: 'INVALID' }), 400);
  assert.equal(await call(submitReport, report), 201);
  assert.equal(await call(submitReport, report), 409);
  assert.equal(reports[0].description, 'Photo differs');
  assert.deepEqual(alerts, [['ADMIN_PRODUCT_REPORT', 11]]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].recipientId, 3);
  assert.equal(notifications[0].referenceId, 5);
  assert.equal(product.status, 'AVAILABLE');
});

test('dismissal preserves availability, approval blocks sale and repeat decisions', async t => {
  for (const decision of ['dismiss', 'approve']) {
    const { call, product, reports } = fixture(t);
    await call(submitReport, report);
    assert.equal(await call(reviewReport, { decision }), 200);
    assert.equal(reports[0].status, decision === 'approve' ? 'RESOLVED' : 'DISMISSED');
    assert.equal(product.status, decision === 'approve' ? 'REPORTED' : 'AVAILABLE');
    assert.equal(await call(reviewReport, { decision }), 409);
    if (decision === 'approve') {
      await assert.rejects(marketplace.updateProductStatus(5, 3, 'sold'), /cannot be changed/);
      assert.equal(await call(admin.updateMarketplaceListingStatus, { status: 'AVAILABLE' }), 409);
    }
  }
});

test('pending edits require an admin to approve or return them to suspended', async t => {
  for (const status of ['AVAILABLE', 'DEACTIVATED']) {
    const { call, product } = fixture(t, 'PENDING_REVIEW');
    await assert.rejects(marketplace.updateProductStatus(5, 3, 'active'), /cannot be changed/);
    assert.equal(await call(admin.updateMarketplaceListingStatus, { status }), 200);
    assert.equal(product.status, status);
  }
});

test('admin queue counts separate open reports on one product and excludes closed reports', async t => {
  const original = [prisma.report.count, prisma.report.findMany, prisma.marketplaceProduct.findMany];
  t.after(() => {
    [prisma.report.count, prisma.report.findMany, prisma.marketplaceProduct.findMany] = original;
  });
  const rows = ['PENDING', 'UNDER_REVIEW', 'DISMISSED', 'RESOLVED'].map((status, id) => ({
    status, id, entityId: 5,
  }));
  function matching({ where }) {
    assert.equal(where.entityType, 'MARKETPLACE_LISTING');
    return rows.filter(row => (where.status.in || [where.status]).includes(row.status));
  }
  prisma.report.count = async args => matching(args).length;
  prisma.report.findMany = async args => matching(args);
  prisma.marketplaceProduct.findMany = async () => [{ id: 5, title: 'Router' }];
  const query = params => listMarketplaceReports({ query: params }, { json: data => data });
  assert.deepEqual(await query({ countOnly: 'true' }), { total: 2 });
  const open = await query({});
  assert.equal(open.total, 2);
  assert.deepEqual(open.reports.map(row => row.product.title), ['Router', 'Router']);
  assert.equal((await query({ queue: 'approved' })).reports[0].status, 'RESOLVED');
  assert.equal((await query({ queue: 'dismissed' })).reports[0].status, 'DISMISSED');
});

test('only the recorded buyer can report a sold product without changing the sale', async t => {
  const { call, product, reports, notifications } = fixture(t, 'SOLD');
  product.buyerId = 12;
  assert.equal(await call(submitReport, report, 3), 403);
  assert.equal(await call(submitReport, report, 13), 409);
  assert.equal(await call(submitReport, report, 12), 201);
  assert.equal(await call(submitReport, report, 12), 409);
  assert.equal(product.status, 'SOLD');
  assert.equal(product.buyerId, 12);
  assert.equal(reports[0].reporterId, 12);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].recipientId, 3);
  assert.doesNotMatch(notifications[0].content, /still sell/);
});
