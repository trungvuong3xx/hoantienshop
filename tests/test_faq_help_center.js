/* global document, window */
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';

const assert = require('assert');
const { chromium } = require('playwright');

async function run() {
  let server = null;
  let BASE_URL = process.env.TEST_BASE_URL || '';
  if (!BASE_URL) {
    const app = require('../server');
    server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    BASE_URL = `http://127.0.0.1:${server.address().port}`;
  }

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 360, height: 780 } });
  page.setDefaultTimeout(5000);

  try {
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === BASE_URL ? route.continue() : route.abort()
    );
    await page.goto(`${BASE_URL}/#guide`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('#faqAccordionList .faq-hc-item').length >= 20);

    const init = await page.evaluate(() => ({
      totalItems: document.querySelectorAll('#faqAccordionList .faq-hc-item').length,
      totalPills: document.querySelectorAll('#faqCatPills .faq-cat-pill').length,
      featuredCount: document.querySelectorAll('#faqFeaturedBox .faq-featured-chip').length,
      noOverflow: document.documentElement.scrollWidth <= window.innerWidth
    }));
    assert.strictEqual(init.totalItems, 29, 'Must render all 29 verified FAQ items');
    assert.strictEqual(init.totalPills, 9, 'Must render All + 8 category pills');
    assert.strictEqual(init.featuredCount, 4, 'Must render 4 featured questions');
    assert.strictEqual(init.noOverflow, true, 'Zero horizontal overflow on 360px Mobile');

    // Accented Vietnamese search
    await page.fill('#faqSearchInput', 'rút tiền');
    await page.waitForTimeout(200);
    const accCount = await page.locator('#faqAccordionList .faq-hc-item').count();
    assert(accCount >= 4, 'Accented search must find wallet/withdraw items');

    // Accent-insensitive Vietnamese search
    await page.fill('#faqSearchInput', 'rut tien');
    await page.waitForTimeout(200);
    const noAccCount = await page.locator('#faqAccordionList .faq-hc-item').count();
    assert.strictEqual(noAccCount, accCount, 'Accent-insensitive search must match accented search');

    // Synonym search
    await page.fill('#faqSearchInput', 'avatar');
    await page.waitForTimeout(200);
    const synCount = await page.locator('#faqAccordionList .faq-hc-item').count();
    assert(synCount >= 2, 'Synonym search for avatar must match');

    // Empty state + suggestion chip
    await page.fill('#faqSearchInput', 'xyzabc999');
    await page.waitForTimeout(200);
    assert.strictEqual(await page.locator('.faq-empty-state').count(), 1, 'Must show empty state');
    await page.locator('[data-faq-suggest="TikTok"]').click();
    await page.waitForTimeout(200);
    assert((await page.locator('#faqAccordionList .faq-hc-item').count()) >= 2, 'Suggestion chip must populate results');

    // Clear button + category filter + in-app navigation link
    await page.locator('#faqSearchClearBtn').click();
    await page.waitForTimeout(150);
    await page.locator('[data-faq-cat="wallet"]').click();
    await page.waitForTimeout(150);
    assert.strictEqual(await page.locator('#faqAccordionList .faq-hc-item').count(), 4, 'Wallet category must have 4 items');

    await page.locator('#wal-balances summary').click();
    await page.locator('#wal-balances [data-nav="wallet"]').click();
    await page.waitForTimeout(150);
    const walletActive = await page.evaluate(() => document.getElementById('view-wallet').classList.contains('active'));
    assert.strictEqual(walletActive, true, 'Nav chip must switch to Wallet view');

    console.log('PLAYWRIGHT FAQ HELP CENTER E2E (360px Mobile): ALL PASSED!');
  } finally {
    await browser.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  }
}

run().catch((err) => {
  console.error('FAQ E2E FAILED:', err);
  process.exit(1);
});
