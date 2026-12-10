const logger = require('../utils/logger');
const { createRateLimiter } = require('../utils/securityMiddleware');
const { asyncHandler, getAuthUser, requireAdmin } = require('../middleware/auth');
const {
  ingestAnalyticsBatch,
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
  buildAnalyticsCsv,
  clearAnalyticsCache
} = require('../services/analytics/analyticsService');
const {
  upsertPlatformClickSnapshot,
  listPlatformClickSnapshots
} = require('../services/dbService');

function registerAnalyticsRoutes(app) {
  const analyticsCollectLimiter = createRateLimiter({
    windowMs: 60000,
    max: 60,
    keyPrefix: 'analytics_collect',
    failClosed: false
  });

  app.post('/api/analytics/collect', analyticsCollectLimiter, asyncHandler(async (req, res) => {
    try {
      const { session, events } = req.body || {};
      const authUser = getAuthUser(req);
      const out = await ingestAnalyticsBatch({
        session: session && typeof session === 'object' ? session : {},
        events: Array.isArray(events) ? events : [],
        authUser,
        ip: req.ip || '',
        userAgent: req.headers['user-agent'] || '',
        fromClientCollect: true
      });
      return res.json({ ok: true, accepted: out.accepted });
    } catch (err) {
      logger.warning('POST /api/analytics/collect', 'Analytics collect failed (non-fatal)', { error: err?.message });
      return res.status(200).json({ ok: false, accepted: 0 });
    }
  }));

  app.get('/api/admin/analytics/overview', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '7';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsOverview({ range, source, device });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/members', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const sortBy = typeof req.query.sort === 'string' ? req.query.sort.trim() : 'clicks';
    const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 20);
    const data = await getAnalyticsMembers({ range, source, device, sortBy, search, page, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/members/:userId/timeline', requireAdmin, asyncHandler(async (req, res) => {
    const userId = String(req.params.userId || '').trim();
    if (!userId) return res.status(400).json({ ok: false, error: 'Thiếu userId.' });
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : '';
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 25);
    const data = await getMemberActivityTimeline({ userId, range, platform, page, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/products', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : '';
    const limit = Number(req.query.limit || 20);
    const data = await getAnalyticsTopProducts({ range, source, device, platform, limit });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/realtime', requireAdmin, asyncHandler(async (req, res) => {
    const filter = typeof req.query.filter === 'string' ? req.query.filter.trim() : 'all';
    const data = await getAnalyticsRealtime({ filter });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/funnel', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsFunnel({ range, source, device });
    return res.json({ ok: true, ...data });
  }));

  // Đợt 3 (P3-1): Independent 5-stage Shopee vs TikTok attribution funnel
  app.get('/api/admin/analytics/attribution-funnel', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAffiliateAttributionFunnel({ range, device });
    return res.json({ ok: true, ...data });
  }));

  // Đợt 3 (P3-3): Manual daily platform click report reconciliation (Tầng 3: Shopee Portal / AccessTrade Click-Traffic)
  app.get('/api/admin/analytics/platform-clicks', requireAdmin, asyncHandler(async (req, res) => {
    const platform = typeof req.query.platform === 'string' ? req.query.platform.trim() : '';
    const startDate = typeof req.query.startDate === 'string' ? req.query.startDate.trim() : null;
    const endDate = typeof req.query.endDate === 'string' ? req.query.endDate.trim() : null;
    const items = await listPlatformClickSnapshots({ startDate, endDate, platform });
    return res.json({ ok: true, items });
  }));

  app.post('/api/admin/analytics/platform-clicks', requireAdmin, asyncHandler(async (req, res) => {
    try {
      const { dayVn, platform, platformClicks, sourceNote } = req.body || {};
      const saved = await upsertPlatformClickSnapshot({
        dayVn,
        platform,
        platformClicks,
        sourceNote,
        updatedBy: req.adminUser?.name || req.adminUser?.code || 'Admin'
      });
      clearAnalyticsCache();
      return res.json({ ok: true, item: saved });
    } catch (err) {
      return res.status(400).json({ ok: false, error: err?.message || 'Dữ liệu đối chiếu click sàn không hợp lệ.' });
    }
  }));

  // Đợt 3 (P3-2): Click Diagnostics Inspector ("Tra soát 1 Click / 1 Đơn / 1 Thành viên")
  app.get('/api/admin/clicks/diagnose', requireAdmin, asyncHandler(async (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const data = await diagnoseAffiliateClick({ query });
    if (!data.ok) {
      return res.status(400).json(data);
    }
    return res.json(data);
  }));

  app.get('/api/admin/analytics/trend', requireAdmin, asyncHandler(async (req, res) => {
    const rawRange = typeof req.query.range === 'string' ? req.query.range.trim() : '7';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsDailyTrend({ range: rawRange, source, device });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/devices', requireAdmin, asyncHandler(async (req, res) => {
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '7';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const data = await getAnalyticsDeviceBreakdown({ range, source, device });
    return res.json({ ok: true, ...data });
  }));

  app.get('/api/admin/analytics/export.csv', requireAdmin, asyncHandler(async (req, res) => {
    const type = req.query.type === 'products' ? 'products' : 'members';
    const range = typeof req.query.range === 'string' ? req.query.range.trim() : '30';
    const source = typeof req.query.source === 'string' ? req.query.source.trim() : '';
    const device = typeof req.query.device === 'string' ? req.query.device.trim() : '';
    const csv = await buildAnalyticsCsv({ type, range, source, device });
    const dayTag = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="lila-analytics-${type}-${dayTag}.csv"`);
    return res.send(csv);
  }));
}

module.exports = { registerAnalyticsRoutes };
