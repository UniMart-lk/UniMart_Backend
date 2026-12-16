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
    return prisma.notification.findMany({
      where: { recipientId: userId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: notificationSelect,
    });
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
