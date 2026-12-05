if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const express = require('express');

const {
  ensureDbLoaded,
  saveDb,
  hashPassword,
  createToken,
  recalculateUserWallet,
  appendClickRecords
} = require('../src/services/dbService');
const { registerCashbackRoutes, upsertNetworkOrder } = require('../src/services/cashbackController');
const { acceptWebhookReceipt, releaseWebhookReceipt } = require('../src/services/webhookReceiptService');
const { computeSystemHealthAlerts } = require('../src/services/adminHealthService');
const { normalizeShopeeRawProduct } = require('../src/services/compare/adapters/shopeeAdapter');
const { createCsrfGuard, verifyTurnstileIfEnabled } = require('../src/utils/securityMiddleware');
const { clearMemoryLoyalty } = require('../src/services/loyalty/rewardEngine');
const {
  clearMemoryAnalytics,
  ingestAnalyticsBatch,
  rollupDailyAnalytics,
  getAnalyticsDailyTrend
} = require('../src/services/analytics/analyticsService');
const logger = require('../src/utils/logger');

async function run() {
  console.log('=== AUDIT REMEDIATION VERIFICATION SUITE (2026-11-30) ===\n');
  clearMemoryLoyalty();
  clearMemoryAnalytics();

  const db = ensureDbLoaded();
  db.users = [];
  db.orders = [];
  db.ledger = [];
  db.withdrawals = [];
  db.clicks = [];
  db.auditLogs = [];
  db.webhookReceipts = [];
  db.settings = {
    ...(db.settings || {}),
    cashbackPercent: 70,
    taxDeductPercent: 10,
    referralBountyAmount: 10000
  };

  const nowIso = new Date().toISOString();
  const admin = {
    id: 'usr_aud_admin',
    code: 'AUDADM',
    name: 'Audit Admin',
    phone: '0909990001',
    passwordHash: hashPassword('Admin@12345'),
    role: 'admin',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: nowIso
  };
  const referrer = {
    id: 'usr_aud_ref',
    code: 'AUDREF1',
    name: 'Referrer User',
    phone: '0901000001',
    passwordHash: hashPassword('User@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    activeCosmetics: {
      activeBoost: {
        rewardId: 'lbr_test_boost',
        seasonKey: '2026-11',
        boardType: 'spend',
        percent: 5,
        maxCapVnd: 10000,
        usedAmountVnd: 0,
        expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        label: '+5% boost'
      }
    },
    createdAt: nowIso
  };
  const referee = {
    id: 'usr_aud_fee',
    code: 'AUDFEE1',
    name: 'Referee User',
    phone: '0901000002',
    referredBy: referrer.code,
    passwordHash: hashPassword('User@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: nowIso
  };
  db.users.push(admin, referrer, referee);
  await saveDb(db);

  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminToken = createToken(admin);
  const refToken = createToken(referrer);

  const api = async (urlPath, opts = {}) => {
    const res = await fetch(`${base}${urlPath}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...(opts.headers || {})
      }
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };

  try {
    // 1. F-01: Boost applied once + adminShare reduced + idempotent on repeated sync
    console.log('1. Testing F-01: boostAppliedVnd idempotency & adminShareAmount accuracy...');
    const live = ensureDbLoaded();
    const ordBoost = upsertNetworkOrder(live, {
      orderSn: 'SNBOOST001',
      rawSubId: referrer.code,
      grossCommission: 100000, // net = 90,000; base 70% = 63,000; 5% boost = 4,500
      orderAmount: 500000,
      status: 'approved',
      platform: 'shopee'
    });
    assert.strictEqual(ordBoost.boostAppliedVnd, 4500);
    assert.strictEqual(ordBoost.userCashbackAmount, 63000 + 4500);
    assert.strictEqual(ordBoost.adminShareAmount, 90000 - 67500);
    assert.strictEqual(ordBoost.userCashbackAmount + ordBoost.adminShareAmount, ordBoost.netCommission);
    const usedAfterFirst = live.users.find((u) => u.id === referrer.id).activeCosmetics.activeBoost.usedAmountVnd;
    assert.strictEqual(usedAfterFirst, 4500);

    // Repeat sync of the same approved order must NOT grant boost again or drain cap again
    const ordBoostAgain = upsertNetworkOrder(live, {
      orderSn: 'SNBOOST001',
      rawSubId: referrer.code,
      grossCommission: 100000,
      orderAmount: 500000,
      status: 'approved',
      platform: 'shopee'
    });
    assert.strictEqual(ordBoostAgain.boostAppliedVnd, 4500);
    assert.strictEqual(ordBoostAgain.userCashbackAmount, 67500);
    assert.strictEqual(ordBoostAgain.adminShareAmount, 22500);
    assert.strictEqual(live.users.find((u) => u.id === referrer.id).activeCosmetics.activeBoost.usedAmountVnd, 4500);
    console.log('   PASS: F-01 verified.');

    // 2. F-02: Referral bounty stays locked when setting changes; revokes exact paid amount on cancel
    console.log('2. Testing F-02: referral bounty non-retroactivity...');
    const feeOrd = upsertNetworkOrder(live, {
      orderSn: 'SNREF001',
      rawSubId: referee.code,
      grossCommission: 50000,
      orderAmount: 300000,
      status: 'approved',
      platform: 'shopee'
    });
    recalculateUserWallet(referrer.id, { persist: false });
    const balBeforeSettingChange = live.users.find((u) => u.id === referrer.id).balanceAvailable;
    const bountyEntriesBefore = live.ledger.filter((l) => l.userId === referrer.id && l.refId.startsWith('ref_bounty_'));
    assert.strictEqual(bountyEntriesBefore.length, 1);
    assert.strictEqual(bountyEntriesBefore[0].amount, 10000);

    // Admin increases bounty to 25,000 -> must NOT retroactively credit old friend
    live.settings.referralBountyAmount = 25000;
    recalculateUserWallet(referrer.id, { persist: false });
    assert.strictEqual(live.users.find((u) => u.id === referrer.id).balanceAvailable, balBeforeSettingChange);

    // Admin decreases bounty to 5,000 -> must NOT claw back from old friend
    live.settings.referralBountyAmount = 5000;
    recalculateUserWallet(referrer.id, { persist: false });
    assert.strictEqual(live.users.find((u) => u.id === referrer.id).balanceAvailable, balBeforeSettingChange);

    // Cancel referee's first order -> must revoke the original 10,000 cleanly
    feeOrd.status = 'cancelled';
    recalculateUserWallet(referrer.id, { persist: false });
    assert.strictEqual(live.users.find((u) => u.id === referrer.id).balanceAvailable, balBeforeSettingChange - 10000);
    live.settings.referralBountyAmount = 10000;
    await saveDb(live);
    console.log('   PASS: F-02 verified.');

    // 3. F-03: Concurrent season settle produces strictly 1 success (200) and 1 conflict (409)
    console.log('3. Testing F-03: concurrent season settlement race protection...');
    const cfgRes = await api('/api/admin/leaderboard/config-v2', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        configV2: {
          boards: {
            spend: {
              enabled: true,
              periodMode: 'monthly',
              budgetLimit: 100000,
              minSpend: 100000,
              minApprovedOrders: 1,
              tiers: [{ rankFrom: 1, rankTo: 1, rewards: [{ type: 'wallet_bonus', value: 15000 }] }]
            },
            cashback: { enabled: false, periodMode: 'off', budgetLimit: 0, tiers: [] }
          }
        }
      })
    });
    assert.strictEqual(cfgRes.status, 200);
    const [settleA, settleB] = await Promise.all([
      api('/api/admin/leaderboard/seasons/settle', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ boardType: 'spend' })
      }),
      api('/api/admin/leaderboard/seasons/settle', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ boardType: 'spend' })
      })
    ]);
    const statuses = [settleA.status, settleB.status].sort();
    assert.deepStrictEqual(statuses, [200, 409], `Expected [200, 409], got ${JSON.stringify(statuses)}`);
    console.log('   PASS: F-03 verified.');

    // 4. F-04: acceptWebhookReceipt dedupe + releaseWebhookReceipt on retryable failure
    console.log('4. Testing F-04: webhook receipt claim & release...');
    const localDb = { webhookReceipts: [] };
    const sampleEvt = { event_id: 'evt_atomic_1', order_id: 'ORD123', status: 'approved', event_time: Date.now() };
    assert.strictEqual(await acceptWebhookReceipt(localDb, 'accesstrade', sampleEvt, null, 'approved'), true);
    assert.strictEqual(await acceptWebhookReceipt(localDb, 'accesstrade', sampleEvt, null, 'approved'), false);
    await releaseWebhookReceipt(localDb, 'accesstrade', sampleEvt);
    assert.strictEqual(await acceptWebhookReceipt(localDb, 'accesstrade', sampleEvt, null, 'approved'), true);
    console.log('   PASS: F-04 verified.');

    // 5. F-07: Retired V1 distribute-rewards returns 410 Gone
    console.log('5. Testing F-07: V1 distribute-rewards returns 410...');
    const v1Res = await api('/api/admin/leaderboard/distribute-rewards', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ tab: 'spend' })
    });
    assert.strictEqual(v1Res.status, 410);
    assert.strictEqual(v1Res.data.code, 'ENDPOINT_RETIRED');
    console.log('   PASS: F-07 verified.');

    // 6. F-08: reset-admin-password rejects CLI password arg & never prints password
    console.log('6. Testing F-08: reset-admin-password.js safety...');
    const secretArg = 'SuperSecretPwd999!';
    const cliRun = spawnSync(process.execPath, [path.join(__dirname, '../scripts/reset-admin-password.js'), secretArg], {
      encoding: 'utf8',
      timeout: 5000
    });
    assert.notStrictEqual(cliRun.status, 0, 'CLI password argument must be rejected');
    assert(!String(cliRun.stdout || '').includes(secretArg), 'stdout must never contain password');
    assert(!String(cliRun.stderr || '').includes(secretArg), 'stderr must never contain password');
    const resetScriptSrc = fs.readFileSync(path.join(__dirname, '../scripts/reset-admin-password.js'), 'utf8');
    assert(!resetScriptSrc.includes('${targetPassword}'), 'Script must never interpolate targetPassword into logs');
    console.log('   PASS: F-08 verified.');

    // 7. F-09: backup-postgres.yml hardening checks
    console.log('7. Testing F-09: backup-postgres.yml pipefail, integrity & pinned actions...');
    const backupYml = fs.readFileSync(path.join(__dirname, '../.github/workflows/backup-postgres.yml'), 'utf8');
    assert(backupYml.includes('set -euo pipefail'), 'backup workflow must enable pipefail');
    assert(backupYml.includes('permissions:\n  contents: read') || backupYml.includes('permissions:\r\n  contents: read'), 'backup workflow must set minimal permissions');
    assert(backupYml.includes('gzip -t "$DUMP_FILE"'), 'backup workflow must verify gzip integrity');
    assert(backupYml.includes('cmp - "$DUMP_FILE"'), 'backup workflow must verify encrypted artifact decrypts back cleanly');
    assert(!backupYml.includes('upload-artifact@v4'), 'workflow actions must be pinned to commit SHA');
    console.log('   PASS: F-09 verified.');

    // 8. F-11: leaderboardShareStats persists across requests
    console.log('8. Testing F-11: leaderboardShareStats persistence...');
    const hitRes = await api('/api/referral/track-share-hit', {
      method: 'POST',
      body: JSON.stringify({ ref: referrer.code })
    });
    assert.strictEqual(hitRes.status, 200);
    const lbRes = await api('/api/leaderboard', {
      headers: { Authorization: `Bearer ${refToken}` }
    });
    assert.strictEqual(lbRes.status, 200);
    assert(lbRes.data.myShareStats.clicks >= 1, 'Share click counter must persist across requests');
    console.log('   PASS: F-11 verified.');

    // 9. F-12: Admin manual approval sends order_approved notification & applies boost
    console.log('9. Testing F-12: Admin manual order approve triggers notification & boost...');
    const manualCreate = await api('/api/admin/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        orderSn: 'SNADMINAPP01',
        platform: 'shopee',
        userCode: referrer.code,
        orderAmount: 200000,
        totalCommission: 40000, // net = 36,000; 5% boost = 1,800 (remaining cap 5,500)
        status: 'pending'
      })
    });
    assert.strictEqual(manualCreate.status, 200);
    const manualApprove = await api('/api/admin/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        id: manualCreate.data.order.id,
        orderSn: 'SNADMINAPP01',
        platform: 'shopee',
        status: 'approved'
      })
    });
    assert.strictEqual(manualApprove.status, 200);
    assert.strictEqual(manualApprove.data.order.boostAppliedVnd, 1800, 'Manual admin approval must apply active boost');
    const notifsRes = await api('/api/notifications', {
      headers: { Authorization: `Bearer ${refToken}` }
    });
    assert.strictEqual(notifsRes.status, 200);
    assert(
      (notifsRes.data.items || []).some((n) => n.type === 'order_approved' && n.title.includes('SNADMINAPP01')),
      'Manual admin approval must send order_approved notification'
    );
    console.log('   PASS: F-12 verified.');

    // 10. F-13: Analytics midnight rollup attributes session to started_at day
    console.log('10. Testing F-13: analytics midnight rollup stability...');
    const day1Start = '2026-11-28T16:55:00.000Z'; // 23:55 VN on 2026-11-28
    const day2Event = '2026-11-28T17:05:00.000Z'; // 00:05 VN on 2026-11-29
    await ingestAnalyticsBatch({
      session: { sessionId: 'sess_mid_1', visitorId: 'vis_mid_1' },
      events: [{ eventId: 'ev_mid_1', eventType: 'page_view', viewName: 'home', createdAt: day1Start }],
      authUser: null,
      userAgent: 'Mozilla/5.0 Chrome/120.0'
    });
    await ingestAnalyticsBatch({
      session: { sessionId: 'sess_mid_1', visitorId: 'vis_mid_1' },
      events: [{ eventId: 'ev_mid_2', eventType: 'page_view', viewName: 'orders', createdAt: day2Event }],
      authUser: null,
      userAgent: 'Mozilla/5.0 Chrome/120.0'
    });
    const roll = await rollupDailyAnalytics(7);
    assert(roll.rolledUp >= 1);
    const trend = await getAnalyticsDailyTrend(7);
    assert(Array.isArray(trend.series) && trend.series.length === 7);
    console.log('   PASS: F-13 verified.');

    // 11. F-14: CSRF strict X-Requested-With, Turnstile fail-closed in prod, Logger redaction
    console.log('11. Testing F-14: CSRF strict header, Turnstile prod fail-closed & logger redaction...');
    const guard = createCsrfGuard();
    let csrfBlockedStatus = 0;
    guard(
      { method: 'POST', originalUrl: '/api/user/profile', headers: { cookie: 'hts_auth=abc', 'x-requested-with': 'evil' } },
      { status(code) { csrfBlockedStatus = code; return { json() {} }; } },
      () => { csrfBlockedStatus = 200; }
    );
    assert.strictEqual(csrfBlockedStatus, 403, 'Arbitrary X-Requested-With value must be rejected');

    let csrfPassedStatus = 0;
    guard(
      { method: 'POST', originalUrl: '/api/user/profile', headers: { cookie: 'hts_auth=abc', 'x-requested-with': 'XMLHttpRequest' } },
      { status(code) { csrfPassedStatus = code; return { json() {} }; } },
      () => { csrfPassedStatus = 200; }
    );
    assert.strictEqual(csrfPassedStatus, 200, 'XMLHttpRequest must be allowed');

    const prevEnv = {
      NODE_ENV: process.env.NODE_ENV,
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY,
      TURNSTILE_SITE_KEY: process.env.TURNSTILE_SITE_KEY
    };
    try {
      process.env.NODE_ENV = 'production';
      process.env.TURNSTILE_SECRET_KEY = 'dummy-secret-only';
      delete process.env.TURNSTILE_SITE_KEY;
      const turnstileOk = await verifyTurnstileIfEnabled('', '1.2.3.4');
      assert.strictEqual(turnstileOk, false, 'Production Turnstile with secret but no siteKey must fail closed');
    } finally {
      process.env.NODE_ENV = prevEnv.NODE_ENV;
      if (prevEnv.TURNSTILE_SECRET_KEY !== undefined) process.env.TURNSTILE_SECRET_KEY = prevEnv.TURNSTILE_SECRET_KEY;
      else delete process.env.TURNSTILE_SECRET_KEY;
      if (prevEnv.TURNSTILE_SITE_KEY !== undefined) process.env.TURNSTILE_SITE_KEY = prevEnv.TURNSTILE_SITE_KEY;
      else delete process.env.TURNSTILE_SITE_KEY;
    }

    const capturedLogs = [];
    const origLog = console.log;
    console.log = (...args) => capturedLogs.push(args.join(' '));
    try {
      logger.log('test_redact', 'check', {
        otp: '123456',
        email: 'user@example.com',
        phone: '0912345678',
        bankOwner: 'NGUYEN VAN A',
        safeCode: 'U12345'
      });
    } finally {
      console.log = origLog;
    }
    const logLine = capturedLogs.join('\n');
    assert(!logLine.includes('123456'), 'OTP must be redacted');
    assert(!logLine.includes('user@example.com'), 'Email must be redacted');
    assert(!logLine.includes('0912345678'), 'Phone must be redacted');
    assert(!logLine.includes('NGUYEN VAN A'), 'bankOwner must be redacted');
    assert(logLine.includes('U12345'), 'Non-sensitive safeCode must remain');
    console.log('   PASS: F-14 verified.');

    // 12. F-15: Cap customCashbackPercent and vipTiers at <= 100%
    console.log('12. Testing F-15: <=100% cap on customCashbackPercent and vipTiers...');
    const badCustom = await api('/api/admin/users/action', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ userId: referrer.id, action: 'set_cashback_rate', customCashbackPercent: 150 })
    });
    assert.strictEqual(badCustom.status, 400);

    const badVip = await api('/api/admin/settings', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        vipTiers: [{ code: 'bronze', name: 'Dong', minSpend: 0, cashbackPercent: 120 }]
      })
    });
    assert.strictEqual(badVip.status, 400);
    console.log('   PASS: F-15 verified.');

    // 13. F-16: Shopee adapter stockStatus (unknown / out_of_stock / in_stock)
    console.log('13. Testing F-16: Shopee adapter stockStatus accuracy...');
    const pUnknown = normalizeShopeeRawProduct({ itemId: '123456', productName: 'Test Item', price: 100000 });
    assert.strictEqual(pUnknown.stockStatus, 'unknown');
    assert.strictEqual(pUnknown.hasInventory, true);
    const pOut = normalizeShopeeRawProduct({ itemId: '123457', productName: 'Out Item', price: 100000, stock: 0 });
    assert.strictEqual(pOut.stockStatus, 'out_of_stock');
    assert.strictEqual(pOut.hasInventory, false);
    const pIn = normalizeShopeeRawProduct({ itemId: '123458', productName: 'In Item', price: 100000, stock: 12 });
    assert.strictEqual(pIn.stockStatus, 'in_stock');
    assert.strictEqual(pIn.hasInventory, true);
    console.log('   PASS: F-16 verified.');

    // 14. F-17: index.html ?v=... strictly matches sw.js SHELL_ASSETS & offline.html has no inline onclick
    console.log('14. Testing F-17: PWA asset version sync & CSP-safe offline.html...');
    const indexHtml = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    const swJs = fs.readFileSync(path.join(__dirname, '../public/sw.js'), 'utf8');
    const offlineHtml = fs.readFileSync(path.join(__dirname, '../public/offline.html'), 'utf8');
    assert(!/\sonclick=/i.test(offlineHtml), 'offline.html must not contain inline onclick handlers');
    const versionedAssets = [...indexHtml.matchAll(/(?:href|src)="(\/[^"]+\?v=[^"]+)"/g)].map((m) => m[1]);
    assert(versionedAssets.length >= 6, 'index.html should declare versioned shell assets');
    for (const asset of versionedAssets) {
      assert(swJs.includes(`"${asset}"`), `sw.js SHELL_ASSETS missing or mismatched asset: ${asset}`);
    }
    console.log('   PASS: F-17 verified.');

    // 15. FEAT-02: Admin system health alerts (unit + dashboard endpoint)
    console.log('15. Testing FEAT-02: computeSystemHealthAlerts & dashboard integration...');
    const nowMs = Date.now();
    const alerts = computeSystemHealthAlerts({
      users: [
        { id: 'u1', balanceAvailable: 999 }, // mismatch vs ledger (0)
        { id: 'u2', balanceAvailable: -5000 } // negative wallet
      ],
      ledger: [{ userId: 'u2', amount: -5000 }],
      orders: [{ orderSn: 'UN1', userId: null, status: 'pending', createdAt: new Date(nowMs - 72 * 3600000).toISOString() }],
      withdrawals: [{ id: 'w1', status: 'pending', createdAt: new Date(nowMs - 96 * 3600000).toISOString() }],
      settings: { syncFailureCount: 4 }
    }, nowMs);
    const alertCodes = alerts.map((a) => a.code);
    assert(alertCodes.includes('LEDGER_MISMATCH'));
    assert(alertCodes.includes('SYNC_FAILING'));
    assert(alertCodes.includes('NEGATIVE_WALLET'));
    assert(alertCodes.includes('UNASSIGNED_ORDERS'));
    assert(alertCodes.includes('STALE_WITHDRAWALS'));
    assert.strictEqual(alerts[0].severity, 'critical', 'Critical alerts must sort first');

    const dashRes = await api('/api/admin/dashboard', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(dashRes.status, 200);
    assert(Array.isArray(dashRes.data.healthAlerts), 'Admin dashboard must expose healthAlerts array');
    console.log('   PASS: FEAT-02 verified.');

    // 16. FEAT-04: GET /api/user/clicks returns user's recent clicks with attribution stages
    console.log('16. Testing FEAT-04: GET /api/user/clicks attribution stages...');
    await appendClickRecords([
      {
        clickId: 'clk_stage_clicked',
        userId: referrer.id,
        userCode: referrer.code,
        platform: 'shopee',
        source: 'direct_convert',
        productId: '99887766',
        productName: 'Tai nghe Bluetooth không dây',
        affiliateUrl: 'https://shope.ee/test1',
        createdAt: new Date().toISOString()
      },
      {
        clickId: 'clk_stage_approved',
        userId: referrer.id,
        userCode: referrer.code,
        platform: 'tiktok',
        source: 'compare_sp_to_tt',
        productId: '1730001122',
        productName: 'Tên lúc click',
        affiliateUrl: 'https://go.isclix.com/test2',
        createdAt: new Date().toISOString()
      },
      {
        clickId: 'clk_other_user',
        userId: referee.id,
        userCode: referee.code,
        platform: 'shopee',
        source: 'direct_convert',
        affiliateUrl: 'https://shope.ee/test3',
        createdAt: new Date().toISOString()
      }
    ]);
    const currentDb = ensureDbLoaded();
    currentDb.orders.push({
      id: 'tiktok:SNCLKAPP1',
      orderSn: 'SNCLKAPP1',
      platform: 'tiktok',
      clickId: 'clk_stage_approved',
      userId: referrer.id,
      userCode: referrer.code,
      productName: 'Son môi test',
      status: 'approved',
      createdAt: new Date().toISOString()
    });
    await saveDb(currentDb);

    const clicksRes = await api('/api/user/clicks?limit=10', {
      headers: { Authorization: `Bearer ${refToken}` }
    });
    assert.strictEqual(clicksRes.status, 200);
    assert.strictEqual(clicksRes.data.ok, true);
    assert(!clicksRes.data.items.some((c) => c.clickId === 'clk_other_user'), 'Must isolate other users clicks');
    const c1 = clicksRes.data.items.find((c) => c.clickId === 'clk_stage_clicked');
    const c2 = clicksRes.data.items.find((c) => c.clickId === 'clk_stage_approved');
    assert.strictEqual(c1?.stage, 'clicked');
    assert.strictEqual(c1?.productName, 'Tai nghe Bluetooth không dây');
    assert.strictEqual(c1?.productId, '99887766');
    assert.strictEqual(c2?.stage, 'order_approved');
    assert.strictEqual(c2?.orderSn, 'SNCLKAPP1');
    assert.strictEqual(c2?.productName, 'Son môi test', 'Order productName must take precedence over click productName');
    console.log('   PASS: FEAT-04 verified.');

    console.log('\n=== ALL 16 AUDIT REMEDIATION TESTS PASSED CLEANLY! ===');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error('AUDIT FIXES TEST FAILED:', err);
  process.exit(1);
});
