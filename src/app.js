import supportRoutes from './routes/support.routes.js';
import express from 'express';
import cors from 'cors';
import compression from 'compression';

import rentalRoutes from './routes/rental.routes.js';
import authRoutes from './routes/auth.routes.js';
import marketplaceRoutes from './routes/marketplace.routes.js';
import userRoutes from './routes/user.routes.js';
import providerRoutes from './routes/provider.routes.js';
import adminRoutes from './routes/admin.routes.js';
import categoryRoutes from './routes/category.routes.js';
import homeRoutes from './routes/home.routes.js';
import reviewRoutes from './routes/review.routes.js';
import bookingRoutes from './routes/booking.routes.js';
import chatRoutes from './routes/chat.routes.js';
import notificationRoutes from './routes/notification.routes.js';
import {
  maintenanceMiddleware,
  requestTelemetryMiddleware,
} from './services/systemMonitor.service.js';

const app = express();

// Root route
app.get('/', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Welcome to UniMart Backend API',
    status: 'Server is running',
  });
});

// Gzip responses larger than 1 KB (UNI-307 backend optimization)
app.use(compression());
app.use(cors());
app.use(express.json());
app.use(requestTelemetryMiddleware);
app.use(maintenanceMiddleware);

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/users', userRoutes);
app.use('/api/providers', providerRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/rentals', rentalRoutes);
app.use('/api/marketplace', marketplaceRoutes);
app.use('/api/home', homeRoutes);
app.use('/api/reviews', reviewRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/notifications', notificationRoutes);

// Healthcheck route
app.get('/api/health', (req, res) => {
  res.json({
    status: 'success',
    message: 'UniMart Backend API is running smoothly with ES Modules! 🚀',
    timestamp: new Date(),
  });
});

export default app;
