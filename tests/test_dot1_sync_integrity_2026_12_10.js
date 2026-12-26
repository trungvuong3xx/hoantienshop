const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.POSTBACK_TOKEN = 'test_dot1_sync_integrity_secret_32chars';

const {
  ensureDbLoaded,
  saveDb,
  recalculateUserWallet,
  auditLedgerIntegrity,
  createToken,
  findClicksByIds
} = require('../src/services/dbService');
const {
  registerCashbackRoutes,
  upsertNetworkOrder,
  parseShopeeReportNodes,
  resolveAccessTradeRowStatus,
  resolveAccessTradeRowSubId,
  computeAgingPendingWindows,
  fetchAccessTradeAutoSyncRows,
  applyAccessTradeAutoSyncRows
} = require('../src/services/cashbackController');
const {
  fetchAccessTradeOrders,
  fetchAccessTradeTransactions
} = require('../src/services/tiktokService');
const { fetchShopeeConversionReport } = require('../src/services/shopeeService');

async function startTestServer() {
  const app = express();
  app.use(express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    }
  }));
  registerCashbackRoutes(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

async function run() {
  console.log('=== Regression Suite: Đợt 1 Core Sync & Financial Integrity (2026-12-10) ===');
  const db = ensureDbLoaded();
  db.settings.referralBountyAmount = 0;
  const suffix = Date.now().toString(36);

  const adminUser = {
    id: `adm_d1_${suffix}`,
    code: `ADM_D1_${suffix}`,
    name: 'Admin Dot1',
    phone: `0907${String(Date.now()).slice(-6)}`,
    passwordHash: 'scrypt$dummy',
    role: 'admin',
    tokenVersion: 1
  };
  const memberUser = {
    id: `usr_d1_${suffix}`,
    code: `U_D1_${suffix}`,
    name: 'Member Dot1',
    phone: `0917${String(Date.now()).slice(-6)}`,
    passwordHash: 'scrypt$dummy',
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0
  };
  const clickId = `d1click_${suffix}`;

  db.users.push(adminUser, memberUser);
  db.clicks.unshift({
    clickId,
    userId: memberUser.id,
    userCode: memberUser.code,
    platform: 'tiktok',
    source: 'direct_convert',
    productId: '1736070303334827433',
    productName: 'Mặt Nạ B5 HA Test Dot1',
    affiliateUrl: 'https://go.isclix.com/test_dot1',
    createdAt: new Date().toISOString()
  });
  await saveDb(db);

  const adminToken = createToken(adminUser);
  const { server, base } = await startTestServer();

  try {
    // -------------------------------------------------------------------------
    // 1. ERR-01 & ERR-03: Official 10-macro AccessTrade GET Postback (approve & clawback)
    //    MUST NOT be silently dropped after /v1/order-list sets a newer update_time!
    // -------------------------------------------------------------------------
    const snAt1 = `AT_D1_FLOW_${suffix}`.toUpperCase();
    const affected = new Set();
    await applyAccessTradeAutoSyncRows(ensureDbLoaded(), [
      {
        order_id: snAt1,
        merchant: 'tiktok_cps',
        sub1: 'sub1', // ERR-13C: placeholder sub1 must NOT shadow valid utm_source!
        utm_source: clickId,
        billing: 243936,
        pub_commission: 6708,
        order_pending: 2,
        order_approved: 0,
        order_reject: 0,
        status: [0, 0],
        sales_time: '2026-12-09 08:45:34',
        update_time: '2026-12-09 12:59:28'
      }
    ], affected);
    recalculateUserWallet(memberUser.id, { persist: false });
    await saveDb(ensureDbLoaded());

    const afterApi1 = ensureDbLoaded().orders.find((o) => o.orderSn === snAt1);
    assert.strictEqual(afterApi1.userId, memberUser.id, 'ERR-13C: utm_source must attribute despite sub1="sub1"');
    assert.strictEqual(afterApi1.status, 'pending');
    assert.strictEqual(afterApi1.grossCommission, 6708);
    assert.strictEqual(afterApi1.eventTime, Date.parse('2026-12-09T12:59:28+07:00'));

    // Now official 10-macro GET Postback (NO event_time, only sales_time=08:45:34 < update_time=12:59:28) approves!
    const approvePbRes = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${snAt1}&transaction_id=tx_d1_main&utm_source=${encodeURIComponent(clickId)}` +
      `&reward=0&product_price=232320&quantity=1&status=1&campaign_id=3501&product_id=1736070303334827433` +
      `&sales_time=${encodeURIComponent('2026-12-09 08:45:34')}`
    );
    assert.strictEqual(approvePbRes.status, 200);
    const afterApprovePb = ensureDbLoaded().orders.find((o) => o.orderSn === snAt1);
    assert.strictEqual(afterApprovePb.status, 'approved', 'ERR-01: GET Postback approval must NOT be dropped by update_time > sales_time');
    assert.strictEqual(afterApprovePb.grossCommission, 6708, 'ERR-12: Single main reward=0 approval postback on API-created order must preserve 6,708đ commission');
    assert.strictEqual(afterApprovePb.orderAmount, 243936, 'ERR-12: Single main postback must preserve full 243,936đ orderAmount');
    const expectedCb = afterApprovePb.userCashbackAmount;
    assert.ok(expectedCb > 0, 'Approved order must credit positive cashback');
    assert.strictEqual(
      ensureDbLoaded().users.find((u) => u.id === memberUser.id).balanceAvailable,
      expectedCb,
      'Wallet available balance must reflect approved cashback'
    );

    // Now official 10-macro GET Postback (NO event_time) cancels / claws back the approved order!
    const clawbackPbRes = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${snAt1}&transaction_id=tx_d1_main&utm_source=${encodeURIComponent(clickId)}` +
      `&reward=0&product_price=232320&quantity=1&status=2&campaign_id=3501&product_id=1736070303334827433` +
      `&sales_time=${encodeURIComponent('2026-12-09 08:45:34')}`
    );
    assert.strictEqual(clawbackPbRes.status, 200, 'ERR-03: Authenticated clawback GET Postback without event_time must return 200 (not 409)');
    const afterClawbackPb = ensureDbLoaded().orders.find((o) => o.orderSn === snAt1);
    assert.strictEqual(afterClawbackPb.status, 'cancelled', 'ERR-01/03: Approved order must transition to cancelled on clawback postback');
    assert.ok(afterClawbackPb.clawbackAt, 'clawbackAt must be stamped');
    assert.strictEqual(
      ensureDbLoaded().users.find((u) => u.id === memberUser.id).balanceAvailable,
      0,
      'Clawback must reverse available balance back to 0'
    );

    // Safety invariant: undated GET Postback trying to RESURRECT cancelled -> approved MUST STILL return 409!
    const resurrectUndatedRes = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${snAt1}&transaction_id=tx_d1_main&utm_source=${encodeURIComponent(clickId)}` +
      `&reward=6708&product_price=243936&quantity=1&status=1&campaign_id=3501&product_id=1736070303334827433` +
      `&sales_time=${encodeURIComponent('2026-12-09 08:45:34')}`
    );
    assert.strictEqual(resurrectUndatedRes.status, 409, 'Undated cancelled -> approved resurrection must remain blocked (409)');

    // Valid re-approval WITH newer eventTime MUST succeed AND clear clawbackAt! (ERR-13D)
    const reapproved = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snAt1,
      rawSubId: clickId,
      grossCommission: 6708,
      orderAmount: 243936,
      status: 'approved',
      platform: 'tiktok',
      eventTime: Date.now() + 60000
    });
    assert.strictEqual(reapproved.status, 'approved');
    assert.strictEqual(reapproved.clawbackAt, null, 'ERR-13D: Valid re-approval must clear stale clawbackAt');
    recalculateUserWallet(memberUser.id, { persist: false });
    await saveDb(ensureDbLoaded());
    console.log('✓ 1. ERR-01/03/12/13C/13D: Postback approve, clawback, undated-resurrect block & clawbackAt clear verified');

    // -------------------------------------------------------------------------
    // 2. ERR-01: AccessTrade CSV import after API update_time + truthful blocked error in import-orders
    // -------------------------------------------------------------------------
    const snAtCsv = `AT_D1_CSV_${suffix}`.toUpperCase();
    upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snAtCsv,
      rawSubId: clickId,
      grossCommission: 0,
      orderAmount: 200000,
      status: 'pending',
      platform: 'tiktok',
      eventTime: Date.parse('2026-12-09T12:59:28+07:00'),
      purchaseTime: Date.parse('2026-12-09T08:45:34+07:00'),
      merchant: 'tiktok_cps'
    });
    await saveDb(ensureDbLoaded());

    const importAtRes = await fetch(`${base}/api/admin/import-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        rows: [
          {
            orderSn: snAtCsv,
            platform: 'tiktok',
            status: 'approved',
            userCode: clickId,
            totalCommission: 8000,
            orderAmount: 200000,
            productName: 'SP CSV AT',
            eventTime: null,
            purchaseTime: Date.parse('2026-12-09T08:45:34+07:00'),
            merchant: 'tiktok_cps'
          }
        ]
      })
    });
    assert.strictEqual(importAtRes.status, 200);
    const importAtJson = await importAtRes.json();
    assert.strictEqual(importAtJson.importedCount, 1);
    assert.deepStrictEqual(importAtJson.errors, []);
    const afterAtCsv = ensureDbLoaded().orders.find((o) => o.orderSn === snAtCsv);
    assert.strictEqual(afterAtCsv.status, 'approved', 'ERR-01: AccessTrade CSV must approve order even when purchaseTime < existing update_time');
    assert.strictEqual(afterAtCsv.grossCommission, 8000);

    // Attempting to downgrade approved order to pending via CSV must NOT falsely report importedCount=1
    const downgradeCsvRes = await fetch(`${base}/api/admin/import-orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        rows: [
          {
            orderSn: snAtCsv,
            platform: 'tiktok',
            status: 'pending',
            userCode: clickId,
            totalCommission: 1000,
            orderAmount: 200000,
            productName: 'SP CSV AT',
            eventTime: null
          }
        ]
      })
    });
    assert.strictEqual(downgradeCsvRes.status, 200);
    const downgradeJson = await downgradeCsvRes.json();
    assert.strictEqual(downgradeJson.importedCount, 0, 'Blocked downgrade row must NOT increment importedCount');
    assert.strictEqual(downgradeJson.errors.length, 1, 'Blocked downgrade row must report explicit error');
    console.log('✓ 2. ERR-01: AccessTrade CSV update after API sync & truthful import-orders error reporting verified');

    // -------------------------------------------------------------------------
    // 3. ERR-01: Shopee order clawback when only purchaseTime is present (no eventTime)
    // -------------------------------------------------------------------------
    const snShp = `SHP_D1_CLAW_${suffix}`.toUpperCase();
    const shpPurchase = 1731550000;
    const shpOrd1 = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snShp,
      rawSubId: memberUser.code,
      grossCommission: 50000,
      orderAmount: 500000,
      status: 'approved',
      platform: 'shopee',
      purchaseTime: shpPurchase
    });
    assert.strictEqual(shpOrd1.status, 'approved');
    const shpOrd2 = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snShp,
      rawSubId: memberUser.code,
      grossCommission: 0,
      orderAmount: 500000,
      status: 'cancelled',
      platform: 'shopee',
      purchaseTime: shpPurchase
    });
    assert.strictEqual(shpOrd2.status, 'cancelled', 'ERR-01: Shopee approved -> cancelled with same purchaseTime must clawback cleanly');
    assert.ok(shpOrd2.clawbackAt);
    console.log('✓ 3. ERR-01: Shopee clawback with static purchaseTime verified');

    // -------------------------------------------------------------------------
    // 4. ERR-02: >30-day aging pending TikTok order reconciliation & mid-pagination total shift restart
    // -------------------------------------------------------------------------
    const nowMs = Date.parse('2027-01-12T04:00:00Z');
    const DAY = 24 * 60 * 60 * 1000;
    assert.deepStrictEqual(
      computeAgingPendingWindows([{ platform: 'tiktok', status: 'pending', createdAt: new Date(nowMs - 10 * DAY).toISOString() }], nowMs),
      [],
      'Recent (<25d) pending orders must trigger 0 extra aging windows'
    );
    const windows40 = computeAgingPendingWindows(
      [{ platform: 'tiktok', status: 'pending', createdAt: new Date(nowMs - 40 * DAY).toISOString() }],
      nowMs
    );
    assert.strictEqual(windows40.length, 1, '40-day-old pending TikTok order must produce 1 aging window');
    assert.ok(windows40[0].since <= nowMs - 40 * DAY, 'Aging window must cover the 40-day-old purchase timestamp');
    assert.ok(windows40[0].until - windows40[0].since <= 30 * DAY, 'Each aging window must stay <= 30 days');

    const windows85 = computeAgingPendingWindows(
      [{ platform: 'tiktok', status: 'pending', createdAt: new Date(nowMs - 85 * DAY).toISOString() }],
      nowMs
    );
    assert.strictEqual(windows85.length, 2, '85-day-old pending TikTok order must split into 2 <=30-day windows');

    // Mock Pass 1 (30d) + Pass 2 (aging 35-day-old approved order)
    const fetchedUrls = [];
    const oldOrderSn = `587673430258_OLD_${suffix}`.toUpperCase();
    const mergedRows = await fetchAccessTradeAutoSyncRows(
      { accesstradeApiKey: 'dummy_at_key' },
      {
        deadlineMs: 10000,
        pendingTikTokOrders: [
          {
            orderSn: oldOrderSn,
            platform: 'tiktok',
            status: 'pending',
            createdAt: new Date(Date.now() - 35 * DAY).toISOString()
          }
        ],
        fetchFn: async (urlStr) => {
          fetchedUrls.push(String(urlStr));
          if (fetchedUrls.length === 1) {
            return { ok: true, status: 200, json: async () => ({ total: 1, data: [{ order_id: 'RECENT_1', merchant: 'tiktok_cps', status: 0 }] }) };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              total: 1,
              data: [{ order_id: oldOrderSn, merchant: 'tiktok_cps', status: 1, billing: 243936, pub_commission: 6708 }]
            })
          };
        }
      }
    );
    assert.strictEqual(fetchedUrls.length, 2, 'Must execute Pass 1 (recent 30d) + Pass 2 (aging window)');
    assert.ok(mergedRows.some((r) => r.order_id === 'RECENT_1'), 'Pass 1 order must be preserved');
    assert.ok(mergedRows.some((r) => r.order_id === oldOrderSn && r.status === 1), 'Pass 2 >30d approved order must be recovered');

    // Mid-pagination total shift -> clean restart from page 1
    let shiftCalls = 0;
    const shiftedRows = await fetchAccessTradeOrders('dummy_at_key', 30, {
      deadlineMs: 10000,
      fetchFn: async (urlStr) => {
        shiftCalls++;
        const page = Number(new URL(urlStr).searchParams.get('page'));
        if (shiftCalls === 1) {
          return { ok: true, status: 200, json: async () => ({ total: 2, data: [{ order_id: 'S1', merchant: 'tiktok_cps' }] }) };
        }
        if (shiftCalls === 2) {
          // Live order arrives mid-pagination -> total shifts from 2 to 3!
          return { ok: true, status: 200, json: async () => ({ total: 3, data: [{ order_id: 'S2', merchant: 'tiktok_cps' }] }) };
        }
        // Restart from page 1 with stable total = 3
        if (page === 1) {
          return { ok: true, status: 200, json: async () => ({ total: 3, data: [{ order_id: 'S1', merchant: 'tiktok_cps' }, { order_id: 'S2', merchant: 'tiktok_cps' }] }) };
        }
        return { ok: true, status: 200, json: async () => ({ total: 3, data: [{ order_id: 'S3', merchant: 'tiktok_cps' }] }) };
      }
    });
    assert.strictEqual(shiftedRows.length, 3, 'Mid-pagination total shift must cleanly restart and fetch all 3 rows');
    console.log('✓ 4. ERR-02: >30-day aging pending sync & mid-pagination restart verified');

    // -------------------------------------------------------------------------
    // 5. ERR-08: Array row.status & aggregate counters + placeholder sub1 shadowing
    // -------------------------------------------------------------------------
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [1, 0], order_approved: 1, order_pending: 1, order_reject: 0 }), 'pending');
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [2, 1], order_approved: 1, order_pending: 0, order_reject: 1, pub_commission: 6708 }), 'approved');
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [2, 1], order_approved: 1, order_pending: 0, order_reject: 1, pub_commission: 0 }), 'cancelled');
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [1, 0] }), 'pending');
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [2, 1] }), 'approved');
    assert.strictEqual(resolveAccessTradeRowStatus({ status: [2, 2] }), 'cancelled');
    assert.strictEqual(resolveAccessTradeRowSubId({ sub1: 'sub1', utm_source: clickId }), clickId);
    assert.strictEqual(resolveAccessTradeRowSubId({ sub1: '-', utm_source: clickId }), clickId);

    const txGroupedArr = await fetchAccessTradeTransactions('dummy_key', 7, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          total: 1,
          data: [{ id: 'tx_arr_1', order_id: 'ORD_ARR_1', merchant: 'tiktok_cps', status: [1, 0], billing: 100000, pub_commission: 5000 }]
        })
      })
    });
    assert.strictEqual(txGroupedArr[0].order_pending, 1, 'classifyAccessTradeTxStatus must treat [1, 0] as pending');
    console.log('✓ 5. ERR-08 & ERR-13C: Array row.status aggregation & sub1 placeholder fallback verified');

    // -------------------------------------------------------------------------
    // 6. ERR-04: parseShopeeReportNodes cap handling, duplicate node merge & GraphQL schema fallback
    // -------------------------------------------------------------------------
    const cappedNodes = parseShopeeReportNodes([
      {
        conversionId: 'CAP_1',
        purchaseTime: 1731550000,
        totalCommission: 10000, // Shopee capped at 10,000
        utmContent: memberUser.code,
        orders: [
          {
            orderId: 'SHP_CAP_ORD',
            orderStatus: 'COMPLETED',
            items: [
              { itemName: 'Item 1', itemPrice: 200000, qty: 2, itemCommission: 7000 },
              { itemName: 'Item 2', itemPrice: 100000, qty: 1, itemCommission: 6000 }
            ]
          }
        ]
      }
    ]);
    assert.strictEqual(cappedNodes.length, 1);
    assert.strictEqual(cappedNodes[0].grossCommission, 10000, 'Must honor capped node.totalCommission (10,000) instead of uncapped sumItemComm (13,000)');
    assert.strictEqual(cappedNodes[0].orderAmount, 500000, 'Must multiply itemPrice * qty (200k*2 + 100k*1 = 500k)');

    const dupNodes = parseShopeeReportNodes([
      { conversionId: 'D1', totalCommission: 4000, orders: [{ orderId: 'SHP_DUP_1', orderStatus: 'COMPLETED', totalCommission: 4000, orderAmount: 100000 }] },
      { conversionId: 'D2', totalCommission: 6000, orders: [{ orderId: 'SHP_DUP_1', orderStatus: 'COMPLETED', totalCommission: 6000, orderAmount: 150000 }] }
    ]);
    assert.strictEqual(dupNodes.length, 1, 'Duplicate orderSn across nodes must merge into 1 order');
    assert.strictEqual(dupNodes[0].grossCommission, 10000);
    assert.strictEqual(dupNodes[0].orderAmount, 250000);

    const origFetch = global.fetch;
    try {
      let callNum = 0;
      global.fetch = async (_u, init) => {
        callNum++;
        const q = JSON.parse(init.body).query;
        if (callNum === 1) {
          assert.ok(q.includes('qty') && q.includes('completeTime'), 'Extended query must include qty and completeTime');
          return { ok: true, json: async () => ({ errors: [{ message: 'Cannot query field "completeTime" on type "ConversionReportNode"' }] }) };
        }
        assert.ok(!q.includes('completeTime'), 'Fallback query must drop unsupported extended fields');
        return { ok: true, json: async () => ({ data: { conversionReport: { nodes: [{ conversionId: 'OK_FB' }], pageInfo: { hasNextPage: false, scrollId: '' } } } }) };
      };
      const fbNodes = await fetchShopeeConversionReport('app1', 'sec1', 50, { purchaseTimeStart: 1731500000, purchaseTimeEnd: 1731600000 });
      assert.strictEqual(fbNodes.length, 1);
      assert.strictEqual(callNum, 2);
    } finally {
      global.fetch = origFetch;
    }
    console.log('✓ 6. ERR-04: Shopee node cap/merge & GraphQL extended-field fallback verified');

    // -------------------------------------------------------------------------
    // 7. ERR-09: PostgreSQL SQL IS DISTINCT FROM 'admin' & clawback_at clear contract
    // -------------------------------------------------------------------------
    const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'dbService.js'), 'utf8');
    assert.ok(!dbSrc.includes("EXCLUDED.status_source <> 'admin'"), 'ERR-09: Must have ZERO remaining NULL-unsafe `EXCLUDED.status_source <> \'admin\'` clauses');
    const distinctMatches = dbSrc.match(/EXCLUDED\.status_source IS DISTINCT FROM 'admin'/g) || [];
    assert.strictEqual(distinctMatches.length, 12, 'ERR-09: All 12 financial & network_items guards across batchSyncOrders & persistOrderToPostgres must use IS DISTINCT FROM');
    const clearClawbackMatches = dbSrc.match(/WHEN EXCLUDED\.status = 'approved' AND EXCLUDED\.clawback_at IS NULL THEN NULL/g) || [];
    assert.strictEqual(clearClawbackMatches.length, 2, 'ERR-13D: Both batchSyncOrders & persistOrderToPostgres must clear clawback_at on re-approval');
    console.log('✓ 7. ERR-09: PostgreSQL IS DISTINCT FROM & clawback_at clear contracts verified');

    // -------------------------------------------------------------------------
    // 8. ERR-13B: POST /api/webhooks/postback with Bearer & x-postback-signature
    // -------------------------------------------------------------------------
    const bearerSn = `PB_BEARER_${suffix}`.toUpperCase();
    const bearerRes = await fetch(`${base}/api/webhooks/postback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.POSTBACK_TOKEN}`
      },
      body: JSON.stringify({ orderSn: bearerSn, clickId, grossCommission: 5000, orderAmount: 50000, status: 'pending', platform: 'tiktok' })
    });
    assert.strictEqual(bearerRes.status, 200, 'ERR-13B: POST webhook with Authorization Bearer must succeed (not 500 incrementalOnly)');

    const sigSn = `PB_SIG_${suffix}`.toUpperCase();
    const sigPayload = JSON.stringify({ orderSn: sigSn, clickId, grossCommission: 4000, orderAmount: 40000, status: 'pending', platform: 'tiktok' });
    const sigHex = crypto.createHmac('sha256', process.env.POSTBACK_TOKEN).update(sigPayload, 'utf8').digest('hex');
    const sigRes = await fetch(`${base}/api/webhooks/postback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-postback-signature': `sha256=${sigHex}`
      },
      body: sigPayload
    });
    assert.strictEqual(sigRes.status, 200, 'ERR-13B: POST webhook with x-postback-signature must succeed');

    const ctrlSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'cashbackController.js'), 'utf8');
    assert.ok(ctrlSrc.includes("req.headers['x-postback-signature']"), 'needsFullStateSnapshot must recognize x-postback-signature');
    console.log('✓ 8. ERR-13B: Webhook Bearer & x-postback-signature snapshot auth verified');

    // -------------------------------------------------------------------------
    // 9. ERR-13D: Admin assign-user on pending order still accepts pending commission updates + boost clamp
    // -------------------------------------------------------------------------
    const snAssign = `SHP_ASSIGN_PEND_${suffix}`.toUpperCase();
    const liveDb = ensureDbLoaded();
    const unassignedOrd = upsertNetworkOrder(liveDb, {
      orderSn: snAssign,
      rawSubId: '',
      grossCommission: 0,
      orderAmount: 100000,
      status: 'pending',
      platform: 'shopee'
    });
    assert.strictEqual(unassignedOrd.userId, null);
    await saveDb(liveDb);

    const assignRes = await fetch(`${base}/api/admin/orders/${encodeURIComponent(unassignedOrd.id)}/assign-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ userQuery: memberUser.code, expectedCurrentStatus: 'pending', expectedUserId: null })
    });
    assert.strictEqual(assignRes.status, 200);

    // Subsequent pending commission sync MUST still update grossCommission from 0 to 10,000 while keeping assigned userId!
    const updatedAfterAssign = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snAssign,
      rawSubId: '',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      platform: 'shopee'
    });
    assert.strictEqual(updatedAfterAssign.userId, memberUser.id, 'Must retain Admin-assigned userId');
    assert.strictEqual(updatedAfterAssign.grossCommission, 10000, 'ERR-13D: Admin-assigned pending order must still accept pending commission updates');
    assert.strictEqual(updatedAfterAssign.userCashbackAmount, 6300);

    // Boost clamp: boostAppliedVnd=5000 on approved order whose netCommission drops to 1800 must clamp userCashbackAmount <= 1800
    const snBoost = `SHP_BOOST_CLAMP_${suffix}`.toUpperCase();
    const boostOrd = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snBoost,
      rawSubId: memberUser.code,
      grossCommission: 100000,
      orderAmount: 500000,
      status: 'approved',
      platform: 'shopee',
      eventTime: Date.now() + 1000
    });
    boostOrd.boostAppliedVnd = 5000;
    const loweredBoost = upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: snBoost,
      rawSubId: memberUser.code,
      grossCommission: 2000, // netCommission = 1800
      orderAmount: 500000,
      status: 'approved',
      platform: 'shopee',
      eventTime: Date.now() + 2000
    });
    assert.strictEqual(loweredBoost.netCommission, 1800);
    assert.strictEqual(loweredBoost.userCashbackAmount, 1800, 'userCashbackAmount + grantedBoost must be clamped <= netCommission');
    assert.strictEqual(loweredBoost.adminShareAmount, 0);

    // 10. findClicksByIds batch lookup skips GUEST/placeholders cleanly
    const batchMap = await findClicksByIds(['GUEST', 'sub1', '-', clickId, 'nonexistent_id'], { forAttribution: true });
    assert.strictEqual(batchMap.size, 1);
    assert.strictEqual(batchMap.get(clickId)?.userId, memberUser.id);

    // Final wallet/ledger consistency check
    recalculateUserWallet(memberUser.id, { persist: false });
    const audit = auditLedgerIntegrity({ autoRepair: false });
    assert.strictEqual(audit.ok, true, 'Ledger audit must stay 100% clean');
    console.log('✓ 9. ERR-13D & Batch Clicks: Pending assign-user sync, boost clamp, findClicksByIds & ledger audit verified');

    console.log('\n=== ALL ĐỢT 1 CORE SYNC & FINANCIAL INTEGRITY TESTS PASSED (100%)! ===');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('ĐỢT 1 TEST FAILED:', err);
  process.exit(1);
});
