/**
 * Master Test Runner: Comprehensive System Audit & Verification
 * Task 15 (Phần 4 & 6: Kiểm Thử Toàn Diện & Kế Hoạch Phát Hành)
 *
 * Sequentially executes all project test suites in isolated child processes,
 * tracks durations, aggregates pass/fail results, and produces a comprehensive summary.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const TEST_SUITES = [
  'data-preservation.test.js',
  'manual-order-optional-id.test.js',
  'test_runtime_config.js',
  'test_csv_import.js',
  'test_final_remediation.js',
  'test_security_regressions.js',
  'clicks-ttl.test.js',
  'referral_sync.test.js',
  'wallet-ledger.test.js',
  'test_concurrency_lock.js',
  'test_upsert_order.js',
  'test_webhook_security.js',
  'test_shopee_sync_schema.js',
  'test_p1_backend_fixes.js',
  'test_p1_frontend_fixes.js',
  'test_p2_polish.js',
  'zalo.test.js',
  'test_zalo_frontend.js',
  'test_zalo_admin_ui.js',
  'test_zalo_safety_faq.js',
  'test_url_resolver.js',
  'test_audit_round2.js',
  'test_manual_checklist_simulation.js',
  'test_due_diligence_fixes.js',
  'test_phase2_phase3_due_diligence.js',
  'test_mobile_first_and_ux_upgrade.js',
  'test_phase2_cto_upgrades.js',
  'test_phase3_mobile_ux.js',
  'test_phase4_storage_and_security.js',
  'test_phase5_performance_and_retention.js',
  'test_accesstrade_resilience.js',
  'test_stage1_notifications_and_custom_rate.js',
  'test_stage2_vip_and_leaderboard.js',
  'test_security_audit_remediation.js',
  'test_persistent_auth.js',
  'test_mobile_keyboard_popups.js',
  'test_forgot_password.js',
  'test_shiba_companion.js',
  'test_avatar_upload.js',
  'test_session_attribution_guard.js',
  'test_admin_order_assign.js',
  'test_analytics_p0.js',
  'test_loyalty_reward_engine.js',
  'test_tiktok_compare.js',
  'compare/test_affiliate_attribution.js',
  'compare/test_compare_p0_p2.js',
  'compare/test_home_deals.js',
  'test_audit_fixes_2026_11_30.js',
  'test_p0_audit_remediation_2026_12_04.js',
  'test_p1_audit_remediation_2026_12_05.js',
  'test_p2_audit_remediation_2026_12_05.js',
  'test_accesstrade_postback_sync_2026_12_09.js',
  'test_tiktok_drop_optimization_2026_12_09.js',
  'test_dot1_sync_integrity_2026_12_10.js',
  'test_dot2_url_isolation_security_2026_12_10.js',
  'test_dot3_telemetry_funnel_diagnostics_2026_12_10.js',
  'test_personal_boost_policy.js',
  'test_personal_boost.js',
  'test_shopee_multi_item_orders.js'
];

async function runAllTests() {
  const overallStartTime = Date.now();
  console.log('================================================================');
  console.log('     COMPREHENSIVE SYSTEM VERIFICATION & AUDIT TEST RUNNER      ');
  console.log('================================================================');
  console.log(`Found ${TEST_SUITES.length} test suites to execute.\n`);

  const results = [];
  let allPassed = true;

  for (let i = 0; i < TEST_SUITES.length; i++) {
    const suiteName = TEST_SUITES[i];
    const suitePath = path.join(__dirname, suiteName);
    const indexStr = `[${i + 1}/${TEST_SUITES.length}]`;

    console.log(`\n${'='.repeat(64)}`);
    console.log(`${indexStr} RUNNING: tests/${suiteName}`);
    console.log(`${'='.repeat(64)}`);

    const startTime = Date.now();
    const child = spawnSync(process.execPath, [suitePath], {
      stdio: 'inherit',
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => ['PATH', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'NODE_OPTIONS'].includes(key.toUpperCase()))), NODE_ENV: 'test', TEST_DATABASE_URL: '' },
      timeout: 60000
    });
    const duration = Date.now() - startTime;

    const passed = child.status === 0;
    if (!passed) {
      allPassed = false;
    }

    results.push({
      name: suiteName,
      passed,
      exitCode: child.status,
      duration
    });

    console.log(`--> ${suiteName}: ${passed ? 'PASSED ✔' : 'FAILED ✖'} (${duration}ms)`);
  }

  const overallDuration = ((Date.now() - overallStartTime) / 1000).toFixed(2);

  console.log('\n\n================================================================');
  console.log('                 TEST EXECUTION SUMMARY REPORT                  ');
  console.log('================================================================');

  let passedCount = 0;
  let failedCount = 0;

  results.forEach((r, idx) => {
    const num = String(idx + 1).padStart(2, ' ');
    const namePad = r.name.padEnd(38, ' ');
    const status = r.passed ? 'PASS ✔' : `FAIL ✖ (code ${r.exitCode})`;
    const durPad = `${r.duration}ms`.padStart(8, ' ');
    console.log(`${num}. ${namePad} ${status.padEnd(16, ' ')} ${durPad}`);
    if (r.passed) passedCount++;
    else failedCount++;
  });

  console.log('----------------------------------------------------------------');
  console.log(`Total Test Suites: ${TEST_SUITES.length}`);
  console.log(`Passed Suites:     ${passedCount} / ${TEST_SUITES.length} (${((passedCount / TEST_SUITES.length) * 100).toFixed(1)}%)`);
  console.log(`Failed Suites:     ${failedCount}`);
  console.log(`Total Elapsed:     ${overallDuration}s`);
  console.log('================================================================\n');

  if (allPassed) {
    console.log('🎉 ALL SYSTEM AUDIT & REGRESSION TESTS PASSED CLEANLY (100%)!\n');
    process.exit(0);
  } else {
    console.error('❌ SOME TEST SUITES FAILED. PLEASE INSPECT LOGS ABOVE.\n');
    process.exit(1);
  }
}

runAllTests().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
