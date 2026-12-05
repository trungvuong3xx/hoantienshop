const logger = require('../utils/logger');
const { asyncHandler, getAuthUser, requireAdmin } = require('../middleware/auth');
const {
  ensureDbLoaded,
  saveDb,
  withUserLock,
  appendLedgerEntry,
  recalculateUserWallet,
  recordAuditLog,
  getNormalizedLeaderboardSeason
} = require('../services/dbService');
const { createNotification } = require('../services/notificationService');
const {
  REWARD_PRESETS,
  getNormalizedLeaderboardConfigV2,
  estimateBoardBudget,
  previewSeasonSettlement,
  settleSeasonRewards,
  revokeLeaderboardReward,
  listSeasonHistory,
  getPublicSeasonHallOfFame,
  getUserSeasonHistory,
  autoSnapshotEndedSeasons,
  getSeasonRoiReport
} = require('../services/loyalty/rewardEngine');

function registerLoyaltyRoutes(app, deps) {
  const {
    leaderboardLimiter,
    leaderboardCache,
    resolveSeasonWindow,
    computeLeaderboardData
  } = deps;

  // Retired: replaced by the transactional season engine (`/api/admin/leaderboard/seasons/settle`).
  app.post('/api/admin/leaderboard/distribute-rewards', requireAdmin, (req, res) => {
    logger.logEnter('POST /api/admin/leaderboard/distribute-rewards');
    logger.logLeave('POST /api/admin/leaderboard/distribute-rewards', { status: 410, retired: true });
    return res.status(410).json({
      ok: false,
      code: 'ENDPOINT_RETIRED',
      error: 'Chức năng chốt thưởng cũ đã ngừng hoạt động. Vui lòng dùng "Chốt mùa giải" trong Cấu hình Loyalty V2.'
    });
  });

  // Loyalty & Leaderboard Reward V2 APIs (Independent 2-Board Config, Budget Forecast, Preview, Settle, History, Revoke)
  app.get('/api/admin/leaderboard/config-v2', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const configV2 = getNormalizedLeaderboardConfigV2(db.settings);
    return res.json({
      ok: true,
      configV2,
      presets: Object.values(REWARD_PRESETS),
      budgets: {
        spend: estimateBoardBudget(configV2.boards.spend),
        cashback: estimateBoardBudget(configV2.boards.cashback)
      }
    });
  }));

  app.post('/api/admin/leaderboard/config-v2', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const normalized = getNormalizedLeaderboardConfigV2({
      leaderboardConfigV2: req.body?.configV2 || req.body,
      leaderboardRewards: db.settings.leaderboardRewards
    });
    const spendBudget = estimateBoardBudget(normalized.boards.spend);
    const cbBudget = estimateBoardBudget(normalized.boards.cashback);

    if (normalized.boards.spend.enabled && spendBudget.warningLevel === 'exceeded') {
      return res.status(400).json({
        error: `Bảng Đại Gia LiLa có tổng chi phí tối đa (${spendBudget.totalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${spendBudget.budgetLimit.toLocaleString('vi-VN')}đ).`
      });
    }
    if (normalized.boards.cashback.enabled && cbBudget.warningLevel === 'exceeded') {
      return res.status(400).json({
        error: `Bảng Vua Hoàn Tiền có tổng chi phí tối đa (${cbBudget.totalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${cbBudget.budgetLimit.toLocaleString('vi-VN')}đ).`
      });
    }

    db.settings.leaderboardConfigV2 = normalized;
    leaderboardCache.version = -1;
    recordAuditLog(db, {
      adminId: req.adminUser?.id || 'admin',
      adminName: req.adminUser?.name || 'Quản Trị Viên',
      action: 'update_leaderboard_config_v2',
      targetId: 'leaderboardConfigV2',
      details: {
        spendEnabled: normalized.boards.spend.enabled,
        spendBudget: spendBudget.totalWorstCase,
        cashbackEnabled: normalized.boards.cashback.enabled,
        cashbackBudget: cbBudget.totalWorstCase
      }
    });
    await saveDb(db);
    return res.json({
      ok: true,
      configV2: normalized,
      budgets: { spend: spendBudget, cashback: cbBudget }
    });
  }));

  app.post('/api/admin/leaderboard/seasons/preview', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const boardType = String(req.body?.boardType || 'spend').trim().toLowerCase() === 'cashback' ? 'cashback' : 'spend';
    const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
    const boardCfg = cfgV2.boards[boardType];
    const periodParam = String(req.body?.periodMode || boardCfg.periodMode || 'monthly').trim().toLowerCase();
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const seasonWindow = resolveSeasonWindow(seasonCfg, periodParam === 'off' ? 'monthly' : periodParam, Date.now());
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);
    const rankedList = boardType === 'cashback' ? rankedCashback : rankedSpend;

    const preview = await previewSeasonSettlement({ db, boardType, rankedList, seasonWindow });
    return res.json({ ok: true, preview });
  }));

  app.post('/api/admin/leaderboard/seasons/settle', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const boardType = String(req.body?.boardType || 'spend').trim().toLowerCase() === 'cashback' ? 'cashback' : 'spend';
    const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
    const boardCfg = cfgV2.boards[boardType];
    const configuredMode = String(boardCfg.periodMode || 'off').trim().toLowerCase();
    if (!['weekly', 'monthly', 'yearly'].includes(configuredMode)) {
      return res.status(400).json({
        ok: false,
        error: `Bảng "${boardType}" đang tắt chu kỳ chốt thưởng (${configuredMode}). Vui lòng chọn chu kỳ tuần/tháng/năm trước khi chốt thưởng.`
      });
    }
    const requestedModeRaw = req.body?.periodMode !== undefined && req.body?.periodMode !== null
      ? String(req.body.periodMode).trim().toLowerCase()
      : '';
    if (requestedModeRaw && requestedModeRaw !== configuredMode) {
      return res.status(400).json({
        ok: false,
        error: `Chu kỳ chốt thưởng yêu cầu (${requestedModeRaw}) không khớp với cấu hình hiện tại của bảng (${configuredMode}). Vui lòng tải lại bảng cấu hình.`
      });
    }
    const periodParam = configuredMode;
    const seasonCfg = getNormalizedLeaderboardSeason(db.settings);
    const seasonWindow = resolveSeasonWindow(seasonCfg, periodParam, Date.now());
    const { rankedSpend, rankedCashback } = computeLeaderboardData(db, seasonWindow);
    const rankedList = boardType === 'cashback' ? rankedCashback : rankedSpend;
    const excludedUserIds = Array.isArray(req.body?.excludedUserIds) ? req.body.excludedUserIds : [];

    try {
      const result = await settleSeasonRewards({
        db,
        boardType,
        rankedList,
        seasonWindow,
        adminUser: req.adminUser,
        excludedUserIds,
        withUserLock,
        appendLedgerEntry,
        recalculateUserWallet,
        createNotification,
        recordAuditLog,
        saveDb
      });
      leaderboardCache.version = -1;
      return res.json({ ok: true, ...result });
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
      if (status >= 500) {
        logger.error('POST /api/admin/leaderboard/seasons/settle', 'Season settle failed', { error: err?.message });
        return res.status(status).json({ ok: false, error: 'Không thể chốt thưởng mùa giải lúc này. Vui lòng thử lại sau.' });
      }
      return res.status(status).json({ ok: false, error: err.message });
    }
  }));

  app.get('/api/admin/leaderboard/seasons/history', requireAdmin, asyncHandler(async (req, res) => {
    const limit = Number(req.query.limit || 25);
    const data = await listSeasonHistory({ limit });
    return res.json({ ok: true, ...data });
  }));

  app.post('/api/admin/leaderboard/rewards/:id/revoke', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const rewardId = String(req.params.id || '').trim();
    const reason = String(req.body?.reason || 'Điều chỉnh sau đối soát').trim();
    try {
      const result = await revokeLeaderboardReward({
        db,
        rewardId,
        reason,
        adminUser: req.adminUser,
        withUserLock,
        appendLedgerEntry,
        recalculateUserWallet,
        createNotification,
        recordAuditLog,
        saveDb
      });
      leaderboardCache.version = -1;
      return res.json(result);
    } catch (err) {
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 400;
      if (status >= 500) {
        logger.error('POST /api/admin/leaderboard/rewards/:id/revoke', 'Revoke reward failed', { error: err?.message });
        return res.status(status).json({ ok: false, error: 'Không thể thu hồi phần thưởng lúc này. Vui lòng thử lại sau.' });
      }
      return res.status(status).json({ ok: false, error: err.message });
    }
  }));

  app.get('/api/leaderboard/seasons', leaderboardLimiter, asyncHandler(async (req, res) => {
    const limit = Number(req.query.limit || 10);
    const seasons = await getPublicSeasonHallOfFame({ limit });
    return res.json({ ok: true, seasons });
  }));

  app.get('/api/leaderboard/my-history', asyncHandler(async (req, res) => {
    const user = getAuthUser(req);
    if (!user) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
    const db = ensureDbLoaded();
    const limit = Number(req.query.limit || 20);
    const data = await getUserSeasonHistory({ db, userId: user.id, limit });
    return res.json({ ok: true, ...data });
  }));

  app.post('/api/admin/leaderboard/seasons/auto-snapshot', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const result = await autoSnapshotEndedSeasons({
      db,
      computeRankedListForWindow: (dbRef, boardType, prevWin) => {
        const { rankedSpend, rankedCashback } = computeLeaderboardData(dbRef, {
          activePeriod: prevWin.periodMode,
          startMs: prevWin.startMs,
          endMs: prevWin.endMs,
          label: prevWin.label
        });
        return boardType === 'cashback' ? rankedCashback : rankedSpend;
      }
    });
    return res.json({ ok: true, ...result });
  }));

  app.get('/api/admin/leaderboard/roi', requireAdmin, asyncHandler(async (req, res) => {
    const db = ensureDbLoaded();
    const limit = Number(req.query.limit || 12);
    const report = await getSeasonRoiReport({ db, limit });
    return res.json({ ok: true, ...report });
  }));
}

module.exports = { registerLoyaltyRoutes };
