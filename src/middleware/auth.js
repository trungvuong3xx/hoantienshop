const {
  ensureDbLoaded,
  verifyToken
} = require('../services/dbService');
const { mapUserRow } = require('../services/userMapper');
const { createRateLimiter, getClientIp } = require('../utils/securityMiddleware');

class AppError extends Error {
  constructor(status, publicMessage) {
    super(publicMessage);
    this.name = 'AppError';
    this.status = status;
    this.httpStatus = status;
    this.publicMessage = publicMessage;
  }
}

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

function parseCookieNamed(req, name) {
  const raw = req.headers.cookie || '';
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = raw.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`));
  if (!match) return '';
  try {
    return decodeURIComponent(match[1].trim());
  } catch {
    return '';
  }
}

function parseCookieToken(req) {
  return parseCookieNamed(req, 'hts_auth');
}

function parseRefreshCookieToken(req) {
  return parseCookieNamed(req, 'hts_refresh');
}

function appendSetCookie(res, cookieStr) {
  const prev = res.getHeader('Set-Cookie');
  const next = Array.isArray(prev) ? [...prev, cookieStr] : prev ? [String(prev), cookieStr] : [cookieStr];
  res.setHeader('Set-Cookie', next);
}

function setAuthCookie(res, token, maxAgeSec = 3600) {
  const isProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const securePart = isProd ? '; Secure' : '';
  appendSetCookie(
    res,
    `hts_auth=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${Math.max(1, Math.floor(maxAgeSec))}; SameSite=Lax${securePart}`
  );
}

function setRefreshCookie(res, rawRefreshToken, maxAgeSec = 30 * 24 * 3600) {
  const isProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const securePart = isProd ? '; Secure' : '';
  appendSetCookie(
    res,
    `hts_refresh=${encodeURIComponent(rawRefreshToken)}; HttpOnly; Path=/api/auth; Max-Age=${Math.max(1, Math.floor(maxAgeSec))}; SameSite=Lax${securePart}`
  );
}

function clearAuthCookie(res) {
  const isProd = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');
  const securePart = isProd ? '; Secure' : '';
  appendSetCookie(res, `hts_auth=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${securePart}`);
  appendSetCookie(res, `hts_refresh=; HttpOnly; Path=/api/auth; Max-Age=0; SameSite=Lax${securePart}`);
}

function getAuthUser(req) {
  const cookieToken = parseCookieToken(req);
  const authHeader = req.headers.authorization || '';
  const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const token = cookieToken || headerToken;
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload) return null;
  const db = ensureDbLoaded();
  let user = db.users.find((u) => u.id === payload.id);
  if (req.authoritativeAuth !== undefined) {
    const row = req.authoritativeAuth;
    if (!row || row.account_locked || row.is_deleted || Number(row.token_version || 1) !== Number(payload.ver || 1)) {
      return null;
    }
    if (!user) {
      user = mapUserRow(row);
      db.users.push(user);
    } else {
      Object.assign(user, mapUserRow(row));
    }
  }
  if (!user) return null;
  if (Number(user.tokenVersion || 1) !== Number(payload.ver || 1)) {
    return null; // Token revoked after password change
  }
  if (user.accountLocked || user.isDeleted) {
    return null; // Account temporarily locked
  }
  return user;
}

function getAccessTokenExpiryMs(req) {
  const cookieToken = parseCookieToken(req);
  const authHeader = req.headers.authorization || '';
  const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const token = cookieToken || headerToken;
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload || !Number.isFinite(Number(payload.exp))) return null;
  return Number(payload.exp) * 1000;
}

/**
 * When client indicates an active logged-in UI state (`X-Lila-Session-Expected: 1`)
 * but the 1h `hts_auth` access cookie expired, reject with 401 so `apiFetch` refreshes
 * via `hts_refresh` BEFORE any click_id is recorded as GUEST.
 */
function rejectIfExpectedSessionExpired(req, res, authUser) {
  if (!authUser && req.headers['x-lila-session-expected'] === '1') {
    res.status(401).json({
      ok: false,
      error: 'Phiên đăng nhập đang được làm mới, vui lòng thử lại.',
      code: 'SESSION_REFRESH_REQUIRED'
    });
    return true;
  }
  return false;
}

/**
 * Middleware running BEFORE rate-limiters and body/DB side effects on link-creation endpoints.
 */
function guardExpectedSession(req, res, next) {
  const authUser = getAuthUser(req);
  if (rejectIfExpectedSessionExpired(req, res, authUser)) return;
  next();
}

function requireAdmin(req, res, next) {
  const user = getAuthUser(req);
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Chỉ Quản trị viên mới có quyền truy cập.' });
    return null;
  }
  res.setHeader('Cache-Control', 'no-store');
  req.adminUser = user;
  if (typeof next === 'function') return next();
  return user;
}

/**
 * Unified rate limiter for all /api/admin/* endpoints (keyed per authenticated admin user or IP).
 */
function createAdminApiLimiter() {
  return createRateLimiter({
    windowMs: 60 * 1000,
    max: 180,
    keyPrefix: 'admin-api',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `admin:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
}

/**
 * Dedicated strict rate limiter for secret-reveal actions (MED-14).
 */
function createAdminRevealLimiter() {
  return createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyPrefix: 'admin-reveal-secrets',
    failClosed: true,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `admin:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
}

module.exports = {
  AppError,
  asyncHandler,
  parseCookieNamed,
  parseCookieToken,
  parseRefreshCookieToken,
  appendSetCookie,
  setAuthCookie,
  setRefreshCookie,
  clearAuthCookie,
  getAuthUser,
  getAccessTokenExpiryMs,
  rejectIfExpectedSessionExpired,
  guardExpectedSession,
  requireAdmin,
  createAdminApiLimiter,
  createAdminRevealLimiter
};
