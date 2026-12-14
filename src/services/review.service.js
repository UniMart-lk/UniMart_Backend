import prisma from '../config/prisma.js';

class ReviewService {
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

      const stats = await tx.review.aggregate({
        where: {
          providerId: product.providerId,
          status: 'PUBLISHED',
        },
        _avg: { rating: true },
        _count: { id: true },
      });

      const overallRating = Number((stats._avg.rating || numericRating).toFixed(2));
      const totalReviews = stats._count.id || 1;

      await tx.providerProfile.update({
        where: { id: product.providerId },
        data: {
          overallRating,
          totalReviews,
        },
      });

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
