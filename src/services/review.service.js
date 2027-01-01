import { notifyAdmins } from './adminNotifications.service.js';
import prisma from '../config/prisma.js';

const WINDOW_MS = 60 * 60 * 1000;

function reviewError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode });
}

export async function refreshRating(tx, providerId) {
  const stats = await tx.review.aggregate({
    where: { providerId, status: 'PUBLISHED' },
    _avg: { rating: true },
    _count: { id: true },
  });
  const totals = {
    overallRating: Number((stats._avg.rating ?? 0).toFixed(2)),
    totalReviews: stats._count.id,
  };
  await tx.providerProfile.update({ where: { id: providerId }, data: totals });
  return totals;
}

class ReviewService {
  async reviewRental(userId, bookingId, { rating, comment = '' }) {
    if (!Number.isInteger(bookingId) || bookingId < 1 || !Number.isInteger(rating) ||
        rating < 1 || rating > 5 || typeof comment !== 'string' || comment.length > 1000) {
      throw reviewError(400, 'Check your rating and comment.');
    }
    const submitted = await prisma.$transaction(async tx => {
      const booking = await tx.rentalBooking.findFirst({
        where: { id: bookingId, userId, status: 'COMPLETED' },
        select: { updatedAt: true, rentalListingId: true, rentalListing: { select: {
          providerId: true, provider: { select: { userId: true } }, title: true,
        } } },
      });
      if (!booking) throw reviewError(403, 'Only the renter can review a completed booking.');
      const { providerId, provider, title } = booking.rentalListing;
      await tx.$queryRaw`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`;
      // Keep the booking consumed even if a moderator permanently deletes the review.
      const claimed = await tx.rentalBooking.updateMany({
        where: { id: bookingId, userId, status: 'COMPLETED', reviewedAt: null },
        data: { reviewedAt: new Date(), updatedAt: booking.updatedAt },
      });
      if (!claimed.count) throw reviewError(409, 'You already reviewed this booking.');
      const review = await tx.review.create({ data: {
        userId, providerId, transactionType: 'RENTAL', transactionId: bookingId,
        rentalListingId: booking.rentalListingId,
        rating, comment: comment.trim() || null,
      } });
      await refreshRating(tx, providerId);
      await tx.notification.create({ data: {
        recipientId: provider.userId, type: 'SYSTEM', title: 'New rental review',
        content: 'You received a review for ' + title, referenceType: 'RENTAL', referenceId: booking.rentalListingId,
      } });
      return review;
    }, { timeout: 20000 });
    await notifyAdmins('ADMIN_RENTAL_REVIEW', submitted.id, rating + '/5 for rental #' + submitted.rentalListingId);
    return submitted;
  }

  async listForAdmin({ type = 'MARKETPLACE', listingId, rating, status, page = '1' }) {
    const positiveId = value => /^[1-9]\d*$/.test(value) && Number(value) <= 2147483647;
    if (!['MARKETPLACE', 'RENTAL'].includes(type) ||
        (status && !['PUBLISHED', 'HIDDEN', 'REMOVED'].includes(status)) ||
        (listingId && !positiveId(listingId)) || (rating && !/^[1-5]$/.test(rating)) ||
        !positiveId(page)) {
      throw reviewError(400, 'Invalid review filters.');
    }
    const where = { transactionType: type };
    const listingField = type === 'RENTAL' ? 'rentalListingId' : 'transactionId';
    if (listingId) where[listingField] = Number(listingId);
    if (rating) where.rating = Number(rating);
    if (status) where.status = status;

    // Keep the listing selector independent of the current rating, status and page.
    const [total, groups] = await Promise.all([
      prisma.review.count({ where }),
      prisma.review.groupBy({ by: [listingField], where: { transactionType: type } }),
    ]);
    const ids = groups.map(group => group[listingField]).filter(Number.isInteger);
    const limit = 6;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const current = Math.min(Number(page), totalPages);
    const model = type === 'MARKETPLACE' ? prisma.marketplaceProduct : prisma.rentalListing;
    const [items, reviews] = await Promise.all([
      model.findMany({ where: { id: { in: ids } }, select: { id: true, title: true } }),
      prisma.review.findMany({
        where, take: limit, skip: (current - 1) * limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: {
          id: true, transactionId: true, rentalListingId: true, rating: true, comment: true, status: true,
          createdAt: true, updatedAt: true,
          user: { select: { email: true, userProfile: { select: { fullName: true } } } },
          provider: { select: { displayName: true } },
        },
      }),
    ]);
    const titles = new Map(items.map(item => [item.id, item.title]));
    const listings = ids.map(id => ({ id, title: titles.get(id) || 'Deleted listing' }))
      .sort((a, b) => a.title.localeCompare(b.title) || a.id - b.id);
    return { reviews, listings, total, page: current, totalPages, limit };
  }

  async moderate(id, action, version) {
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647 ||
        !['hide', 'publish', 'delete'].includes(action) ||
        typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
      throw reviewError(400, 'Invalid review or action.');
    }
    const review = await prisma.review.findUnique({ where: { id }, select: { providerId: true } });
    if (!review) throw reviewError(404, 'This review no longer exists.');
    const { providerId } = review;
    return prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`;
      const where = { id, providerId, updatedAt: new Date(version) };
      const result = action === 'delete'
        ? await tx.review.deleteMany({ where })
        : await tx.review.updateMany({
            where: { ...where, status: action === 'hide' ? 'PUBLISHED' : 'HIDDEN' },
            data: { status: action === 'hide' ? 'HIDDEN' : 'PUBLISHED' },
          });
      if (!result.count) throw reviewError(409, 'Review changed. Refresh the list before trying again.');
      return refreshRating(tx, providerId);
    });
  }

  async editableReviews(userId) {
    const reviews = await prisma.review.findMany({
      where: { userId, status: 'PUBLISHED', createdAt: { gt: new Date(Date.now() - WINDOW_MS) } },
      select: { id: true, createdAt: true },
    });
    return reviews.map(({ id, createdAt }) => ({
      id, remainingMs: Math.max(0, createdAt.getTime() + WINDOW_MS - Date.now()),
    }));
  }

  async changeOwnReview(userId, id, changes) {
    if (!Number.isSafeInteger(id) || id < 1) throw reviewError(400, 'Invalid review ID.');
    const removing = changes === null;
    if (!removing && (!Number.isInteger(changes?.rating) || changes.rating < 1 || changes.rating > 5 ||
        (changes.comment !== undefined && (typeof changes.comment !== 'string' || changes.comment.length > 500)))) {
      throw reviewError(400, 'Choose 1 to 5 stars and use at most 500 characters.');
    }

    const review = await prisma.review.findFirst({
      where: { id, userId, status: 'PUBLISHED' },
      select: { providerId: true },
    });
    if (!review) throw reviewError(404, 'Review is unavailable.');
    const { providerId } = review;
    return prisma.$transaction(async tx => {
      // Serialize rating changes for this provider before checking the deadline.
      await tx.$queryRaw`SELECT id FROM provider_profiles WHERE id = ${providerId} FOR UPDATE`;
      const updated = await tx.review.updateMany({
        where: {
          id, userId, providerId, status: 'PUBLISHED',
          createdAt: { gt: new Date(Date.now() - WINDOW_MS) },
        },
        data: removing ? { status: 'REMOVED' } : {
          rating: changes.rating,
          ...(changes.comment !== undefined && { comment: changes.comment.trim() || null }),
        },
      });
      if (!updated.count) throw reviewError(409, 'This review is no longer available to change. Reviews can only be changed during the first hour.');
      return refreshRating(tx, providerId);
    });
  }

  /**
   * Check whether a user is eligible to review the provider for a marketplace product
   * @param {number} userId
   * @param {number} productId
   * @returns {Promise<{ canReview: boolean, hasReviewed: boolean, reason: string | null }>}
   */
  async checkMarketplaceEligibility(userId, productId) {
    if (!userId || !productId) {
      return { canReview: false, hasReviewed: false, reason: 'Invalid user or product.' };
    }

    const product = await prisma.marketplaceProduct.findUnique({
      where: { id: productId },
      include: { provider: true },
    });

    if (!product) {
      return { canReview: false, hasReviewed: false, reason: 'Product not found.' };
    }

    if (product.provider.userId === userId) {
      return { canReview: false, hasReviewed: false, reason: 'You cannot review your own listing.' };
    }

    const existingReview = await prisma.review.findUnique({
      where: {
        userId_transactionType_transactionId: {
          userId,
          transactionType: 'MARKETPLACE',
          transactionId: productId,
        },
      },
    });

    if (existingReview) {
      if (existingReview.status === 'REMOVED') {
        return { canReview: false, hasReviewed: false, reason: 'This review was removed.' };
      }
      return { canReview: false, hasReviewed: true, reason: 'You have already reviewed this provider for this purchase.' };
    }

    if (product.status !== 'SOLD') {
      return { canReview: false, hasReviewed: false, reason: 'Reviews can only be added after the product is marked as sold.' };
    }

    // Check if user is the recorded buyer
    if (product.buyerId) {
      if (product.buyerId !== userId) {
        return { canReview: false, hasReviewed: false, reason: 'Only the buyer of this product can leave a review.' };
      }
      return { canReview: true, hasReviewed: false, reason: null };
    }

    // Fallback when buyerId wasn't recorded: allow if user chatted about this product
    const conversation = await prisma.conversation.findFirst({
      where: {
        itemType: 'MARKETPLACE',
        itemId: productId,
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
      },
    });

    if (!conversation) {
      return { canReview: false, hasReviewed: false, reason: 'Only the buyer of this product can leave a review.' };
    }

    return { canReview: true, hasReviewed: false, reason: null };
  }

  /**
   * Create a provider service review for a purchased marketplace product
   * @param {number} userId
   * @param {{ productId: number, rating: number, comment?: string }} data
   */
  async createMarketplaceReview(userId, { productId, rating, comment }) {
    const numericProductId = Number(productId);
    const numericRating = Number(rating);

    if (!Number.isInteger(numericProductId) || numericProductId < 1) {
      throw new Error('Valid productId is required.');
    }
    if (!Number.isInteger(numericRating) || numericRating < 1 || numericRating > 5) {
      throw new Error('Rating must be a whole number between 1 and 5.');
    }

    const eligibility = await this.checkMarketplaceEligibility(userId, numericProductId);
    if (!eligibility.canReview) {
      throw new Error(eligibility.reason || 'You are not eligible to review this purchase.');
    }

    const product = await prisma.marketplaceProduct.findUnique({
      where: { id: numericProductId },
      include: { provider: true },
    });

    const trimmedComment = typeof comment === 'string' ? comment.trim() : '';

    const result = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM provider_profiles WHERE id = ${product.providerId} FOR UPDATE`;
      const review = await tx.review.create({
        data: {
          userId,
          providerId: product.providerId,
          transactionType: 'MARKETPLACE',
          transactionId: numericProductId,
          rating: numericRating,
          comment: trimmedComment || null,
          status: 'PUBLISHED',
        },
        include: {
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
      });

      const { overallRating, totalReviews } = await refreshRating(tx, product.providerId);

      const reviewerName =
        review.user?.userProfile?.fullName ||
        review.user?.email?.split('@')[0] ||
        'A buyer';
      const notification = await tx.notification.create({
        data: {
          recipientId: product.provider.userId,
          type: 'SYSTEM',
          title: 'New product review',
          content: `${reviewerName} rated "${product.title}" ${numericRating} out of 5 stars.`,
          referenceType: 'MARKETPLACE',
          referenceId: numericProductId,
        },
      });

      return { review, overallRating, totalReviews, notification };
    });

    await notifyAdmins('ADMIN_PRODUCT_REVIEW', result.review.id, result.review.rating + '/5 for product #' + numericProductId);
    return {
      review: {
        id: String(result.review.id),
        name:
          result.review.user?.userProfile?.fullName ||
          result.review.user?.email?.split('@')[0] ||
          'Verified Buyer',
        avatar: result.review.user?.userProfile?.profilePictureUrl || null,
        rating: result.review.rating,
        date: 'Today',
        comment: result.review.comment || '',
        verified: true,
        transactionType: result.review.transactionType,
      },
      overallRating: result.overallRating.toFixed(1),
      totalReviews: result.totalReviews,
      notification: result.notification,
    };
  }
}

export default new ReviewService();
