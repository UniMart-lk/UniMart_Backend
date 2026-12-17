import { Prisma } from '@prisma/client';
import rentalService, {
  RentalConflictError,
  RentalForbiddenError,
  RentalNotFoundError,
  RentalValidationError,
  validateAddAssetsInput,
  validateCreateRentalInput,
  validateUpdateAssetInput,
  validateUpdateLocationInput,
  validateUpdateRentalInput,
} from '../services/rental.service.js';
import rentalSearchService, { validateSearchQuery } from '../services/rentalSearch.service.js';
import {
  MAX_LISTING_IMAGES,
  isSecurityDepositAvailable,
  readSecurityDeposit,
  saveSecurityDeposit,
  validateListingExtras,
} from '../services/rentalListingExtras.service.js';
import { uploadRentalImage } from '../services/supabaseStorage.service.js';
import rentalCalendarService, { validateCalendarRequest } from '../services/rentalCalendar.service.js';
import rentalBlackoutService, {
  parseBlackoutId,
  parseListingId,
  validateCreateBlackoutInput,
  validateListBlackoutsQuery,
} from '../services/rentalBlackout.service.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
// Reviews shown on the rental details screen
const DEFAULT_REVIEW_LIMIT = 10;
const MAX_REVIEW_LIMIT = 20;
// RentalListing.id and RentalAsset.id are 32-bit Ints; larger values cannot exist and would make Prisma throw a validation error
const MAX_RENTAL_ID = 2147483647;

/**
 * Read a rental (or asset) id from a route parameter
 * Digits only: Number() alone would accept '1e3', '0x1A' or ' 5'
 * @param {string} value - e.g. req.params.id
 * @returns {number|null} null when the value is not a valid rental id
 */
function parseRentalIdParam(value) {
  const id = /^\d+$/.test(value) ? Number(value) : NaN;
  return Number.isInteger(id) && id >= 1 && id <= MAX_RENTAL_ID ? id : null;
}

class RentalController {
  async setListingAvailability(req, res) {
    const id = parseRentalIdParam(req.params.id);
    const providerId = req.user?.providerProfile?.id;
    const available = req.body?.available;
    if (!providerId) return res.status(403).json({ status: 'error', message: 'Provider account required.' });
    if (id === null || typeof available !== 'boolean') {
      return res.status(400).json({ status: 'error', message: 'Invalid rental ID or availability.' });
    }
    const status = await rentalService.setListingAvailability(providerId, id, available);
    if (!status) {
      return res.status(403).json({ status: 'error', message: 'You can only change your own unsuspended rentals.' });
    }
    return res.json({ status: 'success', data: { id, status } });
  }

  async getFavorites(req, res) {
    const ids = await rentalService.getFavoriteIds(req.user.id);
    return res.json({ status: 'success', data: { ids } });
  }

  async setFavorite(req, res, isFavorite) {
    const id = parseRentalIdParam(req.params.id);
    if (id === null) return res.status(400).json({ status: 'error', message: 'Invalid rental ID.' });
    try {
      await rentalService.setFavorite(req.user.id, id, isFavorite);
      return res.json({ status: 'success', data: { isFavorite } });
    } catch (error) {
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: 'Rental unavailable.' });
      }
      throw error;
    }
  }

  async reportListing(req, res) {
    const id = parseRentalIdParam(req.params.id);
    if (id === null) return res.status(400).json({ status: 'error', message: 'Invalid rental ID.' });
    try {
      const report = await rentalService.reportListing(id, req.user.id, req.body ?? {});
      return res.status(201).json({ status: 'success', data: { report } });
    } catch (error) {
      const code = error instanceof RentalValidationError ? 400
        : error instanceof RentalForbiddenError ? 403
        : error instanceof RentalNotFoundError ? 404
        : error instanceof RentalConflictError ? 409 : 500;
      return res.status(code).json({
        status: 'error',
        message: code === 500 ? 'Could not submit rental report.' : error.message,
      });
    }
  }

  /**
   * Handle fetching authenticated user's rental listings
   * GET /api/rentals/my-listings
   */
  async getMyListings(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId || req.user?.role !== 'PROVIDER') {
        return res.status(403).json({
          status: 'error',
          message: 'A provider account is required to view your rental listings.',
        });
      }

      const listings = await rentalService.getMyListings(userId);
      return res.status(200).json({ status: 'success', data: listings });
    } catch (error) {
      console.error('Failed to retrieve provider rental listings:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Failed to retrieve your rental listings.',
      });
    }
  }

  /**
   * Handle rental feed request
   * GET /api/rentals?limit=20&cursor=123
   */
  async getRentalFeed(req, res) {
    try {
      const limit = req.query.limit === undefined ? DEFAULT_LIMIT : Number(req.query.limit);
      const cursor = req.query.cursor === undefined ? undefined : Number(req.query.cursor);

      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        return res.status(400).json({
          status: 'error',
          message: `limit must be a whole number between 1 and ${MAX_LIMIT}.`,
        });
      }

      if (cursor !== undefined && (!Number.isInteger(cursor) || cursor < 1)) {
        return res.status(400).json({
          status: 'error',
          message: 'cursor must be a positive whole number.',
        });
      }

      const result = await rentalService.getRentalFeed({ limit, cursor });

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      console.error('Failed to load rental feed:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading rentals',
      });
    }
  }

  /**
   * Handle rental search (UNI-305): filters, date availability and ranking
   * GET /api/rentals/search?startDate&endDate&type&categoryId&vehicleType&equipmentType&minPrice&maxPrice
   *   &minRating&latitude&longitude&sortBy&order&page&limit
   */
  async searchRentals(req, res, favoriteUserId) {
    try {
      const options = validateSearchQuery(req.query);
      const result = await rentalSearchService.searchRentals(options, favoriteUserId);

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }

      console.error('Failed to search rentals:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while searching rentals',
      });
    }
  }

  /**
   * Handle the provider's monthly availability calendar of a listing (UNI-306)
   * GET /api/rentals/listings/:id/availability?month=12&year=2026&timeZone=Asia/Colombo (authenticated owner)
   */
  async getAvailabilityCalendar(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to view rental calendars.',
        });
      }

      const request = validateCalendarRequest(req.params.id, req.query);
      const calendar = await rentalCalendarService.getAvailabilityCalendar(providerId, request);

      return res.status(200).json({
        status: 'success',
        data: calendar,
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }

      console.error('Failed to load rental calendar:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading the rental calendar',
      });
    }
  }

  /**
   * Handle creating a blackout period for one asset of the provider's listing (UNI-306)
   * POST /api/rentals/listings/:id/blackout-dates  { assetId, startDate, endDate, reason } (authenticated owner)
   */
  async createBlackout(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage blackout dates.',
        });
      }

      const rentalId = parseListingId(req.params.id);
      const input = validateCreateBlackoutInput(req.body);
      const blackout = await rentalBlackoutService.createBlackout(providerId, rentalId, input);

      return res.status(201).json({
        status: 'success',
        message: 'Blackout period created successfully.',
        data: { rentalId, blackout },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to create blackout period:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while creating the blackout period',
      });
    }
  }

  /**
   * Handle listing the blackout periods of the provider's listing (UNI-306)
   * GET /api/rentals/listings/:id/blackout-dates?from&to&assetId (authenticated owner)
   */
  async listBlackouts(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage blackout dates.',
        });
      }

      const rentalId = parseListingId(req.params.id);
      const filters = validateListBlackoutsQuery(req.query);
      const result = await rentalBlackoutService.listBlackouts(providerId, rentalId, filters);

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to load blackout periods:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading blackout periods',
      });
    }
  }

  /**
   * Handle removing a blackout period of the provider's listing (UNI-306)
   * DELETE /api/rentals/listings/:id/blackout-dates/:blackoutId (authenticated owner)
   */
  async deleteBlackout(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage blackout dates.',
        });
      }

      const rentalId = parseListingId(req.params.id);
      const blackoutId = parseBlackoutId(req.params.blackoutId);
      const blackout = await rentalBlackoutService.deleteBlackout(providerId, rentalId, blackoutId);

      return res.status(200).json({
        status: 'success',
        message: 'Blackout period deleted successfully.',
        data: { rentalId, blackout },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to delete blackout period:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while deleting the blackout period',
      });
    }
  }

  /**
   * Handle the renter-facing availability calendar of an ACTIVE listing (no sign-in)
   * GET /api/rentals/:id/availability?month=1-12&year=YYYY&timeZone=Area/City
   */
  async getPublicAvailability(req, res) {
    try {
      const request = validateCalendarRequest(req.params.id, req.query);
      const calendar = await rentalCalendarService.getPublicAvailability(request);

      return res.status(200).json({
        status: 'success',
        data: calendar,
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }

      console.error('Failed to load rental availability:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading rental availability',
      });
    }
  }

  /**
   * Handle the published reviews of a listing's provider (no sign-in)
   * GET /api/rentals/:id/reviews?limit=1-20 (default 10)
   */
  async getRentalReviews(req, res) {
    try {
      const id = parseRentalIdParam(req.params.id);
      if (id === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const rawLimit = req.query.limit;
      let limit = DEFAULT_REVIEW_LIMIT;
      if (rawLimit !== undefined) {
        if (typeof rawLimit !== 'string' || !/^\d+$/.test(rawLimit) || Number(rawLimit) < 1 || Number(rawLimit) > MAX_REVIEW_LIMIT) {
          return res.status(400).json({
            status: 'error',
            message: `limit must be a whole number from 1 to ${MAX_REVIEW_LIMIT}.`,
          });
        }
        limit = Number(rawLimit);
      }

      const offset = req.query.offset ?? '0';
      if (typeof offset !== 'string' || !/^\d+$/.test(offset) || !Number.isSafeInteger(Number(offset))) {
        return res.status(400).json({ status: 'error', message: 'Invalid review offset.' });
      }
      const result = await rentalService.getRentalReviews(id, { limit, offset: Number(offset) });
      if (!result) {
        return res.status(404).json({
          status: 'error',
          message: `Rental with ID ${id} was not found.`,
        });
      }

      return res.status(200).json({
        status: 'success',
        data: result,
      });
    } catch (error) {
      console.error('Failed to load rental reviews:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading reviews',
      });
    }
  }

  /**
   * Handle a single rental request
   * GET /api/rentals/:id
   */
  async getRentalById(req, res) {
    try {
      const id = parseRentalIdParam(req.params.id);

      if (id === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const providerId = req.user?.providerProfile?.id;
      const rental = await rentalService.getRentalById(id, providerId);

      if (!rental) {
        return res.status(404).json({
          status: 'error',
          message: `Rental with ID ${id} was not found.`,
        });
      }

      res.set('Cache-Control', 'private, no-store');
      return res.status(200).json({
        status: 'success',
        data: {
          ...rental,
          ...(providerId && rental.provider?.id === providerId ? { isOwner: true } : {}),
          securityDeposit: await readSecurityDeposit(rental.id),
        },
      });
    } catch (error) {
      console.error('Failed to load rental:', error);

      if (error instanceof Prisma.PrismaClientInitializationError) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while loading the rental',
      });
    }
  }

  /**
   * What the Add Rental form can use
   * GET /api/rentals/form-options (authenticated)
   */
  async getFormOptions(req, res) {
    try {
      return res.status(200).json({
        status: 'success',
        data: { maxPhotos: MAX_LISTING_IMAGES, securityDepositAvailable: await isSecurityDepositAvailable() },
      });
    } catch (error) {
      console.error('Failed to load rental form options:', error);
      return res.status(500).json({ status: 'error', message: 'Could not load the rental form.' });
    }
  }

  /**
   * Upload one rental photo (multipart field "image"); returns its public URL for POST /api/rentals images
   * POST /api/rentals/images (authenticated provider)
   */
  async uploadRentalImage(req, res) {
    if (!req.user?.providerProfile?.id) {
      return res.status(403).json({ status: 'error', message: 'You need a provider profile to add rental photos.' });
    }
    if (!req.file) {
      return res.status(400).json({ status: 'error', message: 'Select a photo to upload.' });
    }
    try {
      const imageUrl = await uploadRentalImage(req.user.id, req.file);
      return res.status(201).json({ status: 'success', data: { imageUrl } });
    } catch (error) {
      console.error('Failed to upload rental photo:', error.message);
      return res.status(error.statusCode || 502).json({
        status: 'error',
        message: error.statusCode === 400 ? error.message : 'Could not upload the photo. Please try again.',
      });
    }
  }

  /**
   * Handle rental listing creation (listing + vehicle/equipment details + physical assets)
   * POST /api/rentals (authenticated)
   */
  async createRental(req, res) {
    try {
      // authenticate attaches the provider profile; only users who have one can list rentals
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to create rental listings.',
        });
      }

      const input = { ...validateCreateRentalInput(req.body), ...validateListingExtras(req.body, req.user.id) };
      const rental = await rentalService.createRental(providerId, input);
      // The deposit lives in its own table, which may not exist yet; the listing is published either way
      const depositSaved = await saveSecurityDeposit(rental.id, input.securityDeposit);
      const notices = depositSaved ? [] : ['The security deposit could not be saved yet. You can add it after the next server update.'];

      return res.status(201).json({
        status: 'success',
        message: 'Rental listing created successfully.',
        data: {
          ...rental,
          securityDeposit: depositSaved && input.securityDeposit !== null ? Number(input.securityDeposit) : null,
          availableFrom: input.availability?.availableFrom ?? null,
          availableUntil: input.availability?.availableUntil ?? null,
          notices,
        },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({
          status: 'error',
          message: error.message,
        });
      }

      console.error('Failed to create rental:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while creating the rental',
      });
    }
  }

  /**
   * Handle a partial update of a provider's rental listing (listing information and vehicle/equipment details)
   * PATCH /api/rentals/:id (authenticated)
   */
  async updateRental(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to update rental listings.',
        });
      }

      const rentalId = parseRentalIdParam(req.params.id);
      if (rentalId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const changes = validateUpdateRentalInput(req.body);
      const rental = await rentalService.updateRental(providerId, rentalId, changes);

      return res.status(200).json({
        status: 'success',
        message: 'Rental listing updated successfully.',
        data: { ...rental, securityDeposit: await readSecurityDeposit(rental.id) },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }

      console.error('Failed to update rental:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while updating the rental',
      });
    }
  }

  /**
   * Handle a partial update of a provider's rental pickup location (name, latitude, longitude)
   * PATCH /api/rentals/:id/location (authenticated)
   */
  async updateRentalLocation(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to update rental listings.',
        });
      }

      const rentalId = parseRentalIdParam(req.params.id);
      if (rentalId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const changes = validateUpdateLocationInput(req.body);
      const rental = await rentalService.updateLocation(providerId, rentalId, changes);

      return res.status(200).json({
        status: 'success',
        message: 'Pickup location updated successfully.',
        data: { ...rental, securityDeposit: await readSecurityDeposit(rental.id) },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to update rental location:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while updating the pickup location',
      });
    }
  }

  /**
   * Handle adding physical assets to an existing rental listing owned by the provider
   * POST /api/rentals/:id/assets (authenticated)
   */
  async addRentalAssets(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage rental assets.',
        });
      }

      const rentalId = parseRentalIdParam(req.params.id);
      if (rentalId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const { assets } = validateAddAssetsInput(req.body);
      const created = await rentalService.addAssets(providerId, rentalId, assets);

      return res.status(201).json({
        status: 'success',
        message: created.length === 1 ? '1 asset added successfully.' : `${created.length} assets added successfully.`,
        data: { rentalId, assets: created },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to add rental assets:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while adding rental assets',
      });
    }
  }

  /**
   * Handle a partial update (assetIdentifier, status, notes) of one physical asset of a provider's rental listing
   * PATCH /api/rentals/:id/assets/:assetId (authenticated)
   */
  async updateRentalAsset(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage rental assets.',
        });
      }

      const rentalId = parseRentalIdParam(req.params.id);
      if (rentalId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const assetId = parseRentalIdParam(req.params.assetId);
      if (assetId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Asset ID must be a valid positive integer.',
        });
      }

      const changes = validateUpdateAssetInput(req.body);
      const asset = await rentalService.updateAsset(providerId, rentalId, assetId, changes);

      return res.status(200).json({
        status: 'success',
        message: 'Asset updated successfully.',
        data: { rentalId, asset },
      });
    } catch (error) {
      if (error instanceof RentalValidationError) {
        return res.status(400).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to update rental asset:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while updating the rental asset',
      });
    }
  }

  /**
   * Handle deleting one physical asset of a provider's rental listing
   * DELETE /api/rentals/:id/assets/:assetId (authenticated)
   */
  async deleteRentalAsset(req, res) {
    try {
      const providerId = req.user?.providerProfile?.id;
      if (!providerId) {
        return res.status(403).json({
          status: 'error',
          message: 'You need a provider profile to manage rental assets.',
        });
      }

      const rentalId = parseRentalIdParam(req.params.id);
      if (rentalId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Rental ID must be a valid positive integer.',
        });
      }

      const assetId = parseRentalIdParam(req.params.assetId);
      if (assetId === null) {
        return res.status(400).json({
          status: 'error',
          message: 'Asset ID must be a valid positive integer.',
        });
      }

      const asset = await rentalService.deleteAsset(providerId, rentalId, assetId);

      return res.status(200).json({
        status: 'success',
        message: 'Asset deleted successfully.',
        data: { rentalId, asset },
      });
    } catch (error) {
      if (error instanceof RentalForbiddenError) {
        return res.status(403).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalNotFoundError) {
        return res.status(404).json({ status: 'error', message: error.message });
      }
      if (error instanceof RentalConflictError) {
        return res.status(409).json({ status: 'error', message: error.message });
      }

      console.error('Failed to delete rental asset:', error);

      // Database unreachable, or the transaction could not start / timed out (P2028)
      if (
        error instanceof Prisma.PrismaClientInitializationError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
      ) {
        return res.status(503).json({
          status: 'error',
          message: 'Rental service is temporarily unavailable. Please try again later.',
        });
      }

      return res.status(500).json({
        status: 'error',
        message: 'Internal server error while deleting the rental asset',
      });
    }
  }
}

export default new RentalController();
