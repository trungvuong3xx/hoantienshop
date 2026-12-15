const logger = require('../utils/logger');
const { getClientIp } = require('../utils/securityMiddleware');
const { SENSITIVE_SETTING_KEYS } = require('../utils/secretCrypto');
const {
  DEFAULT_ZALO_GROUP_URL,
  isValidZaloGroupUrl,
  normalizeZaloTarget,
  migrateZaloSettings
} = require('../utils/zalo');
const { isPrivateIp } = require('../utils/urlResolver');
const {
  ensureDbLoaded,
  saveDb,
  verifyPasswordAsync,
  hashPasswordAsync,
  createToken,
  createRefreshSession,
  revokeUserSessions,
  recordAuditLog,
  VALID_LEADERBOARD_SEASON_MODES,
  getNormalizedLeaderboardSeason,
  getNormalizedLeaderboardRewards
} = require('../services/dbService');
const { resolveMailConfig } = require('../services/mailService');
const {
  getConfiguredPostbackToken,
  getConfiguredAccessTradeGetToken,
  buildAccessTradePostbackUrl
} = require('../services/webhookSecurityService');
const {
  asyncHandler,
  setAuthCookie,
  setRefreshCookie,
  requireAdmin,
  createAdminRevealLimiter
} = require('../middleware/auth');

function buildSecretFallbacks(db) {
  return {
    postbackToken: getConfiguredPostbackToken(db),
    shopeeAppSecret: process.env.SHOPEE_APP_SECRET || '',
    tiktokAppSecret: process.env.TIKTOK_APP_SECRET || '',
    turnstileSecretKey: process.env.TURNSTILE_SECRET_KEY || '',
    accesstradeApiKey: process.env.ACCESSTRADE_API_KEY || '',
    addlivetagApiKey: process.env.ADDLIVETAG_API_KEY || '',
    resendApiKey: process.env.RESEND_API_KEY || ''
  };
}

function registerAdminSettingsRoutes(app, deps) {
  const { syncState, runAutoSyncAll, leaderboardCache } = deps;
  const adminRevealLimiter = createAdminRevealLimiter();
  const maybeAdminRevealLimiter = (req, res, next) => {
    const revealRequested = Boolean(
      req.query?.reveal === 'true' ||
      req.query?.revealSecrets === 'true' ||
      req.headers['x-reveal-secrets'] === 'true'
    );
    if (!revealRequested) return next();
    return adminRevealLimiter(req, res, next);
  };

  // Reveal raw postback URL on explicit admin request (no-store + audit log)
  app.get('/api/admin/reveal-postback-url', requireAdmin, adminRevealLimiter, asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const db = ensureDbLoaded();
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    const host = req.headers['x-forwarded-host'] || req.headers.host || process.env.APP_HOST || 'hoantiensan.online';
    const postbackToken = getConfiguredAccessTradeGetToken(db);
    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'reveal_secrets',
      targetId: 'postback_url',
      details: { route: '/api/admin/reveal-postback-url', ip: getClientIp(req) }
    });
    await saveDb(db);
    const fullUrl = buildAccessTradePostbackUrl(proto, host, postbackToken);
    return res.json({ postbackUrl: fullUrl });
  }));

  app.post('/api/admin/sync-shopee', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/sync-shopee');
    if (syncState.isAutoSyncInFlight) {
      return res.status(429).json({ error: 'Đồng bộ đang được thực hiện. Vui lòng đợi hoàn tất trước khi thử lại.' });
    }
    syncState.isAutoSyncInFlight = true;
    try {
      const out = await runAutoSyncAll({ requireAtLeastOne: true });
      return res.json(out);
    } catch (err) {
      logger.warning('POST /api/admin/sync-shopee', 'Manual sync failed', { error: err?.message });
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 400;
      const isSafeClientMsg = Boolean(err?.publicMessage || (err?.message && /Chưa cấu hình|không hợp lệ|Vui lòng/i.test(err.message)));
      return res.status(status).json({
        error: isSafeClientMsg
          ? (err.publicMessage || err.message)
          : 'Đồng bộ đơn hàng thất bại. Vui lòng kiểm tra cấu hình kết nối API hoặc thử lại sau.'
      });
    } finally {
      syncState.isAutoSyncInFlight = false;
    }
  }));

  app.get('/api/admin/settings', requireAdmin, maybeAdminRevealLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/settings');
    res.setHeader('Cache-Control', 'no-store');
    const db = ensureDbLoaded();
    migrateZaloSettings(db);
    const isSuperAdmin = req.adminUser?.role === 'admin';
    const revealRequested = Boolean(
      req.query?.reveal === 'true' ||
      req.query?.revealSecrets === 'true' ||
      req.headers['x-reveal-secrets'] === 'true'
    );
    const shouldReveal = isSuperAdmin && revealRequested;
    if (shouldReveal) {
      recordAuditLog(db, {
        adminId: req.adminUser?.id || 'admin',
        adminName: req.adminUser?.name || 'Quản Trị Viên',
        action: 'reveal_secrets',
        targetId: 'settings',
        details: { route: '/api/admin/settings', ip: getClientIp(req) }
      });
      await saveDb(db);
    }

    const safeSettings = { ...db.settings };
    safeSettings.zaloGroupUrl = db.settings.zaloGroupUrl || DEFAULT_ZALO_GROUP_URL;
    safeSettings.zaloWidgetEnabled = db.settings.zaloWidgetEnabled ?? true;
    safeSettings.personalBoostFeatureEnabled = db.settings.personalBoostFeatureEnabled !== false;
    safeSettings.leaderboardSeason = getNormalizedLeaderboardSeason(db.settings);
    safeSettings.leaderboardRewards = getNormalizedLeaderboardRewards(db.settings);
    safeSettings.settingsVersion = Number(db.settings.settingsVersion || 1);
    safeSettings.securityStatus = {
      hasTurnstile: Boolean(process.env.TURNSTILE_SITE_KEY || db.settings.turnstileSiteKey),
      hasSettingsEncryption: Boolean(process.env.SETTINGS_ENCRYPTION_KEY || process.env.JWT_SECRET || process.env.AUTH_SECRET),
      hasEmailOtp: resolveMailConfig(db.settings).enabled,
      role: req.adminUser?.role || 'admin'
    };
    const secretEnvFallbacks = buildSecretFallbacks(db);
    for (const sKey of SENSITIVE_SETTING_KEYS) {
      if (shouldReveal) {
        safeSettings[sKey] = db.settings[sKey] || secretEnvFallbacks[sKey] || '';
      } else {
        safeSettings[sKey] = (db.settings[sKey] || secretEnvFallbacks[sKey]) ? '***' : '';
      }
    }

    const recentSettingsChanges = (Array.isArray(db.auditLogs) ? db.auditLogs : [])
      .filter((a) => a && a.action === 'update_settings')
      .slice(0, 15)
      .map((a) => ({
        id: a.id,
        adminName: a.adminName || 'Quản Trị Viên',
        createdAt: a.createdAt,
        keysUpdated: Array.isArray(a.details?.keysUpdated) ? a.details.keysUpdated : [],
        changes: a.details?.changes && typeof a.details.changes === 'object' ? a.details.changes : null,
        passwordChanged: Boolean(a.details?.passwordChanged)
      }));

    logger.logLeave('GET /api/admin/settings');
    return res.json({ settings: safeSettings, recentSettingsChanges });
  }));

  // Dedicated POST endpoint for revealing masked secrets (MED-14: CSRF-guarded, rate-limited, no-store, audited)
  app.post('/api/admin/settings/reveal-secrets', requireAdmin, adminRevealLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/settings/reveal-secrets');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    if (req.adminUser?.role !== 'admin') {
      return res.status(403).json({ error: 'Chỉ Super Admin mới được phép xem khóa bí mật.' });
    }
    const db = ensureDbLoaded();
    const secretEnvFallbacks = buildSecretFallbacks(db);
    const requestedKeys = Array.isArray(req.body?.keys) && req.body.keys.length > 0
      ? req.body.keys.filter((k) => SENSITIVE_SETTING_KEYS.includes(k))
      : SENSITIVE_SETTING_KEYS;

    const secrets = {};
    for (const sKey of requestedKeys) {
      secrets[sKey] = db.settings[sKey] || secretEnvFallbacks[sKey] || '';
    }

    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'reveal_secrets',
      targetId: 'settings',
      details: {
        route: '/api/admin/settings/reveal-secrets',
        keysCount: requestedKeys.length,
        ip: getClientIp(req)
      }
    });
    await saveDb(db);
    logger.logLeave('POST /api/admin/settings/reveal-secrets', { keysCount: requestedKeys.length });
    return res.json({ ok: true, secrets });
  }));

  app.get('/api/admin/settings/history', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('GET /api/admin/settings/history');
    const db = ensureDbLoaded();
    const limit = Math.min(50, Math.max(1, Number(req.query?.limit || 30)));
    const history = (Array.isArray(db.auditLogs) ? db.auditLogs : [])
      .filter((a) => a && a.action === 'update_settings')
      .slice(0, limit)
      .map((a) => ({
        id: a.id,
        adminName: a.adminName || 'Quản Trị Viên',
        createdAt: a.createdAt,
        keysUpdated: Array.isArray(a.details?.keysUpdated) ? a.details.keysUpdated : [],
        changes: a.details?.changes && typeof a.details.changes === 'object' ? a.details.changes : null,
        passwordChanged: Boolean(a.details?.passwordChanged)
      }));
    logger.logLeave('GET /api/admin/settings/history', { count: history.length });
    return res.json({ history });
  }));

  app.post('/api/admin/settings', requireAdmin, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/admin/settings');
    res.setHeader('Cache-Control', 'no-store');

    const db = ensureDbLoaded();
    const body = req.body || {};

    // Optimistic concurrency guard when client passes expectedSettingsVersion
    const currentVersion = Number(db.settings.settingsVersion || 1);
    if (body.expectedSettingsVersion !== undefined && body.expectedSettingsVersion !== null) {
      const expected = Number(body.expectedSettingsVersion);
      if (Number.isFinite(expected) && expected !== currentVersion) {
        return res.status(409).json({
          error: 'Cấu hình vừa được cập nhật ở phiên/tab khác. Vui lòng tải lại để tránh ghi đè dữ liệu.',
          code: 'SETTINGS_VERSION_CONFLICT',
          currentVersion
        });
      }
    }

    // Snapshot previous values before mutation for accurate audit diff
    const beforeSnapshot = JSON.parse(JSON.stringify(db.settings || {}));

    // Strict allowlist & URL validation before mutating settings (MED-13)
    const ALLOWED_SHOPEE_MODES = new Set(['an_redir', 'openapi']);
    const ALLOWED_TIKTOK_MODES = new Set(['deeplink', 'openapi', 'disabled']);
    const ALLOWED_SHORTENER_PROVIDERS = new Set(['none', 'isgd', 'tinyurl']);

    if (body.siteName !== undefined) {
      const nextSiteName = String(body.siteName || '').trim();
      if (nextSiteName.length > 80) {
        return res.status(400).json({ error: 'Tên hệ thống (siteName) tối đa 80 ký tự.' });
      }
    }
    if (body.shopeeMode !== undefined) {
      const nextShopeeMode = String(body.shopeeMode || '').trim();
      if (!ALLOWED_SHOPEE_MODES.has(nextShopeeMode)) {
        return res.status(400).json({ error: 'Chế độ Shopee (shopeeMode) không hợp lệ. Chỉ chấp nhận: an_redir, openapi.' });
      }
    }
    if (body.tiktokMode !== undefined) {
      const nextTikTokMode = String(body.tiktokMode || '').trim();
      if (!ALLOWED_TIKTOK_MODES.has(nextTikTokMode)) {
        return res.status(400).json({ error: 'Chế độ TikTok (tiktokMode) không hợp lệ. Chỉ chấp nhận: deeplink, openapi, disabled.' });
      }
    }
    if (body.shortenerProvider !== undefined) {
      const nextShortener = String(body.shortenerProvider || '').trim();
      if (!ALLOWED_SHORTENER_PROVIDERS.has(nextShortener)) {
        return res.status(400).json({ error: 'Nhà cung cấp rút gọn link (shortenerProvider) không hợp lệ. Chỉ chấp nhận: none, isgd, tinyurl.' });
      }
    }
    if (body.tiktokDeepLinkTemplate !== undefined) {
      const tpl = String(body.tiktokDeepLinkTemplate || '').trim();
      if (tpl) {
        let validTpl = false;
        if (tpl.length <= 500) {
          try {
            const sample = tpl.replace(/\{(?:base64_url|encoded_url|url|product_id|sub_id)\}/g, 'sample');
            const parsed = new URL(sample);
            const host = parsed.hostname.toLowerCase();
            validTpl =
              parsed.protocol === 'https:' &&
              !parsed.username &&
              !parsed.password &&
              (!parsed.port || parsed.port === '443') &&
              Boolean(host) &&
              host.includes('.') &&
              host !== 'localhost' &&
              !host.endsWith('.local') &&
              !host.endsWith('.internal') &&
              !isPrivateIp(host);
          } catch {
            validTpl = false;
          }
        }
        if (!validTpl) {
          return res.status(400).json({
            error: 'Mẫu DeepLink TikTok (tiktokDeepLinkTemplate) phải là URL HTTPS hợp lệ tới tên miền công khai.'
          });
        }
      }
    }

    const textKeys = [
      'siteName',
      'shopeeMode',
      'shopeeAffiliateId',
      'shopeeAppId',
      'tiktokMode',
      'tiktokAppKey',
      'tiktokDeepLinkTemplate',
      'shortenerProvider',
      'supportZalo',
      'mailFrom'
    ];

    for (const key of textKeys) {
      if (body[key] !== undefined) {
        db.settings[key] = String(body[key] || '').trim();
      }
    }

    if (body.zaloGroupUrl !== undefined) {
      const rawZalo = String(body.zaloGroupUrl || '').trim();
      if (rawZalo) {
        if (!isValidZaloGroupUrl(rawZalo)) {
          return res.status(400).json({ error: 'Đường dẫn nhóm Zalo không hợp lệ. Phải là đường dẫn HTTPS đến zalo.me.' });
        }
        db.settings.zaloGroupUrl = normalizeZaloTarget(rawZalo);
      } else {
        db.settings.zaloGroupUrl = '';
      }
    }

    if (body.zaloWidgetEnabled !== undefined) {
      db.settings.zaloWidgetEnabled = Boolean(body.zaloWidgetEnabled);
    }

    if (body.zaloGroupUrl === undefined) {
      migrateZaloSettings(db);
    }

    // Strict finite numeric validation to prevent NaN contamination
    if (body.cashbackPercent !== undefined) {
      const v = Number(body.cashbackPercent);
      if (!Number.isFinite(v) || v < 1 || v > 100) {
        return res.status(400).json({ error: 'Tỷ lệ hoàn tiền (cashbackPercent) phải là số từ 1% đến 100%.' });
      }
      db.settings.cashbackPercent = Math.round(v);
    }

    if (body.taxDeductPercent !== undefined) {
      const v = Number(body.taxDeductPercent);
      if (!Number.isFinite(v) || v < 0 || v > 50) {
        return res.status(400).json({ error: 'Thuế khấu trừ (taxDeductPercent) phải là số từ 0% đến 50%.' });
      }
      db.settings.taxDeductPercent = Math.round(v);
    }

    if (body.minWithdrawAmount !== undefined) {
      const v = Number(body.minWithdrawAmount);
      if (!Number.isFinite(v) || v < 10000 || v > 100000000) {
        return res.status(400).json({ error: 'Hạn mức rút tiền tối thiểu phải là số từ 10.000đ đến 100.000.000đ.' });
      }
      db.settings.minWithdrawAmount = Math.round(v);
    }

    if (body.referralBonusPercent !== undefined) {
      const v = Number(body.referralBonusPercent);
      if (!Number.isFinite(v) || v < 0 || v > 20) {
        return res.status(400).json({ error: 'Thưởng giới thiệu (referralBonusPercent) phải là số từ 0% đến 20%.' });
      }
      db.settings.referralBonusPercent = Math.round(v);
    }

    if (body.referralBountyAmount !== undefined) {
      const v = Number(body.referralBountyAmount);
      if (!Number.isFinite(v) || v < 0 || v > 1000000) {
        return res.status(400).json({ error: 'Thưởng giới thiệu đơn đầu (referralBountyAmount) phải từ 0đ đến 1.000.000đ.' });
      }
      db.settings.referralBountyAmount = Math.round(v);
    }

    // Only update secret fields if not masked placeholder
    for (const sKey of SENSITIVE_SETTING_KEYS) {
      if (body[sKey] && body[sKey] !== '********' && body[sKey] !== '***' && !String(body[sKey]).startsWith('***')) {
        db.settings[sKey] = String(body[sKey]).trim();
      }
    }

    if (body.vipTiersEnabled !== undefined) {
      db.settings.vipTiersEnabled = Boolean(body.vipTiersEnabled);
    }

    if (body.personalBoostFeatureEnabled !== undefined) {
      db.settings.personalBoostFeatureEnabled = Boolean(body.personalBoostFeatureEnabled);
    }

    if (body.vipTiers !== undefined) {
      if (!Array.isArray(body.vipTiers) || body.vipTiers.length === 0) {
        return res.status(400).json({ error: 'Danh sách bậc VIP không hợp lệ.' });
      }
      const normalized = [];
      const seenCodes = new Set();
      for (let i = 0; i < body.vipTiers.length; i++) {
        const raw = body.vipTiers[i] || {};
        const code = String(raw.code || '').trim().toLowerCase();
        const name = String(raw.name || '').trim();
        const icon = String(raw.icon || '🏅').trim().slice(0, 8);
        const minSpend = Number(raw.minSpend);
        const cashbackPercent = Number(raw.cashbackPercent);
        if (!code || seenCodes.has(code)) {
          return res.status(400).json({ error: `Mã bậc VIP không hợp lệ hoặc bị trùng tại dòng ${i + 1}.` });
        }
        seenCodes.add(code);
        if (!name || name.length > 60) {
          return res.status(400).json({ error: `Tên bậc VIP không hợp lệ tại dòng ${i + 1}.` });
        }
        if (!Number.isFinite(minSpend) || minSpend < 0) {
          return res.status(400).json({ error: `Ngưỡng chi tiêu không hợp lệ tại bậc ${name}.` });
        }
        if (!Number.isFinite(cashbackPercent) || cashbackPercent < 0 || cashbackPercent > 100) {
          return res.status(400).json({ error: `Tỷ lệ % hoàn tiền phải từ 0 đến 100 tại bậc ${name}.` });
        }
        normalized.push({
          code,
          name,
          icon,
          minSpend: Math.round(minSpend),
          cashbackPercent: Math.round(cashbackPercent * 100) / 100
        });
      }
      normalized.sort((a, b) => a.minSpend - b.minSpend);
      for (let i = 1; i < normalized.length; i++) {
        if (normalized[i].minSpend <= normalized[i - 1].minSpend) {
          return res.status(400).json({ error: 'Ngưỡng chi tiêu giữa các bậc VIP phải tăng dần và không trùng nhau.' });
        }
      }
      db.settings.vipTiers = normalized;
    }

    if (body.leaderboardSeason && typeof body.leaderboardSeason === 'object') {
      const rawMode = String(body.leaderboardSeason.mode || 'all_time').trim().toLowerCase();
      if (!VALID_LEADERBOARD_SEASON_MODES.includes(rawMode)) {
        return res.status(400).json({ error: 'Chế độ mùa giải BXH không hợp lệ (chỉ hỗ trợ all_time, weekly, monthly, yearly).' });
      }
      db.settings.leaderboardSeason = {
        mode: rawMode,
        seasonName: String(body.leaderboardSeason.seasonName || '').trim().slice(0, 60),
        showAllTimeTab: body.leaderboardSeason.showAllTimeTab !== false
      };
      leaderboardCache.version = -1;
    }

    if (body.leaderboardRewards && typeof body.leaderboardRewards === 'object') {
      db.settings.leaderboardRewards = getNormalizedLeaderboardRewards({
        leaderboardRewards: body.leaderboardRewards
      });
      leaderboardCache.version = -1;
    }

    let adminPasswordChangedUser = null;
    if (body.newAdminPassword) {
      const cleanNewPass = String(body.newAdminPassword).trim();
      if (cleanNewPass.length < 6) {
        return res.status(400).json({ error: 'Mật khẩu mới phải có ít nhất 6 ký tự.' });
      }
      const adminUser = req.adminUser || db.users.find((u) => u.role === 'admin');
      if (!adminUser) {
        return res.status(400).json({ error: 'Không tìm thấy tài khoản quản trị viên.' });
      }
      if (!body.currentPassword || !(await verifyPasswordAsync(body.currentPassword, adminUser.passwordHash))) {
        return res.status(400).json({ error: 'Mật khẩu hiện tại không đúng hoặc chưa được cung cấp.' });
      }
      adminUser.passwordHash = await hashPasswordAsync(cleanNewPass);
      adminPasswordChangedUser = adminUser;
    }

    // Compute real before -> after diff (masking all sensitive keys)
    const sensitiveSet = new Set(SENSITIVE_SETTING_KEYS);
    const changes = {};
    const candidateKeys = Object.keys(body).filter(
      (k) => k !== 'currentPassword' && k !== 'newAdminPassword' && k !== 'expectedSettingsVersion'
    );
    for (const k of candidateKeys) {
      const prevVal = beforeSnapshot[k];
      const nextVal = db.settings[k];
      if (JSON.stringify(prevVal) !== JSON.stringify(nextVal)) {
        if (sensitiveSet.has(k)) {
          changes[k] = { from: prevVal ? '***' : '(trống)', to: nextVal ? '*** (đã cập nhật)' : '(trống)' };
        } else {
          changes[k] = { from: prevVal ?? null, to: nextVal ?? null };
        }
      }
    }
    const changedKeys = Object.keys(changes);
    if (changedKeys.length > 0 || adminPasswordChangedUser) {
      db.settings.settingsVersion = currentVersion + 1;
    }

    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'update_settings',
      targetId: 'settings',
      details: {
        keysUpdated: changedKeys.length > 0 ? changedKeys : candidateKeys,
        changes,
        passwordChanged: Boolean(adminPasswordChangedUser)
      }
    });

    await saveDb(db);
    if (adminPasswordChangedUser) {
      await revokeUserSessions(adminPasswordChangedUser.id);
      const freshAdmin = ensureDbLoaded().users.find((u) => u.id === adminPasswordChangedUser.id) || adminPasswordChangedUser;
      const freshToken = createToken(freshAdmin);
      const freshRefresh = await createRefreshSession(freshAdmin, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, freshToken, freshRefresh.policy.accessTtlSec);
      setRefreshCookie(res, freshRefresh.rawRefreshToken, freshRefresh.policy.idleTtlSec);
    }
    logger.logLeave('POST /api/admin/settings', { changedCount: changedKeys.length, version: db.settings.settingsVersion });
    return res.json({
      status: 'ok',
      settingsVersion: Number(db.settings.settingsVersion || currentVersion),
      changesCount: changedKeys.length
    });
  }));
}

module.exports = { registerAdminSettingsRoutes };
