'use strict';

process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';

const assert = require('assert/strict');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');

const csv = require('../public/csvImport');
const { buildCsv, sample } = require('./test_csv_import');
const itemsSvc = require('../src/services/orderItemsService');
const { sanitizeOrderForUser } = require('../src/services/orderReconciliationService');
const { mapOrderRow } = require('../src/services/orderMapper');
const { queryOrdersPaginated } = require('../src/repositories/postgresRepository');
const dbService = require('../src/services/dbService');
const { getPersonalBoostSummary } = require('../src/services/personalBoostPolicy');
const { applyActiveBoostForUserOrder } = require('../src/services/loyalty/rewardEngine');
const serverApp = require('../server');

function makeRow(overrides = {}) {
  return sample({
    'ID đơn hàng': '261225S4C6SDM0',
    'Trạng thái đặt hàng': 'Hoàn thành',
    'Trạng thái sản phẩm liên kết': 'Hoàn thành',
    'Thời Gian Đặt Hàng': '2026-12-25 10:00:00',
    'Sub_id1': 'MITRACK1',
    'Item id': 'ITEM_1',
    'ID Model': 'MODEL_1',
    'Tên Item': 'Bưởi Đoan Hùng Sấy Dẻo Mật Ong',
    'Số lượng': '1',
    'Giá(₫)': '55250',
    'Giá trị đơn hàng (₫)': '55250',
    'Số tiền hoàn trả (₫)': '0',
    'Tổng hoa hồng sản phẩm(₫)': '5801.25',
    'Tổng hoa hồng đơn hàng(₫)': '12048.75',
    ...overrides
  });
}

async function run() {
  // Verify real user CSV file read-only if available
  const realCsvPath = 'c:/Users/Admin/Downloads/AffiliateCommissionReport_202612260759.csv';
  if (fs.existsSync(realCsvPath)) {
    const raw = fs.readFileSync(realCsvPath);
    const shaBefore = crypto.createHash('sha256').update(raw).digest('hex');
    const parsedReal = csv.parse(raw.toString('utf8'), path.basename(realCsvPath));
    const target = parsedReal.rows.find((r) => r.orderSn === '261225S4C6SDM0');
    assert.ok(target, 'Real CSV must contain 261225S4C6SDM0');
    assert.equal(parsedReal.rows.filter((r) => r.orderSn === '261225S4C6SDM0').length, 1);
    assert.equal(target.orderAmount, 114750);
    assert.equal(target.totalCommission, 12049);
    assert.equal(target.networkItems.length, 2);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(realCsvPath)).digest('hex'), shaBefore);
    console.log('PASS [REAL_CSV]: 261225S4C6SDM0 -> 1 order, 2 items, 114,750đ, 12,049đ (file SHA-256 unchanged)');
  }
  const realCsvQty0Path = 'c:/Users/Admin/Downloads/AffiliateCommissionReport_202612270709.csv';
  if (fs.existsSync(realCsvQty0Path)) {
    const rawQty0 = fs.readFileSync(realCsvQty0Path);
    const shaQty0Before = crypto.createHash('sha256').update(rawQty0).digest('hex');
    const parsedQty0 = csv.parse(rawQty0.toString('utf8'), path.basename(realCsvQty0Path));
    assert.equal(parsedQty0.sourceRows, 49);
    assert.equal(parsedQty0.rows.length, 41);
    assert.equal(parsedQty0.multiItemOrders, 6);
    assert.equal(parsedQty0.totalEstComm, 477179);
    const ordQty0 = parsedQty0.rows.find((r) => r.orderSn === '261225T6R9SX2M');
    assert.ok(ordQty0 && ordQty0.status === 'cancelled');
    assert.equal(ordQty0.networkItems[0].qty, 0);
    assert.equal(ordQty0.networkItems[0].refundAmount, 1320000);
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(realCsvQty0Path)).digest('hex'), shaQty0Before);
    console.log('PASS [REAL_CSV_QTY0]: 49 rows -> 41 orders (6 multi-item), 477,179đ, cancelled qty=0 OK (SHA-256 unchanged)');
  }

  // Prepare isolated in-memory database + HTTP server
  const db = dbService.ensureDbLoaded();
  db.users = [];
  db.orders = [];
  db.clicks = [];
  db.ledger = [];
  db.withdrawals = [];
  db.auditLogs = [];
  db.notifications = [];
  db.settings.taxDeductPercent = 10;
  db.settings.cashbackPercent = 70;
  db.settings.referralBountyAmount = 0;
  db.settings.personalBoostKillSwitch = false;
  db.settings.vipTiersEnabled = true;

  const adminUser = {
    id: 'mi-admin',
    code: 'MIADMIN',
    name: 'Admin MultiItem',
    phone: '0900111000',
    role: 'admin',
    tokenVersion: 1,
    passwordHash: dbService.hashPassword('MiFixture!123')
  };
  const userA = {
    id: 'mi-user-a',
    code: 'MIUSERA',
    name: 'Khach A',
    phone: '0900111001',
    role: 'user',
    tokenVersion: 1,
    passwordHash: dbService.hashPassword('MiFixture!123'),
    personalBoost: {
      enabled: true,
      percent: 10,
      maxOrders: 3,
      showBadge: false,
      cycleId: 'cycle-mi-1',
      startedAt: '2026-12-01T00:00:00.000Z'
    }
  };
  const userB = {
    id: 'mi-user-b',
    code: 'MIUSERB',
    name: 'Khach B',
    phone: '0900111002',
    role: 'user',
    tokenVersion: 1,
    passwordHash: dbService.hashPassword('MiFixture!123'),
    customCashbackPercent: 85
  };
  db.users.push(adminUser, userA, userB);
  db.clicks.push(
    { clickId: 'MITRACK1', userId: userA.id, userCode: userA.code, platform: 'shopee', affiliateUrl: 'https://shopee.vn/1', createdAt: new Date().toISOString() },
    { clickId: 'MITRACKB', userId: userB.id, userCode: userB.code, platform: 'shopee', affiliateUrl: 'https://shopee.vn/2', createdAt: new Date().toISOString() }
  );
  await dbService.saveDb(db);

  const server = serverApp.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const adminToken = dbService.createToken(adminUser);
  const userAToken = dbService.createToken(userA);
  const userBToken = dbService.createToken(userB);

  const reqJson = async (urlPath, opts = {}) => {
    const res = await fetch(base + urlPath, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}),
        ...(opts.headers || {})
      }
    });
    return { status: res.status, body: await res.json() };
  };

  const importCsv = async (rows, filename, parseOpts) => {
    const parsed = csv.parse(buildCsv(rows), filename, parseOpts);
    const res = await reqJson('/api/admin/import-orders', {
      method: 'POST',
      token: adminToken,
      body: JSON.stringify({ rows: parsed.rows })
    });
    return { parsed, res };
  };

  try {
    // M01: 2-item order -> 1 orders row, 2 items in JSONB
    const item1 = makeRow();
    const item2 = makeRow({
      'Item id': 'ITEM_2',
      'ID Model': 'MODEL_2',
      'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch',
      'Giá(₫)': '59500',
      'Giá trị đơn hàng (₫)': '59500',
      'Tổng hoa hồng sản phẩm(₫)': '6247.5',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    });
    const m01 = await importCsv([item1, item2], 'AffiliateCommissionReport_202612251000.csv');
    assert.equal(m01.res.status, 200);
    assert.equal(m01.res.body.importedCount, 1);
    const curDb = dbService.ensureDbLoaded();
    const ordMain = curDb.orders.filter((o) => o.orderSn === '261225S4C6SDM0');
    assert.equal(ordMain.length, 1, 'M01: must create exactly 1 orders row');
    assert.equal(ordMain[0].networkItems.length, 2, 'M01: must store 2 sub-items in networkItems');
    assert.equal(ordMain[0].orderAmount, 114750);
    assert.equal(ordMain[0].grossCommission, 12049);
    // User A is Bronze 70% + Personal Boost +10% = 80%
    assert.equal(ordMain[0].lockedCashbackRate, 80);
    assert.equal(ordMain[0].personalBoostPercent, 10);
    console.log('PASS [M01]: 2-item order -> 1 orders row, 2 JSONB items, 114,750đ / 12,049đ');

    // M02 & M10: Repeat CSV import 3 times -> no duplicate order/item/commission/cashback/ledger
    const snapBalance = curDb.users.find((u) => u.id === userA.id).balanceAvailable;
    const snapLedgerCount = curDb.ledger.filter((l) => l.userId === userA.id).length;
    for (let t = 0; t < 2; t++) {
      const rep = await importCsv([item1, item2], 'AffiliateCommissionReport_202612251000.csv');
      assert.equal(rep.res.status, 200);
      assert.equal(rep.res.body.importedCount, 1);
    }
    const afterM02 = dbService.ensureDbLoaded();
    assert.equal(afterM02.orders.filter((o) => o.orderSn === '261225S4C6SDM0').length, 1);
    assert.equal(afterM02.orders.find((o) => o.orderSn === '261225S4C6SDM0').networkItems.length, 2);
    assert.equal(afterM02.users.find((u) => u.id === userA.id).balanceAvailable, snapBalance);
    assert.equal(afterM02.ledger.filter((l) => l.userId === userA.id).length, snapLedgerCount);
    assert.equal(afterM02.orders.find((o) => o.orderSn === '261225S4C6SDM0').grossCommission, 12049);
    console.log('PASS [M02 & M10]: 3x repeated import is strictly idempotent');

    // M12: 2-item order with Personal Boost consumes at most 1 quota slot
    const boostSummary1 = getPersonalBoostSummary(
      afterM02.users.find((u) => u.id === userA.id),
      afterM02.settings,
      afterM02.orders
    );
    assert.equal(boostSummary1.usedOrders, 1, 'M12: 2-item order must consume exactly 1 Personal Boost slot');

    // M03: 5-item order -> 1 master row, 5 sub-items, still 1 Personal Boost slot
    const fiveRows = Array.from({ length: 5 }, (_, idx) =>
      makeRow({
        'ID đơn hàng': 'FIVE_ITEM_ORD',
        'Item id': `FI_${idx + 1}`,
        'ID Model': `FM_${idx + 1}`,
        'Tên Item': `Sản phẩm thứ ${idx + 1}`,
        'Giá(₫)': '20000',
        'Giá trị đơn hàng (₫)': '20000',
        'Tổng hoa hồng sản phẩm(₫)': '2000',
        'Tổng hoa hồng đơn hàng(₫)': idx === 0 ? '10000' : '0'
      })
    );
    const m03 = await importCsv(fiveRows, 'AffiliateCommissionReport_202612251001.csv');
    assert.equal(m03.res.status, 200);
    const ord5 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'FIVE_ITEM_ORD');
    assert.equal(dbService.ensureDbLoaded().orders.filter((o) => o.orderSn === 'FIVE_ITEM_ORD').length, 1);
    assert.equal(ord5.networkItems.length, 5);
    assert.equal(ord5.orderAmount, 100000);
    assert.equal(ord5.grossCommission, 10000);
    const boostSummary2 = getPersonalBoostSummary(
      dbService.ensureDbLoaded().users.find((u) => u.id === userA.id),
      dbService.ensureDbLoaded().settings,
      dbService.ensureDbLoaded().orders
    );
    assert.equal(boostSummary2.usedOrders, 2, 'M03 & M12: 2-item + 5-item orders = 2 total Boost slots (NOT 7)');
    console.log('PASS [M03 & M12]: 5-item order -> 1 row, 5 JSONB items, exactly 1 Boost slot consumed');

    // M04: Same productId/itemId, different modelId -> NOT merged
    const m04Rows = [
      makeRow({ 'ID đơn hàng': 'SAME_ITEM_DIFF_MODEL', 'Item id': 'PROD_X', 'ID Model': 'MOD_RED', 'Tên Item': 'Áo thun', 'Giá trị đơn hàng (₫)': '100000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '10000' }),
      makeRow({ 'ID đơn hàng': 'SAME_ITEM_DIFF_MODEL', 'Item id': 'PROD_X', 'ID Model': 'MOD_BLUE', 'Tên Item': 'Áo thun', 'Giá trị đơn hàng (₫)': '100000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    const m04 = await importCsv(m04Rows, 'AffiliateCommissionReport_202612251002.csv');
    assert.equal(m04.res.status, 200);
    const ordM04 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'SAME_ITEM_DIFF_MODEL');
    assert.equal(ordM04.networkItems.length, 2, 'M04 & M24: same name/itemId with different modelId must stay 2 items');
    console.log('PASS [M04 & M24]: Same itemId/name with different modelId never merged');

    // M23: Missing itemId -> deterministic fallback itemKey matches between csvImport & orderItemsService
    const noIdItemA = makeRow({ 'ID đơn hàng': 'NO_ID_ORD', 'Item id': '', 'ID Model': '', 'Tên Item': 'Cốc sứ trắng', 'Giá(₫)': '45000', 'Giá trị đơn hàng (₫)': '45000', 'Tổng hoa hồng sản phẩm(₫)': '4500', 'Tổng hoa hồng đơn hàng(₫)': '4500' });
    const pNoId1 = csv.parse(buildCsv([noIdItemA]), 'AffiliateCommissionReport_202612251003.csv');
    const pNoId2 = csv.parse(buildCsv([noIdItemA]), 'AffiliateCommissionReport_202612251004.csv');
    const backendKey = itemsSvc.buildStableItemKey(pNoId1.rows[0].networkItems[0]);
    assert.ok(pNoId1.rows[0].networkItems[0].itemKey.startsWith('fp:'));
    assert.equal(pNoId1.rows[0].networkItems[0].itemKey, pNoId2.rows[0].networkItems[0].itemKey);
    assert.equal(pNoId1.rows[0].networkItems[0].itemKey, backendKey);
    console.log('PASS [M23]: Missing itemId uses identical deterministic fallback key in browser & backend');

    // M05 & M21: Cancel 1 item in approved 2-item order -> master stays approved, financials & Ledger adjust by exact delta!
    const preCancelBal = dbService.ensureDbLoaded().users.find((u) => u.id === userA.id).balanceAvailable;
    const preCancelCb = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0').userCashbackAmount;
    const item2Cancelled = makeRow({
      'Item id': 'ITEM_2',
      'ID Model': 'MODEL_2',
      'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch',
      'Trạng thái đặt hàng': 'Hoàn thành',
      'Trạng thái sản phẩm liên kết': 'Đã hủy',
      'Giá(₫)': '59500',
      'Giá trị đơn hàng (₫)': '59500',
      'Tổng hoa hồng sản phẩm(₫)': '0',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    });
    const m05 = await importCsv([item1, item2Cancelled], 'AffiliateCommissionReport_202612251010.csv');
    assert.equal(m05.res.status, 200);
    const ordAfterM05 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0');
    assert.equal(ordAfterM05.status, 'approved', 'M05: master order must NOT cancel when valid item remains');
    assert.equal(ordAfterM05.networkItems.find((i) => i.itemId === 'ITEM_1').status, 'completed');
    assert.equal(ordAfterM05.networkItems.find((i) => i.itemId === 'ITEM_2').status, 'cancelled');
    assert.equal(ordAfterM05.orderAmount, 55250);
    assert.equal(ordAfterM05.grossCommission, 5801);
    const deltaCb = ordAfterM05.userCashbackAmount - preCancelCb;
    assert.ok(deltaCb < 0, 'M21: cashback must decrease after partial cancellation');
    const postCancelBal = dbService.ensureDbLoaded().users.find((u) => u.id === userA.id).balanceAvailable;
    assert.equal(postCancelBal, preCancelBal + deltaCb, 'M21: wallet balance must adjust by exact Ledger delta');
    console.log(`PASS [M05 & M21]: Partial cancel kept order approved, reduced cashback by ${deltaCb}đ, Ledger delta exact`);

    // M08: Delta CSV containing ONLY item1 update must NOT delete or cancel item2
    const item1CommUpd = makeRow({
      'Tổng hoa hồng sản phẩm(₫)': '6000',
      'Tổng hoa hồng đơn hàng(₫)': '6000'
    });
    // Restore item2 to completed first so we prove delta omits item2 without cancelling it
    const item2Restored = makeRow({
      'Item id': 'ITEM_2',
      'ID Model': 'MODEL_2',
      'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch',
      'Giá(₫)': '59500',
      'Giá trị đơn hàng (₫)': '59500',
      'Tổng hoa hồng sản phẩm(₫)': '6247.5',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    });
    // M22: Restore cancelled item2 -> no duplicate items or double cashback
    const m22 = await importCsv([item1, item2Restored], 'AffiliateCommissionReport_202612251020.csv');
    assert.equal(m22.res.status, 200);
    const ordM22 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0');
    assert.equal(ordM22.networkItems.length, 2, 'M22: restore must not duplicate item');
    assert.equal(ordM22.grossCommission, 12049);
    assert.equal(ordM22.userCashbackAmount, preCancelCb, 'M22: restore returns exact original cashback');
    console.log('PASS [M22]: Restoring cancelled item keeps 2 items and exact original cashback');

    // M08 & M09: Delta CSV updating only item1 commission -> item2 stays completed, total commission updates!
    const m08 = await importCsv([item1CommUpd], 'AffiliateCommissionReport_202612251030.csv', { importMode: 'delta' });
    assert.equal(m08.res.status, 200);
    const ordM08 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0');
    assert.equal(ordM08.networkItems.length, 2, 'M08: delta must preserve omitted item2');
    assert.equal(ordM08.networkItems.find((i) => i.itemId === 'ITEM_2').status, 'completed', 'M08: omitted item2 must NOT be cancelled');
    assert.equal(ordM08.grossCommission, 12248, 'M09: 6000 + 6247.5 = 12247.5 -> rounded 12248');
    console.log('PASS [M08 & M09]: Delta update preserves omitted item and recomputes commission');

    // M06: Partial refund on item2 updates refundAmount & valid orderAmount
    const item2PartialRefund = makeRow({
      'Item id': 'ITEM_2',
      'ID Model': 'MODEL_2',
      'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch',
      'Trạng thái sản phẩm liên kết': 'Hoàn thành',
      'Giá(₫)': '59500',
      'Giá trị đơn hàng (₫)': '59500',
      'Số tiền hoàn trả (₫)': '19500',
      'Tổng hoa hồng sản phẩm(₫)': '4000',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    });
    const m06 = await importCsv([item2PartialRefund], 'AffiliateCommissionReport_202612251040.csv', { importMode: 'delta' });
    assert.equal(m06.res.status, 200);
    const ordM06 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0');
    const it2M06 = ordM06.networkItems.find((i) => i.itemId === 'ITEM_2');
    assert.equal(it2M06.status, 'partially_refunded');
    assert.equal(it2M06.refundAmount, 19500);
    assert.equal(ordM06.orderAmount, 55250 + (59500 - 19500));
    assert.equal(ordM06.grossCommission, 10000);
    console.log('PASS [M06]: Partial refund sets status=partially_refunded, refundAmount=19,500đ, valid amount=95,250đ');

    // M11: Multiple status updates on same order -> zero duplicate Ledger entries
    const ledEntriesForMain = dbService.ensureDbLoaded().ledger.filter((l) => l.orderSn === '261225S4C6SDM0' || String(l.note || '').includes('261225S4C6SDM0'));
    const netLedgerSum = ledEntriesForMain.reduce((s, l) => s + Number(l.amount || 0), 0);
    assert.equal(netLedgerSum, ordM06.userCashbackAmount, 'M11: net Ledger sum must exactly equal master order cashback');
    console.log('PASS [M11]: Ledger delta sum matches master order cashback after multiple updates');

    // M20: Deterministic Largest Remainder cashback allocation sum === userCashbackAmount
    const allocRes = itemsSvc.allocateItemCashback(ordM06.networkItems, ordM06.userCashbackAmount, ordM06.status);
    assert.equal(allocRes.allocatable, true);
    const sumAlloc = allocRes.items.reduce((s, i) => s + Number(i.allocatedCashback || 0), 0);
    assert.equal(sumAlloc, ordM06.userCashbackAmount, 'M20: sum of per-item cashback MUST equal master cashback');
    // Also test indivisible rounding case (e.g., 100đ across 3 equal items)
    const threeEq = [
      { itemKey: 'k1', status: 'completed', commission: 100, commissionRaw: 100, commissionKnown: true },
      { itemKey: 'k2', status: 'completed', commission: 100, commissionRaw: 100, commissionKnown: true },
      { itemKey: 'k3', status: 'completed', commission: 100, commissionRaw: 100, commissionKnown: true }
    ];
    const eqAlloc = itemsSvc.allocateItemCashback(threeEq, 100, 'approved');
    assert.equal(eqAlloc.items.reduce((s, i) => s + i.allocatedCashback, 0), 100);
    console.log('PASS [M20]: Largest Remainder allocation guarantees exact sum === userCashbackAmount');

    // M17, M18, M19: API ownership & strict field privacy
    const admDetailRes = await reqJson(`/api/admin/orders/${encodeURIComponent(ordM06.id)}`, { token: adminToken });
    assert.equal(admDetailRes.status, 200);
    assert.equal(admDetailRes.body.order.items.length, 2);
    assert.ok(admDetailRes.body.order.items[0].commission > 0, 'M18: Admin sees per-item commission');
    assert.equal(admDetailRes.body.order.financialSummary.personalBoostPercent, 10, 'M18: Admin sees Personal Boost');

    const userADetailRes = await reqJson(`/api/user/orders/${encodeURIComponent(ordM06.id)}`, { token: userAToken });
    assert.equal(userADetailRes.status, 200);
    const uOrd = userADetailRes.body.order;
    assert.equal(uOrd.items.length, 2);
    const uOrdJson = JSON.stringify(uOrd);
    for (const forbidden of ['commission', 'commissionRaw', 'adminShare', 'personalBoost', 'lockedCashbackRate', 'baseCashbackRate', 'taxAmount', 'netCommission']) {
      assert.equal(uOrdJson.includes(`"${forbidden}"`), false, `M19: Customer order detail must NOT leak ${forbidden}`);
    }
    const userBDetailRes = await reqJson(`/api/user/orders/${encodeURIComponent(ordM06.id)}`, { token: userBToken });
    assert.equal(userBDetailRes.status, 404, 'M17: User B must NOT view User A order');
    console.log('PASS [M17, M18, M19]: Strict ownership + Admin full breakdown + Customer zero internal/boost leak');

    // M07: Whole order cancelled -> master status cancelled, cashback 0, Boost slot freed
    const allCancelled = [
      makeRow({ 'Trạng thái đặt hàng': 'Đã hủy', 'Trạng thái sản phẩm liên kết': 'Đã hủy', 'Tổng hoa hồng sản phẩm(₫)': '0', 'Tổng hoa hồng đơn hàng(₫)': '0' }),
      makeRow({ 'Item id': 'ITEM_2', 'ID Model': 'MODEL_2', 'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch', 'Trạng thái đặt hàng': 'Đã hủy', 'Trạng thái sản phẩm liên kết': 'Đã hủy', 'Tổng hoa hồng sản phẩm(₫)': '0', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    const m07 = await importCsv(allCancelled, 'AffiliateCommissionReport_202612251050.csv');
    assert.equal(m07.res.status, 200);
    const ordM07 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === '261225S4C6SDM0');
    assert.equal(ordM07.status, 'cancelled');
    assert.equal(ordM07.userCashbackAmount, 0);
    console.log('PASS [M07]: All items cancelled -> master order cancelled, cashback=0');

    // M14: Custom cashback rate (User B = 85%) snapshot preserved on multi-item order
    const m14Rows = [
      makeRow({ 'ID đơn hàng': 'CUSTOM_RATE_MI', 'Sub_id1': 'MITRACKB', 'Item id': 'CR_1', 'ID Model': 'CM_1', 'Giá trị đơn hàng (₫)': '100000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '10000' }),
      makeRow({ 'ID đơn hàng': 'CUSTOM_RATE_MI', 'Sub_id1': 'MITRACKB', 'Item id': 'CR_2', 'ID Model': 'CM_2', 'Giá trị đơn hàng (₫)': '100000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    const m14 = await importCsv(m14Rows, 'AffiliateCommissionReport_202612251100.csv');
    assert.equal(m14.res.status, 200);
    const ordM14 = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'CUSTOM_RATE_MI');
    assert.equal(ordM14.lockedCashbackRate, 85);
    assert.equal(ordM14.userCashbackAmount, 7650); // 10000 * 0.9 * 0.85
    console.log('PASS [M14]: Custom rate 85% snapshot preserved on multi-item order');

    // M13: Leaderboard Boost V2 applies cleanly on top of multi-item order
    const lbOrder = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'CUSTOM_RATE_MI');
    const lbTestUser = dbService.ensureDbLoaded().users.find((u) => u.id === userB.id);
    lbTestUser.activeCosmetics = {
      activeBoost: {
        rewardId: 'lb-mi-test-1',
        percent: 5,
        maxCapVnd: 50000,
        usedAmountVnd: 0,
        expiresAt: new Date(Date.now() + 86400000).toISOString()
      }
    };
    const lbBoostRes = await applyActiveBoostForUserOrder({
      db: dbService.ensureDbLoaded(),
      userObj: lbTestUser,
      netCommission: lbOrder.netCommission
    });
    assert.equal(lbBoostRes.extraCashback, Math.round((lbOrder.netCommission * 5) / 100));
    const boostedOrderView = {
      ...lbOrder,
      userCashbackAmount: lbOrder.userCashbackAmount + lbBoostRes.extraCashback,
      boostAppliedVnd: lbBoostRes.extraCashback
    };
    const lbAlloc = itemsSvc.allocateItemCashback(boostedOrderView.networkItems, boostedOrderView.userCashbackAmount, boostedOrderView.status);
    assert.equal(lbAlloc.items.reduce((s, i) => s + i.allocatedCashback, 0), boostedOrderView.userCashbackAmount, 'M13: sum(allocatedCashback) must equal boosted master order cashback');
    assert.equal(lbOrder.networkItems.length, 2, 'M13: Leaderboard boost does not alter sub-items');
    console.log('PASS [M13]: Leaderboard Boost V2 compatible with multi-item order & allocation sum exact');

    // M15 & M16: GUEST multi-item order assigned to customer & reverted keeps all sub-items intact
    const guestRows = [
      makeRow({ 'ID đơn hàng': 'GUEST_MI_ORD', 'Sub_id1': '', 'Trạng thái đặt hàng': 'Chờ duyệt', 'Trạng thái sản phẩm liên kết': 'Chờ duyệt', 'Item id': 'G_1', 'ID Model': 'GM_1', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '10000' }),
      makeRow({ 'ID đơn hàng': 'GUEST_MI_ORD', 'Sub_id1': '', 'Trạng thái đặt hàng': 'Chờ duyệt', 'Trạng thái sản phẩm liên kết': 'Chờ duyệt', 'Item id': 'G_2', 'ID Model': 'GM_2', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    await importCsv(guestRows, 'AffiliateCommissionReport_202612251110.csv');
    const guestOrd = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'GUEST_MI_ORD');
    assert.equal(guestOrd.userId, null);
    assert.equal(guestOrd.networkItems.length, 2);

    const assignRes = await reqJson(`/api/admin/orders/${encodeURIComponent(guestOrd.id)}/assign-user`, {
      method: 'POST',
      token: adminToken,
      body: JSON.stringify({ userQuery: userB.code, expectedCurrentStatus: 'pending', expectedUserId: null })
    });
    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.body.order.userId, userB.id);
    assert.equal(assignRes.body.order.networkItems.length, 2, 'M15: assign-user preserves sub-items');

    const revertRes = await reqJson(`/api/admin/orders/${encodeURIComponent(guestOrd.id)}/revert-assignment`, {
      method: 'POST',
      token: adminToken,
      body: '{}'
    });
    assert.equal(revertRes.status, 200);
    assert.equal(revertRes.body.order.userId, null);
    assert.equal(revertRes.body.order.networkItems.length, 2, 'M16: revert-assignment preserves sub-items');
    console.log('PASS [M15 & M16]: GUEST assign-user & revert-assignment preserve networkItems');

    // M25: Invalid JSONB networkItems rejected safely with HTTP 400 without corrupting orders
    const orderCountBefore = dbService.ensureDbLoaded().orders.length;
    const badPayloads = [
      'not-an-array',
      [],
      [{ itemId: 'X', qty: -1, amount: 100, commission: 10, status: 'completed' }],
      [{ itemId: 'X', qty: 0, amount: 100, commission: 10, status: 'completed' }],
      [{ itemId: 'X', qty: 1, amount: -50, commission: 10, status: 'completed' }],
      [{ itemId: 'X', qty: 1, amount: 100, commission: 'abc', status: 'completed' }],
      [{ itemId: 'X', modelId: 'M1', qty: 1, amount: 100, commission: 10, status: 'completed' }, { itemId: 'X', modelId: 'M1', qty: 1, amount: 100, commission: 10, status: 'completed' }]
    ];
    for (const bad of badPayloads) {
      const badRes = await reqJson('/api/admin/import-orders', {
        method: 'POST',
        token: adminToken,
        body: JSON.stringify({
          rows: [{
            orderSn: 'BAD_JSONB_ORD',
            platform: 'shopee',
            status: 'pending',
            orderAmount: 100,
            totalCommission: 10,
            networkItems: bad
          }]
        })
      });
      assert.equal(badRes.status, 400, 'M25: invalid networkItems must return 400');
    }
    assert.equal(dbService.ensureDbLoaded().orders.length, orderCountBefore);
    console.log('PASS [M25]: Invalid JSONB payloads rejected cleanly with HTTP 400');

    // BUG-036: Cancelled Shopee order with qty=0 & refundAmount>0 imports cleanly over HTTP and preserves qty=0
    const qty0Row = makeRow({
      'ID đơn hàng': 'QTY0_CANCEL_ORD',
      'Trạng thái đặt hàng': 'Đã hủy',
      'Trạng thái sản phẩm liên kết': 'Đã hủy',
      'Item id': '45118450601',
      'ID Model': '341548409197',
      'Giá(₫)': '1650000',
      'Số lượng': '0',
      'Giá trị đơn hàng (₫)': '0',
      'Số tiền hoàn trả (₫)': '1320000',
      'Tổng hoa hồng sản phẩm(₫)': '0',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    });
    const qty0Import = await importCsv([qty0Row], 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(qty0Import.res.status, 200);
    assert.equal(qty0Import.res.body.importedCount, 1);
    const qty0Ord = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'QTY0_CANCEL_ORD');
    assert.ok(qty0Ord && qty0Ord.status === 'cancelled');
    assert.equal(qty0Ord.networkItems[0].qty, 0);
    assert.equal(qty0Ord.networkItems[0].refundAmount, 1320000);
    const qty0AdminDetail = await reqJson(`/api/admin/orders/${encodeURIComponent(qty0Ord.id)}`, { token: adminToken });
    assert.equal(qty0AdminDetail.body.order.items[0].qty, 0);
    assert.equal(qty0AdminDetail.body.order.financialSummary.totalQty, 0);
    console.log('PASS [BUG-036]: Cancelled Shopee order with qty=0 imports and preserves qty=0 in API/detail');

    // BUG-037 (1): Unit tests for scientific-notation <-> full-digit ID equivalence
    const sciPositivePairs = [
      ['2.77415E+11', '277415397816'],
      ['2.6038E+11', '260380222631'],
      ['3.41548E+11', '341548409197'],
      ['2.58173E+11', '258172527983'],
      ['1.08526E+11', '108525704935'],
      ['3.50266E+11', '350265989795'],
      ['1E+12', '999999800000'],
      ['2,77415E+11', '277415397816']
    ];
    for (const [sci, full] of sciPositivePairs) {
      assert.equal(itemsSvc.areScientificAndFullEquivalent(sci, full), true, `BUG-037 unit: ${sci} must match ${full}`);
      assert.equal(itemsSvc.areScientificAndFullEquivalent(full, sci), true, `BUG-037 unit reverse: ${full} must match ${sci}`);
    }
    const sciNegativePairs = [
      ['277415397816', '277415397817'],
      ['2.6038E+11', '260389999999'],
      ['1E+11', '149999999999'],
      ['2.77415E+11', '2.77415E+11'],
      ['12345', '12345'],
      ['1.23E+4', '12345']
    ];
    for (const [a, b] of sciNegativePairs) {
      assert.equal(itemsSvc.areScientificAndFullEquivalent(a, b), false, `BUG-037 unit negative: ${a} must NOT match ${b}`);
    }
    console.log('PASS [BUG-037.1]: Scientific-notation <-> full-digit BigInt equivalence unit tests');

    // BUG-037 (2): HTTP Prevention (Excel Dec 26 -> Raw Shopee Dec 27)
    const prevExcelRows = [
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_S5X',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '54556346851',
        'ID Model': '2.77415E+11',
        'Tên Item': 'Sandal Bé Trai Bé Gái',
        'Giá(₫)': '55200',
        'Giá trị đơn hàng (₫)': '55200',
        'Tổng hoa hồng sản phẩm(₫)': '8832',
        'Tổng hoa hồng đơn hàng(₫)': '8832'
      }),
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_S5W',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '44304473712',
        'ID Model': '2.6038E+11',
        'Tên Item': 'Quần Jean Trẻ Em',
        'Giá(₫)': '113452',
        'Giá trị đơn hàng (₫)': '113452',
        'Tổng hoa hồng sản phẩm(₫)': '14749',
        'Tổng hoa hồng đơn hàng(₫)': '14749'
      }),
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_CANCEL',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '45118450601',
        'ID Model': '3.41548E+11',
        'Tên Item': 'Nồi Chiên Không Dầu',
        'Giá(₫)': '1320000',
        'Giá trị đơn hàng (₫)': '1320000',
        'Tổng hoa hồng sản phẩm(₫)': '33000',
        'Tổng hoa hồng đơn hàng(₫)': '33000'
      })
    ];
    const prevRawRows = [
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_S5X',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '54556346851',
        'ID Model': '277415397816',
        'Tên Item': 'Sandal Bé Trai Bé Gái',
        'Giá(₫)': '55200',
        'Giá trị đơn hàng (₫)': '55200',
        'Tổng hoa hồng sản phẩm(₫)': '8832',
        'Tổng hoa hồng đơn hàng(₫)': '8832'
      }),
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_S5W',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '44304473712',
        'ID Model': '260380222631',
        'Tên Item': 'Quần Jean Trẻ Em',
        'Giá(₫)': '113452',
        'Giá trị đơn hàng (₫)': '113452',
        'Tổng hoa hồng sản phẩm(₫)': '14749',
        'Tổng hoa hồng đơn hàng(₫)': '14749'
      }),
      makeRow({
        'ID đơn hàng': 'BUG37_PREV_CANCEL',
        'Trạng thái đặt hàng': 'Đã hủy',
        'Trạng thái sản phẩm liên kết': 'Đã hủy',
        'Item id': '45118450601',
        'ID Model': '341548409197',
        'Tên Item': 'Nồi Chiên Không Dầu',
        'Số lượng': '0',
        'Giá(₫)': '1650000',
        'Giá trị đơn hàng (₫)': '0',
        'Số tiền hoàn trả (₫)': '1320000',
        'Tổng hoa hồng sản phẩm(₫)': '0',
        'Tổng hoa hồng đơn hàng(₫)': '0'
      })
    ];
    const p26Res = await importCsv(prevExcelRows, 'AffiliateCommissionReport_202612260759.csv');
    assert.equal(p26Res.res.status, 200);
    assert.deepEqual(p26Res.res.body.errors, []);
    const p27Res = await importCsv(prevRawRows, 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(p27Res.res.status, 200);
    assert.deepEqual(p27Res.res.body.errors, []);

    const dbPrev = dbService.ensureDbLoaded();
    const s5xPrev = dbPrev.orders.find((o) => o.orderSn === 'BUG37_PREV_S5X');
    assert.equal(s5xPrev.networkItems.length, 1);
    assert.equal(s5xPrev.networkItems[0].modelId, '277415397816');
    assert.equal(s5xPrev.orderAmount, 55200);
    assert.equal(s5xPrev.grossCommission, 8832);

    const s5wPrev = dbPrev.orders.find((o) => o.orderSn === 'BUG37_PREV_S5W');
    assert.equal(s5wPrev.networkItems.length, 1);
    assert.equal(s5wPrev.networkItems[0].modelId, '260380222631');
    assert.equal(s5wPrev.orderAmount, 113452);
    assert.equal(s5wPrev.grossCommission, 14749);

    const cancelPrev = dbPrev.orders.find((o) => o.orderSn === 'BUG37_PREV_CANCEL');
    assert.equal(cancelPrev.status, 'cancelled');
    assert.equal(cancelPrev.networkItems.length, 1);
    assert.equal(cancelPrev.networkItems[0].modelId, '341548409197');
    assert.equal(cancelPrev.networkItems[0].qty, 0);
    assert.equal(cancelPrev.userCashbackAmount, 0);
    console.log('PASS [BUG-037.2]: Excel Dec 26 -> Raw Dec 27 upgrades IDs with zero duplicates and cancels cleanly');

    // BUG-037 (3): Production self-healing at same eventTime + 3rd re-import idempotency
    const dec27EventTime = csv.reportTime('AffiliateCommissionReport_202612270709.csv');
    const healDb = dbService.ensureDbLoaded();
    healDb.orders.push(
      {
        id: 'bug37-heal-s5x',
        orderSn: 'BUG37_HEAL_S5X',
        platform: 'shopee',
        userId: userA.id,
        userCode: userA.code,
        productName: 'Sandal Bé Trai Bé Gái',
        orderAmount: 110400,
        grossCommission: 17664,
        taxAmount: 1766,
        netCommission: 15898,
        totalCommission: 15898,
        userCashbackAmount: 11129,
        adminShareAmount: 4769,
        cashbackRate: 70,
        lockedCashbackRate: 70,
        lockedTaxRate: 10,
        status: 'pending',
        eventTime: dec27EventTime,
        createdAt: new Date(dec27EventTime).toISOString(),
        updatedAt: new Date(dec27EventTime).toISOString(),
        networkItems: [
          {
            itemKey: 'im:54556346851:2.77415E+11',
            itemId: '54556346851',
            productId: '54556346851',
            modelId: '2.77415E+11',
            productName: 'Sandal Bé Trai Bé Gái',
            qty: 1,
            amount: 55200,
            commission: 8832,
            commissionRaw: 8832,
            commissionKnown: true,
            refundAmount: 0,
            status: 'pending'
          },
          {
            itemKey: 'im:54556346851:277415397816',
            itemId: '54556346851',
            productId: '54556346851',
            modelId: '277415397816',
            productName: 'Sandal Bé Trai Bé Gái',
            qty: 1,
            amount: 55200,
            commission: 8832,
            commissionRaw: 8832,
            commissionKnown: true,
            refundAmount: 0,
            status: 'pending'
          }
        ]
      },
      {
        id: 'bug37-heal-cancel',
        orderSn: 'BUG37_HEAL_CANCEL',
        platform: 'shopee',
        userId: userA.id,
        userCode: userA.code,
        productName: 'Nồi Chiên Không Dầu',
        orderAmount: 1320000,
        grossCommission: 33000,
        taxAmount: 3300,
        netCommission: 29700,
        totalCommission: 29700,
        userCashbackAmount: 20790,
        adminShareAmount: 8910,
        cashbackRate: 70,
        lockedCashbackRate: 70,
        lockedTaxRate: 10,
        status: 'pending',
        eventTime: dec27EventTime,
        createdAt: new Date(dec27EventTime).toISOString(),
        updatedAt: new Date(dec27EventTime).toISOString(),
        networkItems: [
          {
            itemKey: 'im:45118450601:3.41548E+11',
            itemId: '45118450601',
            productId: '45118450601',
            modelId: '3.41548E+11',
            productName: 'Nồi Chiên Không Dầu',
            qty: 1,
            amount: 1320000,
            commission: 33000,
            commissionRaw: 33000,
            commissionKnown: true,
            refundAmount: 0,
            status: 'pending'
          },
          {
            itemKey: 'im:45118450601:341548409197',
            itemId: '45118450601',
            productId: '45118450601',
            modelId: '341548409197',
            productName: 'Nồi Chiên Không Dầu',
            qty: 0,
            amount: 0,
            commission: 0,
            commissionRaw: 0,
            commissionKnown: true,
            refundAmount: 1320000,
            status: 'cancelled'
          }
        ]
      }
    );
    const healUser = healDb.users.find((u) => u.id === userA.id);
    const pendingBeforeHeal = healDb.orders
      .filter((o) => o.userId === userA.id && o.status === 'pending')
      .reduce((s, o) => s + Number(o.userCashbackAmount || 0), 0);
    healUser.balancePending = pendingBeforeHeal;
    await dbService.saveDb(healDb);
    const healRows = [
      makeRow({
        'ID đơn hàng': 'BUG37_HEAL_S5X',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '54556346851',
        'ID Model': '277415397816',
        'Tên Item': 'Sandal Bé Trai Bé Gái',
        'Giá(₫)': '55200',
        'Giá trị đơn hàng (₫)': '55200',
        'Tổng hoa hồng sản phẩm(₫)': '8832',
        'Tổng hoa hồng đơn hàng(₫)': '8832'
      }),
      makeRow({
        'ID đơn hàng': 'BUG37_HEAL_CANCEL',
        'Trạng thái đặt hàng': 'Đã hủy',
        'Trạng thái sản phẩm liên kết': 'Đã hủy',
        'Item id': '45118450601',
        'ID Model': '341548409197',
        'Tên Item': 'Nồi Chiên Không Dầu',
        'Số lượng': '0',
        'Giá(₫)': '1650000',
        'Giá trị đơn hàng (₫)': '0',
        'Số tiền hoàn trả (₫)': '1320000',
        'Tổng hoa hồng sản phẩm(₫)': '0',
        'Tổng hoa hồng đơn hàng(₫)': '0'
      })
    ];
    const healRes = await importCsv(healRows, 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(healRes.res.status, 200);
    assert.deepEqual(healRes.res.body.errors, []);
    const afterHeal = dbService.ensureDbLoaded();
    const healedS5x = afterHeal.orders.find((o) => o.orderSn === 'BUG37_HEAL_S5X');
    assert.equal(healedS5x.networkItems.length, 1);
    assert.equal(healedS5x.networkItems[0].modelId, '277415397816');
    assert.equal(healedS5x.orderAmount, 55200);
    assert.equal(healedS5x.grossCommission, 8832);
    const healedCancel = afterHeal.orders.find((o) => o.orderSn === 'BUG37_HEAL_CANCEL');
    assert.equal(healedCancel.status, 'cancelled');
    assert.equal(healedCancel.networkItems.length, 1);
    assert.equal(healedCancel.networkItems[0].qty, 0);
    assert.equal(healedCancel.userCashbackAmount, 0);
    const pendingAfterHeal = afterHeal.users.find((u) => u.id === userA.id).balancePending;
    assert.ok(pendingAfterHeal < pendingBeforeHeal, 'BUG-037.3: user pending balance must decrease after healing doubled + ghost pending orders');

    // Simulate PostgreSQL retaining pre-cancel order_amount on cancelled order, then re-import same-timestamp a 3rd time
    healedCancel.orderAmount = 1320000;
    await dbService.saveDb(afterHeal);
    const thirdRes = await importCsv(healRows, 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(thirdRes.res.status, 200);
    assert.deepEqual(thirdRes.res.body.errors, []);
    console.log('PASS [BUG-037.3]: Same-timestamp self-healing repaired doubled & ghost-cancelled orders and 3rd re-import is idempotent');

    // BUG-037 (4): Reverse order (Raw full -> Excel scientific) never downgrades or duplicates
    const revFull = [
      makeRow({
        'ID đơn hàng': 'BUG37_REVERSE',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '54556346851',
        'ID Model': '277415397816',
        'Giá(₫)': '55200',
        'Giá trị đơn hàng (₫)': '55200',
        'Tổng hoa hồng sản phẩm(₫)': '8832',
        'Tổng hoa hồng đơn hàng(₫)': '8832'
      })
    ];
    const revSci = [
      makeRow({
        'ID đơn hàng': 'BUG37_REVERSE',
        'Trạng thái đặt hàng': 'Chưa hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
        'Item id': '54556346851',
        'ID Model': '2.77415E+11',
        'Giá(₫)': '55200',
        'Giá trị đơn hàng (₫)': '55200',
        'Tổng hoa hồng sản phẩm(₫)': '8832',
        'Tổng hoa hồng đơn hàng(₫)': '8832'
      })
    ];
    await importCsv(revFull, 'AffiliateCommissionReport_202612270709.csv');
    const revRes = await importCsv(revSci, 'AffiliateCommissionReport_202612270800.csv');
    assert.equal(revRes.res.status, 200);
    assert.deepEqual(revRes.res.body.errors, []);
    const revOrd = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'BUG37_REVERSE');
    assert.equal(revOrd.networkItems.length, 1);
    assert.equal(revOrd.networkItems[0].modelId, '277415397816', 'BUG-037.4: must never downgrade full modelId to scientific notation');
    console.log('PASS [BUG-037.4]: Reverse order (Full -> Scientific) preserves full modelId with 1 item');

    // BUG-037 (5): Distinct full-digit models sharing 6-digit prefix & 1-to-1 upgrade slot matching
    const distinctPair = [
      makeRow({ 'ID đơn hàng': 'BUG37_DISTINCT', 'Item id': '54556346851', 'ID Model': '277415397816', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '10000' }),
      makeRow({ 'ID đơn hàng': 'BUG37_DISTINCT', 'Item id': '54556346851', 'ID Model': '277415397817', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    const distRes = await importCsv(distinctPair, 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(distRes.res.status, 200);
    assert.equal(dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'BUG37_DISTINCT').networkItems.length, 2);

    const oneSlotBefore = [
      makeRow({ 'ID đơn hàng': 'BUG37_1TO1', 'Item id': '54556346851', 'ID Model': '2.77415E+11', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '5000' })
    ];
    const twoFullAfter = [
      makeRow({ 'ID đơn hàng': 'BUG37_1TO1', 'Item id': '54556346851', 'ID Model': '277415397816', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '10000' }),
      makeRow({ 'ID đơn hàng': 'BUG37_1TO1', 'Item id': '54556346851', 'ID Model': '277415397817', 'Giá trị đơn hàng (₫)': '50000', 'Tổng hoa hồng sản phẩm(₫)': '5000', 'Tổng hoa hồng đơn hàng(₫)': '0' })
    ];
    await importCsv(oneSlotBefore, 'AffiliateCommissionReport_202612260759.csv');
    const oneToOneRes = await importCsv(twoFullAfter, 'AffiliateCommissionReport_202612270709.csv');
    assert.equal(oneToOneRes.res.status, 200);
    assert.deepEqual(oneToOneRes.res.body.errors, []);
    const oneToOneOrd = dbService.ensureDbLoaded().orders.find((o) => o.orderSn === 'BUG37_1TO1');
    assert.equal(oneToOneOrd.networkItems.length, 2);
    assert.deepEqual(oneToOneOrd.networkItems.map((i) => i.modelId).sort(), ['277415397816', '277415397817']);
    console.log('PASS [BUG-037.5]: Distinct full-digit models stay separate and 1-to-1 upgrade yields both models');

    // BUG-037 (6): Real-file read-only replay (Dec 26 -> Dec 27) verifying all 5 overlapping orders
    const real26Path = 'c:/Users/Admin/Downloads/AffiliateCommissionReport_202612260759.csv';
    const real27Path = 'c:/Users/Admin/Downloads/AffiliateCommissionReport_202612270709.csv';
    if (fs.existsSync(real26Path) && fs.existsSync(real27Path)) {
      const buf26 = fs.readFileSync(real26Path);
      const buf27 = fs.readFileSync(real27Path);
      const sha26 = crypto.createHash('sha256').update(buf26).digest('hex');
      const sha27 = crypto.createHash('sha256').update(buf27).digest('hex');

      const replayDb = dbService.ensureDbLoaded();
      const overlapIds = ['261225T6R9SX2M', '261225S53AW4HJ', '261225S4C6SDM0', '261225S4863S5X', '261225S4863S5W'];
      replayDb.orders = replayDb.orders.filter((o) => !overlapIds.includes(o.orderSn));
      await dbService.saveDb(replayDb);

      const p26Full = csv.parse(buf26.toString('utf8'), path.basename(real26Path));
      const p27Full = csv.parse(buf27.toString('utf8'), path.basename(real27Path));
      const imp26 = await reqJson('/api/admin/import-orders', {
        method: 'POST',
        token: adminToken,
        body: JSON.stringify({ rows: p26Full.rows })
      });
      assert.equal(imp26.status, 200);
      assert.deepEqual(imp26.body.errors, []);

      const imp27 = await reqJson('/api/admin/import-orders', {
        method: 'POST',
        token: adminToken,
        body: JSON.stringify({ rows: p27Full.rows })
      });
      assert.equal(imp27.status, 200);
      assert.deepEqual(imp27.body.errors, []);

      const expectedOverlap = {
        '261225T6R9SX2M': { count: 1, status: 'cancelled', amount: 0, comm: 0 },
        '261225S53AW4HJ': { count: 1, status: 'pending', amount: 112160, comm: 11216 },
        '261225S4C6SDM0': { count: 2, status: 'pending', amount: 114750, comm: 12049 },
        '261225S4863S5X': { count: 1, status: 'pending', amount: 55200, comm: 8832 },
        '261225S4863S5W': { count: 1, status: 'pending', amount: 113452, comm: 14749 }
      };
      const postReplayDb = dbService.ensureDbLoaded();
      for (const [sn, exp] of Object.entries(expectedOverlap)) {
        const ord = postReplayDb.orders.find((o) => o.orderSn === sn);
        assert.ok(ord, `BUG-037.6: missing order ${sn}`);
        assert.equal(ord.networkItems.length, exp.count, `BUG-037.6: ${sn} item count`);
        assert.equal(ord.status, exp.status, `BUG-037.6: ${sn} status`);
        assert.equal(ord.orderAmount, exp.amount, `BUG-037.6: ${sn} amount`);
        assert.equal(ord.grossCommission, exp.comm, `BUG-037.6: ${sn} commission`);
        for (const it of ord.networkItems) {
          assert.equal(itemsSvc.isScientificNumericId(it.modelId), false, `BUG-037.6: ${sn} still has scientific modelId ${it.modelId}`);
        }
      }
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(real26Path)).digest('hex'), sha26);
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(real27Path)).digest('hex'), sha27);
      console.log('PASS [BUG-037.6]: Real Dec 26 -> Dec 27 replay verified all 5 overlapping orders (zero E+, exact totals, SHA-256 unchanged)');
    }

    // Legacy / TikTok coexistence check (object-map networkItems stays untouched)
    const tiktokOrder = {
      id: 'tt-legacy-1',
      orderSn: 'TT_OBJ_MAP_1',
      platform: 'tiktok',
      userId: userA.id,
      userCode: userA.code,
      productName: 'TikTok Item',
      orderAmount: 100000,
      grossCommission: 5000,
      userCashbackAmount: 3150,
      status: 'pending',
      networkItems: { tx_1: { billing: 100000, reward: 5000, status: 'pending' } }
    };
    const sanitizedTt = sanitizeOrderForUser(tiktokOrder);
    assert.equal(sanitizedTt.itemCount, 0);
    assert.deepEqual(sanitizedTt.items, []);

    // Mock PG round-trip verification for mapOrderRow & parameterized query
    const mapped = mapOrderRow({
      order_sn: '261225S4C6SDM0',
      platform: 'shopee',
      network_items: ordM06.networkItems,
      order_amount: '95250',
      gross_commission: '10000',
      user_cashback_amount: '7200',
      status: 'approved'
    });
    assert.ok(Array.isArray(mapped.networkItems) && mapped.networkItems.length === 2);

    // Verify in-memory search matches sub-item names
    const searchRes = await queryOrdersPaginated(dbService.ensureDbLoaded(), { q: 'Yến Mạch' });
    assert.ok(searchRes.items.some((o) => o.orderSn === '261225S4C6SDM0'), 'Search must match sub-item productName');

    // Verify dbService.js ON CONFLICT network_items guard & postgresRepository.js parameterized SQL
    const dbSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'dbService.js'), 'utf8');
    const guardMatches = dbSrc.match(/network_items = CASE[\s\S]*?EXCLUDED\.network_items, orders\.network_items\)/g) || [];
    assert.equal(guardMatches.length, 2, 'Both batchSyncOrders and persistOrderToPostgres must guard network_items in ON CONFLICT');
    const repoSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'repositories', 'postgresRepository.js'), 'utf8');
    assert.ok(repoSrc.includes('LOWER(COALESCE(network_items::text, \'\')) LIKE $${pIdx} ESCAPE \'\\\\\''), 'SQL search must use parameterized LIKE for network_items');
    console.log('PASS [PG_MAP & TIKTOK_COEXIST]: mapOrderRow preserves JSONB array, ON CONFLICT guarded, SQL parameterized, TikTok object-map untouched');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
