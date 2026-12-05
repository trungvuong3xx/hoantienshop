/* global window, document */
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';

const assert = require('assert/strict');
const fs = require('fs');
const { ensureDbLoaded, hashPassword } = require('../src/services/dbService');

async function run() {
  console.log('=== STARTING MULTI-TAB & EXPIRED SESSION E2E TEST SUITE ===');

  let playwright;
  try {
    playwright = require('playwright');
  } catch {
    console.log('SKIP: Playwright unavailable');
    return;
  }

  const execPath =
    process.env.AUDIT_BROWSER ||
    (process.platform === 'win32' && fs.existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe')
      ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
      : undefined);

  const app = require('../server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const db = ensureDbLoaded();
  db.users = [
    {
      id: 'usr_e2e_session_1',
      code: 'REF-E2ESESS',
      name: 'Session Tester',
      phone: '0905556667',
      passwordHash: hashPassword('TestPass123!'),
      role: 'user',
      vipTier: 'bronze',
      tokenVersion: 1,
      balanceAvailable: 0,
      balancePending: 0
    }
  ];
  db.clicks = [];
  db.refreshTokens = [];

  let browser;
  try {
    browser = await playwright.chromium.launch({ headless: true, executablePath: execPath });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });

    const page1 = await context.newPage();
    const page2 = await context.newPage();
    await context.route('**/*', (route) =>
      new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort()
    );

    // Log in on Tab 1
    await page1.goto(baseUrl, { waitUntil: 'load' });
    await page1.locator('#openLoginBtn').click();
    await page1.waitForSelector('#authModal:not(.hidden)');
    await page1.locator('#loginIdentifier').fill('0905556667');
    await page1.locator('#loginPassword').fill('TestPass123!');
    await page1.locator('#doLoginBtn').click();
    await page1.waitForSelector('body.is-authenticated');

    // Open Tab 2 on same authenticated session
    await page2.goto(baseUrl, { waitUntil: 'load' });
    await page2.waitForSelector('body.is-authenticated');

    // CASE A: Simulate access cookie expiry ONLY (delete hts_auth while keeping hts_refresh + hts_token).
    // Converting a link must transparently refresh via hts_refresh and attribute click to user (0 GUEST clicks!).
    const cookiesBefore = await context.cookies();
    const refreshOnly = cookiesBefore.filter((c) => c.name !== 'hts_auth');
    await context.clearCookies();
    await context.addCookies(refreshOnly);

    const clicksBeforeA = db.clicks.length;
    await page1.locator('#productUrlInput').fill('https://shopee.vn/product/99999/88888');
    await page1.locator('#getCashbackLinkBtn').click();
    await page1.waitForSelector('#resultCardsList .btn-open-aff');
    assert.equal(await page1.locator('#resultCardsList .guest-card-note').count(), 0, 'Case A must not show guest-card-note');

    const newClicksA = db.clicks.slice(clicksBeforeA);
    assert.equal(newClicksA.length, 1, 'Case A must create 1 authenticated click');
    assert.equal(newClicksA[0].userId, 'usr_e2e_session_1', 'Case A click must belong to logged-in user');
    assert.equal(newClicksA[0].userCode, 'REF-E2ESESS');

    // CASE C (Concurrent refresh across Tab 1 & Tab 2): drop hts_auth again and trigger parallel refreshes
    // Must succeed for both tabs AND reuse the first tab's refresh (<= 1 network call to /api/auth/refresh)
    const cookiesAfterA = await context.cookies();
    await context.clearCookies();
    await context.addCookies(cookiesAfterA.filter((c) => c.name !== 'hts_auth'));

    let caseCRefreshCalls = 0;
    const countRefresh = (req) => {
      if (req.url().includes('/api/auth/refresh') && req.method() === 'POST') {
        caseCRefreshCalls += 1;
      }
    };
    page1.on('request', countRefresh);
    page2.on('request', countRefresh);

    // Ensure lastRefreshOkAt is older than 2s before starting Case C so Tab 1 actually performs 1 network refresh
    await page1.evaluate(() => {
      window.localStorage.setItem('hts_last_refresh_ok_at', String(Date.now() - 10000));
    });

    const [ok1, ok2] = await Promise.all([
      page1.evaluate(() => window.LilaSession.refresh({ reason: 'e2e_concurrent' })),
      page2.evaluate(() => window.LilaSession.refresh({ reason: 'e2e_concurrent' }))
    ]);
    page1.off('request', countRefresh);
    page2.off('request', countRefresh);
    assert.ok(ok1 && ok2, 'Case C concurrent multi-tab refresh must succeed for both tabs without false logout');
    assert.equal(caseCRefreshCalls, 1, `Case C must reuse peer tab refresh (expected 1 network call, got ${caseCRefreshCalls})`);

    // CASE C2: Multi-tab logout sync — clicking logout on Tab 1 must log out Tab 1 AND sync Tab 2 to guest UI
    await page1.locator('#logoutBtn').click();
    await page1.waitForSelector('#openLoginBtn');
    await page2.waitForFunction(() => !document.body.classList.contains('is-authenticated'));

    // Re-login on Tab 1 cleanly for Case B test
    await page1.locator('#openLoginBtn').click();
    await page1.waitForSelector('#authModal:not(.hidden)');
    await page1.locator('#loginIdentifier').fill('0905556667');
    await page1.locator('#loginPassword').fill('TestPass123!');
    await page1.locator('#doLoginBtn').click();
    await page1.waitForSelector('body.is-authenticated');

    // CASE B: Both hts_auth AND hts_refresh expired/cleared on browser -> converting MUST NOT create a GUEST click,
    // must clear session, preserve #productUrlInput value, and open login modal!
    await context.clearCookies();
    const clicksBeforeB = db.clicks.length;
    const testLinkB = 'https://shopee.vn/product/77777/66666';
    await page1.locator('#productUrlInput').fill(testLinkB);
    await page1.locator('#getCashbackLinkBtn').click();

    await page1.waitForSelector('#authModal:not(.hidden)');
    const remainingClicks = db.clicks.slice(clicksBeforeB);
    assert.equal(remainingClicks.length, 0, 'Case B MUST NOT create any GUEST click when refresh fails');
    const preservedUrl = await page1.locator('#productUrlInput').inputValue();
    assert.equal(preservedUrl, testLinkB, 'Case B must preserve user pasted URL for seamless re-login');

    console.log('=== ALL MULTI-TAB & EXPIRED SESSION E2E TESTS PASSED! ===');
  } finally {
    await browser?.close();
    await new Promise((r) => server.close(r));
  }
}

run().catch((err) => {
  console.error('E2E TEST FAILED:', err);
  process.exit(1);
});
