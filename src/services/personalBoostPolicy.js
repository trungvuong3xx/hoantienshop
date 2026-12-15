const crypto = require('crypto');

const STATUS_PROGRESSION = {
  pending: 0,
  approved: 1,
  cancelled: 2
};

function round2(val) {
  return Math.round(Number(val) * 100) / 100;
}

function generatePersonalBoostCycleId(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Math.trunc(Number(nowMs)) : Date.now();
  return `pb_${ts}_${crypto.randomBytes(3).toString('hex')}`;
}

function getCustomOverrideRate(user) {
  if (
    !user ||
    user.customCashbackPercent === null ||
    user.customCashbackPercent === undefined ||
    user.customCashbackPercent === ''
  ) {
    return null;
  }
  const parsed = Number(user.customCashbackPercent);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return Math.min(100, round2(parsed));
}

function normalizePersonalBoostConfig(userOrConfig) {
  const raw =
    userOrConfig && typeof userOrConfig === 'object'
      ? userOrConfig.personalBoost && typeof userOrConfig.personalBoost === 'object'
        ? userOrConfig.personalBoost
        : userOrConfig
      : null;

  const rawPercent =
    raw?.configuredBoostPercent ??
    raw?.percent ??
    userOrConfig?.personalBoostPercent ??
    null;
  let configuredBoostPercent = null;
  if (rawPercent !== null && rawPercent !== undefined && rawPercent !== '') {
    const p = Number(rawPercent);
    if (Number.isFinite(p) && p > 0 && p <= 100) {
      configuredBoostPercent = round2(p);
    }
  }

  const rawMax =
    raw?.maxOrders ??
    userOrConfig?.personalBoostMaxOrders ??
    null;
  let maxOrders = null;
  if (rawMax !== null && rawMax !== undefined && rawMax !== '') {
    const m = Number(rawMax);
    if (Number.isInteger(m) && m >= 1 && m <= 1000) {
      maxOrders = m;
    }
  }

  const enabled = Boolean(
    raw?.enabled ?? userOrConfig?.personalBoostEnabled ?? false
  );
  // Default showBadge = false (per Personal Boost v2.2 spec)
  const showBadge = Boolean(
    raw?.showBadge ?? userOrConfig?.personalBoostShowBadge ?? false
  );
  const rawCycleId = raw?.cycleId ?? userOrConfig?.personalBoostCycleId ?? null;
  const cycleId =
    rawCycleId && String(rawCycleId).trim() ? String(rawCycleId).trim() : null;

  const normalizeIso = (v) => {
    if (!v) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  };

  return {
    configuredBoostPercent,
    maxOrders,
    enabled,
    showBadge,
    cycleId,
    startedAt: normalizeIso(raw?.startedAt ?? userOrConfig?.personalBoostStartedAt),
    endedAt: normalizeIso(raw?.endedAt ?? userOrConfig?.personalBoostEndedAt),
    updatedAt: normalizeIso(raw?.updatedAt ?? userOrConfig?.personalBoostUpdatedAt)
  };
}

function resolveBaseVipCashbackRate(user, settings = {}, { getNormalizedVipTiers, resolveVipTier } = {}) {
  if (user && settings?.vipTiersEnabled !== false && typeof getNormalizedVipTiers === 'function' && typeof resolveVipTier === 'function') {
    const tiers = getNormalizedVipTiers(settings);
    const hasSpend = user.totalApprovedSpend !== undefined && user.totalApprovedSpend !== null;
    const bySpend = hasSpend ? resolveVipTier(user.totalApprovedSpend || 0, settings) : null;
    const byCode = !bySpend && user.vipTier
      ? tiers.find((t) => t.code === String(user.vipTier).toLowerCase())
      : null;
    const tier = bySpend || byCode || resolveVipTier(0, settings);
    if (tier && Number.isFinite(Number(tier.cashbackPercent)) && Number(tier.cashbackPercent) >= 0) {
      return Math.min(100, round2(Number(tier.cashbackPercent)));
    }
  }
  const fallback = Number(settings?.cashbackPercent ?? 70);
  return Number.isFinite(fallback) && fallback >= 0 ? Math.min(100, round2(fallback)) : 70;
}

function isOrderOccupyingBoostSlot(order, userId = null, cycleId = null) {
  if (!order || typeof order !== 'object') return false;
  if (!order.userId || !order.personalBoostCycleId) return false;
  if (userId && String(order.userId) !== String(userId)) return false;
  if (cycleId && String(order.personalBoostCycleId) !== String(cycleId)) return false;
  const pct = Number(order.personalBoostPercent || 0);
  if (!Number.isFinite(pct) || pct <= 0) return false;
  if (order.claimRejected) return false;
  const st = String(order.status || 'pending').toLowerCase();
  return st === 'pending' || st === 'approved';
}

function getOccupiedBoostSlotKey(order) {
  if (!isOrderOccupyingBoostSlot(order)) return null;
  return `${order.userId}:${order.personalBoostCycleId}`;
}

function buildPersonalBoostUsageMap(orders = []) {
  const map = new Map();
  if (!Array.isArray(orders)) return map;
  for (const order of orders) {
    const key = getOccupiedBoostSlotKey(order);
    if (!key) continue;
    map.set(key, (map.get(key) || 0) + 1);
  }
  return map;
}

function countPersonalBoostUsedOrders(ordersOrUsageMap, userId, cycleId) {
  if (!userId || !cycleId) return 0;
  if (typeof ordersOrUsageMap === 'number' && Number.isFinite(ordersOrUsageMap)) {
    return Math.max(0, Math.trunc(ordersOrUsageMap));
  }
  if (ordersOrUsageMap instanceof Map) {
    return Math.max(0, Number(ordersOrUsageMap.get(`${userId}:${cycleId}`) || 0));
  }
  if (!Array.isArray(ordersOrUsageMap)) return 0;
  let count = 0;
  for (const order of ordersOrUsageMap) {
    if (isOrderOccupyingBoostSlot(order, userId, cycleId)) {
      count += 1;
    }
  }
  return count;
}

function getPersonalBoostSummary(
  user,
  settings = {},
  ordersOrUsageMap = null,
  { getNormalizedVipTiers, resolveVipTier } = {}
) {
  const featureEnabled = settings?.personalBoostFeatureEnabled !== false;
  const standardTierRate = resolveBaseVipCashbackRate(user, settings, {
    getNormalizedVipTiers,
    resolveVipTier
  });
  const customOverrideRate = getCustomOverrideRate(user);
  const displayRate = customOverrideRate !== null ? customOverrideRate : standardTierRate;
  const cfg = normalizePersonalBoostConfig(user);
  const usedOrders =
    user?.id && cfg.cycleId
      ? countPersonalBoostUsedOrders(ordersOrUsageMap, user.id, cfg.cycleId)
      : 0;

  const remainingOrders =
    cfg.maxOrders === null ? null : Math.max(0, cfg.maxOrders - usedOrders);
  const overflowCount =
    cfg.maxOrders === null ? 0 : Math.max(0, usedOrders - cfg.maxOrders);

  let status = 'not_configured';
  if (cfg.configuredBoostPercent !== null && cfg.configuredBoostPercent > 0) {
    if (!featureEnabled || !cfg.enabled) {
      status = 'disabled';
    } else if (cfg.maxOrders !== null && usedOrders > cfg.maxOrders) {
      status = 'overflow';
    } else if (cfg.maxOrders !== null && usedOrders === cfg.maxOrders) {
      status = 'exhausted';
    } else {
      status = 'active';
    }
  }

  const isOverriddenByCustomRate = customOverrideRate !== null;
  const maxAddable = Math.max(0, round2(100 - standardTierRate));
  const theoreticalApplied =
    cfg.configuredBoostPercent !== null
      ? Math.max(0, Math.min(cfg.configuredBoostPercent, maxAddable))
      : 0;
  const appliedBoostPercent =
    status === 'active' && !isOverriddenByCustomRate ? round2(theoreticalApplied) : 0;
  const isCappedByMaxRate = Boolean(
    status === 'active' &&
      !isOverriddenByCustomRate &&
      cfg.configuredBoostPercent !== null &&
      appliedBoostPercent < cfg.configuredBoostPercent
  );
  const effectiveOrderRate = isOverriddenByCustomRate
    ? customOverrideRate
    : Math.min(100, round2(standardTierRate + appliedBoostPercent));

  let personalBoostPublic = null;
  if (
    featureEnabled &&
    cfg.showBadge &&
    !isOverriddenByCustomRate &&
    cfg.configuredBoostPercent !== null
  ) {
    if (status === 'active' && appliedBoostPercent > 0) {
      personalBoostPublic = {
        status: 'active',
        appliedBoostPercent,
        maxOrders: cfg.maxOrders,
        usedOrders,
        remainingOrders
      };
    } else if (status === 'exhausted' || status === 'overflow') {
      personalBoostPublic = {
        status: 'exhausted',
        appliedBoostPercent: round2(theoreticalApplied),
        maxOrders: cfg.maxOrders,
        usedOrders: cfg.maxOrders !== null ? Math.min(usedOrders, cfg.maxOrders) : usedOrders,
        remainingOrders: 0
      };
    }
  }

  return {
    featureEnabled,
    status,
    enabled: cfg.enabled,
    showBadge: cfg.showBadge,
    configuredBoostPercent: cfg.configuredBoostPercent,
    appliedBoostPercent,
    standardTierRate,
    customOverrideRate,
    displayRate,
    effectiveOrderRate,
    isCappedByMaxRate,
    isOverriddenByCustomRate,
    maxOrders: cfg.maxOrders,
    usedOrders,
    remainingOrders,
    overflowCount,
    cycleId: cfg.cycleId,
    startedAt: cfg.startedAt,
    endedAt: cfg.endedAt,
    updatedAt: cfg.updatedAt,
    personalBoostPublic
  };
}

function defaultParseEpochMs(val) {
  if (!val) return 0;
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val <= 0) return 0;
    const ms = Math.trunc(val < 1e11 ? val * 1000 : val);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
  }
  if (val instanceof Date) {
    const t = val.getTime();
    return Number.isFinite(t) && t > 0 ? Math.trunc(t) : 0;
  }
  const str = String(val).trim();
  if (!str) return 0;
  const num = Number(str);
  if (Number.isFinite(num) && !str.includes('-') && !str.includes('T') && !str.includes('/')) {
    if (num <= 0) return 0;
    const ms = Math.trunc(num < 1e11 ? num * 1000 : num);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : 0;
  }
  const ymd = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(str);
  if (ymd) {
    const t = Date.parse(`${ymd[1]}-${ymd[2]}-${ymd[3]}T${ymd[4]}:${ymd[5]}:${ymd[6] || '00'}+07:00`);
    if (Number.isFinite(t) && t > 0) return Math.trunc(t);
  }
  const t = Date.parse(str);
  return Number.isFinite(t) && t > 0 ? Math.trunc(t) : 0;
}

const ELIGIBLE_TRIGGER_EVENTS = new Set([
  'create',
  'first_user_attribution',
  'zero_to_positive_commission',
  'reassign_user'
]);

function resolveOrderCashbackPolicy({
  user,
  settings = {},
  orders = null,
  usageMap = null,
  grossCommission = 0,
  status = 'pending',
  purchaseTime = null,
  existingOrder = null,
  triggerEvent = 'update',
  allowBoostException = false,
  parseTimestampFn = defaultParseEpochMs,
  getNormalizedVipTiers,
  resolveVipTier
} = {}) {
  const summary = getPersonalBoostSummary(user, settings, usageMap || orders, {
    getNormalizedVipTiers,
    resolveVipTier
  });

  if (summary.customOverrideRate !== null) {
    return {
      cashbackRate: summary.customOverrideRate,
      baseCashbackRate: summary.standardTierRate,
      personalBoostPercent: 0,
      personalBoostCycleId: null,
      boostGranted: false,
      reason: 'custom_override',
      summary
    };
  }

  const baseFallback = (reason) => ({
    cashbackRate: summary.standardTierRate,
    baseCashbackRate: summary.standardTierRate,
    personalBoostPercent: 0,
    personalBoostCycleId: null,
    boostGranted: false,
    reason,
    summary
  });

  if (!user || !user.id) return baseFallback('no_user');
  if (!ELIGIBLE_TRIGGER_EVENTS.has(triggerEvent)) return baseFallback('not_eligible_event');

  const normStatus = String(status || 'pending').toLowerCase();
  if (normStatus !== 'pending' && normStatus !== 'approved') return baseFallback('cancelled_status');

  const validGross = Number(grossCommission || 0);
  if (!Number.isFinite(validGross) || validGross <= 0) return baseFallback('zero_commission');

  if (existingOrder?.hasCustomCashback) return baseFallback('order_has_custom_cashback');
  if (existingOrder?.claimRejected) return baseFallback('order_claim_rejected');
  if (triggerEvent !== 'reassign_user' && existingOrder?.personalBoostCycleId) {
    return baseFallback('already_boosted');
  }

  if (!summary.featureEnabled) return baseFallback('feature_disabled');
  if (summary.status === 'not_configured') return baseFallback('not_configured');
  if (summary.status === 'disabled') return baseFallback('boost_disabled');
  if (summary.status === 'overflow') return baseFallback('quota_overflow');
  if (summary.status === 'exhausted') return baseFallback('quota_exhausted');
  if (!summary.cycleId || !(summary.appliedBoostPercent > 0)) {
    return baseFallback('rate_capped_zero');
  }

  // Anti-retroactive purchaseTime Gate (bypassed ONLY by explicit Admin exception)
  const effectivePurchaseMs =
    parseTimestampFn(purchaseTime) ||
    parseTimestampFn(existingOrder?.purchaseTime) ||
    0;
  const cycleStartedMs = parseTimestampFn(summary.startedAt) || 0;

  if (!allowBoostException) {
    if (!(effectivePurchaseMs > 0)) {
      return baseFallback('missing_purchase_time');
    }
    if (!(cycleStartedMs > 0) || effectivePurchaseMs < cycleStartedMs) {
      return baseFallback('purchase_before_cycle_start');
    }
  }

  return {
    cashbackRate: summary.effectiveOrderRate,
    baseCashbackRate: summary.standardTierRate,
    personalBoostPercent: summary.appliedBoostPercent,
    personalBoostCycleId: summary.cycleId,
    boostGranted: true,
    reason: allowBoostException ? 'admin_exception_granted' : 'boost_granted',
    effectivePurchaseMs: effectivePurchaseMs || null,
    cycleStartedMs: cycleStartedMs || null,
    summary
  };
}

function isPlaceholderSub(val) {
  const s = String(val || '').trim();
  if (!s || s.includes('{') || s.includes('}')) return true;
  return new Set([
    '', 'guest', 'sub1', 'sub_id', 'utm_source', 'clickid', 'click_id',
    'null', 'undefined', 'none', 'n/a', '-'
  ]).has(s.toLowerCase());
}

/**
 * Group & deduplicate multi-event rows sharing the same (platform, orderSn),
 * keep the chronologically newest valid event (never letting stale events overwrite newer ones),
 * then sort distinct orders deterministically:
 *   1) cancelled first (releases boost slots within the same batch),
 *   2) purchaseTime ASC,
 *   3) eventTime ASC,
 *   4) platform ASC,
 *   5) orderSn ASC.
 */
function prepareOrderedBatchEvents(
  rawRows = [],
  {
    normalizeStatus = (s) => String(s || 'pending').toLowerCase(),
    parseTimestampFn = defaultParseEpochMs,
    parsePurchaseTimeFn = defaultParseEpochMs,
    rejectConflictingSameTimestamp = false
  } = {}
) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return [];

  const groups = new Map();
  rawRows.forEach((row, idx) => {
    if (!row || typeof row !== 'object') return;
    const orderSn = String(row.orderSn || '').trim().toUpperCase();
    const platform = String(row.platform || 'shopee').toLowerCase() === 'tiktok' ? 'tiktok' : 'shopee';
    if (!orderSn) {
      groups.set(`__invalid_${idx}`, [{ row, idx, orderSn: '', platform, status: 'pending', eventTimeMs: 0, purchaseTimeMs: 0 }]);
      return;
    }
    const key = `${platform}:${orderSn}`;
    const entry = {
      row,
      idx,
      orderSn,
      platform,
      status: normalizeStatus(row.status),
      eventTimeMs: parseTimestampFn(row.eventTime) || 0,
      purchaseTimeMs: parsePurchaseTimeFn(row.purchaseTime) || 0
    };
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  });

  const merged = [];
  for (const [, entries] of groups.entries()) {
    if (entries.length === 1) {
      merged.push(entries[0]);
      continue;
    }

    if (rejectConflictingSameTimestamp) {
      const byTs = new Map();
      for (const e of entries) {
        const tsKey = String(e.eventTimeMs || 0);
        const prev = byTs.get(tsKey);
        if (prev) {
          const sameData =
            prev.status === e.status &&
            Math.round(Number(prev.row.grossCommission ?? prev.row.totalCommission ?? 0)) ===
              Math.round(Number(e.row.grossCommission ?? e.row.totalCommission ?? 0)) &&
            Math.round(Number(prev.row.orderAmount ?? 0)) === Math.round(Number(e.row.orderAmount ?? 0)) &&
            String(prev.row.userCode ?? prev.row.rawSubId ?? '') === String(e.row.userCode ?? e.row.rawSubId ?? '');
          if (!sameData) {
            const err = new Error('Các dòng cùng mã đơn có dữ liệu đối soát mâu thuẫn.');
            err.status = 400;
            throw err;
          }
        } else {
          byTs.set(tsKey, e);
        }
      }
    }

    // Sort internal events chronologically: dated events win over undated (0), newer eventTime wins,
    // tie-break by status progression (pending < approved < cancelled), then original input order.
    const sortedInternal = [...entries].sort((a, b) => {
      if (a.eventTimeMs !== b.eventTimeMs) return a.eventTimeMs - b.eventTimeMs;
      const spA = STATUS_PROGRESSION[a.status] ?? 0;
      const spB = STATUS_PROGRESSION[b.status] ?? 0;
      if (spA !== spB) return spA - spB;
      return a.idx - b.idx;
    });

    // Walk forward so stale events cannot downgrade finalized (approved/cancelled) states
    let winner = sortedInternal[0];
    for (let i = 1; i < sortedInternal.length; i++) {
      const cand = sortedInternal[i];
      if (cand.eventTimeMs > 0 && winner.eventTimeMs > 0 && cand.eventTimeMs < winner.eventTimeMs) {
        continue;
      }
      if ((winner.status === 'approved' || winner.status === 'cancelled') && cand.status === 'pending') {
        continue;
      }
      winner = cand;
    }

    // Inherit earliest valid purchaseTime, non-placeholder attribution, and real product name
    let earliestPurchaseMs = 0;
    let bestSub = '';
    let bestProductName = '';
    for (const e of entries) {
      if (e.purchaseTimeMs > 0 && (earliestPurchaseMs === 0 || e.purchaseTimeMs < earliestPurchaseMs)) {
        earliestPurchaseMs = e.purchaseTimeMs;
      }
      const candSub = String(e.row.rawSubId ?? e.row.userCode ?? e.row.sub1 ?? '').trim();
      if (!bestSub && candSub && !isPlaceholderSub(candSub)) {
        bestSub = candSub;
      }
      const candName = String(e.row.productName || '').trim();
      if (candName && candName !== '-' && !candName.startsWith('Đơn ') && !bestProductName) {
        bestProductName = candName;
      }
    }

    const combinedRow = { ...winner.row };
    if (earliestPurchaseMs > 0 && !parsePurchaseTimeFn(combinedRow.purchaseTime)) {
      combinedRow.purchaseTime = earliestPurchaseMs;
    }
    if (bestSub) {
      const curSub = String(combinedRow.rawSubId ?? combinedRow.userCode ?? combinedRow.sub1 ?? '').trim();
      if (!curSub || isPlaceholderSub(curSub)) {
        if ('rawSubId' in combinedRow) combinedRow.rawSubId = bestSub;
        else combinedRow.userCode = bestSub;
      }
    }
    if (bestProductName) {
      const curName = String(combinedRow.productName || '').trim();
      if (!curName || curName === '-' || curName.startsWith('Đơn ')) {
        combinedRow.productName = bestProductName;
      }
    }

    merged.push({
      ...winner,
      purchaseTimeMs: earliestPurchaseMs || winner.purchaseTimeMs,
      row: combinedRow
    });
  }

  merged.sort((a, b) => {
    const cancelA = a.status === 'cancelled' ? 0 : 1;
    const cancelB = b.status === 'cancelled' ? 0 : 1;
    if (cancelA !== cancelB) return cancelA - cancelB;

    const pA = a.purchaseTimeMs > 0 ? a.purchaseTimeMs : Number.MAX_SAFE_INTEGER;
    const pB = b.purchaseTimeMs > 0 ? b.purchaseTimeMs : Number.MAX_SAFE_INTEGER;
    if (pA !== pB) return pA - pB;

    const eA = a.eventTimeMs > 0 ? a.eventTimeMs : Number.MAX_SAFE_INTEGER;
    const eB = b.eventTimeMs > 0 ? b.eventTimeMs : Number.MAX_SAFE_INTEGER;
    if (eA !== eB) return eA - eB;

    if (a.platform !== b.platform) return a.platform < b.platform ? -1 : 1;
    if (a.orderSn !== b.orderSn) return a.orderSn < b.orderSn ? -1 : 1;
    return a.idx - b.idx;
  });

  return merged.map((m) => m.row);
}

/**
 * In-memory quota invariant guard executed right before saveDb().
 * Only validates (userId, cycleId) pairs that received a NEW boost grant during this operation,
 * so re-opening a previously cancelled order into overflow NEVER fails webhook processing.
 */
function assertPersonalBoostQuotaInvariant(db, newlyGrantedSlotKeys) {
  if (!db || !newlyGrantedSlotKeys) return;
  const keys =
    newlyGrantedSlotKeys instanceof Set
      ? [...newlyGrantedSlotKeys]
      : Array.isArray(newlyGrantedSlotKeys)
        ? newlyGrantedSlotKeys
        : [];
  if (keys.length === 0) return;

  const usageMap = buildPersonalBoostUsageMap(db.orders || []);
  for (const slotKey of keys) {
    const sepIdx = String(slotKey).indexOf(':');
    if (sepIdx <= 0) continue;
    const userId = slotKey.slice(0, sepIdx);
    const cycleId = slotKey.slice(sepIdx + 1);
    const user = (db.users || []).find((u) => u && u.id === userId);
    if (!user) continue;
    const cfg = normalizePersonalBoostConfig(user);
    if (cfg.maxOrders === null) continue;
    const actualUsed = Number(usageMap.get(`${userId}:${cycleId}`) || 0);
    if (actualUsed > cfg.maxOrders) {
      const err = new Error(
        `Vi phạm giới hạn Personal Boost cho ${user.code || userId}: ${actualUsed}/${cfg.maxOrders} đơn.`
      );
      err.status = 409;
      err.code = 'PERSONAL_BOOST_QUOTA_EXCEEDED';
      throw err;
    }
  }
}

function detectPersonalBoostOverflow(db, userId, cycleId) {
  if (!db || !userId || !cycleId) return null;
  const user = (db.users || []).find((u) => u && u.id === userId);
  if (!user) return null;
  const cfg = normalizePersonalBoostConfig(user);
  if (cfg.cycleId !== cycleId || cfg.maxOrders === null) return null;
  const usedOrders = countPersonalBoostUsedOrders(db.orders || [], userId, cycleId);
  if (usedOrders <= cfg.maxOrders) return null;
  return {
    userId: user.id,
    userCode: user.code || user.id,
    cycleId,
    usedOrders,
    maxOrders: cfg.maxOrders,
    overflowCount: usedOrders - cfg.maxOrders
  };
}

module.exports = {
  round2,
  generatePersonalBoostCycleId,
  getCustomOverrideRate,
  normalizePersonalBoostConfig,
  resolveBaseVipCashbackRate,
  isOrderOccupyingBoostSlot,
  getOccupiedBoostSlotKey,
  buildPersonalBoostUsageMap,
  countPersonalBoostUsedOrders,
  getPersonalBoostSummary,
  resolveOrderCashbackPolicy,
  prepareOrderedBatchEvents,
  assertPersonalBoostQuotaInvariant,
  detectPersonalBoostOverflow,
  defaultParseEpochMs
};
