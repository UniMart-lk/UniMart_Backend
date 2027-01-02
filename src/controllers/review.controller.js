import reviewService from '../services/review.service.js';

class ReviewController {
  async adminReviews(req, res) {
    try {
      if (req.method === 'GET') {
        return res.json({ data: await reviewService.listForAdmin(req.query) });
      }
      const action = req.method === 'DELETE' ? 'delete' : req.body?.action;
      if (req.method === 'PATCH' && !['hide', 'publish'].includes(action)) {
        return res.status(400).json({ message: 'Choose hide or publish.' });
      }
      const data = await reviewService.moderate(Number(req.params.id), action, req.body?.updatedAt);
      return res.json({ data });
    } catch (error) {
      if (!error.statusCode) console.error('Admin review request failed', error);
      return res.status(error.statusCode || 500).json({
        message: error.statusCode ? error.message : 'Could not process the review request.',
      });
    }
  }

  async ownReviews(req, res) {
    try {
      const userId = req.user.id;
      const data = req.method === 'GET'
        ? await reviewService.editableReviews(userId)
        : await reviewService.changeOwnReview(userId, Number(req.params.id),
            req.method === 'DELETE' ? null : (req.body ?? {}));
      return res.json({ status: 'success', data });
    } catch (error) {
      return res.status(error.statusCode || 500).json({
        status: 'error',
        message: error.statusCode ? error.message : 'Could not process your review.',
      });
    }
  }

  /**
   * Check whether the logged-in user can review the provider for a marketplace product
   * GET /api/reviews/eligibility/:productId
   */
  async checkEligibility(req, res) {
    try {
      const userId = req.user?.id;
      const productId = Number(req.params.productId);

      if (!userId) {
        return res.status(401).json({
          status: 'error',
          message: 'Authentication required.',
        });
      }

      const result = await reviewService.checkMarketplaceEligibility(userId, productId);
      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      console.error('Failed to check review eligibility:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to check review eligibility.',
      });
    }
  }

  /**
   * Submit a provider review after purchasing a marketplace product
   * POST /api/reviews
   */
  async createMarketplaceReview(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({
          status: 'error',
          message: 'You must be logged in to submit a review.',
        });
      }

      const { productId, rating, comment } = req.body;
      const result = await reviewService.createMarketplaceReview(userId, {
        productId,
        rating,
        comment,
      });
      const { notification, ...reviewResult } = result;
      const io = req.app.get('io');
      if (io) {
        io.to(`user:${notification.recipientId}`).emit('notification:new', notification);
      }

      return res.status(201).json({
        status: 'success',
        message: 'Review submitted successfully.',
        data: reviewResult,
      });
    } catch (error) {
      console.error('Failed to create review:', error);
      return res.status(400).json({
        status: 'error',
        message: error.message || 'Failed to submit review.',
      });
    }
  }
}

export default new ReviewController();
