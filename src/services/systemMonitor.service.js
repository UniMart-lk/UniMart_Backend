import fs from 'node:fs';
import os from 'node:os';
import { createClient } from '@supabase/supabase-js';
import prisma from '../config/prisma.js';

const MAX_LATENCY_SAMPLES = 300;
const MAX_SYSTEM_LOGS = 150;
const MAX_ADMIN_LOGS = 100;
const MAX_ACTIVITY_SAMPLES = 30;

const startedAt = new Date();
let lastCpuUsage = process.cpuUsage();
let lastCpuCheckAt = Date.now();
let lastCpuPercent = 0;

const latencySamples = [];
const systemLogs = [];
const adminActivityLogs = [];
const activityTimeline = [];
let logSequence = 1000;

const maintenanceState = {
  enabled: false,
  reason: '',
  scheduledStart: null,
  scheduledEnd: null,
  updatedAt: null,
  updatedBy: null,
};

let alertThresholds = {
  apiLatencyWarningMs: 500,
  apiLatencyCriticalMs: 1500,
  memoryWarningPercent: 80,
  cpuWarningPercent: 85,
};

function inferModuleFromPath(reqPath = '') {
  const path = String(reqPath).toLowerCase();
  if (path.includes('/auth')) return 'Authentication';
  if (path.includes('/admin')) return 'Admin';
  if (path.includes('/marketplace')) return 'Marketplace';
  if (path.includes('/rentals') || path.includes('/bookings')) return 'Rentals';
  if (path.includes('/chat')) return 'Messaging';
  if (path.includes('/notifications')) return 'Notifications';
  if (path.includes('/providers')) return 'Providers';
  if (path.includes('/users')) return 'Users';
  return 'API';
}

export function recordSystemLog({ module = 'API', message, severity = 'Error', details = null }) {
  logSequence += 1;
  systemLogs.unshift({
    id: `LOG-${logSequence}`,
    timestamp: new Date().toISOString(),
    module,
    message: String(message || 'Unexpected error'),
    severity,
    details,
  });
  if (systemLogs.length > MAX_SYSTEM_LOGS) {
    systemLogs.length = MAX_SYSTEM_LOGS;
  }
}

export function recordAdminActivity({ adminEmail, action, target = null, status = 'Success' }) {
  adminActivityLogs.unshift({
    id: `ACT-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    timestamp: new Date().toISOString(),
    adminEmail: adminEmail || 'Admin',
    action,
    target,
    status,
  });
  if (adminActivityLogs.length > MAX_ADMIN_LOGS) {
    adminActivityLogs.length = MAX_ADMIN_LOGS;
  }
}

export function requestTelemetryMiddleware(req, res, next) {
  const startNs = process.hrtime.bigint();
  const reqPath = req.originalUrl || req.url || '/';

  res.on('finish', () => {
    const durationMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - startNs) / 1e6));
    if (!reqPath.startsWith('/api/admin/system-monitor')) {
      latencySamples.push({
        timestamp: Date.now(),
        durationMs,
        statusCode: res.statusCode,
        path: reqPath.split('?')[0],
      });
      if (latencySamples.length > MAX_LATENCY_SAMPLES) {
        latencySamples.shift();
      }
    }

    if (res.statusCode >= 500) {
      recordSystemLog({
        module: inferModuleFromPath(reqPath),
        message: `${req.method} ${reqPath.split('?')[0]} failed with status ${res.statusCode}`,
        severity: res.statusCode >= 503 ? 'Critical' : 'Error',
        details: { method: req.method, path: reqPath, statusCode: res.statusCode, durationMs },
      });
    } else if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429) {
      recordSystemLog({
        module: inferModuleFromPath(reqPath),
        message: `${req.method} ${reqPath.split('?')[0]} returned ${res.statusCode}`,
        severity: 'Warning',
        details: { method: req.method, path: reqPath, statusCode: res.statusCode, durationMs },
      });
    }
  });

  next();
}

export function maintenanceMiddleware(req, res, next) {
  if (!maintenanceState.enabled) return next();
  const path = req.path || req.originalUrl || '';
  if (
    path.startsWith('/api/health') ||
    path.startsWith('/api/auth/admin/login') ||
    path.startsWith('/api/admin')
  ) {
    return next();
  }
  return res.status(503).json({
    status: 'error',
    message:
      maintenanceState.reason ||
      'UniMart is currently undergoing scheduled maintenance. Please try again shortly.',
    maintenance: {
      enabled: true,
      scheduledEnd: maintenanceState.scheduledEnd,
    },
  });
}

function getCpuPercent() {
  const now = Date.now();
  const elapsedMs = Math.max(1, now - lastCpuCheckAt);
  const currentUsage = process.cpuUsage(lastCpuUsage);
  const totalCpuMs = (currentUsage.user + currentUsage.system) / 1000;
  const cores = Math.max(1, os.cpus().length);
  const percent = Math.min(100, Math.max(0, Math.round((totalCpuMs / (elapsedMs * cores)) * 100)));
  lastCpuUsage = process.cpuUsage();
  lastCpuCheckAt = now;
  lastCpuPercent = percent;
  return lastCpuPercent;
}

function getDiskUsage() {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(process.cwd());
      const totalBytes = stats.blocks * stats.bsize;
      const freeBytes = stats.bfree * stats.bsize;
      const usedBytes = Math.max(0, totalBytes - freeBytes);
      const percent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
      return {
        totalBytes,
        usedBytes,
        freeBytes,
        percent,
      };
    }
  } catch {
    // Fallback if statfsSync is unavailable
  }
  return null;
}

function getSocketStats(io) {
  const userIds = new Set();
  const providerIds = new Set();
  const adminIds = new Set();
  let socketConnections = 0;

  if (io?.sockets?.sockets) {
    socketConnections = io.sockets.sockets.size;
    for (const socket of io.sockets.sockets.values()) {
      const uid = socket.data?.userId;
      const role = socket.data?.role;
      if (!uid) continue;
      if (role === 'ADMIN') adminIds.add(uid);
      else if (role === 'PROVIDER') providerIds.add(uid);
      else userIds.add(uid);
    }
  }

  const snapshot = {
    timestamp: Date.now(),
    users: userIds.size,
    providers: providerIds.size,
    admins: adminIds.size,
    connections: socketConnections,
  };

  const last = activityTimeline[activityTimeline.length - 1];
  if (!last || snapshot.timestamp - last.timestamp >= 15000) {
    activityTimeline.push(snapshot);
    if (activityTimeline.length > MAX_ACTIVITY_SAMPLES) {
      activityTimeline.shift();
    }
  }

  return {
    onlineUsers: userIds.size,
    onlineProviders: providerIds.size,
    activeAdmins: adminIds.size,
    socketConnections,
    timeline: activityTimeline.map((pt) => ({
      time: new Date(pt.timestamp).toLocaleTimeString('en-US', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }),
      users: pt.users,
      providers: pt.providers,
      admins: pt.admins,
      connections: pt.connections,
    })),
  };
}

async function checkSupabaseStorage() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const bucketName = process.env.SUPABASE_STORAGE_BUCKET;

  if (!supabaseUrl || !serviceRoleKey || !bucketName) {
    return {
      configured: false,
      status: 'Not Configured',
      bucketName: bucketName || null,
      error: 'Missing SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, or SUPABASE_STORAGE_BUCKET',
    };
  }

  try {
    const client = createClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
    const { data, error } = await client.storage.getBucket(bucketName);
    if (error) {
      return {
        configured: true,
        status: 'Degraded',
        bucketName,
        error: error.message,
      };
    }
    return {
      configured: true,
      status: 'Operational',
      bucketName: data?.name || bucketName,
      isPublic: Boolean(data?.public),
    };
  } catch (err) {
    return {
      configured: true,
      status: 'Degraded',
      bucketName,
      error: err.message,
    };
  }
}

export async function getSystemMonitorSnapshot(io, rangeMinutes = 5) {
  const now = Date.now();

  // 1. Database health + real table stats
  let dbConnected = false;
  let dbLatencyMs = null;
  let dbTableCount = 0;
  let dbError = null;
  let tableStats = [];

  const dbStart = process.hrtime.bigint();
  try {
    await prisma.$queryRaw`SELECT 1`;
    dbLatencyMs = Math.max(1, Math.round(Number(process.hrtime.bigint() - dbStart) / 1e6));
    dbConnected = true;

    const tablesRaw = await prisma.$queryRawUnsafe('SHOW TABLES');
    dbTableCount = Array.isArray(tablesRaw) ? tablesRaw.length : 0;

    const [
      usersCount,
      userProfilesCount,
      providerProfilesCount,
      productsCount,
      productImagesCount,
      rentalsCount,
      rentalImagesCount,
      bookingsCount,
      reviewsCount,
      reportsCount,
      categoriesCount,
      notificationsCount,
      messagesCount,
      profilePicturesCount,
      verificationDocsCount,
      bookingDocsCount,
      latestNotification,
    ] = await Promise.all([
      prisma.user.count(),
      prisma.userProfile.count(),
      prisma.providerProfile.count(),
      prisma.marketplaceProduct.count(),
      prisma.productImage.count(),
      prisma.rentalListing.count(),
      prisma.rentalListingImage.count(),
      prisma.rentalBooking.count(),
      prisma.review.count(),
      prisma.report.count(),
      prisma.category.count(),
      prisma.notification.count(),
      prisma.message.count(),
      prisma.userProfile.count({ where: { profilePictureUrl: { not: null } } }),
      prisma.providerProfile.count({ where: { verificationDocUrl: { not: null } } }),
      prisma.rentalBooking.count({ where: { userDetailsPdfUrl: { not: null } } }),
      prisma.notification.findFirst({ orderBy: { createdAt: 'desc' }, select: { createdAt: true } }),
    ]);

    tableStats = [
      { table: 'users', rows: usersCount },
      { table: 'user_profiles', rows: userProfilesCount },
      { table: 'provider_profiles', rows: providerProfilesCount },
      { table: 'marketplace_products', rows: productsCount },
      { table: 'product_images', rows: productImagesCount },
      { table: 'rental_listings', rows: rentalsCount },
      { table: 'rental_listing_images', rows: rentalImagesCount },
      { table: 'rental_bookings', rows: bookingsCount },
      { table: 'reviews', rows: reviewsCount },
      { table: 'reports', rows: reportsCount },
      { table: 'categories', rows: categoriesCount },
      { table: 'notifications', rows: notificationsCount },
      { table: 'messages', rows: messagesCount },
    ];

    // Storage asset counts from real DB records
    var storageAssetBreakdown = [
      { label: 'Marketplace Images', count: productImagesCount, color: '#2563EB' },
      { label: 'Rental Images', count: rentalImagesCount, color: '#10B981' },
      { label: 'Profile Pictures', count: profilePicturesCount, color: '#F59E0B' },
      { label: 'Verification Documents', count: verificationDocsCount, color: '#8B5CF6' },
      { label: 'Booking Documents', count: bookingDocsCount, color: '#94A3B8' },
    ];
    var latestNotificationAt = latestNotification?.createdAt || null;
  } catch (err) {
    dbError = err.message;
    var storageAssetBreakdown = [];
    var latestNotificationAt = null;
  }

  // 2. Supabase Storage check
  const storageHealth = await checkSupabaseStorage();

  // 3. Socket.IO real-time activity
  const socketStats = getSocketStats(io);

  // 4. Server resources
  const memUsage = process.memoryUsage();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = Math.max(0, totalMem - freeMem);
  const disk = getDiskUsage();
  const cpuPercent = getCpuPercent();

  // 5. API Latency samples filtered by requested window
  const cutoff = now - rangeMinutes * 60 * 1000;
  const windowedSamples = latencySamples.filter((s) => s.timestamp >= cutoff);
  const durations = windowedSamples.map((s) => s.durationMs);
  const avgLatency = durations.length
    ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
    : dbLatencyMs || 0;
  const peakLatency = durations.length ? Math.max(...durations) : avgLatency;
  const minLatency = durations.length ? Math.min(...durations) : avgLatency;

  // Bucket latency samples into up to 12 points for chart readability
  const latencySeries = [];
  if (windowedSamples.length > 0) {
    const step = Math.max(1, Math.floor(windowedSamples.length / 12));
    for (let i = 0; i < windowedSamples.length; i += step) {
      const sample = windowedSamples[i];
      latencySeries.push({
        time: new Date(sample.timestamp).toLocaleTimeString('en-US', {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true,
        }),
        value: sample.durationMs,
      });
    }
  }

  // 6. Communication services health
  const emailConfigured = Boolean(process.env.EMAIL_USER?.trim() && process.env.EMAIL_PASS?.trim());
  const emailDisabled = process.env.DISABLE_EMAIL_SENDING === 'true';

  const communicationServices = [
    {
      id: 'realtime-messaging',
      name: 'Real-Time Messaging',
      status: io ? 'Operational' : 'Offline',
      detail: `${socketStats.socketConnections} active Socket.IO connection(s)`,
    },
    {
      id: 'email-delivery',
      name: 'Email Delivery Service',
      status: emailDisabled ? 'Paused' : emailConfigured ? 'Operational' : 'Not Configured',
      detail: emailDisabled
        ? 'DISABLE_EMAIL_SENDING=true'
        : emailConfigured
          ? `SMTP (${process.env.EMAIL_HOST || 'smtp.gmail.com'})`
          : 'Missing EMAIL_USER / EMAIL_PASS',
    },
    {
      id: 'otp-verification',
      name: 'OTP Verification Service',
      status: emailConfigured && !emailDisabled ? 'Operational' : 'Degraded',
      detail: 'Email OTP registration & password reset',
    },
    {
      id: 'in-app-notifications',
      name: 'In-App Notifications',
      status: dbConnected ? 'Operational' : 'Degraded',
      detail: latestNotificationAt
        ? `Last notification: ${new Date(latestNotificationAt).toLocaleString()}`
        : 'Ready (no notifications yet)',
    },
    {
      id: 'image-upload',
      name: 'Image Upload Service',
      status: storageHealth.status,
      detail: storageHealth.bucketName
        ? `Bucket: ${storageHealth.bucketName}`
        : 'Supabase Storage not configured',
    },
  ];

  // 7. Active system alerts computed from live metrics
  const alerts = [];
  if (!dbConnected) {
    alerts.push({
      severity: 'Critical',
      message: `Database connection failed: ${dbError || 'Unable to reach TiDB Cloud'}`,
    });
  }
  if (storageHealth.status !== 'Operational') {
    alerts.push({
      severity: 'Warning',
      message: `File storage (${storageHealth.status}): ${storageHealth.error || 'Check Supabase configuration'}`,
    });
  }
  if (avgLatency > alertThresholds.apiLatencyCriticalMs) {
    alerts.push({
      severity: 'Critical',
      message: `Average API response time (${avgLatency} ms) exceeds ${alertThresholds.apiLatencyCriticalMs} ms threshold.`,
    });
  } else if (avgLatency > alertThresholds.apiLatencyWarningMs) {
    alerts.push({
      severity: 'Warning',
      message: `Average API response time (${avgLatency} ms) exceeds ${alertThresholds.apiLatencyWarningMs} ms threshold.`,
    });
  }
  const sysMemPercent = totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0;
  if (sysMemPercent >= alertThresholds.memoryWarningPercent) {
    alerts.push({
      severity: 'Warning',
      message: `Host memory usage is high (${sysMemPercent}%).`,
    });
  }
  if (maintenanceState.enabled) {
    alerts.push({
      severity: 'Warning',
      message: `Maintenance Mode is currently ON.${maintenanceState.reason ? ` Reason: ${maintenanceState.reason}` : ''}`,
    });
  }

  const overallStatus = alerts.some((a) => a.severity === 'Critical')
    ? 'Critical Issues'
    : alerts.length > 0
      ? 'Degraded'
      : 'All operational';

  return {
    generatedAt: new Date().toISOString(),
    overallStatus,
    services: {
      backend: {
        status: 'Online',
        uptimeSeconds: Math.floor(process.uptime()),
        startedAt: startedAt.toISOString(),
        nodeVersion: process.version,
        environment: process.env.NODE_ENV || 'development',
        framework: 'Node.js / Express.js',
      },
      database: {
        status: dbConnected ? 'Connected' : 'Disconnected',
        engine: 'TiDB Cloud',
        databaseName: 'unimart_db',
        responseTimeMs: dbLatencyMs,
        totalTables: dbTableCount,
        lastCheckedAt: new Date().toISOString(),
        tableStats,
        error: dbError,
      },
      storage: {
        ...storageHealth,
        provider: 'Supabase Storage',
        totalAssets: storageAssetBreakdown.reduce((sum, item) => sum + item.count, 0),
        breakdown: storageAssetBreakdown,
      },
      realtime: {
        status: io ? 'Connected' : 'Disconnected',
        engine: 'Socket.IO',
        ...socketStats,
      },
    },
    resources: {
      cpuPercent,
      processMemoryBytes: memUsage.rss,
      heapUsedBytes: memUsage.heapUsed,
      systemMemoryUsedBytes: usedMem,
      systemMemoryTotalBytes: totalMem,
      systemMemoryPercent: sysMemPercent,
      disk,
    },
    apiLatency: {
      averageMs: avgLatency,
      peakMs: peakLatency,
      minMs: minLatency,
      sampleCount: windowedSamples.length,
      series: latencySeries,
    },
    alerts,
    alertThresholds,
    communicationServices,
    systemLogs: systemLogs.slice(0, 50),
    adminActivity: adminActivityLogs.slice(0, 50),
    maintenance: { ...maintenanceState },
  };
}

export function updateMaintenanceState({ enabled, reason, scheduledStart, scheduledEnd, adminEmail }) {
  if (typeof enabled === 'boolean') maintenanceState.enabled = enabled;
  if (reason !== undefined) maintenanceState.reason = String(reason || '').trim();
  if (scheduledStart !== undefined) maintenanceState.scheduledStart = scheduledStart || null;
  if (scheduledEnd !== undefined) maintenanceState.scheduledEnd = scheduledEnd || null;
  maintenanceState.updatedAt = new Date().toISOString();
  maintenanceState.updatedBy = adminEmail || 'Admin';

  recordAdminActivity({
    adminEmail,
    action: maintenanceState.enabled ? 'Enabled Maintenance Mode' : 'Disabled Maintenance Mode',
    target: maintenanceState.reason || null,
    status: 'Success',
  });

  return { ...maintenanceState };
}

export function updateAlertThresholds(nextThresholds = {}, adminEmail) {
  alertThresholds = {
    ...alertThresholds,
    ...(Number(nextThresholds.apiLatencyWarningMs) > 0
      ? { apiLatencyWarningMs: Number(nextThresholds.apiLatencyWarningMs) }
      : {}),
    ...(Number(nextThresholds.apiLatencyCriticalMs) > 0
      ? { apiLatencyCriticalMs: Number(nextThresholds.apiLatencyCriticalMs) }
      : {}),
    ...(Number(nextThresholds.memoryWarningPercent) > 0
      ? { memoryWarningPercent: Number(nextThresholds.memoryWarningPercent) }
      : {}),
    ...(Number(nextThresholds.cpuWarningPercent) > 0
      ? { cpuWarningPercent: Number(nextThresholds.cpuWarningPercent) }
      : {}),
  };

  recordAdminActivity({
    adminEmail,
    action: 'Updated alert thresholds',
    status: 'Success',
  });

  return { ...alertThresholds };
}
