const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.POSTBACK_TOKEN = 'test_accesstrade_postback_secret_token_32chars';

const {
  ensureDbLoaded,
  saveDb,
  recalculateUserWallet,
  createToken
} = require('../src/services/dbService');
const {
  registerCashbackRoutes,
  upsertNetworkOrder,
  canTransitionOrderStatus
} = require('../src/services/cashbackController');
const { parseAccessTradeTimestamp } = require('../src/services/orderReconciliationService');
const {
  fetchAccessTradeOrders,
  fetchAccessTradeTransactions
} = require('../src/services/tiktokService');
const { mapOrderRow } = require('../src/services/orderMapper');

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
  console.log('=== Regression Suite: AccessTrade Postback Macros, Multi-Tx & API Sync (2026-12-09) ===');
  const db = ensureDbLoaded();
  const suffix = Date.now().toString(36);

  const adminUser = {
    id: `adm_at_${suffix}`,
    code: `ADM_AT_${suffix}`,
    name: 'Admin AT Test',
    phone: `0901${String(Date.now()).slice(-6)}`,
    passwordHash: 'scrypt$dummy',
    role: 'admin',
    tokenVersion: 1
  };
  const vipUser = {
    id: `usr_at_thu_${suffix}`,
    code: `U377671_${suffix}`,
    name: 'Thu Thương',
    phone: `0912${String(Date.now()).slice(-6)}`,
    passwordHash: 'scrypt$dummy',
    role: 'user',
    tokenVersion: 1,
    totalApprovedSpend: 2500000, // VIP Silver => 73%
    vipTier: 'silver',
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0
  };
  const clickId = `2ae09f9ec06805c0_${suffix}`;
  const productNameReal = 'Serum mắt JIAYIN chống nhăn từ tế bào thực vật 20 ml';

  db.users.push(adminUser, vipUser);
  db.orders.unshift({
    id: `ord_prior_vip_${suffix}`,
    orderSn: `PRIOR_VIP_${suffix}`.toUpperCase(),
    platform: 'shopee',
    userId: vipUser.id,
    userCode: vipUser.code,
    productName: 'Đơn cũ tích hạng VIP Bạc',
    orderAmount: 2500000,
    grossCommission: 0,
    taxAmount: 0,
    netCommission: 0,
    totalCommission: 0,
    cashbackRate: 70,
    lockedCashbackRate: 70,
    lockedTaxRate: 10,
    userCashbackAmount: 0,
    adminShareAmount: 0,
    status: 'approved',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z'
  });
  db.clicks.unshift({
    clickId,
    userId: vipUser.id,
    userCode: vipUser.code,
    platform: 'tiktok',
    source: 'direct_convert',
    productId: '1735575350587000417',
    productName: productNameReal,
    affiliateUrl: 'https://shorten.asia/testAtClick',
    createdAt: '2026-12-05T03:28:54.413Z'
  });
  await saveDb(db);

  const adminToken = createToken(adminUser);
  const { server, base } = await startTestServer();

  try {
    // ------------------------------------------------------------
    // 1. Official AccessTrade Postback URL Template (22 supported macros)
    // ------------------------------------------------------------
    const dashRes = await fetch(`${base}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(dashRes.status, 200);
    const dashData = await dashRes.json();
    const tpl = dashData.settings?.postbackUrlTemplate || '';

    const revealRes = await fetch(`${base}/api/admin/reveal-postback-url`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(revealRes.status, 200);
    const revealData = await revealRes.json();
    const revealedUrl = revealData.postbackUrl || '';

    for (const [label, urlStr] of [['dashboard template', tpl], ['revealed URL', revealedUrl]]) {
      assert.ok(urlStr.includes('order_id={order_id}'), `${label} must include {order_id}`);
      assert.ok(urlStr.includes('transaction_id={transaction_id}'), `${label} must include {transaction_id}`);
      assert.ok(urlStr.includes('utm_source={utm_source}'), `${label} must include {utm_source}`);
      assert.ok(urlStr.includes('reward={reward}'), `${label} must include {reward}`);
      assert.ok(urlStr.includes('product_price={product_price}'), `${label} must include {product_price}`);
      assert.ok(urlStr.includes('quantity={quantity}'), `${label} must include {quantity}`);
      assert.ok(urlStr.includes('status={status}'), `${label} must include {status}`);
      assert.ok(urlStr.includes('campaign_id={campaign_id}'), `${label} must include {campaign_id}`);
      assert.ok(urlStr.includes('sales_time={sales_time}'), `${label} must include {sales_time}`);
      for (const bad of ['{sub1}', '{pub_commission}', '{billing}', '{merchant}']) {
        assert.ok(!urlStr.includes(bad), `${label} must NOT include unsupported AccessTrade macro ${bad}`);
      }
    }
    console.log('✓ 1. Official AccessTrade Postback URL macros verified');

    // ------------------------------------------------------------
    // 2. Unexpanded literal macros ("sub1", "merchant", "pub_commission", "billing") are sanitized
    // ------------------------------------------------------------
    const badSn = `AT_BAD_LIT_${suffix}`;
    const badRes = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${badSn}&sub1=sub1&pub_commission=pub_commission&billing=billing&status=0&merchant=merchant`
    );
    assert.strictEqual(badRes.status, 200);
    const badOrd = ensureDbLoaded().orders.find((o) => o.orderSn === badSn.toUpperCase());
    assert.ok(badOrd, 'Order from legacy postback should still be recorded');
    assert.strictEqual(badOrd.clickId, null, 'Literal "sub1" must NOT be stored as clickId');
    assert.strictEqual(badOrd.userCode, 'GUEST', 'Literal "sub1" must NOT be stored as userCode');
    assert.strictEqual(badOrd.merchant, null, 'Literal "merchant" must NOT be stored as merchant');
    console.log('✓ 2. Literal unexpanded macro strings are cleanly sanitized');

    // ------------------------------------------------------------
    // 3. Multi-transaction AccessTrade GET Postbacks (72,000/0đ + 7,200/4,620đ)
    //    Tested in BOTH orders (main->bonus AND bonus->main)
    // ------------------------------------------------------------
    const multiSn1 = `587583980784_${suffix}_A`.toUpperCase();
    const tx1Main = `tiktok_cps_498993274_${multiSn1}_1735576100468131425`;
    const tx1Bonus = `tiktok_cps_498993273_${multiSn1}_1735576100468131425_bonus`;
    const baseAtQuery =
      `token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${multiSn1}&utm_source=${encodeURIComponent(clickId)}` +
      `&campaign_id=6648523843406889655&sales_time=${encodeURIComponent('2026-12-05 10:29:16')}`;

    // Arrival order A: main product (72,000 / 0) then bonus (7,200 / 4,620)
    const r1a = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery}&transaction_id=${tx1Main}&product_id=1735576100468131425&product_price=72000&quantity=1&reward=0&status=0`);
    assert.strictEqual(r1a.status, 200);
    const r1b = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery}&transaction_id=${tx1Bonus}&product_id=1735576100468131425_bonus&product_price=7200&quantity=1&reward=4620&status=0`);
    assert.strictEqual(r1b.status, 200);

    const ordA = ensureDbLoaded().orders.find((o) => o.orderSn === multiSn1);
    assert.ok(ordA, 'Multi-tx order A must exist');
    assert.strictEqual(ordA.userId, vipUser.id, 'Order A must attribute to Thu Thương via utm_source');
    assert.strictEqual(ordA.userCode, vipUser.code);
    assert.strictEqual(ordA.clickId, clickId);
    assert.strictEqual(ordA.merchant, 'tiktok_cps');
    assert.strictEqual(ordA.productName, productNameReal, 'Product name must enrich from clickRecord');
    assert.strictEqual(ordA.orderAmount, 79200, 'Order A billing must sum 72,000 + 7,200 = 79,200');
    assert.strictEqual(ordA.grossCommission, 4620, 'Order A commission must sum 0 + 4,620 = 4,620');
    assert.strictEqual(ordA.cashbackRate, 73, 'VIP Silver rate (73%) must apply');
    assert.strictEqual(ordA.userCashbackAmount, 3035, '4620 - 10% tax = 4158; 73% = 3035');
    assert.strictEqual(ordA.status, 'pending');

    // Arrival order B (REVERSE!): bonus (7,200 / 4,620) arrives FIRST, then main (72,000 / 0) arrives SECOND!
    const multiSn2 = `587583980784_${suffix}_B`.toUpperCase();
    const tx2Main = `tiktok_cps_498993274_${multiSn2}_1735576100468131425`;
    const tx2Bonus = `tiktok_cps_498993273_${multiSn2}_1735576100468131425_bonus`;
    const baseAtQuery2 =
      `token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${multiSn2}&utm_source=${encodeURIComponent(clickId)}` +
      `&campaign_id=6648523843406889655&sales_time=${encodeURIComponent('2026-12-05 10:29:16')}`;

    const r2a = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery2}&transaction_id=${tx2Bonus}&product_id=1735576100468131425_bonus&product_price=7200&quantity=1&reward=4620&status=0`);
    assert.strictEqual(r2a.status, 200);
    const r2b = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery2}&transaction_id=${tx2Main}&product_id=1735576100468131425&product_price=72000&quantity=1&reward=0&status=0`);
    assert.strictEqual(r2b.status, 200);

    const ordB = ensureDbLoaded().orders.find((o) => o.orderSn === multiSn2);
    assert.strictEqual(ordB.orderAmount, 79200, 'Reverse order B billing must still sum to 79,200');
    assert.strictEqual(ordB.grossCommission, 4620, 'Reverse order B commission must NOT be overwritten to 0');

    // Partial approval -> stays pending until both resolve; then approved credits wallet
    const r2c = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery2}&transaction_id=${tx2Main}&product_id=1735576100468131425&product_price=72000&quantity=1&reward=0&status=1&event_time=2026-12-10T10:00:00Z`);
    assert.strictEqual(r2c.status, 200);
    assert.strictEqual(ensureDbLoaded().orders.find((o) => o.orderSn === multiSn2).status, 'pending', 'Must stay pending while bonus tx is still pending');

    const r2d = await fetch(`${base}/api/webhooks/accesstrade?${baseAtQuery2}&transaction_id=${tx2Bonus}&product_id=1735576100468131425_bonus&product_price=7200&quantity=1&reward=4620&status=1&event_time=2026-12-10T11:00:00Z`);
    assert.strictEqual(r2d.status, 200);
    const ordBApproved = ensureDbLoaded().orders.find((o) => o.orderSn === multiSn2);
    assert.strictEqual(ordBApproved.status, 'approved');
    assert.strictEqual(ordBApproved.grossCommission, 4620);
    assert.strictEqual(ordBApproved.userCashbackAmount, 3035);
    console.log('✓ 3. Multi-transaction AccessTrade GET postbacks aggregate cleanly in any order');

    // ------------------------------------------------------------
    // 4. Exact Production Recovery of Corrupted Dec 5 Order 587583980784813132
    //    (eventTime=0, updatedAt=04:34:32Z > sales_time=03:29:16Z, clickId="sub1", merchant="merchant")
    // ------------------------------------------------------------
    const liveDb = ensureDbLoaded();
    const prodSn = `587583980784813132_${suffix}`.toUpperCase();
    liveDb.orders.unshift({
      id: `ord2:test_${prodSn}`,
      orderSn: prodSn,
      platform: 'tiktok',
      merchant: 'merchant',
      clickId: 'sub1',
      userId: null,
      userCode: 'sub1',
      productName: `Đơn TikTok #${prodSn}`,
      orderAmount: 0,
      grossCommission: 0,
      taxAmount: 0,
      netCommission: 0,
      totalCommission: 0,
      cashbackRate: 70,
      lockedCashbackRate: 70,
      lockedTaxRate: 10,
      hasCustomCashback: false,
      userCashbackAmount: 0,
      adminShareAmount: 0,
      status: 'pending',
      statusSource: null,
      eventTime: 0,
      createdAt: '2026-12-05T04:34:32.960Z',
      updatedAt: '2026-12-05T04:34:32.960Z'
    });

    const repaired = upsertNetworkOrder(liveDb, {
      orderSn: prodSn,
      rawSubId: clickId,
      grossCommission: 4620,
      orderAmount: 79200,
      status: 'pending',
      platform: 'tiktok',
      productName: productNameReal,
      eventTime: '2026-12-05T04:12:22Z', // OLDER than server receipt updatedAt (04:34:32Z)!
      purchaseTime: '2026-12-05T10:29:16', // UTC+7 => 03:29:16Z, ALSO older than updatedAt!
      merchant: 'tiktok_cps'
    });

    assert.strictEqual(repaired.userId, vipUser.id, 'Corrupted order must be repaired & attributed to Thu Thương');
    assert.strictEqual(repaired.userCode, vipUser.code, 'userCode "sub1" must be replaced with real userCode');
    assert.strictEqual(repaired.clickId, clickId, 'clickId "sub1" must be replaced with real clickId');
    assert.strictEqual(repaired.merchant, 'tiktok_cps', 'merchant "merchant" must be replaced with tiktok_cps');
    assert.strictEqual(repaired.productName, productNameReal, 'Fallback productName must be replaced');
    assert.strictEqual(repaired.orderAmount, 79200, 'orderAmount 0 must update to 79,200');
    assert.strictEqual(repaired.grossCommission, 4620, 'grossCommission 0 must update to 4,620');
    assert.strictEqual(repaired.lockedCashbackRate, 73, 'Unassigned default 70% must recalculate to VIP Silver 73%');
    assert.strictEqual(repaired.userCashbackAmount, 3035, 'User cashback must recalculate to 3,035đ');
    recalculateUserWallet(vipUser.id, { persist: false });
    console.log('✓ 4. Corrupted Dec 5 order recovers cleanly despite older provider sales_time/update_time');

    // ------------------------------------------------------------
    // 5. parseAccessTradeTimestamp (UTC+7 naive strings vs explicit Z)
    // ------------------------------------------------------------
    assert.strictEqual(typeof parseAccessTradeTimestamp, 'function', 'parseAccessTradeTimestamp must be exported');
    assert.strictEqual(
      parseAccessTradeTimestamp('2026-12-05 10:29:16'),
      Date.parse('2026-12-05T03:29:16Z'),
      'Naive AccessTrade sales_time must parse as UTC+7'
    );
    assert.strictEqual(
      parseAccessTradeTimestamp('2026-12-05T10:29:16'),
      Date.parse('2026-12-05T03:29:16Z'),
      'Naive AccessTrade ISO time must parse as UTC+7'
    );
    assert.strictEqual(
      parseAccessTradeTimestamp('2026/12/09 08:45:34'),
      Date.parse('2026-12-09T01:45:34Z'),
      'Slash-delimited AccessTrade sales_time must parse as UTC+7'
    );
    assert.strictEqual(
      parseAccessTradeTimestamp('2026-12-05T04:12:22Z'),
      Date.parse('2026-12-05T04:12:22Z'),
      'Explicit Z timestamp must stay UTC'
    );
    // Finalized orders STILL enforce strict timestamp guard
    assert.strictEqual(
      canTransitionOrderStatus('approved', 'approved', { fromEventTime: 1000, currentStatusUpdatedAt: 2000 }),
      false,
      'Finalized approved order must still reject older eventTime'
    );
    console.log('✓ 5. AccessTrade UTC+7 timestamp parser & finalized order guards verified');

    // ------------------------------------------------------------
    // 6. AccessTrade API: ISO format (no ms) & /v1/transactions grouping
    // ------------------------------------------------------------
    let capturedOrderListUrl = '';
    const beforeFetchMs = Date.now();
    await fetchAccessTradeOrders('test_key', 7, {
      fetchFn: async (u) => {
        capturedOrderListUrl = String(u);
        return { ok: true, status: 200, json: async () => ({ total: 0, data: [] }) };
      }
    });
    const parsedUrl = new URL(capturedOrderListUrl);
    assert.ok(!/\.\d{3}Z$/.test(parsedUrl.searchParams.get('since') || ''), 'since must not have .xxx ms');
    assert.ok(!/\.\d{3}Z$/.test(parsedUrl.searchParams.get('until') || ''), 'until must not have .xxx ms');
    const untilMs = Date.parse(parsedUrl.searchParams.get('until') || '');
    assert.ok(
      untilMs >= beforeFetchMs + 7 * 3600 * 1000,
      'until must include +8h VN timezone buffer to prevent 7h blind spot (BUG-030)'
    );

    // 6B. BUG-030: campaign_id=3501 maps to tiktok_cps & stale pending reward=0 postback does not wipe synced commission
    const sn3501 = `587673430258_${suffix}`.toUpperCase();
    const pb3501Res = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${sn3501}&transaction_id=500011466&utm_source=${encodeURIComponent(clickId)}` +
      `&reward=0.0&product_price=232320.0&quantity=1&status=0&campaign_id=3501&product_id=1736070303334827433&sales_time=${encodeURIComponent('2026-12-09 08:45:34')}`
    );
    assert.strictEqual(pb3501Res.status, 200);
    const ord3501 = ensureDbLoaded().orders.find((o) => o.orderSn === sn3501);
    assert.strictEqual(ord3501.merchant, 'tiktok_cps', 'campaign_id=3501 must resolve merchant=tiktok_cps');
    // Simulate /v1/order-list updating grossCommission to 6708
    upsertNetworkOrder(ensureDbLoaded(), {
      orderSn: sn3501,
      rawSubId: clickId,
      grossCommission: 6708,
      orderAmount: 243936,
      status: 'pending',
      platform: 'tiktok',
      eventTime: Date.parse('2026-12-09T12:59:28+07:00'),
      merchant: 'tiktok_cps'
    });
    // Now a delayed bonus pending postback arrives with stale reward=0.0 -> must NOT clobber 6708 back to 0!
    const pb3501BonusRes = await fetch(
      `${base}/api/webhooks/accesstrade?token=${encodeURIComponent(process.env.POSTBACK_TOKEN)}` +
      `&order_id=${sn3501}&transaction_id=500011462&utm_source=${encodeURIComponent(clickId)}` +
      `&reward=0.0&product_price=11616.0&quantity=1&status=0&campaign_id=3501&product_id=1736070303334827433_bonus&sales_time=${encodeURIComponent('2026-12-09 08:45:34')}`
    );
    assert.strictEqual(pb3501BonusRes.status, 200);
    const ord3501After = ensureDbLoaded().orders.find((o) => o.orderSn === sn3501);
    assert.strictEqual(ord3501After.grossCommission, 6708, 'Stale reward=0 pending postback must not clobber synced commission 6708');

    assert.strictEqual(typeof fetchAccessTradeTransactions, 'function', 'fetchAccessTradeTransactions must be exported');
    const txGrouped = await fetchAccessTradeTransactions('test_key', 7, {
      fetchFn: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          total: 2,
          data: [
            {
              id: 'tiktok_cps_498993274_587583980784813132_1735576100468131425',
              order_id: '587583980784813132',
              merchant: 'tiktok_cps',
              status: 0,
              billing: 72000,
              pub_commission: 0,
              utm_source: clickId,
              product_name: productNameReal,
              sales_time: '2026-12-05T10:29:16',
              confirmed_time: '2026-12-05T04:12:22Z'
            },
            {
              id: 'tiktok_cps_498993273_587583980784813132_1735576100468131425_bonus',
              order_id: '587583980784813132',
              merchant: 'tiktok_cps',
              status: 0,
              billing: 7200,
              pub_commission: 4620,
              utm_source: clickId,
              product_name: '',
              sales_time: '2026-12-05T10:29:16',
              confirmed_time: '2026-12-05T04:12:22Z'
            },
            {
              // Row with conversion_id (AccessTrade seq_no) but NO order_id must be ignored to prevent duplicate orders
              id: 'tiktok_cps_498993273_bonus_no_order_id',
              conversion_id: '498993273',
              merchant: 'tiktok_cps',
              status: 0,
              billing: 7200,
              pub_commission: 4620,
              utm_source: clickId
            }
          ]
        })
      })
    });
    assert.strictEqual(txGrouped.length, 1, '2 transactions for 1 order must group into 1 order row (and ignore conversion_id-only rows)');
    assert.strictEqual(txGrouped[0].order_id, '587583980784813132');
    assert.strictEqual(txGrouped[0].billing, 79200);
    assert.strictEqual(txGrouped[0].pub_commission, 4620);
    assert.strictEqual(txGrouped[0].utm_source, clickId);
    assert.strictEqual(txGrouped[0].merchant, 'tiktok_cps');
    assert.strictEqual(txGrouped[0].product_name, productNameReal);
    assert.strictEqual(txGrouped[0].order_pending, 2);
    console.log('✓ 6. AccessTrade ISO format & /v1/transactions multi-item grouping verified');

    // ------------------------------------------------------------
    // 7. Postgres ON CONFLICT DO UPDATE & orderMapper contracts
    // ------------------------------------------------------------
    const mapped = mapOrderRow({
      order_sn: '587583980784813132',
      platform: 'tiktok',
      network_items: { tx1: { billing: 72000, reward: 0, status: 'pending' } }
    });
    assert.deepStrictEqual(mapped.networkItems, { tx1: { billing: 72000, reward: 0, status: 'pending' } });

    const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'dbService.js'), 'utf8');
    const clickIdMatches = dbSrc.match(/click_id\s*=\s*CASE/g) || [];
    assert.strictEqual(clickIdMatches.length, 2, 'Both batchSyncOrders and persistOrderToPostgres must update click_id on conflict');
    const networkItemsMatches = dbSrc.match(/network_items\s*=\s*(?:COALESCE|CASE[\s\S]*?COALESCE\(EXCLUDED\.network_items,\s*orders\.network_items\))/g) || [];
    assert.strictEqual(networkItemsMatches.length, 2, 'Both batchSyncOrders and persistOrderToPostgres must persist network_items');
    assert.ok(dbSrc.includes('ADD COLUMN IF NOT EXISTS network_items JSONB'), 'Migration must add orders.network_items JSONB');
    console.log('✓ 7. Postgres schema & ON CONFLICT DO UPDATE contracts verified');

    console.log('\n=== ALL 7 ACCESSTRADE POSTBACK & SYNC REGRESSION TESTS PASSED! ===');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('REGRESSION TEST FAILED:', err);
  process.exit(1);
});
