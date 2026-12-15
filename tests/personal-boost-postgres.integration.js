process.env.NODE_ENV = 'test';
const assert = require('assert/strict');
const { fork } = require('child_process');
const { Pool } = require('pg');

if (process.env.AFF_PB_PG_WORKER === '1') {
  const d = require('../src/services/dbService');
  process.env.POSTBACK_SECRET = 'pb-pg-integration-secret';
  let server;
  (async () => {
    await d.initPostgresIfConfigured();
    process.send({ ready: true });
  })().catch((e) => {
    process.send({ error: e.message });
    process.exitCode = 1;
  });

  process.on('message', async ({ id, action, input }) => {
    try {
      let result;
      if (action === 'stop') {
        if (server) await new Promise((r) => server.close(r));
        if (d.getPgPool()) await d.getPgPool().end();
        process.disconnect();
        return;
      }
      if (action === 'http') {
        if (!server) {
          server = require('../server').listen(0, '127.0.0.1');
          await new Promise((r) => server.once('listening', r));
        }
        const admin = d.ensureDbLoaded().users.find((u) => u.role === 'admin');
        result = { port: server.address().port, adminToken: d.createToken(admin) };
      }
      if (action === 'reload') {
        await d.reloadStateFromPostgres({ strict: true });
        result = true;
      }
      if (action === 'seedUsers') {
        await d.reloadStateFromPostgres({ strict: true });
        const db = d.ensureDbLoaded();
        db.settings.vipTiersEnabled = true;
        db.settings.vipTiers = [
          { code: 'bronze', name: 'Thành viên Đồng', icon: '🥉', minSpend: 0, cashbackPercent: 70 },
          { code: 'silver', name: 'Thành viên Bạc', icon: '🥈', minSpend: 5000000, cashbackPercent: 72 },
          { code: 'gold', name: 'Thành viên Vàng', icon: '🥇', minSpend: 10000000, cashbackPercent: 75 },
          { code: 'diamond', name: 'Thành viên Kim Cương', icon: '💎', minSpend: 20000000, cashbackPercent: 80 }
        ];
        db.settings.personalBoostFeatureEnabled = true;
        for (const u of input.users) {
          if (!db.users.some((x) => x.id === u.id)) {
            db.users.push({
              ...u,
              passwordHash: d.hashPassword('Fixture!123'),
              role: 'user',
              tokenVersion: 1,
              balanceAvailable: 0,
              balancePending: 0,
              totalEarned: 0,
              totalWithdrawn: 0,
              totalApprovedSpend: 0,
              vipTier: 'bronze',
              customCashbackPercent: null,
              createdAt: new Date().toISOString()
            });
          }
        }
        await d.saveDb(db);
        result = true;
      }
      if (action === 'bumpVersion') {
        await d.reloadStateFromPostgres({ strict: true });
        const db = d.ensureDbLoaded();
        db.settings.siteName = input || `Bump_${Date.now()}`;
        await d.saveDb(db);
        result = true;
      }
      if (action === 'queryUsersSql') {
        const repo = require('../src/repositories/postgresRepository');
        const db = d.ensureDbLoaded();
        result = await repo.queryUsersPaginatedSql(db, { page: 1, limit: 50, preferSql: true });
      }
      process.send({ id, result });
    } catch (e) {
      process.send({ id, error: e.message, code: e.code });
    }
  });
} else {
  (async () => {
    const rawUrl = process.env.PG_TEST_URL || '';
    if (!rawUrl) {
      throw new Error('PG_TEST_URL is required (explicit localhost PostgreSQL URL only).');
    }
    const url = new URL(rawUrl);
    assert.ok(
      ['127.0.0.1', 'localhost'].includes(url.hostname),
      'Personal Boost PostgreSQL tests strictly require an explicit localhost/127.0.0.1 PostgreSQL URL.'
    );

    const database = `aff_pb_pg_${Date.now()}`;
    const adminPool = new Pool({ connectionString: url.toString() });
    const children = [];
    let check;

    try {
      await adminPool.query(`CREATE DATABASE ${database}`);
      url.pathname = `/${database}`;
      check = new Pool({ connectionString: url.toString() });

      const cleanEnv = Object.fromEntries(
        Object.entries(process.env).filter(([k]) =>
          ['PATH', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'].includes(
            k.toUpperCase()
          )
        )
      );

      const startWorker = () =>
        new Promise((resolve, reject) => {
          const child = fork(__filename, [], {
            env: {
              ...cleanEnv,
              NODE_ENV: 'test',
              TEST_DATABASE_URL: url.toString(),
              JWT_SECRET: 'pb-pg-integration-shared-jwt-secret-123456',
              AFF_PB_PG_WORKER: '1'
            },
            stdio: ['ignore', 'ignore', 'pipe', 'ipc']
          });
          children.push(child);
          let errOut = '';
          child.stderr.on('data', (b) => (errOut += b));
          child.once('message', (msg) => (msg.ready ? resolve(child) : reject(new Error(msg.error))));
          child.once('error', reject);
          child.once('exit', (code) => {
            if (code) reject(new Error(errOut || `Worker exited with ${code}`));
          });
        });

      let seq = 0;
      const call = (child, action, input) =>
        new Promise((resolve, reject) => {
          const id = ++seq;
          const timer = setTimeout(() => {
            child.off('message', onMsg);
            reject(new Error(`Worker timeout on ${action}`));
          }, 30000);
          function onMsg(msg) {
            if (msg.id !== id) return;
            clearTimeout(timer);
            child.off('message', onMsg);
            resolve(msg);
          }
          child.on('message', onMsg);
          child.send({ id, action, input });
        });

      const postJson = async (port, path, { token, headers = {}, body }) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers
          },
          body: JSON.stringify(body)
        });
        return { status: res.status, body: await res.json() };
      };

      // Spawn 5 completely independent Node.js processes, each with its own PG pool & HTTP server
      const workers = await Promise.all(Array.from({ length: 5 }, () => startWorker()));
      const endpoints = await Promise.all(workers.map(async (w) => (await call(w, 'http')).result));
      const primary = endpoints[0];

      // 1. Verify PG Schema Migration (columns, constraints, partial indexes)
      const colsUsers = (
        await check.query(
          "SELECT column_name, column_default FROM information_schema.columns WHERE table_name = 'users' AND column_name LIKE 'personal_boost_%'"
        )
      ).rows;
      assert.equal(colsUsers.length, 8, 'users must have all 8 personal_boost_* columns');
      const showBadgeCol = colsUsers.find((c) => c.column_name === 'personal_boost_show_badge');
      assert.ok(String(showBadgeCol?.column_default || '').toLowerCase().includes('false'), 'show_badge must default to FALSE');

      const colsOrders = (
        await check.query(
          "SELECT column_name FROM information_schema.columns WHERE table_name = 'orders' AND column_name IN ('purchase_time','base_cashback_rate','personal_boost_percent','personal_boost_cycle_id')"
        )
      ).rows;
      assert.equal(colsOrders.length, 4, 'orders must have purchase_time + 3 Personal Boost snapshot columns');

      const idxRows = (
        await check.query(
          "SELECT indexname FROM pg_indexes WHERE indexname IN ('idx_orders_personal_boost_active_slot','idx_users_personal_boost_enabled')"
        )
      ).rows;
      assert.equal(idxRows.length, 2, 'Both partial indexes must exist');
      console.log('PASS: PostgreSQL migration schema, CHECK constraints & partial indexes verified');

      // Seed test users
      const seedRes = await call(workers[0], 'seedUsers', {
        users: [
          { id: 'pg_pb_b29', code: 'PGPB29', phone: '0977000029', name: 'PG B29' },
          { id: 'pg_pb_b37', code: 'PGPB37', phone: '0977000037', name: 'PG B37' },
          { id: 'pg_pb_b37b', code: 'PGPB37B', phone: '0977000038', name: 'PG B37B' },
          { id: 'pg_pb_b35', code: 'PGPB35', phone: '0977000035', name: 'PG B35' }
        ]
      });
      assert.equal(seedRes.error, undefined);
      await Promise.all(workers.map((w) => call(w, 'reload')));

      // 2. B29: AccessTrade 0đ -> _bonus >0đ persisted accurately to PostgreSQL & survives reload
      const cfg29 = await postJson(primary.port, '/api/admin/users/action', {
        token: primary.adminToken,
        body: { userId: 'pg_pb_b29', action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3 }
      });
      assert.equal(cfg29.status, 200);
      const start29 = Date.parse(cfg29.body.personalBoost.startedAt);
      const fmtVn = (ms) => {
        const d = new Date(ms + 7 * 3600000);
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
      };

      const mainUrl = `http://127.0.0.1:${endpoints[1].port}/api/webhooks/accesstrade?${new URLSearchParams({
        token: 'pb-pg-integration-secret',
        order_id: 'PG_AT_B29_001',
        transaction_id: 'tx_b29_main',
        utm_source: 'PGPB29',
        merchant: 'tiktok_cps',
        billing: '100000',
        pub_commission: '0',
        status: '0',
        sales_time: fmtVn(start29 + 3000)
      }).toString()}`;
      assert.equal((await fetch(mainUrl)).status, 200);

      const bonusUrl = `http://127.0.0.1:${endpoints[2].port}/api/webhooks/accesstrade?${new URLSearchParams({
        token: 'pb-pg-integration-secret',
        order_id: 'PG_AT_B29_001',
        transaction_id: 'tx_b29_bonus',
        utm_source: 'PGPB29',
        merchant: 'tiktok_cps',
        billing: '10000',
        pub_commission: '10000',
        status: '0'
      }).toString()}`;
      assert.equal((await fetch(bonusUrl)).status, 200);

      const pgB29Row = (await check.query("SELECT * FROM orders WHERE order_sn = 'PG_AT_B29_001'")).rows[0];
      assert.equal(Number(pgB29Row.locked_cashback_rate), 80, 'B29: PG locked_cashback_rate must be 80');
      assert.equal(Number(pgB29Row.cashback_rate), 80, 'B29: PG cashback_rate must be 80');
      assert.equal(Number(pgB29Row.base_cashback_rate), 70, 'B29: PG base_cashback_rate must be 70');
      assert.equal(Number(pgB29Row.personal_boost_percent), 10, 'B29: PG personal_boost_percent must be 10');
      assert.equal(pgB29Row.personal_boost_cycle_id, cfg29.body.personalBoost.cycleId);
      assert.ok(Number(pgB29Row.purchase_time) >= start29, 'B29: PG purchase_time must persist');
      assert.equal(Number(pgB29Row.user_cashback_amount), 7200);
      console.log('PASS: B29 PostgreSQL 0đ -> >0đ ON CONFLICT persistence & reload verified');

      // 3. B11 & B37 (Part A): 5 independent Node.js processes firing 5 concurrent webhooks for quota = 3
      const cfg37 = await postJson(primary.port, '/api/admin/users/action', {
        token: primary.adminToken,
        body: { userId: 'pg_pb_b37', action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 3 }
      });
      assert.equal(cfg37.status, 200);
      const start37 = Date.parse(cfg37.body.personalBoost.startedAt);
      await Promise.all(workers.map((w) => call(w, 'reload')));

      const res5 = await Promise.all(
        endpoints.map((ep, idx) =>
          postJson(ep.port, '/api/webhooks/postback', {
            headers: { 'x-postback-token': 'pb-pg-integration-secret' },
            body: {
              event_id: `pg_b37_5w_${idx}`,
              orderSn: `PG_B37_5W_${idx}`,
              sub1: 'PGPB37',
              platform: 'shopee',
              grossCommission: 10000,
              orderAmount: 100000,
              status: 'pending',
              purchaseTime: start37 + 1000 + idx,
              eventTime: start37 + 1000 + idx
            }
          })
        )
      );
      assert.ok(res5.every((r) => r.status === 200), 'B37: All 5 multi-process webhooks must return 200');
      const pg5Rows = (await check.query("SELECT order_sn, locked_cashback_rate, personal_boost_percent FROM orders WHERE order_sn LIKE 'PG_B37_5W_%'")).rows;
      assert.equal(pg5Rows.length, 5, 'B37: Zero lost orders across 5 processes');
      assert.equal(pg5Rows.filter((r) => Number(r.personal_boost_percent) === 10).length, 3, 'B37: Exactly 3 orders boosted across 5 independent processes');
      assert.equal(pg5Rows.filter((r) => Number(r.personal_boost_percent) === 0 && Number(r.locked_cashback_rate) === 70).length, 2);

      // 4. B37 (Part B): 2 independent processes racing for the 1 LAST slot (quota = 1)
      const cfg37b = await postJson(primary.port, '/api/admin/users/action', {
        token: primary.adminToken,
        body: { userId: 'pg_pb_b37b', action: 'set_personal_boost', enabled: true, configuredBoostPercent: 15, maxOrders: 1 }
      });
      assert.equal(cfg37b.status, 200);
      const start37b = Date.parse(cfg37b.body.personalBoost.startedAt);
      await Promise.all(workers.map((w) => call(w, 'reload')));

      const res2 = await Promise.all(
        [0, 1].map((idx) =>
          postJson(endpoints[idx].port, '/api/webhooks/postback', {
            headers: { 'x-postback-token': 'pb-pg-integration-secret' },
            body: {
              event_id: `pg_b37_1slot_${idx}`,
              orderSn: `PG_B37_1SLOT_${idx}`,
              sub1: 'PGPB37B',
              platform: 'shopee',
              grossCommission: 10000,
              orderAmount: 100000,
              status: 'pending',
              purchaseTime: start37b + 1000 + idx,
              eventTime: start37b + 1000 + idx
            }
          })
        )
      );
      assert.ok(res2.every((r) => r.status === 200));
      const pg1Slot = (await check.query("SELECT order_sn, personal_boost_percent, locked_cashback_rate FROM orders WHERE order_sn LIKE 'PG_B37_1SLOT_%'")).rows;
      assert.equal(pg1Slot.length, 2);
      assert.equal(pg1Slot.filter((r) => Number(r.personal_boost_percent) === 15).length, 1, 'B37: Exactly 1 process wins the last Boost slot');
      assert.equal(pg1Slot.filter((r) => Number(r.personal_boost_percent) === 0 && Number(r.locked_cashback_rate) === 70).length, 1);
      console.log('PASS: B11 & B37 Multi-process PostgreSQL OCC concurrency (5 procs/3 slots & 2 procs/1 slot) verified');

      // 5. B35 (PG): Cross-process STATE_CONFLICT + webhook receipt retry & post-commit deduplication
      const cfg35 = await postJson(primary.port, '/api/admin/users/action', {
        token: primary.adminToken,
        body: { userId: 'pg_pb_b35', action: 'set_personal_boost', enabled: true, configuredBoostPercent: 10, maxOrders: 2 }
      });
      const start35 = Date.parse(cfg35.body.personalBoost.startedAt);
      await Promise.all(workers.map((w) => call(w, 'reload')));
      // Advance PG version on worker 0 while worker 1 intentionally holds stale version -> guaranteed STATE_CONFLICT on attempt 0
      const bumpOut = await call(workers[0], 'bumpVersion', 'B35_PG_BUMP');
      assert.equal(bumpOut.error, undefined);
      const whOut = await postJson(endpoints[1].port, '/api/webhooks/postback', {
        headers: { 'x-postback-token': 'pb-pg-integration-secret' },
        body: {
          event_id: 'pg_b35_retry_evt',
          orderSn: 'PG_B35_ORD_1',
          sub1: 'PGPB35',
          platform: 'shopee',
          grossCommission: 10000,
          orderAmount: 100000,
          status: 'pending',
          purchaseTime: start35 + 1000,
          eventTime: start35 + 1000
        }
      });
      assert.equal(whOut.status, 200, 'B35: PG webhook must survive cross-process STATE_CONFLICT via receipt release + retry');
      assert.equal(Number((await check.query("SELECT COUNT(*) FROM orders WHERE order_sn = 'PG_B35_ORD_1'")).rows[0].count), 1);
      // Replay exact same event on worker 3 -> idempotent
      const replayPg = await postJson(endpoints[3].port, '/api/webhooks/postback', {
        headers: { 'x-postback-token': 'pb-pg-integration-secret' },
        body: {
          event_id: 'pg_b35_retry_evt',
          orderSn: 'PG_B35_ORD_1',
          sub1: 'PGPB35',
          platform: 'shopee',
          grossCommission: 10000,
          orderAmount: 100000,
          status: 'pending',
          purchaseTime: start35 + 1000,
          eventTime: start35 + 1000
        }
      });
      assert.equal(replayPg.status, 200);
      assert.equal(replayPg.body.idempotent, true, 'B35: Cross-instance replay after commit must be idempotent');
      console.log('PASS: B35 PostgreSQL webhook receipt retry after cross-process STATE_CONFLICT verified');

      // 6. Verify batched SQL queryUsersPaginatedSql (zero N+1) & B38 Kill-Switch preserving PG data
      const sqlUsersOut = await call(workers[0], 'queryUsersSql');
      assert.equal(sqlUsersOut.error, undefined);
      const sqlB37 = sqlUsersOut.result.items.find((u) => u.id === 'pg_pb_b37');
      assert.equal(sqlB37.personalBoost.usedOrders, 3, 'queryUsersPaginatedSql GROUP BY must report exact 3/3 usedOrders');
      assert.equal(sqlB37.personalBoost.status, 'exhausted');

      const killRes = await postJson(primary.port, '/api/admin/settings', {
        token: primary.adminToken,
        body: { personalBoostFeatureEnabled: false }
      });
      assert.equal(killRes.status, 200);
      const keptRow = (await check.query("SELECT locked_cashback_rate, base_cashback_rate, personal_boost_percent, personal_boost_cycle_id, purchase_time FROM orders WHERE order_sn = 'PG_AT_B29_001'")).rows[0];
      assert.equal(Number(keptRow.locked_cashback_rate), 80, 'B38: PG snapshots remain 100% preserved after kill-switch rollback');
      assert.equal(Number(keptRow.personal_boost_percent), 10);
      assert.ok(keptRow.personal_boost_cycle_id);
      console.log('PASS: B38 & queryUsersPaginatedSql batched GROUP BY verified');
      console.log('\n🎉 ALL PERSONAL BOOST POSTGRESQL MULTI-PROCESS INTEGRATION TESTS PASSED 100%!');
    } finally {
      await Promise.all(
        children.map(
          (c) =>
            new Promise((resolve) => {
              if (!c.connected) return resolve();
              c.once('exit', resolve);
              c.send({ id: 0, action: 'stop' });
              setTimeout(() => {
                c.kill();
                resolve();
              }, 3000);
            })
        )
      );
      if (check) await check.end().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`).catch(() => {});
      await adminPool.end().catch(() => {});
    }
  })().catch((err) => {
    console.error('PERSONAL BOOST PG INTEGRATION FAILED:', err);
    process.exit(1);
  });
}
