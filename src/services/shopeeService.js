const crypto = require('crypto');
const logger = require('../utils/logger');
const { shortenUrl } = require('./shortenerService');
const { isAllowedHost } = require('./urlResolver');

const SHOPEE_GRAPHQL_ENDPOINT = 'https://open-api.affiliate.shopee.vn/graphql';
const DEFAULT_ADDLIVETAG_API_KEY = (process.env.ADDLIVETAG_API_KEY || '').trim();

// Cache for Shopee Open API short links and product metadata to respect rate limits
const linkCache = new Map();
const productMetaCache = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes

function getCached(map, key) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    map.delete(key);
    return null;
  }
  return entry.val;
}

function setCached(map, key, val) {
  if (map.size > 500) {
    const firstKey = map.keys().next().value;
    map.delete(firstKey);
  }
  map.set(key, { val, exp: Date.now() + CACHE_TTL_MS });
}

function parseSubIds(subIdInput) {
  if (!subIdInput) return { subIdStr: '', subIdArr: [] };
  const rawParts = String(subIdInput)
    .split(/[-,\s]+/)
    .map((s) => s.trim().replace(/[^a-zA-Z0-9]/g, '').slice(0, 50))
    .filter(Boolean)
    .slice(0, 5);

  return {
    subIdStr: rawParts.join('-'),
    subIdArr: rawParts
  };
}

/**
 * Build Shopee Universal Redirect Link (an_redir) - strictly validates origin_link host.
 */
function buildShopeeRedirectLink(cleanUrl, affiliateId, subIdStr = '') {
  logger.logEnter('buildShopeeRedirectLink', { cleanUrl, subIdStr });
  const parsed = new URL(cleanUrl);
  if (parsed.protocol !== 'https:' || !isAllowedHost(parsed.hostname)) {
    throw new Error('Origin link không hợp lệ cho chuyển hướng Shopee.');
  }

  const affId = String(affiliateId || '').trim();
  if (!affId) {
    throw new Error('Hệ thống chưa cấu hình Shopee Affiliate ID.');
  }

  let redirectUrl = `https://s.shopee.vn/an_redir?origin_link=${encodeURIComponent(
    parsed.toString()
  )}&affiliate_id=${encodeURIComponent(affId)}`;
  if (subIdStr) {
    redirectUrl += `&sub_id=${encodeURIComponent(subIdStr)}`;
  }

  logger.logLeave('buildShopeeRedirectLink', { status: 'ok' });
  return redirectUrl;
}

/**
 * Generic helper to call Shopee Affiliate Open API GraphQL without logging secrets/signatures.
 */
async function callShopeeGraphql(query, appId, appSecret, options = {}) {
  if (!appId || !appSecret) {
    throw new Error('Thiếu App ID hoặc Secret Key của Shopee Open API.');
  }
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 6000;
  const payload = JSON.stringify({ query });
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const factor = `${appId.trim()}${timestamp}${payload}${appSecret.trim()}`;
  const signature = crypto.createHash('sha256').update(factor, 'utf8').digest('hex');
  const authHeader = `SHA256 Credential=${appId.trim()}, Timestamp=${timestamp}, Signature=${signature}`;

  const response = await fetch(SHOPEE_GRAPHQL_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: authHeader
    },
    body: payload,
    signal: AbortSignal.timeout(timeoutMs)
  });

  if (!response.ok) {
    throw new Error(`Shopee Open API trả về HTTP ${response.status}.`);
  }
  const data = await response.json();
  logger.log('callShopeeGraphql', 'Shopee GraphQL response received', {
    httpStatus: response.status,
    hasErrors: Boolean(data.errors && data.errors.length > 0),
    dataKeys: data.data ? Object.keys(data.data) : null,
    nodesCount: data?.data?.productOfferV2?.nodes?.length
  });

  if (data.errors && data.errors.length > 0) {
    const errMsg = data.errors.map((e) => e.message).join('; ');
    throw new Error(`Shopee Open API: ${errMsg}`);
  }
  return data.data;
}

/**
 * Call Shopee Affiliate Open API to generate official s.shopee.vn shortLink (with caching).
 */
async function generateShopeeOpenApiLink(cleanUrl, appId, appSecret, subIdArr = []) {
  logger.logEnter('generateShopeeOpenApiLink', { cleanUrl });
  const cacheKey = `${cleanUrl}|${subIdArr.join('-')}`;
  const cached = getCached(linkCache, cacheKey);
  if (cached) {
    logger.logLeave('generateShopeeOpenApiLink', { cached: true });
    return cached;
  }

  const subIdsJson = subIdArr.length > 0 ? `, subIds: ${JSON.stringify(subIdArr)}` : '';
  const query = `mutation { generateShortLink(input: { originUrl: ${JSON.stringify(
    cleanUrl
  )}${subIdsJson} }) { shortLink } }`;

  const data = await callShopeeGraphql(query, appId, appSecret);
  const shortLink = data?.generateShortLink?.shortLink;
  if (!shortLink) {
    throw new Error('Không nhận được shortLink từ Shopee Open API.');
  }

  setCached(linkCache, cacheKey, shortLink);
  logger.logLeave('generateShopeeOpenApiLink', { cached: false });
  return shortLink;
}

/**
 * Fetch real product title, image, price & commission rate via Shopee Open API productOfferV2.
 */
async function fetchShopeeProductOffer(itemId, appId, appSecret, shopId = null) {
  logger.logEnter('fetchShopeeProductOffer', { itemId, shopId: shopId || undefined });
  if (!itemId || !appId || !appSecret) {
    logger.warning('fetchShopeeProductOffer', 'Bỏ qua do chưa cấu hình SHOPEE_APP_ID hoặc SHOPEE_APP_SECRET', {
      hasItemId: Boolean(itemId),
      hasAppId: Boolean(appId),
      hasAppSecret: Boolean(appSecret)
    });
    logger.logLeave('fetchShopeeProductOffer', { status: 'skipped_no_credentials' });
    return null;
  }
  const cacheKey = shopId ? `${itemId}:${shopId}` : String(itemId);
  const cached = getCached(productMetaCache, cacheKey);
  if (cached) {
    logger.logLeave('fetchShopeeProductOffer', { cached: true, itemId });
    return cached;
  }

  // Validate numeric digit strings directly instead of Number() (avoids >53-bit truncation / NaN injection — MED-17)
  const cleanItemId = String(itemId || '').trim();
  const cleanShopId = shopId !== null && shopId !== undefined ? String(shopId).trim() : '';
  if (!/^\d{1,22}$/.test(cleanItemId)) {
    return null;
  }

  // Safe minimal fields query to prevent schema validation errors on optional fields
  const safeFields = 'itemId productName imageUrl price priceMin priceMax commissionRate';
  const tryQueries = [];
  if (/^\d{1,22}$/.test(cleanShopId) && cleanShopId !== '0') {
    tryQueries.push(
      `{ productOfferV2(itemId: ${cleanItemId}, shopId: ${cleanShopId}, limit: 1) { nodes { ${safeFields} } } }`
    );
  }
  tryQueries.push(
    `{ productOfferV2(itemId: ${cleanItemId}, limit: 1) { nodes { ${safeFields} } } }`
  );

  for (const query of tryQueries) {
    try {
      const data = await callShopeeGraphql(query, appId, appSecret);
      const node = data?.productOfferV2?.nodes?.[0];
      if (node) {
        const rawPrice = Number(node.priceMin || node.price || node.priceMax || 0);
        const rawCommRate = Number(node.commissionRate || 0);
        // Normalize commissionRate: handle both decimal (0.0912 -> 9.12%) and already percentage (9.12)
        const commPercentage = rawCommRate > 0 && rawCommRate < 1 ? rawCommRate * 100 : rawCommRate;

        const meta = {
          itemId: String(node.itemId || itemId),
          productName: node.productName || '',
          imageUrl: node.imageUrl || '',
          price: rawPrice,
          priceMin: Number(node.priceMin || rawPrice),
          priceMax: Number(node.priceMax || rawPrice),
          commissionRate: commPercentage,
          shopName: node.shopName || '',
          sales: Number(node.sales || 0)
        };

        // Only cache when we actually have a valid product name or image
        if (meta.productName || meta.imageUrl) {
          setCached(productMetaCache, cacheKey, meta);
        }
        logger.logLeave('fetchShopeeProductOffer', {
          status: 'found',
          productName: meta.productName.slice(0, 30),
          commissionRate: commPercentage
        });
        return meta;
      }
    } catch (err) {
      logger.warning('fetchShopeeProductOffer', 'GraphQL query failed', {
        itemId,
        error: err.message
      });
    }
  }

  logger.logLeave('fetchShopeeProductOffer', { status: 'not_found' });
  return null;
}

/**
 * Query data.addlivetag.com API for product details, image, price & commission.
 * Supports both Shopee (item_id or url) and TikTok Shop (url).
 */
async function fetchAddlivetagProductData({ platform, itemId, url, apiKey }) {
  const key = String(apiKey || process.env.ADDLIVETAG_API_KEY || '').trim();
  if (!key) return null;

  const cacheKey = `addlivetag:${platform}:${itemId || url}`;
  const cached = getCached(productMetaCache, cacheKey);
  if (cached) {
    logger.logLeave('fetchAddlivetagProductData', { cached: true, platform, itemId });
    return cached;
  }

  logger.logEnter('fetchAddlivetagProductData', { platform, itemId, hasKey: Boolean(key) });

  try {
    let endpoint = '';
    if (platform === 'shopee') {
      const param = itemId
        ? `item_id=${encodeURIComponent(itemId)}`
        : `url=${encodeURIComponent(url)}`;
      endpoint = `https://data.addlivetag.com/product-data/product-data.php?${param}`;
    } else if (platform === 'tiktok') {
      endpoint = `https://data.addlivetag.com/tiktok/product.php?url=${encodeURIComponent(url)}`;
    } else {
      return null;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6500);

    const res = await fetch(endpoint, {
      method: 'GET',
      headers: {
        'X-API-Key': key,
        'User-Agent': 'HoanTienShop/1.0'
      },
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!res.ok) {
      logger.warning('fetchAddlivetagProductData', 'HTTP Error', { status: res.status });
      return null;
    }

    const json = await res.json();
    if (json.status !== 'success' || !json.productInfo) {
      return null;
    }

    const info = json.productInfo;
    const price = Number(info.price || 0);
    const SHOPEE_ADDLIVETAG_MAX_BASE_RATE_PERCENT = 2.5;

    let commRate = Number(
      info.totalRatePercent || info.commissionRatePercent || info.shopeeRatePercent || 0
    );
    let commission = Number(info.commission || (price * commRate) / 100);

    const hasShopeeSplit =
      platform === 'shopee' &&
      (info.sellerComFinal != null ||
        info.sellerRatePercent != null ||
        info.shopeeRatePercent != null ||
        info.shopeeComFinal != null);

    if (hasShopeeSplit) {
      const sellerRate = Math.max(
        0,
        Number(info.sellerRatePercent ?? Number(info.sellerRate || 0) * 100) || 0
      );
      const sellerCom =
        info.sellerComFinal != null
          ? Math.max(0, Number(info.sellerComFinal) || 0)
          : Math.round((price * sellerRate) / 100);

      const rawShopeeRate = Math.max(
        0,
        Number(info.shopeeRatePercent ?? Number(info.shopeeRate || 0) * 100) || 0
      );
      const cappedShopeeRate = Math.min(rawShopeeRate, SHOPEE_ADDLIVETAG_MAX_BASE_RATE_PERCENT);

      let shopeeCom =
        price > 0
          ? Math.round((price * cappedShopeeRate) / 100)
          : Math.max(0, Number(info.shopeeComFinal) || 0);
      const cap = Number(info.cap || info.capAfterRate || 0);
      if (cap > 0) {
        shopeeCom = Math.min(shopeeCom, cap);
      }
      if (info.shopeeComFinal != null && Number(info.shopeeComFinal) >= 0) {
        shopeeCom = Math.min(shopeeCom, Number(info.shopeeComFinal));
      }

      commRate = Number((sellerRate + cappedShopeeRate).toFixed(2));
      commission = Math.round(sellerCom + shopeeCom);
    }

    const result = {
      itemId: String(info.itemId || info.productId || itemId || ''),
      productName: info.productName || '',
      imageUrl: info.imageUrl || '',
      price: price,
      priceMin: Number(info?.priceStats?.minPrice || price),
      priceMax: Number(info?.priceStats?.maxPrice || price),
      commissionRate: commRate,
      commission: commission,
      shopName: info.shopName || info.storeName || '',
      sales: Number(info.sales || 0),
      ratingStar: Number(info.rating || 5),
      dataSource: 'addlivetag'
    };

    if (result.productName || result.imageUrl) {
      setCached(productMetaCache, cacheKey, result);
    }
    logger.logLeave('fetchAddlivetagProductData', {
      status: 'found',
      title: result.productName.slice(0, 30),
      price: result.price,
      commission: result.commission
    });
    return result;
  } catch (err) {
    logger.warning('fetchAddlivetagProductData', 'Request failed', { error: err.message });
    return null;
  }
}

/**
 * Fetch conversion report from Shopee Open API for Cron auto-sync.
 */
async function fetchShopeeConversionReport(appId, appSecret, limit = 50, options = {}) {
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
  const nodes = [], cursors = new Set();
  let cursor = null;
  const deadlineMs = Number(options.deadlineMs) > 0 ? Number(options.deadlineMs) : 22000;
  const deadline = Date.now() + deadlineMs;
  const timeArgParts = [];
  for (const key of ['purchaseTimeStart', 'purchaseTimeEnd', 'completeTimeStart', 'completeTimeEnd']) {
    const val = Number(options[key]);
    if (Number.isSafeInteger(val) && val > 0) {
      timeArgParts.push(`${key}: ${val}`);
    }
  }
  let useExtendedFields = options.extendedFields !== false;

  for (let page = 0; page < 100 && Date.now() < deadline; page++) {
    const args = [`limit: ${pageSize}`, ...timeArgParts];
    if (cursor) args.push(`scrollId: ${JSON.stringify(cursor)}`);
    const buildQuery = (extended) => extended
      ? `{ conversionReport(${args.join(', ')}) { nodes { conversionId purchaseTime completeTime totalCommission netCommission utmContent orders { orderId orderStatus items { itemId itemName itemPrice qty itemCommission } } } pageInfo { hasNextPage scrollId } } }`
      : `{ conversionReport(${args.join(', ')}) { nodes { conversionId purchaseTime totalCommission utmContent orders { orderId orderStatus items { itemId itemName itemPrice itemCommission } } } pageInfo { hasNextPage scrollId } } }`;

    const remainingMs = Math.max(1000, Math.min(6000, deadline - Date.now()));
    let data;
    try {
      data = await callShopeeGraphql(buildQuery(useExtendedFields), appId, appSecret, { timeoutMs: remainingMs });
    } catch (err) {
      if (useExtendedFields && /cannot query field|unknown argument|field/i.test(String(err?.message || ''))) {
        useExtendedFields = false;
        data = await callShopeeGraphql(buildQuery(false), appId, appSecret, {
          timeoutMs: Math.max(1000, Math.min(6000, deadline - Date.now()))
        });
      } else {
        throw err;
      }
    }
    const report = data?.conversionReport;
    if (!Array.isArray(report?.nodes) || typeof report.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error('Shopee report thiếu dữ liệu hoặc thông tin phân trang; chưa đánh dấu đồng bộ hoàn tất.');
    }
    nodes.push(...report.nodes);
    if (!report.pageInfo.hasNextPage) return nodes;
    cursor = report.pageInfo.scrollId;
    if (!cursor || cursors.has(cursor) || report.nodes.length === 0) throw new Error('Shopee report trả cursor không hợp lệ hoặc lặp lại.');
    cursors.add(cursor);
  }
  throw new Error('Shopee report chưa lấy đủ trang trong giới hạn tác vụ; cần chạy đồng bộ trên worker dài hạn.');
}

/**
 * Main Shopee link conversion entry point.
 */
async function convertShopeeLink(cleanInfo, config = {}) {
  logger.logEnter('convertShopeeLink', {
    cleanUrl: cleanInfo.cleanUrl,
    mode: config.shopeeMode || 'an_redir'
  });

  const mode = config.shopeeMode || 'an_redir';
  const { subIdStr, subIdArr } = parseSubIds(config.subId);
  // Default to 'none' so s.shopee.vn Universal Links open the Shopee App directly on mobile!
  const shortenerProvider = config.shortenerProvider || 'none';

  let affiliateUrl = '';
  let fullAffiliateUrl = '';
  let usedMethod = mode;
  let note = '';

  const hasOpenApi = Boolean(config.shopeeAppId && config.shopeeAppSecret);

  if (mode === 'openapi' && hasOpenApi) {
    try {
      affiliateUrl = await generateShopeeOpenApiLink(
        cleanInfo.cleanUrl,
        config.shopeeAppId,
        config.shopeeAppSecret,
        subIdArr
      );
      fullAffiliateUrl = affiliateUrl;
      usedMethod = 'Shopee Open API';
    } catch (err) {
      logger.warning('convertShopeeLink', 'Open API fallback to an_redir');
      fullAffiliateUrl = buildShopeeRedirectLink(
        cleanInfo.cleanUrl,
        config.shopeeAffiliateId,
        subIdStr
      );
      affiliateUrl =
        shortenerProvider !== 'none'
          ? await shortenUrl(fullAffiliateUrl, shortenerProvider)
          : fullAffiliateUrl;
      usedMethod = 'Universal Redirect';
      note = err.message;
    }
  } else {
    fullAffiliateUrl = buildShopeeRedirectLink(
      cleanInfo.cleanUrl,
      config.shopeeAffiliateId,
      subIdStr
    );
    affiliateUrl =
      shortenerProvider !== 'none'
        ? await shortenUrl(fullAffiliateUrl, shortenerProvider)
        : fullAffiliateUrl;
    usedMethod = 'Universal Redirect';
  }

  // Try fetching rich product info unless caller explicitly skips metadata (e.g. Compare/Deals link endpoints)
  let productMeta = null;
  if (!config.skipMeta) {
    if (cleanInfo.itemId && hasOpenApi) {
      productMeta = await fetchShopeeProductOffer(
        cleanInfo.itemId,
        config.shopeeAppId,
        config.shopeeAppSecret,
        cleanInfo.shopId
      );
    }

    // Fallback to AddLiveTag Data API
    const addlivetagKey = (config.addlivetagApiKey || process.env.ADDLIVETAG_API_KEY || DEFAULT_ADDLIVETAG_API_KEY).trim();
    if (!productMeta && addlivetagKey) {
      productMeta = await fetchAddlivetagProductData({
        platform: 'shopee',
        itemId: cleanInfo.itemId,
        url: cleanInfo.cleanUrl,
        apiKey: addlivetagKey
      });
    }
  }

  logger.logLeave('convertShopeeLink', { usedMethod });
  return {
    affiliateUrl,
    fullAffiliateUrl,
    usedMethod,
    note,
    productMeta
  };
}

/**
 * Search Shopee products by keyword via official Shopee Open API productOfferV2.
 */
async function searchShopeeProductOffersByKeyword(keyword, appId, appSecret, limit = 15, options = {}) {
  logger.logEnter('searchShopeeProductOffersByKeyword', {
    keywordLength: String(keyword || '').length,
    limit
  });
  const cleanKeyword = String(keyword || '').trim();
  const cleanAppId = String(appId || '').trim();
  const cleanSecret = String(appSecret || '').trim();

  if (!cleanKeyword) {
    return [];
  }
  if (!cleanAppId || !cleanSecret) {
    const err = new Error('Chưa cấu hình Shopee Open API (App ID & Secret) để tìm sản phẩm Shopee.');
    err.code = 'MISSING_API_KEY';
    throw err;
  }

  const safeLimit = Math.min(20, Math.max(1, Number(limit) || 15));
  const kwJson = JSON.stringify(cleanKeyword);
  const fullFields =
    'itemId shopId productName shopName imageUrl price priceMin priceMax commissionRate commission sales productLink offerLink';
  const minimalFields =
    'itemId shopId productName imageUrl price priceMin priceMax commissionRate productLink';

  const queries = [
    `{ productOfferV2(keyword: ${kwJson}, limit: ${safeLimit}) { nodes { ${fullFields} } } }`,
    `{ productOfferV2(keyword: ${kwJson}, limit: ${safeLimit}) { nodes { ${minimalFields} } } }`
  ];

  let lastErr = null;
  for (let i = 0; i < queries.length; i++) {
    try {
      const data = await callShopeeGraphql(queries[i], cleanAppId, cleanSecret, {
        timeoutMs: options.timeoutMs
      });
      const rawNodes = Array.isArray(data?.productOfferV2?.nodes) ? data.productOfferV2.nodes : [];
      const normalized = rawNodes.map((node) => {
        const rawPrice = Number(node.priceMin || node.price || node.priceMax || 0);
        const rawCommRate = Number(node.commissionRate || 0);
        const commPercentage = rawCommRate > 0 && rawCommRate < 1 ? rawCommRate * 100 : rawCommRate;
        const rawComm = Number(node.commission || 0);
        return {
          itemId: String(node.itemId || '').trim(),
          shopId: String(node.shopId || '').trim(),
          productName: String(node.productName || '').trim(),
          shopName: String(node.shopName || '').trim() || 'Shopee',
          imageUrl: String(node.imageUrl || '').trim(),
          price: Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice) : 0,
          priceMin: Number(node.priceMin || rawPrice) || 0,
          priceMax: Number(node.priceMax || rawPrice) || 0,
          commissionRate: Number.isFinite(commPercentage) && commPercentage > 0 ? Number(commPercentage.toFixed(2)) : 0,
          commission: Number.isFinite(rawComm) && rawComm > 0 ? Math.round(rawComm) : 0,
          sales: Number(node.sales || 0) || 0,
          productLink: String(node.productLink || '').trim()
        };
      });
      logger.logLeave('searchShopeeProductOffersByKeyword', { count: normalized.length });
      return normalized;
    } catch (err) {
      lastErr = err;
      const msg = String(err?.message || '');
      const isSchemaError = /cannot query field|unknown argument|field/i.test(msg);
      if (isSchemaError && i === 0) {
        logger.warning('searchShopeeProductOffersByKeyword', 'Retrying with minimal fields', { error: msg });
        continue;
      }
      const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError' || /timeout|aborted/i.test(msg);
      const wrapped = new Error(
        isTimeout
          ? 'Kết nối tìm kiếm Shopee tạm thời quá thời gian chờ.'
          : 'Hệ thống đối chiếu Shopee tạm thời không phản hồi.'
      );
      wrapped.code = isTimeout ? 'TIMEOUT' : /10020|invalid credential|auth/i.test(msg) ? 'AUTH_ERROR' : 'UPSTREAM_ERROR';
      throw wrapped;
    }
  }

  throw lastErr || new Error('Hệ thống đối chiếu Shopee tạm thời không phản hồi.');
}

/**
 * Search Shopee products by keyword via AddLiveTag Market Search API (data.addlivetag.com/search/market.php).
 */
async function searchAddlivetagShopeeMarket(keyword, apiKey, limit = 15, options = {}) {
  logger.logEnter('searchAddlivetagShopeeMarket', {
    keywordLength: String(keyword || '').length,
    limit
  });
  const cleanKeyword = String(keyword || '').trim();
  const cleanKey = String(apiKey || process.env.ADDLIVETAG_API_KEY || '').trim();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 6500;

  if (!cleanKeyword) return [];
  if (!cleanKey) {
    const err = new Error('Chưa cấu hình AddLiveTag API Key để tìm sản phẩm Shopee.');
    err.code = 'MISSING_API_KEY';
    throw err;
  }

  // Keep query concise (up to 6 key tokens + model/unit) so AddLiveTag search stays fast & relevant
  const rawTokens = cleanKeyword.split(/\s+/).filter((t) => t.length >= 2);
  const unitAndModelToks = rawTokens.filter(
    (t) => /\d+(?:ml|l|g|gr|kg|gb|tb|mah|w|inch)/i.test(t) || (/[a-z]/i.test(t) && /\d/.test(t))
  );
  const coreTokens = rawTokens
    .filter((t) => !/^(la|sp|hc|vn)$/i.test(t) && !unitAndModelToks.includes(t))
    .slice(0, 5);
  const conciseKeyword = [...coreTokens, ...unitAndModelToks.slice(0, 2)].join(' ').trim() || cleanKeyword;

  const allowedSorts = new Set(['revenue_all', 'sold7d', 'sold30d', 'growth', 'sales']);
  const safeSort = allowedSorts.has(options.sort) ? options.sort : 'revenue_all';

  const safeLimit = Math.min(30, Math.max(1, Number(limit) || 15));
  const url = new URL('https://data.addlivetag.com/search/market.php');
  url.searchParams.set('q', conciseKeyword);
  url.searchParams.set('limit', String(safeLimit));
  url.searchParams.set('sort', safeSort);

  let response;
  try {
    response = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'X-API-Key': cleanKey,
        Accept: 'application/json',
        'User-Agent': 'HoanTienShop/1.0'
      },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError' || /timeout|aborted/i.test(String(err?.message || ''));
    const wrapped = new Error(
      isTimeout
        ? 'Kết nối tìm kiếm Shopee tạm thời quá thời gian chờ.'
        : 'Không thể kết nối máy chủ tìm kiếm Shopee.'
    );
    wrapped.code = isTimeout ? 'TIMEOUT' : 'NETWORK_ERROR';
    throw wrapped;
  }

  if (!response.ok) {
    const status = response.status;
    const err = new Error(
      status === 429
        ? 'Hệ thống tìm kiếm Shopee đang bận, vui lòng thử lại sau ít giây.'
        : 'Hệ thống đối chiếu Shopee tạm thời không phản hồi.'
    );
    err.code = status === 429 ? 'RATE_LIMITED' : status === 401 || status === 403 ? 'AUTH_ERROR' : 'UPSTREAM_ERROR';
    err.httpStatus = status;
    throw err;
  }

  const data = await response.json().catch(() => null);
  const rawProducts = Array.isArray(data?.products) ? data.products : [];
  const normalized = rawProducts.map((p) => {
    const rawPrice = Number(p.priceMin || p.price || p.priceMax || 0);
    const rawCommRate = Number(p.commissionRate || 0);
    const commPercentage = rawCommRate > 0 && rawCommRate < 1 ? rawCommRate * 100 : rawCommRate;
    const itemId = String(p.itemId || '').trim();
    const shopId = String(p.shopId || '').trim();
    const rawRating = Number(p.rating || 0);
    return {
      itemId,
      shopId,
      productName: String(p.productName || '').trim(),
      shopName: String(p.shopName || '').trim() || 'Shopee',
      imageUrl: String(p.imageUrl || '').trim(),
      price: Number.isFinite(rawPrice) && rawPrice > 0 ? Math.round(rawPrice) : 0,
      priceMin: Number(p.priceMin || rawPrice) || 0,
      priceMax: Number(p.priceMax || rawPrice) || 0,
      commissionRate: Number.isFinite(commPercentage) && commPercentage > 0 ? Number(commPercentage.toFixed(2)) : 0,
      commission: 0,
      sales: Number(p.sales || 0) || 0,
      rating: Number.isFinite(rawRating) && rawRating > 0 && rawRating <= 5 ? Number(rawRating.toFixed(1)) : 0,
      sold7d: Number(p.sold7d || 0) || 0,
      sold30d: Number(p.sold30d || 0) || 0,
      growth: Number(p.growth || 0) || 0,
      revenueAll: Number(p.revenueAll || 0) || 0,
      revenue30d: Number(p.revenue30d || 0) || 0,
      catId: Number(p.catId || 0) || 0,
      productLink:
        String(p.productLink || '').trim() ||
        (shopId && itemId ? `https://shopee.vn/product/${shopId}/${itemId}` : '')
    };
  });

  logger.logLeave('searchAddlivetagShopeeMarket', { count: normalized.length });
  return normalized;
}

module.exports = {
  convertShopeeLink,
  buildShopeeRedirectLink,
  generateShopeeOpenApiLink,
  fetchShopeeProductOffer,
  searchShopeeProductOffersByKeyword,
  searchAddlivetagShopeeMarket,
  fetchAddlivetagProductData,
  fetchShopeeConversionReport,
  DEFAULT_ADDLIVETAG_API_KEY
};
