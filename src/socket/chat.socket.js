import jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import prisma from '../config/prisma.js';

export function attachChatSocket(httpServer) {
  const io = new Server(httpServer, {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  });

  io.use(async (socket, next) => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string' || !token) {
      return next(new Error('Authentication required.'));
    }

    let decoded;
    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET || 'unimart_default_jwt_secret');
    } catch {
      return next(new Error('Invalid authentication token.'));
    }

    const userId = Number(decoded.id);
    if (!Number.isInteger(userId) || userId < 1) {
      return next(new Error('Invalid authentication token.'));
    }

    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, role: true, status: true },
      });

      if (!user || user.status !== 'ACTIVE') {
        return next(new Error('Active account required.'));
      }

      socket.data.userId = user.id;
      socket.data.role = user.role;
      return next();
    } catch (error) {
      console.error('Realtime chat authentication failed:', error);
      return next(new Error('Realtime chat is temporarily unavailable.'));
    }
  });

  io.on('connection', (socket) => {
    socket.join(`user:${socket.data.userId}`);
  });

  return io;
}
