// Rental chat: messages between a renter and a rental provider about a rental booking request.
// Uses the shared conversations/messages tables with itemType RENTAL and itemId = the rental booking id,
// so every booking request has its own conversation. The marketplace chat (chat.service.js)
// only reads MARKETPLACE conversations, so the two never mix.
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

    const messages = await this.getMessages(userId, conversation.id);
    return {
      conversationId: conversation.id,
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
    const receiverId =
      conversation.participantOneId === userId ? conversation.participantTwoId : conversation.participantOneId;
    const now = new Date();
    const [message] = await prisma.$transaction([
      prisma.message.create({
        data: { conversationId, senderId: userId, receiverId, messageContent: content, createdAt: now },
        select: messageSelect,
      }),
      prisma.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: now } }),
    ]);
    return toMessage(message, userId);
  }
}

export default new RentalChatService();
