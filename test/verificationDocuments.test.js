import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { once } from 'node:events';
import prisma from '../src/config/prisma.js';
import authController from '../src/controllers/auth.controller.js';
import { parseProfileUpdate } from '../src/middlewares/verificationUpload.middleware.js';
import { evidenceLink, MAX_EVIDENCE_SIZE } from '../src/services/verificationStorage.service.js';

test('profile evidence is saved privately with the provider, or cleaned up on failure', async t => {
  const env = {
    SUPABASE_URL: 'https://verification-test.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'test-key',
    SUPABASE_STORAGE_BUCKET: 'images',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const originalFetch = globalThis.fetch;
  const requests = [];
  let isPublic = false;
  globalThis.fetch = async (url, options) => {
    assert.ok(String(url).startsWith(env.SUPABASE_URL + '/storage/v1/'));
    requests.push({ url, ...options });
    if (String(url).includes('/object/sign/')) {
      return Response.json({
        signedURL: String(url).replace(env.SUPABASE_URL, '') + '?token=test',
      });
    }
    return Response.json({ public: isPublic, Key: 'test' });
  };
  const user = {
    id: 17, role: 'PROVIDER', userProfile: { isCompleted: true },
    providerProfile: { providerType: 'EXTERNAL_PROVIDER', verificationStatus: 'VERIFIED' },
  };
  const find = prisma.user.findUnique;
  const transaction = prisma.$transaction;
  t.after(() => {
    globalThis.fetch = originalFetch;
    prisma.user.findUnique = find;
    prisma.$transaction = transaction;
  });
  prisma.user.findUnique = async () => structuredClone(user);
  let failSave = false;
  prisma.$transaction = async callback => {
    if (failSave) throw new Error('Simulated save failure');
    return callback({
      userProfile: { upsert: async ({ update }) => Object.assign(user.userProfile, update) },
      providerProfile: { upsert: async ({ update }) => Object.assign(user.providerProfile, update) },
    });
  };
  const app = express();
  app.put('/profile', parseProfileUpdate, (req, res) => {
    req.user = { id: user.id };
    return authController.updateProfile(req, res);
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const submit = async (body, type = 'application/pdf') => {
    const form = new FormData();
    form.append('profile', JSON.stringify({ isProvider: true, fullName: 'Test Provider' }));
    form.append('evidence', new Blob([body], { type }), 'private-name.pdf');
    return originalFetch('http://127.0.0.1:' + server.address().port + '/profile', { method: 'PUT', body: form });
  };
  const pdf = '%PDF-1.7\n%%EOF';
  assert.equal((await submit('invalid')).status, 400);
  assert.equal((await submit(pdf, 'image/jpeg')).status, 400);
  assert.equal((await submit(Buffer.alloc(MAX_EVIDENCE_SIZE + 1))).status, 413);
  assert.equal(requests.length, 0);
  isPublic = true;
  assert.equal((await submit(pdf)).status, 503);
  isPublic = false;
  const response = await submit(pdf);
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  const ref = result.data.user.providerProfile.verificationDocUrl;
  assert.match(ref, /^user-verification-documents\/17\/[a-f0-9-]{36}\.pdf$/);
  assert.equal(result.data.user.userProfile.studentEvidenceUrl, ref);
  assert.equal(user.providerProfile.verificationStatus, 'PENDING');
  assert.equal(requests.at(-1).body.toString(), pdf);
  await assert.rejects(evidenceLink(18, ref, false), { statusCode: 404 });
  failSave = true;
  assert.equal((await submit(pdf)).status, 500);
  assert.equal(requests.at(-1).method, 'DELETE');
  assert.ok(!requests.at(-1).body.includes(ref.split('/').pop()));

  const documentResponse = {
    set() { return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await authController.verificationDocument({
    user: { id: user.id, userProfile: { studentEvidenceUrl: ref } },
  }, documentResponse);
  assert.equal(documentResponse.body.status, 'success');
  assert.match(documentResponse.body.data.url, /object\/sign\/user-verification-documents\/17\/.+\?token=test$/);
});
