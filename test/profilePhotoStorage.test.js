import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  removeProfileImage,
  uploadProfileImage,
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

test('uploads profile photos to a user path and removes the replaced object', async () => {
  requests.length = 0;
  const imageUrl = await uploadProfileImage(28, {
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
    mimetype: 'image/jpeg',
  });

  assert.match(imageUrl, /^https:\/\/storage-test\.supabase\.co\/storage\/v1\/object\/public\/unimart\/profiles\/28\//);
  assert.equal(await removeProfileImage(28, imageUrl), true);

  const uploadRequest = requests.find((request) => request.method === 'POST');
  const deleteRequest = requests.find((request) => request.method === 'DELETE');
  assert.ok(uploadRequest?.url.includes('/object/unimart/profiles/28/'));
  assert.ok(deleteRequest?.url.includes('/object/unimart'));
  assert.match(String(deleteRequest?.body), /profiles\/28\//);
});

test('does not remove profile objects owned by another user or other storage paths', async () => {
  const imageUrl = await uploadProfileImage(28, {
    buffer: Buffer.from([0xff, 0xd8, 0xff]),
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
