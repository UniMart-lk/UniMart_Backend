import './support/offline-database.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { removeAccountImages } from '../src/services/accountImages.service.js';

const target = {
  userIds: [7],
  conversations: [{ id: 14, participantOneId: 8, participantTwoId: 7 }],
};

test('removes paged originals, previews, verification photos and only owned chat uploads', async () => {
  const removed = [];
  const files = {
    'images/marketplace/7': Array.from({ length: 105 }, (_, i) => i + '.jpg'),
    'images/profiles/7': ['face.png', 'thumbnails', '../8/wrong.jpg'],
    'images/profiles/7/thumbnails': ['face.jpg'],
    'images/Rentals/7': ['car.webp'],
    'images/chat/14/7': ['sent.jpg'],
    'images/chat/14/8': ['received.jpg'],
    'user-verification-documents/7': ['proof.jpg', 'proof.pdf'],
  };
  const storage = { from: bucket => ({
    list(folder, { offset, limit }) {
      const names = files[bucket + '/' + folder] || [];
      return { data: names.slice(offset, offset + limit).map(name => ({ name })) };
    },
    remove(paths) {
      assert.ok(paths.length <= 100);
      removed.push(...paths.map(path => bucket + '/' + path));
      return {};
    },
  }) };
  await removeAccountImages(target, { supabaseClient: { storage }, bucketName: 'images' });
  assert.deepEqual(removed.sort(), [
    ...files['images/marketplace/7'].map(name => 'images/marketplace/7/' + name),
    'images/profiles/7/face.png', 'images/profiles/7/thumbnails/face.jpg',
    'images/Rentals/7/car.webp', 'images/chat/14/7/sent.jpg', 'user-verification-documents/7/proof.jpg',
  ].sort());
});

test('storage errors are surfaced for retry', async () => {
  const storage = { from: () => ({ list: () => ({ error: Error('offline') }) }) };
  await assert.rejects(removeAccountImages(target, { supabaseClient: { storage }, bucketName: 'images' }), /incomplete/);
});
