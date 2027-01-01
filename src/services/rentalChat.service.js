import { notifyAdmins } from './adminNotifications.service.js';
// Rental chat: messages between a renter and a rental provider about a rental booking request.
// Uses the shared conversations/messages tables with itemType RENTAL and itemId = the rental booking id,
// so every booking request has its own conversation. The marketplace chat (chat.service.js)
// only reads MARKETPLACE conversations, so the two never mix.
// Safety: a block (user_blocks) stops both people sending rental chat messages to each other; a mute
// (rental_chat_mutes) stops new-message notifications for one conversation. Both tables come from the
// 20261214093329_rental_chat_block_mute migration; until it is applied, block and mute report
// "not available yet" (503) and everything else keeps working.
import prisma from '../config/prisma.js';

export const MAX_MESSAGE_LENGTH = 2000;
export const MESSAGE_PAGE_SIZE = 100;

export class RentalChatError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'RentalChatError';
    this.statusCode = statusCode;
  }
}

const bookingSelect = {
  id: true,
  bookingNumber: true,
  userId: true,
  status: true,
  startDate: true,
  endDate: true,
  totalPrice: true,
  rentalListing: {
    select: {
      id: true,
      title: true,
      images: { select: { imageUrl: true }, orderBy: [{ isPrimary: 'desc' }, { id: 'asc' }], take: 1 },
      provider: { select: { userId: true, displayName: true } },
    },
  },
};

const participantSelect = {
  id: true,
  userProfile: { select: { fullName: true, profilePictureUrl: true, userType: true } },
  providerProfile: { select: { id: true, providerType: true, verificationStatus: true } },
};

// The report reasons the chat offers, and the database reason each one is stored as
export const REPORT_REASONS = {
  INAPPROPRIATE_MESSAGES: { label: 'Inappropriate messages', type: 'INAPPROPRIATE' },
  HARASSMENT: { label: 'Harassment or abuse', type: 'INAPPROPRIATE' },
  SPAM_OR_SCAM: { label: 'Spam or scam', type: 'FRAUD' },
  FRAUD: { label: 'Fraudulent activity', type: 'FRAUD' },
  PERSONAL_INFO: { label: 'Sharing personal info', type: 'INAPPROPRIATE' },
  IMPERSONATION: { label: 'Impersonation', type: 'MISLEADING' },
  OTHER: { label: 'Other', type: 'OTHER' },
};
export const MAX_REPORT_DETAILS = 1000;

export const SAFETY_UNAVAILABLE_MESSAGE = 'Block and mute are not available yet. Please try again after the next app update.';
const NOTIFICATION_PREVIEW_LENGTH = 120;

// True when the block/mute tables or their Prisma models do not exist yet (migration not applied
// or Prisma client not regenerated).
function isSafetyMissing(error) {
  return error?.code === 'P2021' || error?.code === 'P2022';
}

// After a "table missing" error, skip the block/mute queries for a while instead of paying for a
// failing query on every chat request (the tables only appear when the migration is applied).
const SAFETY_RECHECK_MS = 5 * 60 * 1000;
let safetyMissingUntil = 0;

function safetyModels() {
  if (Date.now() < safetyMissingUntil) return null;
  const blocks = prisma.userBlock;
  const mutes = prisma.rentalChatMute;
  return blocks && mutes ? { blocks, mutes } : null;
}

function noteSafetyMissing() {
  safetyMissingUntil = Date.now() + SAFETY_RECHECK_MS;
}

/** Test hook: forget a remembered "tables missing" state */
export function resetSafetyCheck() {
  safetyMissingUntil = 0;
}

/** Block and mute state of a conversation for one user; available false when the tables are missing */
async function readSafety(userId, otherUserId, conversationId) {
  const unavailable = { available: false, blockedByMe: false, blockedMe: false, muted: false };
  const models = safetyModels();
  if (!models) return unavailable;
  try {
    const [blocks, mute] = await Promise.all([
      models.blocks.findMany({
        where: {
          OR: [
            { blockerId: userId, blockedId: otherUserId },
            { blockerId: otherUserId, blockedId: userId },
          ],
        },
        select: { blockerId: true },
      }),
      models.mutes.findUnique({
        where: { userId_conversationId: { userId, conversationId } },
        select: { userId: true },
      }),
    ]);
    return {
      available: true,
      blockedByMe: blocks.some((b) => b.blockerId === userId),
      blockedMe: blocks.some((b) => b.blockerId === otherUserId),
      muted: Boolean(mute),
    };
  } catch (error) {
    if (isSafetyMissing(error)) {
      noteSafetyMissing();
      return unavailable;
    }
    throw error;
  }
}

function otherParticipantId(conversation, userId) {
  return conversation.participantOneId === userId ? conversation.participantTwoId : conversation.participantOneId;
}

const messageSelect = { id: true, senderId: true, messageContent: true, isRead: true, readAt: true, createdAt: true };

function toParticipant(user, fallbackName) {
  const name = user?.userProfile?.fullName?.trim() || fallbackName || 'UniMart user';
  const provider = user?.providerProfile || null;
  return {
    id: user?.id ?? null,
    name,
    avatar: user?.userProfile?.profilePictureUrl || null,
    userType: user?.userProfile?.userType || null,
    providerId: provider?.id ?? null,
    providerType: provider?.providerType || null,
    verified: provider?.verificationStatus === 'VERIFIED',
  };
}

function toMessage(message, userId) {
  return {
    id: message.id,
    text: message.messageContent,
    mine: message.senderId === userId,
    isRead: Boolean(message.isRead),
    readAt: message.readAt ? message.readAt.toISOString() : null,
    createdAt: message.createdAt.toISOString(),
  };
}

function toBookingSummary(booking) {
  const listing = booking.rentalListing;
  return {
    id: booking.id,
    bookingNumber: booking.bookingNumber,
    status: booking.status,
    startDate: booking.startDate.toISOString(),
    endDate: booking.endDate.toISOString(),
    totalPrice: Number(booking.totalPrice),
    listing: { id: listing.id, title: listing.title, imageUrl: listing.images?.[0]?.imageUrl || null },
  };
}

// The renter and provider user ids of a conversation, in the table's order (lower id first)
function participantPair(a, b) {
  return a < b ? [a, b] : [b, a];
}

async function findConversationForUser(userId, conversationId) {
  const conversation = await prisma.conversation.findFirst({
    where: {
      id: conversationId,
      itemType: 'RENTAL',
      itemId: { gt: 0 },
      OR: [{ participantOneId: userId }, { participantTwoId: userId }],
    },
    select: { id: true, participantOneId: true, participantTwoId: true, itemId: true },
  });
  if (!conversation) throw new RentalChatError(404, 'Conversation not found.');
  return conversation;
}

class RentalChatService {
  /**
   * Opens (creating it the first time) the chat about a booking request. Only the booking's renter and the
   * listing's provider may open it. Returns the conversation id, the other person, the booking and the messages.
   */
  async openBookingConversation(userId, bookingId) {
    const booking = await prisma.rentalBooking.findUnique({ where: { id: bookingId }, select: bookingSelect });
    if (!booking) throw new RentalChatError(404, 'Booking not found.');
    const providerUserId = booking.rentalListing?.provider?.userId;
    const renterUserId = booking.userId;
    if (userId !== renterUserId && userId !== providerUserId) {
      throw new RentalChatError(403, 'Only the renter and the provider of this booking can message each other.');
    }
    if (!providerUserId || providerUserId === renterUserId) {
      throw new RentalChatError(400, 'This booking has no other person to message.');
    }

    const [participantOneId, participantTwoId] = participantPair(renterUserId, providerUserId);
    const key = { participantOneId, participantTwoId, itemType: 'RENTAL', itemId: booking.id };
    const conversation = await prisma.conversation.upsert({
      where: { participantOneId_participantTwoId_itemType_itemId: key },
      update: {},
      create: key,
      select: { id: true },
    });

    const otherUserId = userId === renterUserId ? providerUserId : renterUserId;
    const otherUser = await prisma.user.findUnique({ where: { id: otherUserId }, select: participantSelect });
    const isProviderSide = userId === providerUserId;
    const other = toParticipant(otherUser, isProviderSide ? 'Renter' : booking.rentalListing.provider.displayName);
    // A renter sees the provider's public profile; a provider has no public profile page for a renter
    if (isProviderSide) other.providerId = null;

    const [messages, safety] = await Promise.all([
      this.getMessages(userId, conversation.id),
      readSafety(userId, otherUserId, conversation.id),
    ]);
    return {
      conversationId: conversation.id,
      safety,
      role: isProviderSide ? 'PROVIDER' : 'RENTER',
      otherParticipant: { ...other, role: isProviderSide ? 'RENTER' : 'PROVIDER' },
      booking: toBookingSummary(booking),
      messages,
    };
  }

  /** Messages of a rental conversation, oldest first; marks the ones sent to this user as read */
  async getMessages(userId, conversationId, { afterId = null } = {}) {
    await findConversationForUser(userId, conversationId);
    const rows = await prisma.message.findMany({
      where: { conversationId, ...(afterId ? { id: { gt: afterId } } : {}) },
      select: messageSelect,
      orderBy: { id: 'desc' },
      take: MESSAGE_PAGE_SIZE,
    });
    const unreadIds = rows.filter((m) => m.senderId !== userId && !m.isRead).map((m) => m.id);
    if (unreadIds.length > 0) {
      const readAt = new Date();
      await prisma.message.updateMany({ where: { id: { in: unreadIds }, receiverId: userId }, data: { isRead: true, readAt } });
      for (const m of rows) {
        if (unreadIds.includes(m.id)) {
          m.isRead = true;
          m.readAt = readAt;
        }
      }
    }
    return rows.reverse().map((m) => toMessage(m, userId));
  }

  /**
   * Reports the other person in a rental conversation to the admins (stored in reports, status PENDING).
   * One open report per conversation: a second one while the first is still PENDING is refused.
   */
  async reportParticipant(userId, conversationId, { reason, details }) {
    const choice = typeof reason === 'string' ? REPORT_REASONS[reason] : undefined;
    if (!choice) throw new RentalChatError(400, `reason must be one of: ${Object.keys(REPORT_REASONS).join(', ')}.`);
    if (details !== undefined && details !== null && typeof details !== 'string') {
      throw new RentalChatError(400, 'details must be text.');
    }
    const extra = typeof details === 'string' ? details.trim() : '';
    if (extra.length > MAX_REPORT_DETAILS) {
      throw new RentalChatError(400, `details can be at most ${MAX_REPORT_DETAILS} characters.`);
    }
    const conversation = await findConversationForUser(userId, conversationId);
    const reportedUserId =
      conversation.participantOneId === userId ? conversation.participantTwoId : conversation.participantOneId;

    const open = await prisma.report.findFirst({
      where: { reporterId: userId, reportedUserId, entityType: 'USER', entityId: reportedUserId, status: { in: ['PENDING', 'UNDER_REVIEW'] }, description: { contains: `[rental chat ${conversationId},` } },
      select: { id: true },
    });
    if (open) throw new RentalChatError(409, 'You have already reported this person. Our team is reviewing it.');

    const description = `${choice.label} [rental chat ${conversationId}, booking ${conversation.itemId}]${extra ? `: ${extra}` : ''}`;
    const report = await prisma.report.create({
      data: { reporterId: userId, reportedUserId, entityType: 'USER', entityId: reportedUserId, reasonType: choice.type, description },
      select: { id: true, status: true, createdAt: true },
    });
    await notifyAdmins('ADMIN_CHAT_REPORT', report.id, 'User #' + reportedUserId + ' reported in rental chat (' + choice.label + ').');
    return { id: report.id, status: report.status, createdAt: report.createdAt.toISOString() };
  }

  /** Sends a text message in a rental conversation */
  async sendMessage(userId, conversationId, text) {
    const content = typeof text === 'string' ? text.trim() : '';
    if (!content) throw new RentalChatError(400, 'Message text is required.');
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw new RentalChatError(400, `Messages can be at most ${MAX_MESSAGE_LENGTH} characters.`);
    }
    const conversation = await findConversationForUser(userId, conversationId);
    const receiverId = otherParticipantId(conversation, userId);

    // Blocks work both ways. The receiver's mute is per conversation (their userId).
    const [mine, theirs] = await Promise.all([
      readSafety(userId, receiverId, conversationId),
      readSafety(receiverId, userId, conversationId),
    ]);
    if (mine.blockedByMe) throw new RentalChatError(403, 'You blocked this person. Unblock them to send messages.');
    if (mine.blockedMe) throw new RentalChatError(403, 'You can no longer message this person.');

    const now = new Date();
    const operations = [
      prisma.message.create({
        data: { conversationId, senderId: userId, receiverId, messageContent: content, createdAt: now },
        select: messageSelect,
      }),
      prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now } }),
    ];
    if (!theirs.muted) {
      const sender = await prisma.user.findUnique({ where: { id: userId }, select: participantSelect });
      const senderName = toParticipant(sender).name;
      const preview = content.length > NOTIFICATION_PREVIEW_LENGTH ? `${content.slice(0, NOTIFICATION_PREVIEW_LENGTH)}...` : content;
      operations.push(
        prisma.notification.create({
          data: {
            recipientId: receiverId,
            type: 'NEW_MESSAGE',
            title: 'New rental message',
            content: `${senderName}: ${preview}`,
            // Not 'CHAT': that opens the marketplace chat screen
            referenceType: 'RENTAL_CHAT',
            referenceId: conversationId,
          },
        })
      );
    }
    const [message] = await prisma.$transaction(operations);
    return toMessage(message, userId);
  }

  /** Blocks or unblocks the other person of a rental conversation (affects all their rental chats) */
  async setBlocked(userId, conversationId, blocked) {
    if (typeof blocked !== 'boolean') throw new RentalChatError(400, 'blocked must be true or false.');
    const conversation = await findConversationForUser(userId, conversationId);
    const otherUserId = otherParticipantId(conversation, userId);
    const models = safetyModels();
    if (!models) throw new RentalChatError(503, SAFETY_UNAVAILABLE_MESSAGE);
    const key = { blockerId_blockedId: { blockerId: userId, blockedId: otherUserId } };
    try {
      if (blocked) {
        await models.blocks.upsert({ where: key, update: {}, create: { blockerId: userId, blockedId: otherUserId } });
      } else {
        await models.blocks.deleteMany({ where: { blockerId: userId, blockedId: otherUserId } });
      }
    } catch (error) {
      if (isSafetyMissing(error)) {
        noteSafetyMissing();
        throw new RentalChatError(503, SAFETY_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
    return readSafety(userId, otherUserId, conversationId);
  }

  /** Turns new-message notifications for this conversation off (muted) or on for the user */
  async setMuted(userId, conversationId, muted) {
    if (typeof muted !== 'boolean') throw new RentalChatError(400, 'muted must be true or false.');
    const conversation = await findConversationForUser(userId, conversationId);
    const models = safetyModels();
    if (!models) throw new RentalChatError(503, SAFETY_UNAVAILABLE_MESSAGE);
    const key = { userId_conversationId: { userId, conversationId } };
    try {
      if (muted) {
        await models.mutes.upsert({ where: key, update: {}, create: { userId, conversationId } });
      } else {
        await models.mutes.deleteMany({ where: { userId, conversationId } });
      }
    } catch (error) {
      if (isSafetyMissing(error)) {
        noteSafetyMissing();
        throw new RentalChatError(503, SAFETY_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
    return readSafety(userId, otherParticipantId(conversation, userId), conversationId);
  }
}

export default new RentalChatService();
