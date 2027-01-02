import prisma from '../config/prisma.js';
import { RentalValidationError } from './rental.service.js';

// UNI-305 rental search: filters, asset-level date availability, and a transparent rule-based ranking.
// Price is only ever the listing's own rentalPrice: there is no bidding, offer or negotiation input of any kind.

// ---------- enum values (prisma/schema.prisma) ----------
const ITEM_TYPES = ['VEHICLE', 'EQUIPMENT', 'OTHER'];
const VEHICLE_TYPES = ['MOTORCYCLE', 'CAR', 'THREE_WHEELER', 'BICYCLE'];
const EQUIPMENT_TYPES = ['CAMPING', 'SPORTS', 'EVENT', 'ACADEMIC', 'OTHER'];

// Booking statuses that hold an asset, as in the booking module (booking.service.js on the booking branch):
// PENDING and ACCEPTED block; REJECTED, CANCELLED and COMPLETED do not
export const BLOCKING_BOOKING_STATUSES = ['PENDING', 'ACCEPTED'];

export const SORT_OPTIONS = ['relevance', 'price', 'rating', 'distance', 'availability'];
const SORT_ORDERS = ['asc', 'desc'];

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50; // same maximum as the rental feed
const MAX_PAGE = 10000;
const MAX_INT_ID = 2147483647;
const MAX_PRICE = 99999999.99; // RentalListing.rentalPrice is Decimal(10, 2)
const MAX_RANGE_DAYS = 365;
const DAY_MS = 24 * 60 * 60 * 1000;
// Same clock-drift allowance as booking creation (booking.service.js): a start up to 5 minutes ago is still accepted
export const PAST_START_GRACE_MS = 5 * 60 * 1000;
// A date-only start may be at most this many UTC calendar days before today (somewhere it is still that day)
export const DATE_ONLY_PAST_DAYS = 1;
const PAST_START_MESSAGE = 'Start date cannot be in the past.'; // booking creation's message

// 2026-10-01, or a full ISO 8601 date-time with a time zone (2026-10-01T09:00:00Z / +05:30), as the app sends bookings
const DATE_ONLY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
// Keyword search (q): at most this many characters and words; every word must match some searchable field
export const KEYWORD_MAX_LENGTH = 100;
export const KEYWORD_MAX_TERMS = 5;
// Enum labels are matched only for words of at least this length (so "a" does not match "camping")
const ENUM_MATCH_MIN_LENGTH = 3;
// Plain decimal numbers only: Number() alone would accept '', ' ', '0x10', '1e3' or 'Infinity'
const NUMBER_PATTERN = /^-?\d+(\.\d+)?$/;

// ---------- ranking (see the weights and their reasons in the report / README of this task) ----------
// Each factor is a score from 0 (worst) to 1 (best); the relevance score is their weighted sum.
export const RANKING_WEIGHTS = {
  // No user location: the three factors of the user story
  standard: { availability: 0.35, rating: 0.35, price: 0.3 },
  // With a valid user location, distance (SRS 3.9.7) takes a share from each of them
  withDistance: { availability: 0.3, rating: 0.3, price: 0.25, distance: 0.15 },
};
// Bookable units that count towards the availability score; more free units beyond this add nothing,
// so a large fleet is not ranked above a single free unit by size alone
export const AVAILABILITY_CAP = 3;
// Rating: Bayesian average with a neutral prior (mid-scale 3.0 worth 5 reviews), so one 5-star review does not
// outrank a provider with many 4.8-star reviews, and an unrated provider is treated as average, not as 0 stars
export const RATING_PRIOR_MEAN = 3;
export const RATING_PRIOR_WEIGHT = 5;
// Distance: 1 at the user's location, 0.5 at 5 km, approaching 0 far away; unknown distance is neutral (0.5)
export const DISTANCE_HALF_SCORE_KM = 5;
const NEUTRAL_SCORE = 0.5;
const EARTH_RADIUS_KM = 6371;

// ---------- query validation ----------

// A single query value as a trimmed string; repeated parameters (?a=1&a=2) arrive as arrays and are rejected
function single(query, name) {
  const value = query[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new RentalValidationError(`${name} must be given once.`);
  }
  const text = value.trim();
  return text === '' ? undefined : text;
}

function parseNumber(text, name) {
  if (!NUMBER_PATTERN.test(text)) {
    throw new RentalValidationError(`${name} must be a number.`);
  }
  return Number(text);
}

function parseWholeNumber(text, name, min, max) {
  if (!/^\d+$/.test(text) || Number(text) < min || Number(text) > max) {
    throw new RentalValidationError(`${name} must be a whole number between ${min} and ${max}.`);
  }
  return Number(text);
}

function parseEnum(text, allowed, name) {
  const value = text.toUpperCase();
  if (!allowed.includes(value)) {
    throw new RentalValidationError(`${name} must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

// Returns { date, dateOnly }: dateOnly tells a calendar day (YYYY-MM-DD) from an exact date-time
function parseDate(text, name) {
  const dateOnly = DATE_ONLY_PATTERN.exec(text);
  if (!dateOnly && !DATE_TIME_PATTERN.test(text)) {
    throw new RentalValidationError(`${name} must be a date (YYYY-MM-DD) or an ISO 8601 date-time with a time zone.`);
  }
  // A date alone is midnight UTC, the same instant new Date('YYYY-MM-DD') gives the booking module
  const date = new Date(dateOnly ? `${text}T00:00:00.000Z` : text);
  const calendarOk =
    !dateOnly ||
    (date.getUTCFullYear() === Number(dateOnly[1]) &&
      date.getUTCMonth() + 1 === Number(dateOnly[2]) &&
      date.getUTCDate() === Number(dateOnly[3]));
  if (Number.isNaN(date.getTime()) || !calendarOk) {
    throw new RentalValidationError(`${name} is not a valid date.`);
  }
  return { date, dateOnly: Boolean(dateOnly) };
}

// Midnight UTC of the calendar day containing `date`
const utcMidnight = (date) => Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

/**
 * Validate and normalise the search query string
 * @param {object} query - req.query
 * @param {Date} [now] - current time (tests pass a fixed clock)
 * @returns {object} clean search options for searchRentals
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateSearchQuery(query = {}, now = new Date()) {
  const options = { page: 1, limit: DEFAULT_LIMIT, sortBy: 'relevance', order: null };

  // Dates: both or neither; half-open period [startDate, endDate) like bookings
  const startText = single(query, 'startDate');
  const endText = single(query, 'endDate');
  if ((startText === undefined) !== (endText === undefined)) {
    throw new RentalValidationError('startDate and endDate must be given together.');
  }
  if (startText !== undefined) {
    const start = parseDate(startText, 'startDate');
    const { date: endDate } = parseDate(endText, 'endDate');
    const startDate = start.date;
    const nowMs = now.getTime();
    if (startDate >= endDate) {
      throw new RentalValidationError('startDate must be before endDate.');
    }
    if (endDate.getTime() - startDate.getTime() > MAX_RANGE_DAYS * DAY_MS) {
      throw new RentalValidationError(`The rental period can be at most ${MAX_RANGE_DAYS} days.`);
    }
    if (endDate.getTime() <= nowMs) {
      throw new RentalValidationError('The requested rental period has already ended.');
    }

    let checkedStart = startDate;
    if (start.dateOnly) {
      // A calendar day means "from that day on". It may be up to one UTC day before today (it is still that day in
      // some time zones); the part already over is not checked, so the availability start becomes now at the
      // earliest. A booking can then start now and covers exactly the period that was checked.
      if (startDate.getTime() < utcMidnight(now) - DATE_ONLY_PAST_DAYS * DAY_MS) {
        throw new RentalValidationError(PAST_START_MESSAGE);
      }
      if (startDate.getTime() < nowMs) {
        checkedStart = new Date(nowMs);
      }
    } else if (startDate.getTime() < nowMs - PAST_START_GRACE_MS) {
      // An exact start is held to the booking creation rule: at most 5 minutes in the past
      throw new RentalValidationError(PAST_START_MESSAGE);
    }

    options.dateRange = {
      startDate: checkedStart,
      endDate,
      // True when a date-only start was moved to the current time
      startClampedToNow: checkedStart !== startDate,
    };
  }

  // Type filters; a vehicle or equipment type implies the matching listing type
  const typeText = single(query, 'type');
  const vehicleText = single(query, 'vehicleType');
  const equipmentText = single(query, 'equipmentType');
  if (typeText !== undefined) options.type = parseEnum(typeText, ITEM_TYPES, 'type');
  if (vehicleText !== undefined) options.vehicleType = parseEnum(vehicleText, VEHICLE_TYPES, 'vehicleType');
  if (equipmentText !== undefined) options.equipmentType = parseEnum(equipmentText, EQUIPMENT_TYPES, 'equipmentType');
  if (options.vehicleType && options.equipmentType) {
    throw new RentalValidationError('vehicleType and equipmentType cannot be used together.');
  }
  if (options.vehicleType && options.type && options.type !== 'VEHICLE') {
    throw new RentalValidationError('vehicleType can only be used with type VEHICLE.');
  }
  if (options.equipmentType && options.type && options.type !== 'EQUIPMENT') {
    throw new RentalValidationError('equipmentType can only be used with type EQUIPMENT.');
  }

  const categoryText = single(query, 'categoryId');
  if (categoryText !== undefined) {
    if (!/^\d+$/.test(categoryText) || Number(categoryText) < 1 || Number(categoryText) > MAX_INT_ID) {
      throw new RentalValidationError('categoryId must be a positive whole number.');
    }
    options.categoryId = Number(categoryText);
  }

  // Price range on the listing's own rentalPrice
  for (const name of ['minPrice', 'maxPrice']) {
    const text = single(query, name);
    if (text === undefined) continue;
    const value = parseNumber(text, name);
    if (value < 0 || value > MAX_PRICE) {
      throw new RentalValidationError(`${name} must be between 0 and ${MAX_PRICE}.`);
    }
    options[name] = value;
  }
  if (options.minPrice !== undefined && options.maxPrice !== undefined && options.minPrice > options.maxPrice) {
    throw new RentalValidationError('minPrice cannot be greater than maxPrice.');
  }

  const minRatingText = single(query, 'minRating');
  if (minRatingText !== undefined) {
    const minRating = parseNumber(minRatingText, 'minRating');
    if (minRating < 0 || minRating > 5) {
      throw new RentalValidationError('minRating must be between 0 and 5.');
    }
    options.minRating = minRating;
  }

  // User location: both or neither
  const latText = single(query, 'latitude');
  const lngText = single(query, 'longitude');
  if ((latText === undefined) !== (lngText === undefined)) {
    throw new RentalValidationError('latitude and longitude must be given together.');
  }
  if (latText !== undefined) {
    const latitude = parseNumber(latText, 'latitude');
    const longitude = parseNumber(lngText, 'longitude');
    if (latitude < -90 || latitude > 90) throw new RentalValidationError('latitude must be between -90 and 90.');
    if (longitude < -180 || longitude > 180) throw new RentalValidationError('longitude must be between -180 and 180.');
    options.location = { latitude, longitude };
  }

  const sortText = single(query, 'sortBy');
  if (sortText !== undefined) {
    const sortBy = sortText.toLowerCase();
    if (!SORT_OPTIONS.includes(sortBy)) {
      throw new RentalValidationError(`sortBy must be one of: ${SORT_OPTIONS.join(', ')}.`);
    }
    options.sortBy = sortBy;
  }
  if (options.sortBy === 'distance' && !options.location) {
    throw new RentalValidationError('Sorting by distance needs latitude and longitude.');
  }

  const orderText = single(query, 'order');
  if (orderText !== undefined) {
    const order = orderText.toLowerCase();
    if (!SORT_ORDERS.includes(order)) {
      throw new RentalValidationError('order must be asc or desc.');
    }
    if (options.sortBy !== 'price') {
      throw new RentalValidationError('order can only be used with sortBy=price.');
    }
    options.order = order;
  }

  // Keyword: trimmed; empty or whitespace-only behaves as if q was not given
  const keyword = single(query, 'q');
  if (keyword !== undefined) {
    if (Array.from(keyword).length > KEYWORD_MAX_LENGTH) {
      throw new RentalValidationError(`q must be ${KEYWORD_MAX_LENGTH} characters or fewer.`);
    }
    const terms = toKeywordTerms(keyword);
    if (terms.length > KEYWORD_MAX_TERMS) {
      throw new RentalValidationError(`q can have at most ${KEYWORD_MAX_TERMS} words.`);
    }
    if (terms.length > 0) {
      options.keyword = { text: keyword, terms };
    }
  }

  const pageText = single(query, 'page');
  const limitText = single(query, 'limit');
  if (pageText !== undefined) options.page = parseWholeNumber(pageText, 'page', 1, MAX_PAGE);
  if (limitText !== undefined) options.limit = parseWholeNumber(limitText, 'limit', 1, MAX_LIMIT);

  return options;
}

// ---------- database query ----------

// A provider blackout period overlapping the requested period (half-open, like bookings and rentalBlackout.service.js)
function overlappingBlackoutWhere(dateRange) {
  return {
    startDate: { lt: dateRange.endDate },
    endDate: { gt: dateRange.startDate },
  };
}

// An asset that can be rented: status AVAILABLE and, for a requested period, no PENDING/ACCEPTED booking and no
// provider blackout overlapping it (the availability calendar and booking checks treat blackouts the same way).
// Overlap is strict (existingStart < requestedEnd AND existingEnd > requestedStart), as in the booking module,
// so a booking or blackout ending exactly when the requested period starts does not conflict.
export function bookableAssetWhere(dateRange) {
  return {
    status: 'AVAILABLE',
    ...(dateRange && {
      bookings: { none: blockingBookingWhere(dateRange) },
      blackouts: { none: overlappingBlackoutWhere(dateRange) },
    }),
  };
}

// ---------- keyword search ----------

/**
 * Words of a keyword, for matching. LIKE wildcards (% and _) and backslashes are removed, so a keyword can never
 * widen the match beyond its own text; duplicates are dropped (case-insensitively).
 * @param {string} keyword - trimmed q
 * @returns {string[]}
 */
export function toKeywordTerms(keyword) {
  const seen = new Set();
  return keyword
    .replace(/[%_\\]/g, ' ')
    .split(/\s+/)
    .filter((term) => {
      const key = term.toLowerCase();
      if (!term || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

// Readable label of an enum value: THREE_WHEELER -> "three wheeler"
const enumLabel = (value) => value.toLowerCase().replace(/_/g, ' ');

/**
 * Enum values a keyword word refers to: the label contains the word ("motor" -> MOTORCYCLE), or the word starts with
 * the label (plurals: "cars" -> CAR, "motorcycles" -> MOTORCYCLE). Hyphens count as spaces ("three-wheeler").
 * @returns {string[]} matching enum values (may be empty)
 */
export function matchEnumValues(term, values) {
  const word = term.toLowerCase().replace(/-/g, ' ');
  if (Array.from(word).length < ENUM_MATCH_MIN_LENGTH) return [];
  return values.filter((value) => {
    const label = enumLabel(value);
    return label.includes(word) || word.startsWith(label);
  });
}

/**
 * Prisma filter for one keyword word: it must appear in at least one searchable field. Text fields use contains,
 * which is case-insensitive here because every table uses the utf8mb4_unicode_ci collation (Prisma's
 * mode: 'insensitive' is not available for MySQL).
 */
export function keywordTermWhere(term) {
  const contains = { contains: term };
  const vehicleTypes = matchEnumValues(term, VEHICLE_TYPES);
  const equipmentTypes = matchEnumValues(term, EQUIPMENT_TYPES);
  return {
    OR: [
      { title: contains },
      { description: contains },
      { category: { is: { name: contains } } },
      { vehicleDetail: { is: { makeModel: contains } } },
      { vehicleDetail: { is: { specifications: contains } } },
      { equipmentDetail: { is: { specifications: contains } } },
      ...(vehicleTypes.length > 0 ? [{ vehicleDetail: { is: { vehicleType: { in: vehicleTypes } } } }] : []),
      ...(equipmentTypes.length > 0 ? [{ equipmentDetail: { is: { equipmentType: { in: equipmentTypes } } } }] : []),
    ],
  };
}

// A PENDING/ACCEPTED booking overlapping the requested period (same rule as for assets)
function blockingBookingWhere(dateRange) {
  return {
    status: { in: BLOCKING_BOOKING_STATUSES },
    startDate: { lt: dateRange.endDate },
    endDate: { gt: dateRange.startDate },
  };
}

// Filters applied by the database. ACTIVE listings match when they can be rented for the request:
// - a listing with asset records needs at least one bookable asset;
// - a listing with no asset records at all is one rentable unit, as in the booking module (its "listing without
//   explicit assets" case): it matches unless a blocking booking of the listing overlaps the requested period.
// A listing whose assets all exist but none is AVAILABLE (under maintenance, retired, marked rented) does not match.
export function buildSearchWhere(options) {
  const where = {
    status: options.dateRange ? 'ACTIVE' : { in: ['ACTIVE', 'BOOKED'] },
    OR: [
      { assets: { some: bookableAssetWhere(options.dateRange) } },
      {
        assets: { none: {} },
        ...(options.dateRange && { bookings: { none: blockingBookingWhere(options.dateRange) } }),
      },
    ],
  };
  // Manually booked listings remain visible when browsing without a date range.
  if (!options.dateRange) where.OR.push({ status: 'BOOKED' });
  const itemType = options.type ?? (options.vehicleType ? 'VEHICLE' : options.equipmentType ? 'EQUIPMENT' : undefined);
  if (itemType) where.itemType = itemType;
  if (options.categoryId !== undefined) where.categoryId = options.categoryId;
  if (options.vehicleType) where.vehicleDetail = { is: { vehicleType: options.vehicleType } };
  if (options.equipmentType) where.equipmentDetail = { is: { equipmentType: options.equipmentType } };
  if (options.minPrice !== undefined || options.maxPrice !== undefined) {
    where.rentalPrice = {
      ...(options.minPrice !== undefined && { gte: String(options.minPrice) }),
      ...(options.maxPrice !== undefined && { lte: String(options.maxPrice) }),
    };
  }
  // A minimum rating needs a real rating: unrated providers (no reviews yet, stored as 0.00) are left out.
  // minRating 0 means no rating filter.
  if (options.minRating) {
    where.provider = { is: { totalReviews: { gt: 0 }, overallRating: { gte: String(options.minRating) } } };
  }
  // Keyword: a filter combined with everything above (status, availability and the other filters still apply);
  // it does not change ranking
  if (options.keyword) {
    where.AND = options.keyword.terms.map(keywordTermWhere);
  }
  return where;
}

// Only what ranking needs, for every matching listing: bookable assets are counted by the database (no asset rows
// are loaded), and pickup coordinates are only read when the user's location is known
function candidateSelect(options) {
  return {
    id: true,
    status: true,
    rentalPrice: true,
    rentalPeriod: true,
    provider: { select: { overallRating: true, totalReviews: true } },
    ...(options.location && { vehicleDetail: { select: { latitude: true, longitude: true } } }),
    _count: { select: { assets: { where: bookableAssetWhere(options.dateRange) } } },
  };
}

// What a search result shows (feed card fields plus category, public provider summary and equipment pickup name)
const resultSelect = {
  id: true,
  title: true,
  rentalPrice: true,
  rentalPeriod: true,
  itemType: true,
  condition: true,
  status: true,
  images: {
    select: { imageUrl: true },
    orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
    take: 1,
  },
  category: { select: { id: true, name: true, slug: true } },
  provider: { select: { id: true, displayName: true, providerType: true, overallRating: true, totalReviews: true } },
  vehicleDetail: {
    select: { vehicleType: true, makeModel: true, pickupLocationName: true, latitude: true, longitude: true },
  },
  equipmentDetail: { select: { equipmentType: true, pickupLocationName: true } },
  // Every asset record, whatever its status (display only; the ranking used the bookable count)
  _count: { select: { assets: true } },
};

// ---------- ranking ----------

const finite = (value) => (Number.isFinite(value) ? value : null);

/**
 * Great-circle distance in km (haversine)
 * @returns {number|null} null when either point is missing or invalid
 */
export function distanceKm(from, to) {
  const values = [from?.latitude, from?.longitude, to?.latitude, to?.longitude].map(Number);
  if (from == null || to == null || values.some((v) => !Number.isFinite(v))) return null;
  const [lat1, lng1, lat2, lng2] = values.map((v) => (v * Math.PI) / 180);
  const a = Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin((lng2 - lng1) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Rating score 0-1 from the stored provider rating (Bayesian average, unrated = neutral) */
export function ratingScore(overallRating, totalReviews) {
  const reviews = Number.isInteger(totalReviews) && totalReviews > 0 ? totalReviews : 0;
  const rating = finite(Number(overallRating));
  const average =
    reviews > 0 && rating !== null
      ? (RATING_PRIOR_MEAN * RATING_PRIOR_WEIGHT + Math.min(5, Math.max(0, rating)) * reviews) / (RATING_PRIOR_WEIGHT + reviews)
      : RATING_PRIOR_MEAN;
  return average / 5;
}

/** Availability score 0-1 from the number of units free for the whole requested period */
export function availabilityScore(availableAssets) {
  return Math.min(Math.max(availableAssets, 0), AVAILABILITY_CAP) / AVAILABILITY_CAP;
}

/** Distance score 0-1; neutral when the distance cannot be calculated */
export function distanceScore(km) {
  return km === null ? NEUTRAL_SCORE : 1 / (1 + km / DISTANCE_HALF_SCORE_KM);
}

/**
 * Score every candidate. Price is compared only with listings of the same rental period (an hourly price is not
 * comparable with a daily one): the cheapest in its period scores 1, the most expensive 0, all-equal prices 0.5.
 * Scores are rounded to 6 decimals so floating-point noise never decides an order.
 * @param {object[]} candidates - rows from candidateSelect
 * @param {{ latitude: number, longitude: number }|undefined} location
 */
export function scoreCandidates(candidates, location) {
  const weights = location ? RANKING_WEIGHTS.withDistance : RANKING_WEIGHTS.standard;

  const priceRange = new Map();
  for (const c of candidates) {
    const price = Number(c.rentalPrice);
    const range = priceRange.get(c.rentalPeriod) ?? { min: price, max: price };
    priceRange.set(c.rentalPeriod, { min: Math.min(range.min, price), max: Math.max(range.max, price) });
  }

  return candidates.map((c) => {
    const price = Number(c.rentalPrice);
    const booked = c.status === 'BOOKED';
    const bookableAssets = c._count?.assets ?? 0;
    const singleUnit = !booked && bookableAssets === 0;
    const availableUnits = booked ? 0 : singleUnit ? 1 : bookableAssets;
    const { min, max } = priceRange.get(c.rentalPeriod);
    const scores = {
      availability: availabilityScore(availableUnits),
      rating: ratingScore(c.provider?.overallRating, c.provider?.totalReviews),
      price: max > min ? (max - price) / (max - min) : NEUTRAL_SCORE,
    };
    const km = location ? distanceKm(location, c.vehicleDetail) : null;
    if (location) scores.distance = distanceScore(km);

    const total = Object.entries(weights).reduce((sum, [factor, weight]) => sum + weight * scores[factor], 0);
    return {
      id: c.id,
      price,
      rating: c.provider?.totalReviews > 0 ? finite(Number(c.provider.overallRating)) : null,
      totalReviews: c.provider?.totalReviews ?? 0,
      availableAssets: availableUnits,
      singleUnit,
      distanceKm: km === null ? null : Math.round(km * 100) / 100,
      score: Math.round(total * 1e6) / 1e6,
    };
  });
}

// Deterministic tie-break after the main sort key: higher score, better rating, lower price, newer listing (higher id)
function tieBreak(a, b) {
  return b.score - a.score || (b.rating ?? -1) - (a.rating ?? -1) || a.price - b.price || b.id - a.id;
}

// Missing values (unrated, unknown distance) always sort after known ones, whatever the direction
function compareKnownFirst(a, b, direction) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a - b) * direction;
}

/** Sort scored results; every comparator ends in tieBreak, so the order is total and stable */
export function sortResults(results, sortBy, order) {
  const comparators = {
    relevance: (a, b) => tieBreak(a, b),
    price: (a, b) => (a.price - b.price) * (order === 'desc' ? -1 : 1) || tieBreak(a, b),
    rating: (a, b) => compareKnownFirst(a.rating, b.rating, -1) || b.totalReviews - a.totalReviews || tieBreak(a, b),
    distance: (a, b) => compareKnownFirst(a.distanceKm, b.distanceKm, 1) || tieBreak(a, b),
    availability: (a, b) => b.availableAssets - a.availableAssets || tieBreak(a, b),
  };
  return [...results].sort(comparators[sortBy]);
}

function toSearchItem(listing, ranked, availabilityBasis) {
  const { images, vehicleDetail, equipmentDetail, provider, rentalPrice, _count, ...fields } = listing;
  return {
    ...fields,
    rentalPrice: Number(rentalPrice),
    primaryImageUrl: images[0]?.imageUrl ?? null,
    provider: provider
      ? { ...provider, overallRating: Number(provider.overallRating) }
      : null,
    vehicle: vehicleDetail
      ? { ...vehicleDetail, latitude: Number(vehicleDetail.latitude), longitude: Number(vehicleDetail.longitude) }
      : null,
    equipment: equipmentDetail ?? null,
    search: {
      score: ranked.score,
      // REQUESTED_DATES: units free for the whole requested period (bookings and provider blackouts checked);
      // CURRENT_STATUS: no dates were given, so units whose status is AVAILABLE (bookings not checked)
      availabilityBasis: listing.status === 'BOOKED' ? 'BOOKED' : availabilityBasis,
      availableAssets: listing.status === 'BOOKED' ? 0 : ranked.availableAssets,
      // A listing without asset records counts as one unit, like in the booking module
      totalAssets: ranked.singleUnit ? 1 : (_count?.assets ?? ranked.availableAssets),
      unitTracking: ranked.singleUnit ? 'LISTING' : 'ASSETS',
      distanceKm: ranked.distanceKm,
    },
  };
}

class RentalSearchService {
  /**
   * Search active rentals with filters, date availability and ranking
   * Two queries, whatever the number of results: (1) the small ranking fields of every match, with bookable assets
   * counted by the database; (2) the display fields of the requested page only.
   * @param {object} options - output of validateSearchQuery
   */
  async searchRentals(options, favoriteUserId) {
    const where = buildSearchWhere(options);
    if (favoriteUserId !== undefined) where.favorites = { some: { userId: favoriteUserId } };
    const candidates = await prisma.rentalListing.findMany({
      where,
      select: candidateSelect(options),
    });

    const sorted = sortResults(scoreCandidates(candidates, options.location), options.sortBy, options.order);
    const total = sorted.length;
    const pageItems = sorted.slice((options.page - 1) * options.limit, options.page * options.limit);

    let rentals = [];
    if (pageItems.length > 0) {
      const listings = await prisma.rentalListing.findMany({
        where: { id: { in: pageItems.map((item) => item.id) }, status: where.status },
        select: resultSelect,
      });
      const byId = new Map(listings.map((listing) => [listing.id, listing]));
      // Keep the ranked order; a listing deactivated between the two queries is skipped
      const basis = options.dateRange ? 'REQUESTED_DATES' : 'CURRENT_STATUS';
      rentals = pageItems.filter((item) => byId.has(item.id)).map((item) => toSearchItem(byId.get(item.id), item, basis));
    }

    const totalPages = Math.max(1, Math.ceil(total / options.limit));
    return {
      rentals,
      pagination: {
        page: options.page,
        limit: options.limit,
        total,
        totalPages,
        hasNextPage: options.page < totalPages,
      },
      // The period actually checked (a date-only start for an earlier time is moved to now), or null when no dates
      // were given: availability is then the current asset status
      q: options.keyword?.text ?? null,
      dateRange: options.dateRange
        ? {
            startDate: options.dateRange.startDate.toISOString(),
            endDate: options.dateRange.endDate.toISOString(),
            startClampedToNow: options.dateRange.startClampedToNow,
          }
        : null,
      sortBy: options.sortBy,
      ...(options.sortBy === 'price' && { order: options.order ?? 'asc' }),
    };
  }
}

export default new RentalSearchService();
