import prisma from '../config/prisma.js';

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
    select: { id: true, assetIdentifier: true, status: true, notes: true, createdAt: true },
    orderBy: [{ id: 'asc' }],
  },
};

class RentalService {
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
