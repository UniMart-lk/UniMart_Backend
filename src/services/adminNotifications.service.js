import prisma from '../config/prisma.js';

const titles = {
  ADMIN_SUPPORT: 'New support message',
  ADMIN_USER: 'New user account',
  ADMIN_PROVIDER: 'New provider account',
  ADMIN_PRODUCT: 'New marketplace product',
  ADMIN_RENTAL: 'New rental listing',
  ADMIN_PRODUCT_REVIEW: 'New marketplace review',
  ADMIN_RENTAL_REVIEW: 'New rental review',
  ADMIN_PRODUCT_REPORT: 'New marketplace report',
  ADMIN_RENTAL_REPORT: 'New rental report',
  ADMIN_CHAT_REPORT: 'New rental chat report',
};

const inbox = recipientId => ({ recipientId, referenceType: { in: Object.keys(titles) } });

// Run after the originating write commits. A delivery failure must not cause
// clients to resubmit a successful registration, listing, review or report.
export async function notifyAdmins(referenceType, referenceId, content) {
  const title = titles[referenceType];
  try {
    await prisma.$executeRaw`
      INSERT INTO notifications (recipient_id, type, title, content, reference_type, reference_id, is_read, created_at)
      SELECT id, 'SYSTEM', ${title}, ${content}, ${referenceType}, ${referenceId}, false, UTC_TIMESTAMP(3)
      FROM users WHERE role = 'ADMIN' AND status = 'ACTIVE'
    `;
  } catch (error) {
    console.error('Admin notification delivery failed', referenceType, referenceId, error.code);
  }
}

export async function adminInbox(req, res) {
  try {
    const where = inbox(req.user.id);
    const [unread, items] = await Promise.all([
      prisma.notification.count({ where: { ...where, isRead: false } }),
      req.query.countOnly === 'true' ? undefined : prisma.notification.findMany({
        where, orderBy: [{ isRead: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }], take: 50,
        select: { id: true, title: true, content: true, createdAt: true, isRead: true, referenceType: true, referenceId: true },
      }),
    ]);
    return res.json({ unread, items });
  } catch {
    return res.status(500).json({ message: 'Could not load notifications.' });
  }
}

export async function readAdminInbox(req, res) {
  try {
    await prisma.notification.updateMany({
      where: { ...inbox(req.user.id), isRead: false }, data: { isRead: true },
    });
    return res.json({ unread: 0 });
  } catch {
    return res.status(500).json({ message: 'Could not update notifications.' });
  }
}
