import './support/offline-database.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import prisma from '../src/config/prisma.js';
import controller from '../src/controllers/category.controller.js';
import marketplace from '../src/services/marketplace.service.js';

test('admin list includes inactive categories and counts both kinds of listings', async t => {
  const original = prisma.category.findMany;
  t.after(() => { prisma.category.findMany = original; });
  const rows = [{ id: 4, isActive: false, _count: { marketplaceProducts: 2, rentalListings: 0 } }];
  prisma.category.findMany = async query => {
    assert.equal(query.where, undefined);
    assert.deepEqual(query.include._count.select, { marketplaceProducts: true, rentalListings: true });
    return rows;
  };
  const result = await controller.listForAdmin({}, { json: value => value });
  assert.deepEqual(result.data.categories, rows);
});

test('deactivating a category changes only its active flag', async t => {
  const original = prisma.category.update;
  t.after(() => { prisma.category.update = original; });
  let saved;
  prisma.category.update = async ({ where, data }) => {
    saved = { ...where, ...JSON.parse(JSON.stringify(data)) };
    return saved;
  };
  const res = { status(code) { this.code = code; return this; }, json(value) { return value; } };
  await controller.updateCategory({ params: { id: '4' }, body: { isActive: false } }, res);
  assert.equal(res.code, 200);
  assert.deepEqual(saved, { id: 4, isActive: false });
});

test('a missing or inactive marketplace category cannot be recreated during posting', async t => {
  const original = prisma.category.findFirst;
  t.after(() => { prisma.category.findFirst = original; });
  prisma.category.findFirst = async ({ where }) => {
    assert.deepEqual(where, { type: 'MARKETPLACE', name: 'Books', isActive: true });
    return null;
  };
  await assert.rejects(marketplace.createProduct(1, {
    title: 'Book', category: 'Books', price: 100, condition: 'New', location: 'Campus',
  }), /category is unavailable/);
});
