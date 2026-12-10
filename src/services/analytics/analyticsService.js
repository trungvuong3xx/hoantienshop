/**
 * LiLa First-Party Traffic & User Analytics Service (P0).
 *
 * Priorities:
 * - Track per-member product clicks (which product, exact timestamp, surface, traffic source, linked order status)
 * - Track website traffic (Visitors, Page Views, Unique Visitors, Sessions, VN WebView sources: Zalo/FB/TikTok/Google/UTM/Share)
 * - Anti-spam / bot filtering (Raw vs Valid vs Unique vs Affiliate Clicks; raw rows preserved)
 * - Safe Guest -> Member stitching (current session_id only, never merges historical shared-device sessions)
 * - 90-day raw retention policy; zero secrets/passwords/raw IPs stored
 */

const crypto = require('crypto');
const logger = require('../../utils/logger');
const {
  getPgPool,
  ensureDbLoaded,
  findClickById,
  listPlatformClickSnapshots,
  normalizePhoneNumber
} = require('../dbService');

const ANALYTICS_RETENTION_DAYS = 90;
const BOT_UA_REGEX = /bot|crawler|spider|headless|lighthouse|pingdom|uptime|curl|wget|python-requests|axios|node-fetch|postman/i;
const DUPLICATE_CLICK_WINDOW_MS = 30 * 1000;
const RATE_BURST_PER_MIN = 60;
const ADMIN_CACHE_TTL_MS = 30 * 1000;

// In-memory fallback stores (used in test mode or when Postgres is not configured)
const memSessions = new Map();
const memEvents = new Map();
const memDailyRollups = new Map();
const recentClickDedup = new Map();
const sessionBurstCounter = new Map();
const MAX_MEM_SESSIONS = 5000;
const MAX_MEM_EVENTS = 20000;
const MAX_MEM_BURST_KEYS = 5000;
const adminReadCache = new Map();

function clearAnalyticsCache() {
  adminReadCache.clear();
}

async function withAdminCache(cacheKey, fetcher, ttlMs = ADMIN_CACHE_TTL_MS) {
  const effectiveTtl = process.env.NODE_ENV === 'test' && ttlMs === ADMIN_CACHE_TTL_MS ? 0 : ttlMs;
  if (effectiveTtl > 0) {
    const cached = adminReadCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }
  const value = await fetcher();
  if (effectiveTtl > 0) {
    adminReadCache.set(cacheKey, { value, expiresAt: Date.now() + effectiveTtl });
    trimOldest(adminReadCache, 100);
  }
  return value;
}

let pgAnalyticsSchemaReady = false;
let pgAnalyticsSchemaPromise = null;

async function ensureAnalyticsSchema(pool) {
  if (pgAnalyticsSchemaReady || !pool) return;
  if (pgAnalyticsSchemaPromise) return pgAnalyticsSchemaPromise;
  pgAnalyticsSchemaPromise = (async () => {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS analytics_sessions (
          session_id TEXT PRIMARY KEY,
          visitor_id TEXT NOT NULL,
          user_id TEXT NULL REFERENCES users(id) ON DELETE SET NULL,
          traffic_source TEXT NOT NULL DEFAULT 'direct',
          referrer_host TEXT,
          utm_source TEXT,
          utm_medium TEXT,
          utm_campaign TEXT,
          ref_code TEXT,
          landing_view TEXT,
          last_view TEXT,
          device_type TEXT DEFAULT 'mobile',
          browser TEXT,
          os TEXT,
          is_pwa BOOLEAN DEFAULT FALSE,
          ip_hash TEXT,
          is_bot BOOLEAN DEFAULT FALSE,
          page_views INT DEFAULT 0,
          click_count INT DEFAULT 0,
          started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        ALTER TABLE analytics_sessions ADD COLUMN IF NOT EXISTS last_view TEXT;
        CREATE INDEX IF NOT EXISTS idx_as_last_seen ON analytics_sessions (last_seen_at DESC);
        CREATE INDEX IF NOT EXISTS idx_as_started_at ON analytics_sessions (started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_as_user_started ON analytics_sessions (user_id, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_as_source_started ON analytics_sessions (traffic_source, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_as_visitor ON analytics_sessions (visitor_id, started_at DESC);

        CREATE TABLE IF NOT EXISTS analytics_events (
          event_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          visitor_id TEXT NOT NULL,
          user_id TEXT NULL,
          event_type TEXT NOT NULL,
          view_name TEXT,
          platform TEXT,
          product_id TEXT,
          product_name TEXT,
          product_category TEXT,
          source_surface TEXT,
          deal_group TEXT,
          click_id TEXT,
          is_valid BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ae_user_created ON analytics_events (user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ae_type_created ON analytics_events (event_type, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ae_created_type_valid ON analytics_events (created_at DESC, event_type, is_valid);
        CREATE INDEX IF NOT EXISTS idx_ae_product ON analytics_events (product_id, platform, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ae_click_id ON analytics_events (click_id);
        CREATE INDEX IF NOT EXISTS idx_ae_visitor_id ON analytics_events (visitor_id);
        CREATE INDEX IF NOT EXISTS idx_ae_session ON analytics_events (session_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS analytics_daily_rollups (
          day_vn DATE NOT NULL,
          dimension_type TEXT NOT NULL,
          dimension_key TEXT NOT NULL,
          visitors INT NOT NULL DEFAULT 0,
          unique_users INT NOT NULL DEFAULT 0,
          sessions INT NOT NULL DEFAULT 0,
          page_views INT NOT NULL DEFAULT 0,
          raw_clicks INT NOT NULL DEFAULT 0,
          valid_clicks INT NOT NULL DEFAULT 0,
          affiliate_clicks INT NOT NULL DEFAULT 0,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (day_vn, dimension_type, dimension_key)
        );
        CREATE INDEX IF NOT EXISTS idx_adr_day_type ON analytics_daily_rollups (day_vn DESC, dimension_type);
      `);
      pgAnalyticsSchemaReady = true;
    } catch (err) {
      logger.warning('ensureAnalyticsSchema', 'Failed to ensure analytics tables', { error: err?.message });
    } finally {
      pgAnalyticsSchemaPromise = null;
    }
  })();
  return pgAnalyticsSchemaPromise;
}

function hashDailyIp(ip) {
  if (!ip) return '';
  // Rotate daily in Vietnam time (UTC+7) using a dedicated derived salt (never raw JWT_SECRET)
  const vnDate = new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const baseSecret = process.env.ANALYTICS_IP_SALT
    || crypto
      .createHmac('sha256', 'lila-analytics-daily-ip-salt-v2')
      .update(process.env.JWT_SECRET || process.env.AUTH_SECRET || 'lila_analytics_salt_v1')
      .digest('hex');
  return crypto.createHash('sha256').update(`${ip}|${vnDate}|${baseSecret}`).digest('hex').slice(0, 24);
}

function parseUserAgentInfo(uaStr = '') {
  const ua = String(uaStr || '');
  const isBot = BOT_UA_REGEX.test(ua);

  let deviceType = 'desktop';
  if (/ipad|tablet|playbook|silk/i.test(ua)) deviceType = 'tablet';
  else if (/mobile|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(ua)) deviceType = 'mobile';

  let os = 'Other';
  if (/iphone|ipad|ipod/i.test(ua)) os = 'iOS';
  else if (/android/i.test(ua)) os = 'Android';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/mac os x|macintosh/i.test(ua)) os = 'macOS';
  else if (/linux/i.test(ua)) os = 'Linux';

  let browser = 'Other';
  if (/Zalo/i.test(ua)) browser = 'Zalo WebView';
  else if (/Orca-Android/i.test(ua)) browser = 'Messenger WebView';
  else if (/FBAN|FBAV|FB_IAB/i.test(ua)) browser = 'Facebook WebView';
  else if (/BytedanceWebview|musical_ly|TikTok/i.test(ua)) browser = 'TikTok WebView';
  else if (/Instagram/i.test(ua)) browser = 'Instagram WebView';
  else if (/\bLine\//i.test(ua)) browser = 'Line WebView';
  else if (/MicroMessenger/i.test(ua)) browser = 'WeChat WebView';
  else if (/Telegram/i.test(ua)) browser = 'Telegram WebView';
  else if (/;\s*wv\)|Version\/[\d.]+\s+Chrome\//i.test(ua)) browser = 'Android WebView';
  else if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';

  const isInAppWebView = /WebView/i.test(browser);
  return { isBot, deviceType, os, browser, isInAppWebView };
}

/**
 * Classify Vietnamese traffic source accurately (handles in-app WebView stripped referrers).
 */
function classifyTrafficSource({ utmSource, refCode, referrerHost, userAgent }) {
  const utm = String(utmSource || '').trim().toLowerCase();
  const ref = String(refCode || '').trim();
  const host = String(referrerHost || '').trim().toLowerCase();
  const ua = String(userAgent || '');

  if (utm) {
    if (/zalo/.test(utm)) return 'zalo';
    if (/fb|facebook|meta/.test(utm)) return 'facebook';
    if (/tiktok|tt/.test(utm)) return 'tiktok';
    if (/google|gg/.test(utm)) return 'google';
    return 'utm';
  }
  if (ref) return 'share_link';

  if (host) {
    if (/google\./.test(host)) return 'google';
    if (/(?:^|\.)(?:facebook\.com|fb\.com|fb\.me|messenger\.com)$/.test(host)) return 'facebook';
    if (/(?:^|\.)(?:tiktok\.com|vt\.tiktok\.com)$/.test(host)) return 'tiktok';
    if (/(?:^|\.)(?:zalo\.me|zalo\.vn|zaloapp\.com)$/.test(host)) return 'zalo';
    if (!/(?:hoantiensan\.online|hoantienshop\.vercel\.app|localhost|127\.0\.0\.1)/.test(host)) {
      return 'referral';
    }
  }

  // Fallback for Vietnamese in-app WebViews that strip Referer header
  if (/Zalo/i.test(ua)) return 'zalo';
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return 'facebook';
  if (/BytedanceWebview|musical_ly|TikTok/i.test(ua)) return 'tiktok';

  return 'direct';
}

function cleanStr(val, maxLen = 120) {
  if (val == null) return null;
  const s = String(val).trim();
  return s ? s.slice(0, maxLen) : null;
}

function checkBurstSpam(sessionId) {
  const now = Date.now();
  const entry = sessionBurstCounter.get(sessionId);
  if (!entry || now - entry.windowStart > 60000) {
    if (!entry && sessionBurstCounter.size >= MAX_MEM_BURST_KEYS) {
      for (const [k, v] of sessionBurstCounter.entries()) {
        if (now - v.windowStart > 60000) sessionBurstCounter.delete(k);
      }
      while (sessionBurstCounter.size >= MAX_MEM_BURST_KEYS) {
        sessionBurstCounter.delete(sessionBurstCounter.keys().next().value);
      }
    }
    sessionBurstCounter.set(sessionId, { windowStart: now, count: 1 });
    return false;
  }
  entry.count++;
  return entry.count > RATE_BURST_PER_MIN;
}

// Memory-mode stores are only a local/test fallback; keep them bounded (oldest-first eviction).
function trimOldest(map, maxSize) {
  while (map.size > maxSize) {
    map.delete(map.keys().next().value);
  }
}

function isDuplicateRecentClick(sessionId, eventType, productId) {
  if (!productId || (eventType !== 'product_click' && eventType !== 'affiliate_click')) return false;
  const key = `${sessionId}|${eventType}|${productId}`;
  const now = Date.now();
  const prev = recentClickDedup.get(key);
  if (prev && now - prev < DUPLICATE_CLICK_WINDOW_MS) {
    return true;
  }
  if (recentClickDedup.size > 2000) {
    const oldest = recentClickDedup.keys().next().value;
    if (oldest) recentClickDedup.delete(oldest);
  }
  recentClickDedup.set(key, now);
  return false;
}

async function upsertSession(sessionData) {
  const pool = getPgPool();
  if (pool) {
    await ensureAnalyticsSchema(pool);
    await pool.query(
      `INSERT INTO analytics_sessions (
        session_id, visitor_id, user_id, traffic_source, referrer_host,
        utm_source, utm_medium, utm_campaign, ref_code, landing_view, last_view,
        device_type, browser, os, is_pwa, ip_hash, is_bot,
        page_views, click_count, started_at, last_seen_at
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9, $10, $11,
        $12, $13, $14, $15, $16, $17,
        $18, $19, NOW(), NOW()
      )
      ON CONFLICT (session_id) DO UPDATE SET
        user_id = COALESCE(analytics_sessions.user_id, EXCLUDED.user_id),
        traffic_source = CASE
          WHEN analytics_sessions.traffic_source = 'direct' AND EXCLUDED.traffic_source <> 'direct'
            THEN EXCLUDED.traffic_source
          ELSE analytics_sessions.traffic_source
        END,
        referrer_host = COALESCE(NULLIF(analytics_sessions.referrer_host, ''), EXCLUDED.referrer_host),
        utm_source = COALESCE(NULLIF(analytics_sessions.utm_source, ''), EXCLUDED.utm_source),
        utm_medium = COALESCE(NULLIF(analytics_sessions.utm_medium, ''), EXCLUDED.utm_medium),
        utm_campaign = COALESCE(NULLIF(analytics_sessions.utm_campaign, ''), EXCLUDED.utm_campaign),
        ref_code = COALESCE(NULLIF(analytics_sessions.ref_code, ''), EXCLUDED.ref_code),
        last_view = COALESCE(NULLIF(EXCLUDED.last_view, ''), analytics_sessions.last_view, analytics_sessions.landing_view),
        is_pwa = analytics_sessions.is_pwa OR EXCLUDED.is_pwa,
        page_views = analytics_sessions.page_views + EXCLUDED.page_views,
        click_count = analytics_sessions.click_count + EXCLUDED.click_count,
        last_seen_at = NOW()`,
      [
        sessionData.sessionId,
        sessionData.visitorId,
        sessionData.userId,
        sessionData.trafficSource,
        sessionData.referrerHost,
        sessionData.utmSource,
        sessionData.utmMedium,
        sessionData.utmCampaign,
        sessionData.refCode,
        sessionData.landingView,
        sessionData.lastView || sessionData.landingView || 'home',
        sessionData.deviceType,
        sessionData.browser,
        sessionData.os,
        Boolean(sessionData.isPwa),
        sessionData.ipHash,
        Boolean(sessionData.isBot),
        sessionData.pageViewsDelta || 0,
        sessionData.clicksDelta || 0
      ]
    );
    // Safe Guest -> Member stitching: link existing events of THIS session_id only
    if (sessionData.userId) {
      await pool.query(
        'UPDATE analytics_events SET user_id = $1 WHERE session_id = $2 AND user_id IS NULL',
        [sessionData.userId, sessionData.sessionId]
      );
    }
    return;
  }

  // Memory fallback
  const existing = memSessions.get(sessionData.sessionId);
  const nowIso = new Date().toISOString();
  if (existing) {
    if (!existing.userId && sessionData.userId) {
      existing.userId = sessionData.userId;
      for (const ev of memEvents.values()) {
        if (ev.sessionId === sessionData.sessionId && !ev.userId) {
          ev.userId = sessionData.userId;
        }
      }
    }
    // AN-01: Upgrade traffic_source if session was first created as 'direct' by fast server click
    if (existing.trafficSource === 'direct' && sessionData.trafficSource && sessionData.trafficSource !== 'direct') {
      existing.trafficSource = sessionData.trafficSource;
    }
    if (!existing.referrerHost && sessionData.referrerHost) existing.referrerHost = sessionData.referrerHost;
    if (!existing.utmSource && sessionData.utmSource) existing.utmSource = sessionData.utmSource;
    if (!existing.utmMedium && sessionData.utmMedium) existing.utmMedium = sessionData.utmMedium;
    if (!existing.utmCampaign && sessionData.utmCampaign) existing.utmCampaign = sessionData.utmCampaign;
    if (!existing.refCode && sessionData.refCode) existing.refCode = sessionData.refCode;
    if (sessionData.lastView) existing.lastView = sessionData.lastView;
    if (sessionData.isPwa) existing.isPwa = true;

    existing.pageViews += sessionData.pageViewsDelta || 0;
    existing.clickCount += sessionData.clicksDelta || 0;
    existing.lastSeenAt = nowIso;
  } else {
    memSessions.set(sessionData.sessionId, {
      ...sessionData,
      lastView: sessionData.lastView || sessionData.landingView || 'home',
      pageViews: sessionData.pageViewsDelta || 0,
      clickCount: sessionData.clicksDelta || 0,
      startedAt: nowIso,
      lastSeenAt: nowIso
    });
    trimOldest(memSessions, MAX_MEM_SESSIONS);
  }
}

async function insertEvents(eventsList) {
  if (!eventsList.length) return { accepted: 0, pageViewsDelta: 0, clicksDelta: 0 };
  const pool = getPgPool();
  if (pool) {
    await ensureAnalyticsSchema(pool);
    const payload = eventsList.map((e) => ({
      event_id: e.eventId,
      session_id: e.sessionId,
      visitor_id: e.visitorId,
      user_id: e.userId,
      event_type: e.eventType,
      view_name: e.viewName,
      platform: e.platform,
      product_id: e.productId,
      product_name: e.productName,
      product_category: e.productCategory,
      source_surface: e.sourceSurface,
      deal_group: e.dealGroup,
      click_id: e.clickId,
      is_valid: e.isValid,
      created_at: e.createdAt
    }));
    const res = await pool.query(
      `INSERT INTO analytics_events (
        event_id, session_id, visitor_id, user_id, event_type, view_name,
        platform, product_id, product_name, product_category,
        source_surface, deal_group, click_id, is_valid, created_at
      )
      SELECT
        event_id, session_id, visitor_id, user_id, event_type, view_name,
        platform, product_id, product_name, product_category,
        source_surface, deal_group, click_id, is_valid, created_at
      FROM jsonb_to_recordset($1::jsonb) AS e(
        event_id text, session_id text, visitor_id text, user_id text, event_type text, view_name text,
        platform text, product_id text, product_name text, product_category text,
        source_surface text, deal_group text, click_id text, is_valid boolean, created_at timestamptz
      )
      ON CONFLICT (event_id) DO NOTHING
      RETURNING event_type, is_valid`,
      [JSON.stringify(payload)]
    );
    let pageViewsDelta = 0;
    let clicksDelta = 0;
    for (const row of res.rows || []) {
      if (!row.is_valid) continue;
      if (row.event_type === 'page_view') pageViewsDelta++;
      if (row.event_type === 'product_click' || row.event_type === 'affiliate_click') clicksDelta++;
    }
    return { accepted: res.rowCount || 0, pageViewsDelta, clicksDelta };
  }

  let accepted = 0;
  let pageViewsDelta = 0;
  let clicksDelta = 0;
  for (const e of eventsList) {
    if (!memEvents.has(e.eventId)) {
      memEvents.set(e.eventId, e);
      trimOldest(memEvents, MAX_MEM_EVENTS);
      accepted++;
      if (e.isValid) {
        if (e.eventType === 'page_view') pageViewsDelta++;
        if (e.eventType === 'product_click' || e.eventType === 'affiliate_click') clicksDelta++;
      }
    }
  }
  return { accepted, pageViewsDelta, clicksDelta };
}

const ALLOWED_EVENT_TYPES = new Set([
  'page_view',
  'product_click',
  'affiliate_click',
  'affiliate_link_created',
  'affiliate_outbound_click',
  'compare_search',
  'cta_click'
]);

// ERR-13G: Server-authoritative conversion events cannot be injected by untrusted /api/analytics/collect clients
const SERVER_ONLY_EVENT_TYPES = new Set([
  'affiliate_click',
  'affiliate_link_created'
]);

function isAnyClickEvent(eventType) {
  return eventType === 'product_click' || eventType === 'affiliate_click' || eventType === 'affiliate_link_created';
}

function isLinkCreatedEvent(eventType) {
  return eventType === 'affiliate_click' || eventType === 'affiliate_link_created';
}

async function purgeAdminSession(sessionId, visitorId) {
  if (!sessionId && !visitorId) return;
  const pool = getPgPool();
  if (pool) {
    try {
      if (sessionId) {
        await pool.query('DELETE FROM analytics_events WHERE session_id = $1', [sessionId]);
        await pool.query('DELETE FROM analytics_sessions WHERE session_id = $1', [sessionId]);
      }
      if (visitorId) {
        await pool.query('DELETE FROM analytics_events WHERE visitor_id = $1', [visitorId]);
        await pool.query('DELETE FROM analytics_sessions WHERE visitor_id = $1', [visitorId]);
      }
      clearAnalyticsCache();
    } catch { /* non-fatal */ }
    return;
  }
  for (const [k, v] of memEvents.entries()) {
    if ((sessionId && v.sessionId === sessionId) || (visitorId && v.visitorId === visitorId)) {
      memEvents.delete(k);
    }
  }
  for (const [k, v] of memSessions.entries()) {
    if ((sessionId && k === sessionId) || (visitorId && v.visitorId === visitorId)) {
      memSessions.delete(k);
    }
  }
}

/**
 * Ingest a client-batched analytics payload (max 25 events per request).
 */
async function ingestAnalyticsBatch({
  session = {},
  events = [],
  authUser = null,
  ip = '',
  userAgent = '',
  fromClientCollect = false
}) {
  const sessionId = cleanStr(session.sessionId, 64);
  const visitorId = cleanStr(session.visitorId, 64);
  // AN-02: Never pollute customer analytics with Admin account activity (and purge any pre-login events of this Admin browser)
  if (authUser?.role === 'admin') {
    await purgeAdminSession(sessionId, visitorId);
    return { accepted: 0, skippedAdmin: true };
  }

  if (!sessionId || !visitorId) {
    return { accepted: 0 };
  }

  const uaInfo = parseUserAgentInfo(userAgent);
  const trafficSource = classifyTrafficSource({
    utmSource: session.utmSource,
    refCode: session.refCode,
    referrerHost: session.referrerHost,
    userAgent
  });

  const userId = authUser?.id || null;
  const safeEvents = (Array.isArray(events) ? events : []).slice(0, 25);
  const normalized = [];

  for (const raw of safeEvents) {
    const eventType = String(raw?.eventType || '').trim();
    if (!ALLOWED_EVENT_TYPES.has(eventType)) continue;
    if (fromClientCollect && SERVER_ONLY_EVENT_TYPES.has(eventType)) continue;
    const viewName = cleanStr(raw.viewName, 40);
    // AN-02: Never record admin view page_views
    if (eventType === 'page_view' && viewName === 'admin') continue;

    const eventId = cleanStr(raw.eventId, 64) || crypto.randomUUID();
    const productId = cleanStr(raw.productId, 64);
    const isBurst = checkBurstSpam(sessionId);
    const isDup = isDuplicateRecentClick(sessionId, eventType, productId);
    const isValid = !uaInfo.isBot && !isBurst && !isDup;

    normalized.push({
      eventId,
      sessionId,
      visitorId,
      userId,
      eventType,
      viewName,
      platform: raw.platform === 'shopee' || raw.platform === 'tiktok' ? raw.platform : null,
      productId,
      productName: cleanStr(raw.productName, 180),
      productCategory: cleanStr(raw.productCategory, 50),
      sourceSurface: cleanStr(raw.sourceSurface, 40),
      dealGroup: cleanStr(raw.dealGroup, 30),
      clickId: cleanStr(raw.clickId, 40),
      isValid,
      createdAt: new Date().toISOString()
    });
  }

  if (safeEvents.length > 0 && normalized.length === 0) {
    return { accepted: 0 };
  }

  // AN-02: Insert events FIRST so session counters only increment for newly inserted (non-duplicate) events
  const { accepted, pageViewsDelta, clicksDelta } = await insertEvents(normalized);
  // AN-07: Track latest non-empty view_name directly on analytics_sessions to avoid subquery in /realtime
  let lastView = null;
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].viewName) {
      lastView = normalized[i].viewName;
      break;
    }
  }

  await upsertSession({
    sessionId,
    visitorId,
    userId,
    trafficSource,
    referrerHost: cleanStr(session.referrerHost, 120),
    utmSource: cleanStr(session.utmSource, 60),
    utmMedium: cleanStr(session.utmMedium, 60),
    utmCampaign: cleanStr(session.utmCampaign, 80),
    refCode: cleanStr(session.refCode, 40),
    landingView: cleanStr(session.landingView, 40) || 'home',
    lastView,
    deviceType: uaInfo.deviceType,
    browser: uaInfo.browser,
    os: uaInfo.os,
    isPwa: Boolean(session.isPwa),
    ipHash: hashDailyIp(ip),
    isBot: uaInfo.isBot,
    pageViewsDelta,
    clicksDelta
  });

  return { accepted };
}

/**
 * Server-side authoritative affiliate click recorder (called by /api/convert & /api/compare/:platform/link).
 * Guarantees every affiliate click is captured with productName, clickId, platform & sourceSurface.
 */
async function recordServerAffiliateClick({
  req,
  authUser = null,
  platform,
  productId,
  productName = '',
  productCategory = '',
  sourceSurface = 'direct_convert',
  dealGroup = null,
  clickId
}) {
  if (!clickId || !platform) return;
  // AN-02: Do not record Admin testing clicks into customer analytics (and purge any pre-login events of this Admin browser)
  if (authUser?.role === 'admin') {
    const sid = cleanStr(req?.headers?.['x-analytics-session'], 64);
    const vid = cleanStr(req?.headers?.['x-analytics-visitor'], 64);
    await purgeAdminSession(sid, vid);
    return;
  }

  const sessionId = cleanStr(req?.headers?.['x-analytics-session'], 64) || `srv_${clickId}`;
  const visitorId = cleanStr(req?.headers?.['x-analytics-visitor'], 64) || (authUser?.id ? `usr_${authUser.id}` : sessionId);
  const ua = req?.headers?.['user-agent'] || '';
  const uaInfo = parseUserAgentInfo(ua);
  const ip = req?.ip || '';

  const { clicksDelta } = await insertEvents([
    {
      eventId: `aff_${clickId}`,
      sessionId,
      visitorId,
      userId: authUser?.id || null,
      eventType: 'affiliate_click',
      viewName: 'home',
      platform: platform === 'tiktok' ? 'tiktok' : 'shopee',
      productId: cleanStr(productId, 64),
      productName: cleanStr(productName, 180) || `Sản phẩm ${platform === 'tiktok' ? 'TikTok' : 'Shopee'} #${productId || ''}`,
      productCategory: cleanStr(productCategory, 50),
      sourceSurface: cleanStr(sourceSurface, 40),
      dealGroup: cleanStr(dealGroup, 30),
      clickId: cleanStr(clickId, 40),
      isValid: !uaInfo.isBot,
      createdAt: new Date().toISOString()
    }
  ]);

  await upsertSession({
    sessionId,
    visitorId,
    userId: authUser?.id || null,
    trafficSource: classifyTrafficSource({ userAgent: ua }),
    referrerHost: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    refCode: null,
    landingView: 'home',
    deviceType: uaInfo.deviceType,
    browser: uaInfo.browser,
    os: uaInfo.os,
    isPwa: false,
    ipHash: hashDailyIp(ip),
    isBot: uaInfo.isBot,
    pageViewsDelta: 0,
    clicksDelta
  });
}

/**
 * Server-side Tầng 2 outbound click recorder (called by GET /go/:clickId and POST /api/clicks/:clickId/open).
 * Uses deterministic eventId `out_${click.clickId}` so repeated opens of the same click never inflate unique outbound events.
 */
async function recordServerOutboundClick({ req, authUser = null, click, handoffMode = '' }) {
  if (!click || !click.clickId) return;
  if (authUser?.role === 'admin') return;

  const sessionId =
    cleanStr(req?.headers?.['x-analytics-session'], 64) ||
    cleanStr(click.sessionId, 64) ||
    `srv_${click.clickId}`;
  const visitorId =
    cleanStr(req?.headers?.['x-analytics-visitor'], 64) ||
    cleanStr(click.visitorId, 64) ||
    (click.userId ? `usr_${click.userId}` : sessionId);
  const ua = req?.headers?.['user-agent'] || '';
  const uaInfo = parseUserAgentInfo(ua);
  const ip = req?.ip || '';

  await insertEvents([
    {
      eventId: `out_${click.clickId}`,
      sessionId,
      visitorId,
      userId: authUser?.id || click.userId || null,
      eventType: 'affiliate_outbound_click',
      viewName: 'home',
      platform: click.platform === 'tiktok' ? 'tiktok' : 'shopee',
      productId: cleanStr(click.productId, 64),
      productName: cleanStr(click.productName, 180) || null,
      productCategory: cleanStr(handoffMode, 50) || null,
      sourceSurface: cleanStr(click.source, 40) || 'direct_convert',
      dealGroup: cleanStr(click.dealGroup, 30),
      clickId: cleanStr(click.clickId, 40),
      isValid: !uaInfo.isBot,
      createdAt: new Date().toISOString()
    }
  ]);

  await upsertSession({
    sessionId,
    visitorId,
    userId: authUser?.id || click.userId || null,
    trafficSource: classifyTrafficSource({ userAgent: ua }),
    referrerHost: null,
    utmSource: null,
    utmMedium: null,
    utmCampaign: null,
    refCode: null,
    landingView: 'home',
    deviceType: uaInfo.deviceType,
    browser: uaInfo.browser,
    os: uaInfo.os,
    isPwa: Boolean(click.isPwa || req?.headers?.['x-lila-pwa'] === '1'),
    ipHash: hashDailyIp(ip),
    isBot: uaInfo.isBot,
    pageViewsDelta: 0,
    clicksDelta: 0
  });
}

const ALLOWED_SOURCES = new Set(['zalo', 'facebook', 'tiktok', 'google', 'share_link', 'utm', 'referral', 'direct']);
const ALLOWED_DEVICES = new Set(['mobile', 'desktop', 'tablet']);

function normalizeFilterOpts(rangeOrOpts) {
  if (rangeOrOpts && typeof rangeOrOpts === 'object') {
    const rawRange = rangeOrOpts.range != null ? rangeOrOpts.range : rangeOrOpts.rangeDays;
    const isYesterday = String(rawRange || '').toLowerCase() === 'yesterday';
    const rangeDays = isYesterday ? 1 : Math.min(90, Math.max(1, Number(rawRange) || 7));
    const source = ALLOWED_SOURCES.has(String(rangeOrOpts.source || '').trim()) ? String(rangeOrOpts.source).trim() : '';
    const device = ALLOWED_DEVICES.has(String(rangeOrOpts.device || '').trim()) ? String(rangeOrOpts.device).trim() : '';
    return { range: isYesterday ? 'yesterday' : String(rangeDays), rangeDays, isYesterday, source, device };
  }
  const isYesterday = String(rangeOrOpts || '').toLowerCase() === 'yesterday';
  const rangeDays = isYesterday ? 1 : Math.min(90, Math.max(1, Number(rangeOrOpts) || 7));
  return { range: isYesterday ? 'yesterday' : String(rangeDays), rangeDays, isYesterday, source: '', device: '' };
}

function getDateWindow(opts) {
  const vnOffset = 7 * 60 * 60 * 1000;
  const now = new Date();
  const vnNow = new Date(now.getTime() + vnOffset);
  vnNow.setUTCHours(0, 0, 0, 0);
  const todayStart = new Date(vnNow.getTime() - vnOffset);

  if (opts.isYesterday) {
    return {
      start: new Date(todayStart.getTime() - 24 * 60 * 60 * 1000),
      end: todayStart
    };
  }
  if (opts.rangeDays === 1) {
    return { start: todayStart, end: null };
  }
  // Align all multi-day windows (7/30/90d) strictly to 00:00:00 UTC+7 so Overview KPIs match Daily Trend buckets
  return {
    start: new Date(todayStart.getTime() - (opts.rangeDays - 1) * 24 * 60 * 60 * 1000),
    end: null
  };
}

function getPreviousDateWindow(opts) {
  const { start, end } = getDateWindow(opts);
  const durationMs = end
    ? end.getTime() - start.getTime()
    : opts.rangeDays * 24 * 60 * 60 * 1000;
  return {
    start: new Date(start.getTime() - durationMs),
    end: start
  };
}

function calcDeltaPct(current, previous) {
  const c = Number(current || 0);
  const p = Number(previous || 0);
  if (p <= 0) return c > 0 ? 100 : 0;
  return Math.round(((c - p) / p) * 100);
}

function getCutoffDate(rangeDays) {
  return getDateWindow(normalizeFilterOpts(rangeDays)).start;
}

/**
 * Admin API 1: Overview KPIs + Traffic Sources (30s L1 cache on PG).
 */
async function getAnalyticsOverview(rangeOrOpts = 7) {
  const opts = normalizeFilterOpts(rangeOrOpts);
  return withAdminCache(`overview:${opts.range}:${opts.source}:${opts.device}`, () => _computeAnalyticsOverview(opts));
}

async function _computeAnalyticsOverview(opts) {
  const { start, end } = getDateWindow(opts);
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const sessParams = [start];
    let sessWhere = 'is_bot = FALSE AND last_seen_at >= $1';
    if (end) {
      sessParams.push(end);
      sessWhere += ` AND last_seen_at < $${sessParams.length}`;
    }
    if (opts.source) {
      sessParams.push(opts.source);
      sessWhere += ` AND traffic_source = $${sessParams.length}`;
    }
    if (opts.device) {
      sessParams.push(opts.device);
      sessWhere += ` AND device_type = $${sessParams.length}`;
    }

    const evParams = [start];
    let evWhere = 'ae.created_at >= $1 AND s.is_bot = FALSE';
    const evJoin = 'JOIN analytics_sessions s ON s.session_id = ae.session_id';
    if (end) {
      evParams.push(end);
      evWhere += ` AND ae.created_at < $${evParams.length}`;
    }
    if (opts.source) {
      evParams.push(opts.source);
      evWhere += ` AND s.traffic_source = $${evParams.length}`;
    }
    if (opts.device) {
      evParams.push(opts.device);
      evWhere += ` AND s.device_type = $${evParams.length}`;
    }

    const prevWin = getPreviousDateWindow(opts);
    const prevParams = [prevWin.start, prevWin.end];
    let prevSessWhere = 'is_bot = FALSE AND last_seen_at >= $1 AND last_seen_at < $2';
    let prevEvWhere = 'ae.created_at >= $1 AND ae.created_at < $2 AND s.is_bot = FALSE';
    if (opts.source) {
      prevParams.push(opts.source);
      prevSessWhere += ` AND traffic_source = $${prevParams.length}`;
      prevEvWhere += ` AND s.traffic_source = $${prevParams.length}`;
    }
    if (opts.device) {
      prevParams.push(opts.device);
      prevSessWhere += ` AND device_type = $${prevParams.length}`;
      prevEvWhere += ` AND s.device_type = $${prevParams.length}`;
    }

    const [sessRes, evRes, srcRes, prevSessRes, prevEvRes] = await Promise.all([
      pool.query(
        `WITH active_sess AS (
          SELECT session_id, visitor_id, user_id
          FROM analytics_sessions
          WHERE ${sessWhere}
        ),
        logged_in_visitors AS (
          SELECT DISTINCT visitor_id
          FROM active_sess
          WHERE user_id IS NOT NULL
        ),
        returning_visitors AS (
          SELECT DISTINCT a.visitor_id
          FROM active_sess a
          WHERE EXISTS (
            SELECT 1 FROM analytics_sessions prev
            WHERE prev.visitor_id = a.visitor_id AND prev.is_bot = FALSE AND prev.started_at < $1
          )
        )
        SELECT
          COUNT(*)::int AS sessions,
          COUNT(DISTINCT visitor_id)::int AS unique_visitors,
          COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS active_members,
          COUNT(DISTINCT visitor_id) FILTER (
            WHERE user_id IS NULL AND visitor_id NOT IN (SELECT visitor_id FROM logged_in_visitors)
          )::int AS anonymous_visitors,
          (SELECT COUNT(*)::int FROM returning_visitors) AS returning_visitors
        FROM active_sess`,
        sessParams
      ),
      pool.query(
        `SELECT
          COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created'))::int AS raw_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks,
          COUNT(*) FILTER (WHERE ae.event_type = 'product_click' AND ae.is_valid = TRUE)::int AS product_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS affiliate_clicks,
          COUNT(*) FILTER (WHERE ae.event_type = 'affiliate_outbound_click' AND ae.is_valid = TRUE)::int AS outbound_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND ae.platform = 'shopee')::int AS shopee_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND ae.platform = 'tiktok')::int AS tiktok_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND COALESCE(s.browser, '') ILIKE '%WebView%')::int AS webview_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND ae.platform = 'tiktok' AND COALESCE(s.browser, '') ILIKE '%WebView%')::int AS tiktok_webview_clicks
        FROM analytics_events ae
        ${evJoin}
        WHERE ${evWhere}`,
        evParams
      ),
      pool.query(
        `WITH active_sess AS (
          SELECT session_id, visitor_id, traffic_source
          FROM analytics_sessions
          WHERE ${sessWhere}
        ),
        src_clicks AS (
          SELECT
            s.traffic_source,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS clicks
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE s.is_bot = FALSE
            AND ae.created_at >= $1
            ${end ? 'AND ae.created_at < $2' : ''}
            ${opts.source ? `AND s.traffic_source = $${end ? 3 : 2}` : ''}
            ${opts.device ? `AND s.device_type = $${(end ? 2 : 1) + (opts.source ? 2 : 1)}` : ''}
          GROUP BY s.traffic_source
        ),
        src_click_ids AS (
          SELECT DISTINCT s.traffic_source, ae.click_id
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE s.is_bot = FALSE
            AND ae.click_id IS NOT NULL
            AND ae.created_at >= $1
            ${end ? 'AND ae.created_at < $2' : ''}
            ${opts.source ? `AND s.traffic_source = $${end ? 3 : 2}` : ''}
            ${opts.device ? `AND s.device_type = $${(end ? 2 : 1) + (opts.source ? 2 : 1)}` : ''}
        ),
        src_orders AS (
          SELECT
            sci.traffic_source,
            COUNT(DISTINCT (o.platform, o.order_sn))::int AS orders,
            COALESCE(SUM(o.user_cashback_amount) FILTER (WHERE o.status = 'approved'), 0)::bigint AS approved_cashback
          FROM src_click_ids sci
          JOIN orders o ON o.click_id = sci.click_id
          GROUP BY sci.traffic_source
        )
        SELECT
          a.traffic_source AS source,
          COUNT(DISTINCT a.visitor_id)::int AS visitors,
          COUNT(*)::int AS sessions,
          COALESCE(sc.clicks, 0)::int AS clicks,
          COALESCE(so.orders, 0)::int AS orders,
          COALESCE(so.approved_cashback, 0)::bigint AS approved_cashback
        FROM active_sess a
        LEFT JOIN src_clicks sc ON sc.traffic_source = a.traffic_source
        LEFT JOIN src_orders so ON so.traffic_source = a.traffic_source
        GROUP BY a.traffic_source, sc.clicks, so.orders, so.approved_cashback
        ORDER BY visitors DESC, clicks DESC`,
        sessParams
      ),
      pool.query(
        `SELECT COUNT(*)::int AS sessions, COUNT(DISTINCT visitor_id)::int AS unique_visitors
         FROM analytics_sessions WHERE ${prevSessWhere}`,
        prevParams
      ),
      pool.query(
        `SELECT
          COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks
         FROM analytics_events ae
         JOIN analytics_sessions s ON s.session_id = ae.session_id
         WHERE ${prevEvWhere}`,
        prevParams
      )
    ]);

    const s = sessRes.rows[0] || {};
    const e = evRes.rows[0] || {};
    const ps = prevSessRes.rows[0] || {};
    const pe = prevEvRes.rows[0] || {};
    const uniqueVisitors = s.unique_visitors || 0;
    const returningVisitors = Math.min(uniqueVisitors, s.returning_visitors || 0);
    const sessions = s.sessions || 0;
    const pageViews = e.page_views || 0;
    return {
      range: opts.range,
      rangeDays: opts.rangeDays,
      kpis: {
        sessions,
        uniqueVisitors,
        newVisitors: Math.max(0, uniqueVisitors - returningVisitors),
        returningVisitors,
        pageViews,
        avgPagesPerSession: sessions > 0 ? Number((pageViews / sessions).toFixed(1)) : 0,
        activeMembers: s.active_members || 0,
        anonymousVisitors: s.anonymous_visitors || 0,
        rawClicks: e.raw_clicks || 0,
        validClicks: e.valid_clicks || 0,
        productClicks: e.product_clicks || 0,
        affiliateClicks: e.affiliate_clicks || 0,
        outboundClicks: e.outbound_clicks || 0,
        shopeeClicks: e.shopee_clicks || 0,
        tiktokClicks: e.tiktok_clicks || 0,
        webViewClicks: e.webview_clicks || 0,
        tiktokWebViewClicks: e.tiktok_webview_clicks || 0
      },
      deltas: {
        uniqueVisitorsPct: calcDeltaPct(uniqueVisitors, ps.unique_visitors || 0),
        sessionsPct: calcDeltaPct(sessions, ps.sessions || 0),
        pageViewsPct: calcDeltaPct(pageViews, pe.page_views || 0),
        validClicksPct: calcDeltaPct(e.valid_clicks || 0, pe.valid_clicks || 0)
      },
      sources: (srcRes.rows || []).map((r) => ({
        source: r.source,
        visitors: r.visitors || 0,
        sessions: r.sessions || 0,
        clicks: r.clicks || 0,
        orders: r.orders || 0,
        approvedCashback: Number(r.approved_cashback || 0),
        clickRatePct: r.sessions > 0 ? Number(((r.clicks / r.sessions) * 100).toFixed(1)) : 0
      }))
    };
  }

  // Memory fallback
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const sessList = [...memSessions.values()].filter((s) => {
    if (s.isBot) return false;
    const t = new Date(s.lastSeenAt).getTime();
    if (t < startMs || t >= endMs) return false;
    if (opts.source && s.trafficSource !== opts.source) return false;
    if (opts.device && s.deviceType !== opts.device) return false;
    return true;
  });
  const allowedSessionIds = opts.source || opts.device ? new Set(sessList.map((s) => s.sessionId)) : null;
  const evList = [...memEvents.values()].filter((e) => {
    const t = new Date(e.createdAt).getTime();
    if (t < startMs || t >= endMs) return false;
    if (allowedSessionIds && !allowedSessionIds.has(e.sessionId)) return false;
    return true;
  });
  const visitors = new Set(sessList.map((s) => s.visitorId));
  const members = new Set(sessList.filter((s) => s.userId).map((s) => s.userId));
  // AN-04: Exclude visitors who also have a logged-in session in this range so members + anon <= uniqueVisitors
  const loggedInVisitors = new Set(sessList.filter((s) => s.userId).map((s) => s.visitorId));
  const anon = new Set(sessList.filter((s) => !s.userId && !loggedInVisitors.has(s.visitorId)).map((s) => s.visitorId));
  // AN-03: Count pageViews strictly from analytics_events within the date window
  const pageViews = evList.filter((e) => e.eventType === 'page_view' && e.isValid).length;
  const clickEvs = evList.filter((e) => e.eventType === 'product_click' || e.eventType === 'affiliate_click');
  const validClicks = clickEvs.filter((e) => e.isValid);

  const srcClicksMap = new Map();
  for (const e of validClicks) {
    const sess = memSessions.get(e.sessionId);
    if (!sess || sess.isBot) continue;
    srcClicksMap.set(sess.trafficSource, (srcClicksMap.get(sess.trafficSource) || 0) + 1);
  }

  const srcMap = new Map();
  for (const s of sessList) {
    const cur = srcMap.get(s.trafficSource) || { source: s.trafficSource, visitors: new Set(), sessions: 0, clicks: 0 };
    cur.visitors.add(s.visitorId);
    cur.sessions++;
    cur.clicks = srcClicksMap.get(s.trafficSource) || 0;
    srcMap.set(s.trafficSource, cur);
  }

  const isWebViewClick = (ev) => {
    const sess = memSessions.get(ev.sessionId);
    return Boolean(sess && !sess.isBot && /WebView/i.test(String(sess.browser || '')));
  };
  const webViewClicks = validClicks.filter(isWebViewClick).length;
  const tiktokWebViewClicks = validClicks.filter((e) => e.platform === 'tiktok' && isWebViewClick(e)).length;

  return {
    range: opts.range,
    rangeDays: opts.rangeDays,
    kpis: {
      sessions: sessList.length,
      uniqueVisitors: visitors.size,
      pageViews,
      activeMembers: members.size,
      anonymousVisitors: anon.size,
      rawClicks: clickEvs.length,
      validClicks: validClicks.length,
      affiliateClicks: validClicks.filter((e) => e.eventType === 'affiliate_click').length,
      shopeeClicks: validClicks.filter((e) => e.platform === 'shopee').length,
      tiktokClicks: validClicks.filter((e) => e.platform === 'tiktok').length,
      webViewClicks,
      tiktokWebViewClicks
    },
    sources: [...srcMap.values()]
      .map((x) => ({ source: x.source, visitors: x.visitors.size, sessions: x.sessions, clicks: x.clicks }))
      .sort((a, b) => b.visitors - a.visitors)
  };
}

/**
 * Admin API 2 (Priority #1): Member Activity Table (supports range/yesterday, source, device & pagination total).
 */
async function getAnalyticsMembers({ rangeDays = 30, range = null, source = '', device = '', sortBy = 'clicks', search = '', page = 1, limit = 20, maxLimit = 50 }) {
  const opts = normalizeFilterOpts({ range: range != null ? range : rangeDays, source, device });
  const { start, end } = getDateWindow(opts);
  const cap = Math.min(2000, Math.max(50, Number(maxLimit) || 50));
  const safeLimit = Math.min(cap, Math.max(5, Number(limit) || 20));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const searchTrim = String(search || '').trim().toLowerCase();
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const orderClause =
      sortBy === 'sessions'
        ? 'sessions_count DESC, total_clicks DESC'
        : sortBy === 'recent'
          ? 'last_seen_at DESC'
          : 'total_clicks DESC, last_seen_at DESC';

    const params = [start];
    let sessWhere = 'user_id IS NOT NULL AND is_bot = FALSE AND last_seen_at >= $1';
    let evWhere = 'user_id IS NOT NULL AND created_at >= $1';
    if (end) {
      params.push(end);
      sessWhere += ` AND last_seen_at < $${params.length}`;
      evWhere += ` AND created_at < $${params.length}`;
    }
    if (opts.source) {
      params.push(opts.source);
      sessWhere += ` AND traffic_source = $${params.length}`;
    }
    if (opts.device) {
      params.push(opts.device);
      sessWhere += ` AND device_type = $${params.length}`;
    }

    let searchSql = '';
    if (searchTrim) {
      params.push(`%${searchTrim}%`);
      searchSql = `AND (LOWER(u.name) LIKE $${params.length} OR LOWER(u.code) LIKE $${params.length} OR LOWER(COALESCE(u.phone, '')) LIKE $${params.length})`;
    }

    const q = `
      WITH member_sessions AS (
        SELECT
          user_id,
          COUNT(*)::int AS sessions_count,
          MAX(last_seen_at) AS last_seen_at,
          (ARRAY_AGG(traffic_source ORDER BY last_seen_at DESC))[1] AS last_source,
          (ARRAY_AGG(device_type ORDER BY last_seen_at DESC))[1] AS last_device
        FROM analytics_sessions
        WHERE ${sessWhere}
        GROUP BY user_id
      ),
      member_clicks AS (
        SELECT
          ae.user_id,
          COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS total_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND ae.platform = 'shopee')::int AS shopee_clicks,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE AND ae.platform = 'tiktok')::int AS tiktok_clicks
        FROM analytics_events ae
        JOIN analytics_sessions s ON s.session_id = ae.session_id
        WHERE s.is_bot = FALSE AND ${evWhere.replace(/user_id/g, 'ae.user_id').replace(/created_at/g, 'ae.created_at')}
          ${opts.source ? `AND s.traffic_source = $${end ? 3 : 2}` : ''}
          ${opts.device ? `AND s.device_type = $${(end ? 2 : 1) + (opts.source ? 2 : 1)}` : ''}
        GROUP BY ae.user_id
      ),
      member_click_ids AS (
        SELECT DISTINCT ae.user_id, ae.click_id
        FROM analytics_events ae
        JOIN analytics_sessions s ON s.session_id = ae.session_id
        WHERE s.is_bot = FALSE
          AND ae.click_id IS NOT NULL
          AND ${evWhere.replace(/user_id/g, 'ae.user_id').replace(/created_at/g, 'ae.created_at')}
          ${opts.source ? `AND s.traffic_source = $${end ? 3 : 2}` : ''}
          ${opts.device ? `AND s.device_type = $${(end ? 2 : 1) + (opts.source ? 2 : 1)}` : ''}
      ),
      member_orders AS (
        SELECT
          mci.user_id,
          COUNT(DISTINCT (o.platform, o.order_sn))::int AS orders_count,
          COALESCE(SUM(o.user_cashback_amount) FILTER (WHERE o.status = 'approved'), 0)::bigint AS approved_cashback
        FROM member_click_ids mci
        JOIN orders o ON o.click_id = mci.click_id
        GROUP BY mci.user_id
      )
      SELECT
        COUNT(*) OVER()::int AS full_total,
        u.id AS user_id,
        u.code AS user_code,
        u.name AS user_name,
        u.phone AS user_phone,
        ms.sessions_count,
        COALESCE(mc.page_views, 0)::int AS page_views,
        ms.last_seen_at,
        ms.last_source,
        ms.last_device,
        COALESCE(mc.total_clicks, 0)::int AS total_clicks,
        COALESCE(mc.shopee_clicks, 0)::int AS shopee_clicks,
        COALESCE(mc.tiktok_clicks, 0)::int AS tiktok_clicks,
        COALESCE(mo.orders_count, 0)::int AS orders_count,
        COALESCE(mo.approved_cashback, 0)::bigint AS approved_cashback
      FROM member_sessions ms
      JOIN users u ON u.id = ms.user_id
      LEFT JOIN member_clicks mc ON mc.user_id = ms.user_id
      LEFT JOIN member_orders mo ON mo.user_id = ms.user_id
      WHERE COALESCE(u.role, 'user') <> 'admin' ${searchSql}
      ORDER BY ${orderClause}
      LIMIT ${safeLimit} OFFSET ${offset}
    `;

    const { rows } = await pool.query(q, params);
    const total = rows[0]?.full_total || 0;
    return {
      page: safePage,
      limit: safeLimit,
      total,
      hasMore: offset + rows.length < total,
      items: rows.map((r) => ({
        userId: r.user_id,
        userCode: r.user_code || '',
        name: r.user_name || 'Thành viên',
        phone: r.user_phone || '',
        sessionsCount: r.sessions_count || 0,
        pageViews: r.page_views || 0,
        totalClicks: r.total_clicks || 0,
        shopeeClicks: r.shopee_clicks || 0,
        tiktokClicks: r.tiktok_clicks || 0,
        ordersCount: r.orders_count || 0,
        approvedCashback: Number(r.approved_cashback || 0),
        lastSource: r.last_source || 'direct',
        lastDevice: r.last_device || 'mobile',
        lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
        favoritePlatform:
          r.shopee_clicks > r.tiktok_clicks ? 'shopee' : r.tiktok_clicks > r.shopee_clicks ? 'tiktok' : r.total_clicks > 0 ? 'both' : 'none'
      }))
    };
  }

  // Memory fallback
  const db = ensureDbLoaded();
  const userMap = new Map((db.users || []).map((u) => [u.id, u]));
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const agg = new Map();

  for (const s of memSessions.values()) {
    const t = new Date(s.lastSeenAt).getTime();
    if (!s.userId || s.isBot || t < startMs || t >= endMs) continue;
    if (opts.source && s.trafficSource !== opts.source) continue;
    if (opts.device && s.deviceType !== opts.device) continue;
    const cur = agg.get(s.userId) || {
      userId: s.userId,
      sessionsCount: 0,
      pageViews: 0,
      totalClicks: 0,
      shopeeClicks: 0,
      tiktokClicks: 0,
      lastSource: s.trafficSource,
      lastDevice: s.deviceType,
      lastSeenAt: s.lastSeenAt
    };
    cur.sessionsCount++;
    if (s.lastSeenAt >= cur.lastSeenAt) {
      cur.lastSeenAt = s.lastSeenAt;
      cur.lastSource = s.trafficSource;
      cur.lastDevice = s.deviceType;
    }
    agg.set(s.userId, cur);
  }

  for (const e of memEvents.values()) {
    const t = new Date(e.createdAt).getTime();
    if (!e.userId || !e.isValid || t < startMs || t >= endMs) continue;
    const cur = agg.get(e.userId);
    if (!cur) continue;
    if (e.eventType === 'page_view') {
      cur.pageViews++;
      continue;
    }
    if (e.eventType !== 'product_click' && e.eventType !== 'affiliate_click') continue;
    cur.totalClicks++;
    if (e.platform === 'shopee') cur.shopeeClicks++;
    if (e.platform === 'tiktok') cur.tiktokClicks++;
  }

  let list = [...agg.values()]
    .filter((r) => userMap.get(r.userId)?.role !== 'admin')
    .map((r) => {
      const u = userMap.get(r.userId) || {};
      return {
        ...r,
        userCode: u.code || '',
        name: u.name || 'Thành viên',
        phone: u.phone || '',
        favoritePlatform:
          r.shopeeClicks > r.tiktokClicks ? 'shopee' : r.tiktokClicks > r.shopeeClicks ? 'tiktok' : r.totalClicks > 0 ? 'both' : 'none'
      };
    });

  if (searchTrim) {
    list = list.filter((x) => `${x.name} ${x.userCode} ${x.phone}`.toLowerCase().includes(searchTrim));
  }

  list.sort((a, b) =>
    sortBy === 'sessions'
      ? b.sessionsCount - a.sessionsCount
      : sortBy === 'recent'
        ? String(b.lastSeenAt).localeCompare(String(a.lastSeenAt))
        : b.totalClicks - a.totalClicks
  );

  const pageItems = list.slice(offset, offset + safeLimit);
  return {
    page: safePage,
    limit: safeLimit,
    total: list.length,
    hasMore: offset + pageItems.length < list.length,
    items: pageItems
  };
}

/**
 * Admin API 3 (Priority #1 Core): Per-Member Click & Activity Timeline joined with Orders.
 */
async function getMemberActivityTimeline({ userId, rangeDays = 30, range = null, platform = '', page = 1, limit = 25 }) {
  const opts = normalizeFilterOpts({ range: range != null ? range : rangeDays });
  const { start, end } = getDateWindow(opts);
  const safeLimit = Math.min(50, Math.max(5, Number(limit) || 25));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safeLimit;
  const platFilter = platform === 'shopee' || platform === 'tiktok' ? platform : '';
  const pool = getPgPool();

  const db = ensureDbLoaded();
  const userObj = (db.users || []).find((u) => u.id === userId) || null;

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const sumParams = end ? [userId, start, end] : [userId, start];
    const sumEndSql = end ? 'AND last_seen_at < $3' : '';
    const pvEndSql = end ? 'AND created_at < $3' : '';
    const [summaryRes, pvRes] = await Promise.all([
      pool.query(
        `SELECT
          COUNT(*)::int AS sessions_count,
          MAX(last_seen_at) AS last_seen_at,
          (ARRAY_AGG(traffic_source ORDER BY last_seen_at DESC))[1] AS last_source,
          (ARRAY_AGG(device_type ORDER BY last_seen_at DESC))[1] AS last_device,
          (ARRAY_AGG(browser ORDER BY last_seen_at DESC))[1] AS last_browser
        FROM analytics_sessions
        WHERE user_id = $1 AND is_bot = FALSE AND last_seen_at >= $2 ${sumEndSql}`,
        sumParams
      ),
      pool.query(
        `SELECT COUNT(*)::int AS page_views
        FROM analytics_events
        WHERE user_id = $1 AND event_type = 'page_view' AND is_valid = TRUE AND created_at >= $2 ${pvEndSql}`,
        sumParams
      )
    ]);

    const params = [userId, start];
    let endSql = '';
    if (end) {
      params.push(end);
      endSql = `AND ae.created_at < $${params.length}`;
    }
    let platSql = '';
    if (platFilter) {
      params.push(platFilter);
      platSql = `AND ae.platform = $${params.length}`;
    }

    const timelineRes = await pool.query(
      `SELECT
        COUNT(*) OVER()::int AS full_total,
        ae.event_id,
        ae.event_type,
        ae.view_name,
        ae.platform,
        ae.product_id,
        ae.product_name,
        ae.product_category,
        ae.source_surface,
        ae.deal_group,
        ae.click_id,
        ae.is_valid,
        ae.created_at,
        asess.traffic_source,
        asess.utm_campaign,
        asess.referrer_host,
        asess.device_type,
        ord_agg.order_sn,
        ord_agg.order_status,
        ord_agg.user_cashback_amount
      FROM analytics_events ae
      LEFT JOIN analytics_sessions asess ON asess.session_id = ae.session_id
      LEFT JOIN LATERAL (
        SELECT
          (ARRAY_AGG(o.order_sn ORDER BY o.created_at DESC))[1] AS order_sn,
          (ARRAY_AGG(o.status ORDER BY o.created_at DESC))[1] AS order_status,
          COALESCE(SUM(o.user_cashback_amount), 0)::bigint AS user_cashback_amount
        FROM orders o
        WHERE ae.click_id IS NOT NULL AND o.click_id = ae.click_id
      ) ord_agg ON TRUE
      WHERE ae.user_id = $1 AND ae.created_at >= $2 ${endSql} ${platSql}
      ORDER BY ae.created_at DESC
      LIMIT ${safeLimit} OFFSET ${offset}`,
      params
    );

    const s = summaryRes.rows[0] || {};
    const pvCount = pvRes.rows[0]?.page_views || 0;
    const total = timelineRes.rows[0]?.full_total || 0;
    return {
      member: {
        userId,
        userCode: userObj?.code || '',
        name: userObj?.name || 'Thành viên',
        phone: userObj?.phone || '',
        sessionsCount: s.sessions_count || 0,
        pageViews: pvCount,
        lastSeenAt: s.last_seen_at ? new Date(s.last_seen_at).toISOString() : null,
        lastSource: s.last_source || 'direct',
        lastDevice: s.last_device || 'mobile',
        lastBrowser: s.last_browser || ''
      },
      page: safePage,
      limit: safeLimit,
      total,
      hasMore: offset + timelineRes.rows.length < total,
      timeline: timelineRes.rows.map((r) => ({
        eventId: r.event_id,
        eventType: r.event_type,
        viewName: r.view_name || '',
        platform: r.platform || '',
        productId: r.product_id || '',
        productName: r.product_name || '',
        productCategory: r.product_category || '',
        sourceSurface: r.source_surface || '',
        dealGroup: r.deal_group || '',
        clickId: r.click_id || '',
        isValid: r.is_valid !== false,
        trafficSource: r.traffic_source || 'direct',
        utmCampaign: r.utm_campaign || '',
        referrerHost: r.referrer_host || '',
        deviceType: r.device_type || '',
        orderSn: r.order_sn || null,
        orderStatus: r.order_status || null,
        orderCashback: Number(r.user_cashback_amount || 0),
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
      }))
    };
  }

  // Memory fallback
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const userSessions = [...memSessions.values()].filter((s) => {
    const t = new Date(s.lastSeenAt).getTime();
    return s.userId === userId && !s.isBot && t >= startMs && t < endMs;
  });
  const orderByClick = new Map((db.orders || []).filter((o) => o.clickId).map((o) => [o.clickId, o]));

  let events = [...memEvents.values()]
    .filter((e) => {
      const t = new Date(e.createdAt).getTime();
      return e.userId === userId && t >= startMs && t < endMs;
    })
    .filter((e) => !platFilter || e.platform === platFilter)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

  const lastSess = userSessions.sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)))[0];
  const memberPageViews = [...memEvents.values()].filter((e) => {
    const t = new Date(e.createdAt).getTime();
    return e.userId === userId && e.eventType === 'page_view' && e.isValid && t >= startMs && t < endMs;
  }).length;
  const pageEvents = events.slice(offset, offset + safeLimit);

  return {
    member: {
      userId,
      userCode: userObj?.code || '',
      name: userObj?.name || 'Thành viên',
      phone: userObj?.phone || '',
      sessionsCount: userSessions.length,
      pageViews: memberPageViews,
      lastSeenAt: lastSess?.lastSeenAt || null,
      lastSource: lastSess?.trafficSource || 'direct',
      lastDevice: lastSess?.deviceType || 'mobile',
      lastBrowser: lastSess?.browser || ''
    },
    page: safePage,
    limit: safeLimit,
    total: events.length,
    hasMore: offset + pageEvents.length < events.length,
    timeline: pageEvents.map((e) => {
      const sess = memSessions.get(e.sessionId) || {};
      const ord = e.clickId ? orderByClick.get(e.clickId) : null;
      return {
        ...e,
        trafficSource: sess.trafficSource || 'direct',
        utmCampaign: sess.utmCampaign || '',
        referrerHost: sess.referrerHost || '',
        deviceType: sess.deviceType || '',
        orderSn: ord?.orderSn || null,
        orderStatus: ord?.status || null,
        orderCashback: Number(ord?.userCashbackAmount || 0)
      };
    })
  };
}

/**
 * Admin API 4: Top Clicked Products (supports range/yesterday, source, device, platform).
 */
async function getAnalyticsTopProducts({ rangeDays = 30, range = null, source = '', device = '', platform = '', limit = 20, maxLimit = 50 }) {
  const opts = normalizeFilterOpts({ range: range != null ? range : rangeDays, source, device });
  const { start, end } = getDateWindow(opts);
  const cap = Math.min(1000, Math.max(50, Number(maxLimit) || 50));
  const safeLimit = Math.min(cap, Math.max(5, Number(limit) || 20));
  const platFilter = platform === 'shopee' || platform === 'tiktok' ? platform : '';
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const params = [start];
    let whereSql = `ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.product_id IS NOT NULL AND ae.created_at >= $1 AND s.is_bot = FALSE`;
    const sessJoin = 'JOIN analytics_sessions s ON s.session_id = ae.session_id';
    if (end) {
      params.push(end);
      whereSql += ` AND ae.created_at < $${params.length}`;
    }
    if (platFilter) {
      params.push(platFilter);
      whereSql += ` AND ae.platform = $${params.length}`;
    }
    if (opts.source) {
      params.push(opts.source);
      whereSql += ` AND s.traffic_source = $${params.length}`;
    }
    if (opts.device) {
      params.push(opts.device);
      whereSql += ` AND s.device_type = $${params.length}`;
    }

    const { rows } = await pool.query(
      `WITH prod_clicks AS (
        SELECT
          ae.product_id,
          ae.platform,
          MAX(ae.product_name) AS product_name,
          COUNT(*)::int AS raw_clicks,
          COUNT(*) FILTER (WHERE ae.is_valid = TRUE)::int AS valid_clicks,
          COUNT(DISTINCT COALESCE(ae.user_id, ae.visitor_id)) FILTER (WHERE ae.is_valid = TRUE)::int AS unique_clickers,
          COUNT(*) FILTER (WHERE ae.source_surface = 'home_deal_shelf' AND ae.is_valid = TRUE)::int AS deal_clicks,
          COUNT(*) FILTER (WHERE ae.source_surface IN ('compare_sp_to_tt', 'compare_tt_to_sp') AND ae.is_valid = TRUE)::int AS compare_clicks,
          MAX(ae.created_at) AS last_clicked_at
        FROM analytics_events ae
        ${sessJoin}
        WHERE ${whereSql}
        GROUP BY ae.product_id, ae.platform
      ),
      prod_click_ids AS (
        SELECT DISTINCT ae.product_id, ae.platform, ae.click_id
        FROM analytics_events ae
        ${sessJoin}
        WHERE ${whereSql} AND ae.click_id IS NOT NULL
      ),
      prod_orders AS (
        SELECT
          pci.product_id,
          pci.platform,
          COUNT(DISTINCT (o.platform, o.order_sn))::int AS orders_count
        FROM prod_click_ids pci
        JOIN orders o ON o.click_id = pci.click_id
        GROUP BY pci.product_id, pci.platform
      )
      SELECT
        pc.*,
        COALESCE(po.orders_count, 0)::int AS orders_count
      FROM prod_clicks pc
      LEFT JOIN prod_orders po ON po.product_id = pc.product_id AND po.platform = pc.platform
      ORDER BY pc.valid_clicks DESC, pc.unique_clickers DESC
      LIMIT ${safeLimit}`,
      params
    );

    return {
      items: rows.map((r) => ({
        productId: r.product_id,
        platform: r.platform || 'shopee',
        productName: r.product_name || `SP #${r.product_id}`,
        rawClicks: r.raw_clicks || 0,
        validClicks: r.valid_clicks || 0,
        uniqueClickers: r.unique_clickers || 0,
        dealClicks: r.deal_clicks || 0,
        compareClicks: r.compare_clicks || 0,
        ordersCount: r.orders_count || 0,
        lastClickedAt: r.last_clicked_at ? new Date(r.last_clicked_at).toISOString() : null
      }))
    };
  }

  // Memory fallback
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const map = new Map();
  for (const e of memEvents.values()) {
    if (e.eventType !== 'product_click' && e.eventType !== 'affiliate_click' && e.eventType !== 'affiliate_link_created') continue;
    const t = new Date(e.createdAt).getTime();
    if (!e.productId || t < startMs || t >= endMs) continue;
    if (platFilter && e.platform !== platFilter) continue;
    if (opts.source || opts.device) {
      const sess = memSessions.get(e.sessionId);
      if (!sess || sess.isBot) continue;
      if (opts.source && sess.trafficSource !== opts.source) continue;
      if (opts.device && sess.deviceType !== opts.device) continue;
    }
    const key = `${e.platform}:${e.productId}`;
    const cur = map.get(key) || {
      productId: e.productId,
      platform: e.platform || 'shopee',
      productName: e.productName || `SP #${e.productId}`,
      rawClicks: 0,
      validClicks: 0,
      clickers: new Set(),
      dealClicks: 0,
      compareClicks: 0,
      ordersCount: 0,
      lastClickedAt: e.createdAt
    };
    cur.rawClicks++;
    if (e.isValid) {
      cur.validClicks++;
      cur.clickers.add(e.userId || e.visitorId);
      if (e.sourceSurface === 'home_deal_shelf') cur.dealClicks++;
      if (e.sourceSurface === 'compare_sp_to_tt' || e.sourceSurface === 'compare_tt_to_sp') cur.compareClicks++;
    }
    if (e.productName && cur.productName.startsWith('SP #')) cur.productName = e.productName;
    if (e.createdAt > cur.lastClickedAt) cur.lastClickedAt = e.createdAt;
    map.set(key, cur);
  }

  return {
    items: [...map.values()]
      .map((x) => ({
        productId: x.productId,
        platform: x.platform,
        productName: x.productName,
        rawClicks: x.rawClicks,
        validClicks: x.validClicks,
        uniqueClickers: x.clickers.size,
        dealClicks: x.dealClicks,
        compareClicks: x.compareClicks,
        ordersCount: x.ordersCount,
        lastClickedAt: x.lastClickedAt
      }))
      .sort((a, b) => b.validClicks - a.validClicks)
      .slice(0, safeLimit)
  };
}

/**
 * 90-day retention cleanup (wired into daily Vercel Cron).
 */
async function pruneOldAnalyticsRecords(retentionDays = ANALYTICS_RETENTION_DAYS) {
  const days = Math.max(7, Number(retentionDays) || ANALYTICS_RETENTION_DAYS);
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const [evRes, sessRes] = await Promise.all([
      pool.query('DELETE FROM analytics_events WHERE created_at < $1', [cutoff]),
      pool.query('DELETE FROM analytics_sessions WHERE last_seen_at < $1', [cutoff])
    ]);
    return { deletedEvents: evRes.rowCount || 0, deletedSessions: sessRes.rowCount || 0 };
  }

  const cutoffMs = cutoff.getTime();
  let deletedEvents = 0;
  let deletedSessions = 0;
  for (const [k, v] of memEvents.entries()) {
    if (new Date(v.createdAt).getTime() < cutoffMs) {
      memEvents.delete(k);
      deletedEvents++;
    }
  }
  for (const [k, v] of memSessions.entries()) {
    if (new Date(v.lastSeenAt).getTime() < cutoffMs) {
      memSessions.delete(k);
      deletedSessions++;
    }
  }
  return { deletedEvents, deletedSessions };
}

/**
 * P1 API 1: Real-time Analytics (active in last 5 minutes + latest 15 clicks).
 */
async function getAnalyticsRealtime({ filter = 'all' } = {}) {
  const cutoff = new Date(Date.now() - 5 * 60 * 1000);
  const safeFilter = filter === 'members' || filter === 'anonymous' ? filter : 'all';
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const filterSql =
      safeFilter === 'members'
        ? 'AND s.user_id IS NOT NULL'
        : safeFilter === 'anonymous'
          ? 'AND s.user_id IS NULL'
          : '';

    const [countsRes, activeRes, clicksRes] = await Promise.all([
      pool.query(
        `WITH online_sess AS (
          SELECT visitor_id, user_id
          FROM analytics_sessions
          WHERE is_bot = FALSE AND last_seen_at >= $1
        ),
        online_logged_in AS (
          SELECT DISTINCT visitor_id FROM online_sess WHERE user_id IS NOT NULL
        )
        SELECT
          COUNT(DISTINCT visitor_id)::int AS total_online,
          COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS members_online,
          COUNT(DISTINCT visitor_id) FILTER (
            WHERE user_id IS NULL AND visitor_id NOT IN (SELECT visitor_id FROM online_logged_in)
          )::int AS anonymous_online
        FROM online_sess`,
        [cutoff]
      ),
      pool.query(
        `SELECT
          s.session_id,
          s.visitor_id,
          s.user_id,
          u.name AS user_name,
          u.code AS user_code,
          s.traffic_source,
          s.device_type,
          s.browser,
          s.landing_view,
          s.last_view,
          s.last_seen_at
        FROM analytics_sessions s
        LEFT JOIN users u ON u.id = s.user_id
        WHERE s.is_bot = FALSE AND s.last_seen_at >= $1 ${filterSql}
        ORDER BY s.last_seen_at DESC
        LIMIT 25`,
        [cutoff]
      ),
      pool.query(
        `SELECT
          ae.event_id,
          ae.user_id,
          ae.visitor_id,
          u.name AS user_name,
          u.code AS user_code,
          ae.platform,
          ae.product_id,
          ae.product_name,
          ae.source_surface,
          ae.created_at
        FROM analytics_events ae
        LEFT JOIN users u ON u.id = ae.user_id
        WHERE ae.event_type IN ('product_click', 'affiliate_click') AND ae.is_valid = TRUE
        ORDER BY ae.created_at DESC
        LIMIT 15`
      )
    ]);

    const c = countsRes.rows[0] || {};
    return {
      updatedAt: new Date().toISOString(),
      online: {
        total: c.total_online || 0,
        members: c.members_online || 0,
        anonymous: c.anonymous_online || 0
      },
      activeSessions: activeRes.rows.map((r) => ({
        sessionId: r.session_id,
        visitorTag: r.visitor_id ? `#${String(r.visitor_id).slice(-5)}` : '#guest',
        isMember: Boolean(r.user_id),
        userId: r.user_id || null,
        name: r.user_id ? r.user_name || 'Thành viên' : `Khách ẩn danh #${String(r.visitor_id || '').slice(-4)}`,
        userCode: r.user_code || '',
        trafficSource: r.traffic_source || 'direct',
        deviceType: r.device_type || 'mobile',
        browser: r.browser || '',
        currentView: r.last_view || r.landing_view || 'home',
        lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null
      })),
      recentClicks: clicksRes.rows.map((r) => ({
        eventId: r.event_id,
        userId: r.user_id || null,
        actorName: r.user_id ? `${r.user_name || 'Thành viên'} (${r.user_code || ''})` : `Khách #${String(r.visitor_id || '').slice(-4)}`,
        platform: r.platform || 'shopee',
        productId: r.product_id || '',
        productName: r.product_name || `SP #${r.product_id || ''}`,
        sourceSurface: r.source_surface || '',
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
      }))
    };
  }

  // Memory fallback
  const db = ensureDbLoaded();
  const userMap = new Map((db.users || []).map((u) => [u.id, u]));
  const cutoffMs = cutoff.getTime();
  const onlineSess = [...memSessions.values()].filter((s) => !s.isBot && new Date(s.lastSeenAt).getTime() >= cutoffMs);
  const filteredSess = onlineSess.filter((s) =>
    safeFilter === 'members' ? Boolean(s.userId) : safeFilter === 'anonymous' ? !s.userId : true
  );

  const recentClicks = [...memEvents.values()]
    .filter((e) => (e.eventType === 'product_click' || e.eventType === 'affiliate_click') && e.isValid)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, 15)
    .map((e) => {
      const u = e.userId ? userMap.get(e.userId) : null;
      return {
        eventId: e.eventId,
        userId: e.userId || null,
        actorName: u ? `${u.name} (${u.code})` : `Khách #${String(e.visitorId || '').slice(-4)}`,
        platform: e.platform || 'shopee',
        productId: e.productId || '',
        productName: e.productName || `SP #${e.productId || ''}`,
        sourceSurface: e.sourceSurface || '',
        createdAt: e.createdAt
      };
    });

  const onlineLoggedInVisitors = new Set(onlineSess.filter((s) => s.userId).map((s) => s.visitorId));
  return {
    online: {
      total: new Set(onlineSess.map((s) => s.visitorId)).size,
      members: new Set(onlineSess.filter((s) => s.userId).map((s) => s.userId)).size,
      anonymous: new Set(onlineSess.filter((s) => !s.userId && !onlineLoggedInVisitors.has(s.visitorId)).map((s) => s.visitorId)).size
    },
    activeSessions: filteredSess.slice(0, 25).map((s) => {
      const u = s.userId ? userMap.get(s.userId) : null;
      return {
        sessionId: s.sessionId,
        visitorTag: `#${String(s.visitorId || '').slice(-5)}`,
        isMember: Boolean(s.userId),
        userId: s.userId || null,
        name: u ? u.name : `Khách ẩn danh #${String(s.visitorId || '').slice(-4)}`,
        userCode: u?.code || '',
        trafficSource: s.trafficSource || 'direct',
        deviceType: s.deviceType || 'mobile',
        browser: s.browser || '',
        currentView: s.lastView || s.landingView || 'home',
        lastSeenAt: s.lastSeenAt
      };
    }),
    recentClicks
  };
}

/**
 * P1 API 2: 7-Step Conversion Funnel (30s L1 cache on PG).
 */
async function getAnalyticsFunnel(rangeOrOpts = 30) {
  const opts = normalizeFilterOpts(rangeOrOpts);
  return withAdminCache(`funnel:${opts.range}:${opts.source}:${opts.device}`, () => _computeAnalyticsFunnel(opts));
}

function buildFunnelWithRates(rawSteps) {
  const firstVal = Math.max(0, Number(rawSteps[0]?.value || 0));
  return rawSteps.map((step, idx) => {
    const val = Math.max(0, Number(step.value || 0));
    const prevVal = idx > 0 ? Math.max(0, Number(rawSteps[idx - 1]?.value || 0)) : val;
    const rateFromPrev = idx === 0 ? 100 : (prevVal > 0 ? Math.min(100, Math.round((val / prevVal) * 1000) / 10) : 0);
    const dropOffFromPrev = idx === 0 ? 0 : Math.max(0, Math.round((100 - rateFromPrev) * 10) / 10);
    const rateFromFirst = firstVal > 0 ? Math.min(100, Math.round((val / firstVal) * 1000) / 10) : 0;
    return { ...step, value: val, rateFromPrev, dropOffFromPrev, rateFromFirst };
  });
}

async function _computeAnalyticsFunnel(opts) {
  const { start, end } = getDateWindow(opts);
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const sessParams = [start];
    let sessWhere = 's.is_bot = FALSE AND s.last_seen_at >= $1';
    let evWhere = 's.is_bot = FALSE AND ae.created_at >= $1';
    if (end) {
      sessParams.push(end);
      sessWhere += ` AND s.last_seen_at < $${sessParams.length}`;
      evWhere += ` AND ae.created_at < $${sessParams.length}`;
    }
    if (opts.source) {
      sessParams.push(opts.source);
      sessWhere += ` AND s.traffic_source = $${sessParams.length}`;
      evWhere += ` AND s.traffic_source = $${sessParams.length}`;
    }
    if (opts.device) {
      sessParams.push(opts.device);
      sessWhere += ` AND s.device_type = $${sessParams.length}`;
      evWhere += ` AND s.device_type = $${sessParams.length}`;
    }
    const timeParams = end ? [start, end] : [start];
    const timeEndSql = end ? 'AND created_at < $2' : '';

    const [sessRes, evRes, ordRes] = await Promise.all([
      pool.query(
        `SELECT
          COUNT(DISTINCT s.visitor_id)::int AS visitors,
          COUNT(*)::int AS sessions,
          COUNT(DISTINCT s.visitor_id) FILTER (WHERE s.page_views >= 2 OR s.click_count >= 1)::int AS engaged_visitors
         FROM analytics_sessions s WHERE ${sessWhere}`,
        sessParams
      ),
      pool.query(
        `WITH ev_agg AS (
          SELECT
            COUNT(DISTINCT ae.visitor_id) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS clicking_visitors,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS affiliate_links,
            COUNT(*) FILTER (WHERE ae.event_type = 'affiliate_outbound_click' AND ae.is_valid = TRUE)::int AS outbound_clicks
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE ${evWhere}
        ),
        distinct_clicks AS (
          SELECT DISTINCT ae.click_id
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE ${evWhere} AND ae.click_id IS NOT NULL
        ),
        attr_orders AS (
          SELECT COUNT(DISTINCT (o.platform, o.order_sn))::int AS attributed_orders
          FROM distinct_clicks dc
          JOIN orders o ON o.click_id = dc.click_id
        )
        SELECT ev_agg.*, attr_orders.attributed_orders
        FROM ev_agg CROSS JOIN attr_orders`,
        sessParams
      ),
      pool.query(
        `SELECT
          COUNT(*)::int AS orders_created,
          COUNT(*) FILTER (WHERE status = 'approved')::int AS orders_approved,
          COALESCE(SUM(user_cashback_amount) FILTER (WHERE status = 'approved'), 0)::bigint AS approved_cashback
        FROM orders WHERE created_at >= $1 ${timeEndSql}`,
        timeParams
      )
    ]);

    const s = sessRes.rows[0] || {};
    const e = evRes.rows[0] || {};
    const o = ordRes.rows[0] || {};

    const funnels = [
      {
        id: 'traffic_to_action',
        title: 'Phễu 1: Lưu lượng → Tương tác',
        subtitle: 'Đơn vị: Người truy cập duy nhất (Visitor) trong cùng bộ lọc',
        unit: 'người',
        steps: buildFunnelWithRates([
          { key: 'visitors', label: 'Người truy cập (Unique Visitors)', value: s.visitors || 0 },
          { key: 'engaged_visitors', label: 'Xem ≥2 trang hoặc có tương tác', value: Math.min(s.visitors || 0, s.engaged_visitors || 0) },
          { key: 'clicking_visitors', label: 'Người tạo link / click sản phẩm', value: Math.min(s.visitors || 0, e.clicking_visitors || 0) }
        ])
      },
      {
        id: 'affiliate',
        title: 'Phễu 2: Link Affiliate → Đơn khớp',
        subtitle: 'Đơn vị: Lượt tạo link hợp lệ (đã loại Admin & Bot) → Đơn khớp click_id',
        unit: 'lượt',
        steps: buildFunnelWithRates([
          { key: 'affiliate_links', label: 'Link Affiliate hợp lệ đã tạo', value: e.affiliate_links || 0 },
          { key: 'outbound_clicks', label: 'Lượt bấm mở sang sàn (Outbound)', value: e.outbound_clicks || 0 },
          { key: 'attributed_orders', label: 'Đơn hàng khớp click_id', value: e.attributed_orders || 0 }
        ])
      },
      {
        id: 'cashback',
        title: 'Phễu 3: Đối soát Đơn hàng → Cashback',
        subtitle: 'Đơn vị: Toàn bộ đơn phát sinh trong kỳ (gồm đồng bộ sàn & bổ sung đơn)',
        unit: 'đơn',
        steps: buildFunnelWithRates([
          { key: 'orders_created', label: 'Đơn hàng phát sinh (thực tế)', value: o.orders_created || 0 },
          { key: 'orders_approved', label: 'Đơn đã duyệt Cashback', value: o.orders_approved || 0 }
        ]),
        approvedCashback: Number(o.approved_cashback || 0)
      }
    ];

    return {
      range: opts.range,
      rangeDays: opts.rangeDays,
      funnels,
      steps: [
        { key: 'visitors', label: '1. Người truy cập (Unique)', value: s.visitors || 0 },
        { key: 'sessions', label: '2. Phiên truy cập', value: s.sessions || 0 },
        { key: 'valid_clicks', label: '3. Click sản phẩm hợp lệ', value: e.valid_clicks || 0 },
        { key: 'affiliate_links', label: '4. Link Affiliate hợp lệ đã tạo', value: e.affiliate_links || 0 },
        { key: 'orders_created', label: '5. Đơn hàng phát sinh (thực tế)', value: o.orders_created || 0 },
        { key: 'orders_approved', label: '6. Đơn duyệt Cashback', value: o.orders_approved || 0 }
      ],
      approvedCashback: Number(o.approved_cashback || 0)
    };
  }

  // Memory fallback
  const db = ensureDbLoaded();
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const sessList = [...memSessions.values()].filter((s) => {
    const t = new Date(s.lastSeenAt).getTime();
    if (s.isBot || t < startMs || t >= endMs) return false;
    if (opts.source && s.trafficSource !== opts.source) return false;
    if (opts.device && s.deviceType !== opts.device) return false;
    return true;
  });
  const allowedSess = new Set(sessList.map((s) => s.sessionId));
  const evList = [...memEvents.values()].filter((e) => {
    const t = new Date(e.createdAt).getTime();
    return allowedSess.has(e.sessionId) && t >= startMs && t < endMs;
  });
  const uniqueVisitors = new Set(sessList.map((s) => s.visitorId)).size;
  const engagedVisitors = new Set(sessList.filter((s) => s.pageViews >= 2 || s.clickCount >= 1).map((s) => s.visitorId)).size;
  const validClickEvs = evList.filter((e) => isAnyClickEvent(e.eventType) && e.isValid);
  const clickingVisitors = new Set(validClickEvs.map((e) => e.visitorId)).size;
  const affLinkEvs = evList.filter((e) => isLinkCreatedEvent(e.eventType) && e.isValid);
  const outboundEvs = evList.filter((e) => e.eventType === 'affiliate_outbound_click' && e.isValid);
  const clickIdSet = new Set(affLinkEvs.map((e) => e.clickId).filter(Boolean));
  const ords = (db.orders || []).filter((o) => {
    const t = new Date(o.createdAt || 0).getTime();
    return t >= startMs && t < endMs;
  });
  const attributedOrders = (db.orders || []).filter((o) => o.clickId && clickIdSet.has(o.clickId)).length;
  const approved = ords.filter((o) => o.status === 'approved');
  const approvedCashback = approved.reduce((acc, o) => acc + Number(o.userCashbackAmount || 0), 0);

  const funnels = [
    {
      id: 'traffic_to_action',
      title: 'Phễu 1: Lưu lượng → Tương tác',
      subtitle: 'Đơn vị: Người truy cập duy nhất (Visitor) trong cùng bộ lọc',
      unit: 'người',
      steps: buildFunnelWithRates([
        { key: 'visitors', label: 'Người truy cập (Unique Visitors)', value: uniqueVisitors },
        { key: 'engaged_visitors', label: 'Xem ≥2 trang hoặc có tương tác', value: Math.min(uniqueVisitors, engagedVisitors) },
        { key: 'clicking_visitors', label: 'Người tạo link / click sản phẩm', value: Math.min(uniqueVisitors, clickingVisitors) }
      ])
    },
    {
      id: 'affiliate',
      title: 'Phễu 2: Link Affiliate → Đơn khớp',
      subtitle: 'Đơn vị: Lượt tạo link hợp lệ (đã loại Admin & Bot) → Đơn khớp click_id',
      unit: 'lượt',
      steps: buildFunnelWithRates([
        { key: 'affiliate_links', label: 'Link Affiliate hợp lệ đã tạo', value: affLinkEvs.length },
        { key: 'outbound_clicks', label: 'Lượt bấm mở sang sàn (Outbound)', value: outboundEvs.length },
        { key: 'attributed_orders', label: 'Đơn hàng khớp click_id', value: attributedOrders }
      ])
    },
    {
      id: 'cashback',
      title: 'Phễu 3: Đối soát Đơn hàng → Cashback',
      subtitle: 'Đơn vị: Toàn bộ đơn phát sinh trong kỳ (gồm đồng bộ sàn & bổ sung đơn)',
      unit: 'đơn',
      steps: buildFunnelWithRates([
        { key: 'orders_created', label: 'Đơn hàng phát sinh (thực tế)', value: ords.length },
        { key: 'orders_approved', label: 'Đơn đã duyệt Cashback', value: approved.length }
      ]),
      approvedCashback
    }
  ];

  return {
    range: opts.range,
    rangeDays: opts.rangeDays,
    funnels,
    steps: [
      { key: 'visitors', label: '1. Người truy cập (Unique)', value: uniqueVisitors },
      { key: 'sessions', label: '2. Phiên truy cập', value: sessList.length },
      { key: 'valid_clicks', label: '3. Click sản phẩm hợp lệ', value: validClickEvs.length },
      { key: 'affiliate_links', label: '4. Link Affiliate hợp lệ đã tạo', value: affLinkEvs.length },
      { key: 'orders_created', label: '5. Đơn hàng phát sinh (thực tế)', value: ords.length },
      { key: 'orders_approved', label: '6. Đơn duyệt Cashback', value: approved.length }
    ],
    approvedCashback
  };
}

/**
 * P1 API 3: Daily Trend Series (Visitors & Valid Clicks per day in VN UTC+7).
 * Hybrid read (AN-05): Reads finalized historical days from `analytics_daily_rollups` (survives 90d raw prune)
 * and merges live raw tables for today (and any unrolled days). Cached 30s on PG.
 */
async function getAnalyticsDailyTrend(rangeOrOpts = 7) {
  const opts = normalizeFilterOpts(rangeOrOpts);
  const days = opts.isYesterday ? 7 : opts.rangeDays;
  return withAdminCache(`trend:${days}:${opts.source}:${opts.device}`, () => _computeAnalyticsDailyTrend({ ...opts, rangeDays: days }));
}

async function _computeAnalyticsDailyTrend(opts) {
  const days = Math.min(90, Math.max(1, Number(opts.rangeDays) || 7));
  const cutoff = getCutoffDate(days);
  const vnOffset = 7 * 60 * 60 * 1000;
  const todayVn = new Date(Date.now() + vnOffset).toISOString().slice(0, 10);
  const startVn = new Date(Date.now() + vnOffset - (days - 1) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const hasDimFilter = Boolean(opts.source || opts.device);
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const params = [cutoff];
    let sessFilter = 's.is_bot = FALSE AND s.started_at >= $1';
    let evFilter = 's.is_bot = FALSE AND ae.created_at >= $1';
    if (opts.source) {
      params.push(opts.source);
      sessFilter += ` AND s.traffic_source = $${params.length}`;
      evFilter += ` AND s.traffic_source = $${params.length}`;
    }
    if (opts.device) {
      params.push(opts.device);
      sessFilter += ` AND s.device_type = $${params.length}`;
      evFilter += ` AND s.device_type = $${params.length}`;
    }

    const [rollupRes, sessRes, clickRes] = await Promise.all([
      hasDimFilter
        ? Promise.resolve({ rows: [] })
        : pool.query(
            `SELECT
              TO_CHAR(day_vn, 'YYYY-MM-DD') AS day_vn,
              visitors,
              sessions,
              page_views,
              valid_clicks
            FROM analytics_daily_rollups
            WHERE dimension_type = 'overview'
              AND dimension_key = 'all'
              AND day_vn >= $1::date
              AND day_vn < $2::date
            ORDER BY day_vn ASC`,
            [startVn, todayVn]
          ),
      pool.query(
        `SELECT
          TO_CHAR((s.started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day_vn,
          COUNT(DISTINCT s.visitor_id)::int AS visitors,
          COUNT(*)::int AS sessions
        FROM analytics_sessions s
        WHERE ${sessFilter}
        GROUP BY 1
        ORDER BY 1 ASC`,
        params
      ),
      pool.query(
        `SELECT
          TO_CHAR((ae.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day_vn,
          COUNT(DISTINCT ae.visitor_id)::int AS active_visitors,
          COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
          COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks
        FROM analytics_events ae
        JOIN analytics_sessions s ON s.session_id = ae.session_id
        WHERE ${evFilter}
        GROUP BY 1
        ORDER BY 1 ASC`,
        params
      )
    ]);

    const rawByDay = new Map();
    for (const r of sessRes.rows) {
      rawByDay.set(r.day_vn, { day: r.day_vn, visitors: r.visitors || 0, sessions: r.sessions || 0, pageViews: 0, clicks: 0 });
    }
    for (const r of clickRes.rows) {
      const cur = rawByDay.get(r.day_vn) || { day: r.day_vn, visitors: 0, sessions: 0, pageViews: 0, clicks: 0 };
      cur.visitors = Math.max(cur.visitors, r.active_visitors || 0);
      cur.pageViews = r.page_views || 0;
      cur.clicks = r.valid_clicks || 0;
      rawByDay.set(r.day_vn, cur);
    }

    const rollupByDay = new Map();
    for (const r of rollupRes.rows) {
      rollupByDay.set(r.day_vn, {
        day: r.day_vn,
        visitors: r.visitors || 0,
        sessions: r.sessions || 0,
        pageViews: r.page_views || 0,
        clicks: r.valid_clicks || 0
      });
    }

    // Fill missing days so chart is continuous; prefer rollup for past finalized days, live raw for today/unrolled
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() + vnOffset - i * 24 * 60 * 60 * 1000);
      const key = d.toISOString().slice(0, 10);
      const entry =
        (key < todayVn ? rollupByDay.get(key) : null) ||
        rawByDay.get(key) || { day: key, visitors: 0, sessions: 0, pageViews: 0, clicks: 0 };
      series.push(entry);
    }
    return { rangeDays: days, series };
  }

  // Memory fallback (also supports hybrid rollup + raw for unit tests)
  const rawByDay = new Map();
  for (const s of memSessions.values()) {
    if (s.isBot) continue;
    const startTs = new Date(s.startedAt || s.lastSeenAt).getTime();
    const key = new Date(startTs + vnOffset).toISOString().slice(0, 10);
    const cur = rawByDay.get(key) || { day: key, visitors: new Set(), sessions: 0, pageViews: 0, clicks: 0 };
    cur.visitors.add(s.visitorId);
    cur.sessions++;
    rawByDay.set(key, cur);
  }
  for (const e of memEvents.values()) {
    if (!e.isValid) continue;
    const key = new Date(new Date(e.createdAt).getTime() + vnOffset).toISOString().slice(0, 10);
    const cur = rawByDay.get(key) || { day: key, visitors: new Set(), sessions: 0, pageViews: 0, clicks: 0 };
    if (e.visitorId) cur.visitors.add(e.visitorId);
    if (e.eventType === 'page_view') cur.pageViews++;
    if (e.eventType === 'product_click' || e.eventType === 'affiliate_click') cur.clicks++;
    rawByDay.set(key, cur);
  }

  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = new Date(Date.now() + vnOffset - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const rolled = key < todayVn ? memDailyRollups.get(key) : null;
    if (rolled) {
      series.push({
        day: key,
        visitors: rolled.visitors,
        sessions: rolled.sessions,
        pageViews: rolled.pageViews,
        clicks: rolled.validClicks
      });
    } else {
      const row = rawByDay.get(key);
      series.push({
        day: key,
        visitors: row ? row.visitors.size : 0,
        sessions: row ? row.sessions : 0,
        pageViews: row ? row.pageViews : 0,
        clicks: row ? row.clicks : 0
      });
    }
  }
  return { rangeDays: days, series };
}

/**
 * Daily Rollup Job (AN-05): Populates ALL metrics (visitors, unique_users, sessions, page_views,
 * raw_clicks, valid_clicks, affiliate_clicks) so historical trends survive 90-day raw prune.
 */
async function rollupDailyAnalytics(daysBack = 3) {
  const safeDays = Math.min(90, Math.max(1, Number(daysBack) || 3));
  const pool = getPgPool();
  if (pool) {
    await ensureAnalyticsSchema(pool);
    // Anchor cutoff strictly to 00:00:00 Asia/Ho_Chi_Minh so day T-N never loses 00:00-09:59 morning traffic (HIGH-07)
    const cutoffExpr = `(date_trunc('day', NOW() AT TIME ZONE 'Asia/Ho_Chi_Minh') - ($1::int || ' days')::interval) AT TIME ZONE 'Asia/Ho_Chi_Minh'`;
    const [overviewRes, sourceRes, deviceRes] = await Promise.all([
      pool.query(
        `WITH sess_daily AS (
          SELECT
            (started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COUNT(DISTINCT visitor_id)::int AS visitors,
            COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS unique_users,
            COUNT(*)::int AS sessions
          FROM analytics_sessions
          WHERE is_bot = FALSE AND started_at >= ${cutoffExpr}
          GROUP BY 1
        ),
        ev_daily AS (
          SELECT
            (ae.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COUNT(DISTINCT ae.visitor_id) FILTER (WHERE ae.is_valid = TRUE)::int AS visitors,
            COUNT(DISTINCT ae.user_id) FILTER (WHERE ae.user_id IS NOT NULL AND ae.is_valid = TRUE)::int AS unique_users,
            COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created'))::int AS raw_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS affiliate_clicks
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE s.is_bot = FALSE AND ae.created_at >= ${cutoffExpr}
          GROUP BY 1
        )
        INSERT INTO analytics_daily_rollups (
          day_vn, dimension_type, dimension_key,
          visitors, unique_users, sessions, page_views,
          raw_clicks, valid_clicks, affiliate_clicks, updated_at
        )
        SELECT
          COALESCE(s.day_vn, e.day_vn) AS day_vn,
          'overview' AS dimension_type,
          'all' AS dimension_key,
          GREATEST(COALESCE(s.visitors, 0), COALESCE(e.visitors, 0))::int,
          GREATEST(COALESCE(s.unique_users, 0), COALESCE(e.unique_users, 0))::int,
          COALESCE(s.sessions, 0)::int,
          COALESCE(e.page_views, 0)::int,
          COALESCE(e.raw_clicks, 0)::int,
          COALESCE(e.valid_clicks, 0)::int,
          COALESCE(e.affiliate_clicks, 0)::int,
          NOW()
        FROM sess_daily s
        FULL OUTER JOIN ev_daily e ON e.day_vn = s.day_vn
        ON CONFLICT (day_vn, dimension_type, dimension_key) DO UPDATE SET
          visitors = EXCLUDED.visitors,
          unique_users = EXCLUDED.unique_users,
          sessions = EXCLUDED.sessions,
          page_views = EXCLUDED.page_views,
          raw_clicks = EXCLUDED.raw_clicks,
          valid_clicks = EXCLUDED.valid_clicks,
          affiliate_clicks = EXCLUDED.affiliate_clicks,
          updated_at = NOW()`,
        [safeDays]
      ),
      pool.query(
        `WITH sess_src AS (
          SELECT
            (started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COALESCE(NULLIF(traffic_source, ''), 'direct') AS dim_key,
            COUNT(DISTINCT visitor_id)::int AS visitors,
            COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS unique_users,
            COUNT(*)::int AS sessions
          FROM analytics_sessions
          WHERE is_bot = FALSE AND started_at >= ${cutoffExpr}
          GROUP BY 1, 2
        ),
        ev_src AS (
          SELECT
            (ae.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COALESCE(NULLIF(s.traffic_source, ''), 'direct') AS dim_key,
            COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created'))::int AS raw_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS affiliate_clicks
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE s.is_bot = FALSE AND ae.created_at >= ${cutoffExpr}
          GROUP BY 1, 2
        )
        INSERT INTO analytics_daily_rollups (
          day_vn, dimension_type, dimension_key,
          visitors, unique_users, sessions, page_views,
          raw_clicks, valid_clicks, affiliate_clicks, updated_at
        )
        SELECT
          COALESCE(s.day_vn, e.day_vn),
          'source',
          COALESCE(s.dim_key, e.dim_key),
          COALESCE(s.visitors, 0)::int,
          COALESCE(s.unique_users, 0)::int,
          COALESCE(s.sessions, 0)::int,
          COALESCE(e.page_views, 0)::int,
          COALESCE(e.raw_clicks, 0)::int,
          COALESCE(e.valid_clicks, 0)::int,
          COALESCE(e.affiliate_clicks, 0)::int,
          NOW()
        FROM sess_src s
        FULL OUTER JOIN ev_src e ON e.day_vn = s.day_vn AND e.dim_key = s.dim_key
        ON CONFLICT (day_vn, dimension_type, dimension_key) DO UPDATE SET
          visitors = EXCLUDED.visitors,
          unique_users = EXCLUDED.unique_users,
          sessions = EXCLUDED.sessions,
          page_views = EXCLUDED.page_views,
          raw_clicks = EXCLUDED.raw_clicks,
          valid_clicks = EXCLUDED.valid_clicks,
          affiliate_clicks = EXCLUDED.affiliate_clicks,
          updated_at = NOW()`,
        [safeDays]
      ),
      pool.query(
        `WITH sess_dev AS (
          SELECT
            (started_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COALESCE(NULLIF(device_type, ''), 'mobile') AS dim_key,
            COUNT(DISTINCT visitor_id)::int AS visitors,
            COUNT(DISTINCT user_id) FILTER (WHERE user_id IS NOT NULL)::int AS unique_users,
            COUNT(*)::int AS sessions
          FROM analytics_sessions
          WHERE is_bot = FALSE AND started_at >= ${cutoffExpr}
          GROUP BY 1, 2
        ),
        ev_dev AS (
          SELECT
            (ae.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date AS day_vn,
            COALESCE(NULLIF(s.device_type, ''), 'mobile') AS dim_key,
            COUNT(*) FILTER (WHERE ae.event_type = 'page_view' AND ae.is_valid = TRUE)::int AS page_views,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created'))::int AS raw_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('product_click', 'affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS valid_clicks,
            COUNT(*) FILTER (WHERE ae.event_type IN ('affiliate_click', 'affiliate_link_created') AND ae.is_valid = TRUE)::int AS affiliate_clicks
          FROM analytics_events ae
          JOIN analytics_sessions s ON s.session_id = ae.session_id
          WHERE s.is_bot = FALSE AND ae.created_at >= ${cutoffExpr}
          GROUP BY 1, 2
        )
        INSERT INTO analytics_daily_rollups (
          day_vn, dimension_type, dimension_key,
          visitors, unique_users, sessions, page_views,
          raw_clicks, valid_clicks, affiliate_clicks, updated_at
        )
        SELECT
          COALESCE(s.day_vn, e.day_vn),
          'device',
          COALESCE(s.dim_key, e.dim_key),
          COALESCE(s.visitors, 0)::int,
          COALESCE(s.unique_users, 0)::int,
          COALESCE(s.sessions, 0)::int,
          COALESCE(e.page_views, 0)::int,
          COALESCE(e.raw_clicks, 0)::int,
          COALESCE(e.valid_clicks, 0)::int,
          COALESCE(e.affiliate_clicks, 0)::int,
          NOW()
        FROM sess_dev s
        FULL OUTER JOIN ev_dev e ON e.day_vn = s.day_vn AND e.dim_key = s.dim_key
        ON CONFLICT (day_vn, dimension_type, dimension_key) DO UPDATE SET
          visitors = EXCLUDED.visitors,
          unique_users = EXCLUDED.unique_users,
          sessions = EXCLUDED.sessions,
          page_views = EXCLUDED.page_views,
          raw_clicks = EXCLUDED.raw_clicks,
          valid_clicks = EXCLUDED.valid_clicks,
          affiliate_clicks = EXCLUDED.affiliate_clicks,
          updated_at = NOW()`,
        [safeDays]
      )
    ]);
    clearAnalyticsCache();
    return {
      rolledUp: overviewRes.rowCount || 0,
      sourceRows: sourceRes.rowCount || 0,
      deviceRows: deviceRes.rowCount || 0
    };
  }

  // Memory fallback rollup anchored strictly to 00:00:00 Asia/Ho_Chi_Minh (HIGH-07)
  const vnOffset = 7 * 60 * 60 * 1000;
  const vnNow = new Date(Date.now() + vnOffset);
  const startOfTodayVnUtcMs = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate()) - vnOffset;
  const cutoffMs = startOfTodayVnUtcMs - safeDays * 24 * 60 * 60 * 1000;
  const byDay = new Map();
  const ensureDay = (key) => {
    if (!byDay.has(key)) {
      byDay.set(key, {
        visitors: new Set(),
        users: new Set(),
        sessions: 0,
        pageViews: 0,
        rawClicks: 0,
        validClicks: 0,
        affiliateClicks: 0
      });
    }
    return byDay.get(key);
  };

  for (const s of memSessions.values()) {
    const startMs = new Date(s.startedAt || s.lastSeenAt).getTime();
    if (s.isBot || startMs < cutoffMs) continue;
    const key = new Date(startMs + vnOffset).toISOString().slice(0, 10);
    const d = ensureDay(key);
    d.visitors.add(s.visitorId);
    if (s.userId) d.users.add(s.userId);
    d.sessions++;
  }
  for (const e of memEvents.values()) {
    const sess = memSessions.get(e.sessionId);
    if (sess && sess.isBot) continue;
    const evMs = new Date(e.createdAt).getTime();
    if (evMs < cutoffMs) continue;
    const key = new Date(evMs + vnOffset).toISOString().slice(0, 10);
    const d = ensureDay(key);
    if (e.isValid) {
      if (e.visitorId) d.visitors.add(e.visitorId);
      if (e.userId) d.users.add(e.userId);
    }
    if (e.eventType === 'page_view' && e.isValid) d.pageViews++;
    if (e.eventType === 'product_click' || e.eventType === 'affiliate_click' || e.eventType === 'affiliate_link_created') {
      d.rawClicks++;
      if (e.isValid) {
        d.validClicks++;
        if (e.eventType === 'affiliate_click' || e.eventType === 'affiliate_link_created') d.affiliateClicks++;
      }
    }
  }

  for (const [dayKey, d] of byDay.entries()) {
    memDailyRollups.set(dayKey, {
      day: dayKey,
      visitors: d.visitors.size,
      uniqueUsers: d.users.size,
      sessions: d.sessions,
      pageViews: d.pageViews,
      rawClicks: d.rawClicks,
      validClicks: d.validClicks,
      affiliateClicks: d.affiliateClicks
    });
  }
  clearAnalyticsCache();
  return { rolledUp: byDay.size };
}

function escapeCsvCell(val) {
  let s = String(val ?? '').replace(/\r?\n/g, ' ');
  // Guard against CSV formula injection in Excel
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

function maskPhonePii(phone) {
  const s = String(phone || '').trim();
  if (s.length < 7) return s;
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}

/**
 * P1 API 5: Device, OS & WebView Browser Breakdown (uses existing analytics_sessions columns).
 */
async function getAnalyticsDeviceBreakdown(rangeOrOpts = 7) {
  const opts = normalizeFilterOpts(rangeOrOpts);
  return withAdminCache(`devices:${opts.range}:${opts.source}:${opts.device}`, () => _computeAnalyticsDeviceBreakdown(opts));
}

async function _computeAnalyticsDeviceBreakdown(opts) {
  const { start, end } = getDateWindow(opts);
  const pool = getPgPool();

  if (pool) {
    await ensureAnalyticsSchema(pool);
    const params = [start];
    let sessWhere = 's.is_bot = FALSE AND s.last_seen_at >= $1';
    if (end) {
      params.push(end);
      sessWhere += ` AND s.last_seen_at < $${params.length}`;
    }
    if (opts.source) {
      params.push(opts.source);
      sessWhere += ` AND s.traffic_source = $${params.length}`;
    }
    if (opts.device) {
      params.push(opts.device);
      sessWhere += ` AND s.device_type = $${params.length}`;
    }

    const [devRes, browserRes, osRes, pwaRes] = await Promise.all([
      pool.query(
        `SELECT COALESCE(NULLIF(s.device_type, ''), 'mobile') AS key,
                COUNT(DISTINCT s.visitor_id)::int AS visitors,
                COUNT(*)::int AS sessions,
                COALESCE(SUM(s.click_count), 0)::int AS clicks
         FROM analytics_sessions s WHERE ${sessWhere}
         GROUP BY 1 ORDER BY visitors DESC`,
        params
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(s.browser, ''), 'Other') AS key,
                COUNT(DISTINCT s.visitor_id)::int AS visitors,
                COUNT(*)::int AS sessions,
                COALESCE(SUM(s.click_count), 0)::int AS clicks
         FROM analytics_sessions s WHERE ${sessWhere}
         GROUP BY 1 ORDER BY visitors DESC LIMIT 10`,
        params
      ),
      pool.query(
        `SELECT COALESCE(NULLIF(s.os, ''), 'Other') AS key,
                COUNT(DISTINCT s.visitor_id)::int AS visitors,
                COUNT(*)::int AS sessions,
                COALESCE(SUM(s.click_count), 0)::int AS clicks
         FROM analytics_sessions s WHERE ${sessWhere}
         GROUP BY 1 ORDER BY visitors DESC LIMIT 8`,
        params
      ),
      pool.query(
        `SELECT
           COUNT(DISTINCT s.visitor_id) FILTER (WHERE s.is_pwa = TRUE)::int AS pwa_visitors,
           COUNT(DISTINCT s.visitor_id)::int AS total_visitors
         FROM analytics_sessions s WHERE ${sessWhere}`,
        params
      )
    ]);

    const fmt = (rows) => (rows || []).map((r) => ({
      key: r.key,
      visitors: r.visitors || 0,
      sessions: r.sessions || 0,
      clicks: r.clicks || 0,
      clickRatePct: r.sessions > 0 ? Number(((r.clicks / r.sessions) * 100).toFixed(1)) : 0
    }));

    return {
      range: opts.range,
      devices: fmt(devRes.rows),
      browsers: fmt(browserRes.rows),
      osList: fmt(osRes.rows),
      pwa: {
        visitors: pwaRes.rows[0]?.pwa_visitors || 0,
        totalVisitors: pwaRes.rows[0]?.total_visitors || 0
      }
    };
  }

  // Memory fallback
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Infinity;
  const sessList = [...memSessions.values()].filter((s) => {
    const t = new Date(s.lastSeenAt).getTime();
    if (s.isBot || t < startMs || t >= endMs) return false;
    if (opts.source && s.trafficSource !== opts.source) return false;
    if (opts.device && s.deviceType !== opts.device) return false;
    return true;
  });

  const groupBy = (field, fallback) => {
    const m = new Map();
    for (const s of sessList) {
      const k = s[field] || fallback;
      const cur = m.get(k) || { key: k, visitors: new Set(), sessions: 0, clicks: 0 };
      cur.visitors.add(s.visitorId);
      cur.sessions++;
      cur.clicks += Number(s.clickCount || 0);
      m.set(k, cur);
    }
    return [...m.values()]
      .map((x) => ({
        key: x.key,
        visitors: x.visitors.size,
        sessions: x.sessions,
        clicks: x.clicks,
        clickRatePct: x.sessions > 0 ? Number(((x.clicks / x.sessions) * 100).toFixed(1)) : 0
      }))
      .sort((a, b) => b.visitors - a.visitors);
  };

  return {
    range: opts.range,
    devices: groupBy('deviceType', 'mobile'),
    browsers: groupBy('browser', 'Other'),
    osList: groupBy('os', 'Other'),
    pwa: {
      visitors: new Set(sessList.filter((s) => s.isPwa).map((s) => s.visitorId)).size,
      totalVisitors: new Set(sessList.map((s) => s.visitorId)).size
    }
  };
}

/**
 * P1 API 4: Safe UTF-8 BOM CSV Exporter for Members or Top Products (masks phone PII by default).
 */
async function buildAnalyticsCsv({ type = 'members', rangeDays = 30, range = null, source = '', device = '' }) {
  if (type === 'products') {
    const data = await getAnalyticsTopProducts({ rangeDays, range, source, device, limit: 100, maxLimit: 500 });
    const header = ['Product ID', 'Tên sản phẩm', 'Sàn', 'Valid Clicks', 'Raw Clicks', 'Người click', 'Kệ Deal', 'So sánh', 'Đơn khớp'];
    const lines = [header.join(',')];
    for (const p of data.items) {
      lines.push(
        [p.productId, p.productName, p.platform, p.validClicks, p.rawClicks, p.uniqueClickers, p.dealClicks, p.compareClicks, p.ordersCount]
          .map(escapeCsvCell)
          .join(',')
      );
    }
    return `\uFEFF${lines.join('\r\n')}`;
  }

  const data = await getAnalyticsMembers({ rangeDays, range, source, device, sortBy: 'clicks', limit: 500, maxLimit: 1000 });
  const header = ['Mã thành viên', 'Tên', 'SĐT (ẩn)', 'Nguồn gần nhất', 'Thiết bị', 'Tổng phiên', 'Tổng Click', 'Click Shopee', 'Click TikTok', 'Đơn khớp', 'Cashback duyệt', 'Hoạt động gần nhất'];
  const lines = [header.join(',')];
  for (const m of data.items) {
    lines.push(
      [m.userCode, m.name, maskPhonePii(m.phone), m.lastSource, m.lastDevice, m.sessionsCount, m.totalClicks, m.shopeeClicks, m.tiktokClicks, m.ordersCount || 0, m.approvedCashback || 0, m.lastSeenAt || '']
        .map(escapeCsvCell)
        .join(',')
    );
  }
  return `\uFEFF${lines.join('\r\n')}`;
}

function formatVnDayIso(dateObj) {
  const vn = new Date(dateObj.getTime() + 7 * 60 * 60 * 1000);
  return vn.toISOString().slice(0, 10);
}

function classifyDeviceOsBucket(click) {
  const os = String(click?.os || '').trim();
  const browser = String(click?.browser || '').trim();
  const device = String(click?.deviceType || '').trim().toLowerCase();
  const isWv = Boolean(click?.isWebView || /webview/i.test(browser));
  if (isWv) {
    if (os === 'iOS') return { key: 'iOS WebView', isWebView: true };
    if (os === 'Android') return { key: 'Android WebView', isWebView: true };
    return { key: browser || 'In-App WebView', isWebView: true };
  }
  if (os === 'Android') return { key: click?.isPwa ? 'Android PWA' : 'Android Browser', isWebView: false };
  if (os === 'iOS') return { key: click?.isPwa ? 'iOS PWA' : 'iOS Safari', isWebView: false };
  if (device === 'desktop' || os === 'Windows' || os === 'macOS' || os === 'Linux') {
    return { key: 'Desktop', isWebView: false };
  }
  return { key: 'Chưa ghi nhận thiết bị (cũ)', isWebView: false };
}

function normalizeSurfaceBucket(source) {
  const s = String(source || '').trim().toLowerCase();
  if (s === 'home_deal_shelf') return { key: 'home_deal_shelf', label: 'Kệ Săn Deal' };
  if (s === 'compare_sp_to_tt' || s === 'compare_tt_to_sp' || s === 'compare') {
    return { key: 'compare', label: 'So sánh giá' };
  }
  return { key: 'direct_convert', label: 'Dán link chính' };
}

function pct1(num, den) {
  const n = Number(num || 0);
  const d = Number(den || 0);
  if (d <= 0) return 0;
  return Math.round((n / d) * 1000) / 10;
}

/**
 * Đợt 3 (P3-1): Independent 5-Stage Affiliate Attribution Funnel (Shopee vs TikTok strictly separated).
 * Separates denominators cleanly:
 * - Tầng 1: linksCreated (clicks created)
 * - Tầng 2: outboundClicks (clicks actually opened via /go/:clickId or /api/clicks/:clickId/open)
 * - Tầng 3: platformConfirmedClicks (manual daily reconciliation snapshots from Shopee/AccessTrade — NEVER fabricated)
 * - Tầng 4A: syncedOrders (attributed vs unassigned — reports Order-per-Outbound-Click, NOT "Attribution Rate")
 * - Tầng 4B: approved / pending / cancelled / 0đ commission / reject_reason breakdown
 */
async function getAffiliateAttributionFunnel(rangeOrOpts = 30) {
  const opts = normalizeFilterOpts(rangeOrOpts);
  return withAdminCache(`attr_funnel:${opts.range}:${opts.device}`, () => _computeAffiliateAttributionFunnel(opts));
}

async function _computeAffiliateAttributionFunnel(opts) {
  const { start, end } = getDateWindow(opts);
  const startMs = start.getTime();
  const endMs = end ? end.getTime() : Date.now() + 60000;
  const startVnDay = formatVnDayIso(start);
  const endVnDay = formatVnDayIso(end ? new Date(end.getTime() - 1000) : new Date());
  const pool = getPgPool();
  const db = ensureDbLoaded();

  const adminIds = new Set(
    (Array.isArray(db.users) ? db.users : [])
      .filter((u) => u && u.role === 'admin' && u.id)
      .map((u) => u.id)
  );
  if (pool && adminIds.size === 0) {
    const admRes = await pool.query("SELECT id FROM users WHERE role = 'admin'").catch(() => ({ rows: [] }));
    for (const r of admRes.rows || []) {
      if (r.id) adminIds.add(r.id);
    }
  }

  let clicksList = [];
  let ordersList = [];
  if (pool) {
    const cParams = end ? [start, end] : [start];
    const cEndSql = end ? 'AND created_at < $2' : '';
    const [cRes, oRes] = await Promise.all([
      pool.query(
        `SELECT click_id, user_id, user_code, platform, source, deal_group, product_id, product_name,
                used_method, handoff_mode, device_type, os, browser, is_webview, is_pwa,
                price, estimated_cashback, has_zero_commission,
                first_opened_at, last_opened_at, open_count, app_switch_observed, created_at
         FROM clicks
         WHERE created_at >= $1 ${cEndSql}`,
        cParams
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT order_sn, platform, click_id, user_id, user_code, status,
                order_amount, gross_commission, net_commission, user_cashback_amount,
                reject_reason, created_at
         FROM orders
         WHERE created_at >= $1 ${cEndSql}`,
        cParams
      ).catch(() => ({ rows: [] }))
    ]);
    clicksList = (cRes.rows || []).map((r) => ({
      clickId: r.click_id,
      userId: r.user_id || null,
      userCode: r.user_code || 'GUEST',
      platform: r.platform === 'tiktok' ? 'tiktok' : 'shopee',
      source: r.source || 'direct_convert',
      usedMethod: r.used_method || null,
      handoffMode: r.handoff_mode || null,
      deviceType: r.device_type || null,
      os: r.os || null,
      browser: r.browser || null,
      isWebView: Boolean(r.is_webview),
      isPwa: Boolean(r.is_pwa),
      hasZeroCommission: Boolean(r.has_zero_commission),
      firstOpenedAt: r.first_opened_at ? new Date(r.first_opened_at).toISOString() : null,
      openCount: Number(r.open_count || 0),
      appSwitchObserved: Boolean(r.app_switch_observed),
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
    }));
    ordersList = (oRes.rows || []).map((r) => ({
      orderSn: r.order_sn,
      platform: r.platform === 'tiktok' ? 'tiktok' : 'shopee',
      clickId: r.click_id || null,
      userId: r.user_id || null,
      status: String(r.status || 'pending').toLowerCase(),
      orderAmount: Number(r.order_amount || 0),
      grossCommission: Number(r.gross_commission || 0),
      netCommission: Number(r.net_commission || 0),
      userCashbackAmount: Number(r.user_cashback_amount || 0),
      rejectReason: r.reject_reason || '',
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
    }));
  } else {
    clicksList = (Array.isArray(db.clicks) ? db.clicks : [])
      .filter((c) => {
        const ts = Date.parse(c.createdAt || '');
        return Number.isFinite(ts) && ts >= startMs && ts < endMs;
      })
      .map((c) => ({
        ...c,
        platform: c.platform === 'tiktok' ? 'tiktok' : 'shopee',
        openCount: Number(c.openCount || 0)
      }));
    ordersList = (Array.isArray(db.orders) ? db.orders : [])
      .filter((o) => {
        const ts = Date.parse(o.createdAt || '');
        return Number.isFinite(ts) && ts >= startMs && ts < endMs;
      })
      .map((o) => ({
        ...o,
        platform: o.platform === 'tiktok' ? 'tiktok' : 'shopee',
        status: String(o.status || 'pending').toLowerCase()
      }));
  }

  // Exclude Admin testing clicks & apply optional device filter cleanly
  clicksList = clicksList.filter((c) => {
    if (c.userId && adminIds.has(c.userId)) return false;
    if (opts.device && c.deviceType && c.deviceType !== opts.device) return false;
    return true;
  });

  const snapshots = await listPlatformClickSnapshots({ startDate: startVnDay, endDate: endVnDay });
  const nowMs = Date.now();
  const DAY_MS = 24 * 60 * 60 * 1000;

  const buildPlatformFunnel = (plat) => {
    const platClicks = clicksList.filter((c) => c.platform === plat);
    const platOrders = ordersList.filter((o) => o.platform === plat);
    const platSnaps = snapshots.filter((s) => s.platform === plat);

    const clickById = new Map();
    let memberLinks = 0;
    let guestLinks = 0;
    let zeroCommissionLinks = 0;
    let webViewLinks = 0;
    let pwaLinks = 0;
    let outboundClicks = 0;
    let totalOpenCount = 0;
    let appSwitchObservedCount = 0;

    const surfaceMap = new Map();
    const deviceMap = new Map();
    const handoffMap = { intent: 0, universal: 0, go_redirect: 0, web: 0, copy: 0, unknown: 0 };

    for (const c of platClicks) {
      clickById.set(c.clickId, c);
      if (c.userId && c.userCode !== 'GUEST') memberLinks += 1;
      else guestLinks += 1;
      if (c.hasZeroCommission) zeroCommissionLinks += 1;
      if (c.isWebView) webViewLinks += 1;
      if (c.isPwa) pwaLinks += 1;

      const isOpened = Boolean(c.firstOpenedAt || c.openCount > 0);
      if (isOpened) {
        outboundClicks += 1;
        totalOpenCount += Math.max(1, Number(c.openCount || 0));
        if (c.appSwitchObserved) appSwitchObservedCount += 1;
        const hm = c.handoffMode && Object.prototype.hasOwnProperty.call(handoffMap, c.handoffMode)
          ? c.handoffMode
          : 'unknown';
        handoffMap[hm] += 1;
      }

      const surf = normalizeSurfaceBucket(c.source);
      if (!surfaceMap.has(surf.key)) {
        surfaceMap.set(surf.key, { key: surf.key, label: surf.label, linksCreated: 0, outboundClicks: 0, ordersCount: 0 });
      }
      const sEntry = surfaceMap.get(surf.key);
      sEntry.linksCreated += 1;
      if (isOpened) sEntry.outboundClicks += 1;

      const dev = classifyDeviceOsBucket(c);
      if (!deviceMap.has(dev.key)) {
        deviceMap.set(dev.key, { key: dev.key, isWebView: dev.isWebView, linksCreated: 0, outboundClicks: 0, ordersCount: 0 });
      }
      const dEntry = deviceMap.get(dev.key);
      dEntry.linksCreated += 1;
      if (isOpened) dEntry.outboundClicks += 1;
    }

    let attributedToClicks = 0;
    let unassignedOrders = 0;
    let approvedOrders = 0;
    let pendingOrders = 0;
    let cancelledOrders = 0;
    let agingPendingOver25d = 0;
    let zeroCommissionOrders = 0;
    let grossCommission = 0;
    let netCommission = 0;
    let userCashbackAmount = 0;
    const rejectReasonCounts = new Map();

    for (const o of platOrders) {
      if (!o.userId) unassignedOrders += 1;
      const linkedClick = o.clickId ? clickById.get(o.clickId) : null;
      if (linkedClick) {
        attributedToClicks += 1;
        const surf = normalizeSurfaceBucket(linkedClick.source);
        if (surfaceMap.has(surf.key)) surfaceMap.get(surf.key).ordersCount += 1;
        const dev = classifyDeviceOsBucket(linkedClick);
        if (deviceMap.has(dev.key)) deviceMap.get(dev.key).ordersCount += 1;
      }

      if (o.status === 'approved') {
        approvedOrders += 1;
        grossCommission += Number(o.grossCommission || 0);
        netCommission += Number(o.netCommission || 0);
        userCashbackAmount += Number(o.userCashbackAmount || 0);
      } else if (o.status === 'cancelled') {
        cancelledOrders += 1;
        const reason = String(o.rejectReason || '').trim() || 'Không rõ lý do từ sàn';
        rejectReasonCounts.set(reason, (rejectReasonCounts.get(reason) || 0) + 1);
      } else {
        pendingOrders += 1;
        grossCommission += Number(o.grossCommission || 0);
        netCommission += Number(o.netCommission || 0);
        const createdTs = Date.parse(o.createdAt || '');
        if (Number.isFinite(createdTs) && nowMs - createdTs > 25 * DAY_MS) {
          agingPendingOver25d += 1;
        }
      }
      if (o.status !== 'cancelled' && Number(o.orderAmount || 0) > 0 && Number(o.grossCommission || 0) <= 0) {
        zeroCommissionOrders += 1;
      }
    }

    const platformClicksTotal = platSnaps.reduce((sum, s) => sum + Number(s.platformClicks || 0), 0);
    const hasPlatformData = platSnaps.length > 0;
    const linksCreated = platClicks.length;
    const syncedOrdersTotal = platOrders.length;

    return {
      platform: plat,
      label: plat === 'tiktok' ? 'TikTok Shop (AccessTrade)' : 'Shopee Affiliate (CSV thủ công)',
      reconciliationMode: plat === 'tiktok' ? 'accesstrade_api_postback' : 'manual_csv',
      reconciliationNote:
        plat === 'tiktok'
          ? 'Đồng bộ tự động qua Postback 24/7 + Cron AccessTrade 4h (kèm quét bù đơn tồn >30 ngày) & hỗ trợ nhập TSV/CSV.'
          : 'Shopee Production đối soát bằng nhập CSV thủ công (DEC-014 — không có API kéo đơn tự động).',
      stages: {
        linksCreated: {
          total: linksCreated,
          memberLinks,
          guestLinks,
          zeroCommissionLinks,
          webViewLinks,
          pwaLinks
        },
        outboundClicks: {
          uniqueClicksOpened: outboundClicks,
          totalOpenCount,
          appSwitchObservedCount,
          openRatePct: pct1(outboundClicks, linksCreated)
        },
        platformConfirmedClicks: {
          total: hasPlatformData ? platformClicksTotal : null,
          hasData: hasPlatformData,
          snapshotDays: platSnaps.length,
          handoffReachPct: hasPlatformData && outboundClicks > 0 ? pct1(platformClicksTotal, outboundClicks) : null,
          note: hasPlatformData
            ? `Đã đối chiếu ${platSnaps.length} ngày từ báo cáo sàn.`
            : 'Chưa có dữ liệu Click từ báo cáo sàn (nhập đối chiếu thủ công theo ngày bên dưới để khép kín Tầng 3).'
        },
        syncedOrders: {
          total: syncedOrdersTotal,
          attributedToClicks,
          unassignedOrders,
          orderPerOutboundPct: outboundClicks > 0 ? pct1(attributedToClicks, outboundClicks) : null,
          orderPerLinkPct: linksCreated > 0 ? pct1(attributedToClicks, linksCreated) : null,
          denominatorNote:
            'Tỷ lệ "Đơn khớp / Lượt mở sàn" phản ánh đơn đã về LiLa trên lượt mở sàn (KHÔNG đại diện tuyệt đối cho Attribution Rate của sàn).'
        },
        settlement: {
          approvedOrders,
          pendingOrders,
          cancelledOrders,
          agingPendingOver25d,
          zeroCommissionOrders,
          approvalRatePct: pct1(approvedOrders, syncedOrdersTotal),
          cancelRatePct: pct1(cancelledOrders, syncedOrdersTotal),
          grossCommission: Math.round(grossCommission),
          netCommission: Math.round(netCommission),
          userCashbackAmount: Math.round(userCashbackAmount),
          topRejectReasons: Array.from(rejectReasonCounts.entries())
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5)
            .map(([reason, count]) => ({ reason, count }))
        }
      },
      breakdowns: {
        bySurface: Array.from(surfaceMap.values()).map((s) => ({
          ...s,
          openRatePct: pct1(s.outboundClicks, s.linksCreated)
        })),
        byDeviceOs: Array.from(deviceMap.values())
          .sort((a, b) => b.linksCreated - a.linksCreated)
          .map((d) => ({
            ...d,
            openRatePct: pct1(d.outboundClicks, d.linksCreated)
          })),
        byHandoffMode: handoffMap
      }
    };
  };

  return {
    range: opts.range,
    startDate: startVnDay,
    endDate: endVnDay,
    shopee: buildPlatformFunnel('shopee'),
    tiktok: buildPlatformFunnel('tiktok')
  };
}

/**
 * Đợt 3 (P3-2): Click Diagnostics Inspector ("Khám bệnh 1 Click / 1 Đơn / 1 Thành viên").
 * Lets Admin trace any clickId, orderSn, userCode or phone across all 4 attribution stages in 1 view.
 */
async function diagnoseAffiliateClick({ query }) {
  const q = String(query || '').trim();
  if (!q || q.length < 2 || q.length > 100) {
    return { ok: false, error: 'Vui lòng nhập Click ID, Mã đơn hàng, Mã thành viên hoặc SĐT để tra soát.' };
  }

  const db = ensureDbLoaded();
  const pool = getPgPool();
  const users = Array.isArray(db.users) ? db.users : [];
  const orders = Array.isArray(db.orders) ? db.orders : [];

  const buildClickDiagnosis = async (click, matchedOrders) => {
    const owner = click?.userId ? users.find((u) => u.id === click.userId) : null;
    const isOpened = Boolean(click && (click.firstOpenedAt || Number(click.openCount || 0) > 0));
    const sortedOrders = [...matchedOrders].sort(
      (a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0)
    );
    const primaryOrder =
      sortedOrders.find((o) => String(o.status || '').toLowerCase() === 'approved') ||
      sortedOrders.find((o) => String(o.status || '').toLowerCase() === 'pending') ||
      sortedOrders[0] ||
      null;

    // Fetch matching analytics events for this clickId (optional enrichment)
    let analyticsTrail = [];
    if (click?.clickId) {
      if (pool) {
        await ensureAnalyticsSchema(pool);
        const evRes = await pool
          .query(
            `SELECT event_type, source_surface, is_valid, created_at
             FROM analytics_events WHERE click_id = $1 ORDER BY created_at ASC LIMIT 20`,
            [click.clickId]
          )
          .catch(() => ({ rows: [] }));
        analyticsTrail = (evRes.rows || []).map((r) => ({
          eventType: r.event_type,
          sourceSurface: r.source_surface || '',
          isValid: Boolean(r.is_valid),
          createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
        }));
      } else {
        analyticsTrail = Array.from(memEvents.values())
          .filter((e) => e.clickId === click.clickId)
          .sort((a, b) => Date.parse(a.createdAt || 0) - Date.parse(b.createdAt || 0))
          .slice(0, 20)
          .map((e) => ({
            eventType: e.eventType,
            sourceSurface: e.sourceSurface || '',
            isValid: Boolean(e.isValid),
            createdAt: e.createdAt
          }));
      }
    }

    const baseTimeMs = Date.parse(click?.firstOpenedAt || click?.createdAt || '');
    const orderDetails = sortedOrders.map((o) => {
      const ordMs = Date.parse(o.createdAt || '');
      const syncDelayHours =
        Number.isFinite(baseTimeMs) && Number.isFinite(ordMs) && ordMs >= baseTimeMs
          ? Math.round(((ordMs - baseTimeMs) / 3600000) * 10) / 10
          : null;
      return {
        orderSn: o.orderSn,
        platform: o.platform,
        status: String(o.status || 'pending').toLowerCase(),
        userCode: o.userCode || '',
        orderAmount: Number(o.orderAmount || 0),
        grossCommission: Number(o.grossCommission || 0),
        userCashbackAmount: Number(o.userCashbackAmount || 0),
        merchant: o.merchant || null,
        rejectReason: o.rejectReason || null,
        networkItemsCount: Array.isArray(o.networkItems) ? o.networkItems.length : 0,
        createdAt: o.createdAt || null,
        updatedAt: o.updatedAt || null,
        syncDelayHours
      };
    });

    // Objective, evidence-based root-cause diagnosis
    let diagnosis;
    if (primaryOrder) {
      const st = String(primaryOrder.status || 'pending').toLowerCase();
      if (st === 'approved') {
        diagnosis = {
          code: 'ORDER_APPROVED',
          severity: 'ok',
          title: 'Đơn hàng đã được duyệt & ghi có hoàn tiền',
          explanation: `Click đã chuyển đổi thành công sang đơn ${primaryOrder.orderSn} (${Number(primaryOrder.userCashbackAmount || 0).toLocaleString('vi-VN')}đ hoàn khách).`,
          nextAction: 'Không cần xử lý thêm.'
        };
      } else if (st === 'cancelled') {
        diagnosis = {
          code: 'ORDER_CANCELLED',
          severity: 'warn',
          title: 'Đơn đã về LiLa nhưng bị sàn hủy / từ chối',
          explanation: primaryOrder.rejectReason
            ? `Lý do từ sàn: ${primaryOrder.rejectReason}`
            : 'Đơn bị hủy, hoàn trả hàng hoặc không đủ điều kiện hoa hồng từ sàn.',
          nextAction: 'Giải thích rõ cho khách (không phải lỗi tracking của LiLa).'
        };
      } else {
        const ageDays = Math.floor((Date.now() - Date.parse(primaryOrder.createdAt || '')) / 86400000);
        const isZeroComm = Number(primaryOrder.orderAmount || 0) > 0 && Number(primaryOrder.grossCommission || 0) <= 0;
        diagnosis = {
          code: isZeroComm ? 'ORDER_PENDING_ZERO_COMM' : 'ORDER_PENDING',
          severity: isZeroComm || ageDays > 25 ? 'warn' : 'info',
          title: isZeroComm
            ? 'Đơn đã về nhưng hoa hồng đang 0đ'
            : ageDays > 25
            ? `Đơn chờ đối soát đã ${ageDays} ngày (>25 ngày)`
            : 'Đơn đã ghi nhận — đang chờ sàn đối soát duyệt',
          explanation: isZeroComm
            ? 'Đơn có giá trị nhưng hoa hồng = 0đ (có thể sản phẩm 0đ hoa hồng hoặc dòng _bonus chưa đồng bộ).'
            : `Đơn ${primaryOrder.orderSn} đang chờ đối soát (${Math.max(0, ageDays)} ngày).`,
          nextAction:
            primaryOrder.platform === 'shopee'
              ? 'Nhập file CSV Shopee mới nhất để cập nhật trạng thái duyệt.'
              : 'Chạy đồng bộ AccessTrade (Pass 2 quét đơn tồn >30 ngày) hoặc kiểm tra Báo cáo chuyển đổi AccessTrade.'
        };
      }
    } else if (!click) {
      diagnosis = {
        code: 'NOT_FOUND',
        severity: 'warn',
        title: 'Không tìm thấy Click hoặc Đơn tương ứng',
        explanation: 'Mã tra soát không tồn tại trong hệ thống.',
        nextAction: 'Kiểm tra lại Click ID hoặc Mã đơn hàng.'
      };
    } else if (!click.userId || click.userCode === 'GUEST') {
      diagnosis = {
        code: 'GUEST_CLICK',
        severity: 'warn',
        title: 'Link được tạo khi chưa đăng nhập (GUEST)',
        explanation: 'Khách dán link ở trạng thái GUEST nên không gắn được mã tài khoản lúc tạo link.',
        nextAction: 'Kiểm tra mục "Chưa gắn khách" trong Quản lý Đơn hàng nếu đơn đã về.'
      };
    } else if (click.hasZeroCommission) {
      diagnosis = {
        code: 'ZERO_COMMISSION_PRODUCT',
        severity: 'warn',
        title: 'Sản phẩm TikTok đã báo hoa hồng 0đ ngay lúc dán link',
        explanation: 'AccessTrade báo sản phẩm này có hoa hồng 0đ tại thời điểm tạo link nên có thể không phát sinh đơn thưởng.',
        nextAction: 'Tư vấn khách kiểm tra nhãn "Sản phẩm này hiện có hoa hồng 0đ" trước khi mua.'
      };
    } else if (!isOpened) {
      diagnosis = {
        code: 'NEVER_OPENED',
        severity: 'info',
        title: 'Khách mới tạo link — CHƯA ghi nhận lượt bấm mở sang sàn',
        explanation: 'Hệ thống ghi nhận khách đã dán link tạo mã hoàn tiền nhưng chưa phát hiện lượt bấm mở sàn (Tầng 2 = 0). Lưu ý: dữ liệu mở sàn chỉ áp dụng cho link tạo từ sau bản nâng cấp Đợt 3.',
        nextAction: 'Hỏi xác nhận xem khách đã thực sự bấm nút "Mở Shopee/TikTok" trên LiLa chưa hay thoát ra mở app tay.'
      };
    } else if (click.isWebView) {
      diagnosis = {
        code: 'OPENED_IN_WEBVIEW_NO_ORDER',
        severity: 'warn',
        title: `Đã bấm mở sàn từ ${click.browser || 'In-App WebView'} nhưng chưa có đơn`,
        explanation: 'Trình duyệt nhúng Zalo/Facebook/Messenger/TikTok rất dễ làm đứt phiên chuyển sang App sàn hoặc khiến khách tự mở app tay làm mất tracking.',
        nextAction: 'Hướng dẫn khách mở LiLa bằng Chrome, Safari hoặc App PWA ngoài màn hình chính.'
      };
    } else {
      diagnosis = {
        code: 'OPENED_NO_ORDER_YET',
        severity: 'info',
        title: 'Đã bấm mở sàn nhưng chưa thấy đơn về LiLa',
        explanation:
          click.platform === 'shopee'
            ? 'Đã mở sàn Shopee thành công. Lưu ý Shopee Production đối soát bằng nhập CSV thủ công (DEC-014); ngoài ra kiểm tra quy tắc Last-Click 7 ngày (Shopee Video/Live/KOL khác) hoặc shop không tham gia Affiliate.'
            : 'Đã mở sàn TikTok thành công. Kiểm tra lại sau 6–48h, kiểm tra Báo cáo chuyển đổi AccessTrade, hoặc khách đã thêm sản phẩm sẵn vào giỏ từ video/live trước khi bấm link LiLa.',
        nextAction:
          click.platform === 'shopee'
            ? 'Tải CSV mới nhất từ Shopee Affiliate Portal và nhập đối soát.'
            : 'Bấm "Đồng bộ AccessTrade" hoặc đối chiếu trực tiếp UTM Source = Click ID trên AccessTrade.'
      };
    }

    return {
      ok: true,
      mode: 'single_click',
      click: click
        ? {
            clickId: click.clickId,
            userCode: owner?.code || click.userCode || 'GUEST',
            userName: owner?.name || (click.userCode === 'GUEST' ? 'Khách chưa đăng nhập' : ''),
            platform: click.platform,
            source: click.source || 'direct_convert',
            usedMethod: click.usedMethod || null,
            originalUrl: click.originalUrl || '',
            cleanUrl: click.cleanUrl || '',
            productId: click.productId || '',
            productName: click.productName || '',
            price: Number(click.price || 0),
            estimatedCashback: Number(click.estimatedCashback || 0),
            hasZeroCommission: Boolean(click.hasZeroCommission),
            deviceType: click.deviceType || null,
            os: click.os || null,
            browser: click.browser || null,
            isWebView: Boolean(click.isWebView),
            isPwa: Boolean(click.isPwa),
            createdAt: click.createdAt || null,
            opened: isOpened,
            firstOpenedAt: click.firstOpenedAt || null,
            lastOpenedAt: click.lastOpenedAt || null,
            openCount: Number(click.openCount || 0),
            handoffMode: click.handoffMode || null,
            appSwitchObserved: Boolean(click.appSwitchObserved)
          }
        : null,
      orders: orderDetails,
      analyticsTrail,
      diagnosis
    };
  };

  // 1. Try exact clickId lookup (supports >30-day PostgreSQL history via forAttribution: true)
  const directClick = await findClickById(q, { forAttribution: true });
  if (directClick) {
    const matchedOrders = orders.filter((o) => o.clickId === directClick.clickId);
    return buildClickDiagnosis(directClick, matchedOrders);
  }

  // 2. Try exact orderSn lookup (case-insensitive)
  const qUpper = q.toUpperCase();
  const matchedOrder = orders.find((o) => String(o.orderSn || '').toUpperCase() === qUpper);
  if (matchedOrder) {
    const linkedClick = matchedOrder.clickId
      ? await findClickById(matchedOrder.clickId, { forAttribution: true })
      : null;
    const allOrders = linkedClick
      ? orders.filter((o) => o.clickId === linkedClick.clickId)
      : [matchedOrder];
    return buildClickDiagnosis(linkedClick, allOrders);
  }

  // 3. Try member userCode or phone lookup -> return recent 20 clicks for quick drill-down
  const normPhone = normalizePhoneNumber(q);
  const member = users.find(
    (u) =>
      !u.isDeleted &&
      ((u.code && String(u.code).toUpperCase() === qUpper) ||
        (normPhone && u.phone && normalizePhoneNumber(u.phone) === normPhone))
  );
  if (member) {
    let memberClicks = [];
    if (pool) {
      const cRes = await pool
        .query(
          `SELECT click_id, platform, source, product_id, product_name, used_method,
                  device_type, os, browser, is_webview, has_zero_commission,
                  first_opened_at, open_count, handoff_mode, created_at
           FROM clicks WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`,
          [member.id]
        )
        .catch(() => ({ rows: [] }));
      memberClicks = (cRes.rows || []).map((r) => ({
        clickId: r.click_id,
        platform: r.platform === 'tiktok' ? 'tiktok' : 'shopee',
        source: r.source || 'direct_convert',
        productId: r.product_id || '',
        productName: r.product_name || '',
        browser: r.browser || '',
        isWebView: Boolean(r.is_webview),
        hasZeroCommission: Boolean(r.has_zero_commission),
        opened: Boolean(r.first_opened_at || Number(r.open_count || 0) > 0),
        openCount: Number(r.open_count || 0),
        handoffMode: r.handoff_mode || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
      }));
    } else {
      memberClicks = (Array.isArray(db.clicks) ? db.clicks : [])
        .filter((c) => c.userId === member.id)
        .sort((a, b) => Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0))
        .slice(0, 20)
        .map((c) => ({
          clickId: c.clickId,
          platform: c.platform === 'tiktok' ? 'tiktok' : 'shopee',
          source: c.source || 'direct_convert',
          productId: c.productId || '',
          productName: c.productName || '',
          browser: c.browser || '',
          isWebView: Boolean(c.isWebView),
          hasZeroCommission: Boolean(c.hasZeroCommission),
          opened: Boolean(c.firstOpenedAt || Number(c.openCount || 0) > 0),
          openCount: Number(c.openCount || 0),
          handoffMode: c.handoffMode || null,
          createdAt: c.createdAt || null
        }));
    }

    const items = memberClicks.map((c) => {
      const linked = orders.filter((o) => o.clickId === c.clickId);
      const topOrd =
        linked.find((o) => o.status === 'approved') ||
        linked.find((o) => o.status === 'pending') ||
        linked[0] ||
        null;
      return {
        ...c,
        ordersCount: linked.length,
        orderSn: topOrd?.orderSn || null,
        orderStatus: topOrd?.status || null
      };
    });
    return {
      ok: true,
      mode: 'member_clicks',
      user: { id: member.id, code: member.code, name: member.name || '' },
      items
    };
  }

  return buildClickDiagnosis(null, []);
}

function clearMemoryAnalytics() {
  memSessions.clear();
  memEvents.clear();
  memDailyRollups.clear();
  recentClickDedup.clear();
  sessionBurstCounter.clear();
  adminReadCache.clear();
}

module.exports = {
  ANALYTICS_RETENTION_DAYS,
  classifyTrafficSource,
  parseUserAgentInfo,
  ingestAnalyticsBatch,
  recordServerAffiliateClick,
  recordServerOutboundClick,
  getAnalyticsOverview,
  getAnalyticsMembers,
  getMemberActivityTimeline,
  getAnalyticsTopProducts,
  getAnalyticsRealtime,
  getAnalyticsFunnel,
  getAffiliateAttributionFunnel,
  diagnoseAffiliateClick,
  getAnalyticsDailyTrend,
  getAnalyticsDeviceBreakdown,
  rollupDailyAnalytics,
  buildAnalyticsCsv,
  pruneOldAnalyticsRecords,
  clearAnalyticsCache,
  withAdminCache,
  ensureAnalyticsSchema,
  clearMemoryAnalytics
};
