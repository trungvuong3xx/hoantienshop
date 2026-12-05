# LiLa Cashback — Nền Tảng Hoàn Tiền Mua Sắm Shopee & TikTok Shop

Web App / PWA hoàn tiền mua sắm (**Cashback**) cho **Shopee** và **TikTok Shop** tại Việt Nam (production: `https://hoantiensan.online`), xây dựng bằng Express + Vanilla JS/CSS + PostgreSQL + Upstash Redis.

## Tính năng chính
- **Tạo link hoàn tiền 1 chạm (Shopee & TikTok Shop):** Giải mã link rút gọn (`safeResolve` chống SSRF), bóc tách sản phẩm sạch, gắn mã theo dõi `clickId` riêng cho từng thành viên (Shopee `an_redir` / Open API GraphQL; TikTok Shop AccessTrade API v2 nghiêm ngặt, chặn link Video/Livestream).
- **So sánh giá 2 chiều Shopee ↔ TikTok Shop (`src/services/compare/*`):** Tự động chuẩn hóa tiêu đề, khớp thương hiệu (`brandDictionary`), đơn vị/combo (`productMatcher`), đối chiếu giá & ước tính mức hoàn tối đa.
- **Kệ Săn Deal Hoàn Tiền Cao (`/api/deals/home`):** Gợi ý sản phẩm chọn lọc theo nhóm/danh mục kèm tracking đầy đủ.
- **Ví hoàn tiền, Sổ cái bất biến (`ledger`) & Rút tiền VietQR:** Công thức 2 tầng (`Thuế 10%` → `Hoàn 70%` mặc định), VIP 4 hạng tự động (`70% / 73% / 76% / 80%`), đối soát tự động qua AccessTrade Postback 24/7 + Shopee/AccessTrade API + Vercel Cron + Nhập CSV Shopee (hỗ trợ đơn nhiều item).
- **Bảng Xếp Hạng & Loyalty V2 (`src/services/loyalty/rewardEngine.js`):** 2 bảng độc lập (*Đại Gia LiLa* & *Vua Hoàn Tiền*), chốt mùa giải giao dịch nguyên tử, thưởng `cashback_boost` có trần cứng, huy hiệu/khung avatar, chia sẻ thẻ thành tích & mã QR giới thiệu tạo **100% offline**.
- **Bảo mật & Phiên đa tab:** HttpOnly Cookie JWT + Rotating Refresh Token (phát hiện reuse tổ tiên N-2+ qua `user_session_token_history`), đồng bộ phiên đa tab (`public/sessionManager.js`), mã hóa cài đặt `enc:v2:` AES-256-GCM gắn AAD theo tên trường (`secretCrypto.js`), mật khẩu `scrypt` / `scrypt-sha256$`, CSRF guard, Upstash Redis fail-closed rate limiting, Cloudflare Turnstile, email OTP qua Resend.
- **PWA & Quản trị di động:** Service Worker (`public/sw.js`), tải chậm module Admin & FAQ (`adminAnalytics.js`, `adminMobile.*`, `adminSettingsHub.js`, `faq.js`), LiLa Analytics 90 ngày, Trung tâm trợ giúp 29 FAQ.

## Kiến trúc mã nguồn
- `server.js` & `api/index.js`: Khởi tạo Express, Helmet/CSP, CORS, CSRF guard, `X-Request-Id`, entrypoint Vercel (`sin1`).
- `src/middleware/auth.js`: Xác thực cookie/Bearer, `requireAdmin`, `guardExpectedSession`, `adminApiLimiter`, `adminRevealLimiter`.
- `src/routes/`: Các nhóm route mô-đun (`authRoutes.js`, `analyticsRoutes.js`, `webhookCronRoutes.js`, `adminSettingsRoutes.js`, `loyaltyRoutes.js`) được điều phối từ `src/services/cashbackController.js`.
- `src/services/`: Lõi tài chính & DB (`dbService.js`), Affiliate (`converterService.js`, `shopeeService.js`, `tiktokService.js`), So sánh giá (`compare/*`), Loyalty (`loyalty/rewardEngine.js`), Analytics (`analytics/analyticsService.js`), Thông báo/Mail/Avatar/Webhook.
- `src/repositories/`: Truy vấn SQL phân trang (`postgresRepository.js`) và giao dịch rút tiền nguyên tử (`withdrawalRepository.js`).
- `src/utils/`: Env loader dùng chung (`loadEnv.js`), logger chống lộ secret/CRLF (`logger.js`), mã hóa cấu hình `enc:v2:` (`secretCrypto.js`), bảo mật (`securityMiddleware.js`), URL/Zalo validators.
- `public/`: Giao diện SPA, Service Worker (`sw.js`), màn hình offline (`offline.html`).
- `docs/project-memory/`: Hệ thống tài liệu Project Memory trung tâm (kiến trúc, nghiệp vụ, cấu hình, lịch sử sửa lỗi & quyết định).

## Cài đặt & Chạy Local
Yêu cầu **Node.js 24** (hoặc `^20.19.0 || ^22.13.0 || >=24`).

```bash
npm ci
cp .env.example .env   # Điền các biến môi trường cần thiết
npm start              # Mặc định tại http://localhost:3456 (Windows có thể chạy start.bat)
```

## Kiểm thử & Vận hành

```powershell
npm run lint                   # ESLint toàn repo (0 lỗi, gồm no-unused-vars & no-redeclare)
npm test                       # Chạy toàn bộ bộ test đơn vị & tích hợp (51 suites)
npm run test:compare-accuracy  # Benchmark độ chính xác so sánh giá 2 chiều (76 cặp test)
npm run test:browser           # Playwright E2E luồng rút tiền & UI
npm run test:csv:browser       # Playwright E2E nhập báo cáo CSV Shopee
```

### Kiểm thử PostgreSQL & Migration
Chạy migration độc lập (idempotent qua bảng `schema_migrations`):

```powershell
npm run db:migrate
```

Kiểm thử PostgreSQL yêu cầu **database localhost dùng riêng cho kiểm thử** (tuyệt đối không trỏ vào production):

```powershell
$env:PG_TEST_URL='postgresql://TEST_USER:TEST_PASSWORD@127.0.0.1:5432/postgres'
npm run test:postgres
npm run test:analytics:postgres
npm run test:csv:postgres
npm run test:rotation
npm run test:regression
```

Kiểm tra nhanh môi trường Production (chế độ chỉ đọc):

```powershell
npm run check:production -- https://hoantiensan.online
```

## CI/CD & Sao lưu
- `.github/workflows/verify.yml`: Chạy tự động `lint`, `npm test`, `test:compare-accuracy`, Postgres integration/analytics/CSV/rotation/regression (PostgreSQL 18), và toàn bộ bộ Playwright E2E.
- `.github/workflows/backup-postgres.yml`: Sao lưu mã hóa PostgreSQL hàng ngày (yêu cầu GitHub Actions Secrets `DATABASE_URL` và `BACKUP_ENCRYPTION_KEY`).
