import { notifyAdmins } from '../services/adminNotifications.service.js';
import prisma from '../config/prisma.js';

const openReports = (entityId) => ({
  entityType: 'MARKETPLACE_LISTING',
  entityId,
  status: { in: ['PENDING', 'UNDER_REVIEW'] },
});

export async function listMarketplaceReports(req, res) {
  const filters = {
    open: { in: ['PENDING', 'UNDER_REVIEW'] },
    approved: 'RESOLVED',
    dismissed: 'DISMISSED',
  };
  const { queue = 'open' } = req.query;
  if (!Object.hasOwn(filters, queue)) {
    return res.status(400).json({ message: 'Unknown report queue.' });
  }
  const where = { entityType: 'MARKETPLACE_LISTING', status: filters[queue] };
  try {
    const total = await prisma.report.count({ where });
    if (req.query.countOnly === 'true') return res.json({ total });

    const limit = 10;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(totalPages, Math.max(1, parseInt(req.query.page, 10) || 1));
    const reports = await prisma.report.findMany({
      where, skip: (page - 1) * limit, take: limit,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true, entityId: true, reasonType: true, description: true,
        status: true, createdAt: true, reporter: { select: { email: true } },
      },
    });
    // Reports reference several entity types, so product IDs have no Prisma relation.
    const products = await prisma.marketplaceProduct.findMany({
      where: { id: { in: reports.map(report => report.entityId) } },
      select: { id: true, title: true, provider: { select: { displayName: true } } },
    });
    const byId = new Map(products.map(product => [product.id, product]));
    return res.json({
      page, total, totalPages, limit,
      reports: reports.map(report => ({ ...report, product: byId.get(report.entityId) || null })),
    });
  } catch (error) {
    console.error('Marketplace report lookup failed', error);
    return res.status(500).json({ message: 'Could not load marketplace reports.' });
  }
}

function reject(code, message) {
  throw Object.assign(new Error(message), { statusCode: code });
}

async function changeReport(req, res, change) {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    return res.status(400).json({ message: 'Invalid product ID.' });
  }
  try {
    const { notification, reportId } = await prisma.$transaction(async (tx) => {
      // Serialize duplicate submissions and decisions with sales and edits.
      await tx.$queryRaw`SELECT id FROM marketplace_products WHERE id = ${id} FOR UPDATE`;
      const product = await tx.marketplaceProduct.findUnique({
        where: { id },
        select: { id: true, title: true, status: true, buyerId: true, provider: { select: { userId: true } } },
      });
      if (!product) reject(404, 'Product not found.');
      const { title, content, reportId } = await change(tx, product);
      const notification = await tx.notification.create({
        data: {
          recipientId: product.provider.userId,
          type: 'SYSTEM',
          referenceType: 'MARKETPLACE',
          referenceId: id,
          title,
          content,
        },
      });
      return { notification, reportId };
    });
    if (reportId) await notifyAdmins('ADMIN_PRODUCT_REPORT', reportId, 'Product #' + id + ' reported for ' + req.body.reasonType.toLowerCase() + '.');
    req.app.get('io')?.to(`user:${notification.recipientId}`).emit('notification:new', notification);
    return res.status(req.method === 'POST' ? 201 : 200).json({ status: 'success' });
  } catch (error) {
    if (!error.statusCode) console.error('Marketplace report failed', error);
    return res.status(error.statusCode || 500).json({
      status: 'error',
      message: error.statusCode ? error.message : 'Could not save the report.',
    });
  }
}

export function submitReport(req, res) {
  return changeReport(req, res, async (tx, product) => {
    const { reasonType, note = '' } = req.body || {};
    if (!['FRAUD', 'INAPPROPRIATE', 'MISLEADING', 'OTHER'].includes(reasonType) ||
        typeof note !== 'string' || note.length > 1000) {
      reject(400, 'Choose a reason and keep your note within 1000 characters.');
    }
    const reporterId = req.user.id;
    const reportedUserId = product.provider.userId;
    if (reporterId === reportedUserId) reject(403, 'You cannot report your own listing.');
    const isPurchase = product.status === 'SOLD' && product.buyerId === reporterId;
    if (!isPurchase && product.status !== 'AVAILABLE') reject(409, 'This listing is no longer active.');
    if (await tx.report.findFirst({ where: { ...openReports(product.id), reporterId } })) {
      reject(409, 'Your report is already awaiting review.');
    }
    const report = await tx.report.create({
      data: {
        reporterId, reportedUserId, entityType: 'MARKETPLACE_LISTING', entityId: product.id,
        reasonType, description: note.trim(),
      },
    });
    return {
      reportId: report.id,
      title: 'Product reported',
      content: isPurchase
        ? `The buyer reported "${product.title}" for ${reasonType.toLowerCase()}. An admin will review the report.`
        : `Someone reported "${product.title}" for ${reasonType.toLowerCase()}. You can still sell it while an admin reviews the report.`,
    };
  });
}

export function reviewReport(req, res) {
  return changeReport(req, res, async (tx, product) => {
    const id = Number(req.params.reportId);
    const decision = req.body?.decision;
    if (!Number.isSafeInteger(id) || id <= 0 || !['approve', 'dismiss'].includes(decision)) {
      reject(400, 'Invalid report or decision.');
    }
    const approved = decision === 'approve';
    const result = await tx.report.updateMany({
      where: { ...openReports(product.id), id },
      data: {
        status: approved ? 'RESOLVED' : 'DISMISSED',
        resolvedByAdminId: req.user.id,
        resolvedAt: new Date(),
      },
    });
    if (!result.count) reject(409, 'This report is no longer open for this product.');
    if (approved) {
      await tx.marketplaceProduct.update({
        where: { id: product.id },
        data: { status: 'REPORTED' },
      });
    }
    return approved
      ? { title: 'Report approved', content: `An admin moved "${product.title}" to Reported. It cannot be sold.` }
      : { title: 'Report dismissed', content: `An admin dismissed a report about "${product.title}".` };
  });
}
