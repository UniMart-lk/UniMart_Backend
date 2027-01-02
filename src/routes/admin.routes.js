import { adminInbox, readAdminInbox } from '../services/adminNotifications.service.js';
import { listMarketplaceReports, reviewReport } from '../controllers/marketplaceReports.controller.js';
import {
  bulkDeleteAdminRentalListings,
  bulkUpdateAdminRentalListingStatus,
  getAdminRentalListingById,
  listAdminRentalListings,
  reviewAdminRentalReport,
  updateAdminRentalListingStatus,
} from '../controllers/adminRentalListings.controller.js';
import reviewController from '../controllers/review.controller.js';
import { dashboard, dashboardDetails } from '../controllers/dashboard.controller.js';
import { Router } from 'express';
import adminController from '../controllers/admin.controller.js';
import { authenticate, authorize } from '../middlewares/auth.middleware.js';

const router = Router();

// In development or demo, allow authenticated access or require ADMIN role
const requireAdmin = [authenticate, authorize('ADMIN')];

router.get('/notifications', requireAdmin, adminInbox);
router.patch('/notifications/read-all', requireAdmin, readAdminInbox);

router.get('/reviews', requireAdmin, reviewController.adminReviews);
router.patch('/reviews/:id', requireAdmin, reviewController.adminReviews);
router.delete('/reviews/:id', requireAdmin, reviewController.adminReviews);

router.get('/marketplace-reports', requireAdmin, listMarketplaceReports);
router.patch('/marketplace-listings/:id/reports/:reportId', requireAdmin, reviewReport);

// Marketplace listing inspection
router.get('/marketplace-listings', requireAdmin, (req, res) =>
  adminController.getMarketplaceListings(req, res)
);
router.patch('/marketplace-listings/:id/status', requireAdmin, (req, res) =>
  adminController.updateMarketplaceListingStatus(req, res)
);
router.get('/marketplace-listings/:id', requireAdmin, (req, res) =>
  adminController.getMarketplaceListingById(req, res)
);
router.delete('/marketplace-listings', requireAdmin, (req, res) =>
  adminController.bulkDeleteMarketplaceListings(req, res)
);

// Rental listing inspection & management
router.get('/rental-listings', requireAdmin, listAdminRentalListings);
router.patch('/rental-listings/bulk-status', requireAdmin, bulkUpdateAdminRentalListingStatus);
router.get('/rental-listings/:id', requireAdmin, getAdminRentalListingById);
router.patch('/rental-listings/:id/status', requireAdmin, updateAdminRentalListingStatus);
router.patch('/rental-listings/:id/reports/:reportId', requireAdmin, reviewAdminRentalReport);
router.delete('/rental-listings', requireAdmin, bulkDeleteAdminRentalListings);

// Provider management & verification
router.get('/providers', requireAdmin, (req, res) => adminController.getProviders(req, res));
router.get('/providers/pending', requireAdmin, (req, res) => adminController.getPendingProviders(req, res));
router.get('/providers/:id', requireAdmin, (req, res) => adminController.getProviderById(req, res));
router.get('/providers/:id/verification-document', requireAdmin, (req, res) => adminController.verificationDocument(req, res));
router.patch('/providers/:id/verify', requireAdmin, (req, res) => adminController.verifyProvider(req, res));

// User account management
router.get('/users', requireAdmin, (req, res) => adminController.getUsers(req, res));
router.patch('/users/bulk-status', requireAdmin, (req, res) => adminController.bulkUpdateUserStatus(req, res));
router.post('/users/bulk-delete', requireAdmin, (req, res) => adminController.bulkDeleteUsers(req, res));
router.get('/users/:id', requireAdmin, (req, res) => adminController.getUserById(req, res));
router.patch('/users/:id/status', requireAdmin, (req, res) => adminController.updateUserStatus(req, res));
router.delete('/users/:id', requireAdmin, (req, res) => adminController.deleteUser(req, res));

// Admin team & own profile management
router.get('/admins', requireAdmin, (req, res) => adminController.getAdmins(req, res));
router.post('/admins', requireAdmin, (req, res) => adminController.createAdmin(req, res));
router.put('/profile', requireAdmin, (req, res) => adminController.updateAdminProfile(req, res));
router.patch('/profile/password', requireAdmin, (req, res) => adminController.changeAdminPassword(req, res));

// Analytics summary & System Monitor
router.get('/analytics/dashboard', requireAdmin, dashboard);
router.get('/analytics/dashboard/:kind', requireAdmin, dashboardDetails);
router.get('/analytics/metrics', requireAdmin, (req, res) => adminController.getMetrics(req, res));
router.get('/system-monitor', requireAdmin, (req, res) => adminController.getSystemMonitor(req, res));
router.patch('/system-monitor/maintenance', requireAdmin, (req, res) =>
  adminController.updateMaintenanceMode(req, res)
);
router.patch('/system-monitor/thresholds', requireAdmin, (req, res) =>
  adminController.updateSystemThresholds(req, res)
);

export default router;

