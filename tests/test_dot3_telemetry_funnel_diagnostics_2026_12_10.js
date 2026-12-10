process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.POSTGRES_URL = '';

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const express = require('express');

const logger = require('../src/utils/logger');
for (const k of ['log', 'logEnter', 'logLeave', 'warning', 'error']) logger[k] = () => {};

const {
  ensureDbLoaded,
  saveDb,
  createToken,
  hashPassword,
  appendClickRecords
} = require('../src/services/dbService');
const { computeSystemHealthAlerts } = require('../src/services/adminHealthService');
const { clearMemoryAnalytics } = require('../src/services/analytics/analyticsService');
const { registerCashbackRoutes } = require('../src/services/cashbackController');

async function run() {
  console.log('=== ĐỢT 3 REGRESSION SUITE (P0-5 TELEMETRY, P3-1 FUNNEL, P3-2 INSPECTOR/ALERTS, P3-3 PLATFORM CLICKS) ===');

  // ---------------------------------------------------------------------------
  // 1. P3-2: 4 New Operational Sync-Gap Health Alerts
  // ---------------------------------------------------------------------------
  {
    const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
    const DAY = 24 * 3600 * 1000;
    // Clean DB -> 0 alerts
    const cleanAlerts = computeSystemHealthAlerts({ users: [], orders: [], ledger: [], withdrawals: [], clicks: [], settings: {} }, nowMs);
    assert.equal(cleanAlerts.length, 0, 'Fresh DB must not emit false-positive alerts');

    // Trigger all 4 new alerts
    const clicks = [];
    // 25 baseline Shopee clicks (10-20d ago), 20 opened, 5 orders (20% order rate)
    for (let i = 0; i < 25; i++) {
      clicks.push({
        clickId: `base_sp_${i}`,
        platform: 'shopee',
        createdAt: new Date(nowMs - (12 + (i % 10)) * DAY).toISOString(),
        firstOpenedAt: i < 20 ? new Date(nowMs - (12 + (i % 10)) * DAY + 1000).toISOString() : null,
        openCount: i < 20 ? 1 : 0
      });
    }
    // 15 recent Shopee clicks (1-5d ago), only 2 opened (13.3% vs 80% base), 0 orders (0% vs 20% base)
    for (let i = 0; i < 15; i++) {
      clicks.push({
        clickId: `rec_sp_${i}`,
        platform: 'shopee',
        createdAt: new Date(nowMs - (1 + (i % 5)) * DAY).toISOString(),
        firstOpenedAt: i < 2 ? new Date(nowMs - (1 + (i % 5)) * DAY + 1000).toISOString() : null,
        openCount: i < 2 ? 1 : 0
      });
    }
    const orders = [
      // 5 baseline Shopee orders
      ...Array.from({ length: 5 }, (_, i) => ({
        orderSn: `BASE_ORD_${i}`,
        platform: 'shopee',
        userId: 'u1',
        status: 'approved',
        orderAmount: 200000,
        grossCommission: 10000,
        createdAt: new Date(nowMs - (13 + i) * DAY).toISOString()
      })),
      // Aging pending > 25 days (TikTok)
      {
        orderSn: 'AGING_TT_1',
        platform: 'tiktok',
        userId: 'u1',
        status: 'pending',
        orderAmount: 150000,
        grossCommission: 9000,
        createdAt: new Date(nowMs - 32 * DAY).toISOString()
      },
      // Zero-commission anomaly > 24h
      {
        orderSn: 'ZERO_COMM_1',
        platform: 'tiktok',
        userId: 'u1',
        status: 'pending',
        orderAmount: 243936,
        grossCommission: 0,
        createdAt: new Date(nowMs - 36 * 3600 * 1000).toISOString()
      }
    ];

    const alerts = computeSystemHealthAlerts(
      {
        users: [{ id: 'u1', balanceAvailable: 0 }],
        ledger: [],
        withdrawals: [],
        clicks,
        orders,
        settings: {
          syncFailureCount: 0,
          lastAutoSyncAt: new Date(nowMs - 12 * 3600 * 1000).toISOString()
        }
      },
      nowMs
    );
    const codes = alerts.map((a) => a.code);
    assert.ok(codes.includes('SYNC_STALE'), 'Must detect SYNC_STALE > 8h');
    assert.ok(codes.includes('PENDING_AGING_OUT_OF_WINDOW'), 'Must detect pending orders > 25d');
    assert.ok(codes.includes('ZERO_COMMISSION_ANOMALY'), 'Must detect orderAmount > 0 & gross = 0 > 24h');
    assert.ok(codes.includes('CLICK_TO_ORDER_DROP_ANOMALY'), 'Must detect >50% drop in 7d vs 30d baseline');
    console.log('✓ 1. P3-2 All 4 new Sync-Gap Health Alerts verified (with zero false positives)');
  }

  // ---------------------------------------------------------------------------
  // 2-4. HTTP Server Tests: 4-Stage Telemetry, 5-Stage Funnel, Platform Clicks & Diagnostics
  // ---------------------------------------------------------------------------
  clearMemoryAnalytics();
  const db = ensureDbLoaded();
  db.users = [];
  db.orders = [];
  db.clicks = [];
  db.settings = {
    ...db.settings,
    shopeeMode: 'an_redir',
    shopeeAffiliateId: '17346310715',
    tiktokMode: 'deeplink',
    accesstradeApiKey: 'test_at_dot3',
    shortenerProvider: 'none'
  };

  const member = {
    id: 'usr_dot3_m1',
    code: 'UDOT3',
    name: 'Nguyễn Telemetry',
    phone: '0903334444',
    role: 'user',
    tokenVersion: 1,
    passwordHash: hashPassword('Test@12345'),
    createdAt: new Date().toISOString()
  };
  const admin = {
    id: 'usr_dot3_adm',
    code: 'ADMDOT3',
    name: 'Admin Telemetry',
    phone: '0909334444',
    role: 'admin',
    tokenVersion: 1,
    passwordHash: hashPassword('Admin@12345'),
    createdAt: new Date().toISOString()
  };
  db.users.push(member, admin);
  await saveDb(db);

  const memberToken = createToken(member);
  const adminToken = createToken(admin);

  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const originalFetch = global.fetch;

  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(base)) return originalFetch(url, init);
    throw new Error('Unexpected external fetch: ' + u);
  };

  try {
    // 2. P0-5: Create Shopee link via /api/convert -> verify telemetry stored & link_created != opened
    const convRes = await originalFetch(`${base}/api/convert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${memberToken}`,
        'User-Agent': 'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
        'X-Analytics-Session': 'sess_dot3_1',
        'X-Analytics-Visitor': 'vis_dot3_1',
        'X-Lila-Pwa': '1'
      },
      body: JSON.stringify({ text: 'https://shopee.vn/product/175753395/6065001847' })
    });
    assert.equal(convRes.status, 200);
    const convJson = await convRes.json();
    const clickId1 = convJson.items[0].clickId;
    assert.ok(clickId1);

    const savedClick1 = ensureDbLoaded().clicks.find((c) => c.clickId === clickId1);
    assert.equal(savedClick1.deviceType, 'mobile');
    assert.equal(savedClick1.os, 'Android');
    assert.equal(savedClick1.browser, 'Chrome');
    assert.equal(savedClick1.isWebView, false);
    assert.equal(savedClick1.isPwa, true);
    assert.equal(savedClick1.sessionId, 'sess_dot3_1');
    assert.equal(savedClick1.usedMethod, 'Universal Redirect');

    // Before clicking open: GET /api/user/clicks -> telemetryStage = 'link_created', backward-compat stage = 'clicked'
    let userClicks = await (await originalFetch(`${base}/api/user/clicks?limit=10`, {
      headers: { Authorization: `Bearer ${memberToken}` }
    })).json();
    let item1 = userClicks.items.find((x) => x.clickId === clickId1);
    assert.equal(item1.stage, 'clicked', 'Backward-compatible stage must remain clicked');
    assert.equal(item1.telemetryStage, 'link_created', 'Unopened link must report telemetryStage=link_created');
    assert.equal(item1.opened, false);
    assert.equal(item1.openCount, 0);

    // Fire non-blocking open beacon (handoffMode = 'intent')
    const openRes1 = await originalFetch(`${base}/api/clicks/${encodeURIComponent(clickId1)}/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ handoffMode: 'intent', appSwitchObserved: false, countOpen: true })
    });
    assert.equal(openRes1.status, 200);
    assert.equal((await openRes1.json()).recorded, true);

    // Follow-up visibilitychange beacon (countOpen: false) -> marks appSwitchObserved without incrementing openCount
    const openRes2 = await originalFetch(`${base}/api/clicks/${encodeURIComponent(clickId1)}/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ handoffMode: 'intent', appSwitchObserved: true, countOpen: false })
    });
    assert.equal(openRes2.status, 200);

    // Anti-enumeration check on nonexistent clickId
    const ghostOpen = await originalFetch(`${base}/api/clicks/does_not_exist_999/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handoffMode: 'web' })
    });
    assert.equal(ghostOpen.status, 200);
    assert.equal((await ghostOpen.json()).recorded, false);

    // After open beacon: GET /api/user/clicks -> telemetryStage = 'opened', openCount = 1, appSwitchObserved = true
    userClicks = await (await originalFetch(`${base}/api/user/clicks?limit=10`, {
      headers: { Authorization: `Bearer ${memberToken}` }
    })).json();
    item1 = userClicks.items.find((x) => x.clickId === clickId1);
    assert.equal(item1.telemetryStage, 'opened');
    assert.equal(item1.opened, true);
    assert.equal(item1.openCount, 1);
    assert.equal(item1.handoffMode, 'intent');
    assert.equal(item1.appSwitchObserved, true);

    // Seed additional clicks + orders across Shopee & TikTok + Admin test click (must be excluded)
    const nowIso = new Date().toISOString();
    await appendClickRecords([
      {
        clickId: 'clk_go_redir_sp',
        userId: member.id,
        userCode: member.code,
        platform: 'shopee',
        source: 'home_deal_shelf',
        productId: '999111',
        productName: 'SP Shopee Go Test',
        affiliateUrl: 'https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2&affiliate_id=17346310715&sub_id=clk_go_redir_sp',
        deviceType: 'desktop',
        os: 'Windows',
        browser: 'Chrome',
        isWebView: false,
        createdAt: nowIso
      },
      {
        clickId: 'clk_tt_wv_opened',
        userId: member.id,
        userCode: member.code,
        platform: 'tiktok',
        source: 'direct_convert',
        productId: '1731000000000000001',
        productName: 'SP TikTok Zalo WebView',
        affiliateUrl: 'https://go.isclix.com/deep_link/1/2?sub1=clk_tt_wv_opened',
        deviceType: 'mobile',
        os: 'iOS',
        browser: 'Zalo WebView',
        isWebView: true,
        firstOpenedAt: nowIso,
        openCount: 1,
        handoffMode: 'universal',
        createdAt: nowIso
      },
      {
        clickId: 'clk_tt_zero_comm',
        userId: member.id,
        userCode: member.code,
        platform: 'tiktok',
        source: 'direct_convert',
        productId: '1731000000000000002',
        productName: 'SP TikTok 0đ HH',
        affiliateUrl: 'https://go.isclix.com/deep_link/1/2?sub1=clk_tt_zero_comm',
        deviceType: 'mobile',
        os: 'Android',
        browser: 'Chrome',
        hasZeroCommission: true,
        createdAt: nowIso
      },
      {
        clickId: 'clk_tt_unopened',
        userId: member.id,
        userCode: member.code,
        platform: 'tiktok',
        source: 'compare_sp_to_tt',
        productId: '1731000000000000003',
        productName: 'SP TikTok Chưa Mở',
        affiliateUrl: 'https://go.isclix.com/deep_link/1/2?sub1=clk_tt_unopened',
        deviceType: 'mobile',
        os: 'Android',
        browser: 'Chrome',
        createdAt: nowIso
      },
      {
        clickId: 'clk_admin_ignored',
        userId: admin.id,
        userCode: admin.code,
        platform: 'shopee',
        source: 'direct_convert',
        productId: '888',
        productName: 'Admin test click',
        affiliateUrl: 'https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2&affiliate_id=17346310715&sub_id=clk_admin_ignored',
        createdAt: nowIso
      }
    ]);

    // GET /go/:clickId records open_count=1 & handoffMode='go_redirect' non-blockingly
    const goRes = await originalFetch(`${base}/go/clk_go_redir_sp`, { redirect: 'manual' });
    assert.equal(goRes.status, 302);
    await new Promise((r) => setTimeout(r, 40));
    const goClickObj = ensureDbLoaded().clicks.find((c) => c.clickId === 'clk_go_redir_sp');
    assert.equal(goClickObj.openCount, 1, 'GET /go/:clickId must increment openCount');
    assert.equal(goClickObj.handoffMode, 'go_redirect');

    // Attach 2 orders to clickId1 (multi-order click) + 1 cancelled TikTok order
    const click1Obj = ensureDbLoaded().clicks.find((c) => c.clickId === clickId1);
    const twoHoursAgo = Date.now() - 2 * 3600000;
    if (click1Obj) {
      click1Obj.createdAt = new Date(twoHoursAgo).toISOString();
      click1Obj.firstOpenedAt = new Date(twoHoursAgo + 60000).toISOString();
    }
    ensureDbLoaded().orders.push(
      {
        orderSn: 'SP_DOT3_ORD1',
        platform: 'shopee',
        clickId: clickId1,
        userId: member.id,
        userCode: member.code,
        productName: 'SP Shopee 1',
        orderAmount: 300000,
        grossCommission: 20000,
        netCommission: 18000,
        userCashbackAmount: 12600,
        status: 'approved',
        createdAt: new Date(twoHoursAgo + 3600000).toISOString()
      },
      {
        orderSn: 'SP_DOT3_ORD2',
        platform: 'shopee',
        clickId: clickId1,
        userId: member.id,
        userCode: member.code,
        productName: 'SP Shopee 2',
        orderAmount: 100000,
        grossCommission: 5000,
        netCommission: 4500,
        userCashbackAmount: 3150,
        status: 'pending',
        createdAt: new Date(twoHoursAgo + 5400000).toISOString()
      },
      {
        orderSn: 'TT_DOT3_CANCEL',
        platform: 'tiktok',
        clickId: null,
        userId: null,
        userCode: 'GUEST',
        productName: 'SP TikTok Hủy',
        orderAmount: 90000,
        grossCommission: 0,
        netCommission: 0,
        userCashbackAmount: 0,
        status: 'cancelled',
        rejectReason: 'Khách hủy đơn',
        createdAt: nowIso
      }
    );

    // Multi-order support in GET /api/user/clicks
    userClicks = await (await originalFetch(`${base}/api/user/clicks?limit=10`, {
      headers: { Authorization: `Bearer ${memberToken}` }
    })).json();
    item1 = userClicks.items.find((x) => x.clickId === clickId1);
    assert.equal(item1.ordersCount, 2, 'GET /api/user/clicks must count multiple orders on same clickId');
    assert.equal(item1.telemetryStage, 'order_approved');
    console.log('✓ 2. P0-5 4-stage telemetry, /open beacon, /go redirect tracking & multi-order /user/clicks PASS');

    // 3. P3-1 & P3-3: RBAC + Platform Click Snapshot + Independent 5-Stage Funnel
    const nonAdminAttr = await originalFetch(`${base}/api/admin/analytics/attribution-funnel`, {
      headers: { Authorization: `Bearer ${memberToken}` }
    });
    assert.equal(nonAdminAttr.status, 403, 'Non-admin must be blocked with 403');
    const nonAdminDiag = await originalFetch(`${base}/api/admin/clicks/diagnose?q=${clickId1}`, {
      headers: { Authorization: `Bearer ${memberToken}` }
    });
    assert.equal(nonAdminDiag.status, 403, 'Non-admin must be blocked from click diagnostics');

    const todayVn = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    const snapSave = await originalFetch(`${base}/api/admin/analytics/platform-clicks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        dayVn: todayVn,
        platform: 'tiktok',
        platformClicks: 1,
        sourceNote: 'AccessTrade Click-Traffic'
      })
    });
    assert.equal(snapSave.status, 200);
    assert.equal((await snapSave.json()).item.platformClicks, 1);

    const funnelRes = await originalFetch(`${base}/api/admin/analytics/attribution-funnel?range=30`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(funnelRes.status, 200);
    const funnel = await funnelRes.json();
    assert.equal(funnel.ok, true);

    // Shopee: 2 member clicks (admin click excluded!), 2 opened (100%), NO platform snapshot (honest null), 2 attributed orders
    assert.equal(funnel.shopee.reconciliationMode, 'manual_csv');
    assert.equal(funnel.shopee.stages.linksCreated.total, 2, 'Admin test click must be excluded');
    assert.equal(funnel.shopee.stages.outboundClicks.uniqueClicksOpened, 2);
    assert.equal(funnel.shopee.stages.platformConfirmedClicks.hasData, false);
    assert.equal(funnel.shopee.stages.platformConfirmedClicks.total, null);
    assert.equal(funnel.shopee.stages.syncedOrders.attributedToClicks, 2);
    assert.equal(funnel.shopee.stages.settlement.approvedOrders, 1);
    assert.equal(funnel.shopee.stages.settlement.pendingOrders, 1);

    // TikTok: 3 member clicks (1 WebView opened, 1 zero-comm, 1 unopened), 1 platform snapshot (100% reach), 1 cancelled unassigned
    assert.equal(funnel.tiktok.reconciliationMode, 'accesstrade_api_postback');
    assert.equal(funnel.tiktok.stages.linksCreated.total, 3);
    assert.equal(funnel.tiktok.stages.linksCreated.webViewLinks, 1);
    assert.equal(funnel.tiktok.stages.linksCreated.zeroCommissionLinks, 1);
    assert.equal(funnel.tiktok.stages.outboundClicks.uniqueClicksOpened, 1);
    assert.equal(funnel.tiktok.stages.platformConfirmedClicks.hasData, true);
    assert.equal(funnel.tiktok.stages.platformConfirmedClicks.total, 1);
    assert.equal(funnel.tiktok.stages.platformConfirmedClicks.handoffReachPct, 100);
    assert.equal(funnel.tiktok.stages.syncedOrders.unassignedOrders, 1);
    assert.equal(funnel.tiktok.stages.settlement.cancelledOrders, 1);
    assert.equal(funnel.tiktok.stages.settlement.topRejectReasons[0].reason, 'Khách hủy đơn');
    console.log('✓ 3. P3-1 & P3-3 Independent 5-Stage Shopee/TikTok Funnel & Platform Click Snapshots PASS');

    // 4. P3-2: Click Diagnostics Inspector across all root-cause verdicts
    const diagApproved = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=${encodeURIComponent(clickId1)}`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagApproved.diagnosis.code, 'ORDER_APPROVED');
    assert.equal(diagApproved.orders.length, 2);
    assert.equal(diagApproved.click.appSwitchObserved, true);

    const diagByOrderSn = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=SP_DOT3_ORD1`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagByOrderSn.click.clickId, clickId1);
    assert.equal(diagByOrderSn.diagnosis.code, 'ORDER_APPROVED');

    const diagWebView = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=clk_tt_wv_opened`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagWebView.diagnosis.code, 'OPENED_IN_WEBVIEW_NO_ORDER');

    const diagZeroComm = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=clk_tt_zero_comm`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagZeroComm.diagnosis.code, 'ZERO_COMMISSION_PRODUCT');

    const diagUnopened = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=clk_tt_unopened`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagUnopened.diagnosis.code, 'NEVER_OPENED');

    const diagMember = await (await originalFetch(`${base}/api/admin/clicks/diagnose?q=UDOT3`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })).json();
    assert.equal(diagMember.mode, 'member_clicks');
    assert.equal(diagMember.items.length, 5);
    console.log('✓ 4. P3-2 Click Diagnostics Inspector (clickId, orderSn, userCode & 5 verdicts) PASS');
  } finally {
    global.fetch = originalFetch;
    await new Promise((r) => server.close(r));
  }

  // ---------------------------------------------------------------------------
  // 5. Frontend Telemetry & PWA v94 Cache Sync Contracts
  // ---------------------------------------------------------------------------
  {
    const rootDir = path.join(__dirname, '..');
    const analyticsJs = fs.readFileSync(path.join(rootDir, 'public', 'analytics.js'), 'utf8');
    const appJs = fs.readFileSync(path.join(rootDir, 'public', 'app.js'), 'utf8');
    const adminAnalyticsJs = fs.readFileSync(path.join(rootDir, 'public', 'adminAnalytics.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
    const swJs = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');

    assert.ok(analyticsJs.includes('function trackClickOpen(') && analyticsJs.includes('/open'));
    assert.ok(appJs.includes('data-click-id="${safeClickId}"') && appJs.includes('data-handoff-mode='));
    assert.ok(appJs.includes("loadScript('/adminAnalytics.js?v=3')"));
    assert.ok(indexHtml.includes('data-an-subtab="attribution"') && indexHtml.includes('id="admClickDiagInput"'));
    assert.ok(adminAnalyticsJs.includes('/api/admin/analytics/attribution-funnel') && adminAnalyticsJs.includes('/api/admin/clicks/diagnose'));

    const swVer = swJs.match(/CACHE_NAME\s*=\s*['"]lila-pwa-v(\d+)['"]/);
    assert.ok(swVer && Number(swVer[1]) >= 94, 'sw.js CACHE_NAME must be >= lila-pwa-v94');
    const shellAssets = JSON.parse(swJs.match(/const SHELL_ASSETS = (\[[^\]]+\]);/)[1]);
    for (const asset of shellAssets) {
      if (asset === '/') continue;
      assert.ok(indexHtml.includes(asset), `index.html must reference exact SHELL_ASSET: ${asset}`);
    }
    console.log('✓ 5. Frontend telemetry beacon, Admin Attribution UI & PWA v94 sync PASS');
  }

  console.log('\n🎉 ALL ĐỢT 3 REGRESSION TESTS PASSED (100%)!');
}

run().catch((err) => {
  console.error('ĐỢT 3 REGRESSION TEST FAILED:', err);
  process.exit(1);
});
