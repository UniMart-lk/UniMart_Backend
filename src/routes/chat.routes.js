import { Router } from 'express';
import chatController from '../controllers/chat.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { parseChatImage } from '../middlewares/marketplaceUpload.middleware.js';

const router = Router();

router.use(authenticate);
router.get('/', (req, res) => chatController.getConversations(req, res));
router.post('/booking/:bookingId', (req, res) => chatController.openBookingChat(req, res));
router.post('/rental/:listingId', (req, res) => chatController.createRentalConversation(req, res));
router.post('/marketplace/:productId', (req, res) =>
  chatController.createMarketplaceConversation(req, res)
);
router.get('/:id', (req, res) => chatController.getConversation(req, res));
router.post('/:id/images', parseChatImage, (req, res) => chatController.uploadImage(req, res));
router.post('/:id/messages', (req, res) => chatController.sendMessage(req, res));
router.patch('/:id/read', (req, res) => chatController.markConversationRead(req, res));

export default router;
