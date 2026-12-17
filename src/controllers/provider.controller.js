import prisma from '../config/prisma.js';
import authService from '../services/auth.service.js';
import marketplaceService from '../services/marketplace.service.js';

class ProviderController {
  /**
   * Register a new provider account
   * POST /api/providers/register
   */
  async registerProvider(req, res) {
    try {
      const { email, password, contactNumber, providerType, verificationData } = req.body || {};

      if (!email || !password) {
        return res.status(400).json({
          status: 'error',
          message: 'Email and password are required.',
        });
      }

      const result = await authService.register({
        email,
        password,
        contactNumber,
        role: 'PROVIDER',
        providerType: providerType || 'STUDENT_PROVIDER',
        verificationData,
      });

      return res.status(201).json({
        status: 'success',
        message: 'Provider registered successfully. Verification is pending.',
        data: result,
      });
    } catch (error) {
      const statusCode = error.statusCode || 500;
      return res.status(statusCode).json({
        status: 'error',
        message: error.message || 'Internal server error during provider registration.',
      });
    }
  }

  /**
   * Submit or update provider verification documents
   * POST /api/providers/verify
   */
  async submitVerification(req, res) {
    try {
      const userId = req.user.id;
      const {
        displayName,
        description,
        serviceArea,
        businessName,
        verificationDocUrl,
        providerType,
      } = req.body || {};

      if (!displayName && !verificationDocUrl) {
        return res.status(400).json({
          status: 'error',
          message: 'Please provide display name and verification document URL.',
        });
      }

      const combinedDescription = [
        description,
        serviceArea ? `Service Area: ${serviceArea}` : null,
        businessName ? `Business: ${businessName}` : null,
      ].filter(Boolean).join('\n');

      const updated = await prisma.providerProfile.upsert({
        where: { userId },
        create: {
          userId,
          providerType: providerType || 'STUDENT_PROVIDER',
          displayName: displayName || req.user.email.split('@')[0],
          description: combinedDescription || null,
          verificationDocUrl: verificationDocUrl || null,
          verificationStatus: 'PENDING',
        },
        update: {
          displayName: displayName || undefined,
          description: combinedDescription || undefined,
          verificationDocUrl: verificationDocUrl || undefined,
          verificationStatus: 'PENDING',
          rejectionReason: null,
        },
      });

      return res.status(200).json({
        status: 'success',
        message: 'Provider verification submitted successfully. Status is PENDING review.',
        data: { provider: updated },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while submitting provider verification.',
      });
    }
  }

  /**
   * Get authenticated provider profile details
   * GET /api/providers/profile
   */
  async getMyProviderProfile(req, res) {
    try {
      const userId = req.user.id;

      const provider = await prisma.providerProfile.findUnique({
        where: { userId },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              contactNumber: true,
              role: true,
              status: true,
              userProfile: true,
            },
          },
        },
      });

      if (!provider) {
        return res.status(404).json({
          status: 'error',
          message: 'Provider profile not found for this account.',
        });
      }

      return res.status(200).json({
        status: 'success',
        data: { provider },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching provider profile.',
      });
    }
  }

  /**
   * Get dashboard statistics and all published reviews for the authenticated provider
   * GET /api/providers/dashboard
   */
  async getMyDashboard(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.role !== 'PROVIDER') {
        return res.status(403).json({
          status: 'error',
          message: 'A provider account is required to view this dashboard.',
        });
      }

      const provider = await prisma.providerProfile.findUnique({
        where: { userId },
        select: {
          id: true,
          reviewsReceived: {
            where: { status: 'PUBLISHED' },
            orderBy: { createdAt: 'desc' },
            select: {
              id: true,
              rating: true,
              comment: true,
              transactionType: true,
              transactionId: true,
              rentalListingId: true,
              createdAt: true,
              user: {
                select: {
                  email: true,
                  userProfile: {
                    select: {
                      fullName: true,
                      profilePictureUrl: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!provider) {
        return res.status(404).json({
          status: 'error',
          message: 'Provider profile not found for this account.',
        });
      }

      const [listingsCount, soldItemsCount, rentalsCount] = await Promise.all([
        prisma.marketplaceProduct.count({ where: { providerId: provider.id } }),
        prisma.marketplaceProduct.count({
          where: { providerId: provider.id, status: 'SOLD' },
        }),
        prisma.rentalListing.count({ where: { providerId: provider.id } }),
      ]);

      const marketplaceIds = provider.reviewsReceived
        .filter((review) => review.transactionType === 'MARKETPLACE')
        .map((review) => review.transactionId);
      const rentalIds = provider.reviewsReceived
        .filter((review) => review.transactionType === 'RENTAL')
        .map((review) => review.rentalListingId).filter(Number.isInteger);
      const [products, rentals] = await Promise.all([
        marketplaceIds.length
          ? prisma.marketplaceProduct.findMany({
              where: { id: { in: marketplaceIds } },
              select: { id: true, title: true },
            })
          : [],
        rentalIds.length
          ? prisma.rentalListing.findMany({
              where: { id: { in: rentalIds } },
              select: { id: true, title: true },
            })
          : [],
      ]);

      const productTitles = new Map(products.map((product) => [product.id, product.title]));
      const rentalTitles = new Map(rentals.map((rental) => [rental.id, rental.title]));
      const reviews = provider.reviewsReceived.map((review) => {
        const isRental = review.transactionType === 'RENTAL';
        const itemTitles = isRental ? rentalTitles : productTitles;
        const name =
          review.user?.userProfile?.fullName ||
          review.user?.email?.split('@')[0] ||
          'Verified Buyer';

        return {
          id: String(review.id),
          name,
          avatar: review.user?.userProfile?.profilePictureUrl || null,
          rating: review.rating,
          date: review.createdAt.toISOString(),
          comment: review.comment || '',
          verified: true,
          transactionType: review.transactionType,
          itemName: itemTitles.get(isRental ? review.rentalListingId : review.transactionId) || (isRental ? 'Rental' : 'Marketplace item'),
        };
      });
      const averageRating = reviews.length
        ? reviews.reduce((sum, review) => sum + review.rating, 0) / reviews.length
        : 0;

      return res.status(200).json({
        status: 'success',
        data: {
          listingsCount,
          soldItemsCount,
          rentalsCount,
          rating: Number(averageRating.toFixed(1)),
          totalReviews: reviews.length,
          reviews,
        },
      });
    } catch (error) {
      console.error('Failed to retrieve provider dashboard:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to retrieve your provider dashboard.',
      });
    }
  }

  /**
   * Get public provider details by provider ID
   * GET /api/providers/:id
   */
  async getProviderById(req, res) {
    try {
      const providerId = Number(req.params.id);
      if (!Number.isInteger(providerId) || providerId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'Invalid provider ID.',
        });
      }

      const provider = await prisma.providerProfile.findUnique({
        where: { id: providerId },
        select: {
          id: true,
          userId: true,
          providerType: true,
          displayName: true,
          description: true,
          verificationStatus: true,
          overallRating: true,
          totalReviews: true,
          createdAt: true,
          user: {
            select: {
              userProfile: {
                select: {
                  fullName: true,
                  profilePictureUrl: true,
                  university: true,
                },
              },
            },
          },
          reviewsReceived: {
            where: { status: 'PUBLISHED' },
            orderBy: { createdAt: 'desc' },
            take: 50,
            select: {
              id: true,
              rating: true,
              comment: true,
              transactionType: true,
              createdAt: true,
              user: {
                select: {
                  userProfile: {
                    select: {
                      fullName: true,
                      profilePictureUrl: true,
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!provider) {
        return res.status(404).json({
          status: 'error',
          message: 'Provider not found.',
        });
      }

      const [products, rentals, bookingsCount] = await Promise.all([
        marketplaceService.getProviderProducts(providerId),
        prisma.rentalListing.findMany({
          where: { providerId, status: 'ACTIVE' },
          orderBy: { createdAt: 'desc' },
          take: 20,
          select: {
            id: true,
            title: true,
            condition: true,
            rentalPrice: true,
            rentalPeriod: true,
            itemType: true,
            images: {
              select: { id: true, imageUrl: true, isPrimary: true },
              orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
              take: 1,
            },
          },
        }),
        prisma.rentalBooking.count({
          where: { rentalListing: { providerId } },
        }),
      ]);

      const fullName = provider.user.userProfile?.fullName || provider.displayName;
      const publicProvider = {
        ...provider,
        fullName,
        avatarUrl: provider.user.userProfile?.profilePictureUrl || null,
        university: provider.user.userProfile?.university || null,
        rating: Number(provider.overallRating || 0),
        bookingsCount,
        listingsCount: products.length,
        rentalsCount: rentals.length,
        reviews: provider.reviewsReceived.map((review) => ({
          id: review.id,
          rating: review.rating,
          comment: review.comment || '',
          transactionType: review.transactionType,
          createdAt: review.createdAt,
          reviewerName: review.user.userProfile?.fullName || 'UniMart buyer',
          reviewerAvatar: review.user.userProfile?.profilePictureUrl || null,
        })),
      };

      const formattedRentals = rentals.map((r) => ({
        id: r.id,
        title: r.title,
        condition: r.condition,
        rentalPrice: Number(r.rentalPrice || 0),
        rentalPeriod: r.rentalPeriod,
        itemType: r.itemType,
        imageUrl: r.images?.[0]?.imageUrl || null,
      }));

      return res.status(200).json({
        status: 'success',
        data: { provider: publicProvider, products, rentals: formattedRentals },
      });
    } catch (error) {
      return res.status(500).json({
        status: 'error',
        message: error.message || 'Internal server error while fetching provider.',
      });
    }
  }
}

export default new ProviderController();

