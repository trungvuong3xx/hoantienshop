/**
 * Cheap, read-only operational health checks for the Admin dashboard.
 * Pure function over the in-memory state so it can be unit tested without a database.
 */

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

  alerts.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  return alerts;
}

module.exports = { computeSystemHealthAlerts };
