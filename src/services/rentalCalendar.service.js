import prisma from '../config/prisma.js';
import { RentalForbiddenError, RentalNotFoundError, RentalValidationError } from './rental.service.js';
import { BLOCKING_BOOKING_STATUSES } from './rentalSearch.service.js';

// UNI-306 provider availability calendar: day-by-day availability of a listing's physical assets for one month.
// Availability uses the same rules as booking creation and rental search: a PENDING or ACCEPTED booking, or a
// blackout period, holds an asset for every day it overlaps, with the half-open [startDate, endDate) convention.

export const MIN_YEAR = 2000;
export const MAX_YEAR = 2100;
export const DEFAULT_TIME_ZONE = 'UTC';
const MAX_INT_ID = 2147483647;

// Day status: what the listing can offer that day
export const DAY_STATUS = {
  AVAILABLE: 'AVAILABLE', // every unit can be rented
  PARTIALLY_AVAILABLE: 'PARTIALLY_AVAILABLE', // some units free, others booked / blacked out / unavailable by status
  BOOKED: 'BOOKED', // no unit free: all held by bookings
  BLACKOUT: 'BLACKOUT', // no unit free: all in provider blackout periods
  UNAVAILABLE: 'UNAVAILABLE', // no unit free, for mixed reasons or because of the units' status
};

// Asset statuses other than AVAILABLE. None of them can be booked on any date (booking creation and search only use
// AVAILABLE assets), and none is linked to booking dates: RENTED is set by hand by the provider, like the others.
export const UNAVAILABLE_ASSET_STATUSES = ['RENTED', 'MAINTENANCE', 'RETIRED'];

// ---------- validation ----------

function single(query, name) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new RentalValidationError(`${name} must be given once.`);
  const text = value.trim();
  return text === '' ? undefined : text;
}

function requiredWholeNumber(query, name, min, max) {
  const text = single(query, name);
  if (text === undefined) throw new RentalValidationError(`${name} is required.`);
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new RentalValidationError(`${name} must be a whole number between ${min} and ${max}.`);
  }
  return Number(text);
}

/** True when the runtime knows the IANA time zone (e.g. 'Asia/Colombo', 'UTC') */
export function isValidTimeZone(timeZone) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate the calendar request
 * @param {string} idParam - req.params.id
 * @param {object} query - req.query: month (1-12), year, optional timeZone (IANA name; days run from local midnight)
 * @returns {{ rentalId: number, month: number, year: number, timeZone: string }}
 * @throws {RentalValidationError}
 */
export function validateCalendarRequest(idParam, query = {}) {
  if (typeof idParam !== 'string' || !/^\d+$/.test(idParam) || Number(idParam) < 1 || Number(idParam) > MAX_INT_ID) {
    throw new RentalValidationError('Rental ID must be a valid positive integer.');
  }
  const month = requiredWholeNumber(query, 'month', 1, 12);
  const year = requiredWholeNumber(query, 'year', MIN_YEAR, MAX_YEAR);
  const timeZone = single(query, 'timeZone') ?? DEFAULT_TIME_ZONE;
  if (!isValidTimeZone(timeZone)) {
    throw new RentalValidationError('timeZone must be a valid IANA time zone, e.g. Asia/Colombo.');
  }
  return { rentalId: Number(idParam), month, year, timeZone };
}

// ---------- days in a time zone ----------

// One formatter per time zone, reused: creating an Intl.DateTimeFormat is far slower than using one, and a month
// needs over a hundred offset lookups. Formatters hold no per-call state, so reuse cannot change a result.
// Only validated zone names reach this; the cache is cleared if it ever grows past the limit.
const wallClockFormatters = new Map();
const WALL_CLOCK_FORMATTER_LIMIT = 100;

function wallClockFormatter(timeZone) {
  let formatter = wallClockFormatters.get(timeZone);
  if (!formatter) {
    if (wallClockFormatters.size >= WALL_CLOCK_FORMATTER_LIMIT) wallClockFormatters.clear();
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    wallClockFormatters.set(timeZone, formatter);
  }
  return formatter;
}

// Offset (ms) of `timeZone` from UTC at the given instant
function timeZoneOffsetMs(instantMs, timeZone) {
  const parts = Object.fromEntries(
    wallClockFormatter(timeZone)
      .formatToParts(new Date(instantMs))
      .map((part) => [part.type, part.value])
  );
  const wallClockAsUtc = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second));
  return wallClockAsUtc - Math.floor(instantMs / 1000) * 1000;
}

/**
 * The UTC instant of local midnight starting a calendar day in `timeZone` (month may overflow, e.g. 13 = next January)
 * @returns {number} milliseconds since the epoch
 */
export function localMidnightUtc(year, month, day, timeZone) {
  const wall = Date.UTC(year, month - 1, day);
  // Two passes settle the offset, including days when the zone changes its offset
  const first = wall - timeZoneOffsetMs(wall, timeZone);
  return wall - timeZoneOffsetMs(first, timeZone);
}

/**
 * Every day of the month as a half-open [start, end) UTC interval, plus the whole month's interval
 */
export function monthDays(year, month, timeZone) {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const days = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    days.push({
      date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
      start: localMidnightUtc(year, month, day, timeZone),
      end: localMidnightUtc(year, month, day + 1, timeZone),
    });
  }
  return { days, start: days[0].start, end: days[days.length - 1].end };
}

// ---------- availability ----------

// Periods overlapping [start, end): existing.startDate < end AND existing.endDate > start
const overlapsWhere = (start, end) => ({ startDate: { lt: new Date(end) }, endDate: { gt: new Date(start) } });
const overlaps = (period, start, end) => period.startDate.getTime() < end && period.endDate.getTime() > start;

function calendarSelect(monthStart, monthEnd) {
  const periodSelect = { id: true, startDate: true, endDate: true };
  const blockingBookings = { status: { in: BLOCKING_BOOKING_STATUSES }, ...overlapsWhere(monthStart, monthEnd) };
  return {
    id: true,
    providerId: true,
    status: true,
    assets: {
      select: {
        id: true,
        assetIdentifier: true,
        status: true,
        // Only periods touching the requested month
        bookings: { where: blockingBookings, select: { ...periodSelect, status: true } },
        blackouts: { where: overlapsWhere(monthStart, monthEnd), select: { ...periodSelect, reason: true } },
      },
      orderBy: [{ id: 'asc' }],
    },
    // A listing without asset records is one rentable unit (as in booking creation and search): its own bookings count.
    // Bookings with an asset are already read through that asset.
    bookings: { where: { ...blockingBookings, rentalAssetId: null }, select: { ...periodSelect, status: true } },
  };
}

/**
 * Status of a day from its unit counts (each unit is in exactly one group)
 */
export function dayStatus({ totalAssets, availableAssets, bookedAssets, blackoutAssets }) {
  if (totalAssets > 0 && availableAssets === totalAssets) return DAY_STATUS.AVAILABLE;
  if (availableAssets > 0) return DAY_STATUS.PARTIALLY_AVAILABLE;
  if (totalAssets > 0 && bookedAssets === totalAssets) return DAY_STATUS.BOOKED;
  if (totalAssets > 0 && blackoutAssets === totalAssets) return DAY_STATUS.BLACKOUT;
  return DAY_STATUS.UNAVAILABLE;
}

/**
 * Day-by-day availability of the listing's units. For each day and unit, the first matching reason wins:
 * unavailable by status (the asset's status is not AVAILABLE: RENTED, MAINTENANCE or RETIRED, on every day), then
 * booked, then blackout, otherwise available. So the four counts always add up to totalAssets, and
 * assetStatusCounts breaks statusUnavailableAssets down by status.
 * @param {object} listing - the result of calendarSelect
 * @param {{ start: number, end: number, date: string }[]} days
 */
export function buildCalendarDays(listing, days) {
  const units =
    listing.assets.length > 0
      ? listing.assets.map((asset) => ({ id: asset.id, status: asset.status, bookings: asset.bookings, blackouts: asset.blackouts }))
      : [{ id: null, status: 'AVAILABLE', bookings: listing.bookings, blackouts: [] }];

  return days.map(({ date, start, end }) => {
    const counts = { availableAssets: 0, bookedAssets: 0, blackoutAssets: 0, statusUnavailableAssets: 0 };
    const assetStatusCounts = Object.fromEntries(UNAVAILABLE_ASSET_STATUSES.map((status) => [status, 0]));
    const bookedAssetIds = [];
    const blackoutAssetIds = [];
    for (const unit of units) {
      if (unit.status !== 'AVAILABLE') {
        counts.statusUnavailableAssets += 1;
        // An unexpected status still makes the unit unavailable; it is only missing from the breakdown
        if (unit.status in assetStatusCounts) assetStatusCounts[unit.status] += 1;
      } else if (unit.bookings.some((booking) => overlaps(booking, start, end))) {
        counts.bookedAssets += 1;
        if (unit.id !== null) bookedAssetIds.push(unit.id);
      } else if (unit.blackouts.some((blackout) => overlaps(blackout, start, end))) {
        counts.blackoutAssets += 1;
        blackoutAssetIds.push(unit.id);
      } else {
        counts.availableAssets += 1;
      }
    }
    const totalAssets = units.length;
    return {
      date,
      status: dayStatus({ totalAssets, ...counts }),
      totalAssets,
      ...counts,
      assetStatusCounts,
      bookedAssetIds,
      blackoutAssetIds,
    };
  });
}

class RentalCalendarService {
  /**
   * Monthly availability calendar of a listing for its owner
   * Fetch the listing and its periods, plus approvals for booked listings.
   * Days are then computed in memory (no query per day).
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {{ rentalId: number, month: number, year: number, timeZone: string }} request
   * @throws {RentalNotFoundError} when the listing does not exist
   * @throws {RentalForbiddenError} when another provider owns it
   */
  async getAvailabilityCalendar(providerId, { rentalId, month, year, timeZone }) {
    const { days, start, end } = monthDays(year, month, timeZone);
    const listing = await prisma.rentalListing.findUnique({
      where: { id: rentalId },
      select: calendarSelect(start, end),
    });
    if (!listing) {
      throw new RentalNotFoundError(`Rental with ID ${rentalId} was not found.`);
    }
    if (listing.providerId !== providerId) {
      throw new RentalForbiddenError('You can only view the calendar of your own rental listings.');
    }

    const calendar = await bookingDays(listing, days);
    const period = (p) => ({ id: p.id, startDate: p.startDate.toISOString(), endDate: p.endDate.toISOString() });
    return {
      listingId: listing.id,
      month,
      year,
      timeZone,
      monthStart: new Date(start).toISOString(),
      monthEnd: new Date(end).toISOString(),
      // ASSETS: units are the listing's assets; LISTING: no asset records, the listing is one unit
      unitTracking: listing.assets.length > 0 ? 'ASSETS' : 'LISTING',
      totalAssets: listing.assets.length > 0 ? listing.assets.length : 1,
      assets: listing.assets.map((asset) => ({ id: asset.id, assetIdentifier: asset.assetIdentifier, status: asset.status })),
      days: calendar,
      // Periods touching the month, for showing and (later) managing them; no renter details
      bookings: [
        ...listing.assets.flatMap((asset) => asset.bookings.map((b) => ({ ...period(b), rentalAssetId: asset.id, status: b.status }))),
        ...listing.bookings.map((b) => ({ ...period(b), rentalAssetId: null, status: b.status })),
      ].sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id - b.id),
      blackouts: listing.assets
        .flatMap((asset) => asset.blackouts.map((b) => ({ ...period(b), rentalAssetId: asset.id, reason: b.reason })))
        .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.id - b.id),
    };
  }

  /**
   * Monthly availability of an ACTIVE listing for renters (no sign-in), shown on the rental details screen.
   * Same day computation as the owner's calendar, but only how many units are free each day: no unit names, no
   * booking or blackout periods and no reasons, so nothing about other renters or the provider's plans is revealed.
   * @param {{ rentalId: number, month: number, year: number, timeZone: string }} request
   * @throws {RentalNotFoundError} when the listing does not exist or is not ACTIVE
   */
  async getPublicAvailability({ rentalId, month, year, timeZone }) {
    const { days, start, end } = monthDays(year, month, timeZone);
    const listing = await prisma.rentalListing.findFirst({
      where: { id: rentalId, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: calendarSelect(start, end),
    });
    if (!listing) {
      throw new RentalNotFoundError(`Rental with ID ${rentalId} was not found.`);
    }

    return {
      listingId: listing.id,
      month,
      year,
      timeZone,
      monthStart: new Date(start).toISOString(),
      monthEnd: new Date(end).toISOString(),
      totalAssets: listing.assets.length > 0 ? listing.assets.length : 1,
      days: (await bookingDays(listing, days)).map((day) => ({
        date: day.date,
        available: day.availableAssets > 0,
        availableAssets: day.availableAssets,
        totalAssets: day.totalAssets,
      })),
    };
  }
}

export default new RentalCalendarService();

// A confirmed request reserves the listing immediately, even for a later pickup.
// Keep the actual booking dates unchanged for the receipt and rental agreement.
async function bookingDays(listing, days) {
  const calendar = buildCalendarDays(listing, days);
  if (listing.status !== 'BOOKED') return calendar;
  const approved = await prisma.rentalBooking.findMany({
    where: { rentalListingId: listing.id, status: 'ACCEPTED' },
    select: { approvedAt: true, updatedAt: true, startDate: true, endDate: true },
  });
  return calendar.map((day, index) => {
    const { start, end } = days[index];
    const reserved = approved.some(b => {
      const approvedAt = b.approvedAt ?? b.updatedAt;
      return (approvedAt >= start && approvedAt < end) || overlaps(b, start, end);
    });
    if (!reserved) return day;
    return {
      ...day, status: DAY_STATUS.BOOKED,
      bookedAssets: day.bookedAssets + day.availableAssets,
      bookedAssetIds: listing.assets.filter(a => a.status === 'AVAILABLE' && !day.blackoutAssetIds.includes(a.id)).map(a => a.id),
      availableAssets: 0,
    };
  });
}
