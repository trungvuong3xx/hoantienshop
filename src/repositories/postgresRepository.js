const { mapOrderRow } = require('../services/orderMapper');
const { mapUserRow } = require('../services/userMapper');
const { orderId } = require('../services/orderIdentity');
const logger = require('../utils/logger');
const { sanitizeUserForAdmin, buildPersonalBoostUsageMap, getPgPool } = require('../services/dbService');
const { buildVietQrImageUrl } = require('../utils/securityMiddleware');

/**
 * Escape LIKE wildcards (%, _, \) so user search input is treated literally with ESCAPE '\\'.
 */
function escapeLikePattern(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

/**
 * Normalize pagination parameters (page, limit, offset) safely.
 * Floors fractional inputs and clamps both page & limit to >= 1 to avoid 0/NaN/negative offset.
 */
function normalizePagination({ page = 1, limit = 50, maxLimit = 200, defaultLimit = 50 } = {}) {
  const rawLimit = Number(limit);
  const safeLimit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(maxLimit, Math.max(1, Math.floor(rawLimit)))
      : defaultLimit;
  const rawPage = Number(page);
  const safePage = Number.isFinite(rawPage) && rawPage > 0 ? Math.max(1, Math.floor(rawPage)) : 1;
  const offset = (safePage - 1) * safeLimit;
  return { page: safePage, limit: safeLimit, offset };
}

/**
 * Compute pagination metadata summary.
 */
function buildPaginationMeta(total, page, limit) {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const clampedPage = Math.min(page, totalPages);
  return {
    page: clampedPage,
    limit,
    total,
    totalPages
  };
}

/**
 * Query orders with search, status/platform/user filtering, and server-side pagination.
 * Supports optional SQL query execution when PostgreSQL pool is active and preferSql=true.
 */
function parseDateBoundaryMs(dateStr, endOfDay = false) {
  const s = String(dateStr || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  // Interpret YYYY-MM-DD in Vietnam time (UTC+7)
  const iso = `${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}+07:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

async function queryOrdersPaginated(db, opts = {}) {
  const { page, limit } = normalizePagination(opts);
  const q = String(opts.q || '').trim().toLowerCase();
  const status = String(opts.status || '').trim().toLowerCase();
  const platform = String(opts.platform || '').trim().toLowerCase();
  const userId = opts.userId ? String(opts.userId) : '';
  const userCode = opts.userCode ? String(opts.userCode).toUpperCase() : '';
  const dateFromMs = parseDateBoundaryMs(opts.dateFrom, false);
  const dateToMs = parseDateBoundaryMs(opts.dateTo, true);

  logger.logEnter('queryOrdersPaginated', { page, limit, hasQuery: Boolean(q), status, platform, hasDateRange: Boolean(dateFromMs || dateToMs) });

  const pool = opts.preferSql ? getPgPool() : null;
  if (pool) {
    try {
      const conditions = [];
      const params = [];
      if (userId && userCode) {
        params.push(userId, userCode);
        conditions.push(
          `(user_id = $${params.length - 1} OR (user_id IS NULL AND UPPER(COALESCE(user_code, '')) = UPPER($${params.length})))`
        );
      } else if (userId) {
        params.push(userId);
        conditions.push(`user_id = $${params.length}`);
      } else if (userCode) {
        params.push(userCode);
        conditions.push(`(user_id IS NULL AND UPPER(COALESCE(user_code, '')) = UPPER($${params.length}))`);
      }
      if (status === 'pending') {
        conditions.push(`LOWER(COALESCE(status, 'pending')) NOT IN ('approved', 'cancelled')`);
      } else if (status === 'unassigned') {
        conditions.push(`user_id IS NULL`);
      } else if (status && ['approved', 'cancelled'].includes(status)) {
        params.push(status);
        conditions.push(`LOWER(COALESCE(status, '')) = $${params.length}`);
      }
      if (platform && ['shopee', 'tiktok'].includes(platform)) {
        params.push(platform);
        conditions.push(`platform = $${params.length}`);
      }
      if (dateFromMs !== null) {
        params.push(new Date(dateFromMs).toISOString());
        conditions.push(`created_at >= $${params.length}`);
      }
      if (dateToMs !== null) {
        params.push(new Date(dateToMs).toISOString());
        conditions.push(`created_at <= $${params.length}`);
      }
      if (q) {
        params.push(`%${escapeLikePattern(q)}%`);
        const pIdx = params.length;
        conditions.push(
          `(LOWER(order_sn) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(product_name, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(user_code, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(click_id, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(network_items::text, '')) LIKE $${pIdx} ESCAPE '\\')`
        );
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM orders ${whereClause}`, params);
      const total = Number(countRes.rows[0]?.total || 0);
      const meta = buildPaginationMeta(total, page, limit);
      const offset = (meta.page - 1) * meta.limit;

      const listRes = await pool.query(
        `SELECT * FROM orders ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, meta.limit, offset]
      );
      const items = listRes.rows.map(mapOrderRow);
      logger.logLeave('queryOrdersPaginated', { source: 'postgres', total, returned: items.length });
      return { items, pagination: meta };
    } catch (err) {
      logger.warning('queryOrdersPaginated', 'SQL fallback to in-memory state', { error: err.message });
    }
  }

  let filtered = Array.isArray(db?.orders) ? [...db.orders] : [];

  if (userId || userCode) {
    filtered = filtered.filter(
      (o) =>
        (userId && o.userId === userId) ||
        (!o.userId && userCode && o.userCode && String(o.userCode).toUpperCase() === userCode)
    );
  }
  if (status === 'pending') {
    filtered = filtered.filter((o) => {
      const st = String(o.status || 'pending').toLowerCase();
      return st !== 'approved' && st !== 'cancelled';
    });
  } else if (status === 'unassigned') {
    filtered = filtered.filter((o) => !o.userId);
  } else if (status && ['approved', 'cancelled'].includes(status)) {
    filtered = filtered.filter((o) => String(o.status || '').toLowerCase() === status);
  }
  if (platform && ['shopee', 'tiktok'].includes(platform)) {
    filtered = filtered.filter((o) => String(o.platform || '').toLowerCase() === platform);
  }
  if (dateFromMs !== null) {
    filtered = filtered.filter((o) => {
      const ts = Date.parse(o.createdAt || '');
      return Number.isFinite(ts) && ts >= dateFromMs;
    });
  }
  if (dateToMs !== null) {
    filtered = filtered.filter((o) => {
      const ts = Date.parse(o.createdAt || '');
      return Number.isFinite(ts) && ts <= dateToMs;
    });
  }
  if (q) {
    filtered = filtered.filter((o) => {
      const sn = String(o.orderSn || '').toLowerCase();
      const prod = String(o.productName || '').toLowerCase();
      const code = String(o.userCode || '').toLowerCase();
      const clk = String(o.clickId || '').toLowerCase();
      const itemHit = Array.isArray(o.networkItems) && o.networkItems.some((it) => String(it?.productName || '').toLowerCase().includes(q));
      return sn.includes(q) || prod.includes(q) || code.includes(q) || clk.includes(q) || itemHit;
    });
  }

  filtered.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  const total = filtered.length;
  const pagination = buildPaginationMeta(total, page, limit);
  const offset = (pagination.page - 1) * pagination.limit;
  const items = filtered
    .slice(offset, offset + pagination.limit)
    .map((o) => (o && !o.id ? { ...o, id: orderId(o) } : o));

  logger.logLeave('queryOrdersPaginated', { source: 'memory', total, returned: items.length });
  return { items, pagination };
}

/**
 * Compute status counts (all, pending, approved, cancelled) for admin order filter chips,
 * respecting current search query `q`, `platform`, and date range (ignoring `status` filter).
 */
function computeOrderStatusCounts(db, opts = {}) {
  const q = String(opts.q || '').trim().toLowerCase();
  const platform = String(opts.platform || '').trim().toLowerCase();
  const dateFromMs = parseDateBoundaryMs(opts.dateFrom, false);
  const dateToMs = parseDateBoundaryMs(opts.dateTo, true);
  let list = Array.isArray(db?.orders) ? db.orders : [];

  if (platform && ['shopee', 'tiktok'].includes(platform)) {
    list = list.filter((o) => String(o.platform || '').toLowerCase() === platform);
  }
  if (dateFromMs !== null) {
    list = list.filter((o) => {
      const ts = Date.parse(o.createdAt || '');
      return Number.isFinite(ts) && ts >= dateFromMs;
    });
  }
  if (dateToMs !== null) {
    list = list.filter((o) => {
      const ts = Date.parse(o.createdAt || '');
      return Number.isFinite(ts) && ts <= dateToMs;
    });
  }
  if (q) {
    list = list.filter((o) => {
      const sn = String(o.orderSn || '').toLowerCase();
      const prod = String(o.productName || '').toLowerCase();
      const code = String(o.userCode || '').toLowerCase();
      const clk = String(o.clickId || '').toLowerCase();
      const itemHit = Array.isArray(o.networkItems) && o.networkItems.some((it) => String(it?.productName || '').toLowerCase().includes(q));
      return sn.includes(q) || prod.includes(q) || code.includes(q) || clk.includes(q) || itemHit;
    });
  }

  let pending = 0;
  let approved = 0;
  let cancelled = 0;
  let unassigned = 0;
  for (const o of list) {
    const st = String(o.status || 'pending').toLowerCase();
    if (!o.userId) unassigned += 1;
    if (st === 'approved') approved += 1;
    else if (st === 'cancelled') cancelled += 1;
    else pending += 1;
  }
  return {
    all: list.length,
    pending,
    approved,
    cancelled,
    unassigned
  };
}

/**
 * Query users with search and server-side pagination, sanitizing sensitive fields.
 */
function queryUsersPaginated(db, opts = {}) {
  const { page, limit } = normalizePagination(opts);
  const q = String(opts.q || '').trim().toLowerCase();
  const includeDeleted = Boolean(opts.includeDeleted);

  logger.logEnter('queryUsersPaginated', { page, limit, hasQuery: Boolean(q) });

  let filtered = Array.isArray(db?.users) ? [...db.users] : [];
  if (!includeDeleted) {
    filtered = filtered.filter((u) => !u.isDeleted);
  }
  if (q) {
    filtered = filtered.filter((u) => {
      const code = String(u.code || '').toLowerCase();
      const name = String(u.name || '').toLowerCase();
      const phone = String(u.phone || '').toLowerCase();
      const email = String(u.email || '').toLowerCase();
      return code.includes(q) || name.includes(q) || phone.includes(q) || email.includes(q);
    });
  }

  filtered.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  const total = filtered.length;
  const pagination = buildPaginationMeta(total, page, limit);
  const offset = (pagination.page - 1) * pagination.limit;
  const usageMap = buildPersonalBoostUsageMap(db?.orders || []);
  const items = filtered
    .slice(offset, offset + pagination.limit)
    .map((u) => sanitizeUserForAdmin(u, db?.settings, usageMap));

  logger.logLeave('queryUsersPaginated', { total, returned: items.length });
  return { items, pagination };
}

/**
 * Query withdrawals with search, status filtering, VietQR enrichment, and pagination.
 */
function queryWithdrawalsPaginated(db, opts = {}) {
  const { page, limit } = normalizePagination(opts);
  const q = String(opts.q || '').trim().toLowerCase();
  const status = String(opts.status || '').trim().toLowerCase();
  const userId = opts.userId ? String(opts.userId) : '';

  logger.logEnter('queryWithdrawalsPaginated', { page, limit, hasQuery: Boolean(q), status });

  let filtered = Array.isArray(db?.withdrawals) ? db.withdrawals.filter(w => !w.archivedAt) : [];
  if (userId) {
    filtered = filtered.filter((w) => w.userId === userId);
  }
  if (status && ['pending', 'paid', 'rejected'].includes(status)) {
    filtered = filtered.filter((w) => String(w.status || '').toLowerCase() === status);
  }
  if (q) {
    filtered = filtered.filter((w) => {
      const id = String(w.id || '').toLowerCase();
      const code = String(w.userCode || '').toLowerCase();
      const name = String(w.userName || '').toLowerCase();
      const phone = String(w.userPhone || '').toLowerCase();
      const bank = String(w.bankName || '').toLowerCase();
      const acc = String(w.bankAccount || '').toLowerCase();
      return id.includes(q) || code.includes(q) || name.includes(q) || phone.includes(q) || bank.includes(q) || acc.includes(q);
    });
  }

  filtered.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  const total = filtered.length;
  const pagination = buildPaginationMeta(total, page, limit);
  const offset = (pagination.page - 1) * pagination.limit;
  const items = filtered.slice(offset, offset + pagination.limit).map((w) => ({
    ...w,
    vietQrUrl: buildVietQrImageUrl(
      w.bankName,
      w.bankAccount,
      w.amount,
      w.bankOwner,
      `Hoan tien ${w.userCode}`
    )
  }));

  logger.logLeave('queryWithdrawalsPaginated', { total, returned: items.length });
  return { items, pagination };
}

/**
 * Compute aggregate order counts across statuses (all, pending, approved, cancelled) for a user,
 * optionally scoped to a search query `q` so status filter pills stay accurate across all pages.
 */
async function countUserOrderStatuses(db, opts = {}) {
  const q = String(opts.q || '').trim().toLowerCase();
  const platform = String(opts.platform || '').trim().toLowerCase();
  const userId = opts.userId ? String(opts.userId) : '';
  const userCode = opts.userCode ? String(opts.userCode).toUpperCase() : '';

  logger.logEnter('countUserOrderStatuses', { hasQuery: Boolean(q), platform });

  const pool = opts.preferSql ? getPgPool() : null;
  if (pool && (userId || userCode)) {
    try {
      const conditions = [];
      const params = [];
      if (userId && userCode) {
        params.push(userId, userCode);
        conditions.push(
          `(user_id = $${params.length - 1} OR (user_id IS NULL AND UPPER(COALESCE(user_code, '')) = UPPER($${params.length})))`
        );
      } else if (userId) {
        params.push(userId);
        conditions.push(`user_id = $${params.length}`);
      } else {
        params.push(userCode);
        conditions.push(`(user_id IS NULL AND UPPER(COALESCE(user_code, '')) = UPPER($${params.length}))`);
      }
      if (platform && ['shopee', 'tiktok'].includes(platform)) {
        params.push(platform);
        conditions.push(`platform = $${params.length}`);
      }
      if (q) {
        params.push(`%${escapeLikePattern(q)}%`);
        const pIdx = params.length;
        conditions.push(
          `(LOWER(order_sn) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(product_name, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(user_code, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(click_id, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(network_items::text, '')) LIKE $${pIdx} ESCAPE '\\')`
        );
      }
      const whereClause = `WHERE ${conditions.join(' AND ')}`;
      const res = await pool.query(
        `SELECT LOWER(COALESCE(status, 'pending')) AS norm_status, COUNT(*)::int AS cnt FROM orders ${whereClause} GROUP BY 1`,
        params
      );
      const counts = { all: 0, pending: 0, approved: 0, cancelled: 0 };
      for (const row of res.rows) {
        const cnt = Number(row.cnt || 0);
        counts.all += cnt;
        if (row.norm_status === 'approved') counts.approved += cnt;
        else if (row.norm_status === 'cancelled') counts.cancelled += cnt;
        else counts.pending += cnt;
      }
      logger.logLeave('countUserOrderStatuses', { source: 'postgres', all: counts.all });
      return counts;
    } catch (err) {
      logger.warning('countUserOrderStatuses', 'SQL fallback to in-memory state', { error: err.message });
    }
  }

  const counts = { all: 0, pending: 0, approved: 0, cancelled: 0 };
  const allOrders = Array.isArray(db?.orders) ? db.orders : [];
  for (const o of allOrders) {
    const belongsToUser =
      (userId && o.userId === userId) ||
      (!o.userId && userCode && o.userCode && String(o.userCode).toUpperCase() === userCode);
    if (!belongsToUser) continue;

    if (platform && ['shopee', 'tiktok'].includes(platform)) {
      if (String(o.platform || '').toLowerCase() !== platform) continue;
    }

    if (q) {
      const sn = String(o.orderSn || '').toLowerCase();
      const prod = String(o.productName || '').toLowerCase();
      const code = String(o.userCode || '').toLowerCase();
      const clk = String(o.clickId || '').toLowerCase();
      if (!sn.includes(q) && !prod.includes(q) && !code.includes(q) && !clk.includes(q)) continue;
    }

    counts.all += 1;
    const st = String(o.status || 'pending').toLowerCase();
    if (st === 'approved') counts.approved += 1;
    else if (st === 'cancelled') counts.cancelled += 1;
    else counts.pending += 1;
  }

  logger.logLeave('countUserOrderStatuses', { source: 'memory', all: counts.all });
  return counts;
}

/**
 * Async SQL-first paginated user query with safe LIKE escaping and automatic memory fallback.
 */
async function queryUsersPaginatedSql(db, opts = {}) {
  const { page, limit } = normalizePagination(opts);
  const q = String(opts.q || '').trim().toLowerCase();
  const includeDeleted = Boolean(opts.includeDeleted);
  const pool = opts.preferSql ? getPgPool() : null;
  if (pool) {
    try {
      const conditions = [];
      const params = [];
      if (!includeDeleted) conditions.push('COALESCE(is_deleted, FALSE) = FALSE');
      if (q) {
        params.push(`%${escapeLikePattern(q)}%`);
        const pIdx = params.length;
        conditions.push(
          `(LOWER(COALESCE(code, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(name, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(phone, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(email, '')) LIKE $${pIdx} ESCAPE '\\')`
        );
      }
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM users ${whereClause}`, params);
      const total = Number(countRes.rows[0]?.total || 0);
      const pagination = buildPaginationMeta(total, page, limit);
      const offset = (pagination.page - 1) * pagination.limit;
      const listRes = await pool.query(
        `SELECT * FROM users ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pagination.limit, offset]
      );
      const mappedUsers = listRes.rows.map(mapUserRow);
      const boostUserIds = mappedUsers
        .filter((u) => u?.id && u.personalBoost?.cycleId)
        .map((u) => u.id);
      const usageMap = new Map();
      if (boostUserIds.length > 0) {
        const usageRes = await pool.query(
          `SELECT user_id, personal_boost_cycle_id, COUNT(*)::int AS cnt
           FROM orders
           WHERE user_id = ANY($1::text[])
             AND personal_boost_cycle_id IS NOT NULL
             AND personal_boost_percent > 0
             AND status IN ('pending', 'approved')
             AND NOT COALESCE(claim_rejected, FALSE)
           GROUP BY user_id, personal_boost_cycle_id`,
          [boostUserIds]
        );
        for (const r of usageRes.rows || []) {
          usageMap.set(`${r.user_id}:${r.personal_boost_cycle_id}`, Number(r.cnt || 0));
        }
      }
      return {
        items: mappedUsers.map((u) => sanitizeUserForAdmin(u, db?.settings, usageMap)),
        pagination
      };
    } catch (err) {
      logger.warning('queryUsersPaginatedSql', 'SQL fallback to in-memory state', { error: err.message });
    }
  }
  return queryUsersPaginated(db, opts);
}

function mapWithdrawalRow(row) {
  return {
    id: row.id,
    userId: row.user_id,
    userCode: row.user_code || '',
    userName: row.user_name || '',
    userPhone: row.user_phone || '',
    amount: Math.round(Number(row.amount || 0)),
    method: row.method || 'bank',
    bankName: row.bank_name || '',
    bankAccount: row.bank_account || '',
    bankOwner: row.bank_owner || '',
    status: row.status || 'pending',
    idempotencyKey: row.idempotency_key || null,
    archivedAt: row.archived_at ? new Date(row.archived_at).toISOString() : null,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString(),
    processedAt: row.processed_at ? new Date(row.processed_at).toISOString() : null
  };
}

/**
 * Async SQL-first paginated withdrawal query with VietQR enrichment, safe LIKE escaping, and memory fallback.
 */
async function queryWithdrawalsPaginatedSql(db, opts = {}) {
  const { page, limit } = normalizePagination(opts);
  const q = String(opts.q || '').trim().toLowerCase();
  const status = String(opts.status || '').trim().toLowerCase();
  const userId = opts.userId ? String(opts.userId) : '';
  const pool = opts.preferSql ? getPgPool() : null;
  if (pool) {
    try {
      const conditions = ['archived_at IS NULL'];
      const params = [];
      if (userId) {
        params.push(userId);
        conditions.push(`user_id = $${params.length}`);
      }
      if (status && ['pending', 'paid', 'rejected'].includes(status)) {
        params.push(status);
        conditions.push(`LOWER(COALESCE(status, '')) = $${params.length}`);
      }
      if (q) {
        params.push(`%${escapeLikePattern(q)}%`);
        const pIdx = params.length;
        conditions.push(
          `(LOWER(id) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(user_code, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(user_name, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(user_phone, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(bank_name, '')) LIKE $${pIdx} ESCAPE '\\' OR LOWER(COALESCE(bank_account, '')) LIKE $${pIdx} ESCAPE '\\')`
        );
      }
      const whereClause = `WHERE ${conditions.join(' AND ')}`;
      const countRes = await pool.query(`SELECT COUNT(*)::int AS total FROM withdrawals ${whereClause}`, params);
      const total = Number(countRes.rows[0]?.total || 0);
      const pagination = buildPaginationMeta(total, page, limit);
      const offset = (pagination.page - 1) * pagination.limit;
      const listRes = await pool.query(
        `SELECT * FROM withdrawals ${whereClause} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pagination.limit, offset]
      );
      const items = listRes.rows.map((row) => {
        const w = mapWithdrawalRow(row);
        return {
          ...w,
          vietQrUrl: buildVietQrImageUrl(w.bankName, w.bankAccount, w.amount, w.bankOwner, `Hoan tien ${w.userCode}`)
        };
      });
      return { items, pagination };
    } catch (err) {
      logger.warning('queryWithdrawalsPaginatedSql', 'SQL fallback to in-memory state', { error: err.message });
    }
  }
  return queryWithdrawalsPaginated(db, opts);
}

module.exports = {
  escapeLikePattern,
  normalizePagination,
  queryOrdersPaginated,
  computeOrderStatusCounts,
  countUserOrderStatuses,
  queryUsersPaginated,
  queryUsersPaginatedSql,
  queryWithdrawalsPaginated,
  queryWithdrawalsPaginatedSql
};
