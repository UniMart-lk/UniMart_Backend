// Extras of the "Add Rental" form, on top of validateCreateRentalInput:
//   - photos: up to 5 public URLs of images this user uploaded through POST /api/rentals/images
//   - security deposit: stored in rental_listing_terms (a separate table, so listing queries never depend on it;
//     until the 20261214180000_rental_listing_terms migration is applied the deposit is reported as unavailable)
//   - availability: an optional "available from - until" range, enforced with the existing blackout periods
//     (the days before "from" and up to a year after "until" are blocked on every unit)
import prisma from '../config/prisma.js';
import { rentalImageFolder } from './supabaseStorage.service.js';
import { RentalValidationError } from './rental.service.js';

export const MAX_LISTING_IMAGES = 5;
export const SECURITY_DEPOSIT_MAX = 10000000;
// Blackout periods can be at most 366 days (rentalBlackout.service.js)
export const AVAILABILITY_MAX_DAYS_AHEAD = 366;
export const AVAILABILITY_MAX_SPAN_DAYS = 730;
export const AVAILABILITY_BLACKOUT_REASON = 'Outside the availability set when the rental was listed';
const DAY_MS = 24 * 60 * 60 * 1000;
const UPLOADED_FILE_NAME = /^[A-Za-z0-9-]+\.(jpg|jpeg|png|webp)$/;

/** Public URL prefix for this user's rental uploads, or null if storage is not configured. */
export function uploadedImagePrefix(userId) {
  const { SUPABASE_URL, SUPABASE_STORAGE_BUCKET } = process.env;
  if (!SUPABASE_URL || !SUPABASE_STORAGE_BUCKET) return null;
  let origin;
  try {
    origin = new URL(SUPABASE_URL).origin;
  } catch {
    return null;
  }
  return `${origin}/storage/v1/object/public/${SUPABASE_STORAGE_BUCKET}/${rentalImageFolder(userId)}`;
}

function imagesValue(value, userId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new RentalValidationError('images must be a list of photo URLs.');
  if (value.length > MAX_LISTING_IMAGES) {
    throw new RentalValidationError(`A rental can have at most ${MAX_LISTING_IMAGES} photos.`);
  }
  if (value.length === 0) return [];
  const prefix = uploadedImagePrefix(userId);
  if (!prefix) throw new RentalValidationError('Photo storage is not configured on the server.');
  const seen = new Set();
  return value.map((url, index) => {
    const label = `Photo ${index + 1}`;
    if (typeof url !== 'string' || !url.startsWith(prefix) || !UPLOADED_FILE_NAME.test(url.slice(prefix.length))) {
      throw new RentalValidationError(`${label}: upload the photo with the app before publishing.`);
    }
    if (seen.has(url)) throw new RentalValidationError(`${label} is added twice.`);
    seen.add(url);
    return url;
  });
}

function securityDepositValue(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : null;
  if (text === null || !/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new RentalValidationError('Security deposit must be an amount in LKR with at most 2 decimals.');
  }
  const amount = Number(text);
  if (amount > SECURITY_DEPOSIT_MAX) {
    throw new RentalValidationError(`Security deposit can be at most LKR ${SECURITY_DEPOSIT_MAX.toLocaleString('en-US')}.`);
  }
  return amount === 0 ? null : amount.toFixed(2);
}

function dateOnlyValue(value, label) {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  const date = match ? new Date(`${value}T00:00:00.000Z`) : null;
  if (
    !date ||
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== Number(match[1]) ||
    date.getUTCMonth() + 1 !== Number(match[2]) ||
    date.getUTCDate() !== Number(match[3])
  ) {
    throw new RentalValidationError(`${label} must be a date (YYYY-MM-DD).`);
  }
  return date;
}

const startOfUtcDay = (now) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

/**
 * { availableFrom, availableUntil } (both or neither, inclusive dates) -> the blackout periods that enforce it,
 * half-open like bookings: [today, from) when from is later than today, and [until + 1 day, until + 1 day + 366 days).
 */
function availabilityValue(from, until, now) {
  if ((from === undefined || from === null || from === '') && (until === undefined || until === null || until === '')) {
    return null;
  }
  if (!from || !until) throw new RentalValidationError('Choose both the first and the last available date.');
  const start = dateOnlyValue(from, 'Available from');
  const last = dateOnlyValue(until, 'Available until');
  const today = startOfUtcDay(now);
  if (start < today) throw new RentalValidationError('Available from cannot be in the past.');
  if (last < start) throw new RentalValidationError('Available until must be on or after Available from.');
  if (start.getTime() - today.getTime() > AVAILABILITY_MAX_DAYS_AHEAD * DAY_MS) {
    throw new RentalValidationError(`Available from can be at most ${AVAILABILITY_MAX_DAYS_AHEAD} days from today.`);
  }
  if (last.getTime() - start.getTime() > AVAILABILITY_MAX_SPAN_DAYS * DAY_MS) {
    throw new RentalValidationError('The available period can be at most 2 years.');
  }
  const afterLast = new Date(last.getTime() + DAY_MS);
  const blackouts = [];
  if (start > today) blackouts.push({ startDate: today, endDate: start });
  blackouts.push({ startDate: afterLast, endDate: new Date(afterLast.getTime() + AVAILABILITY_MAX_DAYS_AHEAD * DAY_MS) });
  return { availableFrom: from, availableUntil: until, blackouts, reason: AVAILABILITY_BLACKOUT_REASON };
}

function blockedDatesValue(blockedDates, now) {
  if (blockedDates === undefined || blockedDates === null) return null;
  if (!Array.isArray(blockedDates)) {
    throw new RentalValidationError('blockedDates must be an array of YYYY-MM-DD dates.');
  }
  if (blockedDates.length === 0) return null;
  if (blockedDates.length > AVAILABILITY_MAX_DAYS_AHEAD) {
    throw new RentalValidationError(`You can block at most ${AVAILABILITY_MAX_DAYS_AHEAD} dates at once.`);
  }

  const today = startOfUtcDay(now);
  const maxDate = new Date(today.getTime() + AVAILABILITY_MAX_DAYS_AHEAD * DAY_MS);
  const uniqueDates = new Map();

  for (const raw of blockedDates) {
    const dt = dateOnlyValue(raw, 'Blocked date');
    if (dt < today) continue; // Ignore past dates gracefully
    if (dt > maxDate) {
      throw new RentalValidationError(`Blocked dates must be within ${AVAILABILITY_MAX_DAYS_AHEAD} days from today.`);
    }
    uniqueDates.set(raw, dt);
  }

  const sorted = Array.from(uniqueDates.entries()).sort((a, b) => a[1].getTime() - b[1].getTime());
  if (sorted.length === 0) return null;

  const blackouts = [];
  let rangeStart = sorted[0][1];
  let rangePrev = sorted[0][1];

  for (let i = 1; i < sorted.length; i += 1) {
    const current = sorted[i][1];
    const diffDays = Math.round((current.getTime() - rangePrev.getTime()) / DAY_MS);
    if (diffDays === 1) {
      rangePrev = current;
    } else {
      blackouts.push({ startDate: rangeStart, endDate: new Date(rangePrev.getTime() + DAY_MS) });
      rangeStart = current;
      rangePrev = current;
    }
  }
  blackouts.push({ startDate: rangeStart, endDate: new Date(rangePrev.getTime() + DAY_MS) });

  return {
    blackouts,
    reason: 'Blocked by provider when listing was created',
  };
}

/**
 * Validate the Add Rental extras of a create-rental body
 * @returns {{ images: string[], securityDeposit: string|null, availability: object|null }}
 */
export function validateListingExtras(body, userId, now = new Date()) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const blocked = blockedDatesValue(source.blockedDates, now);
  return {
    images: imagesValue(source.images, userId),
    securityDeposit: securityDepositValue(source.securityDeposit),
    availability: blocked || availabilityValue(source.availableFrom, source.availableUntil, now),
  };
}

// ---------- security deposit (rental_listing_terms) ----------

// After a "table missing" error, skip the terms table for a while (it appears when the migration is applied)
const TERMS_RECHECK_MS = 5 * 60 * 1000;
let termsMissingUntil = 0;

function isTableMissing(error) {
  return error?.code === 'P2021' || error?.code === 'P2022';
}

function termsModel() {
  if (Date.now() < termsMissingUntil) return null;
  return prisma.rentalListingTerms ?? null;
}

/** Test hook */
export function resetTermsCheck() {
  termsMissingUntil = 0;
}

async function guarded(run, fallback) {
  const model = termsModel();
  if (!model) return fallback;
  try {
    return await run(model);
  } catch (error) {
    // The deposit is optional: no failure here may break the details page or a rental that was just created
    if (isTableMissing(error)) {
      termsMissingUntil = Date.now() + TERMS_RECHECK_MS;
    } else {
      console.error('Security deposit lookup failed:', error.message);
    }
    return fallback;
  }
}

/** Whether security deposits can be saved (the terms table exists) */
export async function isSecurityDepositAvailable() {
  return guarded(async (model) => {
    await model.findFirst({ select: { rentalListingId: true } });
    return true;
  }, false);
}

/** Saves a listing's deposit; returns false when the terms table does not exist yet */
export async function saveSecurityDeposit(rentalListingId, securityDeposit) {
  if (securityDeposit === null) return true;
  return guarded(async (model) => {
    await model.upsert({
      where: { rentalListingId },
      update: { securityDeposit },
      create: { rentalListingId, securityDeposit },
    });
    return true;
  }, false);
}

/** A listing's deposit in LKR, or null (none set, or not available yet) */
export async function readSecurityDeposit(rentalListingId) {
  return guarded(async (model) => {
    const row = await model.findUnique({ where: { rentalListingId }, select: { securityDeposit: true } });
    return row ? Number(row.securityDeposit) : null;
  }, null);
}
