import notificationService from '../services/notification.service.js';

function parsePositiveId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

class NotificationController {
  async getNotifications(req, res) {
    try {
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isInteger(requestedLimit)
        ? Math.min(Math.max(requestedLimit, 1), 100)
        : 50;
      const notifications = await notificationService.getForUser(req.user.id, limit);
      return res.status(200).json({ status: 'success', data: notifications });
    } catch (error) {
      console.error('Could not load notifications:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Could not load notifications.',
      });
    }
  }

  async markRead(req, res) {
    const notificationId = parsePositiveId(req.params.id);
    if (!notificationId) {
      return res.status(400).json({
        status: 'error',
        message: 'Notification ID must be a valid positive integer.',
      });
    }

    try {
      const found = await notificationService.markRead(req.user.id, notificationId);
      if (!found) {
        return res.status(404).json({
          status: 'error',
          message: 'Notification not found.',
        });
      }
      return res.status(200).json({ status: 'success', data: { isRead: true } });
    } catch (error) {
      console.error('Could not mark notification as read:', error);
      return res.status(500).json({
        status: 'error',
        message: 'Could not mark notification as read.',
      });
    }
  }
}

export default new NotificationController();
