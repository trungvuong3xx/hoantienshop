'use strict';
/* global document, window */

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { buildCsv, sample } = require('./test_csv_import');

const SHOT_DIR = 'C:/Users/Admin/.gemini/antigravity/brain/1f3af8b3-3011-4253-97c2-0ea86f6826b9/multi_item_screenshots';

if (process.env.MI_UI_WORKER === '1') {
  process.env.NODE_ENV = 'test';
  process.env.TEST_DATABASE_URL = '';
  process.env.ADMIN_PHONE = '0900222111';
  process.env.ADMIN_PASSWORD = 'MiUiFixture!123';
  const logger = require('../src/utils/logger');
  for (const key of ['log', 'logEnter', 'logLeave', 'warning', 'error']) logger[key] = () => {};
  const d = require('../src/services/dbService');
  const db = d.ensureDbLoaded();
  db.settings.referralBountyAmount = 0;
  db.settings.taxDeductPercent = 10;
  db.settings.cashbackPercent = 70;
  db.settings.personalBoostKillSwitch = false;
  db.users.push({
    id: 'mi-e2e-user',
    code: 'MIE2EUSER',
    name: 'Khach E2E Multi',
    phone: '0900222999',
    role: 'user',
    tokenVersion: 1,
    passwordHash: d.hashPassword('MiUiFixture!123'),
    personalBoost: {
      enabled: true,
      percent: 10,
      maxOrders: 3,
      showBadge: false,
      cycleId: 'cycle-e2e-1',
      startedAt: '2026-12-01T00:00:00.000Z'
    }
  });
  db.clicks.push({
    clickId: 'MIE2ETRACK',
    userId: 'mi-e2e-user',
    userCode: 'MIE2EUSER',
    platform: 'shopee',
    affiliateUrl: 'https://shopee.vn/product/1/2',
    createdAt: new Date().toISOString()
  });
  // Legacy order without networkItems
  db.orders.push({
    id: 'legacy-ord-1',
    orderSn: 'LEGACY_NO_ITEMS',
    platform: 'shopee',
    userId: 'mi-e2e-user',
    userCode: 'MIE2EUSER',
    productName: 'Đơn hàng cũ không có JSONB',
    orderAmount: 100000,
    grossCommission: 10000,
    taxAmount: 1000,
    netCommission: 9000,
    userCashbackAmount: 6300,
    adminShareAmount: 2700,
    status: 'approved',
    createdAt: '2026-12-10T10:00:00.000Z',
    updatedAt: '2026-12-10T10:00:00.000Z'
  });
  d.saveDb(db)
    .then(() => {
      const server = require('../server').listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
      process.on('message', (msg) => {
        if (msg === 'stop') server.close(() => process.disconnect());
      });
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
} else {
  (async () => {
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const { chromium } = require('playwright');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        ['PATH', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].includes(key.toUpperCase())
      )
    );
    const child = fork(__filename, [], {
      env: { ...env, NODE_ENV: 'test', MI_UI_WORKER: '1' },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    let browser;
    try {
      const { port } = await new Promise((resolve, reject) => {
        child.once('message', resolve);
        child.once('error', reject);
        child.once('exit', (code) => reject(new Error('Fixture exited: ' + code)));
      });
      const base = 'http://127.0.0.1:' + port;
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.AUDIT_BROWSER || (process.platform === 'win32' ? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : undefined)
      });

      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));

      // 1. Admin login & import 2-item CSV
      await page.goto(base);
      await page.locator('#openLoginBtn').click();
      await page.locator('#loginIdentifier').fill('0900222111');
      await page.locator('#loginPassword').fill('MiUiFixture!123');
      await page.locator('#doLoginBtn').click();
      await page.locator('#authModal').waitFor({ state: 'hidden' });
      await page.locator('[data-nav="admin"]:visible').first().click();

      const row1 = sample({
        'ID đơn hàng': '261225S4C6SDM0',
        'Trạng thái đặt hàng': 'Hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Hoàn thành',
        'Thời Gian Đặt Hàng': '2026-12-25 10:00:00',
        'Sub_id1': 'MIE2ETRACK',
        'Item id': '27719146088',
        'ID Model': '1.08526E+11',
        'Tên Item': 'Bưởi Đoan Hùng Sấy Dẻo Mật Ong CokcokFood, Ăn Vặt Healthy Ít Ngọt, Giàu Vitamin C, Tăng Cường Miễn Dịch,Tốt Cho Tiêu Hóa',
        'Số lượng': '1',
        'Giá(₫)': '55250',
        'Giá trị đơn hàng (₫)': '55250',
        'Tổng hoa hồng sản phẩm(₫)': '5801.25',
        'Tổng hoa hồng đơn hàng(₫)': '12048.75'
      });
      const row2 = sample({
        'ID đơn hàng': '261225S4C6SDM0',
        'Trạng thái đặt hàng': 'Hoàn thành',
        'Trạng thái sản phẩm liên kết': 'Hoàn thành',
        'Thời Gian Đặt Hàng': '2026-12-25 10:00:00',
        'Sub_id1': 'MIE2ETRACK',
        'Item id': '47752774005',
        'ID Model': '3.50266E+11',
        'Tên Item': '[Combo Bánh Eatclean] Bánh Yến Mạch Khoai Lang Tím & Lúa Mì Khoai Môn Không Đường CokCokFood, Ăn Kiêng Healthy, Ít Calo',
        'Số lượng': '1',
        'Giá(₫)': '59500',
        'Giá trị đơn hàng (₫)': '59500',
        'Tổng hoa hồng sản phẩm(₫)': '6247.5',
        'Tổng hoa hồng đơn hàng(₫)': '0'
      });
      await page.locator('#admCsvInput').setInputFiles({
        name: 'AffiliateCommissionReport_202612251000.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(buildCsv([row1, row2]))
      });
      await page.locator('#confirmModalOkBtn').waitFor({ state: 'visible' });
      const confirmTxt = await page.locator('#confirmActionModal').textContent();
      assert.match(confirmTxt, /Đơn nhiều sản phẩm: 1 đơn \(2 sản phẩm con\)/);
      const importResp = page.waitForResponse((r) => r.url().endsWith('/api/admin/import-orders'));
      await page.locator('#confirmModalOkBtn').click();
      assert.equal((await importResp).status(), 200);
      await page.locator('#admOrdersTableBody .ord-items-chip').first().waitFor({ state: 'visible' });
      await page.screenshot({ path: path.join(SHOT_DIR, '01_admin_list_desktop.png') });

      // Open Admin Order Detail Modal (Desktop)
      await page.locator('#admOrdersTableBody .ord-items-chip').first().click();
      await page.locator('#adminOrderDetailModal').waitFor({ state: 'visible' });
      await page.locator('#admOrdDetailBody .ord-subitems-table').waitFor({ state: 'visible' });
      await page.waitForTimeout(300);
      const admDetailText = await page.locator('#admOrdDetailBody').textContent();
      assert.match(admDetailText, /Bưởi Đoan Hùng/);
      assert.match(admDetailText, /Bánh Yến Mạch/);
      assert.match(admDetailText, /Hoa hồng/);
      assert.match(admDetailText, /Boost riêng \+10%/);
      const admLayoutCheck = await page.evaluate(() => {
        const box = document.querySelector('#adminOrderDetailModal .modal-box');
        const rows = [...document.querySelectorAll('#admOrdDetailBody .ord-subitems-table tbody tr')];
        return {
          boxWidth: box ? Math.round(box.getBoundingClientRect().width) : 0,
          maxRowHeight: rows.length ? Math.max(...rows.map((r) => Math.round(r.getBoundingClientRect().height))) : 0
        };
      });
      assert.ok(admLayoutCheck.boxWidth >= 760, `Admin detail modal must be wide (>=760px), got ${admLayoutCheck.boxWidth}px`);
      assert.ok(admLayoutCheck.maxRowHeight <= 105, `Admin sub-item row must stay compact (<=105px), got ${admLayoutCheck.maxRowHeight}px`);
      await page.screenshot({ path: path.join(SHOT_DIR, '02_admin_detail_desktop.png'), animations: 'disabled' });

      // Admin Order Detail Modal (Mobile 390x844)
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(250);
      await page.locator('#admOrdDetailBody .ord-subitems-cards').waitFor({ state: 'visible' });
      const admMobOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(admMobOverflow, false, 'Admin mobile detail must have zero horizontal overflow');
      await page.screenshot({ path: path.join(SHOT_DIR, '02b_admin_detail_mobile.png'), animations: 'disabled' });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('#closeAdmOrdDetailBtn').click();

      // 2. Customer context (hidden Personal Boost showBadge=false)
      const custCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const cPage = await custCtx.newPage();
      await cPage.route('**/*', (route) => (new URL(route.request().url()).origin === base ? route.continue() : route.abort()));
      const apiBodies = [];
      cPage.on('response', async (r) => {
        if (r.url().includes('/api/user/')) {
          try { apiBodies.push({ url: r.url(), text: await r.text() }); } catch { /* ignore */ }
        }
      });
      await cPage.goto(base);
      await cPage.locator('#openLoginBtn').click();
      await cPage.locator('#loginIdentifier').fill('0900222999');
      await cPage.locator('#loginPassword').fill('MiUiFixture!123');
      await cPage.locator('#doLoginBtn').click();
      await cPage.locator('#authModal').waitFor({ state: 'hidden' });
      await cPage.locator('[data-nav="orders"]:visible').first().click();
      await cPage.locator('#userOrdersTableBody .ord-items-chip').first().waitFor({ state: 'visible' });
      await cPage.screenshot({ path: path.join(SHOT_DIR, '03_customer_list_desktop.png') });

      // Click multi-item order -> open bottom sheet/modal
      await cPage.locator('#userOrdersTableBody tr[data-order-detail-id]', { hasText: '261225S4C6SDM0' }).click();
      await cPage.locator('#orderDetailSheetOverlay.is-open').waitFor({ state: 'visible' });
      await cPage.locator('#orderDetailSheetBody .ord-subitems-table').waitFor({ state: 'visible' });
      await cPage.waitForTimeout(300);
      const custSheetText = await cPage.locator('#orderDetailSheetBody').textContent();
      assert.match(custSheetText, /Chi tiết sản phẩm \(2 món\)/);
      assert.match(custSheetText, /Bưởi Đoan Hùng/);
      assert.match(custSheetText, /Bánh Yến Mạch/);
      assert.equal(/Hoa hồng|Boost riêng|\+10%|adminShare|personalBoost/i.test(custSheetText), false, 'Customer detail must NOT expose internal commission or hidden boost');
      const desktopMetaNotClipped = await cPage.evaluate(() => {
        const meta = document.querySelector('#orderDetailSheetBody .ord-detail-meta');
        return Boolean(meta) && meta.scrollHeight <= meta.clientHeight + 2;
      });
      assert.equal(desktopMetaNotClipped, true, 'Customer desktop .ord-detail-meta must not be vertically clipped');
      await cPage.screenshot({ path: path.join(SHOT_DIR, '04_customer_detail_desktop.png'), animations: 'disabled' });

      // Verify zero leak in /api/user/* JSON and localStorage
      for (const b of apiBodies) {
        assert.equal(/"(commission|commissionRaw|adminShare|personalBoostPercent|personalBoostCycleId|lockedCashbackRate)"/.test(b.text), false, `API leak in ${b.url}`);
      }
      const lsText = await cPage.evaluate(() => JSON.stringify(Object.entries(localStorage)));
      assert.equal(/personalBoost|adminShare|commissionRaw/i.test(lsText), false, 'localStorage leak');

      // Mobile viewport 390x844
      await cPage.setViewportSize({ width: 390, height: 844 });
      await cPage.waitForTimeout(250);
      const mobOverflow = await cPage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(mobOverflow, false, 'Customer mobile detail must have zero horizontal overflow');
      const mobileMetaNotClipped = await cPage.evaluate(() => {
        const meta = document.querySelector('#orderDetailSheetBody .ord-detail-meta');
        return Boolean(meta) && meta.scrollHeight <= meta.clientHeight + 2;
      });
      assert.equal(mobileMetaNotClipped, true, 'Customer mobile .ord-detail-meta must not be vertically clipped');
      await cPage.screenshot({ path: path.join(SHOT_DIR, '05_customer_detail_mobile.png'), animations: 'disabled' });

      // Close and verify legacy order without networkItems still renders cleanly
      await cPage.locator('#closeOrderDetailSheetBtn').click();
      await cPage.locator('#userOrdersTableBody tr[data-order-detail-id]', { hasText: 'LEGACY_NO_ITEMS' }).click();
      await cPage.locator('#orderDetailSheetOverlay.is-open').waitFor({ state: 'visible' });
      const legacyText = await cPage.locator('#orderDetailSheetBody').textContent();
      assert.match(legacyText, /Đơn hàng cũ không có JSONB/);
      await cPage.locator('#closeOrderDetailSheetBtn').click();
      await custCtx.close();

      assert.deepEqual(errors, []);
      console.log('PASS: Shopee Multi-Item E2E (Admin desktop + Customer desktop/mobile + privacy + legacy order)');
    } finally {
      if (browser) await browser.close();
      if (child.exitCode === null) await new Promise((resolve) => { child.once('exit', resolve); child.send('stop'); });
    }
  })().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
