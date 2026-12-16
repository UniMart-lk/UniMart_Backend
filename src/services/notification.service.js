import prisma from '../config/prisma.js';

const notificationSelect = {
  id: true,
  type: true,
  title: true,
  content: true,
  referenceType: true,
  referenceId: true,
  isRead: true,
  createdAt: true,
};

const notificationService = {
  async getForUser(userId, limit = 50) {
    const notifications = await prisma.notification.findMany({
      where: { recipientId: userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: notificationSelect,
    });

    // Rental chat opens by booking ID, while notifications reference conversations.
    const ids = notifications
      .filter(n => n.referenceType === 'RENTAL_CHAT' && n.referenceId)
      .map(n => n.referenceId);
    if (!ids.length) return notifications;

    const conversations = await prisma.conversation.findMany({
      where: {
        id: { in: ids },
        itemType: 'RENTAL',
        itemId: { gt: 0 },
        OR: [{ participantOneId: userId }, { participantTwoId: userId }],
      },
      select: { id: true, itemId: true },
    });
    const bookings = new Map(conversations.map(c => [c.id, c.itemId]));
    return notifications.map(n => n.referenceType === 'RENTAL_CHAT'
      ? { ...n, bookingId: bookings.get(n.referenceId) ?? null }
      : n);
  },

  async markRead(userId, notificationId) {
    const result = await prisma.notification.updateMany({
      where: { id: notificationId, recipientId: userId, isRead: false },
      data: { isRead: true },
    });

    if (result.count > 0) return true;

    const notification = await prisma.notification.findFirst({
      where: { id: notificationId, recipientId: userId },
      select: { id: true },
    });
    return Boolean(notification);
  },
};

export default notificationService;
