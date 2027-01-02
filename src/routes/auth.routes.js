import { Router } from 'express';
import { parseProfileUpdate } from '../middlewares/verificationUpload.middleware.js';
import authController from '../controllers/auth.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { parseProfilePhoto } from '../middlewares/marketplaceUpload.middleware.js';

const router = Router();

// Public routes
router.post('/login', (req, res) => authController.login(req, res));
router.post('/google', (req, res) => authController.googleLogin(req, res));
router.post('/admin/login', (req, res) => authController.adminLogin(req, res));
router.post('/send-verification-otp', (req, res) => authController.sendVerificationOtp(req, res));
router.post('/register', (req, res) => authController.register(req, res));
router.post('/forgot-password', (req, res) => authController.forgotPassword(req, res));
router.post('/verify-reset-code', (req, res) => authController.verifyResetCode(req, res));
router.post('/reset-password', (req, res) => authController.resetPassword(req, res));

// Protected routes (to verify token using auth middleware)
router.get('/me', authenticate, (req, res) => authController.getMe(req, res));
router.get('/profile/verification-document', authenticate, (req, res) => authController.verificationDocument(req, res));
router.post('/profile/photo', authenticate, parseProfilePhoto, (req, res) =>
  authController.updateProfilePhoto(req, res)
);
router.put('/profile', authenticate, parseProfileUpdate, (req, res) => authController.updateProfile(req, res));

export default router;
