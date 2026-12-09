const crypto = require('crypto');
const logger = require('../utils/logger');
const { ensureDbLoaded } = require('./dbService');
const { parseTimestamp } = require('./orderReconciliationService');

const IS_PROD_ENV = Boolean(process.env.VERCEL || process.env.NODE_ENV === 'production');

function isSafeWebhookTokenValue(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (s === '***' || s === '•••' || s.startsWith('enc:v1:') || s.startsWith('enc:v2:')) return false;
  if (IS_PROD_ENV && s.length < 16) return false;
  return true;
}

function safeSecretEqual(provided, expected) {
  const a = String(provided || '');
  const b = String(expected || '');
  if (!a || !b) return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Resolve configured postback secret token from environment variables or DB settings.
 * Rejects masked ('***') or undecrypted ('enc:v1:...') placeholders.
 */
function getConfiguredPostbackToken(db) {
  const currentDb = db || (typeof ensureDbLoaded === 'function' ? ensureDbLoaded() : null);
  const candidates = [
    process.env.POSTBACK_TOKEN,
    process.env.POSTBACK_SECRET,
    currentDb?.settings?.postbackToken
  ];
  for (const c of candidates) {
    if (isSafeWebhookTokenValue(c)) {
      return String(c).trim();
    }
  }
  return '';
}

/**
 * Dedicated token for AccessTrade GET query-macro postbacks when configured separately
 * from the master POST HMAC secret, falling back to getConfiguredPostbackToken for compatibility.
 */
function getConfiguredAccessTradeGetToken(db) {
  const dedicated = process.env.ACCESSTRADE_GET_POSTBACK_TOKEN;
  if (isSafeWebhookTokenValue(dedicated)) {
    return String(dedicated).trim();
  }
  return getConfiguredPostbackToken(db);
}

/**
 * Build the official AccessTrade Postback URL using only supported macros from
 * AccessTrade's Param Description table (order_id, transaction_id, utm_source,
 * reward, product_price, quantity, status, campaign_id, product_id, sales_time).
 */
function buildAccessTradePostbackUrl(proto, host, tokenValue, { rawPlaceholder = false } = {}) {
  const safeProto = String(proto || 'https').trim() || 'https';
  const safeHost = String(host || 'hoantiensan.online').trim() || 'hoantiensan.online';
  const tokenPart = rawPlaceholder
    ? '{SECRET_POSTBACK_TOKEN}'
    : encodeURIComponent(String(tokenValue || ''));
  return (
    `${safeProto}://${safeHost}/api/webhooks/accesstrade?token=${tokenPart}` +
    '&order_id={order_id}&transaction_id={transaction_id}&utm_source={utm_source}' +
    '&reward={reward}&product_price={product_price}&quantity={quantity}' +
    '&status={status}&campaign_id={campaign_id}&product_id={product_id}&sales_time={sales_time}'
  );
}

/**
 * Authenticate incoming webhook/postback requests via HMAC-SHA256 signature, header token,
 * or GET-only AccessTrade query macro token with timestamp anti-replay enforcement.
 */
function verifyWebhookRequest(req, db) {
  const configuredToken = getConfiguredPostbackToken(db);
  if (!configuredToken) {
    logger.warning('verifyWebhookRequest', 'Postback token is not configured on server');
    return { status: 403, error: 'Postback webhook not configured.' };
  }

  const rawTs =
    req.headers['x-webhook-timestamp'] ||
    req.headers['x-postback-timestamp'] ||
    req.body?.timestamp;

  if (rawTs !== undefined && rawTs !== null && rawTs !== '') {
    const ts = parseTimestamp(rawTs);
    if (!ts || !Number.isFinite(ts)) {
      logger.warning('verifyWebhookRequest', 'Invalid webhook timestamp format', { rawTs });
      return { status: 401, error: 'Invalid webhook timestamp format.' };
    }
    const now = Date.now();
    const diffSec = (now - ts) / 1000;
    if (diffSec > 300) {
      logger.warning('verifyWebhookRequest', 'Webhook timestamp expired (>300s)', { ts, now, diffSec });
      return { status: 401, error: 'Webhook timestamp expired.' };
    }
    if (diffSec < -60) {
      logger.warning('verifyWebhookRequest', 'Webhook timestamp in the future (>60s)', { ts, now, diffSec });
      return { status: 401, error: 'Webhook timestamp in the future.' };
    }
  }

  const isWriteOp = req.method !== 'GET' && req.method !== 'HEAD';
  const headerSignature = req.headers['x-signature-sha256'] || req.headers['x-postback-signature'];
  const headerToken =
    req.headers['x-postback-token'] ||
    (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7).trim()
      : '');

  if (headerSignature) {
    if (!isWriteOp) {
      logger.warning('verifyWebhookRequest', 'Rejected HMAC body signature on GET/HEAD request', {
        method: req.method
      });
      return { status: 401, error: 'HMAC body signature is not permitted on GET/HEAD requests.' };
    }

    const cleanSig = String(headerSignature).trim().replace(/^sha256=/i, '').toLowerCase();
    const rawBodyBuf = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : (typeof req.rawBody === 'string'
        ? Buffer.from(req.rawBody, 'utf8')
        : (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0
          ? Buffer.from(JSON.stringify(req.body), 'utf8')
          : Buffer.alloc(0)));

    if (!rawBodyBuf || rawBodyBuf.length === 0) {
      logger.warning('verifyWebhookRequest', 'Rejected HMAC signature on empty request body');
      return { status: 401, error: 'Empty request body cannot be authenticated by HMAC signature.' };
    }

    const requireSignedTs = process.env.REQUIRE_SIGNED_WEBHOOK_TIMESTAMP === 'true';
    const hasHeaderTs = rawTs !== undefined && rawTs !== null && String(rawTs).trim() !== '';

    // Support timestamp-bound HMAC v2: HMAC(secret, `${rawTs}.${rawBody}`)
    let sigMatched = false;
    if (hasHeaderTs) {
      const tsBoundBuf = Buffer.concat([Buffer.from(`${String(rawTs).trim()}.`, 'utf8'), rawBodyBuf]);
      const expectedTsSig = crypto.createHmac('sha256', configuredToken).update(tsBoundBuf).digest('hex');
      if (safeSecretEqual(cleanSig, expectedTsSig)) {
        sigMatched = true;
      }
    }

    if (!sigMatched && !requireSignedTs) {
      const expectedSig = crypto
        .createHmac('sha256', configuredToken)
        .update(rawBodyBuf)
        .digest('hex');
      if (safeSecretEqual(cleanSig, expectedSig)) {
        sigMatched = true;
      }
    }

    if (!sigMatched) {
      logger.warning('verifyWebhookRequest', 'Invalid postback signature', {
        providedLen: cleanSig.length,
        requireSignedTs
      });
      return { status: 401, error: 'Invalid postback signature.' };
    }

    return { valid: true };
  }

  if (headerToken) {
    if (!safeSecretEqual(headerToken, configuredToken)) {
      logger.warning('verifyWebhookRequest', 'Invalid postback token in header');
      return { status: 401, error: 'Invalid postback token.' };
    }

    return { valid: true };
  }

  if (!isWriteOp && req.query?.token) {
    const queryToken = String(req.query.token).trim();
    const expectedGetToken = getConfiguredAccessTradeGetToken(db);
    if (!expectedGetToken || !safeSecretEqual(queryToken, expectedGetToken)) {
      logger.warning('verifyWebhookRequest', 'Invalid postback token in query parameter');
      return { status: 401, error: 'Invalid postback token.' };
    }

    return { valid: true };
  }

  if (isWriteOp && (req.query?.token || req.query?.sig)) {
    logger.warning('verifyWebhookRequest', 'Token or signature in query parameters rejected for write operation', {
      method: req.method
    });
    return {
      status: 401,
      error: 'Tokens or signatures in query parameters are not permitted for write operations.'
    };
  }

  logger.warning('verifyWebhookRequest', 'Missing postback authentication headers');
  return {
    status: 401,
    error: 'Missing postback token or signature in headers.'
  };
}

module.exports = {
  isSafeWebhookTokenValue,
  getConfiguredPostbackToken,
  getConfiguredAccessTradeGetToken,
  buildAccessTradePostbackUrl,
  verifyWebhookRequest
};
