import { getStorageClient } from './supabaseStorage.service.js';

const image = /^[a-z0-9_-]+\.(?:jpe?g|png|webp)$/i;

// Finish paging before removing objects so offsets never skip files.
async function clearFolder(bucket, folder) {
  const paths = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const { data, error } = await bucket.list(folder, {
      limit, offset, sortBy: { column: 'name', order: 'asc' },
    });
    if (error) throw error;
    for (const entry of data) {
      if (entry.name === 'thumbnails' && !entry.id && !folder.endsWith('/thumbnails')) {
        await clearFolder(bucket, folder + '/thumbnails');
      } else if (image.test(entry.name)) {
        paths.push(folder + '/' + entry.name);
      }
    }
    if (data.length < limit) break;
  }
  for (let start = 0; start < paths.length; start += 100) {
    const { error } = await bucket.remove(paths.slice(start, start + 100));
    if (error) throw error;
  }
}

export async function removeAccountImages({ userIds, conversations }, client = getStorageClient()) {
  const { supabaseClient: { storage }, bucketName } = client;
  const jobs = [];
  for (const id of userIds) {
    if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid storage owner');
    for (const prefix of ['profiles', 'marketplace', 'Rentals']) {
      jobs.push([bucketName, prefix + '/' + id]);
    }
    jobs.push(['user-verification-documents', String(id)]);
  }
  for (const { id, participantOneId, participantTwoId } of conversations) {
    if (!Number.isSafeInteger(id) || id <= 0) throw Error('Invalid conversation');
    for (const owner of [participantOneId, participantTwoId]) {
      if (userIds.includes(owner)) jobs.push([bucketName, 'chat/' + id + '/' + owner]);
    }
  }
  const failures = [];
  async function worker() {
    while (jobs.length) {
      const [bucket, folder] = jobs.pop();
      try {
        await clearFolder(storage.from(bucket), folder);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  await Promise.all(Array.from({ length: 5 }, worker));
  if (failures.length) throw new AggregateError(failures, 'Image cleanup incomplete');
}

// Retrying is safe because every attempt lists only the remaining files.
export async function cleanupDeletedImages(target, attempt = 0) {
  try {
    await removeAccountImages(target);
    return true;
  } catch (error) {
    console.error('Supabase cleanup failed for deleted accounts', target.userIds, error.message);
    if (attempt < 3) {
      setTimeout(() => cleanupDeletedImages(target, attempt + 1), 15000 * 2 ** attempt).unref();
    }
    return false;
  }
}
