import bcrypt from 'bcryptjs';
import { deleteAccounts } from '../services/accountDeletion.service.js';
import prisma from '../config/prisma.js';
import { evidenceLink } from '../services/verificationStorage.service.js';
import emailService from '../services/email.service.js';
import {
  getSystemMonitorSnapshot,
  updateAlertThresholds,
  updateMaintenanceState,
} from '../services/systemMonitor.service.js';

class AdminController {
  async verificationDocument(req, res) {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ message: 'Invalid provider ID.' });
    try {
      const provider = await prisma.providerProfile.findUnique({
        where: { id },
        select: { userId: true, verificationDocUrl: true },
      });
      if (!provider) return res.status(404).json({ message: 'Provider not found.' });
      const url = await evidenceLink(provider.userId, provider.verificationDocUrl, req.query.download === '1');
      res.set('Cache-Control', 'private, no-store');
      return res.json({ status: 'success', data: { url } });
    } catch (error) {
      return res.status(error.statusCode || 500).json({ status: 'error', message: 'Unable to open verification document.' });
    }
  }

  /**
   * List marketplace products for admin inspection, including non-available statuses.
   * GET /api/admin/marketplace-listings
   */
  async getMarketplaceListings(req, res) {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
      const skip = (page - 1) * limit;
      const { search, status, category, sort } = req.query;
      const allowedStatuses = ['AVAILABLE', 'SOLD', 'DEACTIVATED', 'REPORTED', 'OPEN_REPORTS', 'PENDING_REVIEW'];

      if (status && !allowedStatuses.includes(String(status).toUpperCase())) {
        return res.status(400).json({
          status: 'error',
          message: `Status must be one of: ${allowedStatuses.join(', ')}.`,
        });
      }

      const reportedRecords = await prisma.report.findMany({
        where: {
          entityType: 'MARKETPLACE_LISTING',
          status: { in: ['PENDING', 'UNDER_REVIEW'] },
        },
        select: {
          entityId: true,
          id: true,
          reasonType: true,
          description: true,
          status: true,
          createdAt: true,
          reporter: { select: { id: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      });
      const reportedListingIds = [...new Set(reportedRecords.map((report) => report.entityId))];

      const where = {};
      if (status) {
        const normalizedStatus = String(status).toUpperCase();
        if (normalizedStatus === 'OPEN_REPORTS') {
          where.id = { in: reportedListingIds };
        } else {
          where.status = normalizedStatus;
        }
      }
      if (category) {
        where.category = { name: String(category) };
      }
      if (search && String(search).trim()) {
        const term = String(search).trim();
        where.OR = [
          { title: { contains: term } },
          { description: { contains: term } },
          { provider: { is: { displayName: { contains: term } } } },
          { provider: { is: { user: { is: { email: { contains: term } } } } } },
          {
            provider: {
              is: {
                user: {
                  is: {
                    userProfile: {
                      is: { fullName: { contains: term } },
                    },
                  },
                },
              },
            },
          },
        ];
        // Prefixing an ID with # excludes unrelated numeric matches in listing text.
        if (/^#?[0-9]+$/.test(term)) {
          const id = Number(term.replace(/^#/, ''));
          const matches = id > 0 && id <= 2147483647 ? [{ id }] : [];
          where.OR = term.startsWith('#') ? matches : [...matches, ...where.OR];
        }
      }

      let orderBy = { createdAt: 'desc' };
      if (sort === 'oldest') orderBy = { createdAt: 'asc' };
      else if (sort === 'price_asc') orderBy = { price: 'asc' };
      else if (sort === 'price_desc') orderBy = { price: 'desc' };
      else if (sort === 'title_asc') orderBy = { title: 'asc' };

      const baseWhere = {};
      if (category) baseWhere.category = { name: String(category) };
      if (search && String(search).trim()) {
        Object.assign(baseWhere, { OR: where.OR });
      }

      const [listings, total, allCount, availableCount, soldCount, deactivatedCount, pendingCount, reportedCount, openReportCount, categories] =
        await Promise.all([
          prisma.marketplaceProduct.findMany({
            where,
            skip,
            take: limit,
            orderBy,
            include: {
              category: { select: { id: true, name: true, slug: true } },
              images: {
                select: { id: true, imageUrl: true, isPrimary: true },
                orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
              },
              provider: {
                select: {
                  id: true,
                  userId: true,
                  displayName: true,
                  description: true,
                  providerType: true,
                  verificationStatus: true,
                  overallRating: true,
                  totalReviews: true,
                  createdAt: true,
                  user: {
                    select: {
                      id: true,
                      email: true,
                      contactNumber: true,
                      status: true,
                      createdAt: true,
                      userProfile: true,
                    },
                  },
                },
              },
              buyer: {
                select: {
                  id: true,
                  email: true,
                  userProfile: { select: { fullName: true } },
                },
              },
            },
          }),
          prisma.marketplaceProduct.count({ where }),
          prisma.marketplaceProduct.count({ where: baseWhere }),
          prisma.marketplaceProduct.count({ where: { ...baseWhere, status: 'AVAILABLE' } }),
          prisma.marketplaceProduct.count({ where: { ...baseWhere, status: 'SOLD' } }),
          prisma.marketplaceProduct.count({ where: { ...baseWhere, status: 'DEACTIVATED' } }),
          prisma.marketplaceProduct.count({ where: { ...baseWhere, status: 'PENDING_REVIEW' } }),
          prisma.marketplaceProduct.count({ where: { ...baseWhere, status: 'REPORTED' } }),
          reportedListingIds.length
            ? prisma.marketplaceProduct.count({
                where: { ...baseWhere, id: { in: reportedListingIds } },
              })
            : Promise.resolve(0),
          prisma.category.findMany({
            where: { type: 'MARKETPLACE', isActive: true },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
          }),
        ]);

      const reportsByListing = new Map();
      for (const report of reportedRecords) {
        const reports = reportsByListing.get(report.entityId) || [];
        reports.push(report);
        reportsByListing.set(report.entityId, reports);
      }

      const data = listings.map((listing) => ({
        ...listing,
        reports: reportsByListing.get(listing.id) || [],
      }));

      return res.status(200).json({
        status: 'success',
        results: listings.length,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
        counts: {
          all: allCount,
          available: availableCount,
          sold: soldCount,
          deactivated: deactivatedCount,
          reported: reportedCount,
          pending: pendingCount,
          openReports: openReportCount,
        },
        data: { listings: data, categories },
      });
    } catch (error) {
      console.error('Failed to retrieve admin marketplace listings:', error);
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching marketplace listings.',
      });
    }
  }

  /**
   * Fetch a single marketplace listing for admin inspection.
   * GET /api/admin/marketplace-listings/:id
   */
  async getMarketplaceListingById(req, res) {
    try {
      const listingId = Number(req.params.id);
      if (!Number.isInteger(listingId) || listingId < 1) {
        return res.status(400).json({ status: 'error', message: 'Invalid marketplace listing ID.' });
      }

      const listing = await prisma.marketplaceProduct.findUnique({
        where: { id: listingId },
        include: {
          category: { select: { id: true, name: true, slug: true } },
          images: {
            select: { id: true, imageUrl: true, isPrimary: true },
            orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
          },
          provider: {
            select: {
              id: true,
              userId: true,
              displayName: true,
              description: true,
              providerType: true,
              verificationStatus: true,
              overallRating: true,
              totalReviews: true,
              createdAt: true,
              user: {
                select: {
                  id: true,
                  email: true,
                  contactNumber: true,
                  status: true,
                  createdAt: true,
                  userProfile: true,
                },
              },
            },
          },
          buyer: {
            select: {
              id: true,
              email: true,
              userProfile: { select: { fullName: true } },
            },
          },
        },
      });

      if (!listing) {
        return res.status(404).json({ status: 'error', message: 'Marketplace listing not found.' });
      }

      const reports = await prisma.report.findMany({
        where: { entityType: 'MARKETPLACE_LISTING', entityId: listingId },
        select: {
          id: true,
          reasonType: true,
          description: true,
          status: true,
          createdAt: true,
          reporter: { select: { id: true, email: true } },
        },
        orderBy: { createdAt: 'desc' },
      });

      return res.status(200).json({
        status: 'success',
        data: { listing: { ...listing, reports } },
      });
    } catch (error) {
      console.error('Failed to retrieve admin marketplace listing:', error);
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching marketplace listing.',
      });
    }
  }

  /**
   * Suspend or reactivate a marketplace listing and notify its provider.
   * PATCH /api/admin/marketplace-listings/:id/status
   */
  async updateMarketplaceListingStatus(req, res) {
    try {
      const listingId = Number(req.params.id);
      if (!Number.isInteger(listingId) || listingId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid marketplace listing ID.',
        });
      }

      const status = String(req.body?.status || '').toUpperCase();
      if (!['AVAILABLE', 'DEACTIVATED'].includes(status)) {
        return res.status(400).json({
          status: 'error',
          message: 'Status must be AVAILABLE or DEACTIVATED.',
        });
      }

      const rawNote = req.body?.note;
      if (rawNote !== undefined && typeof rawNote !== 'string') {
        return res.status(400).json({
          status: 'error',
          message: 'The note must be text.',
        });
      }
      const note = rawNote?.trim() || '';
      if (note.length > 1000) {
        return res.status(400).json({
          status: 'error',
          message: 'The note must be 1000 characters or fewer.',
        });
      }

      const result = await prisma.$transaction(async (tx) => {
        const listing = await tx.marketplaceProduct.findUnique({
          where: { id: listingId },
          select: {
            id: true,
            title: true,
            status: true,
            provider: {
              select: {
                userId: true,
              },
            },
          },
        });

        if (!listing) return null;

        if (
          (status === 'DEACTIVATED' && !['AVAILABLE', 'PENDING_REVIEW'].includes(listing.status)) ||
          (status === 'AVAILABLE' && !['DEACTIVATED', 'PENDING_REVIEW'].includes(listing.status))
        ) {
          return { invalidTransition: true, currentStatus: listing.status };
        }

        const updatedListing = await tx.marketplaceProduct.update({
          where: { id: listingId, status: listing.status },
          data: { status },
        });

        const actionText = status === 'DEACTIVATED' ? 'suspended' : 'reactivated';
        const content = `Your marketplace listing "${listing.title}" was ${actionText} by UniMart administration.${
          note ? `\nReason: ${note}` : ''
        }`;
        const notification = await tx.notification.create({
          data: {
            recipientId: listing.provider.userId,
            type: 'SYSTEM',
            title: status === 'DEACTIVATED'
              ? 'Marketplace listing suspended'
              : 'Marketplace listing reactivated',
            content,
            referenceType: 'MARKETPLACE',
            referenceId: listing.id,
          },
        });

        return { listing: updatedListing, notification };
      });

      if (!result) {
        return res.status(404).json({
          status: 'error',
          message: 'Marketplace listing not found.',
        });
      }
      if (result.invalidTransition) {
        return res.status(409).json({
          status: 'error',
          message: `Cannot change listing from ${result.currentStatus} to ${status}.`,
        });
      }

      const io = req.app.get('io');
      if (io) {
        io.to(`user:${result.notification.recipientId}`).emit(
          'notification:new',
          result.notification
        );
      }

      return res.status(200).json({
        status: 'success',
        message: `Marketplace listing ${status === 'DEACTIVATED' ? 'suspended' : 'reactivated'} and provider notified.`,
        data: { listing: result.listing },
      });
    } catch (error) {
      console.error('Failed to update admin marketplace listing status:', error);
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while updating marketplace listing.',
      });
    }
  }

  /**
   * Permanently delete selected marketplace listings and notify each provider.
   * DELETE /api/admin/marketplace-listings
   */
  async bulkDeleteMarketplaceListings(req, res) {
    try {
      const rawIds = req.body?.ids;
      if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 100) {
        return res.status(400).json({
          status: 'error',
          message: 'Select between 1 and 100 marketplace listings to delete.',
        });
      }

      const ids = [...new Set(rawIds.map(Number))];
      if (ids.some((id) => !Number.isInteger(id) || id < 1)) {
        return res.status(400).json({
          status: 'error',
          message: 'Listing IDs must be positive whole numbers.',
        });
      }

      const rawNote = req.body.note;
      if (rawNote !== undefined && typeof rawNote !== 'string') {
        return res.status(400).json({
          status: 'error',
          message: 'The note must be text.',
        });
      }
      const note = rawNote?.trim() || '';
      if (note.length > 1000) {
        return res.status(400).json({
          status: 'error',
          message: 'The note must be 1000 characters or fewer.',
        });
      }

      const result = await prisma.$transaction(async (tx) => {
        const listings = await tx.marketplaceProduct.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            title: true,
            provider: { select: { userId: true } },
          },
        });
        if (listings.length !== ids.length) return null;

        await tx.marketplaceProduct.deleteMany({ where: { id: { in: ids } } });
        const notifications = await Promise.all(
          listings.map((listing) =>
            tx.notification.create({
              data: {
                recipientId: listing.provider.userId,
                type: 'SYSTEM',
                title: 'Marketplace listing removed',
                content: `Your marketplace listing "${listing.title}" was removed by UniMart administration.${
                  note ? `\nReason: ${note}` : ''
                }`,
                referenceType: 'ADMIN_NOTICE',
              },
            })
          )
        );

        return { listings, notifications };
      });

      if (!result) {
        return res.status(404).json({
          status: 'error',
          message: 'One or more selected marketplace listings no longer exist. Refresh and try again.',
        });
      }

      const io = req.app.get('io');
      if (io) {
        result.notifications.forEach((notification) => {
          io.to(`user:${notification.recipientId}`).emit('notification:new', notification);
        });
      }

      return res.status(200).json({
        status: 'success',
        message: `${result.listings.length} marketplace listing(s) deleted and provider(s) notified.`,
        data: { deletedCount: result.listings.length },
      });
    } catch (error) {
      console.error('Failed to bulk delete admin marketplace listings:', error);
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while deleting marketplace listings.',
      });
    }
  }

  /**
   * List all platform providers with pagination, filtering, sorting, and counts
   * GET /api/admin/providers
   */
  async getProviders(req, res) {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
      const skip = (page - 1) * limit;

      const {
        providerType,
        verificationStatus,
        excludeVerificationStatus,
        accountStatus,
        search,
        sort,
      } = req.query;

      const baseWhere = {};
      if (excludeVerificationStatus) {
        baseWhere.verificationStatus = { not: excludeVerificationStatus };
      } else if (verificationStatus && verificationStatus === 'VERIFIED') {
        baseWhere.verificationStatus = 'VERIFIED';
      }

      const where = { ...baseWhere };
      if (providerType) where.providerType = providerType;
      if (verificationStatus) where.verificationStatus = verificationStatus;
      if (accountStatus) {
        where.user = { is: { status: accountStatus } };
      }

      if (search && search.trim()) {
        const term = search.trim();
        where.OR = [
          { displayName: { contains: term } },
          { user: { is: { email: { contains: term } } } },
          { user: { is: { contactNumber: { contains: term } } } },
          { user: { is: { userProfile: { is: { fullName: { contains: term } } } } } },
        ];
      }

      let orderBy = { createdAt: 'desc' };
      if (sort === 'oldest') {
        orderBy = { createdAt: 'asc' };
      } else if (sort === 'name_asc') {
        orderBy = { displayName: 'asc' };
      } else if (sort === 'rating_desc') {
        orderBy = { overallRating: 'desc' };
      }

      const [
        providers,
        totalCount,
        allCount,
        studentProviderCount,
        externalProviderCount,
        pendingCount,
        verifiedCount,
        rejectedCount,
        suspendedCount,
      ] = await Promise.all([
        prisma.providerProfile.findMany({
          where,
          skip,
          take: limit,
          include: {
            user: {
              select: {
                id: true,
                email: true,
                contactNumber: true,
                role: true,
                status: true,
                emailVerified: true,
                createdAt: true,
                userProfile: true,
              },
            },
            _count: {
              select: {
                marketplaceProducts: true,
                rentalListings: true,
                reviewsReceived: true,
              },
            },
          },
          orderBy,
        }),
        prisma.providerProfile.count({ where }),
        prisma.providerProfile.count({ where: baseWhere }),
        prisma.providerProfile.count({
          where: { ...baseWhere, providerType: 'STUDENT_PROVIDER' },
        }),
        prisma.providerProfile.count({
          where: { ...baseWhere, providerType: 'EXTERNAL_PROVIDER' },
        }),
        prisma.providerProfile.count({ where: { verificationStatus: 'PENDING' } }),
        prisma.providerProfile.count({ where: { verificationStatus: 'VERIFIED' } }),
        prisma.providerProfile.count({ where: { verificationStatus: 'REJECTED' } }),
        prisma.providerProfile.count({
          where: { ...baseWhere, user: { is: { status: 'SUSPENDED' } } },
        }),
      ]);

      return res.status(200).json({
        status: 'success',
        results: providers.length,
        total: totalCount,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
        counts: {
          all: allCount,
          studentProviders: studentProviderCount,
          externalProviders: externalProviderCount,
          pending: pendingCount,
          verified: verifiedCount,
          rejected: rejectedCount,
          suspended: suspendedCount,
        },
        data: { providers },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching providers.',
      });
    }
  }

  /**
   * Fetch detailed single provider profile by provider ID
   * GET /api/admin/providers/:id
   */
  async getProviderById(req, res) {
    try {
      const providerId = parseInt(req.params.id, 10);
      if (!providerId || isNaN(providerId)) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid provider ID.',
        });
      }

      const provider = await prisma.providerProfile.findUnique({
        where: { id: providerId },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              contactNumber: true,
              role: true,
              status: true,
              emailVerified: true,
              createdAt: true,
              userProfile: true,
            },
          },
          _count: {
            select: {
              marketplaceProducts: true,
              rentalListings: true,
              reviewsReceived: true,
            },
          },
        },
      });

      if (!provider) {
        return res.status(404).json({
          status: 'error',
          message: 'Provider profile not found.',
        });
      }

      const profile = provider.user?.userProfile;
      const duplicateConditions = [];
      if (profile?.universityIdNumber) {
        duplicateConditions.push({ universityIdNumber: profile.universityIdNumber });
      }
      if (profile?.nicNumber) {
        duplicateConditions.push({ nicNumber: profile.nicNumber });
      }

      const [duplicateCount, activeReportCount] = await Promise.all([
        duplicateConditions.length > 0
          ? prisma.userProfile.count({
              where: {
                userId: { not: provider.userId },
                OR: duplicateConditions,
              },
            })
          : Promise.resolve(0),
        prisma.report.count({
          where: {
            reportedUserId: provider.userId,
            status: { not: 'DISMISSED' },
          },
        }),
      ]);

      const verificationChecks = {
        noDuplicateAccount: duplicateCount === 0,
        noViolations: activeReportCount === 0,
        profileCompleted: Boolean(profile?.isCompleted),
        hasVerificationDoc: Boolean(
          provider.verificationDocUrl || profile?.privacySettings?.studentEvidenceUrl
        ),
        activeReportCount,
      };

      return res.status(200).json({
        status: 'success',
        data: {
          provider: {
            ...provider,
            verificationChecks,
          },
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching provider details.',
      });
    }
  }

  /**
   * Get all pending provider verification applications
   * GET /api/admin/providers/pending
   */
  async getPendingProviders(req, res) {
    try {
      const providers = await prisma.providerProfile.findMany({
        where: {
          verificationStatus: 'PENDING',
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              contactNumber: true,
              status: true,
              createdAt: true,
              userProfile: true,
            },
          },
        },
        orderBy: {
          createdAt: 'desc',
        },
      });

      return res.status(200).json({
        status: 'success',
        results: providers.length,
        data: {
          providers,
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching pending providers.',
      });
    }
  }

  /**
   * Admin approve or reject a provider verification application
   * PATCH /api/admin/providers/:id/verify
   */
  async verifyProvider(req, res) {
    try {
      const providerId = parseInt(req.params.id, 10);
      const { status, rejectionReason } = req.body || {};

      if (!providerId || isNaN(providerId)) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid provider ID.',
        });
      }

      if (!['VERIFIED', 'REJECTED', 'PENDING'].includes(status)) {
        return res.status(400).json({
          status: 'error',
          message: 'Status must be VERIFIED, REJECTED, or PENDING.',
        });
      }

      const existingProvider = await prisma.providerProfile.findUnique({
        where: { id: providerId },
      });

      if (!existingProvider) {
        return res.status(404).json({
          status: 'error',
          message: 'Provider profile not found.',
        });
      }

      const isVerified = status === 'VERIFIED';
      const isRejected = status === 'REJECTED';

      const updated = await prisma.providerProfile.update({
        where: { id: providerId },
        data: {
          verificationStatus: status,
          verifiedAt: isVerified ? new Date() : null,
          rejectionReason: isVerified
            ? null
            : rejectionReason ||
              (isRejected
                ? 'Verification document did not meet criteria.'
                : 'Additional verification details or documents requested by admin.'),
        },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              contactNumber: true,
              status: true,
              emailVerified: true,
              createdAt: true,
              userProfile: true,
            },
          },
          _count: {
            select: {
              marketplaceProducts: true,
              rentalListings: true,
              reviewsReceived: true,
            },
          },
        },
      });

      // Notify provider asynchronously
      const notifTitle = isVerified
        ? 'Provider Account Verified'
        : isRejected
          ? 'Provider Verification Rejected'
          : 'Additional Verification Info Requested';
      const notifContent = isVerified
        ? 'Congratulations! Your UniMart provider verification has been approved by an administrator.'
        : updated.rejectionReason;

      prisma.notification
        .create({
          data: {
            recipientId: existingProvider.userId,
            type: 'VERIFICATION_UPDATE',
            title: notifTitle,
            content: notifContent,
            referenceType: 'PROVIDER_PROFILE',
            referenceId: existingProvider.id,
          },
        })
        .catch(() => {});

      // Send "Profile Verified" email once admin approves the provider
      if (isVerified && existingProvider.verificationStatus !== 'VERIFIED') {
        const accountLabel =
          updated.providerType === 'EXTERNAL_PROVIDER'
            ? 'External Provider'
            : 'Student Provider';

        emailService
          .sendProfileCompletedEmail({
            to: updated.user.email,
            fullName:
              updated.user.userProfile?.fullName || updated.displayName,
            accountType: accountLabel,
          })
          .catch((err) => {
            console.warn(
              '[EmailService] Provider verification email failed:',
              err.message
            );
          });
      }

      return res.status(200).json({
        status: 'success',
        message: `Provider verification status updated to ${status}.`,
        data: {
          provider: updated,
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while verifying provider.',
      });
    }
  }

  /**
   * List all platform users with pagination, filtering, sorting, and tab counts
   * GET /api/admin/users
   */
  async getUsers(req, res) {
    try {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1);
      const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
      const skip = (page - 1) * limit;

      const { role, status, userType, search, sort, excludeRole } = req.query;

      const baseWhere = {};
      if (role) {
        baseWhere.role = role;
        if (role === 'USER') {
          baseWhere.providerProfile = { is: null };
        }
      } else if (excludeRole) {
        baseWhere.role = { not: excludeRole };
      }

      const where = { ...baseWhere };
      if (status) where.status = status;
      if (userType) {
        where.userProfile = { is: { userType } };
      }
      if (search && search.trim()) {
        const term = search.trim();
        where.OR = [
          { email: { contains: term } },
          { contactNumber: { contains: term } },
          { userProfile: { is: { fullName: { contains: term } } } },
        ];
      }

      let orderBy = { createdAt: 'desc' };
      if (sort === 'oldest') {
        orderBy = { createdAt: 'asc' };
      } else if (sort === 'name_asc') {
        orderBy = { userProfile: { fullName: 'asc' } };
      }

      const [
        users,
        totalCount,
        allCount,
        studentCount,
        externalCount,
        suspendedCount,
      ] = await Promise.all([
        prisma.user.findMany({
          where,
          skip,
          take: limit,
          select: {
            id: true,
            email: true,
            contactNumber: true,
            role: true,
            status: true,
            emailVerified: true,
            createdAt: true,
            userProfile: true,
            providerProfile: {
              select: {
                id: true,
                providerType: true,
                displayName: true,
                verificationStatus: true,
              },
            },
          },
          orderBy,
        }),
        prisma.user.count({ where }),
        prisma.user.count({ where: baseWhere }),
        prisma.user.count({
          where: { ...baseWhere, userProfile: { is: { userType: 'STUDENT' } } },
        }),
        prisma.user.count({
          where: { ...baseWhere, userProfile: { is: { userType: 'EXTERNAL' } } },
        }),
        prisma.user.count({
          where: { ...baseWhere, status: 'SUSPENDED' },
        }),
      ]);

      return res.status(200).json({
        status: 'success',
        results: users.length,
        total: totalCount,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(totalCount / limit)),
        counts: {
          all: allCount,
          students: studentCount,
          external: externalCount,
          suspended: suspendedCount,
        },
        data: { users },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching users.',
      });
    }
  }

  /**
   * Fetch detailed single user record for Admin User Details inspection
   * GET /api/admin/users/:id
   */
  async getUserById(req, res) {
    try {
      const targetUserId = parseInt(req.params.id, 10);
      if (!targetUserId || isNaN(targetUserId)) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid user ID.',
        });
      }

      const user = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: {
          id: true,
          email: true,
          contactNumber: true,
          role: true,
          status: true,
          emailVerified: true,
          createdAt: true,
          updatedAt: true,
          userProfile: true,
          providerProfile: true,
          _count: {
            select: {
              bookings: true,
              reviews: true,
              filedReports: true,
            },
          },
        },
      });

      if (!user) {
        return res.status(404).json({
          status: 'error',
          message: 'User not found.',
        });
      }

      return res.status(200).json({
        status: 'success',
        data: { user },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching user details.',
      });
    }
  }

  /**
   * Update user account status (ACTIVE, SUSPENDED, DEACTIVATED)
   * PATCH /api/admin/users/:id/status
   */
  async updateUserStatus(req, res) {
    try {
      const targetUserId = parseInt(req.params.id, 10);
      const { status } = req.body || {};

      if (!targetUserId || isNaN(targetUserId)) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid user ID.',
        });
      }

      if (!['ACTIVE', 'SUSPENDED', 'DEACTIVATED'].includes(status)) {
        return res.status(400).json({
          status: 'error',
          message: 'Status must be ACTIVE, SUSPENDED, or DEACTIVATED.',
        });
      }

      const existing = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, role: true },
      });

      if (!existing) {
        return res.status(404).json({
          status: 'error',
          message: 'User not found.',
        });
      }

      if (existing.role === 'ADMIN' && status !== 'ACTIVE') {
        return res.status(403).json({
          status: 'error',
          message: 'Administrator accounts cannot be suspended or deactivated here.',
        });
      }

      const updatedUser = await prisma.user.update({
        where: { id: targetUserId },
        data: { status },
        select: {
          id: true,
          email: true,
          role: true,
          status: true,
          updatedAt: true,
        },
      });

      return res.status(200).json({
        status: 'success',
        message: `User account status updated to ${status}.`,
        data: { user: updatedUser },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while updating user status.',
      });
    }
  }

  /**
   * Bulk update status for selected non-admin users
   * PATCH /api/admin/users/bulk-status
   */
  async bulkUpdateUserStatus(req, res) {
    try {
      const { ids, status } = req.body || {};

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({
          status: 'error',
          message: 'Please select at least one user.',
        });
      }

      if (!['ACTIVE', 'SUSPENDED', 'DEACTIVATED'].includes(status)) {
        return res.status(400).json({
          status: 'error',
          message: 'Status must be ACTIVE, SUSPENDED, or DEACTIVATED.',
        });
      }

      const numericIds = ids
        .map((id) => parseInt(id, 10))
        .filter((id) => Number.isInteger(id) && id > 0 && id !== req.user?.id);

      if (numericIds.length === 0) {
        return res.status(400).json({
          status: 'error',
          message: 'No valid target user IDs provided.',
        });
      }

      const result = await prisma.user.updateMany({
        where: {
          id: { in: numericIds },
          role: { not: 'ADMIN' },
        },
        data: { status },
      });

      return res.status(200).json({
        status: 'success',
        message: `Updated ${result.count} user(s) to ${status}.`,
        data: { updatedCount: result.count },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error during bulk status update.',
      });
    }
  }

  /**
   * Delete a non-admin user account
   * DELETE /api/admin/users/:id
   */
  async deleteUser(req, res) {
    try {
      const targetUserId = Number(req.params.id);
      if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid user ID.',
        });
      }

      const existing = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: { id: true, role: true },
      });

      if (!existing) {
        return res.status(404).json({
          status: 'error',
          message: 'User not found.',
        });
      }

      if (existing.role === 'ADMIN' || existing.id === req.user?.id) {
        return res.status(403).json({
          status: 'error',
          message: 'Administrator accounts cannot be deleted.',
        });
      }

      const result = await deleteAccounts([targetUserId], req.user.id);
      if (!result.count) return res.status(409).json({ status: 'error', message: 'Account no longer eligible for deletion.' });

      return res.status(200).json({
        status: 'success',
        message: result.imagesPending ? 'Account deleted. Some images remain in storage. Retrying cleanup.' : 'User account deleted successfully.',
      });
    } catch (error) {
      console.error('Account deletion failed', error);
      return res.status(500).json({ status: 'error', message: 'Account deletion failed. Refresh the list and try again.' });
    }
  }

  /**
   * Bulk delete selected non-admin user accounts
   * POST /api/admin/users/bulk-delete
   */
  async bulkDeleteUsers(req, res) {
    try {
      const { ids } = req.body || {};

      if (!Array.isArray(ids) || ids.length === 0) {
        return res.status(400).json({
          status: 'error',
          message: 'Please select at least one user to delete.',
        });
      }

      const numericIds = ids.map(id => /^\d+$/.test(String(id)) && !Array.isArray(id) ? Number(id) : NaN);
      if (numericIds.some(id => !Number.isSafeInteger(id) || id <= 0)) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid user ID in selection.',
        });
      }

      const result = await deleteAccounts(numericIds, req.user.id);

      return res.status(200).json({
        status: 'success',
        message: `Deleted ${result.count} user account(s).` + (result.imagesPending ? ' Some images remain in storage. Retrying cleanup.' : ''),
        data: { deletedCount: result.count },
      });
    } catch (error) {
      console.error('Account deletion failed', error);
      return res.status(500).json({ status: 'error', message: 'Account deletion failed. Refresh the list and try again.' });
    }
  }

  /**
   * System summary metrics for the Admin Overview Dashboard
   * GET /api/admin/analytics/metrics
   */
  async getMetrics(req, res) {
    try {
      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
      const thirtyDaysAgo = new Date(now.getTime() - 29 * 24 * 60 * 60 * 1000);

      const [
        totalUsers,
        totalBuyers,
        newBuyersThisWeek,
        totalStudents,
        totalProviders,
        pendingProviders,
        verifiedProviders,
        newProvidersThisWeek,
        totalProducts,
        activeProducts,
        totalRentals,
        activeRentals,
        newProductsThisWeek,
        newRentalsThisWeek,
        pendingReports,
        productGroups,
        rentalGroups,
        categories,
        allUsersDates,
        recentUsers,
        recentProviders,
        recentBookings,
        recentReports,
      ] = await Promise.all([
        prisma.user.count(),
        prisma.user.count({ where: { role: 'USER' } }),
        prisma.user.count({ where: { role: 'USER', createdAt: { gte: sevenDaysAgo } } }),
        prisma.userProfile.count({ where: { userType: 'STUDENT' } }),
        prisma.providerProfile.count(),
        prisma.providerProfile.count({ where: { verificationStatus: 'PENDING' } }),
        prisma.providerProfile.count({ where: { verificationStatus: 'VERIFIED' } }),
        prisma.providerProfile.count({
          where: { verificationStatus: 'VERIFIED', createdAt: { gte: sevenDaysAgo } },
        }),
        prisma.marketplaceProduct.count().catch(() => 0),
        prisma.marketplaceProduct.count({ where: { status: 'AVAILABLE' } }).catch(() => 0),
        prisma.rentalListing.count().catch(() => 0),
        prisma.rentalListing.count({ where: { status: 'ACTIVE' } }).catch(() => 0),
        prisma.marketplaceProduct
          .count({ where: { createdAt: { gte: sevenDaysAgo } } })
          .catch(() => 0),
        prisma.rentalListing
          .count({ where: { createdAt: { gte: sevenDaysAgo } } })
          .catch(() => 0),
        prisma.report
          .count({ where: { status: { in: ['PENDING', 'UNDER_REVIEW'] } } })
          .catch(() => 0),
        prisma.marketplaceProduct
          .groupBy({ by: ['categoryId'], _count: { id: true } })
          .catch(() => []),
        prisma.rentalListing
          .groupBy({ by: ['categoryId'], _count: { id: true } })
          .catch(() => []),
        prisma.category
          .findMany({ select: { id: true, name: true } })
          .catch(() => []),
        prisma.user.findMany({
          where: { role: { not: 'ADMIN' } },
          select: { createdAt: true },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.user.findMany({
          where: { role: 'USER' },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            email: true,
            status: true,
            createdAt: true,
            userProfile: { select: { fullName: true } },
          },
        }),
        prisma.providerProfile.findMany({
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: {
            id: true,
            displayName: true,
            verificationStatus: true,
            createdAt: true,
            user: {
              select: {
                email: true,
                userProfile: { select: { fullName: true } },
              },
            },
          },
        }),
        prisma.rentalBooking
          .findMany({
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: {
              id: true,
              status: true,
              createdAt: true,
              user: {
                select: {
                  email: true,
                  userProfile: { select: { fullName: true } },
                },
              },
              rentalListing: { select: { title: true } },
            },
          })
          .catch(() => []),
        prisma.report
          .findMany({
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: {
              id: true,
              status: true,
              entityType: true,
              createdAt: true,
              reporter: {
                select: {
                  email: true,
                  userProfile: { select: { fullName: true } },
                },
              },
            },
          })
          .catch(() => []),
      ]);

      // Listings by category breakdown
      const categoryNameById = new Map(categories.map((c) => [c.id, c.name]));
      const categoryCountMap = new Map();
      for (const g of [...productGroups, ...rentalGroups]) {
        const name = categoryNameById.get(g.categoryId) || 'Other';
        categoryCountMap.set(name, (categoryCountMap.get(name) || 0) + g._count.id);
      }
      const listingsByCategory = [...categoryCountMap.entries()]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count);

      // 30-day cumulative user growth (8 evenly-spaced points up to today)
      const userGrowth = [];
      const bucketCount = 8;
      for (let i = 0; i < bucketCount; i++) {
        const pointDate = new Date(
          thirtyDaysAgo.getTime() +
            ((now.getTime() - thirtyDaysAgo.getTime()) * i) / (bucketCount - 1)
        );
        const countUpToDate = allUsersDates.filter(
          (u) => new Date(u.createdAt).getTime() <= pointDate.getTime()
        ).length;
        userGrowth.push({
          date: pointDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          value: countUpToDate,
        });
      }

      // Recent activity feed from live records
      const formatTime = (dt) =>
        new Date(dt).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
        });

      const activityItems = [
        ...recentUsers.map((u) => ({
          id: `user-${u.id}`,
          timestamp: new Date(u.createdAt).getTime(),
          time: formatTime(u.createdAt),
          user: u.userProfile?.fullName || u.email,
          action: 'Registered buyer account',
          status: u.status === 'ACTIVE' ? 'Published' : 'Pending',
        })),
        ...recentProviders.map((p) => ({
          id: `prov-${p.id}`,
          timestamp: new Date(p.createdAt).getTime(),
          time: formatTime(p.createdAt),
          user: p.user?.userProfile?.fullName || p.displayName || p.user?.email,
          action:
            p.verificationStatus === 'VERIFIED'
              ? 'Verified provider account'
              : 'Submitted provider verification',
          status:
            p.verificationStatus === 'VERIFIED'
              ? 'Accepted'
              : p.verificationStatus === 'REJECTED'
                ? 'Flagged'
                : 'Pending',
        })),
        ...recentBookings.map((b) => ({
          id: `booking-${b.id}`,
          timestamp: new Date(b.createdAt).getTime(),
          time: formatTime(b.createdAt),
          user: b.user?.userProfile?.fullName || b.user?.email || 'User',
          action: `Submitted rental request${b.rentalListing?.title ? ` (${b.rentalListing.title})` : ''}`,
          status:
            b.status === 'ACCEPTED' || b.status === 'COMPLETED'
              ? 'Accepted'
              : b.status === 'REJECTED' || b.status === 'CANCELLED'
                ? 'Flagged'
                : 'Pending',
        })),
        ...recentReports.map((r) => ({
          id: `report-${r.id}`,
          timestamp: new Date(r.createdAt).getTime(),
          time: formatTime(r.createdAt),
          user: r.reporter?.userProfile?.fullName || r.reporter?.email || 'User',
          action: `Reported a ${String(r.entityType || 'listing').toLowerCase().replace(/_/g, ' ')}`,
          status: r.status === 'RESOLVED' ? 'Accepted' : 'Flagged',
        })),
      ]
        .sort((a, b) => b.timestamp - a.timestamp)
        .slice(0, 10)
        .map(({ timestamp: _ts, ...rest }) => rest);

      return res.status(200).json({
        status: 'success',
        data: {
          metrics: {
            totalUsers,
            totalBuyers,
            newBuyersThisWeek,
            totalStudents,
            totalProviders,
            pendingProviders,
            verifiedProviders,
            newProvidersThisWeek,
            totalProducts,
            activeProducts,
            totalRentals,
            activeRentals,
            activeListings: activeProducts + activeRentals,
            newListingsThisWeek: newProductsThisWeek + newRentalsThisWeek,
            pendingReports,
          },
          listingsByCategory,
          userGrowth,
          recentActivity: activityItems,
          generatedAt: new Date(),
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while generating admin metrics.',
      });
    }
  }

  /**
   * Real-time system health, resource usage, DB/storage/socket stats, and logs
   * GET /api/admin/system-monitor
   */
  async getSystemMonitor(req, res) {
    try {
      const rangeMinutes = Math.min(60, Math.max(5, parseInt(req.query.rangeMinutes, 10) || 5));
      const io = req.app.get('io');
      const monitor = await getSystemMonitorSnapshot(io, rangeMinutes);

      return res.status(200).json({
        status: 'success',
        data: { monitor },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to collect system monitor telemetry.',
      });
    }
  }

  /**
   * Toggle or schedule maintenance mode
   * PATCH /api/admin/system-monitor/maintenance
   */
  async updateMaintenanceMode(req, res) {
    try {
      const { enabled, reason, scheduledStart, scheduledEnd } = req.body || {};
      const maintenance = updateMaintenanceState({
        enabled,
        reason,
        scheduledStart,
        scheduledEnd,
        adminEmail: req.user?.email,
      });

      return res.status(200).json({
        status: 'success',
        data: { maintenance },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to update maintenance mode.',
      });
    }
  }

  /**
   * Update system monitor alert thresholds
   * PATCH /api/admin/system-monitor/thresholds
   */
  async updateSystemThresholds(req, res) {
    try {
      const alertThresholds = updateAlertThresholds(req.body || {}, req.user?.email);
      return res.status(200).json({
        status: 'success',
        data: { alertThresholds },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to update alert thresholds.',
      });
    }
  }

  /**
   * List all Admin accounts
   * GET /api/admin/admins
   */
  async getAdmins(req, res) {
    try {
      const admins = await prisma.user.findMany({
        where: { role: 'ADMIN' },
        select: {
          id: true,
          email: true,
          contactNumber: true,
          status: true,
          emailVerified: true,
          createdAt: true,
          userProfile: {
            select: {
              fullName: true,
              contactNumber: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      });

      return res.status(200).json({
        status: 'success',
        data: {
          admins: admins.map((a) => ({
            id: a.id,
            email: a.email,
            fullName: a.userProfile?.fullName || 'UniMart Admin',
            contactNumber: a.contactNumber || a.userProfile?.contactNumber || '',
            status: a.status,
            createdAt: a.createdAt,
            isCurrent: a.id === req.user?.id,
          })),
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to fetch admin accounts.',
      });
    }
  }

  /**
   * Create a new Admin account in the database
   * POST /api/admin/admins
   */
  async createAdmin(req, res) {
    try {
      const { fullName, email, password, contactNumber } = req.body || {};

      const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
      const cleanEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
      const cleanContact = typeof contactNumber === 'string' ? contactNumber.trim() : '';

      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({ status: 'error', message: 'Full name is required (at least 2 characters).' });
      }
      if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ status: 'error', message: 'A valid email address is required.' });
      }
      if (!password || typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({
          status: 'error',
          message: 'Password must be at least 8 characters long.',
        });
      }

      const existing = await prisma.user.findUnique({ where: { email: cleanEmail }, select: { id: true } });
      if (existing) {
        return res.status(409).json({ status: 'error', message: 'An account with this email already exists.' });
      }

      const passwordHash = await bcrypt.hash(password, 10);

      const created = await prisma.user.create({
        data: {
          email: cleanEmail,
          passwordHash,
          contactNumber: cleanContact || null,
          role: 'ADMIN',
          status: 'ACTIVE',
          emailVerified: true,
          userProfile: {
            create: {
              fullName: cleanName,
              contactNumber: cleanContact || null,
              userType: 'EXTERNAL',
              isCompleted: true,
            },
          },
        },
        select: {
          id: true,
          email: true,
          contactNumber: true,
          status: true,
          createdAt: true,
          userProfile: { select: { fullName: true } },
        },
      });

      return res.status(201).json({
        status: 'success',
        message: 'New admin account created successfully.',
        data: {
          admin: {
            id: created.id,
            email: created.email,
            fullName: created.userProfile?.fullName || cleanName,
            contactNumber: created.contactNumber || '',
            status: created.status,
            createdAt: created.createdAt,
            isCurrent: false,
          },
        },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to create admin account.',
      });
    }
  }

  /**
   * Update the currently signed-in admin's profile details in the database
   * PUT /api/admin/profile
   */
  async updateAdminProfile(req, res) {
    try {
      const adminId = req.user?.id;
      const { fullName, contactNumber } = req.body || {};

      const cleanName = typeof fullName === 'string' ? fullName.trim() : '';
      const cleanContact = typeof contactNumber === 'string' ? contactNumber.trim() : '';

      if (!cleanName || cleanName.length < 2) {
        return res.status(400).json({ status: 'error', message: 'Full name is required (at least 2 characters).' });
      }

      const updated = await prisma.user.update({
        where: { id: adminId },
        data: {
          contactNumber: cleanContact || null,
          emailVerified: true,
          userProfile: {
            upsert: {
              create: {
                fullName: cleanName,
                contactNumber: cleanContact || null,
                userType: 'EXTERNAL',
                isCompleted: true,
              },
              update: {
                fullName: cleanName,
                contactNumber: cleanContact || null,
                isCompleted: true,
              },
            },
          },
        },
        include: {
          userProfile: true,
          providerProfile: true,
        },
      });

      const { passwordHash, ...safeUser } = updated;
      return res.status(200).json({
        status: 'success',
        message: 'Admin profile saved to database.',
        data: { user: safeUser },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to update admin profile.',
      });
    }
  }

  /**
   * Change the currently signed-in admin's password
   * PATCH /api/admin/profile/password
   */
  async changeAdminPassword(req, res) {
    try {
      const adminId = req.user?.id;
      const { currentPassword, newPassword } = req.body || {};

      if (!currentPassword || !newPassword) {
        return res.status(400).json({
          status: 'error',
          message: 'Current password and new password are required.',
        });
      }
      if (typeof newPassword !== 'string' || newPassword.length < 8) {
        return res.status(400).json({
          status: 'error',
          message: 'New password must be at least 8 characters long.',
        });
      }

      const user = await prisma.user.findUnique({ where: { id: adminId } });
      if (!user || user.role !== 'ADMIN') {
        return res.status(404).json({ status: 'error', message: 'Admin account not found.' });
      }

      const valid = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!valid) {
        return res.status(400).json({ status: 'error', message: 'Current password is incorrect.' });
      }

      const passwordHash = await bcrypt.hash(newPassword, 10);
      await prisma.user.update({
        where: { id: adminId },
        data: { passwordHash },
      });

      return res.status(200).json({
        status: 'success',
        message: 'Admin password updated successfully.',
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Failed to change password.',
      });
    }
  }
}

export default new AdminController();

