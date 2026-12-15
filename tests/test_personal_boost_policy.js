process.env.NODE_ENV = 'test';
const assert = require('assert/strict');
const policy = require('../src/services/personalBoostPolicy');
const {
  getNormalizedVipTiers,
  resolveVipTier,
  calculateCommissionSplit
} = require('../src/services/dbService');
const { parseAccessTradeTimestamp } = require('../src/services/orderReconciliationService');
const csvImport = require('../public/csvImport.js');

const PROD_VIP_SETTINGS = {
  cashbackPercent: 70,
  taxDeductPercent: 10,
  vipTiersEnabled: true,
  personalBoostFeatureEnabled: true,
  vipTiers: [
    { code: 'bronze', name: 'Thành viên Đồng', icon: '🥉', minSpend: 0, cashbackPercent: 70 },
    { code: 'silver', name: 'Thành viên Bạc', icon: '🥈', minSpend: 5000000, cashbackPercent: 72 },
    { code: 'gold', name: 'Thành viên Vàng', icon: '🥇', minSpend: 10000000, cashbackPercent: 75 },
    { code: 'diamond', name: 'Thành viên Kim Cương', icon: '💎', minSpend: 20000000, cashbackPercent: 80 }
  ]
};

const deps = { getNormalizedVipTiers, resolveVipTier, parseTimestampFn: parseAccessTradeTimestamp };
const START_ISO = '2026-12-15T01:00:00.000Z'; // 2026-12-15 08:00:00+07:00
const START_MS = Date.parse(START_ISO);

function makeUser(overrides = {}) {
  return {
    id: 'usr_1',
    code: 'U100001',
    totalApprovedSpend: 0,
    vipTier: 'bronze',
    customCashbackPercent: null,
    personalBoost: {
      configuredBoostPercent: 10,
      maxOrders: 3,
      enabled: true,
      showBadge: false,
      cycleId: 'pb_cycle_1',
      startedAt: START_ISO,
      endedAt: null,
      updatedAt: START_ISO
    },
    ...overrides
  };
}

function run() {
  console.log('=== STAGE 1: PERSONAL BOOST DOMAIN POLICY UNIT TESTS ===');

  // 1. Default showBadge is false
  const cfgDefault = policy.normalizePersonalBoostConfig({ personalBoostPercent: 10, personalBoostEnabled: true });
  assert.strictEqual(cfgDefault.showBadge, false, 'showBadge must default to false');
  assert.strictEqual(cfgDefault.configuredBoostPercent, 10);

  // 2. B01, B02, B03: Bronze 70% + 10/20/30% = 80/90/100%
  for (const [boost, expected] of [[10, 80], [20, 90], [30, 100]]) {
    const u = makeUser({ personalBoost: { ...makeUser().personalBoost, configuredBoostPercent: boost } });
    const res = policy.resolveOrderCashbackPolicy({
      ...deps,
      user: u,
      settings: PROD_VIP_SETTINGS,
      orders: [],
      grossCommission: 10000,
      status: 'pending',
      purchaseTime: START_MS + 60000,
      triggerEvent: 'create'
    });
    assert.strictEqual(res.boostGranted, true);
    assert.strictEqual(res.baseCashbackRate, 70);
    assert.strictEqual(res.personalBoostPercent, boost);
    assert.strictEqual(res.cashbackRate, expected);
    const split = calculateCommissionSplit(10000, res.cashbackRate, 10);
    assert.strictEqual(split.netCommission, 9000);
    assert.strictEqual(split.userCashbackAmount, Math.round(9000 * expected / 100));
    assert.strictEqual(split.adminShareAmount, 9000 - split.userCashbackAmount);
  }
  console.log('  PASS: B01-B03 Bronze 70% + 10/20/30% -> 80/90/100%');

  // 3. B12 & B39: Custom override 85% takes precedence over Boost +10%, displayRate = 85, personalBoostPublic = null
  const customUser = makeUser({ customCashbackPercent: 85 });
  const customSummary = policy.getPersonalBoostSummary(
    { ...customUser, personalBoost: { ...customUser.personalBoost, showBadge: true } },
    PROD_VIP_SETTINGS,
    [],
    deps
  );
  assert.strictEqual(customSummary.displayRate, 85);
  assert.strictEqual(customSummary.customOverrideRate, 85);
  assert.strictEqual(customSummary.appliedBoostPercent, 0);
  assert.strictEqual(customSummary.effectiveOrderRate, 85);
  assert.strictEqual(customSummary.personalBoostPublic, null);
  const customOrderPol = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: customUser,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 10000,
    status: 'pending',
    purchaseTime: START_MS + 1000,
    triggerEvent: 'create'
  });
  assert.strictEqual(customOrderPol.boostGranted, false);
  assert.strictEqual(customOrderPol.cashbackRate, 85);
  assert.strictEqual(customOrderPol.personalBoostCycleId, null);
  console.log('  PASS: B12 & B39 Custom override 85% suppresses boost & keeps displayRate=85');

  // 4. B18 & B26: Silver 72% + 10% = 82%; Diamond 80% + configured 25% -> applied 20% (capped 100%)
  const silverUser = makeUser({ totalApprovedSpend: 6000000, vipTier: 'silver' });
  const silverPol = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: silverUser,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 10000,
    status: 'pending',
    purchaseTime: START_MS,
    triggerEvent: 'create'
  });
  assert.strictEqual(silverPol.baseCashbackRate, 72);
  assert.strictEqual(silverPol.personalBoostPercent, 10);
  assert.strictEqual(silverPol.cashbackRate, 82);

  const diamondUser = makeUser({
    totalApprovedSpend: 25000000,
    vipTier: 'diamond',
    personalBoost: { ...makeUser().personalBoost, configuredBoostPercent: 25, showBadge: true }
  });
  const diamondSum = policy.getPersonalBoostSummary(diamondUser, PROD_VIP_SETTINGS, [], deps);
  assert.strictEqual(diamondSum.standardTierRate, 80);
  assert.strictEqual(diamondSum.configuredBoostPercent, 25);
  assert.strictEqual(diamondSum.appliedBoostPercent, 20);
  assert.strictEqual(diamondSum.effectiveOrderRate, 100);
  assert.strictEqual(diamondSum.isCappedByMaxRate, true);
  assert.strictEqual(diamondSum.personalBoostPublic.appliedBoostPercent, 20);
  console.log('  PASS: B18 & B26 VIP Silver 72%+10%=82% and Diamond 80%+25% capped to applied +20%=100%');

  // 5. Anti-retroactive purchaseTime Gate (before start, missing, exact start, invalid string, admin exception)
  const u1 = makeUser();
  assert.strictEqual(
    policy.resolveOrderCashbackPolicy({ ...deps, user: u1, settings: PROD_VIP_SETTINGS, orders: [], grossCommission: 10000, status: 'pending', purchaseTime: START_MS - 1, triggerEvent: 'create' }).reason,
    'purchase_before_cycle_start'
  );
  assert.strictEqual(
    policy.resolveOrderCashbackPolicy({ ...deps, user: u1, settings: PROD_VIP_SETTINGS, orders: [], grossCommission: 10000, status: 'pending', purchaseTime: null, triggerEvent: 'create' }).reason,
    'missing_purchase_time'
  );
  assert.strictEqual(
    policy.resolveOrderCashbackPolicy({ ...deps, user: u1, settings: PROD_VIP_SETTINGS, orders: [], grossCommission: 10000, status: 'pending', purchaseTime: 'not-a-date', triggerEvent: 'create' }).reason,
    'missing_purchase_time'
  );
  // Exact start time (VN naive string matching START_ISO = 2026-12-15 08:00:00+07:00)
  const exactRes = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: u1,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 10000,
    status: 'pending',
    purchaseTime: '2026-12-15 08:00:00',
    triggerEvent: 'create'
  });
  assert.strictEqual(exactRes.boostGranted, true, 'Exact cycle start time must be eligible');
  // Optional seconds on AccessTrade CSV (2026-12-15 08:00)
  assert.strictEqual(parseAccessTradeTimestamp('2026-12-15 08:00'), START_MS);
  const parsedCsv = csvImport.parse(
    'Thời gian mua,Transaction ID,Mã đơn,Advertiser,Mã sản phẩm,Mã danh mục,Sản phẩm,Đường dẫn sản phẩm,Số lượng,Trạng thái,Giá trị,Hoa hồng,UTM Source\n' +
    '2026-12-15 08:00,tx1,ORD1,tiktok_cps,p1,bonus,SP1,,1,Chờ duyệt,10000,5000,U100001\n',
    'Report_conversions.csv'
  );
  assert.strictEqual(parsedCsv.rows[0].purchaseTime, START_MS, 'csvImport parseSalesTime must parse YYYY-MM-DD HH:mm as UTC+7');

  // Admin exception bypasses purchaseTime Gate while respecting quota & 100% cap
  const excRes = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: u1,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 10000,
    status: 'pending',
    purchaseTime: null,
    triggerEvent: 'first_user_attribution',
    allowBoostException: true
  });
  assert.strictEqual(excRes.boostGranted, true);
  assert.strictEqual(excRes.reason, 'admin_exception_granted');
  console.log('  PASS: Anti-retroactive purchaseTime Gate, UTC+7 parsing & Admin exception');

  // 6. B30: Non-eligible trigger event ('update') never grants retroactively
  const updateRes = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: u1,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 10000,
    status: 'pending',
    purchaseTime: START_MS + 1000,
    triggerEvent: 'update'
  });
  assert.strictEqual(updateRes.boostGranted, false);
  assert.strictEqual(updateRes.reason, 'not_eligible_event');

  // Zero commission never consumes slot
  const zeroRes = policy.resolveOrderCashbackPolicy({
    ...deps,
    user: u1,
    settings: PROD_VIP_SETTINGS,
    orders: [],
    grossCommission: 0,
    status: 'pending',
    purchaseTime: START_MS + 1000,
    triggerEvent: 'create'
  });
  assert.strictEqual(zeroRes.boostGranted, false);
  assert.strictEqual(zeroRes.reason, 'zero_commission');

  // Kill-switch immediately disables boost & hides public badge
  const ksSum = policy.getPersonalBoostSummary(
    { ...u1, personalBoost: { ...u1.personalBoost, showBadge: true } },
    { ...PROD_VIP_SETTINGS, personalBoostFeatureEnabled: false },
    [],
    deps
  );
  assert.strictEqual(ksSum.status, 'disabled');
  assert.strictEqual(ksSum.appliedBoostPercent, 0);
  assert.strictEqual(ksSum.personalBoostPublic, null);
  console.log('  PASS: B30 non-retroactive event guard, zero-commission guard, kill-switch');

  // 7. Slot counting: pending & approved occupy; cancelled & claimRejected release; overflow detected
  const ordersPool = [
    { orderSn: 'O1', userId: 'usr_1', status: 'approved', personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' },
    { orderSn: 'O2', userId: 'usr_1', status: 'pending', personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' },
    { orderSn: 'O3', userId: 'usr_1', status: 'cancelled', personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' },
    { orderSn: 'O4', userId: 'usr_1', status: 'pending', claimRejected: true, personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' },
    { orderSn: 'O5', userId: 'usr_1', status: 'approved', personalBoostPercent: 10, personalBoostCycleId: 'pb_old_cycle' }
  ];
  const usageMap = policy.buildPersonalBoostUsageMap(ordersPool);
  assert.strictEqual(policy.countPersonalBoostUsedOrders(usageMap, 'usr_1', 'pb_cycle_1'), 2);
  assert.strictEqual(policy.countPersonalBoostUsedOrders(ordersPool, 'usr_1', 'pb_cycle_1'), 2);

  // Overflow: 4 active orders on maxOrders=3
  const overflowOrders = [
    ...ordersPool,
    { orderSn: 'O6', userId: 'usr_1', status: 'pending', personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' },
    { orderSn: 'O7', userId: 'usr_1', status: 'approved', personalBoostPercent: 10, personalBoostCycleId: 'pb_cycle_1' }
  ];
  const ovSum = policy.getPersonalBoostSummary(
    { ...u1, personalBoost: { ...u1.personalBoost, showBadge: true } },
    PROD_VIP_SETTINGS,
    overflowOrders,
    deps
  );
  assert.strictEqual(ovSum.status, 'overflow');
  assert.strictEqual(ovSum.usedOrders, 4);
  assert.strictEqual(ovSum.remainingOrders, 0);
  assert.strictEqual(ovSum.overflowCount, 1);
  assert.strictEqual(ovSum.personalBoostPublic.status, 'exhausted');
  assert.strictEqual(ovSum.personalBoostPublic.usedOrders, 3, 'Public badge must clamp usedOrders to maxOrders');
  assert.throws(
    () => policy.assertPersonalBoostQuotaInvariant({ users: [u1], orders: overflowOrders }, new Set(['usr_1:pb_cycle_1'])),
    (err) => err.code === 'PERSONAL_BOOST_QUOTA_EXCEEDED'
  );
  // Invariant guard MUST NOT throw if key is not in newlyGrantedSlotKeys (re-open overflow)
  policy.assertPersonalBoostQuotaInvariant({ users: [u1], orders: overflowOrders }, new Set());
  console.log('  PASS: Slot occupancy, claimRejected release, overflow clamping & invariant guard');

  // 8. B28 & B36: prepareOrderedBatchEvents deduplicates multi-event orders & sorts deterministically
  const batchInput = [
    { orderSn: 'ORD_LATE', platform: 'shopee', status: 'pending', purchaseTime: START_MS + 5000, eventTime: START_MS + 5000, totalCommission: 10000, orderAmount: 100000 },
    // Same order with stale event AFTER newer cancelled event
    { orderSn: 'ORD_MULTI', platform: 'tiktok', status: 'cancelled', purchaseTime: START_MS + 1000, eventTime: START_MS + 3000, totalCommission: 0, orderAmount: 100000 },
    { orderSn: 'ORD_MULTI', platform: 'tiktok', status: 'pending', purchaseTime: START_MS + 1000, eventTime: START_MS + 1500, totalCommission: 10000, orderAmount: 100000 },
    // Same orderSn on different platform must remain distinct!
    { orderSn: 'ORD_MULTI', platform: 'shopee', status: 'pending', purchaseTime: START_MS + 2000, eventTime: START_MS + 2000, totalCommission: 10000, orderAmount: 100000 },
    { orderSn: 'ORD_EARLY', platform: 'shopee', status: 'pending', purchaseTime: START_MS + 500, eventTime: START_MS + 500, totalCommission: 10000, orderAmount: 100000 }
  ];
  const ordered = policy.prepareOrderedBatchEvents(batchInput);
  assert.strictEqual(ordered.length, 4, 'Multi-event tiktok:ORD_MULTI collapsed to 1; shopee:ORD_MULTI preserved');
  assert.strictEqual(ordered[0].orderSn, 'ORD_MULTI');
  assert.strictEqual(ordered[0].platform, 'tiktok');
  assert.strictEqual(ordered[0].status, 'cancelled', 'Cancelled order goes first & stale pending does not overwrite');
  assert.strictEqual(ordered[1].orderSn, 'ORD_EARLY', 'Earliest purchaseTime goes first among active');
  assert.strictEqual(ordered[2].orderSn, 'ORD_MULTI');
  assert.strictEqual(ordered[2].platform, 'shopee');
  assert.strictEqual(ordered[3].orderSn, 'ORD_LATE');
  console.log('  PASS: B28 & B36 Batch multi-event dedup, stale guard & deterministic sort');

  // 9. Property-based invariants across matrix of tiers, boosts, custom overrides, limits, commissions
  const spends = [0, 5000000, 10000000, 20000000];
  const boosts = [0.5, 1, 5, 10, 20, 25, 30];
  const customs = [null, 0, 50, 85, 100];
  const limits = [null, 1, 2, 3, 5, 10];
  const grosses = [0, 1, 7, 99, 990, 10001, 123456, 9999999];
  let checked = 0;
  for (const spend of spends) {
    for (const boost of boosts) {
      for (const custom of customs) {
        for (const maxOrders of limits) {
          const u = makeUser({
            totalApprovedSpend: spend,
            customCashbackPercent: custom,
            personalBoost: {
              configuredBoostPercent: boost,
              maxOrders,
              enabled: true,
              showBadge: false,
              cycleId: 'pb_prop',
              startedAt: START_ISO
            }
          });
          const pol = policy.resolveOrderCashbackPolicy({
            ...deps,
            user: u,
            settings: PROD_VIP_SETTINGS,
            orders: [],
            grossCommission: grosses[checked % grosses.length],
            status: 'pending',
            purchaseTime: START_MS + 1000,
            triggerEvent: 'create'
          });
          assert.ok(pol.cashbackRate >= 0 && pol.cashbackRate <= 100, 'Effective rate must stay in [0, 100]');
          assert.ok(pol.personalBoostPercent >= 0 && pol.personalBoostPercent <= 100);
          if (custom !== null) {
            assert.strictEqual(pol.cashbackRate, custom, 'Custom override must never add boost');
            assert.strictEqual(pol.boostGranted, false);
          }
          if (grosses[checked % grosses.length] === 0) {
            assert.strictEqual(pol.boostGranted, false, 'Zero gross must never grant boost');
          }
          const split = calculateCommissionSplit(grosses[checked % grosses.length], pol.cashbackRate, 10);
          assert.ok(split.userCashbackAmount >= 0 && split.userCashbackAmount <= split.netCommission);
          assert.strictEqual(split.userCashbackAmount + split.adminShareAmount, split.netCommission);
          checked++;
        }
      }
    }
  }
  console.log(`  PASS: Property-based invariant matrix (${checked} combinations verified)`);
  console.log('\n🎉 STAGE 1 UNIT TESTS PASSED 100%!');
}

run();
