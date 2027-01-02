import { Prisma } from '@prisma/client';
import rentalChatService, { RentalChatError } from '../services/rentalChat.service.js';

// A positive whole-number id from a route parameter or query value, otherwise null
function toId(value) {
  if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return null;
  const id = Number(value);
  return id > 0 && id <= 2147483647 ? id : null;
}

function sendError(res, error, fallbackMessage) {
  if (error instanceof RentalChatError) {
    return res.status(error.statusCode).json({ status: 'error', message: error.message });
  }
  console.error(`${fallbackMessage}:`, error);
  if (
    error instanceof Prisma.PrismaClientInitializationError ||
    (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028')
  ) {
    return res.status(503).json({ status: 'error', message: 'Rental chat is temporarily unavailable. Please try again later.' });
  }
  return res.status(500).json({ status: 'error', message: fallbackMessage });
}

class RentalChatController {
  /**
   * Open the chat about a booking request (renter or provider of that booking)
   * POST /api/rentals/requests/:bookingId/conversation
   */
  async openBookingConversation(req, res) {
    const bookingId = toId(req.params.bookingId);
    if (!bookingId) return res.status(400).json({ status: 'error', message: 'Valid booking ID is required.' });
    try {
      const data = await rentalChatService.openBookingConversation(req.user.id, bookingId);
      return res.status(200).json({ status: 'success', data });
    } catch (error) {
      return sendError(res, error, 'Failed to open the rental conversation');
    }
  }

  /**
   * Messages of a rental conversation, oldest first; ?after=<message id> returns only newer ones
   * GET /api/rentals/conversations/:id/messages
   */
  async getMessages(req, res) {
    const conversationId = toId(req.params.id);
    if (!conversationId) return res.status(400).json({ status: 'error', message: 'Valid conversation ID is required.' });
    let afterId = null;
    if (req.query.after !== undefined) {
      afterId = toId(req.query.after);
      if (!afterId) return res.status(400).json({ status: 'error', message: 'after must be a message ID.' });
    }
    try {
      const messages = await rentalChatService.getMessages(req.user.id, conversationId, { afterId });
      return res.status(200).json({ status: 'success', data: { messages } });
    } catch (error) {
      return sendError(res, error, 'Failed to load rental messages');
    }
  }

  /**
   * Report the other person in a rental conversation
   * POST /api/rentals/conversations/:id/report  { reason, details? }
   */
  async reportParticipant(req, res) {
    const conversationId = toId(req.params.id);
    if (!conversationId) return res.status(400).json({ status: 'error', message: 'Valid conversation ID is required.' });
    try {
      const report = await rentalChatService.reportParticipant(req.user.id, conversationId, {
        reason: req.body?.reason,
        details: req.body?.details,
      });
      return res.status(201).json({ status: 'success', message: 'Report submitted.', data: { report } });
    } catch (error) {
      return sendError(res, error, 'Failed to submit the report');
    }
  }

  /**
   * Send a text message
   * POST /api/rentals/conversations/:id/messages  { text }
   */
  async sendMessage(req, res) {
    const conversationId = toId(req.params.id);
    if (!conversationId) return res.status(400).json({ status: 'error', message: 'Valid conversation ID is required.' });
    try {
      const message = await rentalChatService.sendMessage(req.user.id, conversationId, req.body?.text);
      return res.status(201).json({ status: 'success', data: { message } });
    } catch (error) {
      return sendError(res, error, 'Failed to send the rental message');
    }
  }

  /**
   * Block or unblock the other person
   * PUT /api/rentals/conversations/:id/block  { blocked: true|false }
   */
  async setBlocked(req, res) {
    const conversationId = toId(req.params.id);
    if (!conversationId) return res.status(400).json({ status: 'error', message: 'Valid conversation ID is required.' });
    try {
      const safety = await rentalChatService.setBlocked(req.user.id, conversationId, req.body?.blocked);
      return res.status(200).json({ status: 'success', data: { safety } });
    } catch (error) {
      return sendError(res, error, 'Failed to update the block');
    }
  }

  /**
   * Mute or unmute new-message notifications for this conversation
   * PUT /api/rentals/conversations/:id/mute  { muted: true|false }
   */
  async setMuted(req, res) {
    const conversationId = toId(req.params.id);
    if (!conversationId) return res.status(400).json({ status: 'error', message: 'Valid conversation ID is required.' });
    try {
      const safety = await rentalChatService.setMuted(req.user.id, conversationId, req.body?.muted);
      return res.status(200).json({ status: 'success', data: { safety } });
    } catch (error) {
      return sendError(res, error, 'Failed to update notifications');
    }
  }
}

export default new RentalChatController();
