import { notifyAdmins } from './adminNotifications.service.js';
import prisma from '../config/prisma.js';

// Condition bidirectional mapping
const conditionMap = {
  NEW: 'New',
  LIKE_NEW: 'Like New',
  GOOD: 'Good',
  FAIR: 'Fair',
  USED: 'Used',
};

const reverseConditionMap = {
  New: 'NEW',
  'Like New': 'LIKE_NEW',
  Good: 'GOOD',
  Fair: 'FAIR',
  Used: 'USED',
  new: 'NEW',
  like_new: 'LIKE_NEW',
  good: 'GOOD',
  fair: 'FAIR',
  used: 'USED',
};

async function activeMarketplaceCategory(db, name) {
  const category = await db.category.findFirst({
    where: { type: 'MARKETPLACE', name, isActive: true },
  });
  if (!category) {
    throw marketplaceServiceError('This category is unavailable. Select an active marketplace category.', 400);
  }
  return category;
}

function marketplaceServiceError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

// Selection of fields for product feed and listings
const marketplaceProductSelect = {
  id: true,
  title: true,
  description: true,
  condition: true,
  price: true,
  location: true,
  status: true,
  buyerId: true,
  soldAt: true,
  details: true,
  locationDetails: true,
  allowNegotiation: true,
  viewsCount: true,
  inquiriesCount: true,
  createdAt: true,
  updatedAt: true,
  category: {
    select: {
      id: true,
      name: true,
      slug: true,
    },
  },
  images: {
    select: {
      id: true,
      imageUrl: true,
      isPrimary: true,
    },
    orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
  },
  provider: {
    select: {
      id: true,
      displayName: true,
      providerType: true,
      overallRating: true,
      totalReviews: true,
      verificationStatus: true,
      createdAt: true,
      user: {
        select: {
          id: true,
          contactNumber: true,
          userProfile: {
            select: {
              fullName: true,
              profilePictureUrl: true,
              university: true,
              userType: true,
            },
          },
        },
      },
      reviewsReceived: {
        where: { status: 'PUBLISHED' },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          rating: true,
          comment: true,
          transactionType: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              email: true,
              userProfile: {
                select: {
                  fullName: true,
                  profilePictureUrl: true,
                },
              },
            },
          },
        },
      },
    },
  },
};

class MarketplaceService {
  /**
   * Get active marketplace product listings for the feed
   * Supports filtering by category, search term, price range, condition, rating, providerType, and sorting
   * @param {Object} options
   * @returns {Object} { products, nextCursor, totalCount }
   */
  async getMarketplaceFeed({
    limit = 20,
    cursor,
    category,
    search,
    sort = 'Newest',
    maxPrice,
    conditions,
    minRating,
    providerType,
  } = {}) {
    const where = {
      status: 'AVAILABLE',
    };

    // Category filter (support category name or slug; ignore 'All')
    if (category && category !== 'All') {
      where.category = {
        OR: [
          { name: { equals: category } },
          { slug: { equals: category.toLowerCase().replace(/\s+/g, '-') } },
        ],
      };
    }

    // Search query filter (search in title or description)
    if (search && search.trim() !== '') {
      const searchTerm = search.trim();
      where.OR = [
        { title: { contains: searchTerm } },
        { description: { contains: searchTerm } },
      ];
    }

    // Max price filter
    if (maxPrice !== undefined && maxPrice !== null && !isNaN(Number(maxPrice))) {
      where.price = { lte: Number(maxPrice) };
    }

    // Conditions filter (e.g., ['Like New', 'Good'])
    if (conditions) {
      const condArray = Array.isArray(conditions)
        ? conditions
        : typeof conditions === 'string'
          ? conditions.split(',').map((c) => c.trim())
          : [];

      if (condArray.length > 0) {
        const mappedConditions = condArray
          .map((c) => reverseConditionMap[c] || c.toUpperCase())
          .filter(Boolean);

        if (mappedConditions.length > 0) {
          where.condition = { in: mappedConditions };
        }
      }
    }

    // Provider Type filter (student / external)
    if (providerType && providerType !== 'All') {
      const dbProviderType =
        providerType.toLowerCase() === 'external' ? 'EXTERNAL_PROVIDER' : 'STUDENT_PROVIDER';
      where.provider = {
        ...(where.provider || {}),
        providerType: dbProviderType,
      };
    }

    // Min rating filter
    if (minRating && Number(minRating) > 0) {
      where.provider = {
        ...(where.provider || {}),
        overallRating: { gte: Number(minRating) },
      };
    }

    // Sorting
    let orderBy = [{ id: 'desc' }];
    if (sort === 'Price: Low to High') {
      orderBy = [{ price: 'asc' }, { id: 'desc' }];
    } else if (sort === 'Price: High to Low') {
      orderBy = [{ price: 'desc' }, { id: 'desc' }];
    } else if (sort === 'Highest Rated') {
      orderBy = [{ provider: { overallRating: 'desc' } }, { id: 'desc' }];
    }

    // Cursor pagination (for newest sorting)
    if (cursor && (sort === 'Newest' || !sort)) {
      where.id = { lt: cursor };
    }

    const listings = await prisma.marketplaceProduct.findMany({
      where,
      select: marketplaceProductSelect,
      orderBy,
      take: limit + 1,
    });

    const hasMore = listings.length > limit;
    const page = hasMore ? listings.slice(0, limit) : listings;

    return {
      products: page.map(toDetailedProduct),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  /**
   * Get single marketplace product by ID
   * @param {number} id
   * @returns {Object|null}
   */
  async getProductById(id) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id },
      select: marketplaceProductSelect,
    });

    if (!product) return null;

    return toDetailedProduct(product);
  }

  /**
   * Record a marketplace card click, excluding the listing owner's own views.
   * @param {number} id
   * @param {number|null} viewerId
   * @returns {Object|null}
   */
  async recordProductView(id, viewerId = null) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id },
      select: {
        id: true,
        viewsCount: true,
        provider: {
          select: { userId: true },
        },
      },
    });

    if (!product) return null;

    if (viewerId && product.provider.userId === viewerId) {
      return { counted: false, viewsCount: product.viewsCount };
    }

    const updatedProduct = await prisma.marketplaceProduct.update({
      where: { id },
      data: { viewsCount: { increment: 1 } },
      select: { viewsCount: true },
    });

    return { counted: true, viewsCount: updatedProduct.viewsCount };
  }

  /**
   * Create a new marketplace product
   * @param {number} userId
   * @param {Object} data
   * @returns {Object}
   */
  async createProduct(userId, data) {
    const {
      title,
      description,
      price,
      condition,
      location,
      detailedAddress,
      category,
      photos = [],
      details = [],
      locationDetails,
      allowNegotiation = true,
      providerType = 'student',
    } = data;

    if (!title || !price || !category || !condition || !location) {
      throw new Error('Title, price, category, condition, and location are required.');
    }

    const categoryRecord = await activeMarketplaceCategory(prisma, category);

    // Ensure user has a provider profile
    let provider = await prisma.providerProfile.findUnique({
      where: { userId },
    });

    if (!provider) {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: { userProfile: true },
      });

      const actualType =
        providerType === 'external' ? 'EXTERNAL_PROVIDER' : 'STUDENT_PROVIDER';
      const displayName =
        user?.userProfile?.fullName || user?.email?.split('@')[0] || 'UniMart Provider';

      provider = await prisma.providerProfile.create({
        data: {
          userId,
          providerType: actualType,
          displayName,
          verificationStatus: 'VERIFIED',
          overallRating: 5.0,
          totalReviews: 1,
        },
      });
    }

    const mappedCondition =
      reverseConditionMap[condition] || reverseConditionMap[condition.toLowerCase()] || 'GOOD';

    const numericPrice = Number(price);

    const fullLocationDetails = locationDetails || {
      address: detailedAddress
        ? `${detailedAddress.trim()}, ${location.trim()}`
        : `${location.trim()}, Campus Area`,
      mapImage: 'https://images.unsplash.com/photo-1524661135-423995f22d0b?w=800&q=80',
    };

    const imageArray = Array.isArray(photos) && photos.length > 0
      ? photos
      : ['https://images.unsplash.com/photo-1544716278-ca5e3f4abd8c?w=800&q=80'];

    const newProduct = await prisma.marketplaceProduct.create({
      data: {
        providerId: provider.id,
        categoryId: categoryRecord.id,
        title: title.trim(),
        description: description?.trim() || '',
        price: numericPrice,
        condition: mappedCondition,
        location: location.trim(),
        status: 'AVAILABLE',
        details: Array.isArray(details) ? details : [],
        locationDetails: fullLocationDetails,
        allowNegotiation: Boolean(allowNegotiation),
        reviews: [],
        images: {
          create: imageArray.map((url, idx) => ({
            imageUrl: url,
            isPrimary: idx === 0,
          })),
        },
      },
      select: marketplaceProductSelect,
    });

    await notifyAdmins('ADMIN_PRODUCT', newProduct.id, newProduct.title + ' (#' + newProduct.id + ')');
    return toDetailedProduct(newProduct);
  }

  /**
   * Update an owned listing in place, submitting suspended edits for review.
   * @param {number} id
   * @param {number} userId
   * @param {Object} data
   * @returns {Object}
   */
  async updateProductDetails(id, userId, data = {}) {
    const title = typeof data.title === 'string' ? data.title.trim() : '';
    const description = typeof data.description === 'string' ? data.description.trim() : '';
    const location = typeof data.location === 'string' ? data.location.trim() : '';
    const category = typeof data.category === 'string' ? data.category.trim() : '';
    const condition = typeof data.condition === 'string' ? data.condition.trim() : '';
    const price = Number(data.price);
    const photos = Array.isArray(data.photos)
      ? data.photos.map((photo) => (typeof photo === 'string' ? photo.trim() : ''))
      : [];

    if (
      !title ||
      title.length > 200 ||
      !location ||
      location.length > 200 ||
      !category ||
      category.length > 100
    ) {
      throw marketplaceServiceError(
        'Title, category, and location are required. Title and location must be 200 characters or fewer, and category must be 100 characters or fewer.',
        400
      );
    }
    if (!Number.isFinite(price) || price <= 0 || price > 99999999.99) {
      throw marketplaceServiceError('Enter a valid product price.', 400);
    }
    if (
      !condition ||
      (!reverseConditionMap[condition] &&
        !reverseConditionMap[condition.toLowerCase()])
    ) {
      throw marketplaceServiceError('Select a valid product condition.', 400);
    }
    if (
      photos.length < 1 ||
      photos.length > 5 ||
      photos.some((photo) => !photo || photo.length > 500)
    ) {
      throw marketplaceServiceError('Add between 1 and 5 valid product photos.', 400);
    }

    const mappedCondition =
      reverseConditionMap[condition] ||
      reverseConditionMap[condition.toLowerCase()];
    const detailedAddress =
      typeof data.detailedAddress === 'string' ? data.detailedAddress.trim() : '';
    const locationDetails =
      data.locationDetails &&
      typeof data.locationDetails === 'object' &&
      !Array.isArray(data.locationDetails)
        ? data.locationDetails
        : {
            address: detailedAddress
              ? `${detailedAddress}, ${location}`
              : `${location}, Campus Area`,
            mapImage: 'https://images.unsplash.com/photo-1524661135-423995f22d0b?w=800&q=80',
          };

    return prisma.$transaction(async (tx) => {
      const listing = await tx.marketplaceProduct.findUnique({
        where: { id },
        select: {
          id: true,
          providerId: true,
          status: true,
          provider: { select: { userId: true } },
        },
      });

      if (!listing) {
        throw marketplaceServiceError('Marketplace listing not found.', 404);
      }
      if (listing.provider.userId !== userId) {
        throw marketplaceServiceError(
          'You do not have permission to edit this product.',
          403
        );
      }
      const activeEdit = data.expectedStatus === 'AVAILABLE';
      const expectedStatus = activeEdit ? 'AVAILABLE' : 'DEACTIVATED';
      if (listing.status !== expectedStatus) {
        throw marketplaceServiceError(
          'Listing status changed. Refresh your listings before editing.',
          409
        );
      }

      const categoryRecord = await activeMarketplaceCategory(tx, category);

      const updateResult = await tx.marketplaceProduct.updateMany({
        where: {
          id,
          providerId: listing.providerId,
          status: expectedStatus,
        },
        data: {
          categoryId: categoryRecord.id,
          title,
          description,
          price,
          condition: mappedCondition,
          location,
          status: activeEdit ? 'AVAILABLE' : 'PENDING_REVIEW',
          details: Array.isArray(data.details) ? data.details : [],
          locationDetails,
          allowNegotiation: data.allowNegotiation !== false,
        },
      });

      if (updateResult.count !== 1) {
        throw marketplaceServiceError(
          'The listing changed before your edits could be saved.',
          409
        );
      }

      await tx.productImage.deleteMany({ where: { productId: id } });
      await tx.productImage.createMany({
        data: photos.map((imageUrl, index) => ({
          productId: id,
          imageUrl,
          isPrimary: index === 0,
        })),
      });

      const updatedListing = await tx.marketplaceProduct.findUnique({
        where: { id },
        select: marketplaceProductSelect,
      });

      return toDetailedProduct(updatedListing);
    });
  }

  /**
   * Get products posted by the currently authenticated user
   * @param {number} userId
   * @returns {Array}
   */
  async getPurchases(userId) {
    const items = await prisma.marketplaceProduct.findMany({
      where: { buyerId: userId, status: 'SOLD' },
      orderBy: [{ soldAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true, title: true, price: true, soldAt: true,
        provider: { select: { displayName: true } },
        images: {
          orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
          take: 1, select: { imageUrl: true },
        },
      },
    });
    return items.map(item => ({
      id: item.id, title: item.title, price: Number(item.price), soldAt: item.soldAt,
      seller: item.provider?.displayName, image: item.images?.[0]?.imageUrl ?? null,
    }));
  }

  async getMyListings(userId) {
    const provider = await prisma.providerProfile.findUnique({
      where: { userId },
    });

    if (!provider) {
      return [];
    }

    const products = await prisma.marketplaceProduct.findMany({
      where: {
        providerId: provider.id,
      },
      select: marketplaceProductSelect,
      orderBy: { createdAt: 'desc' },
    });

    if (!products.length) return [];

    const pendingReports = await prisma.report.findMany({
      where: {
        entityType: 'MARKETPLACE_LISTING',
        entityId: { in: products.map(product => product.id) },
        status: { in: ['PENDING', 'UNDER_REVIEW'] },
      },
      select: { entityId: true },
    });
    const pendingIds = new Set(pendingReports.map(report => report.entityId));
    return products.map(product => ({
      ...toDetailedProduct(product),
      hasPendingReport: product.status !== 'REPORTED' && pendingIds.has(product.id),
    }));
  }

  async getProviderProducts(providerId) {
    const products = await prisma.marketplaceProduct.findMany({
      where: {
        providerId,
        status: 'AVAILABLE',
      },
      select: marketplaceProductSelect,
      orderBy: { createdAt: 'desc' },
      take: 20,
    });

    return products.map(toDetailedProduct);
  }

  /**
   * Get products favorited by the authenticated user
   * @param {number} userId
   * @returns {Array}
   */
  async getMyFavorites(userId) {
    const favorites = await prisma.marketplaceFavorite.findMany({
      where: { userId },
      include: {
        product: { select: marketplaceProductSelect },
      },
      orderBy: { createdAt: 'desc' },
    });

    return favorites.map(({ product }) => toDetailedProduct(product));
  }

  /**
   * Check whether a product is favorited by the authenticated user
   * @param {number} userId
   * @param {number} productId
   * @returns {boolean}
   */
  async isFavorite(userId, productId) {
    const favorite = await prisma.marketplaceFavorite.findUnique({
      where: { userId_productId: { userId, productId } },
      select: { productId: true },
    });
    return Boolean(favorite);
  }

  /**
   * Add a product to a user's favorites. Returns false if the product does not exist.
   * @param {number} userId
   * @param {number} productId
   * @returns {boolean}
   */
  async addFavorite(userId, productId) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id: productId },
      select: { id: true },
    });
    if (!product) return false;

    await prisma.marketplaceFavorite.upsert({
      where: { userId_productId: { userId, productId } },
      update: {},
      create: { userId, productId },
    });
    return true;
  }

  /**
   * Remove a product from a user's favorites
   * @param {number} userId
   * @param {number} productId
   */
  async removeFavorite(userId, productId) {
    await prisma.marketplaceFavorite.deleteMany({
      where: { userId, productId },
    });
  }

  /**
   * Get candidate buyers who have chatted about a marketplace listing
   * @param {number} productId
   * @param {number} userId
   */
  async getProductBuyersCandidates(productId, userId) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id: productId },
      include: { provider: true },
    });

    if (!product) {
      throw new Error('Product not found.');
    }

    if (product.provider.userId !== userId) {
      throw new Error('You do not have permission to view buyer candidates for this product.');
    }

    const conversations = await prisma.conversation.findMany({
      where: {
        itemType: 'MARKETPLACE',
        itemId: productId,
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
      },
      include: {
        participantOne: { select: { id: true, email: true, userProfile: { select: { fullName: true, profilePictureUrl: true } } } },
        participantTwo: { select: { id: true, email: true, userProfile: { select: { fullName: true, profilePictureUrl: true } } } },
      },
      orderBy: { lastMessageAt: 'desc' },
    });

    const seenIds = new Set([userId]);
    const candidates = [];

    for (const conv of conversations) {
      const other = conv.participantOneId === userId ? conv.participantTwo : conv.participantOne;
      if (other && !seenIds.has(other.id)) {
        seenIds.add(other.id);
        candidates.push({
          id: other.id,
          name: other.userProfile?.fullName || other.email?.split('@')[0] || 'Buyer',
          email: other.email,
          avatar: other.userProfile?.profilePictureUrl || null,
          fromChat: true,
        });
      }
    }

    return candidates;
  }

  /**
   * Update product status (e.g., mark as sold or available)
   * @param {number} id
   * @param {number} userId
   * @param {string} status - 'active' | 'sold' | 'AVAILABLE' | 'SOLD'
   * @param {number} [buyerId] - Optional buyer user ID when marking as SOLD
   */
  async updateProductStatus(id, userId, status, buyerId) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id },
      include: { provider: true },
    });

    if (!product) {
      throw new Error('Product not found.');
    }

    if (product.provider.userId !== userId) {
      throw new Error('You do not have permission to update this product.');
    }
    if (!['AVAILABLE', 'SOLD'].includes(product.status)) {
      throw new Error(
        'This listing was suspended by an administrator and cannot be changed by the provider.'
      );
    }

    const normalizedStatus =
      status?.toUpperCase() === 'SOLD' ? 'SOLD' : 'AVAILABLE';

    if (normalizedStatus === 'SOLD' && product.status === 'SOLD') {
      throw new Error('This product has already been sold.');
    }

    let resolvedBuyerId = null;
    if (normalizedStatus === 'SOLD' && buyerId !== undefined && buyerId !== null) {
      const numericBuyerId = Number(buyerId);
      if (!Number.isInteger(numericBuyerId) || numericBuyerId < 1) {
        throw new Error('Invalid buyerId.');
      }
      if (numericBuyerId === userId) {
        throw new Error('Seller cannot be marked as the buyer.');
      }
      const buyerExists = await prisma.user.findUnique({ where: { id: numericBuyerId } });
      if (!buyerExists) {
        throw new Error('Selected buyer does not exist.');
      }
      const buyerConversation = await prisma.conversation.findFirst({
        where: {
          itemType: 'MARKETPLACE',
          itemId: id,
          OR: [
            { participantOneId: userId, participantTwoId: numericBuyerId },
            { participantOneId: numericBuyerId, participantTwoId: userId },
          ],
        },
        select: { id: true },
      });
      if (!buyerConversation) {
        throw new Error('Selected buyer must have chatted about this listing.');
      }
      resolvedBuyerId = numericBuyerId;
    }

    const { updated, reviewNotification } = await prisma.$transaction(async tx => {
      const updated = await tx.marketplaceProduct.update({
        where: { id, status: product.status },
        data: {
          status: normalizedStatus,
          buyerId: normalizedStatus === 'SOLD' ? resolvedBuyerId : null,
          soldAt: normalizedStatus === 'SOLD' ? new Date() : null,
        },
        select: marketplaceProductSelect,
      });

      let reviewNotification = null;
      if (normalizedStatus === 'SOLD' && resolvedBuyerId) {
        reviewNotification = await tx.notification.create({
          data: {
            recipientId: resolvedBuyerId,
            type: 'SYSTEM',
            title: 'Purchase Confirmed — Leave a Review',
            content: `You purchased "${product.title}" from ${product.provider.displayName}. Share a review for their service!`,
            referenceType: 'MARKETPLACE',
            referenceId: product.id,
          },
        });
      }
      return { updated, reviewNotification };
    });

    return {
      ...toDetailedProduct(updated),
      reviewNotification,
    };
  }

  /**
   * Delete a product listing
   * @param {number} id
   * @param {number} userId
   */
  async deleteProduct(id, userId) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id },
      include: { provider: true },
    });

    if (!product) {
      throw new Error('Product not found.');
    }

    if (product.provider.userId !== userId) {
      throw new Error('You do not have permission to delete this product.');
    }

    await prisma.marketplaceProduct.delete({
      where: { id },
    });

    return { success: true, message: 'Product deleted successfully.' };
  }

  /**
   * Get all active marketplace categories
   * @returns {Array}
   */
  async getCategories() {
    return prisma.category.findMany({
      where: {
        type: 'MARKETPLACE',
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
      },
      orderBy: { name: 'asc' },
    });
  }
}

/**
 * Format a Date into a human-readable relative time string
 */
function formatRelativeTime(dateInput) {
  if (!dateInput) return 'Recently';
  const date = new Date(dateInput);
  const diffMs = Date.now() - date.getTime();
  const diffDays = Math.max(0, Math.floor(diffMs / (1000 * 60 * 60 * 24)));

  if (diffDays === 0) return 'Today';
  if (diffDays === 1) return '1 day ago';
  if (diffDays < 7) return `${diffDays} days ago`;
  const diffWeeks = Math.floor(diffDays / 7);
  if (diffWeeks === 1) return '1 week ago';
  if (diffWeeks < 5) return `${diffWeeks} weeks ago`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths === 1) return '1 month ago';
  if (diffMonths < 12) return `${diffMonths} months ago`;
  const diffYears = Math.floor(diffDays / 365);
  return diffYears === 1 ? '1 year ago' : `${diffYears} years ago`;
}

export function formatProductUpdateTime(updatedAt, createdAt) {
  const timestamp = new Date(updatedAt || createdAt).getTime();
  if (!Number.isFinite(timestamp)) return 'Recently';

  const elapsedMs = Math.max(0, Date.now() - timestamp);
  const elapsedDays = Math.floor(elapsedMs / (24 * 60 * 60 * 1000));
  if (elapsedDays === 0) return 'Today';
  return `${elapsedDays} day${elapsedDays === 1 ? '' : 's'} ago`;
}

/**
 * Map Review rows from `reviews` table (for the provider) into frontend review items
 */
function formatProviderReviews(reviewsReceived = []) {
  if (!Array.isArray(reviewsReceived)) return [];

  return reviewsReceived.map((rev) => {
    const reviewerName =
      rev.user?.userProfile?.fullName ||
      rev.user?.email?.split('@')[0] ||
      'Verified Buyer';

    return {
      id: String(rev.id),
      name: reviewerName,
      avatar: rev.user?.userProfile?.profilePictureUrl || null,
      rating: Number(rev.rating) || 5,
      date: formatRelativeTime(rev.createdAt),
      comment: rev.comment || '',
      verified: true,
      transactionType: rev.transactionType || 'MARKETPLACE',
    };
  });
}

/**
 * Format a database product into the shape expected by frontend screens
 */
function toDetailedProduct(product) {
  const numericPrice = Number(product.price);
  const images = (product.images || []).map((img) => img.imageUrl);
  const isExternal = product.provider?.providerType === 'EXTERNAL_PROVIDER';
  const userProfile = product.provider?.user?.userProfile;

  // Reviews always belong to the provider's service, not individual second-hand items
  const providerReviews = formatProviderReviews(product.provider?.reviewsReceived);
  const reviewsCountNumber = providerReviews.length;

  const computedRating =
    reviewsCountNumber > 0
      ? (
        providerReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
        reviewsCountNumber
      ).toFixed(1)
      : product.provider?.overallRating
        ? Number(product.provider.overallRating).toFixed(1)
        : '0.0';

  const rawStatus = (product.status || 'AVAILABLE').toLowerCase();
  const statusFormatted = rawStatus === 'available' ? 'active' : rawStatus;

  return {
    id: product.id.toString(),
    numericId: product.id,
    title: product.title,
    description: product.description,
    price: `LKR ${numericPrice.toLocaleString()}`,
    numericPrice,
    condition: conditionMap[product.condition] || product.condition,
    rawCondition: product.condition,
    location: product.location,
    status: statusFormatted,
    buyerId: product.buyerId || null,
    soldAt: product.soldAt || null,
    category: product.category?.name || 'General',
    categorySlug: product.category?.slug || '',
    images: images.length > 0 ? images : ['https://via.placeholder.com/300?text=No+Image'],
    providerType: isExternal ? 'external' : 'student',
    rating: computedRating,
    reviewsCount: reviewsCountNumber.toString(),
    viewsCount: product.viewsCount || 0,
    inquiriesCount: product.inquiriesCount || 0,
    allowNegotiation: product.allowNegotiation !== false,
    details: Array.isArray(product.details) ? product.details : [],
    locationDetails: product.locationDetails || {
      address: product.location,
      mapImage: 'https://images.unsplash.com/photo-1524661135-423995f22d0b?w=800&q=80',
    },
    reviews: providerReviews,
    provider: {
      id: product.provider?.id,
      name: product.provider?.displayName || userProfile?.fullName || 'Campus Seller',
      type: isExternal ? 'External Provider' : 'Student Provider',
      isVerified: product.provider?.verificationStatus === 'VERIFIED',
      rating: computedRating,
      reviewsCount: reviewsCountNumber,
      reviews: providerReviews,
      avatar:
        userProfile?.profilePictureUrl ||
        (isExternal
          ? 'https://images.unsplash.com/photo-1507003211169-0a1dd7228f2d?w=400&q=80'
          : 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=400&q=80'),
      university: userProfile?.university || 'University of Sri Lanka',
      contactNumber: product.provider?.user?.contactNumber || null,
      memberSince: product.provider?.createdAt
        ? new Date(product.provider.createdAt).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
        : 'Jan 2025',
    },
    createdAt: product.createdAt,
    updatedAt: product.updatedAt,
    updatedAtText: formatProductUpdateTime(product.updatedAt, product.createdAt),
  };
}

export default new MarketplaceService();
