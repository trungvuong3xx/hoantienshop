/* global window, document */
// Playwright Browser E2E for Đợt 3:
// 1. Customer converts Shopee link -> copies/opens link -> fires non-blocking POST /api/clicks/:clickId/open with exact clickId.
// 2. Admin opens LiLa Analytics -> "Truy vết đơn & Phễu 5 tầng" -> verifies independent Shopee & TikTok funnel cards render live,
//    saves a Tầng 3 Platform Click Snapshot, and inspects the clickId in Click Diagnostics Inspector with zero JS errors.
// Uses isolated local JSON fixture, never touches .env or production Postgres.

const assert = require('assert/strict');
const { fork } = require('child_process');

if (process.env.DOT3_E2E_WORKER === '1') {
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = '';
  process.env.POSTGRES_URL = '';
  process.env.TEST_DATABASE_URL = '';
  process.env.ADMIN_PHONE = '0909000333';
  process.env.ADMIN_PASSWORD = 'AdminDot3!123';
  const logger = require('../src/utils/logger');
  for (const k of ['log', 'logEnter', 'logLeave', 'warning', 'error']) logger[k] = () => {};
  const d = require('../src/services/dbService');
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
      id: 'usr_dot3_admin',
      code: 'ADM03',
      name: 'Admin E2E',
      phone: '0909000333',
      role: 'admin',
      tokenVersion: 1,
      passwordHash: d.hashPassword('AdminDot3!123'),
      createdAt: new Date().toISOString()
    },
    {
      id: 'usr_dot3_cust',
      code: 'UCUST03',
      name: 'Khách Hàng E2E',
      phone: '0901000333',
      role: 'user',
      tokenVersion: 1,
      passwordHash: d.hashPassword('CustDot3!123'),
      createdAt: new Date().toISOString()
    }
  );
  d.saveDb(db).then(() => {
    const app = require('../server');
    const server = app.listen(0, '127.0.0.1', () => {
      process.send({ port: server.address().port });
    });
    process.on('message', (msg) => {
      if (msg === 'stop') server.close(() => process.disconnect());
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
      env: { ...env, NODE_ENV: 'test', DOT3_E2E_WORKER: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    let browser;
    try {
      const { port } = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('Worker exited: ' + code)));
      });
      const base = `http://127.0.0.1:${port}`;
      browser = await chromium.launch({
        headless: true,
        executablePath:
          process.env.AUDIT_BROWSER ||
          (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
      });

      // Context 1: Customer creates link & clicks Copy (triggers non-blocking /api/clicks/:clickId/open)
      const custCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      await custCtx.route('**/*', (route) => {
        const u = route.request().url();
        if (new URL(u).origin === base) return route.continue();
        return route.abort();
      });
      const custPage = await custCtx.newPage();
      const pageErrors = [];
      custPage.on('pageerror', (e) => pageErrors.push(e.message));

      await custPage.goto(base, { waitUntil: 'domcontentloaded' });
      await custPage.locator('#openLoginBtn').click();
      await custPage.locator('#loginIdentifier').fill('0901000333');
      await custPage.locator('#loginPassword').fill('CustDot3!123');
      await custPage.locator('#doLoginBtn').click();
      await custPage.locator('#authModal').waitFor({ state: 'hidden' });

      const convertRespPromise = custPage.waitForResponse((r) => r.url().endsWith('/api/convert'));
      await custPage.locator('#productUrlInput').fill('https://shopee.vn/product/175753395/6065001847');
      await custPage.locator('#getCashbackLinkBtn').click();
      const convertData = await (await convertRespPromise).json();
      const clickId = convertData.items[0].clickId;
      assert.ok(clickId, 'Must generate clickId');

      const openAnchor = custPage.locator(`a.btn-open-aff[data-click-id="${clickId}"]`);
      await openAnchor.waitFor({ state: 'visible', timeout: 8000 });
      const copyBtn = custPage.locator(`button.btn-copy-inline[data-click-id="${clickId}"]`);
      const beaconPromise = custPage.waitForResponse(
        (r) => r.url().includes(`/api/clicks/${clickId}/open`) && r.request().method() === 'POST'
      );
      await copyBtn.click();
      const beaconRes = await (await beaconPromise).json();
      assert.equal(beaconRes.recorded, true, 'Non-blocking /open beacon must fire and record click open');
      await custCtx.close();

      // Context 2: Admin opens LiLa Analytics -> Attribution 5-Stage Funnel + Platform Clicks + Click Diagnostics
      const admCtx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
      await admCtx.route('**/*', (route) => {
        const u = route.request().url();
        if (new URL(u).origin === base) return route.continue();
        return route.abort();
      });
      const admPage = await admCtx.newPage();
      admPage.on('pageerror', (e) => pageErrors.push(e.message));

      await admPage.goto(base, { waitUntil: 'domcontentloaded' });
      await admPage.locator('#openLoginBtn').click();
      await admPage.locator('#loginIdentifier').fill('0909000333');
      await admPage.locator('#loginPassword').fill('AdminDot3!123');
      await admPage.locator('#doLoginBtn').click();
      await admPage.locator('#authModal').waitFor({ state: 'hidden' });

      await admPage.locator('[data-nav="admin"]:visible').first().click();
      await admPage.locator('[data-admin-tab="analytics"]:visible').first().click();
      await admPage.locator('#admAnSubtabs [data-an-subtab="attribution"]').waitFor({ state: 'visible', timeout: 10000 });
      await admPage.locator('#admAnSubtabs [data-an-subtab="attribution"]').click();

      // Verify both Shopee and TikTok 5-stage cards rendered
      await admPage.locator('#admAnAttrFunnelGrid .adm-attr-card.is-shopee').waitFor({ state: 'visible', timeout: 10000 });
      await admPage.locator('#admAnAttrFunnelGrid .adm-attr-card.is-tiktok').waitFor({ state: 'visible', timeout: 10000 });
      const shopeeCardText = await admPage.locator('#admAnAttrFunnelGrid .adm-attr-card.is-shopee').textContent();
      assert.ok(shopeeCardText.includes('Tầng 1') && shopeeCardText.includes('Tầng 2') && shopeeCardText.includes('Tầng 3'));

      // Save a Tầng 3 Platform Click Snapshot for Shopee (selectPopup enhances native select -> #admPlatClickPlatformChoice)
      await admPage.locator('#admPlatClickPlatformChoice').click();
      await admPage.locator('.app-choice-dialog .app-choice-option', { hasText: 'Shopee' }).click();
      await admPage.locator('#admPlatClickCount').fill('42');
      await admPage.locator('#admPlatClickNote').fill('Shopee Portal E2E');
      const saveSnapPromise = admPage.waitForResponse((r) => r.url().endsWith('/api/admin/analytics/platform-clicks') && r.request().method() === 'POST');
      await admPage.locator('#admPlatClickSaveBtn').click();
      assert.equal((await saveSnapPromise).status(), 200);
      await admPage.locator('#admPlatClickTableBody').filter({ hasText: '42' }).waitFor({ timeout: 8000 });

      // Inspect the customer clickId in Click Diagnostics Inspector
      await admPage.locator('#admClickDiagInput').fill(clickId);
      const diagPromise = admPage.waitForResponse((r) => r.url().includes('/api/admin/clicks/diagnose'));
      await admPage.locator('#admClickDiagBtn').click();
      assert.equal((await diagPromise).status(), 200);
      await admPage.locator('#admClickDiagResult .adm-diag-verdict').waitFor({ state: 'visible', timeout: 8000 });
      const diagText = await admPage.locator('#admClickDiagResult').textContent();
      assert.ok(diagText.includes(clickId) && diagText.includes('UCUST03') && diagText.includes('copy'), 'Diagnostics must display full 4-stage timeline with clickId, userCode and handoffMode');

      assert.deepEqual(pageErrors, []);
      await admCtx.close();
      console.log('PASS: Đợt 3 E2E — non-blocking /open beacon, 5-stage Shopee/TikTok funnel, Tầng 3 snapshot & Click Diagnostics Inspector verified in Chromium!');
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
    console.error('DOT3 BROWSER E2E FAILED:', err);
    process.exitCode = 1;
  });
}
