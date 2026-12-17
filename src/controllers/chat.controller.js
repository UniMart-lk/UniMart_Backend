import chatService from '../services/chat.service.js';

function respondWithChatError(res, error, fallbackMessage) {
  const status = error.status || error.statusCode || 500;
  if (status >= 500) {
    console.error(fallbackMessage, error);
  }
  return res.status(status).json({
    status: 'error',
    message: status < 500 ? error.message : fallbackMessage,
  });
}

function parsePositiveId(value) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}

class ChatController {
  async uploadImage(req, res) {
    const conversationId = parsePositiveId(req.params.id);
    if (!conversationId) {
      return res.status(400).json({
        status: 'error',
        message: 'Conversation ID must be a valid positive integer.',
      });
    }
    if (!req.file) {
      return res.status(400).json({
        status: 'error',
        message: 'Select an image to send.',
      });
    }

    try {
      const imageUrl = await chatService.uploadImage(req.user.id, conversationId, req.file);
      return res.status(201).json({ status: 'success', data: { imageUrl } });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not upload chat image.');
    }
  }

  async createMarketplaceConversation(req, res) {
    const productId = parsePositiveId(req.params.productId);
    if (!productId) {
      return res.status(400).json({
        status: 'error',
        message: 'Product ID must be a valid positive integer.',
      });
    }

    try {
      const conversation = await chatService.createMarketplaceConversation(
        req.user.id,
        productId
      );
      return res.status(200).json({ status: 'success', data: conversation });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not start product conversation.');
    }
  }

  async createRentalConversation(req, res) {
    const listingId = parsePositiveId(req.params.listingId);
    if (!listingId || listingId > 2147483647) {
      return res.status(400).json({ status: 'error', message: 'Invalid rental listing ID.' });
    }
    try {
      const data = await chatService.createRentalConversation(req.user.id, listingId);
      return res.status(200).json({ status: 'success', data });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not start rental conversation.');
    }
  }

  async openBookingChat(req, res) {
    const bookingId = parsePositiveId(req.params.bookingId);
    if (!bookingId || bookingId > 2147483647) {
      return res.status(400).json({ status: 'error', message: 'Invalid booking ID.' });
    }
    try {
      const data = await chatService.openBookingChat(req.user.id, bookingId);
      return res.status(200).json({ status: 'success', data });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not open rental conversation.');
    }
  }

  async getConversations(req, res) {
    try {
      const conversations = await chatService.getConversations(req.user.id);
      return res.status(200).json({ status: 'success', data: conversations });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not load conversations.');
    }
  }

  async getConversation(req, res) {
    const conversationId = parsePositiveId(req.params.id);
    if (!conversationId) {
      return res.status(400).json({
        status: 'error',
        message: 'Conversation ID must be a valid positive integer.',
      });
    }

    try {
      const conversation = await chatService.getConversation(req.user.id, conversationId, req.query.history === 'full');
      return res.status(200).json({ status: 'success', data: conversation });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not load conversation.');
    }
  }

  async sendMessage(req, res) {
    const conversationId = parsePositiveId(req.params.id);
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';

    if (!conversationId) {
      return res.status(400).json({
        status: 'error',
        message: 'Conversation ID must be a valid positive integer.',
      });
    }
    if (!text || text.length > 5000) {
      return res.status(400).json({
        status: 'error',
        message: 'Message must contain 1 to 5000 characters.',
      });
    }

    try {
      const { message, notification } = await chatService.sendMessage(
        req.user.id,
        conversationId,
        text
      );
      const io = req.app.get('io');
      if (io) {
        const recipientRoom = io.to(`user:${message.receiverId}`);
        recipientRoom.emit('chat:new-message', message);
        recipientRoom.emit('notification:new', notification);
      }
      return res.status(201).json({ status: 'success', data: message });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not send message.');
    }
  }

  async markConversationRead(req, res) {
    const conversationId = parsePositiveId(req.params.id);
    if (!conversationId) {
      return res.status(400).json({
        status: 'error',
        message: 'Conversation ID must be a valid positive integer.',
      });
    }

    try {
      const result = await chatService.markConversationRead(req.user.id, conversationId);
      return res.status(200).json({
        status: 'success',
        data: { updatedCount: result.count },
      });
    } catch (error) {
      return respondWithChatError(res, error, 'Could not mark messages as read.');
    }
  }
}

export default new ChatController();
