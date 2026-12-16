import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';

const imageTypes = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

let supabaseClient;

export function getStorageClient() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucketName = process.env.SUPABASE_STORAGE_BUCKET;

  if (!supabaseUrl || !serviceRoleKey || !bucketName) {
    const error = new Error(
      'Image storage is not configured. Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_STORAGE_BUCKET on the backend.'
    );
    error.statusCode = 503;
    throw error;
  }

  if (!supabaseClient) {
    supabaseClient = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }

  return { supabaseClient, bucketName };
}

function hasExpectedImageSignature(buffer, mimeType) {
  if (mimeType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (mimeType === 'image/png') {
    return buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
  if (mimeType === 'image/webp') {
    return (
      buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP'
    );
  }
  return false;
}

function getImageExtension(file) {
  const extension = imageTypes[file?.mimetype];
  if (!file?.buffer || !extension || !hasExpectedImageSignature(file.buffer, file.mimetype)) {
    const error = new Error('Choose a valid JPEG, PNG, or WebP image.');
    error.statusCode = 400;
    throw error;
  }
  return extension;
}

async function uploadImage(objectPath, file) {
  const { supabaseClient: client, bucketName } = getStorageClient();
  const { error: uploadError } = await client.storage
    .from(bucketName)
    .upload(objectPath, file.buffer, {
      cacheControl: '31536000',
      contentType: file.mimetype,
      upsert: false,
    });

  if (uploadError) {
    console.error('Supabase image upload failed:', uploadError.message);
    const error = new Error('Could not upload the photo to Supabase Storage.');
    error.statusCode = 502;
    throw error;
  }

  const { data } = client.storage.from(bucketName).getPublicUrl(objectPath);
  if (!data?.publicUrl) {
    const error = new Error('Supabase Storage did not return a public image URL.');
    error.statusCode = 502;
    throw error;
  }

  return data.publicUrl;
}

export function rentalImageFolder(userId) {
  return `Rentals/${userId}/`;
}

// Legacy rental photos can still have their originals under marketplace/.
function thumbnailPath(original, folder) {
  const { SUPABASE_URL, SUPABASE_STORAGE_BUCKET } = process.env;
  if (!SUPABASE_URL || !SUPABASE_STORAGE_BUCKET || typeof original !== 'string') return null;
  const prefix = new URL(SUPABASE_URL).origin + '/storage/v1/object/public/' + SUPABASE_STORAGE_BUCKET + '/';
  if (!original.startsWith(prefix)) return null;
  const match = /^(Rentals|marketplace|profiles)\/(\d+)\/([\w-]+)\.(?:jpe?g|webp|png)$/i.exec(original.slice(prefix.length));
  if (!match || (match[1] !== folder && !(folder === 'Rentals' && match[1] === 'marketplace'))) return null;
  return folder + '/' + match[2] + '/thumbnails/' + match[3] + '.jpg';
}

export function thumbnailUrl(original, folder) {
  const path = thumbnailPath(original, folder);
  if (!path) return null;
  return new URL(process.env.SUPABASE_URL).origin + '/storage/v1/object/public/' + process.env.SUPABASE_STORAGE_BUCKET + '/' + path;
}

export async function uploadThumbnail(original, bytes, folder) {
  const path = thumbnailPath(original, folder);
  if (!path) return null;
  const { default: sharp } = await import('sharp');
  const [width, height] = folder === 'profiles' ? [160, 160] : [512, 384];
  const buffer = await sharp(bytes, { limitInputPixels: 64000000 })
    .rotate()
    .resize(width, height, { fit: 'cover', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 82 })
    .toBuffer();
  return uploadImage(path, { buffer, mimetype: 'image/jpeg' });
}

async function uploadWithThumbnail(folder, userId, file) {
  const extension = getImageExtension(file);
  const original = await uploadImage(folder + '/' + userId + '/' + randomUUID() + '.' + extension, file);
  try {
    await uploadThumbnail(original, file.buffer, folder);
  } catch (error) {
    console.warn('Could not generate thumbnail for ' + folder, error.message);
  }
  return original;
}

export function uploadRentalImage(userId, file) {
  return uploadWithThumbnail('Rentals', userId, file);
}

export function uploadMarketplaceImage(userId, file) {
  return uploadWithThumbnail('marketplace', userId, file);
}

export function uploadProfileImage(userId, file) {
  return uploadWithThumbnail('profiles', userId, file);
}

export async function uploadChatImage(userId, conversationId, file) {
  const extension = getImageExtension(file);
  return uploadImage(`chat/${conversationId}/${userId}/${randomUUID()}.${extension}`, file);
}

export async function removeProfileImage(userId, imageUrl) {
  if (typeof imageUrl !== 'string' || !imageUrl.includes('/storage/v1/object/public/')) {
    return false;
  }

  const { supabaseClient: client, bucketName } = getStorageClient();
  let url;
  let supabaseOrigin;
  try {
    url = new URL(imageUrl);
    supabaseOrigin = new URL(process.env.SUPABASE_URL).origin;
  } catch {
    return false;
  }

  const publicPrefix = `/storage/v1/object/public/${bucketName}/`;
  if (url.origin !== supabaseOrigin || !url.pathname.startsWith(publicPrefix)) {
    return false;
  }

  let objectPath;
  try {
    objectPath = decodeURIComponent(url.pathname.slice(publicPrefix.length));
  } catch {
    return false;
  }

  const ownedProfileImage = new RegExp(
    `^profiles/${userId}/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.(?:jpg|png|webp)$`,
    'i'
  );
  if (!ownedProfileImage.test(objectPath)) {
    return false;
  }

  const preview = thumbnailPath(imageUrl, 'profiles');
  const { error } = await client.storage.from(bucketName).remove(preview ? [objectPath, preview] : [objectPath]);
  if (error) {
    console.error('Supabase profile image removal failed:', error.message);
    const removalError = new Error('Could not remove the previous profile photo from storage.');
    removalError.statusCode = 502;
    throw removalError;
  }

  return true;
}
