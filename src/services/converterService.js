const crypto = require('crypto');
const logger = require('../utils/logger');
const {
  extractUrlsFromText,
  detectPlatform,
  safeResolve,
  cleanShopeeUrl,
  cleanTikTokUrl
} = require('./urlResolver');
const { convertShopeeLink } = require('./shopeeService');
const { convertTikTokLink } = require('./tiktokService');

function generateClickId() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * Process a single URL: safeResolve (SSRF-protected), detect platform, generate random click_id, convert.
 */
async function processSingleUrl(originalUrl, config = {}) {
  logger.logEnter('processSingleUrl', { originalUrl });
  try {
    const { resolvedUrl, htmlSnippet } = await safeResolve(originalUrl);
    let platform = detectPlatform(resolvedUrl);
    if (platform === 'unknown') {
      platform = detectPlatform(originalUrl);
    }

    // Generate unique opaque click_id (16 hex chars, alphanumeric for Shopee Sub_id compatibility)
    const clickId = generateClickId();
    const perClickConfig = {
      ...config,
      subId: clickId
    };

    if (platform === 'shopee') {
      const cleanInfo = cleanShopeeUrl(resolvedUrl, htmlSnippet);
      const conv = await convertShopeeLink(cleanInfo, perClickConfig);

      const meta = conv.productMeta || {};
      const itemResult = {
        originalUrl,
        resolvedUrl,
        cleanUrl: cleanInfo.cleanUrl,
        platform: 'shopee',
        linkType: cleanInfo.linkType,
        shopId: cleanInfo.shopId,
        itemId: cleanInfo.itemId,
        productId: cleanInfo.itemId,
        clickId,
        productName: meta.productName || cleanInfo.titleHint || 'Sản phẩm Shopee',
        title: meta.productName || cleanInfo.titleHint || 'Sản phẩm Shopee',
        imageUrl: meta.imageUrl || '',
        price: meta.price || 0,
        commissionRate: meta.commissionRate || 0,
        commission: meta.commission || 0,
        affiliateUrl: conv.affiliateUrl,
        fullAffiliateUrl: conv.fullAffiliateUrl,
        usedMethod: conv.usedMethod,
        note: conv.note || '',
        status: 'success'
      };
      logger.logLeave('processSingleUrl', { platform: 'shopee', clickId });
      return itemResult;
    }

    if (platform === 'tiktok') {
      const cleanInfo = cleanTikTokUrl(resolvedUrl, htmlSnippet);
      const conv = await convertTikTokLink(cleanInfo, perClickConfig);

      const resolvedName = conv.productName || cleanInfo.titleHint || 'Sản phẩm TikTok Shop';
      const itemResult = {
        originalUrl,
        resolvedUrl,
        cleanUrl: cleanInfo.cleanUrl,
        platform: 'tiktok',
        linkType: cleanInfo.linkType,
        productId: conv.productId,
        clickId,
        productName: resolvedName,
        title: resolvedName,
        imageUrl: conv.imageUrl || cleanInfo.imageUrl || '',
        price: conv.price || 0,
        commissionRate: conv.commissionRate || 0,
        commission: conv.commission || 0,
        hasMeta: Boolean(conv.hasMeta),
        affiliateUrl: conv.affiliateUrl,
        fullAffiliateUrl: conv.fullAffiliateUrl,
        usedMethod: conv.usedMethod,
        note: conv.note || '',
        status: 'success'
      };
      logger.logLeave('processSingleUrl', { platform: 'tiktok', clickId });
      return itemResult;
    }

    return {
      originalUrl,
      resolvedUrl,
      cleanUrl: resolvedUrl,
      platform: 'other',
      affiliateUrl: originalUrl,
      usedMethod: 'Không hỗ trợ',
      status: 'skipped'
    };
  } catch (err) {
    logger.error('processSingleUrl', 'Error converting URL', { error: err.message });
    return {
      originalUrl,
      resolvedUrl: originalUrl,
      cleanUrl: originalUrl,
      platform: 'unknown',
      affiliateUrl: originalUrl,
      usedMethod: 'Lỗi chuyển đổi',
      error: err.message,
      status: 'error'
    };
  }
}

async function convertTextLinks(inputText, config = {}) {
  logger.logEnter('convertTextLinks', { textLength: inputText ? inputText.length : 0 });

  const maxUrls = Number.isFinite(Number(config.maxUrls)) && Number(config.maxUrls) > 0
    ? Math.min(15, Math.floor(Number(config.maxUrls)))
    : 15;
  const urls = extractUrlsFromText(inputText).slice(0, maxUrls);
  if (urls.length === 0) {
    logger.logLeave('convertTextLinks', { totalFound: 0 });
    return {
      originalText: inputText,
      convertedText: inputText,
      items: [],
      summary: { total: 0, shopeeCount: 0, tiktokCount: 0, successCount: 0, errorCount: 0 }
    };
  }

  // Bounded concurrency (max 3 simultaneous resolves) + 15s total budget to protect Vercel 30s limit (HIGH-25)
  const MAX_BULK_CONCURRENCY = Math.max(1, Math.min(5, Number(config.maxConcurrency) || 3));
  const BULK_DEADLINE_MS = Math.max(3000, Math.min(25000, Number(config.deadlineMs) || 15000));
  const deadlineAt = Date.now() + BULK_DEADLINE_MS;
  const items = new Array(urls.length);
  let nextIdx = 0;

  async function runWorker() {
    while (nextIdx < urls.length) {
      const idx = nextIdx++;
      const url = urls[idx];
      if (Date.now() >= deadlineAt) {
        items[idx] = {
          originalUrl: url,
          resolvedUrl: url,
          cleanUrl: url,
          platform: 'unknown',
          affiliateUrl: url,
          usedMethod: 'Quá thời gian xử lý hàng loạt',
          error: 'Quá thời gian xử lý hàng loạt. Vui lòng tách bớt số lượng link mỗi lần dán.',
          status: 'error'
        };
        continue;
      }
      items[idx] = await processSingleUrl(url, config);
    }
  }

  const workerCount = Math.min(MAX_BULK_CONCURRENCY, urls.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  let convertedText = inputText;
  const sortedItems = [...items].sort((a, b) => b.originalUrl.length - a.originalUrl.length);
  for (const item of sortedItems) {
    if (item.status === 'success' && item.affiliateUrl) {
      convertedText = convertedText.split(item.originalUrl).join(item.affiliateUrl);
    }
  }

  const summary = {
    total: items.length,
    shopeeCount: items.filter((i) => i.platform === 'shopee').length,
    tiktokCount: items.filter((i) => i.platform === 'tiktok').length,
    successCount: items.filter((i) => i.status === 'success').length,
    errorCount: items.filter((i) => i.status === 'error').length
  };

  logger.logLeave('convertTextLinks', summary);
  return {
    originalText: inputText,
    convertedText,
    items,
    summary
  };
}

module.exports = {
  processSingleUrl,
  convertTextLinks,
  generateClickId
};
