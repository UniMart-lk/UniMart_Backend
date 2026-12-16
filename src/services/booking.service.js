import crypto from 'crypto';
import prisma from '../config/prisma.js';
import { findBlackedOutAssetIds } from './rentalBlackout.service.js';

// Custom error classes for clean HTTP status mapping in controllers
export class BookingValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BookingValidationError';
    this.statusCode = 400;
  }
}

export class ConcurrencyConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ConcurrencyConflictError';
    this.statusCode = 409;
    this.details = details;
  }
}

export class ForbiddenError extends Error {
  constructor(message = 'Access denied: You do not have permission for this action.') {
    super(message);
    this.name = 'ForbiddenError';
    this.statusCode = 403;
  }
}

export class NotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotFoundError';
    this.statusCode = 404;
  }
}

/**
 * Calculates rental price based on listing rates and rental duration
 */
export function calculateRentalPrice({ rentalPrice, rentalPeriod, startDate, endDate }) {
  const diffMs = endDate.getTime() - startDate.getTime();
  if (diffMs <= 0) {
    throw new BookingValidationError('End date must be strictly after start date.');
  }

  const hours = diffMs / (1000 * 60 * 60);
  const basePrice = Number(rentalPrice);

  let units = 1;
  switch (rentalPeriod) {
    case 'HOURLY':
      units = Math.max(1, Math.ceil(hours));
      break;
    case 'DAILY':
      units = Math.max(1, Math.ceil(hours / 24));
      break;
    case 'WEEKLY':
      units = Math.max(1, Math.ceil(hours / (24 * 7)));
      break;
    case 'MONTHLY':
      units = Math.max(1, Math.ceil(hours / (24 * 30)));
      break;
    default:
      units = Math.max(1, Math.ceil(hours / 24));
      break;
  }

  const totalPrice = Number((units * basePrice).toFixed(2));
  return { units, rentalPeriod, unitPrice: basePrice, totalPrice };
}

/**
 * Generates a human-readable unique booking number
 * Example: UB-2026-9F83A
 */
export function generateBookingNumber() {
  const year = new Date().getFullYear();
  const randomPart = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `UB-${year}-${randomPart}`;
}

// Common rich selection query for booking objects
const bookingInclude = {
  rentalListing: {
    select: {
      id: true,
      title: true,
      rentalPrice: true,
      rentalPeriod: true,
      itemType: true,
      condition: true,
      status: true,
      images: {
        select: { imageUrl: true, isPrimary: true },
        orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }],
      },
      vehicleDetail: {
        select: {
          vehicleType: true,
          makeModel: true,
          pickupLocationName: true,
          latitude: true,
          longitude: true,
        },
      },
      equipmentDetail: {
        // RentalEquipmentDetail has no coordinates; formatBooking returns them as null.
        select: {
          equipmentType: true,
          pickupLocationName: true,
        },
      },
      provider: {
        select: {
          id: true,
          userId: true,
          displayName: true,
          overallRating: true,
          user: {
            select: {
              contactNumber: true,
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
  },
  rentalAsset: {
    select: {
      id: true,
      assetIdentifier: true,
      notes: true,
    },
  },
  user: {
    select: {
      id: true,
      email: true,
      contactNumber: true,
      userProfile: {
        select: {
          fullName: true,
          profilePictureUrl: true,
          university: true,
          faculty: true,
        },
      },
    },
  },
};

/**
 * Converts Decimal database fields to numbers and shapes the payload for the app
 */
function formatBooking(booking) {
  if (!booking) return null;
  const { totalPrice, rentalListing, user, ...rest } = booking;

  let formattedListing = null;
  if (rentalListing) {
    const { rentalPrice, images, vehicleDetail, equipmentDetail, provider, ...listingFields } = rentalListing;
    formattedListing = {
      ...listingFields,
      rentalPrice: Number(rentalPrice),
      primaryImageUrl: images?.[0]?.imageUrl || null,
      images: images?.map((img) => img.imageUrl) || [],
      vehicleDetail: vehicleDetail
        ? {
            ...vehicleDetail,
            latitude: vehicleDetail.latitude ? Number(vehicleDetail.latitude) : null,
            longitude: vehicleDetail.longitude ? Number(vehicleDetail.longitude) : null,
          }
        : null,
      equipmentDetail: equipmentDetail
        ? {
            ...equipmentDetail,
            latitude: null,
            longitude: null,
          }
        : null,
      pickupLocationName:
        vehicleDetail?.pickupLocationName ||
        equipmentDetail?.pickupLocationName ||
        'Campus Designated Point',
      provider: provider
        ? {
            id: provider.id,
            userId: provider.userId,
            displayName: provider.displayName,
            rating: Number(provider.overallRating || 0),
            contactNumber: provider.user?.contactNumber || null,
            email: provider.user?.email || null,
            fullName: provider.user?.userProfile?.fullName || provider.displayName,
            avatar: provider.user?.userProfile?.profilePictureUrl || null,
          }
        : null,
    };
  }

  let formattedRenter = null;
  if (user) {
    formattedRenter = {
      id: user.id,
      email: user.email,
      contactNumber: user.contactNumber,
      fullName: user.userProfile?.fullName || 'Student Renter',
      avatar: user.userProfile?.profilePictureUrl || null,
      university: user.userProfile?.university || null,
      faculty: user.userProfile?.faculty || null,
    };
  }

  return {
    ...rest,
    totalPrice: Number(totalPrice),
    rentalListing: formattedListing,
    renter: formattedRenter,
  };
}

/**
 * Assets with status AVAILABLE, ascending id, plus a count of ALL asset records
 * so a listing whose assets are all unavailable is never treated as a
 * single-unit listing (one without asset records).
 */
const bookableAssetsInclude = {
  assets: {
    where: { status: 'AVAILABLE' },
    orderBy: [{ id: 'asc' }],
  },
  _count: { select: { assets: true } },
};

const listingTracksAssets = (listing) => (listing._count?.assets ?? 0) > 0;

/**
 * Of a listing's AVAILABLE assets, returns those that can take a booking for
 * [start, end): no overlapping PENDING/ACCEPTED booking and no overlapping
 * provider blackout. Sorted by ascending id so assignment is deterministic.
 * `client` is the Prisma client or the booking transaction client.
 */
async function findFreeAssets(client, assets, overlappingBookings, start, end) {
  const bookedAssetIds = new Set(
    overlappingBookings.map((b) => b.rentalAssetId).filter(Boolean)
  );
  const blackedOutAssetIds = await findBlackedOutAssetIds(
    client,
    assets.map((a) => a.id),
    start,
    end
  );
  const freeAssets = assets
    .filter((a) => !bookedAssetIds.has(a.id) && !blackedOutAssetIds.has(a.id))
    .sort((a, b) => a.id - b.id);
  return { freeAssets, blackedOutCount: blackedOutAssetIds.size };
}

class BookingService {
  /**
   * Checks whether a listing is available for a given date range
   * without creating a booking (e.g. for calendar/date picker UI).
   */
  async checkAvailability({ rentalListingId, startDate, endDate }) {
    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BookingValidationError('Invalid start or end date format.');
    }

    if (start >= end) {
      throw new BookingValidationError('Start date must be before end date.');
    }

    const listing = await prisma.rentalListing.findUnique({
      where: { id: rentalListingId },
      include: bookableAssetsInclude,
    });

    if (!listing || listing.status !== 'ACTIVE') {
      throw new NotFoundError('Rental listing not found or is currently inactive.');
    }

    // Mathematical overlap condition: (existingStart < requestedEnd) AND (existingEnd > requestedStart)
    const activeBookings = await prisma.rentalBooking.findMany({
      where: {
        rentalListingId,
        status: { in: ['ACCEPTED', 'PENDING'] },
        AND: [
          { startDate: { lt: end } },
          { endDate: { gt: start } },
        ],
      },
      select: {
        id: true,
        rentalAssetId: true,
        startDate: true,
        endDate: true,
      },
    });

    const totalAssets = listing.assets.length;

    // Case 1: Listing that tracks physical assets. If none of them is AVAILABLE
    // (maintenance, retired, rented), nothing can be booked; it must not fall
    // through to the single-unit case below.
    if (listingTracksAssets(listing)) {
      const { freeAssets, blackedOutCount } = await findFreeAssets(
        prisma,
        listing.assets,
        activeBookings,
        start,
        end
      );

      return {
        available: freeAssets.length > 0,
        totalAssets,
        availableCount: freeAssets.length,
        conflictingBookingCount: activeBookings.length,
        blackedOutCount,
        priceCalculation: calculateRentalPrice({
          rentalPrice: listing.rentalPrice,
          rentalPeriod: listing.rentalPeriod,
          startDate: start,
          endDate: end,
        }),
      };
    }

    // Case 2: Listing without any asset records (the listing itself is the single unit)
    const isAvailable = activeBookings.length === 0;

    return {
      available: isAvailable,
      totalAssets: 1,
      availableCount: isAvailable ? 1 : 0,
      conflictingBookingCount: activeBookings.length,
      blackedOutCount: 0,
      priceCalculation: calculateRentalPrice({
        rentalPrice: listing.rentalPrice,
        rentalPeriod: listing.rentalPeriod,
        startDate: start,
        endDate: end,
      }),
    };
  }

  /**
   * Core Concurrency-Safe Booking Creation
   * Executes inside an atomic Prisma transaction to prevent double bookings.
   */
  async createBookingWithConcurrencyLock({ userId, rentalListingId, startDate, endDate, selectedAddons }) {
    const start = new Date(startDate);
    const end = new Date(endDate);

    if (isNaN(start.getTime()) || isNaN(end.getTime())) {
      throw new BookingValidationError('Invalid start or end date format.');
    }

    const now = new Date();
    // Allow small 5-minute clock drift
    if (start.getTime() < now.getTime() - 5 * 60 * 1000) {
      throw new BookingValidationError('Start date cannot be in the past.');
    }

    if (start >= end) {
      throw new BookingValidationError('End date must be after start date.');
    }

    // Run atomically inside a transaction
    return await prisma.$transaction(async (tx) => {
      // 1. Fetch listing and lockable assets
      const listing = await tx.rentalListing.findUnique({
        where: { id: rentalListingId },
        include: {
          ...bookableAssetsInclude,
          provider: true,
          vehicleDetail: { select: { specifications: true } },
          equipmentDetail: { select: { specifications: true } },
        },
      });

      if (!listing || listing.status !== 'ACTIVE') {
        throw new NotFoundError('Rental listing not found or is currently inactive.');
      }

      // Prevent provider from booking their own listing
      if (listing.provider && listing.provider.userId === userId) {
        throw new BookingValidationError('You cannot book your own rental listing.');
      }

      // 2. CONCURRENCY BLOCKER: Check for overlapping bookings
      const overlappingBookings = await tx.rentalBooking.findMany({
        where: {
          rentalListingId,
          status: { in: ['ACCEPTED', 'PENDING'] },
          AND: [
            { startDate: { lt: end } },
            { endDate: { gt: start } },
          ],
        },
        select: {
          id: true,
          bookingNumber: true,
          rentalAssetId: true,
          startDate: true,
          endDate: true,
        },
      });

      let assignedAssetId = null;

      if (listingTracksAssets(listing)) {
        // Asset-tracked listing: find an AVAILABLE asset that is neither booked
        // nor blacked out for the window (same transaction client).
        const { freeAssets, blackedOutCount } = await findFreeAssets(
          tx,
          listing.assets,
          overlappingBookings,
          start,
          end
        );

        if (freeAssets.length === 0) {
          let message =
            'Concurrency Conflict: All units for this rental are already booked for the selected time window.';
          if (listing.assets.length === 0) {
            message = 'No units of this rental are currently available for booking.';
          } else if (blackedOutCount > 0) {
            message =
              'This rental is unavailable for the selected dates. All units are booked or blocked by the provider.';
          }
          throw new ConcurrencyConflictError(message, {
            requestedWindow: { start, end },
            overlappingCount: overlappingBookings.length,
            blackedOutCount,
          });
        }

        // Assign the free asset with the lowest id
        assignedAssetId = freeAssets[0].id;
      } else {
        // Single unit listing
        if (overlappingBookings.length > 0) {
          throw new ConcurrencyConflictError(
            'Concurrency Conflict: This rental is already booked for the selected time window. Please choose another date or time.',
            {
              requestedWindow: { start, end },
              overlappingCount: overlappingBookings.length,
            }
          );
        }
      }

      // 3. Calculate final total price (including validated optional add-ons if any)
      const priceInfo = calculateRentalPrice({
        rentalPrice: listing.rentalPrice,
        rentalPeriod: listing.rentalPeriod,
        startDate: start,
        endDate: end,
      });

      const rawSpecs = listing.vehicleDetail?.specifications || listing.equipmentDetail?.specifications || '';
      let listingMeta = null;
      if (typeof rawSpecs === 'string' && rawSpecs.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(rawSpecs);
          if (parsed && parsed.__unimartRentalMeta === 1) {
            listingMeta = parsed;
          }
        } catch {
          listingMeta = null;
        }
      }

      const rentalDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24)));
      if (listingMeta) {
        const minDays = Number.parseInt(listingMeta.minDays, 10);
        const maxDays = Number.parseInt(listingMeta.maxDays, 10);
        if (Number.isInteger(minDays) && minDays > 1 && rentalDays < minDays) {
          throw new BookingValidationError(`Minimum rental duration for this item is ${minDays} days.`);
        }
        if (Number.isInteger(maxDays) && maxDays >= 1 && rentalDays > maxDays) {
          throw new BookingValidationError(`Maximum rental duration for this item is ${maxDays} days.`);
        }
      }

      let addonsTotal = 0;
      if (Array.isArray(selectedAddons) && selectedAddons.length > 0 && listingMeta && Array.isArray(listingMeta.paidAddons)) {
        for (const reqAddon of selectedAddons) {
          const qty = Number.parseInt(reqAddon?.quantity, 10);
          if (!Number.isInteger(qty) || qty <= 0) continue;
          const matched = listingMeta.paidAddons.find(
            (a) => (reqAddon.id && a.id === reqAddon.id) || (reqAddon.name && a.name === reqAddon.name)
          );
          if (!matched) {
            throw new BookingValidationError(`Invalid rental add-on selected: ${reqAddon?.name || 'unknown'}.`);
          }
          const maxQty = Math.max(1, Number.parseInt(matched.maxQty, 10) || 1);
          if (qty > maxQty) {
            throw new BookingValidationError(`Maximum quantity for ${matched.name} is ${maxQty}.`);
          }
          addonsTotal += Number(matched.pricePerDay || 0) * qty * rentalDays;
        }
      }

      const finalTotalPrice = Number((priceInfo.totalPrice + addonsTotal).toFixed(2));

      // 4. Create the booking atomically
      const bookingNumber = generateBookingNumber();

      const booking = await tx.rentalBooking.create({
        data: {
          bookingNumber,
          userId,
          rentalListingId,
          rentalAssetId: assignedAssetId,
          startDate: start,
          endDate: end,
          totalPrice: finalTotalPrice,
          status: 'PENDING',
        },
        include: bookingInclude,
      });

      return {
        booking: formatBooking(booking),
        priceInfo,
      };
    });
  }

  /**
   * Get all bookings for the logged-in student (buyer perspective)
   */
  async getMyBookings({ userId, status, limit = 20, cursor }) {
    const where = { userId };

    if (status && status !== 'ALL') {
      const normalizedStatus = status.toUpperCase();
      if (['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'COMPLETED'].includes(normalizedStatus)) {
        where.status = normalizedStatus;
      } else if (normalizedStatus === 'ACTIVE') {
        where.status = 'ACCEPTED';
      }
    }

    const takeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);

    const bookings = await prisma.rentalBooking.findMany({
      where,
      include: bookingInclude,
      orderBy: { id: 'desc' },
      take: takeLimit + 1,
      ...(cursor && {
        cursor: { id: Number(cursor) },
        skip: 1,
      }),
    });

    const hasMore = bookings.length > takeLimit;
    const page = hasMore ? bookings.slice(0, takeLimit) : bookings;

    return {
      bookings: page.map(formatBooking),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  /**
   * Get all bookings for items owned by a provider (provider perspective)
   */
  async getProviderBookings({ providerUserId, status, limit = 20, cursor }) {
    const provider = await prisma.providerProfile.findUnique({
      where: { userId: providerUserId },
    });

    if (!provider) {
      throw new NotFoundError('Provider profile not found for this user.');
    }

    const where = {
      rentalListing: {
        providerId: provider.id,
      },
    };

    if (status && status !== 'ALL') {
      const normalizedStatus = status.toUpperCase();
      if (['PENDING', 'ACCEPTED', 'REJECTED', 'CANCELLED', 'COMPLETED'].includes(normalizedStatus)) {
        where.status = normalizedStatus;
      } else if (normalizedStatus === 'ACTIVE') {
        where.status = 'ACCEPTED';
      }
    }

    const takeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);

    const bookings = await prisma.rentalBooking.findMany({
      where,
      include: bookingInclude,
      orderBy: { id: 'desc' },
      take: takeLimit + 1,
      ...(cursor && {
        cursor: { id: Number(cursor) },
        skip: 1,
      }),
    });

    const hasMore = bookings.length > takeLimit;
    const page = hasMore ? bookings.slice(0, takeLimit) : bookings;

    return {
      bookings: page.map(formatBooking),
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  /**
   * Get details of a single booking by ID
   */
  async getBookingById({ bookingId, userId }) {
    const booking = await prisma.rentalBooking.findUnique({
      where: { id: Number(bookingId) },
      include: bookingInclude,
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    const isRenter = booking.userId === userId;
    const isProvider = booking.rentalListing?.provider?.userId === userId;

    if (!isRenter && !isProvider) {
      throw new ForbiddenError('You are not authorized to view this booking.');
    }

    return formatBooking(booking);
  }

  /**
   * Cancel an active or pending booking
   * Releases the locked time window immediately so others can book.
   */
  async cancelBooking({ bookingId, userId, cancellationReason }) {
    const booking = await prisma.rentalBooking.findUnique({
      where: { id: Number(bookingId) },
      include: {
        rentalListing: {
          include: {
            provider: true,
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    const isRenter = booking.userId === userId;
    const isProvider = booking.rentalListing?.provider?.userId === userId;

    if (!isRenter && !isProvider) {
      throw new ForbiddenError('You do not have permission to cancel this booking.');
    }

    if (['CANCELLED', 'REJECTED'].includes(booking.status)) {
      throw new BookingValidationError('This booking is already cancelled or rejected.');
    }

    if (booking.status === 'COMPLETED') {
      throw new BookingValidationError('Cannot cancel a booking that has already been completed.');
    }

    const updatedBooking = await prisma.rentalBooking.update({
      where: { id: Number(bookingId) },
      data: {
        status: 'CANCELLED',
        cancellationReason: cancellationReason || 'Cancelled by user.',
      },
      include: bookingInclude,
    });

    return formatBooking(updatedBooking);
  }

  /**
   * Provider action: Accept or Reject a requested booking
   */
  async updateBookingStatus({ bookingId, providerUserId, status }) {
    const normalizedStatus = status?.toUpperCase();
    if (!['ACCEPTED', 'REJECTED', 'COMPLETED'].includes(normalizedStatus)) {
      throw new BookingValidationError('Invalid status. Allowed values: ACCEPTED, REJECTED, COMPLETED.');
    }

    const booking = await prisma.rentalBooking.findUnique({
      where: { id: Number(bookingId) },
      include: {
        rentalListing: {
          include: {
            provider: true,
          },
        },
      },
    });

    if (!booking) {
      throw new NotFoundError('Booking not found.');
    }

    const isProvider = booking.rentalListing?.provider?.userId === providerUserId;
    if (!isProvider) {
      throw new ForbiddenError('Only the provider of this rental listing can update this booking status.');
    }

    if (booking.status === 'CANCELLED') {
      throw new BookingValidationError('Cannot update a booking that was already cancelled by the student.');
    }

    const updatedBooking = await prisma.rentalBooking.update({
      where: { id: Number(bookingId) },
      data: {
        status: normalizedStatus,
      },
      include: bookingInclude,
    });

    return formatBooking(updatedBooking);
  }
}

export default new BookingService();
