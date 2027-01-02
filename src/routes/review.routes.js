import { Router } from 'express';
import reviewController from '../controllers/review.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';

const router = Router();

router.get('/mine/editable', authenticate, reviewController.ownReviews);
router.patch('/:id', authenticate, reviewController.ownReviews);
router.delete('/:id', authenticate, reviewController.ownReviews);

router.get('/eligibility/:productId', authenticate, (req, res) =>
  reviewController.checkEligibility(req, res)
);

router.post('/', authenticate, (req, res) =>
  reviewController.createMarketplaceReview(req, res)
);

export default router;
