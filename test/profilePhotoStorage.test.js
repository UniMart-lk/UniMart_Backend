import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  removeProfileImage,
  uploadProfileImage,
  uploadMarketplaceImage,
  uploadRentalImage,
  thumbnailUrl,
} from '../src/services/supabaseStorage.service.js';

const originalEnvironment = {
  SUPABASE_URL: process.env.SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  SUPABASE_STORAGE_BUCKET: process.env.SUPABASE_STORAGE_BUCKET,
};
const originalFetch = globalThis.fetch;
const requests = [];

before(() => {
  process.env.SUPABASE_URL = 'https://storage-test.supabase.co';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-key';
  process.env.SUPABASE_STORAGE_BUCKET = 'unimart';
  globalThis.fetch = async (input, options = {}) => {
    requests.push({
      url: typeof input === 'string' ? input : input.url,
      method: options.method || input.method || 'GET',
      body: options.body,
    });
    const body = options.method === 'DELETE' ? [] : { Key: 'unimart/test-object' };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
});

after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function photo() {
  return sharp({ create: { width: 800, height: 600, channels: 3, background: 'blue' } }).jpeg().toBuffer();
}

test('uploads profile photos to a user path and removes both replaced objects', async () => {
  requests.length = 0;
  const imageUrl = await uploadProfileImage(28, {
    buffer: await photo(),
    mimetype: 'image/jpeg',
  });

  assert.match(imageUrl, /^https:\/\/storage-test\.supabase\.co\/storage\/v1\/object\/public\/unimart\/profiles\/28\//);
  assert.equal(await removeProfileImage(28, imageUrl), true);

  const uploadRequest = requests.find((request) => request.method === 'POST');
  const deleteRequest = requests.find((request) => request.method === 'DELETE');
  assert.ok(uploadRequest?.url.includes('/object/unimart/profiles/28/'));
  assert.ok(deleteRequest?.url.includes('/object/unimart'));
  assert.match(String(deleteRequest?.body), /profiles\/28\//);
  const preview = thumbnailUrl(imageUrl, 'profiles');
  assert.equal(requests[1].url, preview.replace('/object/public/', '/object/'));
  const { width, height } = await sharp(requests[1].body).metadata();
  assert.deepEqual([width, height], [160, 160]);
  assert.deepEqual(JSON.parse(deleteRequest.body).prefixes, [imageUrl, preview].map(url => url.split('/unimart/')[1]));
});

test('marketplace and rental thumbnails match the Home URLs and preserve the originals', async () => {
  for (const [folder, upload] of [['marketplace', uploadMarketplaceImage], ['Rentals', uploadRentalImage]]) {
    requests.length = 0;
    const buffer = await photo();
    const original = await upload(42, { buffer, mimetype: 'image/jpeg' });
    assert.equal(requests[0].body, buffer);
    const preview = thumbnailUrl(original, folder);
    assert.ok(preview.includes('/' + folder + '/42/thumbnails/'));
    assert.equal(requests[1].url, preview.replace('/object/public/', '/object/'));
    const { width, height } = await sharp(requests[1].body).metadata();
    assert.deepEqual([width, height], [512, 384]);
    assert.equal(thumbnailUrl(original, 'profiles'), null);
  }
  assert.equal(thumbnailUrl('https://images.unsplash.com/photo', 'marketplace'), null);
});

test('does not remove profile objects owned by another user or other storage paths', async () => {
  const imageUrl = await uploadProfileImage(28, {
    buffer: await photo(),
    mimetype: 'image/jpeg',
  });
  const requestCount = requests.length;

  assert.equal(await removeProfileImage(29, imageUrl), false);
  assert.equal(
    await removeProfileImage(
      28,
      imageUrl.replace('/profiles/28/', '/marketplace/28/')
    ),
    false
  );
  assert.equal(requests.length, requestCount);
});
