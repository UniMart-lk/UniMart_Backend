import { randomUUID } from 'node:crypto';
import { getStorageClient } from './supabaseStorage.service.js';

const bucket = 'user-verification-documents';
const types = { 'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
export const MAX_EVIDENCE_SIZE = 8 * 1024 * 1024;

function failure(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

function ownedPath(userId, reference) {
  const prefix = bucket + '/' + userId + '/';
  if (typeof reference !== 'string' || !reference.startsWith(prefix)) return null;
  const name = reference.slice(prefix.length);
  return /^[a-f0-9-]{36}\.(pdf|jpg|png|webp)$/.test(name) ? userId + '/' + name : null;
}

function storage() {
  return getStorageClient().supabaseClient.storage;
}

export async function uploadEvidence(userId, file) {
  const { buffer, mimetype } = file;
  if (buffer.length > MAX_EVIDENCE_SIZE) throw failure(413, 'Choose a document up to 8 MB.');
  const extension = types[mimetype];
  const invalid = failure(400, 'Choose a valid PDF, JPEG, PNG or WebP file.');
  if (!extension || !buffer.length) throw invalid;
  if (extension === 'pdf') {
    if (!buffer.subarray(0, 5).equals(Buffer.from('%PDF-')) || !buffer.subarray(-1024).includes('%%EOF')) throw invalid;
  } else {
    const { default: sharp } = await import('sharp');
    const metadata = await sharp(buffer, { limitInputPixels: 64000000 }).metadata().catch(() => null);
    if (!metadata || 'image/' + metadata.format !== mimetype) throw invalid;
  }
  const client = storage();
  const { data: settings, error } = await client.getBucket(bucket);
  if (error || settings?.public !== false) throw failure(503, 'Private document storage is unavailable.');
  const path = userId + '/' + randomUUID() + '.' + extension;
  const result = await client.from(bucket).upload(path, buffer, {
    contentType: mimetype, cacheControl: '0', upsert: false,
  });
  if (result.error) throw failure(502, 'Document upload failed. Please try again.');
  return bucket + '/' + path;
}

export async function removeEvidence(userId, reference) {
  const path = ownedPath(userId, reference);
  if (!path) return;
  const { error } = await storage().from(bucket).remove([path]);
  if (error) throw failure(502, 'Could not remove the old verification document.');
}

export async function evidenceLink(userId, reference, download) {
  const path = ownedPath(userId, reference);
  if (!path) throw failure(404, 'No uploaded verification document found.');
  const { data, error } = await storage().from(bucket).createSignedUrl(path, 120, { download });
  if (error || !data?.signedUrl) throw failure(502, 'Could not open the verification document.');
  return data.signedUrl;
}
