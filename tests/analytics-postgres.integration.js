/**
 * PostgreSQL Integration Test for LiLa Analytics 2.0 & P1-02 Hot Indexes
 *
 * Requires PG_TEST_URL pointing to a dedicated local/CI PostgreSQL instance
 * with permission to CREATE/DROP temporary test databases.
 */
process.env.NODE_ENV = 'test';
const assert = require('assert/strict');
const { fork } = require('child_process');
const { Pool } = require('pg');

if (process.env.AFF_AN_PG_WORKER === '1') {
  (async () => {
    const dbService = require('../src/services/dbService');
    const analytics = require('../src/services/analytics/analyticsService');

    await dbService.initPostgresIfConfigured();
    const pool = dbService.getPgPool();
    assert(pool, 'PG pool must be active');
    await analytics.ensureAnalyticsSchema(pool);

    // 1. Verify P1-02 hot indexes exist & 4 duplicate indexes were dropped
    const idxRes = await pool.query(`
      SELECT indexname FROM pg_indexes WHERE schemaname = 'public'
    `);
    const idxSet = new Set(idxRes.rows.map((r) => r.indexname));
    for (const expectedIdx of [
      'idx_user_sessions_prev_token_hash',
      'idx_orders_click_id',
      'idx_audit_logs_created_at',
      'idx_audit_logs_action_created',
      'idx_clicks_user_created',
      'idx_notification_reads_user_id',
      'idx_withdrawals_active_status_created',
      'idx_webhook_receipts_created_at',
      'idx_pwd_reset_expires_at',
      'idx_as_started_at',
      'idx_ae_visitor_id'
    ]) {
      assert(idxSet.has(expectedIdx), `Missing required P1-02 index: ${expectedIdx}`);
    }
    for (const droppedIdx of ['idx_users_phone', 'idx_ledger_user_id', 'idx_orders_user_id', 'idx_withdrawals_user_id']) {
      assert(!idxSet.has(droppedIdx), `Duplicate index should be dropped: ${droppedIdx}`);
    }

    // 2. Seed test users (65 members for >50 CSV test + multi-order click attribution test)
    const now = new Date();
    for (let i = 1; i <= 65; i++) {
      const uid = `usr_an_${i}`;
      const sid = `sess_an_${i}`;
      const vid = `vis_an_${i}`;
      await pool.query(
        `INSERT INTO users (id, code, name, phone, password_hash, role)
         VALUES ($1, $2, $3, $4, 'scrypt$00$00', 'user')
         ON CONFLICT (id) DO NOTHING`,
        [uid, `ANUSER${i}`, `Member ${i}`, `0901000${String(i).padStart(3, '0')}`]
      );
      await pool.query(
        `INSERT INTO analytics_sessions (session_id, visitor_id, user_id, traffic_source, device_type, is_bot, page_views, click_count, started_at, last_seen_at)
         VALUES ($1, $2, $3, 'facebook', 'mobile', FALSE, 2, 1, $4, $4)`,
        [sid, vid, uid, now]
      );
      await pool.query(
        `INSERT INTO analytics_events (event_id, session_id, visitor_id, user_id, event_type, platform, product_id, product_name, click_id, is_valid, created_at)
         VALUES ($1, $2, $3, $4, 'product_click', 'shopee', $5, $6, $7, TRUE, $8)`,
        [`ev_csv_${i}`, sid, vid, uid, `prod_${i}`, `Product ${i}`, `clk_csv_${i}`, now]
      );
    }

    // 3. Anti-multiplication CTE test (HIGH-08):
    //    2 events ('product_click' + 'affiliate_click') sharing click_id = 'clk_multi'
    //    AND 2 approved orders (10,000đ + 20,000đ) sharing click_id = 'clk_multi'
    const multiUid = 'usr_an_1';
    const multiSid = 'sess_an_1';
    const multiVid = 'vis_an_1';
    await pool.query(
      `INSERT INTO analytics_events (event_id, session_id, visitor_id, user_id, event_type, platform, product_id, product_name, click_id, is_valid, created_at)
       VALUES
         ('ev_multi_1', $1, $2, $3, 'product_click', 'shopee', 'prod_multi', 'Multi Order Item', 'clk_multi', TRUE, $4),
         ('ev_multi_2', $1, $2, $3, 'affiliate_click', 'shopee', 'prod_multi', 'Multi Order Item', 'clk_multi', TRUE, $4)`,
      [multiSid, multiVid, multiUid, now]
    );
    await pool.query(
      `INSERT INTO orders (order_sn, platform, click_id, user_id, user_code, order_amount, gross_commission, net_commission, user_cashback_amount, admin_share_amount, status, created_at)
       VALUES
         ('SN_MULTI_1', 'shopee', 'clk_multi', $1, 'ANUSER1', 100000, 15000, 14000, 10000, 4000, 'approved', $2),
         ('SN_MULTI_2', 'shopee', 'clk_multi', $1, 'ANUSER1', 200000, 30000, 28000, 20000, 8000, 'approved', $2)`,
      [multiUid, now]
    );

    analytics.clearAnalyticsCache();
    const overview = await analytics.getAnalyticsOverview({ range: '7d', source: 'facebook' });
    const fbRow = overview.sources.find((s) => s.source === 'facebook');
    assert(fbRow, 'facebook source row must exist');
    assert.strictEqual(fbRow.clicks, 67, '65 csv clicks + 2 multi clicks = 67 (must NOT multiply by 2 orders)');
    assert.strictEqual(fbRow.orders, 2, 'must count 2 distinct orders');
    assert.strictEqual(fbRow.approvedCashback, 30000, 'approvedCashback must be 10k + 20k = 30,000 (NOT 60,000)');

    const members = await analytics.getAnalyticsMembers({ range: '7d', search: '0901000001', limit: 20 });
    assert.strictEqual(members.items.length, 1);
    assert.strictEqual(members.items[0].userCode, 'ANUSER1');
    assert.strictEqual(members.items[0].totalClicks, 3, 'ANUSER1 has 1 csv click + 2 multi clicks = 3');
    assert.strictEqual(members.items[0].ordersCount, 2);
    assert.strictEqual(members.items[0].approvedCashback, 30000, 'member approvedCashback must NOT double-count');

    const timeline = await analytics.getMemberActivityTimeline({ userId: multiUid, range: '7d', limit: 20 });
    assert.strictEqual(timeline.total, 3, 'Timeline total must equal 3 events (NOT multiplied by 2 orders)');
    assert.strictEqual(timeline.timeline.length, 3);

    const topProds = await analytics.getAnalyticsTopProducts({ range: '7d', limit: 20 });
    const multiProd = topProds.items.find((p) => p.productId === 'prod_multi');
    assert(multiProd, 'prod_multi must exist');
    assert.strictEqual(multiProd.validClicks, 2, 'prod_multi validClicks must be 2 (NOT 4)');
    assert.strictEqual(multiProd.ordersCount, 2);

    const funnel = await analytics.getAnalyticsFunnel({ range: '7d' });
    const affStep = funnel.funnels.find((f) => f.id === 'affiliate');
    const attrOrdersStep = affStep.steps.find((s) => s.key === 'attributed_orders');
    assert.strictEqual(attrOrdersStep.value, 2);

    // 4. CSV export > 50 rows (MED-19)
    const csv = await analytics.buildAnalyticsCsv({ type: 'members', range: '7d' });
    const csvLines = csv.trim().split(/\r?\n/);
    assert.strictEqual(csvLines.length, 66, 'CSV must include 1 header + all 65 members (not truncated at 50)');

    // 5. Rollup 00:00 Asia/Ho_Chi_Minh anchor + bot filter + affiliate_link_created + multi-dim (HIGH-07)
    const vnOffsetMs = 7 * 3600 * 1000;
    const vnNow = new Date(Date.now() + vnOffsetMs);
    const tMinus3StartUtcMs = Date.UTC(vnNow.getUTCFullYear(), vnNow.getUTCMonth(), vnNow.getUTCDate() - 3) - vnOffsetMs;
    const morning02Vn = new Date(tMinus3StartUtcMs + 2 * 3600 * 1000);
    const afternoon15Vn = new Date(tMinus3StartUtcMs + 15 * 3600 * 1000);

    await pool.query(
      `INSERT INTO analytics_sessions (session_id, visitor_id, user_id, traffic_source, device_type, is_bot, started_at, last_seen_at)
       VALUES
         ('sess_t3_human', 'vis_t3_h', NULL, 'zalo', 'desktop', FALSE, $1, $2),
         ('sess_t3_bot', 'vis_t3_b', NULL, 'direct', 'desktop', TRUE, $1, $2)`,
      [morning02Vn, afternoon15Vn]
    );
    await pool.query(
      `INSERT INTO analytics_events (event_id, session_id, visitor_id, event_type, is_valid, created_at)
       VALUES
         ('ev_t3_am', 'sess_t3_human', 'vis_t3_h', 'affiliate_link_created', TRUE, $1),
         ('ev_t3_pm', 'sess_t3_human', 'vis_t3_h', 'product_click', TRUE, $2),
         ('ev_t3_bot', 'sess_t3_bot', 'vis_t3_b', 'product_click', TRUE, $2)`,
      [morning02Vn, afternoon15Vn]
    );

    const rollRes = await analytics.rollupDailyAnalytics(3);
    assert(rollRes.rolledUp >= 1 && rollRes.sourceRows >= 1 && rollRes.deviceRows >= 1, 'Rollup must populate overview, source, and device rows');

    const t3DayStr = new Date(tMinus3StartUtcMs + vnOffsetMs).toISOString().slice(0, 10);
    const t3Row = await pool.query(
      `SELECT visitors, valid_clicks, affiliate_clicks
       FROM analytics_daily_rollups
       WHERE day_vn = $1::date AND dimension_type = 'overview' AND dimension_key = 'all'`,
      [t3DayStr]
    );
    assert.strictEqual(t3Row.rows.length, 1, 'T-3 rollup row must exist');
    assert.strictEqual(t3Row.rows[0].visitors, 1, 'Bot must be excluded from T-3 visitors');
    assert.strictEqual(t3Row.rows[0].valid_clicks, 2, 'T-3 must capture BOTH 02:00 VN and 15:00 VN clicks');
    assert.strictEqual(t3Row.rows[0].affiliate_clicks, 1, 'T-3 must count affiliate_link_created');

    const t3Zalo = await pool.query(
      `SELECT valid_clicks FROM analytics_daily_rollups WHERE day_vn = $1::date AND dimension_type = 'source' AND dimension_key = 'zalo'`,
      [t3DayStr]
    );
    assert.strictEqual(t3Zalo.rows[0]?.valid_clicks, 2, 'Multi-dim source=zalo rollup must preserve T-3 clicks');

    await pool.end();
    console.log('PASS: Analytics 2.0 PostgreSQL integration (anti-multiplication CTEs, 00:00 VN rollup, >50 CSV, hot indexes)');
  })().catch((err) => {
    console.error('FAIL:', err);
    process.exit(1);
  });
} else {
  (async () => {
    const baseUrl = process.env.PG_TEST_URL;
    if (!baseUrl) {
      console.log('SKIP: Set PG_TEST_URL to run PostgreSQL Analytics integration tests.');
      return;
    }
    const dbName = `lila_an_test_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const adminPool = new Pool({ connectionString: baseUrl });
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const u = new URL(baseUrl);
    u.pathname = `/${dbName}`;
    try {
      await new Promise((resolve, reject) => {
        const child = fork(__filename, [], {
          env: { ...process.env, NODE_ENV: 'test', TEST_DATABASE_URL: u.toString(), AFF_AN_PG_WORKER: '1' }
        });
        child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Worker exited with ${code}`))));
      });
    } finally {
      await adminPool.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName]
      ).catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}"`).catch(() => {});
      await adminPool.end();
    }
  })().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
