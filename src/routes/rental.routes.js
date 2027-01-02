import { Router } from 'express';
import rentalController from '../controllers/rental.controller.js';
import rentalChatController from '../controllers/rentalChat.controller.js';
import { authenticate, optionalAuthenticate } from '../middlewares/auth.middleware.js';
import { parseMarketplaceImage } from '../middlewares/marketplaceUpload.middleware.js';

const router = Router();

// Public routes
router.get('/', (req, res) => rentalController.getRentalFeed(req, res));
// Before /:id, which would otherwise treat "search" as a rental id
router.get('/search', (req, res) => rentalController.searchRentals(req, res));
router.get('/favorites/search', authenticate, (req, res) => rentalController.searchRentals(req, res, req.user.id));
router.get('/favorites', authenticate, (req, res, next) => rentalController.getFavorites(req, res).catch(next));
router.post('/favorites/:id', authenticate, (req, res, next) => rentalController.setFavorite(req, res, true).catch(next));
router.delete('/favorites/:id', authenticate, (req, res, next) => rentalController.setFavorite(req, res, false).catch(next));
router.get('/my-listings', authenticate, (req, res) => rentalController.getMyListings(req, res));
// Rental chat between a booking's renter and the listing's provider
router.post('/requests/:bookingId/conversation', authenticate, (req, res) =>
  rentalChatController.openBookingConversation(req, res)
);
router.get('/conversations/:id/messages', authenticate, (req, res) => rentalChatController.getMessages(req, res));
router.post('/conversations/:id/messages', authenticate, (req, res) => rentalChatController.sendMessage(req, res));
router.post('/conversations/:id/report', authenticate, (req, res) => rentalChatController.reportParticipant(req, res));
router.put('/conversations/:id/block', authenticate, (req, res) => rentalChatController.setBlocked(req, res));
router.put('/conversations/:id/mute', authenticate, (req, res) => rentalChatController.setMuted(req, res));
router.get('/form-options', authenticate, (req, res) => rentalController.getFormOptions(req, res));
router.post('/images', authenticate, parseMarketplaceImage, (req, res) => rentalController.uploadRentalImage(req, res));
router.get('/:id', optionalAuthenticate, (req, res) => rentalController.getRentalById(req, res));
// Renter-facing extras of the details screen: free units per day, and the provider's published reviews
router.get('/:id/availability', (req, res) => rentalController.getPublicAvailability(req, res));
router.get('/:id/reviews', (req, res) => rentalController.getRentalReviews(req, res));

// Authenticated routes
router.post('/:id/report', authenticate, (req, res) => rentalController.reportListing(req, res));
router.post('/', authenticate, (req, res) => rentalController.createRental(req, res));
router.get('/listings/:id/availability', authenticate, (req, res) => rentalController.getAvailabilityCalendar(req, res));
router.get('/listings/:id/blackout-dates', authenticate, (req, res) => rentalController.listBlackouts(req, res));
router.post('/listings/:id/blackout-dates', authenticate, (req, res) => rentalController.createBlackout(req, res));
router.delete('/listings/:id/blackout-dates/:blackoutId', authenticate, (req, res) => rentalController.deleteBlackout(req, res));
router.patch('/:id', authenticate, (req, res) => rentalController.updateRental(req, res));
router.patch('/:id/availability', authenticate, (req, res, next) => rentalController.setListingAvailability(req, res).catch(next));
router.patch('/:id/location', authenticate, (req, res) => rentalController.updateRentalLocation(req, res));
router.post('/:id/assets', authenticate, (req, res) => rentalController.addRentalAssets(req, res));
router.patch('/:id/assets/:assetId', authenticate, (req, res) => rentalController.updateRentalAsset(req, res));
router.delete('/:id/assets/:assetId', authenticate, (req, res) => rentalController.deleteRentalAsset(req, res));

export default router;
