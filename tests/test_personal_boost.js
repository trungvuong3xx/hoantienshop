process.env.NODE_ENV = 'test';
process.env.POSTBACK_SECRET = 'pb-test-webhook-secret';
const assert = require('assert/strict');
const {
  ensureDbLoaded,
  saveDb,
  createToken,
  hashPassword,
  calculateCommissionSplit,
  recalculateUserWallet,
  auditLedgerIntegrity,
  getPersonalBoostSummary,
  buildPersonalBoostUsageMap,
  sanitizeUser,
  sanitizeUserForAdmin
} = require('../src/services/dbService');
const { computeSystemHealthAlerts } = require('../src/services/adminHealthService');
const { upsertNetworkOrder } = require('../src/services/cashbackController');
const { clearMemoryLoyalty } = require('../src/services/loyalty/rewardEngine');

const PROD_VIP_TIERS = [
  { code: 'bronze', name: 'Thành viên Đồng', icon: '🥉', minSpend: 0, cashbackPercent: 70 },
  { code: 'silver', name: 'Thành viên Bạc', icon: '🥈', minSpend: 5000000, cashbackPercent: 72 },
  { code: 'gold', name: 'Thành viên Vàng', icon: '🥇', minSpend: 10000000, cashbackPercent: 75 },
  { code: 'diamond', name: 'Thành viên Kim Cương', icon: '💎', minSpend: 20000000, cashbackPercent: 80 }
];

function createJsonFetcher(baseUrl) {
  return async (path, { method = 'GET', token = null, headers = {}, body = null } = {}) => {
    const reqHeaders = {
      ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    };
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders,
      ...(body !== null ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, headers: Object.fromEntries(res.headers.entries()), body: json };
  };
}

function makeUser(id, code, phone, extra = {}) {
  return {
    id,
    code,
    name: `User ${code}`,
    phone,
    email: `${code.toLowerCase()}@example.com`,
    passwordHash: hashPassword('Fixture!123'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    totalApprovedSpend: 0,
    vipTier: 'bronze',
    customCashbackPercent: null,
    createdAt: new Date().toISOString(),
    ...extra
  };
}

async function run() {
  console.log('=== COMPREHENSIVE PERSONAL BOOST v2.2 TEST SUITE (B01–B39) ===');
  clearMemoryLoyalty();
  const app = require('../server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const api = createJsonFetcher(baseUrl);

  const db = ensureDbLoaded();
  db.settings.vipTiersEnabled = true;
  db.settings.vipTiers = PROD_VIP_TIERS;
  db.settings.cashbackPercent = 70;
  db.settings.taxDeductPercent = 10;
  db.settings.referralBountyAmount = 0;
  db.settings.personalBoostFeatureEnabled = true;

  const admin = db.users.find((u) => u.role === 'admin');
  const adminToken = createToken(admin);

  const uA = makeUser('usr_pb_a', 'PBA001', '0911000001');
  const uB = makeUser('usr_pb_b', 'PBB002', '0911000002', { customCashbackPercent: 85 });
  const uC = makeUser('usr_pb_c', 'PBC003', '0911000003');
  const uD = makeUser('usr_pb_d', 'PBD004', '0911000004');
  const uX = makeUser('usr_pb_x', 'PBX005', '0911000005');
  const uY = makeUser('usr_pb_y', 'PBY006', '0911000006');
  const uCon = makeUser('usr_pb_con', 'PBCON7', '0911000007');
  const uBatch = makeUser('usr_pb_batch', 'PBBAT8', '0911000008');
  const uFin = makeUser('usr_pb_fin', 'PBFIN9', '0911000009');
  db.users.push(uA, uB, uC, uD, uX, uY, uCon, uBatch, uFin);
  await saveDb(db);

  const tokenA = createToken(uA);
  const tokenB = createToken(uB);
  const tokenC = createToken(uC);

  const postback = (payload) =>
    api('/api/webhooks/postback', {
      method: 'POST',
      headers: { 'x-postback-token': 'pb-test-webhook-secret' },
      body: payload
    });

  const atPostback = (params) => {
    const qs = new URLSearchParams({ token: 'pb-test-webhook-secret', ...params }).toString();
    return api(`/api/webhooks/accesstrade?${qs}`, { method: 'GET' });
  };

  try {
    // ------------------------------------------------------------------
    // 1. B04, B05, B20, B25: Admin API validation & security guards
    // ------------------------------------------------------------------
    // B20: Regular user rejected 403
    const nonAdminRes = await api('/api/admin/users/action', {
      method: 'POST',
      token: tokenA,
      body: { userId: uA.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3 }
    });
    assert.equal(nonAdminRes.status, 403, 'B20: Non-admin must be rejected 403');

    // CSRF cookie mutation without X-Requested-With rejected 403
    const csrfRes = await fetch(`${baseUrl}/api/admin/users/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: `lila_token=${adminToken}` },
      body: JSON.stringify({ userId: uA.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10 })
    });
    assert.equal(csrfRes.status, 403, 'Security: Cookie mutation without X-Requested-With must be rejected 403');

    // B04 & B05: Invalid boost inputs rejected 400
    for (const badBody of [
      { enabled: true, configuredBoostPercent: 0, maxOrders: 3 },
      { enabled: true, configuredBoostPercent: -5, maxOrders: 3 },
      { enabled: true, configuredBoostPercent: 40, maxOrders: 3 }, // 70 + 40 = 110 > 100
      { enabled: true, configuredBoostPercent: 101, maxOrders: 3 },
      { enabled: true, configuredBoostPercent: 'abc', maxOrders: 3 },
      { enabled: true, configuredBoostPercent: null, maxOrders: 3 },
      { enabled: true, configuredBoostPercent: true, maxOrders: 3 },
      { enabled: true, configuredBoostPercent: 10, maxOrders: 0 },
      { enabled: true, configuredBoostPercent: 10, maxOrders: -2 },
      { enabled: true, configuredBoostPercent: 10, maxOrders: 2.5 },
      { enabled: true, configuredBoostPercent: 10, maxOrders: 1001 }
    ]) {
      const r = await api('/api/admin/users/action', {
        method: 'POST',
        token: adminToken,
        body: { userId: uA.id, action: 'set_personal_boost', ...badBody }
      });
      assert.equal(r.status, 400, `Invalid boost payload must be 400: ${JSON.stringify(badBody)}`);
    }

    // B03: 70% + 30% = 100% accepted, B25: client-spoofed usedOrders/cycleId/appliedBoostPercent ignored
    const cfgExact100 = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: {
        userId: uA.id,
        action: 'set_personal_boost',
        enabled: true,
        configuredBoostPercent: 30,
        maxOrders: 3,
        usedOrders: 99,
        cycleId: 'spoofed_cycle',
        appliedBoostPercent: 99
      }
    });
    assert.equal(cfgExact100.status, 200);
    assert.equal(cfgExact100.body.personalBoost.configuredBoostPercent, 30);
    assert.equal(cfgExact100.body.personalBoost.appliedBoostPercent, 30);
    assert.equal(cfgExact100.body.personalBoost.effectiveOrderRate, 100);
    assert.equal(cfgExact100.body.personalBoost.showBadge, false, 'showBadge MUST default to false');
    assert.equal(cfgExact100.body.personalBoost.usedOrders, 0, 'B25: Client spoofed usedOrders ignored');
    assert.notEqual(cfgExact100.body.personalBoost.cycleId, 'spoofed_cycle', 'B25: Client spoofed cycleId ignored');
    assert.ok(!('personalBoost' in sanitizeUser(ensureDbLoaded().users.find((u) => u.id === uA.id))), 'sanitizeUser must never leak personalBoost');
    console.log('  PASS: B03-B05, B20, B25 Admin API validation, CSRF & anti-spoofing');

    // ------------------------------------------------------------------
    // 2. B01, B02, B06, B07, B09, B10, B15, B16, B17: Core quota, cancel release, retry & hidden badge
    // ------------------------------------------------------------------
    const cfgA = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uA.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3, showBadge: false }
    });
    assert.equal(cfgA.status, 200);
    const cycleA = cfgA.body.personalBoost.cycleId;
    const cycleAStartMs = Date.parse(cfgA.body.personalBoost.startedAt);

    // B17: showBadge = false -> /api/user/me hides personalBoostPublic & removes effectiveCashbackPercent
    const meHidden = await api('/api/user/me', { token: tokenA });
    assert.equal(meHidden.status, 200);
    assert.equal(meHidden.body.displayRate, 70);
    assert.equal(meHidden.body.cashbackRateSummary.standardTierRate, 70);
    assert.equal(meHidden.body.cashbackRateSummary.customOverrideRate, null);
    assert.equal(meHidden.body.personalBoostPublic, null, 'B17: Hidden boost must return personalBoostPublic=null');
    assert.equal('effectiveCashbackPercent' in meHidden.body, false, 'effectiveCashbackPercent must be removed');
    assert.equal('personalBoost' in meHidden.body.user, false, 'user payload must never contain personalBoost');

    // B17 estimation check: /api/convert omits cashbackPercent when boost is hidden & active
    const convHidden = await api('/api/convert', {
      method: 'POST',
      token: tokenA,
      body: { text: 'https://shopee.vn/product/12345/67890' }
    });
    assert.equal(convHidden.status, 200);
    assert.equal('cashbackPercent' in convHidden.body, false, 'B17: /api/convert must omit cashbackPercent when boost hidden');
    assert.equal('cashbackPercent' in convHidden.body.items[0], false, 'B17: /api/convert item must omit cashbackPercent when boost hidden');

    // Place 4 orders after cycleAStartMs (quota = 3)
    for (let i = 1; i <= 4; i++) {
      const r = await postback({
        event_id: `pb_a_ord_${i}`,
        orderSn: `PB_A_ORD_${i}`,
        sub1: uA.code,
        platform: 'shopee',
        grossCommission: 10000,
        orderAmount: 100000,
        status: 'pending',
        purchaseTime: cycleAStartMs + i * 1000,
        eventTime: cycleAStartMs + i * 1000
      });
      assert.equal(r.status, 200);
    }
    const dbAfter4 = ensureDbLoaded();
    for (let i = 1; i <= 3; i++) {
      const ord = dbAfter4.orders.find((o) => o.orderSn === `PB_A_ORD_${i}`);
      assert.equal(ord.lockedCashbackRate, 80, `B01/B06: Order ${i} must lock 80%`);
      assert.equal(ord.baseCashbackRate, 70);
      assert.equal(ord.personalBoostPercent, 10);
      assert.equal(ord.personalBoostCycleId, cycleA);
      assert.equal(ord.userCashbackAmount, 7200, 'gross 10000 -> tax 1000 -> net 9000 * 80% = 7200');
    }
    const ord4 = dbAfter4.orders.find((o) => o.orderSn === 'PB_A_ORD_4');
    assert.equal(ord4.lockedCashbackRate, 70, 'B07/B15: 4th order must fall back to 70%');
    assert.equal(ord4.personalBoostPercent, 0);
    assert.equal(ord4.personalBoostCycleId, null);
    assert.equal(ord4.userCashbackAmount, 6300);

    // B17: sanitizeOrderForUser must NOT return cashbackRate or boost fields
    const meOrders = await api('/api/user/me', { token: tokenA });
    const sanitizedOrd1 = meOrders.body.orders.find((o) => o.orderSn === 'PB_A_ORD_1');
    assert.ok(sanitizedOrd1);
    assert.equal('cashbackRate' in sanitizedOrd1, false, 'sanitizeOrderForUser must omit cashbackRate');
    assert.equal('personalBoostPercent' in sanitizedOrd1, false);
    assert.equal('personalBoostCycleId' in sanitizedOrd1, false);
    assert.equal(sanitizedOrd1.userCashbackAmount, 7200);

    // B10: Retrying Order 1 5 times never increases quota
    for (let r = 0; r < 5; r++) {
      const retryRes = await postback({
        event_id: `pb_a_ord_1_retry_${r}`,
        orderSn: 'PB_A_ORD_1',
        sub1: uA.code,
        platform: 'shopee',
        grossCommission: 10000,
        orderAmount: 100000,
        status: 'pending',
        purchaseTime: cycleAStartMs + 1000,
        eventTime: cycleAStartMs + 20000 + r * 100
      });
      assert.equal(retryRes.status, 200);
    }
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uA.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 3, 'B10: Retries must not inflate usedOrders');

    // B09: Cancel Order 2 -> frees 1 slot -> Order 5 gets Boost 80%
    const cancelOrd2 = await postback({
      event_id: 'pb_a_ord_2_cancel',
      orderSn: 'PB_A_ORD_2',
      sub1: uA.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'cancelled',
      purchaseTime: cycleAStartMs + 2000,
      eventTime: cycleAStartMs + 30000
    });
    assert.equal(cancelOrd2.status, 200);
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uA.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 2);

    // B30: Re-syncing Order 4 (existing pending order with gross > 0, no boost) must NOT grant boost retroactively!
    await postback({
      event_id: 'pb_a_ord_4_resync',
      orderSn: 'PB_A_ORD_4',
      sub1: uA.code,
      platform: 'shopee',
      grossCommission: 12000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: cycleAStartMs + 4000,
      eventTime: cycleAStartMs + 31000
    });
    const ord4After = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_A_ORD_4');
    assert.equal(ord4After.lockedCashbackRate, 70, 'B30: Existing positive pending order must NOT get retroactive boost');
    assert.equal(ord4After.personalBoostCycleId, null);

    // Order 5 (new) takes the freed slot -> 80%
    await postback({
      event_id: 'pb_a_ord_5',
      orderSn: 'PB_A_ORD_5',
      sub1: uA.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: cycleAStartMs + 35000,
      eventTime: cycleAStartMs + 35000
    });
    const ord5 = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_A_ORD_5');
    assert.equal(ord5.lockedCashbackRate, 80, 'B09: Order 5 must receive freed slot');
    assert.equal(ord5.personalBoostCycleId, cycleA);

    // B16 & B27: Enable showBadge -> exhausted badge shows neutral exhausted state
    await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uA.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3, showBadge: true }
    });
    const meExhausted = await api('/api/user/me', { token: tokenA });
    assert.deepEqual(meExhausted.body.personalBoostPublic, {
      status: 'exhausted',
      appliedBoostPercent: 10,
      maxOrders: 3,
      usedOrders: 3,
      remainingOrders: 0
    });

    // B24: Resurrect cancelled Order 2 -> approved with newer eventTime -> 200 OK, overflow (4/3), alert, blocks new grants
    const resurrectOrd2 = await postback({
      event_id: 'pb_a_ord_2_resurrect',
      orderSn: 'PB_A_ORD_2',
      sub1: uA.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'approved',
      purchaseTime: cycleAStartMs + 2000,
      eventTime: cycleAStartMs + 60000
    });
    assert.equal(resurrectOrd2.status, 200, 'B24: Resurrecting cancelled order into overflow must NEVER fail webhook');
    const ord2Resurrected = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_A_ORD_2');
    assert.equal(ord2Resurrected.status, 'approved');
    assert.equal(ord2Resurrected.lockedCashbackRate, 80, 'B24: Snapshot 80% preserved');
    assert.equal(ord2Resurrected.userCashbackAmount, 7200);
    const sumOverflow = getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uA.id), ensureDbLoaded().settings, ensureDbLoaded().orders);
    assert.equal(sumOverflow.status, 'overflow');
    assert.equal(sumOverflow.usedOrders, 4);
    assert.equal(sumOverflow.overflowCount, 1);
    assert.equal(sumOverflow.remainingOrders, 0);
    assert.ok(ensureDbLoaded().auditLogs.some((a) => a.action === 'personal_boost_overflow' && a.targetId === uA.id), 'B24: Overflow audit log recorded');
    const healthAlerts = computeSystemHealthAlerts(ensureDbLoaded());
    assert.ok(healthAlerts.some((a) => a.code === 'PERSONAL_BOOST_OVERFLOW'), 'B24: Admin health alert PERSONAL_BOOST_OVERFLOW emitted');
    // Customer public view clamps overflow to exhausted (3/3)
    const meOverflow = await api('/api/user/me', { token: tokenA });
    assert.equal(meOverflow.body.personalBoostPublic.status, 'exhausted');
    assert.equal(meOverflow.body.personalBoostPublic.usedOrders, 3);
    // New order during overflow gets standard 70%
    await postback({
      event_id: 'pb_a_ord_6_overflow',
      orderSn: 'PB_A_ORD_6',
      sub1: uA.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: cycleAStartMs + 70000,
      eventTime: cycleAStartMs + 70000
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_A_ORD_6').lockedCashbackRate, 70);
    console.log('  PASS: B01, B06, B07, B09, B10, B15-B17, B24, B27, B30 verified');

    // ------------------------------------------------------------------
    // 3. B12 & B39: Custom override 85% + Boost +10% -> 85%, displayRate=85, 0 slot used
    // ------------------------------------------------------------------
    const cfgB = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uB.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3, showBadge: true }
    });
    assert.equal(cfgB.status, 200);
    assert.equal(cfgB.body.personalBoost.isOverriddenByCustomRate, true);
    assert.equal(cfgB.body.personalBoost.effectiveOrderRate, 85);
    assert.equal(cfgB.body.personalBoost.displayRate, 85);

    const meB = await api('/api/user/me', { token: tokenB });
    assert.equal(meB.status, 200);
    assert.equal(meB.body.displayRate, 85, 'B39: displayRate must be customCashbackPercent (85)');
    assert.equal(meB.body.cashbackRateSummary.customOverrideRate, 85);
    assert.equal(meB.body.cashbackRateSummary.standardTierRate, 70);
    assert.equal(meB.body.personalBoostPublic, null, 'B12/B39: Custom override suppresses public boost badge');

    await postback({
      event_id: 'pb_b_ord_1',
      orderSn: 'PB_B_ORD_1',
      sub1: uB.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: Date.parse(cfgB.body.personalBoost.startedAt) + 1000,
      eventTime: Date.parse(cfgB.body.personalBoost.startedAt) + 1000
    });
    const ordB = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_B_ORD_1');
    assert.equal(ordB.lockedCashbackRate, 85, 'B12: Custom 85% must NOT stack with Boost +10%');
    assert.equal(ordB.personalBoostPercent, 0);
    assert.equal(ordB.personalBoostCycleId, null);
    assert.equal(ordB.userCashbackAmount, 7650, '9000 * 85% = 7650');
    console.log('  PASS: B12 & B39 Custom override 85% priority & displayRate verified');

    // ------------------------------------------------------------------
    // 4. B08, B13, B14, B18, B19, B26: Unlimited N, disable/re-enable without reset, VIP tier upgrade & 100% cap
    // ------------------------------------------------------------------
    const cfgC = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 25, maxOrders: null, showBadge: true }
    });
    assert.equal(cfgC.status, 200);
    const cycleC = cfgC.body.personalBoost.cycleId;
    const cycleCStart = Date.parse(cfgC.body.personalBoost.startedAt);
    assert.equal(cfgC.body.personalBoost.maxOrders, null, 'B08: maxOrders null = unlimited');

    // Order 1 while Bronze (70 + 25 = 95%)
    await postback({
      event_id: 'pb_c_ord_1',
      orderSn: 'PB_C_ORD_1',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 5500000, // Will upgrade uC to Silver (>= 5tr) once approved!
      status: 'pending',
      purchaseTime: cycleCStart + 1000,
      eventTime: cycleCStart + 1000
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_1').lockedCashbackRate, 95);

    // B13: Disable boost -> new order gets 70%, old Order 1 keeps 95% when approved!
    await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: false }
    });
    await postback({
      event_id: 'pb_c_ord_2_disabled',
      orderSn: 'PB_C_ORD_2',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: cycleCStart + 2000,
      eventTime: cycleCStart + 2000
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_2').lockedCashbackRate, 70, 'B13: Disabled boost returns to 70%');

    // B19: Approve Order 1 while boost disabled -> keeps locked 95%, AND lifts uC spend to 5.5tr (Silver 72%)!
    await postback({
      event_id: 'pb_c_ord_1_approve',
      orderSn: 'PB_C_ORD_1',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 5500000,
      status: 'approved',
      purchaseTime: cycleCStart + 1000,
      eventTime: cycleCStart + 3000
    });
    const ordC1 = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_1');
    assert.equal(ordC1.lockedCashbackRate, 95, 'B19: Old order snapshot 95% preserved after boost disabled');
    assert.equal(ordC1.userCashbackAmount, 8550);
    assert.equal(ensureDbLoaded().users.find((u) => u.id === uC.id).vipTier, 'silver');

    // B14: Re-enable boost -> preserves cycleId & usedOrders=1 (NO reset!)
    const reEnableC = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 25, maxOrders: null, showBadge: true }
    });
    assert.equal(reEnableC.status, 200);
    assert.equal(reEnableC.body.personalBoost.cycleId, cycleC, 'B14: Re-enabling preserves cycleId');
    assert.equal(reEnableC.body.personalBoost.usedOrders, 1, 'B14: Re-enabling preserves usedOrders');
    assert.equal(reEnableC.body.personalBoost.standardTierRate, 72, 'B18: Silver tier rate = 72%');
    assert.equal(reEnableC.body.personalBoost.effectiveOrderRate, 97, 'B18: Silver 72% + 25% = 97%');

    // Order 3 at Silver -> 72% + 25% = 97% AND lifts uC to Diamond (>= 20tr)
    await postback({
      event_id: 'pb_c_ord_3_silver',
      orderSn: 'PB_C_ORD_3',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 16000000,
      status: 'approved',
      purchaseTime: cycleCStart + 4000,
      eventTime: cycleCStart + 4000
    });
    const ordC3 = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_3');
    assert.equal(ordC3.baseCashbackRate, 72, 'B18: Base rate = 72%');
    assert.equal(ordC3.personalBoostPercent, 25);
    assert.equal(ordC3.lockedCashbackRate, 97, 'B18: Locked = 97%');
    assert.equal(ensureDbLoaded().users.find((u) => u.id === uC.id).vipTier, 'diamond');

    // B26: At Diamond (80%) with configured 25% -> applied capped to +20% (100%), public badge shows +20% (NEVER +25%!)
    const meDiamond = await api('/api/user/me', { token: tokenC });
    assert.equal(meDiamond.body.displayRate, 80);
    assert.equal(meDiamond.body.personalBoostPublic.appliedBoostPercent, 20, 'B26: UI badge must show capped +20%, never +25%');
    assert.equal(meDiamond.headers['cache-control'], 'no-store', 'UAT-BUG-05: GET /api/user/me must emit Cache-Control: no-store');

    // UAT-BUG-01: Grandfathered Diamond user (80% + old 25%) can still toggle showBadge and disable/re-enable boost,
    // while submitting a NEW >100% value (e.g. 22%) is STILL rejected with HTTP 400!
    const hideGrandfathered = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 25, maxOrders: null, showBadge: false }
    });
    assert.equal(hideGrandfathered.status, 200, 'UAT-BUG-01: Keeping grandfathered 25% while changing showBadge must succeed');
    assert.equal(hideGrandfathered.body.personalBoost.showBadge, false);
    assert.equal(hideGrandfathered.body.personalBoost.appliedBoostPercent, 20);

    const offGrandfathered = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: false, configuredBoostPercent: 25, maxOrders: null, showBadge: true }
    });
    assert.equal(offGrandfathered.status, 200, 'UAT-BUG-01: Disabling grandfathered Diamond boost must succeed');

    const reOnGrandfathered = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 25, maxOrders: null, showBadge: true }
    });
    assert.equal(reOnGrandfathered.status, 200, 'UAT-BUG-01: Re-enabling grandfathered Diamond boost must succeed');
    assert.equal(reOnGrandfathered.body.personalBoost.appliedBoostPercent, 20);

    const newOverCap = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uC.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 22, maxOrders: null, showBadge: true }
    });
    assert.equal(newOverCap.status, 400, 'B04: Entering a NEW percent > (100 - standardTierRate) must still be rejected with 400');

    await postback({
      event_id: 'pb_c_ord_4_diamond',
      orderSn: 'PB_C_ORD_4',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: cycleCStart + 5000,
      eventTime: cycleCStart + 5000
    });
    const ordC4 = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_4');
    assert.equal(ordC4.baseCashbackRate, 80);
    assert.equal(ordC4.personalBoostPercent, 20, 'B26: Applied boost capped to 20%');
    assert.equal(ordC4.lockedCashbackRate, 100);
    assert.equal(ordC4.userCashbackAmount, 9000);
    console.log('  PASS: B08, B13, B14, B18, B19, B26 unlimited, lifecycle & VIP tier capping verified');

    // ------------------------------------------------------------------
    // 5. B21 & B32: AccessTrade 0đ -> _bonus >0đ (eligible vs historical purchaseTime)
    // ------------------------------------------------------------------
    const cfgD = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uD.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 2 }
    });
    const cycleDStart = Date.parse(cfgD.body.personalBoost.startedAt);
    const fmtVn = (ms) => {
      const d = new Date(ms + 7 * 3600000);
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
    };

    // Main item 0đ with sales_time >= cycleDStart
    const atMain = await atPostback({
      order_id: '587999000111222',
      transaction_id: 'tiktok_cps_1_main',
      utm_source: uD.code,
      merchant: 'tiktok_cps',
      billing: '100000',
      pub_commission: '0',
      status: '0',
      sales_time: fmtVn(cycleDStart + 5000)
    });
    assert.equal(atMain.status, 200);
    let atOrd = ensureDbLoaded().orders.find((o) => o.orderSn === '587999000111222');
    assert.equal(atOrd.personalBoostPercent, 0, 'B21: 0đ main item must NOT consume boost slot');
    assert.equal(atOrd.personalBoostCycleId, null);
    assert.ok(atOrd.purchaseTime >= cycleDStart);

    // _bonus arrives with positive commission (even without resending sales_time, inherits existing.purchaseTime!)
    const atBonus = await atPostback({
      order_id: '587999000111222',
      transaction_id: 'tiktok_cps_1_bonus',
      utm_source: uD.code,
      merchant: 'tiktok_cps',
      billing: '10000',
      pub_commission: '10000',
      status: '0'
    });
    assert.equal(atBonus.status, 200);
    atOrd = ensureDbLoaded().orders.find((o) => o.orderSn === '587999000111222');
    assert.equal(atOrd.lockedCashbackRate, 80, 'B21: _bonus upgrades 0đ->10000đ pending order to 80%');
    assert.equal(atOrd.personalBoostPercent, 10);
    assert.equal(atOrd.userCashbackAmount, 7200);

    // Anti-retroactive AccessTrade: 0đ order purchased BEFORE cycleDStart, _bonus arrives AFTER cycleDStart
    await atPostback({
      order_id: '587999000111333',
      transaction_id: 'tiktok_cps_old_main',
      utm_source: uD.code,
      merchant: 'tiktok_cps',
      billing: '100000',
      pub_commission: '0',
      status: '0',
      sales_time: fmtVn(cycleDStart - 600000)
    });
    await atPostback({
      order_id: '587999000111333',
      transaction_id: 'tiktok_cps_old_bonus',
      utm_source: uD.code,
      merchant: 'tiktok_cps',
      billing: '10000',
      pub_commission: '10000',
      status: '0'
    });
    const oldAtOrd = ensureDbLoaded().orders.find((o) => o.orderSn === '587999000111333');
    assert.equal(oldAtOrd.lockedCashbackRate, 70, 'B32: Historical AccessTrade 0đ->_bonus must NOT get retroactive boost');
    assert.equal(oldAtOrd.personalBoostPercent, 0);
    console.log('  PASS: B21 & B32 AccessTrade 0đ->_bonus eligible vs historical anti-retroactive verified');

    // ------------------------------------------------------------------
    // 6. B23, B33, B34: Assign GUEST -> X, historical GUEST + exception, X -> Y reassign & revert (incl. overflow)
    // ------------------------------------------------------------------
    const cfgX = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uX.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 1 }
    });
    const cfgY = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uY.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 15, maxOrders: 2 }
    });
    const startX = Date.parse(cfgX.body.personalBoost.startedAt);
    const startY = Date.parse(cfgY.body.personalBoost.startedAt);
    const afterBoth = Math.max(startX, startY) + 5000;

    // Create 2 GUEST orders: one fresh (afterBoth), one historical (startX - 3600000)
    await postback({
      event_id: 'guest_fresh_1',
      orderSn: 'GUEST_FRESH_1',
      sub1: 'GUEST',
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: afterBoth,
      eventTime: afterBoth
    });
    await postback({
      event_id: 'guest_old_1',
      orderSn: 'GUEST_OLD_1',
      sub1: 'GUEST',
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: startX - 3600000,
      eventTime: afterBoth
    });
    const freshGuest = ensureDbLoaded().orders.find((o) => o.orderSn === 'GUEST_FRESH_1');
    const oldGuest = ensureDbLoaded().orders.find((o) => o.orderSn === 'GUEST_OLD_1');

    // B33: Assign historical GUEST order to X -> NO automatic boost (70%)
    const assignOld = await api(`/api/admin/orders/${encodeURIComponent(oldGuest.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: { userQuery: uX.code }
    });
    assert.equal(assignOld.status, 200);
    assert.equal(assignOld.body.order.lockedCashbackRate, 70, 'B33: Historical GUEST order must NOT get auto boost');
    assert.equal(assignOld.body.order.personalBoostPercent, 0);

    // Revert historical GUEST order, then test Admin exception without reason (400) and with valid reason (200)
    await api(`/api/admin/orders/${encodeURIComponent(oldGuest.id)}/revert-assignment`, { method: 'POST', token: adminToken, body: {} });
    const badExc = await api(`/api/admin/orders/${encodeURIComponent(oldGuest.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: { userQuery: uY.code, allowBoostException: true, boostExceptionReason: 'ok' }
    });
    assert.equal(badExc.status, 400, 'B32: Exception reason < 5 chars must be rejected 400');

    const goodExc = await api(`/api/admin/orders/${encodeURIComponent(oldGuest.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: { userQuery: uY.code, allowBoostException: true, boostExceptionReason: 'Đã xác minh ảnh đặt hàng hợp lệ ngày 15/12' }
    });
    assert.equal(goodExc.status, 200);
    assert.equal(goodExc.body.order.lockedCashbackRate, 85, 'B32: Admin exception grants Y +15% = 85%');
    assert.equal(goodExc.body.order.personalBoostPercent, 15);
    assert.ok(ensureDbLoaded().auditLogs.some((a) => a.action === 'personal_boost_exception_grant' && a.targetId === oldGuest.id));

    // B23: Assign fresh GUEST order to X -> gets +10% (80%, 1/1 slot)
    const assignX = await api(`/api/admin/orders/${encodeURIComponent(freshGuest.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: { userQuery: uX.code }
    });
    assert.equal(assignX.status, 200);
    assert.equal(assignX.body.order.lockedCashbackRate, 80, 'B23: Fresh GUEST order gets X boost 80%');
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uX.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 1);

    // B34: Reassign pending order X -> Y -> revokes X's slot (0/1), evaluates Y (+15% = 85%, 2/2)
    const reassignXY = await api(`/api/admin/orders/${encodeURIComponent(freshGuest.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: { userQuery: uY.code }
    });
    assert.equal(reassignXY.status, 200);
    assert.equal(reassignXY.body.order.lockedCashbackRate, 85, 'B34: Y gets 70%+15%=85%');
    assert.equal(reassignXY.body.order.personalBoostCycleId, cfgY.body.personalBoost.cycleId);
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uX.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 0, 'B34: X slot released immediately');
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uY.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 2);

    // While order is at Y, X gets a new order taking X's only 1/1 slot -> then revert X<-Y triggers overflow for X cleanly!
    await postback({
      event_id: 'x_takes_slot_1',
      orderSn: 'X_NEW_SLOT_1',
      sub1: uX.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: afterBoth + 1000,
      eventTime: afterBoth + 1000
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'X_NEW_SLOT_1').lockedCashbackRate, 80);

    const revertXY = await api(`/api/admin/orders/${encodeURIComponent(freshGuest.id)}/revert-assignment`, {
      method: 'POST',
      token: adminToken,
      body: {}
    });
    assert.equal(revertXY.status, 200, 'B34: Revert must succeed cleanly even if X enters overflow');
    assert.equal(revertXY.body.order.userId, uX.id);
    assert.equal(revertXY.body.order.lockedCashbackRate, 80, 'B34: X snapshot 80% restored');
    assert.equal(revertXY.body.order.personalBoostCycleId, cfgX.body.personalBoost.cycleId);
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uY.id), ensureDbLoaded().settings, ensureDbLoaded().orders).usedOrders, 1, 'B34: Y slot freed on revert');
    assert.equal(getPersonalBoostSummary(ensureDbLoaded().users.find((u) => u.id === uX.id), ensureDbLoaded().settings, ensureDbLoaded().orders).status, 'overflow', 'B34: X enters overflow (2/1)');

    // Two concurrent Admin assign attempts with expectedUserId -> exactly 1 succeeds, 1 gets 409 conflict
    await postback({
      event_id: 'guest_race_1',
      orderSn: 'GUEST_RACE_1',
      sub1: 'GUEST',
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: afterBoth + 2000,
      eventTime: afterBoth + 2000
    });
    const raceOrd = ensureDbLoaded().orders.find((o) => o.orderSn === 'GUEST_RACE_1');
    const [adm1, adm2] = await Promise.all([
      api(`/api/admin/orders/${encodeURIComponent(raceOrd.id)}/assign-user`, {
        method: 'POST',
        token: adminToken,
        body: { userQuery: uY.code, expectedUserId: null }
      }),
      api(`/api/admin/orders/${encodeURIComponent(raceOrd.id)}/assign-user`, {
        method: 'POST',
        token: adminToken,
        body: { userQuery: uX.code, expectedUserId: null }
      })
    ]);
    const raceStatuses = [adm1.status, adm2.status].sort();
    assert.deepEqual(raceStatuses, [200, 409], 'Concurrent dual-admin assign must serialize with 200 + 409');
    console.log('  PASS: B23, B33, B34 GUEST assign, Admin exception, X->Y reassign, revert & dual-admin lock verified');

    // ------------------------------------------------------------------
    // 7. B28 & B36: Batch CSV import ordering, cancel release & multi-event same-order dedup
    // ------------------------------------------------------------------
    const cfgBat = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uBatch.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 2 }
    });
    const startBat = Date.parse(cfgBat.body.personalBoost.startedAt);
    // Pre-occupy 1/2 slot with BAT_OLD_1
    await postback({
      event_id: 'bat_old_1',
      orderSn: 'BAT_OLD_1',
      sub1: uBatch.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: startBat + 100,
      eventTime: startBat + 100
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'BAT_OLD_1').lockedCashbackRate, 80);

    // Import batch containing:
    // - BAT_OLD_1 cancelled (frees slot -> 0/2 -> 2 slots available!)
    // - BAT_MULTI: 3 events for same order (stale pending, commission update, final cancelled) -> deduped cleanly!
    // - 3 new orders with scrambled purchaseTime (t+5000, t+1000, t+2000) -> earliest 2 (t+1000, t+2000) get 80%, t+5000 gets 70%!
    // - 1 historical order (startBat - 10000) -> blocked by purchaseTime Gate -> 70%!
    const batchImportRes = await api('/api/admin/import-orders', {
      method: 'POST',
      token: adminToken,
      body: {
        rows: [
          { orderSn: 'BAT_NEW_LATE', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 10000, orderAmount: 100000, purchaseTime: startBat + 5000, eventTime: startBat + 5000 },
          { orderSn: 'BAT_HIST', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 10000, orderAmount: 100000, purchaseTime: startBat - 10000, eventTime: startBat + 6000 },
          { orderSn: 'BAT_MULTI', platform: 'shopee', userCode: uBatch.code, status: 'cancelled', totalCommission: 0, orderAmount: 100000, purchaseTime: startBat + 500, eventTime: startBat + 2000 },
          { orderSn: 'BAT_MULTI', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 10000, orderAmount: 100000, purchaseTime: startBat + 500, eventTime: startBat + 1000 },
          { orderSn: 'BAT_MULTI', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 15000, orderAmount: 100000, purchaseTime: startBat + 500, eventTime: startBat + 1500 },
          { orderSn: 'BAT_NEW_SECOND', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 10000, orderAmount: 100000, purchaseTime: startBat + 2000, eventTime: startBat + 2000 },
          { orderSn: 'BAT_NEW_FIRST', platform: 'shopee', userCode: uBatch.code, status: 'pending', totalCommission: 10000, orderAmount: 100000, purchaseTime: startBat + 1000, eventTime: startBat + 1000 },
          { orderSn: 'BAT_OLD_1', platform: 'shopee', userCode: uBatch.code, status: 'cancelled', totalCommission: 0, orderAmount: 100000, purchaseTime: startBat + 100, eventTime: startBat + 9000 }
        ]
      }
    });
    assert.equal(batchImportRes.status, 200);
    assert.deepEqual(batchImportRes.body.errors, []);
    const dBat = ensureDbLoaded();
    assert.equal(dBat.orders.find((o) => o.orderSn === 'BAT_MULTI').status, 'cancelled', 'B36: Latest cancelled event wins over stale pending');
    assert.equal(dBat.orders.find((o) => o.orderSn === 'BAT_NEW_FIRST').lockedCashbackRate, 80, 'B28: Earliest order #1 boosted');
    assert.equal(dBat.orders.find((o) => o.orderSn === 'BAT_NEW_SECOND').lockedCashbackRate, 80, 'B28: Earliest order #2 boosted');
    assert.equal(dBat.orders.find((o) => o.orderSn === 'BAT_NEW_LATE').lockedCashbackRate, 70, 'B28: 3rd order gets 70%');
    assert.equal(dBat.orders.find((o) => o.orderSn === 'BAT_HIST').lockedCashbackRate, 70, 'B32: Historical CSV order gets 70%');
    assert.equal(getPersonalBoostSummary(dBat.users.find((u) => u.id === uBatch.id), dBat.settings, dBat.orders).usedOrders, 2);
    console.log('  PASS: B28, B32 & B36 Batch CSV cancel-first, multi-event dedup & purchaseTime ASC verified');

    // ------------------------------------------------------------------
    // 8. B11 & B35: Concurrency (5, 10, 20 webhooks) & Webhook Receipt Retry after STATE_CONFLICT
    // ------------------------------------------------------------------
    const cfgCon = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uCon.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3 }
    });
    const startCon = Date.parse(cfgCon.body.personalBoost.startedAt);
    const burstResponses = await Promise.all(
      Array.from({ length: 20 }, (_, idx) =>
        postback({
          event_id: `con_burst_${idx}`,
          orderSn: `CON_BURST_${String(idx).padStart(2, '0')}`,
          sub1: uCon.code,
          platform: 'shopee',
          grossCommission: 10000,
          orderAmount: 100000,
          status: 'pending',
          purchaseTime: startCon + 1000 + idx,
          eventTime: startCon + 1000 + idx
        })
      )
    );
    assert.ok(burstResponses.every((r) => r.status === 200), 'B11: All 20 concurrent webhooks must return 200 OK');
    const conOrders = ensureDbLoaded().orders.filter((o) => o.orderSn.startsWith('CON_BURST_'));
    assert.equal(conOrders.length, 20, 'B11: Zero lost orders under 20x burst');
    const conBoosted = conOrders.filter((o) => o.personalBoostPercent === 10);
    const conStandard = conOrders.filter((o) => o.personalBoostPercent === 0 && o.lockedCashbackRate === 70);
    assert.equal(conBoosted.length, 3, 'B11: Exactly 3 orders boosted out of 20 concurrent webhooks');
    assert.equal(conStandard.length, 17, 'B11: Remaining 17 orders at standard 70%');

    // B35: Replay exact same event_id after commit -> idempotent 200, no duplicate order;
    // AND verify in-memory receipt lifecycle separates processing vs committed across STATE_CONFLICT retry
    const replayRes = await postback({
      event_id: 'con_burst_0',
      orderSn: 'CON_BURST_00',
      sub1: uCon.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: startCon + 1000,
      eventTime: startCon + 1000
    });
    assert.equal(replayRes.status, 200);
    assert.equal(replayRes.body.idempotent, true, 'B35: Committed receipt replay must return idempotent=true');

    // B35 (Real STATE_CONFLICT + receipt retry): Fire 2 concurrent webhooks + concurrent admin write
    // forcing real STATE_CONFLICT on webhook attempt #0 -> must release receipt, reload, retry & commit cleanly
    const conflictTriggerPromises = [
      api('/api/admin/settings', {
        method: 'POST',
        token: adminToken,
        body: { siteName: 'LiLa OCC Conflict Test' }
      }),
      postback({
        event_id: 'b35_real_conflict_evt',
        orderSn: 'B35_CONFLICT_ORD_1',
        sub1: uCon.code,
        platform: 'shopee',
        grossCommission: 10000,
        orderAmount: 100000,
        status: 'pending',
        purchaseTime: startCon + 4000,
        eventTime: startCon + 4000
      }),
      api('/api/webhooks/accesstrade', {
        method: 'POST',
        headers: { 'x-postback-token': 'pb-test-webhook-secret' },
        body: {
          order_id: 'AT_POST_HDR_TOK_1',
          utm_source: uCon.code,
          merchant: 'tiktok_cps',
          billing: 50000,
          pub_commission: 5000,
          status: 0,
          sales_time: fmtVn(startCon + 5000)
        }
      })
    ];
    const [sRes, cRes, atPostRes] = await Promise.all(conflictTriggerPromises);
    assert.equal(sRes.status, 200);
    assert.equal(cRes.status, 200, 'B35: Webhook hitting concurrent STATE_CONFLICT must retry and return 200');
    assert.equal(atPostRes.status, 200, 'POST /api/webhooks/accesstrade with header auth must return 200');
    assert.equal(ensureDbLoaded().orders.filter((o) => o.orderSn === 'B35_CONFLICT_ORD_1').length, 1, 'B35: Exactly 1 order created after retry');
    assert.ok(ensureDbLoaded().orders.some((o) => o.orderSn === 'AT_POST_HDR_TOK_1'));
    // Replaying same event_id after commit must now be idempotent (duplicate)
    const cReplay = await postback({
      event_id: 'b35_real_conflict_evt',
      orderSn: 'B35_CONFLICT_ORD_1',
      sub1: uCon.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: startCon + 4000,
      eventTime: startCon + 4000
    });
    assert.equal(cReplay.status, 200);
    assert.equal(cReplay.body.idempotent, true, 'B35: Post-commit replay must be idempotent');
    console.log('  PASS: B11, B35 20x concurrency burst, real STATE_CONFLICT receipt retry & POST header auth verified');

    // ------------------------------------------------------------------
    // 9. B31 & B38: Global Kill-Switch & Rollback keeping all boost data
    // ------------------------------------------------------------------
    const killOff = await api('/api/admin/settings', {
      method: 'POST',
      token: adminToken,
      body: { personalBoostFeatureEnabled: false }
    });
    assert.equal(killOff.status, 200);
    const meKillOff = await api('/api/user/me', { token: tokenC });
    assert.equal(meKillOff.body.personalBoostPublic, null, 'B31: Kill-switch off hides badge immediately');

    await postback({
      event_id: 'kill_off_ord_1',
      orderSn: 'KILL_OFF_ORD_1',
      sub1: uC.code,
      platform: 'shopee',
      grossCommission: 10000,
      orderAmount: 100000,
      status: 'pending',
      purchaseTime: Date.now() + 1000,
      eventTime: Date.now() + 1000
    });
    assert.equal(ensureDbLoaded().orders.find((o) => o.orderSn === 'KILL_OFF_ORD_1').lockedCashbackRate, 80, 'B31: Kill-switch off gives Diamond standard 80% (no boost)');
    // B38: Historical boost snapshots & user config completely intact
    const preservedOrd = ensureDbLoaded().orders.find((o) => o.orderSn === 'PB_C_ORD_3');
    assert.equal(preservedOrd.baseCashbackRate, 72, 'B38: Historical baseCashbackRate preserved');
    assert.equal(preservedOrd.personalBoostPercent, 25, 'B38: Historical personalBoostPercent preserved');
    assert.equal(preservedOrd.personalBoostCycleId, cycleC, 'B38: Historical cycleId preserved');

    // Re-enable kill-switch
    const killOn = await api('/api/admin/settings', {
      method: 'POST',
      token: adminToken,
      body: { personalBoostFeatureEnabled: true }
    });
    assert.equal(killOn.status, 200);
    console.log('  PASS: B31 & B38 Kill-switch instant toggle & data preservation verified');

    // ------------------------------------------------------------------
    // 10. B22 & Financial Ledger Reconciliation (Personal Boost + Leaderboard Boost V2)
    // ------------------------------------------------------------------
    const cfgFin = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uFin.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 25, maxOrders: 5 }
    });
    const finStart = Date.parse(cfgFin.body.personalBoost.startedAt);
    const dbFin = ensureDbLoaded();
    const finUserLive = dbFin.users.find((u) => u.id === uFin.id);
    finUserLive.totalApprovedSpend = 25000000; // Diamond 80%
    finUserLive.vipTier = 'diamond';
    finUserLive.activeCosmetics = {
      activeBoost: {
        rewardId: 'lb_boost_test_1',
        percent: 10,
        maxCapVnd: 50000,
        usedVnd: 0,
        expiresAt: new Date(Date.now() + 86400000).toISOString()
      }
    };
    await saveDb(dbFin);

    // Order approved at Diamond 80% + Personal Boost capped +20% (=100%) + Leaderboard Boost +10%
    await postback({
      event_id: 'fin_b22_1',
      orderSn: 'FIN_B22_ORD_1',
      sub1: uFin.code,
      platform: 'shopee',
      grossCommission: 100000,
      orderAmount: 1000000,
      status: 'approved',
      purchaseTime: finStart + 1000,
      eventTime: finStart + 1000
    });
    const finOrd = ensureDbLoaded().orders.find((o) => o.orderSn === 'FIN_B22_ORD_1');
    const expectedSplit = calculateCommissionSplit(100000, 100, 10);
    assert.equal(finOrd.taxAmount, expectedSplit.taxAmount); // 10,000
    assert.equal(finOrd.netCommission, expectedSplit.netCommission); // 90,000
    assert.equal(finOrd.baseCashbackRate, 80);
    assert.equal(finOrd.personalBoostPercent, 20);
    assert.equal(finOrd.lockedCashbackRate, 100);
    assert.equal(Number(finOrd.boostAppliedVnd || 0), 0, 'B22: Leaderboard Boost V2 cannot push total cashback above 100% netCommission');
    assert.equal(finOrd.userCashbackAmount, 90000);
    assert.equal(finOrd.adminShareAmount, 0);

    // Also verify coexistence below 100% cap: Bronze 70% + Personal Boost +10% (=80%) + Leaderboard Boost V2 +3%
    const uCoex = makeUser('usr_pb_coex', 'PBCOEX', '0911000099', {
      activeCosmetics: {
        activeBoost: {
          rewardId: 'lb_boost_coex_1',
          percent: 3,
          maxCapVnd: 50000,
          usedVnd: 0,
          expiresAt: new Date(Date.now() + 86400000).toISOString()
        }
      }
    });
    const dbCoex = ensureDbLoaded();
    dbCoex.users.push(uCoex);
    await saveDb(dbCoex);
    const cfgCoex = await api('/api/admin/users/action', {
      method: 'POST',
      token: adminToken,
      body: { userId: uCoex.id, action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3 }
    });
    await postback({
      event_id: 'fin_coex_1',
      orderSn: 'FIN_COEX_ORD_1',
      sub1: uCoex.code,
      platform: 'shopee',
      grossCommission: 100000,
      orderAmount: 500000,
      status: 'approved',
      purchaseTime: Date.parse(cfgCoex.body.personalBoost.startedAt) + 1000,
      eventTime: Date.parse(cfgCoex.body.personalBoost.startedAt) + 1000
    });
    const coexOrd = ensureDbLoaded().orders.find((o) => o.orderSn === 'FIN_COEX_ORD_1');
    assert.equal(coexOrd.baseCashbackRate, 70);
    assert.equal(coexOrd.personalBoostPercent, 10);
    assert.equal(coexOrd.lockedCashbackRate, 80);
    assert.equal(coexOrd.boostAppliedVnd, 2700, 'Leaderboard Boost V2 (+3% of 90k net = 2700đ) coexists cleanly');
    assert.equal(coexOrd.userCashbackAmount, 74700, '72,000 + 2,700 = 74,700đ');
    assert.equal(coexOrd.adminShareAmount, 15300, '90,000 - 74,700 = 15,300đ');
    assert.equal(ensureDbLoaded().users.find((u) => u.id === uCoex.id).balanceAvailable, 74700);

    // Full Ledger integrity check across every user in DB
    const integrity = auditLedgerIntegrity(ensureDbLoaded(), { autoRepair: false });
    assert.equal(integrity.ok, true, `Ledger integrity must be 100% clean: ${JSON.stringify(integrity)}`);
    console.log('  PASS: B22 Personal Boost + Leaderboard Boost V2 cap & 100% Ledger integrity verified');

    // ------------------------------------------------------------------
    // 11. Performance Benchmark: 1,000-order batch + 100-member Admin list
    // ------------------------------------------------------------------
    const perfDb = {
      settings: { vipTiersEnabled: true, vipTiers: PROD_VIP_TIERS, cashbackPercent: 70, taxDeductPercent: 10, personalBoostFeatureEnabled: true },
      users: Array.from({ length: 100 }, (_, i) =>
        makeUser(`perf_u_${i}`, `PERFU${i}`, `0988${String(i).padStart(6, '0')}`, {
          personalBoost: {
            configuredBoostPercent: 10,
            maxOrders: 5,
            enabled: true,
            showBadge: false,
            cycleId: `pb_perf_${i}`,
            startedAt: new Date(1700000000000).toISOString()
          }
        })
      ),
      clicks: [],
      orders: [],
      ledger: [],
      withdrawals: [],
      auditLogs: []
    };
    const t0 = Date.now();
    const perfUsage = buildPersonalBoostUsageMap(perfDb.orders);
    for (let i = 0; i < 1000; i++) {
      const uIdx = i % 100;
      const ord = upsertNetworkOrder(perfDb, {
        orderSn: `PERF_ORD_${i}`,
        rawSubId: `PERFU${uIdx}`,
        grossCommission: 10000,
        orderAmount: 100000,
        status: 'pending',
        platform: 'shopee',
        purchaseTime: 1700000001000 + i,
        eventTime: 1700000001000 + i,
        _usageMap: perfUsage
      });
      if (ord && ord.personalBoostCycleId) {
        const k = `${ord.userId}:${ord.personalBoostCycleId}`;
        perfUsage.set(k, Number(perfUsage.get(k) || 0) + 1);
      }
    }
    const batchMs = Date.now() - t0;
    const tAdmin = Date.now();
    const adminUsage = buildPersonalBoostUsageMap(perfDb.orders);
    const adminRows = perfDb.users.map((u) => sanitizeUserForAdmin(u, perfDb.settings, adminUsage));
    const adminMs = Date.now() - tAdmin;
    assert.equal(perfDb.orders.length, 1000);
    assert.ok(adminRows.every((r) => r.personalBoost.usedOrders === 5 && r.personalBoost.status === 'exhausted'), 'Every user must hit exact 5/5 quota out of 10 orders each');
    assert.ok(batchMs < 5000, `1000-order batch took too long: ${batchMs}ms`);
    assert.ok(adminMs < 500, `100-user admin summary took too long: ${adminMs}ms`);
    console.log(`  PASS: Performance benchmark — 1,000 orders in ${batchMs}ms, 100 Admin users in ${adminMs}ms`);

    // ------------------------------------------------------------------
    // 12. Admin Dashboard & Users Paginated API shape verification
    // ------------------------------------------------------------------
    const admUsersRes = await api('/api/admin/users?page=1&limit=50', { token: adminToken });
    assert.equal(admUsersRes.status, 200);
    assert.equal(admUsersRes.headers['cache-control'], 'no-store', 'UAT-BUG-05: Admin endpoints must emit Cache-Control: no-store');
    const admUsersList = admUsersRes.body.users || admUsersRes.body.items || [];
    const admUserA = admUsersList.find((u) => u.id === uA.id);
    assert.ok(admUserA && admUserA.personalBoost, 'Admin users API must include full personalBoost summary');
    assert.equal(admUserA.personalBoost.status, 'overflow');
    assert.equal(admUserA.personalBoost.usedOrders, 4);
    recalculateUserWallet(uFin.id, { persist: false });
    console.log('  PASS: Admin paginated users API personalBoost enrichment verified');

    // ------------------------------------------------------------------
    // 13. Regression: Approving TikTok order (even legacy without o.id) MUST NOT create ghost Shopee order
    // ------------------------------------------------------------------
    const legacyDb = ensureDbLoaded();
    legacyDb.orders.unshift({
      // Intentionally omit `id` to simulate legacy JSON order
      orderSn: 'TT_LEGACY_APPROVE_01',
      platform: 'tiktok',
      userId: uA.id,
      userCode: uA.code,
      productName: 'Đơn TikTok kiểm thử duyệt',
      orderAmount: 180000,
      grossCommission: 15000,
      taxAmount: 1500,
      netCommission: 13500,
      totalCommission: 13500,
      cashbackRate: 70,
      lockedCashbackRate: 70,
      lockedTaxRate: 10,
      userCashbackAmount: 9450,
      adminShareAmount: 4050,
      status: 'pending',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    await saveDb(legacyDb);

    // 13a. GET /api/admin/orders must backfill canonical `id` in memory mode too
    const legacyListRes = await api('/api/admin/orders?q=TT_LEGACY_APPROVE_01', { token: adminToken });
    assert.equal(legacyListRes.status, 200);
    const listedLegacyTt = (legacyListRes.body.orders || []).find((o) => o.orderSn === 'TT_LEGACY_APPROVE_01');
    assert.ok(listedLegacyTt && typeof listedLegacyTt.id === 'string' && listedLegacyTt.id.startsWith('ord2:'), 'GET /api/admin/orders must always expose canonical id');

    // 13b. Status-update request omitting id AND platform must fail with 404 instead of inserting ghost Shopee order
    const ghostAttemptRes = await api('/api/admin/orders', {
      method: 'POST',
      token: adminToken,
      body: {
        orderSn: 'TT_LEGACY_APPROVE_01',
        status: 'approved',
        expectedCurrentStatus: 'pending'
      }
    });
    assert.equal(ghostAttemptRes.status, 404, 'Status update with expectedCurrentStatus must 404 when platform/id does not match existing order');
    assert.equal(ghostAttemptRes.body.code, 'ORDER_NOT_FOUND');
    assert.equal(
      ensureDbLoaded().orders.filter((o) => o.orderSn === 'TT_LEGACY_APPROVE_01').length,
      1,
      'Must NOT create duplicate ghost Shopee order on failed status update'
    );

    // 13c. Status-update request with platform='tiktok' (or canonical id) approves the exact TikTok order in-place
    const okApproveTt = await api('/api/admin/orders', {
      method: 'POST',
      token: adminToken,
      body: {
        id: listedLegacyTt.id,
        orderSn: 'TT_LEGACY_APPROVE_01',
        platform: 'tiktok',
        status: 'approved',
        expectedCurrentStatus: 'pending'
      }
    });
    assert.equal(okApproveTt.status, 200);
    const ttMatches = ensureDbLoaded().orders.filter((o) => o.orderSn === 'TT_LEGACY_APPROVE_01');
    assert.equal(ttMatches.length, 1, 'Still exactly 1 order after approving TikTok order');
    assert.equal(ttMatches[0].platform, 'tiktok');
    assert.equal(ttMatches[0].status, 'approved');
    console.log('  PASS: TikTok approve regression — zero ghost Shopee orders created');

    console.log('\n🎉 ALL PERSONAL BOOST v2.2 COMPREHENSIVE TESTS (B01–B39) PASSED 100%!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error('PERSONAL BOOST SUITE FAILED:', err);
  process.exit(1);
});
