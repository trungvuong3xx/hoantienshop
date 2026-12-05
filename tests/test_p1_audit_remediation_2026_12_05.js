/**
 * Comprehensive P1 Audit Remediation & Coverage Test Suite (2026-12-05)
 * Verifies P1-01 through P1-05 across Backend/DB, Analytics, Affiliate/Compare/Security,
 * Frontend/PWA/Shiba/Session/Mobile CSS, CI/Config, plus unit coverage for adminHealthService,
 * adminSettingsHub, and loyaltyRewards.
 */
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';
process.env.CRON_SECRET = 'p1-test-cron-secret-2026-12-05';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const dbService = require('../src/services/dbService');
const { computeSystemHealthAlerts } = require('../src/services/adminHealthService');
const { normalizeShopeeRawProduct, fetchShopeeCandidates } = require('../src/services/compare/adapters/shopeeAdapter');
const { getSeasonRoiReport, settleSeasonRewards, getNormalizedLeaderboardConfigV2 } = require('../src/services/loyalty/rewardEngine');
const { shortenUrl } = require('../src/services/shortenerService');
const { signVerifiedProductToken, verifyProductToken } = require('../src/services/compare/compareCache');
const { extractUrlsFromText, cleanShopeeUrl } = require('../src/services/urlResolver');
const { inspectProductionConfig } = require('../src/utils/runtimeConfig');
const analyticsService = require('../src/services/analytics/analyticsService');
const app = require('../server');

const ROOT = path.join(__dirname, '..');

async function runTests() {
  console.log('=== STARTING P1 AUDIT REMEDIATION & COVERAGE SUITE (2026-12-05) ===');

  // ---------------------------------------------------------------------------
  // 1. P1-01: DB, Auth Token Ancestor Reuse, Deleted User Withdrawal, O(U+L) Audit, Health
  // ---------------------------------------------------------------------------
  {
    const db = dbService.ensureDbLoaded();
    const user = {
      id: 'usr_p1_ancestor_' + Date.now(),
      code: 'UP1ANC',
      name: 'P1 Ancestor Tester',
      phone: '0911223344',
      passwordHash: await dbService.hashPasswordAsync('ValidPass!123'),
      role: 'user',
      tokenVersion: 1,
      balanceAvailable: 120000,
      balancePending: 0,
      totalEarned: 120000,
      totalWithdrawn: 0
    };
    db.users.push(user);
    db.ledger.push({
      id: 'led_p1_init_' + Date.now(),
      userId: user.id,
      type: 'cashback_credit',
      amount: 120000,
      refId: 'ord_p1_init',
      note: 'P1 seed credit',
      createdAt: new Date().toISOString()
    });
    await dbService.saveDb(db);

    // 1a. N-2 ancestor refresh token reuse must detect REUSE_DETECTED & revoke active session family
    const t0 = Date.now();
    const s0 = await dbService.createRefreshSession(user, { nowMs: t0 });
    const r1 = s0.rawRefreshToken;
    const rot1 = await dbService.rotateRefreshSession(r1, { nowMs: t0 + 1000 });
    assert.equal(rot1.ok, true);
    const r2 = rot1.rawRefreshToken;
    const rot2 = await dbService.rotateRefreshSession(r2, { nowMs: t0 + 2000 });
    assert.equal(rot2.ok, true);
    const r3 = rot2.rawRefreshToken;

    // Replay N-2 ancestor r1 -> MUST trigger REUSE_DETECTED and revoke r3!
    const ancestorReplay = await dbService.rotateRefreshSession(r1, { nowMs: t0 + 3000 });
    assert.equal(ancestorReplay.ok, false);
    assert.equal(ancestorReplay.reason, 'REUSE_DETECTED');

    const victimR3 = await dbService.rotateRefreshSession(r3, { nowMs: t0 + 4000 });
    assert.equal(victimR3.ok, false);
    assert.equal(victimR3.reason, 'REVOKED');
    console.log('PASS [P1-01a]: N-2 ancestor refresh token reuse detection revokes session family.');

    // 1b. Soft-deleted user cannot executeAtomicWithdrawal
    const deletedUser = {
      id: 'usr_p1_deleted_' + Date.now(),
      code: 'UP1DEL',
      name: 'Deleted User',
      phone: '0911223355',
      passwordHash: await dbService.hashPasswordAsync('ValidPass!123'),
      role: 'user',
      tokenVersion: 1,
      isDeleted: true,
      balanceAvailable: 100000
    };
    db.users.push(deletedUser);
    db.ledger.push({
      id: 'led_p1_del_' + Date.now(),
      userId: deletedUser.id,
      type: 'cashback_credit',
      amount: 100000,
      refId: 'ord_p1_del',
      note: 'Deleted seed',
      createdAt: new Date().toISOString()
    });
    await assert.rejects(
      () =>
        dbService.executeAtomicWithdrawal({
          userId: deletedUser.id,
          amount: 50000,
          method: 'bank',
          bankName: 'VCB',
          bankAccount: '1234567890',
          bankOwner: 'DELETED USER',
          minWithdraw: 50000
        }),
      /vô hiệu hóa|tạm khóa|bị khóa/i
    );
    console.log('PASS [P1-01b]: executeAtomicWithdrawal rejects soft-deleted users.');

    // 1c. O(U+L) auditLedgerIntegrity + getDatabaseStatus({ includeAudit: false })
    const fastStatus = dbService.getDatabaseStatus({ includeAudit: false });
    assert.equal(fastStatus.ledgerAudit, undefined, 'includeAudit=false must omit ledgerAudit');
    const fullStatus = dbService.getDatabaseStatus({ includeAudit: true });
    assert.ok(fullStatus.ledgerAudit && typeof fullStatus.ledgerAudit.ok === 'boolean');
    assert.equal(typeof dbService.runPostgresMigrations, 'function', 'runPostgresMigrations must be exported');
    assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'migrate.js')), 'scripts/migrate.js must exist');
    console.log('PASS [P1-01c]: getDatabaseStatus fast path & standalone migration script verified.');
  }

  // ---------------------------------------------------------------------------
  // 2. P1-02: Analytics 00:00 VN rollup, multi-dim rollup, CSV >50 rows, no boot DELETE
  // ---------------------------------------------------------------------------
  {
    const anSrc = fs.readFileSync(path.join(ROOT, 'src', 'services', 'analytics', 'analyticsService.js'), 'utf8');
    const ensureFnSrc = anSrc.slice(
      anSrc.indexOf('async function ensureAnalyticsSchema'),
      anSrc.indexOf('function hashDailyIp')
    );
    assert.ok(!/DELETE\s+FROM\s+analytics_sessions/i.test(ensureFnSrc),
      'ensureAnalyticsSchema must not run historical DELETE on boot');
    assert.ok(anSrc.includes('pgAnalyticsSchemaPromise'), 'ensureAnalyticsSchema must use single-flight promise');
    assert.equal(typeof analyticsService.ensureAnalyticsSchema, 'function', 'ensureAnalyticsSchema must be exported');

    // Ingest >55 synthetic members to verify CSV export does NOT truncate at 50 rows
    const db = dbService.ensureDbLoaded();
    for (let i = 0; i < 55; i++) {
      const uid = `usr_p1_csv_${i}`;
      const member = {
        id: uid,
        code: `UP1CSV${i}`,
        name: `CSV Member ${i}`,
        phone: `09876${String(10000 + i).slice(-5)}`,
        role: 'user',
        passwordHash: 'x',
        balanceAvailable: 0
      };
      if (!db.users.some((u) => u.id === uid)) {
        db.users.push(member);
      }
      await analyticsService.ingestAnalyticsBatch({
        session: {
          sessionId: `ses_p1_csv_${i}`,
          visitorId: `vis_p1_csv_${i}`,
          landingView: 'home'
        },
        events: [
          {
            eventType: 'affiliate_link_created',
            platform: 'shopee',
            productId: `p1_prod_${i}`,
            productName: `P1 Product ${i}`
          }
        ],
        authUser: member,
        userAgent: 'Mozilla/5.0 (iPhone)',
        ip: '1.2.3.4'
      });
    }
    const csv = await analyticsService.buildAnalyticsCsv({ type: 'members', range: '7' });
    const dataLines = csv.trim().split('\n').slice(1);
    assert.ok(dataLines.length >= 55, `CSV members export must not truncate at 50 rows (got ${dataLines.length})`);

    const rollupRes = await analyticsService.rollupDailyAnalytics(3);
    assert.ok(Number(rollupRes?.rolledUp) >= 1, 'rollupDailyAnalytics must roll up at least 1 day');
    console.log(`PASS [P1-02]: Analytics CSV exported ${dataLines.length} rows (>50), rollup & schema verified.`);
  }

  // ---------------------------------------------------------------------------
  // 3. P1-03: Compare sales mapping, ROI adminShareAmount, shortener, compareCache, urlResolver
  // ---------------------------------------------------------------------------
  {
    // 3a. shopeeAdapter maps raw.sales
    const norm = normalizeShopeeRawProduct({
      itemId: '123456',
      shopId: '999',
      productName: 'Tai nghe Bluetooth Test',
      price: 250000,
      sales: '1,234',
      commissionRate: 5
    });
    assert.equal(norm.sales, 1234, 'normalizeShopeeRawProduct must map sales');

    // 3b. Open circuit throws CIRCUIT_OPEN instead of empty negative-cache result
    const circuitBreaker = require('../src/services/compare/circuitBreaker');
    for (let i = 0; i < 6; i++) circuitBreaker.recordFailure('shopee_openapi');
    for (let i = 0; i < 6; i++) circuitBreaker.recordFailure('shopee_addlivetag');
    await assert.rejects(
      () => fetchShopeeCandidates('tai nghe', { appId: 'a', appSecret: 'b', addlivetagApiKey: 'c' }),
      (err) => err && err.code === 'CIRCUIT_OPEN'
    );
    circuitBreaker.resetCircuitBreakers();
    console.log('PASS [P1-03a]: shopeeAdapter maps sales & open circuits throw CIRCUIT_OPEN.');

    // 3c. Loyalty ROI uses adminShareAmount (respects VIP 73/76/80% and boosts)
    const dbForRoi = dbService.ensureDbLoaded();
    const roiUser = {
      id: 'usr_roi_diamond_' + Date.now(),
      code: 'UROIDIA',
      name: 'Diamond ROI User',
      phone: '0933445566',
      passwordHash: 'x',
      role: 'user',
      balanceAvailable: 0
    };
    dbForRoi.users.push(roiUser);
    const cfgV2 = getNormalizedLeaderboardConfigV2(dbForRoi.settings);
    cfgV2.boards.spend.enabled = true;
    cfgV2.boards.spend.periodMode = 'monthly';
    cfgV2.boards.spend.minSpend = 100000;
    cfgV2.boards.spend.minApprovedOrders = 1;
    dbForRoi.settings.leaderboardConfigV2 = cfgV2;

    const roiDb = {
      users: [roiUser],
      settings: dbForRoi.settings,
      orders: [
        {
          id: 'ord_roi_1',
          orderSn: 'ROI1',
          platform: 'shopee',
          userId: roiUser.id,
          status: 'approved',
          orderAmount: 1000000,
          netCommission: 100000,
          userCashbackAmount: 80000,
          adminShareAmount: 20000,
          createdAt: '2026-11-15T10:00:00.000Z',
          updatedAt: '2026-11-15T10:00:00.000Z'
        }
      ],
      ledger: [],
      auditLogs: []
    };
    await settleSeasonRewards({
      db: roiDb,
      boardType: 'spend',
      rankedList: [
        { userId: roiUser.id, code: roiUser.code, displayName: roiUser.name, totalSpend: 1000000, totalCashback: 80000, approvedOrderCount: 1 }
      ],
      seasonWindow: { activePeriod: 'monthly', label: 'Tháng 11/2026' },
      seasonKeyOverride: '2026-11',
      adminUser: { id: 'admin', name: 'Admin' },
      withUserLock: async (_id, fn) => fn(),
      appendLedgerEntry: () => {},
      recalculateUserWallet: () => {},
      createNotification: async () => {},
      recordAuditLog: () => {},
      saveDb: async () => {}
    });
    const roi = await getSeasonRoiReport({ db: roiDb, limit: 5 });
    const novSeason = roi.seasons.find((s) => s.seasonKey === '2026-11');
    assert.ok(novSeason, 'Settled 2026-11 season must appear in ROI report');
    assert.equal(novSeason.netLiLaRevenueVnd, 20000, 'ROI must use actual adminShareAmount (20k), not hardcoded 30% (30k)');
    console.log('PASS [P1-03b]: Loyalty getSeasonRoiReport uses actual adminShareAmount.');

    // 3d. shortenerService rejects non-allowlisted providers; compareCache enforces https public URLs
    const untouched = await shortenUrl('https://shopee.vn/product/1/2', 'evil_provider');
    assert.equal(untouched, 'https://shopee.vn/product/1/2');
    const goodTok = signVerifiedProductToken({ platform: 'shopee', productId: '2', shopId: '1', detailLink: 'https://shopee.vn/product/1/2' });
    assert.equal(verifyProductToken(goodTok, 'shopee', '2')?.productLink, 'https://shopee.vn/product/1/2', 'Valid https shopee.vn token must verify with URL');
    const httpTok = signVerifiedProductToken({ platform: 'shopee', productId: '2', shopId: '1', detailLink: 'http://shopee.vn/product/1/2' });
    assert.equal(verifyProductToken(httpTok, 'shopee', '2'), null, 'HTTP canonical URL must be rejected');
    const credTok = signVerifiedProductToken({ platform: 'shopee', productId: '2', shopId: '1', detailLink: 'https://user:pass@shopee.vn/product/1/2' });
    assert.equal(verifyProductToken(credTok, 'shopee', '2'), null, 'URL with credentials must be rejected');
    const portTok = signVerifiedProductToken({ platform: 'shopee', productId: '2', shopId: '1', detailLink: 'https://shopee.vn:8443/product/1/2' });
    assert.equal(verifyProductToken(portTok, 'shopee', '2'), null, 'URL with non-443 port must be rejected');

    // 3e. urlResolver resets regex lastIndex & prevents TikTok itemId leakage on Shopee HTML
    const u1 = extractUrlsFromText('check vn.shp.ee/abc1234 now');
    const u2 = extractUrlsFromText('check vn.shp.ee/xyz5678 now');
    assert.equal(u1[0], 'https://vn.shp.ee/abc1234');
    assert.equal(u2[0], 'https://vn.shp.ee/xyz5678');
    const shopeeClean = cleanShopeeUrl('https://shopee.vn/product/111/222', '{"itemId":"9999999999999999999"}');
    assert.equal(shopeeClean.itemId, '222');
    console.log('PASS [P1-03c]: shortenerService, compareCache & urlResolver guards verified.');
  }

  // ---------------------------------------------------------------------------
  // 4. P1-03 HTTP Security & Endpoint Checks (Preview VIP, Cron, Password >128, Admin Reset, Reveal Audit, Settings Allowlist)
  // ---------------------------------------------------------------------------
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const db = dbService.ensureDbLoaded();
    const admin1 = db.users.find((u) => u.role === 'admin');
    const admin2 = {
      id: 'usr_p1_admin2_' + Date.now(),
      code: 'ADMIN2',
      name: 'Second Admin',
      phone: '0999888777',
      passwordHash: await dbService.hashPasswordAsync('AdminTwo!123'),
      role: 'admin',
      tokenVersion: 1,
      balanceAvailable: 0
    };
    db.users.push(admin2);
    const adminToken = dbService.createToken(admin1);

    // 4a. Password > 128 rejected on register & login
    const longPwd = 'A'.repeat(129);
    const regLong = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ name: 'Long', phone: '0912345678', password: longPwd })
    });
    assert.equal(regLong.status, 400);

    const loginLong = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
      body: JSON.stringify({ identifier: '0911223344', password: longPwd })
    });
    assert.equal(loginLong.status, 401);

    // 4b. Admin cannot reset another admin's password (403)
    const crossAdminReset = await fetch(`${baseUrl}/api/admin/users/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ userId: admin2.id, action: 'reset_password', newPassword: 'Hijacked!123' })
    });
    assert.equal(crossAdminReset.status, 403, 'Admin must not reset another admin password');

    // 4c. GET /api/admin/settings?reveal=true writes reveal_secrets audit log & sets Cache-Control: no-store
    const auditBefore = db.auditLogs.length;
    const revealRes = await fetch(`${baseUrl}/api/admin/settings?reveal=true`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(revealRes.status, 200);
    assert.equal(revealRes.headers.get('cache-control'), 'no-store');
    assert.ok(db.auditLogs.length > auditBefore);
    assert.equal(db.auditLogs[0].action, 'reveal_secrets');

    // 4d. GET /api/admin/dashboard sets Cache-Control: no-store
    const dashRes = await fetch(`${baseUrl}/api/admin/dashboard`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.headers.get('cache-control'), 'no-store');

    // 4e. POST /api/admin/settings rejects invalid modes & SSRF tiktokDeepLinkTemplate
    const badMode = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ shopeeMode: 'evil_mode' })
    });
    assert.equal(badMode.status, 400);

    const badTpl = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ tiktokDeepLinkTemplate: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.equal(badTpl.status, 400);

    const badShortener = await fetch(`${baseUrl}/api/admin/settings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ shortenerProvider: 'custom_evil' })
    });
    assert.equal(badShortener.status, 400);

    // 4f. Timing-safe cron endpoint rejects wrong token and accepts valid CRON_SECRET
    const badCron = await fetch(`${baseUrl}/api/cron/sync-shopee`, {
      headers: { Authorization: 'Bearer wrong-secret' }
    });
    assert.equal(badCron.status, 401);

    const okCron = await fetch(`${baseUrl}/api/cron/sync-shopee`, {
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
    });
    assert.equal(okCron.status, 200);

    // 4g. GET /api/health returns 200 without leaking ledgerAudit
    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ledgerAudit, undefined, '/api/health must not expose ledgerAudit details');

    console.log('PASS [P1-03d]: All HTTP security, cron, settings allowlist & health checks passed.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // ---------------------------------------------------------------------------
  // 5. P1-04 & P1-05: AdminHealthService unit coverage, Frontend/PWA/CSS/Config/CI contracts
  // ---------------------------------------------------------------------------
  {
    const nowMs = Date.parse('2026-12-05T00:00:00.000Z');
    const alerts = computeSystemHealthAlerts(
      {
        users: [
          { id: 'u1', balanceAvailable: 50000 },
          { id: 'u2', balanceAvailable: -10000 }
        ],
        ledger: [
          { userId: 'u1', amount: 40000 }, // mismatch!
          { userId: 'u2', amount: -10000 } // negative!
        ],
        orders: [
          { id: 'o1', userId: null, status: 'pending', createdAt: '2026-12-01T00:00:00.000Z' }
        ],
        withdrawals: [
          { id: 'w1', status: 'pending', createdAt: '2026-12-01T00:00:00.000Z' }
        ],
        settings: { syncFailureCount: 4 }
      },
      nowMs
    );
    const codes = alerts.map((a) => a.code);
    assert.deepEqual(codes.slice(0, 2).sort(), ['LEDGER_MISMATCH', 'SYNC_FAILING'], 'Critical alerts must sort first');
    assert.ok(codes.includes('NEGATIVE_WALLET'));
    assert.ok(codes.includes('UNASSIGNED_ORDERS'));
    assert.ok(codes.includes('STALE_WITHDRAWALS'));
    console.log('PASS [Unit]: computeSystemHealthAlerts covers all 5 operational alert classes.');

    // RuntimeConfig supports POSTGRES_URL & reports postback/settingsEncryption warnings cleanly
    const cfgChecks = inspectProductionConfig({
      JWT_SECRET: 'x'.repeat(48),
      ADMIN_PASSWORD: 'StrongPassword!2026',
      POSTGRES_URL: 'postgresql://u:p@db.example.com/app',
      KV_REST_API_URL: 'https://kv.upstash.io',
      KV_REST_API_TOKEN: 'tok'
    });
    assert.equal(cfgChecks.some((c) => c.status === 'FAIL'), false, 'POSTGRES_URL alias must pass database check');
    assert.ok(cfgChecks.some((c) => c.name === 'postback' && c.status === 'WARN'));
    assert.ok(cfgChecks.some((c) => c.name === 'settingsEncryption' && c.status === 'WARN'));

    // Frontend & PWA structural assertions
    const swJs = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(ROOT, 'public', 'styles.css'), 'utf8');
    const shibaJs = fs.readFileSync(path.join(ROOT, 'public', 'shibaCompanion.js'), 'utf8');
    const shibaCss = fs.readFileSync(path.join(ROOT, 'public', 'shibaCompanion.css'), 'utf8');
    const sessionJs = fs.readFileSync(path.join(ROOT, 'public', 'sessionManager.js'), 'utf8');
    const selectJs = fs.readFileSync(path.join(ROOT, 'public', 'selectPopup.js'), 'utf8');
    const hubJs = fs.readFileSync(path.join(ROOT, 'public', 'adminSettingsHub.js'), 'utf8');
    const loyJs = fs.readFileSync(path.join(ROOT, 'public', 'loyaltyRewards.js'), 'utf8');
    const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    const verifyYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'verify.yml'), 'utf8');

    const cacheVerMatch = swJs.match(/CACHE_NAME\s*=\s*'lila-pwa-v(\d+)'/);
    assert.ok(cacheVerMatch && Number(cacheVerMatch[1]) >= 84, 'sw.js CACHE_NAME must be bumped to >= lila-pwa-v84');
    assert.ok(swJs.includes("response.type === 'opaqueredirect'"), 'sw.js must guard opaqueredirect/null-body responses');
    const stylesAsset = (indexHtml.match(/\/styles\.css\?v=[0-9.]+/) || [])[0];
    const appAsset = (indexHtml.match(/\/app\.js\?v=[0-9.]+/) || [])[0];
    assert.ok(stylesAsset && swJs.includes(`"${stylesAsset}"`), 'styles.css version in index.html must match sw.js');
    assert.ok(appAsset && swJs.includes(`"${appAsset}"`), 'app.js version in index.html must match sw.js');
    assert.ok(stylesCss.includes('--z-confirm: 1100;') && stylesCss.includes('--z-toast: 2000;'));
    assert.ok(shibaJs.includes('.ref-sheet-overlay.is-open') && shibaJs.includes('.app-sheet-overlay.is-open'));
    assert.ok(shibaCss.includes('body:has(#view-leaderboard.active) .shiba-bubble'));
    assert.ok(sessionJs.includes('hts_auth_refresh_lock'), 'sessionManager must include localStorage mutex fallback');
    assert.ok(selectJs.includes('window.enhanceAppSelects = enhanceAppSelects'));
    assert.ok(hubJs.includes('window.lilaPublicConfig'));
    assert.ok(loyJs.includes('data-label="Mã kỳ"') && loyJs.includes('window.enhanceAppSelects'));
    assert.ok(vercelJson.rewrites.some((r) => r.source === '/admin' && r.destination === '/index.html'));
    assert.ok(verifyYml.includes('concurrency:') && verifyYml.includes('postgresql-client-18') && verifyYml.includes('test:analytics:postgres'));

    console.log('PASS [P1-04 & P1-05]: PWA v84 parity, z-index tokens, Shiba/Session/Loyalty/Hub & CI contracts verified.');
  }

  console.log('=== ALL P1 AUDIT REMEDIATION TESTS PASSED ✔ ===');
}

runTests().catch((err) => {
  console.error('P1 REMEDIATION TEST FAILED:', err);
  process.exit(1);
});
