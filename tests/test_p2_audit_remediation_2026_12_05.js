/**
 * Regression test suite for Ultimate Full Project Audit — Gói P2 (2026-12-05).
 * Covers P2-01 (DB/precision/parity), P2-02 (modular routes/security/crypto/logging/mail),
 * P2-03 (frontend bundle split, offline QR, A11y, manifest, PWA v85, ESLint),
 * and P2-04 (shared env loader, VietQR sanitization, ops scripts).
 */
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = '';
process.env.CRON_SECRET = 'p2-test-cron-secret-value-123456';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const dbService = require('../src/services/dbService');
const pgRepo = require('../src/repositories/postgresRepository');
const clickManager = require('../src/utils/clickManager');
const orderIdentity = require('../src/services/orderIdentity');
const { isValidZaloGroupUrl } = require('../src/utils/zalo');
const logger = require('../src/utils/logger');
const secretCrypto = require('../src/utils/secretCrypto');
const mailService = require('../src/services/mailService');
const circuitBreaker = require('../src/services/compare/circuitBreaker');
const notificationService = require('../src/services/notificationService');
const { buildVietQrImageUrl } = require('../src/utils/securityMiddleware');
const { parseEnvFile } = require('../src/utils/loadEnv');
const { buildSslConfig } = require('../scripts/rotate-settings-key');
const app = require('../server');

async function run() {
  console.log('=== STARTING P2 AUDIT REMEDIATION VERIFICATION (2026-12-05) ===');

  // ------------------------------------------------------------------
  // 1. P2-01: Precision, Parity, Pagination, Orphan Notes & Referrer
  // ------------------------------------------------------------------
  // 1a. Basis-point math eliminates IEEE-754 drift & enforces 1e12 ceiling
  const splitExact = dbService.calculateCommissionSplit(1000, 1.15, 0);
  assert.equal(splitExact.userCashbackAmount, 12, '1000 * 1.15% must round half-up to 12 VND (not 11)');
  assert.throws(() => dbService.calculateCommissionSplit(1e20, 70, 10), /Hoa hồng không hợp lệ/);

  // 1b. resolveUserCashbackRate prefers spend-derived tier over stale user.vipTier
  const testSettings = {
    vipTiersEnabled: true,
    cashbackPercent: 70,
    vipTiers: [
      { code: 'bronze', name: 'Đồng', minSpend: 0, cashbackPercent: 70 },
      { code: 'silver', name: 'Bạc', minSpend: 5000000, cashbackPercent: 73 },
      { code: 'gold', name: 'Vàng', minSpend: 10000000, cashbackPercent: 76 }
    ]
  };
  assert.equal(
    dbService.resolveUserCashbackRate({ vipTier: 'gold', totalApprovedSpend: 0 }, testSettings),
    70,
    'Stale user.vipTier must not override spend-derived bronze tier'
  );
  assert.equal(
    dbService.resolveUserCashbackRate({ vipTier: 'bronze', totalApprovedSpend: 12000000 }, testSettings),
    76,
    'Spend-derived gold tier must take priority over stale bronze vipTier'
  );

  // 1c. normalizePagination floors fractional inputs & prevents 0/negative offset/NaN
  const pag = pgRepo.normalizePagination({ page: 0.1, limit: 0.1 });
  assert.deepEqual(pag, { page: 1, limit: 1, offset: 0 });
  assert.equal(pgRepo.escapeLikePattern('100%_test\\x'), '100\\%\\_test\\\\x');
  assert.equal(typeof pgRepo.queryUsersPaginatedSql, 'function');
  assert.equal(typeof pgRepo.queryWithdrawalsPaginatedSql, 'function');

  // 1d. orderIdentity.legacyOrderSn handles null/undefined safely
  assert.equal(orderIdentity.ledgerOrderKey({ refId: null, userId: 'u1' }, { settings: {} }), null);
  assert.equal(orderIdentity.ledgerOrderKey({ refId: undefined, userId: 'u1' }, { settings: {} }), null);

  // 1e. zalo.js rejects CRLF / ASCII control characters
  assert.equal(isValidZaloGroupUrl('https://zalo.me/g/validgroup123'), true);
  assert.equal(isValidZaloGroupUrl('https://zalo.me/g/abc\r\nX-Injected: 1'), false);
  assert.equal(isValidZaloGroupUrl('https://zalo.me/g/abc\tdef'), false);

  // 1f. clickManager preserves source, dealGroup, productName
  const clicksArr = [];
  clickManager.addClickRecord(clicksArr, {
    clickId: 'clk_p2_fields',
    userId: 'usr_1',
    userCode: 'U1234',
    platform: 'shopee',
    source: 'home_deal_shelf',
    dealGroup: 'flash_sale',
    productName: 'Tai nghe Bluetooth Chính Hãng',
    affiliateUrl: 'https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct-i.1.2'
  });
  assert.equal(clicksArr[0].source, 'home_deal_shelf');
  assert.equal(clicksArr[0].dealGroup, 'flash_sale');
  assert.equal(clicksArr[0].productName, 'Tai nghe Bluetooth Chính Hãng');

  // 1g. recalculateUserWallet: clean orphan orderSn note, orphan ref_bounty revocation, deferred tier listener
  const db = dbService.ensureDbLoaded();
  const ts = Date.now();
  const uOrphan = {
    id: `usr_p2_orph_${ts}`,
    code: `P2O${ts.toString().slice(-4)}`,
    name: 'Orphan Check',
    phone: `0981${ts.toString().slice(-6)}`,
    role: 'user',
    tokenVersion: 1,
    passwordHash: dbService.hashPassword('Pass!1234'),
    vipTier: 'bronze',
    totalApprovedSpend: 0,
    createdAt: new Date().toISOString()
  };
  const uRef = {
    id: `usr_p2_ref_${ts}`,
    code: `P2R${ts.toString().slice(-4)}`,
    name: 'Referee Unlinked',
    phone: `0982${ts.toString().slice(-6)}`,
    role: 'user',
    referredBy: uOrphan.code,
    tokenVersion: 1,
    passwordHash: dbService.hashPassword('Pass!1234'),
    createdAt: new Date().toISOString()
  };
  db.users.push(uOrphan, uRef);
  const ordKey = orderIdentity.orderKey({ platform: 'shopee', orderSn: `SN_ORPHAN_${ts}` });
  dbService.appendLedgerEntry(
    uOrphan.id,
    'order_cashback',
    15000,
    orderIdentity.orderLedgerRef(ordKey, uOrphan.id, 1),
    'Seed approved credit'
  );
  // Seed referral bounty then unlink referee
  dbService.appendLedgerEntry(uOrphan.id, 'referral_bonus', 10000, `ref_bounty_${uRef.id}`, 'Seed bounty');
  uRef.referredBy = null;
  // Also add negative pending order cashback to confirm Math.max(0, ...) clamping
  db.orders.push({
    id: `ord_p2_neg_${ts}`,
    orderSn: `SN_NEG_${ts}`,
    platform: 'shopee',
    userId: uOrphan.id,
    userCode: uOrphan.code,
    status: 'pending',
    userCashbackAmount: -5000,
    createdAt: new Date().toISOString()
  });

  dbService.recalculateUserWallet(uOrphan.id, { persist: false });
  const revNoteEntry = db.ledger.find(
    (e) => e.userId === uOrphan.id && e.type === 'order_revocation' && e.note.includes(`#SN_ORPHAN_${ts}`)
  );
  assert.ok(revNoteEntry, 'Orphan order revocation note must format clean #orderSn without raw JSON brackets');
  assert.ok(!revNoteEntry.note.includes('["shopee"'), 'Orphan note must not include raw JSON array key');

  const bountyRevoked = db.ledger.filter(
    (e) => e.userId === uOrphan.id && e.refId && e.refId.startsWith(`ref_bounty_`)
  );
  const netBounty = bountyRevoked.reduce((s, e) => s + Number(e.amount || 0), 0);
  assert.equal(netBounty, 0, 'Orphaned ref_bounty must be revoked when referee is unlinked');
  assert.equal(uOrphan.balancePending, 0, 'Negative pending cashback must be clamped to 0');

  // Deferred tierUpgradeListener inside stateContext: must NOT fire before saveDb() commits
  await dbService.saveDb(db);
  const tierEvents = [];
  dbService.setTierUpgradeListener((u, tier) => tierEvents.push({ userId: u.id, tier: tier.code }));
  await dbService.runWithStateContext(async () => {
    const ctxDb = dbService.ensureDbLoaded();
    ctxDb.orders.push({
      id: `ord_p2_tier_${ts}`,
      orderSn: `SN_TIER_${ts}`,
      platform: 'shopee',
      userId: uOrphan.id,
      userCode: uOrphan.code,
      status: 'approved',
      orderAmount: 6000000,
      userCashbackAmount: 50000,
      createdAt: new Date().toISOString()
    });
    dbService.recalculateUserWallet(uOrphan.id, { persist: false });
    assert.equal(tierEvents.length, 0, 'tierUpgradeListener must be deferred until after saveDb() commits');
    await dbService.saveDb(ctxDb);
    assert.equal(tierEvents.length, 1, 'tierUpgradeListener must fire once after saveDb() commits');
    assert.equal(tierEvents[0].tier, 'gold');
  });
  dbService.setTierUpgradeListener(null);
  console.log('PASS [P2-01]: Precision, parity, pagination, orphan cleanup & post-commit tier listener verified.');

  // ------------------------------------------------------------------
  // 2. P2-02: Logging, Crypto V2 AAD, Legacy Password Wrap, Mail, Circuit & Modular Routes
  // ------------------------------------------------------------------
  // 2a. Logger scrubbing (query params, URI credentials, CRLF, BigInt, circular, Error)
  let logBuf = '';
  const origConsoleLog = console.log;
  console.log = (m) => { logBuf += String(m) + '\n'; };
  try {
    const circ = { name: 'loop' };
    circ.self = circ;
    logger.log('p2LogTest', 'Line1\r\nFakeLogLine', {
      url: 'https://user:superpass@example.com/hook?token=SECRET_TOK_99&ok=1',
      big: 12345678901234567890n,
      circ,
      errObj: new Error('Boom\nSecondLine')
    });
  } finally {
    console.log = origConsoleLog;
  }
  assert.ok(!logBuf.includes('SECRET_TOK_99'), 'Logger must redact sensitive query params');
  assert.ok(!logBuf.includes('superpass'), 'Logger must redact embedded URI credentials');
  assert.equal(logBuf.trim().split('\n').length, 1, 'Logger must strip CR/LF to prevent log forging');
  assert.ok(logBuf.includes('12345678901234567890n'), 'Logger must safely serialize BigInt');
  assert.ok(logBuf.includes('[CIRCULAR]'), 'Logger must handle circular objects without throwing');

  // 2b. secretCrypto enc:v2 AAD field-swap resistance + enc:v1 backward compat + KEY_PREV fallback + fail-closed encrypt
  const keyA = secretCrypto.deriveSettingsAesKey('key-alpha-32-bytes-minimum-test!!');
  const keyB = secretCrypto.deriveSettingsAesKey('key-beta-32-bytes-minimum-test!!!');
  const encObj = secretCrypto.encryptSettingsObject(
    { shopeeAppSecret: 'sp_secret_1', postbackToken: 'pb_tok_2' },
    'key-alpha-32-bytes-minimum-test!!'
  );
  assert.ok(encObj.shopeeAppSecret.startsWith('enc:v2:'));
  assert.ok(encObj.postbackToken.startsWith('enc:v2:'));
  // Field-swap attack: copying postbackToken ciphertext into shopeeAppSecret must fail AAD auth!
  assert.throws(
    () => secretCrypto.decryptSettingsObject({ shopeeAppSecret: encObj.postbackToken }, 'key-alpha-32-bytes-minimum-test!!'),
    { code: 'SETTINGS_DECRYPT_FAILED' }
  );
  // Key rotation fallback with SETTINGS_ENCRYPTION_KEY_PREV
  const decRotated = secretCrypto.decryptSettingsObject(
    encObj,
    'key-beta-32-bytes-minimum-test!!!',
    'key-alpha-32-bytes-minimum-test!!'
  );
  assert.equal(decRotated.shopeeAppSecret, 'sp_secret_1');
  assert.equal(decRotated.postbackToken, 'pb_tok_2');
  // Backward compatibility with legacy enc:v1: ciphertext
  const iv = crypto.randomBytes(12);
  const v1Cipher = crypto.createCipheriv('aes-256-gcm', keyA, iv);
  const v1Enc = Buffer.concat([v1Cipher.update('legacy_v1_val', 'utf8'), v1Cipher.final()]);
  const v1Payload = `enc:v1:${iv.toString('base64url')}:${v1Cipher.getAuthTag().toString('base64url')}:${v1Enc.toString('base64url')}`;
  assert.equal(secretCrypto.decryptSecretValue(v1Payload, keyA, 'postbackToken'), 'legacy_v1_val');
  // Fail-closed encrypt when key is missing
  assert.throws(
    () => secretCrypto.encryptSecretValue('must_not_leak', null),
    { code: 'SETTINGS_ENCRYPT_FAILED' }
  );
  assert.throws(
    () => secretCrypto.encryptSettingsObject({ postbackToken: 'must_not_leak' }, ''),
    { code: 'SETTINGS_ENCRYPT_FAILED' }
  );
  assert.ok(keyB.length === 32);

  // 2c. Legacy SHA-256 password hash wrapping (scrypt-sha256$)
  const legacySha = crypto.createHash('sha256').update('LegacyPass!99_hoantienshop_salt').digest('hex');
  assert.equal(dbService.isLegacySha256Hash(legacySha), true);
  const wrapped = dbService.wrapLegacySha256Hash(legacySha);
  assert.ok(wrapped.startsWith('scrypt-sha256$'));
  assert.equal(dbService.verifyPassword('LegacyPass!99', wrapped), true);
  assert.equal(dbService.verifyPassword('WrongPass!99', wrapped), false);
  assert.equal(await dbService.verifyPasswordAsync('LegacyPass!99', wrapped), true);
  assert.equal(await dbService.verifyPasswordAsync('WrongPass!99', wrapped), false);

  // 2d. Mail service omits OTP code from email Subject line
  let sentMail = null;
  mailService.setMailTransportOverride(async (payload) => { sentMail = payload; });
  await mailService.sendPasswordResetOtpEmail({
    to: 'otp-subject@example.com',
    userName: 'Test User',
    otpCode: '849201',
    settings: {}
  });
  mailService.setMailTransportOverride(null);
  assert.ok(sentMail && !sentMail.subject.includes('849201'), 'Email subject must not expose OTP code');
  assert.ok(sentMail.html.includes('849201') && sentMail.text.includes('849201'), 'Email body must still include OTP');

  // 2e. Circuit breaker allows strictly ONE probe in half_open
  circuitBreaker.resetCircuitBreakers();
  for (let i = 0; i < 3; i++) {
    circuitBreaker.recordFailure('p2_provider', { failureThreshold: 3 });
  }
  assert.equal(circuitBreaker.getCircuitState('p2_provider'), 'open');
  assert.equal(circuitBreaker.canExecute('p2_provider', { openDurationMs: 60000 }), false);
  // Open window elapsed -> exactly one probe allowed
  assert.equal(circuitBreaker.canExecute('p2_provider', { openDurationMs: 0 }), true);
  assert.equal(circuitBreaker.getCircuitState('p2_provider'), 'half_open');
  assert.equal(circuitBreaker.canExecute('p2_provider', { openDurationMs: 60000 }), false, 'Second concurrent probe in half_open must be blocked');
  circuitBreaker.recordSuccess('p2_provider');
  assert.equal(circuitBreaker.getCircuitState('p2_provider'), 'closed');
  circuitBreaker.resetCircuitBreakers();

  // 2f. Notification retention prune exported & works
  assert.equal(typeof notificationService.pruneOldNotifications, 'function');
  const pruneOut = await notificationService.pruneOldNotifications(90);
  assert.equal(pruneOut.mode, 'memory');

  // 2g. Modular route & middleware files exist
  for (const rel of [
    'src/middleware/auth.js',
    'src/routes/authRoutes.js',
    'src/routes/analyticsRoutes.js',
    'src/routes/webhookCronRoutes.js',
    'src/routes/adminSettingsRoutes.js',
    'src/routes/loyaltyRoutes.js',
    'src/utils/loadEnv.js'
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `Expected modular file ${rel} to exist`);
  }

  // 2h. HTTP tests: /go/:clickId Referrer-Policy: no-referrer, POST /api/admin/settings/reveal-secrets,
  //     GET /api/user/referrals ledger accuracy & clawback exclusion, GET /api/cron/sync-shopee prunedNotifications
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const liveDb = dbService.ensureDbLoaded();
    const adminUser = liveDb.users.find((u) => u.role === 'admin');
    const adminToken = dbService.createToken(adminUser);

    // Seed click for /go/:clickId
    const clkId = `clkp2_${ts}`;
    liveDb.clicks.unshift({
      clickId: clkId,
      userId: adminUser.id,
      userCode: adminUser.code,
      platform: 'shopee',
      affiliateUrl: 'https://s.shopee.vn/an_redir?origin_link=https%3A%2F%2Fshopee.vn%2Fproduct-i.1.2',
      createdAt: new Date().toISOString()
    });
    const goRes = await fetch(`${baseUrl}/go/${clkId}`, { redirect: 'manual' });
    assert.equal(goRes.status, 302);
    assert.equal(goRes.headers.get('referrer-policy'), 'no-referrer', '/go/:clickId must set Referrer-Policy: no-referrer');

    // POST /api/admin/settings/reveal-secrets
    liveDb.settings.postbackToken = 'pb_reveal_secret_p2';
    const revealUnauth = await fetch(`${baseUrl}/api/admin/settings/reveal-secrets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(revealUnauth.status, 403);

    const revealOk = await fetch(`${baseUrl}/api/admin/settings/reveal-secrets`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ keys: ['postbackToken'] })
    });
    assert.equal(revealOk.status, 200);
    assert.equal(revealOk.headers.get('cache-control'), 'no-store');
    const revealJson = await revealOk.json();
    assert.equal(revealJson.ok, true);
    assert.equal(revealJson.secrets.postbackToken, 'pb_reveal_secret_p2');
    const latestRevealAudit = dbService.ensureDbLoaded().auditLogs.find(
      (a) => a.action === 'reveal_secrets' && a.details?.route === '/api/admin/settings/reveal-secrets'
    );
    assert.ok(latestRevealAudit, 'POST /api/admin/settings/reveal-secrets must write reveal_secrets audit log');

    // GET /api/user/referrals honors frozen ledger bounty & excludes clawbackAt orders
    const referrer = {
      id: `usr_p2_ref1_${ts}`,
      code: `RFR${ts.toString().slice(-5)}`,
      name: 'Referrer P2',
      phone: `0983${ts.toString().slice(-6)}`,
      role: 'user',
      tokenVersion: 1,
      passwordHash: dbService.hashPassword('Pass!1234'),
      createdAt: new Date().toISOString()
    };
    const friend1 = {
      id: `usr_p2_fr1_${ts}`,
      code: `FR1${ts.toString().slice(-5)}`,
      name: 'Friend Paid',
      phone: `0984${ts.toString().slice(-6)}`,
      role: 'user',
      referredBy: referrer.code,
      tokenVersion: 1,
      passwordHash: dbService.hashPassword('Pass!1234'),
      createdAt: new Date().toISOString()
    };
    const friend2 = {
      id: `usr_p2_fr2_${ts}`,
      code: `FR2${ts.toString().slice(-5)}`,
      name: 'Friend Clawback',
      phone: `0985${ts.toString().slice(-6)}`,
      role: 'user',
      referredBy: referrer.code,
      tokenVersion: 1,
      passwordHash: dbService.hashPassword('Pass!1234'),
      createdAt: new Date().toISOString()
    };
    const curDb = dbService.ensureDbLoaded();
    curDb.users.push(referrer, friend1, friend2);
    curDb.orders.push(
      {
        id: `ord_fr1_${ts}`,
        orderSn: `SN_FR1_${ts}`,
        platform: 'shopee',
        userId: friend1.id,
        userCode: friend1.code,
        status: 'approved',
        userCashbackAmount: 10000,
        createdAt: new Date().toISOString()
      },
      {
        id: `ord_fr2_${ts}`,
        orderSn: `SN_FR2_${ts}`,
        platform: 'shopee',
        userId: friend2.id,
        userCode: friend2.code,
        status: 'approved',
        clawbackAt: new Date().toISOString(),
        userCashbackAmount: 10000,
        createdAt: new Date().toISOString()
      }
    );
    // Grant frozen 15,000đ bounty in ledger even though setting is 10,000đ
    dbService.appendLedgerEntry(referrer.id, 'referral_bonus', 15000, `ref_bounty_${friend1.id}`, 'Frozen 15k bounty');
    await dbService.saveDb(curDb);
    const refToken = dbService.createToken(referrer);
    const refRes = await fetch(`${baseUrl}/api/user/referrals`, {
      headers: { Authorization: `Bearer ${refToken}` }
    });
    assert.equal(refRes.status, 200);
    const refData = await refRes.json();
    assert.equal(refData.completedFriends, 1, 'Clawed-back order must not count friend as completed');
    assert.equal(refData.pendingFriends, 1);
    assert.equal(refData.totalBountyEarned, 15000, 'totalBountyEarned must sum actual frozen ledger bounty');

    // GET /api/cron/sync-shopee runs notification prune cleanly
    const cronRes = await fetch(`${baseUrl}/api/cron/sync-shopee`, {
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` }
    });
    assert.equal(cronRes.status, 200);
    const cronJson = await cronRes.json();
    assert.ok(cronJson.prunedNotifications && cronJson.prunedNotifications.mode === 'memory');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  console.log('PASS [P2-02]: Logging, Crypto V2 AAD, legacy scrypt-sha256$, mail, circuit breaker & routes verified.');

  // ------------------------------------------------------------------
  // 3. P2-03: Frontend Bundle Split, Offline QR, A11y, Manifest & PWA v85
  // ------------------------------------------------------------------
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const swJs = fs.readFileSync(path.join(ROOT, 'public', 'sw.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
  const faqJs = fs.readFileSync(path.join(ROOT, 'public', 'faq.js'), 'utf8');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'manifest.webmanifest'), 'utf8'));
  const vercelJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));

  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'adminAnalytics.js')), 'public/adminAnalytics.js must exist');
  assert.ok(!indexHtml.includes('/faq.js'), 'faq.js must be lazy-loaded, not eagerly included in index.html');
  assert.ok(!/<img[^>]*\bsrc=""/i.test(indexHtml), 'index.html must not have empty <img src="">');
  assert.ok(indexHtml.includes('<noscript><link href="https://fonts.googleapis.com'), 'index.html must provide noscript font fallback');
  assert.ok(faqJs.includes('role="tab"') && faqJs.includes('aria-selected='), 'faq.js category pills must use role=tab + aria-selected');
  assert.ok(!appJs.includes('api.qrserver.com'), 'app.js must generate Referral QR offline without api.qrserver.com');
  assert.ok(/loadScript\(['"]\/adminAnalytics\.js\?v=\d+['"]\)/.test(appJs), 'app.js must lazy-load adminAnalytics.js');
  assert.ok(/['"]\/faq\.js\?v=[\d.]+['"]/.test(appJs), 'app.js must lazy-load faq.js');
  assert.ok(appJs.lastIndexOf('initBoot()') > appJs.lastIndexOf('lastNotifSyncAt'), 'initBoot() must be invoked at bottom of app.js');

  // Verify zero unlabeled visible inputs in index.html
  const labelTargets = new Set([...indexHtml.matchAll(/<label[^>]*for="([^"]+)"/g)].map((m) => m[1]));
  const unlabeled = [];
  for (const line of indexHtml.split(/\r?\n/)) {
    for (const m of line.matchAll(/<(input|select|textarea)\b([^>]*)>/gi)) {
      const attrs = m[2];
      if (/type="hidden"|aria-hidden="true"/i.test(attrs)) continue;
      const id = (attrs.match(/id="([^"]+)"/) || [])[1];
      const hasAria = /aria-label=|aria-labelledby=/i.test(attrs);
      const insideLabel = id === 'regTermsAgree' || /<label[^>]*>[^<]*<(input|select)/i.test(line);
      if (!hasAria && !insideLabel && (!id || !labelTargets.has(id))) unlabeled.push(m[0]);
    }
  }
  assert.deepEqual(unlabeled, [], `All visible inputs in index.html must be labeled; found: ${unlabeled.join(', ')}`);

  // Manifest ID & separated icon purposes
  assert.equal(manifest.id, '/');
  assert.ok(manifest.icons.every((ic) => ic.purpose !== 'any maskable'), 'Manifest must separate any and maskable purposes');
  assert.ok(manifest.icons.some((ic) => ic.purpose === 'any') && manifest.icons.some((ic) => ic.purpose === 'maskable'));

  // PWA v85+ exact SHELL_ASSETS parity
  const swVerMatch = swJs.match(/CACHE_NAME\s*=\s*['"]lila-pwa-v(\d+)['"]/);
  assert.ok(swVerMatch && Number(swVerMatch[1]) >= 85, 'sw.js must be bumped to >= lila-pwa-v85');
  assert.ok(swJs.includes("'/adminAnalytics.js'") && swJs.includes("'/faq.js'") && swJs.includes("'/leaderboardShare.js'"));
  const htmlAssets = [...indexHtml.matchAll(/(?:href|src)="(\/[^"]+\?v=[^"]+)"/g)].map((m) => m[1]);
  for (const asset of htmlAssets) {
    assert.ok(swJs.includes(`"${asset}"`), `sw.js SHELL_ASSETS missing ${asset}`);
  }

  // vercel.json /go/(.*) Referrer-Policy: no-referrer
  assert.ok(
    vercelJson.headers.some(
      (h) => h.source === '/go/(.*)' && h.headers.some((x) => x.key === 'Referrer-Policy' && x.value === 'no-referrer')
    ),
    'vercel.json must enforce Referrer-Policy: no-referrer on /go/(.*)'
  );
  console.log('PASS [P2-03]: Frontend bundle split, offline QR, A11y, manifest & PWA v85 parity verified.');

  // ------------------------------------------------------------------
  // 4. P2-04: Shared Env Loader, VietQR Sanitization & Ops Scripts
  // ------------------------------------------------------------------
  const tmpEnv = path.join(os.tmpdir(), `lila_p2_env_${process.pid}.env`);
  fs.writeFileSync(tmpEnv, 'export FOO="bar baz"\nPLAIN=hello # inline comment\nSINGLE=\'qux\'\n# ignored=1\n', 'utf8');
  try {
    const parsed = parseEnvFile(tmpEnv);
    assert.deepEqual(parsed, { FOO: 'bar baz', PLAIN: 'hello', SINGLE: 'qux' });
  } finally {
    fs.unlinkSync(tmpEnv);
  }
  const vietQr = buildVietQrImageUrl('VCB', '0123-456 789/abc', 50000, 'NGUYEN VAN A', 'Hoan tien');
  assert.ok(vietQr.includes('/VCB-0123456789abc-compact2.png'), 'VietQR must strip non-alphanumeric chars from bank account');
  assert.equal(buildSslConfig('postgres://user:pass@localhost:5432/db'), false);
  assert.deepEqual(buildSslConfig('postgres://user:pass@db.supabase.co:5432/postgres'), { rejectUnauthorized: true });
  const startBat = fs.readFileSync(path.join(ROOT, 'start.bat'), 'utf8');
  assert.ok(startBat.includes('LiLa Cashback') && !startBat.includes('AffConvert'));
  const smokeScript = fs.readFileSync(path.join(ROOT, 'scripts', 'production-smoke.js'), 'utf8');
  assert.ok(smokeScript.includes('/sw.js') && smokeScript.includes('/app.js') && smokeScript.includes('content-security-policy'));
  console.log('PASS [P2-04]: Shared env loader, VietQR sanitizer & ops scripts verified.');

  console.log('=== ALL P2 AUDIT REMEDIATION TESTS PASSED ✔ ===');
}

run().catch((err) => {
  console.error('P2 AUDIT TEST FAILED:', err);
  process.exit(1);
});
