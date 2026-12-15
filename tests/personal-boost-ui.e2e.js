/* global document, window */
process.env.NODE_ENV = 'test';
process.env.ADMIN_PHONE = '0900000199';
process.env.ADMIN_PASSWORD = 'BoostUiAdmin!123';
const assert = require('assert/strict');
const { chromium } = require('playwright');
const {
  ensureDbLoaded,
  saveDb,
  hashPassword
} = require('../src/services/dbService');

const PROD_VIP_TIERS = [
  { code: 'bronze', name: 'Thành viên Đồng', icon: '🥉', minSpend: 0, cashbackPercent: 70 },
  { code: 'silver', name: 'Thành viên Bạc', icon: '🥈', minSpend: 5000000, cashbackPercent: 72 },
  { code: 'gold', name: 'Thành viên Vàng', icon: '🥇', minSpend: 10000000, cashbackPercent: 75 },
  { code: 'diamond', name: 'Thành viên Kim Cương', icon: '💎', minSpend: 20000000, cashbackPercent: 80 }
];

async function loginViaUi(page, baseUrl, identifier, password) {
  await page.route('**/*', (route) => {
    try {
      return new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort();
    } catch {
      return route.abort();
    }
  });
  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('#openLoginBtn').click();
  await page.locator('#loginIdentifier').fill(identifier);
  await page.locator('#loginPassword').fill(password);
  await page.locator('#doLoginBtn').click();
  await page.locator('#authModal').waitFor({ state: 'hidden', timeout: 10000 });
}

async function run() {
  console.log('=== PLAYWRIGHT E2E: PERSONAL BOOST ADMIN & CUSTOMER VIP UI ===');
  const db = ensureDbLoaded();
  db.settings.vipTiersEnabled = true;
  db.settings.vipTiers = PROD_VIP_TIERS;
  db.settings.cashbackPercent = 70;
  db.settings.taxDeductPercent = 10;
  db.settings.personalBoostFeatureEnabled = true;

  const uRegular = {
    id: 'usr_ui_pb_1',
    code: 'UIPB01',
    name: 'Khách Boost UI',
    phone: '0933111222',
    email: 'uipb01@example.com',
    passwordHash: hashPassword('Fixture!123'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    totalApprovedSpend: 0,
    vipTier: 'bronze',
    customCashbackPercent: null,
    createdAt: new Date().toISOString()
  };
  const uCustom = {
    id: 'usr_ui_pb_custom',
    code: 'UIPB85',
    name: 'Khách Tỷ Lệ Riêng 85',
    phone: '0933111333',
    email: 'uipb85@example.com',
    passwordHash: hashPassword('Fixture!123'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    totalApprovedSpend: 0,
    vipTier: 'bronze',
    customCashbackPercent: 85,
    personalBoost: {
      configuredBoostPercent: 10,
      maxOrders: 3,
      enabled: true,
      showBadge: true,
      cycleId: 'pb_ui_custom_1',
      startedAt: new Date().toISOString()
    },
    createdAt: new Date().toISOString()
  };
  db.users.push(uRegular, uCustom);
  await saveDb(db);

  const app = require('../server');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const browser = await chromium.launch({
    headless: true,
    executablePath:
      process.env.AUDIT_BROWSER ||
      (process.platform === 'win32'
        ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
        : undefined)
  });

  try {
    const pageErrors = [];

    // ------------------------------------------------------------------
    // 1. Admin configures Personal Boost in #userManageModal (Desktop 1280px)
    // ------------------------------------------------------------------
    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 860 } });
    const adminPage = await adminCtx.newPage();
    adminPage.on('pageerror', (e) => pageErrors.push(`admin: ${e.message}`));
    await loginViaUi(adminPage, baseUrl, '0900000199', 'BoostUiAdmin!123');
    await adminPage.locator('[data-nav="admin"]:visible').first().click();
    await adminPage.locator('[data-admin-tab="users"]').click();
    await adminPage.waitForSelector('#admUsersTableBody button[data-manage-user="usr_ui_pb_1"]', { timeout: 10000 });
    await adminPage.click('#admUsersTableBody button[data-manage-user="usr_ui_pb_1"]');
    await adminPage.waitForSelector('#userManageModal:not(.hidden)');

    // Verify showBadge checkbox is unchecked by default
    const defaultShowBadge = await adminPage.isChecked('#manageBoostShowBadge');
    assert.equal(defaultShowBadge, false, 'UI: showBadge checkbox MUST default to unchecked (false)');

    // Verify live validation blocks >100% (70 + 35 = 105%)
    await adminPage.fill('#manageBoostPercent', '35');
    await adminPage.waitForSelector('#manageBoostLiveValidation:not(.hidden)');
    assert.equal(await adminPage.isDisabled('#btnSavePersonalBoost'), true, 'UI: Save button disabled when total > 100%');

    // Configure valid +10% for 3 orders with showBadge = FALSE first
    await adminPage.fill('#manageBoostPercent', '10');
    await adminPage.fill('#manageBoostMaxOrders', '3');
    assert.equal(await adminPage.isDisabled('#btnSavePersonalBoost'), false);
    await adminPage.click('#btnSavePersonalBoost');
    await adminPage.waitForFunction(() => {
      const el = document.getElementById('manageBoostHeaderBadge');
      return el && el.textContent.includes('Đang áp dụng');
    });
    assert.equal(await adminPage.textContent('#manageBoostEffectiveRate'), '80%');
    assert.equal(await adminPage.textContent('#manageBoostRemaining'), '3 đơn');
    console.log('  PASS: Admin #userManageModal live validation & Personal Boost configuration verified');

    // ------------------------------------------------------------------
    // 2. Customer VIP Card with showBadge = FALSE (B17: hidden badge, real tier preserved)
    // ------------------------------------------------------------------
    const userCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const userPage = await userCtx.newPage();
    userPage.on('pageerror', (e) => pageErrors.push(`user: ${e.message}`));
    let lastMePayload = null;
    userPage.on('response', async (res) => {
      if (res.url().includes('/api/user/me')) {
        try { lastMePayload = await res.json(); } catch (_) {}
      }
    });
    await loginViaUi(userPage, baseUrl, '0933111222', 'Fixture!123');
    await userPage.locator('[data-nav="wallet"]:visible').first().click();
    await userPage.waitForSelector('#userVipCard:not(.hidden)');
    assert.equal(await userPage.textContent('#userEffectiveRateBadge'), 'Hoàn 70%');
    assert.ok((await userPage.textContent('#userVipBadge')).includes('Đồng'), 'Real VIP tier Đồng must stay unchanged');
    assert.equal(await userPage.isVisible('#userPersonalBoostRow'), false, 'B17: Hidden badge must not render');
    assert.equal(lastMePayload?.personalBoostPublic, null, 'B17: Network /api/user/me must return personalBoostPublic=null');
    console.log('  PASS: B17 Customer VIP Card hides boost badge & API metadata when showBadge=false');

    // ------------------------------------------------------------------
    // 3. Admin enables showBadge = TRUE -> Customer sees active badge in Wallet & Account tabs
    // ------------------------------------------------------------------
    await adminPage.check('#manageBoostShowBadge');
    await adminPage.click('#btnSavePersonalBoost');
    await adminPage.waitForFunction(() => {
      const box = document.getElementById('manageBoostStatusBox');
      return box && box.textContent.includes('Hiển thị khách: Có');
    });

    await userPage.reload({ waitUntil: 'domcontentloaded' });
    await userPage.locator('[data-nav="wallet"]:visible').first().click();
    await userPage.waitForSelector('#userPersonalBoostRow:not(.hidden)');
    const activeBadgeTxt = await userPage.textContent('#userPersonalBoostBadge');
    assert.ok(activeBadgeTxt.includes('Bonus 10%') && activeBadgeTxt.includes('Còn 3/3 đơn'), `Unexpected active badge: ${activeBadgeTxt}`);
    assert.equal(await userPage.textContent('#userEffectiveRateBadge'), 'Hoàn 70%', 'displayRate stays 70% (boost is separate badge)');
    // Check Account tab pill too
    await userPage.locator('[data-nav="account"]:visible').first().click();
    await userPage.waitForSelector('#accountPersonalBoostBadge:not(.hidden)');
    assert.ok((await userPage.textContent('#accountPersonalBoostBadge')).includes('Bonus 10%'));
    console.log('  PASS: B16 Active Boost badge renders in both Wallet VIP card & Account tab');

    // ------------------------------------------------------------------
    // 4. Exhausted state -> neutral gray badge (B27)
    // ------------------------------------------------------------------
    const liveDb = ensureDbLoaded();
    const cycleId = liveDb.users.find((u) => u.id === uRegular.id).personalBoost.cycleId;
    for (let i = 1; i <= 3; i++) {
      liveDb.orders.unshift({
        id: `ord_ui_exh_${i}`,
        orderSn: `UI_EXH_${i}`,
        platform: 'shopee',
        userId: uRegular.id,
        userCode: uRegular.code,
        productName: `SP Exhausted ${i}`,
        orderAmount: 100000,
        grossCommission: 10000,
        taxAmount: 1000,
        netCommission: 9000,
        totalCommission: 9000,
        cashbackRate: 80,
        lockedCashbackRate: 80,
        baseCashbackRate: 70,
        personalBoostPercent: 10,
        personalBoostCycleId: cycleId,
        userCashbackAmount: 7200,
        adminShareAmount: 1800,
        status: 'pending',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      });
    }
    await saveDb(liveDb);
    await userPage.reload({ waitUntil: 'domcontentloaded' });
    await userPage.locator('[data-nav="wallet"]:visible').first().click();
    await userPage.waitForSelector('#userPersonalBoostBadge.is-exhausted');
    const exhTxt = await userPage.textContent('#userPersonalBoostBadge');
    assert.ok(exhTxt.includes('Đã dùng hết Bonus (3/3 đơn)'), `Unexpected exhausted badge: ${exhTxt}`);
    console.log('  PASS: B27 Exhausted boost displays neutral gray badge');

    // UAT-BUG-02: Logout must clear both #accountPersonalBoostBadge AND #userPersonalBoostBadge DOM nodes
    await userPage.locator('[data-nav="account"]:visible').first().click();
    await userPage.locator('#accountLogoutBtn').click();
    await userPage.waitForSelector('#confirmActionModal:not(.hidden)');
    await userPage.locator('#confirmModalOkBtn').click();
    await userPage.waitForSelector('#openLoginBtn:visible', { timeout: 8000 });
    await userPage.waitForTimeout(150);
    const logoutDomClean = await userPage.evaluate(() => ({
      vipRowHidden: document.getElementById('userPersonalBoostRow')?.classList.contains('hidden'),
      vipBadgeText: document.getElementById('userPersonalBoostBadge')?.textContent?.trim() || '',
      accPillText: document.getElementById('accountPersonalBoostBadge')?.textContent?.trim() || ''
    }));
    assert.equal(logoutDomClean.vipRowHidden, true, 'UAT-BUG-02: #userPersonalBoostRow must be hidden after logout');
    assert.equal(logoutDomClean.vipBadgeText, '', 'UAT-BUG-02: #userPersonalBoostBadge text must be cleared after logout');
    assert.equal(logoutDomClean.accPillText, '', 'UAT-BUG-02: #accountPersonalBoostBadge text must be cleared after logout');
    console.log('  PASS: UAT-BUG-02 Logout DOM cleanup verified');

    // ------------------------------------------------------------------
    // 5. Custom override 85% + Boost +10% -> displays "Hoàn 85%" & hides boost badge (B39)
    // ------------------------------------------------------------------
    const customCtx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const customPage = await customCtx.newPage();
    customPage.on('pageerror', (e) => pageErrors.push(`custom: ${e.message}`));
    await loginViaUi(customPage, baseUrl, '0933111333', 'Fixture!123');
    await customPage.locator('[data-nav="wallet"]:visible').first().click();
    await customPage.waitForSelector('#userVipCard:not(.hidden)');
    assert.equal(await customPage.textContent('#userEffectiveRateBadge'), 'Hoàn 85%', 'B39: Custom override 85% must display Hoàn 85%');
    assert.equal(await customPage.isVisible('#userPersonalBoostRow'), false, 'B39: Custom override hides boost badge');
    console.log('  PASS: B39 Custom rate 85% displays correctly on VIP Card');

    // ------------------------------------------------------------------
    // 6. Responsive Viewport Sweep (Mobile 320..430px & Desktop 1280/1440px)
    // ------------------------------------------------------------------
    for (const width of [320, 360, 375, 390, 412, 430, 1280, 1440]) {
      await adminPage.setViewportSize({ width, height: 820 });
      await adminPage.waitForTimeout(80);
      const overflowPx = await adminPage.evaluate(() => {
        const modal = document.querySelector('#userManageModal .modal-box');
        if (!modal) return 0;
        const rect = modal.getBoundingClientRect();
        return Math.max(0, Math.round(rect.right - window.innerWidth));
      });
      assert.ok(overflowPx <= 2, `Admin #userManageModal overflows horizontally at ${width}px by ${overflowPx}px`);
    }
    for (const width of [320, 360, 375, 390, 412, 430, 1280, 1440]) {
      await userPage.setViewportSize({ width, height: 820 });
      await userPage.waitForTimeout(60);
      const cardOverflow = await userPage.evaluate(() => {
        const card = document.getElementById('userVipCard');
        if (!card) return 0;
        return Math.max(0, Math.round(card.getBoundingClientRect().right - window.innerWidth));
      });
      assert.ok(cardOverflow <= 2, `Customer #userVipCard overflows horizontally at ${width}px by ${cardOverflow}px`);
    }
    assert.deepEqual(pageErrors, [], `Zero uncaught pageerrors expected: ${pageErrors.join('; ')}`);
    console.log('  PASS: Responsive viewport sweep (320px, 360px, 375px, 390px, 412px, 430px, 1280px, 1440px) verified');

    await adminCtx.close();
    await userCtx.close();
    await customCtx.close();
    console.log('\n🎉 PLAYWRIGHT PERSONAL BOOST UI E2E SUITE PASSED 100%!');
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

run().catch((err) => {
  console.error('PLAYWRIGHT PERSONAL BOOST UI E2E FAILED:', err);
  process.exit(1);
});
