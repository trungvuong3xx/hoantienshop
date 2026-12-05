process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';

const assert = require('assert/strict');
const express = require('express');
const { registerCashbackRoutes } = require('../src/services/cashbackController');
const { ensureDbLoaded, createToken, auditLedgerIntegrity } = require('../src/services/dbService');

async function run() {
  console.log('=== STARTING ADMIN ORDER ASSIGNMENT & REVERT TEST SUITE (CASE G) ===');

  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);

  const db = ensureDbLoaded();
  db.settings = {
    ...(db.settings || {}),
    taxDeductPercent: 10,
    cashbackPercent: 70,
    vipTiersEnabled: true,
    vipTiers: [
      { code: 'bronze', name: 'Đồng', minSpend: 0, cashbackPercent: 70 },
      { code: 'silver', name: 'Bạc', minSpend: 5000000, cashbackPercent: 73 },
      { code: 'gold', name: 'Vàng', minSpend: 10000000, cashbackPercent: 76 },
      { code: 'diamond', name: 'Kim Cương', minSpend: 20000000, cashbackPercent: 80 }
    ]
  };

  const adminUser = {
    id: 'adm_assign_1',
    code: 'ADMIN-01',
    name: 'Admin Assign',
    phone: '0999000001',
    role: 'admin',
    tokenVersion: 1
  };
  const normalUser = {
    id: 'usr_normal_1',
    code: 'REF-NORM01',
    name: 'Normal Member',
    phone: '0901000001',
    role: 'user',
    vipTier: 'bronze',
    tokenVersion: 1,
    balancePending: 0,
    balanceAvailable: 0
  };
  const goldUser = {
    id: 'usr_gold_1',
    code: 'REF-GOLD76',
    name: 'Gold VIP Member',
    phone: '0902000002',
    role: 'user',
    vipTier: 'gold',
    totalApprovedSpend: 12000000,
    tokenVersion: 1,
    balancePending: 0,
    balanceAvailable: 0
  };
  const dupPhoneUserA = {
    id: 'usr_dup_a',
    code: 'REF-DUPA',
    name: 'Duplicate A',
    phone: '0908887777',
    role: 'user',
    tokenVersion: 1
  };
  const dupPhoneUserB = {
    id: 'usr_dup_b',
    code: 'REF-DUPB',
    name: 'Duplicate B',
    phone: '0908887777',
    role: 'user',
    tokenVersion: 1
  };
  const lockedUser = {
    id: 'usr_locked_1',
    code: 'REF-LOCKED',
    name: 'Locked User',
    phone: '0903334444',
    role: 'user',
    accountLocked: true,
    tokenVersion: 1
  };

  db.users = [adminUser, normalUser, goldUser, dupPhoneUserA, dupPhoneUserB, lockedUser];
  db.clicks = [];
  db.ledger = [];
  db.withdrawals = [];
  db.auditLogs = [];

  db.orders = [
    {
      id: 'ord2:guest_pending_1',
      orderSn: '261130GUESTPEND1',
      platform: 'shopee',
      clickId: 'clk_guest_1',
      userId: null,
      userCode: 'GUEST',
      productName: 'Unassigned Pending Product',
      orderAmount: 500000,
      grossCommission: 100000,
      taxAmount: 10000,
      netCommission: 90000,
      totalCommission: 90000,
      cashbackRate: 70,
      lockedCashbackRate: 70,
      lockedTaxRate: 10,
      userCashbackAmount: 63000,
      adminShareAmount: 27000,
      status: 'pending',
      hasCustomCashback: false,
      createdAt: new Date().toISOString()
    },
    {
      id: 'ord2:approved_locked_1',
      orderSn: '261130APPROVED1',
      platform: 'shopee',
      userId: 'usr_normal_1',
      userCode: 'REF-NORM01',
      productName: 'Approved Order',
      orderAmount: 200000,
      grossCommission: 50000,
      taxAmount: 5000,
      netCommission: 45000,
      totalCommission: 45000,
      cashbackRate: 70,
      lockedCashbackRate: 70,
      lockedTaxRate: 10,
      userCashbackAmount: 31500,
      adminShareAmount: 13500,
      status: 'approved',
      hasCustomCashback: false,
      createdAt: new Date().toISOString()
    },
    {
      id: 'ord2:cancelled_locked_1',
      orderSn: '261130CANCELLED1',
      platform: 'tiktok',
      userId: null,
      userCode: 'GUEST',
      productName: 'Cancelled Order',
      orderAmount: 100000,
      netCommission: 20000,
      userCashbackAmount: 14000,
      status: 'cancelled',
      createdAt: new Date().toISOString()
    }
  ];

  // Record ledger entry for approved_locked_1 so auditLedgerIntegrity matches approved balanceAvailable
  normalUser.balanceAvailable = 31500;
  db.ledger.push({
    id: 'led_init_norm_1',
    userId: normalUser.id,
    type: 'cashback_earn',
    amount: 31500,
    orderSn: '261130APPROVED1',
    orderId: 'ord2:approved_locked_1',
    note: 'Init approved order',
    createdAt: new Date().toISOString()
  });

  const adminToken = createToken(adminUser);
  const userToken = createToken(normalUser);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const postJson = (pathUrl, body, token = adminToken) =>
      fetch(`${base}${pathUrl}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(body)
      });

    // 1. RBAC: Non-admin returns 403
    const nonAdminRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: 'REF-GOLD76'
    }, userToken);
    assert.equal(nonAdminRes.status, 403);

    // 2. Invalid phone -> 400 INVALID_PHONE
    const badPhoneRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: '09123'
    });
    assert.equal(badPhoneRes.status, 400);
    const badPhoneJson = await badPhoneRes.json();
    assert.equal(badPhoneJson.code, 'INVALID_PHONE');

    // 3. Duplicate phone -> 409 AMBIGUOUS_MEMBER (does not randomly pick first match!)
    const dupPhoneRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: '0908887777'
    });
    assert.equal(dupPhoneRes.status, 409);
    const dupPhoneJson = await dupPhoneRes.json();
    assert.equal(dupPhoneJson.code, 'AMBIGUOUS_MEMBER');

    // 4. Locked account -> 400 MEMBER_LOCKED
    const lockedRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: 'REF-LOCKED'
    });
    assert.equal(lockedRes.status, 400);
    const lockedJson = await lockedRes.json();
    assert.equal(lockedJson.code, 'MEMBER_LOCKED');

    // 5. Typo code in BOTH endpoints -> 404 MEMBER_NOT_FOUND and NEVER clears existing userId on order!
    const typoAssignRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: 'REF-TYPO-404'
    });
    assert.equal(typoAssignRes.status, 404);
    assert.equal((await typoAssignRes.json()).code, 'MEMBER_NOT_FOUND');

    const typoLegacyRes = await postJson('/api/admin/orders', {
      id: 'ord2:approved_locked_1',
      orderSn: '261130APPROVED1',
      platform: 'shopee',
      userCode: 'REF-TYPO-404'
    });
    assert.equal(typoLegacyRes.status, 404);
    assert.equal(
      db.orders.find((o) => o.id === 'ord2:approved_locked_1').userId,
      'usr_normal_1',
      'Typo on existing order MUST NOT clear userId to null'
    );

    // 6. Block changing user on approved or cancelled orders -> 409
    const approvedBlockRes = await postJson('/api/admin/orders/ord2:approved_locked_1/assign-user', {
      userQuery: 'REF-GOLD76'
    });
    assert.equal(approvedBlockRes.status, 409);
    assert.equal((await approvedBlockRes.json()).code, 'ORDER_APPROVED_REASSIGN_BLOCKED');

    const cancelledBlockRes = await postJson('/api/admin/orders/ord2:cancelled_locked_1/assign-user', {
      userQuery: 'REF-GOLD76'
    });
    assert.equal(cancelledBlockRes.status, 409);
    assert.equal((await cancelledBlockRes.json()).code, 'ORDER_CANCELLED_REASSIGN_BLOCKED');

    // 7. Concurrent race with expectedUserId: null -> one 200, one 409 ORDER_ASSIGNMENT_CONFLICT
    const [raceA, raceB] = await Promise.all([
      postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
        userQuery: '0902000002', // Gold user by phone!
        expectedCurrentStatus: 'pending',
        expectedUserId: null,
        recalculateVipRate: true
      }),
      postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
        userQuery: 'REF-NORM01',
        expectedCurrentStatus: 'pending',
        expectedUserId: null,
        recalculateVipRate: true
      })
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort();
    assert.deepEqual(raceStatuses, [200, 409], 'Concurrent assign calls must serialize with 200 and 409 conflict');
    const winnerRes = raceA.status === 200 ? raceA : raceB;
    const winnerJson = await winnerRes.json();
    assert.equal(winnerJson.canUndo, true);
    const assignedUserId = winnerJson.order.userId;

    // Reset to guaranteed Gold assignment test if Normal won first
    if (assignedUserId !== 'usr_gold_1') {
      const rev0 = await postJson('/api/admin/orders/ord2:guest_pending_1/revert-assignment', {});
      assert.equal(rev0.status, 200);
      const goldAssignRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
        userQuery: '+84902000002',
        expectedCurrentStatus: 'pending',
        expectedUserId: null,
        recalculateVipRate: true
      });
      assert.equal(goldAssignRes.status, 200);
    }

    const assignedOrder = db.orders.find((o) => o.id === 'ord2:guest_pending_1');
    assert.equal(assignedOrder.userId, 'usr_gold_1');
    assert.equal(assignedOrder.userCode, 'REF-GOLD76');
    // Gold VIP rate 76% of 90,000 netCommission = 68,400!
    assert.equal(assignedOrder.cashbackRate, 76);
    assert.equal(assignedOrder.userCashbackAmount, 68400);
    assert.equal(assignedOrder.adminShareAmount, 21600);
    const currentGoldAfterAssign = db.users.find((u) => u.id === 'usr_gold_1');
    assert.equal(currentGoldAfterAssign.balancePending, 68400, 'Gold user balancePending must update after assignment');

    const assignLog = db.auditLogs.find((l) => l.action === 'assign_order_user');
    assert.ok(assignLog, 'Must record assign_order_user audit log');
    assert.equal(assignLog.details.previousUserCode, 'GUEST');
    assert.equal(assignLog.details.newUserCode, 'REF-GOLD76');
    assert.equal(assignLog.details.previousCashbackAmount, 63000);
    assert.equal(assignLog.details.newCashbackAmount, 68400);

    // 8. Revert assignment restores GUEST + original 63,000 cashback + zeros goldUser.balancePending
    const revertRes = await postJson('/api/admin/orders/ord2:guest_pending_1/revert-assignment', {});
    assert.equal(revertRes.status, 200);
    const revertJson = await revertRes.json();
    assert.equal(revertJson.order.userId, null);
    assert.equal(revertJson.order.userCode, 'GUEST');
    assert.equal(revertJson.order.userCashbackAmount, 63000);
    const currentGoldAfterRevert = db.users.find((u) => u.id === 'usr_gold_1');
    assert.equal(currentGoldAfterRevert.balancePending, 0, 'Reverting must remove pending balance from goldUser');

    // Second revert without snapshot fails cleanly with 400
    const secondRevert = await postJson('/api/admin/orders/ord2:guest_pending_1/revert-assignment', {});
    assert.equal(secondRevert.status, 400);
    assert.equal((await secondRevert.json()).code, 'NO_ASSIGNMENT_SNAPSHOT');

    // 8b. Revert blocked if netCommission changed after assignment -> 409 ORDER_COMMISSION_CHANGED
    const reassignRes = await postJson('/api/admin/orders/ord2:guest_pending_1/assign-user', {
      userQuery: 'REF-GOLD76',
      expectedCurrentStatus: 'pending',
      expectedUserId: null,
      recalculateVipRate: true
    });
    assert.equal(reassignRes.status, 200);
    const ordForCommGuard = db.orders.find((o) => o.id === 'ord2:guest_pending_1');
    const origNetComm = ordForCommGuard.netCommission;
    ordForCommGuard.netCommission = 120000;
    const commChangedRevert = await postJson('/api/admin/orders/ord2:guest_pending_1/revert-assignment', {});
    assert.equal(commChangedRevert.status, 409);
    assert.equal((await commChangedRevert.json()).code, 'ORDER_COMMISSION_CHANGED');
    assert.equal(ordForCommGuard.userId, 'usr_gold_1', 'Blocked revert must not alter order userId');
    // Restore netCommission and revert cleanly so final ledger check stays consistent
    ordForCommGuard.netCommission = origNetComm;
    const cleanRevertAfterGuard = await postJson('/api/admin/orders/ord2:guest_pending_1/revert-assignment', {});
    assert.equal(cleanRevertAfterGuard.status, 200);

    // 9. Ledger integrity remains completely consistent (0 mismatches)
    const integrity = auditLedgerIntegrity({ autoRepair: false });
    assert.equal(integrity.mismatchCount, 0, 'Wallet ledger integrity must remain 0 mismatches');

    console.log('=== ALL ADMIN ORDER ASSIGNMENT & REVERT TESTS PASSED CLEANLY! ===');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
