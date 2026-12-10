const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

process.env.NODE_ENV = 'test';

const { ensureDbLoaded, saveDb, createToken, hashPassword } = require('../src/services/dbService');
const { registerCashbackRoutes } = require('../src/services/cashbackController');
const { signVerifiedProductToken } = require('../src/services/tiktokCompareService');
const {
  parseUserAgentInfo,
  ingestAnalyticsBatch,
  getAnalyticsOverview,
  clearMemoryAnalytics
} = require('../src/services/analytics/analyticsService');

async function startTestServer() {
  const app = express();
  app.use(express.json());
  registerCashbackRoutes(app);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, base: `http://127.0.0.1:${addr.port}` };
}

async function run() {
  console.log('=== Regression Suite: TikTok Anti-Drop-Off Optimizations (Group 1, 3, 4.1) — 2026-12-09 ===');

  const db = ensureDbLoaded();
  db.users = [];
  db.clicks = [];
  db.orders = [];
  db.settings = {
    ...(db.settings || {}),
    shopeeMode: 'an_redir',
    shopeeAffiliateId: '17346310715',
    tiktokMode: 'deeplink',
    accesstradeApiKey: 'test_at_key_tt_opt',
    tiktokDeepLinkTemplate: 'https://go.isclix.com/deep_link/v6/7110811489339796158/6648523843406889655?sub4=oneatweb',
    cashbackPercent: 70,
    taxDeductPercent: 10
  };
  const user = {
    id: 'usr_tt_opt_1',
    code: 'UTTOPT1',
    name: 'TikTok Opt Tester',
    phone: '0908123456',
    passwordHash: hashPassword('Test@12345'),
    role: 'user',
    tokenVersion: 1,
    balanceAvailable: 0,
    balancePending: 0,
    totalEarned: 0,
    totalWithdrawn: 0,
    createdAt: new Date().toISOString()
  };
  db.users.push(user);
  await saveDb(db);
  const token = createToken(user);

  const originalFetch = global.fetch;
  const { server, base } = await startTestServer();

  // Mock AccessTrade v2 create_link by productId
  global.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith(base)) return originalFetch(url, init);
    if (u.includes('/v2/tiktokshop_product_feeds/create_link')) {
      const parsed = JSON.parse(init?.body || '{}');
      const pid = String(parsed.product_id || '');
      const sub1 = encodeURIComponent(parsed.sub1 || '');
      const utmSource = encodeURIComponent(parsed.utm_source || '');
      const directAffUrl = `https://go.isclix.com/deep_link/7110811489339796158/6648523843406889655?url=https%3A%2F%2Fwww.tiktok.com%2Ft%2FZS_${pid}&sub1=${sub1}&utm_source=${utmSource}`;

      if (pid === '1731000000000000001') {
        // Real zero-commission TikTok product (hasMeta = true, commission = 0)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: true,
            data: {
              product_id: pid,
              product_name: 'Sản phẩm TikTok Không Hoa Hồng',
              product_price: { amount: 150000 },
              product_commission: { amount: 0, rate: 0 },
              aff_short_url: 'https://shorten.asia/ttZero01',
              aff_url: directAffUrl
            }
          })
        };
      }
      if (pid === '1731000000000000002') {
        // Normal TikTok product with commission
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: true,
            data: {
              product_id: pid,
              product_name: 'Serum Dưỡng Da Có Hoa Hồng',
              product_price: { amount: 200000 },
              product_commission: { amount: 16000, rate: 8 },
              aff_short_url: 'https://shorten.asia/ttComm02',
              aff_url: directAffUrl
            }
          })
        };
      }
      // Product without catalog metadata (hasMeta = false -> must NOT falsely warn 0đ)
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            product_id: pid,
            aff_short_url: 'https://shorten.asia/ttNoMeta03',
            aff_url: directAffUrl
          }
        })
      };
    }
    return originalFetch(url, init);
  };

  try {
    // -------------------------------------------------------------------------
    // 1. Direct Convert: Zero-commission detection + skip shorten.asia hop + /go/:clickId no-referrer
    // -------------------------------------------------------------------------
    const convZeroRes = await originalFetch(`${base}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text: 'https://shop.tiktok.com/view/product/1731000000000000001'
      })
    });
    assert.strictEqual(convZeroRes.status, 200);
    const convZeroJson = await convZeroRes.json();
    const zeroItem = (convZeroJson.items || convZeroJson.results)?.[0];
    assert(zeroItem && zeroItem.status === 'success', 'Zero-commission TikTok convert must succeed');
    assert.strictEqual(zeroItem.hasMeta, true, 'Zero-commission item must have hasMeta=true');
    assert.strictEqual(zeroItem.hasZeroCommission, true, 'Zero-commission TikTok item must set hasZeroCommission=true');
    assert.strictEqual(zeroItem.estimatedCashback, 0);
    assert.strictEqual(zeroItem.affiliateUrl, 'https://shorten.asia/ttZero01', 'Copy box keeps short link');
    assert(
      String(zeroItem.openAffiliateUrl || '').startsWith('https://go.isclix.com/'),
      'openAffiliateUrl must bypass shorten.asia and use direct go.isclix.com'
    );
    assert.strictEqual(zeroItem.goUrl, `/go/${encodeURIComponent(zeroItem.clickId)}`);

    const savedZeroClick = ensureDbLoaded().clicks.find((c) => c.clickId === zeroItem.clickId);
    assert(savedZeroClick, 'clickRecord must be saved');
    assert(
      String(savedZeroClick.affiliateUrl || '').startsWith('https://go.isclix.com/'),
      'Saved clickRecord.affiliateUrl must skip shorten.asia hop'
    );

    const goZeroRes = await originalFetch(`${base}${zeroItem.goUrl}`, { redirect: 'manual' });
    assert.strictEqual(goZeroRes.status, 302);
    assert.strictEqual(goZeroRes.headers.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(goZeroRes.headers.get('cache-control'), 'no-store');
    assert(
      String(goZeroRes.headers.get('location') || '').startsWith('https://go.isclix.com/'),
      '/go/:clickId must 302 directly to go.isclix.com'
    );

    // 1B. Positive commission item -> hasZeroCommission must be false
    const convPosRes = await originalFetch(`${base}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text: 'https://shop.tiktok.com/view/product/1731000000000000002'
      })
    });
    assert.strictEqual(convPosRes.status, 200);
    const convPosJson = await convPosRes.json();
    const posItem = (convPosJson.items || convPosJson.results)?.[0];
    assert.strictEqual(posItem.hasZeroCommission, false);
    assert(posItem.estimatedCashback > 0, 'Positive commission item must compute estimatedCashback > 0');

    // 1C. Missing metadata item -> hasMeta=false, hasZeroCommission must be false (no false alarm)
    const convNoMetaRes = await originalFetch(`${base}/api/convert`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        text: 'https://shop.tiktok.com/view/product/1731000000000000003'
      })
    });
    assert.strictEqual(convNoMetaRes.status, 200);
    const convNoMetaJson = await convNoMetaRes.json();
    const noMetaItem = (convNoMetaJson.items || convNoMetaJson.results)?.[0];
    assert.strictEqual(noMetaItem.hasMeta, false);
    assert.strictEqual(noMetaItem.hasZeroCommission, false, 'Missing metadata must NOT trigger false 0đ warning');
    console.log('✓ 1. Direct Convert 0đ detection, direct go.isclix.com open URL & /go no-referrer verified');

    // -------------------------------------------------------------------------
    // 2. Compare Link Endpoints: TikTok & Shopee return goUrl + direct TikTok hop
    // -------------------------------------------------------------------------
    const ttVerify = signVerifiedProductToken({
      platform: 'tiktok',
      productId: '1731000000000000002',
      detailLink: 'https://shop.tiktok.com/view/product/1731000000000000002'
    });
    const ttLinkRes = await originalFetch(`${base}/api/compare/tiktok/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ productId: '1731000000000000002', verifyToken: ttVerify })
    });
    assert.strictEqual(ttLinkRes.status, 200);
    const ttLinkJson = await ttLinkRes.json();
    assert.strictEqual(ttLinkJson.ok, true);
    assert.strictEqual(ttLinkJson.affiliateUrl, 'https://shorten.asia/ttComm02');
    assert(String(ttLinkJson.openAffiliateUrl || '').startsWith('https://go.isclix.com/'));
    assert.strictEqual(ttLinkJson.goUrl, `/go/${encodeURIComponent(ttLinkJson.clickId)}`);

    const ttGoRes = await originalFetch(`${base}${ttLinkJson.goUrl}`, { redirect: 'manual' });
    assert.strictEqual(ttGoRes.status, 302);
    assert.strictEqual(ttGoRes.headers.get('referrer-policy'), 'no-referrer');
    assert(String(ttGoRes.headers.get('location') || '').startsWith('https://go.isclix.com/'));

    const spVerify = signVerifiedProductToken({
      platform: 'shopee',
      productId: '53019542563',
      shopId: '1862178474',
      detailLink: 'https://shopee.vn/product/1862178474/53019542563'
    });
    const spLinkRes = await originalFetch(`${base}/api/compare/shopee/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        itemId: '53019542563',
        shopId: '1862178474',
        verifyToken: spVerify
      })
    });
    assert.strictEqual(spLinkRes.status, 200);
    const spLinkJson = await spLinkRes.json();
    assert.strictEqual(spLinkJson.ok, true);
    assert.strictEqual(spLinkJson.goUrl, `/go/${encodeURIComponent(spLinkJson.clickId)}`);
    const spGoRes = await originalFetch(`${base}${spLinkJson.goUrl}`, { redirect: 'manual' });
    assert.strictEqual(spGoRes.status, 302);
    assert.strictEqual(spGoRes.headers.get('referrer-policy'), 'no-referrer');
    assert(String(spGoRes.headers.get('location') || '').startsWith('https://s.shopee.vn/'));
    console.log('✓ 2. Compare TikTok & Shopee endpoints return /go/:clickId with direct hop & no-referrer');

    // -------------------------------------------------------------------------
    // 3. Analytics: In-App WebView detection & KPI counts
    // -------------------------------------------------------------------------
    const uaCases = [
      ['Mozilla/5.0 (iPhone) Zalo/24.10', 'Zalo WebView', true],
      ['Mozilla/5.0 (iPhone) FBAN/FBIOS', 'Facebook WebView', true],
      ['Mozilla/5.0 (Linux) BytedanceWebview/1.0', 'TikTok WebView', true],
      ['Mozilla/5.0 (iPhone) Instagram 320.0.0', 'Instagram WebView', true],
      ['Mozilla/5.0 (iPhone) Line/14.2.0', 'Line WebView', true],
      ['Mozilla/5.0 (Linux) MicroMessenger/8.0.40', 'WeChat WebView', true],
      ['Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0 Safari/537.36', 'Chrome', false],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit/605.1.15 Safari/604.1', 'Safari', false]
    ];
    for (const [ua, expectedBrowser, expectedWv] of uaCases) {
      const info = parseUserAgentInfo(ua);
      assert.strictEqual(info.browser, expectedBrowser, `Expected ${expectedBrowser} for UA: ${ua}`);
      assert.strictEqual(info.isInAppWebView, expectedWv, `Expected isInAppWebView=${expectedWv} for UA: ${ua}`);
    }

    clearMemoryAnalytics();
    await ingestAnalyticsBatch({
      session: { sessionId: 'sess_wv_zalo', visitorId: 'vis_wv_1' },
      events: [
        { eventId: 'ev_wv_1', eventType: 'affiliate_click', platform: 'tiktok', productId: 'p1', clickId: 'clk_wv_1' }
      ],
      authUser: user,
      userAgent: 'Mozilla/5.0 (iPhone) Zalo/24.10'
    });
    await ingestAnalyticsBatch({
      session: { sessionId: 'sess_wv_ig', visitorId: 'vis_wv_2' },
      events: [
        { eventId: 'ev_wv_2', eventType: 'affiliate_click', platform: 'shopee', productId: 'p2', clickId: 'clk_wv_2' }
      ],
      authUser: user,
      userAgent: 'Mozilla/5.0 (iPhone) Instagram 320.0.0'
    });
    await ingestAnalyticsBatch({
      session: { sessionId: 'sess_chrome', visitorId: 'vis_wv_3' },
      events: [
        { eventId: 'ev_wv_3', eventType: 'affiliate_click', platform: 'tiktok', productId: 'p3', clickId: 'clk_wv_3' }
      ],
      authUser: user,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Safari/537.36'
    });

    const ov = await getAnalyticsOverview(7);
    assert.strictEqual(ov.kpis.validClicks, 3);
    assert.strictEqual(ov.kpis.tiktokClicks, 2);
    assert.strictEqual(ov.kpis.webViewClicks, 2, 'Zalo + Instagram clicks must count as webViewClicks');
    assert.strictEqual(ov.kpis.tiktokWebViewClicks, 1, 'Only Zalo TikTok click must count as tiktokWebViewClicks');
    console.log('✓ 3. Analytics WebView UA detection & KPI breakdown verified');

    // -------------------------------------------------------------------------
    // 4. Frontend, CSS, PWA Cache Sync & GitHub Actions Cron Contracts
    // -------------------------------------------------------------------------
    const rootDir = path.join(__dirname, '..');
    const appJs = fs.readFileSync(path.join(rootDir, 'public', 'app.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
    const swJs = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');
    const stylesCss = fs.readFileSync(path.join(rootDir, 'public', 'styles.css'), 'utf8');
    const analyticsJs = fs.readFileSync(path.join(rootDir, 'public', 'analytics.js'), 'utf8');
    const adminAnalyticsJs = fs.readFileSync(path.join(rootDir, 'public', 'adminAnalytics.js'), 'utf8');
    const cronYml = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'sync-orders-cron.yml'), 'utf8');

    // 1.1 Mobile Universal Links / Android Intent URI + Desktop no-referrer verification
    const vm = require('vm');
    assert(appJs.includes('function isMobileAppDeepLinkDevice()'), 'app.js must detect mobile devices for native Universal Links / App Links');
    assert(appJs.includes('function buildAndroidShopeeIntentUrl('), 'app.js must build Android Shopee intent:// URI');
    assert(appJs.includes('function getAffiliateLinkTargetAttrs('), 'app.js must provide getAffiliateLinkTargetAttrs()');
    const helperMatch = appJs.match(/function isIosMobileDevice\(\)[\s\S]*?function getAffiliateLinkTargetAttrs\([\s\S]*?\n\}/);
    assert(helperMatch, 'Could not locate mobile deep-link helper functions in app.js');
    const sampleShopeeUrl = 'https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct%2F175753395%2F6065001847&affiliate_id=17346310715&sub_id=clk123';
    const runHelper = (ua, maxTouchPoints = 0, inApp = false) => {
      const ctx = {
        navigator: { userAgent: ua, maxTouchPoints },
        URL,
        encodeURIComponent,
        isInAppWebView: () => inApp
      };
      vm.runInNewContext(helperMatch[0], ctx);
      return {
        isIos: ctx.isIosMobileDevice(),
        isMobile: ctx.isMobileAppDeepLinkDevice(),
        shopeeAttrs: ctx.getAffiliateLinkTargetAttrs('shopee'),
        tiktokAttrs: ctx.getAffiliateLinkTargetAttrs('tiktok'),
        shopeeIntent: ctx.buildAndroidShopeeIntentUrl(sampleShopeeUrl),
        evilIntent: ctx.buildAndroidShopeeIntentUrl('https://evil.example/phish')
      };
    };
    const iosRes = runHelper('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1', 5);
    assert.strictEqual(iosRes.isIos, true);
    assert.strictEqual(iosRes.isMobile, true);
    assert.strictEqual(iosRes.shopeeAttrs, '', 'iPhone Shopee must omit target/_blank & no-referrer for clean Universal Links');
    assert.strictEqual(iosRes.tiktokAttrs, 'referrerpolicy="no-referrer"', 'iPhone TikTok must keep no-referrer without target=_blank');
    assert.strictEqual(iosRes.shopeeIntent, '', 'iPhone must NEVER receive Android intent:// URI');

    const ipadRes = runHelper('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15', 5);
    assert.strictEqual(ipadRes.isIos, true);
    assert.strictEqual(ipadRes.isMobile, true);
    assert.strictEqual(ipadRes.shopeeAttrs, '');
    assert.strictEqual(ipadRes.tiktokAttrs, 'referrerpolicy="no-referrer"');

    const androidRes = runHelper('Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36', 5, false);
    assert.strictEqual(androidRes.isIos, false);
    assert.strictEqual(androidRes.isMobile, true);
    assert.strictEqual(androidRes.shopeeAttrs, '', 'Android Shopee must omit target=_blank & no-referrer');
    assert.strictEqual(androidRes.tiktokAttrs, 'referrerpolicy="no-referrer"');
    assert.ok(
      androidRes.shopeeIntent.startsWith('intent://s.shopee.vn/an_redir?') &&
      androidRes.shopeeIntent.includes('#Intent;scheme=https;package=com.shopee.vn;S.browser_fallback_url=') &&
      androidRes.shopeeIntent.endsWith(';end'),
      'Android Chrome must build valid com.shopee.vn intent:// URI with S.browser_fallback_url'
    );
    assert.strictEqual(androidRes.evilIntent, '', 'buildAndroidShopeeIntentUrl must reject non-Shopee hosts');

    const zaloAndroidRes = runHelper('Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Zalo/24.10', 5, true);
    assert.strictEqual(zaloAndroidRes.shopeeIntent, '', 'Android WebView (Zalo/FB) must stay on https:// and never emit intent://');

    const desktopRes = runHelper('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', 0, false);
    assert.strictEqual(desktopRes.isIos, false);
    assert.strictEqual(desktopRes.isMobile, false);
    assert.strictEqual(desktopRes.shopeeAttrs, 'target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"');
    assert.strictEqual(desktopRes.tiktokAttrs, 'target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"');
    assert.strictEqual(desktopRes.shopeeIntent, '', 'Desktop must never emit intent://');

    const dynamicLinkAnchors = appJs.match(/<a\b[^>]*\$\{openLinkAttrs\}[^>]*>/g) || [];
    assert(dynamicLinkAnchors.length >= 3, 'All 3 outbound affiliate anchors (Convert, Compare, Hot Deals) must use ${openLinkAttrs}');
    const blankAnchors = appJs.match(/<a\b[^>]*target="_blank"[^>]*>/g) || [];
    for (const tag of blankAnchors) {
      assert(tag.includes('rel="noopener noreferrer"'), `Missing rel="noopener noreferrer" in: ${tag}`);
      assert(tag.includes('referrerpolicy="no-referrer"'), `Missing referrerpolicy="no-referrer" in: ${tag}`);
    }

    // 1.3 Exact requested 0đ wording
    assert(
      appJs.includes('Sản phẩm này hiện có hoa hồng 0đ'),
      'app.js must contain exact zero-commission message "Sản phẩm này hiện có hoa hồng 0đ"'
    );
    assert(appJs.includes('is-zero-comm-badge') && appJs.includes('Hoa hồng 0đ'));

    // 1.4 Pre-open tab & 15m TTL
    assert(appJs.includes('AFFILIATE_LINK_CACHE_TTL_MS = 15 * 60 * 1000'));
    assert(appJs.includes('function preOpenSafeAffiliateTab()'));
    assert(appJs.includes('function getSafeGoPath('));

    // 1.5 WebView analytics frontend
    assert(analyticsJs.includes('isInAppWebView'));
    assert(adminAnalyticsJs.includes('tiktokWebViewClicks') && adminAnalyticsJs.includes('webViewClicks'));
    assert(/loadScript\(['"]\/adminAnalytics\.js\?v=([2-9]|\d{2,})['"]\)/.test(appJs));

    // 3.2 Missing-order TikTok claim helper & 6-48h tip
    assert(appJs.includes('data-copy-tiktok-ticket'));
    assert(appJs.includes('[TRA SOÁT ĐƠN TIKTOK THIẾU]'));
    assert(indexHtml.includes('orders-tiktok-claim-tip') && indexHtml.includes('6–48h'));

    // 4.1 Shopee switch recommendation
    assert(appJs.includes('tt-compare-shopee-switch-banner') && appJs.includes('is-shopee-switch-pick'));
    assert(stylesCss.includes('.tt-compare-shopee-switch-banner') && stylesCss.includes('.is-shopee-switch-pick'));
    assert(stylesCss.includes('.cp-cashback-strip.is-zero-comm') && stylesCss.includes('.recent-click-claim-btn'));

    // PWA Cache Sync (index.html <-> sw.js)
    const swVerMatch = swJs.match(/CACHE_NAME\s*=\s*['"]lila-pwa-v(\d+)['"]/);
    assert(swVerMatch && Number(swVerMatch[1]) >= 86, 'sw.js CACHE_NAME must be >= lila-pwa-v86');
    const shellMatch = swJs.match(/const SHELL_ASSETS = (\[[^\]]+\]);/);
    assert(shellMatch, 'sw.js must define SHELL_ASSETS');
    const shellAssets = JSON.parse(shellMatch[1]);
    for (const asset of shellAssets) {
      if (asset === '/') continue;
      assert(indexHtml.includes(asset), `public/index.html must reference exact SHELL_ASSET: ${asset}`);
    }

    // 3.1 GitHub Actions 4h Cron Workflow
    assert(cronYml.includes("cron: '15 */4 * * *'"), 'Workflow must schedule every 4 hours at :15');
    assert(cronYml.includes('workflow_dispatch'), 'Workflow must support manual trigger');
    assert(cronYml.includes('secrets.CRON_SECRET'), 'Workflow must read CRON_SECRET from GitHub Secrets');
    assert(cronYml.includes('/api/cron/sync-shopee'), 'Workflow must call /api/cron/sync-shopee');
    assert(!/echo[^\n]*CRON_SECRET\b/.test(cronYml.replace(/Missing required GitHub Actions secret CRON_SECRET\./g, '')), 'Workflow must never echo CRON_SECRET value');
    console.log('✓ 4. Frontend, CSS, PWA cache sync (lila-pwa-v86) & GitHub Actions 4h cron contracts verified');

    console.log('\n=== ALL TIKTOK ANTI-DROP-OFF OPTIMIZATION TESTS PASSED! ===');
  } finally {
    global.fetch = originalFetch;
    await new Promise((resolve) => server.close(resolve));
  }
  process.exit(0);
}

run().catch((err) => {
  console.error('TIKTOK OPTIMIZATION REGRESSION TEST FAILED:', err);
  process.exit(1);
});
