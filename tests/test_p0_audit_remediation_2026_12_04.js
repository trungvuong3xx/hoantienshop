if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'test';
}

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const express = require('express');

const {
  ensureDbLoaded,
  saveDb,
  hashPassword,
  createToken,
  recalculateUserWallet
} = require('../src/services/dbService');
const { registerCashbackRoutes } = require('../src/services/cashbackController');
const {
  verifyWebhookRequest,
  getConfiguredPostbackToken,
  getConfiguredAccessTradeGetToken,
  isSafeWebhookTokenValue
} = require('../src/services/webhookSecurityService');
const { acceptWebhookReceipt } = require('../src/services/webhookReceiptService');
const {
  normalizeNetworkStatus,
  canTransitionOrderStatus,
  parseTimestamp
} = require('../src/services/orderReconciliationService');
const {
  clearMemoryLoyalty,
  applyActiveBoostForUserOrder,
  previewSeasonSettlement,
  settleSeasonRewards,
  getPublicSeasonHallOfFame
} = require('../src/services/loyalty/rewardEngine');
const { createCsrfGuard, checkLoginAccountLock } = require('../src/utils/securityMiddleware');

function hmacHex(secret, payload) {
  return crypto.createHmac('sha256', String(secret)).update(payload).digest('hex');
}

async function run() {
  console.log('=== P0 AUDIT REMEDIATION VERIFICATION SUITE (2026-12-04) ===\n');
  clearMemoryLoyalty();

  const rootDir = path.join(__dirname, '..');
  const appJs = fs.readFileSync(path.join(rootDir, 'public', 'app.js'), 'utf8');
  const loyJs = fs.readFileSync(path.join(rootDir, 'public', 'loyaltyRewards.js'), 'utf8');
  const cssText = fs.readFileSync(path.join(rootDir, 'public', 'styles.css'), 'utf8');
  const sessionJs = fs.readFileSync(path.join(rootDir, 'public', 'sessionManager.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const swJs = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');
  const serverJs = fs.readFileSync(path.join(rootDir, 'server.js'), 'utf8');
  const vercelJson = fs.readFileSync(path.join(rootDir, 'vercel.json'), 'utf8');
  const dbServiceJs = fs.readFileSync(path.join(rootDir, 'src', 'services', 'dbService.js'), 'utf8');
  const resetAdminJs = fs.readFileSync(path.join(rootDir, 'scripts', 'reset-admin-password.js'), 'utf8');
  const backupYml = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'backup-postgres.yml'), 'utf8');
  const vercelIgnore = fs.readFileSync(path.join(rootDir, '.vercelignore'), 'utf8');
  const gitIgnore = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf8');

  // =========================================================================
  // P0-01: safeAppOrWebUrl raw vs escaped mode & Compare/Hot Deals URL integrity
  // =========================================================================
  console.log('1. Testing P0-01 (CRIT-01 safeAppOrWebUrl raw mode)...');
  {
    const fnMatch = appJs.match(/function escapeHtml\([\s\S]*?\n\}\r?\n\r?\nfunction safeAppOrWebUrl\([\s\S]*?\n\}/);
    assert(fnMatch, 'Could not locate escapeHtml + safeAppOrWebUrl in public/app.js');
    const sandbox = { URL };
    vm.runInNewContext(fnMatch[0], sandbox);
    const { safeAppOrWebUrl } = sandbox;

    const multiParamUrl = 'https://go.isclix.com/deep_link/12345?url=https%3A%2F%2Fvt.tiktok.com%2FZ123&utm_source=abc123&sub1=click99';
    const rawOut = safeAppOrWebUrl(multiParamUrl, true);
    assert.strictEqual(rawOut, multiParamUrl, 'raw=true must preserve raw & query separators');
    assert(!rawOut.includes('&amp;'), 'raw=true must never contain &amp;');

    const escapedOut = safeAppOrWebUrl(multiParamUrl, false);
    assert(escapedOut.includes('&amp;utm_source='), 'raw=false must escape & for HTML attributes');

    assert.strictEqual(safeAppOrWebUrl('javascript:alert(1)', true), '', 'must reject javascript: scheme');
    assert.strictEqual(safeAppOrWebUrl('data:text/html,<b>x</b>', true), '', 'must reject data: scheme');
    assert.strictEqual(safeAppOrWebUrl('https://shopee.vn/item\nfoo', true), '', 'must reject control characters');
    assert.strictEqual(safeAppOrWebUrl('https://bad host/path', true), '', 'must reject malformed URL without permissive bypass');
    assert.strictEqual(safeAppOrWebUrl('shopee://product/123?a=1&b=2', true), 'shopee://product/123?a=1&b=2', 'must allow shopee:// deep links');
    assert.strictEqual(safeAppOrWebUrl('snssdk1180://detail/123?a=1&b=2', true), 'snssdk1180://detail/123?a=1&b=2', 'must allow snssdk1180:// deep links');

    assert(appJs.includes('safeAppOrWebUrl(res?.affiliateUrl, true)'), 'handleBuyTikTokCompareItem / handleHomeDealBuy must use raw=true');
    assert(appJs.includes('safeAppOrWebUrl(cachedAffUrl, true)') && appJs.includes('safeAppOrWebUrl(cachedUrl, true)'), 'cached Compare/Hot Deal opens must use raw=true');
    console.log('   ✔ P0-01 verified.');
  }

  // =========================================================================
  // P0-02: Loyalty V2 Confirm Modal & User Modal CSS/DOM
  // =========================================================================
  console.log('2. Testing P0-02 (CRIT-02 & HIGH-19 Loyalty confirm & modal classes)...');
  {
    assert(!loyJs.includes('window.askUserConfirm({'), 'loyaltyRewards.js must not call askUserConfirm with object argument');
    assert(!loyJs.includes('? await window.askUserConfirm') || !loyJs.includes(': true;'), 'loyaltyRewards.js must fail-closed (: false) on confirm');
    assert(!loyJs.includes('modal-overlay'), 'loyaltyRewards.js must use .modal-backdrop instead of nonexistent .modal-overlay');
    assert(!loyJs.includes('modal-card'), 'loyaltyRewards.js must use .modal-box instead of nonexistent .modal-card');
    assert(loyJs.includes('modal-backdrop') && loyJs.includes('modal-box'), 'loyaltyRewards.js must mount .modal-backdrop + .modal-box');
    assert(cssText.includes('.modal-box.loy-user-sheet-card'), 'styles.css must define .modal-box.loy-user-sheet-card');
    assert(
      appJs.includes("message && typeof message === 'object'"),
      'askUserConfirm in public/app.js must defensively unwrap object arguments'
    );
    console.log('   ✔ P0-02 verified.');
  }

  // =========================================================================
  // Setup isolated Express app for live HTTP tests (P0-03, P0-04, P0-05, P0-06)
  // =========================================================================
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
    postbackToken: 'p0_test_secret_token_32chars_0001'
  };

  const nowIso = new Date().toISOString();
  const adminUser = {
    id: 'usr_p0_admin',
    code: 'P0ADM',
    name: 'Admin P0',
    phone: '0909888777',
    passwordHash: hashPassword('Admin@12345'),
    role: 'admin',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: nowIso
  };
  const user1 = {
    id: 'usr_p0_u1',
    code: 'P0USER1',
    name: '0912345678', // Raw phone name to test Hall of Fame masking
    phone: '0912345678',
    passwordHash: hashPassword('User@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    leaderboardHideAmount: true,
    createdAt: nowIso
  };
  const user2 = {
    id: 'usr_p0_u2',
    code: 'P0USER2',
    name: 'secret.buyer@example.com', // Raw email name + anonymous check
    phone: '0912345679',
    passwordHash: hashPassword('User@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    leaderboardAnonymous: true,
    leaderboardHideAmount: false,
    createdAt: nowIso
  };
  const user3 = {
    id: 'usr_p0_u3',
    code: 'P0USER3',
    name: 'Nguyen Van C',
    phone: '0912345680',
    passwordHash: hashPassword('User@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    leaderboardHideAmount: true,
    createdAt: nowIso
  };
  db.users.push(adminUser, user1, user2, user3);
  await saveDb(db);

  const adminToken = createToken(adminUser);
  const user1Token = createToken(user1);
  const user2Token = createToken(user2);

  const app = express();
  app.use(express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  }));
  app.use(express.urlencoded({
    extended: true,
    limit: '1mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    }
  }));
  registerCashbackRoutes(app);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // =========================================================================
    // P0-03: Webhook HMAC, query-merge prevention, timestamp HMAC v2, token guards
    // =========================================================================
    console.log('3. Testing P0-03 (CRIT-03, CRIT-05, HIGH-26a Webhook Security)...');
    {
      const secret = getConfiguredPostbackToken(db);
      assert.strictEqual(isSafeWebhookTokenValue('***'), false, 'must reject masked *** token');
      assert.strictEqual(isSafeWebhookTokenValue('enc:v1:abc123'), false, 'must reject ciphertext token');
      assert.strictEqual(isSafeWebhookTokenValue('p0_test_secret_token_32chars_0001'), true);

      // 3a. GET request with x-signature-sha256 over empty body must be rejected (401)
      const emptySig = hmacHex(secret, Buffer.alloc(0));
      const getHmacRes = await fetch(`${base}/api/webhooks/accesstrade?order_id=ORD_FORGED_GET&sub1=P0USER1&pub_commission=50000&status=1`, {
        method: 'GET',
        headers: { 'x-signature-sha256': emptySig }
      });
      assert.strictEqual(getHmacRes.status, 401, 'GET with HMAC header must return 401');

      // 3b. POST with empty body and HMAC over empty body must be rejected (401)
      const emptyPostRes = await fetch(`${base}/api/webhooks/accesstrade?order_id=ORD_EMPTY_POST&sub1=P0USER1`, {
        method: 'POST',
        headers: { 'x-signature-sha256': emptySig }
      });
      assert.strictEqual(emptyPostRes.status, 401, 'Empty-body POST with HMAC must return 401');

      // 3c. POST must NOT merge unsigned req.query params into signed JSON body
      const signedBody = JSON.stringify({
        order_id: 'ORD_NO_MERGE_01',
        sub1: 'P0USER1',
        pub_commission: 10000,
        billing: 100000,
        status: 1,
        merchant: 'tiktok'
      });
      const tsNow = String(Date.now());
      const v2Sig = hmacHex(secret, Buffer.concat([Buffer.from(`${tsNow}.`, 'utf8'), Buffer.from(signedBody, 'utf8')]));
      const noMergeRes = await fetch(`${base}/api/webhooks/accesstrade?sub1=P0USER2&pub_commission=999999`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-timestamp': tsNow,
          'x-signature-sha256': v2Sig
        },
        body: signedBody
      });
      assert.strictEqual(noMergeRes.status, 200, 'Timestamp-bound HMAC v2 POST must succeed');
      const createdOrd = db.orders.find((o) => o.orderSn === 'ORD_NO_MERGE_01');
      assert(createdOrd, 'Order must be created from signed POST body');
      assert.strictEqual(createdOrd.userId, user1.id, 'POST must use body sub1, never unsigned query sub1');
      assert.strictEqual(createdOrd.grossCommission, 10000, 'POST must use body commission, never query');

      // 3d. REQUIRE_SIGNED_WEBHOOK_TIMESTAMP=true rejects body-only HMAC when timestamp header is present
      const prevReqTs = process.env.REQUIRE_SIGNED_WEBHOOK_TIMESTAMP;
      process.env.REQUIRE_SIGNED_WEBHOOK_TIMESTAMP = 'true';
      try {
        const body2 = JSON.stringify({ order_id: 'ORD_TS_STRICT_01', sub1: 'P0USER1', pub_commission: 5000, status: 0 });
        const legacySig = hmacHex(secret, Buffer.from(body2, 'utf8'));
        const strictReject = await fetch(`${base}/api/webhooks/accesstrade`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-webhook-timestamp': String(Date.now()),
            'x-signature-sha256': legacySig
          },
          body: body2
        });
        assert.strictEqual(strictReject.status, 401, 'Strict mode must reject unsigned-timestamp legacy HMAC');
      } finally {
        if (prevReqTs === undefined) delete process.env.REQUIRE_SIGNED_WEBHOOK_TIMESTAMP;
        else process.env.REQUIRE_SIGNED_WEBHOOK_TIMESTAMP = prevReqTs;
      }

      // 3e. Masked token in DB must fail closed
      const maskedAuth = verifyWebhookRequest(
        { method: 'GET', query: { token: '***' }, headers: {} },
        { settings: { postbackToken: '***' } }
      );
      assert.strictEqual(Boolean(maskedAuth.valid), false, 'Masked postbackToken *** must never authenticate');
      assert.strictEqual(maskedAuth.status, 403, 'Masked postbackToken *** must fail closed with 403');

      // 3f. Dedicated ACCESSTRADE_GET_POSTBACK_TOKEN isolates GET token from POSTBACK_TOKEN
      const prevGetTok = process.env.ACCESSTRADE_GET_POSTBACK_TOKEN;
      process.env.ACCESSTRADE_GET_POSTBACK_TOKEN = 'dedicated_get_only_token_32chars_xx';
      try {
        assert.strictEqual(getConfiguredAccessTradeGetToken(db), 'dedicated_get_only_token_32chars_xx');
        const wrongGet = await fetch(`${base}/api/webhooks/accesstrade?token=${encodeURIComponent(secret)}&order_id={order_id}`);
        assert.strictEqual(wrongGet.status, 401, 'GET must reject main POSTBACK_TOKEN when ACCESSTRADE_GET_POSTBACK_TOKEN is set');
        const okGet = await fetch(`${base}/api/webhooks/accesstrade?token=dedicated_get_only_token_32chars_xx&order_id={order_id}`);
        assert.strictEqual(okGet.status, 200, 'GET must accept dedicated ACCESSTRADE_GET_POSTBACK_TOKEN');
      } finally {
        if (prevGetTok === undefined) delete process.env.ACCESSTRADE_GET_POSTBACK_TOKEN;
        else process.env.ACCESSTRADE_GET_POSTBACK_TOKEN = prevGetTok;
      }

      // 3g. Deeply nested receipt payload guard (depth > 32 -> 400)
      let deepObj = { v: 1 };
      for (let i = 0; i < 40; i++) deepObj = { next: deepObj };
      let deepRejected = false;
      try {
        await acceptWebhookReceipt(db, 'postback', deepObj, null, 'pending');
      } catch (e) {
        deepRejected = e && e.status === 400;
      }
      assert.strictEqual(deepRejected, true, 'Webhook receipt canonicalizer must reject nesting depth > 32 with 400');
      console.log('   ✔ P0-03 verified.');
    }

    // =========================================================================
    // P0-04: CSRF case-bypass, CORS wildcard, Trust Proxy, X-Request-Id, Lockout, Vercel CSP
    // =========================================================================
    console.log('4. Testing P0-04 (CRIT-04, HIGH-01, HIGH-13, HIGH-15, HIGH-26b)...');
    {
      // 4a. Uppercase /API/ path with Cookie and no X-Requested-With MUST be blocked (403)
      const csrfRes = await fetch(`${base}/API/user/withdraw`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `hts_auth=${user1Token}`
        },
        body: JSON.stringify({ amount: 50000 })
      });
      assert.strictEqual(csrfRes.status, 403, 'Uppercase /API/ cookie-auth POST without X-Requested-With must be 403');

      // 4b. Wildcard preview origin https://hoantienshop-evil.vercel.app MUST be rejected by CSRF guard
      const guard = createCsrfGuard({
        allowedOrigins: ['https://hoantienshop.vercel.app'],
        isProduction: true
      });
      let blockedStatus = null;
      const fakeReq = {
        method: 'POST',
        originalUrl: '/API/user/withdraw',
        headers: {
          cookie: 'hts_auth=abc',
          origin: 'https://hoantienshop-evil.vercel.app',
          'x-requested-with': 'XMLHttpRequest',
          host: 'hoantienshop.vercel.app'
        },
        protocol: 'https',
        get(name) {
          return this.headers[String(name).toLowerCase()];
        }
      };
      const fakeRes = {
        status(code) {
          blockedStatus = code;
          return { json: () => {} };
        }
      };
      guard(fakeReq, fakeRes, () => {
        blockedStatus = 200;
      });
      assert.strictEqual(blockedStatus, 403, 'CSRF guard must reject hoantienshop-evil.vercel.app wildcard origin');

      // 4c. checkLoginAccountLock: TTL=-1 repair + production fail-closed
      const origFetch = global.fetch;
      const prevUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
      const prevUpstashTok = process.env.UPSTASH_REDIS_REST_TOKEN;
      const prevStrict = process.env.STRICT_PRODUCTION_SECURITY;
      process.env.UPSTASH_REDIS_REST_URL = 'https://mock-upstash.local';
      process.env.UPSTASH_REDIS_REST_TOKEN = 'mock-token';
      try {
        let expireCalled = false;
        global.fetch = async (url, opts = {}) => {
          const bodyStr = String(opts.body || '');
          if (bodyStr.includes('"EXPIRE"')) {
            expireCalled = true;
            return { ok: true, json: async () => [{ result: 1 }] };
          }
          if (String(url).includes('/pipeline')) {
            return { ok: true, json: async () => [{ result: '10' }, { result: -1 }] };
          }
          return { ok: true, json: async () => ({ result: 0 }) };
        };
        const lockTtlNeg1 = await checkLoginAccountLock('0901234567');
        assert.strictEqual(lockTtlNeg1.locked, true, 'count >= MAX with ttl=-1 must still report locked=true');
        assert(lockTtlNeg1.remainingSec > 0, 'remainingSec must be > 0 when repairing ttl=-1');
        assert.strictEqual(expireCalled, true, 'ttl=-1 lock key must trigger EXPIRE repair');

        process.env.STRICT_PRODUCTION_SECURITY = 'true';
        global.fetch = async () => {
          throw new Error('redis down');
        };
        const lockFailClosed = await checkLoginAccountLock('0901234567');
        assert.strictEqual(lockFailClosed.locked, true, 'Production strict mode must fail-closed on Upstash outage');
        assert(lockFailClosed.remainingSec >= 60, 'Fail-closed lockout must return positive remainingSec');
      } finally {
        global.fetch = origFetch;
        if (prevUpstashUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
        else process.env.UPSTASH_REDIS_REST_URL = prevUpstashUrl;
        if (prevUpstashTok === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
        else process.env.UPSTASH_REDIS_REST_TOKEN = prevUpstashTok;
        if (prevStrict === undefined) delete process.env.STRICT_PRODUCTION_SECURITY;
        else process.env.STRICT_PRODUCTION_SECURITY = prevStrict;
      }

      // 4d. server.js & vercel.json static invariants
      assert(serverJs.includes('parseTrustProxyConfig'), 'server.js must safely parse TRUST_PROXY=false');
      assert(serverJs.includes('/^[A-Za-z0-9._-]{1,64}$/'), 'server.js must validate X-Request-Id format');
      assert(!serverJs.includes("origin.startsWith('https://hoantienshop-')"), 'server.js must remove hoantienshop-* CORS wildcard');
      const parsedVercel = JSON.parse(vercelJson);
      const rootHeaders = (parsedVercel.headers || []).find((h) => h.source === '/(.*)');
      assert(rootHeaders && rootHeaders.headers.some((h) => h.key === 'Content-Security-Policy'), 'vercel.json must enforce Content-Security-Policy');
      const swHeaders = (parsedVercel.headers || []).find((h) => String(h.source).includes('sw'));
      assert(swHeaders && swHeaders.headers.some((h) => h.key === 'Cache-Control' && h.value.includes('max-age=0')), 'vercel.json must set max-age=0 on sw.js/index.html');
      console.log('   ✔ P0-04 verified.');
    }

    // =========================================================================
    // P0-05: Financial Reconciliation, Boost Cap, Season Settle, Route Guards
    // =========================================================================
    console.log('5. Testing P0-05 (CRIT-07, CRIT-08, HIGH-11, HIGH-12, HIGH-17)...');
    {
      // 5a. normalizeNetworkStatus cancellation keywords (must check cancel before approve)
      for (const kw of ['REFUNDED', 'RETURNED', 'VOID', 'VOIDED', 'FAILED', 'DECLINED', 'EXPIRED', 'DISAPPROVED', 'REVERSED', 'CLAWBACK', 'HOÀN TRẢ', 'TRẢ HÀNG', 'TỪ CHỐI', 'ORDER_CANCELLED', 'REFUND_APPROVED']) {
        assert.strictEqual(normalizeNetworkStatus(kw), 'cancelled', `normalizeNetworkStatus("${kw}") must be cancelled`);
      }
      assert.strictEqual(parseTimestamp(-500), 0, 'parseTimestamp must reject negative numbers');
      assert.strictEqual(parseTimestamp(0), 0, 'parseTimestamp must reject 0');

      // 5b. canTransitionOrderStatus finalized timestamp guard
      assert.strictEqual(
        canTransitionOrderStatus('cancelled', 'approved', { fromEventTime: 0, currentStatusUpdatedAt: 1700000000000 }),
        false,
        'cancelled -> approved without newer eventTime must be rejected'
      );
      assert.strictEqual(
        canTransitionOrderStatus('approved', 'cancelled', { fromEventTime: 1699999999000, currentStatusUpdatedAt: 1700000000000 }),
        false,
        'approved -> cancelled with stale eventTime must be rejected'
      );
      assert.strictEqual(
        canTransitionOrderStatus('approved', 'approved', { fromEventTime: 1000, currentStatusUpdatedAt: 2000 }),
        false,
        'same-status stale event must be rejected'
      );

      // 5c. Boost cap <= 100% netCommission
      const boostUser = {
        id: 'usr_boost_cap',
        code: 'BOOSTCAP',
        activeCosmetics: {
          activeBoost: {
            rewardId: 'lbr_cap_test',
            percent: 10,
            maxCapVnd: 50000,
            usedAmountVnd: 0,
            expiresAt: new Date(Date.now() + 86400000).toISOString()
          }
        }
      };
      const cappedBoost = await applyActiveBoostForUserOrder({
        db: null,
        userObj: boostUser,
        netCommission: 10000,
        currentCashback: 9500
      });
      assert.strictEqual(cappedBoost.extraCashback, 500, 'Total cashback + boost must never exceed 100% of netCommission');

      // 5d. Loyalty V2 seasons/settle strict periodMode + limitOneCashPerSeason (20k then 30k blocked)
      db.settings.leaderboardConfigV2 = {
        limitOneCashPerSeason: true,
        boards: {
          spend: {
            enabled: true,
            periodMode: 'monthly',
            budgetLimit: 100000,
            minSpend: 100000,
            minApprovedOrders: 1,
            tiers: [{ rankFrom: 1, rankTo: 1, rewards: [{ type: 'wallet_bonus', value: 20000, label: 'Thưởng 20k' }] }]
          },
          cashback: {
            enabled: true,
            periodMode: 'monthly',
            budgetLimit: 100000,
            minCashback: 5000,
            minApprovedOrders: 1,
            tiers: [{ rankFrom: 1, rankTo: 1, rewards: [{ type: 'wallet_bonus', value: 30000, label: 'Thưởng 30k' }] }]
          }
        }
      };
      await saveDb(db);

      // Mismatched periodMode must fail with 400
      const badPeriodRes = await fetch(`${base}/api/admin/leaderboard/seasons/settle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardType: 'spend', periodMode: 'weekly' })
      });
      assert.strictEqual(badPeriodRes.status, 400, 'seasons/settle with mismatched periodMode must return 400');

      // Seed approved orders for users 1, 2, 3 so leaderboard & Hall of Fame have ranked winners
      db.orders.push(
        {
          id: 'ord_p0_1',
          orderSn: 'ORD_P0_LB_1',
          platform: 'shopee',
          userId: user1.id,
          userCode: user1.code,
          productName: 'San pham A',
          orderAmount: 500000,
          grossCommission: 50000,
          taxAmount: 5000,
          netCommission: 45000,
          userCashbackAmount: 31500,
          adminShareAmount: 13500,
          status: 'approved',
          createdAt: nowIso,
          statusUpdatedAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: 'ord_p0_2',
          orderSn: 'ORD_P0_LB_2',
          platform: 'shopee',
          userId: user2.id,
          userCode: user2.code,
          productName: 'San pham B',
          orderAmount: 300000,
          grossCommission: 30000,
          taxAmount: 3000,
          netCommission: 27000,
          userCashbackAmount: 18900,
          adminShareAmount: 8100,
          status: 'approved',
          createdAt: nowIso,
          statusUpdatedAt: nowIso,
          updatedAt: nowIso
        },
        {
          id: 'ord_p0_3',
          orderSn: 'ORD_P0_LB_3',
          platform: 'shopee',
          userId: user3.id,
          userCode: user3.code,
          productName: 'San pham C',
          orderAmount: 150000,
          grossCommission: 15000,
          taxAmount: 1500,
          netCommission: 13500,
          userCashbackAmount: 9450,
          adminShareAmount: 4050,
          status: 'approved',
          createdAt: nowIso,
          statusUpdatedAt: nowIso,
          updatedAt: nowIso
        }
      );
      recalculateUserWallet(user1.id, { persist: false });
      recalculateUserWallet(user2.id, { persist: false });
      recalculateUserWallet(user3.id, { persist: false });
      await saveDb(db);

      // Settle spend board (20k cash to user1)
      const settleSpend = await fetch(`${base}/api/admin/leaderboard/seasons/settle`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardType: 'spend', periodMode: 'monthly' })
      });
      assert.strictEqual(settleSpend.status, 200, 'spend board settle must succeed');

      // Now preview cashback board (30k cash > 20k already received on spend board):
      // limitOneCashPerSeason MUST skip the 30k wallet_bonus (previously leaked when 20k < 30k!)
      const previewCb = await fetch(`${base}/api/admin/leaderboard/seasons/preview`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardType: 'cashback', periodMode: 'monthly' })
      });
      assert.strictEqual(previewCb.status, 200);
      const previewCbJson = await previewCb.json();
      assert.strictEqual(
        previewCbJson.preview.projectedCash,
        0,
        'limitOneCashPerSeason must block 30k cash on cashback board after 20k cash on spend board'
      );

      // 5e. POST /api/admin/import-orders > 200KB MUST return 413
      const hugeRows = Array.from({ length: 450 }, (_, idx) => ({
        orderSn: `BIGIMP_${idx}`,
        platform: 'shopee',
        status: 'pending',
        totalCommission: 1000,
        orderAmount: 10000,
        productName: 'X'.repeat(550)
      }));
      const bigImportRes = await fetch(`${base}/api/admin/import-orders`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ rows: hugeRows })
      });
      assert.strictEqual(bigImportRes.status, 413, 'import-orders payload > 200KB must return 413');

      // 5f. POST /api/admin/orders/delete blocks approved orders (409) and requires admin
      const delNoAuth = await fetch(`${base}/api/admin/orders/delete`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderSn: 'ORD_P0_LB_1', platform: 'shopee' })
      });
      assert([401, 403].includes(delNoAuth.status), 'orders/delete without auth must return 401/403');

      const delApproved = await fetch(`${base}/api/admin/orders/delete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderSn: 'ORD_P0_LB_1', platform: 'shopee' })
      });
      assert.strictEqual(delApproved.status, 409, 'orders/delete on approved order must return 409');

      // 5g. GET /api/admin/orders/:orderSn/accesstrade-details is strictly read-only
      const cachedOrd = db.orders.find((o) => o.orderSn === 'ORD_P0_LB_1');
      cachedOrd.rejectReason = 'Cached test reason';
      const getAtDetails = await fetch(`${base}/api/admin/orders/ORD_P0_LB_1/accesstrade-details?platform=shopee`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.strictEqual(getAtDetails.status, 200);
      const getAtJson = await getAtDetails.json();
      assert.strictEqual(getAtJson.persisted, false, 'GET accesstrade-details must never persist');

      // 5h. dbService.js SQL guards for PG financial columns, active_cosmetics, and withdrawal timestamps
      assert(
        dbServiceJs.includes("WHEN orders.status IN ('approved', 'cancelled') AND EXCLUDED.status = 'pending' THEN orders.user_cashback_amount"),
        'dbService.js must guard financial columns against stale non-admin pending downgrades'
      );
      assert(
        dbServiceJs.includes('active_cosmetics = EXCLUDED.active_cosmetics'),
        'dbService.js must allow clearing active_cosmetics in PG'
      );
      assert(
        dbServiceJs.includes('COALESCE(EXCLUDED.processed_at, NOW())') && dbServiceJs.includes('archived_at = COALESCE(withdrawals.archived_at, EXCLUDED.archived_at)'),
        'dbService.js must persist withdrawal processed_at and archived_at'
      );
      console.log('   ✔ P0-05 verified.');
    }

    // =========================================================================
    // P0-06: Hall of Fame PII masking, Leaderboard hideAmount side-channel, localStorage, Ops
    // =========================================================================
    console.log('6. Testing P0-06 (CRIT-06, CRIT-09, HIGH-18, HIGH-26c/d/e)...');
    {
      // 6a. Hall of Fame masks phone/email/anonymous/hideAmount
      const hofRes = await fetch(`${base}/api/leaderboard/seasons`);
      assert.strictEqual(hofRes.status, 200);
      const hofJson = await hofRes.json();
      assert(hofJson.seasons.length >= 1, 'Hall of Fame must return settled season');
      const top1 = hofJson.seasons[0].top3[0];
      assert(
        !String(top1.name).includes('0912345678') && /^091\*+678$/.test(String(top1.name)),
        `Hall of Fame must mask raw phone numbers (got: ${top1.name})`
      );
      assert.strictEqual(top1.totalSpend, null, 'Hall of Fame must hide totalSpend when user enabled leaderboardHideAmount');
      assert.strictEqual(top1.totalCashback, null, 'Hall of Fame must hide totalCashback when user enabled leaderboardHideAmount');

      // Also verify Hall of Fame masks user2 anonymous flag if settled or read directly
      const legacyHof = await getPublicSeasonHallOfFame({ limit: 5 });
      assert(/^091\*+678$/.test(String(legacyHof[0].top3[0].name)));

      // 6b. GET /api/leaderboard hideAmount side-channel guard:
      // Rank #1 = user1 (leaderboardHideAmount=true), Rank #2 = user2 (false), Rank #3 = user3 (true)
      // Viewer = user2 (#2): above is user1 (hidden) -> gapToNextRank MUST be null!
      const lbAsU2 = await fetch(`${base}/api/leaderboard?period=all_time`, {
        headers: { Authorization: `Bearer ${user2Token}` }
      });
      assert.strictEqual(lbAsU2.status, 200);
      const lbU2Json = await lbAsU2.json();
      assert.strictEqual(lbU2Json.myRankSpend.rank, 2);
      assert.strictEqual(lbU2Json.myRankSpend.gapToNextRank, null, 'gapToNextRank must be null when rank above hid amount');
      assert.strictEqual(lbU2Json.myRankSpend.estimatedOrdersNeeded, null, 'estimatedOrdersNeeded must be null when rank above hid amount');

      // Viewer = user1 (#1): toggle live user2.leaderboardHideAmount = true -> leadOverSecond & secondValue MUST be null!
      const liveU2 = ensureDbLoaded().users.find((u) => u.id === user2.id);
      liveU2.leaderboardHideAmount = true;
      const lbAsU1 = await fetch(`${base}/api/leaderboard?period=all_time`, {
        headers: { Authorization: `Bearer ${user1Token}` }
      });
      assert.strictEqual(lbAsU1.status, 200);
      const lbU1Json = await lbAsU1.json();
      assert.strictEqual(lbU1Json.myRankSpend.rank, 1);
      assert.strictEqual(lbU1Json.myRankSpend.leadOverSecond, null, 'leadOverSecond must be null when #2 hid amount');
      assert.strictEqual(lbU1Json.myRankSpend.secondValue, null, 'secondValue must be null when #2 hid amount');
      assert.strictEqual(lbU1Json.myRankSpend.leadPercent, null, 'leadPercent must be null when #2 hid amount');

      // 6c. Frontend localStorage PII minimization
      assert(sessionJs.includes('function sanitizeSyncUser'), 'sessionManager.js must sanitize user in syncEvent');
      assert(sessionJs.includes('safeStorageSet(STORAGE_KEYS.syncEvent, null)'), 'sessionManager.js must clear syncEvent on logout');
      assert(!appJs.includes('safeStorage.set(USER_KEY, JSON.stringify(currentUser))'), 'app.js must not dump full currentUser object into USER_KEY');

      // 6d. scripts/reset-admin-password.js hardening
      assert(resetAdminJs.includes('UPDATE user_sessions SET revoked_at'), 'reset-admin-password.js must revoke user_sessions in PG');
      assert(!resetAdminJs.includes('rejectUnauthorized: false'), 'reset-admin-password.js must never disable TLS verification');
      assert(resetAdminJs.includes("'db.json'") && !resetAdminJs.includes("'database.json'"), 'reset-admin-password.js must target data/db.json');
      assert(resetAdminJs.includes('process.env.POSTGRES_URL'), 'reset-admin-password.js must support POSTGRES_URL');

      // 6e. Backup workflow & ignore files
      assert(backupYml.includes('exit 1'), 'backup-postgres.yml must fail loudly on missing secrets');
      assert(backupYml.includes('timeout-minutes: 15'), 'backup-postgres.yml must set timeout-minutes');
      assert(backupYml.includes('--lock-wait-timeout=30000'), 'backup-postgres.yml must set --lock-wait-timeout');
      assert(vercelIgnore.includes('public/videos/'), '.vercelignore must exclude public/videos/');
      assert(gitIgnore.includes('public/videos/') && gitIgnore.includes('tools/video_build/'), '.gitignore must exclude public/videos/ and tools/video_build/');

      // 6f. PWA cache bump parity (>= v82 and index.html <-> sw.js in sync)
      const cacheVerMatch = swJs.match(/CACHE_NAME\s*=\s*'lila-pwa-v(\d+)'/);
      assert(cacheVerMatch && Number(cacheVerMatch[1]) >= 82, 'sw.js CACHE_NAME must be bumped to >= lila-pwa-v82');
      for (const assetName of ['styles.css', 'app.js', 'loyaltyRewards.js', 'sessionManager.js']) {
        const m = indexHtml.match(new RegExp(`/${assetName.replace('.', '\\.')}\\?v=[0-9.]+`));
        assert(m && swJs.includes(m[0]), `index.html and sw.js must match for ${assetName}`);
      }

      // Silence unused import lint while confirming exported helpers are callable
      assert.strictEqual(typeof previewSeasonSettlement, 'function');
      assert.strictEqual(typeof settleSeasonRewards, 'function');

      console.log('   ✔ P0-06 verified.');
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('\n=== ALL P0-01..P0-06 REMEDIATION TESTS PASSED ===');
}

run().catch((err) => {
  console.error('❌ P0 REMEDIATION TEST FAILED:', err);
  process.exit(1);
});
