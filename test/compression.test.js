// UNI-307 Task 7: response compression (the `compression` middleware in src/app.js).
// Runs the real Express app over HTTP and reads the raw bytes, so the encoding and sizes on the wire are checked
// (fetch would decompress silently). The one Prisma call used (GET /api/rentals) is replaced by an in-memory
// stand-in; no database is touched.
// Run: node --test test/compression.test.js
import './support/offline-database.js'; // must stay first: keeps Prisma away from the shared database
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import app from '../src/app.js';
import prisma from '../src/config/prisma.js';

// ---------- feed stand-in ----------
let listingCount;
const listing = (id) => ({
  id,
  title: `Honda Dio scooter ${id} for daily rent near the main gate`,
  rentalPrice: '1500.00',
  rentalPeriod: 'DAILY',
  itemType: 'VEHICLE',
  condition: 'Good',
  status: 'ACTIVE',
  images: [{ imageUrl: `https://images.example.com/rentals/${id}/primary.jpg` }],
  vehicleDetail: { vehicleType: 'MOTORCYCLE', makeModel: 'Honda Dio 110cc', pickupLocationName: 'University main gate', latitude: '6.9271000', longitude: '79.8612000' },
});

let server;
let port;
let originalFindMany;
const originalConsoleError = console.error;
before(async () => {
  originalFindMany = prisma.rentalListing.findMany;
  prisma.rentalListing.findMany = async ({ take }) =>
    Array.from({ length: Math.min(take, listingCount) }, (_, i) => listing(1000 - i));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  port = server.address().port;
});
after(async () => {
  prisma.rentalListing.findMany = originalFindMany;
  await new Promise((resolve) => server.close(resolve));
  await prisma.$disconnect();
});
beforeEach(() => {
  listingCount = 20;
  console.error = originalConsoleError;
});

/** GET with exact request headers; returns status, headers and the raw (possibly compressed) body bytes */
function rawGet(path, headers = {}) {
  return new Promise((resolve, reject) => {
    // Node adds no Accept-Encoding by itself, so a request without one really asks for identity
    const req = http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function decode({ headers, raw }) {
  switch (headers['content-encoding']) {
    case 'gzip': return zlib.gunzipSync(raw);
    case 'br': return zlib.brotliDecompressSync(raw);
    case 'deflate': return zlib.inflateSync(raw);
    case undefined: return raw;
    default: throw new Error(`unexpected encoding ${headers['content-encoding']}`);
  }
}

const sizes = {};

describe('compression of rental API responses', () => {
  test('without Accept-Encoding the feed is sent uncompressed, with the usual JSON', async () => {
    const res = await rawGet('/api/rentals?limit=20');
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined);
    assert.match(res.headers['content-type'], /^application\/json/);
    const body = JSON.parse(res.raw.toString('utf8'));
    assert.equal(body.status, 'success');
    assert.equal(body.data.rentals.length, 20);
    assert.equal(body.data.rentals[0].rentalPrice, 1500);
    sizes.identity = res.raw.length;
    assert.ok(sizes.identity > 1024, 'the feed page is above the 1 KB threshold');
  });

  test('Accept-Encoding: gzip gives a gzip body that decodes to exactly the same JSON', async () => {
    const plain = await rawGet('/api/rentals?limit=20');
    const res = await rawGet('/api/rentals?limit=20', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.match(res.headers.vary ?? '', /Accept-Encoding/i);
    assert.match(res.headers['content-type'], /^application\/json/);
    assert.equal(res.headers['content-length'], undefined, 'compressed responses are streamed');
    assert.deepEqual(JSON.parse(decode(res).toString('utf8')), JSON.parse(plain.raw.toString('utf8')));
    sizes.gzip = res.raw.length;
    assert.ok(sizes.gzip < sizes.identity / 3, `gzip ${sizes.gzip} B vs ${sizes.identity} B`);
  });

  test('a typical mobile Accept-Encoding (gzip, deflate, br) gets brotli, which also decodes to the same JSON', async () => {
    const plain = await rawGet('/api/rentals?limit=20');
    const res = await rawGet('/api/rentals?limit=20', { 'Accept-Encoding': 'gzip, deflate, br' });
    assert.equal(res.headers['content-encoding'], 'br');
    assert.deepEqual(JSON.parse(decode(res).toString('utf8')), JSON.parse(plain.raw.toString('utf8')));
    sizes.br = res.raw.length;
    assert.ok(sizes.br < sizes.identity / 3);
  });

  test('a 50-rental page (largest allowed) compresses as well', async () => {
    listingCount = 51;
    const plain = await rawGet('/api/rentals?limit=50');
    const res = await rawGet('/api/rentals?limit=50', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.deepEqual(JSON.parse(decode(res).toString('utf8')), JSON.parse(plain.raw.toString('utf8')));
    sizes.identity50 = plain.raw.length;
    sizes.gzip50 = res.raw.length;
  });

  test('Accept-Encoding: identity is respected', async () => {
    const res = await rawGet('/api/rentals?limit=20', { 'Accept-Encoding': 'identity' });
    assert.equal(res.headers['content-encoding'], undefined);
    assert.equal(JSON.parse(res.raw.toString('utf8')).data.rentals.length, 20);
  });

  test('small responses under 1 KB are not compressed (health check)', async () => {
    const res = await rawGet('/api/health', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-encoding'], undefined);
    assert.ok(res.raw.length < 1024);
    assert.equal(JSON.parse(res.raw.toString('utf8')).status, 'success');
  });

  test('an empty feed is small and stays uncompressed', async () => {
    listingCount = 0;
    const res = await rawGet('/api/rentals', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.headers['content-encoding'], undefined);
    assert.deepEqual(JSON.parse(res.raw.toString('utf8')), { status: 'success', data: { rentals: [], nextCursor: null } });
  });

  test('validation errors keep their status and body', async () => {
    const res = await rawGet('/api/rentals?limit=0', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.status, 400);
    assert.deepEqual(JSON.parse(decode(res).toString('utf8')), { status: 'error', message: 'limit must be a whole number between 1 and 50.' });
  });

  test('authentication errors keep their status and body', async () => {
    const res = await rawGet('/api/rentals/listings/40/availability?month=12&year=2026', { 'Accept-Encoding': 'gzip' });
    assert.equal(res.status, 401);
    const body = JSON.parse(decode(res).toString('utf8'));
    assert.equal(body.status, 'error');
    assert.equal(typeof body.message, 'string');
  });

  test('database errors keep their status and body', async () => {
    const { Prisma } = await import('@prisma/client');
    const current = prisma.rentalListing.findMany;
    prisma.rentalListing.findMany = async () => { throw new Prisma.PrismaClientInitializationError('offline', '5.22.0'); };
    console.error = () => {};
    try {
      const res = await rawGet('/api/rentals', { 'Accept-Encoding': 'gzip' });
      assert.equal(res.status, 503);
      assert.equal(JSON.parse(decode(res).toString('utf8')).status, 'error');
    } finally {
      prisma.rentalListing.findMany = current;
    }
  });

  test('CORS headers are still sent on compressed responses', async () => {
    const res = await rawGet('/api/rentals?limit=20', { 'Accept-Encoding': 'gzip', Origin: 'http://localhost:8081' });
    assert.equal(res.headers['content-encoding'], 'gzip');
    assert.equal(res.headers['access-control-allow-origin'], '*');
  });

  test('response sizes', () => {
    console.log(
      `feed, 20 rentals: ${sizes.identity} B plain, ${sizes.gzip} B gzip (${Math.round((1 - sizes.gzip / sizes.identity) * 100)}% smaller), ` +
        `${sizes.br} B brotli (${Math.round((1 - sizes.br / sizes.identity) * 100)}% smaller); ` +
        `50 rentals: ${sizes.identity50} B plain, ${sizes.gzip50} B gzip (${Math.round((1 - sizes.gzip50 / sizes.identity50) * 100)}% smaller)`
    );
  });
});
