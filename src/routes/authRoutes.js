const crypto = require('crypto');
const logger = require('../utils/logger');
const {
  createRateLimiter,
  getClientIp,
  verifyTurnstileIfEnabled,
  checkLoginAccountLock,
  recordFailedLoginAttempt,
  clearFailedLoginAttempts,
  MAX_LOGIN_FAILURES
} = require('../utils/securityMiddleware');
const {
  ensureDbLoaded,
  saveDb,
  hashPasswordAsync,
  verifyPasswordAsync,
  createToken,
  createRefreshSession,
  rotateRefreshSession,
  revokeSessionByRefreshToken,
  revokeUserSessions,
  createPasswordResetOtp,
  verifyAndConsumePasswordResetOtp,
  recalculateUserWallet,
  sanitizeUser,
  normalizePhoneNumber
} = require('../services/dbService');
const { resolveMailConfig, sendPasswordResetOtpEmail } = require('../services/mailService');
const {
  asyncHandler,
  parseRefreshCookieToken,
  setAuthCookie,
  setRefreshCookie,
  clearAuthCookie,
  getAuthUser
} = require('../middleware/auth');

function registerAuthRoutes(app, { authLimiter, generateUserCode }) {
  // 2. Auth: Register (scrypt + 1-level referral + Turnstile check)
  app.post('/api/auth/register', authLimiter, async (req, res, next) => {
    logger.logEnter('POST /api/auth/register');
    try {
      const { name, phone, email, password, refCode, turnstileToken } = req.body || {};
      const db = ensureDbLoaded();

      const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
        settings: db?.settings
      });
      if (!turnstileOk) {
        return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ. Vui lòng thử lại.' });
      }

      const rawPhone = String(phone || '').trim();
      const cleanPhone = normalizePhoneNumber(rawPhone) || rawPhone.replace(/\s+/g, '');
      const pwdStr = typeof password === 'string' ? password : String(password || '');
      if (!/^[0-9+]{8,15}$/.test(cleanPhone) || pwdStr.length < 6 || pwdStr.length > 128) {
        return res.status(400).json({
          error: 'Vui lòng nhập Số điện thoại hợp lệ (8-15 số) và Mật khẩu từ 6 đến 128 ký tự.'
        });
      }

      const cleanEmail = String(email || '').trim().toLowerCase().slice(0, 80);
      if (cleanEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
        return res.status(400).json({ error: 'Địa chỉ Email không hợp lệ.' });
      }

      const phoneExists = db.users.find(
        (u) => u.phone && (String(u.phone).trim() === cleanPhone || normalizePhoneNumber(u.phone) === cleanPhone)
      );
      if (phoneExists) {
        return res.status(400).json({ error: 'Số điện thoại này đã được đăng ký.' });
      }
      if (cleanEmail) {
        const emailExists = db.users.find(
          (u) => u.email && String(u.email).trim().toLowerCase() === cleanEmail
        );
        if (emailExists) {
          return res.status(400).json({ error: 'Địa chỉ Email này đã được đăng ký cho tài khoản khác.' });
        }
      }

      // Validate 1-level referrer if provided (prevent self-referral)
      let validReferrerCode = null;
      if (refCode && typeof refCode === 'string' && refCode.trim()) {
        const cleanRefCode = refCode.trim().toUpperCase();
        const refUser = db.users.find(
          (u) => u.code && String(u.code).toUpperCase() === cleanRefCode
        );
        if (
          refUser &&
          refUser.phone !== cleanPhone &&
          (!email || !refUser.email || refUser.email.toLowerCase() !== String(email).trim().toLowerCase())
        ) {
          validReferrerCode = refUser.code;
        }
      }

      const passwordHash = await hashPasswordAsync(password);
      const newUser = {
        id: `usr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
        code: generateUserCode(cleanPhone, db.users),
        name: String(name || cleanPhone).trim().slice(0, 60),
        phone: cleanPhone,
        email: cleanEmail,
        passwordHash,
        role: 'user',
        tokenVersion: 1,
        referredBy: validReferrerCode,
        balanceAvailable: 0,
        balancePending: 0,
        totalEarned: 0,
        totalWithdrawn: 0,
        bankName: '',
        bankAccount: '',
        bankOwner: '',
        createdAt: new Date().toISOString()
      };

      db.users.push(newUser);
      if (validReferrerCode && String(req.body?.refSource || '').trim() === 'lb_share') {
        if (!db.settings.leaderboardShareStats || typeof db.settings.leaderboardShareStats !== 'object') {
          db.settings.leaderboardShareStats = {};
        }
        const key = String(validReferrerCode).toUpperCase();
        const prev = db.settings.leaderboardShareStats[key] || { clicks: 0, registrations: 0 };
        db.settings.leaderboardShareStats[key] = {
          clicks: Number(prev.clicks || 0),
          registrations: Number(prev.registrations || 0) + 1
        };
      }
      await saveDb(db);

      const token = createToken(newUser);
      const refreshSession = await createRefreshSession(newUser, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, token, refreshSession.policy.accessTtlSec);
      setRefreshCookie(res, refreshSession.rawRefreshToken, refreshSession.policy.idleTtlSec);
      logger.logLeave('POST /api/auth/register', { userCode: newUser.code });
      const isBrowserXhr = Boolean(req.headers['x-requested-with']);
      const accessExpiresAt = Date.now() + refreshSession.policy.accessTtlSec * 1000;
      return res.json(isBrowserXhr
        ? { user: sanitizeUser(newUser), accessExpiresAt }
        : { token, user: sanitizeUser(newUser), accessExpiresAt });
    } catch (err) {
      logger.error('POST /api/auth/register', 'Lỗi đăng ký tài khoản', { error: err.message });
      next(err);
    }
  });

  // 3. Auth: Login (timingSafeEqual + automatic upgrade to scrypt + HttpOnly cookie)
  app.post('/api/auth/login', authLimiter, async (req, res, next) => {
    logger.logEnter('POST /api/auth/login');
    try {
      const { identifier, password, turnstileToken } = req.body || {};
      if (!identifier || !password) {
        return res.status(400).json({ error: 'Vui lòng nhập Số điện thoại và Mật khẩu.' });
      }
      if (String(password).length > 128) {
        return res.status(401).json({ error: 'Thông tin đăng nhập không chính xác.' });
      }

      const db = ensureDbLoaded();
      const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
        settings: db?.settings
      });
      if (!turnstileOk) {
        return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ.' });
      }

      const cleanId = String(identifier).trim().toLowerCase();
      const normId = normalizePhoneNumber(cleanId);

      const user = db.users.find(
        (u) =>
          (u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).toLowerCase() === cleanId) ||
          (u.code && String(u.code).toLowerCase() === cleanId)
      );

      const accountLockKey = user ? `acct:${user.id}` : `id:${normId || cleanId}`;
      const lockCheck = await checkLoginAccountLock(accountLockKey);
      if (lockCheck.locked) {
        logger.warning('POST /api/auth/login', 'Blocked by account-level brute-force cooldown', {
          accountLockKey,
          remainingSec: lockCheck.remainingSec
        });
        return res.status(429).json({
          error: 'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.'
        });
      }

      if (!user || user.accountLocked || user.isDeleted || !(await verifyPasswordAsync(password, user.passwordHash))) {
        const failCount = await recordFailedLoginAttempt(accountLockKey);
        if (failCount >= MAX_LOGIN_FAILURES) {
          return res.status(429).json({
            error: 'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau.'
          });
        }
        return res.status(401).json({ error: 'Thông tin đăng nhập không chính xác.' });
      }

      await clearFailedLoginAttempts(accountLockKey);

      // Automatically upgrade legacy hash (including scrypt-sha256$) to pure scrypt
      if (!String(user.passwordHash).startsWith('scrypt$')) {
        user.passwordHash = await hashPasswordAsync(password);
        await saveDb(db);
      }

      recalculateUserWallet(user.id);
      const token = createToken(user);
      const refreshSession = await createRefreshSession(user, { userAgent: req.headers['user-agent'] });
      setAuthCookie(res, token, refreshSession.policy.accessTtlSec);
      setRefreshCookie(res, refreshSession.rawRefreshToken, refreshSession.policy.idleTtlSec);
      logger.logLeave('POST /api/auth/login', { userCode: user.code, role: user.role });
      const isBrowserXhr = Boolean(req.headers['x-requested-with']);
      const accessExpiresAt = Date.now() + refreshSession.policy.accessTtlSec * 1000;
      return res.json(isBrowserXhr
        ? { user: sanitizeUser(user), accessExpiresAt }
        : { token, user: sanitizeUser(user), accessExpiresAt });
    } catch (err) {
      logger.error('POST /api/auth/login', 'Lỗi đăng nhập', { error: err.message });
      next(err);
    }
  });

  const refreshLimiter = createRateLimiter({
    windowMs: 60000,
    max: 60,
    keyPrefix: 'refresh',
    failClosed: false
  });
  app.post('/api/auth/refresh', refreshLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/refresh');
    const rawRefresh = parseRefreshCookieToken(req);
    if (!rawRefresh) {
      clearAuthCookie(res);
      logger.logLeave('POST /api/auth/refresh', { ok: false, reason: 'MISSING' });
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }

    const rotated = await rotateRefreshSession(rawRefresh, { userAgent: req.headers['user-agent'] });
    if (!rotated.ok) {
      clearAuthCookie(res);
      if (rotated.reason === 'REUSE_DETECTED') {
        logger.warning('POST /api/auth/refresh', 'Refresh token reuse detected; session family revoked');
      }
      logger.logLeave('POST /api/auth/refresh', { ok: false, reason: rotated.reason });
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn hoặc bị thu hồi. Vui lòng đăng nhập lại.' });
    }

    const token = createToken(rotated.user, rotated.policy.accessTtlSec);
    setAuthCookie(res, token, rotated.policy.accessTtlSec);
    if (!rotated.graceReuse && rotated.rawRefreshToken) {
      setRefreshCookie(res, rotated.rawRefreshToken, rotated.maxAgeSec);
    }
    logger.logLeave('POST /api/auth/refresh', {
      ok: true,
      userCode: rotated.user.code,
      graceReuse: Boolean(rotated.graceReuse)
    });
    const accessExpiresAt = Date.now() + rotated.policy.accessTtlSec * 1000;
    return res.json({ user: sanitizeUser(rotated.user), accessExpiresAt });
  }));

  const logoutLimiter = createRateLimiter({
    windowMs: 60000,
    max: 20,
    keyPrefix: 'logout',
    failClosed: false
  });
  app.post('/api/auth/logout', logoutLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/logout');
    const rawRefresh = parseRefreshCookieToken(req);
    if (rawRefresh) {
      await revokeSessionByRefreshToken(rawRefresh);
    } else {
      const user = getAuthUser(req);
      if (user) {
        await revokeUserSessions(user.id);
      }
    }
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/logout');
    return res.json({ status: 'ok' });
  }));

  app.post('/api/auth/logout-all', logoutLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/logout-all');
    let user = getAuthUser(req);
    if (!user) {
      const rawRefresh = parseRefreshCookieToken(req);
      if (rawRefresh) {
        const rotated = await rotateRefreshSession(rawRefresh, { userAgent: req.headers['user-agent'] });
        if (rotated.ok) user = rotated.user;
      }
    }
    if (!user) {
      clearAuthCookie(res);
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    await revokeUserSessions(user.id);
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/logout-all', { userCode: user.code });
    return res.json({ status: 'ok', message: 'Đã đăng xuất khỏi tất cả thiết bị.' });
  }));

  const forgotPasswordLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 3,
    keyPrefix: 'forgot-pwd',
    failClosed: true
  });
  app.post('/api/auth/forgot-password', forgotPasswordLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/forgot-password');
    const { identifier, turnstileToken } = req.body || {};
    const rawId = String(identifier || '').trim();
    if (!rawId) {
      return res.status(400).json({ error: 'Vui lòng nhập Số điện thoại hoặc Email đã đăng ký.' });
    }

    const db = ensureDbLoaded();
    const turnstileOk = await verifyTurnstileIfEnabled(turnstileToken, getClientIp(req), {
      settings: db?.settings
    });
    if (!turnstileOk) {
      return res.status(400).json({ error: 'Xác thực chống bot không hợp lệ.' });
    }

    if (!resolveMailConfig(db?.settings).enabled) {
      logger.logLeave('POST /api/auth/forgot-password', { mailConfigured: false });
      return res.status(503).json({
        code: 'MAIL_NOT_CONFIGURED',
        error: 'Tính năng gửi mã qua Email đang được bảo trì. Vui lòng nhắn Zalo CSKH để được cấp lại mật khẩu nhanh.'
      });
    }

    const cleanId = rawId.toLowerCase();
    const normId = normalizePhoneNumber(cleanId);
    const user = db.users.find(
      (u) =>
        !u.isDeleted &&
        !u.accountLocked &&
        ((u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).trim().toLowerCase() === cleanId))
    );

    if (user && user.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(user.email).trim())) {
      const otpRecord = await createPasswordResetOtp(user, { ttlSec: 600 });
      const mailResult = await sendPasswordResetOtpEmail({
        to: String(user.email).trim(),
        userName: user.name || user.code,
        otpCode: otpRecord.otpCode,
        settings: db.settings,
        ttlMinutes: otpRecord.ttlMinutes
      });
      if (!mailResult?.sent) {
        logger.warning('POST /api/auth/forgot-password', 'Failed to deliver password reset OTP email', {
          reason: mailResult?.reason || 'UNKNOWN'
        });
        logger.logLeave('POST /api/auth/forgot-password', { processed: false, mailError: mailResult?.reason || 'UNKNOWN' });
        return res.status(503).json({
          code: 'MAIL_DELIVERY_FAILED',
          error: 'Hệ thống gửi email đang tạm gián đoạn. Vui lòng thử lại sau ít phút hoặc nhắn Zalo CSKH để được hỗ trợ ngay.'
        });
      }
    }

    // Always return generic success message to prevent account enumeration
    logger.logLeave('POST /api/auth/forgot-password', { processed: true });
    return res.json({
      status: 'ok',
      message: 'Nếu tài khoản đã liên kết Email hợp lệ, mã xác nhận 6 số đã được gửi tới hộp thư của bạn (kiểm tra cả mục Spam).'
    });
  }));

  const resetPasswordLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    keyPrefix: 'reset-pwd',
    failClosed: true
  });
  app.post('/api/auth/reset-password', resetPasswordLimiter, asyncHandler(async (req, res) => {
    logger.logEnter('POST /api/auth/reset-password');
    const { identifier, otp, newPassword } = req.body || {};
    const rawId = String(identifier || '').trim();
    const cleanOtp = String(otp || '').trim();
    const nextPwd = String(newPassword || '');

    if (!rawId || !/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ error: 'Vui lòng nhập SĐT/Email và mã xác nhận gồm đúng 6 chữ số.' });
    }
    if (nextPwd.length < 6 || nextPwd.length > 128) {
      return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 đến 128 ký tự.' });
    }

    const db = ensureDbLoaded();
    const cleanId = rawId.toLowerCase();
    const normId = normalizePhoneNumber(cleanId);
    const user = db.users.find(
      (u) =>
        !u.isDeleted &&
        !u.accountLocked &&
        ((u.phone && (String(u.phone).toLowerCase() === cleanId || (normId && normalizePhoneNumber(u.phone) === normId))) ||
          (u.email && String(u.email).trim().toLowerCase() === cleanId))
    );

    if (!user) {
      return res.status(400).json({ error: 'Mã xác nhận không đúng hoặc đã hết hạn.' });
    }

    const verify = await verifyAndConsumePasswordResetOtp(user.id, cleanOtp);
    if (!verify.ok) {
      const msg =
        verify.reason === 'TOO_MANY_ATTEMPTS'
          ? 'Bạn đã nhập sai quá 5 lần. Mã xác nhận đã bị hủy, vui lòng yêu cầu mã mới.'
          : 'Mã xác nhận không đúng hoặc đã hết hạn.';
      logger.logLeave('POST /api/auth/reset-password', { ok: false, reason: verify.reason });
      return res.status(400).json({ error: msg });
    }

    user.passwordHash = await hashPasswordAsync(nextPwd);
    await saveDb(db);
    await revokeUserSessions(user.id);
    clearAuthCookie(res);
    logger.logLeave('POST /api/auth/reset-password', { ok: true, userCode: user.code });
    return res.json({
      status: 'ok',
      message: 'Đặt lại mật khẩu thành công! Vui lòng đăng nhập lại bằng mật khẩu mới.'
    });
  }));
}

module.exports = { registerAuthRoutes };
