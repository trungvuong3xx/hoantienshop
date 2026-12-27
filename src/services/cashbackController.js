const { acceptWebhookReceipt, releaseWebhookReceipt } = require('./webhookReceiptService');
const { getHomeDeals } = require('./deals/dealDiscoveryService');
const { computeSystemHealthAlerts } = require('./adminHealthService');
const {
  recordServerAffiliateClick,
  recordServerOutboundClick,
  parseUserAgentInfo
} = require('./analytics/analyticsService');
const { sameOrder, orderId, migrateLegacyOrderIdentity } = require('./orderIdentity');
const crypto = require('crypto');
const express = require('express');
const logger = require('../utils/logger');
const { resolveMailConfig } = require('./mailService');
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
  hashPasswordAsync,
  verifyPasswordAsync,
  calculateCommissionSplit,
  recalculateUserWallet,
  recalculateAffectedWallets,
  executeAtomicWithdrawal,
  archiveWithdrawal,
  refundWithdrawal,
  settleWithdrawal,
  appendLedgerEntry,
  createToken,
  verifyToken,
  createRefreshSession,
  sanitizeUser,
  sanitizeUserForAdmin,
  getDatabaseStatus,
  getCurrentDbVersion,
  getPgPool,
  updateUserFieldsDirect,
  appendClickRecords,
  markClickOpened,
  findClickById,
  findClicksByIds,
  reloadStateFromPostgres,
  withUserLock,
  inspectTestArtifacts,
  recordAuditLog,
  normalizePhoneNumber,
  isValidVnPhone,
  resolveUserCashbackRate,
  resolveBaseVipCashbackRate,
  getPersonalBoostSummary,
  resolveOrderCashbackPolicy,
  generatePersonalBoostCycleId,
  normalizePersonalBoostConfig,
  getOccupiedBoostSlotKey,
  buildPersonalBoostUsageMap,
  prepareOrderedBatchEvents,
  assertPersonalBoostQuotaInvariant,
  detectPersonalBoostOverflow,
  getNormalizedVipTiers,
  resolveVipTier,
  setTierUpgradeListener,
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
  getNormalizedLeaderboardConfigV2,
  getActiveUserCosmetics,
  applyActiveBoostForUserOrder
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
  createCsrfGuard
} = require('../utils/securityMiddleware');
const {
  DEFAULT_ZALO_GROUP_URL,
  migrateZaloSettings
} = require('../utils/zalo');
const {
  parseTimestamp,
  parseAccessTradeTimestamp,
  canTransitionOrderStatus,
  sanitizeOrderForUser,
  normalizeNetworkStatus,
  sanitizeFiniteNumber,
  parseShopeeReportNodes
} = require('./orderReconciliationService');
const {
  validateAndNormalizeNetworkItems,
  mergeOrderNetworkItems,
  aggregateOrderItems,
  attachAdminOrderListSummary,
  buildAdminOrderDetailView
} = require('./orderItemsService');
const {
  getConfiguredPostbackToken,
  buildAccessTradePostbackUrl,
  verifyWebhookRequest
} = require('./webhookSecurityService');
const {
  queryOrdersPaginated,
  computeOrderStatusCounts,
  countUserOrderStatuses,
  queryUsersPaginated,
  queryUsersPaginatedSql,
  queryWithdrawalsPaginated,
  queryWithdrawalsPaginatedSql
} = require('../repositories/postgresRepository');
const {
  AppError,
  asyncHandler,
  parseCookieToken,
  setAuthCookie,
  setRefreshCookie,
  getAuthUser,
  getAccessTokenExpiryMs,
  guardExpectedSession,
  requireAdmin,
  createAdminApiLimiter,
  createAdminRevealLimiter
} = require('../middleware/auth');
const { registerAuthRoutes } = require('../routes/authRoutes');
const { registerAnalyticsRoutes } = require('../routes/analyticsRoutes');
const { registerWebhookCronRoutes } = require('../routes/webhookCronRoutes');
const { registerAdminSettingsRoutes } = require('../routes/adminSettingsRoutes');
const { registerLoyaltyRoutes } = require('../routes/loyaltyRoutes');

// Public affiliate identifiers used only when neither env nor Admin settings provide one.
const DEFAULT_SHOPEE_AFFILIATE_ID = '17346310715';
const DEFAULT_TIKTOK_DEEPLINK =
  'https://go.isclix.com/deep_link/v6/7110811489339796158/6648523843406889655?sub4=oneatweb';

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
function resolveUniqueMemberByQuery(db, rawInput, options = {}) {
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

  const matchedClick =
    (options && options.preResolvedClick && options.preResolvedClick.clickId === raw
      ? options.preResolvedClick
      : null) ||
    (Array.isArray(db?.clicks) ? db.clicks : []).find((c) => c.clickId === raw) ||
    null;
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

/**
 * Webhook providers usually retry only on 5xx. A concurrent snapshot write (STATE_CONFLICT) is
 * transient and idempotent thanks to the persisted receipt, so answer 503 + Retry-After instead of 409.
 */
function respondWebhookFailure(res, err) {
  if (err && err.code === 'STATE_CONFLICT') {
    res.setHeader('Retry-After', '2');
    return res.status(503).json({ error: 'Temporary conflict, please retry.', code: 'STATE_CONFLICT' });
  }
  return res.status((err && err.status) || 500).json({ error: 'Failed to process postback order.' });
}

// Tracks pending PG cashback_boost usage updates per db state object without attaching non-cloneable
// values to db (safe with structuredClone in saveDb).
const pendingOrderBoosts = new WeakMap();

/**
 * Grants the member's active leaderboard `cashback_boost` once per approved order.
 * The extra amount is paid out of the LiLa share (never exceeding 100% of netCommission),
 * and the granted amount is stored in `boostAppliedVnd` (persisted) to keep the grant idempotent.
 */
function applyBoostToApprovedOrder(order, userObj, db = null) {
  if (!order || !userObj || order.status !== 'approved') return 0;
  if (Math.max(0, Number(order.boostAppliedVnd || 0)) > 0) return 0;
  const net = Number(order.netCommission || 0);
  if (!(net > 0)) return 0;
  const activeBoost = getActiveUserCosmetics(userObj).activeBoost;
  if (!activeBoost || !(activeBoost.percent > 0)) return 0;

  const usePg = Boolean(getPgPool());
  let batch = null;
  let alreadyReserved = 0;
  if (usePg && db && typeof db === 'object') {
    batch = pendingOrderBoosts.get(db);
    if (batch && activeBoost.rewardId) {
      alreadyReserved = Number(batch.reservedByReward.get(activeBoost.rewardId) || 0);
    }
  }

  const baseCashback = Math.max(0, Number(order.userCashbackAmount || 0));
  const maxAllowedByNet = Math.max(0, net - baseCashback);
  const remCap = Math.max(0, Number(activeBoost.maxCapVnd || 0) - Number(activeBoost.usedAmountVnd || 0) - alreadyReserved);
  const extra = Math.min(Math.round((net * activeBoost.percent) / 100), remCap, maxAllowedByNet);
  if (extra <= 0) return 0;

  order.userCashbackAmount = baseCashback + extra;
  order.adminShareAmount = Math.max(0, net - order.userCashbackAmount);
  order.boostAppliedVnd = extra;

  if (usePg && db && typeof db === 'object') {
    if (!batch) {
      batch = { items: [], reservedByReward: new Map() };
      pendingOrderBoosts.set(db, batch);
    }
    if (activeBoost.rewardId) {
      batch.reservedByReward.set(activeBoost.rewardId, alreadyReserved + extra);
    }
    batch.items.push({ order, userObj, net, baseCashback, extra });
  } else {
    // Non-PG / unit-test mode: executes synchronously up to completion in memory (no I/O)
    void applyActiveBoostForUserOrder({ db, userObj, netCommission: net, currentCashback: baseCashback }).catch((err) => {
      logger.warning('applyBoostToApprovedOrder', 'Boost usage persistence failed', { error: err.message });
    });
  }
  return extra;
}

/**
 * Atomically flushes queued PG boost usage updates BEFORE recalculating wallets & saving DB.
 * If PG rejects an update (e.g., concurrent cap exhaustion or expiry), rolls back the order's
 * boostAppliedVnd so wallet balance never diverges from the reward ledger cap.
 */
async function flushPendingOrderBoosts(db) {
  if (!db || typeof db !== 'object') return;
  const batch = pendingOrderBoosts.get(db);
  if (!batch || !batch.items.length) return;
  pendingOrderBoosts.delete(db);

  for (const item of batch.items) {
    try {
      const res = await applyActiveBoostForUserOrder({
        db,
        userObj: item.userObj,
        netCommission: item.net,
        currentCashback: item.baseCashback
      });
      const actualExtra = Math.max(0, Number(res?.extraCashback || 0));
      if (actualExtra !== item.extra) {
        item.order.userCashbackAmount = item.baseCashback + actualExtra;
        item.order.adminShareAmount = Math.max(0, item.net - item.order.userCashbackAmount);
        item.order.boostAppliedVnd = actualExtra;
      }
    } catch (err) {
      logger.warning('flushPendingOrderBoosts', 'PG boost persistence failed; reverting order boost', {
        orderSn: item.order?.orderSn,
        error: err.message
      });
      item.order.userCashbackAmount = item.baseCashback;
      item.order.adminShareAmount = Math.max(0, item.net - item.baseCashback);
      item.order.boostAppliedVnd = 0;
    }
  }
}

const PLACEHOLDER_ATTRIBUTION_VALUES = new Set([
  '',
  'guest',
  'sub1',
  'sub_id',
  'utm_source',
  'clickid',
  'click_id',
  'null',
  'undefined',
  'none',
  'n/a',
  '-'
]);
const PLACEHOLDER_MERCHANT_VALUES = new Set([
  '',
  'merchant',
  'platform',
  'campaign_id',
  'null',
  'undefined',
  'none',
  'n/a',
  '-'
]);

function isPlaceholderAttribution(val) {
  const s = String(val || '').trim();
  if (!s || s.includes('{') || s.includes('}')) return true;
  return PLACEHOLDER_ATTRIBUTION_VALUES.has(s.toLowerCase());
}

function isPlaceholderMerchant(val) {
  const s = String(val || '').trim();
  if (!s || s.includes('{') || s.includes('}')) return true;
  return PLACEHOLDER_MERCHANT_VALUES.has(s.toLowerCase());
}

/**
 * Shared order upsert that automatically maps clickId (sub_id / sub1 / utm_source) -> userId,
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
  rejectReason,
  networkItems,
  _resultMeta,
  _usageMap,
  _newlyGrantedSlots
}) {
  migrateLegacyOrderIdentity(db);
  const cleanSn = String(orderSn || '').trim().toUpperCase();
  if (!cleanSn) return null;

  const markBlocked = (reason) => {
    if (_resultMeta && typeof _resultMeta === 'object') {
      _resultMeta.blockedReason = reason;
    }
  };

  logger.logEnter('upsertNetworkOrder', { orderSn: cleanSn, status, eventTime });

  const cleanSubRaw = String(rawSubId || '').split('-')[0].trim();
  const cleanSub = isPlaceholderAttribution(cleanSubRaw) ? '' : cleanSubRaw;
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

  const cleanMerchant =
    merchant && !isPlaceholderMerchant(merchant)
      ? String(merchant).trim().slice(0, 100)
      : '';

  const cleanIncomingProductName =
    productName && String(productName).trim() && String(productName).trim() !== '-'
      ? String(productName).trim()
      : '';
  const effectiveProductName =
    (cleanIncomingProductName && !cleanIncomingProductName.startsWith('Đơn ')
      ? cleanIncomingProductName
      : '') ||
    (clickRecord?.productName ? String(clickRecord.productName).trim() : '') ||
    cleanIncomingProductName;

  const existing = db.orders.find((o) => sameOrder(o, cleanSn, normalizedPlatform));

  // Keep provider eventTime strictly separate from immutable purchaseTime (sales_time).
  // Falling back to purchaseTime breaks undated AccessTrade GET postbacks & CSV imports once
  // /v1/order-list records a newer update_time, and breaks Shopee clawbacks (purchaseTime <= purchaseTime).
  const incomingEventTime = parseAccessTradeTimestamp(eventTime);
  const parsedPurchaseTime = parseAccessTradeTimestamp(purchaseTime);

  const existingOwner = existing?.userId
    ? db.users.find((u) => u.id === existing.userId) || null
    : null;
  const policyUser = matchedUser || existingOwner;

  const isFirstUserAttributionOnPending = Boolean(
    existing &&
    !existing.userId &&
    matchedUser &&
    existing.status === 'pending' &&
    !existing.hasCustomCashback
  );

  const isZeroToPositiveOnPending = Boolean(
    existing &&
    !isFirstUserAttributionOnPending &&
    existing.status === 'pending' &&
    Number(existing.grossCommission || 0) === 0 &&
    validGross > 0 &&
    !existing.hasCustomCashback &&
    !existing.personalBoostCycleId &&
    policyUser
  );

  const triggerEvent = !existing
    ? 'create'
    : isFirstUserAttributionOnPending
      ? 'first_user_attribution'
      : isZeroToPositiveOnPending
        ? 'zero_to_positive_commission'
        : 'update';

  let boostPolicy = null;
  let cbRateToUse;
  if (triggerEvent !== 'update') {
    boostPolicy = resolveOrderCashbackPolicy({
      user: policyUser,
      settings: db.settings,
      orders: db.orders,
      usageMap: _usageMap || null,
      grossCommission: validGross,
      status: status || existing?.status || 'pending',
      purchaseTime: parsedPurchaseTime || existing?.purchaseTime || null,
      existingOrder: existing || null,
      triggerEvent,
      parseTimestampFn: parseAccessTradeTimestamp
    });
    if (
      policyUser &&
      normalizePersonalBoostConfig(policyUser).enabled &&
      !boostPolicy.boostGranted &&
      (boostPolicy.reason === 'missing_purchase_time' || boostPolicy.reason === 'purchase_before_cycle_start')
    ) {
      logger.log('resolvePersonalBoostEligibility', 'Personal Boost skipped by purchaseTime gate', {
        orderSn: cleanSn,
        reason: boostPolicy.reason,
        effectivePurchaseTime: parsedPurchaseTime || parseTimestamp(existing?.purchaseTime) || 0,
        cycleStartedAt: boostPolicy.summary?.startedAt || null
      });
    }
    cbRateToUse =
      triggerEvent === 'zero_to_positive_commission' &&
      !boostPolicy.boostGranted &&
      existing?.lockedCashbackRate !== undefined &&
      existing?.lockedCashbackRate !== null
        ? existing.lockedCashbackRate
        : boostPolicy.cashbackRate;
  } else {
    cbRateToUse =
      existing?.lockedCashbackRate !== undefined &&
      existing?.lockedCashbackRate !== null
        ? existing.lockedCashbackRate
        : resolveUserCashbackRate(policyUser, db.settings);
  }
  const taxRateToUse = existing?.lockedTaxRate !== undefined && existing?.lockedTaxRate !== null
    ? existing.lockedTaxRate
    : db.settings.taxDeductPercent;

  const split = calculateCommissionSplit(
    validGross,
    cbRateToUse,
    taxRateToUse
  );

  if (existing) {
    // 1. Guard against admin override if statusSource === 'admin' AND the order was already finalized by Admin.
    // Pending orders that Admin merely assigned to a member (assign-user) MUST still accept pending commission updates.
    if (existing.statusSource === 'admin' && existing.status !== 'pending' && status === 'pending') {
      logger.log('upsertNetworkOrder', 'Bỏ qua đồng bộ trạng thái pending cho đơn đã được Quản trị viên duyệt', {
        orderSn: cleanSn,
        currentStatus: existing.status
      });
      markBlocked('admin_locked');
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
      markBlocked('older_eventTime');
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
        markBlocked('approved_to_pending');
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
        markBlocked('stale_event_for_approved');
        logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, ignored: true, reason: 'stale_event_for_approved' });
        return existing;
      }
    }

    // 4. Validate general state transition BEFORE updating amounts or status.
    // For finalized orders (approved/cancelled), keep strict wall-clock fallback protection.
    // For pending orders whose existing.eventTime is missing (0), do NOT compare provider
    // sales_time/update_time against server receipt updatedAt (which is always later than sales_time).
    const isFinalizedStatus = existing.status === 'approved' || existing.status === 'cancelled';
    const currentStatusTime = isFinalizedStatus
      ? (existingEventTime || existingStatusUpdatedAt || existingUpdatedAt)
      : existingEventTime;
    if (status && !canTransitionOrderStatus(existing.status, status, {
      fromEventTime: incomingEventTime,
      currentStatusUpdatedAt: currentStatusTime
    })) {
      logger.warning('upsertNetworkOrder', 'Bỏ qua sự kiện trạng thái không hợp lệ', {
        orderSn: cleanSn,
        from: existing.status,
        to: status
      });
      markBlocked('invalid_transition');
      logger.logLeave('upsertNetworkOrder', { orderSn: cleanSn, status: existing.status, blocked: 'invalid_transition' });
      return existing;
    }

    // 5. Do not let pending sync overwrite finalized financial amounts of approved or cancelled orders
    if ((existing.status === 'approved' || existing.status === 'cancelled') && status === 'pending') {
      logger.warning('upsertNetworkOrder', 'Bỏ qua cập nhật số tiền từ sự kiện pending cho đơn đã duyệt/hủy', {
        orderSn: cleanSn,
        currentStatus: existing.status
      });
      markBlocked('pending_overwrite');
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
      if (cleanMerchant && (!existing.merchant || isPlaceholderMerchant(existing.merchant))) {
        existing.merchant = cleanMerchant;
      }
      if (rejectReason) existing.rejectReason = String(rejectReason).trim().slice(0, 500);
      if (networkItems && typeof networkItems === 'object') {
        existing.networkItems = networkItems;
      }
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
    if (
      isFirstUserAttributionOnPending ||
      (isZeroToPositiveOnPending && boostPolicy?.boostGranted) ||
      existing.lockedCashbackRate === undefined ||
      existing.lockedCashbackRate === null
    ) {
      existing.lockedCashbackRate = split.cashbackRate;
      if (boostPolicy && (isFirstUserAttributionOnPending || boostPolicy.boostGranted)) {
        existing.baseCashbackRate = boostPolicy.baseCashbackRate;
        existing.personalBoostPercent = boostPolicy.personalBoostPercent;
        existing.personalBoostCycleId = boostPolicy.personalBoostCycleId;
        if (boostPolicy.boostGranted && policyUser?.id && boostPolicy.personalBoostCycleId) {
          const slotKey = `${policyUser.id}:${boostPolicy.personalBoostCycleId}`;
          if (_newlyGrantedSlots instanceof Set) _newlyGrantedSlots.add(slotKey);
          if (_resultMeta && typeof _resultMeta === 'object') _resultMeta.boostGrantedSlotKey = slotKey;
        }
      }
    }
    if (existing.lockedTaxRate === undefined || existing.lockedTaxRate === null) {
      existing.lockedTaxRate = split.taxDeductPercent;
    }

    existing.grossCommission = split.grossCommission;
    existing.taxAmount = split.taxAmount;
    existing.netCommission = split.netCommission;
    existing.totalCommission = split.netCommission;
    existing.cashbackRate = existing.lockedCashbackRate;

    // Preserve custom cashback amount if previously customized by Admin.
    // A boost already granted on this order stays part of the user's share, clamped <= netCommission.
    const grantedBoost = Math.max(0, Number(existing.boostAppliedVnd || 0));
    if (!existing.hasCustomCashback) {
      existing.userCashbackAmount = Math.min(split.netCommission, split.userCashbackAmount + grantedBoost);
      existing.adminShareAmount = Math.max(0, split.netCommission - existing.userCashbackAmount);
    } else {
      existing.adminShareAmount = Math.max(
        0,
        split.netCommission - Number(existing.userCashbackAmount || 0)
      );
    }

    const validOrderAmt = Number(orderAmount);
    if (Number.isFinite(validOrderAmt) && (validOrderAmt > 0 || (Array.isArray(networkItems) && validOrderAmt >= 0))) {
      existing.orderAmount = validOrderAmt;
    }
    if (effectiveProductName && (Array.isArray(networkItems) || !existing.productName || existing.productName.startsWith('Đơn'))) {
      existing.productName = String(effectiveProductName).slice(0, 150);
    }
    if (cleanMerchant && (!existing.merchant || isPlaceholderMerchant(existing.merchant))) {
      existing.merchant = cleanMerchant;
    }
    if (rejectReason) {
      existing.rejectReason = String(rejectReason).trim().slice(0, 500);
    }
    if (networkItems && typeof networkItems === 'object') {
      existing.networkItems = networkItems;
    }
    const prevStatus = existing.status;
    const prevUserId = existing.userId || null;
    if (status && existing.status !== status) {
      existing.status = status;
      existing.statusUpdatedAt = new Date().toISOString();
      if (prevStatus === 'cancelled' && status === 'approved') {
        // Clear stale clawback marker when a cancelled order is validly re-approved
        existing.clawbackAt = null;
      }
    }
    if (incomingEventTime > 0) {
      existing.eventTime = incomingEventTime;
    }
    if (parsedPurchaseTime > 0 && !existing.purchaseTime) {
      existing.purchaseTime = parsedPurchaseTime;
    }
    if (cleanSub && (!existing.clickId || isPlaceholderAttribution(existing.clickId) || (!existing.userId && matchedUser))) {
      existing.clickId = clickRecord ? clickRecord.clickId : cleanSub;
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
    } else if (!existing.userId && cleanSub && isPlaceholderAttribution(existing.userCode)) {
      existing.userCode = cleanSub;
    }
    existing.updatedAt = new Date().toISOString();
    if (
      prevStatus === 'cancelled' &&
      (existing.status === 'approved' || existing.status === 'pending') &&
      existing.userId &&
      existing.personalBoostCycleId &&
      Number(existing.personalBoostPercent || 0) > 0
    ) {
      const overflow = detectPersonalBoostOverflow(db, existing.userId, existing.personalBoostCycleId);
      if (overflow) {
        logger.warning('upsertNetworkOrder', 'Personal Boost quota overflow detected after order resurrection', {
          orderSn: cleanSn,
          ...overflow
        });
        recordAuditLog(db, {
          adminId: 'system',
          adminName: 'Hệ thống',
          action: 'personal_boost_overflow',
          targetId: overflow.userId,
          details: {
            orderSn: cleanSn,
            ...overflow,
            trigger: 'order_resurrected'
          }
        });
      }
    }
    if (existing.userId && existing.status === 'approved') {
      applyBoostToApprovedOrder(existing, (db.users || []).find((u) => u.id === existing.userId), db);
    }
    if (existing.userId && prevStatus !== existing.status && (existing.status === 'approved' || existing.status === 'cancelled')) {
      notifyOrderEvent(existing, existing.status);
    } else if (!prevUserId && existing.userId && existing.status === 'pending') {
      notifyOrderEvent(existing, 'recorded');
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
      (effectiveProductName && String(effectiveProductName).slice(0, 150)) ||
      `Đơn ${normalizedPlatform === 'tiktok' ? 'TikTok' : 'Shopee'} #${cleanSn}`,
    orderAmount: Number.isFinite(validOrderAmt) && validOrderAmt >= 0 ? validOrderAmt : 0,
    grossCommission: split.grossCommission,
    taxAmount: split.taxAmount,
    netCommission: split.netCommission,
    totalCommission: split.netCommission,
    cashbackRate: split.cashbackRate,
    lockedCashbackRate: split.cashbackRate,
    lockedTaxRate: split.taxDeductPercent,
    baseCashbackRate: boostPolicy ? boostPolicy.baseCashbackRate : resolveBaseVipCashbackRate(matchedUser, db.settings),
    personalBoostPercent: boostPolicy ? boostPolicy.personalBoostPercent : 0,
    personalBoostCycleId: boostPolicy ? boostPolicy.personalBoostCycleId : null,
    userCashbackAmount: split.userCashbackAmount,
    adminShareAmount: split.adminShareAmount,
    status,
    merchant: cleanMerchant || null,
    rejectReason: rejectReason ? String(rejectReason).trim().slice(0, 500) : null,
    networkItems: networkItems && typeof networkItems === 'object' ? networkItems : null,
    hasCustomCashback: false,
    commissionEstimated: Boolean(commissionEstimated),
    eventTime: incomingEventTime || null,
    purchaseTime: parsedPurchaseTime || null,
    createdAt: new Date().toISOString(),
    statusUpdatedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  db.orders.unshift(created);
  if (boostPolicy?.boostGranted && matchedUser?.id && boostPolicy.personalBoostCycleId) {
    const slotKey = `${matchedUser.id}:${boostPolicy.personalBoostCycleId}`;
    if (_newlyGrantedSlots instanceof Set) _newlyGrantedSlots.add(slotKey);
    if (_resultMeta && typeof _resultMeta === 'object') _resultMeta.boostGrantedSlotKey = slotKey;
  }
  if (created.userId && created.status === 'approved' && matchedUser) {
    applyBoostToApprovedOrder(created, matchedUser, db);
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
async function fetchShopeeAutoSyncOrders(s, options = {}) {
  const appId = process.env.SHOPEE_APP_ID || s.shopeeAppId;
  const appSecret = process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret;

  if (!appId || !appSecret) {
    throw new Error('Chưa cấu hình Shopee Open API (App ID & Secret) để đồng bộ tự động.');
  }

  const reportNodes = await fetchShopeeConversionReport(appId, appSecret, 50, options);
  return parseShopeeReportNodes(reportNodes);
}

function updateBoostUsageMapDelta(usageMap, beforeSlot, afterSlot) {
  if (!(usageMap instanceof Map) || beforeSlot === afterSlot) return;
  if (beforeSlot) {
    usageMap.set(beforeSlot, Math.max(0, Number(usageMap.get(beforeSlot) || 0) - 1));
  }
  if (afterSlot) {
    usageMap.set(afterSlot, Number(usageMap.get(afterSlot) || 0) + 1);
  }
}

function sleepOccJitter(attempt) {
  const ms = 25 * (attempt + 1) + Math.floor(Math.random() * 35);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveEstimationCashback(authUser, db) {
  const s = db?.settings || {};
  if (!authUser) {
    const baseRate = resolveBaseVipCashbackRate(null, s);
    return {
      estimationRate: baseRate,
      displayRate: baseRate,
      hideCashbackPercent: false
    };
  }
  const summary = getPersonalBoostSummary(authUser, s, db?.orders || []);
  const hideCashbackPercent = Boolean(!summary.showBadge && summary.appliedBoostPercent > 0);
  return {
    estimationRate: summary.effectiveOrderRate,
    displayRate: summary.displayRate,
    hideCashbackPercent
  };
}

async function applyShopeeAutoSyncOrders(db, parsedOrders, affectedUsers, { usageMap = null, newlyGrantedSlots = null } = {}) {
  const subIds = parsedOrders.map((p) => p?.rawSubId).filter(Boolean);
  if (subIds.length > 0) {
    await findClicksByIds(subIds, { forAttribution: true });
  }
  const ordered = prepareOrderedBatchEvents(parsedOrders, {
    normalizeStatus: normalizeNetworkStatus,
    parseTimestampFn: parseTimestamp,
    parsePurchaseTimeFn: parseAccessTradeTimestamp
  });
  const activeUsageMap = usageMap || buildPersonalBoostUsageMap(db.orders || []);
  let syncedCount = 0;
  for (const parsed of ordered) {
    const prev = db.orders.find((o) => sameOrder(o, parsed.orderSn, parsed.platform));
    const beforeSlot = getOccupiedBoostSlotKey(prev);
    if (prev?.userId) affectedUsers.add(prev.userId);
    if (prev?.userCode) affectedUsers.add(prev.userCode);
    const syncedOrd = upsertNetworkOrder(db, {
      ...parsed,
      _usageMap: activeUsageMap,
      _newlyGrantedSlots: newlyGrantedSlots
    });
    const afterSlot = getOccupiedBoostSlotKey(syncedOrd);
    updateBoostUsageMapDelta(activeUsageMap, beforeSlot, afterSlot);
    if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
    if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
    syncedCount++;
  }
  return syncedCount;
}

async function runShopeeAutoSync(options = {}) {
  logger.logEnter('runShopeeAutoSync');
  const db = ensureDbLoaded();
  const parsedOrders = await fetchShopeeAutoSyncOrders(db.settings, options);
  const affectedUsers = new Set();
  const usageMap = buildPersonalBoostUsageMap(db.orders || []);
  const newlyGrantedSlots = new Set();
  const syncedCount = await applyShopeeAutoSyncOrders(db, parsedOrders, affectedUsers, { usageMap, newlyGrantedSlots });

  await flushPendingOrderBoosts(db);
  recalculateAffectedWallets(affectedUsers, { persist: false });
  assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
  await saveDb(db);
  logger.logLeave('runShopeeAutoSync', { syncedCount });
  return { syncedCount, orders: parsedOrders };
}

/**
 * Shared logic to synchronize orders from AccessTrade Publisher API (/v1/order-list).
 */
function accessTradeAggregateStatus(row) {
  const pending = Number(row.order_pending || 0);
  const approved = Number(row.order_approved || 0);
  const rejected = Number(row.order_reject || 0);
  if (pending > 0) return 'pending';
  if (approved > 0 && rejected === 0) return 'approved';
  if (rejected > 0 && approved === 0) return 'cancelled';
  if (approved > 0 && rejected > 0) {
    const comm = Number(row.pub_commission ?? row.reward ?? row.commission ?? 0);
    return Number.isFinite(comm) && comm > 0 ? 'approved' : 'cancelled';
  }
  return 'pending';
}

function resolveAccessTradeRowStatus(row) {
  if (!row || typeof row !== 'object') return 'pending';
  const hasAggregateCounters =
    Number(row.order_pending || 0) +
    Number(row.order_approved || 0) +
    Number(row.order_reject || 0) > 0;
  if (hasAggregateCounters) {
    return accessTradeAggregateStatus(row);
  }
  if (Array.isArray(row.status) && row.status.length > 0) {
    const normalized = row.status.map((st) => normalizeNetworkStatus(st));
    if (normalized.includes('pending')) return 'pending';
    if (normalized.includes('approved')) return 'approved';
    return 'cancelled';
  }
  const rawStatusField = row.status ?? row.order_status ?? row.approval_status;
  if (rawStatusField !== undefined && rawStatusField !== null && rawStatusField !== '') {
    return normalizeNetworkStatus(rawStatusField);
  }
  return accessTradeAggregateStatus(row);
}

function resolveAccessTradeRowSubId(row) {
  const candidates = [
    row?.sub1,
    row?.utm_source,
    row?.sub_params?.sub1,
    row?._extra?.sub1
  ];
  for (const candidate of candidates) {
    const cleaned = String(candidate || '').trim();
    if (cleaned && !isPlaceholderAttribution(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

const DAY_MS = 24 * 60 * 60 * 1000;
const AGING_PENDING_THRESHOLD_DAYS = 25;
const AGING_PENDING_MAX_DAYS = 120;

function computeAgingPendingWindows(pendingTikTokOrders, nowMs = Date.now()) {
  if (!Array.isArray(pendingTikTokOrders) || pendingTikTokOrders.length === 0) return [];
  const agingCutoffMs = nowMs - AGING_PENDING_THRESHOLD_DAYS * DAY_MS;
  const maxAgeCutoffMs = nowMs - AGING_PENDING_MAX_DAYS * DAY_MS;

  let oldestPendingMs = null;
  for (const o of pendingTikTokOrders) {
    if (!o || o.platform !== 'tiktok' || o.status !== 'pending') continue;
    const t =
      parseTimestamp(o.purchaseTime) ||
      parseTimestamp(o.createdAt) ||
      parseTimestamp(o.eventTime);
    if (!t || t >= agingCutoffMs || t < maxAgeCutoffMs) continue;
    if (oldestPendingMs === null || t < oldestPendingMs) {
      oldestPendingMs = t;
    }
  }
  if (oldestPendingMs === null) return [];

  const windows = [];
  const windowEnd = nowMs - 28 * DAY_MS;
  const windowStartFloor = Math.max(maxAgeCutoffMs, oldestPendingMs - 2 * DAY_MS);
  let cursorEnd = windowEnd;
  while (cursorEnd > windowStartFloor && windows.length < 3) {
    const cursorStart = Math.max(windowStartFloor, cursorEnd - 30 * DAY_MS);
    windows.push({ since: cursorStart, until: cursorEnd });
    cursorEnd = cursorStart;
  }
  return windows;
}

async function fetchAccessTradeAutoSyncRows(s, options = {}) {
  const apiKey = process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey;
  if (!apiKey) {
    throw new Error('Chưa cấu hình AccessTrade API Key để đồng bộ đơn TikTok/AccessTrade tự động.');
  }

  const totalDeadlineMs = Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : 22000;
  const deadlineAt = Date.now() + totalDeadlineMs;
  const recentRows = await fetchAccessTradeOrders(apiKey, 30, {
    ...options,
    deadlineMs: totalDeadlineMs
  });

  const agingWindows = computeAgingPendingWindows(options.pendingTikTokOrders);
  if (agingWindows.length === 0) {
    return recentRows;
  }

  const byKey = new Map();
  for (const row of recentRows) {
    if (!row?.order_id) continue;
    byKey.set(JSON.stringify([row.merchant || '', String(row.order_id).trim().toUpperCase()]), row);
  }

  for (const win of agingWindows) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs < 3000) {
      logger.warning('fetchAccessTradeAutoSyncRows', 'Skipping remaining aging pending windows due to deadline', {
        remainingMs
      });
      break;
    }
    try {
      const olderRows = await fetchAccessTradeOrders(apiKey, 30, {
        ...options,
        since: win.since,
        until: win.until,
        deadlineMs: remainingMs
      });
      for (const row of olderRows) {
        if (!row?.order_id) continue;
        const k = JSON.stringify([row.merchant || '', String(row.order_id).trim().toUpperCase()]);
        if (!byKey.has(k)) {
          byKey.set(k, row);
        }
      }
    } catch (agingErr) {
      // Never fail Pass 1 recent sync if an older reconciliation window times out
      logger.warning('fetchAccessTradeAutoSyncRows', 'Aging pending window sync failed (non-fatal)', {
        since: new Date(win.since).toISOString(),
        until: new Date(win.until).toISOString(),
        error: agingErr?.message
      });
    }
  }

  return Array.from(byKey.values());
}

async function applyAccessTradeAutoSyncRows(db, rows, affectedUsers, { usageMap = null, newlyGrantedSlots = null } = {}) {
  let syncedCount = 0;
  let skippedCount = 0;

  const candidateSubs = [];
  const normalizedRows = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const orderSn = String(row.order_id || row.conversion_id || row.transaction_id || '')
      .trim()
      .toUpperCase();
    if (!orderSn) continue;
    const rawSubId = resolveAccessTradeRowSubId(row);
    if (rawSubId) candidateSubs.push(rawSubId);
    const grossComm = Number(row.pub_commission ?? row.reward ?? row.commission ?? 0);
    const orderAmount = Number(row.billing ?? row.sales_amount ?? row.total_amount ?? row.amount ?? 0);
    const status = resolveAccessTradeRowStatus(row);
    const merchantRaw = String(row.merchant || '').toLowerCase();
    const platform = merchantRaw.includes('shopee') ? 'shopee' : 'tiktok';
    const firstProd = Array.isArray(row.products) && row.products.length > 0 ? row.products[0] : null;
    const productName =
      firstProd?.name ||
      (row.product_name && row.product_name !== '-' ? row.product_name : '') ||
      `Đơn ${platform === 'tiktok' ? 'TikTok' : 'Shopee'} #${orderSn}`;
    const latestAtEventTime = Math.max(
      parseAccessTradeTimestamp(row.update_time),
      parseAccessTradeTimestamp(row.log_time),
      parseAccessTradeTimestamp(row.confirmed_time)
    ) || null;
    normalizedRows.push({
      orderSn,
      rawSubId,
      grossCommission: grossComm,
      orderAmount,
      status,
      platform,
      productName,
      eventTime: latestAtEventTime,
      purchaseTime: parseAccessTradeTimestamp(row.sales_time) || null,
      merchant: row.merchant || null,
      rejectReason: row.reason_rejected || row.reason_reject || null
    });
  }
  if (candidateSubs.length > 0) {
    await findClicksByIds(candidateSubs, { forAttribution: true });
  }

  const orderedRows = prepareOrderedBatchEvents(normalizedRows, {
    normalizeStatus: normalizeNetworkStatus,
    parseTimestampFn: parseTimestamp,
    parsePurchaseTimeFn: parseAccessTradeTimestamp
  });
  const activeUsageMap = usageMap || buildPersonalBoostUsageMap(db.orders || []);

  for (const item of orderedRows) {
    try {
      const prev = db.orders.find((o) => sameOrder(o, item.orderSn, item.platform));
      const beforeSlot = getOccupiedBoostSlotKey(prev);
      if (prev?.userId) affectedUsers.add(prev.userId);
      if (prev?.userCode) affectedUsers.add(prev.userCode);
      const syncedOrd = upsertNetworkOrder(db, {
        ...item,
        _usageMap: activeUsageMap,
        _newlyGrantedSlots: newlyGrantedSlots
      });
      const afterSlot = getOccupiedBoostSlotKey(syncedOrd);
      updateBoostUsageMapDelta(activeUsageMap, beforeSlot, afterSlot);
      if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
      if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
      syncedCount++;
    } catch (rowErr) {
      skippedCount++;
      logger.warning('runAccessTradeAutoSync', 'Skipped row during AccessTrade sync', {
        orderSn: item.orderSn || 'unknown',
        error: rowErr.message
      });
    }
  }
  return { syncedCount, skippedCount };
}

/**
 * Run all configured auto-sync providers (Shopee Open API + AccessTrade API).
 * Fetches both networks concurrently with bounded deadlines so serverless cron stays within 30s,
 * then applies all order upserts in a single transactional state snapshot with OCC retry.
 */
async function runAutoSyncAll({ requireAtLeastOne = false } = {}) {
  logger.logEnter('runAutoSyncAll');
  const initialDb = ensureDbLoaded();
  const s = initialDb.settings || {};
  const hasShopee = Boolean((process.env.SHOPEE_APP_ID || s.shopeeAppId) && (process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret));
  const hasAccessTrade = Boolean(process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey);

  if (requireAtLeastOne && !hasShopee && !hasAccessTrade) {
    throw new Error(
      'Chưa cấu hình AccessTrade API Key hoặc Shopee Open API. Lưu ý: Bạn vẫn nhận đơn tự động qua Link Postback AccessTrade bên dưới!'
    );
  }

  const perProviderDeadlineMs = Number(process.env.VERCEL) || process.env.VERCEL ? 12000 : 18000;
  const pendingTikTokOrders = (initialDb.orders || []).filter(
    (o) => o && o.platform === 'tiktok' && o.status === 'pending'
  );
  const [shopeeFetchRes, atFetchRes] = await Promise.allSettled([
    hasShopee ? fetchShopeeAutoSyncOrders(s, { deadlineMs: perProviderDeadlineMs }) : Promise.resolve(null),
    hasAccessTrade
      ? fetchAccessTradeAutoSyncRows(s, { deadlineMs: perProviderDeadlineMs, pendingTikTokOrders })
      : Promise.resolve(null)
  ]);

  const fetchErrors = [];
  let shopeeOrders = null;
  let atRows = null;

  if (hasShopee) {
    if (shopeeFetchRes.status === 'fulfilled') {
      shopeeOrders = shopeeFetchRes.value;
    } else {
      fetchErrors.push(`Shopee: ${shopeeFetchRes.reason?.message || 'Lỗi đồng bộ Shopee'}`);
    }
  }
  if (hasAccessTrade) {
    if (atFetchRes.status === 'fulfilled') {
      atRows = atFetchRes.value;
    } else {
      fetchErrors.push(`AccessTrade: ${atFetchRes.reason?.message || 'Lỗi đồng bộ AccessTrade'}`);
    }
  }

  let shopeeSynced = 0;
  let accesstradeSynced = 0;
  let accesstradeSkipped = 0;
  const accesstradeFetched = Array.isArray(atRows) ? atRows.length : 0;
  let errors = [...fetchErrors];
  let savedDb = null;

  const MAX_SYNC_OCC_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_SYNC_OCC_RETRIES; attempt++) {
    await reloadStateFromPostgres({ strict: true });
    const db = ensureDbLoaded();
    const affectedUsers = new Set();
    const usageMap = buildPersonalBoostUsageMap(db.orders || []);
    const newlyGrantedSlots = new Set();
    shopeeSynced = 0;
    accesstradeSynced = 0;
    accesstradeSkipped = 0;
    errors = [...fetchErrors];

    if (Array.isArray(shopeeOrders)) {
      try {
        shopeeSynced = await applyShopeeAutoSyncOrders(db, shopeeOrders, affectedUsers, { usageMap, newlyGrantedSlots });
      } catch (err) {
        errors.push(`Shopee: ${err.message}`);
      }
    }

    if (Array.isArray(atRows)) {
      try {
        const res = await applyAccessTradeAutoSyncRows(db, atRows, affectedUsers, { usageMap, newlyGrantedSlots });
        accesstradeSynced = res.syncedCount;
        accesstradeSkipped = res.skippedCount;
      } catch (err) {
        errors.push(`AccessTrade: ${err.message}`);
      }
    }

    if (shopeeSynced > 0 || accesstradeSynced > 0) {
      await flushPendingOrderBoosts(db);
      recalculateAffectedWallets(affectedUsers, { persist: false });
      assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
    }

    const nowIso = new Date().toISOString();
    db.settings.lastSyncAttemptAt = nowIso;

    // Only update lastAutoSyncAt if all configured networks succeeded without errors
    const totalConfigured = Number(hasShopee) + Number(hasAccessTrade);
    if (totalConfigured > 0 && errors.length === 0) {
      db.settings.lastAutoSyncAt = nowIso;
      db.settings.syncFailureCount = 0;
    } else if (totalConfigured > 0) {
      db.settings.syncFailureCount = Number(db.settings.syncFailureCount || 0) + 1;
    }

    try {
      await saveDb(db);
      savedDb = db;
      break;
    } catch (saveErr) {
      if (saveErr?.code === 'STATE_CONFLICT' && attempt < MAX_SYNC_OCC_RETRIES) {
        logger.warning('runAutoSyncAll', 'Retrying auto-sync save after STATE_CONFLICT', {
          attempt: attempt + 1
        });
        await sleepOccJitter(attempt);
        continue;
      }
      throw saveErr;
    }
  }

  const out = {
    shopeeSynced,
    accesstradeSynced,
    accesstradeFetched,
    accesstradeSkipped,
    syncedCount: shopeeSynced + accesstradeSynced,
    errors,
    lastAutoSyncAt: savedDb?.settings?.lastAutoSyncAt || null,
    lastSyncAttemptAt: savedDb?.settings?.lastSyncAttemptAt || null
  };
  logger.logLeave('runAutoSyncAll', out);
  return out;
}

const syncState = { isAutoSyncInFlight: false };
let globalSyncTimer = null;
function triggerLazyAutoSyncIfNeeded() {
  // On serverless (Vercel), fire-and-forget work after HTTP response is frozen/terminated mid-flight.
  // Use Vercel Cron (/api/cron/sync-shopee) or manual Admin Sync instead.
  if (process.env.VERCEL || syncState.isAutoSyncInFlight) return;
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

    syncState.isAutoSyncInFlight = true;
    runWithStateContext(() => runAutoSyncAll({ requireAtLeastOne: false }))
      .catch((err) => {
        logger.warning('triggerLazyAutoSyncIfNeeded', 'Background sync warning', { error: err.message });
      })
      .finally(() => {
        syncState.isAutoSyncInFlight = false;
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

  // Enforce CSRF checks on cookie-authenticated API mutations (mounted once per app)
  if (!app.locals._csrfGuardMounted) {
    app.locals._csrfGuardMounted = true;
    app.use(createCsrfGuard());
  }

  // Unified rate limiter applied consistently across all /api/admin/* endpoints (P2-02)
  const adminApiLimiter = createAdminApiLimiter();
  app.use('/api/admin', adminApiLimiter);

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

  function needsFullStateSnapshot(req, lowerPath) {
    // Only known state-reading/mutating API routes opt in to full DB snapshot cloning (HIGH-12).
    // Unknown 404 paths, /go/*, /api/compare/*, /api/deals/*, /api/analytics/*, /api/avatars/*,
    // /api/public-config, /api/settings, /api/convert, /api/preview, /api/notifications* stay incrementalOnly.
    if (!lowerPath.startsWith('/api/')) return false;
    if (lowerPath === '/api/leaderboard/seasons') return false;
    if (lowerPath.startsWith('/api/admin/analytics/')) return false;

    if (lowerPath === '/api/cron/sync-shopee') {
      // Avoid full DB clone on unauthenticated cron probes without Bearer Authorization header
      return /^Bearer\s+\S+/i.test(String(req.headers.authorization || ''));
    }
    if (lowerPath === '/api/webhooks/accesstrade' || lowerPath === '/api/webhooks/postback') {
      // Avoid full DB clone on unauthenticated webhook probes lacking any auth token/signature.
      // Must mirror EVERY auth mechanism accepted by verifyWebhookRequest() (Bearer, x-postback-signature, etc.).
      const hasHeaderAuth = Boolean(
        req.headers['x-postback-token'] ||
        req.headers['x-signature-sha256'] ||
        req.headers['x-postback-signature'] ||
        req.headers['x-signature'] ||
        req.headers['x-hub-signature-256'] ||
        /^Bearer\s+\S+/i.test(String(req.headers.authorization || ''))
      );
      const hasGetQueryToken = req.method === 'GET' && Boolean(req.query && req.query.token);
      return hasHeaderAuth || hasGetQueryToken;
    }

    return (
      lowerPath.startsWith('/api/auth/') ||
      lowerPath.startsWith('/api/user/') ||
      lowerPath.startsWith('/api/admin/') ||
      lowerPath === '/api/leaderboard' ||
      lowerPath === '/api/leaderboard/my-history' ||
      lowerPath === '/api/referral/track-share-hit' ||
      lowerPath === '/api/test-shopee-offer'
    );
  }

  // Ensure Postgres state is initialized on first request if DATABASE_URL is set
  app.use(async (req, res, next) => {
    try {
      if (!req._pgInitChecked) {
        await initPostgresIfConfigured();
        req._pgInitChecked = true;
      }
      const lowerPath = String(req.path || '').toLowerCase();
      const pool = getPgPool();
      // Pure public PG-backed read endpoints & 404/static paths need neither auth lookup nor full-DB state cloning.
      if (
        Boolean(pool) &&
        req.method === 'GET' &&
        (lowerPath.startsWith('/api/avatars/') || lowerPath === '/api/leaderboard/seasons')
      ) {
        return next();
      }
      const requiresFullSnapshot = needsFullStateSnapshot(req, lowerPath);
      // Unknown 404 / non-API paths when PG is active skip cloning completely (HIGH-12)
      if (!requiresFullSnapshot && lowerPath.startsWith('/api/') && ![
        '/api/convert',
        '/api/preview',
        '/api/settings',
        '/api/public-config',
        '/api/notifications',
        '/api/notifications/mark-read',
        '/api/analytics/collect',
        '/api/deals/home',
        '/api/leaderboard/seasons',
        '/api/cron/sync-shopee',
        '/api/webhooks/accesstrade',
        '/api/webhooks/postback'
      ].includes(lowerPath) && !lowerPath.startsWith('/api/compare/') && !lowerPath.startsWith('/api/clicks/') && !lowerPath.startsWith('/api/avatars/') && !lowerPath.startsWith('/api/admin/analytics/')) {
        return next();
      }

      await runWithStateContext(async () => {
        if (pool) {
          const token = parseCookieToken(req) || (req.headers.authorization || '').replace(/^Bearer /, '');
          const payload = verifyToken(token);
          req.authoritativeAuth = payload ? (await pool.query('SELECT * FROM users WHERE id = $1', [payload.id])).rows[0] || null : null;
        }
        const activeDb = ensureDbLoaded();
        migrateZaloSettings(activeDb);
        next();
      }, { incrementalOnly: !requiresFullSnapshot });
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

  function extractClickTelemetryFromReq(req) {
    const ua = String(req?.headers?.['user-agent'] || '');
    const uaInfo = parseUserAgentInfo(ua);
    const sessionId = String(req?.headers?.['x-analytics-session'] || '').trim().slice(0, 64) || null;
    const visitorId = String(req?.headers?.['x-analytics-visitor'] || '').trim().slice(0, 64) || null;
    const isPwa = req?.headers?.['x-lila-pwa'] === '1' || req?.headers?.['x-lila-pwa'] === 'true';
    return {
      deviceType: uaInfo.deviceType || null,
      os: uaInfo.os || null,
      browser: uaInfo.browser || null,
      isWebView: Boolean(uaInfo.isInAppWebView),
      isPwa: Boolean(isPwa),
      sessionId,
      visitorId
    };
  }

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
      return res.redirect(302, '/?link_expired=1');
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
      // P0-5: Non-blocking Tầng 2 telemetry (0ms added redirect latency)
      void markClickOpened(click.clickId, { handoffMode: 'go_redirect' }).catch(() => {});
      void recordServerOutboundClick({ req, click, handoffMode: 'go_redirect' }).catch(() => {});
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Cache-Control', 'no-store');
      logger.logLeave('GET /go/:clickId', { host: target.hostname });
      return res.redirect(302, target.toString());
    } catch {
      logger.logLeave('GET /go/:clickId', { redirect: 'home_error' });
      return res.redirect(302, '/');
    }
  }));

  // P0-5: Non-blocking client beacon recording Tầng 2 outbound open & app-switch telemetry
  const clickOpenBeaconLimiter = createRateLimiter({
    windowMs: 60000,
    max: 120,
    keyPrefix: 'click-open-beacon',
    failClosed: false
  });
  app.post('/api/clicks/:clickId/open', clickOpenBeaconLimiter, asyncHandler(async (req, res) => {
    const cleanId = String(req.params.clickId || '').trim();
    if (!/^[a-zA-Z0-9_-]{4,64}$/.test(cleanId)) {
      return res.status(200).json({ ok: true, recorded: false });
    }
    const click = await findClickById(cleanId);
    if (!click) {
      // Anti-enumeration: silently return ok:true, recorded:false for unknown/expired clickIds
      return res.status(200).json({ ok: true, recorded: false });
    }
    const handoffMode = String(req.body?.handoffMode || '').trim().toLowerCase();
    const appSwitchObserved = Boolean(req.body?.appSwitchObserved);
    const countOpen = req.body?.countOpen !== false;
    const authUser = getAuthUser(req);
    await markClickOpened(cleanId, { handoffMode, appSwitchObserved, countOpen });
    if (countOpen) {
      void recordServerOutboundClick({ req, authUser, click, handoffMode }).catch(() => {});
    }
    return res.status(200).json({ ok: true, recorded: true });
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

  // 2-3. Auth Routes (Register, Login, Refresh, Logout, Forgot/Reset Password)
  registerAuthRoutes(app, { authLimiter, generateUserCode });

  // 4. Current User Dashboard (Includes Orders, Withdrawals, Immutable Ledger & Referral Count)
  const userMeLimiter = createRateLimiter({
    windowMs: 60000,
    max: 120,
    keyPrefix: 'user-me',
    failClosed: false
  });
  app.get('/api/user/me', userMeLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/user/me');
    res.setHeader('Cache-Control', 'no-store');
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
    const boostSummary = getPersonalBoostSummary(user, db.settings, db.orders);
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
      displayRate: boostSummary.displayRate,
      cashbackRateSummary: {
        standardTierRate: boostSummary.standardTierRate,
        customOverrideRate: boostSummary.customOverrideRate,
        displayRate: boostSummary.displayRate
      },
      personalBoostPublic: boostSummary.personalBoostPublic,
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

  // 4.03b. Customer Single Order Detail (strict ownership check + sanitized sub-items)
  app.get('/api/user/orders/:id', userMeLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/user/orders/:id');
    res.setHeader('Cache-Control', 'no-store');
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const targetId = String(req.params.id || '').trim();
    if (!targetId) {
      return res.status(400).json({ error: 'Thiếu mã đơn hàng.' });
    }
    const db = ensureDbLoaded();
    const userCodeUpper = String(user.code || '').toUpperCase();
    const order = (db.orders || []).find((o) => {
      const idMatch =
        String(o.id || '') === targetId ||
        String(orderId(o) || '') === targetId ||
        String(o.orderSn || '').toUpperCase() === targetId.toUpperCase();
      if (!idMatch) return false;
      return (
        o.userId === user.id ||
        (!o.userId && userCodeUpper && String(o.userCode || '').toUpperCase() === userCodeUpper)
      );
    });
    if (!order) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    }
    logger.logLeave('GET /api/user/orders/:id', { orderSn: order.orderSn });
    return res.json({ order: sanitizeOrderForUser(order) });
  }));

  // 4.04. Recent affiliate clicks of the member with their attribution stage
  // (link created -> click recorded -> order reported -> approved). These are distinct states.
  app.get('/api/user/clicks', userMeLimiter, asyncHandler(async (req, res) => {
    const user = getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const limit = Math.min(30, Math.max(1, Math.floor(Number(req.query.limit) || 20)));
    const pool = getPgPool();
    let rows = [];
    if (pool) {
      const result = await pool.query(
        `SELECT click_id, platform, source, product_id, product_name,
                first_opened_at, last_opened_at, open_count, handoff_mode, app_switch_observed,
                has_zero_commission, created_at
         FROM clicks
         WHERE user_id = $1 AND created_at > NOW() - INTERVAL '30 days'
         ORDER BY created_at DESC LIMIT $2`,
        [user.id, limit]
      );
      rows = result.rows.map((r) => ({
        clickId: r.click_id,
        platform: r.platform,
        source: r.source,
        productId: r.product_id || '',
        productName: r.product_name || '',
        firstOpenedAt: r.first_opened_at ? new Date(r.first_opened_at).toISOString() : null,
        lastOpenedAt: r.last_opened_at ? new Date(r.last_opened_at).toISOString() : null,
        openCount: Number(r.open_count || 0),
        handoffMode: r.handoff_mode || null,
        appSwitchObserved: Boolean(r.app_switch_observed),
        hasZeroCommission: Boolean(r.has_zero_commission),
        createdAt: new Date(r.created_at).toISOString()
      }));
    } else {
      const cutoff = Date.now() - 30 * 86400000;
      rows = (ensureDbLoaded().clicks || [])
        .filter((c) => c.userId === user.id && new Date(c.createdAt).getTime() > cutoff)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
        .slice(0, limit)
        .map((c) => ({
          clickId: c.clickId,
          platform: c.platform,
          source: c.source || null,
          productId: c.productId || '',
          productName: c.productName || '',
          firstOpenedAt: c.firstOpenedAt || null,
          lastOpenedAt: c.lastOpenedAt || null,
          openCount: Number(c.openCount || 0),
          handoffMode: c.handoffMode || null,
          appSwitchObserved: Boolean(c.appSwitchObserved),
          hasZeroCommission: Boolean(c.hasZeroCommission),
          createdAt: new Date(c.createdAt).toISOString()
        }));
    }

    const ordersByClick = new Map();
    for (const o of ensureDbLoaded().orders || []) {
      if (o.clickId && (o.userId === user.id || !o.userId)) {
        if (!ordersByClick.has(o.clickId)) ordersByClick.set(o.clickId, []);
        ordersByClick.get(o.clickId).push(o);
      }
    }
    const items = rows.map((c) => {
      const matchedOrders = ordersByClick.get(c.clickId) || [];
      // Pick highest-priority order status (approved > pending > cancelled) for headline stage
      const order =
        matchedOrders.find((o) => String(o.status || '').toLowerCase() === 'approved') ||
        matchedOrders.find((o) => String(o.status || '').toLowerCase() === 'pending') ||
        matchedOrders[0] ||
        null;
      const opened = Boolean(c.firstOpenedAt || c.openCount > 0);
      let stage = 'clicked';
      let telemetryStage = opened ? 'opened' : 'link_created';
      if (order) {
        const st = String(order.status || 'pending').toLowerCase();
        stage = st === 'approved' ? 'order_approved' : st === 'cancelled' ? 'order_cancelled' : 'order_pending';
        telemetryStage = stage;
      }
      return {
        clickId: c.clickId,
        platform: c.platform === 'tiktok' ? 'tiktok' : 'shopee',
        source: c.source || null,
        productId: c.productId || '',
        createdAt: c.createdAt,
        stage,
        telemetryStage,
        opened,
        firstOpenedAt: c.firstOpenedAt,
        openCount: c.openCount,
        handoffMode: c.handoffMode,
        appSwitchObserved: c.appSwitchObserved,
        hasZeroCommission: c.hasZeroCommission,
        orderSn: order ? order.orderSn : null,
        ordersCount: matchedOrders.length,
        orders: matchedOrders.map((o) => ({
          orderSn: o.orderSn,
          status: o.status,
          userCashbackAmount: Number(o.userCashbackAmount || 0)
        })),
        productName: (order && order.productName) || c.productName || ''
      };
    });
    return res.json({ ok: true, items });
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
    const periodKey = seasonWindow?.activePeriod || 'all_time';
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

  app.get('/api/leaderboard', leaderboardLimiter, asyncHandler(async (req, res) => {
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
          const aboveHidden = Boolean(above && above.leaderboardHideAmount);
          myRankSpend.nextRank = sIdx;
          if (!aboveHidden) {
            myRankSpend.gapToNextRank = Math.max(0, Math.round(above.totalSpend - myRankSpend.totalSpend));
            myRankSpend.estimatedOrdersNeeded = avgSpend > 0 && myRankSpend.gapToNextRank > 0
              ? Math.max(1, Math.ceil(myRankSpend.gapToNextRank / avgSpend))
              : null;
          } else {
            myRankSpend.gapToNextRank = null;
            myRankSpend.estimatedOrdersNeeded = null;
          }
        } else if (rankedSpend.length > 1) {
          const second = rankedSpend[1];
          const secondHidden = Boolean(second && second.leaderboardHideAmount);
          if (!secondHidden) {
            myRankSpend.leadOverSecond = Math.max(0, Math.round(myRankSpend.totalSpend - second.totalSpend));
            myRankSpend.secondValue = second.totalSpend;
            myRankSpend.leadPercent = Math.min(95, Math.max(50, Math.round((myRankSpend.totalSpend / Math.max(1, myRankSpend.totalSpend + second.totalSpend)) * 100)));
          } else {
            myRankSpend.leadOverSecond = null;
            myRankSpend.secondValue = null;
            myRankSpend.leadPercent = null;
          }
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
          const aboveHidden = Boolean(above && above.leaderboardHideAmount);
          myRankCashback.nextRank = cIdx;
          if (!aboveHidden) {
            myRankCashback.gapToNextRank = Math.max(0, Math.round(above.totalCashback - myRankCashback.totalCashback));
            myRankCashback.estimatedOrdersNeeded = avgCb > 0 && myRankCashback.gapToNextRank > 0
              ? Math.max(1, Math.ceil(myRankCashback.gapToNextRank / avgCb))
              : null;
          } else {
            myRankCashback.gapToNextRank = null;
            myRankCashback.estimatedOrdersNeeded = null;
          }
        } else if (rankedCashback.length > 1) {
          const second = rankedCashback[1];
          const secondHidden = Boolean(second && second.leaderboardHideAmount);
          if (!secondHidden) {
            myRankCashback.leadOverSecond = Math.max(0, Math.round(myRankCashback.totalCashback - second.totalCashback));
            myRankCashback.secondValue = second.totalCashback;
            myRankCashback.leadPercent = Math.min(95, Math.max(50, Math.round((myRankCashback.totalCashback / Math.max(1, myRankCashback.totalCashback + second.totalCashback)) * 100)));
          } else {
            myRankCashback.leadOverSecond = null;
            myRankCashback.secondValue = null;
            myRankCashback.leadPercent = null;
          }
        }
      }
    }

    const myShareStats = authUser && authUser.code && db.settings.leaderboardShareStats
      ? { ...(db.settings.leaderboardShareStats[String(authUser.code).toUpperCase()] || { clicks: 0, registrations: 0 }) }
      : { clicks: 0, registrations: 0 };
    const sharePool = getPgPool();
    if (authUser && authUser.code && sharePool) {
      try {
        const hitRes = await sharePool.query('SELECT clicks FROM leaderboard_share_hits WHERE ref_code = $1', [
          String(authUser.code).toUpperCase()
        ]);
        if (hitRes.rows[0]) myShareStats.clicks = Number(hitRes.rows[0].clicks || 0);
      } catch (err) {
        logger.warning('GET /api/leaderboard', 'Share hit counter unavailable', { error: err.message });
      }
    }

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
  }));

  // Persists the daily rank snapshots (rankDelta baseline). Request-scoped state is discarded,
  // so the daily Cron is the deterministic place where they are written.
  async function persistLeaderboardRankSnapshots() {
    const db = ensureDbLoaded();
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const periods = new Set(['all_time', seasonCfg.mode || 'all_time']);
    for (const period of periods) {
      computeLeaderboardData(db, resolveSeasonWindow(seasonCfg, period, Date.now()));
    }
    await saveDb(db);
    return { periods: [...periods] };
  }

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

      // 1a. Sắp lên hạng (within 15% or <= 100.000đ of person above; never leak amount if opponent hid it)
      if (idx > 0 && !actor.lbNotifyDisabled) {
        const above = ranked[idx - 1];
        const aboveHidden = Boolean(above && above.leaderboardHideAmount);
        const gap = Math.max(0, Math.round(above[metricKey] - myEntry[metricKey]));
        const threshold = Math.max(100000, Math.round(above[metricKey] * 0.15));
        if (gap > 0 && gap <= threshold) {
          const boardName = tabKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
          void createNotification({
            userId: actor.id,
            type: 'lb_near_rank',
            title: `Sắp lên hạng #${idx} ${boardName}!`,
            message: aboveHidden
              ? `Bạn đang rất sát hạng #${idx} bảng ${boardName}! Hãy tiếp tục mua sắm để bứt phá.`
              : `Bạn chỉ còn ${gap.toLocaleString('vi-VN')}đ để lên hạng #${idx} bảng ${boardName}.`,
            dedupeKey: `lb_near_rank:${actor.id}:${todayKey}`,
            metadata: { targetView: 'leaderboard', lbTab: tabKey, targetRank: idx, gap: aboveHidden ? null : gap }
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
          const actorHidden = Boolean(actor.leaderboardHideAmount);
          const gapBack = Math.max(0, Math.round(myEntry[metricKey] - overtaken[metricKey]));
          const boardName = tabKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
          if (gapBack > 0) {
            void createNotification({
              userId: targetUser.id,
              type: 'lb_overtaken',
              title: `${actorPublicName} vừa vượt bạn trên BXH!`,
              message: actorHidden
                ? `Hãy mua sắm thêm để sớm lấy lại hạng #${idx + 1} bảng ${boardName}!`
                : `Chỉ cần ${gapBack.toLocaleString('vi-VN')}đ để lấy lại hạng #${idx + 1} bảng ${boardName}.`,
              dedupeKey: `lb_overtaken:${targetUser.id}:${todayKey}`,
              metadata: { targetView: 'leaderboard', lbTab: tabKey, targetRank: idx + 1, gap: actorHidden ? null : gapBack }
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

    const userLedger = (db.ledger || []).filter((e) => e.userId === user.id);

    const friends = refereeUsers
      .map((r) => {
        const refereeOrders = db.orders.filter(
          (o) =>
            (o.userId === r.id ||
              (o.userCode && String(o.userCode).toUpperCase() === String(r.code).toUpperCase())) &&
            o.status === 'approved' &&
            !o.clawbackAt
        );
        const isCompleted = refereeOrders.length > 0;
        const bountyRefId = `ref_bounty_${r.id}`;
        const revokeRefId = `ref_bounty_revoke_${r.id}`;
        const bountyLedgerEntries = userLedger.filter(
          (e) =>
            e.refId === bountyRefId ||
            e.refId === revokeRefId ||
            (e.refId && e.refId.startsWith(`ref_bounty_adj_${r.id}_`))
        );
        const bonusEarned =
          bountyLedgerEntries.length > 0
            ? Math.max(
                0,
                Math.round(
                  bountyLedgerEntries.reduce(
                    (sum, e) => sum + (Number.isFinite(Number(e.amount)) ? Number(e.amount) : 0),
                    0
                  )
                )
              )
            : isCompleted
              ? bountyAmount
              : 0;
        if (isCompleted) {
          completedFriends++;
        } else {
          pendingFriends++;
        }
        totalBountyEarned += bonusEarned;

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
          bonusEarned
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
    const profilePatch = {};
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
      profilePatch.email = newEmail;
    }

    if (name !== undefined) {
      const cleanName = String(name).trim().slice(0, 60);
      if (cleanName.length < 2) {
        return res.status(400).json({ error: 'Vui lòng nhập Họ và tên hợp lệ (tối thiểu 2 ký tự).' });
      }
      profilePatch.name = cleanName;
    }
    if (newBank !== undefined) profilePatch.bankName = newBank.slice(0, 40);
    if (newAcc !== undefined) profilePatch.bankAccount = newAcc.replace(/\s+/g, '').slice(0, 30);
    if (bankOwner !== undefined) {
      profilePatch.bankOwner = String(bankOwner).trim().toUpperCase().slice(0, 60);
    }

    const updatedProfileUser = await updateUserFieldsDirect(user.id, profilePatch);
    logger.logLeave('POST /api/user/profile', { userCode: updatedProfileUser.code });
    return res.json({ user: sanitizeUser(updatedProfileUser) });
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
    const body = req.body || {};
    const privacyPatch = {};
    if (body.hideFromLeaderboard !== undefined) {
      privacyPatch.hideFromLeaderboard = Boolean(body.hideFromLeaderboard);
    }
    if (body.leaderboardAnonymous !== undefined) {
      privacyPatch.leaderboardAnonymous = Boolean(body.leaderboardAnonymous);
    }
    if (body.leaderboardHideAmount !== undefined) {
      privacyPatch.leaderboardHideAmount = Boolean(body.leaderboardHideAmount);
    }
    if (body.lbNotifyDisabled !== undefined) {
      privacyPatch.lbNotifyDisabled = Boolean(body.lbNotifyDisabled);
    }
    const updatedUser = await updateUserFieldsDirect(user.id, privacyPatch);
    leaderboardCache.version = -1;
    logger.logLeave('POST /api/user/leaderboard-privacy', {
      userCode: updatedUser.code,
      hideFromLeaderboard: updatedUser.hideFromLeaderboard,
      leaderboardAnonymous: updatedUser.leaderboardAnonymous,
      leaderboardHideAmount: updatedUser.leaderboardHideAmount
    });
    return res.json({ status: 'ok', user: sanitizeUser(updatedUser) });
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
    const pool = getPgPool();
    if (pool) {
      // Dedicated counter table: an anonymous endpoint must not bump the global snapshot version.
      await pool.query(
        `INSERT INTO leaderboard_share_hits (ref_code, clicks) VALUES ($1, 1)
         ON CONFLICT (ref_code) DO UPDATE SET clicks = leaderboard_share_hits.clicks + 1, updated_at = NOW()`,
        [rawRef]
      );
      return res.json({ status: 'ok' });
    }
    db.settings.leaderboardShareStats[rawRef] = {
      clicks: Number(prev.clicks || 0) + 1,
      registrations: Number(prev.registrations || 0)
    };
    await saveDb(db);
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

      try {
        await updateUserFieldsDirect(dbUser.id, { avatarUrl: saved.avatarUrl });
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
    failClosed: true,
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
    if (currPwd.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu hiện tại không chính xác.' });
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
      const isDatabaseFault = Boolean(err && (err.severity || (typeof err.code === 'string' && /^[0-9A-Z]{5}$/.test(err.code))));
      if (isDatabaseFault) {
        return res.status(500).json({ error: 'Không thể xử lý yêu cầu rút tiền lúc này. Vui lòng thử lại sau.' });
      }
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
      const authUser = getAuthUser(req);
      const estCb = resolveEstimationCashback(authUser, db);
      const cbPct = estCb.estimationRate;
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
          const previewPayload = {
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
            cleanUrl: cleanInfo.cleanUrl,
            dataSource: productMeta.dataSource || 'shopee'
          };
          if (!estCb.hideCashbackPercent) previewPayload.cashbackPercent = cbPct;
          return res.json(previewPayload);
        }

        logger.logLeave('POST /api/preview', { platform: 'shopee', hasOffer: false });
        const safeTitle =
          cleanInfo.titleHint && !cleanInfo.titleHint.startsWith('Sản phẩm Shopee #')
            ? cleanInfo.titleHint
            : 'Đang cập nhật thông tin sản phẩm';
        const noOfferPayload = {
          found: true,
          platform: 'shopee',
          hasOffer: false,
          productName: safeTitle,
          title: safeTitle,
          imageUrl: '',
          price: 0,
          estimatedCashback: 0,
          note: `Mức hoàn tùy đơn hàng (hoàn ${estCb.displayRate}% hoa hồng sàn khi đơn thành công)`,
          cleanUrl: cleanInfo.cleanUrl
        };
        if (!estCb.hideCashbackPercent) noOfferPayload.cashbackPercent = estCb.displayRate;
        return res.json(noOfferPayload);
      }

      if (platform === 'tiktok') {
        const effectiveTikTokMode = (
          process.env.TIKTOK_MODE ||
          (s.tiktokMode === 'clean_extract' ? 'deeplink' : s.tiktokMode) ||
          'deeplink'
        ).trim();
        if (effectiveTikTokMode === 'disabled') {
          logger.logLeave('POST /api/preview', { platform: 'tiktok', disabled: true });
          return res.json({
            found: false,
            platform: 'tiktok',
            error: 'Tính năng hoàn tiền TikTok Shop hiện đang tạm tắt theo cấu hình quản trị.'
          });
        }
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
          DEFAULT_TIKTOK_DEEPLINK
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
        const tiktokPreviewPayload = {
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
          cleanUrl: cleanInfo.cleanUrl,
          dataSource: 'accesstrade_v2'
        };
        if (!estCb.hideCashbackPercent) tiktokPreviewPayload.cashbackPercent = cbPct;
        return res.json(tiktokPreviewPayload);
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
      const guestMaxUrls = 5;
      if (!authUser) {
        const guestCandidateUrls = extractUrlsFromText(text);
        if (guestCandidateUrls.length > guestMaxUrls) {
          return res.status(400).json({
            error: `Khách chưa đăng nhập chỉ có thể tạo tối đa ${guestMaxUrls} liên kết mỗi lần. Vui lòng đăng nhập để tạo nhiều link cùng lúc và nhận hoàn tiền!`
          });
        }
      }

      const effectiveConfig = {
        maxUrls: authUser ? 15 : guestMaxUrls,
        shopeeMode: process.env.SHOPEE_MODE || s.shopeeMode || 'an_redir',
        shopeeAffiliateId: process.env.SHOPEE_AFFILIATE_ID || s.shopeeAffiliateId || DEFAULT_SHOPEE_AFFILIATE_ID,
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
      const estCb = resolveEstimationCashback(authUser, db);
      const cashbackPercent = estCb.estimationRate;
      const taxDeductPercent = Number(s.taxDeductPercent ?? 10);

      const newClicks = [];
      for (const item of result.items) {
        if (!estCb.hideCashbackPercent) {
          item.cashbackPercent = cashbackPercent;
        } else {
          delete item.cashbackPercent;
        }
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
        item.hasZeroCommission = Boolean(
          item.platform === 'tiktok' &&
          item.hasMeta !== false &&
          Number(item.commission || 0) <= 0 &&
          Number(item.commissionRate || 0) <= 0
        );

        if (item.status === 'success' && item.clickId) {
          if (!Array.isArray(db.clicks)) {
            db.clicks = [];
          }
          // Skip redundant third-party shortener hops when opening directly on BOTH TikTok (go.isclix.com) & Shopee (s.shopee.vn)
          const directOpenUrl = item.fullAffiliateUrl || item.affiliateUrl;
          item.openAffiliateUrl = directOpenUrl;
          item.goUrl = `/go/${encodeURIComponent(item.clickId)}`;
          const clickRecord = {
            clickId: item.clickId,
            userId: authUser ? authUser.id : null,
            userCode: authUser ? authUser.code : 'GUEST',
            platform: item.platform,
            source: 'direct_convert',
            originalUrl: item.originalUrl,
            cleanUrl: item.cleanUrl,
            productId: item.productId || null,
            productName: String(item.productName || '').trim().slice(0, 180),
            affiliateUrl: directOpenUrl,
            usedMethod: item.usedMethod || null,
            price: Number(item.price || 0),
            estimatedCashback: Number(item.estimatedCashback || 0),
            hasZeroCommission: Boolean(item.hasZeroCommission),
            ...extractClickTelemetryFromReq(req),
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
      const convertPayload = {
        ...result,
        isLoggedIn: Boolean(authUser)
      };
      if (!estCb.hideCashbackPercent) convertPayload.cashbackPercent = cashbackPercent;
      return res.json(convertPayload);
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
      const estCb = resolveEstimationCashback(authUser, db);
      const cashbackPercent = estCb.estimationRate;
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
      const compareTtPayload = {
        ...result,
        taxDeductPercent
      };
      if (!estCb.hideCashbackPercent) compareTtPayload.cashbackPercent = cashbackPercent;
      else delete compareTtPayload.cashbackPercent;
      return res.json(compareTtPayload);
    } catch (err) {
      const code = err?.code || 'UPSTREAM_ERROR';
      const status = code === 'RATE_LIMITED' ? 429 : code === 'TIMEOUT' ? 504 : code === 'CIRCUIT_OPEN' ? 503 : 502;
      logger.warning('POST /api/compare/tiktok', 'Compare search failed', { code, error: err.message });
      const safeError =
        code === 'RATE_LIMITED'
          ? 'Hệ thống đối chiếu TikTok Shop đang bận. Vui lòng thử lại sau ít phút.'
          : code === 'TIMEOUT'
            ? 'Kết nối đối chiếu TikTok Shop quá thời gian chờ. Vui lòng thử lại.'
            : code === 'CIRCUIT_OPEN'
              ? 'Hệ thống đối chiếu TikTok Shop đang tạm nghỉ bảo vệ. Vui lòng thử lại sau.'
              : 'Hệ thống đối chiếu TikTok Shop tạm thời không phản hồi.';
      return res.status(status).json({
        ok: false,
        code,
        error: safeError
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
      const effectiveTikTokMode = (
        process.env.TIKTOK_MODE ||
        (s.tiktokMode === 'clean_extract' ? 'deeplink' : s.tiktokMode) ||
        'deeplink'
      ).trim();
      if (effectiveTikTokMode === 'disabled') {
        return res.status(503).json({
          ok: false,
          error: 'Tính năng tạo link TikTok Shop hiện đang tạm tắt theo cấu hình quản trị.'
        });
      }
      const accesstradeApiKey = (process.env.ACCESSTRADE_API_KEY || s.accesstradeApiKey || '').trim();
      const tiktokDeepLinkTemplate = (
        process.env.TIKTOK_DEEPLINK_TEMPLATE ||
        s.tiktokDeepLinkTemplate ||
        DEFAULT_TIKTOK_DEEPLINK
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

      const directTikTokUrl = atRes.fullAffiliateUrl || atRes.affiliateUrl;
      const ttHasZeroComm = Boolean(
        atRes.hasMeta !== false &&
        Number(atRes.commission || 0) <= 0 &&
        Number(atRes.commissionRate || 0) <= 0
      );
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
        productName: String(
          (typeof productName === 'string' && productName.trim()) ||
          atRes.productName ||
          verified?.title ||
          ''
        ).trim().slice(0, 180),
        affiliateUrl: directTikTokUrl,
        usedMethod: 'AccessTrade TikTok v2',
        price: Number(atRes.price || verified?.price || 0),
        estimatedCashback: Number(verified?.estimatedCashback || 0),
        hasZeroCommission: ttHasZeroComm,
        ...extractClickTelemetryFromReq(req),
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
        openAffiliateUrl: directTikTokUrl,
        goUrl: `/go/${encodeURIComponent(clickId)}`,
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
      const estCb = resolveEstimationCashback(authUser, db);
      const cashbackPercent = estCb.estimationRate;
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
      const compareSpPayload = {
        ...result,
        taxDeductPercent
      };
      if (!estCb.hideCashbackPercent) compareSpPayload.cashbackPercent = cashbackPercent;
      else delete compareSpPayload.cashbackPercent;
      return res.json(compareSpPayload);
    } catch (err) {
      const code = err?.code || 'UPSTREAM_ERROR';
      const status = code === 'RATE_LIMITED' ? 429 : code === 'TIMEOUT' ? 504 : code === 'CIRCUIT_OPEN' ? 503 : 502;
      logger.warning('POST /api/compare/shopee', 'Compare Shopee search failed', { code, error: err.message });
      const safeError =
        code === 'RATE_LIMITED'
          ? 'Hệ thống đối chiếu Shopee đang bận. Vui lòng thử lại sau ít phút.'
          : code === 'TIMEOUT'
            ? 'Kết nối đối chiếu Shopee quá thời gian chờ. Vui lòng thử lại.'
            : code === 'CIRCUIT_OPEN'
              ? 'Hệ thống đối chiếu Shopee đang tạm nghỉ bảo vệ. Vui lòng thử lại sau.'
              : 'Hệ thống đối chiếu Shopee tạm thời không phản hồi.';
      return res.status(status).json({
        ok: false,
        code,
        error: safeError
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
      const effectiveShopId =
        (verified?.shopId && String(verified.shopId) !== '0' ? String(verified.shopId) : '') ||
        (cleanShopId && cleanShopId !== '0' ? cleanShopId : '');

      let canonicalUrl = '';
      let resolvedShopId = effectiveShopId || null;
      if (verified?.productLink) {
        try {
          const sanitized = cleanShopeeUrl(verified.productLink);
          if (sanitized?.cleanUrl) {
            canonicalUrl = sanitized.cleanUrl;
            if (sanitized.shopId && sanitized.shopId !== '0') {
              resolvedShopId = sanitized.shopId;
            }
          }
        } catch (_) {
          // Fallback to canonical shopId/itemId below if verified.productLink was malformed
        }
      }
      if (!canonicalUrl) {
        if (!resolvedShopId) {
          return res.status(400).json({
            ok: false,
            error: 'Thiếu mã gian hàng Shopee hợp lệ để tạo liên kết sản phẩm.'
          });
        }
        canonicalUrl = `https://shopee.vn/product/${resolvedShopId}/${cleanItemId}`;
      }

      const clickId = crypto.randomBytes(8).toString('hex');
      const conv = await convertShopeeLink(
        {
          cleanUrl: canonicalUrl,
          itemId: cleanItemId,
          shopId: resolvedShopId,
          linkType: 'product'
        },
        {
          shopeeMode: process.env.SHOPEE_MODE || s.shopeeMode || 'an_redir',
          shopeeAffiliateId: process.env.SHOPEE_AFFILIATE_ID || s.shopeeAffiliateId || DEFAULT_SHOPEE_AFFILIATE_ID,
          shopeeAppId: process.env.SHOPEE_APP_ID || s.shopeeAppId || '',
          shopeeAppSecret: process.env.SHOPEE_APP_SECRET || s.shopeeAppSecret || '',
          shortenerProvider: s.shortenerProvider || 'none',
          subId: clickId,
          skipMeta: true
        }
      );

      if (!conv?.affiliateUrl) {
        throw new Error('Không thể tạo liên kết Shopee hợp lệ.');
      }

      const directShopeeUrl = conv.fullAffiliateUrl || conv.affiliateUrl;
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
        productName: String(
          (typeof productName === 'string' && productName.trim()) ||
          verified?.title ||
          ''
        ).trim().slice(0, 180),
        affiliateUrl: directShopeeUrl,
        usedMethod: conv.usedMethod || 'Universal Redirect',
        price: Number(verified?.price || 0),
        estimatedCashback: Number(verified?.estimatedCashback || 0),
        hasZeroCommission: false,
        ...extractClickTelemetryFromReq(req),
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
        openAffiliateUrl: directShopeeUrl,
        goUrl: `/go/${encodeURIComponent(clickId)}`,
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
      const estCb = resolveEstimationCashback(authUser, db);
      const cashbackPercent = estCb.estimationRate;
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

      const dealsPayload = { ...result };
      if (estCb.hideCashbackPercent) delete dealsPayload.cashbackPercent;
      return res.json(dealsPayload);
    } catch (err) {
      logger.warning('GET /api/deals/home', 'Home deals fetch failed', { error: err?.message });
      return res.status(502).json({
        ok: false,
        error: 'Tạm thời chưa tải được kệ sản phẩm nổi bật.'
      });
    }
  }));

  // 8.8. First-Party Traffic & User Analytics Routes
  registerAnalyticsRoutes(app);

  // 9. Vercel Cron & Webhook Postback Routes
  registerWebhookCronRoutes(app, {
    syncState,
    runAutoSyncAll,
    computeLeaderboardData,
    persistLeaderboardRankSnapshots,
    computeSystemHealthAlerts,
    normalizeNetworkStatus,
    acceptWebhookReceipt,
    releaseWebhookReceipt,
    respondWebhookFailure,
    withOrderedUserLocks,
    upsertNetworkOrder,
    flushPendingOrderBoosts
  });

  // ================= ADMIN ENDPOINTS =================

  const dashboardRevealLimiter = createAdminRevealLimiter();
  const maybeDashboardRevealLimiter = (req, res, next) => {
    const revealRequested = Boolean(
      req.query?.reveal === 'true' ||
      req.query?.revealSecrets === 'true' ||
      req.headers['x-reveal-secrets'] === 'true'
    );
    if (!revealRequested) return next();
    return dashboardRevealLimiter(req, res, next);
  };

  app.get('/api/admin/dashboard', requireAdmin, maybeDashboardRevealLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/dashboard');
    res.setHeader('Cache-Control', 'no-store');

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
    const postbackUrlTemplate = buildAccessTradePostbackUrl(proto, host, postbackToken, { rawPlaceholder: true });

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
    if (shouldReveal) {
      recordAuditLog(db, {
        adminId: req.adminUser?.id || 'admin',
        adminName: req.adminUser?.name || 'Quản Trị Viên',
        action: 'reveal_secrets',
        targetId: 'settings',
        details: { route: '/api/admin/dashboard', ip: getClientIp(req) }
      });
      await saveDb(db);
    }

    safeSettings.postbackToken = shouldReveal ? (db.settings.postbackToken || postbackToken) : '***';
    safeSettings.shopeeAppSecret = shouldReveal ? (db.settings.shopeeAppSecret || process.env.SHOPEE_APP_SECRET || '') : (db.settings.shopeeAppSecret || process.env.SHOPEE_APP_SECRET ? '***' : '');
    safeSettings.tiktokAppSecret = shouldReveal ? (db.settings.tiktokAppSecret || process.env.TIKTOK_APP_SECRET || '') : (db.settings.tiktokAppSecret || process.env.TIKTOK_APP_SECRET ? '***' : '');
    safeSettings.turnstileSecretKey = shouldReveal ? (db.settings.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY || '') : (db.settings.turnstileSecretKey || process.env.TURNSTILE_SECRET_KEY ? '***' : '');
    safeSettings.tiktokAccessToken = shouldReveal ? (db.settings.tiktokAccessToken || '') : (db.settings.tiktokAccessToken ? '***' : '');
    safeSettings.accesstradeApiKey = shouldReveal ? (db.settings.accesstradeApiKey || '') : (db.settings.accesstradeApiKey || process.env.ACCESSTRADE_API_KEY ? '***' : '');
    safeSettings.addlivetagApiKey = shouldReveal ? (db.settings.addlivetagApiKey || '') : (db.settings.addlivetagApiKey || process.env.ADDLIVETAG_API_KEY ? '***' : '');
    safeSettings.resendApiKey = shouldReveal ? (db.settings.resendApiKey || process.env.RESEND_API_KEY || '') : (db.settings.resendApiKey || process.env.RESEND_API_KEY ? '***' : '');
    safeSettings.postbackUrlTemplate = postbackUrlTemplate;

    const preferSql = Boolean(getPgPool());
    const ordersPageResult = await queryOrdersPaginated(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.orderStatus || '',
      platform: req.query.platform || '',
      preferSql
    });
    const withdrawalsPageResult = await queryWithdrawalsPaginatedSql(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      status: req.query.withdrawalStatus || '',
      preferSql
    });
    const usersPageResult = await queryUsersPaginatedSql(db, {
      page: req.query.page || 1,
      limit: req.query.limit || 50,
      q: req.query.q || '',
      preferSql
    });

    return res.json({
      dbStatus: getDatabaseStatus(),
      healthAlerts: computeSystemHealthAlerts(db),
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
      orders: ordersPageResult.items.map(attachAdminOrderListSummary),
      orderStatusCounts: computeOrderStatusCounts(db, {
        q: req.query.orderQ || req.query.q || '',
        platform: req.query.orderPlatform || req.query.platform || ''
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
    const payload = {
      orders: result.items.map(attachAdminOrderListSummary),
      pagination: result.pagination,
      statusCounts
    };
    if (req.query.includeStats === '1' || req.query.includeStats === 'true') {
      payload.stats = computeAdminOrderKpiStats(db);
    }
    logger.logLeave('GET /api/admin/orders', {
      page: result.pagination.page,
      total: result.pagination.total
    });
    return res.json(payload);
  }));

  // Admin Single Order Detail (full sub-item breakdown + financial summary)
  app.get('/api/admin/orders/:id', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/orders/:id');
    await reloadStateFromPostgres();
    const db = ensureDbLoaded();
    const targetId = String(req.params.id || '').trim();
    if (!targetId) {
      return res.status(400).json({ error: 'Thiếu mã đơn hàng.' });
    }
    const order = (db.orders || []).find(
      (o) =>
        String(o.id || '') === targetId ||
        String(orderId(o) || '') === targetId ||
        String(o.orderSn || '').toUpperCase() === targetId.toUpperCase()
    );
    if (!order) {
      return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    }
    const detail = buildAdminOrderDetailView(order);
    logger.logLeave('GET /api/admin/orders/:id', { orderSn: detail.orderSn, itemCount: detail.itemCount });
    return res.json({ order: detail });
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

  async function handleAccessTradeOrderDetails(req, res, { persist }) {
    const routeTag = `${persist ? 'POST' : 'GET'} /api/admin/orders/:orderSn/accesstrade-details`;
    logger.logEnter(routeTag);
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

    const forceRefresh = req.query.refresh === '1' || req.body?.refresh === true;
    if (order.rejectReason && !forceRefresh) {
      logger.logLeave(routeTag, { orderSn: cleanSn, cached: true, persisted: false });
      return res.json({
        cached: true,
        persisted: false,
        orderSn: order.orderSn,
        platform: order.platform,
        merchant: order.merchant || null,
        rejectReason: order.rejectReason,
        products: []
      });
    }

    const merchant = String(req.query.merchant || req.body?.merchant || order.merchant || '').trim();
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

    const resolvedMerchant = order.merchant || merchant;
    if (persist) {
      order.merchant = resolvedMerchant;
      order.rejectReason = resolvedReason;
      order.updatedAt = new Date().toISOString();
      await saveDb(db);
    }

    logger.logLeave(routeTag, {
      orderSn: cleanSn,
      cached: false,
      persisted: Boolean(persist),
      productsCount: details.products.length
    });
    return res.json({
      cached: false,
      persisted: Boolean(persist),
      orderSn: order.orderSn,
      platform: order.platform,
      merchant: resolvedMerchant,
      rejectReason: resolvedReason,
      products: details.products
    });
  }

  // Strictly read-only lookup (never mutates DB state on GET)
  app.get('/api/admin/orders/:orderSn/accesstrade-details', requireAdmin, asyncHandler((req, res) =>
    handleAccessTradeOrderDetails(req, res, { persist: false })
  ));

  // State-persisting refresh lookup (CSRF-protected POST)
  app.post('/api/admin/orders/:orderSn/accesstrade-details', requireAdmin, asyncHandler((req, res) =>
    handleAccessTradeOrderDetails(req, res, { persist: true })
  ));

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

  // Admin Settings, Postback Reveal, Secret Reveal & Manual Sync Routes
  registerAdminSettingsRoutes(app, {
    syncState,
    runAutoSyncAll,
    leaderboardCache
  });

  // Loyalty & Leaderboard Reward V2 Routes
  registerLoyaltyRoutes(app, {
    leaderboardLimiter,
    leaderboardCache,
    resolveSeasonWindow,
    computeLeaderboardData
  });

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
      purchaseTime,
      allowBoostException,
      boostExceptionReason,
      expectedCurrentStatus,
      confirmNegativeWallet
    } = req.body || {};

    const cleanBoostExceptionReason =
      typeof boostExceptionReason === 'string' ? boostExceptionReason.trim() : '';
    if (allowBoostException && (cleanBoostExceptionReason.length < 5 || cleanBoostExceptionReason.length > 200)) {
      return res.status(400).json({
        ok: false,
        code: 'BOOST_EXCEPTION_REASON_REQUIRED',
        error: 'Vui lòng nhập lý do đặc cách áp dụng Boost (từ 5 đến 200 ký tự).'
      });
    }
    const parsedAdminPurchaseTime =
      purchaseTime !== undefined && purchaseTime !== null && String(purchaseTime).trim() !== ''
        ? parseAccessTradeTimestamp(purchaseTime)
        : 0;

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

    const prelimOrder = db.orders.find(
      (o) =>
        id ? (o.id === id || orderId(o) === id) : sameOrder(o, cleanOrderSn, validPlatform)
    );
    if (id && !prelimOrder) return res.status(404).json({ error: 'Không tìm thấy đơn hàng.' });
    if (!prelimOrder && expectedCurrentStatus) {
      return res.status(404).json({
        ok: false,
        code: 'ORDER_NOT_FOUND',
        error: 'Không tìm thấy đơn hàng để cập nhật trạng thái.'
      });
    }
    if (prelimOrder && !sameOrder(prelimOrder, cleanOrderSn, validPlatform)) {
      return res.status(409).json({ error: 'Không thể đổi mã hoặc nền tảng của đơn đã tồn tại. Hãy tạo đơn riêng và đối soát đơn cũ.' });
    }
    migrateLegacyOrderIdentity(db);

    const hasUserCodeInput = userCode !== undefined && String(userCode).trim() !== '';
    const rawCode = String(userCode || 'ADMIN').trim();
    const preResolvedAdminClick =
      hasUserCodeInput && rawCode.toUpperCase() !== 'ADMIN' && rawCode.toUpperCase() !== 'GUEST'
        ? await findClickById(rawCode, { forAttribution: true })
        : null;
    let prelimMatchedUser = null;
    if (hasUserCodeInput) {
      const prelimResolved = resolveUniqueMemberByQuery(db, rawCode, { preResolvedClick: preResolvedAdminClick });
      if (prelimResolved.ok) {
        prelimMatchedUser = prelimResolved.user;
      } else if (!prelimOrder && rawCode.toUpperCase() !== 'ADMIN' && rawCode.toUpperCase() !== 'GUEST') {
        const prelimClick = preResolvedAdminClick || db.clicks.find((c) => c.clickId === rawCode) || null;
        prelimMatchedUser = prelimClick?.userId
          ? db.users.find((u) => u.id === prelimClick.userId && !u.isDeleted)
          : null;
      }
    }

    // Acquire order + affected-user locks BEFORE reading/validating mutable state to prevent TOCTOU races
    const orderLockKey = `order:${cleanOrderSn}:${validPlatform}`;
    const lockKeys = [orderLockKey, prelimOrder?.userId, prelimMatchedUser?.id].filter(Boolean);

    const outcome = await withOrderedUserLocks(lockKeys, async () => {
      let targetOrder = db.orders.find(
        (o) =>
          id ? (o.id === id || orderId(o) === id) : sameOrder(o, cleanOrderSn, validPlatform)
      );
      if (id && !targetOrder) return { status: 404, body: { error: 'Không tìm thấy đơn hàng.' } };
      if (!targetOrder && expectedCurrentStatus) {
        return {
          status: 404,
          body: {
            ok: false,
            code: 'ORDER_NOT_FOUND',
            error: 'Không tìm thấy đơn hàng để cập nhật trạng thái.'
          }
        };
      }
      if (targetOrder && !sameOrder(targetOrder, cleanOrderSn, validPlatform)) {
        return {
          status: 409,
          body: { error: 'Không thể đổi mã hoặc nền tảng của đơn đã tồn tại. Hãy tạo đơn riêng và đối soát đơn cũ.' }
        };
      }
      const targetOrderExisted = Boolean(targetOrder);

      let matchedClick = preResolvedAdminClick || db.clicks.find((c) => c.clickId === rawCode) || null;
      let matchedUser = null;
      let isReassigningExistingOrder = false;

      if (targetOrderExisted && hasUserCodeInput) {
        const currentOrderCode = String(targetOrder.userCode || '').trim().toUpperCase();
        const inputUpper = rawCode.toUpperCase();
        const keepingGuestUnassigned = !targetOrder.userId && inputUpper === 'GUEST';
        if (!keepingGuestUnassigned) {
          const resolvedMember = resolveUniqueMemberByQuery(db, rawCode, { preResolvedClick: preResolvedAdminClick });
          if (!resolvedMember.ok) {
            return {
              status: resolvedMember.status,
              body: {
                ok: false,
                code: resolvedMember.code,
                error: resolvedMember.error
              }
            };
          }
          matchedUser = resolvedMember.user;
          matchedClick = resolvedMember.matchedClick || matchedClick;
          isReassigningExistingOrder = (targetOrder.userId || null) !== matchedUser.id;
          if (isReassigningExistingOrder && String(targetOrder.status || 'pending').toLowerCase() === 'approved') {
            return {
              status: 409,
              body: {
                ok: false,
                code: 'ORDER_APPROVED_REASSIGN_BLOCKED',
                error: 'Đơn hàng đã duyệt tiền vào ví. Không thể đổi người nhận trên đơn đã duyệt.'
              }
            };
          }
          if (isReassigningExistingOrder && String(targetOrder.status || 'pending').toLowerCase() === 'cancelled') {
            return {
              status: 409,
              body: {
                ok: false,
                code: 'ORDER_CANCELLED_REASSIGN_BLOCKED',
                error: 'Đơn hàng đã hủy không thể đổi người nhận.'
              }
            };
          }
          if (!isReassigningExistingOrder && currentOrderCode && currentOrderCode !== matchedUser.code) {
            isReassigningExistingOrder = true;
          }
        }
      } else if (hasUserCodeInput) {
        const resolvedMember = resolveUniqueMemberByQuery(db, rawCode, { preResolvedClick: preResolvedAdminClick });
        if (resolvedMember.ok) {
          matchedUser = resolvedMember.user;
          matchedClick = resolvedMember.matchedClick || matchedClick;
        } else if (rawCode.toUpperCase() !== 'ADMIN' && rawCode.toUpperCase() !== 'GUEST') {
          matchedClick = preResolvedAdminClick || db.clicks.find((c) => c.clickId === rawCode) || null;
          matchedUser = matchedClick?.userId
            ? db.users.find((u) => u.id === matchedClick.userId && !u.isDeleted)
            : null;
        }
      }

      const effectiveOrderUser = matchedUser || (targetOrder?.userId
        ? db.users.find((u) => u.id === targetOrder.userId)
        : null);

      const newlyGrantedSlots = new Set();
      let createBoostPolicy = null;
      let cbRateToUse;
      if (!targetOrder) {
        createBoostPolicy = resolveOrderCashbackPolicy({
          user: effectiveOrderUser,
          settings: db.settings,
          orders: db.orders,
          grossCommission: validComm,
          status: validStatus,
          purchaseTime: parsedAdminPurchaseTime || null,
          existingOrder: null,
          triggerEvent: 'create',
          allowBoostException: Boolean(allowBoostException),
          parseTimestampFn: parseAccessTradeTimestamp
        });
        cbRateToUse = createBoostPolicy.cashbackRate;
      } else {
        cbRateToUse = targetOrder?.lockedCashbackRate ?? resolveUserCashbackRate(effectiveOrderUser, db.settings);
      }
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
          return { status: 400, body: { error: 'Tiền hoàn tùy chỉnh phải là số hợp lệ không âm.' } };
        }
        if (rawCustom > 0) {
          const effectiveNet = hasTotalCommission
            ? split.netCommission
            : Number(targetOrder?.netCommission || targetOrder?.grossCommission || 0);
          if (rawCustom > effectiveNet) {
            return {
              status: 400,
              body: {
                error: `Tiền hoàn tùy chỉnh (${Math.round(rawCustom).toLocaleString('vi-VN')}đ) không được vượt quá hoa hồng thực nhận sau thuế (${effectiveNet.toLocaleString('vi-VN')}đ).`
              }
            };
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
          return {
            status: 409,
            body: {
              error: 'Trạng thái đơn hàng đã thay đổi bởi thao tác khác. Vui lòng tải lại danh sách trước khi thực hiện lại.',
              code: 'ORDER_STATUS_CONFLICT',
              currentStatus: prevOrderStatus
            }
          };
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
          return {
            status: 409,
            body: {
              error: `Khách hàng hiện chỉ còn ${currentAvail.toLocaleString('vi-VN')}đ khả dụng (có thể đã rút tiền). Thu hồi ${revokeAmt.toLocaleString('vi-VN')}đ sẽ khiến số dư về ${projected.toLocaleString('vi-VN')}đ. Vui lòng xác nhận nếu vẫn muốn tiếp tục.`,
              code: 'NEGATIVE_WALLET_WARNING',
              currentAvailable: currentAvail,
              revokeAmount: revokeAmt,
              projectedBalance: projected
            }
          };
        }
      }

      let grantedExceptionPolicy = null;
      if (targetOrder) {
        if (targetOrder.lockedCashbackRate === undefined || targetOrder.lockedCashbackRate === null) {
          targetOrder.lockedCashbackRate = targetOrder.cashbackRate ?? split.cashbackRate;
        }
        if (targetOrder.lockedTaxRate === undefined || targetOrder.lockedTaxRate === null) {
          targetOrder.lockedTaxRate = split.taxDeductPercent;
        }

        targetOrder.orderSn = cleanOrderSn;
        targetOrder.platform = validPlatform;
        if (parsedAdminPurchaseTime > 0 && !targetOrder.purchaseTime) {
          targetOrder.purchaseTime = parsedAdminPurchaseTime;
        }
        if (hasUserCodeInput && matchedUser) {
          if (isReassigningExistingOrder) {
            targetOrder.lastAssignmentSnapshot = {
              userId: prevOrderUserId,
              userCode: prevOrderUserCode || 'GUEST',
              cashbackRate: targetOrder.cashbackRate ?? null,
              lockedCashbackRate: targetOrder.lockedCashbackRate ?? null,
              baseCashbackRate: targetOrder.baseCashbackRate ?? null,
              personalBoostPercent: Number(targetOrder.personalBoostPercent || 0),
              personalBoostCycleId: targetOrder.personalBoostCycleId || null,
              userCashbackAmount: Number(targetOrder.userCashbackAmount || 0),
              adminShareAmount: Number(targetOrder.adminShareAmount || 0),
              netCommission: Number(targetOrder.netCommission ?? targetOrder.totalCommission ?? 0),
              hasCustomCashback: Boolean(targetOrder.hasCustomCashback),
              assignedAt: new Date().toISOString(),
              assignedBy: admin?.id || 'admin'
            };
            targetOrder.assignedBy = admin?.id || 'admin';
            targetOrder.assignedAt = new Date().toISOString();
            // Always revoke previous user's Personal Boost snapshot before evaluating new user
            if (prevOrderUserId && prevOrderUserId !== matchedUser.id) {
              targetOrder.baseCashbackRate = null;
              targetOrder.personalBoostPercent = 0;
              targetOrder.personalBoostCycleId = null;
            }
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

        if (isReassigningExistingOrder && matchedUser && !targetOrder.hasCustomCashback && !isExplicitPositiveCustom) {
          const effectiveGrossForPolicy = Number(targetOrder.grossCommission || targetOrder.netCommission || 0);
          const reassignPolicy = resolveOrderCashbackPolicy({
            user: matchedUser,
            settings: db.settings,
            orders: db.orders,
            grossCommission: effectiveGrossForPolicy,
            status: status ? validStatus : targetOrder.status,
            purchaseTime: targetOrder.purchaseTime || parsedAdminPurchaseTime || null,
            existingOrder: targetOrder,
            triggerEvent: prevOrderUserId ? 'reassign_user' : 'first_user_attribution',
            allowBoostException: Boolean(allowBoostException),
            parseTimestampFn: parseAccessTradeTimestamp
          });
          const netComm = Math.max(0, Number(targetOrder.netCommission ?? targetOrder.totalCommission ?? 0));
          const cbBps = Math.round(reassignPolicy.cashbackRate * 100);
          const newCashback = Math.round((netComm * cbBps) / 10000);
          targetOrder.cashbackRate = reassignPolicy.cashbackRate;
          targetOrder.lockedCashbackRate = reassignPolicy.cashbackRate;
          targetOrder.baseCashbackRate = reassignPolicy.baseCashbackRate;
          targetOrder.personalBoostPercent = reassignPolicy.personalBoostPercent;
          targetOrder.personalBoostCycleId = reassignPolicy.personalBoostCycleId;
          targetOrder.userCashbackAmount = Math.min(
            netComm,
            newCashback + Math.max(0, Number(targetOrder.boostAppliedVnd || 0))
          );
          if (reassignPolicy.boostGranted && reassignPolicy.personalBoostCycleId) {
            newlyGrantedSlots.add(`${matchedUser.id}:${reassignPolicy.personalBoostCycleId}`);
            if (allowBoostException) grantedExceptionPolicy = { user: matchedUser, policy: reassignPolicy };
          }
        } else if (isExplicitPositiveCustom) {
          targetOrder.userCashbackAmount = finalCustomVal;
          targetOrder.hasCustomCashback = true;
        } else if (!isProvidedCustom) {
          // Modal order edit: if userCashbackAmount is undefined, null, or empty string,
          // do NOT set hasCustomCashback = true and do not reset cashback to 0!
          if (hasTotalCommission && !targetOrder.hasCustomCashback) {
            targetOrder.userCashbackAmount = Math.min(
              split.netCommission,
              split.userCashbackAmount + Math.max(0, Number(targetOrder.boostAppliedVnd || 0))
            );
          }
        } else {
          // Explicitly 0: do not set custom cashback
          if (hasTotalCommission) {
            targetOrder.userCashbackAmount = Math.min(
              split.netCommission,
              split.userCashbackAmount + Math.max(0, Number(targetOrder.boostAppliedVnd || 0))
            );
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

        if (
          prevOrderStatus === 'cancelled' &&
          (targetOrder.status === 'pending' || targetOrder.status === 'approved') &&
          targetOrder.userId &&
          targetOrder.personalBoostCycleId &&
          Number(targetOrder.personalBoostPercent || 0) > 0
        ) {
          const overflow = detectPersonalBoostOverflow(db, targetOrder.userId, targetOrder.personalBoostCycleId);
          if (overflow) {
            logger.warning('POST /api/admin/orders', 'Personal Boost overflow after admin resurrected cancelled order', {
              orderSn: targetOrder.orderSn,
              ...overflow
            });
            recordAuditLog(db, {
              adminId: admin?.id || 'admin',
              adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
              action: 'personal_boost_overflow',
              targetId: overflow.userId,
              details: { orderSn: targetOrder.orderSn, ...overflow, trigger: 'admin_order_resurrected' }
            });
          }
        }
      } else {
        let finalCashback = split.userCashbackAmount;
        let isCustom = false;
        if (isExplicitPositiveCustom) {
          finalCashback = finalCustomVal;
          isCustom = true;
        }
        const applyCreateBoost = !isCustom && Boolean(createBoostPolicy?.boostGranted);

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
          purchaseTime: parsedAdminPurchaseTime > 0 ? parsedAdminPurchaseTime : null,
          baseCashbackRate: createBoostPolicy ? createBoostPolicy.baseCashbackRate : resolveBaseVipCashbackRate(effectiveOrderUser, db.settings),
          personalBoostPercent: applyCreateBoost ? createBoostPolicy.personalBoostPercent : 0,
          personalBoostCycleId: applyCreateBoost ? createBoostPolicy.personalBoostCycleId : null,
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
        if (applyCreateBoost && matchedUser?.id && createBoostPolicy.personalBoostCycleId) {
          newlyGrantedSlots.add(`${matchedUser.id}:${createBoostPolicy.personalBoostCycleId}`);
          if (allowBoostException) grantedExceptionPolicy = { user: matchedUser, policy: createBoostPolicy };
        }
      }

      if (grantedExceptionPolicy) {
        recordAuditLog(db, {
          adminId: admin?.id || 'admin',
          adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
          action: 'personal_boost_exception_grant',
          targetId: targetOrder.id,
          details: {
            orderSn: targetOrder.orderSn,
            userId: grantedExceptionPolicy.user.id,
            userCode: grantedExceptionPolicy.user.code,
            cycleId: grantedExceptionPolicy.policy.personalBoostCycleId,
            appliedBoostPercent: grantedExceptionPolicy.policy.personalBoostPercent,
            reason: cleanBoostExceptionReason,
            orderPurchaseTime: targetOrder.purchaseTime || null,
            cycleStartedAt: grantedExceptionPolicy.policy.summary?.startedAt || null
          }
        });
      }

      if (targetOrder.userId && targetOrder.status === 'approved' && !isExplicitPositiveCustom) {
        applyBoostToApprovedOrder(targetOrder, db.users.find((u) => u.id === targetOrder.userId), db);
        await flushPendingOrderBoosts(db);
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
          personalBoostPercent: Number(targetOrder.personalBoostPercent || 0),
          personalBoostCycleId: targetOrder.personalBoostCycleId || null,
          confirmNegativeWallet: Boolean(confirmNegativeWallet)
        }
      });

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
      assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
      await saveDb(db);

      return {
        status: 200,
        body: { order: targetOrder },
        shouldNotify: Boolean(
          targetOrder.userId &&
          (!targetOrderExisted || prevOrderStatus !== targetOrder.status) &&
          ['approved', 'cancelled'].includes(targetOrder.status)
        ),
        order: targetOrder
      };
    });

    if (outcome.status !== 200) {
      return res.status(outcome.status).json(outcome.body);
    }

    if (outcome.shouldNotify) {
      notifyOrderEvent(outcome.order, outcome.order.status);
    }

    logger.logLeave('POST /api/admin/orders', { orderSn: outcome.order.orderSn, status: outcome.order.status, cashback: outcome.order.userCashbackAmount });
    return res.json(outcome.body);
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
      recalculateVipRate = true,
      allowBoostException = false,
      boostExceptionReason = ''
    } = req.body || {};

    const cleanBoostExceptionReason =
      typeof boostExceptionReason === 'string' ? boostExceptionReason.trim() : '';
    if (allowBoostException && (cleanBoostExceptionReason.length < 5 || cleanBoostExceptionReason.length > 200)) {
      return res.status(400).json({
        ok: false,
        code: 'BOOST_EXCEPTION_REASON_REQUIRED',
        error: 'Vui lòng nhập lý do đặc cách áp dụng Boost (từ 5 đến 200 ký tự).'
      });
    }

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

    const preResolvedAssignClick = await findClickById(cleanQuery, { forAttribution: true });
    const resolvedMember = resolveUniqueMemberByQuery(db, cleanQuery, {
      preResolvedClick: preResolvedAssignClick
    });
    if (!resolvedMember.ok) {
      return res.status(resolvedMember.status).json({
        ok: false,
        code: resolvedMember.code,
        error: resolvedMember.error
      });
    }

    const result = await withOrderedUserLocks(
      [`order:${preliminary.id || targetId}`, preliminary.userId, resolvedMember.user.id],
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
        const prevBoostSnapshot = {
          baseCashbackRate: order.baseCashbackRate ?? null,
          personalBoostPercent: Number(order.personalBoostPercent || 0),
          personalBoostCycleId: order.personalBoostCycleId || null
        };
        const nowIso = new Date().toISOString();
        const orderBackup = JSON.parse(JSON.stringify(order));
        const prevAuditLen = Array.isArray(db.auditLogs) ? db.auditLogs.length : 0;

        order.lastAssignmentSnapshot = {
          userId: prevUserId,
          userCode: prevUserCode,
          cashbackRate: order.cashbackRate ?? null,
          lockedCashbackRate: order.lockedCashbackRate ?? null,
          baseCashbackRate: prevBoostSnapshot.baseCashbackRate,
          personalBoostPercent: prevBoostSnapshot.personalBoostPercent,
          personalBoostCycleId: prevBoostSnapshot.personalBoostCycleId,
          userCashbackAmount: prevCashback,
          adminShareAmount: Number(order.adminShareAmount || 0),
          netCommission: Number(order.netCommission ?? order.totalCommission ?? 0),
          hasCustomCashback: Boolean(order.hasCustomCashback),
          assignedAt: nowIso,
          assignedBy: admin?.id || 'admin'
        };

        // Revoke previous user's Personal Boost snapshot cleanly before evaluating target user
        if (prevUserId && prevUserId !== targetUser.id) {
          order.baseCashbackRate = null;
          order.personalBoostPercent = 0;
          order.personalBoostCycleId = null;
        }

        order.userId = targetUser.id;
        order.userCode = targetUser.code;
        order.assignedBy = admin?.id || 'admin';
        order.assignedAt = nowIso;
        order.statusSource = 'admin';
        order.updatedAt = nowIso;

        const newlyGrantedSlots = new Set();
        let assignPolicy = null;
        if (recalculateVipRate !== false && !order.hasCustomCashback) {
          const effectiveGross = Number(order.grossCommission || order.netCommission || 0);
          assignPolicy = resolveOrderCashbackPolicy({
            user: targetUser,
            settings: db.settings,
            orders: db.orders,
            grossCommission: effectiveGross,
            status: order.status,
            purchaseTime: order.purchaseTime || null,
            existingOrder: order,
            triggerEvent: prevUserId ? 'reassign_user' : 'first_user_attribution',
            allowBoostException: Boolean(allowBoostException),
            parseTimestampFn: parseAccessTradeTimestamp
          });
          const netComm = Math.max(0, Number(order.netCommission ?? order.totalCommission ?? 0));
          const cbBps = Math.round(assignPolicy.cashbackRate * 100);
          const newCashback = Math.round((netComm * cbBps) / 10000);
          order.cashbackRate = assignPolicy.cashbackRate;
          order.lockedCashbackRate = assignPolicy.cashbackRate;
          order.baseCashbackRate = assignPolicy.baseCashbackRate;
          order.personalBoostPercent = assignPolicy.personalBoostPercent;
          order.personalBoostCycleId = assignPolicy.personalBoostCycleId;
          order.userCashbackAmount = newCashback;
          order.adminShareAmount = Math.max(0, netComm - newCashback);
          if (assignPolicy.boostGranted && assignPolicy.personalBoostCycleId) {
            newlyGrantedSlots.add(`${targetUser.id}:${assignPolicy.personalBoostCycleId}`);
            if (allowBoostException) {
              recordAuditLog(db, {
                adminId: admin?.id || 'admin',
                adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
                action: 'personal_boost_exception_grant',
                targetId: order.id,
                details: {
                  orderSn: order.orderSn,
                  userId: targetUser.id,
                  userCode: targetUser.code,
                  cycleId: assignPolicy.personalBoostCycleId,
                  appliedBoostPercent: assignPolicy.personalBoostPercent,
                  reason: cleanBoostExceptionReason,
                  orderPurchaseTime: order.purchaseTime || null,
                  cycleStartedAt: assignPolicy.summary?.startedAt || null
                }
              });
            }
          }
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
            previousBoost: prevBoostSnapshot,
            newBoost: {
              baseCashbackRate: order.baseCashbackRate ?? null,
              personalBoostPercent: Number(order.personalBoostPercent || 0),
              personalBoostCycleId: order.personalBoostCycleId || null,
              policyReason: assignPolicy?.reason || null
            },
            recalculateVipRate: Boolean(recalculateVipRate !== false && !order.hasCustomCashback)
          }
        });

        recalculateAffectedWallets([prevUserId, prevUserCode, targetUser.id, targetUser.code], { persist: false });
        try {
          assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
          await saveDb(db);
        } catch (saveErr) {
          for (const k of Object.keys(order)) {
            if (!Object.prototype.hasOwnProperty.call(orderBackup, k)) delete order[k];
          }
          Object.assign(order, orderBackup);
          if (Array.isArray(db.auditLogs) && db.auditLogs.length > prevAuditLen) {
            db.auditLogs.splice(0, db.auditLogs.length - prevAuditLen);
          }
          recalculateAffectedWallets([prevUserId, prevUserCode, targetUser.id, targetUser.code], { persist: false });
          throw saveErr;
        }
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
      [`order:${preliminary.id || targetId}`, preliminary.userId, preliminary.lastAssignmentSnapshot.userId],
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
        if (snap.netCommission !== undefined && snap.netCommission !== null) {
          const currentNetComm = Number(order.netCommission ?? order.totalCommission ?? 0);
          if (Math.abs(currentNetComm - Number(snap.netCommission)) >= 1) {
            return {
              status: 409,
              body: {
                ok: false,
                code: 'ORDER_COMMISSION_CHANGED',
                error: 'Hoa hồng đơn hàng đã thay đổi sau khi gắn khách. Vui lòng cập nhật thủ công thay vì hoàn tác.'
              }
            };
          }
        }

        const prevAssignedUserId = order.userId || null;
        const prevAssignedUserCode = order.userCode || null;
        const prevCashback = Number(order.userCashbackAmount || 0);
        const prevAssignedBoost = {
          baseCashbackRate: order.baseCashbackRate ?? null,
          personalBoostPercent: Number(order.personalBoostPercent || 0),
          personalBoostCycleId: order.personalBoostCycleId || null
        };
        const orderBackup = JSON.parse(JSON.stringify(order));
        const prevAuditLen = Array.isArray(db.auditLogs) ? db.auditLogs.length : 0;

        order.userId = snap.userId || null;
        order.userCode = snap.userCode || 'GUEST';
        if (snap.cashbackRate !== null && snap.cashbackRate !== undefined) {
          order.cashbackRate = snap.cashbackRate;
        }
        if (snap.lockedCashbackRate !== undefined) {
          order.lockedCashbackRate = snap.lockedCashbackRate;
        }
        order.baseCashbackRate = snap.baseCashbackRate !== undefined ? snap.baseCashbackRate : null;
        order.personalBoostPercent = Number(snap.personalBoostPercent || 0);
        order.personalBoostCycleId = snap.personalBoostCycleId || null;
        order.userCashbackAmount = Number(snap.userCashbackAmount || 0);
        order.adminShareAmount = Number(snap.adminShareAmount || 0);
        order.hasCustomCashback = Boolean(snap.hasCustomCashback);
        order.lastAssignmentSnapshot = null;
        order.statusSource = 'admin';
        order.updatedAt = new Date().toISOString();

        if (order.userId && order.personalBoostCycleId && Number(order.personalBoostPercent || 0) > 0) {
          const overflow = detectPersonalBoostOverflow(db, order.userId, order.personalBoostCycleId);
          if (overflow) {
            logger.warning('POST /api/admin/orders/:id/revert-assignment', 'Personal Boost overflow after assignment revert', {
              orderSn: order.orderSn,
              ...overflow
            });
            recordAuditLog(db, {
              adminId: admin?.id || 'admin',
              adminName: admin?.name || admin?.phone || admin?.code || 'Admin',
              action: 'personal_boost_overflow',
              targetId: overflow.userId,
              details: { orderSn: order.orderSn, ...overflow, trigger: 'revert_order_assignment' }
            });
          }
        }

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
            restoredCashbackAmount: order.userCashbackAmount,
            previousBoost: prevAssignedBoost,
            restoredBoost: {
              baseCashbackRate: order.baseCashbackRate ?? null,
              personalBoostPercent: Number(order.personalBoostPercent || 0),
              personalBoostCycleId: order.personalBoostCycleId || null
            }
          }
        });

        recalculateAffectedWallets(
          [prevAssignedUserId, prevAssignedUserCode, order.userId, order.userCode],
          { persist: false }
        );
        try {
          await saveDb(db);
        } catch (saveErr) {
          for (const k of Object.keys(order)) {
            if (!Object.prototype.hasOwnProperty.call(orderBackup, k)) delete order[k];
          }
          Object.assign(order, orderBackup);
          if (Array.isArray(db.auditLogs) && db.auditLogs.length > prevAuditLen) {
            db.auditLogs.splice(0, db.auditLogs.length - prevAuditLen);
          }
          recalculateAffectedWallets(
            [prevAssignedUserId, prevAssignedUserCode, orderBackup.userId, orderBackup.userCode],
            { persist: false }
          );
          throw saveErr;
        }
        return { status: 200, body: { ok: true, order } };
      }
    );

    logger.logLeave('POST /api/admin/orders/:id/revert-assignment', { targetId, status: result.status });
    return res.status(result.status).json(result.body);
  }));

  // Admin Delete Order
  app.post('/api/admin/orders/delete', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/orders/delete');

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

    const deleteLockKeys = [
      `order:${String(preliminary.orderSn || '').toUpperCase()}:${preliminary.platform || 'shopee'}`,
      preliminary.userId || 'global'
    ];
    const deleteResult = await withOrderedUserLocks(deleteLockKeys, async () => {
      const idx = db.orders.findIndex(
        (o) =>
          id ? (o.id === id || orderId(o) === id) : sameOrder(o, orderSn, platform)
      );
      if (idx === -1) return { status: 404, body: { error: 'Không tìm thấy đơn hàng cần xóa.' } };

      const candidate = db.orders[idx];
      if (String(candidate.status || 'pending').toLowerCase() === 'approved') {
        return {
          status: 409,
          body: {
            error: 'Không thể xóa trực tiếp đơn đã duyệt. Vui lòng Hoàn tác về Chờ đối soát trước khi xóa.',
            code: 'ORDER_APPROVED_DELETE_BLOCKED'
          }
        };
      }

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
      return { status: 200, order: removed };
    });

    if (deleteResult.status !== 200) {
      return res.status(deleteResult.status).json(deleteResult.body);
    }

    logger.logLeave('POST /api/admin/orders/delete', { orderSn: deleteResult.order.orderSn });
    return res.json({ status: 'ok', message: `Đã xóa đơn hàng #${deleteResult.order.orderSn} thành công!` });
  }));

  // Admin CSV Import (Payload limit 200kb, max 500 rows per batch)
  app.post('/api/admin/import-orders', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/import-orders');

    const MAX_IMPORT_BYTES = 200 * 1024;
    const rawByteLen = Buffer.isBuffer(req.rawBody)
      ? req.rawBody.length
      : Buffer.byteLength(JSON.stringify(req.body || {}), 'utf8');
    if (rawByteLen > MAX_IMPORT_BYTES) {
      return res.status(413).json({ error: 'Dữ liệu nhập vượt quá giới hạn 200KB mỗi lần. Vui lòng chia nhỏ tệp CSV.' });
    }

    const { rows } = req.body || {};
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'Không có dữ liệu đơn hàng để nhập.' });
    }

    if (rows.length > 500) {
      return res.status(400).json({ error: 'Mỗi lần nhập tối đa 500 dòng để đảm bảo hiệu năng máy chủ.' });
    }

    // Validate the entire batch before touching financial state. UI validation
    // alone is insufficient, including when an older client posts directly.
    const validatedNetworkItemsByRow = new WeakMap();
    const batchNowIso = new Date().toISOString();
    for (const row of rows) {
      if (!row || !/^[A-Za-z0-9_.-]{2,64}$/.test(String(row.orderSn || '')) ||
          !['shopee', 'tiktok'].includes(row.platform) ||
          !['pending', 'approved', 'cancelled'].includes(row.status) ||
          ![row.totalCommission, row.orderAmount].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER / 100) ||
          (row.eventTime != null && (!Number.isSafeInteger(row.eventTime) || row.eventTime <= 0)) ||
          (row.purchaseTime != null && (!Number.isSafeInteger(row.purchaseTime) || row.purchaseTime <= 0)) ||
          (row.importMode != null && !['delta', 'snapshot'].includes(row.importMode))) {
        return res.status(400).json({ error: 'Dữ liệu nhập không hợp lệ: kiểm tra mã đơn, sàn, trạng thái, số tiền và thời điểm báo cáo.' });
      }
      if (row.networkItems !== undefined && row.networkItems !== null) {
        try {
          const itemUpdatedAt = row.eventTime ? new Date(row.eventTime).toISOString() : batchNowIso;
          validatedNetworkItemsByRow.set(
            row,
            validateAndNormalizeNetworkItems(row.networkItems, { updatedAtIso: itemUpdatedAt })
          );
        } catch (itemErr) {
          return res.status(itemErr?.status || 400).json({
            error: `Đơn #${String(row.orderSn).toUpperCase()}: ${itemErr.message}`,
            code: itemErr?.code || 'INVALID_NETWORK_ITEMS'
          });
        }
      }
    }

    let preparedRows;
    try {
      preparedRows = prepareOrderedBatchEvents(rows, {
        normalizeStatus: normalizeNetworkStatus,
        parseTimestampFn: parseTimestamp,
        parsePurchaseTimeFn: parseAccessTradeTimestamp,
        rejectConflictingSameTimestamp: true
      });
    } catch (conflictErr) {
      return res.status(conflictErr?.status || 400).json({ error: conflictErr.message });
    }

    const BLOCKED_REASON_MESSAGES = {
      admin_locked: 'Đơn đã được Quản trị viên chốt trạng thái; bỏ qua cập nhật pending.',
      older_eventTime: 'Báo cáo cũ hơn dữ liệu đã nhập; đã bỏ qua.',
      approved_to_pending: 'Đơn đã duyệt; không thể hạ về trạng thái chờ duyệt.',
      stale_event_for_approved: 'Sự kiện cũ hơn thời điểm duyệt đơn; đã bỏ qua.',
      invalid_transition: 'Chuyển đổi trạng thái đơn không hợp lệ (cần thời điểm báo cáo mới hơn nếu duyệt lại đơn đã hủy).',
      pending_overwrite: 'Đơn đã duyệt/hủy; bỏ qua dữ liệu chờ duyệt.'
    };

    const MAX_IMPORT_OCC_RETRIES = 3;
    let importedCount = 0;
    let errors = [];

    for (let attempt = 0; attempt <= MAX_IMPORT_OCC_RETRIES; attempt++) {
      if (attempt > 0) {
        await reloadStateFromPostgres({ strict: true });
      }
      const db = ensureDbLoaded();
      importedCount = 0;
      errors = [];
      const affectedUsers = new Set();
      const usageMap = buildPersonalBoostUsageMap(db.orders || []);
      const newlyGrantedSlots = new Set();

      const candidateAttributionIds = preparedRows
        .map((r) => String(r?.userCode || r?.sub1 || '').split('-')[0].trim())
        .filter((id) => id && !isPlaceholderAttribution(id));
      if (candidateAttributionIds.length > 0) {
        await findClicksByIds(candidateAttributionIds, { forAttribution: true });
      }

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
          const beforeSlot = getOccupiedBoostSlotKey(existing);
          const incomingTime = parseTimestamp(r.eventTime);
          const existingTime = parseTimestamp(existing?.eventTime);
          let incomingGross = Math.round(r.totalCommission);
          let incomingAmount = Math.round(r.orderAmount);
          let effectiveStatus = normalizeNetworkStatus(r.status);
          let effectiveProductName = r.productName;
          let nextNetworkItems = null;
          let mergeMeta = null;

          const validatedItems =
            validatedNetworkItemsByRow.get(r) ||
            (Array.isArray(r.networkItems) && r.networkItems.length > 0
              ? validateAndNormalizeNetworkItems(r.networkItems, {
                  updatedAtIso: incomingTime > 0 ? new Date(incomingTime).toISOString() : batchNowIso
                })
              : null);
          if (r.platform === 'shopee' && Array.isArray(validatedItems) && validatedItems.length > 0) {
            const existingItems = Array.isArray(existing?.networkItems) ? existing.networkItems : [];
            const effectiveImportMode = r.importMode === 'snapshot' ? 'snapshot' : 'delta';
            mergeMeta = {};
            const mergedItems = mergeOrderNetworkItems(existingItems, validatedItems, {
              importMode: effectiveImportMode,
              orderLevelCancelled: Boolean(r.orderLevelCancelled),
              incomingOrderCommission: incomingGross,
              updatedAtIso: incomingTime > 0 ? new Date(incomingTime).toISOString() : batchNowIso,
              _mergeMeta: mergeMeta
            });
            const isPartialDelta = Number(mergeMeta.untouchedExistingCount || 0) > 0;
            const agg = aggregateOrderItems(mergedItems, {
              incomingStatus: effectiveStatus,
              incomingOrderAmount: incomingAmount,
              incomingOrderCommission: incomingGross,
              fallbackProductName: r.productName || existing?.productName || '',
              isPartialDelta
            });
            nextNetworkItems = mergedItems;
            // Authoritative master order totals & status derived from merged sub-items
            effectiveStatus = agg.masterStatus;
            incomingAmount = agg.resolvedOrderAmount;
            incomingGross = agg.resolvedGrossCommission;
            if (agg.primaryProductName) effectiveProductName = agg.primaryProductName;
          }

          if (existing && incomingTime && existingTime && incomingTime < existingTime) {
            throw new Error('Báo cáo cũ hơn dữ liệu đã nhập; đã bỏ qua.');
          }
          if (existing && incomingTime && incomingTime === existingTime) {
            const bothCancelledWithZeroIncoming =
              existing.status === 'cancelled' && effectiveStatus === 'cancelled' && incomingAmount === 0;
            const basicMismatch =
              existing.status !== effectiveStatus ||
              Math.round(Number(existing.grossCommission || 0)) !== incomingGross ||
              (!bothCancelledWithZeroIncoming && Math.round(Number(existing.orderAmount || 0)) !== incomingAmount);
            let itemsMismatch = false;
            if (!basicMismatch && Array.isArray(nextNetworkItems) && Array.isArray(existing.networkItems)) {
              const exMap = new Map(existing.networkItems.map((it) => [it.itemKey, `${it.status}|${it.amount}|${it.refundAmount}|${Math.round(Number(it.commission || 0))}`]));
              const nxMap = new Map(nextNetworkItems.map((it) => [it.itemKey, `${it.status}|${it.amount}|${it.refundAmount}|${Math.round(Number(it.commission || 0))}`]));
              if (exMap.size !== nxMap.size) itemsMismatch = true;
              else {
                for (const [k, v] of nxMap.entries()) {
                  if (exMap.get(k) !== v) {
                    itemsMismatch = true;
                    break;
                  }
                }
              }
            }
            const allowScientificSelfHeal = Boolean(mergeMeta?.healedScientificDuplicates);
            const allowScientificIdUpgradeOnly = !basicMismatch && Boolean(mergeMeta?.upgradedScientificIds);
            if (!allowScientificSelfHeal && (basicMismatch || (itemsMismatch && !allowScientificIdUpgradeOnly))) {
              throw new Error('Hai báo cáo cùng thời điểm có dữ liệu khác nhau; cần đối soát thủ công.');
            }
            if (allowScientificSelfHeal) {
              logger.log('POST /api/admin/import-orders', 'Self-healed scientific-notation duplicate items at same eventTime', {
                orderSn,
                healedCount: mergeMeta.healedScientificDuplicatesCount,
                fromItems: Array.isArray(existing.networkItems) ? existing.networkItems.length : 0,
                toItems: Array.isArray(nextNetworkItems) ? nextNetworkItems.length : 0
              });
            }
          }
          if (existing?.status === 'cancelled' && effectiveStatus === 'approved' && !incomingTime) {
            throw new Error('Cần thời điểm xuất báo cáo để duyệt lại đơn đã hủy. Hãy giữ tên file gốc Shopee.');
          }
          if (existing?.userId) affectedUsers.add(existing.userId);
          if (existing?.userCode) affectedUsers.add(existing.userCode);
          const resultMeta = {};
          const syncedOrd = upsertNetworkOrder(db, {
            orderSn,
            rawSubId: r.userCode || r.sub1 || '',
            grossCommission: incomingGross,
            orderAmount: incomingAmount,
            status: effectiveStatus,
            platform: r.platform,
            productName: effectiveProductName,
            eventTime: r.eventTime,
            purchaseTime: r.purchaseTime || null,
            merchant: r.merchant ? String(r.merchant).trim().slice(0, 100) : null,
            rejectReason: r.rejectReason ? String(r.rejectReason).trim().slice(0, 500) : null,
            networkItems: nextNetworkItems,
            _resultMeta: resultMeta,
            _usageMap: usageMap,
            _newlyGrantedSlots: newlyGrantedSlots
          });
          if (resultMeta.blockedReason) {
            throw new Error(BLOCKED_REASON_MESSAGES[resultMeta.blockedReason] || 'Trạng thái đơn không cho phép cập nhật từ báo cáo này.');
          }
          const afterSlot = getOccupiedBoostSlotKey(syncedOrd);
          updateBoostUsageMapDelta(usageMap, beforeSlot, afterSlot);
          if (syncedOrd?.userId) affectedUsers.add(syncedOrd.userId);
          if (syncedOrd?.userCode) affectedUsers.add(syncedOrd.userCode);
          importedCount++;
        } catch (err) {
          errors.push(`Đơn #${orderSn}: ${err.message}`);
        }
      }

      if (importedCount > 0) {
        await flushPendingOrderBoosts(db);
        recalculateAffectedWallets(affectedUsers, { persist: false });
        assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
        recordAuditLog(db, {
          adminId: req.adminUser.id, adminName: req.adminUser.name,
          action: 'import_orders', targetId: 'csv',
          details: { importedCount, errorCount: errors.length, sourceRows: rows.length }
        });
        try {
          await saveDb(db);
          break;
        } catch (saveErr) {
          if (saveErr?.code === 'STATE_CONFLICT' && attempt < MAX_IMPORT_OCC_RETRIES) {
            logger.warning('POST /api/admin/import-orders', 'Retrying import save after STATE_CONFLICT', {
              attempt: attempt + 1
            });
            await sleepOccJitter(attempt);
            continue;
          }
          throw saveErr;
        }
      }
      break;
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
  app.post('/api/admin/users/action', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/users/action');

    const {
      userId,
      action,
      newPassword,
      amount,
      note,
      customCashbackPercent,
      enabled,
      configuredBoostPercent,
      maxOrders,
      showBadge,
      resetCycle
    } = req.body || {};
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
      if (targetUser.role === 'admin' && targetUser.id !== adminId) {
        return res.status(403).json({ error: 'Không thể đặt lại mật khẩu của tài khoản Quản trị viên khác.' });
      }
      const nextAdminResetPwd = String(newPassword || '').trim();
      if (nextAdminResetPwd.length < 6 || nextAdminResetPwd.length > 128) {
        return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
      }
      targetUser.passwordHash = await hashPasswordAsync(nextAdminResetPwd);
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
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          return res.status(400).json({ error: 'Tỷ lệ hoàn tiền riêng phải là số từ 0% đến 100%.' });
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
      const updatedAdminUser = sanitizeUserForAdmin(targetUser, db.settings, db.orders);
      logger.logLeave('POST /api/admin/users/action', { action, userCode: targetUser.code, newRate: nextRate });
      return res.json({
        status: 'ok',
        customCashbackPercent: nextRate,
        user: updatedAdminUser,
        personalBoost: updatedAdminUser?.personalBoost || null,
        message: nextRate === null
          ? `Đã đưa ${targetUser.code} về tỷ lệ hoàn tiền mặc định.`
          : `Đã cập nhật tỷ lệ hoàn riêng cho ${targetUser.code} thành ${nextRate}%.`
      });
    }

    if (action === 'set_personal_boost') {
      const nextEnabled = Boolean(enabled);
      const shouldResetCycle = Boolean(resetCycle);
      const prevCfg = normalizePersonalBoostConfig(targetUser);
      const nextShowBadge = showBadge !== undefined ? Boolean(showBadge) : prevCfg.showBadge;

      const hasRawPercent =
        configuredBoostPercent !== undefined &&
        configuredBoostPercent !== null &&
        String(configuredBoostPercent).trim() !== '';

      let nextPercent = prevCfg.configuredBoostPercent;
      if (hasRawPercent) {
        if (typeof configuredBoostPercent === 'boolean' || typeof configuredBoostPercent === 'object') {
          return res.status(400).json({ error: 'Mức cộng thêm Boost phải là số dương hợp lệ.' });
        }
        const parsedPct = Number(configuredBoostPercent);
        if (!Number.isFinite(parsedPct) || parsedPct <= 0 || parsedPct > 100) {
          return res.status(400).json({ error: 'Mức cộng thêm Boost phải là số dương lớn hơn 0% và tối đa 100%.' });
        }
        nextPercent = Math.round(parsedPct * 100) / 100;
      } else if (nextEnabled && !(prevCfg.configuredBoostPercent > 0)) {
        return res.status(400).json({ error: 'Vui lòng nhập mức cộng thêm Boost lớn hơn 0% trước khi bật.' });
      }

      const standardTierRate = resolveBaseVipCashbackRate(targetUser, db.settings);
      const isKeepingGrandfatheredPercent =
        prevCfg.configuredBoostPercent !== null &&
        nextPercent !== null &&
        Math.round(nextPercent * 100) === Math.round(prevCfg.configuredBoostPercent * 100);
      if (nextEnabled && nextPercent !== null && !isKeepingGrandfatheredPercent) {
        const projectedTotal = Math.round((standardTierRate + nextPercent) * 100) / 100;
        if (projectedTotal > 100) {
          const maxAllowed = Math.max(0, Math.round((100 - standardTierRate) * 100) / 100);
          return res.status(400).json({
            error: `Tổng tỷ lệ (${standardTierRate}% + ${nextPercent}% = ${projectedTotal}%) vượt trần 100%. Tối đa cho hạng hiện tại là +${maxAllowed}%.`
          });
        }
      }

      let nextMaxOrders = prevCfg.maxOrders;
      if (maxOrders !== undefined) {
        const isUnlimited = maxOrders === null || String(maxOrders).trim() === '';
        if (isUnlimited) {
          nextMaxOrders = null;
        } else {
          if (typeof maxOrders === 'boolean' || typeof maxOrders === 'object') {
            return res.status(400).json({ error: 'Giới hạn số đơn phải là số nguyên từ 1 đến 1000 hoặc để trống.' });
          }
          const parsedMax = Number(maxOrders);
          if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 1000) {
            return res.status(400).json({ error: 'Giới hạn số đơn phải là số nguyên từ 1 đến 1000 hoặc để trống.' });
          }
          nextMaxOrders = parsedMax;
        }
      }

      let adminUserOut = null;
      await withUserLock(targetUser.id, async () => {
        const lockedUser = db.users.find((u) => u.id === targetUser.id);
        if (!lockedUser) return;
        const currentCfg = normalizePersonalBoostConfig(lockedUser);
        const nowIso = new Date().toISOString();

        let nextCycleId = currentCfg.cycleId;
        let nextStartedAt = currentCfg.startedAt;
        let nextEndedAt = currentCfg.endedAt;

        if (shouldResetCycle || (nextEnabled && !currentCfg.cycleId)) {
          nextCycleId = generatePersonalBoostCycleId();
          nextStartedAt = nowIso;
          nextEndedAt = null;
        } else if (nextEnabled) {
          if (!nextStartedAt) nextStartedAt = nowIso;
          nextEndedAt = null;
        } else {
          nextEndedAt = currentCfg.enabled ? nowIso : (currentCfg.endedAt || nowIso);
        }

        lockedUser.personalBoost = {
          configuredBoostPercent: nextPercent,
          maxOrders: nextMaxOrders,
          enabled: nextEnabled,
          showBadge: nextShowBadge,
          cycleId: nextCycleId,
          startedAt: nextStartedAt,
          endedAt: nextEndedAt,
          updatedAt: nowIso
        };

        adminUserOut = sanitizeUserForAdmin(lockedUser, db.settings, db.orders);
        recordAuditLog(db, {
          adminId,
          adminName,
          action: 'set_personal_boost',
          targetId: lockedUser.id,
          details: {
            userCode: lockedUser.code,
            resetCycle: shouldResetCycle,
            before: {
              enabled: currentCfg.enabled,
              configuredBoostPercent: currentCfg.configuredBoostPercent,
              maxOrders: currentCfg.maxOrders,
              showBadge: currentCfg.showBadge,
              cycleId: currentCfg.cycleId
            },
            after: {
              enabled: nextEnabled,
              configuredBoostPercent: nextPercent,
              maxOrders: nextMaxOrders,
              showBadge: nextShowBadge,
              cycleId: nextCycleId,
              usedOrders: adminUserOut?.personalBoost?.usedOrders ?? 0,
              status: adminUserOut?.personalBoost?.status || 'not_configured'
            }
          }
        });
        await saveDb(db);
      });

      logger.logLeave('POST /api/admin/users/action', {
        action,
        userCode: targetUser.code,
        enabled: nextEnabled,
        configuredBoostPercent: nextPercent,
        maxOrders: nextMaxOrders,
        resetCycle: shouldResetCycle
      });
      return res.json({
        status: 'ok',
        user: adminUserOut,
        personalBoost: adminUserOut?.personalBoost || null,
        message: nextEnabled
          ? shouldResetCycle
            ? `Đã tạo đợt Boost riêng mới (+${nextPercent}%) cho ${targetUser.code}.`
            : `Đã lưu cấu hình Boost riêng (+${nextPercent}%) cho ${targetUser.code}.`
          : `Đã tắt Boost riêng cho ${targetUser.code}.`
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
  normalizePhoneNumber,
  resolveAccessTradeRowStatus,
  resolveAccessTradeRowSubId,
  computeAgingPendingWindows,
  fetchAccessTradeAutoSyncRows,
  applyAccessTradeAutoSyncRows
};
