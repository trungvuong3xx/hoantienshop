# SYSTEM CONFIG — LiLa Cashback

> **Cập nhật lần cuối:** 2026-12-15
> **Cảnh báo bảo mật:** **TUYỆT ĐỐI KHÔNG GHI BẤT KỲ GIÁ TRỊ SECRET, TOKEN, PASSWORD, API KEY HAY CONNECTION STRING CÓ THÔNG TIN ĐĂNG NHẬP NÀO VÀO FILE NÀY.** Chỉ ghi tên biến, mục đích và nơi cấu hình.

---

## 1. Nền tảng & Deployment
* **Production Domain:** `https://hoantiensan.online`
* **Hosting:** Vercel Serverless (`vercel.json`)
  * `regions`: `["sin1"]` (Singapore — đặt gần Neon PostgreSQL để giảm độ trễ).
  * `functions.api/*.js.maxDuration`: `30` giây.
  * Rewrites: `/api/(.*)` và `/go/(.*)` $\rightarrow$ `/api/index.js`; `/admin` và `/admin/(.*)` $\rightarrow$ `/index.html`.
  * Cron Job: `GET /api/cron/sync-shopee` chạy lúc `0 3 * * *` (03:00 UTC hàng ngày = 10:00 sáng giờ VN).
* **Migration DB độc lập:** `npm run db:migrate` (`scripts/migrate.js`) thực thi idempotent core schema (`schema_migrations`, phiên bản hiện tại `2026_12_15_personal_boost_v1`: `SET LOCAL lock_timeout = '5s'`, 8 cột `users.personal_boost_*`, 4 cột snapshot `orders.{purchase_time,base_cashback_rate,personal_boost_percent,personal_boost_cycle_id}`, 3 CHECK constraints, 2 partial indexes `idx_orders_personal_boost_active_slot` & `idx_users_personal_boost_enabled`, 10 index nóng, `user_session_token_history`, `orders.network_items JSONB`, 16 cột click telemetry, `platform_click_snapshots`, `VALIDATE CONSTRAINT`, tự động bọc hash SHA-256 cũ sang `scrypt-sha256$`), Analytics schema và Loyalty schema; cold start Serverless kiểm tra nhanh bảng `schema_migrations` và bỏ qua DDL/advisory lock khi DB đã ở phiên bản mới nhất.
* **CI/CD & Backup (`.github/workflows/`):**
  * `verify.yml`: Có `concurrency` (hủy run cũ cùng branch), cài `postgresql-client-18` (`PG_BIN=/usr/lib/postgresql/18/bin`) & Playwright Chromium $\rightarrow$ `npm run lint` (có `no-unused-vars` & `no-redeclare`) $\rightarrow$ `npm test` (58 suites) $\rightarrow$ `test:compare-accuracy` (76 cặp) $\rightarrow$ `test:postgres` $\rightarrow$ `test:personal-boost:postgres` (đa tiến trình PG thực tế) $\rightarrow$ `test:analytics:postgres` $\rightarrow$ `test:csv:postgres` $\rightarrow$ `test:rotation` $\rightarrow$ `test:regression` $\rightarrow$ Playwright E2E (`test:browser`, `test:csv:browser`, `test:personal-boost:browser`, `pwa-startup`, `guest-to-login-convert`, `test_session_multitab`, `test_faq_help_center`, `phase3-mobile-ux`).
  * `backup-postgres.yml`: Cài `postgresql-client-18` (PGDG) $\rightarrow$ sao lưu mã hóa PostgreSQL hàng ngày (`timeout-minutes: 15`, `--lock-wait-timeout=30000`, báo lỗi đỏ `exit 1` nếu thiếu secret).
  * `sync-orders-cron.yml`: Cron miễn phí chạy mỗi 4 giờ (`15 */4 * * *` + `workflow_dispatch`) gọi `GET https://hoantiensan.online/api/cron/sync-shopee` kèm `Authorization: Bearer $CRON_SECRET` (cần thiết lập GitHub Actions Repository Secret `CRON_SECRET` khớp với Vercel; tự retry 1 lần khi 429/5xx, báo lỗi đỏ `exit 1` nếu thiếu secret).
* **PWA & Service Worker:** `public/sw.js` (`CACHE_NAME = 'lila-pwa-v98'`), chiến lược Network-First (10s deadline + fallback shell/offline, xử lý an toàn `opaqueredirect`/204/205/304) cho navigation & Stale-While-Revalidate cho các asset tĩnh có version (không ghi đè `'/'` qua SWR, không bao giờ cache `/api/*` và `/go/*`; `vercel.json` ép `Cache-Control: public, max-age=0, must-revalidate` cho `sw.js` & `index.html` và `Referrer-Policy: no-referrer` cho `/go/(.*)`); shell khách tinh gọn gồm `styles.css?v=2.9.67`, `selectPopup.css?v=6`, `analytics.js?v=1.0.6`, `loyaltyRewards.js?v=2.0.2`, `sessionManager.js?v=1.0.4`, `app.js?v=2.9.69`, `selectPopup.js?v=5`; tải chậm theo nhu cầu (`LAZY_ADMIN_PATHS`): `adminMobile.css?v=9`, `adminMobile.js?v=6`, `adminAnalytics.js?v=3`, `adminSettingsHub.js?v=4`, `faq.js?v=1.0.1`, `leaderboardShare.js?v=2`, `csvImport.js?v=2.3.7`, `tiktokReply.js?v=2`, `shibaCompanion.css?v=8`, `shibaCompanion.js?v=7`.

## 2. Danh mục Biến môi trường (Chỉ tên biến — Không chứa giá trị)

### A. Lõi ứng dụng & Bảo mật (Cấu hình tại Vercel Production / `.env` local)
| Tên biến | Bắt buộc (Prod) | Mục đích |
|---|---|---|
| `NODE_ENV` | Có (`production`) | Chế độ vận hành (`production`, `development`, `test`). |
| `PORT` | Không (mặc định `3456`) | Cổng chạy local (`server.js`). |
| `APP_HOST` | Khuyến nghị | Hostname chuẩn (mặc định fallback `hoantiensan.online`). |
| `TRUST_PROXY` | Tự động (`1` trên Vercel) | Số hop proxy tin cậy cho Express rate-limit & IP. |
| `ALLOWED_ORIGINS` | Khuyến nghị | Danh sách origin được phép gọi CORS/CSRF. |
| `JWT_SECRET` / `AUTH_SECRET` | Có | Khóa ký JWT & phiên đăng nhập. |
| `SETTINGS_ENCRYPTION_KEY` | Khuyến nghị | Khóa mã hóa AES-256-GCM `enc:v2:` (có AAD theo tên trường) cho các secret cài đặt lưu trong DB (`secretCrypto.js`). |
| `SETTINGS_ENCRYPTION_KEY_PREV` | Tùy chọn (khi xoay khóa) | Khóa cũ dự phòng giúp giải mã không gián đoạn (zero-downtime rotation) trong lúc chuyển sang `SETTINGS_ENCRYPTION_KEY` mới. |
| `ANALYTICS_IP_SALT` | Tùy chọn | Salt riêng băm IP theo ngày VN (`UTC+7`) trong `analyticsService.js` (nếu chưa đặt sẽ tự dẫn xuất bằng HMAC, không dùng raw `JWT_SECRET`). |
| `STRICT_PRODUCTION_SECURITY` | Tùy chọn | Ép kiểm tra nghiêm ngặt cấu hình bảo mật khi boot. |

### B. Database & Redis / Rate Limiting
| Tên biến | Bắt buộc (Prod) | Mục đích |
|---|---|---|
| `DATABASE_URL` / `POSTGRES_URL` | Có | Kết nối Neon PostgreSQL (lưu users, orders, clicks, withdrawals, ledger, settings, sessions). |
| `TEST_DATABASE_URL` | Chỉ khi test PG | DB riêng phục vụ `npm run test:postgres`. |
| `PG_SSL_CA` | Tùy chọn | Chứng chỉ CA tùy chỉnh cho SSL PostgreSQL. |
| `UPSTASH_REDIS_REST_URL` | Có | Endpoint Upstash Redis REST cho rate-limit & chống brute-force phân tán. |
| `UPSTASH_REDIS_REST_TOKEN` | Có | Token xác thực Upstash Redis REST. |
| `KV_REST_API_URL` / `KV_REST_API_TOKEN` | Alias dự phòng | Biến alias cũ của Vercel Marketplace (chỉ dùng khi thiếu cặp `UPSTASH_*`). |

### C. Tài khoản Admin khởi tạo & Vận hành Cron
| Tên biến | Mục đích |
|---|---|
| `ADMIN_PHONE`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_CODE`, `ADMIN_BANK_OWNER` | Khởi tạo/đồng bộ tài khoản Super Admin nếu chưa tồn tại trong DB. |
| `FORCE_SYNC_ADMIN_PASSWORD` / `RESET_ADMIN_PASSWORD` | Cờ khẩn cấp đồng bộ lại mật khẩu Admin (không bật thường trực). |
| `CRON_SECRET` | Xác thực cho Vercel Cron & GitHub Actions (`sync-orders-cron.yml`) gọi `/api/cron/sync-shopee` (thiếu/sai trả `401`). |

### D. Tích hợp Affiliate, Webhook & So sánh giá
| Tên biến | Nơi cấu hình | Mục đích |
|---|---|---|
| `POSTBACK_TOKEN` / `POSTBACK_SECRET` | Vercel Prod | Token xác thực webhook `/api/webhooks/postback` & HMAC POST (bắt buộc để nhận đơn 24/7). |
| `ACCESSTRADE_GET_POSTBACK_TOKEN` | Tùy chọn (Vercel Prod) | Token tách riêng chỉ dùng cho AccessTrade GET query `?token=...` (fallback về `POSTBACK_TOKEN` nếu chưa đặt). |
| `REQUIRE_SIGNED_WEBHOOK_TIMESTAMP` | Tùy chọn | Khi đặt `'true'`, bắt buộc chữ ký HMAC webhook POST phải gắn kèm timestamp (`HMAC(secret, ts + '.' + rawBody)`). |
| `ACCESSTRADE_API_KEY` | Vercel hoặc Admin UI | Gọi AccessTrade v2 (tạo link TikTok Shop, feed so sánh giá) & v1 (đồng bộ đơn). |
| `ADDLIVETAG_API_KEY` | Vercel hoặc Admin UI | Lấy metadata sản phẩm Shopee & tìm kiếm đối chiếu TikTok $\rightarrow$ Shopee. |
| `SHOPEE_MODE`, `SHOPEE_AFFILIATE_ID`, `SHOPEE_APP_ID`, `SHOPEE_APP_SECRET` | Vercel hoặc Admin UI | Cấu hình tạo link & đồng bộ đơn Shopee (`an_redir` / `openapi`). |
| `TIKTOK_MODE`, `TIKTOK_DEEPLINK_TEMPLATE`, `TIKTOK_APP_KEY`, `TIKTOK_APP_SECRET`, `TIKTOK_ACCESS_TOKEN` | Vercel hoặc Admin UI | Cấu hình chế độ TikTok Shop (`deeplink` / `openapi` / `disabled`). |
| `SHORTENER_PROVIDER` | Vercel hoặc Admin UI | Dịch vụ rút gọn link (nếu bật). |
| `RESOLVER_USER_AGENT` | Tùy chọn | User-Agent cho `urlResolver.js`. |

### E. Email, Anti-Bot, Lưu trữ Avatar & Cấu hình chung
| Tên biến | Mục đích |
|---|---|
| `RESEND_API_KEY`, `MAIL_FROM` | Gửi email OTP quên mật khẩu qua Resend (`mailService.js`). |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY`, `REQUIRE_TURNSTILE`, `ENFORCE_TURNSTILE_IN_TEST` | Bảo vệ form đăng ký/đăng nhập/quên mật khẩu bằng Cloudflare Turnstile. |
| `BLOB_READ_WRITE_TOKEN` | Lưu ảnh đại diện người dùng trên Vercel Blob (`avatarStorageService.js`). |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_AVATAR_BUCKET` | Phương án lưu ảnh đại diện thay thế trên Supabase Storage. |
| `SITE_NAME`, `CASHBACK_PERCENT`, `TAX_DEDUCT_PERCENT`, `MIN_WITHDRAW`, `REFERRAL_BOUNTY_AMOUNT`, `SUPPORT_ZALO`, `ZALO_GROUP_URL` | Giá trị mặc định khởi tạo settings (có thể chỉnh trực tiếp trong Admin UI). |

## 3. Cấu hình Security Headers & CSP (`server.js` + `vercel.json`)
* `X-Frame-Options: DENY` & `frameAncestors: ['none']` (chống clickjacking).
* `Referrer-Policy: strict-origin-when-cross-origin` toàn site, và ghi đè nghiêm ngặt **`Referrer-Policy: no-referrer`** trên `/go/:clickId` & `/go/(.*)` (ẩn hoàn toàn origin cashback khi chuyển hướng sang sàn).
* `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`.
* `Content-Security-Policy` cho phép ảnh từ `self`, `data:`, `blob:`, Vercel Blob, Supabase, VietQR, CDN Shopee & TikTok; script chỉ từ `self` và Cloudflare Turnstile.
* Toàn bộ API thay đổi dữ liệu yêu cầu header `X-Requested-With: XMLHttpRequest` (CSRF guard) và xác thực bằng HttpOnly Cookie; toàn bộ `/api/admin/*` đi qua `adminApiLimiter` thống nhất.

## 4. Điểm lưu ý về đồng bộ cài đặt
* Các trường bí mật trong Admin Settings được mã hóa AES-256-GCM **`enc:v2:`** (gắn AAD theo tên trường, hỗ trợ giải mã ngược `enc:v1:` và `SETTINGS_ENCRYPTION_KEY_PREV`, fail-closed khi thiếu khóa) bằng `secretCrypto.js` trước khi lưu DB và **luôn trả dạng che (`***`)** khi gọi `GET /api/admin/settings`; chỉ hiển thị bản thô qua `POST /api/admin/settings/reveal-secrets` (CSRF + `adminRevealLimiter` + `no-store` + `audit_logs`) hoặc `GET /api/admin/reveal-postback-url` (có `requireAdmin` + `adminRevealLimiter` + `audit_logs`).
* Biến môi trường trên Vercel luôn ưu tiên làm fallback hoặc ghi đè tùy trường (xem `adminSettingsRoutes.js`, `cashbackController.js` & `dbService.js`).
