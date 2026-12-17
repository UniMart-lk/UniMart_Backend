import prisma from '../config/prisma.js';
import { uploadChatImage } from './supabaseStorage.service.js';

const participantSelect = {
  id: true,
  email: true,
  userProfile: {
    select: {
      fullName: true,
      profilePictureUrl: true,
    },
  },
  providerProfile: {
    select: {
      displayName: true,
      verificationStatus: true,
    },
  },
};

const conversationInclude = {
  participantOne: { select: participantSelect },
  participantTwo: { select: participantSelect },
};

const productSelect = {
  status: true,
  provider: { select: { userId: true } },
  id: true,
  title: true,
  description: true,
  price: true,
  location: true,
  category: { select: { name: true } },
  images: {
    where: { isPrimary: true },
    take: 1,
    select: { imageUrl: true },
  },
};

function createChatError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function formatConversation(conversation, userId) {
  const inquiry = conversation.itemType === 'RENTAL' && conversation.itemId < 0;
  const [product, unreadCount] = await Promise.all([
    inquiry
      ? prisma.rentalListing.findUnique({
          where: { id: -conversation.itemId },
          select: {
            id: true, title: true, rentalPrice: true, rentalPeriod: true,
            category: { select: { name: true } },
            images: { select: { imageUrl: true }, orderBy: { isPrimary: 'desc' }, take: 1 },
            vehicleDetail: { select: { pickupLocationName: true } },
            equipmentDetail: { select: { pickupLocationName: true } },
          },
        })
      : conversation.itemType === 'MARKETPLACE' && conversation.itemId
      ? prisma.marketplaceProduct.findUnique({
          where: { id: conversation.itemId },
          select: productSelect,
        })
      : null,
    prisma.message.count({
      where: {
        conversationId: conversation.id,
        receiverId: userId,
        isRead: false,
      },
    }),
  ]);

  if (inquiry) {
    return {
      ...conversation,
      itemId: -conversation.itemId,
      rentalListing: product && {
        ...product,
        listingType: 'rental',
        location: product.vehicleDetail?.pickupLocationName || product.equipmentDetail?.pickupLocationName,
      },
      unreadCount,
    };
  }

  const { provider, ...details } = product || {};
  return {
    ...conversation,
    product: product ? { ...details, isOwner: provider?.userId === userId } : null,
    unreadCount,
  };
}

function inboxWhere(userId) {
  return {
    AND: [{ OR: [{ itemType: 'MARKETPLACE' }, { itemType: 'RENTAL', itemId: { lt: 0 } }] }],
    OR: [{ participantOneId: userId }, { participantTwoId: userId }],
  };
}

async function openListingConversation(userId, sellerId, itemType, itemId) {
  if (sellerId === userId) {
    throw createChatError('You cannot start a chat with yourself.', 400);
  }

  const participantOneId = Math.min(userId, sellerId);
  const participantTwoId = Math.max(userId, sellerId);
  const conversation = await prisma.conversation.upsert({
    where: {
      participantOneId_participantTwoId_itemType_itemId: {
        participantOneId,
        participantTwoId,
        itemType,
        itemId,
      },
    },
    create: {
      participantOneId,
      participantTwoId,
      itemType,
      itemId,
    },
    update: {},
    include: {
      ...conversationInclude,
      messages: {
        orderBy: { createdAt: 'desc' },
        take: 50,
      },
    },
  });

  return formatConversation(conversation, userId);
}

const chatService = {
  async createMarketplaceConversation(userId, productId) {
    const product = await prisma.marketplaceProduct.findUnique({
      where: { id: productId, status: { in: ['AVAILABLE', 'SOLD'] } },
      select: {
        id: true,
        provider: { select: { userId: true } },
      },
    });

    if (!product) {
      throw createChatError('Product not found.', 404);
    }

    return openListingConversation(userId, product.provider.userId, 'MARKETPLACE', productId);
  },

  async createRentalConversation(userId, listingId) {
    const listing = await prisma.rentalListing.findUnique({
      where: { id: listingId, status: { in: ['ACTIVE', 'BOOKED'] } },
      select: { provider: { select: { userId: true } } },
    });
    if (!listing) throw createChatError('Rental listing not found.', 404);
    // Positive RENTAL keys identify bookings. Negative keys identify listing inquiries.
    return openListingConversation(userId, listing.provider.userId, 'RENTAL', -listingId);
  },

  async openBookingChat(userId, bookingId) {
    const booking = await prisma.rentalBooking.findUnique({
      where: { id: bookingId },
      select: {
        userId: true, rentalListingId: true,
        rentalListing: { select: { provider: { select: { userId: true } } } },
      },
    });
    const ownerId = booking?.rentalListing?.provider?.userId;
    if (!ownerId || (userId !== booking.userId && userId !== ownerId)) {
      throw createChatError('Booking not found.', 404);
    }
    // Use the same listing key in either direction, even for repeat bookings.
    const otherId = userId === ownerId ? booking.userId : ownerId;
    return openListingConversation(userId, otherId, 'RENTAL', -booking.rentalListingId);
  },

  async getConversations(userId) {
    const conversations = await prisma.conversation.findMany({
      where: {
        ...inboxWhere(userId),
      },
      include: {
        ...conversationInclude,
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { lastMessageAt: 'desc' },
    });

    return Promise.all(
      conversations.map((conversation) => formatConversation(conversation, userId))
    );
  },

  async getConversation(userId, conversationId, fullHistory = false) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        ...inboxWhere(userId),
      },
      include: {
        ...conversationInclude,
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 100,
        },
      },
    });

    if (!conversation) {
      throw createChatError('Conversation not found.', 404);
    }

    if (fullHistory && conversation.itemType === 'RENTAL' && conversation.itemId < 0) {
      // Older releases keyed chats by booking ID. Read those messages in place,
      // only for this listing and this exact pair of accounts.
      const { participantOneId, participantTwoId } = conversation;
      const bookings = await prisma.rentalBooking.findMany({
        where: { rentalListingId: -conversation.itemId, userId: { in: [participantOneId, participantTwoId] } },
        select: { id: true },
      });
      const sources = [{ conversationId }];
      if (bookings.length) {
        sources.push({ conversation: {
          participantOneId, participantTwoId, itemType: 'RENTAL',
          itemId: { in: bookings.map(row => row.id) },
        } });
      }
      conversation.messages = await prisma.message.findMany({
        where: { OR: sources },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
    }
    return formatConversation(conversation, userId);
  },

  async uploadImage(userId, conversationId, file) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        ...inboxWhere(userId),
      },
      select: { id: true },
    });

    if (!conversation) {
      throw createChatError('Conversation not found.', 404);
    }

    try {
      return await uploadChatImage(userId, conversationId, file);
    } catch (error) {
      error.status = error.statusCode || 502;
      throw error;
    }
  },

  async sendMessage(userId, conversationId, text) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        ...inboxWhere(userId),
      },
      select: {
        id: true,
        participantOneId: true,
        participantTwoId: true,
      },
    });

    if (!conversation) {
      throw createChatError('Conversation not found.', 404);
    }

    const receiverId =
      conversation.participantOneId === userId
        ? conversation.participantTwoId
        : conversation.participantOneId;
    return prisma.$transaction(async (tx) => {
      const createdMessage = await tx.message.create({
        data: {
          conversationId,
          senderId: userId,
          receiverId,
          messageContent: text,
        },
        include: {
          sender: { select: participantSelect },
        },
      });

      await tx.conversation.update({
        where: { id: conversationId },
        data: { lastMessageAt: createdMessage.createdAt },
      });

      const senderName =
        createdMessage.sender?.userProfile?.fullName ||
        createdMessage.sender?.providerProfile?.displayName ||
        'Someone';
      let notificationMessage = text;
      try {
        const content = JSON.parse(text);
        if (content?.type === 'unimart-chat-image') notificationMessage = 'sent you an image.';
      } catch {
        // Regular text messages are not encoded as JSON.
      }
      const notification = await tx.notification.create({
        data: {
          recipientId: receiverId,
          type: 'NEW_MESSAGE',
          title: 'New message',
          content: `New message from ${senderName}: ${notificationMessage.slice(0, 120)}`,
          referenceType: 'CHAT',
          referenceId: conversationId,
        },
      });

      return { message: createdMessage, notification };
    }, { timeout: 15000 });
  },

  async markConversationRead(userId, conversationId) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        ...inboxWhere(userId),
      },
      select: { id: true },
    });

    if (!conversation) {
      throw createChatError('Conversation not found.', 404);
    }

    return prisma.message.updateMany({
      where: {
        conversationId,
        receiverId: userId,
        isRead: false,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });
  },
};

export default chatService;
