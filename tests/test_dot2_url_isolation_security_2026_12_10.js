process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = '';
process.env.POSTGRES_URL = '';

const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const vm = require('vm');
const express = require('express');

const logger = require('../src/utils/logger');
for (const k of ['log', 'logEnter', 'logLeave', 'warning', 'error']) logger[k] = () => {};

const {
  extractUrlsFromText,
  safeResolve,
  cleanShopeeUrl,
  cleanTikTokUrl,
  isAllowedHost
} = require('../src/services/urlResolver');
const { normalizeShopeeRawProduct } = require('../src/services/compare/adapters/shopeeAdapter');
const { generateTikTokAccessTradeLink } = require('../src/services/tiktokService');
const { signVerifiedProductToken } = require('../src/services/tiktokCompareService');
const { parseUserAgentInfo, clearMemoryAnalytics, getAnalyticsOverview } = require('../src/services/analytics/analyticsService');
const {
  ensureDbLoaded,
  saveDb,
  createToken,
  hashPassword,
  pruneExpiredAuthRecords
} = require('../src/services/dbService');
const { registerCashbackRoutes } = require('../src/services/cashbackController');
const csv = require('../public/csvImport');
const fixture = require('./fixtures/shopee-commission-schema.json');

function buildShopeeCsv(rows) {
  const quote = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  return (
    '\uFEFF' +
    [fixture.headers, ...rows.map((r) => fixture.headers.map((h) => r[h] ?? ''))]
      .map((r) => r.map(quote).join(','))
      .join('\r\n')
  );
}

async function run() {
  console.log('=== ĐỢT 2 REGRESSION SUITE (ERR-05/06/10/11/13E-H, P1-1..P2-2) ===');

  // ---------------------------------------------------------------------------
  // 1. ERR-05 & P1-1: Shopee URL Normalization, Multi-Hop Unwrap & Domain Allowlist
  // ---------------------------------------------------------------------------
  {
    const userItem = cleanShopeeUrl('https://shopee.vn/anessa_officialstore/23456789012?sp_atk=abc&xptdk=1');
    assert.equal(userItem.linkType, 'product');
    assert.equal(userItem.itemId, '23456789012');
    assert.equal(userItem.shopId, null);
    assert.equal(
      userItem.cleanUrl,
      'https://shopee.vn/anessa_officialstore/23456789012',
      'ERR-05: /<username>/<itemId> must preserve username instead of fabricating /product/0/<itemId>'
    );

    for (const nonShop of ['collection', 'category', 'live', 'video', 'voucher', 'events']) {
      const pageRes = cleanShopeeUrl(`https://shopee.vn/${nonShop}/1234567890`);
      assert.equal(pageRes.linkType, 'page', `/${nonShop}/digits must classify as page, not product`);
      assert.equal(pageRes.itemId, null);
    }

    assert.equal(isAllowedHost('m.shopee.vn'), true);
    assert.equal(isAllowedHost('sv.shopee.vn'), true);
    assert.equal(isAllowedHost('live.shopee.vn'), true);

    // Multi-hop wrapper unwrap (shopee.vn/an_redir + universal-link?redir=)
    const wrappedAnRedir =
      'https://shopee.vn/an_redir?origin_link=' +
      encodeURIComponent('https://shopee.vn/universal-link?redir=' + encodeURIComponent('https://shopee.vn/product/111222/333444?sp_atk=old'));
    const resolvedWrapped = await safeResolve(wrappedAnRedir);
    assert.equal(
      resolvedWrapped.resolvedUrl,
      'https://shopee.vn/product/111222/333444?sp_atk=old',
      'safeResolve must unwrap nested an_redir -> universal-link locally without network fetch'
    );
    const cleanedWrapped = cleanShopeeUrl(wrappedAnRedir);
    assert.equal(cleanedWrapped.cleanUrl, 'https://shopee.vn/product/111222/333444');
    assert.equal(cleanedWrapped.shopId, '111222');
    assert.equal(cleanedWrapped.itemId, '333444');

    // Schemeless URL with percent encoding
    const extracted = extractUrlsFromText('Mua nhanh: s.shopee.vn/abc%20def và sv.shopee.vn/vid123!');
    assert.ok(extracted.some((u) => u.startsWith('https://s.shopee.vn/abc%20def')));
    assert.ok(extracted.includes('https://sv.shopee.vn/vid123'));

    // shopeeAdapter must NOT invent item-i.0.<id> when shopId is missing
    const normNoShop = normalizeShopeeRawProduct({ itemId: '23456789012', title: 'Kem chong nang' });
    assert.equal(normNoShop.detailLink, '', 'shopeeAdapter must not fabricate broken item-i.0.<itemId>');
    console.log('✓ 1. ERR-05 & P1-1 Shopee URL normalization, multi-hop unwrap & adapter hygiene PASS');
  }

  // ---------------------------------------------------------------------------
  // 2. ERR-11: TikTok /pdp/ support & Video ?share_item_id= blocking
  // ---------------------------------------------------------------------------
  {
    const pdpRes = cleanTikTokUrl('https://shop.tiktok.com/shop/vn/pdp/ao-thun-cotton-nam/1729123456789012345?enter_from=share');
    assert.equal(pdpRes.linkType, 'product');
    assert.equal(pdpRes.productId, '1729123456789012345');
    assert.equal(pdpRes.cleanUrl, 'https://www.tiktok.com/view/product/1729123456789012345');

    const videoShare = cleanTikTokUrl(
      'https://www.tiktok.com/@creator_vn/video/7456789012345678901?is_from_webapp=1&share_item_id=7456789012345678901'
    );
    assert.equal(videoShare.linkType, 'content', 'ERR-11: video URL with ?share_item_id must classify as content');
    assert.equal(videoShare.productId, null);

    const liveShare = cleanTikTokUrl('https://www.tiktok.com/@shop_live/live?item_id=7456789012345678901');
    assert.equal(liveShare.linkType, 'content', 'ERR-11: live URL with ?item_id must classify as content');
    assert.equal(liveShare.productId, null);
    console.log('✓ 2. ERR-11 TikTok /pdp/ extraction & video ?share_item_id= blocking PASS');
  }

  // ---------------------------------------------------------------------------
  // 3. P1-2: AccessTrade TikTok v2 Retry (429/5xx) & Strict subId Validation
  // ---------------------------------------------------------------------------
  {
    let attempts = 0;
    const retryMock = async () => {
      attempts++;
      if (attempts === 1) return { ok: false, status: 429, json: async () => ({}) };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: true,
          data: {
            product_id: '1729123456789012345',
            aff_short_url: 'https://shorten.asia/atRetryOk',
            aff_url: 'https://go.isclix.com/deep_link/1/2?url=https%3A%2F%2Ftiktok.com&sub1=CLKRETRY1&utm_source=CLKRETRY1'
          }
        })
      };
    };
    const retryOut = await generateTikTokAccessTradeLink(
      'https://www.tiktok.com/view/product/1729123456789012345',
      '1729123456789012345',
      { accesstradeApiKey: 'key_retry', subId: 'CLKRETRY1', fetchFn: retryMock, retryDelayMs: 5 }
    );
    assert.equal(attempts, 2, 'Must retry once on HTTP 429');
    assert.equal(retryOut.affiliateUrl, 'https://shorten.asia/atRetryOk');

    let badReqAttempts = 0;
    await assert.rejects(
      () =>
        generateTikTokAccessTradeLink(
          'https://www.tiktok.com/view/product/1729123456789012345',
          '1729123456789012345',
          {
            accesstradeApiKey: 'key_retry',
            subId: 'CLK400',
            retryDelayMs: 5,
            fetchFn: async () => {
              badReqAttempts++;
              return { ok: false, status: 400, json: async () => ({}) };
            }
          }
        ),
      /HTTP 400/
    );
    assert.equal(badReqAttempts, 1, 'Must NOT retry HTTP 400 client error');

    // Empty aff_url with opaque shortener while subId is requested -> fail closed
    await assert.rejects(
      () =>
        generateTikTokAccessTradeLink(
          'https://www.tiktok.com/view/product/1729123456789012345',
          '1729123456789012345',
          {
            accesstradeApiKey: 'key_retry',
            subId: 'CLKSTRICT1',
            fetchFn: async () => ({
              ok: true,
              status: 200,
              json: async () => ({
                status: true,
                data: { product_id: '1729123456789012345', aff_short_url: 'https://shorten.asia/opaqueNoSub' }
              })
            })
          }
        ),
      /subId/i
    );
    console.log('✓ 3. P1-2 AccessTrade TikTok v2 429 retry, no-retry 400 & strict subId validation PASS');
  }

  // ---------------------------------------------------------------------------
  // 4. ERR-13F: CSV empty/'-' mcnFee & Shopee return/uncompleted statuses
  // ---------------------------------------------------------------------------
  {
    const baseRow = {
      ...fixture.sample,
      'Trạng thái đặt hàng': 'Trả hàng/Hoàn tiền',
      'Trạng thái sản phẩm liên kết': 'Trả hàng/Hoàn tiền',
      'Phí quản lý MCN(₫)': '-',
      'Tổng hoa hồng đơn hàng(₫)': '0'
    };
    const parsedDashMcn = csv.parse(buildShopeeCsv([baseRow]));
    assert.equal(parsedDashMcn.rows.length, 1);
    assert.equal(parsedDashMcn.rows[0].status, 'cancelled');

    const emptyMcnRow = {
      ...fixture.sample,
      'ID đơn hàng': 'SP_UNCOMP_01',
      'Trạng thái đặt hàng': 'Chưa hoàn thành',
      'Trạng thái sản phẩm liên kết': 'Chưa hoàn thành',
      'Phí quản lý MCN(₫)': '',
      'Tổng hoa hồng đơn hàng(₫)': '5000'
    };
    const parsedEmptyMcn = csv.parse(buildShopeeCsv([emptyMcnRow]));
    assert.equal(parsedEmptyMcn.rows[0].status, 'pending');

    // Non-zero MCN fee MUST still fail closed
    assert.throws(() => csv.parse(buildShopeeCsv([{ ...emptyMcnRow, 'Phí quản lý MCN(₫)': '500' }])), /MCN/);
    console.log('✓ 4. ERR-13F CSV empty/"-" mcnFee & Shopee return/uncompleted status aliases PASS');
  }

  // ---------------------------------------------------------------------------
  // 5. HTTP Routes: Compare Hygiene (ERR-13E), Guest Cap (ERR-13G), /go expired (P2-2),
  //    Analytics Anti-Spoof (ERR-13G), Reveal Limiter (ERR-13G) & Webhook Receipt Prune
  // ---------------------------------------------------------------------------
  {
    clearMemoryAnalytics();
    const db = ensureDbLoaded();
    db.users = [];
    db.orders = [];
    db.clicks = [];
    db.settings = {
      ...db.settings,
      shopeeMode: 'an_redir',
      shopeeAffiliateId: '17346310715',
      tiktokMode: 'deeplink',
      accesstradeApiKey: 'test_at_key',
      shortenerProvider: 'none'
    };
    const member = {
      id: 'usr_dot2_1',
      code: 'UDOT2',
      name: 'Dot2 Member',
      phone: '0901222333',
      role: 'user',
      tokenVersion: 1,
      passwordHash: hashPassword('Test@12345'),
      createdAt: new Date().toISOString()
    };
    const admin = {
      id: 'usr_dot2_admin',
      code: 'ADMDOT2',
      name: 'Dot2 Admin',
      phone: '0909222333',
      role: 'admin',
      tokenVersion: 1,
      passwordHash: hashPassword('Admin@12345'),
      createdAt: new Date().toISOString()
    };
    db.users.push(member, admin);
    await saveDb(db);

    const memberToken = createToken(member);
    const adminToken = createToken(admin);

    const app = express();
    app.use(express.json());
    registerCashbackRoutes(app);
    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const originalFetch = global.fetch;

    let externalMetaCalls = 0;
    global.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith(base)) return originalFetch(url, init);
      externalMetaCalls++;
      throw new Error('Unexpected external call: ' + u);
    };

    try {
      // 5A. /api/compare/shopee/link: sanitizes dirty verified.productLink, skips 6.5s meta fetch, rejects missing shopId
      const dirtyToken = signVerifiedProductToken({
        platform: 'shopee',
        productId: '53019542563',
        shopId: '1862178474',
        detailLink:
          'https://s.shopee.vn/an_redir?origin_link=' +
          encodeURIComponent('https://shopee.vn/product/1862178474/53019542563?sp_atk=tracker123') +
          '&affiliate_id=999999'
      });
      const spCleanRes = await originalFetch(`${base}/api/compare/shopee/link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ itemId: '53019542563', shopId: '1862178474', verifyToken: dirtyToken })
      });
      assert.equal(spCleanRes.status, 200);
      const spCleanJson = await spCleanRes.json();
      assert.equal(externalMetaCalls, 0, 'ERR-13E: /api/compare/shopee/link must skip 6.5s AddLiveTag/OpenAPI metadata fetch');
      assert.ok(spCleanJson.openAffiliateUrl && spCleanJson.openAffiliateUrl.startsWith('https://s.shopee.vn/an_redir?'));
      const originInside = new URL(spCleanJson.openAffiliateUrl).searchParams.get('origin_link');
      assert.equal(originInside, 'https://shopee.vn/product/1862178474/53019542563', 'Must strip third-party an_redir & tracking params');

      const missingShopRes = await originalFetch(`${base}/api/compare/shopee/link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ itemId: '53019542563' })
      });
      assert.equal(missingShopRes.status, 400, 'Must reject missing shopId without verified productLink instead of fabricating item-i.0.');

      // 5B. tiktokMode = 'disabled' respected by /api/compare/tiktok/link and /api/preview
      db.settings.tiktokMode = 'disabled';
      const ttDisabledLink = await originalFetch(`${base}/api/compare/tiktok/link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ productId: '1729123456789012345' })
      });
      assert.equal(ttDisabledLink.status, 503, 'ERR-13E: /api/compare/tiktok/link must respect tiktokMode=disabled');
      const ttDisabledPreview = await originalFetch(`${base}/api/preview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://www.tiktok.com/view/product/1729123456789012345' })
      });
      assert.equal(ttDisabledPreview.status, 200);
      assert.equal((await ttDisabledPreview.json()).found, false);
      db.settings.tiktokMode = 'deeplink';

      // 5C. Guest /api/convert capped at 5 URLs per request
      const sixShopeeLinks = Array.from({ length: 6 }, (_, i) => `https://shopee.vn/product/100${i}/200${i}`).join('\n');
      const guestBulkRes = await originalFetch(`${base}/api/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: sixShopeeLinks })
      });
      assert.equal(guestBulkRes.status, 400, 'ERR-13G: Guest /api/convert with >5 URLs must return 400');

      const memberBulkRes = await originalFetch(`${base}/api/convert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ text: sixShopeeLinks })
      });
      assert.equal(memberBulkRes.status, 200, 'Authenticated member must still convert >5 URLs (up to 15)');
      const memberBulkJson = await memberBulkRes.json();
      assert.equal(memberBulkJson.items.length, 6);

      // 5D. GET /go/:clickId expired redirects to /?link_expired=1
      const expiredGo = await originalFetch(`${base}/go/nonexistent_expired_clk`, { redirect: 'manual' });
      assert.equal(expiredGo.status, 302);
      assert.equal(expiredGo.headers.get('location'), '/?link_expired=1');

      // 5E. POST /api/analytics/collect blocks spoofed affiliate_click & affiliate_link_created
      clearMemoryAnalytics();
      const spoofRes = await originalFetch(`${base}/api/analytics/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: { sessionId: 'sess_spoof_1', visitorId: 'vis_spoof_1' },
          events: [
            { eventId: 'sp_1', eventType: 'affiliate_click', platform: 'shopee', productId: '1', clickId: 'fake1' },
            { eventId: 'sp_2', eventType: 'affiliate_link_created', platform: 'tiktok', productId: '2', clickId: 'fake2' }
          ]
        })
      });
      assert.equal(spoofRes.status, 200);
      assert.equal((await spoofRes.json()).accepted, 0, 'ERR-13G: Spoofed server-only events must be dropped');

      const legitCollect = await originalFetch(`${base}/api/analytics/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          session: { sessionId: 'sess_legit_1', visitorId: 'vis_legit_1' },
          events: [
            { eventId: 'lg_1', eventType: 'page_view', viewName: 'home' },
            { eventId: 'lg_2', eventType: 'affiliate_outbound_click', platform: 'shopee', sourceSurface: 'direct_convert' }
          ]
        })
      });
      assert.equal((await legitCollect.json()).accepted, 2, 'Legitimate client analytics events must be accepted');
      const ovAfter = await getAnalyticsOverview(7);
      assert.equal(ovAfter.kpis.rawClicks, 0, 'Spoofed affiliate_click must not appear in overview rawClicks');

      // 5F. GET /api/admin/settings?reveal=true enforces adminRevealLimiter (max 15/15m)
      let hit429 = false;
      for (let i = 0; i < 17; i++) {
        const r = await originalFetch(`${base}/api/admin/settings?reveal=true`, {
          headers: { Authorization: `Bearer ${adminToken}` }
        });
        if (r.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true, 'ERR-13G: GET /api/admin/settings?reveal=true must enforce adminRevealLimiter');

      // Non-reveal GET /api/admin/settings must still succeed cleanly
      const normalSettingsRes = await originalFetch(`${base}/api/admin/settings`, {
        headers: { Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(normalSettingsRes.status, 200);

      // 5G. pruneExpiredAuthRecords prunes webhookReceipts older than 180 days
      const nowMs = Date.now();
      db.webhookReceipts = {
        old_rcpt: { createdAt: nowMs - 200 * 24 * 3600 * 1000 },
        fresh_rcpt: { createdAt: nowMs - 10 * 24 * 3600 * 1000 }
      };
      const prunedOut = await pruneExpiredAuthRecords({ webhookReceiptRetentionDays: 180, nowMs });
      assert.equal(prunedOut.prunedWebhookReceipts, 1);
      assert.equal(Boolean(db.webhookReceipts.old_rcpt), false);
      assert.equal(Boolean(db.webhookReceipts.fresh_rcpt), true);
    } finally {
      global.fetch = originalFetch;
      await new Promise((r) => server.close(r));
    }
    console.log('✓ 5. Compare hygiene, Guest cap, /go expired, analytics anti-spoof, reveal limiter & receipt prune PASS');
  }

  // ---------------------------------------------------------------------------
  // 6. ERR-10, ERR-06, P2-1, P2-2: WebView UA Detection (Backend + Frontend VM) & PWA Sync
  // ---------------------------------------------------------------------------
  {
    const webviewUas = [
      ['Mozilla/5.0 (Linux; Android 14; SM-S918B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36', 'Android WebView'],
      ['Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36 [FB_IAB/Orca-Android;FBAV/440.0]', 'Messenger WebView'],
      ['Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile Safari/537.36 Telegram/10.5', 'Telegram WebView'],
      ['Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0.0.0 Mobile ZaloTheme/light', 'Zalo WebView']
    ];
    for (const [ua, expectedBrowser] of webviewUas) {
      const parsed = parseUserAgentInfo(ua);
      assert.equal(parsed.isInAppWebView, true, `Backend must flag WebView for: ${ua}`);
      assert.equal(parsed.browser, expectedBrowser);
    }

    const rootDir = path.join(__dirname, '..');
    const appJs = fs.readFileSync(path.join(rootDir, 'public', 'app.js'), 'utf8');
    const sessionMgrJs = fs.readFileSync(path.join(rootDir, 'public', 'sessionManager.js'), 'utf8');
    const indexHtml = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
    const swJs = fs.readFileSync(path.join(rootDir, 'public', 'sw.js'), 'utf8');

    const wvMatch = appJs.match(/function isInAppWebView\(\)[\s\S]*?\n\}/);
    const helperMatch = appJs.match(/function isIosMobileDevice\(\)[\s\S]*?function getAffiliateLinkTargetAttrs\([\s\S]*?\n\}/);
    assert.ok(wvMatch && helperMatch, 'Must locate isInAppWebView & mobile helpers in app.js');

    const testClientUa = (ua) => {
      const ctx = { navigator: { userAgent: ua, maxTouchPoints: 5 }, URL, encodeURIComponent };
      vm.runInNewContext(`${wvMatch[0]}\n${helperMatch[0]}`, ctx);
      return {
        isWebView: ctx.isInAppWebView(),
        intent: ctx.buildAndroidShopeeIntentUrl('https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct%2F1%2F2&affiliate_id=17346310715&sub_id=clk1')
      };
    };

    for (const [ua] of webviewUas) {
      const out = testClientUa(ua);
      assert.equal(out.isWebView, true, `Frontend isInAppWebView must detect: ${ua}`);
      assert.equal(out.intent, '', `ERR-10: WebView must NEVER receive intent:// URI: ${ua}`);
    }
    const realAndroidChrome = testClientUa(
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'
    );
    assert.equal(realAndroidChrome.isWebView, false);
    assert.ok(realAndroidChrome.intent.startsWith('intent://s.shopee.vn/an_redir?'));

    // Shared-device isolation & sessionManager key contracts
    assert.ok(sessionMgrJs.includes("safeStorageGet('hoantienshop_user_v1')"), 'ERR-06: sessionManager must read hoantienshop_user_v1');
    assert.ok(!appJs.includes("currentUser?.id || 'auth'"), 'ERR-06: app.js must NEVER use shared fallback key "auth"');
    assert.ok(appJs.includes('function resetAllAffiliateClientCaches('));
    assert.ok(appJs.includes('pendingAutoConvertAfterAuth'));
    assert.ok(appJs.includes('MAX_CHUNK_BYTES = 160 * 1024'));
    assert.ok(appJs.includes("qs.get('link_expired') === '1'"));
    const csvVerMatch = appJs.match(/loadScript\('\/csvImport\.js\?v=(\d+)\.(\d+)\.(\d+)'\)/);
    assert.ok(
      csvVerMatch && (
        Number(csvVerMatch[1]) > 2
        || (Number(csvVerMatch[1]) === 2 && Number(csvVerMatch[2]) > 3)
        || (Number(csvVerMatch[1]) === 2 && Number(csvVerMatch[2]) === 3 && Number(csvVerMatch[3]) >= 6)
      ),
      'app.js must load /csvImport.js?v>=2.3.6'
    );

    // PWA cache sync check (lila-pwa-v93)
    const swVer = swJs.match(/CACHE_NAME\s*=\s*['"]lila-pwa-v(\d+)['"]/);
    assert.ok(swVer && Number(swVer[1]) >= 93, 'sw.js CACHE_NAME must be >= lila-pwa-v93');
    const shellAssets = JSON.parse(swJs.match(/const SHELL_ASSETS = (\[[^\]]+\]);/)[1]);
    for (const asset of shellAssets) {
      if (asset === '/') continue;
      assert.ok(indexHtml.includes(asset), `index.html must include ${asset}`);
    }
    console.log('✓ 6. WebView detection, shared-device isolation contracts & PWA v93 sync PASS');
  }

  console.log('\n🎉 ALL ĐỢT 2 REGRESSION TESTS PASSED (100%)!');
}

run().catch((err) => {
  console.error('ĐỢT 2 REGRESSION TEST FAILED:', err);
  process.exit(1);
});
