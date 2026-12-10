/* global window, document */
// Playwright Browser E2E for Đợt 2:
// 1. Shared-device isolation (ERR-06): User A creates Home Deal link -> logout wipes cache & DOM -> User B gets fresh clickId belonging ONLY to User B.
// 2. Android Chrome Compare/Home Deals gesture safety (ERR-10): after async API fetch, Android renders highlighted <a href="intent://..."> instead of silent blocked navigation.
// 3. Expired /go/:clickId -> /?link_expired=1 displays friendly toast and strips query param cleanly.
// Uses isolated JSON fixture, never touches .env or production Postgres.

const assert = require('assert/strict');
const { fork } = require('child_process');

if (process.env.DOT2_E2E_WORKER === '1') {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = '';
  process.env.POSTGRES_URL = '';
  process.env.TEST_DATABASE_URL = '';
  const logger = require('../src/utils/logger');
  for (const k of ['log', 'logEnter', 'logLeave', 'warning', 'error']) logger[k] = () => {};
  const d = require('../src/services/dbService');
  const { signVerifiedProductToken } = require('../src/services/tiktokCompareService');
  const db = d.ensureDbLoaded();
  db.users = [];
  db.orders = [];
  db.clicks = [];
  db.settings = {
    ...db.settings,
    shopeeMode: 'an_redir',
    shopeeAffiliateId: '17346310715',
    shortenerProvider: 'none'
  };
  db.users.push(
    {
      id: 'usr_e2e_a',
      code: 'UE2EA',
      name: 'User A',
      phone: '0901000001',
      role: 'user',
      tokenVersion: 1,
      passwordHash: d.hashPassword('PassA!12345'),
      createdAt: new Date().toISOString()
    },
    {
      id: 'usr_e2e_b',
      code: 'UE2EB',
      name: 'User B',
      phone: '0901000002',
      role: 'user',
      tokenVersion: 1,
      passwordHash: d.hashPassword('PassB!12345'),
      createdAt: new Date().toISOString()
    }
  );
  const sampleDealVerify = signVerifiedProductToken({
    platform: 'shopee',
    productId: '53019542563',
    shopId: '1862178474',
    detailLink: 'https://shopee.vn/product/1862178474/53019542563'
  });
  d.saveDb(db).then(() => {
    const app = require('../server');
    const server = app.listen(0, '127.0.0.1', () => {
      process.send({ port: server.address().port, sampleDealVerify });
    });
    process.on('message', (msg) => {
      if (msg === 'stop') server.close(() => process.disconnect());
      else if (msg === 'clicks') {
        const clicks = d.ensureDbLoaded().clicks.map((c) => ({
          clickId: c.clickId,
          userId: c.userId,
          userCode: c.userCode,
          platform: c.platform,
          source: c.source
        }));
        process.send({ clicks });
      }
    });
  }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
} else {
  (async () => {
    const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) =>
        ['PATH', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].includes(k.toUpperCase())
      )
    );
    const child = fork(__filename, [], {
      env: { ...env, NODE_ENV: 'test', DOT2_E2E_WORKER: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    let browser;
    try {
      const { port, sampleDealVerify } = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('Worker exited: ' + code)));
      });
      const base = `http://127.0.0.1:${port}`;
      const getClicks = () =>
        new Promise((resolve) => {
          child.once('message', (m) => resolve(m.clicks));
          child.send('clicks');
        });

      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.AUDIT_BROWSER ||
          (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
      });

      const androidUa =
        'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        userAgent: androidUa,
        hasTouch: true,
        isMobile: true
      });

      const mockDealPayload = {
        ok: true,
        group: 'worth_buying',
        category: 'all',
        fetchedAt: new Date().toISOString(),
        disclaimer: 'Fixture deals',
        items: [
          {
            platform: 'shopee',
            productId: '53019542563',
            shopId: '1862178474',
            title: 'Kem Chống Nắng Anessa 60ml Chính Hãng',
            price: 420000,
            estimatedCashback: 18500,
            rating: 4.9,
            sales: 12000,
            imageUrl: '',
            verifyToken: sampleDealVerify
          }
        ]
      };

      await context.route('**/*', (route) => {
        const u = route.request().url();
        if (u.startsWith(`${base}/api/deals/home`)) {
          return route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(mockDealPayload)
          });
        }
        if (new URL(u).origin === base) return route.continue();
        return route.abort();
      });

      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (e) => pageErrors.push(e.message));

      // 1. Expired /go/:clickId -> redirects to /?link_expired=1 -> shows friendly toast & cleans URL
      await page.goto(`${base}/go/missing_expired_clk_99`, { waitUntil: 'domcontentloaded' });
      await page.locator('#toast').filter({ hasText: 'hết hạn' }).waitFor({ timeout: 8000 });
      await page.waitForFunction(() => !window.location.search.includes('link_expired'));
      console.log('PASS: expired /go/:clickId redirects to /?link_expired=1, shows toast & cleans URL');

      // Wait for Home Deals shelf card to render
      const dealBuyBtn = page.locator('[data-hd-buy-id="53019542563"]');
      await dealBuyBtn.waitFor({ state: 'visible', timeout: 10000 });

      // 2. Login as User A -> Click Deal -> Must render highlighted Android intent:// anchor (ERR-10)
      await page.locator('#openLoginBtn').click();
      await page.locator('#loginIdentifier').fill('0901000001');
      await page.locator('#loginPassword').fill('PassA!12345');
      await page.locator('#doLoginBtn').click();
      await page.locator('#authModal').waitFor({ state: 'hidden' });

      const respAPromise = page.waitForResponse((r) => r.url().endsWith('/api/compare/shopee/link'));
      await dealBuyBtn.click();
      const respA = await (await respAPromise).json();
      assert.equal(respA.ok, true);
      assert.ok(respA.clickId);

      const anchorA = page.locator('[data-hd-feedback="shopee:53019542563"] a.hd-open-now');
      await anchorA.waitFor({ state: 'visible', timeout: 5000 });
      const hrefA = await anchorA.getAttribute('href');
      const clsA = await anchorA.getAttribute('class');
      assert.ok(
        hrefA.startsWith('intent://s.shopee.vn/an_redir?') && hrefA.includes(respA.clickId),
        'Android Chrome Home Deal must render intent:// anchor containing User A clickId'
      );
      assert.ok(
        clsA.includes('is-highlight'),
        'ERR-10: Android Chrome async intent:// must highlight manual tap button instead of silent blocked assign'
      );

      // 3. User A logs out -> DOM feedback & client link cache MUST be wiped cleanly (ERR-06)
      await page.locator('[data-nav="account"]:visible').first().click();
      await page.locator('#accountLogoutBtn').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#accountLogoutBtn').click();
      await page.locator('#confirmModalOkBtn').waitFor({ state: 'visible', timeout: 5000 });
      await page.locator('#confirmModalOkBtn').click();
      await page.waitForFunction(() => !document.body.classList.contains('is-authenticated'));
      const feedbackAfterLogout = await page.locator('[data-hd-feedback="shopee:53019542563"]').innerHTML();
      assert.equal(feedbackAfterLogout.trim(), '', 'ERR-06: Logout must clear rendered Home Deal affiliate anchor from DOM');

      // 4. User B logs in on SAME device/tab -> Clicks SAME Home Deal -> Must generate brand-new clickId for User B!
      await page.locator('#openLoginBtn').click();
      await page.locator('#loginIdentifier').fill('0901000002');
      await page.locator('#loginPassword').fill('PassB!12345');
      await page.locator('#doLoginBtn').click();
      await page.locator('#authModal').waitFor({ state: 'hidden' });

      const respBPromise = page.waitForResponse((r) => r.url().endsWith('/api/compare/shopee/link'));
      await dealBuyBtn.click();
      const respB = await (await respBPromise).json();
      assert.equal(respB.ok, true);
      assert.notEqual(respB.clickId, respA.clickId, 'ERR-06: User B must NEVER inherit User A clickId on shared device');

      const anchorB = page.locator('[data-hd-feedback="shopee:53019542563"] a.hd-open-now');
      await anchorB.waitFor({ state: 'visible', timeout: 5000 });
      const hrefB = await anchorB.getAttribute('href');
      assert.ok(hrefB.includes(respB.clickId) && !hrefB.includes(respA.clickId));

      const recordedClicks = await getClicks();
      const clickA = recordedClicks.find((c) => c.clickId === respA.clickId);
      const clickB = recordedClicks.find((c) => c.clickId === respB.clickId);
      assert.equal(clickA?.userCode, 'UE2EA');
      assert.equal(clickB?.userCode, 'UE2EB');
      assert.deepEqual(pageErrors, []);
      console.log('PASS: ERR-06 shared-device isolation (User A -> Logout -> User B) & ERR-10 Android intent:// highlight verified in Chromium!');
    } finally {
      if (browser) await browser.close();
      if (child.exitCode === null) {
        await new Promise((resolve) => {
          child.once('exit', resolve);
          child.send('stop');
        });
      }
    }
  })().catch((err) => {
    console.error('DOT2 BROWSER E2E FAILED:', err);
    process.exitCode = 1;
  });
}
