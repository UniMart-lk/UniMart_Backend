import { notifyAdmins } from './adminNotifications.service.js';
import prisma from '../config/prisma.js';

// ---------- rental creation input rules (from prisma/schema.prisma) ----------
const RENTAL_PERIODS = ['HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY'];
const ITEM_TYPES = ['VEHICLE', 'EQUIPMENT', 'OTHER'];
const VEHICLE_TYPES = ['MOTORCYCLE', 'CAR', 'THREE_WHEELER', 'BICYCLE'];
const EQUIPMENT_TYPES = ['CAMPING', 'SPORTS', 'EVENT', 'ACADEMIC', 'OTHER'];
const ASSET_STATUSES = ['AVAILABLE', 'RENTED', 'MAINTENANCE', 'RETIRED'];

const TITLE_MAX_LENGTH = 200; // VarChar(200)
const CONDITION_MAX_LENGTH = 100; // VarChar(100)
const MAKE_MODEL_MAX_LENGTH = 150; // VarChar(150)
const PICKUP_LOCATION_MAX_LENGTH = 255; // VarChar(255)
const ASSET_IDENTIFIER_MAX_LENGTH = 100; // VarChar(100)
const ASSET_NOTES_MAX_LENGTH = 255; // VarChar(255)
const TEXT_MAX_BYTES = 65535; // MySQL TEXT (description, specifications)
// Upper bound on assets per request, so one listing cannot turn into an unbounded transaction
const MAX_ASSETS_PER_LISTING = 100;
// Decimal(10, 2): up to 8 whole digits and 2 decimals
const PRICE_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;
// Ids are 32-bit Ints
const MAX_INT_ID = 2147483647;

/**
 * Invalid rental input; the message is safe to show to the user
 */
export class RentalValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RentalValidationError';
  }
}

/**
 * The rental listing does not exist
 */
export class RentalNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RentalNotFoundError';
  }
}

/**
 * The authenticated provider does not own the rental listing
 */
export class RentalForbiddenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RentalForbiddenError';
  }
}

/**
 * The request conflicts with data already stored (e.g. an asset identifier the listing already uses)
 */
export class RentalConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RentalConflictError';
  }
}

// Characters as the database counts them in utf8mb4 VarChar columns (an emoji is one character)
const characterCount = (text) => Array.from(text).length;

function requiredText(value, label, maxLength) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) {
    throw new RentalValidationError(`${label} is required.`);
  }
  if (characterCount(text) > maxLength) {
    throw new RentalValidationError(`${label} must be ${maxLength} characters or fewer.`);
  }
  return text;
}

function longText(value, label, { required }) {
  if (!required && (value === undefined || value === null)) {
    return null;
  }
  if (typeof value !== 'string' || (required && !value.trim())) {
    throw new RentalValidationError(required ? `${label} is required.` : `${label} must be text.`);
  }
  const text = value.trim();
  if (Buffer.byteLength(text, 'utf8') > TEXT_MAX_BYTES) {
    throw new RentalValidationError(`${label} is too long.`);
  }
  return text || null;
}

function oneOf(value, allowed, label) {
  if (!allowed.includes(value)) {
    throw new RentalValidationError(`${label} must be one of: ${allowed.join(', ')}.`);
  }
  return value;
}

function coordinate(value, label, limit) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < -limit || value > limit) {
    throw new RentalValidationError(`${label} must be a number between -${limit} and ${limit}.`);
  }
  // Decimal(10, 7): store exactly what will be returned
  return value.toFixed(7);
}

// Decimal(10, 2) price as exact text, e.g. 1500 -> '1500'
function rentalPriceValue(value) {
  const priceText = typeof value === 'number' ? String(value) : value;
  if (typeof priceText !== 'string' || !PRICE_PATTERN.test(priceText) || Number(priceText) <= 0) {
    throw new RentalValidationError('Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).');
  }
  return priceText;
}

function categoryIdValue(value) {
  if (!Number.isInteger(value) || value < 1 || value > MAX_INT_ID) {
    throw new RentalValidationError('categoryId must be a positive whole number.');
  }
  return value;
}

function pickupLocation(value) {
  return requiredText(value, 'Pickup location name', PICKUP_LOCATION_MAX_LENGTH);
}

function validateVehicle(vehicle) {
  if (vehicle === null || typeof vehicle !== 'object' || Array.isArray(vehicle)) {
    throw new RentalValidationError('Vehicle details are required for VEHICLE listings.');
  }
  const latitude = coordinate(vehicle.latitude, 'Latitude', 90);
  const longitude = coordinate(vehicle.longitude, 'Longitude', 180);
  if (Number(latitude) === 0 && Number(longitude) === 0) {
    throw new RentalValidationError('Pickup location coordinates are required.');
  }

  return {
    vehicleType: oneOf(vehicle.vehicleType, VEHICLE_TYPES, 'Vehicle type'),
    makeModel: requiredText(vehicle.makeModel, 'Make and model', MAKE_MODEL_MAX_LENGTH),
    specifications: longText(vehicle.specifications, 'Specifications', { required: false }),
    pickupLocationName: pickupLocation(vehicle.pickupLocationName),
    latitude,
    longitude,
  };
}

function validateEquipment(equipment) {
  if (equipment === null || typeof equipment !== 'object' || Array.isArray(equipment)) {
    throw new RentalValidationError('Equipment details are required for EQUIPMENT listings.');
  }

  return {
    equipmentType: oneOf(equipment.equipmentType, EQUIPMENT_TYPES, 'Equipment type'),
    specifications: longText(equipment.specifications, 'Specifications', { required: false }),
    pickupLocationName: pickupLocation(equipment.pickupLocationName),
  };
}

// ---------- one physical asset's fields (shared by create, add and update) ----------
function assetIdentifierValue(value, prefix) {
  return requiredText(value, `${prefix}Asset identifier`, ASSET_IDENTIFIER_MAX_LENGTH);
}

// null, empty or blank notes are stored as null
function assetNotesValue(value, prefix) {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw new RentalValidationError(`${prefix}Notes must be text.`);
  }
  const notes = value.trim() || null;
  if (notes && characterCount(notes) > ASSET_NOTES_MAX_LENGTH) {
    throw new RentalValidationError(`${prefix}Notes must be ${ASSET_NOTES_MAX_LENGTH} characters or fewer.`);
  }
  return notes;
}

function assetStatusValue(value, prefix) {
  return oneOf(value, ASSET_STATUSES, `${prefix}Status`);
}

// Same matching everywhere: case and surrounding spaces do not make an identifier different
const identifierKey = (identifier) => identifier.trim().toLowerCase();

function validateAssets(assets) {
  if (!Array.isArray(assets) || assets.length === 0) {
    throw new RentalValidationError('At least one physical asset is required.');
  }
  if (assets.length > MAX_ASSETS_PER_LISTING) {
    throw new RentalValidationError(`A listing can have at most ${MAX_ASSETS_PER_LISTING} physical assets.`);
  }

  const seen = new Map();
  return assets.map((asset, index) => {
    const label = `Asset ${index + 1}`;
    if (asset === null || typeof asset !== 'object' || Array.isArray(asset)) {
      throw new RentalValidationError(`${label}: must be an object with an assetIdentifier.`);
    }

    const assetIdentifier = assetIdentifierValue(asset.assetIdentifier, `${label}: `);
    // Same matching as the app: case and surrounding spaces do not make an identifier different
    const key = identifierKey(assetIdentifier);
    if (seen.has(key)) {
      throw new RentalValidationError(
        `${label}: Asset identifier "${assetIdentifier}" is already used by Asset ${seen.get(key)}. Identifiers must be unique within a listing.`
      );
    }
    seen.set(key, index + 1);

    const notes = assetNotesValue(asset.notes, `${label}: `);
    const status = asset.status === undefined ? 'AVAILABLE' : assetStatusValue(asset.status, `${label}: `);

    return { assetIdentifier, notes, status };
  });
}

/**
 * Validate and normalise a create-rental request body
 * Fields the client must not set (id, providerId, listing status) are ignored.
 * @param {*} body - parsed JSON body
 * @returns {Object} clean input for createRental
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateCreateRentalInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }

  const title = requiredText(body.title, 'Title', TITLE_MAX_LENGTH);
  const description = longText(body.description, 'Description', { required: true });
  const condition = requiredText(body.condition, 'Condition', CONDITION_MAX_LENGTH);

  const priceText = rentalPriceValue(body.rentalPrice);

  const rentalPeriod = body.rentalPeriod === undefined ? 'DAILY' : oneOf(body.rentalPeriod, RENTAL_PERIODS, 'Rental period');
  const itemType = oneOf(body.itemType, ITEM_TYPES, 'Item type');

  categoryIdValue(body.categoryId);

  // Details must match the item type, so a listing never carries both kinds
  const hasVehicle = body.vehicle !== undefined && body.vehicle !== null;
  const hasEquipment = body.equipment !== undefined && body.equipment !== null;
  if (itemType !== 'VEHICLE' && hasVehicle) {
    throw new RentalValidationError('Vehicle details are only allowed for VEHICLE listings.');
  }
  if (itemType !== 'EQUIPMENT' && hasEquipment) {
    throw new RentalValidationError('Equipment details are only allowed for EQUIPMENT listings.');
  }

  return {
    title,
    description,
    condition,
    rentalPrice: priceText,
    rentalPeriod,
    itemType,
    categoryId: body.categoryId,
    vehicle: itemType === 'VEHICLE' ? validateVehicle(body.vehicle) : null,
    equipment: itemType === 'EQUIPMENT' ? validateEquipment(body.equipment) : null,
    assets: validateAssets(body.assets),
  };
}

/**
 * Validate and normalise an add-assets request body: { assets: [{ assetIdentifier, notes?, status? }] }
 * Uses the same asset rules as rental creation (identifier, notes, status, 1-100 assets, no duplicates in the request).
 * Fields the client must not set (asset id, rentalListingId) are ignored.
 * @param {*} body - parsed JSON body
 * @returns {{ assets: Object[] }} clean input for addAssets
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateAddAssetsInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }

  return { assets: validateAssets(body.assets) };
}

// Listing information a provider may change with PATCH /api/rentals/:id. Not editable here: id, providerId, itemType
// (it decides which details table exists), status, createdAt/updatedAt, images, assets (their own endpoints) and
// the pickup location / coordinates (a separate task). Those fields are ignored if sent.
const UPDATABLE_LISTING_FIELDS = ['title', 'description', 'condition', 'rentalPrice', 'rentalPeriod', 'categoryId'];
const UPDATABLE_VEHICLE_FIELDS = ['vehicleType', 'makeModel', 'specifications'];
const UPDATABLE_EQUIPMENT_FIELDS = ['equipmentType', 'specifications'];

// The editable fields present in a vehicle/equipment details object, or null when nothing in it is editable
function detailChanges(details, label, fields, validators) {
  if (details === undefined) {
    return null;
  }
  if (details === null || typeof details !== 'object' || Array.isArray(details)) {
    throw new RentalValidationError(`${label} must be an object.`);
  }
  const changes = {};
  for (const field of fields) {
    if (details[field] !== undefined) {
      changes[field] = validators[field](details[field]);
    }
  }
  return Object.keys(changes).length > 0 ? changes : null;
}

/**
 * Validate and normalise a rental listing update body (partial: only the fields sent are changed)
 * Uses the same rules as rental creation.
 * @param {*} body - parsed JSON body
 * @returns {{ listing: Object, vehicle: Object|null, equipment: Object|null }} only the fields to change
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateUpdateRentalInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }

  const listing = {};
  if (body.title !== undefined) listing.title = requiredText(body.title, 'Title', TITLE_MAX_LENGTH);
  if (body.description !== undefined) listing.description = longText(body.description, 'Description', { required: true });
  if (body.condition !== undefined) listing.condition = requiredText(body.condition, 'Condition', CONDITION_MAX_LENGTH);
  if (body.rentalPrice !== undefined) listing.rentalPrice = rentalPriceValue(body.rentalPrice);
  if (body.rentalPeriod !== undefined) listing.rentalPeriod = oneOf(body.rentalPeriod, RENTAL_PERIODS, 'Rental period');
  if (body.categoryId !== undefined) listing.categoryId = categoryIdValue(body.categoryId);

  const specifications = (value) => longText(value, 'Specifications', { required: false });
  const vehicle = detailChanges(body.vehicle, 'Vehicle details', UPDATABLE_VEHICLE_FIELDS, {
    vehicleType: (value) => oneOf(value, VEHICLE_TYPES, 'Vehicle type'),
    makeModel: (value) => requiredText(value, 'Make and model', MAKE_MODEL_MAX_LENGTH),
    specifications,
  });
  const equipment = detailChanges(body.equipment, 'Equipment details', UPDATABLE_EQUIPMENT_FIELDS, {
    equipmentType: (value) => oneOf(value, EQUIPMENT_TYPES, 'Equipment type'),
    specifications,
  });

  if (Object.keys(listing).length === 0 && !vehicle && !equipment) {
    throw new RentalValidationError(
      `Provide at least one field to update: ${UPDATABLE_LISTING_FIELDS.join(', ')}, ` +
        `vehicle (${UPDATABLE_VEHICLE_FIELDS.join(', ')}) or equipment (${UPDATABLE_EQUIPMENT_FIELDS.join(', ')}).`
    );
  }

  return { listing, vehicle, equipment };
}

// Pickup location fields; they live on the listing's vehicle details (name + coordinates) or equipment details (name only)
const LOCATION_FIELDS = ['pickupLocationName', 'latitude', 'longitude'];

/**
 * Validate and normalise a pickup location update body (partial: only the fields sent are changed)
 * Uses the same rules as rental creation. Every location column is required in the schema, so null is rejected.
 * @param {*} body - parsed JSON body
 * @returns {Object} only the fields to change; coordinates as 7-decimal text, e.g. { latitude: '6.7146683' }
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateUpdateLocationInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }

  const changes = {};
  if (body.pickupLocationName !== undefined) changes.pickupLocationName = pickupLocation(body.pickupLocationName);
  if (body.latitude !== undefined) changes.latitude = coordinate(body.latitude, 'Latitude', 90);
  if (body.longitude !== undefined) changes.longitude = coordinate(body.longitude, 'Longitude', 180);

  if (Object.keys(changes).length === 0) {
    throw new RentalValidationError(`Provide at least one field to update: ${LOCATION_FIELDS.join(', ')}.`);
  }
  // Same rule as create; a pair that only becomes 0,0 together with a stored coordinate is checked in updateLocation
  if (Number(changes.latitude) === 0 && Number(changes.longitude) === 0) {
    throw new RentalValidationError('Pickup location coordinates are required.');
  }
  return changes;
}

// Fields an asset update may change; anything else in the body (id, rentalListingId, createdAt, ...) is ignored
const UPDATABLE_ASSET_FIELDS = ['assetIdentifier', 'status', 'notes'];

/**
 * Validate and normalise an asset update body (partial: any of assetIdentifier, status, notes)
 * A field that is left out is not changed. Uses the same rules as rental creation.
 * @param {*} body - parsed JSON body
 * @returns {Object} only the fields to change, e.g. { status: 'MAINTENANCE' }
 * @throws {RentalValidationError} with a user-facing message
 */
export function validateUpdateAssetInput(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new RentalValidationError('Request body must be a JSON object.');
  }
  if (!UPDATABLE_ASSET_FIELDS.some((field) => body[field] !== undefined)) {
    throw new RentalValidationError(`Provide at least one field to update: ${UPDATABLE_ASSET_FIELDS.join(', ')}.`);
  }

  const changes = {};
  if (body.assetIdentifier !== undefined) {
    changes.assetIdentifier = assetIdentifierValue(body.assetIdentifier, '');
  }
  if (body.status !== undefined) {
    changes.status = assetStatusValue(body.status, '');
  }
  if (body.notes !== undefined) {
    changes.notes = assetNotesValue(body.notes, '');
  }
  return changes;
}

// Only the fields the rental feed card and map need (UNI-307 database optimization).
// Large fields such as description and specifications are intentionally left out.
const rentalFeedSelect = {
  id: true,
  title: true,
  rentalPrice: true,
  rentalPeriod: true,
  itemType: true,
  condition: true,
  status: true,
  images: {
    select: { imageUrl: true },
    // Primary image first; falls back to the oldest image if none is marked primary
    orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
    take: 1,
  },
  vehicleDetail: {
    select: {
      vehicleType: true,
      makeModel: true,
      pickupLocationName: true,
      latitude: true,
      longitude: true,
    },
  },
};

// Public fields of one physical asset, as the details endpoint and the add-assets endpoint return them
const assetSelect = { id: true, assetIdentifier: true, status: true, notes: true, createdAt: true };

// Everything the rental details screen shows, including every physical asset.
// Provider fields are an explicit public summary: no user account, verification documents or rejection notes.
const rentalDetailSelect = {
  id: true,
  title: true,
  description: true,
  condition: true,
  rentalPrice: true,
  rentalPeriod: true,
  itemType: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  images: {
    select: { id: true, imageUrl: true, isPrimary: true },
    // Same order as the feed: primary image first, then the oldest
    orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
  },
  category: {
    select: { id: true, name: true, slug: true },
  },
  provider: {
    select: {
      id: true,
      displayName: true,
      providerType: true,
      verificationStatus: true,
      overallRating: true,
      totalReviews: true,
      user: { select: { userProfile: { select: { profilePictureUrl: true } } } },
      // "Member since" on the details screen
      createdAt: true,
    },
  },
  vehicleDetail: {
    select: {
      vehicleType: true,
      makeModel: true,
      specifications: true,
      pickupLocationName: true,
      latitude: true,
      longitude: true,
    },
  },
  equipmentDetail: {
    select: {
      equipmentType: true,
      specifications: true,
      pickupLocationName: true,
    },
  },
  assets: {
    select: assetSelect,
    orderBy: [{ id: 'asc' }],
  },
};

// The listing kind each seeded rental category holds (categories have no item type column).
// A VEHICLE listing may not sit in the equipment category, nor an EQUIPMENT listing in the vehicles category.
// OTHER listings and categories not listed here are not restricted (no seeded category is for OTHER listings).
// The app's listing form uses the same pairs.
const ITEM_TYPE_BY_CATEGORY_SLUG = { vehicles: 'VEHICLE', equipment: 'EQUIPMENT' };

/**
 * Load a category inside a transaction and check that a listing of this item type can use it
 * @param {Object} tx - transaction client
 * @param {number} categoryId
 * @param {string} itemType - the listing's item type (VEHICLE, EQUIPMENT or OTHER)
 * @returns {{ id: number }}
 * @throws {RentalValidationError} when it does not exist, is not a RENTAL category, is inactive,
 *   or holds the other kind of listing (a VEHICLE listing in the equipment category, or the reverse)
 */
async function findRentalCategory(tx, categoryId, itemType) {
  const category = await tx.category.findUnique({
    where: { id: categoryId },
    select: { id: true, name: true, slug: true, type: true, isActive: true },
  });
  if (!category || category.type !== 'RENTAL' || !category.isActive) {
    throw new RentalValidationError('categoryId must refer to an active rental category.');
  }
  const categoryItemType = ITEM_TYPE_BY_CATEGORY_SLUG[category.slug];
  if (categoryItemType && itemType !== 'OTHER' && categoryItemType !== itemType) {
    throw new RentalValidationError(
      `The "${category.name}" category is for ${categoryItemType} listings, not ${itemType} listings.`
    );
  }
  return category;
}

/**
 * Load a listing inside a transaction and check that the provider owns it
 * (also used by the blackout service, so every listing-owner endpoint applies the same rule)
 * @returns {{ id: number, providerId: number, itemType: string }}
 * @throws {RentalNotFoundError} when the listing does not exist
 * @throws {RentalForbiddenError} with forbiddenMessage when another provider owns it
 */
export async function findOwnedListing(tx, providerId, rentalId, forbiddenMessage) {
  const listing = await tx.rentalListing.findUnique({
    where: { id: rentalId },
    select: { id: true, providerId: true, itemType: true },
  });
  if (!listing) {
    throw new RentalNotFoundError(`Rental with ID ${rentalId} was not found.`);
  }
  if (listing.providerId !== providerId) {
    throw new RentalForbiddenError(forbiddenMessage);
  }
  return listing;
}

// Bookings that count as a completed or confirmed rental of a listing
const COUNTED_RENTAL_STATUSES = ['ACCEPTED', 'COMPLETED'];

class RentalService {
  async setListingAvailability(providerId, id, available) {
    const status = available ? 'ACTIVE' : 'BOOKED';
    // Check ownership and moderation state in the same write to avoid racing an admin suspension.
    const result = await prisma.rentalListing.updateMany({
      where: { id, providerId, status: { in: ['ACTIVE', 'BOOKED', 'INACTIVE'] },
        ...(available && { bookings: { none: { status: 'ACCEPTED' } } }) },
      data: { status },
    });
    return result.count ? status : null;
  }

  async getFavoriteIds(userId) {
    const rows = await prisma.rentalFavorite.findMany({
      where: { userId },
      select: { rentalListingId: true },
    });
    return rows.map(row => row.rentalListingId);
  }

  async setFavorite(userId, rentalListingId, saved) {
    const key = { userId, rentalListingId };
    if (!saved) return prisma.rentalFavorite.deleteMany({ where: key });
    const listing = await prisma.rentalListing.findFirst({
      where: { id: rentalListingId, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: { id: true },
    });
    if (!listing) throw new RentalNotFoundError('Rental unavailable.');
    return prisma.rentalFavorite.upsert({
      where: { userId_rentalListingId: key },
      create: key,
      update: {},
    });
  }

  async reportListing(entityId, reporterId, { reason, note = '' }) {
    if (!['FRAUD', 'MISLEADING', 'INAPPROPRIATE', 'OTHER'].includes(reason)) {
      throw new RentalValidationError('Choose a report reason.');
    }
    if (typeof note !== 'string' || note.length > 1000) {
      throw new RentalValidationError('The note must be text of up to 1000 characters.');
    }
    const listing = await prisma.rentalListing.findFirst({
      where: { id: entityId, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: { provider: { select: { userId: true } } },
    });
    if (!listing) throw new RentalNotFoundError('Rental unavailable.');
    const reportedUserId = listing.provider.userId;
    if (reportedUserId === reporterId) throw new RentalForbiddenError('You cannot report your own rental.');
    const target = { entityType: 'RENTAL_LISTING', entityId, reporterId };
    const existing = await prisma.report.findFirst({
      where: { ...target, status: { in: ['PENDING', 'UNDER_REVIEW'] } },
      select: { id: true },
    });
    if (existing) throw new RentalConflictError('Your report is already awaiting review.');
    const report = await prisma.report.create({
      data: { ...target, reportedUserId, reasonType: reason, description: note.trim() },
      select: { id: true, status: true },
    });
    await notifyAdmins('ADMIN_RENTAL_REPORT', report.id, 'Rental #' + entityId + ' reported for ' + reason.toLowerCase() + '.');
    return report;
  }

  /**
   * Get rental listings owned by the authenticated user
   * @param {number} userId
   * @returns {Array}
   */
  async getMyListings(userId) {
    const provider = await prisma.providerProfile.findUnique({
      where: { userId },
      select: { id: true },
    });

    if (!provider) {
      return [];
    }

    const listings = await prisma.rentalListing.findMany({
      where: { providerId: provider.id },
      select: {
        ...rentalDetailSelect,
        // "9 rentals" on the provider's My Rentals screen: accepted and completed bookings
        _count: { select: { bookings: { where: { status: { in: COUNTED_RENTAL_STATUSES } } } } },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Listings rented out right now (an accepted booking covering this moment): "Booked"
    const now = new Date();
    const ongoing =
      listings.length === 0
        ? []
        : await prisma.rentalBooking.groupBy({
            by: ['rentalListingId'],
            where: {
              rentalListingId: { in: listings.map((listing) => listing.id) },
              status: 'ACCEPTED',
              startDate: { lte: now },
              endDate: { gt: now },
            },
            _count: { _all: true },
          });
    const bookedNow = new Set(ongoing.map((row) => row.rentalListingId));

    return listings.map(({ _count, ...listing }) => ({
      ...toDetailItem(listing),
      rentalCount: _count?.bookings ?? 0,
      bookedNow: bookedNow.has(listing.id),
    }));
  }

  /**
   * Create a rental listing with its vehicle/equipment details and every physical asset, all or nothing
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {Object} input - output of validateCreateRentalInput
   * @returns {Object} the created rental, in the same shape as getRentalById
   * @throws {RentalValidationError} when the category is not an active rental category
   */
  async createRental(providerId, input) {
    // One interactive transaction: if any step throws, nothing written in it is kept
    const rental = await prisma.$transaction(async (tx) => {
      const category = await findRentalCategory(tx, input.categoryId, input.itemType);

      const listing = await tx.rentalListing.create({
        data: {
          providerId,
          categoryId: category.id,
          title: input.title,
          description: input.description,
          condition: input.condition,
          rentalPrice: input.rentalPrice,
          rentalPeriod: input.rentalPeriod,
          itemType: input.itemType,
          ...(input.vehicle && { vehicleDetail: { create: input.vehicle } }),
          ...(input.equipment && { equipmentDetail: { create: input.equipment } }),
          // Photos uploaded with the Add Rental form (already checked to be this user's uploads); first is the cover
          ...(input.images?.length > 0 && {
            images: { create: input.images.map((imageUrl, index) => ({ imageUrl, isPrimary: index === 0 })) },
          }),
        },
        select: { id: true },
      });

      await tx.rentalAsset.createMany({
        data: input.assets.map((asset) => ({ ...asset, rentalListingId: listing.id })),
      });

      // "Available from - until": block the days outside the range on every unit
      if (input.availability?.blackouts?.length > 0) {
        const assets = await tx.rentalAsset.findMany({ where: { rentalListingId: listing.id }, select: { id: true } });
        await tx.rentalAssetBlackout.createMany({
          data: assets.flatMap((asset) =>
            input.availability.blackouts.map(({ startDate, endDate }) => ({
              rentalAssetId: asset.id,
              startDate,
              endDate,
              reason: input.availability.reason,
            }))
          ),
        });
      }

      const created = await tx.rentalListing.findUnique({
        where: { id: listing.id },
        select: rentalDetailSelect,
      });

      return toDetailItem(created);
    });
    await notifyAdmins('ADMIN_RENTAL', rental.id, rental.title + ' (#' + rental.id + ')');
    return rental;
  }

  /**
   * Change some information of a rental listing owned by the provider, all or nothing
   * Its physical assets, images, item type, status and pickup location are left as they are.
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {number} rentalId - positive whole number (validated by the controller)
   * @param {Object} changes - output of validateUpdateRentalInput
   * @returns {Object} the updated rental, in the same shape as getRentalById
   * @throws {RentalNotFoundError} when the listing does not exist
   * @throws {RentalForbiddenError} when the listing belongs to another provider
   * @throws {RentalValidationError} for a category that cannot be used, or details that do not match the item type
   */
  async updateRental(providerId, rentalId, changes) {
    // One interactive transaction: the checks and the update see the same data, and a failure changes nothing
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only update your own rental listings.');

      // Details must match the listing's item type, which cannot change here
      if (changes.vehicle && listing.itemType !== 'VEHICLE') {
        throw new RentalValidationError('Vehicle details can only be updated on VEHICLE listings.');
      }
      if (changes.equipment && listing.itemType !== 'EQUIPMENT') {
        throw new RentalValidationError('Equipment details can only be updated on EQUIPMENT listings.');
      }

      if (changes.listing.categoryId !== undefined) {
        await findRentalCategory(tx, changes.listing.categoryId, listing.itemType);
      }

      const updated = await tx.rentalListing.update({
        where: { id: listing.id },
        data: {
          ...changes.listing,
          ...(changes.vehicle && { vehicleDetail: { update: changes.vehicle } }),
          ...(changes.equipment && { equipmentDetail: { update: changes.equipment } }),
        },
        select: rentalDetailSelect,
      });

      return toDetailItem(updated);
    });
  }

  /**
   * Change the pickup location (name and/or map coordinates) of a rental listing owned by the provider
   * VEHICLE listings keep a name and coordinates, EQUIPMENT listings only a name, OTHER listings have no location.
   * Nothing else about the listing (information, assets, images) is changed.
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {number} rentalId - positive whole number (validated by the controller)
   * @param {Object} changes - output of validateUpdateLocationInput
   * @returns {Object} the updated rental, in the same shape as getRentalById
   * @throws {RentalNotFoundError} when the listing does not exist
   * @throws {RentalForbiddenError} when the listing belongs to another provider
   * @throws {RentalValidationError} when the listing cannot hold the fields sent, or the coordinates would become 0,0
   * @throws {RentalConflictError} when the listing has no location details row to update
   */
  async updateLocation(providerId, rentalId, changes) {
    // One interactive transaction: the checks and the update see the same data, and a failure changes nothing
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only update your own rental listings.');

      if (listing.itemType === 'OTHER') {
        throw new RentalValidationError('This listing has no pickup location to update.');
      }
      const changesCoordinates = changes.latitude !== undefined || changes.longitude !== undefined;
      if (listing.itemType === 'EQUIPMENT' && changesCoordinates) {
        throw new RentalValidationError('Equipment listings have no map coordinates; only pickupLocationName can be updated.');
      }

      const relation = listing.itemType === 'VEHICLE' ? 'vehicleDetail' : 'equipmentDetail';
      const current = await tx.rentalListing.findUnique({
        where: { id: listing.id },
        select: {
          [relation]: { select: relation === 'vehicleDetail' ? { latitude: true, longitude: true } : { pickupLocationName: true } },
        },
      });
      if (!current?.[relation]) {
        throw new RentalConflictError('This listing has no pickup location details to update.');
      }

      // A partial change keeps the other coordinate, so check the pair the listing will end up with (same rule as create)
      if (changesCoordinates) {
        const latitude = Number(changes.latitude ?? current.vehicleDetail.latitude);
        const longitude = Number(changes.longitude ?? current.vehicleDetail.longitude);
        if (latitude === 0 && longitude === 0) {
          throw new RentalValidationError('Pickup location coordinates are required.');
        }
      }

      const updated = await tx.rentalListing.update({
        where: { id: listing.id },
        data: { [relation]: { update: changes } },
        select: rentalDetailSelect,
      });

      return toDetailItem(updated);
    });
  }

  /**
   * Add physical assets to an existing rental listing owned by the provider, all or nothing
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {number} rentalId - positive whole number (validated by the controller)
   * @param {Object[]} assets - the assets of validateAddAssetsInput
   * @returns {Object[]} only the newly created assets, oldest first
   * @throws {RentalNotFoundError} when the listing does not exist
   * @throws {RentalForbiddenError} when the listing belongs to another provider
   * @throws {RentalConflictError} when an identifier is already used by one of the listing's assets
   * @throws {RentalValidationError} when the listing would have more than the maximum number of assets
   */
  async addAssets(providerId, rentalId, assets) {
    // One interactive transaction: the checks and the insert see the same data, and a failure keeps nothing
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only add assets to your own rental listings.');

      const existing = await tx.rentalAsset.findMany({
        where: { rentalListingId: listing.id },
        select: { id: true, assetIdentifier: true },
      });

      if (existing.length + assets.length > MAX_ASSETS_PER_LISTING) {
        throw new RentalValidationError(
          `This listing already has ${existing.length} physical assets. A listing can have at most ${MAX_ASSETS_PER_LISTING}.`
        );
      }

      // Same matching as within a request: case and surrounding spaces do not make an identifier different
      const usedIdentifiers = new Set(existing.map((asset) => identifierKey(asset.assetIdentifier)));
      assets.forEach((asset, index) => {
        if (usedIdentifiers.has(identifierKey(asset.assetIdentifier))) {
          throw new RentalConflictError(
            `Asset ${index + 1}: Asset identifier "${asset.assetIdentifier}" is already used by another asset of this listing.`
          );
        }
      });

      await tx.rentalAsset.createMany({
        data: assets.map((asset) => ({ ...asset, rentalListingId: listing.id })),
      });

      // createMany does not return rows on MySQL/TiDB, so read back the rows that did not exist before.
      // Not "id greater than the last id": TiDB AUTO_INCREMENT ids are unique but not always in insert order.
      return tx.rentalAsset.findMany({
        where: { rentalListingId: listing.id, id: { notIn: existing.map((asset) => asset.id) } },
        select: assetSelect,
        orderBy: [{ id: 'asc' }],
      });
    });
  }

  /**
   * Change some fields of one physical asset of a rental listing owned by the provider
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {number} rentalId - positive whole number (validated by the controller)
   * @param {number} assetId - positive whole number (validated by the controller)
   * @param {Object} changes - output of validateUpdateAssetInput
   * @returns {Object} the updated asset
   * @throws {RentalNotFoundError} when the listing does not exist, or the asset is not one of its assets
   * @throws {RentalForbiddenError} when the listing belongs to another provider
   * @throws {RentalConflictError} when the new identifier is already used by another asset of the listing
   */
  async updateAsset(providerId, rentalId, assetId, changes) {
    // One interactive transaction, so the duplicate check and the update see the same assets
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only update assets of your own rental listings.');

      // Looked up within the listing, so an asset of another listing is reported as not found
      const asset = await tx.rentalAsset.findFirst({
        where: { id: assetId, rentalListingId: listing.id },
        select: { id: true },
      });
      if (!asset) {
        throw new RentalNotFoundError(`Asset with ID ${assetId} was not found in rental ${rentalId}.`);
      }

      if (changes.assetIdentifier !== undefined) {
        // Every other asset of the listing; the asset's own current identifier is never a duplicate of itself
        const others = await tx.rentalAsset.findMany({
          where: { rentalListingId: listing.id, id: { not: asset.id } },
          select: { assetIdentifier: true },
        });
        const key = identifierKey(changes.assetIdentifier);
        if (others.some((other) => identifierKey(other.assetIdentifier) === key)) {
          throw new RentalConflictError(
            `Asset identifier "${changes.assetIdentifier}" is already used by another asset of this listing.`
          );
        }
      }

      return tx.rentalAsset.update({
        where: { id: asset.id },
        data: changes,
        select: assetSelect,
      });
    });
  }

  /**
   * Delete one physical asset of a rental listing owned by the provider
   * Refused (nothing deleted) when the asset is referenced by any booking, or when it is the listing's only asset:
   * RentalBooking.rentalAssetId is onDelete: SetNull, so deleting a booked asset would silently unassign those
   * bookings and lose their history, and a listing is created with at least one asset. Retiring the asset
   * (status RETIRED) is the alternative in both cases.
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {number} rentalId - positive whole number (validated by the controller)
   * @param {number} assetId - positive whole number (validated by the controller)
   * @returns {Object} the deleted asset
   * @throws {RentalNotFoundError} when the listing does not exist, or the asset is not one of its assets
   * @throws {RentalForbiddenError} when the listing belongs to another provider
   * @throws {RentalConflictError} when the asset has bookings or is the listing's last asset
   */
  async deleteAsset(providerId, rentalId, assetId) {
    // One interactive transaction, so the checks and the delete see the same data, and a failure keeps the asset
    return prisma.$transaction(async (tx) => {
      const listing = await findOwnedListing(tx, providerId, rentalId, 'You can only delete assets of your own rental listings.');

      // Looked up within the listing, so an asset of another listing is reported as not found
      const asset = await tx.rentalAsset.findFirst({
        where: { id: assetId, rentalListingId: listing.id },
        select: { id: true },
      });
      if (!asset) {
        throw new RentalNotFoundError(`Asset with ID ${assetId} was not found in rental ${rentalId}.`);
      }

      // Any booking, in any status: past bookings keep the asset as part of their history
      const bookingCount = await tx.rentalBooking.count({ where: { rentalAssetId: asset.id } });
      if (bookingCount > 0) {
        throw new RentalConflictError(
          'This asset has bookings and cannot be deleted. Set its status to RETIRED to stop it being rented.'
        );
      }

      const assetCount = await tx.rentalAsset.count({ where: { rentalListingId: listing.id } });
      if (assetCount <= 1) {
        throw new RentalConflictError(
          "A rental listing must keep at least one physical asset. Set this asset's status to RETIRED instead."
        );
      }

      return tx.rentalAsset.delete({
        where: { id: asset.id },
        select: assetSelect,
      });
    });
  }

  /**
   * Get one public rental listing with its details and physical assets
   * @param {number} id - positive whole number (validated by the controller)
   * @param {number} [providerId] authenticated provider who may also view their own paused listing
   * @returns {Object|null} the rental if visible to this viewer
   */
  async getRentalById(id, providerId) {
    const listing = await prisma.rentalListing.findFirst({
      where: providerId
        ? { id, OR: [{ status: { in: ['ACTIVE', 'BOOKED'] } }, { providerId, status: 'INACTIVE' }] }
        : { id, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: rentalDetailSelect,
    });

    return listing ? toDetailItem(listing) : null;
  }

  /**
   * Published reviews of the provider of a public listing, newest first (reviews are left for the provider, not
   * for one listing). Reviewers are shown by name, profile photo and student / external type: no email, id or contact.
   * @param {number} id - rental listing id
   * @param {{ limit: number }} options
   * @returns {Promise<{ total: number, reviews: object[] } | null>} null when the listing is not found or hidden
   */
  async getRentalReviews(id, { limit, offset = 0 }) {
    const listing = await prisma.rentalListing.findFirst({
      where: { id, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: { providerId: true },
    });
    if (!listing) return null;

    const where = { providerId: listing.providerId, status: 'PUBLISHED' };
    const [total, rows] = await Promise.all([
      prisma.review.count({ where }),
      prisma.review.findMany({
        where,
        select: {
          id: true,
          rating: true,
          comment: true,
          transactionType: true,
          createdAt: true,
          user: { select: { userProfile: { select: { fullName: true, userType: true, profilePictureUrl: true } } } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: offset,
        take: limit,
      }),
    ]);

    return {
      total,
      reviews: rows.map(({ user, ...review }) => ({
        ...review,
        reviewer: {
          avatarUrl: user?.userProfile?.profilePictureUrl || null,
          name: user?.userProfile?.fullName?.trim() || 'UniMart user',
          userType: user?.userProfile?.userType ?? null,
        },
      })),
    };
  }

  /**
   * Get active rental listings for the feed, newest first
   * @param {Object} options - { limit, cursor }
   * @returns {Object} { rentals, nextCursor }
   */
  async getRentalFeed({ limit, cursor }) {
    // Fetch one extra row to know whether another page exists.
    // The cursor is the last id the app received; the next page is every older id. A plain id < cursor
    // filter (instead of Prisma's cursor + skip: 1) keeps working when that rental was deleted or is no
    // longer ACTIVE: Prisma returns nothing for a missing cursor row, and skip: 1 would then drop a real rental.
    const listings = await prisma.rentalListing.findMany({
      where: { status: { in: ['ACTIVE', 'BOOKED'] }, ...(cursor && { id: { lt: cursor } }) },
      select: rentalFeedSelect,
      orderBy: { id: 'desc' },
      take: limit + 1,
    });

    const hasMore = listings.length > limit;
    const page = hasMore ? listings.slice(0, limit) : listings;

    return {
      rentals: page.map(toFeedItem),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }
}

// Flatten the Prisma result and convert Decimal values to numbers for the app
function toFeedItem(listing) {
  const { images, vehicleDetail, rentalPrice, ...fields } = listing;

  return {
    ...fields,
    rentalPrice: Number(rentalPrice),
    primaryImageUrl: images[0]?.imageUrl ?? null,
    vehicle: vehicleDetail
      ? {
          ...vehicleDetail,
          latitude: Number(vehicleDetail.latitude),
          longitude: Number(vehicleDetail.longitude),
        }
      : null,
  };
}

// Flatten a detail result like toFeedItem: vehicleDetail -> vehicle, equipmentDetail -> equipment, Decimals -> numbers
function toDetailItem(listing) {
  const { images, vehicleDetail, equipmentDetail, provider, rentalPrice, ...fields } = listing;

  return {
    ...fields,
    rentalPrice: Number(rentalPrice),
    primaryImageUrl: images[0]?.imageUrl ?? null,
    images,
    provider: provider ? { ...provider, overallRating: Number(provider.overallRating) } : null,
    vehicle: vehicleDetail
      ? {
          ...vehicleDetail,
          latitude: Number(vehicleDetail.latitude),
          longitude: Number(vehicleDetail.longitude),
        }
      : null,
    equipment: equipmentDetail ?? null,
  };
}

export default new RentalService();
