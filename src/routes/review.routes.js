import { Router } from 'express';
import reviewController from '../controllers/review.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';

const router = Router();

router.get('/eligibility/:productId', authenticate, (req, res) =>
  reviewController.checkEligibility(req, res)
);

router.post('/', authenticate, (req, res) =>
  reviewController.createMarketplaceReview(req, res)
);

export default router;
