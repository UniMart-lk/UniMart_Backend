import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import prisma from '../config/prisma.js';
import { authenticate, authorize } from '../middlewares/auth.middleware.js';
import { notifyAdmins } from '../services/adminNotifications.service.js';

const router = Router();
const categories = [
  'Account & Verification',
  'Marketplace',
  'Rentals',
  'Reports & Reviews',
  'Technical Issues',
  'Other',
];
const upload = multer({
  limits: { files: 1, fileSize: 5 * 1024 * 1024, fields: 3, fieldSize: 10000 },
}).single('screenshot');
const clean = (value) => (typeof value === 'string' ? value.trim() : '');
const summary = {
  id: true,
  category: true,
  subject: true,
  status: true,
  createdAt: true,
  updatedAt: true,
};
const person = {
  select: { id: true, email: true, role: true, userProfile: { select: { fullName: true } } },
};
const message = { id: true, body: true, fromAdmin: true, createdAt: true };
const missing = (res) => res.status(404).json({ message: 'Request not found.' });
const route = (handler) => async (req, res) => {
  const admin = req.user.role === 'ADMIN';
  const where = admin ? {} : { userId: req.user.id };
  if (req.params.id) {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1 || id > 2147483647) return missing(res);
    where.id = id;
  }
  try {
    await handler(req, res, where, admin, admin ? 'adminUnread' : 'userUnread');
  } catch (err) {
    console.error('Support request failed', err.code || err.name);
    res.status(500).json({ message: 'Could not process support request. Please try again.' });
  }
};
router.use(authenticate);
router.get(
  '/',
  route(async (req, res, where, admin, flag) => {
    if (req.query.countOnly === 'true') {
      return res.json({
        unread: await prisma.supportTicket.count({ where: { ...where, [flag]: true } }),
      });
    }
    const items = await prisma.supportTicket.findMany({
      where,
      orderBy: { updatedAt: 'desc' },
      select: {
        ...summary,
        [flag]: true,
        messages: { select: message, orderBy: { id: 'desc' }, take: 1 },
        ...(admin ? { user: person } : {}),
      },
    });
    res.json(items.map(({ messages, ...item }) => ({ ...item, unread: item[flag], last: messages[0] })));
  }),
);

router.post(
  '/',
  authorize('USER', 'PROVIDER'),
  (req, res, next) =>
    upload(req, res, (err) =>
      err ? res.status(400).json({ message: 'Attach one screenshot up to 5 MB.' }) : next(),
    ),
  route(async (req, res) => {
    const subject = clean(req.body?.subject),
      body = clean(req.body?.body),
      category = clean(req.body?.category);
    if (
      !categories.includes(category) ||
      !subject ||
      subject.length > 120 ||
      !body ||
      body.length > 2000
    )
      return res.status(400).json({ message: 'Enter a category, subject and message.' });
    let screenshot;
    if (req.file) {
      try {
        const image = sharp(req.file.buffer, { limitInputPixels: 25000000 });
        if (!['jpeg', 'png', 'webp'].includes((await image.metadata()).format)) throw Error();
        screenshot = await image
          .rotate()
          .resize(1440, 1920, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 82 })
          .toBuffer();
      } catch {
        return res.status(400).json({ message: 'Select a valid JPG, PNG or WebP image.' });
      }
    }
    const userId = req.user.id;
    const ticket = await prisma.supportTicket.create({
      data: {
        userId,
        subject,
        category,
        screenshot,
        messages: { create: { senderId: userId, fromAdmin: false, body } },
      },
      select: summary,
    });
    await notifyAdmins('ADMIN_SUPPORT', ticket.id, '#' + ticket.id + ' ' + subject);
    res.status(201).json(ticket);
  }),
);

router.get(
  '/:id',
  route(async (req, res, where, admin, flag) => {
    const ticket = await prisma.supportTicket.findFirst({
      where,
      select: {
        ...summary,
        [flag]: true,
        ...(admin ? { user: person } : {}),
        messages: { select: message, orderBy: { id: 'asc' } },
        screenshot: req.query.image === 'true',
      },
    });
    if (!ticket) return missing(res);
    const { screenshot, ...data } = ticket;
    res
      .set('Cache-Control', 'no-store')
      .json({
        ...data,
        image: screenshot
          ? 'data:image/jpeg;base64,' + Buffer.from(screenshot).toString('base64')
          : undefined,
      });
  }),
);

router.post(
  '/:id/read',
  route(async (req, res, where, admin, flag) => {
    const updatedAt = new Date(req.body?.updatedAt);
    if (!Number.isFinite(updatedAt.getTime()))
      return res.status(400).json({ message: 'Missing version.' });
    await prisma.supportTicket.updateMany({
      where: { ...where, updatedAt, [flag]: true },
      data: { [flag]: false, updatedAt },
    });
    res.json({ ok: true });
  }),
);

async function change(req, res, where, admin, statusOnly) {
  const body = clean(req.body?.body),
    status = clean(req.body?.status);
  if (statusOnly ? !['OPEN', 'IN_PROGRESS', 'RESOLVED'].includes(status) : !body || body.length > 2000)
    return res.status(400).json({ message: 'Invalid status or message.' });
  const result = await prisma.$transaction(
    async (tx) => {
      const ticket = await tx.supportTicket.findFirst({ where, select: { ...summary, userId: true } });
      if (!ticket) return null;
      if (!statusOnly && ticket.status === 'RESOLVED') return false;
      const next = statusOnly ? status : admin ? 'IN_PROGRESS' : ticket.status;
      if (statusOnly && next === ticket.status) return ticket;
      const changed = await tx.supportTicket.updateMany({
        where: { ...where, status: ticket.status },
        data: { status: next, adminUnread: !admin, userUnread: admin, updatedAt: new Date() },
      });
      if (!changed.count) return false;
      if (!statusOnly)
        await tx.supportMessage.create({
          data: { ticketId: ticket.id, senderId: req.user.id, fromAdmin: admin, body },
        });
      if (admin)
        await tx.notification.create({
          data: {
            recipientId: ticket.userId,
            type: 'SYSTEM',
            referenceType: 'SUPPORT',
            referenceId: ticket.id,
            title: 'UniMart Support',
            content:
              '#' +
              ticket.id +
              ' ' +
              ticket.subject +
              (statusOnly ? ' - ' + next.toLowerCase().replace('_', ' ') : ' - New reply'),
          },
        });
      return ticket;
    },
    { timeout: 15000 },
  );
  if (result === null) return missing(res);
  if (!result)
    return res.status(409).json({ message: 'Request changed or resolved. Refresh before replying.' });
  if (admin)
    req.app
      .get('io')
      ?.to('user:' + result.userId)
      .emit('notifications:changed');
  else await notifyAdmins('ADMIN_SUPPORT', result.id, '#' + result.id + ' ' + result.subject);
  res.json({ ok: true });
}
router.post(
  '/:id/messages',
  route((req, res, where, admin) => change(req, res, where, admin, false)),
);
router.patch(
  '/:id',
  authorize('ADMIN'),
  route((req, res, where) => change(req, res, where, true, true)),
);
export default router;
