const crypto = require('crypto');
const logger = require('../utils/logger');
const { createRateLimiter } = require('../utils/securityMiddleware');
const { asyncHandler } = require('../middleware/auth');
const {
  ensureDbLoaded,
  saveDb,
  reloadStateFromPostgres,
  findClickById,
  recalculateAffectedWallets,
  pruneExpiredAuthRecords,
  assertPersonalBoostQuotaInvariant
} = require('../services/dbService');

function sleepWithJitter(attempt) {
  const delayMs = 25 * (attempt + 1) + Math.floor(Math.random() * 35);
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}
const { sameOrder } = require('../services/orderIdentity');
const { parseAccessTradeTimestamp } = require('../services/orderReconciliationService');
const { verifyWebhookRequest } = require('../services/webhookSecurityService');
const { rollupDailyAnalytics, pruneOldAnalyticsRecords } = require('../services/analytics/analyticsService');
const { pruneOldNotifications } = require('../services/notificationService');
const { autoSnapshotEndedSeasons } = require('../services/loyalty/rewardEngine');

function registerWebhookCronRoutes(app, deps) {
  const {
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
  } = deps;

  // 9. Vercel Cron & Webhook Postback Endpoints
  app.get('/api/cron/sync-shopee', asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/cron/sync-shopee');
    const cronSecret = String(process.env.CRON_SECRET || '');
    const authHeader = String(req.headers.authorization || '');
    const expectedHeader = `Bearer ${cronSecret}`;
    const isAuthorized = Boolean(
      cronSecret &&
      crypto.timingSafeEqual(
        crypto.createHash('sha256').update(authHeader, 'utf8').digest(),
        crypto.createHash('sha256').update(expectedHeader, 'utf8').digest()
      )
    );
    if (!isAuthorized) {
      return res.status(401).json({ error: 'Unauthorized Cron Request' });
    }
    if (syncState.isAutoSyncInFlight) {
      return res.status(429).json({ error: 'Đồng bộ đang được thực hiện (sync already in progress).' });
    }
    syncState.isAutoSyncInFlight = true;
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
      const prunedNotifications = await pruneOldNotifications(90).catch((ntfErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Notification 90-day prune failed', { error: ntfErr.message });
        return null;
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
      const rankSnapshots = await persistLeaderboardRankSnapshots().catch((sErr) => {
        logger.warning('GET /api/cron/sync-shopee', 'Leaderboard rank snapshot failed', { error: sErr.message });
        return null;
      });
      const healthAlerts = computeSystemHealthAlerts(ensureDbLoaded());
      const criticalAlerts = healthAlerts.filter((a) => a.severity === 'critical');
      if (criticalAlerts.length > 0) {
        logger.error('GET /api/cron/sync-shopee', 'CRITICAL_HEALTH_ALERTS_DETECTED', {
          count: criticalAlerts.length,
          codes: criticalAlerts.map((a) => a.code).join(',')
        });
      }
      return res.json({
        status: 'ok',
        ...out,
        ...(pruned ? { pruned } : {}),
        ...(prunedNotifications ? { prunedNotifications } : {}),
        ...(loyaltyAutoSnap ? { loyaltyAutoSnap } : {}),
        ...(rankSnapshots ? { rankSnapshots } : {}),
        healthAlerts
      });
    } catch (err) {
      logger.error('GET /api/cron/sync-shopee', 'Cron sync error', { error: err.message });
      return res.status(500).json({ error: 'Đã có lỗi xảy ra trên hệ thống.' });
    } finally {
      syncState.isAutoSyncInFlight = false;
    }
  }));

  const DISALLOWED_SUB_LITERALS = new Set([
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
  const DISALLOWED_MERCHANT_LITERALS = new Set([
    'merchant',
    'platform',
    'campaign_id',
    'null',
    'undefined',
    'none',
    'n/a',
    '-'
  ]);
  const DISALLOWED_GENERIC_LITERALS = new Set([
    'transaction_id',
    'conversion_id',
    'product_id',
    'product_name',
    'sales_time',
    'confirmed_date',
    'event_time',
    'update_time',
    'purchase_time',
    'null',
    'undefined',
    'none',
    'n/a',
    '-'
  ]);
  const ACCESSTRADE_CAMPAIGN_MERCHANTS = {
    '6648523843406889655': 'tiktok_cps',
    '3501': 'tiktok_cps'
  };

  function sanitizeWebhookString(raw, disallowedSet = DISALLOWED_GENERIC_LITERALS) {
    if (raw === undefined || raw === null) return '';
    const s = String(raw).trim();
    if (!s || s.includes('{') || s.includes('}')) return '';
    if (disallowedSet.has(s.toLowerCase())) return '';
    return s;
  }

  function parseFirstValidMoney(candidates) {
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null || candidate === '') continue;
      const str = String(candidate).replace(/,/g, '').trim();
      if (!str || str.includes('{') || str.includes('}')) continue;
      const num = Number(str);
      if (Number.isFinite(num) && num >= 0) return num;
    }
    return null;
  }

  function inferAccessTradeMerchant(merchantRaw, txId, campaignId) {
    if (merchantRaw) return merchantRaw;
    if (campaignId && ACCESSTRADE_CAMPAIGN_MERCHANTS[campaignId]) {
      return ACCESSTRADE_CAMPAIGN_MERCHANTS[campaignId];
    }
    if (txId) {
      const lowerTx = txId.toLowerCase();
      if (lowerTx.startsWith('tiktok_cps_')) return 'tiktok_cps';
      const prefixMatch = txId.match(/^([a-z0-9]+_[a-z0-9]+)_\d+_/i);
      if (prefixMatch) return prefixMatch[1].toLowerCase();
    }
    return '';
  }

  function aggregateNetworkItems(itemsMap) {
    const items = Object.values(itemsMap || {}).filter((it) => it && typeof it === 'object');
    if (items.length === 0) {
      return { status: 'pending', orderAmount: 0, grossCommission: 0 };
    }
    const hasPending = items.some((it) => it.status === 'pending');
    const hasApproved = items.some((it) => it.status === 'approved');
    const status = hasPending ? 'pending' : hasApproved ? 'approved' : 'cancelled';

    let orderAmount = 0;
    let grossCommission = 0;
    for (const it of items) {
      const b = Math.max(0, Number(it.billing || 0));
      const r = Math.max(0, Number(it.reward || 0));
      if (status === 'approved') {
        if (it.status === 'approved') {
          orderAmount += b;
          grossCommission += r;
        }
      } else if (status === 'pending') {
        if (it.status !== 'cancelled') {
          orderAmount += b;
          grossCommission += r;
        }
      } else {
        orderAmount += b;
      }
    }
    return {
      status,
      orderAmount: Math.round(orderAmount),
      grossCommission: status === 'cancelled' ? 0 : Math.round(grossCommission)
    };
  }

  // Official AccessTrade Real-Time Postback (Supports query macros, body, and header token)
  async function handleAccessTradePostback(req, res) {
    logger.logEnter('AccessTradePostback', { method: req.method });
    let db = ensureDbLoaded();

    const authResult = verifyWebhookRequest(req, db);
    if (!authResult.valid) {
      logger.warning('AccessTradePostback', 'Authentication failed', { error: authResult.error, status: authResult.status });
      return res.status(authResult.status).json({ error: authResult.error });
    }

    // Never merge unsigned query parameters into POST webhook payloads (CRIT-03)
    const src = req.method === 'GET' ? (req.query || {}) : (req.body && typeof req.body === 'object' ? req.body : {});
    const rawOrderSn =
      src.order_id || src.conversion_id || src.transaction_id || src.orderSn || '';
    if (!rawOrderSn || String(rawOrderSn).includes('{')) {
      // Respond 200 on AccessTrade test ping with literal macro placeholders
      logger.logLeave('AccessTradePostback', { testPing: true });
      return res.json({ status: 'ok', testPing: true });
    }

    const cleanSn = String(rawOrderSn).trim().toUpperCase();
    const rawSubId =
      sanitizeWebhookString(src.utm_source, DISALLOWED_SUB_LITERALS) ||
      sanitizeWebhookString(src.sub1, DISALLOWED_SUB_LITERALS) ||
      sanitizeWebhookString(src.clickId, DISALLOWED_SUB_LITERALS) ||
      sanitizeWebhookString(src.sub_id, DISALLOWED_SUB_LITERALS) ||
      '';

    const parsedComm = parseFirstValidMoney([
      src.pub_commission,
      src.reward,
      src.commission,
      src.grossCommission
    ]);
    const itemCommission = parsedComm !== null ? parsedComm : 0;

    let parsedAmount = parseFirstValidMoney([
      src.billing,
      src.total_amount,
      src.amount,
      src.orderAmount
    ]);
    if (parsedAmount === null) {
      const unitPrice = parseFirstValidMoney([src.product_price, src.price]);
      if (unitPrice !== null) {
        const rawQty = parseFirstValidMoney([src.quantity, src.qty]);
        const qty = rawQty !== null && rawQty > 0 ? rawQty : 1;
        parsedAmount = Math.round(unitPrice * qty);
      }
    }
    const itemOrderAmount = parsedAmount !== null ? parsedAmount : 0;

    const itemStatus = normalizeNetworkStatus(src.status ?? src.approval_status);
    const txIdCandidate = sanitizeWebhookString(
      src.transaction_id || src.conversion_id,
      DISALLOWED_GENERIC_LITERALS
    );
    const txId = txIdCandidate && txIdCandidate.toUpperCase() !== cleanSn ? txIdCandidate : '';
    const productId = sanitizeWebhookString(src.product_id, DISALLOWED_GENERIC_LITERALS);
    const campaignId = sanitizeWebhookString(src.campaign_id, DISALLOWED_MERCHANT_LITERALS);
    const explicitMerchant = sanitizeWebhookString(src.merchant, DISALLOWED_MERCHANT_LITERALS);
    const resolvedMerchant = inferAccessTradeMerchant(explicitMerchant, txId, campaignId);

    const platformHint = String(
      resolvedMerchant ||
      sanitizeWebhookString(src.platform, DISALLOWED_MERCHANT_LITERALS) ||
      'tiktok'
    ).toLowerCase();
    const platform = platformHint.includes('shopee') ? 'shopee' : 'tiktok';
    const productName = sanitizeWebhookString(
      src.product_name || src.productName,
      DISALLOWED_GENERIC_LITERALS
    );

    const rawEventTimeStr =
      sanitizeWebhookString(src.event_time || src.eventTime || src.update_time || src.timestamp || src.confirmed_date, DISALLOWED_GENERIC_LITERALS);
    const rawPurchaseTimeStr =
      sanitizeWebhookString(src.sales_time || src.purchase_time || src.purchaseTime, DISALLOWED_GENERIC_LITERALS);
    const parsedEventTime = parseAccessTradeTimestamp(rawEventTimeStr);
    const parsedPurchaseTime = parseAccessTradeTimestamp(rawPurchaseTimeStr);

    const computePreliminaryStatus = (existingOrder) => {
      if (!txId || !existingOrder?.networkItems || typeof existingOrder.networkItems !== 'object' || Array.isArray(existingOrder.networkItems)) {
        return itemStatus;
      }
      const previewItems = {
        ...existingOrder.networkItems,
        [txId]: {
          billing: Math.round(itemOrderAmount),
          reward: Math.round(itemCommission),
          status: itemStatus
        }
      };
      return aggregateNetworkItems(previewItems).status;
    };

    const existingInitial = db.orders.find((o) => sameOrder(o, cleanSn, platform));
    if (!(await acceptWebhookReceipt(db, 'accesstrade', src, existingInitial, computePreliminaryStatus(existingInitial)))) {
      return res.json({ status: 'ok', idempotent: true });
    }

    const existingTxItem = txId && existingInitial?.networkItems && !Array.isArray(existingInitial.networkItems) ? existingInitial.networkItems[txId] : null;
    const wouldProvideNewAttribution = Boolean(!existingInitial?.userId && rawSubId);
    const isIdempotentSingle =
      !txId &&
      existingInitial &&
      !wouldProvideNewAttribution &&
      existingInitial.status === itemStatus &&
      Math.round(Number(existingInitial.grossCommission || 0)) === Math.round(itemCommission) &&
      Math.round(Number(existingInitial.orderAmount || 0)) === Math.round(itemOrderAmount);
    const isIdempotentMulti =
      Boolean(txId) &&
      Boolean(existingTxItem) &&
      !wouldProvideNewAttribution &&
      existingTxItem.status === itemStatus &&
      Math.round(Number(existingTxItem.reward || 0)) === Math.round(itemCommission) &&
      Math.round(Number(existingTxItem.billing || 0)) === Math.round(itemOrderAmount);

    if (isIdempotentSingle || isIdempotentMulti) {
      try {
        await saveDb(db);
      } catch (saveErr) {
        await releaseWebhookReceipt(db, 'accesstrade', src);
        return respondWebhookFailure(res, saveErr);
      }
      logger.logLeave('AccessTradePostback', { orderSn: cleanSn, idempotent: true });
      return res.json({ status: 'ok', orderSn: cleanSn, idempotent: true });
    }

    const MAX_OCC_RETRIES = 8;
    try {
      let order;
      const cleanSub = String(rawSubId || '').split('-')[0].trim();

      for (let attempt = 0; attempt <= MAX_OCC_RETRIES; attempt++) {
        if (attempt > 0) {
          await reloadStateFromPostgres({ strict: true });
          db = ensureDbLoaded();
          const refreshedExisting = db.orders.find((o) => sameOrder(o, cleanSn, platform));
          if (!(await acceptWebhookReceipt(db, 'accesstrade', src, refreshedExisting, computePreliminaryStatus(refreshedExisting)))) {
            return res.json({ status: 'ok', idempotent: true });
          }
        }

        const existing = db.orders.find((o) => sameOrder(o, cleanSn, platform));
        const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
        const matchedUserId =
          clickRecord?.userId ||
          db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
        const lockKeys = [existing?.userId, matchedUserId].filter(Boolean);

        try {
          await withOrderedUserLocks(lockKeys.length ? lockKeys : ['global'], async () => {
            const latestExisting = db.orders.find((o) => sameOrder(o, cleanSn, platform));
            const prevUserId = latestExisting?.userId || null;
            const prevUserCode = latestExisting?.userCode || null;

            let effectiveStatus = itemStatus;
            let effectiveAmount = itemOrderAmount;
            let effectiveCommission = itemCommission;
            let nextNetworkItems = latestExisting?.networkItems && typeof latestExisting.networkItems === 'object' && !Array.isArray(latestExisting.networkItems)
              ? { ...latestExisting.networkItems }
              : null;

            const existingHadNetworkItems = Boolean(
              latestExisting?.networkItems &&
              typeof latestExisting.networkItems === 'object' &&
              !Array.isArray(latestExisting.networkItems) &&
              Object.keys(latestExisting.networkItems).length > 0
            );
            const existingGrossComm = Math.round(Number(latestExisting?.grossCommission || 0));
            const existingOrderAmt = Math.round(Number(latestExisting?.orderAmount || 0));

            if (txId) {
              nextNetworkItems = nextNetworkItems || {};
              nextNetworkItems[txId] = {
                billing: Math.round(itemOrderAmount),
                reward: Math.round(itemCommission),
                status: itemStatus,
                productId: productId || null,
                updatedAt: new Date().toISOString()
              };
              const agg = aggregateNetworkItems(nextNetworkItems);
              effectiveStatus = agg.status;
              effectiveAmount = agg.orderAmount;
              effectiveCommission = agg.grossCommission;
              const shouldPreserveApiCommission =
                effectiveStatus !== 'cancelled' &&
                effectiveCommission === 0 &&
                existingGrossComm > 0 &&
                (
                  (!existingHadNetworkItems) ||
                  (effectiveStatus === 'pending' && itemStatus === 'pending' && latestExisting?.status === 'pending')
                );
              if (shouldPreserveApiCommission) {
                effectiveCommission = existingGrossComm;
              }
              if (!existingHadNetworkItems && existingOrderAmt > effectiveAmount) {
                effectiveAmount = existingOrderAmt;
              }
            } else if (
              effectiveStatus === 'pending' &&
              effectiveCommission === 0 &&
              latestExisting?.status === 'pending' &&
              existingGrossComm > 0
            ) {
              effectiveCommission = existingGrossComm;
              if (effectiveAmount === 0 && existingOrderAmt > 0) {
                effectiveAmount = existingOrderAmt;
              }
            }

            const newlyGrantedSlots = new Set();
            order = upsertNetworkOrder(db, {
              orderSn: cleanSn,
              rawSubId,
              grossCommission: effectiveCommission,
              orderAmount: effectiveAmount,
              status: effectiveStatus,
              platform,
              productName,
              eventTime: parsedEventTime || null,
              purchaseTime: parsedPurchaseTime || null,
              merchant: resolvedMerchant || null,
              rejectReason: sanitizeWebhookString(src.reason_rejected || src.reason_reject, DISALLOWED_GENERIC_LITERALS) || null,
              networkItems: nextNetworkItems,
              _newlyGrantedSlots: newlyGrantedSlots
            });

            await flushPendingOrderBoosts(db);
            recalculateAffectedWallets(
              [prevUserId, prevUserCode, order?.userId, order?.userCode],
              { persist: false }
            );
            assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
            await saveDb(db);
          });
          break;
        } catch (innerErr) {
          if (innerErr?.code === 'STATE_CONFLICT' && attempt < MAX_OCC_RETRIES) {
            await releaseWebhookReceipt(db, 'accesstrade', src);
            logger.warning('AccessTradePostback', 'Retrying concurrent postback after STATE_CONFLICT', {
              orderSn: cleanSn,
              attempt: attempt + 1
            });
            await sleepWithJitter(attempt);
            continue;
          }
          throw innerErr;
        }
      }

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
      await releaseWebhookReceipt(db, 'accesstrade', src);
      if (err?.code === 'WEBHOOK_ALREADY_PROCESSED') {
        logger.logLeave('AccessTradePostback', { orderSn: cleanSn, idempotent: true });
        return res.json({ status: 'ok', orderSn: cleanSn, idempotent: true });
      }
      logger.error('AccessTradePostback', 'Error processing postback', { error: err.message });
      return respondWebhookFailure(res, err);
    }
  }

  // Generous webhook rate-limiter: allows AccessTrade bursts while bounding flood/replay abuse (ERR-13G)
  const webhookPostbackLimiter = createRateLimiter({
    windowMs: 60000,
    max: 300,
    keyPrefix: 'webhook-postback',
    failClosed: false
  });

  app.get('/api/webhooks/accesstrade', webhookPostbackLimiter, asyncHandler(handleAccessTradePostback));
  app.post('/api/webhooks/accesstrade', webhookPostbackLimiter, asyncHandler(handleAccessTradePostback));

  app.post('/api/webhooks/postback', webhookPostbackLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/webhooks/postback');
    let db = ensureDbLoaded();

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
    const normalizedStatus = normalizeNetworkStatus(status);
    const existingInitial = db.orders.find((o) => sameOrder(o, orderSn, platform));
    if (!(await acceptWebhookReceipt(db, 'postback', req.body, existingInitial, normalizedStatus))) {
      return res.json({ status: 'ok', idempotent: true });
    }

    const rawComm = Number(grossCommission ?? pub_commission ?? 0);
    const validComm = Number.isFinite(rawComm) && rawComm >= 0 ? rawComm : 0;
    const rawBilling = Number(orderAmount ?? billing ?? 0);
    const validBilling = Number.isFinite(rawBilling) && rawBilling >= 0 ? rawBilling : 0;
    const parsedPurchaseTime =
      parseAccessTradeTimestamp(req.body?.purchaseTime || req.body?.purchase_time || req.body?.sales_time) || null;
    const rawEventTime = req.body?.eventTime || req.body?.event_time || req.body?.update_time || req.body?.timestamp;

    const MAX_OCC_RETRIES = 8;
    try {
      const cleanSub = String(clickId || sub1 || sub_id || '').split('-')[0].trim();
      let order;

      for (let attempt = 0; attempt <= MAX_OCC_RETRIES; attempt++) {
        if (attempt > 0) {
          await reloadStateFromPostgres({ strict: true });
          db = ensureDbLoaded();
          const refreshedExisting = db.orders.find((o) => sameOrder(o, orderSn, platform));
          if (!(await acceptWebhookReceipt(db, 'postback', req.body, refreshedExisting, normalizedStatus))) {
            return res.json({ status: 'ok', idempotent: true });
          }
        }

        const existing = db.orders.find((o) => sameOrder(o, orderSn, platform));
        const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
        const matchedUserId =
          clickRecord?.userId ||
          db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
        const lockKeys = [existing?.userId, matchedUserId].filter(Boolean);

        try {
          await withOrderedUserLocks(lockKeys.length ? lockKeys : ['global'], async () => {
            const latestExisting = db.orders.find((o) => sameOrder(o, orderSn, platform));
            const prevUserId = latestExisting?.userId || null;
            const prevUserCode = latestExisting?.userCode || null;
            const newlyGrantedSlots = new Set();
            order = upsertNetworkOrder(db, {
              orderSn,
              rawSubId: clickId || sub1 || sub_id || '',
              grossCommission: validComm,
              orderAmount: validBilling,
              status: normalizedStatus,
              platform,
              productName,
              eventTime: rawEventTime,
              purchaseTime: parsedPurchaseTime,
              _newlyGrantedSlots: newlyGrantedSlots
            });

            await flushPendingOrderBoosts(db);
            recalculateAffectedWallets(
              [prevUserId, prevUserCode, order?.userId, order?.userCode],
              { persist: false }
            );
            assertPersonalBoostQuotaInvariant(db, newlyGrantedSlots);
            await saveDb(db);
          });
          break;
        } catch (innerErr) {
          if (innerErr?.code === 'STATE_CONFLICT' && attempt < MAX_OCC_RETRIES) {
            await releaseWebhookReceipt(db, 'postback', req.body || {});
            logger.warning('POST /api/webhooks/postback', 'Retrying concurrent postback after STATE_CONFLICT', {
              orderSn,
              attempt: attempt + 1
            });
            await sleepWithJitter(attempt);
            continue;
          }
          throw innerErr;
        }
      }

      logger.logLeave('POST /api/webhooks/postback', { orderSn: order?.orderSn, status: order?.status });
      return res.json({ status: 'ok', orderSn: order?.orderSn });
    } catch (err) {
      await releaseWebhookReceipt(db, 'postback', req.body || {});
      if (err?.code === 'WEBHOOK_ALREADY_PROCESSED') {
        logger.logLeave('POST /api/webhooks/postback', { orderSn, idempotent: true });
        return res.json({ status: 'ok', idempotent: true });
      }
      logger.error('POST /api/webhooks/postback', 'Error saving postback', { error: err.message });
      return respondWebhookFailure(res, err);
    }
  }));
}

module.exports = { registerWebhookCronRoutes };
