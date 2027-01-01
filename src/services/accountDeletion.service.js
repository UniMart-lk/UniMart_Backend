import { cleanupDeletedImages } from './accountImages.service.js';
import prisma from '../config/prisma.js';
import { refreshRating } from './review.service.js';

const ids = rows => rows.map(row => row.id);

export async function deleteAccounts(requestedIds, actorId, cleanup = cleanupDeletedImages) {
  const result = await prisma.$transaction(async tx => {
    const eligible = {
      id: { in: requestedIds, not: Number(actorId) },
      role: { not: 'ADMIN' },
    };
    const users = await tx.user.findMany({
      where: eligible,
      select: { id: true, providerProfile: { select: { id: true } } },
    });
    if (!users.length) return { count: 0 };

    const accounts = { in: ids(users) };
    const providers = { in: users.flatMap(u => u.providerProfile ? [u.providerProfile.id] : []) };
    const owned = { where: { providerId: providers }, select: { id: true } };
    const products = ids(await tx.marketplaceProduct.findMany(owned));
    const rentals = ids(await tx.rentalListing.findMany(owned));

    // Both foreign keys restrict deletion, including historical bookings.
    const bookings = await tx.rentalBooking.findMany({
      where: { OR: [{ userId: accounts }, { rentalListingId: { in: rentals } }] },
      select: { id: true, rentalListingId: true, status: true },
    });
    const conversations = await tx.conversation.findMany({
      where: { OR: [{ participantOneId: accounts }, { participantTwoId: accounts }] },
      select: { id: true, participantOneId: true, participantTwoId: true },
    });
    const chats = ids(conversations);
    const messages = ids(await tx.message.findMany({
      where: { conversationId: { in: chats } }, select: { id: true },
    }));
    const reviews = await tx.review.findMany({
      where: { OR: [{ userId: accounts }, { providerId: providers }] },
      select: { id: true, providerId: true },
    });

    // Logical references have no FK. IDs can overlap across different types.
    const reportWhere = { OR: [
      { reporterId: accounts },
      { reportedUserId: accounts },
      { entityType: 'USER', entityId: accounts },
      { entityType: 'PROVIDER', entityId: providers },
      { entityType: 'MARKETPLACE_LISTING', entityId: { in: products } },
      { entityType: 'RENTAL_LISTING', entityId: { in: rentals } },
      { entityType: 'MESSAGE', entityId: { in: messages } },
      { entityType: 'REVIEW', entityId: { in: ids(reviews) } },
    ] };
    const reports = await tx.report.findMany({ where: reportWhere, select: { id: true } });

    await tx.notification.deleteMany({ where: { OR: [
      { referenceType: { in: ['ADMIN_USER', 'ADMIN_PROVIDER'] }, referenceId: accounts },
      { referenceType: 'ADMIN_PRODUCT', referenceId: { in: products } },
      { referenceType: 'ADMIN_RENTAL', referenceId: { in: rentals } },
      { referenceType: { in: ['ADMIN_PRODUCT_REVIEW', 'ADMIN_RENTAL_REVIEW'] }, referenceId: { in: ids(reviews) } },
      { referenceType: { in: ['ADMIN_PRODUCT_REPORT', 'ADMIN_RENTAL_REPORT', 'ADMIN_CHAT_REPORT'] }, referenceId: { in: ids(reports) } },
      { referenceType: { in: ['CHAT', 'RENTAL_CHAT'] }, referenceId: { in: chats } },
      { referenceType: { in: ['PROVIDER_BOOKING', 'RENTER_BOOKING', 'BOOKING_REVIEW'] }, referenceId: { in: ids(bookings) } },
      { referenceType: 'MARKETPLACE', referenceId: { in: products } },
      { referenceType: 'RENTAL', referenceId: { in: rentals } },
      { referenceType: 'PROVIDER_PROFILE', referenceId: providers },
    ] } });
    await tx.report.deleteMany({ where: reportWhere });

    if (bookings.length) {
      await tx.rentalBooking.deleteMany({ where: { id: { in: ids(bookings) } } });
      const released = bookings.filter(b => b.status === 'ACCEPTED' && !rentals.includes(b.rentalListingId));
      if (released.length) {
        await tx.rentalListing.updateMany({
          where: { id: { in: released.map(b => b.rentalListingId) }, status: 'BOOKED', bookings: { none: { status: 'ACCEPTED' } } },
          data: { status: 'ACTIVE' },
        });
      }
    }

    // FK cascades remove profiles, inventory, chats, reviews, favorites and inboxes.
    // Other sellers retain their sold products with buyerId set to null.
    const result = await tx.user.deleteMany({ where: { ...eligible, id: accounts } });
    if (result.count !== users.length) throw new Error('Account selection changed during deletion.');
    for (const providerId of new Set(reviews.map(r => r.providerId))) {
      if (!providers.in.includes(providerId)) await refreshRating(tx, providerId);
    }
    return { count: result.count, target: { userIds: accounts.in, conversations } };
  }, { timeout: 45000 });
  if (!result.count) return result;
  const cleaned = await cleanup(result.target);
  return { count: result.count, imagesPending: !cleaned };
}
