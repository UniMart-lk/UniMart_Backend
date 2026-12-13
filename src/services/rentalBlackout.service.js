import prisma from '../config/prisma.js';
import {
  RentalConflictError,
  RentalNotFoundError,
  RentalValidationError,
  findOwnedListing,
} from './rental.service.js';
import { BLOCKING_BOOKING_STATUSES } from './rentalSearch.service.js';

// UNI-306 blackout periods: a provider blocks one physical asset for a period (maintenance, repair, personal use).
// Periods are half-open [startDate, endDate) like bookings, so two periods overlap when
// existing.startDate < new.endDate AND existing.endDate > new.startDate. A period that ends exactly when another
// starts does not overlap it.

const MAX_INT_ID = 2147483647;
export const BLACKOUT_REASON_MAX_LENGTH = 255; // RentalAssetBlackout.reason is VarChar(255)
export const BLACKOUT_MAX_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

// 2026-12-20 (midnight UTC), or an ISO 8601 date-time with a time zone, as the rental search accepts
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

// ---------- validation ----------

function parseId(value, label) {
  const text = typeof value === 'number' ? String(value) : value;
  if (typeof text !== 'string' || !/^\d+$/.test(text) || Number(text) < 1 || Number(text) > MAX_INT_ID) {
    throw new RentalValidationError(`${label} must be a valid positive integer.`);
  }
  return Number(text);
}

/** Listing id from the route */
export const parseListingId = (value) => parseId(value, 'Rental ID');
/** Blackout id from the route */
export const parseBlackoutId = (value) => parseId(value, 'Blackout ID');

/**
 * A date from a request: YYYY-MM-DD (midnight UTC) or an ISO date-time with a time zone
 * @returns {Date}
 */
export function parseBlackoutDate(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new RentalValidationError(`${name} is required.`);
  }
  const text = value.trim();
  const dateOnly = DATE_ONLY_PATTERN.exec(text);
  if (!dateOnly && !DATE_TIME_PATTERN.test(text)) {
    throw new RentalValidationError(`${name} must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.`);
  }
  const date = new Date(dateOnly ? `${text}T00:00:00.000Z` : text);
  const calendarOk =
    !dateOnly ||
    (date.getUTCFullYear() === Number(dateOnly[1]) &&
      date.getUTCMonth() + 1 === Number(dateOnly[2]) &&
      date.getUTCDate() === Number(dateOnly[3]));
  if (Number.isNaN(date.getTime()) || !calendarOk) {
    throw new RentalValidationError(`${name} is not a valid date.`);
  }
  return date;
}

/**
 * Validate a create-blackout body: { assetId, startDate, endDate, reason }
 * @param {*} body
 * @param {Date} [now] - current time (tests pass a fixed clock)
 * @returns {{ assetId: number, startDate: Date, endDate: Date, reason: string }}
 * @throws {RentalValidationError}
 */
export function validateCreateBlackoutInput(body, now = new Date()) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }
  if (body.assetId === undefined || body.assetId === null) {
    throw new RentalValidationError('assetId is required.');
  }
  if (!Number.isInteger(body.assetId)) {
    throw new RentalValidationError('assetId must be a valid positive integer.');
  }
  const assetId = parseId(body.assetId, 'assetId');
  const startDate = parseBlackoutDate(body.startDate, 'startDate');
  const endDate = parseBlackoutDate(body.endDate, 'endDate');
  if (endDate <= startDate) {
    throw new RentalValidationError('endDate must be later than startDate.');
  }
  if (endDate.getTime() - startDate.getTime() > BLACKOUT_MAX_DAYS * DAY_MS) {
    throw new RentalValidationError(`A blackout period can be at most ${BLACKOUT_MAX_DAYS} days.`);
  }
  // A period that is already over blocks nothing; one that started earlier (e.g. a repair under way) is fine
  if (endDate <= now) {
    throw new RentalValidationError('The blackout period has already ended.');
  }

  if (typeof body.reason !== 'string' || !body.reason.trim()) {
    throw new RentalValidationError('reason is required.');
  }
  const reason = body.reason.trim();
  if (Array.from(reason).length > BLACKOUT_REASON_MAX_LENGTH) {
    throw new RentalValidationError(`reason must be ${BLACKOUT_REASON_MAX_LENGTH} characters or fewer.`);
  }

  return { assetId, startDate, endDate, reason };
}

/**
 * Validate the list filters: optional from / to (a period touching [from, to) is returned) and optional assetId
 * @returns {{ from?: Date, to?: Date, assetId?: number }}
 */
export function validateListBlackoutsQuery(query = {}) {
  const value = (name) => {
    const raw = query[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string') throw new RentalValidationError(`${name} must be given once.`);
    return raw.trim() === '' ? undefined : raw.trim();
  };
  const filters = {};
  const from = value('from');
  const to = value('to');
  const assetId = value('assetId');
  if (from !== undefined) filters.from = parseBlackoutDate(from, 'from');
  if (to !== undefined) filters.to = parseBlackoutDate(to, 'to');
  if (filters.from && filters.to && filters.to <= filters.from) {
    throw new RentalValidationError('to must be later than from.');
  }
  if (assetId !== undefined) filters.assetId = parseId(assetId, 'assetId');
  return filters;
}

// ---------- queries ----------

// Periods overlapping [start, end): existing.startDate < end AND existing.endDate > start
const overlapsWhere = (start, end) => ({ startDate: { lt: end }, endDate: { gt: start } });

/**
 * Returns the ids (as a Set) of the given assets that have a blackout period
 * overlapping the half-open window [start, end). Periods that only touch the
 * window (one ends exactly when the other starts) do not overlap.
 *
 * `client` is the Prisma client or a transaction client, so callers such as
 * booking creation can run this inside their own transaction.
 */
export async function findBlackedOutAssetIds(client, assetIds, start, end) {
  if (!Array.isArray(assetIds) || assetIds.length === 0) return new Set();
  const rows = await client.rentalAssetBlackout.findMany({
    where: { rentalAssetId: { in: assetIds }, ...overlapsWhere(start, end) },
    select: { rentalAssetId: true },
  });
  return new Set(rows.map((row) => row.rentalAssetId));
}

const assetSummarySelect = { id: true, assetIdentifier: true, status: true };
const blackoutSelect = {
  id: true,
  rentalAssetId: true,
  startDate: true,
  endDate: true,
  reason: true,
  createdAt: true,
  rentalAsset: { select: assetSummarySelect },
};

function toBlackoutItem(row) {
  const { rentalAsset, ...fields } = row;
  return { ...fields, asset: rentalAsset };
}

const formatPeriod = (start, end) => `${start.toISOString()} to ${end.toISOString()}`;

class RentalBlackoutService {
  /**
   * Block one asset of a listing owned by the provider for a period
   * In one transaction: ownership, the asset belongs to the listing, no overlapping blackout of that asset, no
   * overlapping PENDING/ACCEPTED booking of that asset, then the new blackout.
   * @returns {Object} the created blackout with its asset
   * @throws {RentalNotFoundError} listing missing, or the asset is not one of its assets
   * @throws {RentalForbiddenError} another provider owns the listing
   * @throws {RentalConflictError} an overlapping blackout or booking exists
   */
  async createBlackout(providerId, rentalId, { assetId, startDate, endDate, reason }) {
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only manage blackout dates of your own rental listings.');

      // Looked up within the listing, so an asset of another listing is reported as not found
      const asset = await tx.rentalAsset.findFirst({
        where: { id: assetId, rentalListingId: listing.id },
        select: { id: true },
      });
      if (!asset) {
        throw new RentalNotFoundError(`Asset with ID ${assetId} was not found in rental ${rentalId}.`);
      }

      const overlappingBlackout = await tx.rentalAssetBlackout.findFirst({
        where: { rentalAssetId: asset.id, ...overlapsWhere(startDate, endDate) },
        select: { id: true, startDate: true, endDate: true },
        orderBy: [{ startDate: 'asc' }],
      });
      if (overlappingBlackout) {
        throw new RentalConflictError(
          `This asset already has a blackout period from ${formatPeriod(overlappingBlackout.startDate, overlappingBlackout.endDate)} that overlaps the requested dates.`
        );
      }

      // A blackout never silently overrides a renter's booking; the provider must sort the booking out first
      const overlappingBooking = await tx.rentalBooking.findFirst({
        where: { rentalAssetId: asset.id, status: { in: BLOCKING_BOOKING_STATUSES }, ...overlapsWhere(startDate, endDate) },
        select: { id: true, status: true, startDate: true, endDate: true },
        orderBy: [{ startDate: 'asc' }],
      });
      if (overlappingBooking) {
        throw new RentalConflictError(
          `This asset has a ${overlappingBooking.status.toLowerCase()} booking from ${formatPeriod(overlappingBooking.startDate, overlappingBooking.endDate)} that overlaps the requested dates.`
        );
      }

      const created = await tx.rentalAssetBlackout.create({
        data: { rentalAssetId: asset.id, startDate, endDate, reason },
        select: blackoutSelect,
      });
      return toBlackoutItem(created);
    });
  }

  /**
   * Blackout periods of a listing owned by the provider (one query), oldest start first
   * @param {{ from?: Date, to?: Date, assetId?: number }} filters
   * An assetId that is not one of the listing's assets simply matches nothing.
   * @throws {RentalNotFoundError} listing missing
   * @throws {RentalForbiddenError} another provider owns the listing
   */
  async listBlackouts(providerId, rentalId, filters = {}) {
    const listing = await findOwnedListing(prisma, providerId, rentalId, 'You can only manage blackout dates of your own rental listings.');

    const where = { rentalAsset: { is: { rentalListingId: listing.id } } };
    if (filters.assetId !== undefined) where.rentalAssetId = filters.assetId;
    if (filters.from) where.endDate = { gt: filters.from };
    if (filters.to) where.startDate = { lt: filters.to };

    const rows = await prisma.rentalAssetBlackout.findMany({
      where,
      select: blackoutSelect,
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
    });
    return {
      listingId: listing.id,
      ...(filters.from && { from: filters.from.toISOString() }),
      ...(filters.to && { to: filters.to.toISOString() }),
      ...(filters.assetId !== undefined && { assetId: filters.assetId }),
      blackouts: rows.map(toBlackoutItem),
    };
  }

  /**
   * Remove a blackout period of an asset under a listing owned by the provider
   * @returns {Object} the deleted blackout with its asset
   * @throws {RentalNotFoundError} listing missing, or the blackout does not belong to one of its assets
   * @throws {RentalForbiddenError} another provider owns the listing
   */
  async deleteBlackout(providerId, rentalId, blackoutId) {
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only manage blackout dates of your own rental listings.');

      // Looked up within the listing, so a blackout of another listing is reported as not found
      const blackout = await tx.rentalAssetBlackout.findFirst({
        where: { id: blackoutId, rentalAsset: { is: { rentalListingId: listing.id } } },
        select: { id: true },
      });
      if (!blackout) {
        throw new RentalNotFoundError(`Blackout with ID ${blackoutId} was not found in rental ${rentalId}.`);
      }

      const deleted = await tx.rentalAssetBlackout.delete({
        where: { id: blackout.id },
        select: blackoutSelect,
      });
      return toBlackoutItem(deleted);
    });
  }
}

export default new RentalBlackoutService();
