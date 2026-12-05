#!/usr/bin/env node
/**
 * scripts/reset-admin-password.js
 *
 * Dedicated utility to safely reset the admin password directly in PostgreSQL & local memory/state.
 * Usage:
 *   ADMIN_NEW_PASSWORD='...' node scripts/reset-admin-password.js
 *   node scripts/reset-admin-password.js            (interactive, hidden prompt)
 *
 * The password is never accepted as a CLI argument (shell history / process list) and never printed.
 * Fallback order: ADMIN_NEW_PASSWORD -> ADMIN_PASSWORD (.env) -> hidden interactive prompt.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { Pool } = require('pg');

// 1. Load .env config
const envPath = path.join(__dirname, '..', '.env');
if (fs.existsSync(envPath)) {
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    let v = line.slice(eqIdx + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else {
      const commentIdx = v.indexOf(' #');
      if (commentIdx !== -1) v = v.slice(0, commentIdx).trim();
    }
    if (!process.env[k]) process.env[k] = v;
  }
}

function hashPassword(pw) {
  if (!pw || typeof pw !== 'string' || pw.length < 6) {
    throw new Error('Mật khẩu không hợp lệ, yêu cầu tối thiểu 6 ký tự.');
  }
  if (pw.length > 128) {
    throw new Error('Mật khẩu không được vượt quá 128 ký tự.');
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(new Error('Không có terminal tương tác. Hãy đặt biến môi trường ADMIN_NEW_PASSWORD.'));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const origWrite = rl._writeToOutput;
    rl._writeToOutput = function writeMasked(str) {
      if (rl.stdoutMuted) return;
      origWrite.call(rl, str);
    };
    rl.question(question, (answer) => {
      rl.stdoutMuted = false;
      rl.close();
      process.stdout.write('\n');
      resolve(String(answer || '').trim());
    });
    rl.stdoutMuted = true;
  });
}

async function resolveTargetPassword() {
  const fromEnv = (process.env.ADMIN_NEW_PASSWORD || process.env.ADMIN_PASSWORD || '').trim();
  if (fromEnv) return fromEnv;
  const first = await promptHidden('Nhập mật khẩu Admin mới (ẩn): ');
  const second = await promptHidden('Nhập lại mật khẩu Admin mới: ');
  if (first !== second) throw new Error('Hai lần nhập mật khẩu không khớp.');
  return first;
}

async function main() {
  if (process.argv[2]) {
    console.error('❌ Không truyền mật khẩu qua tham số dòng lệnh. Dùng ADMIN_NEW_PASSWORD hoặc nhập tương tác.');
    process.exit(1);
  }
  const targetPassword = await resolveTargetPassword();

  if (targetPassword.length < 6) {
    console.error('❌ Mật khẩu phải có độ dài tối thiểu 6 ký tự.');
    process.exit(1);
  }

  const explicitPhone = (process.env.ADMIN_PHONE || '').trim();
  const explicitEmail = (process.env.ADMIN_EMAIL || '').trim();
  const explicitCode = (process.env.ADMIN_CODE || '').trim().toUpperCase();
  const defaultPhone = explicitPhone || 'trungvuong3x';
  const defaultEmail = explicitEmail || 'trungvuong3x@hoantiensan.online';
  const defaultCode = explicitCode || 'TRUNGVUONG3X';
  const targetName = 'Quản Trị Viên';
  const newHash = hashPassword(targetPassword);

  console.log('====================================================');
  console.log('🔑 ĐẶT LẠI MẬT KHẨU QUẢN TRỊ VIÊN (ADMIN PASSWORD)');
  console.log('====================================================');
  console.log(`- Tài khoản / SĐT:  ${explicitPhone || '(giữ nguyên hiện tại nếu đã tồn tại)'}`);
  console.log(`- Mã thành viên:    ${explicitCode || '(giữ nguyên hiện tại nếu đã tồn tại)'}`);
  console.log(`- Email quản trị:   ${explicitEmail || '(giữ nguyên hiện tại nếu đã tồn tại)'}`);
  console.log('- Mật khẩu mới:     (đã nhận, không hiển thị)');
  console.log('----------------------------------------------------');

  const databaseUrl = (process.env.DATABASE_URL || process.env.POSTGRES_URL || '').trim();
  if (!databaseUrl) {
    console.warn('⚠️ Không tìm thấy biến DATABASE_URL/POSTGRES_URL. Đang kiểm tra file data/db.json cục bộ...');
    const localDbPath = path.join(__dirname, '..', 'data', 'db.json');
    if (fs.existsSync(localDbPath)) {
      const data = JSON.parse(fs.readFileSync(localDbPath, 'utf8'));
      if (Array.isArray(data.users)) {
        let admin = data.users.find((u) => u.role === 'admin');
        if (!admin) {
          admin = {
            id: 'usr_admin',
            code: defaultCode,
            name: targetName,
            phone: defaultPhone,
            email: defaultEmail,
            passwordHash: newHash,
            role: 'admin',
            tokenVersion: 1,
            balanceAvailable: 0,
            balancePending: 0,
            totalEarned: 0,
            totalWithdrawn: 0,
            createdAt: new Date().toISOString()
          };
          data.users.unshift(admin);
        } else {
          if (explicitPhone) admin.phone = explicitPhone;
          if (explicitEmail) admin.email = explicitEmail;
          if (explicitCode) admin.code = explicitCode;
          admin.passwordHash = newHash;
          admin.tokenVersion = Number(admin.tokenVersion || 1) + 1;
          admin.accountLocked = false;
          admin.isDeleted = false;
        }
        if (Array.isArray(data.userSessions)) {
          const nowIso = new Date().toISOString();
          for (const s of data.userSessions) {
            if (s && s.userId === admin.id && !s.revokedAt) {
              s.revokedAt = nowIso;
            }
          }
        }
        fs.writeFileSync(localDbPath, JSON.stringify(data, null, 2), 'utf8');
        console.log('✅ Đã cập nhật mật khẩu & thu hồi phiên admin trong file data/db.json thành công!');
      }
    } else {
      console.error('❌ Không tìm thấy PostgreSQL DATABASE_URL/POSTGRES_URL lẫn file data/db.json.');
      process.exit(1);
    }
    return;
  }

  let isLocal = false;
  try {
    const parsedUrl = new URL(databaseUrl);
    isLocal = parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1';
  } catch {
    isLocal = databaseUrl.includes('localhost') || databaseUrl.includes('127.0.0.1');
  }

  let sslConfig = false;
  if (!isLocal) {
    if (process.env.PG_SSL_CA) {
      sslConfig = {
        rejectUnauthorized: true,
        ca: process.env.PG_SSL_CA.replace(/\\n/g, '\n')
      };
    } else {
      sslConfig = { rejectUnauthorized: true };
    }
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    ssl: sslConfig,
    connectionTimeoutMillis: 10000
  });

  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Check if admin user exists in relational users table
      const res = await client.query(
        'SELECT id, role, phone, email, code, token_version FROM users WHERE role = $1 OR id = $2',
        ['admin', 'usr_admin']
      );
      let finalLoginPhone = defaultPhone;
      if (res.rows.length > 0) {
        const existingAdmin = res.rows[0];
        const nextTokenVer = Number(existingAdmin.token_version || 1) + 1;
        const resolvedPhone = explicitPhone || existingAdmin.phone || defaultPhone;
        const resolvedEmail = explicitEmail || existingAdmin.email || defaultEmail;
        const resolvedCode = explicitCode || existingAdmin.code || defaultCode;
        finalLoginPhone = resolvedPhone;
        await client.query(
          `UPDATE users SET 
            phone = $1, 
            email = $2, 
            code = $3, 
            password_hash = $4, 
            token_version = $5,
            account_locked = FALSE,
            is_deleted = FALSE
           WHERE id = $6`,
          [resolvedPhone, resolvedEmail, resolvedCode, newHash, nextTokenVer, existingAdmin.id]
        );
        // Revoke all active refresh sessions for this admin inside the same atomic transaction (CRIT-09)
        const sessTable = await client.query(`SELECT to_regclass('public.user_sessions') AS tbl`);
        if (sessTable.rows[0]?.tbl) {
          await client.query(
            'UPDATE user_sessions SET revoked_at = COALESCE(revoked_at, NOW()) WHERE user_id = $1',
            [existingAdmin.id]
          );
        }
        console.log(`✅ Đã cập nhật mật khẩu & thu hồi toàn bộ phiên đăng nhập Admin (${existingAdmin.id}) trong Postgres.`);
      } else {
        await client.query(
          `INSERT INTO users (
            id, code, name, phone, email, password_hash, role, token_version,
            balance_available, balance_pending, total_earned, total_withdrawn,
            bank_name, bank_account, bank_owner, account_locked, is_deleted, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, 'admin', 1,
            0, 0, 0, 0,
            'MBBank', '', '', FALSE, FALSE, NOW()
          )`,
          ['usr_admin', defaultCode, targetName, defaultPhone, defaultEmail, newHash]
        );
        console.log('✅ Đã tạo mới và đồng bộ tài khoản Admin (usr_admin) vào cơ sở dữ liệu Postgres.');
      }

      // Bump hoantienshop_state version to notify all worker instances
      await client.query(
        `UPDATE hoantienshop_state SET version = version + 1, updated_at = NOW() WHERE id = 'main'`
      );

      await client.query('COMMIT');
      console.log('----------------------------------------------------');
      console.log('🎉 THÀNH CÔNG! Bạn có thể đăng nhập vào trang quản trị ngay với:');
      console.log(`👉 Link đăng nhập:   /admin (hoặc bấm Đăng nhập trên web)`);
      console.log(`👉 Tên đăng nhập:    ${finalLoginPhone}`);
      console.log('👉 Mật khẩu:         (giá trị bạn vừa nhập)');
      console.log('====================================================');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('❌ Lỗi khi cập nhật cơ sở dữ liệu:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('❌ Lỗi không mong muốn:', err);
  process.exit(1);
});
