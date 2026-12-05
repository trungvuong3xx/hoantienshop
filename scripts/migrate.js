#!/usr/bin/env node
/**
 * scripts/migrate.js
 *
 * Standalone idempotent PostgreSQL migration runner (`npm run db:migrate`).
 * Applies core schema, hot indexes, Analytics schema, and Loyalty V2 schema
 * cleanly outside the Serverless cold-start request path (HIGH-06 / P1-01 & P1-02).
 */

const { getPgPool, runPostgresMigrations, CURRENT_SCHEMA_VERSION } = require('../src/services/dbService');
const { ensureAnalyticsSchema } = require('../src/services/analytics/analyticsService');
const { ensureLoyaltySchema } = require('../src/services/loyalty/rewardEngine');

async function main() {
  const pool = getPgPool();
  if (!pool) {
    console.error('❌ DATABASE_URL / POSTGRES_URL chưa được cấu hình. Không thể chạy migration PostgreSQL.');
    process.exit(1);
  }

  console.log(`🔄 Đang chạy PostgreSQL migrations (target: ${CURRENT_SCHEMA_VERSION})...`);
  const coreRes = await runPostgresMigrations(pool);
  console.log(`✅ Core schema & indexes: ${coreRes.applied ? 'APPLIED' : 'ALREADY UP-TO-DATE'} (${coreRes.version})`);

  if (typeof ensureAnalyticsSchema === 'function') {
    await ensureAnalyticsSchema(pool);
    console.log('✅ Analytics 2.0 schema & indexes: READY');
  }
  if (typeof ensureLoyaltySchema === 'function') {
    await ensureLoyaltySchema(pool);
    console.log('✅ Loyalty V2 schema & indexes: READY');
  }

  await pool.end();
  console.log('🎉 Hoàn tất migration PostgreSQL!');
}

main().catch((err) => {
  console.error('❌ Migration thất bại:', err.message);
  process.exit(1);
});
