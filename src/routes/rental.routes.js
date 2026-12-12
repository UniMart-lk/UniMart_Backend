import { Router } from 'express';
import rentalController from '../controllers/rental.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';

const router = Router();

// Public routes
router.get('/', (req, res) => rentalController.getRentalFeed(req, res));
// Before /:id, which would otherwise treat "search" as a rental id
router.get('/search', (req, res) => rentalController.searchRentals(req, res));
router.get('/:id', (req, res) => rentalController.getRentalById(req, res));

// Authenticated routes
router.post('/', authenticate, (req, res) => rentalController.createRental(req, res));
router.get('/listings/:id/availability', authenticate, (req, res) => rentalController.getAvailabilityCalendar(req, res));
router.patch('/:id', authenticate, (req, res) => rentalController.updateRental(req, res));
router.patch('/:id/location', authenticate, (req, res) => rentalController.updateRentalLocation(req, res));
router.post('/:id/assets', authenticate, (req, res) => rentalController.addRentalAssets(req, res));
router.patch('/:id/assets/:assetId', authenticate, (req, res) => rentalController.updateRentalAsset(req, res));
router.delete('/:id/assets/:assetId', authenticate, (req, res) => rentalController.deleteRentalAsset(req, res));

export default router;
