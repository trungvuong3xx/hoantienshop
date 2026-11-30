process.env.NODE_ENV = 'test';
const assert = require('assert');
const express = require('express');
const { registerCashbackRoutes } = require('../src/services/cashbackController');
const { ensureDbLoaded, createToken } = require('../src/services/dbService');
const { queryOrdersPaginated, computeOrderStatusCounts } = require('../src/repositories/postgresRepository');

async function run() {
  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);

  const db = ensureDbLoaded();
  db.users.push({
    id: 'usr_attr_1',
    code: 'U112233',
    name: 'Attr Tester',
    phone: '0901122334',
    role: 'user',
    tokenVersion: 1,
    vipTier: 'bronze'
  });
  db.clicks = [];
  db.orders = [
    {
      id: 'ord2:unassigned_1',
      orderSn: '261129TESTUNASS',
      platform: 'shopee',
      clickId: '11fcd4f6eef4fd45',
      userId: null,
      userCode: '11fcd4f6eef4fd45',
      productName: 'Test Unassigned Product',
      status: 'pending',
      createdAt: new Date().toISOString()
    },
    {
      id: 'ord2:assigned_1',
      orderSn: '261129TESTASS',
      platform: 'shopee',
      clickId: 'abc1234567890123',
      userId: 'usr_attr_1',
      userCode: 'U112233',
      productName: 'Test Assigned Product',
      status: 'approved',
      createdAt: new Date().toISOString()
    }
  ];

  // 1. Verify unassigned queryOrdersPaginated + computeOrderStatusCounts
  const counts = computeOrderStatusCounts(db);
  assert.strictEqual(counts.all, 2);
  assert.strictEqual(counts.unassigned, 1);
  assert.strictEqual(counts.pending, 1);
  assert.strictEqual(counts.approved, 1);

  const unassignedPage = await queryOrdersPaginated(db, { status: 'unassigned', page: 1, limit: 20 });
  assert.strictEqual(unassignedPage.items.length, 1);
  assert.strictEqual(unassignedPage.items[0].orderSn, '261129TESTUNASS');

  // 2. Verify X-Lila-Session-Expected: 1 returns 401 BEFORE creating a GUEST click
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;

    const expRes = await fetch(`${base}/api/convert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lila-Session-Expected': '1'
      },
      body: JSON.stringify({ text: 'https://shopee.vn/product/12345/67890' })
    });
    assert.strictEqual(expRes.status, 401, 'Expired/missing cookie with X-Lila-Session-Expected must return 401');
    const expJson = await expRes.json();
    assert.strictEqual(expJson.code, 'SESSION_REFRESH_REQUIRED');
    assert.strictEqual(db.clicks.length, 0, 'Must NOT record a GUEST click when session refresh is required');

    for (const [ep, body] of [
      ['/api/compare/shopee/link', { itemId: '67890', shopId: '12345' }],
      ['/api/compare/tiktok/link', { productId: '1730870851043035837' }]
    ]) {
      const r = await fetch(`${base}${ep}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Lila-Session-Expected': '1'
        },
        body: JSON.stringify(body)
      });
      assert.strictEqual(r.status, 401, `${ep} must return 401 when X-Lila-Session-Expected=1 without auth`);
      const j = await r.json();
      assert.strictEqual(j.code, 'SESSION_REFRESH_REQUIRED');
    }

    // Authenticated request with X-Lila-Session-Expected: 1 succeeds and attributes click to user!
    const attrUser = db.users.find((u) => u.id === 'usr_attr_1');
    const validToken = createToken(attrUser);
    const authRes = await fetch(`${base}/api/convert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lila-Session-Expected': '1',
        Authorization: `Bearer ${validToken}`
      },
      body: JSON.stringify({ text: 'https://shopee.vn/product/12345/67890' })
    });
    assert.strictEqual(authRes.status, 200);
    const authJson = await authRes.json();
    assert.strictEqual(authJson.isLoggedIn, true);
    assert.strictEqual(db.clicks.length, 1);
    assert.strictEqual(db.clicks[0].userId, 'usr_attr_1');
    assert.strictEqual(db.clicks[0].userCode, 'U112233');

    // Genuine anonymous guest (no X-Lila-Session-Expected) still works cleanly with isLoggedIn: false
    const guestRes = await fetch(`${base}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'https://shopee.vn/product/12345/67890' })
    });
    assert.strictEqual(guestRes.status, 200);
    const guestJson = await guestRes.json();
    assert.strictEqual(guestJson.isLoggedIn, false);

    // 3. Non-link endpoints (/api/deals/home) must NOT fail with 401 SESSION_REFRESH_REQUIRED
    const dealsRes = await fetch(`${base}/api/deals/home`, {
      method: 'GET',
      headers: { 'X-Lila-Session-Expected': '1' }
    });
    assert.strictEqual(dealsRes.status, 200, '/api/deals/home must stay 200 even when X-Lila-Session-Expected=1');

    // 4. Case F: Rate-limit immunity - 40 consecutive 401 SESSION_REFRESH_REQUIRED responses
    // must NOT exhaust convertLimiter (max 25/min) or convertIpLimiter, and never record GUEST clicks.
    const clicksBeforeBurst = db.clicks.length;
    for (let i = 0; i < 40; i++) {
      const burstRes = await fetch(`${base}/api/convert`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Lila-Session-Expected': '1'
        },
        body: JSON.stringify({ text: 'https://shopee.vn/product/12345/67890' })
      });
      assert.strictEqual(burstRes.status, 401, `Burst call #${i + 1} must be 401, not 429`);
      const burstJson = await burstRes.json();
      assert.strictEqual(burstJson.code, 'SESSION_REFRESH_REQUIRED');
    }
    assert.strictEqual(db.clicks.length, clicksBeforeBurst, '401 burst must not create any GUEST clicks');

    const postBurstAuthRes = await fetch(`${base}/api/convert`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Lila-Session-Expected': '1',
        Authorization: `Bearer ${validToken}`
      },
      body: JSON.stringify({ text: 'https://shopee.vn/product/12345/67890' })
    });
    assert.strictEqual(postBurstAuthRes.status, 200, 'Authenticated convert after 401 burst must still return 200 (not 429)');

    // 5. Auth endpoints return accessExpiresAt (ms epoch) for proactive client refresh
    const regRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({
        name: 'Auth Exp Tester',
        phone: '0907778889',
        password: 'Secret123!'
      })
    });
    assert.strictEqual(regRes.status, 200);
    const regJson = await regRes.json();
    assert.ok(Number(regJson.accessExpiresAt) > Date.now(), '/api/auth/register must return accessExpiresAt > now');

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest'
      },
      body: JSON.stringify({ identifier: '0907778889', password: 'Secret123!' })
    });
    assert.strictEqual(loginRes.status, 200);
    const loginJson = await loginRes.json();
    assert.ok(Number(loginJson.accessExpiresAt) > Date.now(), '/api/auth/login must return accessExpiresAt > now');
    const setCookies = typeof loginRes.headers.getSetCookie === 'function'
      ? loginRes.headers.getSetCookie()
      : String(loginRes.headers.get('set-cookie') || '').split(/,(?=\s*[a-zA-Z0-9_]+=)/);
    const cookiePairs = setCookies
      .map((c) => String(c).split(';')[0].trim())
      .filter(Boolean)
      .join('; ');

    const meRes = await fetch(`${base}/api/user/me`, {
      headers: { Cookie: cookiePairs }
    });
    assert.strictEqual(meRes.status, 200);
    const meJson = await meRes.json();
    assert.ok(Number(meJson.accessExpiresAt) > Date.now(), '/api/user/me must return accessExpiresAt > now');

    const refRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Cookie: cookiePairs
      },
      body: '{}'
    });
    assert.strictEqual(refRes.status, 200);
    const refJson = await refRes.json();
    assert.ok(Number(refJson.accessExpiresAt) > Date.now(), '/api/auth/refresh must return accessExpiresAt > now');

    console.log('PASS: Session attribution guard, rate-limit immunity, accessExpiresAt & unassigned order filter verified!');
  } finally {
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
