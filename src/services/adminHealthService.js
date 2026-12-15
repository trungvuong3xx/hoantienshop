/**
 * Cheap, read-only operational health checks for the Admin dashboard.
 * Pure function over the in-memory state so it can be unit tested without a database.
 */

const {
  normalizePersonalBoostConfig,
  buildPersonalBoostUsageMap
} = require('./personalBoostPolicy');

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVERITY_ORDER = { critical: 0, warning: 1, info: 2 };

function computeSystemHealthAlerts(db, nowMs = Date.now()) {
  const alerts = [];
  const users = Array.isArray(db?.users) ? db.users : [];
  const orders = Array.isArray(db?.orders) ? db.orders : [];
  const ledger = Array.isArray(db?.ledger) ? db.ledger : [];
  const withdrawals = Array.isArray(db?.withdrawals) ? db.withdrawals : [];
  const settings = db?.settings || {};

  const ledgerSumByUser = new Map();
  for (const entry of ledger) {
    const amount = Number(entry.amount);
    if (!entry.userId || !Number.isFinite(amount)) continue;
    ledgerSumByUser.set(entry.userId, (ledgerSumByUser.get(entry.userId) || 0) + amount);
  }

  let negativeWallets = 0;
  let ledgerMismatches = 0;
  for (const user of users) {
    const sum = Math.round(ledgerSumByUser.get(user.id) || 0);
    if (sum < 0) negativeWallets += 1;
    if (sum !== Math.round(Number(user.balanceAvailable || 0))) ledgerMismatches += 1;
  }
  if (ledgerMismatches > 0) {
    alerts.push({
      code: 'LEDGER_MISMATCH',
      severity: 'critical',
      count: ledgerMismatches,
      title: 'Số dư ví lệch với Sổ cái',
      detail: `${ledgerMismatches} tài khoản có số dư khả dụng khác tổng Sổ cái. Cần đối soát trước khi duyệt rút tiền.`
    });
  }
  if (negativeWallets > 0) {
    alerts.push({
      code: 'NEGATIVE_WALLET',
      severity: 'warning',
      count: negativeWallets,
      title: 'Có ví đang âm',
      detail: `${negativeWallets} tài khoản có số dư âm do đơn bị hoàn/hủy sau khi đã rút. Hệ thống sẽ cấn trừ vào đơn tiếp theo.`
    });
  }

  const staleUnassigned = orders.filter((o) => {
    if (o.userId) return false;
    const status = String(o.status || 'pending').toLowerCase();
    if (status === 'cancelled') return false;
    const created = Date.parse(o.createdAt || '');
    return Number.isFinite(created) && nowMs - created > 2 * DAY_MS;
  }).length;
  if (staleUnassigned > 0) {
    alerts.push({
      code: 'UNASSIGNED_ORDERS',
      severity: 'warning',
      count: staleUnassigned,
      title: 'Đơn chưa gắn khách quá 48 giờ',
      detail: `${staleUnassigned} đơn chưa rõ khách. Dùng bộ lọc "Chưa gắn khách" để gắn thành viên trước khi đơn được duyệt.`
    });
  }

  const staleWithdrawals = withdrawals.filter((w) => {
    if (w.archivedAt || w.status !== 'pending') return false;
    const created = Date.parse(w.createdAt || '');
    return Number.isFinite(created) && nowMs - created > 3 * DAY_MS;
  }).length;
  if (staleWithdrawals > 0) {
    alerts.push({
      code: 'STALE_WITHDRAWALS',
      severity: 'warning',
      count: staleWithdrawals,
      title: 'Lệnh rút chờ quá 3 ngày',
      detail: `${staleWithdrawals} lệnh rút tiền đang chờ xử lý quá 3 ngày.`
    });
  }

  const syncFailures = Number(settings.syncFailureCount || 0);
  if (syncFailures >= 3) {
    alerts.push({
      code: 'SYNC_FAILING',
      severity: 'critical',
      count: syncFailures,
      title: 'Đồng bộ đơn tự động thất bại liên tiếp',
      detail: `Đã lỗi ${syncFailures} lần liên tiếp. Kiểm tra API Key Shopee/AccessTrade; đơn mới có thể chưa được ghi nhận.`
    });
  }

  // P3-2 Alert 1: SYNC_STALE (> 8 hours since lastAutoSyncAt when auto-sync has been running)
  const lastSyncMs = Date.parse(settings.lastAutoSyncAt || '');
  const HOUR_MS = 60 * 60 * 1000;
  if (Number.isFinite(lastSyncMs) && nowMs - lastSyncMs > 8 * HOUR_MS) {
    const staleHours = Math.floor((nowMs - lastSyncMs) / HOUR_MS);
    alerts.push({
      code: 'SYNC_STALE',
      severity: 'warning',
      count: staleHours,
      title: 'Cron đồng bộ đơn quá 8 giờ chưa chạy',
      detail: `Lần đồng bộ tự động gần nhất cách đây ${staleHours} giờ. Kiểm tra GitHub Actions / Vercel Cron để tránh trễ đơn TikTok.`
    });
  }

  // P3-2 Alert 2: PENDING_AGING_OUT_OF_WINDOW (pending orders > 25 days old)
  let agingPendingShopee = 0;
  let agingPendingTikTok = 0;
  for (const o of orders) {
    if (String(o.status || 'pending').toLowerCase() !== 'pending') continue;
    const created = Date.parse(o.createdAt || '');
    if (Number.isFinite(created) && nowMs - created > 25 * DAY_MS) {
      if (o.platform === 'tiktok') agingPendingTikTok += 1;
      else agingPendingShopee += 1;
    }
  }
  const agingPendingTotal = agingPendingShopee + agingPendingTikTok;
  if (agingPendingTotal > 0) {
    const breakdown = [
      agingPendingTikTok > 0 ? `TikTok: ${agingPendingTikTok}` : '',
      agingPendingShopee > 0 ? `Shopee: ${agingPendingShopee}` : ''
    ]
      .filter(Boolean)
      .join(' · ');
    alerts.push({
      code: 'PENDING_AGING_OUT_OF_WINDOW',
      severity: 'warning',
      count: agingPendingTotal,
      title: 'Đơn chờ đối soát quá 25 ngày',
      detail: `${agingPendingTotal} đơn đang chờ duyệt > 25 ngày (${breakdown}). Kiểm tra quét bù đơn tồn AccessTrade hoặc nhập CSV đối soát Shopee.`
    });
  }

  // P3-2 Alert 3: ZERO_COMMISSION_ANOMALY (pending/approved orders with orderAmount > 0 and grossCommission === 0 > 24h)
  const zeroCommAnomalies = orders.filter((o) => {
    const st = String(o.status || 'pending').toLowerCase();
    if (st === 'cancelled') return false;
    const amt = Number(o.orderAmount || 0);
    const gross = Number(o.grossCommission || 0);
    if (amt <= 0 || gross > 0) return false;
    const created = Date.parse(o.createdAt || '');
    return Number.isFinite(created) && nowMs - created > DAY_MS;
  }).length;
  if (zeroCommAnomalies > 0) {
    alerts.push({
      code: 'ZERO_COMMISSION_ANOMALY',
      severity: 'warning',
      count: zeroCommAnomalies,
      title: 'Đơn có giá trị nhưng hoa hồng 0đ quá 24 giờ',
      detail: `${zeroCommAnomalies} đơn (pending/approved) có giá trị đơn > 0đ nhưng hoa hồng đang 0đ quá 24h. Nên kiểm tra đối soát lại với báo cáo sàn.`
    });
  }

  // P3-2 Alert 4: CLICK_TO_ORDER_DROP_ANOMALY (rolling 7d vs 8-30d baseline when sufficient sample size)
  const clicks = Array.isArray(db?.clicks) ? db.clicks : [];
  if (clicks.length >= 30) {
    const d7Start = nowMs - 7 * DAY_MS;
    const d30Start = nowMs - 30 * DAY_MS;
    const dropPlatforms = [];
    for (const plat of ['shopee', 'tiktok']) {
      let recentClicks = 0;
      let baseClicks = 0;
      let recentOpened = 0;
      let baseOpened = 0;
      for (const c of clicks) {
        if ((c.platform === 'tiktok' ? 'tiktok' : 'shopee') !== plat) continue;
        const ts = Date.parse(c.createdAt || '');
        if (!Number.isFinite(ts) || ts < d30Start || ts > nowMs) continue;
        const isOpened = Boolean(c.firstOpenedAt || Number(c.openCount || 0) > 0);
        if (ts >= d7Start) {
          recentClicks += 1;
          if (isOpened) recentOpened += 1;
        } else {
          baseClicks += 1;
          if (isOpened) baseOpened += 1;
        }
      }
      if (baseClicks < 20 || recentClicks < 10) continue;

      let recentOrders = 0;
      let baseOrders = 0;
      for (const o of orders) {
        if ((o.platform === 'tiktok' ? 'tiktok' : 'shopee') !== plat) continue;
        const ts = Date.parse(o.createdAt || '');
        if (!Number.isFinite(ts) || ts < d30Start || ts > nowMs) continue;
        if (ts >= d7Start) recentOrders += 1;
        else baseOrders += 1;
      }

      const baseOrderRate = baseOrders / baseClicks;
      const recentOrderRate = recentOrders / recentClicks;
      const baseOpenRate = baseOpened / baseClicks;
      const recentOpenRate = recentOpened / recentClicks;
      const orderDropped = baseOrderRate >= 0.05 && recentOrderRate < baseOrderRate * 0.5;
      const openDropped = baseOpenRate >= 0.2 && recentOpenRate < baseOpenRate * 0.5;
      if (orderDropped || openDropped) {
        const label = plat === 'tiktok' ? 'TikTok' : 'Shopee';
        dropPlatforms.push(
          orderDropped
            ? `${label} (Đơn/Link 7 ngày: ${(recentOrderRate * 100).toFixed(1)}% vs nền ${(baseOrderRate * 100).toFixed(1)}%)`
            : `${label} (Tỷ lệ mở sàn 7 ngày: ${(recentOpenRate * 100).toFixed(1)}% vs nền ${(baseOpenRate * 100).toFixed(1)}%)`
        );
      }
    }
    if (dropPlatforms.length > 0) {
      alerts.push({
        code: 'CLICK_TO_ORDER_DROP_ANOMALY',
        severity: 'warning',
        count: dropPlatforms.length,
        title: 'Bất thường tụt tỷ lệ mở sàn / phát sinh đơn (7 ngày vs 30 ngày)',
        detail: `Phát hiện sụt giảm >50% so với nền 30 ngày ở: ${dropPlatforms.join('; ')}. Mở tab Truy vết đơn & Phễu 5 tầng để kiểm tra theo OS/WebView.`
      });
    }
  }

  // Alert 10: PERSONAL_BOOST_OVERFLOW (cycle usedOrders > maxOrders, e.g. cancelled order resurrected)
  const boostUsageMap = buildPersonalBoostUsageMap(orders);
  const overflowMembers = [];
  for (const user of users) {
    if (!user || user.isDeleted || !user.id) continue;
    const cfg = normalizePersonalBoostConfig(user);
    if (!cfg.cycleId || cfg.maxOrders === null) continue;
    const used = Number(boostUsageMap.get(`${user.id}:${cfg.cycleId}`) || 0);
    if (used > cfg.maxOrders) {
      overflowMembers.push(`${user.code || user.id} (${used}/${cfg.maxOrders})`);
    }
  }
  if (overflowMembers.length > 0) {
    alerts.push({
      code: 'PERSONAL_BOOST_OVERFLOW',
      severity: 'warning',
      count: overflowMembers.length,
      title: 'Ưu đãi Boost riêng vượt hạn mức lượt (Overflow)',
      detail: `${overflowMembers.length} thành viên vượt số lượt Boost (do khôi phục đơn đã hủy): ${overflowMembers.slice(0, 5).join(', ')}. Hệ thống đã tự dừng cấp thêm lượt cho tới khi quota trở lại hợp lệ.`
    });
  }

  alerts.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return alerts;
}

module.exports = { computeSystemHealthAlerts };
