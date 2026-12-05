const path = require('path');
const { loadEnvConfig } = require('./src/utils/loadEnv');

// ================= ENVIRONMENT LOADER (shared src/utils/loadEnv.js) =================
loadEnvConfig({ envPath: path.join(__dirname, '.env') });

const express = require('express');
const crypto = require('crypto');
const helmet = require('helmet');
const cors = require('cors');
const logger = require('./src/utils/logger');
const { createCsrfGuard } = require('./src/utils/securityMiddleware');
const { registerCashbackRoutes } = require('./src/services/cashbackController');
const { ensureDbLoaded, getDatabaseStatus, initPostgresIfConfigured } = require('./src/services/dbService');

const app = express();
const PORT = process.env.PORT || 3456;

// Distributed request tracing middleware attaching validated requestId to response and AsyncLocalStorage
app.use((req, res, next) => {
  const rawReqId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const requestId = /^[A-Za-z0-9._-]{1,64}$/.test(rawReqId) ? rawReqId : crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  logger.runWithRequestContext({ requestId }, () => next());
});

// Configurable trust proxy based on deployment environment (1 on Vercel, loopback/false locally)
function parseTrustProxyConfig(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return process.env.VERCEL ? 1 : false;
  }
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'false' || normalized === '0') return false;
  if (normalized === 'true') return true;
  if (/^\d+$/.test(normalized)) return parseInt(normalized, 10);
  return String(raw).trim();
}
app.set('trust proxy', parseTrustProxyConfig(process.env.TRUST_PROXY));

// Security headers via Helmet + strict no-referrer to hide cashback site origin from Shopee/TikTok
app.use(
  helmet({
    frameguard: { action: 'deny' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://challenges.cloudflare.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: [
          "'self'",
          'data:',
          'blob:',
          'https://*.public.blob.vercel-storage.com',
          'https://*.supabase.co',
          'https://api.qrserver.com',
          'https://img.vietqr.io',
          'https://*.shopee.vn',
          'https://*.susercontent.com',
          'https://*.tiktokcdn.com',
          'https://*.tiktokcdn-us.com',
          'https://*.ibyteimg.com',
          'https://*.ibytedtos.com',
          'https://*.byteoversea.com'
        ],
        connectSrc: ["'self'", 'https://challenges.cloudflare.com'],
        frameSrc: ["'self'", 'https://challenges.cloudflare.com'],
        frameAncestors: ["'none'"]
      }
    }
  })
);

// CORS origin whitelist: restrict strictly to authorized origins (no prod wildcard or localhost)
const IS_PROD_SERVER = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
const defaultOrigins = IS_PROD_SERVER
  ? [
      'https://hoantiensan.online',
      'https://www.hoantiensan.online',
      'https://hoantienshop.vercel.app'
    ]
  : [
      'https://hoantiensan.online',
      'https://www.hoantiensan.online',
      'https://hoantienshop.vercel.app',
      'http://localhost:3456',
      'http://127.0.0.1:3456'
    ];
const allowedOrigins = (process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',') : defaultOrigins)
  .map((o) => o.trim())
  .filter(Boolean);
const activePreviewOrigin =
  process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_URL
    ? `https://${String(process.env.VERCEL_URL).trim().replace(/^https?:\/\//i, '')}`
    : '';

app.use((req, res, next) => {
  const fullPathLower = String(req.originalUrl || req.path || '').toLowerCase();
  if (fullPathLower.startsWith('/api/webhooks/')) {
    return next();
  }
  return cors({
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Requested-With',
      'X-Lila-Session-Expected',
      'X-Analytics-Session',
      'X-Analytics-Visitor',
      'X-Reveal-Secrets',
      'Idempotency-Key'
    ],
    origin(origin, callback) {
      if (!origin) {
        return callback(null, true);
      }
      if (allowedOrigins.includes(origin) || (activePreviewOrigin && origin === activePreviewOrigin)) {
        return callback(null, true);
      }
      try {
        const parsedOrigin = new URL(origin);
        const reqHost = String(typeof req.get === 'function' ? req.get('host') : req.headers?.host || '')
          .split(',')[0]
          .trim();
        const expectedProtocol = `${req.protocol || (req.secure ? 'https' : 'http')}:`;
        if (reqHost && parsedOrigin.host === reqHost && parsedOrigin.protocol === expectedProtocol) {
          return callback(null, true);
        }
      } catch {
        // Ignore malformed Origin header
      }
      const corsErr = new Error('Origin not allowed by CORS');
      corsErr.status = 403;
      return callback(corsErr);
    }
  })(req, res, next);
});

// Preserve rawBody Buffer for webhook HMAC verification and parse JSON up to 2mb
app.use(
  express.json({
    limit: '2mb',
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  })
);

// CSRF protection middleware for cookie-authenticated API mutations (mounted once per app)
app.locals._csrfGuardMounted = true;
app.use(createCsrfGuard({ allowedOrigins }));

// Serve frontend static assets with strict revalidation for mutable shell files
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    const base = path.basename(filePath);
    if (
      base.endsWith('.html') ||
      base.endsWith('.js') ||
      base.endsWith('.css') ||
      base === 'manifest.webmanifest'
    ) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  }
}));

// Ensure Postgres is ready before serving API or health checks (case-insensitive path check)
app.use(async (req, res, next) => {
  const lowerPath = String(req.path || '').toLowerCase();
  if (lowerPath.startsWith('/api') || lowerPath.startsWith('/go')) {
    try {
      await initPostgresIfConfigured();
      req._pgInitChecked = true;
    } catch (err) {
      logger.error('server', 'Postgres startup error', { error: err.message });
      if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
        return res.status(503).json({
          error: 'Cơ sở dữ liệu đang đồng bộ hoặc khởi động. Vui lòng tải lại trang sau vài giây.'
        });
      }
    }
  }
  next();
});

// Readiness and liveness health check (MED-02: never run O(U*L) ledger audit or leak PII on public health)
app.get('/api/health', (req, res) => {
  logger.logEnter('GET /api/health');
  try {
    ensureDbLoaded();
    const dbStatus = typeof getDatabaseStatus === 'function' ? getDatabaseStatus({ includeAudit: false }) : { mode: 'ok', isPersistentOnCloud: false };
    const expectsPostgres = Boolean(process.env.DATABASE_URL || process.env.POSTGRES_URL);

    // If DATABASE_URL/POSTGRES_URL is configured, ensure Postgres is active and initialized
    if (expectsPostgres && !dbStatus.isPersistentOnCloud) {
      logger.warning('GET /api/health', 'Database Postgres chưa sẵn sàng', { mode: dbStatus.mode });
      return res.status(503).json({
        status: 'degraded',
        message: 'Cơ sở dữ liệu đang khởi tạo hoặc chưa sẵn sàng',
        database: {
          mode: dbStatus.mode,
          isPersistent: false
        },
        time: new Date().toISOString()
      });
    }

    const payload = {
      status: 'ok',
      uptime: Math.round(process.uptime()),
      database: {
        mode: dbStatus.mode,
        isPersistent: dbStatus.isPersistentOnCloud
      },
      time: new Date().toISOString()
    };

    logger.logLeave('GET /api/health', { status: 'ok' });
    return res.json(payload);
  } catch (err) {
    logger.error('GET /api/health', 'Lỗi kiểm tra trạng thái máy chủ', { error: err.message });
    return res.status(503).json({
      status: 'unhealthy',
      error: 'Không thể truy cập cơ sở dữ liệu',
      time: new Date().toISOString()
    });
  }
});

// Register all API routes
registerCashbackRoutes(app);

// Strict 404 JSON response for unhandled API endpoints
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: 'API endpoint không tồn tại.' });
});

// SPA fallback for frontend client-side routing
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Global error handling middleware (differentiate status codes and avoid leaking internals)
app.use((err, req, res, _next) => {
  logger.error('server', 'Unhandled error', {
    name: err.name,
    message: err.message,
    status: err.status || err.statusCode,
    path: req.path
  });

  if (err.message && err.message.includes('CORS')) {
    return res.status(403).json({ error: 'Origin not allowed by CORS' });
  }

  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ error: 'Dữ liệu gửi lên vượt quá giới hạn cho phép (tối đa 2MB).' });
  }

  if (err instanceof SyntaxError && (err.status === 400 || 'body' in err)) {
    return res.status(400).json({ error: 'Định dạng dữ liệu JSON không hợp lệ.' });
  }

  const statusCode = Number.isInteger(err.status) && err.status >= 400 && err.status < 600
    ? err.status
    : 500;

  const clientMessage = statusCode >= 500
    ? 'Đã xảy ra lỗi máy chủ nội bộ. Vui lòng thử lại sau.'
    : (err.message || 'Yêu cầu không hợp lệ.');

  return res.status(statusCode).json({ error: clientMessage });
});

if (require.main === module) {
  process.on('unhandledRejection', (reason) => {
    logger.error('process', 'Unhandled Rejection tại promise', {
      reason: reason instanceof Error ? reason.stack : String(reason)
    });
  });

  process.on('uncaughtException', (err) => {
    logger.error('process', 'Uncaught Exception — shutting down server cleanly', {
      error: err ? err.stack || err.message : 'Unknown error'
    });
    if (!process.env.VERCEL && process.env.NODE_ENV !== 'test') {
      const forceTimer = setTimeout(() => process.exit(1), 3000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
      try {
        server.close(() => process.exit(1));
      } catch {
        process.exit(1);
      }
    }
  });

  initPostgresIfConfigured().catch((err) => {
    logger.error('server', 'Khởi tạo kết nối Postgres nền thất bại', { error: err.message });
  });

  const server = app.listen(PORT, () => {
    logger.log('server', `HoanTienShop Web App running at http://localhost:${PORT}`, {
      port: PORT
    });
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      logger.error('server', `Cổng ${PORT} đã bị chiếm dụng bởi tiến trình khác (EADDRINUSE). Hãy tắt tiến trình cũ hoặc đổi PORT trong .env`, { port: PORT, code: err.code });
    } else {
      logger.error('server', `Lỗi khởi động máy chủ: ${err.message}`, { error: err.stack, code: err.code });
    }
    process.exit(1);
  });
}

module.exports = app;
