const assert = require('assert');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';

const {
  OFFICIAL_REWARD_TYPES,
  REWARD_PRESETS,
  getCanonicalSeasonKey,
  getNormalizedLeaderboardConfigV2,
  estimateBoardBudget,
  getActiveUserCosmetics,
  applyActiveBoostForUserOrder,
  clearMemoryLoyalty
} = require('../src/services/loyalty/rewardEngine');
const {
  ensureDbLoaded,
  saveDb,
  createToken,
  hashPassword,
  recalculateUserWallet,
  auditLedgerIntegrity
} = require('../src/services/dbService');
const { registerCashbackRoutes } = require('../src/services/cashbackController');

async function run() {
  console.log('=== LILA LOYALTY & LEADERBOARD REWARD V2 VERIFICATION SUITE ===\n');
  clearMemoryLoyalty();

  // 1. Official 5 reward types & canonical season keys
  console.log('1. Testing 5 official reward types & canonical season keys...');
  assert.deepStrictEqual(OFFICIAL_REWARD_TYPES, ['badge', 'avatar_frame', 'wallet_bonus', 'cashback_boost', 'perk']);
  assert.strictEqual(Object.keys(REWARD_PRESETS).length, 5);
  const nov1 = Date.parse('2026-11-01T10:00:00Z');
  const nov30 = Date.parse('2026-11-30T10:00:00Z');
  assert.strictEqual(getCanonicalSeasonKey('monthly', nov1), '2026-11');
  assert.strictEqual(getCanonicalSeasonKey('monthly', nov30), '2026-11', 'Different days in same month must share canonical seasonKey');

  // Verify unsupported reward types (lottery, voucher, points) are strictly stripped
  const norm = getNormalizedLeaderboardConfigV2({
    leaderboardConfigV2: {
      boards: {
        spend: {
          enabled: true,
          periodMode: 'monthly',
          budgetLimit: 100000,
          tiers: [
            {
              rankFrom: 1,
              rankTo: 1,
              rewards: [
                { type: 'lottery_spin', value: 1 },
                { type: 'voucher', value: 50000 },
                { type: 'wallet_bonus', value: 30000 },
                { type: 'cashback_boost', value: 3, days: 7, maxCapVnd: 20000 }
              ]
            }
          ]
        },
        cashback: {
          enabled: true,
          periodMode: 'monthly',
          budgetLimit: 0,
          tiers: [{ rankFrom: 1, rankTo: 1, rewards: [{ type: 'avatar_frame', code: 'gold', days: 30 }] }]
        }
      }
    }
  });
  assert.strictEqual(norm.boards.spend.tiers[0].rewards.length, 2, 'Only official 5 reward types may survive normalization');
  const spendBud = estimateBoardBudget(norm.boards.spend);
  assert.strictEqual(spendBud.fixedCashMax, 30000);
  assert.strictEqual(spendBud.boostCapMax, 20000);
  assert.strictEqual(spendBud.totalWorstCase, 50000);
  assert.strictEqual(spendBud.warningLevel, 'safe');
  console.log('   PASS: 5-reward whitelist, independent 2-board config & worst-case budget calculator verified.');

  // 2. End-to-end API flow: RBAC, Config V2 Budget Guard, Preview, Settle, Duplicate Lock, Real Boost Cap & Revoke
  console.log('2. Testing full V2 API flow (RBAC, Budget Guard, Preview, Settle, Boost Cap, Revoke)...');
  const db = ensureDbLoaded();
  db.users = [];
  db.orders = [];
  db.ledger = [];
  db.withdrawals = [];
  db.auditLogs = [];
  db.settings = { ...(db.settings || {}) };

  const admin = {
    id: 'usr_loy_admin',
    code: 'LADM1',
    name: 'Admin',
    phone: '0909000000',
    passwordHash: hashPassword('Admin@12345'),
    role: 'admin',
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: new Date().toISOString()
  };
  const user1 = {
    id: 'usr_loy_1',
    code: 'ULOY1',
    name: 'Minh Anh',
    phone: '0901111111',
    passwordHash: hashPassword('Test@12345'),
    role: 'user',
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: new Date().toISOString()
  };
  db.users.push(admin, user1);
  const nowIso = new Date().toISOString();
  db.orders.push(
    {
      id: 'ord_l1',
      orderSn: 'SNLOY001',
      platform: 'shopee',
      userId: user1.id,
      userCode: user1.code,
      orderAmount: 400000,
      userCashbackAmount: 15000,
      status: 'approved',
      createdAt: nowIso,
      updatedAt: nowIso
    },
    {
      id: 'ord_l2',
      orderSn: 'SNLOY002',
      platform: 'shopee',
      userId: user1.id,
      userCode: user1.code,
      orderAmount: 300000,
      userCashbackAmount: 12000,
      status: 'approved',
      createdAt: nowIso,
      updatedAt: nowIso
    }
  );
  recalculateUserWallet(user1.id, { persist: false });
  saveDb(db);

  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminToken = createToken(admin);
  const userToken = createToken(user1);

  try {
    // RBAC check
    const userBlocked = await fetch(`${base}/api/admin/leaderboard/config-v2`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert.strictEqual(userBlocked.status, 403, 'Regular user must get 403 on config-v2');

    // Budget guard check (exceeding budget must be rejected with 400)
    const badCfg = await fetch(`${base}/api/admin/leaderboard/config-v2`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configV2: {
          boards: {
            spend: {
              enabled: true,
              periodMode: 'monthly',
              budgetLimit: 20000,
              tiers: [{ rankFrom: 1, rankTo: 1, rewards: [{ type: 'wallet_bonus', value: 50000 }] }]
            },
            cashback: { enabled: false, periodMode: 'off', budgetLimit: 0, tiers: [] }
          }
        }
      })
    });
    assert.strictEqual(badCfg.status, 400, 'Saving config exceeding budgetLimit must fail with 400');

    // Save valid independent 2-board config (spend: 30k wallet + 3% boost cap 15k + gold frame; cashback: 30k wallet + badge)
    const okCfg = await fetch(`${base}/api/admin/leaderboard/config-v2`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        configV2: {
          limitOneCashPerSeason: true,
          boards: {
            spend: {
              enabled: true,
              periodMode: 'monthly',
              budgetLimit: 100000,
              minSpend: 500000,
              minApprovedOrders: 2,
              tiers: [
                {
                  rankFrom: 1,
                  rankTo: 1,
                  rewards: [
                    { type: 'wallet_bonus', value: 30000, label: 'Thưởng 30.000đ' },
                    { type: 'cashback_boost', value: 3, days: 7, maxCapVnd: 15000, label: '+3% hoàn tiền (trần 15k)' },
                    { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng' }
                  ]
                }
              ]
            },
            cashback: {
              enabled: true,
              periodMode: 'monthly',
              budgetLimit: 100000,
              minCashback: 20000,
              minApprovedOrders: 2,
              tiers: [
                {
                  rankFrom: 1,
                  rankTo: 1,
                  rewards: [
                    { type: 'wallet_bonus', value: 30000, label: 'Thưởng 30.000đ' },
                    { type: 'badge', code: 'vua_hoan_tien', days: 30, label: 'Vua Hoàn Tiền' }
                  ]
                }
              ]
            }
          }
        }
      })
    });
    assert.strictEqual(okCfg.status, 200);

    // Preview Spend board
    const prevRes = await fetch(`${base}/api/admin/leaderboard/seasons/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardType: 'spend' })
    });
    assert.strictEqual(prevRes.status, 200);
    const prevJson = await prevRes.json();
    assert.strictEqual(prevJson.preview.candidates.length, 1);
    assert.strictEqual(prevJson.preview.candidates[0].eligible, true);
    assert.strictEqual(prevJson.preview.projectedCash, 30000);
    assert.strictEqual(prevJson.preview.projectedBoostCap, 15000);

    // Settle Spend board
    const settleRes = await fetch(`${base}/api/admin/leaderboard/seasons/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardType: 'spend' })
    });
    assert.strictEqual(settleRes.status, 200);
    const settleJson = await settleRes.json();
    assert.strictEqual(settleJson.snapshot.winnersCount, 1);
    assert.strictEqual(settleJson.grantedRows.length, 3);

    // Duplicate settle for SAME season must be blocked with 409
    const dupRes = await fetch(`${base}/api/admin/leaderboard/seasons/settle`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardType: 'spend' })
    });
    assert.strictEqual(dupRes.status, 409, 'P0 fix: Duplicate settle in same season must return 409');

    // Verify dedicated ledger type `leaderboard_reward` & wallet balance increased by +30,000đ
    const freshDb = ensureDbLoaded();
    const freshUser1 = freshDb.users.find((u) => u.id === user1.id);
    const lbLedgerEntry = freshDb.ledger.find((l) => l.userId === user1.id && l.type === 'leaderboard_reward');
    assert(lbLedgerEntry, 'P1 fix: Wallet credit must use dedicated leaderboard_reward type');
    assert.strictEqual(lbLedgerEntry.amount, 30000);
    assert.strictEqual(freshUser1.balanceAvailable, 27000 + 30000, 'Wallet balance must include 27k orders + 30k reward');
    assert.strictEqual(getActiveUserCosmetics(freshUser1).frame.code, 'gold', 'Gold avatar frame must be active');

    // Verify P0 fix: Real cashback_boost applies extra cashback AND respects hard maxCapVnd (15,000đ)
    const boostRes = await applyActiveBoostForUserOrder({ db: freshDb, userObj: freshUser1, netCommission: 1000000 });
    assert.strictEqual(boostRes.extraCashback, 15000, '3% of 1,000,000 = 30k must be strictly capped at maxCapVnd = 15,000đ');
    const boostRes2 = await applyActiveBoostForUserOrder({ db: freshDb, userObj: freshUser1, netCommission: 1000000 });
    assert.strictEqual(boostRes2.extraCashback, 0, 'Once cap is exhausted, no further extra cashback may be given');

    // Cross-board single-cash-prize check: Preview Cashback board for same winner must skip duplicate 30k cash
    const cbPrevRes = await fetch(`${base}/api/admin/leaderboard/seasons/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ boardType: 'cashback' })
    });
    const cbPrevJson = await cbPrevRes.json();
    assert.strictEqual(cbPrevJson.preview.projectedCash, 0, 'Cross-board cap must skip duplicate 30k cash on second board');

    // Stage 2: Public Hall of Fame, Personal Season History, ROI Report & Auto-Snapshot
    const hofRes = await fetch(`${base}/api/leaderboard/seasons`);
    assert.strictEqual(hofRes.status, 200);
    const hofJson = await hofRes.json();
    assert(Array.isArray(hofJson.seasons) && hofJson.seasons.length >= 1, 'Hall of Fame must include settled season');
    assert.strictEqual(hofJson.seasons[0].top3[0].name, 'Minh Anh');

    const myHistRes = await fetch(`${base}/api/leaderboard/my-history`, {
      headers: { Authorization: `Bearer ${userToken}` }
    });
    assert.strictEqual(myHistRes.status, 200);
    const myHistJson = await myHistRes.json();
    assert(Array.isArray(myHistJson.rewards) && myHistJson.rewards.length === 3, 'User personal history must return 3 rewards');

    const roiRes = await fetch(`${base}/api/admin/leaderboard/roi`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(roiRes.status, 200);
    const roiJson = await roiRes.json();
    assert.strictEqual(roiJson.summary.settledSeasonsCount, 1);
    assert.strictEqual(roiJson.seasons[0].boostUsedVnd, 15000, 'ROI must track real boost used amount (15k)');

    const autoSnapRes = await fetch(`${base}/api/admin/leaderboard/seasons/auto-snapshot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(autoSnapRes.status, 200);
    const autoSnapJson = await autoSnapRes.json();
    assert(autoSnapJson.created.length >= 1, 'Auto-snapshot must create pending_review snapshot for previous completed period');

    // Second auto-snapshot call must skip (idempotent)
    const autoSnapRes2 = await fetch(`${base}/api/admin/leaderboard/seasons/auto-snapshot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const autoSnapJson2 = await autoSnapRes2.json();
    assert.strictEqual(autoSnapJson2.created.length, 0, 'Duplicate auto-snapshot must be skipped');

    // Stage 3: Verify peak_campaign preset (Top 1–20 + campaignTag)
    assert(REWARD_PRESETS.peak_campaign, 'Stage 3 peak_campaign preset must exist');
    assert.strictEqual(REWARD_PRESETS.peak_campaign.campaignTag, 'double_12');
    const maxPeakRank = REWARD_PRESETS.peak_campaign.tiers.reduce((m, t) => Math.max(m, t.rankTo), 0);
    assert.strictEqual(maxPeakRank, 20, 'Peak campaign must support Top 1–20');

    // Stage 2: Verify Rookie Top 10 zero-cost side badge was granted on first-ever Top 10 settle
    const freshCosmetics = getActiveUserCosmetics(ensureDbLoaded().users.find((u) => u.id === user1.id));
    assert(
      freshCosmetics.specialBadges.some((b) => b.code === 'rookie_top10'),
      'First-time Top 10 winner must receive 0đ rookie_top10 badge'
    );

    // Non-destructive revoke test
    const walletRewardRow = settleJson.grantedRows.find((r) => r.rewardType === 'wallet_bonus');
    const revRes = await fetch(`${base}/api/admin/leaderboard/rewards/${walletRewardRow.id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Test clawback' })
    });
    assert.strictEqual(revRes.status, 200);
    const afterRevUser = ensureDbLoaded().users.find((u) => u.id === user1.id);
    assert.strictEqual(afterRevUser.balanceAvailable, 27000, 'Wallet balance must revert cleanly via compensating ledger entry');
    const audit = auditLedgerIntegrity(false);
    assert.strictEqual(audit.mismatchCount, 0, 'Ledger integrity must have 0 mismatches after reward + revoke');

    console.log('   PASS: All V2 Loyalty & Reward Engine checks passed (RBAC, Budget Guard, Dedup, Boost Cap, Cross-Board Cap, Revoke, Ledger Integrity).');
  } finally {
    await new Promise((r) => server.close(r));
  }

  console.log('\nALL LOYALTY & LEADERBOARD REWARD V2 TESTS PASSED!');
}

run().catch((err) => {
  console.error('LOYALTY V2 TEST FAILED:', err);
  process.exit(1);
});
