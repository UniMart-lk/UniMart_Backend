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

    const assetIdentifier = requiredText(asset.assetIdentifier, `${label}: Asset identifier`, ASSET_IDENTIFIER_MAX_LENGTH);
    // Same matching as the app: case and surrounding spaces do not make an identifier different
    const key = assetIdentifier.toLowerCase();
    if (seen.has(key)) {
      throw new RentalValidationError(
        `${label}: Asset identifier "${assetIdentifier}" is already used by Asset ${seen.get(key)}. Identifiers must be unique within a listing.`
      );
    }
    seen.set(key, index + 1);

    let notes = null;
    if (asset.notes !== undefined && asset.notes !== null) {
      if (typeof asset.notes !== 'string') {
        throw new RentalValidationError(`${label}: Notes must be text.`);
      }
      notes = asset.notes.trim() || null;
      if (notes && characterCount(notes) > ASSET_NOTES_MAX_LENGTH) {
        throw new RentalValidationError(`${label}: Notes must be ${ASSET_NOTES_MAX_LENGTH} characters or fewer.`);
      }
    }

    const status = asset.status === undefined ? 'AVAILABLE' : oneOf(asset.status, ASSET_STATUSES, `${label}: Status`);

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

  const priceText = typeof body.rentalPrice === 'number' ? String(body.rentalPrice) : body.rentalPrice;
  if (typeof priceText !== 'string' || !PRICE_PATTERN.test(priceText) || Number(priceText) <= 0) {
    throw new RentalValidationError('Rental price must be a positive amount with at most 2 decimal places (up to 99999999.99).');
  }

  const rentalPeriod = body.rentalPeriod === undefined ? 'DAILY' : oneOf(body.rentalPeriod, RENTAL_PERIODS, 'Rental period');
  const itemType = oneOf(body.itemType, ITEM_TYPES, 'Item type');

  if (!Number.isInteger(body.categoryId) || body.categoryId < 1 || body.categoryId > MAX_INT_ID) {
    throw new RentalValidationError('categoryId must be a positive whole number.');
  }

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

class RentalService {
  /**
   * Create a rental listing with its vehicle/equipment details and every physical asset, all or nothing
   * @param {number} providerId - the authenticated user's provider profile id
   * @param {Object} input - output of validateCreateRentalInput
   * @returns {Object} the created rental, in the same shape as getRentalById
   * @throws {RentalValidationError} when the category is not an active rental category
   */
  async createRental(providerId, input) {
    // One interactive transaction: if any step throws, nothing written in it is kept
    return prisma.$transaction(async (tx) => {
      const category = await tx.category.findUnique({
        where: { id: input.categoryId },
        select: { id: true, type: true, isActive: true },
      });
      if (!category || category.type !== 'RENTAL' || !category.isActive) {
        throw new RentalValidationError('categoryId must refer to an active rental category.');
      }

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
        },
        select: { id: true },
      });

      await tx.rentalAsset.createMany({
        data: input.assets.map((asset) => ({ ...asset, rentalListingId: listing.id })),
      });

      const created = await tx.rentalListing.findUnique({
        where: { id: listing.id },
        select: rentalDetailSelect,
      });

      return toDetailItem(created);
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
      const listing = await tx.rentalListing.findUnique({
        where: { id: rentalId },
        select: { id: true, providerId: true },
      });
      if (!listing) {
        throw new RentalNotFoundError(`Rental with ID ${rentalId} was not found.`);
      }
      if (listing.providerId !== providerId) {
        throw new RentalForbiddenError('You can only add assets to your own rental listings.');
      }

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
      const usedIdentifiers = new Set(existing.map((asset) => asset.assetIdentifier.trim().toLowerCase()));
      assets.forEach((asset, index) => {
        if (usedIdentifiers.has(asset.assetIdentifier.toLowerCase())) {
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
   * Get one ACTIVE rental listing with its details and physical assets
   * @param {number} id - positive whole number (validated by the controller)
   * @returns {Object|null} the rental, or null when it does not exist or is not ACTIVE
   */
  async getRentalById(id) {
    const listing = await prisma.rentalListing.findFirst({
      where: { id, status: 'ACTIVE' },
      select: rentalDetailSelect,
    });

    return listing ? toDetailItem(listing) : null;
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
      where: { status: 'ACTIVE', ...(cursor && { id: { lt: cursor } }) },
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
