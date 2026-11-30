const { acceptWebhookReceipt } = require('./webhookReceiptService');
const { getHomeDeals } = require('./deals/dealDiscoveryService');
const {
  ingestAnalyticsBatch,
  recordServerAffiliateClick,
  getAnalyticsOverview,
  getAnalyticsMembers,
  getMemberActivityTimeline,
  getAnalyticsTopProducts,
  getAnalyticsRealtime,
  getAnalyticsFunnel,
  getAnalyticsDailyTrend,
  rollupDailyAnalytics,
  buildAnalyticsCsv,
  pruneOldAnalyticsRecords
} = require('./analytics/analyticsService');
const { mapUserRow } = require('./userMapper');
const { sameOrder, orderId, migrateLegacyOrderIdentity } = require('./orderIdentity');
const crypto = require('crypto');
const express = require('express');
const logger = require('../utils/logger');
const { SENSITIVE_SETTING_KEYS } = require('../utils/secretCrypto');
const { resolveMailConfig, sendPasswordResetOtpEmail } = require('./mailService');
const {
  validateAvatarBuffer,
  saveAvatar,
  getAvatar,
  deleteAvatar,
  cleanupOrphanAvatars
} = require('./avatarStorageService');
const {
  ensureDbLoaded,
  runWithStateContext,
  revokeUserSessions,
  saveDb,
  initPostgresIfConfigured,
  hashPassword,
  verifyPassword,
  hashPasswordAsync,
  verifyPasswordAsync,
  calculateCommissionSplit,
  recalculateUserWallet,
  recalculateAllWallets,
  recalculateAffectedWallets,
  executeAtomicWithdrawal,
  archiveWithdrawal,
  refundWithdrawal,
  settleWithdrawal,
  appendLedgerEntry,
  auditLedgerIntegrity,
  createToken,
  verifyToken,
  getSessionPolicy,
  createRefreshSession,
  rotateRefreshSession,
  revokeSessionByRefreshToken,
  createPasswordResetOtp,
  verifyAndConsumePasswordResetOtp,
  pruneExpiredAuthRecords,
  sanitizeUser,
  getDatabaseStatus,
  getCurrentDbVersion,
  getPgPool,
  appendClickRecords,
  findClickById,
  reloadStateFromPostgres,
  withUserLock,
  inspectTestArtifacts,
  recordAuditLog,
  normalizePhoneNumber,
  isValidVnPhone,
  resolveUserCashbackRate,
  getNormalizedVipTiers,
  resolveVipTier,
  setTierUpgradeListener,
  VALID_LEADERBOARD_SEASON_MODES,
  getNormalizedLeaderboardSeason,
  getNormalizedLeaderboardRewards
} = require('./dbService');
const {
  createNotification,
  getUnreadNotificationCount,
  getUserNotifications,
  markNotificationsRead
} = require('./notificationService');
const {
  REWARD_PRESETS,
  getNormalizedLeaderboardConfigV2,
  estimateBoardBudget,
  getActiveUserCosmetics,
  previewSeasonSettlement,
  settleSeasonRewards,
  revokeLeaderboardReward,
  applyActiveBoostForUserOrder,
  listSeasonHistory,
  autoSnapshotEndedSeasons,
  getPublicSeasonHallOfFame,
  getUserSeasonHistory,
  getSeasonRoiReport
} = require('./loyalty/rewardEngine');
const { convertTextLinks } = require('./converterService');
const {
  convertShopeeLink,
  fetchShopeeConversionReport,
  fetchShopeeProductOffer,
  fetchAddlivetagProductData,
  DEFAULT_ADDLIVETAG_API_KEY
} = require('./shopeeService');
const {
  TIKTOK_VIDEO_LINK_ERROR,
  generateTikTokAccessTradeLink,
  fetchTikTokAccessTradePreview,
  mapAccessTradeTikTokError,
  fetchAccessTradeOrders,
  fetchAccessTradeOrderProducts
} = require('./tiktokService');
const {
  searchComparableTikTokProducts,
  getVerifiedTikTokProduct,
  searchComparableShopeeProducts,
  getVerifiedShopeeProduct
} = require('./tiktokCompareService');
const {
  isAllowedHost,
  isAllowedAffiliateRedirectUrl,
  safeResolve,
  detectPlatform,
  cleanShopeeUrl,
  cleanTikTokUrl,
  extractUrlsFromText
} = require('../utils/urlResolver');
const {
  getClientIp,
  createRateLimiter,
  verifyTurnstileIfEnabled,
  buildVietQrImageUrl,
  createCsrfGuard,
  checkLoginAccountLock,
  recordFailedLoginAttempt,
  clearFailedLoginAttempts,
  MAX_LOGIN_FAILURES
} = require('../utils/securityMiddleware');
const {
  DEFAULT_ZALO_GROUP_URL,
  isValidZaloGroupUrl,
  normalizeZaloTarget,
  migrateZaloSettings
} = require('../utils/zalo');
const {
  ALLOWED_ORDER_TRANSITIONS,
  parseTimestamp,
  canTransitionOrderStatus,
  sanitizeOrderForUser,
  normalizeNetworkStatus,
  sanitizeFiniteNumber,
  parseShopeeReportNodes
} = require('./orderReconciliationService');
const {
  getConfiguredPostbackToken,
  verifyWebhookRequest
} = require('./webhookSecurityService');
const {
  queryOrdersPaginated,
  computeOrderStatusCounts,
  countUserOrderStatuses,
  queryUsersPaginated,
  queryWithdrawalsPaginated
} = require('../repositories/postgresRepository');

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

let activeResolves = 0;
const MAX_CONCURRENT_RESOLVES = 5;
const resolveWaitQueue = [];

async function acquireResolveSlot() {
  if (activeResolves < MAX_CONCURRENT_RESOLVES) {
    activeResolves++;
    return () => {
      activeResolves--;
      if (resolveWaitQueue.length > 0) {
        const next = resolveWaitQueue.shift();
        next();
      }
    };
  }
  return new Promise((resolve) => {
    resolveWaitQueue.push(() => {
      activeResolves++;
      resolve(() => {
        activeResolves--;
        if (resolveWaitQueue.length > 0) {
          const next = resolveWaitQueue.shift();
          next();
        }
      });
    });
  });
}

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
    if (!row || row.account_locked || row.is_deleted || Number(row.token_version || 1) !== Number(payload.ver || 1)) return null;
    if (!user) { user = mapUserRow(row); db.users.push(user); }
    else Object.assign(user, mapUserRow(row));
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

/**
 * Acquires per-user locks in deterministic sorted order to prevent deadlocks
 * when reassigning an order from one user wallet to another.
 */
async function withOrderedUserLocks(userIds, fn) {
  const keys = Array.from(
    new Set((Array.isArray(userIds) ? userIds : []).map((x) => String(x || '').trim()).filter(Boolean))
  ).sort();
  if (keys.length === 0) {
    return withUserLock('global', fn);
  }
  const runAt = (idx) => {
    if (idx >= keys.length) return fn();
    return withUserLock(keys[idx], () => runAt(idx + 1));
  };
  return runAt(0);
}

/**
 * Strictly resolves a single active member by clickId, exact member code, or valid VN phone number.
 * Uses `.filter()` so duplicate phone numbers fail closed (409 AMBIGUOUS_MEMBER) instead of silently picking the first user.
 */
function resolveUniqueMemberByQuery(db, rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_MEMBER_QUERY',
      error: 'Vui lòng nhập mã khách hàng (REF-...) hoặc số điện thoại thành viên.'
    };
  }

  const allUsers = Array.isArray(db?.users) ? db.users : [];
  const activeUsers = allUsers.filter((u) => !u.isDeleted);

  const matchedClick = (Array.isArray(db?.clicks) ? db.clicks : []).find((c) => c.clickId === raw) || null;
  if (matchedClick?.userId) {
    const clickUser = allUsers.find((u) => u.id === matchedClick.userId);
    if (!clickUser || clickUser.isDeleted) {
      return {
        ok: false,
        status: 404,
        code: 'MEMBER_NOT_FOUND',
        error: 'Click ID này thuộc về tài khoản không còn hoạt động.'
      };
    }
    if (clickUser.accountLocked) {
      return {
        ok: false,
        status: 400,
        code: 'MEMBER_LOCKED',
        error: 'Tài khoản thành viên này đang bị khóa, không thể gắn đơn.'
      };
    }
    return { ok: true, user: clickUser, matchedClick };
  }

  const codeUpper = raw.toUpperCase();
  const codeMatches = activeUsers.filter((u) => u.code && String(u.code).toUpperCase() === codeUpper);
  if (codeMatches.length > 1) {
    return {
      ok: false,
      status: 409,
      code: 'AMBIGUOUS_MEMBER',
      error: `Có ${codeMatches.length} tài khoản trùng mã ${codeUpper}. Vui lòng kiểm tra lại dữ liệu thành viên.`
    };
  }
  if (codeMatches.length === 1) {
    const u = codeMatches[0];
    if (u.accountLocked) {
      return {
        ok: false,
        status: 400,
        code: 'MEMBER_LOCKED',
        error: 'Tài khoản thành viên này đang bị khóa, không thể gắn đơn.'
      };
    }
    return { ok: true, user: u, matchedClick: null };
  }

  const looksLikePhone = /^[+\d\s\-().]+$/.test(raw);
  if (looksLikePhone) {
    const normPhone = normalizePhoneNumber(raw);
    if (!normPhone || !isValidVnPhone(normPhone)) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_PHONE',
        error: 'Số điện thoại không hợp lệ (cần đúng 10 số bắt đầu bằng 0, ví dụ 0912345678).'
      };
    }
    const phoneMatches = activeUsers.filter(
      (u) => normalizePhoneNumber(u.phone) === normPhone || String(u.phone || '').trim() === raw
    );
    if (phoneMatches.length > 1) {
      return {
        ok: false,
        status: 409,
        code: 'AMBIGUOUS_MEMBER',
        error: `Có ${phoneMatches.length} tài khoản dùng số ${normPhone}. Vui lòng nhập mã khách hàng (REF-...) để tránh gắn nhầm người.`
      };
    }
    if (phoneMatches.length === 0) {
      return {
        ok: false,
        status: 404,
        code: 'MEMBER_NOT_FOUND',
        error: 'Không tìm thấy thành viên nào khớp với số điện thoại này.'
      };
    }
    if (phoneMatches[0].accountLocked) {
      return {
        ok: false,
        status: 400,
        code: 'MEMBER_LOCKED',
        error: 'Tài khoản thành viên này đang bị khóa, không thể gắn đơn.'
      };
    }
    return { ok: true, user: phoneMatches[0], matchedClick: null };
  }

  return {
    ok: false,
    status: 404,
    code: 'MEMBER_NOT_FOUND',
    error: 'Không tìm thấy thành viên khớp với mã khách hàng hoặc số điện thoại này.'
  };
}

function requireAdmin(req, res, next) {
  const user = getAuthUser(req);
  if (!user || user.role !== 'admin') {
    res.status(403).json({ error: 'Chỉ Quản trị viên mới có quyền truy cập.' });
    return null;
  }
  req.adminUser = user;
  if (typeof next === 'function') return next();
  return user;
}

function generateUserCode(phone, existingUsers) {
  const digits = String(phone || '').replace(/\D/g, '').slice(-4) || '9999';
  for (let i = 0; i < 20; i++) {
    const rand = Math.floor(10 + Math.random() * 90);
    const candidate = `U${digits}${rand}`;
    if (!existingUsers.some((u) => u.code === candidate)) {
      return candidate;
    }
  }
  return `U${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

function maskSecret(val) {
  if (!val || typeof val !== 'string' || !val.trim()) return '';
  return '***';
}

/**
 * Shared order upsert that automatically maps clickId (sub_id / sub1) -> userId,
 * preserves user-claimed orders, guards against out-of-order events, blocks invalid downgrades,
 * applies clawback on cancelled approved orders, and calculates post-tax 70/30 cashback split.
 */
function upsertNetworkOrder(db, {
  orderSn,
  rawSubId,
  grossCommission,
  orderAmount,
  status,
  platform,
  productName,
  eventTime,
  purchaseTime,
  commissionEstimated,
  merchant,
  rejectReason
}) {
  migrateLegacyOrderIdentity(db);
  const cleanSn = String(orderSn || '').trim().toUpperCase();
  if (!cleanSn) return null;

  logger.logEnter('upsertNetworkOrder', { orderSn: cleanSn, status, eventTime });

  const cleanSub = String(rawSubId || '').split('-')[0].trim();
  const clickRecord = cleanSub
    ? db.clicks.find((c) => c.clickId === cleanSub)
    : null;

  const matchedUser = clickRecord?.userId
    ? db.users.find((u) => u.id === clickRecord.userId)
    : cleanSub
    ? db.users.find(
        (u) =>
          (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) ||
          String(u.phone || '').trim() === cleanSub ||
          (normalizePhoneNumber(u.phone) && normalizePhoneNumber(u.phone) === normalizePhoneNumber(cleanSub))
      )
    : null;

  const validGross = Number.isFinite(Number(grossCommission)) && Number(grossCommission) >= 0
    ? Math.round(Number(grossCommission))
    : 0;

  const normalizedPlatform =
    String(platform || clickRecord?.platform || '').toLowerCase() === 'tiktok'
      ? 'tiktok'
      : 'shopee';

  const existing = db.orders.find((o) => sameOrder(o, cleanSn, normalizedPlatform));

  const cbRateToUse = existing?.lockedCashbackRate !== undefined && existing?.lockedCashbackRate !== null
    ? existing.lockedCashbackRate
    : resolveUserCashbackRate(matchedUser, db.settings);
  const taxRateToUse = existing?.lockedTaxRate !== undefined && existing?.lockedTaxRate !== null
    ? existing.lockedTaxRate
    : db.settings.taxDeductPercent;

  const split = calculateCommissionSplit(
    validGross,
    cbRateToUse,
    taxRateToUse
  );



  const incomingEventTime = parseTimestamp(eventTime) || parseTimestamp(purchaseTime);

  if (existing) {
    // 1. Guard against admin override if statusSource === 'admin'
    if (existing.statusSource === 'admin' && status === 'pending') {
      logger.log('upsertNetworkOrder', 'Bỏ qua đồng bộ trạng thái pending cho đơn đã được Quản trị viên duyệt', {
        orderSn: cleanSn,
        currentStatus: existing.status
      });
      logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, status: existing.status });
      return existing;
    }

    const existingEventTime = parseTimestamp(existing.eventTime);
    const existingStatusUpdatedAt = parseTimestamp(existing.statusUpdatedAt);
    const existingUpdatedAt = parseTimestamp(existing.updatedAt);

    // 2. Out-of-order network webhooks with older eventTime are ignored
    if (incomingEventTime > 0 && existingEventTime > 0 && incomingEventTime < existingEventTime) {
      logger.warning('upsertNetworkOrder', 'Bỏ qua sự kiện ngoài thứ tự do eventTime cũ hơn eventTime của đơn hàng', {
        orderSn: cleanSn,
        incomingEventTime,
        existingEventTime
      });
      logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, ignored: true, reason: 'older_eventTime' });
      return existing;
    }

    // 3. For approved orders:
    if (existing.status === 'approved') {
      // Reject any event attempting to downgrade status to pending
      if (status === 'pending') {
        logger.warning('canTransitionOrderStatus', 'Bỏ qua chuyển đổi trạng thái không hợp lệ', {
          from: existing.status,
          to: status
        });
        logger.warning('upsertNetworkOrder', 'Bỏ qua sự kiện trạng thái không hợp lệ', {
          orderSn: cleanSn,
          from: existing.status,
          to: status
        });
        logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, status: existing.status, blocked: 'approved_to_pending' });
        return existing;
      }

      // Reject/ignore any event with eventTime older than existing.eventTime (or existing.updatedAt / statusUpdatedAt)
      const existingApprovedTime = existingEventTime || existingStatusUpdatedAt || existingUpdatedAt;
      if (incomingEventTime > 0 && existingApprovedTime > 0 && incomingEventTime < existingApprovedTime) {
        logger.warning('upsertNetworkOrder', 'Bỏ qua sự kiện có eventTime cũ hơn trạng thái hiện tại của đơn đã duyệt', {
          orderSn: cleanSn,
          incomingEventTime,
          existingApprovedTime
        });
        logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, ignored: true, reason: 'stale_event_for_approved' });
        return existing;
      }
    }

    // 4. Validate general state transition BEFORE updating amounts or status
    const currentStatusTime = existingEventTime || existingStatusUpdatedAt || existingUpdatedAt;
    if (status && !canTransitionOrderStatus(existing.status, status, {
      fromEventTime: incomingEventTime,
      currentStatusUpdatedAt: currentStatusTime
    })) {
      logger.warning('upsertNetworkOrder', 'Bỏ qua sự kiện trạng thái không hợp lệ', {
        orderSn: cleanSn,
        from: existing.status,
        to: status
      });
      logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, status: existing.status, blocked: 'invalid_transition' });
      return existing;
    }

    // 5. Do not let pending sync overwrite finalized financial amounts of approved or cancelled orders
    if ((existing.status === 'approved' || existing.status === 'cancelled') && status === 'pending') {
      logger.warning('upsertNetworkOrder', 'Bỏ qua cập nhật số tiền từ sự kiện pending cho đơn đã duyệt/hủy', {
        orderSn: cleanSn,
        currentStatus: existing.status
      });
      logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, status: existing.status, blocked: 'pending_overwrite' });
      return existing;
    }

    // 6. Clawback Mechanism: if order was previously approved and valid network event updates it to cancelled
    if (existing.status === 'approved' && status === 'cancelled') {
      const targetUserId =
        existing.userId ||
        matchedUser?.id ||
        db.users.find(
          (u) =>
            existing.userCode &&
            String(u.code).toUpperCase() === String(existing.userCode).toUpperCase()
        )?.id;

      existing.status = 'cancelled';
      existing.statusUpdatedAt = new Date().toISOString();
      existing.clawbackAt = new Date().toISOString();
      // CSV cancellation reports carry explicit zero commissions. Preserve those
      // reported amounts so a repeated import matches the persisted record.
      if (grossCommission !== undefined && grossCommission !== null) {
        existing.grossCommission = split.grossCommission;
        existing.taxAmount = split.taxAmount;
        existing.netCommission = split.netCommission;
        existing.totalCommission = split.netCommission;
        if (!existing.hasCustomCashback) existing.userCashbackAmount = split.userCashbackAmount;
        existing.adminShareAmount = Math.max(0, split.netCommission - Number(existing.userCashbackAmount || 0));
      }
      if (orderAmount != null && Number.isFinite(Number(orderAmount)) && Number(orderAmount) >= 0) existing.orderAmount = Number(orderAmount);
      if (merchant && !existing.merchant) existing.merchant = String(merchant).trim().slice(0, 100);
      if (rejectReason) existing.rejectReason = String(rejectReason).trim().slice(0, 500);
      if (incomingEventTime > 0) {
        existing.eventTime = incomingEventTime;
      }

      if (targetUserId) recalculateUserWallet(targetUserId, { persist: false });

      existing.updatedAt = new Date().toISOString();
      notifyOrderEvent(existing, 'cancelled');
      logger.logLeave('upsertNetworkOrder', {
        orderSn: cleanSn,
        status: existing.status,
        clawbackAt: existing.clawbackAt
      });
      return existing;
    }

    // 7. Update financial amounts and attribution
    if (existing.lockedCashbackRate === undefined || existing.lockedCashbackRate === null) {
      existing.lockedCashbackRate = split.cashbackRate;
    }
    if (existing.lockedTaxRate === undefined || existing.lockedTaxRate === null) {
      existing.lockedTaxRate = split.taxDeductPercent;
    }

    existing.grossCommission = split.grossCommission;
    existing.taxAmount = split.taxAmount;
    existing.netCommission = split.netCommission;
    existing.totalCommission = split.netCommission;
    existing.cashbackRate = existing.lockedCashbackRate;

    // Preserve custom cashback amount if previously customized by Admin
    if (!existing.hasCustomCashback) {
      existing.userCashbackAmount = split.userCashbackAmount;
      existing.adminShareAmount = split.adminShareAmount;
    } else {
      existing.adminShareAmount = Math.max(
        0,
        split.netCommission - Number(existing.userCashbackAmount || 0)
      );
    }

    const validOrderAmt = Number(orderAmount);
    if (Number.isFinite(validOrderAmt) && validOrderAmt > 0) {
      existing.orderAmount = validOrderAmt;
    }
    if (productName && (!existing.productName || existing.productName.startsWith('Đơn'))) {
      existing.productName = String(productName).slice(0, 150);
    }
    if (merchant && !existing.merchant) {
      existing.merchant = String(merchant).trim().slice(0, 100);
    }
    if (rejectReason) {
      existing.rejectReason = String(rejectReason).trim().slice(0, 500);
    }
    const prevStatus = existing.status;
    if (status && existing.status !== status) {
      existing.status = status;
      existing.statusUpdatedAt = new Date().toISOString();
    }
    if (incomingEventTime > 0) {
      existing.eventTime = incomingEventTime;
    }
    if (!existing.clickId && cleanSub) {
      existing.clickId = cleanSub;
    }
    // Attribution resolution: Verified tracking click (matchedUser) takes precedence
    if (matchedUser) {
      if (!existing.userId || existing.submittedByUserId) {
        existing.userId = matchedUser.id;
        existing.userCode = matchedUser.code;
        if (existing.submittedByUserId) {
          if (existing.submittedByUserId === matchedUser.id) {
            existing.claimPending = false;
            existing.claimVerified = true;
            existing.claimRejected = false;
            existing.claimRejectReason = null;
          } else {
            existing.claimPending = false;
            existing.claimRejected = true;
            existing.claimVerified = false;
            existing.claimRejectReason = 'Mã đơn đã được ghi nhận cho tài khoản mua hàng thực tế qua liên kết tiếp thị.';
          }
        }
      }
    } else if (existing.submittedByUserId && !existing.userId) {
      // Sàn báo đơn không có tracking click (GUEST purchase): giữ chờ Admin đối soát
      existing.claimPending = true;
    }
    existing.updatedAt = new Date().toISOString();
    if (existing.userId && existing.status === 'approved' && !existing.boostAppliedVnd && Number(existing.netCommission || 0) > 0) {
      const targetUser = (db.users || []).find((u) => u.id === existing.userId);
      const activeBoost = targetUser ? getActiveUserCosmetics(targetUser).activeBoost : null;
      if (activeBoost && activeBoost.percent > 0) {
        const remCap = Math.max(0, Number(activeBoost.maxCapVnd || 0) - Number(activeBoost.usedAmountVnd || 0));
        const extra = Math.min(Math.round((Number(existing.netCommission) * activeBoost.percent) / 100), remCap);
        if (extra > 0) {
          existing.userCashbackAmount = Number(existing.userCashbackAmount || 0) + extra;
          existing.boostAppliedVnd = extra;
          void applyActiveBoostForUserOrder({ db, userObj: targetUser, netCommission: Number(existing.netCommission) }).catch(() => {});
        }
      }
    }
    if (existing.userId && prevStatus !== existing.status && (existing.status === 'approved' || existing.status === 'cancelled')) {
      notifyOrderEvent(existing, existing.status);
    }
    logger.logLeave('upsertNetworkOrder', {
      orderSn: cleanSn,
      status: existing.status,
      userCashbackAmount: existing.userCashbackAmount
    });
    return existing;
  }

  const validOrderAmt = Number(orderAmount);
  const created = {
    id: orderId({ orderSn: cleanSn, platform: normalizedPlatform }),
    orderSn: cleanSn,
    platform: normalizedPlatform,
    clickId: clickRecord ? clickRecord.clickId : cleanSub || null,
    userCode: matchedUser ? matchedUser.code : cleanSub || 'GUEST',
    userId: matchedUser ? matchedUser.id : null,
    productName:
      (productName && String(productName).slice(0, 150)) ||
      `Đơn ${normalizedPlatform === 'tiktok' ? 'TikTok' : 'Shopee'} #${cleanSn}`,
    orderAmount: Number.isFinite(validOrderAmt) && validOrderAmt >= 0 ? validOrderAmt : 0,
    grossCommission: split.grossCommission,
    taxAmount: split.taxAmount,
    netCommission: split.netCommission,
    totalCommission: split.netCommission,
    cashbackRate: split.cashbackRate,
    lockedCashbackRate: split.cashbackRate,
    lockedTaxRate: split.taxDeductPercent,
    userCashbackAmount: split.userCashbackAmount,
    adminShareAmount: split.adminShareAmount,
    status,
    merchant: merchant ? String(merchant).trim().slice(0, 100) : null,
    rejectReason: rejectReason ? String(rejectReason).trim().slice(0, 500) : null,
    hasCustomCashback: false,
    commissionEstimated: Boolean(commissionEstimated),
    eventTime: incomingEventTime || null,
    createdAt: new Date().toISOString(),
    statusUpdatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  db.orders.unshift(created);
  if (created.userId && created.status === 'approved' && !created.boostAppliedVnd && Number(created.netCommission || 0) > 0 && matchedUser) {
    const activeBoost = getActiveUserCosmetics(matchedUser).activeBoost;
    if (activeBoost && activeBoost.percent > 0) {
      const remCap = Math.max(0, Number(activeBoost.maxCapVnd || 0) - Number(activeBoost.usedAmountVnd || 0));
      const extra = Math.min(Math.round((Number(created.netCommission) * activeBoost.percent) / 100), remCap);
      if (extra > 0) {
        created.userCashbackAmount = Number(created.userCashbackAmount || 0) + extra;
        created.boostAppliedVnd = extra;
        void applyActiveBoostForUserOrder({ db, userObj: matchedUser, netCommission: Number(created.netCommission) }).catch(() => {});
      }
    }
  }
  if (created.userId) {
    const initialEvt =
      created.status === 'approved'
        ? 'approved'
        : created.status === 'cancelled'
          ? 'cancelled'
          : 'recorded';
    notifyOrderEvent(created, initialEvt);
  }
  logger.logLeave('upsertNetworkOrder', {
    orderSn: cleanSn,
    created: true,
    status: created.status
  });
  return created;
}

let leaderboardRankNotifyHook = null;

function notifyOrderEvent(order, eventType) {
  if (!order || !order.userId) return;
  const plat = order.platform === 'tiktok' ? 'TikTok' : 'Shopee';
  const cbText = `${Math.round(Number(order.userCashbackAmount || 0)).toLocaleString('vi-VN')}đ`;
  const amtText = `${Math.round(Number(order.orderAmount || 0)).toLocaleString('vi-VN')}đ`;
  let type = 'order_recorded';
  let title = `Đơn ${plat} #${order.orderSn} đã được ghi nhận`;
  let message = `Đơn hàng trị giá ${amtText} đang chờ đối soát (tạm tính hoàn ${cbText}).`;
  let dedupeKey = `order_recorded:${order.platform}:${order.orderSn}`;

  if (eventType === 'approved') {
    type = 'order_approved';
    title = `Đơn ${plat} #${order.orderSn} đã được duyệt!`;
    message = `Hoàn tiền +${cbText} đã được cộng vào số dư khả dụng của bạn.`;
    dedupeKey = `order_approved:${order.platform}:${order.orderSn}`;
  } else if (eventType === 'cancelled') {
    type = 'order_cancelled';
    title = `Đơn ${plat} #${order.orderSn} đã bị hủy`;
    message = 'Đơn hàng bị hủy hoặc đổi trả nên không phát sinh hoàn tiền.';
    dedupeKey = `order_cancelled:${order.platform}:${order.orderSn}`;
  }

  void createNotification({
    userId: order.userId,
    type,
    title,
    message,
    dedupeKey,
    metadata: { orderSn: order.orderSn, platform: order.platform, amount: Number(order.userCashbackAmount || 0) }
  }).catch((err) => {
    logger.warning('notifyOrderEvent', 'Failed to create order notification', { error: err.message });
  });

  if (eventType === 'approved' && typeof leaderboardRankNotifyHook === 'function') {
    try {
      leaderboardRankNotifyHook(order.userId);
    } catch (err) {
      logger.warning('notifyOrderEvent', 'Leaderboard rank notification skipped', { error: err.message });
    }
  }
}

function notifyWithdrawalEvent(wd, status) {
  if (!wd || !wd.userId) return;
  const amtText = `${Math.round(Number(wd.amount || 0)).toLocaleString('vi-VN')}đ`;
  const isPaid = status === 'paid';
  const type = isPaid ? 'withdrawal_paid' : 'withdrawal_rejected';
  const title = isPaid
    ? `Rút tiền #${wd.id} thành công!`
    : `Yêu cầu rút tiền #${wd.id} bị từ chối`;
  const message = isPaid
    ? `Số tiền ${amtText} đã được chuyển khoản về ${wd.bankName || 'ngân hàng của bạn'}.`
    : `Yêu cầu rút ${amtText} đã bị từ chối và tiền đã được hoàn lại vào số dư khả dụng.`;
  const dedupeKey = `${type}:${wd.id}`;

  void createNotification({
    userId: wd.userId,
    type,
    title,
    message,
    dedupeKey,
    metadata: { withdrawalId: wd.id, amount: Number(wd.amount || 0), status }
  }).catch((err) => {
    logger.warning('notifyWithdrawalEvent', 'Failed to create withdrawal notification', { error: err.message });
  });
}

/**
 * Shared logic to synchronize orders from Shopee Open API conversionReport.
 */
async function runShopeeAutoSync() {
  logger.logEnter('runShopeeAutoSync');
  const db = ensureDbLoaded();
  const s = db.settings;
  const appId = process.env.SHOPEE_APP_ID || s.shopeeAppId;
  const appSecret = process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret;

  if (!appId || !appSecret) {
    throw new Error('Chưa cấu hình Shopee Open API (App ID & Secret) để đồng bộ tự động.');
  }

  const reportNodes = await fetchShopeeConversionReport(appId, appSecret, 50);
  const parsedOrders = parseShopeeReportNodes(reportNodes);
  let syncedCount = 0;
  const affectedUsers = new Set();

  for (const parsed of parsedOrders) {
    try {
      if (parsed.rawSubId) await findClickById(String(parsed.rawSubId).split('-')[0].trim(), { forAttribution: true });
      const prev = db.orders.find((o) => sameOrder(o, parsed.orderSn, parsed.platform));
      if (prev?.userId) affectedUsers.add(prev.userId);
      if (prev?.userCode) affectedUsers.add(prev.userCode);
      const syncedOrd = upsertNetworkOrder(db, parsed);
      if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
      if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
      syncedCount++;
    } catch (itemErr) {
      throw itemErr;
    }
  }

  recalculateAffectedWallets(affectedUsers, { persist: false });
  await saveDb(db);
  logger.logLeave('runShopeeAutoSync', { syncedCount });
  return { syncedCount, orders: parsedOrders };
}

/**
 * Shared logic to synchronize orders from AccessTrade Publisher API (/v1/orders).
 */
function accessTradeAggregateStatus(row) {
  const pending = Number(row.order_pending || 0), approved = Number(row.order_approved || 0), rejected = Number(row.order_reject || 0);
  if (pending > 0) return 'pending';
  if (approved > 0 && rejected === 0) return 'approved';
  if (rejected > 0 && approved === 0) return 'cancelled';
  throw new Error('Đơn AccessTrade có trạng thái sản phẩm hỗn hợp/không xác định; cần đối soát theo sản phẩm.');
}

async function runAccessTradeAutoSync() {
  logger.logEnter('runAccessTradeAutoSync');
  const db = ensureDbLoaded();
  const s = db.settings;
  const apiKey = process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey;

  if (!apiKey) {
    throw new Error('Chưa cấu hình AccessTrade API Key để đồng bộ đơn TikTok/AccessTrade tự động.');
  }

  const rows = await fetchAccessTradeOrders(apiKey, 30);
  let syncedCount = 0;
  let skippedCount = 0;
  const affectedUsers = new Set();

  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    let orderSn = '';
    try {
      orderSn = String(
        row.order_id || row.conversion_id || row.transaction_id || ''
      )
        .trim()
        .toUpperCase();
      if (!orderSn) continue;

      const rawSubId = String(row.sub1 || row.utm_source || '').trim();
      const grossComm = Number(
        row.pub_commission ?? row.reward ?? row.commission ?? 0
      );
      const orderAmount = Number(
        row.billing ?? row.total_amount ?? row.amount ?? 0
      );
      const status = normalizeNetworkStatus(
        row.status ?? row.order_status ?? row.approval_status ?? accessTradeAggregateStatus(row)
      );
      const merchantRaw = String(row.merchant || '').toLowerCase();
      const platform = merchantRaw.includes('shopee') ? 'shopee' : 'tiktok';
      const firstProd = Array.isArray(row.products) && row.products.length > 0 ? row.products[0] : null;
      const productName =
        firstProd?.name ||
        row.product_name ||
        `Đơn ${platform === 'tiktok' ? 'TikTok' : 'Shopee'} #${orderSn}`;

      if (rawSubId) await findClickById(String(rawSubId).split('-')[0].trim(), { forAttribution: true });
      const prev = db.orders.find((o) => sameOrder(o, orderSn, platform));
      if (prev?.userId) affectedUsers.add(prev.userId);
      if (prev?.userCode) affectedUsers.add(prev.userCode);
      const syncedOrd = upsertNetworkOrder(db, {
        orderSn,
        rawSubId,
        grossCommission: grossComm,
        orderAmount,
        status,
        platform,
        productName,
        eventTime: row.update_time,
        purchaseTime: row.sales_time,
        merchant: row.merchant || null,
        rejectReason: row.reason_rejected || row.reason_reject || null
      });
      if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
      if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
      syncedCount++;
    } catch (rowErr) {
      skippedCount++;
      logger.warning('runAccessTradeAutoSync', 'Skipped row during AccessTrade sync', {
        orderSn: orderSn || 'unknown',
        error: rowErr.message
      });
    }
  }

  recalculateAffectedWallets(affectedUsers, { persist: false });
  await saveDb(db);
  logger.logLeave('runAccessTradeAutoSync', { syncedCount, skippedCount });
  return { syncedCount, skippedCount };
}

/**
 * Run all configured auto-sync providers (Shopee Open API + AccessTrade API).
 */
async function runAutoSyncAll({ requireAtLeastOne = false } = {}) {
  logger.logEnter('runAutoSyncAll');
  const db = ensureDbLoaded();
  const s = db.settings;
  const hasShopee = Boolean((process.env.SHOPEE_APP_ID || s.shopeeAppId) && (process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret));
  const hasAccessTrade = Boolean(process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey);

  if (requireAtLeastOne && !hasShopee && !hasAccessTrade) {
    throw new Error(
      'Chưa cấu hình AccessTrade API Key hoặc Shopee Open API. Lưu ý: Bạn vẫn nhận đơn tự động qua Link Postback AccessTrade bên dưới!'
    );
  }

  let shopeeSynced = 0;
  let accesstradeSynced = 0;
  const errors = [];

  if (hasShopee) {
    try {
      const r = await runWithStateContext(() => runShopeeAutoSync());
      shopeeSynced = r.syncedCount;
    } catch (err) {
      errors.push(`Shopee: ${err.message}`);
    }
  }

  if (hasAccessTrade) {
    try {
      const r = await runWithStateContext(() => runAccessTradeAutoSync());
      accesstradeSynced = r.syncedCount;
    } catch (err) {
      errors.push(`AccessTrade: ${err.message}`);
    }
  }

  await reloadStateFromPostgres({ strict: true });
  const nowIso = new Date().toISOString();
  db.settings.lastSyncAttemptAt = nowIso;

  // Only update lastAutoSyncAt if at least one configured network succeeded without 100% failure
  const totalConfigured = Number(hasShopee) + Number(hasAccessTrade);
  if (totalConfigured > 0 && errors.length === 0) {
    db.settings.lastAutoSyncAt = nowIso;
    db.settings.syncFailureCount = 0;
  } else if (totalConfigured > 0) {
    db.settings.syncFailureCount = Number(db.settings.syncFailureCount || 0) + 1;
  }
  await saveDb(db);
  const out = {
    shopeeSynced,
    accesstradeSynced,
    syncedCount: shopeeSynced + accesstradeSynced,
    errors,
    lastAutoSyncAt: db.settings.lastAutoSyncAt,
    lastSyncAttemptAt: db.settings.lastSyncAttemptAt
  };
  logger.logLeave('runAutoSyncAll', out);
  return out;
}

let isAutoSyncInFlight = false;
let globalSyncTimer = null;
function triggerLazyAutoSyncIfNeeded() {
  if (isAutoSyncInFlight) return;
  try {
    const db = ensureDbLoaded();
    const s = db.settings;
    const hasShopee = Boolean((process.env.SHOPEE_APP_ID || s.shopeeAppId) && (process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret));
    const hasAccessTrade = Boolean(process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey);
    if (!hasShopee && !hasAccessTrade) return;

    // Exponential backoff check if sync failed recently
    const failCount = Number(s.syncFailureCount || 0);
    const lastAttemptMs = s.lastSyncAttemptAt ? new Date(s.lastSyncAttemptAt).getTime() : 0;
    if (failCount > 0 && lastAttemptMs > 0) {
      const backoffMs = Math.min(60 * 60 * 1000, 2 * 60 * 1000 * Math.pow(2, failCount - 1));
      if (Date.now() - lastAttemptMs < backoffMs) {
        return;
      }
    }

    const lastMs = s.lastAutoSyncAt ? new Date(s.lastAutoSyncAt).getTime() : 0;
    if (Date.now() - lastMs < 10 * 60 * 1000) return; // Synced within last 10 mins

    isAutoSyncInFlight = true;
    runWithStateContext(() => runAutoSyncAll({ requireAtLeastOne: false }))
      .catch((err) => {
        logger.warning('triggerLazyAutoSyncIfNeeded', 'Background sync warning', { error: err.message });
      })
      .finally(() => {
        isAutoSyncInFlight = false;
      });
  } catch (err) {
    logger.warning('triggerLazyAutoSyncIfNeeded', 'Trigger error', { error: err.message });
  }
}

function registerCashbackRoutes(app) {
  setTierUpgradeListener((user, newTier) => {
    if (!user || !user.id || !newTier) return;
    void createNotification({
      userId: user.id,
      type: 'tier_upgrade',
      title: `Chúc mừng bạn đã lên hạng ${newTier.icon || '🏆'} ${newTier.name}!`,
      message: `Tỷ lệ hoàn tiền theo hạng của bạn hiện là ${newTier.cashbackPercent}% cho các đơn hàng mới.`,
      dedupeKey: `tier_up:${user.id}:${newTier.code}`,
      metadata: { tierCode: newTier.code, cashbackPercent: newTier.cashbackPercent }
    }).catch((err) => {
      logger.warning('tierUpgradeListener', 'Failed to send tier upgrade notification', { error: err.message });
    });
  });

  try {
    const startupDb = ensureDbLoaded();
    migrateZaloSettings(startupDb);
  } catch (err) {
    logger.warning('registerCashbackRoutes', 'Initial db load migration warning', { error: err.message });
  }

  // Enforce CSRF checks on cookie-authenticated API mutations
  app.use(createCsrfGuard());

  const authLimiter = createRateLimiter({
    windowMs: 60000,
    max: 15,
    keyPrefix: 'auth',
    failClosed: true
  });
  // Account quota is independent of shared NAT, with an aggregate IP abuse ceiling.
  const convertIpLimiter = createRateLimiter({ windowMs: 60000, max: 600, keyPrefix: 'convert-ip', failClosed: true });
  const convertLimiter = createRateLimiter({
    windowMs: 60000, max: 30, keyPrefix: 'convert-identity', failClosed: true,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? 'user:' + user.id : 'guest:' + getClientIp(req);
    }
  });
  const withdrawLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyPrefix: 'withdraw',
    failClosed: true
  });
  const notifLimiter = createRateLimiter({
    windowMs: 60000,
    max: 60,
    keyPrefix: 'notif',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `user:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
  const leaderboardLimiter = createRateLimiter({
    windowMs: 60000,
    max: 30,
    keyPrefix: 'leaderboard',
    failClosed: false
  });
  const adminBroadcastLimiter = createRateLimiter({
    windowMs: 60000,
    max: 10,
    keyPrefix: 'admin-broadcast',
    failClosed: false
  });

  // Ensure Postgres state is initialized on first request if DATABASE_URL is set
  app.use(async (req, res, next) => {
    try {
      await initPostgresIfConfigured();
      await runWithStateContext(async () => {
      const pool = getPgPool();
      if (pool) {
        const token = parseCookieToken(req) || (req.headers.authorization || '').replace(/^Bearer /, '');
        const payload = verifyToken(token);
        req.authoritativeAuth = payload ? (await pool.query('SELECT * FROM users WHERE id = $1', [payload.id])).rows[0] || null : null;
      }
      const activeDb = ensureDbLoaded();
      migrateZaloSettings(activeDb);
      next();
      }, { incrementalOnly: Boolean(getPgPool()) && (req.path.startsWith('/go/') || req.path.startsWith('/api/compare/') || ['/api/convert', '/api/preview', '/api/settings', '/api/public-config', '/api/notifications'].includes(req.path) || !req.path.startsWith('/api/')) });
    } catch (err) {
      logger.error('initMiddleware', 'Postgres startup error', { error: err.message });
      if (process.env.DATABASE_URL || process.env.POSTGRES_URL) {
        return res.status(503).json({
          error: 'Cơ sở dữ liệu đang đồng bộ hoặc khởi động. Vui lòng tải lại trang sau vài giây.'
        });
      }
      next();
    }
  });

  // Safe Outbound Redirect Route (/go/:clickId) - Whitelist enforced & strict-origin-when-cross-origin
  const goRedirectLimiter = createRateLimiter({
    windowMs: 60000,
    max: 120,
    keyPrefix: 'go-redir',
    failClosed: false
  });
  app.get('/go/:clickId', goRedirectLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /go/:clickId', { clickId: req.params.clickId });
    const db = ensureDbLoaded();
    const click = await findClickById(req.params.clickId);
    if (!click || !click.affiliateUrl) {
      logger.logLeave('GET /go/:clickId', { redirect: 'home_missing' });
      return res.redirect(302, '/');
    }

    try {
      const customTpl = db?.settings?.tiktokDeepLinkTemplate || '';
      if (!isAllowedAffiliateRedirectUrl(click.affiliateUrl, customTpl)) {
        logger.warning('GET /go/:clickId', 'Chặn chuyển hướng tới tên miền không nằm trong allowlist', {
          clickId: req.params.clickId
        });
        logger.logLeave('GET /go/:clickId', { blocked: true });
        return res.status(400).send('Liên kết đích không hợp lệ.');
      }
      const target = new URL(click.affiliateUrl);
      res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
      res.setHeader('Cache-Control', 'no-store');
      logger.logLeave('GET /go/:clickId', { host: target.hostname });
      return res.redirect(302, target.toString());
    } catch {
      logger.logLeave('GET /go/:clickId', { redirect: 'home_error' });
      return res.redirect(302, '/');
    }
  }));

  // 1. Public Config & Settings Alias (Single shared handler, never exposes secrets)
  function sendPublicConfigResponse(routeLabel, req, res) {
    logger.logEnter(routeLabel);
    const db = ensureDbLoaded();
    migrateZaloSettings(db);
    const s = db.settings;
    res.json({
      siteName: s.siteName || 'LiLa',
      cashbackPercent: Number(s.cashbackPercent || 70),
      taxDeductPercent: Number(s.taxDeductPercent ?? 10),
      referralBonusPercent: Number(s.referralBonusPercent ?? 0),
      referralBountyAmount: Number(s.referralBountyAmount ?? 10000),
      minWithdrawAmount: Number(s.minWithdrawAmount || 50000),
      supportZalo: s.supportZalo || '',
      zaloGroupUrl: s.zaloGroupUrl || DEFAULT_ZALO_GROUP_URL,
      zaloWidgetEnabled: s.zaloWidgetEnabled ?? true,
      turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || s.turnstileSiteKey || '',
      hasShopeeConfigured: Boolean(s.shopeeAffiliateId || s.shopeeAppId),
      emailResetEnabled: resolveMailConfig(s).enabled
    });
    logger.logLeave(routeLabel);
  }

  app.get('/api/public-config', (req, res) => sendPublicConfigResponse('GET /api/public-config', req, res));
  app.get('/api/settings', (req, res) => sendPublicConfigResponse('GET /api/settings', req, res));

  // 2. Auth: Register (scrypt + 1-level referral + Turnstile check)
  app.post('/api/auth/register', authLimiter, async (req, res, next) => {
    logger.logEnter('POST /api/auth/register');
    try {
      const { name, phone, email, password, refCode, turnstileToken } = req.body || {};
      const db = ensureDbLoaded();

      const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
        settings: db?.settings
      });
      if (!turnstileOk) {
        return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ. Vui lòng thử lại.' });
      }

      const rawPhone = String(phone || '').trim();
      const cleanPhone = normalizePhoneNumber(rawPhone) || rawPhone.replace(/\s+/g, '');
      if (!/^[0-9+]{8,15}$/.test(cleanPhone) || !password || String(password).length < 6) {
        return res.status(400).json({
          error: 'Vui lòng nhập Số điện thoại hợp lệ (8-15 số) và Mật khẩu tối thiểu 6 ký tự.'
        });
      }

      const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 80);
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Địa chỉ Email không hợp lệ.' });
      }

      const phoneExists = db.users.find(
        (u) => u.phone && (String(u.phone).trim() === cleanPhone || normalizePhoneNumber(u.phone) === cleanPhone)
      );
      if (phoneExists) {
        return res.status(400).json({ error: 'Số điện thoại này đã được đăng ký.' });
      }
      if (cleanEmail) {
        const emailExists = db.users.find(
          (u) => u.email && String(u.email).trim().toLowerCase() === cleanEmail
        );
        if (emailExists) {
          return res.status(400).json({ error: 'Địa chỉ Email này đã được đăng ký cho tài khoản khác.' });
        }
      }

      // Validate 1-level referrer if provided (prevent self-referral)
      let validReferrerCode = null;
      if (refCode && typeof refCode === 'string' && refCode.trim()) {
        const cleanRefCode = refCode.trim().toUpperCase();
        const refUser = db.users.find(
          (u) => u.code && String(u.code).toUpperCase() === cleanRefCode
        );
        if (
          refUser &&
          refUser.phone !== cleanPhone &&
          (!email || !refUser.email || refUser.email.toLowerCase() !== String(email).trim().toLowerCase())
        ) {
          validReferrerCode = refUser.code;
        }
      }

      const passwordHash = await hashPasswordAsync(password);
      const newUser = {
        id: `usr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        code: generateUserCode(cleanPhone, db.users),
        name: String(name || cleanPhone).trim().slice(0, 60),
        phone: cleanPhone,
        email: cleanEmail,
        passwordHash,
        role: 'user',
        tokenVersion: 1,
        referredBy: validReferrerCode,
        balanceAvailable: 0,
        balancePending: 0,
        totalEarned: 0,
        totalWithdrawn: 0,
        bankName: '',
        bankAccount: '',
        bankOwner: '',
        createdAt: new Date().toISOString()
      };

      db.users.push(newUser);
      if (validReferrerCode && String(req.body?.refSource || '').trim() === 'lb_share') {
        if (!db.settings.leaderboardShareStats || typeof db.settings.leaderboardShareStats !== 'object') {
          db.settings.leaderboardShareStats = {};
        }
        const key = String(validReferrerCode).toUpperCase();
        const prev = db.settings.leaderboardShareStats[key] || { clicks: 0, registrations: 0 };
        db.settings.leaderboardShareStats[key] = {
          clicks: Number(prev.clicks || 0),
          registrations: Number(prev.registrations || 0) + 1
        };
      }
      await saveDb(db);

      const token = createToken(newUser);
      const refreshSession = await createRefreshSession(newUser, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, token, refreshSession.policy.accessTtlSec);
      setRefreshCookie(res, refreshSession.rawRefreshToken, refreshSession.policy.idleTtlSec);
      logger.logLeave('POST /api/auth/register', { userCode: newUser.code });
      const isBrowserXhr = Boolean(req.headers['x-requested-with']);
      const accessExpiresAt = Date.now() + refreshSession.policy.accessTtlSec * 1000;
      return res.json(isBrowserXhr
        ? { user: sanitizeUser(newUser), accessExpiresAt }
        : { token, user: sanitizeUser(newUser), accessExpiresAt });
    } catch (err) {
      logger.error('POST /api/auth/register', 'Lỗi đăng ký tài khoản', { error: err.message });
      next(err);
    }
  });

  // 3. Auth: Login (timingSafeEqual + automatic upgrade to scrypt + HttpOnly cookie)
  app.post('/api/auth/login', authLimiter, async (req, res, next) => {
    logger.logEnter('POST /api/auth/login');
    try {
      const { identifier, password, turnstileToken } = req.body || {};
      if (!identifier || !password) {
        return res.status(400).json({ error: 'Vui lòng nhập Số điện thoại và Mật khẩu.' });
      }

      const db = ensureDbLoaded();
      const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
        settings: db?.settings
      });
      if (!turnstileOk) {
        return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ.' });
      }

      const cleanId = String(identifier).trim().toLowerCase();
      const normId = normalizePhoneNumber(cleanId);

      const user = db.users.find(
        (u) =>
          (u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).toLowerCase() === cleanId) ||
          (u.code && String(u.code).toLowerCase() === cleanId)
      );

      const accountLockKey = user ? `acct:${user.id}` : `id:${normId || cleanId}`;
      const lockCheck = await checkLoginAccountLock(accountLockKey);
      if (lockCheck.locked) {
        logger.warning('POST /api/auth/login', 'Blocked by account-level brute-force cooldown', {
          accountLockKey,
          remainingSec: lockCheck.remainingSec
        });
        return res.status(429).json({
          error: 'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.'
        });
      }

      if (!user || user.accountLocked || user.isDeleted || !(await verifyPasswordAsync(password, user.passwordHash))) {
        const failCount = await recordFailedLoginAttempt(accountLockKey);
        if (failCount >= MAX_LOGIN_FAILURES) {
          return res.status(429).json({
            error: 'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.'
          });
        }
        return res.status(401).json({ error: 'Thông tin đăng nhập không chính xác.' });
      }

      await clearFailedLoginAttempts(accountLockKey);

      // Automatically upgrade legacy hash to scrypt
      if (!String(user.passwordHash).startsWith('scrypt$')) {
        user.passwordHash = await hashPasswordAsync(password);
        await saveDb(db);
      }

      recalculateUserWallet(user.id);
      const token = createToken(user);
      const refreshSession = await createRefreshSession(user, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, token, refreshSession.policy.accessTtlSec);
      setRefreshCookie(res, refreshSession.rawRefreshToken, refreshSession.policy.idleTtlSec);
      logger.logLeave('POST /api/auth/login', { userCode: user.code, role: user.role });
      const isBrowserXhr = Boolean(req.headers['x-requested-with']);
      const accessExpiresAt = Date.now() + refreshSession.policy.accessTtlSec * 1000;
      return res.json(isBrowserXhr
        ? { user: sanitizeUser(user), accessExpiresAt }
        : { token, user: sanitizeUser(user), accessExpiresAt });
    } catch (err) {
      logger.error('POST /api/auth/login', 'Lỗi đăng nhập', { error: err.message });
      next(err);
    }
  });

  const refreshLimiter = createRateLimiter({
    windowMs: 60000,
    max: 60,
    keyPrefix: 'refresh',
    failClosed: false
  });
  app.post('/api/auth/refresh', refreshLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/refresh');
    const rawRefresh = parseRefreshCookieToken(req);
    if (!rawRefresh) {
      clearAuthCookie(res);
      logger.logLeave('POST /api/auth/refresh', { ok: false, reason: 'MISSING' });
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }

    const rotated = await rotateRefreshSession(rawRefresh, { userAgent: req.headers['user-agent'] });
    if (!rotated.ok) {
      clearAuthCookie(res);
      if (rotated.reason === 'REUSE_DETECTED') {
        logger.warning('POST /api/auth/refresh', 'Refresh token reuse detected; session family revoked');
      }
      logger.logLeave('POST /api/auth/refresh', { ok: false, reason: rotated.reason });
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.' });
    }

    const token = createToken(rotated.user, rotated.policy.accessTtlSec);
    setAuthCookie(res, token, rotated.policy.accessTtlSec);
    if (!rotated.graceReuse && rotated.rawRefreshToken) {
      setRefreshCookie(res, rotated.rawRefreshToken, rotated.maxAgeSec);
    }
    logger.logLeave('POST /api/auth/refresh', {
      ok: true,
      userCode: rotated.user.code,
      graceReuse: Boolean(rotated.graceReuse)
    });
    const accessExpiresAt = Date.now() + rotated.policy.accessTtlSec * 1000;
    return res.json({ user: sanitizeUser(rotated.user), accessExpiresAt });
  }));

  const logoutLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'logout',
    failClosed: false
  });
  app.post('/api/auth/logout', logoutLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/logout');
    const rawRefresh = parseRefreshCookieToken(req);
    if (rawRefresh) {
      await revokeSessionByRefreshToken(rawRefresh);
    } else {
      const user = getAuthUser(req);
      if (user) {
        await revokeUserSessions(user.id);
      }
    }
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/logout');
    return res.json({ status: 'ok' });
  }));

  app.post('/api/auth/logout-all', logoutLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/logout-all');
    let user = getAuthUser(req);
    if (!user) {
      const rawRefresh = parseRefreshCookieToken(req);
      if (rawRefresh) {
        const rotated = await rotateRefreshSession(rawRefresh, { userAgent: req.headers['user-agent'] });
        if (rotated.ok) user = rotated.user;
      }
    }
    if (!user) {
      clearAuthCookie(res);
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    await revokeUserSessions(user.id);
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/logout-all', { userCode: user.code });
    return res.json({ status: 'ok', message: 'Đã đăng xuất khỏi tất cả thiết bị.' });
  }));

  const forgotPasswordLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 3,
    keyPrefix: 'forgot-pwd',
    failClosed: false
  });
  app.post('/api/auth/forgot-password', forgotPasswordLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/forgot-password');
    const { identifier, turnstileToken } = req.body || {};
    const rawId = String(identifier || '').trim();
    if (!rawId) {
      return res.status(400).json({ error: 'Vui lòng nhập Số điện thoại hoặc Email đã đăng ký.' });
    }

    const db = ensureDbLoaded();
    const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
      settings: db?.settings
    });
    if (!turnstileOk) {
      return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ.' });
    }

    if (!resolveMailConfig(db?.settings).enabled) {
      logger.logLeave('POST /api/auth/forgot-password', { mailConfigured: false });
      return res.status(503).json({
        code: 'MAIL_NOT_CONFIGURED',
        error: 'Tính năng gửi mã qua Email đang được bảo trì. Vui lòng nhắn Zalo CSKH để được cấp lại mật khẩu nhanh.'
      });
    }

    const cleanId = rawId.toLowerCase();
    const normId = normalizePhoneNumber(cleanId);
    const user = db.users.find(
      (u) =>
        !u.isDeleted &&
        !u.accountLocked &&
        ((u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).trim().toLowerCase() === cleanId))
    );

    if (user && user.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email).trim())) {
      const otpRecord = await createPasswordResetOtp(user, { ttlSec: 600 });
      const mailResult = await sendPasswordResetOtpEmail({
        to: String(user.email).trim(),
        userName: user.name || user.code,
        otpCode: otpRecord.otpCode,
        settings: db.settings,
        ttlMinutes: otpRecord.ttlMinutes
      });
      if (!mailResult?.sent) {
        logger.warning('POST /api/auth/forgot-password', 'Failed to deliver password reset OTP email', {
          reason: mailResult?.reason || 'UNKNOWN'
        });
        logger.logLeave('POST /api/auth/forgot-password', { processed: false, mailError: mailResult?.reason || 'UNKNOWN' });
        return res.status(503).json({
          code: 'MAIL_DELIVERY_FAILED',
          error: 'Hệ thống gửi email đang tạm gián đoạn. Vui lòng thử lại sau ít phút hoặc nhắn Zalo CSKH để được hỗ trợ ngay.'
        });
      }
    }

    // Always return generic success message to prevent account enumeration
    logger.logLeave('POST /api/auth/forgot-password', { processed: true });
    return res.json({
      status: 'ok',
      message: 'Nếu tài khoản đã liên kết Email hợp lệ, mã xác nhận 6 số đã được gửi tới hộp thư của bạn (kiểm tra cả mục Spam).'
    });
  }));

  const resetPasswordLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyPrefix: 'reset-pwd',
    failClosed: false
  });
  app.post('/api/auth/reset-password', resetPasswordLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/reset-password');
    const { identifier, otp, newPassword } = req.body || {};
    const rawId = String(identifier || '').trim();
    const cleanOtp = String(otp || '').trim();
    const nextPwd = String(newPassword || '');

    if (!rawId || !/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ error: 'Vui lòng nhập SĐT/Email và mã xác nhận gồm đúng 6 chữ số.' });
    }
    if (nextPwd.length < 6 || nextPwd.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }

    const db = ensureDbLoaded();
    const cleanId = rawId.toLowerCase();
    const normId = normalizePhoneNumber(cleanId);
    const user = db.users.find(
      (u) =>
        !u.isDeleted &&
        !u.accountLocked &&
        ((u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).trim().toLowerCase() === cleanId))
    );

    if (!user) {
      return res.status(400).json({ error: 'Mã xác nhận không đúng hoặc đã hết hạn.' });
    }

    const verify = await verifyAndConsumePasswordResetOtp(user.id, cleanOtp);
    if (!verify.ok) {
      const msg =
        verify.reason === 'TOO_MANY_ATTEMPTS'
          ? 'Bạn đã nhập sai quá 5 lần. Mã xác nhận đã bị hủy, vui lòng yêu cầu mã mới.'
          : 'Mã xác nhận không đúng hoặc đã hết hạn.';
      logger.logLeave('POST /api/auth/reset-password', { ok: false, reason: verify.reason });
      return res.status(400).json({ error: msg });
    }

    user.passwordHash = await hashPasswordAsync(nextPwd);
    await saveDb(db);
    await revokeUserSessions(user.id);
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/reset-password', { ok: true, userCode: user.code });
    return res.json({
      status: 'ok',
      message: 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập lại bằng mật khẩu mới.'
    });
  }));

  // 4. Current User Dashboard (Includes Orders, Withdrawals, Immutable Ledger & Referral Count)
  const userMeLimiter = createRateLimiter({
    windowMs: 60000,
    max: 120,
    keyPrefix: 'user-me',
    failClosed: false
  });
  app.get('/api/user/me', userMeLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/user/me');
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }

    triggerLazyAutoSyncIfNeeded();
    const db = ensureDbLoaded();
    recalculateUserWallet(user.id);

    const rawOrderStatus = String(req.query.orderStatus || req.query.status || '').trim().toLowerCase();
    const effectiveOrderStatus = rawOrderStatus === 'all' ? '' : rawOrderStatus;
    const rawOrderPlatform = String(req.query.orderPlatform || req.query.platform || '').trim().toLowerCase();
    const effectiveOrderPlatform = ['shopee', 'tiktok'].includes(rawOrderPlatform) ? rawOrderPlatform : '';
    const { items: userOrders, pagination: ordersPagination } = await queryOrdersPaginated(db, {
      userId: user.id,
      userCode: user.code,
      page: req.query.orderPage || req.query.page || 1,
      limit: req.query.orderLimit || req.query.limit || 200,
      q: req.query.q || '',
      status: effectiveOrderStatus,
      platform: effectiveOrderPlatform
    });
    const orderStatusCounts = await countUserOrderStatuses(db, {
      userId: user.id,
      userCode: user.code,
      q: req.query.q || '',
      platform: effectiveOrderPlatform
    });

    const rawUserWithdrawals = db.withdrawals
      .filter((w) => w.userId === user.id && !w.archivedAt)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    const pendingWithdrawn = rawUserWithdrawals
      .filter((w) => w.status === 'pending')
      .reduce((sum, w) => {
        const a = Math.round(Number(w.amount));
        return sum + (Number.isFinite(a) && a > 0 ? a : 0);
      }, 0);
    const userWithdrawals = rawUserWithdrawals.slice(0, 50).map((w) => ({
      id: w.id,
      amount: Math.round(Number(w.amount || 0)),
      method: w.method || (w.bankName === 'MoMo' ? 'momo' : 'bank'),
      bankName: w.bankName || '',
      bankAccount: w.bankAccount || '',
      bankOwner: w.bankOwner || '',
      status: w.status || 'pending',
      createdAt: w.createdAt || null,
      processedAt: w.processedAt || null
    }));

    const allUserLedger = db.ledger
      .filter((l) => l.userId === user.id)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || String(b.id).localeCompare(String(a.id)));
    const ledgerLimit = 30;
    const ledgerPages = Math.max(1, Math.ceil(allUserLedger.length / ledgerLimit));
    const ledgerPage = Math.min(ledgerPages, Math.max(1, Math.floor(Number(req.query.ledgerPage) || 1)));
    const userLedger = allUserLedger.slice((ledgerPage - 1) * ledgerLimit, ledgerPage * ledgerLimit);
    const ledgerPagination = { page: ledgerPage, limit: ledgerLimit, total: allUserLedger.length, totalPages: ledgerPages };

    const userCodeUpper = String(user.code || '').toUpperCase();
    const referralCount = db.users.filter(
      (u) => u.referredBy && String(u.referredBy).toUpperCase() === userCodeUpper && u.id !== user.id
    ).length;
    const referralBountyAmount = Math.max(0, Math.round(Number(db.settings?.referralBountyAmount ?? 10000)));
    const unreadNotificationCount = await getUnreadNotificationCount(user.id);
    const effectiveCashbackPercent = resolveUserCashbackRate(user, db.settings);
    const vipTiers = getNormalizedVipTiers(db.settings);
    const vipEnabled = db.settings?.vipTiersEnabled !== false;
    const currentTier = resolveVipTier(user.totalApprovedSpend || 0, db.settings);
    const currentTierIdx = vipTiers.findIndex((t) => t.code === currentTier.code);
    const nextTier = currentTierIdx >= 0 && currentTierIdx < vipTiers.length - 1
      ? vipTiers[currentTierIdx + 1]
      : null;

    logger.logLeave('GET /api/user/me', { userCode: user.code, referralCount, referralBountyAmount, unreadNotificationCount });
    return res.json({
      user: sanitizeUser(user),
      effectiveCashbackPercent,
      unreadNotificationCount,
      vipInfo: {
        enabled: vipEnabled,
        currentTier,
        nextTier,
        totalApprovedSpend: Number(user.totalApprovedSpend || 0),
        tiers: vipTiers
      },
      orders: userOrders.map(sanitizeOrderForUser),
      ordersPagination,
      orderStatusCounts,
      pendingWithdrawn,
      withdrawals: userWithdrawals,
      ledger: userLedger,
      ledgerPagination,
      referralCount,
      referralBountyAmount,
      accessExpiresAt: getAccessTokenExpiryMs(req)
    });
  }));

  // 4.05. User Notifications (Inbox + Broadcasts)
  app.get('/api/notifications', notifLimiter, asyncHandler(async (req, res) => {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const result = await getUserNotifications(user.id, {
      page: req.query.page || 1,
      limit: req.query.limit || 20
    });
    return res.json(result);
  }));

  app.post('/api/notifications/mark-read', notifLimiter, asyncHandler(async (req, res) => {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const { id, all } = req.body || {};
    const result = await markNotificationsRead(user.id, { id, all: Boolean(all) });
    return res.json({ status: 'ok', ...result });
  }));

  // 4.06. Public Leaderboard (Đại Gia LiLa & Vua Hoàn Tiền, Season Engine, Privacy, Badges & Snapshots)
  const LEADERBOARD_CACHE_TTL_MS = 5 * 60 * 1000;
  let leaderboardCache = { version: -1, expiresAt: 0, byPeriod: {} };

  const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

  function getVietnamDateParts(nowMs = Date.now()) {
    const d = new Date(nowMs + VN_OFFSET_MS);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth(), // 0-11
      day: d.getUTCDate(),
      dow: d.getUTCDay() // 0=Sun..6=Sat
    };
  }

  function getVietnamDateKey(nowMs = Date.now()) {
    const p = getVietnamDateParts(nowMs);
    const mm = String(p.month + 1).padStart(2, '0');
    const dd = String(p.day).padStart(2, '0');
    return `${p.year}-${mm}-${dd}`;
  }

  function resolveSeasonWindow(seasonCfg, requestedPeriod, nowMs = Date.now()) {
    const defaultMode = seasonCfg.mode || 'all_time';
    let effectiveMode = defaultMode;
    if (requestedPeriod === 'all_time') {
      effectiveMode = 'all_time';
    } else if (requestedPeriod === 'weekly' || requestedPeriod === 'monthly' || requestedPeriod === 'yearly') {
      effectiveMode = requestedPeriod;
    }

    if (effectiveMode === 'all_time') {
      return {
        mode: defaultMode,
        activePeriod: 'all_time',
        seasonName: seasonCfg.seasonName || 'Bảng Vinh Danh LiLa',
        label: 'Toàn thời gian',
        showAllTimeTab: true,
        startMs: null,
        endMs: null,
        daysRemaining: null
      };
    }

    const p = getVietnamDateParts(nowMs);
    let startMs = null;
    let endMs = null;
    let label = '';

    if (effectiveMode === 'weekly') {
      const daysSinceMonday = (p.dow + 6) % 7;
      const mondayUtc = Date.UTC(p.year, p.month, p.day - daysSinceMonday, 0, 0, 0, 0) - VN_OFFSET_MS;
      const nextMondayUtc = mondayUtc + 7 * 24 * 60 * 60 * 1000;
      startMs = mondayUtc;
      endMs = nextMondayUtc;
      label = 'Tuần này';
    } else if (effectiveMode === 'monthly') {
      startMs = Date.UTC(p.year, p.month, 1, 0, 0, 0, 0) - VN_OFFSET_MS;
      endMs = Date.UTC(p.year, p.month + 1, 1, 0, 0, 0, 0) - VN_OFFSET_MS;
      label = `Tháng ${p.month + 1}/${p.year}`;
    } else if (effectiveMode === 'yearly') {
      startMs = Date.UTC(p.year, 0, 1, 0, 0, 0, 0) - VN_OFFSET_MS;
      endMs = Date.UTC(p.year + 1, 0, 1, 0, 0, 0, 0) - VN_OFFSET_MS;
      label = `Năm ${p.year}`;
    }

    const daysRemaining = endMs !== null ? Math.max(0, Math.ceil((endMs - nowMs) / (24 * 60 * 60 * 1000))) : null;
    return {
      mode: defaultMode,
      activePeriod: effectiveMode,
      seasonName: seasonCfg.seasonName || `Mùa giải ${label}`,
      label,
      showAllTimeTab: true,
      startMs,
      endMs,
      daysRemaining
    };
  }

  function computeUserBadges({ totalSpend, totalCashback, approvedOrderCount, vipTier, isCashbackKing }) {
    const badges = [];
    if (approvedOrderCount >= 1) {
      badges.push({ code: 'newbie', name: 'Tân binh LiLa', desc: 'Hoàn thành đơn duyệt đầu tiên' });
    }
    if (totalCashback >= 100000) {
      badges.push({ code: 'cashback_hunter', name: 'Thợ Săn Cashback', desc: 'Đạt từ 100.000đ tiền hoàn' });
    }
    if (approvedOrderCount >= 10) {
      badges.push({ code: 'deal_master', name: 'Chiến Thần Săn Deal', desc: 'Đạt từ 10 đơn hàng duyệt' });
    }
    if (totalSpend >= 6000000 || vipTier === 'gold' || vipTier === 'diamond') {
      badges.push({ code: 'big_spender', name: 'Đại Gia LiLa', desc: 'Tổng mua sắm hợp lệ từ 6 triệu' });
    }
    if (isCashbackKing) {
      badges.push({ code: 'cashback_king', name: 'Vua Hoàn Tiền', desc: 'Dẫn đầu bảng tiền hoàn' });
    }
    if (vipTier === 'diamond' || totalSpend >= 15000000) {
      badges.push({ code: 'lila_legend', name: 'Huyền Thoại LiLa', desc: 'Đạt hạng Kim Cương (15 triệu+)' });
    }
    return badges;
  }

  function maskLeaderboardDisplay(user) {
    const rawName = String(user?.name || '').trim();
    const rawPhone = String(user?.phone || '').trim();
    const looksLikePhoneOrEmail =
      !rawName ||
      rawName.includes('@') ||
      /^\+?[0-9\s.-]{8,15}$/.test(rawName) ||
      (rawPhone && rawName === rawPhone);
    if (!looksLikePhoneOrEmail) {
      return rawName;
    }
    if (rawPhone.length >= 6) {
      return `${rawPhone.slice(0, 3)}***${rawPhone.slice(-3)}`;
    }
    return user?.code || 'Thành viên';
  }

  function resolveOrderApprovalMs(o) {
    const updated = o.updatedAt ? Date.parse(o.updatedAt) : NaN;
    if (Number.isFinite(updated) && updated > 0) return updated;
    const ev = Number(o.eventTime || 0);
    if (Number.isFinite(ev) && ev > 0) return ev;
    const created = o.createdAt ? Date.parse(o.createdAt) : NaN;
    return Number.isFinite(created) && created > 0 ? created : 0;
  }

  function computeLeaderboardData(db, seasonWindow) {
    const tiers = getNormalizedVipTiers(db.settings);
    const spendMap = new Map();
    const cashbackMap = new Map();
    const countMap = new Map();
    const lastApprovedMap = new Map();

    // Index userCode -> userId for legacy/CSV orders without userId (parity with recalculateUserWallet)
    const codeToUserId = new Map();
    for (const u of db.users || []) {
      if (u && u.id && u.code) {
        codeToUserId.set(String(u.code).toUpperCase(), u.id);
      }
    }

    const filterByTime = seasonWindow && seasonWindow.startMs !== null && seasonWindow.endMs !== null;

    for (const o of db.orders || []) {
      if (String(o.status || '').toLowerCase() !== 'approved') continue;
      if (o.clawbackAt) continue;
      const uid = o.userId || (o.userCode ? codeToUserId.get(String(o.userCode).toUpperCase()) : null);
      if (!uid) continue;

      const orderMs = resolveOrderApprovalMs(o);
      if (filterByTime) {
        if (!orderMs || orderMs < seasonWindow.startMs || orderMs >= seasonWindow.endMs) continue;
      }

      const amt = Number(o.orderAmount || 0);
      const cb = Number(o.userCashbackAmount || 0);
      let counted = false;
      if (Number.isFinite(amt) && amt > 0) {
        spendMap.set(uid, (spendMap.get(uid) || 0) + Math.round(amt));
        counted = true;
      }
      if (Number.isFinite(cb) && cb > 0) {
        cashbackMap.set(uid, (cashbackMap.get(uid) || 0) + Math.round(cb));
        counted = true;
      }
      if (counted) {
        countMap.set(uid, (countMap.get(uid) || 0) + 1);
        const prevLast = lastApprovedMap.get(uid) || 0;
        if (orderMs > prevLast) lastApprovedMap.set(uid, orderMs);
      }
    }

    const activeUsers = (db.users || []).filter(
      (u) => !u.isDeleted && !u.accountLocked && u.role !== 'admin' && !u.hideFromLeaderboard
    );

    const rows = activeUsers
      .map((u) => {
        const totalSpend = spendMap.get(u.id) || 0;
        const totalCashback = cashbackMap.get(u.id) || 0;
        const approvedOrderCount = countMap.get(u.id) || 0;
        const lastApprovedAt = lastApprovedMap.get(u.id) || 0;
        // VIP tier always comes from user's overall approved spend
        const tier = resolveVipTier(u.totalApprovedSpend || totalSpend, db.settings) || tiers[0];
        return {
          userId: u.id,
          code: u.code,
          displayName: maskLeaderboardDisplay(u),
          avatarUrl: u.avatarUrl || '',
          leaderboardAnonymous: Boolean(u.leaderboardAnonymous),
          leaderboardHideAmount: Boolean(u.leaderboardHideAmount),
          vipTier: tier.code,
          vipTierName: tier.name,
          vipTierIcon: tier.icon,
          activeCosmetics: getActiveUserCosmetics(u),
          totalSpend,
          totalCashback,
          approvedOrderCount,
          lastApprovedAt
        };
      })
      .filter((r) => r.totalSpend > 0 || r.totalCashback > 0);

    const rankedSpend = [...rows]
      .filter((r) => r.totalSpend > 0)
      .sort(
        (a, b) =>
          b.totalSpend - a.totalSpend ||
          b.totalCashback - a.totalCashback ||
          b.approvedOrderCount - a.approvedOrderCount ||
          (a.lastApprovedAt || 0) - (b.lastApprovedAt || 0) ||
          String(a.code || '').localeCompare(String(b.code || ''))
      );
    const rankedCashback = [...rows]
      .filter((r) => r.totalCashback > 0)
      .sort(
        (a, b) =>
          b.totalCashback - a.totalCashback ||
          b.totalSpend - a.totalSpend ||
          b.approvedOrderCount - a.approvedOrderCount ||
          (a.lastApprovedAt || 0) - (b.lastApprovedAt || 0) ||
          String(a.code || '').localeCompare(String(b.code || ''))
      );

    // Lightweight daily rank snapshots (stored in settings, max 7 days per period)
    const todayKey = getVietnamDateKey();
    const periodKey = seasonWindow?.activePeriod === 'season' ? `season_${seasonWindow.mode}` : 'all_time';
    const snaps = (db.settings.leaderboardSnapshots && typeof db.settings.leaderboardSnapshots === 'object')
      ? db.settings.leaderboardSnapshots
      : {};
    const periodSnaps = (snaps[periodKey] && typeof snaps[periodKey] === 'object') ? snaps[periodKey] : {};

    // Find latest snapshot strictly before today for rankDelta comparison
    const prevDates = Object.keys(periodSnaps).filter((d) => d < todayKey).sort();
    const prevSnap = prevDates.length > 0 ? periodSnaps[prevDates[prevDates.length - 1]] : null;

    // Record today's snapshot in-memory (persisted organically on next saveDb; prune > 7 days)
    const todaySpendRanks = {};
    rankedSpend.slice(0, 100).forEach((r, idx) => { todaySpendRanks[r.userId] = idx + 1; });
    const todayCashbackRanks = {};
    rankedCashback.slice(0, 100).forEach((r, idx) => { todayCashbackRanks[r.userId] = idx + 1; });

    periodSnaps[todayKey] = { spend: todaySpendRanks, cashback: todayCashbackRanks };
    const allDates = Object.keys(periodSnaps).sort();
    while (allDates.length > 7) {
      const oldest = allDates.shift();
      delete periodSnaps[oldest];
    }
    snaps[periodKey] = periodSnaps;
    db.settings.leaderboardSnapshots = snaps;

    const topCashbackUserId = rankedCashback[0]?.userId || null;

    rankedSpend.forEach((r, idx) => {
      const prevRank = prevSnap?.spend?.[r.userId];
      r.spendRankDelta = Number.isFinite(prevRank) ? prevRank - (idx + 1) : null;
      r.badges = computeUserBadges({
        totalSpend: r.totalSpend,
        totalCashback: r.totalCashback,
        approvedOrderCount: r.approvedOrderCount,
        vipTier: r.vipTier,
        isCashbackKing: r.userId === topCashbackUserId
      });
    });

    rankedCashback.forEach((r, idx) => {
      const prevRank = prevSnap?.cashback?.[r.userId];
      r.cashbackRankDelta = Number.isFinite(prevRank) ? prevRank - (idx + 1) : null;
      if (!r.badges) {
        r.badges = computeUserBadges({
          totalSpend: r.totalSpend,
          totalCashback: r.totalCashback,
          approvedOrderCount: r.approvedOrderCount,
          vipTier: r.vipTier,
          isCashbackKing: r.userId === topCashbackUserId
        });
      }
    });

    return { rankedSpend, rankedCashback };
  }

  app.get('/api/leaderboard', leaderboardLimiter, (req, res) => {
    const db = ensureDbLoaded();
    const now = Date.now();
    const currentVer = getCurrentDbVersion();
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const requestedPeriod = String(req.query?.period || 'season').trim().toLowerCase();
    const seasonWindow = resolveSeasonWindow(seasonCfg, requestedPeriod, now);
    const cacheKey = `${seasonWindow.mode}:${seasonWindow.activePeriod}:${getVietnamDateKey(now)}`;

    const forceFresh = process.env.NODE_ENV === 'test' || leaderboardCache.version !== currentVer || now > leaderboardCache.expiresAt;
    if (forceFresh) {
      leaderboardCache = {
        version: currentVer,
        expiresAt: now + LEADERBOARD_CACHE_TTL_MS,
        byPeriod: {}
      };
    }
    if (!leaderboardCache.byPeriod[cacheKey]) {
      leaderboardCache.byPeriod[cacheKey] = computeLeaderboardData(db, seasonWindow);
    }
    const { rankedSpend, rankedCashback } = leaderboardCache.byPeriod[cacheKey];

    const authUser = getAuthUser(req);
    const viewerId = authUser?.id || null;

    const toPublicEntry = (entry, idx, kind, rankedList = null, forSelf = false) => {
      const isSelf = Boolean(forSelf || (viewerId && entry.userId === viewerId));
      const maskAnon = Boolean(entry.leaderboardAnonymous && !isSelf);
      const maskAmt = Boolean(entry.leaderboardHideAmount && !isSelf);

      let aboveRank = null;
      let gapToAbove = null;
      let progressToAbove = null;
      if (Array.isArray(rankedList) && idx > 0) {
        const aboveEntry = rankedList[idx - 1];
        if (aboveEntry) {
          const aboveIsSelf = Boolean(viewerId && aboveEntry.userId === viewerId);
          const aboveMaskAmt = Boolean(aboveEntry.leaderboardHideAmount && !aboveIsSelf);
          if (!maskAmt && !aboveMaskAmt) {
            const aboveVal = Math.max(0, Number(kind === 'cashback' ? aboveEntry.totalCashback : aboveEntry.totalSpend) || 0);
            const myVal = Math.max(0, Number(kind === 'cashback' ? entry.totalCashback : entry.totalSpend) || 0);
            aboveRank = idx;
            gapToAbove = Math.max(0, Math.round(aboveVal - myVal));
            progressToAbove = aboveVal > 0
              ? Math.max(0, Math.min(100, Math.round((myVal / aboveVal) * 100)))
              : 100;
          }
        }
      }

      return {
        rank: idx + 1,
        code: maskAnon ? 'ANON' : entry.code,
        displayName: maskAnon ? 'Người dùng ẩn danh' : entry.displayName,
        avatarUrl: maskAnon ? '' : (entry.avatarUrl || ''),
        isAnonymous: Boolean(entry.leaderboardAnonymous),
        amountHidden: maskAmt,
        isSelf,
        vipTier: entry.vipTier,
        vipTierName: entry.vipTierName,
        vipTierIcon: entry.vipTierIcon,
        totalSpend: maskAmt ? null : entry.totalSpend,
        totalCashback: maskAmt ? null : entry.totalCashback,
        approvedOrderCount: entry.approvedOrderCount || 0,
        rankDelta: kind === 'cashback' ? (entry.cashbackRankDelta ?? null) : (entry.spendRankDelta ?? null),
        badges: Array.isArray(entry.badges) ? entry.badges : [],
        activeCosmetics: maskAnon ? null : (entry.activeCosmetics || null),
        aboveRank,
        gapToAbove,
        progressToAbove
      };
    };

    const topBySpend = rankedSpend.slice(0, 20).map((e, i) => toPublicEntry(e, i, 'spend', rankedSpend));
    const topByCashback = rankedCashback.slice(0, 20).map((e, i) => toPublicEntry(e, i, 'cashback', rankedCashback));

    const myPrivacyHidden = Boolean(authUser && authUser.hideFromLeaderboard);
    let myRankSpend = null;
    let myRankCashback = null;
    let myOverallSpend = 0;
    let myVipTier = null;
    if (authUser) {
      myOverallSpend = Math.max(0, Math.round(Number(authUser.totalApprovedSpend || 0)));
      const resolvedTier = resolveVipTier(myOverallSpend, db.settings);
      myVipTier = resolvedTier
        ? { code: resolvedTier.code, name: resolvedTier.name, icon: resolvedTier.icon, cashbackPercent: resolvedTier.cashbackPercent }
        : null;
    }
    if (authUser && !myPrivacyHidden) {
      const sIdx = rankedSpend.findIndex((r) => r.userId === authUser.id);
      const cIdx = rankedCashback.findIndex((r) => r.userId === authUser.id);
      if (sIdx >= 0) {
        myRankSpend = toPublicEntry(rankedSpend[sIdx], sIdx, 'spend', rankedSpend);
        const avgSpend = myRankSpend.approvedOrderCount > 0
          ? Math.round(myRankSpend.totalSpend / myRankSpend.approvedOrderCount)
          : 0;
        myRankSpend.avgOrderValue = avgSpend;
        if (sIdx > 0) {
          const above = rankedSpend[sIdx - 1];
          myRankSpend.nextRank = sIdx;
          myRankSpend.gapToNextRank = Math.max(0, Math.round(above.totalSpend - myRankSpend.totalSpend));
          myRankSpend.estimatedOrdersNeeded = avgSpend > 0 && myRankSpend.gapToNextRank > 0
            ? Math.max(1, Math.ceil(myRankSpend.gapToNextRank / avgSpend))
            : null;
        } else if (rankedSpend.length > 1) {
          const second = rankedSpend[1];
          myRankSpend.leadOverSecond = Math.max(0, Math.round(myRankSpend.totalSpend - second.totalSpend));
          myRankSpend.secondValue = second.totalSpend;
          myRankSpend.leadPercent = Math.min(95, Math.max(50, Math.round((myRankSpend.totalSpend / Math.max(1, myRankSpend.totalSpend + second.totalSpend)) * 100)));
        }
      }
      if (cIdx >= 0) {
        myRankCashback = toPublicEntry(rankedCashback[cIdx], cIdx, 'cashback', rankedCashback);
        const avgCb = myRankCashback.approvedOrderCount > 0
          ? Math.round(myRankCashback.totalCashback / myRankCashback.approvedOrderCount)
          : 0;
        myRankCashback.avgCashbackPerOrder = avgCb;
        if (cIdx > 0) {
          const above = rankedCashback[cIdx - 1];
          myRankCashback.nextRank = cIdx;
          myRankCashback.gapToNextRank = Math.max(0, Math.round(above.totalCashback - myRankCashback.totalCashback));
          myRankCashback.estimatedOrdersNeeded = avgCb > 0 && myRankCashback.gapToNextRank > 0
            ? Math.max(1, Math.ceil(myRankCashback.gapToNextRank / avgCb))
            : null;
        } else if (rankedCashback.length > 1) {
          const second = rankedCashback[1];
          myRankCashback.leadOverSecond = Math.max(0, Math.round(myRankCashback.totalCashback - second.totalCashback));
          myRankCashback.secondValue = second.totalCashback;
          myRankCashback.leadPercent = Math.min(95, Math.max(50, Math.round((myRankCashback.totalCashback / Math.max(1, myRankCashback.totalCashback + second.totalCashback)) * 100)));
        }
      }
    }

    const myShareStats = authUser && authUser.code && db.settings.leaderboardShareStats
      ? (db.settings.leaderboardShareStats[String(authUser.code).toUpperCase()] || { clicks: 0, registrations: 0 })
      : { clicks: 0, registrations: 0 };

    return res.json({
      topBySpend,
      topByCashback,
      myRankSpend,
      myRankCashback,
      myPrivacyHidden,
      myOverallSpend,
      myVipTier,
      myShareStats,
      totalParticipants: Math.max(rankedSpend.length, rankedCashback.length),
      season: {
        mode: seasonWindow.mode,
        activePeriod: seasonWindow.activePeriod,
        seasonName: seasonWindow.seasonName,
        label: seasonWindow.label,
        showAllTimeTab: seasonWindow.showAllTimeTab,
        daysRemaining: seasonWindow.daysRemaining
      },
      rewards: getNormalizedLeaderboardRewards(db.settings),
      configV2: getNormalizedLeaderboardConfigV2(db.settings),
      vipTiers: getNormalizedVipTiers(db.settings)
    });
  });

  // Smart Leaderboard Notifications (Item 9): Overtake, Near Rank & Near VIP Tier (80-99%)
  // Respects Quiet Hours (22:00 - 06:59 UTC+7), daily dedupeKey cap (max 2/day), & anonymous privacy.
  function triggerLeaderboardRankNotifications(approvedUserId) {
    if (!approvedUserId) return;
    const nowMs = Date.now();
    const vnDate = new Date(nowMs + VN_OFFSET_MS);
    const vnHour = vnDate.getUTCHours();
    if (vnHour >= 22 || vnHour < 7) return; // Quiet hours 22:00 - 06:59 VN

    const db = ensureDbLoaded();
    const todayKey = getVietnamDateKey(nowMs);
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const seasonWindow = resolveSeasonWindow(seasonCfg, seasonCfg.mode || 'all_time', nowMs);
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);

    const userById = new Map((db.users || []).map((u) => [u.id, u]));
    const actor = userById.get(approvedUserId);
    if (!actor || actor.isDeleted || actor.accountLocked || actor.role === 'admin') return;

    const actorPublicName = actor.leaderboardAnonymous
      ? 'Một thành viên ẩn danh'
      : maskLeaderboardDisplay(actor);

    // 1. Check Near Next Rank & Overtake on Spend and Cashback
    const checkBoard = (ranked, tabKey, metricKey) => {
      const idx = ranked.findIndex((r) => r.userId === approvedUserId);
      if (idx < 0) return;
      const myEntry = ranked[idx];

      // 1a. Sắp lên hạng (within 15% or <= 100.000đ of person above)
      if (idx > 0 && !actor.lbNotifyDisabled) {
        const above = ranked[idx - 1];
        const gap = Math.max(0, Math.round(above[metricKey] - myEntry[metricKey]));
        const threshold = Math.max(100000, Math.round(above[metricKey] * 0.15));
        if (gap > 0 && gap <= threshold) {
          const boardName = tabKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
          void createNotification({
            userId: actor.id,
            type: 'lb_near_rank',
            title: `Sắp lên hạng #${idx} ${boardName}!`,
            message: `Bạn chỉ còn ${gap.toLocaleString('vi-VN')}đ để lên hạng #${idx} bảng ${boardName}.`,
            dedupeKey: `lb_near_rank:${actor.id}:${todayKey}`,
            metadata: { targetView: 'leaderboard', lbTab: tabKey, targetRank: idx, gap }
          }).catch(() => {});
        }
      }

      // 1b. Bị vượt hạng (only notify user right below if actor actually overtook them vs previous rank)
      if (idx + 1 < ranked.length) {
        const overtaken = ranked[idx + 1];
        const targetUser = userById.get(overtaken.userId);
        const actorImproved = Number.isFinite(myEntry[tabKey === 'cashback' ? 'cashbackRankDelta' : 'spendRankDelta'])
          ? myEntry[tabKey === 'cashback' ? 'cashbackRankDelta' : 'spendRankDelta'] > 0
          : false;
        const targetDropped = Number.isFinite(overtaken[tabKey === 'cashback' ? 'cashbackRankDelta' : 'spendRankDelta'])
          ? overtaken[tabKey === 'cashback' ? 'cashbackRankDelta' : 'spendRankDelta'] < 0
          : false;
        if (targetUser && (actorImproved || targetDropped) && !targetUser.lbNotifyDisabled && !targetUser.isDeleted) {
          const gapBack = Math.max(0, Math.round(myEntry[metricKey] - overtaken[metricKey]));
          const boardName = tabKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
          if (gapBack > 0) {
            void createNotification({
              userId: targetUser.id,
              type: 'lb_overtaken',
              title: `${actorPublicName} vừa vượt bạn trên BXH!`,
              message: `Chỉ cần ${gapBack.toLocaleString('vi-VN')}đ để lấy lại hạng #${idx + 1} bảng ${boardName}.`,
              dedupeKey: `lb_overtaken:${targetUser.id}:${todayKey}`,
              metadata: { targetView: 'leaderboard', lbTab: tabKey, targetRank: idx + 1, gap: gapBack }
            }).catch(() => {});
          }
        }
      }
    };

    checkBoard(rankedSpend, 'spend', 'totalSpend');
    checkBoard(rankedCashback, 'cashback', 'totalCashback');

    // 2. Sắp lên cấp huy hiệu VIP (80% - 99% of next tier threshold)
    if (!actor.lbNotifyDisabled) {
      const tiers = getNormalizedVipTiers(db.settings);
      const spend = Math.max(0, Math.round(Number(actor.totalApprovedSpend || 0)));
      let currIdx = 0;
      for (let i = 0; i < tiers.length; i += 1) {
        if (spend >= Number(tiers[i].minSpend || 0)) currIdx = i;
      }
      const nextTier = tiers[currIdx + 1];
      if (nextTier && nextTier.minSpend > 0) {
        const ratio = spend / nextTier.minSpend;
        if (ratio >= 0.8 && ratio < 1) {
          const remain = Math.max(1, Math.round(nextTier.minSpend - spend));
          const shortName = String(nextTier.name || '').replace(/^Thành viên\s+/i, '');
          void createNotification({
            userId: actor.id,
            type: 'lb_near_vip',
            title: `Sắp lên hạng ${shortName} (${nextTier.cashbackPercent}%)!`,
            message: `Chỉ còn ${remain.toLocaleString('vi-VN')}đ đơn duyệt nữa là bạn chạm mốc hạng ${shortName}.`,
            dedupeKey: `lb_near_vip:${actor.id}:${nextTier.code}:${todayKey}`,
            metadata: { targetView: 'leaderboard', lbTab: 'spend', nextTier: nextTier.code, remain }
          }).catch(() => {});
        }
      }
    }
  }
  leaderboardRankNotifyHook = triggerLeaderboardRankNotifications;

  // 4.1. User Referral Network & Bounty Stats (10.000đ on referee 1st approved order)
  app.get('/api/user/referrals', (req, res) => {
    logger.logEnter('GET /api/user/referrals');
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }

    const db = ensureDbLoaded();
    recalculateUserWallet(user.id);

    const bountyAmount = Math.max(0, Math.round(Number(db.settings.referralBountyAmount ?? 10000)));
    const userCodeUpper = String(user.code || '').toUpperCase();

    const refereeUsers = db.users.filter(
      (u) => u.referredBy && String(u.referredBy).toUpperCase() === userCodeUpper && u.id !== user.id
    );

    let completedFriends = 0;
    let pendingFriends = 0;
    let totalBountyEarned = 0;

    const friends = refereeUsers
      .map((r) => {
        const refereeOrders = db.orders.filter(
          (o) =>
            (o.userId === r.id ||
              (o.userCode && String(o.userCode).toUpperCase() === String(r.code).toUpperCase())) &&
            o.status === 'approved'
        );
        const isCompleted = refereeOrders.length > 0;
        if (isCompleted) {
          completedFriends++;
          totalBountyEarned += bountyAmount;
        } else {
          pendingFriends++;
        }

        const maskedPhone =
          r.phone && r.phone.length >= 7
            ? `${r.phone.slice(0, 3)}***${r.phone.slice(-3)}`
            : r.phone || r.code;

        return {
          id: r.id,
          code: r.code,
          maskedPhone,
          name: r.name ? (r.name.length > 3 ? r.name.slice(0, 1) + '***' : r.name) : 'Bạn mới',
          createdAt: r.createdAt,
          status: isCompleted ? 'completed' : 'pending',
          orderCount: refereeOrders.length,
          bonusEarned: isCompleted ? bountyAmount : 0
        };
      })
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    logger.logLeave('GET /api/user/referrals', {
      userCode: user.code,
      totalFriends: refereeUsers.length,
      completedFriends,
      totalBountyEarned
    });

    return res.json({
      referrals: friends,
      referralCount: refereeUsers.length,
      referralBountyAmount: bountyAmount,
      completedFriends,
      pendingFriends,
      totalBountyEarned,
      referralCode: user.code,
      bountyAmount,
      friends,
      stats: {
        totalFriends: refereeUsers.length,
        completedFriends,
        pendingFriends,
        totalBountyEarned
      }
    });
  });

  const profileLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyPrefix: 'profile',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `user:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
  // 5. Update User Profile / Bank Info (Requires password verification if changing bankAccount or bankName)
  app.post('/api/user/profile', profileLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/user/profile');
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Chưa đăng nhập.' });

    const { name, email, bankName, bankAccount, bankOwner, currentPassword, password } = req.body || {};
    const newAcc = bankAccount !== undefined ? String(bankAccount).trim() : undefined;
    const newBank = bankName !== undefined ? String(bankName).trim() : undefined;
    const newEmail = email !== undefined ? String(email).trim().toLowerCase().slice(0, 80) : undefined;

    const isAccChanged = newAcc !== undefined && newAcc !== (user.bankAccount || '');
    const isBankChanged = newBank !== undefined && newBank !== (user.bankName || '');
    const isEmailChanged = newEmail !== undefined && newEmail !== String(user.email || '').trim().toLowerCase();

    if (isAccChanged || isBankChanged || isEmailChanged) {
      const pwd = password || currentPassword;
      if (!pwd || !(await verifyPasswordAsync(pwd, user.passwordHash))) {
        return res.status(400).json({
          error: 'Vui lòng nhập đúng mật khẩu hiện tại khi thay đổi thông tin ngân hàng hoặc Email.'
        });
      }
    }

    const db = ensureDbLoaded();
    if (newEmail !== undefined) {
      if (newEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) {
        return res.status(400).json({ error: 'Địa chỉ Email không hợp lệ.' });
      }
      if (newEmail) {
        const dupEmail = db.users.find(
          (u) => u.id !== user.id && u.email && String(u.email).trim().toLowerCase() === newEmail
        );
        if (dupEmail) {
          return res.status(400).json({ error: 'Địa chỉ Email này đã được sử dụng bởi tài khoản khác.' });
        }
      }
      user.email = newEmail;
    }

    if (name !== undefined) {
      const cleanName = String(name).trim().slice(0, 60);
      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Vui lòng nhập Họ và tên hợp lệ (tối thiểu 2 ký tự).' });
      }
      user.name = cleanName;
    }
    if (newBank !== undefined) user.bankName = newBank.slice(0, 40);
    if (newAcc !== undefined) user.bankAccount = newAcc.replace(/\s+/g, '').slice(0, 30);
    if (bankOwner !== undefined) {
      user.bankOwner = String(bankOwner).trim().toUpperCase().slice(0, 60);
    }

    await saveDb(db);
    logger.logLeave('POST /api/user/profile', { userCode: user.code });
    return res.json({ user: sanitizeUser(user) });
  }));

  const leaderboardPrivacyLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 60,
    keyPrefix: 'lb-privacy',
    failClosed: false,
    message: 'Bạn đang thao tác cài đặt quá nhanh. Vui lòng thử lại sau ít phút.'
  });

  // 5.0a. User Leaderboard Privacy Settings (1-tap toggles, no password required)
  app.post('/api/user/leaderboard-privacy', leaderboardPrivacyLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/user/leaderboard-privacy');
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Chưa đăng nhập.' });
    const db = ensureDbLoaded();
    const body = req.body || {};
    if (body.hideFromLeaderboard !== undefined) {
      user.hideFromLeaderboard = Boolean(body.hideFromLeaderboard);
    }
    if (body.leaderboardAnonymous !== undefined) {
      user.leaderboardAnonymous = Boolean(body.leaderboardAnonymous);
    }
    if (body.leaderboardHideAmount !== undefined) {
      user.leaderboardHideAmount = Boolean(body.leaderboardHideAmount);
    }
    if (body.lbNotifyDisabled !== undefined) {
      user.lbNotifyDisabled = Boolean(body.lbNotifyDisabled);
    }
    leaderboardCache.version = -1;
    await saveDb(db);
    logger.logLeave('POST /api/user/leaderboard-privacy', {
      userCode: user.code,
      hideFromLeaderboard: user.hideFromLeaderboard,
      leaderboardAnonymous: user.leaderboardAnonymous,
      leaderboardHideAmount: user.leaderboardHideAmount
    });
    return res.json({ status: 'ok', user: sanitizeUser(user) });
  }));

  // 5.0a2. Track Leaderboard Share Deep Link Hit (Item 10 attribution)
  app.post('/api/referral/track-share-hit', leaderboardLimiter, asyncHandler(async (req, res) => {
    const rawRef = String(req.body?.ref || '').trim().toUpperCase().slice(0, 24);
    if (!rawRef) return res.json({ status: 'ok' });
    const db = ensureDbLoaded();
    const exists = (db.users || []).some((u) => !u.isDeleted && String(u.code || '').toUpperCase() === rawRef);
    if (!exists) return res.json({ status: 'ok' });
    if (!db.settings.leaderboardShareStats || typeof db.settings.leaderboardShareStats !== 'object') {
      db.settings.leaderboardShareStats = {};
    }
    const prev = db.settings.leaderboardShareStats[rawRef] || { clicks: 0, registrations: 0 };
    db.settings.leaderboardShareStats[rawRef] = {
      clicks: Number(prev.clicks || 0) + 1,
      registrations: Number(prev.registrations || 0)
    };
    return res.json({ status: 'ok' });
  }));

  // 5.0b. Upload User Avatar (Authenticated user only, updates own avatar, real magic-byte MIME validation)
  const avatarUploadLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 15,
    keyPrefix: 'avatar-upload',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `user:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
  const avatarRawParser = express.raw({
    type: ['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream'],
    limit: '2mb'
  });

  app.post(
    '/api/user/avatar',
    avatarUploadLimiter,
    (req, res, next) => {
      const user = getAuthUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Vui lòng đăng nhập để thay đổi ảnh đại diện.' });
      }
      return avatarRawParser(req, res, (err) => {
        if (err) {
          if (err.type === 'entity.too.large' || err.status === 413) {
            return res.status(413).json({ error: 'Ảnh vượt quá dung lượng cho phép (tối đa 2 MB sau khi nén).' });
          }
          return res.status(400).json({ error: 'Không thể đọc dữ liệu ảnh tải lên.' });
        }
        return next();
      });
    },
    asyncHandler(async (req, res) => {
      logger.logEnter('POST /api/user/avatar');
      const user = getAuthUser(req);
      if (!user) {
        return res.status(401).json({ error: 'Vui lòng đăng nhập để thay đổi ảnh đại diện.' });
      }

      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const check = validateAvatarBuffer(buffer);
      if (!check.ok) {
        logger.warning('POST /api/user/avatar', 'Rejected invalid avatar upload', {
          userId: user.id,
          status: check.status,
          bytes: buffer.length
        });
        return res.status(check.status).json({ error: check.error });
      }

      const db = ensureDbLoaded();
      const dbUser = db.users.find((u) => u.id === user.id && !u.isDeleted);
      if (!dbUser) {
        return res.status(404).json({ error: 'Không tìm thấy tài khoản.' });
      }

      const previousAvatarUrl = dbUser.avatarUrl || '';
      const saved = await saveAvatar(dbUser.id, buffer, check.mimeType);
      dbUser.avatarUrl = saved.avatarUrl;

      try {
        await saveDb(db);
        leaderboardCache.version = -1;
      } catch (dbErr) {
        // Roll back newly saved avatar object if DB persistence fails
        await deleteAvatar(saved.avatarUrl, dbUser.id);
        throw dbErr;
      }

      // Clean up previous avatar and any historical orphan rows after DB save succeeds
      if (previousAvatarUrl && previousAvatarUrl !== saved.avatarUrl) {
        await deleteAvatar(previousAvatarUrl, dbUser.id);
      }
      await cleanupOrphanAvatars(dbUser.id, saved.avatarId);

      logger.logLeave('POST /api/user/avatar', {
        userCode: dbUser.code,
        driver: saved.driver,
        mimeType: check.mimeType,
        bytes: buffer.length
      });
      return res.json({
        user: sanitizeUser(dbUser),
        avatarUrl: dbUser.avatarUrl
      });
    })
  );

  // Serve stored avatar binary with immutable caching and strict nosniff header
  app.get('/api/avatars/:avatarId', asyncHandler(async (req, res) => {
    const avatarId = String(req.params.avatarId || '').trim();
    const record = await getAvatar(avatarId);
    if (!record) {
      return res.status(404).json({ error: 'Không tìm thấy ảnh đại diện.' });
    }
    res.setHeader('Content-Type', record.mimeType);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    return res.send(record.data);
  }));

  // 5.1. Change User Password (Verifies current password, rotates tokenVersion & refreshes session cookie)
  const passwordChangeLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 5,
    keyPrefix: 'pwd-change',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `user:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
  app.post('/api/user/change-password', passwordChangeLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/user/change-password');
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });

    const { currentPassword, newPassword } = req.body || {};
    const currPwd = String(currentPassword || '');
    const nextPwd = String(newPassword || '');

    if (!currPwd || !nextPwd) {
      return res.status(400).json({ error: 'Vui lòng nhập đầy đủ mật khẩu hiện tại và mật khẩu mới.' });
    }
    if (nextPwd.length < 6 || nextPwd.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }
    if (!(await verifyPasswordAsync(currPwd, user.passwordHash))) {
      return res.status(400).json({ error: 'Mật khẩu hiện tại không chính xác.' });
    }
    if (currPwd === nextPwd) {
      return res.status(400).json({ error: 'Mật khẩu mới phải khác mật khẩu hiện tại.' });
    }

    user.passwordHash = await hashPasswordAsync(nextPwd);

    const db = ensureDbLoaded();
    await saveDb(db);
    await revokeUserSessions(user.id);

    const freshUser = ensureDbLoaded().users.find((u) => u.id === user.id) || user;
    const token = createToken(freshUser);
    const refreshSession = await createRefreshSession(freshUser, { userAgent: req.headers['user-agent'] });
    setAuthCookie(res, token, refreshSession.policy.accessTtlSec);
    setRefreshCookie(res, refreshSession.rawRefreshToken, refreshSession.policy.idleTtlSec);
    logger.logLeave('POST /api/user/change-password', { userCode: freshUser.code, tokenVersion: freshUser.tokenVersion });
    return res.json({
      message: 'Đổi mật khẩu thành công! Các phiên đăng nhập cũ trên thiết bị khác đã được đăng xuất.',
      user: sanitizeUser(freshUser)
    });
  }));

  // 6. User Manual Order Submission — Retired (Orders sync automatically from Shopee/TikTok Affiliate reports)
  const submitOrderLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyPrefix: 'submit-order',
    failClosed: false,
    keyGenerator(req) {
      const user = getAuthUser(req);
      return user ? `user:${user.id}` : `ip:${getClientIp(req)}`;
    }
  });
  app.post('/api/user/submit-order', submitOrderLimiter, (req, res) => {
    logger.logEnter('POST /api/user/submit-order');
    logger.logLeave('POST /api/user/submit-order', { status: 410, retired: true });
    return res.status(410).json({
      error: 'Tính năng nhập mã đơn thủ công đã ngừng hỗ trợ. Đơn hàng đặt qua liên kết hoàn tiền sẽ được hệ thống tự động đồng bộ sau 12h–24h.'
    });
  });

  // 7. User Request Withdrawal (Atomic per-user lock + Postgres FOR UPDATE transaction)
  app.post('/api/user/withdraw', withdrawLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/user/withdraw');
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });

    const db = ensureDbLoaded();
    const { amount, method, bankName, bankAccount, bankOwner, currentPassword } = req.body || {};
    const rawAmt = Number(amount);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      return res.status(400).json({ error: 'Số tiền rút không hợp lệ, vui lòng nhập số nguyên dương lớn hơn 0.' });
    }
    const numAmount = Math.round(rawAmt);
    const minWithdraw = Number(db.settings.minWithdrawAmount || 50000);
    if (numAmount < minWithdraw) {
      return res.status(400).json({ error: `Số tiền rút tối thiểu là ${minWithdraw.toLocaleString('vi-VN')}đ.` });
    }

    const cleanAcc = String(bankAccount || '').replace(/\s+/g, '').slice(0, 30);
    const cleanOwner = String(bankOwner || '').trim().toUpperCase().slice(0, 60);
    const validMethod = method === 'momo' ? 'momo' : 'bank';
    const cleanBank = String(bankName || (validMethod === 'momo' ? 'MoMo' : '')).trim().slice(0, 40);

    if (!cleanAcc || cleanAcc.length < 4 || !cleanOwner || cleanOwner.length < 2 || !cleanBank) {
      return res.status(400).json({
        error: 'Vui lòng điền đầy đủ và chính xác Tên ngân hàng, Số tài khoản (tối thiểu 4 ký tự) và Tên chủ tài khoản.'
      });
    }

    // Security check: if user already had a different bank/account saved OR has no bank account saved yet,
    // require password verification to bind or alter payout coordinates
    if (!user.bankAccount || user.bankAccount !== cleanAcc || (user.bankName && user.bankName !== cleanBank)) {
      if (!currentPassword || !(await verifyPasswordAsync(currentPassword, user.passwordHash))) {
        return res.status(403).json({
          error: 'Vui lòng nhập mật khẩu đăng nhập để xác nhận thông tin nhận tiền rút.'
        });
      }
    }

    const rawIdempotencyKey = req.headers['idempotency-key'] || req.headers['Idempotency-Key'];
    const idempotencyKey = rawIdempotencyKey ? String(rawIdempotencyKey).trim() : null;

    try {
      const result = await executeAtomicWithdrawal({
        userId: user.id,
        amount: numAmount,
        method: validMethod,
        bankName: cleanBank,
        bankAccount: cleanAcc,
        bankOwner: cleanOwner,
        minWithdraw,
        idempotencyKey
      });
      logger.logLeave('POST /api/user/withdraw', { amount: numAmount, userCode: user.code });
      return res.json(result);
    } catch (err) {
      logger.warning('POST /api/user/withdraw', 'Withdrawal rejected', {
        userCode: user.code,
        error: err.message
      });
      return res.status(400).json({ error: err.message });
    }
  }));

  // 7.5. Instant Product Preview (Safe Resolve + GraphQL productOfferV2 metadata + Cashback estimate)
  const previewLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'preview',
    failClosed: true
  });
  app.post('/api/preview', previewLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/preview');
    try {
      const { url } = req.body || {};
      if (!url || typeof url !== 'string' || !url.trim() || url.length > 2000) {
        return res.status(400).json({ found: false, error: 'Vui lòng cung cấp link sản phẩm hợp lệ.' });
      }

      const extracted = extractUrlsFromText(url);
      const targetUrl = extracted[0] || url.trim();

      // SSRF & Domain Whitelist resolution with concurrency limit
      let resolvedUrl = targetUrl;
      let htmlSnippet = '';
      const releaseResolveSlot = await acquireResolveSlot();
      try {
        const resolved = await safeResolve(targetUrl, 4);
        resolvedUrl = resolved.resolvedUrl;
        htmlSnippet = resolved.htmlSnippet;
      } catch (err) {
        logger.warning('POST /api/preview', 'Resolve error', { error: err.message });
        return res.status(400).json({ found: false, error: err.message });
      } finally {
        releaseResolveSlot();
      }

      const platform = detectPlatform(resolvedUrl);
      if (platform !== 'shopee' && platform !== 'tiktok') {
        return res.status(400).json({
          found: false,
          error: 'Chỉ hỗ trợ xem trước sản phẩm Shopee và TikTok Shop.'
        });
      }

      const db = ensureDbLoaded();
      const s = db.settings;
      const cbPct = Number(s.cashbackPercent || 70);
      const taxRate = Number(s.taxDeductPercent ?? 10);

      if (platform === 'shopee') {
        const cleanInfo = cleanShopeeUrl(resolvedUrl, htmlSnippet);
        const appId = s.shopeeAppId || process.env.SHOPEE_APP_ID || '';
        const appSecret = s.shopeeAppSecret || process.env.SHOPEE_APP_SECRET || '';
        const addlivetagKey = (s.addlivetagApiKey || process.env.ADDLIVETAG_API_KEY || DEFAULT_ADDLIVETAG_API_KEY).trim();

        let productMeta = null;
        // Priority 1: Official Shopee Open API if credentials configured
        if (cleanInfo.itemId && appId && appSecret) {
          productMeta = await fetchShopeeProductOffer(
            cleanInfo.itemId,
            appId,
            appSecret,
            cleanInfo.shopId
          );
        }

        // Priority 2: AddLiveTag Data API (via user's provided API key or system default)
        if (!productMeta && addlivetagKey) {
          productMeta = await fetchAddlivetagProductData({
            platform: 'shopee',
            itemId: cleanInfo.itemId,
            url: cleanInfo.cleanUrl || resolvedUrl,
            apiKey: addlivetagKey
          });
        }

        if (productMeta) {
          const price = Number(productMeta.price || productMeta.priceMin || 0);
          const commRate = Number(productMeta.commissionRate || 0);
          const grossCommission =
            productMeta.commission > 0
              ? Number(productMeta.commission)
              : (price * commRate) / 100;
          const split = calculateCommissionSplit(grossCommission, cbPct, taxRate);

          logger.logLeave('POST /api/preview', {
            platform: 'shopee',
            hasOffer: Boolean(grossCommission || commRate),
            source: productMeta.dataSource || 'openapi'
          });
          const title = productMeta.productName || 'Đang cập nhật thông tin sản phẩm';
          return res.json({
            found: true,
            platform: 'shopee',
            hasOffer: Boolean(grossCommission || commRate),
            productName: title,
            title,
            imageUrl: productMeta.imageUrl || '',
            price,
            priceMin: productMeta.priceMin || price,
            priceMax: productMeta.priceMax || price,
            commissionRate: commRate,
            estimatedCashback: split.userCashbackAmount,
            shopName: productMeta.shopName || '',
            ratingStar: productMeta.ratingStar || 5,
            sales: productMeta.sales || 0,
            cashbackPercent: cbPct,
            cleanUrl: cleanInfo.cleanUrl,
            dataSource: productMeta.dataSource || 'shopee'
          });
        }

        logger.logLeave('POST /api/preview', { platform: 'shopee', hasOffer: false });
        const safeTitle =
          cleanInfo.titleHint && !cleanInfo.titleHint.startsWith('Sản phẩm Shopee #')
            ? cleanInfo.titleHint
            : 'Đang cập nhật thông tin sản phẩm';
        return res.json({
          found: true,
          platform: 'shopee',
          hasOffer: false,
          productName: safeTitle,
          title: safeTitle,
          imageUrl: '',
          price: 0,
          estimatedCashback: 0,
          cashbackPercent: cbPct,
          note: `Mức hoàn tùy đơn hàng (hoàn ${cbPct}% hoa hồng sàn khi đơn thành công)`,
          cleanUrl: cleanInfo.cleanUrl
        });
      }

      if (platform === 'tiktok') {
        const cleanInfo = cleanTikTokUrl(resolvedUrl, htmlSnippet);
        if (!cleanInfo.productId || cleanInfo.linkType === 'content') {
          logger.logLeave('POST /api/preview', { platform: 'tiktok', isVideoLink: true });
          return res.json({
            found: false,
            isVideoLink: true,
            platform: 'tiktok',
            error: TIKTOK_VIDEO_LINK_ERROR
          });
        }

        const accesstradeApiKey = (
          process.env.ACCESSTRADE_API_KEY ||
          s.accesstradeApiKey ||
          ''
        ).trim();
        const tiktokDeepLinkTemplate = (
          process.env.TIKTOK_DEEPLINK_TEMPLATE ||
          s.tiktokDeepLinkTemplate ||
          'https://go.isclix.com/deep_link/v6/7110811489339796158/6648523843406889655?sub4=oneatweb'
        ).trim();

        let productMeta = null;
        try {
          productMeta = await fetchTikTokAccessTradePreview(
            cleanInfo.cleanUrl,
            cleanInfo.productId,
            { accesstradeApiKey, tiktokDeepLinkTemplate }
          );
        } catch (atErr) {
          const userMsg = mapAccessTradeTikTokError(atErr);
          logger.warning('POST /api/preview', 'TikTok AccessTrade v2 preview failed', {
            productId: cleanInfo.productId,
            error: atErr.message
          });
          return res.json({
            found: false,
            platform: 'tiktok',
            error: userMsg
          });
        }

        const price = Number(productMeta.price || 0);
        const commRate = Number(productMeta.commissionRate || 0);
        const grossCommission =
          productMeta.commission > 0
            ? Number(productMeta.commission)
            : (price * commRate) / 100;
        const split = calculateCommissionSplit(grossCommission, cbPct, taxRate);

        logger.logLeave('POST /api/preview', {
          platform: 'tiktok',
          hasOffer: Boolean(grossCommission || commRate),
          source: 'accesstrade_v2'
        });
        const title = productMeta.productName || cleanInfo.titleHint || 'Sản phẩm TikTok Shop';
        return res.json({
          found: true,
          platform: 'tiktok',
          hasOffer: Boolean(grossCommission || commRate),
          productName: title,
          title,
          imageUrl: productMeta.imageUrl || cleanInfo.imageUrl || '',
          price,
          commissionRate: commRate,
          estimatedCashback: split.userCashbackAmount,
          shopName: '',
          cashbackPercent: cbPct,
          cleanUrl: cleanInfo.cleanUrl,
          dataSource: 'accesstrade_v2'
        });
      }
    } catch (err) {
      logger.error('POST /api/preview', 'Preview error', { error: err.message });
      return res.status(500).json({ found: false, error: 'Đã có lỗi xảy ra trên hệ thống.' });
    }
  }));

  // Diagnostic route for testing Shopee productOfferV2 directly (Admin only)
  app.get('/api/test-shopee-offer', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/test-shopee-offer');
    const { itemId, shopId } = req.query || {};
    if (!itemId || typeof itemId !== 'string' || !itemId.trim()) {
      return res.status(400).json({ error: 'Vui lòng cung cấp tham số itemId hợp lệ.' });
    }
    const cleanItemId = itemId.trim();
    const cleanShopId = shopId ? String(shopId).trim() : '';

    const db = ensureDbLoaded();
    const s = db.settings;
    const appId = s.shopeeAppId || process.env.SHOPEE_APP_ID || '';
    const appSecret = s.shopeeAppSecret || process.env.SHOPEE_APP_SECRET || '';
    const addlivetagKey = (s.addlivetagApiKey || process.env.ADDLIVETAG_API_KEY || '').trim();

    const hasAppId = Boolean(appId);
    const hasAppSecret = Boolean(appSecret);
    const hasAddlivetagKey = Boolean(addlivetagKey);

    let openApiResult = null;
    let openApiError = null;
    if (hasAppId && hasAppSecret) {
      try {
        openApiResult = await fetchShopeeProductOffer(cleanItemId, appId, appSecret, cleanShopId);
      } catch (err) {
        openApiError = 'Không thể kết nối hoặc truy vấn Shopee Open API.';
      }
    }

    let addlivetagResult = null;
    let addlivetagError = null;
    if (hasAddlivetagKey) {
      try {
        addlivetagResult = await fetchAddlivetagProductData({
          platform: 'shopee',
          itemId: cleanItemId,
          apiKey: addlivetagKey
        });
      } catch (err) {
        addlivetagError = 'Không thể kết nối hoặc truy vấn AddLiveTag API.';
      }
    }

    logger.logLeave('GET /api/test-shopee-offer', {
      hasOpenApi: Boolean(openApiResult),
      hasAddlivetag: Boolean(addlivetagResult)
    });

    return res.json({
      ok: Boolean(openApiResult || addlivetagResult),
      hasAppId,
      hasAppSecret,
      hasAddlivetagKey,
      openApi: {
        status: openApiResult
          ? 'found'
          : hasAppId && hasAppSecret
          ? 'not_found'
          : 'no_credentials',
        meta: openApiResult,
        error: openApiError
      },
      addlivetag: {
        status: addlivetagResult ? 'found' : 'not_found',
        meta: addlivetagResult,
        error: addlivetagError
      },
      testedItem: { itemId, shopId }
    });
  }));

  // 8. Convert Link (Generates opaque random click_id -> maps to userId in db.clicks)
  app.post('/api/convert', guardExpectedSession, convertIpLimiter, convertLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/convert');
    try {
      const { text } = req.body || {};
      if (!text || typeof text !== 'string' || !text.trim() || text.length > 4000) {
        return res.status(400).json({
          error: 'Vui lòng dán link sản phẩm hợp lệ (tối đa 4000 ký tự).'
        });
      }

      const db = ensureDbLoaded();
      const s = db.settings;
      const authUser = getAuthUser(req);

      const DEFAULT_TIKTOK_DEEPLINK =
        'https://go.isclix.com/deep_link/v6/7110811489339796158/6648523843406889655?sub4=oneatweb';

      const effectiveConfig = {
        shopeeMode: process.env.SHOPEE_MODE || s.shopeeMode || 'an_redir',
        shopeeAffiliateId: process.env.SHOPEE_AFFILIATE_ID || s.shopeeAffiliateId || '17346310715',
        shopeeAppId: process.env.SHOPEE_APP_ID || s.shopeeAppId || '',
        shopeeAppSecret: process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret || '',
        tiktokMode:
          process.env.TIKTOK_MODE ||
          (s.tiktokMode === 'clean_extract' ? 'deeplink' : s.tiktokMode) ||
          'deeplink',
        tiktokAppKey: process.env.TIKTOK_APP_KEY || s.tiktokAppKey || '',
        tiktokAppSecret: process.env.TIKTOK_APP_SECRET || s.tiktokAppSecret || '',
        tiktokAccessToken: process.env.TIKTOK_ACCESS_TOKEN || s.tiktokAccessToken || '',
        tiktokDeepLinkTemplate:
          process.env.TIKTOK_DEEPLINK_TEMPLATE ||
          s.tiktokDeepLinkTemplate ||
          DEFAULT_TIKTOK_DEEPLINK,
        accesstradeApiKey: (
          process.env.ACCESSTRADE_API_KEY ||
          s.accesstradeApiKey ||
          ''
        ).trim(),
        addlivetagApiKey: (
          s.addlivetagApiKey ||
          process.env.ADDLIVETAG_API_KEY ||
          DEFAULT_ADDLIVETAG_API_KEY
        ).trim(),
        shortenerProvider: s.shortenerProvider || 'none'
      };

      const result = await convertTextLinks(text, effectiveConfig);
      const cashbackPercent = resolveUserCashbackRate(authUser, s);
      const taxDeductPercent = Number(s.taxDeductPercent ?? 10);

      const newClicks = [];
      for (const item of result.items) {
        item.cashbackPercent = cashbackPercent;
        // Never leak affiliateUrl + user sub_id to third-party QR image servers
        item.qrUrl = null;

        if (item.commission > 0 || (item.price > 0 && item.commissionRate > 0)) {
          const estGross =
            item.commission > 0
              ? Number(item.commission)
              : Math.round((item.price * item.commissionRate) / 100);
          const estSplit = calculateCommissionSplit(estGross, cashbackPercent, taxDeductPercent);
          item.estimatedCashback = estSplit.userCashbackAmount;
        } else {
          item.estimatedCashback = 0;
        }

        if (item.status === 'success' && item.clickId) {
          if (!Array.isArray(db.clicks)) {
            db.clicks = [];
          }
          const clickRecord = {
            clickId: item.clickId,
            userId: authUser ? authUser.id : null,
            userCode: authUser ? authUser.code : 'GUEST',
            platform: item.platform,
            source: 'direct_convert',
            originalUrl: item.originalUrl,
            cleanUrl: item.cleanUrl,
            productId: item.productId || null,
            affiliateUrl: item.affiliateUrl,
            createdAt: new Date().toISOString()
          };
          newClicks.push(clickRecord);
          void recordServerAffiliateClick({
            req,
            authUser,
            platform: item.platform,
            productId: item.productId || null,
            productName: item.productName || '',
            sourceSurface: 'direct_convert',
            clickId: item.clickId
          }).catch(() => {});
          logger.log('POST /api/convert', 'Click recorded', {
            clickId: item.clickId,
            userCode: clickRecord.userCode,
            platform: item.platform
          });
        }
      }

      await appendClickRecords(newClicks);

      logger.logLeave('POST /api/convert', { total: result.summary.total });
      return res.json({
        ...result,
        cashbackPercent,
        isLoggedIn: Boolean(authUser)
      });
    } catch (err) {
      logger.error('POST /api/convert', 'Convert error', { error: err.message });
      return res.status(500).json({ error: 'Đã có lỗi xảy ra trên hệ thống.' });
    }
  }));

  // 8.5. Shopee -> TikTok Shop Price & Cashback Comparison + Affiliate Link Creation
  const compareTikTokLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'compare_tt',
    failClosed: true
  });

  app.post('/api/compare/tiktok', compareTikTokLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/compare/tiktok');
    try {
      const { productName, shopeePrice, shopeeEstimatedCashback } = req.body || {};
      if (!productName || typeof productName !== 'string' || productName.trim().length < 3 || productName.length > 500) {
        return res.status(400).json({
          ok: false,
          error: 'Thiếu tên sản phẩm Shopee hợp lệ để tìm kiếm trên TikTok Shop.'
        });
      }

      const rawPrice = shopeePrice !== undefined && shopeePrice !== null && shopeePrice !== '' ? Number(shopeePrice) : 0;
      const safePrice = Number.isFinite(rawPrice) && rawPrice >= 0 && rawPrice <= 1000000000 ? rawPrice : 0;

      const rawCb =
        shopeeEstimatedCashback !== undefined && shopeeEstimatedCashback !== null && shopeeEstimatedCashback !== ''
          ? Number(shopeeEstimatedCashback)
          : 0;
      const safeCb = Number.isFinite(rawCb) && rawCb >= 0 && rawCb <= safePrice ? rawCb : 0;

      const db = ensureDbLoaded();
      const s = db.settings || {};
      const authUser = getAuthUser(req);
      const cashbackPercent = resolveUserCashbackRate(authUser, s);
      const taxDeductPercent = Number(s.taxDeductPercent ?? 10);
      const accesstradeApiKey = (process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey || '').trim();

      if (!accesstradeApiKey) {
        logger.logLeave('POST /api/compare/tiktok', { status: 'not_configured' });
        return res.status(503).json({
          ok: false,
          code: 'NOT_CONFIGURED',
          error: 'Tính năng đối chiếu TikTok Shop hiện tạm chưa sẵn sàng.'
        });
      }

      const result = await searchComparableTikTokProducts({
        shopeeTitle: productName.trim(),
        shopeePrice: safePrice,
        shopeeEstimatedCashback: safeCb,
        cashbackPercent,
        taxDeductPercent,
        apiKey: accesstradeApiKey
      });

      logger.logLeave('POST /api/compare/tiktok', {
        found: result.found,
        count: result.items.length,
        cached: result.cached
      });
      return res.json({
        ...result,
        cashbackPercent,
        taxDeductPercent
      });
    } catch (err) {
      const code = err?.code || 'UPSTREAM_ERROR';
      const status = code === 'RATE_LIMITED' ? 429 : code === 'TIMEOUT' ? 504 : code === 'CIRCUIT_OPEN' ? 503 : 502;
      logger.warning('POST /api/compare/tiktok', 'Compare search failed', { code, error: err.message });
      return res.status(status).json({
        ok: false,
        code,
        error: err.message || 'Hệ thống đối chiếu TikTok Shop tạm thời không phản hồi.'
      });
    }
  }));

  const compareTikTokLinkLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'compare_tt_link',
    failClosed: true
  });

  app.post('/api/compare/tiktok/link', guardExpectedSession, compareTikTokLinkLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/compare/tiktok/link');
    try {
      const { productId, productName, verifyToken, matchScore, matchTier, source, dealGroup } = req.body || {};
      const cleanProductId = String(productId || '').trim();
      if (!/^\d{6,30}$/.test(cleanProductId)) {
        return res.status(400).json({
          ok: false,
          error: 'Mã sản phẩm TikTok Shop không hợp lệ.'
        });
      }

      const db = ensureDbLoaded();
      const s = db.settings || {};
      const authUser = getAuthUser(req);
      const accesstradeApiKey = (process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey || '').trim();
      const tiktokDeepLinkTemplate = (
        process.env.TIKTOK_DEEPLINK_TEMPLATE ||
        s.tiktokDeepLinkTemplate ||
        'https://go.isclix.com/deep_link/v6/7110811489339796158/6648523843406889655?sub4=oneatweb'
      ).trim();

      if (!accesstradeApiKey) {
        return res.status(503).json({
          ok: false,
          error: 'Hệ thống tạo link TikTok Shop tạm thời chưa sẵn sàng.'
        });
      }

      // Never accept arbitrary URLs from client: use server-verified HMAC token / L1 cache or canonical TikTok product URL
      const verified = getVerifiedTikTokProduct(cleanProductId, typeof verifyToken === 'string' ? verifyToken : '');
      const canonicalDetailUrl =
        verified?.detailLink ||
        `https://shop.tiktok.com/view/product/${cleanProductId}?region=VN&local=en`;

      const clickId = crypto.randomBytes(8).toString('hex');
      const atRes = await generateTikTokAccessTradeLink(canonicalDetailUrl, cleanProductId, {
        accesstradeApiKey,
        tiktokDeepLinkTemplate,
        subId: clickId
      });

      const clickRecord = {
        clickId,
        userId: authUser ? authUser.id : null,
        userCode: authUser ? authUser.code : 'GUEST',
        platform: 'tiktok',
        source: source === 'home_deal_shelf' ? 'home_deal_shelf' : 'compare_sp_to_tt',
        dealGroup: typeof dealGroup === 'string' ? dealGroup.slice(0, 30) : null,
        compareMatchScore: Number.isFinite(Number(matchScore)) ? Number(matchScore) : null,
        compareMatchTier: typeof matchTier === 'string' ? matchTier.slice(0, 20) : null,
        originalUrl: canonicalDetailUrl,
        cleanUrl: canonicalDetailUrl,
        productId: atRes.productId || cleanProductId,
        affiliateUrl: atRes.affiliateUrl,
        createdAt: new Date().toISOString()
      };
      await appendClickRecords([clickRecord]);
      void recordServerAffiliateClick({
        req,
        authUser,
        platform: 'tiktok',
        productId: clickRecord.productId,
        productName: typeof productName === 'string' ? productName : verified?.title || '',
        sourceSurface: clickRecord.source,
        dealGroup: clickRecord.dealGroup,
        clickId
      }).catch(() => {});

      logger.logLeave('POST /api/compare/tiktok/link', {
        productId: cleanProductId,
        clickId,
        userCode: clickRecord.userCode
      });
      return res.json({
        ok: true,
        productId: atRes.productId || cleanProductId,
        clickId,
        affiliateUrl: atRes.affiliateUrl,
        isLoggedIn: Boolean(authUser)
      });
    } catch (err) {
      logger.warning('POST /api/compare/tiktok/link', 'Create TikTok compare link failed', {
        error: err.message
      });
      return res.status(502).json({
        ok: false,
        error: mapAccessTradeTikTokError(err)
      });
    }
  }));

  // 8.6. TikTok Shop -> Shopee Price & Cashback Comparison + Affiliate Link Creation
  const compareShopeeLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'compare_sp',
    failClosed: true
  });

  app.post('/api/compare/shopee', compareShopeeLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/compare/shopee');
    try {
      const { productName, tiktokPrice, tiktokEstimatedCashback } = req.body || {};
      if (!productName || typeof productName !== 'string' || productName.trim().length < 3 || productName.length > 500) {
        return res.status(400).json({
          ok: false,
          error: 'Thiếu tên sản phẩm TikTok Shop hợp lệ để tìm kiếm trên Shopee.'
        });
      }

      const rawPrice = tiktokPrice !== undefined && tiktokPrice !== null && tiktokPrice !== '' ? Number(tiktokPrice) : 0;
      const safePrice = Number.isFinite(rawPrice) && rawPrice >= 0 && rawPrice <= 1000000000 ? rawPrice : 0;

      const rawCb =
        tiktokEstimatedCashback !== undefined && tiktokEstimatedCashback !== null && tiktokEstimatedCashback !== ''
          ? Number(tiktokEstimatedCashback)
          : 0;
      const safeCb = Number.isFinite(rawCb) && rawCb >= 0 && rawCb <= safePrice ? rawCb : 0;

      const db = ensureDbLoaded();
      const s = db.settings || {};
      const authUser = getAuthUser(req);
      const cashbackPercent = resolveUserCashbackRate(authUser, s);
      const taxDeductPercent = Number(s.taxDeductPercent ?? 10);
      const appId = (process.env.SHOPEE_APP_ID || s.shopeeAppId || '').trim();
      const appSecret = (process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret || '').trim();
      const addlivetagApiKey = (
        s.addlivetagApiKey ||
        process.env.ADDLIVETAG_API_KEY ||
        DEFAULT_ADDLIVETAG_API_KEY
      ).trim();

      if ((!appId || !appSecret) && !addlivetagApiKey) {
        logger.logLeave('POST /api/compare/shopee', { status: 'not_configured' });
        return res.status(503).json({
          ok: false,
          code: 'NOT_CONFIGURED',
          error: 'Tính năng đối chiếu Shopee hiện chưa sẵn sàng.'
        });
      }

      const result = await searchComparableShopeeProducts({
        tiktokTitle: productName.trim(),
        tiktokPrice: safePrice,
        tiktokEstimatedCashback: safeCb,
        cashbackPercent,
        taxDeductPercent,
        appId,
        appSecret,
        addlivetagApiKey
      });

      logger.logLeave('POST /api/compare/shopee', {
        found: result.found,
        count: result.items.length,
        cached: result.cached
      });
      return res.json({
        ...result,
        cashbackPercent,
        taxDeductPercent
      });
    } catch (err) {
      const code = err?.code || 'UPSTREAM_ERROR';
      const status = code === 'RATE_LIMITED' ? 429 : code === 'TIMEOUT' ? 504 : code === 'CIRCUIT_OPEN' ? 503 : 502;
      logger.warning('POST /api/compare/shopee', 'Compare Shopee search failed', { code, error: err.message });
      return res.status(status).json({
        ok: false,
        code,
        error: err.message || 'Hệ thống đối chiếu Shopee tạm thời không phản hồi.'
      });
    }
  }));

  const compareShopeeLinkLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'compare_sp_link',
    failClosed: true
  });

  app.post('/api/compare/shopee/link', guardExpectedSession, compareShopeeLinkLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/compare/shopee/link');
    try {
      const { itemId, shopId, productName, verifyToken, matchScore, matchTier, source, dealGroup } = req.body || {};
      const cleanItemId = String(itemId || '').trim();
      const cleanShopId = String(shopId || '').trim();

      if (!/^\d{4,30}$/.test(cleanItemId)) {
        return res.status(400).json({
          ok: false,
          error: 'Mã sản phẩm Shopee không hợp lệ.'
        });
      }
      if (cleanShopId && !/^\d{1,30}$/.test(cleanShopId)) {
        return res.status(400).json({
          ok: false,
          error: 'Mã gian hàng Shopee không hợp lệ.'
        });
      }

      const db = ensureDbLoaded();
      const s = db.settings || {};
      const authUser = getAuthUser(req);

      // Never accept arbitrary URLs from client: use server-verified HMAC token / L1 cache or canonical Shopee product URL
      const verified = getVerifiedShopeeProduct(cleanItemId, typeof verifyToken === 'string' ? verifyToken : '');
      const effectiveShopId = verified?.shopId || cleanShopId;
      const canonicalUrl =
        verified?.productLink ||
        (effectiveShopId
          ? `https://shopee.vn/product/${effectiveShopId}/${cleanItemId}`
          : `https://shopee.vn/item-i.0.${cleanItemId}`);

      const clickId = crypto.randomBytes(8).toString('hex');
      const conv = await convertShopeeLink(
        {
          cleanUrl: canonicalUrl,
          itemId: cleanItemId,
          shopId: effectiveShopId || null,
          linkType: 'product'
        },
        {
          shopeeMode: process.env.SHOPEE_MODE || s.shopeeMode || 'an_redir',
          shopeeAffiliateId: process.env.SHOPEE_AFFILIATE_ID || s.shopeeAffiliateId || '17346310715',
          shopeeAppId: process.env.SHOPEE_APP_ID || s.shopeeAppId || '',
          shopeeAppSecret: process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret || '',
          shortenerProvider: s.shortenerProvider || 'none',
          subId: clickId
        }
      );

      if (!conv?.affiliateUrl) {
        throw new Error('Không thể tạo liên kết Shopee hợp lệ.');
      }

      const clickRecord = {
        clickId,
        userId: authUser ? authUser.id : null,
        userCode: authUser ? authUser.code : 'GUEST',
        platform: 'shopee',
        source: source === 'home_deal_shelf' ? 'home_deal_shelf' : 'compare_tt_to_sp',
        dealGroup: typeof dealGroup === 'string' ? dealGroup.slice(0, 30) : null,
        compareMatchScore: Number.isFinite(Number(matchScore)) ? Number(matchScore) : null,
        compareMatchTier: typeof matchTier === 'string' ? matchTier.slice(0, 20) : null,
        originalUrl: canonicalUrl,
        cleanUrl: canonicalUrl,
        productId: cleanItemId,
        affiliateUrl: conv.affiliateUrl,
        createdAt: new Date().toISOString()
      };
      await appendClickRecords([clickRecord]);
      void recordServerAffiliateClick({
        req,
        authUser,
        platform: 'shopee',
        productId: cleanItemId,
        productName: typeof productName === 'string' ? productName : verified?.title || '',
        sourceSurface: clickRecord.source,
        dealGroup: clickRecord.dealGroup,
        clickId
      }).catch(() => {});

      logger.logLeave('POST /api/compare/shopee/link', {
        itemId: cleanItemId,
        clickId,
        userCode: clickRecord.userCode
      });
      return res.json({
        ok: true,
        itemId: cleanItemId,
        productId: cleanItemId,
        clickId,
        affiliateUrl: conv.affiliateUrl,
        isLoggedIn: Boolean(authUser)
      });
    } catch (err) {
      logger.warning('POST /api/compare/shopee/link', 'Create Shopee compare link failed', {
        error: err.message
      });
      return res.status(502).json({
        ok: false,
        error: 'Không thể tạo liên kết hoàn tiền Shopee lúc này. Vui lòng thử lại.'
      });
    }
  }));

  // 8.7. Homepage Deal Discovery Shelf ("Săn Deal Hoàn Tiền Cao" - L1 RAM + L2 Postgres Cache)
  const homeDealsLimiter = createRateLimiter({
    windowMs: 60000,
    max: 40,
    keyPrefix: 'home_deals',
    failClosed: false
  });

  app.get('/api/deals/home', homeDealsLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/deals/home');
    try {
      const group = typeof req.query.group === 'string' ? req.query.group.trim() : 'worth_buying';
      const category = typeof req.query.category === 'string' ? req.query.category.trim() : 'all';
      const limit = Number(req.query.limit || 16);

      const db = ensureDbLoaded();
      const s = db.settings || {};
      const authUser = getAuthUser(req);
      const cashbackPercent = resolveUserCashbackRate(authUser, s);
      const taxDeductPercent = Number(s.taxDeductPercent ?? 10);
      const addlivetagApiKey = (
        s.addlivetagApiKey ||
        process.env.ADDLIVETAG_API_KEY ||
        DEFAULT_ADDLIVETAG_API_KEY
      ).trim();
      const accesstradeApiKey = (process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey || '').trim();

      const result = await getHomeDeals({
        group,
        category,
        limit,
        cashbackPercent,
        taxDeductPercent,
        addlivetagApiKey,
        accesstradeApiKey
      });

      logger.logLeave('GET /api/deals/home', {
        group: result.group,
        category: result.category,
        count: result.items.length,
        cacheLayer: result.cacheLayer
      });

      return res.json(result);
    } catch (err) {
      logger.warning('GET /api/deals/home', 'Home deals fetch failed', { error: err?.message });
      return res.status(502).json({
        ok: false,
        error: 'Tạm thời chưa tải được kệ sản phẩm nổi bật.'
      });
    }
  }));

  // 8.8. First-Party Traffic & User Analytics (P0 — 90-day retention, Admin-only reporting)
  const analyticsCollectLimiter = createRateLimiter({
    windowMs: 60000,
    max: 60,
    keyPrefix: 'analytics_collect',
    failClosed: false
  });

  app.post('/api/analytics/collect', analyticsCollectLimiter, asyncHandler(async (req, res) => {
    try {
      const { session, events } = req.body || {};
      const authUser = getAuthUser(req);
      const out = await ingestAnalyticsBatch({
        session: session && typeof session === 'object' ? session : {},
        events: Array.isArray(events) ? events : [],
        authUser,
        ip: req.ip || '',
        userAgent: req.headers['user-agent'] || ''
      });
      return res.json({ ok: true, accepted: out.accepted });
    } catch (err) {
      logger.warning('POST /api/analytics/collect', 'Analytics collect failed (non-fatal)', { error: err?.message });
      return res.status(200).json({ ok: false, accepted: 0 });
    }
  }));

  app.get('/api/admin/analytics/overview', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '7';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsOverview({ range, source, device });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/members', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const sortBy = typeof req.query.sort === 'string' ? req.query.sort.trim() : 'clicks';
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);
    const data = await getAnalyticsMembers({ range, source, device, sortBy, search, page, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/members/:userId/timeline', requireAdmin, asyncHandler(async (req, res) => {
    const userId = String(req.params.userId || '').trim();
    if (!userId) return res.status(400).json({ ok: false, error: 'Thiếu userId.' });
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : '';
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 25);
    const data = await getMemberActivityTimeline({ userId, range, platform, page, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/products', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : '';
    const limit = Number(req.query.limit || 20);
    const data = await getAnalyticsTopProducts({ range, source, device, platform, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/realtime', requireAdmin, asyncHandler(async (req, res) => {
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
    const data = await getAnalyticsRealtime({ filter });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/funnel', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsFunnel({ range, source, device });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/trend', requireAdmin, asyncHandler(async (req, res) => {
    const rawRange = typeof req.query.range === 'string' ? req.query.range.trim() : '7';
    const rangeDays = rawRange === 'yesterday' ? 7 : Number(rawRange || 7);
    const data = await getAnalyticsDailyTrend(rangeDays);
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/export.csv', requireAdmin, asyncHandler(async (req, res) => {
    const type = req.query.type === 'products' ? 'products' : 'members';
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const csv = await buildAnalyticsCsv({ type, range, source, device });
    const dayTag = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lila-analytics-${type}-${dayTag}.csv"`);
    return res.send(csv);
  }));

  // 9. Vercel Cron & Webhook Postback Endpoints
  app.get('/api/cron/sync-shopee', asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/cron/sync-shopee');
    const cronSecret = process.env.CRON_SECRET;
    const authHeader = req.headers.authorization || '';
    if (!cronSecret || authHeader !== `Bearer ${cronSecret}`) {
      return res.status(401).json({ error: 'Unauthorized Cron Request' });
    }
    if (isAutoSyncInFlight) {
      return res.status(429).json({ error: 'Đồng bộ đang được thực hiện (sync already in progress).' });
    }
    isAutoSyncInFlight = true;
    try {
      const out = await runAutoSyncAll({ requireAtLeastOne: false });
      const pruned = await pruneExpiredAuthRecords().catch((pruneErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Auth record TTL prune failed', { error: pruneErr.message });
        return null;
      });
      await rollupDailyAnalytics().catch((rErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Analytics daily rollup failed', { error: rErr.message });
      });
      await pruneOldAnalyticsRecords(90).catch((anErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Analytics 90-day prune failed', { error: anErr.message });
      });
      const loyaltyAutoSnap = await autoSnapshotEndedSeasons({
        db: ensureDbLoaded(),
        computeRankedListForWindow: (dbRef, boardType, prevWin) => {
          const { rankedSpend, rankedCashback } = computeLeaderboardData(dbRef, {
            activePeriod: prevWin.periodMode,
            startMs: prevWin.startMs,
            endMs: prevWin.endMs,
            label: prevWin.label
          });
          return boardType === 'cashback' ? rankedCashback : rankedSpend;
        }
      }).catch((lErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Loyalty auto-snapshot failed', { error: lErr.message });
        return null;
      });
      return res.json({ status: 'ok', ...out, ...(pruned ? { pruned } : {}), ...(loyaltyAutoSnap ? { loyaltyAutoSnap } : {}) });
    } catch (err) {
      logger.error('GET /api/cron/sync-shopee', 'Cron sync error', { error: err.message });
      return res.status(500).json({ error: 'Đã có lỗi xảy ra trên hệ thống.' });
    } finally {
      isAutoSyncInFlight = false;
    }
  }));

  // Official AccessTrade Real-Time Postback (Supports query macros, body, and header token)
  async function handleAccessTradePostback(req, res) {
    logger.logEnter('AccessTradePostback', { method: req.method });
    const db = ensureDbLoaded();

    const authResult = verifyWebhookRequest(req, db);
    if (!authResult.valid) {
      logger.warning('AccessTradePostback', 'Authentication failed', { error: authResult.error, status: authResult.status });
      return res.status(authResult.status).json({ error: authResult.error });
    }

    const src = req.method === 'GET' ? req.query : { ...(req.query || {}), ...(req.body || {}) };
    const orderSn =
      src.order_id || src.conversion_id || src.transaction_id || src.orderSn || '';
    if (!orderSn || String(orderSn).includes('{')) {
      // Respond 200 on AccessTrade test ping with literal macro placeholders
      logger.logLeave('AccessTradePostback', { testPing: true });
      return res.json({ status: 'ok', testPing: true });
    }

    const rawSubId = src.sub1 || src.utm_source || src.clickId || src.sub_id || '';
    const rawComm = Number(
      src.pub_commission ?? src.reward ?? src.commission ?? src.grossCommission ?? 0
    );
    const grossCommission = Number.isFinite(rawComm) && rawComm >= 0 ? rawComm : 0;

    const rawAmount = Number(
      src.billing ?? src.total_amount ?? src.amount ?? src.orderAmount ?? 0
    );
    const orderAmount = Number.isFinite(rawAmount) && rawAmount >= 0 ? rawAmount : 0;

    const status = normalizeNetworkStatus(src.status ?? src.approval_status);
    const merchantRaw = String(src.merchant || src.platform || 'tiktok').toLowerCase();
    const platform = merchantRaw.includes('shopee') ? 'shopee' : 'tiktok';
    const productName = src.product_name || src.productName || '';

    const cleanSn = String(orderSn).trim().toUpperCase();
    const existing = db.orders.find((o) => sameOrder(o, cleanSn, platform));
    if (!(await acceptWebhookReceipt(db, 'accesstrade', src, existing, status))) return res.json({ status: 'ok', idempotent: true });
    if (
      existing &&
      existing.status === status &&
      Math.round(Number(existing.grossCommission || 0)) === Math.round(grossCommission) &&
      Math.round(Number(existing.orderAmount || 0)) === Math.round(orderAmount)
    ) {
      await saveDb(db);
      logger.logLeave('AccessTradePostback', { orderSn: cleanSn, idempotent: true });
      return res.json({ status: 'ok', orderSn: cleanSn, idempotent: true });
    }

    try {
      let order;
      const cleanSub = String(rawSubId || '').split('-')[0].trim();
      const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
      const matchedUserId = clickRecord?.userId || db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
      const lockKey = matchedUserId || 'global';

      await withUserLock(lockKey, async () => {
        const prevUserId = existing?.userId || null;
        const prevUserCode = existing?.userCode || null;
        order = upsertNetworkOrder(db, {
          orderSn: cleanSn,
          rawSubId,
          grossCommission,
          orderAmount,
          status,
          platform,
          productName,
          eventTime: src.event_time || src.eventTime || src.update_time || src.timestamp,
          purchaseTime: src.purchase_time || src.purchaseTime,
          merchant: src.merchant || null,
          rejectReason: src.reason_rejected || src.reason_reject || null
        });

        recalculateAffectedWallets(
          [prevUserId, prevUserCode, order?.userId, order?.userCode],
          { persist: false }
        );
        await saveDb(db);
      });

      logger.logLeave('AccessTradePostback', {
        orderSn: order?.orderSn,
        userCode: order?.userCode,
        status: order?.status
      });
      return res.json({
        status: 'ok',
        orderSn: order?.orderSn,
        userCode: order?.userCode
      });
    } catch (err) {
      logger.error('AccessTradePostback', 'Error processing postback', { error: err.message });
      return res.status(err.status || 500).json({ error: 'Failed to process postback order.' });
    }
  }

  app.get('/api/webhooks/accesstrade', asyncHandler(handleAccessTradePostback));
  app.post('/api/webhooks/accesstrade', asyncHandler(handleAccessTradePostback));

  app.post('/api/webhooks/postback', asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/webhooks/postback');
    const db = ensureDbLoaded();

    const authResult = verifyWebhookRequest(req, db);
    if (!authResult.valid) {
      logger.warning('POST /api/webhooks/postback', 'Authentication failed', { error: authResult.error, status: authResult.status });
      return res.status(authResult.status).json({ error: authResult.error });
    }

    const {
      orderSn,
      clickId,
      sub1,
      sub_id,
      grossCommission,
      pub_commission,
      status,
      platform,
      productName,
      orderAmount,
      billing
    } = req.body || {};
    if (!orderSn) return res.status(400).json({ error: 'Missing orderSn' });
    const existing = db.orders.find(o => sameOrder(o, orderSn, platform));
    if (!(await acceptWebhookReceipt(db, 'postback', req.body, existing, normalizeNetworkStatus(status)))) return res.json({ status: 'ok', idempotent: true });

    const rawComm = Number(grossCommission ?? pub_commission ?? 0);
    const validComm = Number.isFinite(rawComm) && rawComm >= 0 ? rawComm : 0;
    const rawBilling = Number(orderAmount ?? billing ?? 0);
    const validBilling = Number.isFinite(rawBilling) && rawBilling >= 0 ? rawBilling : 0;

    try {
      const cleanSub = String(clickId || sub1 || sub_id || '').split('-')[0].trim();
      const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
      const matchedUserId = clickRecord?.userId || db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
      const lockKey = matchedUserId || 'global';

      let order;
      await withUserLock(lockKey, async () => {
        const prevUserId = existing?.userId || null;
        const prevUserCode = existing?.userCode || null;
        order = upsertNetworkOrder(db, {
          orderSn,
          rawSubId: clickId || sub1 || sub_id || '',
          grossCommission: validComm,
          orderAmount: validBilling,
          status: normalizeNetworkStatus(status),
          platform,
          productName,
          eventTime: req.body?.eventTime || req.body?.event_time || req.body?.update_time || req.body?.timestamp,
          purchaseTime: req.body?.purchaseTime || req.body?.purchase_time
        });

        recalculateAffectedWallets(
          [prevUserId, prevUserCode, order?.userId, order?.userCode],
          { persist: false }
        );
        await saveDb(db);
      });

      logger.logLeave('POST /api/webhooks/postback', { orderSn: order?.orderSn, status: order?.status });
      return res.json({ status: 'ok', orderSn: order?.orderSn });
    } catch (err) {
      logger.error('POST /api/webhooks/postback', 'Error saving postback', { error: err.message });
      return res.status(err.status || 500).json({ error: 'Failed to process postback order.' });
    }
  }));

  // ================= ADMIN ENDPOINTS =================

  app.get('/api/admin/dashboard', asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/dashboard');
    if (!requireAdmin(req, res)) return;

    await reloadStateFromPostgres();
    triggerLazyAutoSyncIfNeeded();
    const db = ensureDbLoaded();

    let totalGrossCommission = 0;
    let totalNetCommission = 0;
    let totalUserCashback = 0;
    let totalAdminProfit = 0;
    let confirmedNetCommission = 0;
    let confirmedUserCashback = 0;
    let confirmedAdminProfit = 0;
    let confirmedOrdersCount = 0;
    let pendingNetCommission = 0;
    let pendingUserCashback = 0;
    let pendingAdminProfit = 0;
    let pendingOrdersCount = 0;
    let cancelledOrdersCount = 0;

    for (const o of db.orders) {
      if (o.status === 'cancelled') {
        cancelledOrdersCount++;
        continue;
      }
      const gross = Number(o.grossCommission || o.totalCommission || 0);
      const net = Number(o.netCommission || o.totalCommission || 0);
      const cb = Number(o.userCashbackAmount || 0);
      const profit = Number(o.adminShareAmount ?? Math.max(0, net - cb));

      totalGrossCommission += gross;
      totalNetCommission += net;
      totalUserCashback += cb;
      totalAdminProfit += profit;

      if (o.status === 'approved') {
        confirmedNetCommission += net;
        confirmedUserCashback += cb;
        confirmedAdminProfit += profit;
        confirmedOrdersCount++;
      } else {
        pendingNetCommission += net;
        pendingUserCashback += cb;
        pendingAdminProfit += profit;
        pendingOrdersCount++;
      }
    }
    const avgAdminMarginPercent =
      totalNetCommission > 0 ? Number(((totalAdminProfit / totalNetCommission) * 100).toFixed(1)) : 0;

    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || process.env.APP_HOST || 'hoantiensan.online';
    const postbackToken = getConfiguredPostbackToken(db);
    const postbackUrlTemplate = `${proto}://${host}/api/webhooks/accesstrade?token={SECRET_POSTBACK_TOKEN}&order_id={order_id}&sub1={sub1}&pub_commission={pub_commission}&billing={billing}&status={status}&merchant={merchant}`;

    // Allowlist safe settings before returning to client (including masked secrets)
    const SAFE_SETTING_KEYS = [
      'siteName',
      'cashbackPercent',
      'taxDeductPercent',
      'minWithdrawAmount',
      'referralBonusPercent',
      'referralBountyAmount',
      'shopeeMode',
      'shopeeAffiliateId',
      'shopeeAppId',
      'tiktokMode',
      'tiktokAppKey',
      'tiktokDeepLinkTemplate',
      'shortenerProvider',
      'brandName',
      'contactPhone',
      'supportZalo',
      'supportFacebook',
      'zaloGroupUrl',
      'zaloWidgetEnabled',
      'announcementBanner',
      'vipTiersEnabled',
      'vipTiers',
      'lastAutoSyncAt'
    ];

    const safeSettings = {};
    for (const key of SAFE_SETTING_KEYS) {
      if (db.settings[key] !== undefined) {
        safeSettings[key] = db.settings[key];
      }
    }
    safeSettings.zaloGroupUrl = db.settings.zaloGroupUrl || DEFAULT_ZALO_GROUP_URL;
    safeSettings.zaloWidgetEnabled = db.settings.zaloWidgetEnabled ?? true;
    safeSettings.vipTiersEnabled = db.settings.vipTiersEnabled !== false;
    safeSettings.vipTiers = getNormalizedVipTiers(db.settings);
    safeSettings.leaderboardSeason = getNormalizedLeaderboardSeason(db.settings);
    safeSettings.leaderboardRewards = getNormalizedLeaderboardRewards(db.settings);
    safeSettings.settingsVersion = Number(db.settings.settingsVersion || 1);
    safeSettings.securityStatus = {
      hasTurnstile: Boolean(process.env.TURNSTILE_SITE_KEY || db.settings.turnstileSiteKey),
      hasSettingsEncryption: Boolean(process.env.SETTINGS_ENCRYPTION_KEY || process.env.JWT_SECRET || process.env.AUTH_SECRET),
      hasEmailOtp: resolveMailConfig(db.settings).enabled,
      role: req.adminUser?.role || 'admin'
    };

    const isSuperAdmin = req.adminUser?.role === 'admin';
    const revealRequested = Boolean(
      req.query?.reveal === 'true' ||
      req.query?.revealSecrets === 'true' ||
      req.headers['x-reveal-secrets'] === 'true'
    );
    const shouldReveal = isSuperAdmin && revealRequested;

    safeSettings.postbackToken = shouldReveal ? (db.settings.postbackToken || postbackToken) : '***';
    safeSettings.shopeeAppSecret = shouldReveal ? (db.settings.shopeeAppSecret || process.env.SHOPEE_APP_SECRET || '') : (db.settings.shopeeAppSecret || process.env.SHOPEE_APP_SECRET ? '***' : '');
    safeSettings.tiktokAppSecret = shouldReveal ? (db.settings.tiktokAppSecret || process.env.TIKTOK_APP_SECRET || '') : (db.settings.tiktokAppSecret || process.env.TIKTOK_APP_SECRET ? '***' : '');
    safeSettings.turnstileSecretKey = shouldReveal ? (db.settings.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY || '') : (db.settings.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY ? '***' : '');
    safeSettings.tiktokAccessToken = shouldReveal ? (db.settings.tiktokAccessToken || '') : (db.settings.tiktokAccessToken ? '***' : '');
    safeSettings.accesstradeApiKey = shouldReveal ? (db.settings.accesstradeApiKey || '') : (db.settings.accesstradeApiKey || process.env.ACCESSTRADE_API_KEY ? '***' : '');
    safeSettings.addlivetagApiKey = shouldReveal ? (db.settings.addlivetagApiKey || '') : (db.settings.addlivetagApiKey || process.env.ADDLIVETAG_API_KEY ? '***' : '');
    safeSettings.resendApiKey = shouldReveal ? (db.settings.resendApiKey || process.env.RESEND_API_KEY || '') : (db.settings.resendApiKey || process.env.RESEND_API_KEY ? '***' : '');
    safeSettings.postbackUrlTemplate = postbackUrlTemplate;

    const ordersPageResult = await queryOrdersPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.orderStatus || '',
      platform: req.query.platform || ''
    });
    const withdrawalsPageResult = queryWithdrawalsPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.withdrawalStatus || ''
    });
    const usersPageResult = queryUsersPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || ''
    });

    return res.json({
      dbStatus: getDatabaseStatus(),
      stats: {
        totalUsers: db.users.filter((u) => !u.isDeleted).length,
        totalOrders: db.orders.length,
        totalGrossCommission: Math.round(totalGrossCommission),
        totalCommission: Math.round(totalNetCommission),
        totalUserCashback: Math.round(totalUserCashback),
        totalAdminProfit: Math.round(totalAdminProfit),
        confirmedCommission: Math.round(confirmedNetCommission),
        confirmedUserCashback: Math.round(confirmedUserCashback),
        confirmedAdminProfit: Math.round(confirmedAdminProfit),
        pendingCommission: Math.round(pendingNetCommission),
        pendingUserCashback: Math.round(pendingUserCashback),
        pendingAdminProfit: Math.round(pendingAdminProfit),
        confirmedOrdersCount,
        pendingOrdersCount,
        cancelledOrdersCount,
        avgAdminMarginPercent,
        pendingWithdrawals: db.withdrawals.filter((w) => w.status === 'pending').length
      },
      settings: safeSettings,
      orders: ordersPageResult.items,
      orderStatusCounts: computeOrderStatusCounts(db, {
        q: req.query.orderQ || '',
        platform: req.query.orderPlatform || ''
      }),
      withdrawals: withdrawalsPageResult.items,
      users: usersPageResult.items,
      clicks: db.clicks.slice(0, 50),
      pagination: {
        page: ordersPageResult.pagination.page,
        limit: ordersPageResult.pagination.limit,
        totalOrders: ordersPageResult.pagination.total,
        totalUsers: usersPageResult.pagination.total,
        totalWithdrawals: withdrawalsPageResult.pagination.total,
        ordersTotalPages: ordersPageResult.pagination.totalPages,
        usersTotalPages: usersPageResult.pagination.totalPages,
        withdrawalsTotalPages: withdrawalsPageResult.pagination.totalPages
      }
    });
  }));

  function computeAdminOrderKpiStats(db) {
    let totalGrossCommission = 0;
    let totalNetCommission = 0;
    let totalUserCashback = 0;
    let totalAdminProfit = 0;
    let confirmedNetCommission = 0;
    let confirmedUserCashback = 0;
    let confirmedAdminProfit = 0;
    let pendingNetCommission = 0;
    let pendingUserCashback = 0;
    let pendingAdminProfit = 0;
    let confirmedOrdersCount = 0;
    let pendingOrdersCount = 0;
    let cancelledOrdersCount = 0;

    for (const o of db.orders) {
      const st = String(o.status || 'pending').toLowerCase();
      if (st === 'cancelled') {
        cancelledOrdersCount += 1;
        continue;
      }
      const gross = Number(o.grossCommission || o.totalCommission || 0);
      const net = Number(o.netCommission || o.totalCommission || 0);
      const cb = Number(o.userCashbackAmount || 0);
      const prof = Number(o.adminShareAmount ?? Math.max(0, net - cb));

      totalGrossCommission += gross;
      totalNetCommission += net;
      totalUserCashback += cb;
      totalAdminProfit += prof;

      if (st === 'approved') {
        confirmedOrdersCount += 1;
        confirmedNetCommission += net;
        confirmedUserCashback += cb;
        confirmedAdminProfit += prof;
      } else {
        pendingOrdersCount += 1;
        pendingNetCommission += net;
        pendingUserCashback += cb;
        pendingAdminProfit += prof;
      }
    }
    const avgAdminMarginPercent =
      totalNetCommission > 0 ? Math.round((totalAdminProfit / totalNetCommission) * 1000) / 10 : 0;

    return {
      totalUsers: db.users.filter((u) => !u.isDeleted).length,
      totalOrders: db.orders.length,
      totalGrossCommission: Math.round(totalGrossCommission),
      totalCommission: Math.round(totalNetCommission),
      totalUserCashback: Math.round(totalUserCashback),
      totalAdminProfit: Math.round(totalAdminProfit),
      confirmedCommission: Math.round(confirmedNetCommission),
      confirmedUserCashback: Math.round(confirmedUserCashback),
      confirmedAdminProfit: Math.round(confirmedAdminProfit),
      pendingCommission: Math.round(pendingNetCommission),
      pendingUserCashback: Math.round(pendingUserCashback),
      pendingAdminProfit: Math.round(pendingAdminProfit),
      confirmedOrdersCount,
      pendingOrdersCount,
      cancelledOrdersCount,
      avgAdminMarginPercent,
      pendingWithdrawals: db.withdrawals.filter((w) => w.status === 'pending').length
    };
  }

  // Dedicated server-side paginated & searchable admin endpoints
  app.get('/api/admin/orders', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/orders');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const dateFrom = req.query.dateFrom || '';
    const dateTo = req.query.dateTo || '';
    const result = await queryOrdersPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.status || '',
      platform: req.query.platform || '',
      dateFrom,
      dateTo,
      preferSql: req.query.preferSql === 'true'
    });
    const statusCounts = computeOrderStatusCounts(db, {
      q: req.query.q || '',
      platform: req.query.platform || '',
      dateFrom,
      dateTo
    });
    const payload = { orders: result.items, pagination: result.pagination, statusCounts };
    if (req.query.includeStats === '1' || req.query.includeStats === 'true') {
      payload.stats = computeAdminOrderKpiStats(db);
    }
    logger.logLeave('GET /api/admin/orders', {
      page: result.pagination.page,
      total: result.pagination.total
    });
    return res.json(payload);
  }));

  app.get('/api/admin/orders/export', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/orders/export');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const result = await queryOrdersPaginated(db, {
      page: 1,
      limit: 10000,
      q: req.query.q || '',
      status: req.query.status || '',
      platform: req.query.platform || '',
      dateFrom: req.query.dateFrom || '',
      dateTo: req.query.dateTo || ''
    });

    const escapeCsvCell = (val) => {
      let str = String(val ?? '');
      // Guard against Excel CSV formula injection
      if (/^[=+\-@\t\r]/.test(str)) {
        str = `'${str}`;
      }
      return `"${str.replace(/"/g, '""')}"`;
    };
    const excelTextCell = (val) => {
      const clean = String(val ?? '').replace(/"/g, '""');
      return `"=""${clean}"""`;
    };
    const fmtVnDate = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      const vn = new Date(d.getTime() + 7 * 3600 * 1000);
      const dd = String(vn.getUTCDate()).padStart(2, '0');
      const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
      const yyyy = vn.getUTCFullYear();
      const hh = String(vn.getUTCHours()).padStart(2, '0');
      const mi = String(vn.getUTCMinutes()).padStart(2, '0');
      return `${dd}/${mm}/${yyyy} ${hh}:${mi}`;
    };
    const statusLabelMap = { pending: 'Chờ đối soát', approved: 'Đã duyệt', cancelled: 'Đã hủy' };

    const headers = [
      'Ngày tạo (VN)',
      'Mã đơn hàng',
      'Sàn',
      'Mã khách',
      'Tên sản phẩm',
      'Giá trị đơn (VND)',
      'Hoa hồng gốc (VND)',
      'Thuế (VND)',
      'Hoa hồng sau thuế (VND)',
      'Tỷ lệ hoàn (%)',
      'Hoàn khách (VND)',
      'Lợi nhuận ròng (VND)',
      'Trạng thái'
    ];
    const rows = [headers.map(escapeCsvCell).join(',')];

    for (const o of result.items) {
      const st = String(o.status || 'pending').toLowerCase();
      const gross = Math.round(Number(o.grossCommission || o.totalCommission || 0));
      const tax = Math.round(Number(o.taxAmount || 0));
      const net = Math.round(Number(o.netCommission || o.totalCommission || 0));
      const cb = Math.round(Number(o.userCashbackAmount || 0));
      const profit = st === 'cancelled' ? 0 : Math.round(Number(o.adminShareAmount ?? Math.max(0, net - cb)));
      const rate = o.lockedCashbackRate ?? o.cashbackRate ?? '';
      rows.push([
        escapeCsvCell(fmtVnDate(o.createdAt)),
        excelTextCell(o.orderSn || ''),
        escapeCsvCell(String(o.platform || 'shopee').toLowerCase() === 'tiktok' ? 'TikTok Shop' : 'Shopee'),
        escapeCsvCell(o.userCode || 'GUEST'),
        escapeCsvCell(o.productName || ''),
        Math.round(Number(o.orderAmount || 0)),
        gross,
        tax,
        net,
        escapeCsvCell(rate !== '' ? `${rate}%` : ''),
        cb,
        profit,
        escapeCsvCell(statusLabelMap[st] || st)
      ].join(','));
    }

    const todayStr = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    const csvContent = '\uFEFF' + rows.join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lila-don-hang-${todayStr}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    logger.logLeave('GET /api/admin/orders/export', { exportedCount: result.items.length });
    return res.send(csvContent);
  }));

  app.get('/api/admin/orders/:orderSn/accesstrade-details', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/orders/:orderSn/accesstrade-details');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const cleanSn = String(req.params.orderSn || '').trim().toUpperCase();
    const platFilter = req.query.platform ? String(req.query.platform).trim().toLowerCase() : '';
    const order = db.orders.find(
      (o) => String(o.orderSn || '').trim().toUpperCase() === cleanSn && (!platFilter || (o.platform || 'shopee') === platFilter)
    );
    if (!order) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    }

    const forceRefresh = req.query.refresh === '1';
    if (order.rejectReason && !forceRefresh) {
      logger.logLeave('GET /api/admin/orders/:orderSn/accesstrade-details', { orderSn: cleanSn, cached: true });
      return res.json({
        cached: true,
        orderSn: order.orderSn,
        platform: order.platform,
        merchant: order.merchant || null,
        rejectReason: order.rejectReason,
        products: []
      });
    }

    const merchant = String(req.query.merchant || order.merchant || '').trim();
    if (!merchant) {
      return res.status(400).json({
        error: 'Đơn hàng này chưa lưu tên merchant AccessTrade. Vui lòng chạy Đồng bộ đơn tự động để cập nhật merchant trước khi tra cứu.'
      });
    }

    const apiKey = String(process.env.ACCESSTRADE_API_KEY || db.settings?.accesstradeApiKey || '').trim();
    if (!apiKey) {
      return res.status(400).json({ error: 'Chưa cấu hình AccessTrade API Key để tra cứu chi tiết đơn hàng.' });
    }

    const details = await fetchAccessTradeOrderProducts(apiKey, order.orderSn, merchant);
    const resolvedReason =
      details.rejectReason ||
      (order.status === 'cancelled'
        ? 'Đơn bị hủy/từ chối trên AccessTrade (không có lý do chi tiết).'
        : 'Đơn hàng chưa có lý do hủy trên AccessTrade.');

    order.merchant = order.merchant || merchant;
    order.rejectReason = resolvedReason;
    order.updatedAt = new Date().toISOString();
    await saveDb(db);

    logger.logLeave('GET /api/admin/orders/:orderSn/accesstrade-details', {
      orderSn: cleanSn,
      cached: false,
      productsCount: details.products.length
    });
    return res.json({
      cached: false,
      orderSn: order.orderSn,
      platform: order.platform,
      merchant: order.merchant,
      rejectReason: resolvedReason,
      products: details.products
    });
  }));

  app.get('/api/admin/users', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/users');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const result = queryUsersPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      includeDeleted: req.query.includeDeleted === 'true'
    });
    logger.logLeave('GET /api/admin/users', {
      page: result.pagination.page,
      total: result.pagination.total
    });
    return res.json({ users: result.items, pagination: result.pagination });
  }));

  app.get('/api/admin/withdrawals', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/withdrawals');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const result = queryWithdrawalsPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.status || ''
    });
    const userById = new Map((db.users || []).map((u) => [u.id, u]));
    const enrichedItems = (result.items || []).map((w) => {
      const u = userById.get(w.userId);
      const cosmetics = u ? getActiveUserCosmetics(u) : null;
      const hasFastWithdrawPerk = Boolean(cosmetics?.perks?.some((p) => p.code === 'fast_withdraw'));
      return { ...w, hasFastWithdrawPerk };
    });
    logger.logLeave('GET /api/admin/withdrawals', {
      page: result.pagination.page,
      total: result.pagination.total
    });
    return res.json({ withdrawals: enrichedItems, pagination: result.pagination });
  }));

  // Reveal raw postback URL on explicit admin request
  app.get('/api/admin/reveal-postback-url', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const db = ensureDbLoaded();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'hoantienshop.vercel.app';
    const postbackToken = getConfiguredPostbackToken(db);
    const fullUrl = `${proto}://${host}/api/webhooks/accesstrade?token=${encodeURIComponent(
      postbackToken
    )}&order_id={order_id}&sub1={sub1}&pub_commission={pub_commission}&billing={billing}&status={status}&merchant={merchant}`;
    return res.json({ postbackUrl: fullUrl });
  });

  app.post('/api/admin/sync-shopee', asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/sync-shopee');
    if (!requireAdmin(req, res)) return;
    try {
      const out = await runAutoSyncAll({ requireAtLeastOne: true });
      return res.json(out);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }));

  app.get('/api/admin/settings', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/settings');
    const db = ensureDbLoaded();
    migrateZaloSettings(db);
    const postbackToken = getConfiguredPostbackToken(db);
    const isSuperAdmin = req.adminUser?.role === 'admin';
    const revealRequested = Boolean(
      req.query?.reveal === 'true' ||
      req.query?.revealSecrets === 'true' ||
      req.headers['x-reveal-secrets'] === 'true'
    );
    const shouldReveal = isSuperAdmin && revealRequested;

    const safeSettings = { ...db.settings };
    safeSettings.zaloGroupUrl = db.settings.zaloGroupUrl || DEFAULT_ZALO_GROUP_URL;
    safeSettings.zaloWidgetEnabled = db.settings.zaloWidgetEnabled ?? true;
    safeSettings.leaderboardSeason = getNormalizedLeaderboardSeason(db.settings);
    safeSettings.leaderboardRewards = getNormalizedLeaderboardRewards(db.settings);
    safeSettings.settingsVersion = Number(db.settings.settingsVersion || 1);
    safeSettings.securityStatus = {
      hasTurnstile: Boolean(process.env.TURNSTILE_SITE_KEY || db.settings.turnstileSiteKey),
      hasSettingsEncryption: Boolean(process.env.SETTINGS_ENCRYPTION_KEY || process.env.JWT_SECRET || process.env.AUTH_SECRET),
      hasEmailOtp: resolveMailConfig(db.settings).enabled,
      role: req.adminUser?.role || 'admin'
    };
    const secretEnvFallbacks = {
      postbackToken,
      shopeeAppSecret: process.env.SHOPEE_APP_SECRET || '',
      tiktokAppSecret: process.env.TIKTOK_APP_SECRET || '',
      turnstileSecretKey: process.env.TURNSTILE_SECRET_KEY || '',
      accesstradeApiKey: process.env.ACCESSTRADE_API_KEY || '',
      addlivetagApiKey: process.env.ADDLIVETAG_API_KEY || '',
      resendApiKey: process.env.RESEND_API_KEY || ''
    };
    for (const sKey of SENSITIVE_SETTING_KEYS) {
      if (shouldReveal) {
        safeSettings[sKey] = db.settings[sKey] || secretEnvFallbacks[sKey] || '';
      } else {
        safeSettings[sKey] = (db.settings[sKey] || secretEnvFallbacks[sKey]) ? '***' : '';
      }
    }

    const recentSettingsChanges = (Array.isArray(db.auditLogs) ? db.auditLogs : [])
      .filter((a) => a && a.action === 'update_settings')
      .slice(0, 15)
      .map((a) => ({
        id: a.id,
        adminName: a.adminName || 'Quản Trị Viên',
        createdAt: a.createdAt,
        keysUpdated: Array.isArray(a.details?.keysUpdated) ? a.details.keysUpdated : [],
        changes: a.details?.changes && typeof a.details.changes === 'object' ? a.details.changes : null,
        passwordChanged: Boolean(a.details?.passwordChanged)
      }));

    logger.logLeave('GET /api/admin/settings');
    return res.json({ settings: safeSettings, recentSettingsChanges });
  }));

  app.get('/api/admin/settings/history', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/settings/history');
    const db = ensureDbLoaded();
    const limit = Math.min(50, Math.max(1, Number(req.query?.limit || 30)));
    const history = (Array.isArray(db.auditLogs) ? db.auditLogs : [])
      .filter((a) => a && a.action === 'update_settings')
      .slice(0, limit)
      .map((a) => ({
        id: a.id,
        adminName: a.adminName || 'Quản Trị Viên',
        createdAt: a.createdAt,
        keysUpdated: Array.isArray(a.details?.keysUpdated) ? a.details.keysUpdated : [],
        changes: a.details?.changes && typeof a.details.changes === 'object' ? a.details.changes : null,
        passwordChanged: Boolean(a.details?.passwordChanged)
      }));
    logger.logLeave('GET /api/admin/settings/history', { count: history.length });
    return res.json({ history });
  }));

  app.post('/api/admin/settings', asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/settings');
    if (!requireAdmin(req, res)) return;

    const db = ensureDbLoaded();
    const body = req.body || {};

    // Optimistic concurrency guard when client passes expectedSettingsVersion
    const currentVersion = Number(db.settings.settingsVersion || 1);
    if (body.expectedSettingsVersion !== undefined && body.expectedSettingsVersion !== null) {
      const expected = Number(body.expectedSettingsVersion);
      if (Number.isFinite(expected) && expected !== currentVersion) {
        return res.status(409).json({
          error: 'Cấu hình vừa được cập nhật ở phiên/tab khác. Vui lòng tải lại để tránh ghi đè dữ liệu.',
          code: 'SETTINGS_VERSION_CONFLICT',
          currentVersion
        });
      }
    }

    // Snapshot previous values before mutation for accurate audit diff
    const beforeSnapshot = JSON.parse(JSON.stringify(db.settings || {}));

    const textKeys = [
      'siteName',
      'shopeeMode',
      'shopeeAffiliateId',
      'shopeeAppId',
      'tiktokMode',
      'tiktokAppKey',
      'tiktokDeepLinkTemplate',
      'shortenerProvider',
      'supportZalo',
      'mailFrom'
    ];

    for (const key of textKeys) {
      if (body[key] !== undefined) {
        db.settings[key] = String(body[key] || '').trim();
      }
    }

    if (body.zaloGroupUrl !== undefined) {
      const rawZalo = String(body.zaloGroupUrl || '').trim();
      if (rawZalo) {
        if (!isValidZaloGroupUrl(rawZalo)) {
          return res.status(400).json({ error: 'Đường dẫn nhóm Zalo không hợp lệ. Phải là đường dẫn HTTPS đến zalo.me.' });
        }
        db.settings.zaloGroupUrl = normalizeZaloTarget(rawZalo);
      } else {
        db.settings.zaloGroupUrl = '';
      }
    }

    if (body.zaloWidgetEnabled !== undefined) {
      db.settings.zaloWidgetEnabled = Boolean(body.zaloWidgetEnabled);
    }

    if (body.zaloGroupUrl === undefined) {
      migrateZaloSettings(db);
    }

    // Strict finite numeric validation to prevent NaN contamination
    if (body.cashbackPercent !== undefined) {
      const v = Number(body.cashbackPercent);
      if (!Number.isFinite(v) || v < 1 || v > 100) {
        return res.status(400).json({ error: 'Tỷ lệ hoàn tiền (cashbackPercent) phải là số từ 1% đến 100%.' });
      }
      db.settings.cashbackPercent = Math.round(v);
    }

    if (body.taxDeductPercent !== undefined) {
      const v = Number(body.taxDeductPercent);
      if (!Number.isFinite(v) || v < 0 || v > 50) {
        return res.status(400).json({ error: 'Thuế khấu trừ (taxDeductPercent) phải là số từ 0% đến 50%.' });
      }
      db.settings.taxDeductPercent = Math.round(v);
    }

    if (body.minWithdrawAmount !== undefined) {
      const v = Number(body.minWithdrawAmount);
      if (!Number.isFinite(v) || v < 10000 || v > 100000000) {
        return res.status(400).json({ error: 'Hạn mức rút tiền tối thiểu phải là số từ 10.000đ đến 100.000.000đ.' });
      }
      db.settings.minWithdrawAmount = Math.round(v);
    }

    if (body.referralBonusPercent !== undefined) {
      const v = Number(body.referralBonusPercent);
      if (!Number.isFinite(v) || v < 0 || v > 20) {
        return res.status(400).json({ error: 'Thưởng giới thiệu (referralBonusPercent) phải là số từ 0% đến 20%.' });
      }
      db.settings.referralBonusPercent = Math.round(v);
    }

    if (body.referralBountyAmount !== undefined) {
      const v = Number(body.referralBountyAmount);
      if (!Number.isFinite(v) || v < 0 || v > 1000000) {
        return res.status(400).json({ error: 'Thưởng giới thiệu đơn đầu (referralBountyAmount) phải từ 0đ đến 1.000.000đ.' });
      }
      db.settings.referralBountyAmount = Math.round(v);
    }

    // Only update secret fields if not masked placeholder
    for (const sKey of SENSITIVE_SETTING_KEYS) {
      if (body[sKey] && body[sKey] !== '********' && body[sKey] !== '***' && !String(body[sKey]).startsWith('***')) {
        db.settings[sKey] = String(body[sKey]).trim();
      }
    }

    if (body.vipTiersEnabled !== undefined) {
      db.settings.vipTiersEnabled = Boolean(body.vipTiersEnabled);
    }

    if (body.vipTiers !== undefined) {
      if (!Array.isArray(body.vipTiers) || body.vipTiers.length === 0) {
        return res.status(400).json({ error: 'Danh sách bậc VIP không hợp lệ.' });
      }
      const normalized = [];
      const seenCodes = new Set();
      for (let i = 0; i < body.vipTiers.length; i++) {
        const raw = body.vipTiers[i] || {};
        const code = String(raw.code || '').trim().toLowerCase();
        const name = String(raw.name || '').trim();
        const icon = String(raw.icon || '🏅').trim().slice(0, 8);
        const minSpend = Number(raw.minSpend);
        const cashbackPercent = Number(raw.cashbackPercent);
        if (!code || seenCodes.has(code)) {
          return res.status(400).json({ error: `Mã bậc VIP không hợp lệ hoặc bị trùng tại dòng ${i + 1}.` });
        }
        seenCodes.add(code);
        if (!name || name.length > 60) {
          return res.status(400).json({ error: `Tên bậc VIP không hợp lệ tại dòng ${i + 1}.` });
        }
        if (!Number.isFinite(minSpend) || minSpend < 0) {
          return res.status(400).json({ error: `Ngưỡng chi tiêu không hợp lệ tại bậc ${name}.` });
        }
        if (!Number.isFinite(cashbackPercent) || cashbackPercent < 0) {
          return res.status(400).json({ error: `Tỷ lệ % hoàn tiền không hợp lệ tại bậc ${name}.` });
        }
        normalized.push({
          code,
          name,
          icon,
          minSpend: Math.round(minSpend),
          cashbackPercent: Math.round(cashbackPercent * 100) / 100
        });
      }
      normalized.sort((a, b) => a.minSpend - b.minSpend);
      for (let i = 1; i < normalized.length; i++) {
        if (normalized[i].minSpend <= normalized[i - 1].minSpend) {
          return res.status(400).json({ error: 'Ngưỡng chi tiêu giữa các bậc VIP phải tăng dần và không trùng nhau.' });
        }
      }
      db.settings.vipTiers = normalized;
    }

    if (body.leaderboardSeason && typeof body.leaderboardSeason === 'object') {
      const rawMode = String(body.leaderboardSeason.mode || 'all_time').trim().toLowerCase();
      if (!VALID_LEADERBOARD_SEASON_MODES.includes(rawMode)) {
        return res.status(400).json({ error: 'Chế độ mùa giải BXH không hợp lệ (chỉ hỗ trợ all_time, weekly, monthly, yearly).' });
      }
      db.settings.leaderboardSeason = {
        mode: rawMode,
        seasonName: String(body.leaderboardSeason.seasonName || '').trim().slice(0, 60),
        showAllTimeTab: body.leaderboardSeason.showAllTimeTab !== false
      };
      leaderboardCache.version = -1;
    }

    if (body.leaderboardRewards && typeof body.leaderboardRewards === 'object') {
      db.settings.leaderboardRewards = getNormalizedLeaderboardRewards({
        leaderboardRewards: body.leaderboardRewards
      });
      leaderboardCache.version = -1;
    }

    let adminPasswordChangedUser = null;
    if (body.newAdminPassword) {
      const cleanNewPass = String(body.newAdminPassword).trim();
      if (cleanNewPass.length < 6) {
        return res.status(400).json({ error: 'Mật khẩu mới phải có ít nhất 6 ký tự.' });
      }
      const adminUser = req.adminUser || db.users.find((u) => u.role === 'admin');
      if (!adminUser) {
        return res.status(400).json({ error: 'Không tìm thấy tài khoản quản trị viên.' });
      }
      if (!body.currentPassword || !(await verifyPasswordAsync(body.currentPassword, adminUser.passwordHash))) {
        return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng hoặc chưa được cung cấp.' });
      }
      adminUser.passwordHash = await hashPasswordAsync(cleanNewPass);
      adminPasswordChangedUser = adminUser;
    }

    // Compute real before -> after diff (masking all sensitive keys)
    const sensitiveSet = new Set(SENSITIVE_SETTING_KEYS);
    const changes = {};
    const candidateKeys = Object.keys(body).filter(
      (k) => k !== 'currentPassword' && k !== 'newAdminPassword' && k !== 'expectedSettingsVersion'
    );
    for (const k of candidateKeys) {
      const prevVal = beforeSnapshot[k];
      const nextVal = db.settings[k];
      if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
        if (sensitiveSet.has(k)) {
          changes[k] = { from: prevVal ? '***' : '(trống)', to: nextVal ? '*** (đã cập nhật)' : '(trống)' };
        } else {
          changes[k] = { from: prevVal ?? null, to: nextVal ?? null };
        }
      }
    }
    const changedKeys = Object.keys(changes);
    if (changedKeys.length > 0 || adminPasswordChangedUser) {
      db.settings.settingsVersion = currentVersion + 1;
    }

    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'update_settings',
      targetId: 'settings',
      details: {
        keysUpdated: changedKeys.length > 0 ? changedKeys : candidateKeys,
        changes,
        passwordChanged: Boolean(adminPasswordChangedUser)
      }
    });

    await saveDb(db);
    if (adminPasswordChangedUser) {
      await revokeUserSessions(adminPasswordChangedUser.id);
      const freshAdmin = ensureDbLoaded().users.find((u) => u.id === adminPasswordChangedUser.id) || adminPasswordChangedUser;
      const freshToken = createToken(freshAdmin);
      const freshRefresh = await createRefreshSession(freshAdmin, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, freshToken, freshRefresh.policy.accessTtlSec);
      setRefreshCookie(res, freshRefresh.rawRefreshToken, freshRefresh.policy.idleTtlSec);
    }
    logger.logLeave('POST /api/admin/settings', { changedCount: changedKeys.length, version: db.settings.settingsVersion });
    return res.json({
      status: 'ok',
      settingsVersion: Number(db.settings.settingsVersion || currentVersion),
      changesCount: changedKeys.length
    });
  }));

  // Admin: Distribute Leaderboard Top 3 Period Rewards (anti-fraud minSpend + budget cap + dedupe + audit)
  app.post('/api/admin/leaderboard/distribute-rewards', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/leaderboard/distribute-rewards');
    const db = ensureDbLoaded();
    const rewards = getNormalizedLeaderboardRewards(db.settings);
    if (!rewards.enabled) {
      return res.status(400).json({ error: 'Vui lòng bật "Phần thưởng Top 3 theo kỳ" và lưu cài đặt trước khi chốt thưởng.' });
    }

    const tab = String(req.body?.tab || 'spend').trim().toLowerCase() === 'cashback' ? 'cashback' : 'spend';
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const periodParam = String(req.body?.period || seasonCfg.mode || 'all_time').trim().toLowerCase();
    const seasonWindow = resolveSeasonWindow(seasonCfg, periodParam, Date.now());
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);
    const ranked = tab === 'cashback' ? rankedCashback : rankedSpend;

    const periodTag = `${seasonWindow.activePeriod}_${getVietnamDateKey()}_${tab}`;
    const awardedLog = Array.isArray(db.settings.leaderboardAwardedPeriods) ? db.settings.leaderboardAwardedPeriods : [];
    if (awardedLog.includes(periodTag)) {
      return res.status(409).json({ error: `Kỳ ${seasonWindow.label} (${tab === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'}) đã được chốt thưởng hôm nay rồi.` });
    }

    const rankKeys = ['top1', 'top2', 'top3'];
    const eligible = ranked
      .slice(0, 3)
      .filter((r) => Number(r.totalSpend || 0) >= rewards.minSpend);

    if (eligible.length === 0) {
      return res.status(400).json({
        error: `Chưa có thành viên Top 3 nào đạt ngưỡng chi tiêu tối thiểu ${rewards.minSpend.toLocaleString('vi-VN')}đ.`
      });
    }

    let totalBudgetUsed = 0;
    const winners = [];

    for (let i = 0; i < eligible.length; i += 1) {
      const entry = eligible[i];
      const rankNum = i + 1;
      const spec = rewards.ranks[rankKeys[i]];
      const userObj = (db.users || []).find((u) => u.id === entry.userId && !u.isDeleted && !u.accountLocked);
      if (!userObj || !spec) continue;

      if (rewards.rewardType === 'wallet_bonus' && spec.value > 0) {
        if (rewards.budgetLimit > 0 && totalBudgetUsed + spec.value > rewards.budgetLimit) {
          return res.status(400).json({
            error: `Tổng thưởng (${(totalBudgetUsed + spec.value).toLocaleString('vi-VN')}đ) vượt ngân sách tối đa/kỳ (${rewards.budgetLimit.toLocaleString('vi-VN')}đ).`
          });
        }
        await withUserLock(userObj.id, async () => {
          const refId = `lb_reward:${periodTag}:${userObj.id}`;
          appendLedgerEntry(
            userObj.id,
            'referral_bonus',
            spec.value,
            refId,
            `Thưởng Top #${rankNum} ${tab === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'} (${seasonWindow.label}): +${spec.value.toLocaleString('vi-VN')}đ`
          );
          recalculateUserWallet(userObj.id, { persist: false });
        });
        totalBudgetUsed += spec.value;
      }

      const boardName = tab === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
      void createNotification({
        userId: userObj.id,
        type: 'lb_reward_won',
        title: `Chúc mừng Top #${rankNum} ${boardName}!`,
        message: `Bạn nhận được phần thưởng "${spec.label}" & danh hiệu ${spec.badge} (${seasonWindow.label}).`,
        dedupeKey: `lb_reward:${periodTag}:${userObj.id}`,
        metadata: { targetView: 'leaderboard', lbTab: tab, rank: rankNum, reward: spec.label, badge: spec.badge }
      }).catch(() => {});

      winners.push({
        rank: rankNum,
        code: userObj.code,
        name: userObj.name,
        reward: spec.label,
        badge: spec.badge
      });
    }

    awardedLog.push(periodTag);
    db.settings.leaderboardAwardedPeriods = awardedLog.slice(-60);

    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'distribute_leaderboard_rewards',
      targetId: periodTag,
      details: { tab, period: seasonWindow.activePeriod, rewardType: rewards.rewardType, totalBudgetUsed, winners }
    });

    await saveDb(db);
    logger.logLeave('POST /api/admin/leaderboard/distribute-rewards', { winnersCount: winners.length, totalBudgetUsed });
    return res.json({ status: 'ok', winners, totalBudgetUsed });
  }));

  // Loyalty & Leaderboard Reward V2 APIs (Independent 2-Board Config, Budget Forecast, Preview, Settle, History, Revoke)
  app.get('/api/admin/leaderboard/config-v2', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const configV2 = getNormalizedLeaderboardConfigV2(db.settings);
    return res.json({
      ok: true,
      configV2,
      presets: Object.values(REWARD_PRESETS),
      budgets: {
        spend: estimateBoardBudget(configV2.boards.spend),
        cashback: estimateBoardBudget(configV2.boards.cashback)
      }
    });
  }));

  app.post('/api/admin/leaderboard/config-v2', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const normalized = getNormalizedLeaderboardConfigV2({
      leaderboardConfigV2: req.body?.configV2 || req.body,
      leaderboardRewards: db.settings.leaderboardRewards
    });
    const spendBudget = estimateBoardBudget(normalized.boards.spend);
    const cbBudget = estimateBoardBudget(normalized.boards.cashback);

    if (normalized.boards.spend.enabled && spendBudget.warningLevel === 'exceeded') {
      return res.status(400).json({
        error: `Bảng Đại Gia LiLa có tổng chi phí tối đa (${spendBudget.totalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${spendBudget.budgetLimit.toLocaleString('vi-VN')}đ).`
      });
    }
    if (normalized.boards.cashback.enabled && cbBudget.warningLevel === 'exceeded') {
      return res.status(400).json({
        error: `Bảng Vua Hoàn Tiền có tổng chi phí tối đa (${cbBudget.totalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${cbBudget.budgetLimit.toLocaleString('vi-VN')}đ).`
      });
    }

    db.settings.leaderboardConfigV2 = normalized;
    leaderboardCache.version = -1;
    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'update_leaderboard_config_v2',
      targetId: 'leaderboardConfigV2',
      details: {
        spendEnabled: normalized.boards.spend.enabled,
        spendBudget: spendBudget.totalWorstCase,
        cashbackEnabled: normalized.boards.cashback.enabled,
        cashbackBudget: cbBudget.totalWorstCase
      }
    });
    await saveDb(db);
    return res.json({
      ok: true,
      configV2: normalized,
      budgets: { spend: spendBudget, cashback: cbBudget }
    });
  }));

  app.post('/api/admin/leaderboard/seasons/preview', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const boardType = String(req.body?.boardType || 'spend').trim().toLowerCase() === 'cashback' ? 'cashback' : 'spend';
    const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
    const boardCfg = cfgV2.boards[boardType];
    const periodParam = String(req.body?.periodMode || boardCfg.periodMode || 'monthly').trim().toLowerCase();
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const seasonWindow = resolveSeasonWindow(seasonCfg, periodParam === 'off' ? 'monthly' : periodParam, Date.now());
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);
    const rankedList = boardType === 'cashback' ? rankedCashback : rankedSpend;

    const preview = await previewSeasonSettlement({ db, boardType, rankedList, seasonWindow });
    return res.json({ ok: true, preview });
  }));

  app.post('/api/admin/leaderboard/seasons/settle', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const boardType = String(req.body?.boardType || 'spend').trim().toLowerCase() === 'cashback' ? 'cashback' : 'spend';
    const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
    const boardCfg = cfgV2.boards[boardType];
    const periodParam = String(req.body?.periodMode || boardCfg.periodMode || 'monthly').trim().toLowerCase();
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const seasonWindow = resolveSeasonWindow(seasonCfg, periodParam === 'off' ? 'monthly' : periodParam, Date.now());
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);
    const rankedList = boardType === 'cashback' ? rankedCashback : rankedSpend;
    const excludedUserIds = Array.isArray(req.body?.excludedUserIds) ? req.body.excludedUserIds : [];

    try {
      const result = await settleSeasonRewards({
        db,
        boardType,
        rankedList,
        seasonWindow,
        adminUser: req.adminUser,
        excludedUserIds,
        withUserLock,
        appendLedgerEntry,
        recalculateUserWallet,
        createNotification,
        recordAuditLog,
        saveDb
      });
      leaderboardCache.version = -1;
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(err.status || 400).json({ ok: false, error: err.message });
    }
  }));

  app.get('/api/admin/leaderboard/seasons/history', requireAdmin, asyncHandler(async (req, res) => {
    const limit = Number(req.query.limit || 25);
    const data = await listSeasonHistory({ limit });
    return res.json({ ok: true, ...data });
  }));

  app.post('/api/admin/leaderboard/rewards/:id/revoke', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const rewardId = String(req.params.id || '').trim();
    const reason = String(req.body?.reason || 'Điều chỉnh sau đối soát').trim();
    try {
      const result = await revokeLeaderboardReward({
        db,
        rewardId,
        reason,
        adminUser: req.adminUser,
        withUserLock,
        appendLedgerEntry,
        recalculateUserWallet,
        createNotification,
        recordAuditLog,
        saveDb
      });
      leaderboardCache.version = -1;
      return res.json(result);
    } catch (err) {
      return res.status(err.status || 400).json({ ok: false, error: err.message });
    }
  }));

  app.get('/api/leaderboard/seasons', leaderboardLimiter, asyncHandler(async (req, res) => {
    const limit = Number(req.query.limit || 10);
    const seasons = await getPublicSeasonHallOfFame({ limit });
    return res.json({ ok: true, seasons });
  }));

  app.get('/api/leaderboard/my-history', asyncHandler(async (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
    const db = ensureDbLoaded();
    const limit = Number(req.query.limit || 20);
    const data = await getUserSeasonHistory({ db, userId: user.id, limit });
    return res.json({ ok: true, ...data });
  }));

  app.post('/api/admin/leaderboard/seasons/auto-snapshot', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const result = await autoSnapshotEndedSeasons({
      db,
      computeRankedListForWindow: (dbRef, boardType, prevWin) => {
        const { rankedSpend, rankedCashback } = computeLeaderboardData(dbRef, {
          activePeriod: prevWin.periodMode,
          startMs: prevWin.startMs,
          endMs: prevWin.endMs,
          label: prevWin.label
        });
        return boardType === 'cashback' ? rankedCashback : rankedSpend;
      }
    });
    return res.json({ ok: true, ...result });
  }));

  app.get('/api/admin/leaderboard/roi', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const limit = Number(req.query.limit || 12);
    const report = await getSeasonRoiReport({ db, limit });
    return res.json({ ok: true, ...report });
  }));

  app.post('/api/admin/orders', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/orders');
    const admin = req.adminUser;

    const db = ensureDbLoaded();
    const {
      id,
      orderSn,
      platform,
      userCode,
      productName,
      orderAmount,
      totalCommission,
      userCashbackAmount,
      status,
      expectedCurrentStatus,
      confirmNegativeWallet
    } = req.body || {};

    const orderById = id ? db.orders.find(o => o.id === id || orderId(o) === id) : null;
    if (id && !orderById) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    // Manual entries may omit the marketplace number. Keep a stable internal
    // identity for wallet/ledger operations, including later edits by ID.
    const cleanOrderSn = String(orderSn ?? '').trim().toUpperCase() ||
      orderById?.orderSn || `MANUAL-${crypto.randomUUID().toUpperCase()}`;
    if (cleanOrderSn.length < 4 || cleanOrderSn.length > 64) {
      return res.status(400).json({ error: 'Mã đơn hàng không hợp lệ (từ 4 đến 64 ký tự).' });
    }

    if (platform !== undefined && platform !== null && platform !== '') {
      const p = String(platform).toLowerCase();
      if (p !== 'shopee' && p !== 'tiktok') {
        return res.status(400).json({ error: 'Nền tảng đơn hàng không hợp lệ (shopee hoặc tiktok).' });
      }
    }
    const validPlatform = String(platform || orderById?.platform || '').toLowerCase() === 'tiktok' ? 'tiktok' : 'shopee';

    if (status !== undefined && status !== null && status !== '') {
      if (!['pending', 'approved', 'cancelled'].includes(status)) {
        return res.status(400).json({ error: 'Trạng thái đơn hàng không hợp lệ (pending, approved, cancelled).' });
      }
    }
    const validStatus = ['pending', 'approved', 'cancelled'].includes(status) ? status : 'pending';

    if (orderAmount !== undefined && orderAmount !== null && orderAmount !== '') {
      const rawOrderAmt = Number(orderAmount);
      if (!Number.isFinite(rawOrderAmt) || rawOrderAmt < 0) {
        return res.status(400).json({ error: 'Giá trị đơn hàng (orderAmount) phải là số hữu hạn không âm.' });
      }
    }
    const rawOrderAmt = Number(orderAmount);
    const validOrderAmt = Number.isFinite(rawOrderAmt) && rawOrderAmt >= 0 ? rawOrderAmt : 0;

    const hasTotalCommission = totalCommission !== undefined && totalCommission !== null && totalCommission !== '';
    if (hasTotalCommission) {
      const rawComm = Number(totalCommission);
      if (!Number.isFinite(rawComm) || rawComm < 0) {
        return res.status(400).json({ error: 'Hoa hồng (totalCommission) phải là số hữu hạn không âm.' });
      }
    }
    const rawComm = hasTotalCommission ? Number(totalCommission) : 0;
    const validComm = Number.isFinite(rawComm) && rawComm >= 0 ? rawComm : 0;

    let targetOrder = db.orders.find(
      (o) =>
        id ? (o.id === id || orderId(o) === id) : sameOrder(o, cleanOrderSn, validPlatform)
    );
    if (id && !targetOrder) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    if (targetOrder && !sameOrder(targetOrder, cleanOrderSn, validPlatform)) {
      return res.status(409).json({ error: 'Không thể đổi mã hoặc nền tảng của đơn đã tồn tại. Hãy tạo đơn riêng và đối soát đơn cũ.' });
    }
    migrateLegacyOrderIdentity(db);
    const targetOrderExisted = Boolean(targetOrder);

    const hasUserCodeInput = userCode !== undefined && String(userCode).trim() !== '';
    const rawCode = String(userCode || 'ADMIN').trim();
    let matchedClick = db.clicks.find((c) => c.clickId === rawCode) || null;
    let matchedUser = null;
    let isReassigningExistingOrder = false;

    if (targetOrderExisted && hasUserCodeInput) {
      const currentOrderCode = String(targetOrder.userCode || '').trim().toUpperCase();
      const inputUpper = rawCode.toUpperCase();
      const keepingGuestUnassigned = !targetOrder.userId && inputUpper === 'GUEST';
      if (!keepingGuestUnassigned) {
        const resolvedMember = resolveUniqueMemberByQuery(db, rawCode);
        if (!resolvedMember.ok) {
          return res.status(resolvedMember.status).json({
            ok: false,
            code: resolvedMember.code,
            error: resolvedMember.error
          });
        }
        matchedUser = resolvedMember.user;
        matchedClick = resolvedMember.matchedClick || matchedClick;
        isReassigningExistingOrder = (targetOrder.userId || null) !== matchedUser.id;
        if (isReassigningExistingOrder && String(targetOrder.status || 'pending').toLowerCase() === 'approved') {
          return res.status(409).json({
            ok: false,
            code: 'ORDER_APPROVED_REASSIGN_BLOCKED',
            error: 'Đơn hàng đã duyệt tiền vào ví. Không thể đổi người nhận trên đơn đã duyệt.'
          });
        }
        if (!isReassigningExistingOrder && currentOrderCode && currentOrderCode !== matchedUser.code) {
          isReassigningExistingOrder = true;
        }
      }
    } else if (hasUserCodeInput) {
      const resolvedMember = resolveUniqueMemberByQuery(db, rawCode);
      if (resolvedMember.ok) {
        matchedUser = resolvedMember.user;
        matchedClick = resolvedMember.matchedClick || matchedClick;
      } else if (rawCode.toUpperCase() !== 'ADMIN' && rawCode.toUpperCase() !== 'GUEST') {
        matchedClick = db.clicks.find((c) => c.clickId === rawCode) || null;
        matchedUser = matchedClick?.userId
          ? db.users.find((u) => u.id === matchedClick.userId && !u.isDeleted)
          : null;
      }
    }

    const effectiveOrderUser = matchedUser || (targetOrder?.userId
      ? db.users.find((u) => u.id === targetOrder.userId)
      : null);

    const cbRateToUse = targetOrder?.lockedCashbackRate ?? resolveUserCashbackRate(effectiveOrderUser, db.settings);
    const taxRateToUse = targetOrder?.lockedTaxRate ?? db.settings.taxDeductPercent;
    const split = calculateCommissionSplit(
      validComm,
      cbRateToUse,
      taxRateToUse
    );

    // Validation phase BEFORE any mutation to targetOrder
    const isProvidedCustom = userCashbackAmount !== undefined && userCashbackAmount !== null && String(userCashbackAmount).trim() !== '';
    let isExplicitPositiveCustom = false;
    let finalCustomVal = null;

    if (isProvidedCustom) {
      const rawCustom = Number(userCashbackAmount);
      if (!Number.isFinite(rawCustom) || rawCustom < 0) {
        return res.status(400).json({ error: 'Tiền hoàn tùy chỉnh phải là số hợp lệ không âm.' });
      }
      if (rawCustom > 0) {
        const effectiveNet = hasTotalCommission
          ? split.netCommission
          : Number(targetOrder?.netCommission || targetOrder?.grossCommission || 0);
        if (rawCustom > effectiveNet) {
          return res.status(400).json({
            error: `Tiền hoàn tùy chỉnh (${Math.round(rawCustom).toLocaleString('vi-VN')}đ) không được vượt quá hoa hồng thực nhận sau thuế (${effectiveNet.toLocaleString('vi-VN')}đ).`
          });
        }
        isExplicitPositiveCustom = true;
        finalCustomVal = Math.round(rawCustom);
      }
    }

    const prevOrderUserId = targetOrder?.userId || null;
    const prevOrderUserCode = targetOrder?.userCode || null;
    const prevOrderCashbackAmount = targetOrder ? Number(targetOrder.userCashbackAmount || 0) : null;
    const prevOrderStatus = targetOrder ? String(targetOrder.status || 'pending').toLowerCase() : null;

    if (targetOrder && expectedCurrentStatus) {
      const expectedNorm = String(expectedCurrentStatus).trim().toLowerCase();
      if (prevOrderStatus !== expectedNorm) {
        return res.status(409).json({
          error: 'Trạng thái đơn hàng đã thay đổi bởi thao tác khác. Vui lòng tải lại danh sách trước khi thực hiện lại.',
          code: 'ORDER_STATUS_CONFLICT',
          currentStatus: prevOrderStatus
        });
      }
    }

    if (
      targetOrder &&
      prevOrderStatus === 'approved' &&
      status &&
      validStatus !== 'approved' &&
      effectiveOrderUser &&
      !confirmNegativeWallet
    ) {
      const currentAvail = Number(effectiveOrderUser.balanceAvailable || 0);
      const revokeAmt = Math.max(0, Number(targetOrder.userCashbackAmount || 0));
      if (revokeAmt > 0 && currentAvail < revokeAmt) {
        const projected = currentAvail - revokeAmt;
        return res.status(409).json({
          error: `Khách hàng hiện chỉ còn ${currentAvail.toLocaleString('vi-VN')}đ khả dụng (có thể đã rút tiền). Thu hồi ${revokeAmt.toLocaleString('vi-VN')}đ sẽ khiến số dư về ${projected.toLocaleString('vi-VN')}đ. Vui lòng xác nhận nếu vẫn muốn tiếp tục.`,
          code: 'NEGATIVE_WALLET_WARNING',
          currentAvailable: currentAvail,
          revokeAmount: revokeAmt,
          projectedBalance: projected
        });
      }
    }

    if (targetOrder) {
      if (targetOrder.lockedCashbackRate === undefined || targetOrder.lockedCashbackRate === null) {
        targetOrder.lockedCashbackRate = targetOrder.cashbackRate ?? split.cashbackRate;
      }
      if (targetOrder.lockedTaxRate === undefined || targetOrder.lockedTaxRate === null) {
        targetOrder.lockedTaxRate = split.taxDeductPercent;
      }

      targetOrder.orderSn = cleanOrderSn;
      targetOrder.platform = validPlatform;
      if (hasUserCodeInput && matchedUser) {
        if (isReassigningExistingOrder) {
          targetOrder.lastAssignmentSnapshot = {
            userId: prevOrderUserId,
            userCode: prevOrderUserCode || 'GUEST',
            cashbackRate: targetOrder.cashbackRate ?? null,
            lockedCashbackRate: targetOrder.lockedCashbackRate ?? null,
            userCashbackAmount: Number(targetOrder.userCashbackAmount || 0),
            adminShareAmount: Number(targetOrder.adminShareAmount || 0),
            hasCustomCashback: Boolean(targetOrder.hasCustomCashback),
            assignedAt: new Date().toISOString(),
            assignedBy: admin?.id || 'admin'
          };
          targetOrder.assignedBy = admin?.id || 'admin';
          targetOrder.assignedAt = new Date().toISOString();
        }
        targetOrder.userCode = matchedUser.code;
        targetOrder.userId = matchedUser.id;
      }
      if (productName) targetOrder.productName = String(productName).slice(0, 150);
      if (orderAmount !== undefined && orderAmount !== null && orderAmount !== '') {
        targetOrder.orderAmount = validOrderAmt;
      }

      if (hasTotalCommission) {
        targetOrder.grossCommission = split.grossCommission;
        targetOrder.taxAmount = split.taxAmount;
        targetOrder.netCommission = split.netCommission;
        targetOrder.totalCommission = split.netCommission;
        targetOrder.cashbackRate = split.cashbackRate;
      }

      if (isExplicitPositiveCustom) {
        targetOrder.userCashbackAmount = finalCustomVal;
        targetOrder.hasCustomCashback = true;
      } else if (!isProvidedCustom) {
        // Modal order edit: if userCashbackAmount is undefined, null, or empty string,
        // do NOT set hasCustomCashback = true and do not reset cashback to 0!
        if (hasTotalCommission && !targetOrder.hasCustomCashback) {
          targetOrder.userCashbackAmount = split.userCashbackAmount;
        }
      } else {
        // Explicitly 0: do not set custom cashback
        if (hasTotalCommission) {
          targetOrder.userCashbackAmount = split.userCashbackAmount;
          targetOrder.hasCustomCashback = false;
        }
      }

      targetOrder.adminShareAmount = Math.max(
        0,
        Number(targetOrder.netCommission || targetOrder.grossCommission || 0) - Number(targetOrder.userCashbackAmount || 0)
      );

      if (status) {
        targetOrder.status = validStatus;
        targetOrder.statusUpdatedAt = new Date().toISOString();
      }
      targetOrder.statusSource = 'admin';
      targetOrder.updatedAt = new Date().toISOString();
    } else {
      let finalCashback = split.userCashbackAmount;
      let isCustom = false;
      if (isExplicitPositiveCustom) {
        finalCashback = finalCustomVal;
        isCustom = true;
      }

      targetOrder = {
        id: orderId({ orderSn: cleanOrderSn, platform: validPlatform }),
        orderSn: cleanOrderSn,
        platform: validPlatform,
        clickId: matchedClick ? matchedClick.clickId : null,
        userCode: matchedUser ? matchedUser.code : rawCode.toUpperCase(),
        userId: matchedUser ? matchedUser.id : null,
        productName: productName ? String(productName).slice(0, 150) : `Đơn hàng #${cleanOrderSn}`,
        orderAmount: validOrderAmt,
        grossCommission: split.grossCommission,
        taxAmount: split.taxAmount,
        netCommission: split.netCommission,
        totalCommission: split.netCommission,
        cashbackRate: split.cashbackRate,
        lockedCashbackRate: split.cashbackRate,
        lockedTaxRate: split.taxDeductPercent,
        userCashbackAmount: finalCashback,
        adminShareAmount: Math.max(0, split.netCommission - finalCashback),
        status: validStatus,
        statusSource: 'admin',
        hasCustomCashback: isCustom,
        createdAt: new Date().toISOString(),
        statusUpdatedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      db.orders.unshift(targetOrder);
    }

    recordAuditLog(db, {
      adminId: admin?.id || 'admin',
      adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
      action: targetOrderExisted ? 'update_order' : 'create_order',
      targetId: targetOrder.id,
      details: {
        orderSn: targetOrder.orderSn,
        previousStatus: prevOrderStatus,
        status: targetOrder.status,
        previousUserId: prevOrderUserId,
        previousUserCode: prevOrderUserCode,
        newUserId: targetOrder.userId || null,
        newUserCode: targetOrder.userCode || null,
        previousCashbackAmount: prevOrderCashbackAmount,
        userCashbackAmount: targetOrder.userCashbackAmount,
        hasCustomCashback: targetOrder.hasCustomCashback,
        confirmNegativeWallet: Boolean(confirmNegativeWallet)
      }
    });

    await withOrderedUserLocks(
      [prevOrderUserId, targetOrder?.userId, matchedUser?.id],
      async () => {
        recalculateAffectedWallets(
          [
            prevOrderUserId,
            prevOrderUserCode,
            targetOrder?.userId,
            targetOrder?.userCode,
            matchedUser?.id,
            matchedUser?.code
          ],
          { persist: false }
        );
        await saveDb(db);
      }
    );

    logger.logLeave('POST /api/admin/orders', { orderSn: targetOrder.orderSn, status: targetOrder.status, cashback: targetOrder.userCashbackAmount });
    return res.json({ order: targetOrder });
  }));

  // Dedicated endpoint to safely assign/reassign customer on a pending/unassigned order with snapshot + Undo support
  app.post('/api/admin/orders/:id/assign-user', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/orders/:id/assign-user');
    const admin = req.adminUser;
    const targetId = String(req.params.id || '').trim();
    const {
      userQuery,
      userCode,
      expectedCurrentStatus,
      expectedUserId,
      recalculateVipRate = true
    } = req.body || {};

    const cleanQuery = String(userQuery ?? userCode ?? '').trim();
    if (!cleanQuery || cleanQuery.toUpperCase() === 'GUEST') {
      return res.status(400).json({
        ok: false,
        code: 'INVALID_MEMBER_QUERY',
        error: 'Vui lòng nhập mã thành viên (REF-...) hoặc số điện thoại hợp lệ.'
      });
    }

    const db = ensureDbLoaded();
    migrateLegacyOrderIdentity(db);
    const preliminary = db.orders.find((o) => o.id === targetId || orderId(o) === targetId);
    if (!preliminary) {
      return res.status(404).json({ ok: false, code: 'ORDER_NOT_FOUND', error: 'Không tìm thấy đơn hàng.' });
    }

    const resolvedMember = resolveUniqueMemberByQuery(db, cleanQuery);
    if (!resolvedMember.ok) {
      return res.status(resolvedMember.status).json({
        ok: false,
        code: resolvedMember.code,
        error: resolvedMember.error
      });
    }

    const result = await withOrderedUserLocks(
      [preliminary.userId, resolvedMember.user.id],
      async () => {
        const order = db.orders.find((o) => o.id === targetId || orderId(o) === targetId);
        if (!order) {
          return { status: 404, body: { ok: false, code: 'ORDER_NOT_FOUND', error: 'Không tìm thấy đơn hàng.' } };
        }

        const currentStatus = String(order.status || 'pending').toLowerCase();
        if (expectedCurrentStatus !== undefined && expectedCurrentStatus !== null && String(expectedCurrentStatus).trim() !== '') {
          const expectedNorm = String(expectedCurrentStatus).trim().toLowerCase();
          if (currentStatus !== expectedNorm) {
            return {
              status: 409,
              body: {
                ok: false,
                code: 'ORDER_STATUS_CONFLICT',
                error: 'Trạng thái đơn hàng đã thay đổi bởi thao tác khác. Vui lòng tải lại danh sách.',
                currentStatus
              }
            };
          }
        }
        if (expectedUserId !== undefined) {
          const normalizedExpectedUser = expectedUserId ? String(expectedUserId) : null;
          if ((order.userId || null) !== normalizedExpectedUser) {
            return {
              status: 409,
              body: {
                ok: false,
                code: 'ORDER_ASSIGNMENT_CONFLICT',
                error: 'Đơn hàng vừa được gắn cho khách hàng khác trước đó. Vui lòng tải lại danh sách.'
              }
            };
          }
        }
        if (currentStatus === 'approved') {
          return {
            status: 409,
            body: {
              ok: false,
              code: 'ORDER_APPROVED_REASSIGN_BLOCKED',
              error: 'Đơn hàng đã duyệt tiền vào ví. Không thể thay đổi người nhận trên đơn đã duyệt.'
            }
          };
        }
        if (currentStatus === 'cancelled') {
          return {
            status: 409,
            body: {
              ok: false,
              code: 'ORDER_CANCELLED_REASSIGN_BLOCKED',
              error: 'Đơn hàng đã hủy không thể gắn khách hàng.'
            }
          };
        }

        const targetUser = resolvedMember.user;
        if ((order.userId || null) === targetUser.id && String(order.userCode || '').toUpperCase() === String(targetUser.code || '').toUpperCase()) {
          return { status: 200, body: { ok: true, unchanged: true, canUndo: false, order } };
        }

        const prevUserId = order.userId || null;
        const prevUserCode = order.userCode || 'GUEST';
        const prevCashback = Number(order.userCashbackAmount || 0);
        const nowIso = new Date().toISOString();

        order.lastAssignmentSnapshot = {
          userId: prevUserId,
          userCode: prevUserCode,
          cashbackRate: order.cashbackRate ?? null,
          lockedCashbackRate: order.lockedCashbackRate ?? null,
          userCashbackAmount: prevCashback,
          adminShareAmount: Number(order.adminShareAmount || 0),
          hasCustomCashback: Boolean(order.hasCustomCashback),
          assignedAt: nowIso,
          assignedBy: admin?.id || 'admin'
        };

        order.userId = targetUser.id;
        order.userCode = targetUser.code;
        order.assignedBy = admin?.id || 'admin';
        order.assignedAt = nowIso;
        order.statusSource = 'admin';
        order.updatedAt = nowIso;

        if (recalculateVipRate !== false && !order.hasCustomCashback) {
          const newRate = resolveUserCashbackRate(targetUser, db.settings);
          const netComm = Math.max(0, Number(order.netCommission ?? order.totalCommission ?? 0));
          const newCashback = Math.round((netComm * newRate) / 100);
          order.cashbackRate = newRate;
          order.lockedCashbackRate = newRate;
          order.userCashbackAmount = newCashback;
          order.adminShareAmount = Math.max(0, netComm - newCashback);
        }

        recordAuditLog(db, {
          adminId: admin?.id || 'admin',
          adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
          action: 'assign_order_user',
          targetId: order.id,
          details: {
            orderSn: order.orderSn,
            previousUserId: prevUserId,
            previousUserCode: prevUserCode,
            newUserId: order.userId,
            newUserCode: order.userCode,
            previousCashbackAmount: prevCashback,
            newCashbackAmount: order.userCashbackAmount,
            recalculateVipRate: Boolean(recalculateVipRate !== false && !order.hasCustomCashback)
          }
        });

        recalculateAffectedWallets([prevUserId, prevUserCode, targetUser.id, targetUser.code], { persist: false });
        await saveDb(db);
        return { status: 200, body: { ok: true, canUndo: true, order } };
      }
    );

    logger.logLeave('POST /api/admin/orders/:id/assign-user', { targetId, status: result.status });
    return res.status(result.status).json(result.body);
  }));

  // Revert the most recent customer assignment on an order using its stored snapshot
  app.post('/api/admin/orders/:id/revert-assignment', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/orders/:id/revert-assignment');
    const admin = req.adminUser;
    const targetId = String(req.params.id || '').trim();
    const db = ensureDbLoaded();
    migrateLegacyOrderIdentity(db);

    const preliminary = db.orders.find((o) => o.id === targetId || orderId(o) === targetId);
    if (!preliminary) {
      return res.status(404).json({ ok: false, code: 'ORDER_NOT_FOUND', error: 'Không tìm thấy đơn hàng.' });
    }
    if (!preliminary.lastAssignmentSnapshot) {
      return res.status(400).json({
        ok: false,
        code: 'NO_ASSIGNMENT_SNAPSHOT',
        error: 'Không có lịch sử gắn khách gần nhất để hoàn tác.'
      });
    }

    const result = await withOrderedUserLocks(
      [preliminary.userId, preliminary.lastAssignmentSnapshot.userId],
      async () => {
        const order = db.orders.find((o) => o.id === targetId || orderId(o) === targetId);
        if (!order) {
          return { status: 404, body: { ok: false, code: 'ORDER_NOT_FOUND', error: 'Không tìm thấy đơn hàng.' } };
        }
        const snap = order.lastAssignmentSnapshot;
        if (!snap) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'NO_ASSIGNMENT_SNAPSHOT',
              error: 'Không có lịch sử gắn khách gần nhất để hoàn tác.'
            }
          };
        }
        const currentStatus = String(order.status || 'pending').toLowerCase();
        if (currentStatus !== 'pending') {
          return {
            status: 409,
            body: {
              ok: false,
              code: 'ORDER_STATUS_CONFLICT',
              error: 'Chỉ có thể hoàn tác gắn khách khi đơn hàng vẫn đang ở trạng thái chờ đối soát.'
            }
          };
        }

        const prevAssignedUserId = order.userId || null;
        const prevAssignedUserCode = order.userCode || null;
        const prevCashback = Number(order.userCashbackAmount || 0);

        order.userId = snap.userId || null;
        order.userCode = snap.userCode || 'GUEST';
        if (snap.cashbackRate !== null && snap.cashbackRate !== undefined) {
          order.cashbackRate = snap.cashbackRate;
        }
        if (snap.lockedCashbackRate !== undefined) {
          order.lockedCashbackRate = snap.lockedCashbackRate;
        }
        order.userCashbackAmount = Number(snap.userCashbackAmount || 0);
        order.adminShareAmount = Number(snap.adminShareAmount || 0);
        order.hasCustomCashback = Boolean(snap.hasCustomCashback);
        order.lastAssignmentSnapshot = null;
        order.updatedAt = new Date().toISOString();

        recordAuditLog(db, {
          adminId: admin?.id || 'admin',
          adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
          action: 'revert_order_assignment',
          targetId: order.id,
          details: {
            orderSn: order.orderSn,
            previousUserId: prevAssignedUserId,
            previousUserCode: prevAssignedUserCode,
            restoredUserId: order.userId,
            restoredUserCode: order.userCode,
            previousCashbackAmount: prevCashback,
            restoredCashbackAmount: order.userCashbackAmount
          }
        });

        recalculateAffectedWallets(
          [prevAssignedUserId, prevAssignedUserCode, order.userId, order.userCode],
          { persist: false }
        );
        await saveDb(db);
        return { status: 200, body: { ok: true, order } };
      }
    );

    logger.logLeave('POST /api/admin/orders/:id/revert-assignment', { targetId, status: result.status });
    return res.status(result.status).json(result.body);
  }));

  // Admin Delete Order
  app.post('/api/admin/orders/delete', asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/orders/delete');
    if (!requireAdmin(req, res)) return;

    const { id, orderSn, platform } = req.body || {};
    if (!id && !orderSn) {
      return res.status(400).json({ error: 'Thiếu ID hoặc Mã đơn hàng để xóa.' });
    }

    const db = ensureDbLoaded();
    const preliminary = db.orders.find(
      (o) =>
        id ? (o.id === id || orderId(o) === id) : sameOrder(o, orderSn, platform)
    );
    if (!preliminary) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng cần xóa.' });
    }
    if (String(preliminary.status || 'pending').toLowerCase() === 'approved') {
      return res.status(409).json({
        error: 'Không thể xóa trực tiếp đơn đã duyệt. Vui lòng Hoàn tác về Chờ đối soát trước khi xóa.',
        code: 'ORDER_APPROVED_DELETE_BLOCKED'
      });
    }

    const lockKey = preliminary.userId || 'global';
    const deletedOrder = await withUserLock(lockKey, async () => {
      const idx = db.orders.findIndex(
        (o) =>
          id ? (o.id === id || orderId(o) === id) : sameOrder(o, orderSn, platform)
      );
      if (idx === -1) return null;

      const [removed] = db.orders.splice(idx, 1);
      recordAuditLog(db, {
        adminId: req.adminUser?.id || 'admin',
        adminName: req.adminUser?.name || 'Quản Trị Viên',
        action: 'delete_order',
        targetId: removed.id,
        details: { orderSn: removed.orderSn, previousStatus: removed.status, userId: removed.userId || null }
      });
      recalculateAffectedWallets([removed.userId, removed.userCode], { persist: false });
      await saveDb(db, { deletedOrders: [{ platform: removed.platform || "shopee", sn: removed.orderSn }] });
      return removed;
    });

    if (!deletedOrder) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng cần xóa.' });
    }

    logger.logLeave('POST /api/admin/orders/delete', { orderSn: deletedOrder.orderSn });
    return res.json({ status: 'ok', message: `Đã xóa đơn hàng #${deletedOrder.orderSn} thành công!` });
  }));

  // Admin CSV Import (Payload limit 200kb, max 500 rows per batch)
  app.post('/api/admin/import-orders', express.json({ limit: '200kb' }), asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/import-orders');
    if (!requireAdmin(req, res)) return;

    const { rows } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'Không có dữ liệu đơn hàng để nhập.' });
    }

    if (rows.length > 500) {
      return res.status(400).json({ error: 'Mỗi lần nhập tối đa 500 dòng để đảm bảo hiệu năng máy chủ.' });
    }

    // Validate the entire batch before touching financial state. UI validation
    // alone is insufficient, including when an older client posts directly.
    const uniqueRows = new Map();
    for (const row of rows) {
      if (!row || !/^[A-Za-z0-9_.-]{2,64}$/.test(String(row.orderSn || '')) ||
          !['shopee', 'tiktok'].includes(row.platform) ||
          !['pending', 'approved', 'cancelled'].includes(row.status) ||
          ![row.totalCommission, row.orderAmount].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 100) ||
          (row.eventTime != null && (!Number.isSafeInteger(row.eventTime) || row.eventTime <= 0))) {
        return res.status(400).json({ error: 'Dữ liệu nhập không hợp lệ: kiểm tra mã đơn, sàn, trạng thái, số tiền và thời điểm báo cáo.' });
      }
      const key = JSON.stringify([row.platform, row.orderSn.toUpperCase()]);
      const previous = uniqueRows.get(key);
      if (previous && ['status', 'userCode', 'totalCommission', 'orderAmount', 'eventTime'].some(k => previous[k] !== row[k])) {
        return res.status(400).json({ error: 'Các dòng cùng mã đơn có dữ liệu đối soát mâu thuẫn.' });
      }
      uniqueRows.set(key, row);
    }

    const db = ensureDbLoaded();
    let importedCount = 0;
    const errors = [];
    const affectedUsers = new Set();

    const preparedRows = [...uniqueRows.values()];
    for (let i = 0; i < preparedRows.length; i++) {
      const r = preparedRows[i];
      if (!r || typeof r !== 'object') {
        errors.push(`Dòng ${i + 1}: Dữ liệu không hợp lệ.`);
        continue;
      }
      const orderSn = String(r.orderSn || '').trim().toUpperCase();
      if (!orderSn) {
        errors.push(`Dòng ${i + 1}: Thiếu mã đơn hàng.`);
        continue;
      }

      try {
        const existing = db.orders.find(o => sameOrder(o, orderSn, r.platform));
        const incomingTime = parseTimestamp(r.eventTime);
        const existingTime = parseTimestamp(existing?.eventTime);
        const incomingGross = Math.round(r.totalCommission);
        const incomingAmount = Math.round(r.orderAmount);
        if (existing && incomingTime && existingTime && incomingTime < existingTime) {
          throw new Error('Báo cáo cũ hơn dữ liệu đã nhập; đã bỏ qua.');
        }
        if (existing && incomingTime && incomingTime === existingTime &&
            (existing.status !== r.status || Math.round(Number(existing.grossCommission || 0)) !== incomingGross || Math.round(Number(existing.orderAmount || 0)) !== incomingAmount)) {
          throw new Error('Hai báo cáo cùng thời điểm có dữ liệu khác nhau; cần đối soát thủ công.');
        }
        if (existing?.status === 'cancelled' && r.status === 'approved' && !incomingTime) {
          throw new Error('Cần thời điểm xuất báo cáo để duyệt lại đơn đã hủy. Hãy giữ tên file gốc Shopee.');
        }
        if (existing?.userId) affectedUsers.add(existing.userId);
        if (existing?.userCode) affectedUsers.add(existing.userCode);
        const attributionId = String(r.userCode || r.sub1 || '').split('-')[0].trim();
        if (attributionId) await findClickById(attributionId, { forAttribution: true });
        const syncedOrd = upsertNetworkOrder(db, {
          orderSn,
          rawSubId: r.userCode || r.sub1 || '',
          grossCommission: incomingGross,
          orderAmount: incomingAmount,
          status: normalizeNetworkStatus(r.status),
          platform: r.platform,
          productName: r.productName,
          eventTime: r.eventTime
        });
        if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
        if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
        importedCount++;
      } catch (err) {
        errors.push(`Đơn #${orderSn}: ${err.message}`);
      }
    }

    if (importedCount > 0) {
      recalculateAffectedWallets(affectedUsers, { persist: false });
      recordAuditLog(db, {
        adminId: req.adminUser.id, adminName: req.adminUser.name,
        action: 'import_orders', targetId: 'csv',
        details: { importedCount, errorCount: errors.length, sourceRows: rows.length }
      });
      await saveDb(db);
    }
    logger.logLeave('POST /api/admin/import-orders', { importedCount, errorCount: errors.length });
    return res.json({ importedCount, errors });
  }));

  app.post('/api/admin/withdrawals/update', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/withdrawals/update');
    const admin = req.adminUser;

    const { id, status } = req.body || {};
    const ALLOWED_WITHDRAWAL_STATUSES = ['paid', 'rejected'];
    if (!ALLOWED_WITHDRAWAL_STATUSES.includes(status)) {
      return res.status(400).json({
        error: `Trạng thái rút tiền không hợp lệ. Chỉ chấp nhận duyệt: paid hoặc rejected.`
      });
    }

    if (getPgPool()) {
      const withdrawal = await settleWithdrawal(id, status, admin);
      notifyWithdrawalEvent(withdrawal, status);
      return res.json({ withdrawal });
    }
    const db = ensureDbLoaded();
    const wd = db.withdrawals.find((w) => w.id === id);
    if (!wd) {
      return res.status(404).json({ error: 'Không tìm thấy yêu cầu rút tiền.' });
    }

    if (wd.status === 'paid') {
      return res.status(400).json({ error: 'Lệnh rút tiền đã chi trả thành công, không thể thay đổi trạng thái.' });
    }
    if (wd.status === 'rejected') {
      return res.status(400).json({ error: 'Lệnh rút tiền đã bị từ chối trước đó, không thể thay đổi lại.' });
    }

    if (status === 'rejected') {
      await refundWithdrawal(db, wd, admin);
      notifyWithdrawalEvent(wd, 'rejected');
      logger.logLeave('POST /api/admin/withdrawals/update', { id, status: 'rejected' });
      return res.json({ withdrawal: wd });
    }

    await settleWithdrawal(wd.id, 'paid', admin);
    notifyWithdrawalEvent(wd, 'paid');

    logger.logLeave('POST /api/admin/withdrawals/update', { id, status: 'paid' });
    return res.json({ withdrawal: wd });
  }));

  // Admin Cancel Withdrawal (Unified refund handler, only allows cancelling pending withdrawals)
  const handleCancelWithdrawal = asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/withdrawals/cancel');
    const admin = req.adminUser;

    const { id } = req.body || {};
    if (!id) {
      return res.status(400).json({ error: 'Thiếu ID lệnh rút tiền cần hủy.' });
    }

    if (getPgPool()) {
      const withdrawal = await settleWithdrawal(id, 'rejected', admin);
      notifyWithdrawalEvent(withdrawal, 'rejected');
      return res.json({ status: 'ok', message: 'Đã hủy và hoàn tiền lệnh rút.', withdrawal });
    }
    const db = ensureDbLoaded();
    const wd = db.withdrawals.find((w) => w.id === id);
    if (!wd) {
      return res.status(404).json({ error: 'Không tìm thấy lệnh rút tiền.' });
    }

    if (wd.status === 'paid') {
      return res.status(400).json({
        error: 'Không thể hủy lệnh rút tiền đã chi trả thành công để bảo toàn sổ cái tài chính.'
      });
    }

    if (wd.status !== 'pending') {
      return res.status(400).json({
        error: `Chỉ có thể hủy lệnh rút tiền đang ở trạng thái pending (chờ duyệt). Trạng thái hiện tại: ${wd.status}.`
      });
    }

    await refundWithdrawal(db, wd, admin);
    notifyWithdrawalEvent(wd, 'rejected');


    logger.logLeave('POST /api/admin/withdrawals/cancel', { id });
    return res.json({ status: 'ok', message: `Đã hủy và hoàn tiền lệnh rút #${id} thành công!`, withdrawal: wd });
  });

  app.post('/api/admin/withdrawals/cancel', requireAdmin, handleCancelWithdrawal);
  app.post('/api/admin/withdrawals/delete', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/withdrawals/delete');
    const admin = req.adminUser;
    const { id, hardDelete } = req.body || {};

    if (!hardDelete) {
      return handleCancelWithdrawal(req, res);
    }
    if (!id) {
      return res.status(400).json({ error: 'Thiếu ID lệnh rút tiền cần xóa.' });
    }

    await archiveWithdrawal(id, admin);
    logger.logLeave('POST /api/admin/withdrawals/delete', { id, archived: true });
    return res.json({ status: 'ok', deleted: true, archived: true, message: `Đã lưu trữ lệnh rút tiền #${id}; lịch sử đối soát được giữ lại.` });
  }));

  // Legacy URL retained for older clients; inspection never deletes records.
  app.post('/api/admin/cleanup-test-data', requireAdmin, asyncHandler(async (req, res) => {
    await reloadStateFromPostgres({ strict: true });
    const report = inspectTestArtifacts(ensureDbLoaded());
    return res.json({ status: 'ok', ...report, message: `Chỉ kiểm tra: ${report.counts.users} tài khoản, ${report.counts.orders} đơn hàng và ${report.counts.withdrawals} lệnh rút cần rà soát. Không có dữ liệu nào bị xóa.` });
  }));

  // Admin User Management Action (Reset password, Lock/Unlock, Adjust balance, Reset balance, Delete)
  app.post('/api/admin/users/action', asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/users/action');
    if (!requireAdmin(req, res)) return;

    const { userId, action, newPassword, amount, note, customCashbackPercent } = req.body || {};
    if (!userId) return res.status(400).json({ error: 'Thiếu ID người dùng.' });

    const admin = req.adminUser || getAuthUser(req);
    const adminId = admin?.id || 'admin';
    const adminName = admin?.name || admin?.phone || admin?.code || 'Admin';

    const db = ensureDbLoaded();
    const targetUser = db.users.find((u) => u.id === userId);
    if (!targetUser) return res.status(404).json({ error: 'Không tìm thấy người dùng.' });

    if (action === 'reset_balance') {
      let currentAvailable = 0;
      await withUserLock(targetUser.id, async () => {
        recalculateUserWallet(targetUser.id, { persist: false });
        currentAvailable = Number(targetUser.balanceAvailable || 0);
        if (currentAvailable !== 0) {
          const refId = `admin_reset_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
          appendLedgerEntry(
            targetUser.id,
            'admin_adjustment',
            -currentAvailable,
            refId,
            'Quản trị viên đặt lại số dư về 0đ'
          );
        }
        recalculateUserWallet(targetUser.id, { persist: false });
        recordAuditLog(db, {
          adminId,
          adminName,
          action: 'reset_balance',
          targetId: targetUser.id,
          details: { userCode: targetUser.code, previousBalance: currentAvailable }
        });
        await saveDb(db);
      });

      logger.logLeave('POST /api/admin/users/action', { action, userCode: targetUser.code });
      return res.json({
        status: 'ok',
        message: `Đã đặt số dư khả dụng của ${targetUser.code} về 0đ thành công!`
      });
    }

    if (action === 'reset_password') {
      if (!newPassword || String(newPassword).trim().length < 6) {
        return res.status(400).json({ error: 'Mật khẩu mới phải có ít nhất 6 ký tự.' });
      }
      targetUser.passwordHash = await hashPasswordAsync(String(newPassword).trim());
      recordAuditLog(db, {
        adminId,
        adminName,
        action: 'reset_password',
        targetId: targetUser.id,
        details: { userCode: targetUser.code }
      });
      await saveDb(db);
      await revokeUserSessions(targetUser.id);
      logger.logLeave('POST /api/admin/users/action', { action, userCode: targetUser.code });
      return res.json({ status: 'ok', message: `Đã đổi mật khẩu cho ${targetUser.code} thành công!` });
    }

    if (action === 'toggle_lock') {
      if (targetUser.role === 'admin') {
        return res.status(400).json({ error: 'Không thể khóa tài khoản Quản trị viên tối cao.' });
      }
      targetUser.accountLocked = !targetUser.accountLocked;
      recordAuditLog(db, {
        adminId,
        adminName,
        action: 'toggle_lock',
        targetId: targetUser.id,
        details: { userCode: targetUser.code, accountLocked: targetUser.accountLocked }
      });
      await saveDb(db);
      await revokeUserSessions(targetUser.id);
      const msg = targetUser.accountLocked
        ? `Đã khóa tài khoản ${targetUser.code} (chặn đăng nhập & rút tiền)!`
        : `Đã mở khóa tài khoản cho ${targetUser.code}!`;
      logger.logLeave('POST /api/admin/users/action', { action, locked: targetUser.accountLocked });
      return res.json({ status: 'ok', accountLocked: targetUser.accountLocked, message: msg });
    }

    if (action === 'adjust_balance') {
      const rawAmt = Number(amount);
      if (!Number.isFinite(rawAmt) || isNaN(rawAmt) || rawAmt === Infinity || rawAmt === -Infinity || rawAmt === 0 || Math.abs(rawAmt) > 1000000000) {
        return res.status(400).json({
          error: 'Số tiền điều chỉnh không hợp lệ (phải là số hữu hạn, khác 0 và trong khoảng ±1 tỷ đ).'
        });
      }
      const num = Math.round(rawAmt);

      await withUserLock(targetUser.id, async () => {
        const refId = `admin_adj_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        appendLedgerEntry(
          targetUser.id,
          'admin_adjustment',
          num,
          refId,
          String(note || `Điều chỉnh từ Quản trị viên (${adminName})`).trim().slice(0, 100)
        );
        recalculateUserWallet(targetUser.id, { persist: false });
        recordAuditLog(db, {
          adminId,
          adminName,
          action: 'adjust_balance',
          targetId: targetUser.id,
          details: { userCode: targetUser.code, amount: num, note }
        });
        await saveDb(db);
      });



      logger.log('admin_audit', `Admin ${adminName} adjusted balance of ${targetUser.code} by ${num}`, {
        adminId,
        targetUserId: targetUser.id,
        amount: num
      });
      logger.logLeave('POST /api/admin/users/action', { action, amount: num });
      return res.json({
        status: 'ok',
        message: `Đã ghi nhận ${num > 0 ? '+' : ''}${num.toLocaleString('vi-VN')}đ vào Sổ cái của ${targetUser.code}!`
      });
    }

    if (action === 'delete') {
      if (targetUser.role === 'admin') {
        return res.status(400).json({ error: 'Không thể xóa tài khoản Quản trị viên tối cao.' });
      }

      if (targetUser.isDeleted) return res.json({ status: 'ok', message: 'Tài khoản đã được lưu trữ.' });
      targetUser.accountLocked = true;
      targetUser.isDeleted = true;
      targetUser.deletedAt = new Date().toISOString();
      targetUser.deletedByAdminId = adminId;
      // Preserve identity and attribution; all users are archived, never removed from state.
      recordAuditLog(db, { adminId, adminName, action: 'soft_delete', targetId: userId,
        details: { userCode: targetUser.code, reason: 'Admin archived account' } });
      await saveDb(db);
      await revokeUserSessions(targetUser.id);
      return res.json({ status: 'ok', message: `Đã vô hiệu hóa và lưu trữ tài khoản ${targetUser.code}.` });
    }

    if (action === 'set_cashback_rate') {
      const isReset =
        customCashbackPercent === null ||
        customCashbackPercent === undefined ||
        String(customCashbackPercent).trim() === '';
      let nextRate = null;
      if (!isReset) {
        const parsed = Number(customCashbackPercent);
        if (!Number.isFinite(parsed) || parsed < 0) {
          return res.status(400).json({ error: 'Tỷ lệ hoàn tiền riêng phải là số hợp lệ lớn hơn hoặc bằng 0%.' });
        }
        nextRate = Math.round(parsed * 100) / 100;
      }
      const oldRate = targetUser.customCashbackPercent ?? null;
      targetUser.customCashbackPercent = nextRate;
      recordAuditLog(db, {
        adminId,
        adminName,
        action: 'set_cashback_rate',
        targetId: targetUser.id,
        details: { userCode: targetUser.code, oldRate, newRate: nextRate }
      });
      await saveDb(db);
      logger.logLeave('POST /api/admin/users/action', { action, userCode: targetUser.code, newRate: nextRate });
      return res.json({
        status: 'ok',
        customCashbackPercent: nextRate,
        message: nextRate === null
          ? `Đã đưa ${targetUser.code} về tỷ lệ hoàn tiền mặc định.`
          : `Đã cập nhật tỷ lệ hoàn riêng cho ${targetUser.code} thành ${nextRate}%.`
      });
    }

    return res.status(400).json({ error: 'Thao tác không hợp lệ.' });
  }));

  // Admin Broadcast Notification to All Users
  app.post('/api/admin/notifications/broadcast', adminBroadcastLimiter, requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/notifications/broadcast');
    const admin = req.adminUser || getAuthUser(req);
    const adminId = admin?.id || 'admin';
    const adminName = admin?.name || admin?.phone || admin?.code || 'Admin';
    const { title, message } = req.body || {};
    const cleanTitle = String(title || '').trim();
    const cleanMessage = String(message || '').trim();

    if (!cleanTitle || cleanTitle.length > 150) {
      return res.status(400).json({ error: 'Tiêu đề thông báo không hợp lệ (1-150 ký tự).' });
    }
    if (!cleanMessage || cleanMessage.length > 1000) {
      return res.status(400).json({ error: 'Nội dung thông báo không hợp lệ (1-1000 ký tự).' });
    }

    const db = ensureDbLoaded();
    const created = await createNotification({
      userId: null,
      type: 'system_broadcast',
      title: cleanTitle,
      message: cleanMessage,
      metadata: { sentBy: adminName }
    });
    recordAuditLog(db, {
      adminId,
      adminName,
      action: 'broadcast_notification',
      targetId: created?.id || 'broadcast',
      details: { title: cleanTitle }
    });
    await saveDb(db);
    logger.logLeave('POST /api/admin/notifications/broadcast', { id: created?.id });
    return res.json({ status: 'ok', notification: created, message: 'Đã gửi thông báo đến toàn bộ thành viên!' });
  }));

  // Centralized express error handler
  app.use((err, req, res, _next) => {
    logger.error('express', 'Lỗi xử lý request chưa bắt', {
      path: req.path,
      method: req.method,
      error: err.message
    });
    if (res.headersSent) return;
    const status = err.httpStatus || err.status || 500;
    const message = status >= 500
      ? 'Đã có lỗi xảy ra trên hệ thống.'
      : (err.publicMessage || err.message);
    return res.status(status).json({ error: message });
  });

  // Periodic background auto-sync every 15 minutes on persistent server (Singleton timer)
  if (!process.env.VERCEL && !globalSyncTimer) {
    globalSyncTimer = setInterval(() => {
      triggerLazyAutoSyncIfNeeded();
    }, 15 * 60 * 1000);
    if (typeof globalSyncTimer.unref === 'function') globalSyncTimer.unref();
  }
}

module.exports = {
  registerCashbackRoutes,
  refundWithdrawal,
  AppError,
  upsertNetworkOrder,
  canTransitionOrderStatus,
  normalizeNetworkStatus,
  verifyWebhookRequest,
  getConfiguredPostbackToken,
  parseShopeeReportNodes,
  runShopeeAutoSync,
  sanitizeFiniteNumber,
  sanitizeOrderForUser,
  triggerLazyAutoSyncIfNeeded,
  normalizePhoneNumber
};
