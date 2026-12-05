const crypto = require('crypto');
const logger = require('../utils/logger');
const { asyncHandler } = require('../middleware/auth');
const {
  ensureDbLoaded,
  saveDb,
  findClickById,
  recalculateAffectedWallets,
  pruneExpiredAuthRecords
} = require('../services/dbService');
const { sameOrder } = require('../services/orderIdentity');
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

  // Official AccessTrade Real-Time Postback (Supports query macros, body, and header token)
  async function handleAccessTradePostback(req, res) {
    logger.logEnter('AccessTradePostback', { method: req.method });
    const db = ensureDbLoaded();

    const authResult = verifyWebhookRequest(req, db);
    if (!authResult.valid) {
      logger.warning('AccessTradePostback', 'Authentication failed', { error: authResult.error, status: authResult.status });
      return res.status(authResult.status).json({ error: authResult.error });
    }

    // Never merge unsigned query parameters into POST webhook payloads (CRIT-03)
    const src = req.method === 'GET' ? (req.query || {}) : (req.body && typeof req.body === 'object' ? req.body : {});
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
    if (!(await acceptWebhookReceipt(db, 'accesstrade', src, existing, status))) {
      return res.json({ status: 'ok', idempotent: true });
    }
    if (
      existing &&
      existing.status === status &&
      Math.round(Number(existing.grossCommission || 0)) === Math.round(grossCommission) &&
      Math.round(Number(existing.orderAmount || 0)) === Math.round(orderAmount)
    ) {
      try {
        await saveDb(db);
      } catch (saveErr) {
        await releaseWebhookReceipt(db, 'accesstrade', src);
        return respondWebhookFailure(res, saveErr);
      }
      logger.logLeave('AccessTradePostback', { orderSn: cleanSn, idempotent: true });
      return res.json({ status: 'ok', orderSn: cleanSn, idempotent: true });
    }

    try {
      let order;
      const cleanSub = String(rawSubId || '').split('-')[0].trim();
      const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
      const matchedUserId = clickRecord?.userId || db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
      const lockKeys = [existing?.userId, matchedUserId].filter(Boolean);

      await withOrderedUserLocks(lockKeys.length ? lockKeys : ['global'], async () => {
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

        await flushPendingOrderBoosts(db);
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
      await releaseWebhookReceipt(db, 'accesstrade', src);
      if (err?.code === 'WEBHOOK_ALREADY_PROCESSED') {
        logger.logLeave('AccessTradePostback', { orderSn: cleanSn, idempotent: true });
        return res.json({ status: 'ok', orderSn: cleanSn, idempotent: true });
      }
      logger.error('AccessTradePostback', 'Error processing postback', { error: err.message });
      return respondWebhookFailure(res, err);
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
    const existing = db.orders.find((o) => sameOrder(o, orderSn, platform));
    if (!(await acceptWebhookReceipt(db, 'postback', req.body, existing, normalizeNetworkStatus(status)))) {
      return res.json({ status: 'ok', idempotent: true });
    }

    const rawComm = Number(grossCommission ?? pub_commission ?? 0);
    const validComm = Number.isFinite(rawComm) && rawComm >= 0 ? rawComm : 0;
    const rawBilling = Number(orderAmount ?? billing ?? 0);
    const validBilling = Number.isFinite(rawBilling) && rawBilling >= 0 ? rawBilling : 0;

    try {
      const cleanSub = String(clickId || sub1 || sub_id || '').split('-')[0].trim();
      const clickRecord = cleanSub ? await findClickById(cleanSub, { forAttribution: true }) : null;
      const matchedUserId = clickRecord?.userId || db.users.find((u) => (u.code && String(u.code).toUpperCase() === cleanSub.toUpperCase()) || u.phone === cleanSub)?.id;
      const lockKeys = [existing?.userId, matchedUserId].filter(Boolean);

      let order;
      await withOrderedUserLocks(lockKeys.length ? lockKeys : ['global'], async () => {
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

        await flushPendingOrderBoosts(db);
        recalculateAffectedWallets(
          [prevUserId, prevUserCode, order?.userId, order?.userCode],
          { persist: false }
        );
        await saveDb(db);
      });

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
