import { submitReport } from '../controllers/marketplaceReports.controller.js';
import { Router } from 'express';
import marketplaceController from '../controllers/marketplace.controller.js';
import { authenticate, optionalAuthenticate } from '../middlewares/auth.middleware.js';
import { parseMarketplaceImage } from '../middlewares/marketplaceUpload.middleware.js';

const router = Router();

// Categories route must precede /:id so 'categories' is not parsed as an id
router.get('/categories', (req, res) => marketplaceController.getCategories(req, res));

router.get('/purchases', authenticate, (req, res) => marketplaceController.getPurchases(req, res));

// My listings route (authenticated) - must precede /:id
router.get('/my-listings', authenticate, (req, res) => marketplaceController.getMyListings(req, res));

// Favorite routes must precede /:id
router.get('/favorites', authenticate, (req, res) => marketplaceController.getMyFavorites(req, res));
router.get('/favorites/:id', authenticate, (req, res) => marketplaceController.getFavoriteStatus(req, res));
router.post('/favorites/:id', authenticate, (req, res) => marketplaceController.addFavorite(req, res));
router.delete('/favorites/:id', authenticate, (req, res) => marketplaceController.removeFavorite(req, res));

// Product images are uploaded only through authenticated requests.
router.post('/images', authenticate, parseMarketplaceImage, (req, res) =>
  marketplaceController.uploadProductImage(req, res)
);

// Marketplace product feed (search, filter, sort, cursor pagination)
router.get('/', (req, res) => marketplaceController.getMarketplaceFeed(req, res));

// Product views are recorded only by the explicit marketplace card-click request.
router.post('/:id/view', optionalAuthenticate, (req, res) =>
  marketplaceController.recordProductView(req, res)
);

// Single product details
router.get('/:id', (req, res) => marketplaceController.getProductById(req, res));

// Create a new product listing (authenticated)
router.post('/', authenticate, (req, res) => marketplaceController.createProduct(req, res));

router.post('/:id/reports', authenticate, submitReport);

// Update an active listing or submit suspended edits for review
router.patch('/:id', authenticate, (req, res) =>
  marketplaceController.updateProductDetails(req, res)
);

// Update product status (e.g. mark as sold) (authenticated)
router.get('/:id/buyers', authenticate, (req, res) => marketplaceController.getBuyerCandidates(req, res));
router.patch('/:id/status', authenticate, (req, res) => marketplaceController.updateProductStatus(req, res));

// Delete a product listing (authenticated)
router.delete('/:id', authenticate, (req, res) => marketplaceController.deleteProduct(req, res));

export default router;
