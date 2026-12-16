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
  const [product, unreadCount] = await Promise.all([
    conversation.itemType === 'MARKETPLACE' && conversation.itemId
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

  const { provider, ...details } = product || {};
  return {
    ...conversation,
    product: product ? { ...details, isOwner: provider?.userId === userId } : null,
    unreadCount,
  };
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

    const sellerId = product.provider.userId;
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
          itemType: 'MARKETPLACE',
          itemId: productId,
        },
      },
      create: {
        participantOneId,
        participantTwoId,
        itemType: 'MARKETPLACE',
        itemId: productId,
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
  },

  async getConversations(userId) {
    const conversations = await prisma.conversation.findMany({
      where: {
        itemType: 'MARKETPLACE',
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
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

  async getConversation(userId, conversationId) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        itemType: 'MARKETPLACE',
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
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

    return formatConversation(conversation, userId);
  },

  async uploadImage(userId, conversationId, file) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        itemType: 'MARKETPLACE',
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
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
        itemType: 'MARKETPLACE',
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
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
    });
  },

  async markConversationRead(userId, conversationId) {
    const conversation = await prisma.conversation.findFirst({
      where: {
        id: conversationId,
        itemType: 'MARKETPLACE',
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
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
