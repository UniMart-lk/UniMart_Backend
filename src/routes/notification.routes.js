import { Router } from 'express';
import notificationController from '../controllers/notification.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';

const router = Router();

router.use(authenticate);
router.get('/', (req, res) => notificationController.getNotifications(req, res));
router.patch('/:id/read', (req, res) => notificationController.markRead(req, res));

export default router;
