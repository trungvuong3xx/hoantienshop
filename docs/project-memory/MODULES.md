# MODULES & DEPENDENCY MAP — LiLa Cashback

> **Cập nhật lần cuối:** 2026-12-10
> **Mục đích:** Giúp AI Agent xác định nhanh file cần đọc và **các module chịu ảnh hưởng (blast radius)** trước khi sửa code.

---

## 1. Backend Modules (`server.js`, `src/`)

| Module / File | Vai trò chính | Phụ thuộc chính | Ảnh hưởng khi thay đổi |
|---|---|---|---|
| `server.js` & `api/index.js` | Khởi tạo Express, Helmet/CSP, CORS, CSRF guard (chống mount trùng), `requestId`, static serving, graceful exit on `uncaughtException`, entrypoint Vercel | `loadEnv`, `cashbackController`, `dbService`, `securityMiddleware`, `logger` | Toàn bộ API, CSP ảnh/script, hành vi cookie & proxy |
| `src/middleware/auth.js` | Middleware xác thực dùng chung: `getAuthUser`, `guardExpectedSession`, `requireAdmin`, `createAdminApiLimiter`, `createAdminRevealLimiter`, cookie helpers, `AppError`, `asyncHandler` | `dbService`, `userMapper`, `securityMiddleware` | Toàn bộ auth, quyền Admin và giới hạn tần suất `/api/admin/*` |
| `src/routes/authRoutes.js` | Routes xác thực: `/api/auth/{register,login,refresh,logout,logout-all,forgot-password,reset-password}` | `middleware/auth`, `dbService`, `mailService`, `securityMiddleware` | Đăng ký, đăng nhập, xoay phiên & quên mật khẩu OTP |
| `src/routes/analyticsRoutes.js` | Routes LiLa Analytics: `POST /api/analytics/collect` + 13 endpoint `/api/admin/analytics/*` & `GET /api/admin/clicks/diagnose` (bao gồm Phễu 5 tầng độc lập Shopee/TikTok, Tầng 3 Platform Click Snapshot & Tra soát 1 Click) | `middleware/auth`, `analyticsService` | Thu thập traffic, dashboard thống kê & truy vết thất thoát đơn Admin, xuất CSV |
| `src/routes/webhookCronRoutes.js` | Routes Cron & Webhook: `GET /api/cron/sync-shopee` (kèm dọn thông báo 90 ngày), `/api/webhooks/{accesstrade,postback}` | `middleware/auth`, `dbService`, `webhookSecurityService`, `notificationService`, `analyticsService`, `loyalty/rewardEngine` | Đối soát đơn tự động 24/7, Cron hàng ngày & dọn dữ liệu định kỳ |
| `src/routes/adminSettingsRoutes.js` | Routes cấu hình Admin: `/api/admin/settings` (GET/POST), `POST /api/admin/settings/reveal-secrets`, `/api/admin/settings/history`, `/api/admin/reveal-postback-url`, `/api/admin/sync-shopee` | `middleware/auth`, `dbService`, `secretCrypto`, `zalo`, `urlResolver` | Quản trị cấu hình, kiểm toán xem bí mật & đồng bộ thủ công |
| `src/routes/loyaltyRoutes.js` | Routes Loyalty & BXH V2: `config-v2`, `seasons/{preview,settle,history,auto-snapshot}`, `rewards/:id/revoke`, `roi`, `/api/leaderboard/{seasons,my-history}` | `middleware/auth`, `dbService`, `loyalty/rewardEngine` | Toàn bộ vòng đời mùa giải & phần thưởng BXH V2 |
| `src/services/cashbackController.js` | Facade điều phối route (`registerCashbackRoutes`), user/affiliate/compare/leaderboard/admin-orders/withdrawals/users routes, beacon non-blocking `POST /api/clicks/:clickId/open` và các domain helper (`upsertNetworkOrder`, `runAutoSyncAll`) | `middleware/auth`, `src/routes/*`, các services & repositories | Rất cao — giữ nguyên toàn bộ exports tương thích ngược cho tests & `server.js` |
| `src/services/dbService.js` | Quản lý trạng thái, Ledger, `recalculateUserWallet` (hoãn `tierUpgradeListener` sau commit), `calculateCommissionSplit` (basis points), `updateUserFieldsDirect` (row-level PG), VIP tiers, `scrypt`/`scrypt-sha256$`, JWT/Refresh session rotation, OTP, sync Postgres (`CURRENT_SCHEMA_VERSION = '2026_12_10_dot3_telemetry_v1'`, `orders.network_items`, 16 cột telemetry trên `clicks`, bảng `platform_click_snapshots`) | `loadEnv`, `postgresRepository`, `withdrawalRepository`, `secretCrypto`, `logger` | **Cực cao (Lõi tài chính & phiên)** — bắt buộc chạy `npm test` + `test:postgres` |
| `src/repositories/postgresRepository.js` | Truy vấn phân trang an toàn (`normalizePagination`, `escapeLikePattern` + `ESCAPE '\\'`), SQL parity `user_id`/`user_code`, `queryUsersPaginatedSql`, `queryWithdrawalsPaginatedSql` | `pg`, `orderMapper`, `userMapper` | Độ bền dữ liệu Production & hiệu năng truy vấn Admin/User |
| `src/repositories/withdrawalRepository.js` | Khóa & tạo/duyệt/hoàn/lưu trữ lệnh rút tiền nguyên tử | `dbService` / `pg` | An toàn tài chính, chống rút trùng |
| `src/services/converterService.js` | Phân tích text/URL, nhận diện sàn (Shopee/TikTok), điều phối tạo link & ghi `clickId` | `urlResolver`, `shopeeService`, `tiktokService`, `shortenerService` | Luồng chính dán link của khách hàng |
| `src/services/shopeeService.js` | Chuẩn hóa URL Shopee (bảo toàn `/product/0/<itemId>` không rớt sang homepage), tạo link `an_redir` / Open API, lấy metadata AddLiveTag, tìm kiếm sản phẩm Shopee | `urlResolver`, `logger` | Chuyển đổi link Shopee & so sánh giá chiều TikTok $\rightarrow$ Shopee |
| `src/services/tiktokService.js` | Tạo link AccessTrade TikTok v2, chặn link video, chuẩn hóa URL `/pdp/` & `share_item_id`, lấy preview, kéo đơn `/v1/order-list`, `/v1/transactions` (gom đa giao dịch, đa trang, phân tách `purchaseTime`/`eventTime`, cửa sổ aging >30 ngày) & `/v1/order-products` | `urlResolver`, `logger` | Chuyển đổi link TikTok & đồng bộ đơn AccessTrade |
| `src/services/tiktokCompareService.js` | **Facade tương thích ngược** cho so sánh giá 2 chiều | `src/services/compare/*` | Các endpoint `/api/compare/*` và `tests/test_tiktok_compare.js` |
| `src/services/adminHealthService.js` | Tạo 9 cảnh báo vận hành Admin (ví âm, lệch ledger, đơn chưa gắn khách, rút tiền treo, sync lỗi, `SYNC_STALE` >8h, `PENDING_AGING_OUT_OF_WINDOW` >25d, `ZERO_COMMISSION_ANOMALY` >24h, `CLICK_TO_ORDER_DROP_ANOMALY` 7d vs 8–30d) | `dbService`, `cashbackController` | `/api/admin/dashboard` và Cron `/api/cron/sync-shopee` |
| `src/services/analytics/analyticsService.js` | Thu thập, tổng hợp, rollup Analytics 90 ngày, đo WebView/PWA, `recordServerOutboundClick`, Phễu 5 tầng độc lập Shopee vs TikTok (`getAffiliateAttributionFunnel`) & Tra soát 1 Click (`diagnoseAffiliateClick`) | PostgreSQL, `cashbackController` | `/api/analytics/collect`, dashboard Admin Analytics & Truy vết đơn |
| `src/services/loyalty/rewardEngine.js` | Chốt thưởng mùa BXH, wallet bonus, boost, snapshot và revoke | PostgreSQL, `dbService`, `cashbackController` | Nghiệp vụ tài chính Loyalty/BXH — thay đổi bắt buộc test settlement |
| `src/services/deals/dealDiscoveryService.js` | Kệ Deal, ranking, cache, inventory/trust signal | Shopee/ TikTok adapters, `cashbackController` | `/api/deals/home` |
| `src/services/webhookReceiptService.js` | Khóa biên nhận webhook & chống replay bằng receipt key | PostgreSQL `webhook_receipts`, `cashbackController` | Webhook Postback / đối soát đơn |
| `src/services/compare/*` | Động cơ so sánh giá module hóa: `compareEngine.js`, `productNormalizer.js`, `productMatcher.js`, `brandDictionary.js`, `compareCache.js`, `circuitBreaker.js`, `adapters/shopeeAdapter.js`, `adapters/tiktokAdapter.js` | `shopeeService`, `tiktokService`, `dbService` | Độ chính xác & tốc độ so sánh giá 2 chiều (`npm run test:compare-accuracy`) |
| `src/services/orderReconciliationService.js`, `orderMapper.js`, `orderIdentity.js` | Chuẩn hóa mã đơn, đối soát trạng thái, gán đơn về đúng user qua `clickId`/`subId` | `dbService` | Ghi nhận đơn từ CSV, Postback, Shopee API & AccessTrade API |
| `src/services/webhookSecurityService.js` & `webhookReceiptService.js` | Xác thực `POSTBACK_TOKEN`, chống replay/trùng biên nhận webhook | `dbService`, `logger` | Nhận đơn tự động 24/7 từ AccessTrade |
| `src/services/avatarStorageService.js` | Validate magic bytes (JPEG/PNG/WEBP, $\le 2$MB) và lưu avatar (Vercel Blob / Supabase / Postgres / memory) | `dbService`, `logger` | Upload & hiển thị ảnh đại diện, CSP `imgSrc` |
| `src/services/mailService.js` | Gửi email OTP quên mật khẩu qua Resend | `logger` | Luồng quên mật khẩu `/api/auth/forgot-password` |
| `src/services/notificationService.js` | Tạo, đọc, đánh dấu đã đọc thông báo người dùng & Broadcast | `dbService` | Chuông thông báo & badge chưa đọc |
| `src/utils/loadEnv.js` | Parser & loader `.env` dùng chung cho `server.js` và `dbService.js` (hỗ trợ quotes, `export`, comment `#`, tự bỏ qua trong `NODE_ENV=test`) | `fs`, `path` | Khởi tạo biến môi trường local |
| `src/utils/secretCrypto.js` | Mã hóa AES-256-GCM `enc:v2:` gắn AAD theo tên trường (chống field-swap), tương thích ngược giải mã `enc:v1:`, xoay khóa `SETTINGS_ENCRYPTION_KEY_PREV`, fail-closed khi thiếu khóa | `crypto`, `logger` | Toàn bộ bí mật cài đặt lưu DB & `scripts/rotate-settings-key.js` |
| `src/utils/securityMiddleware.js` | Rate limiter (Upstash Redis + memory fallback), CSRF guard, Turnstile verify, VietQR URL sanitizer, chống brute-force đăng nhập | Upstash REST | Toàn bộ endpoint nhạy cảm (`/api/auth/*`, `/api/convert`, `/api/user/withdraw`, `/go/:clickId`, `/api/admin/*`) |
| `src/utils/logger.js` | Ghi log chuẩn `[ENTER]/[LEAVE]/[INFO]/[WARN]/[ERROR]`, ẩn secret/query token/URI credentials, chống CRLF log forging, an toàn `BigInt`/`Error`/circular | AsyncLocalStorage | Khả năng truy vết & bảo mật log |
| `src/utils/zalo.js` | Validate strict allowlist domain `https://zalo.me/...` (chặn ký tự điều khiển ASCII) & migrate cấu hình Zalo | — | Widget Zalo & cài đặt hỗ trợ |

## 2. Frontend Modules (`public/`)

| File | Vai trò chính | Lưu ý khi chỉnh sửa |
|---|---|---|
| `public/index.html` | Toàn bộ DOM của SPA (Trang chủ, Đơn hàng, Ví, Xếp hạng, Tài khoản, Admin, Modals), 100% input có label/`aria-label`, 0 `<img src="">`, có `<noscript>` font | Khi đổi CSS/JS phải bump query `?v=...` khớp với `public/sw.js` |
| `public/app.js` | Logic lõi SPA: `apiFetch`, auth/refresh, convert link, compare UI, wallet/withdraw, profile/avatar, QR giới thiệu offline (`encodeQrMatrix`), leaderboard, admin core, `#userManageModal`, `initBoot()` cuối file | Khi sửa `apiFetch` giữ tương thích `tests/pwa-startup.e2e.js`; giữ `loadAdminSettings`/`saveAdminSettings` cho `tests/test_zalo_admin_ui.js` |
| `public/adminAnalytics.js` | **Lazy-load** toàn bộ Dashboard LiLa Analytics Admin (tách từ `app.js`, gồm 6 sub-tab: Tổng quan, Thiết bị & WebView, Nội dung, So sánh giá, Sự kiện và **Truy vết đơn & Phễu 5 tầng** độc lập Shopee/TikTok + Tra soát 1 Click + Tầng 3 Platform Click Snapshot) | Tải qua `ensureAdminAssetsLoaded()` trong `public/app.js` & cache trong `sw.js` `LAZY_ADMIN_PATHS` |
| `public/faq.js` | **Lazy-load** Trung tâm trợ giúp 29 FAQ (`role="tab"`/`aria-selected`, tìm kiếm không dấu, ~31 KB chỉ tải khi mở `#guide`) | Tải qua `ensureFaqLoaded()` trong `public/app.js` & cache trong `sw.js` |
| `public/styles.css` | Toàn bộ design tokens (`:root`, chuẩn hóa `--z-*`) và style Desktop/Mobile (nút `.ord-copy-sn-btn` 36×36px) | Giữ nguyên CRLF cho phần đầu file; `tests/test_tiktok_compare.js` kiểm tra marker class |
| `public/sw.js` | Service Worker PWA (`lila-pwa-v94`, SWR cho shell & lazy assets, offline fallback, `SKIP_WAITING`) | Phải tăng `CACHE_NAME` mỗi lần phát hành UI mới; `tests/pwa-startup.e2e.js` & `test_security_audit_remediation.js` kiểm tra file này |
| `public/adminMobile.css` & `public/adminMobile.js` | Lazy-load tối ưu Admin trên Mobile (cards gọn, copy STK qua `copyText`, null-guard đầy đủ) | Chỉ tải khi tài khoản `admin` đăng nhập |
| `public/adminSettingsHub.js` | Lazy-load giao diện Cài đặt Admin dạng Hub (tìm kiếm cấu hình, thanh lưu cố định) | Chỉ tải khi tài khoản `admin` đăng nhập |
| `public/sessionManager.js` | Quản lý phiên đa tab (`navigator.locks` + `BroadcastChannel` + `localStorage` mutex fallback, proactive refresh) | Tải ở shell chính |
| `public/loyaltyRewards.js` | Quản lý cấu hình & chốt thưởng Bảng Xếp Hạng V2 + thẻ quyền lợi User | Tải ở shell chính |
| `public/analytics.js` | First-party traffic, WebView/PWA detection, outbound click tracker & non-blocking `trackClickOpen()` (`POST /api/clicks/:clickId/open` + 1500ms `visibilitychange` `appSwitchObserved`) | Tải ở shell chính |
| `public/csvImport.js` | Lazy-load nhập báo cáo CSV/TSV Shopee & AccessTrade (tự gộp SP chính + `_bonus`, nhân số lượng, hỗ trợ dán trực tiếp bảng, chia chunk động theo byte-budget $\le 160$KB / 500 dòng) | Kiểm tra bằng `npm run test:csv:browser` |
| `public/tiktokReply.js` | Lazy-load công cụ hỗ trợ trả lời/xử lý TikTok phía Admin | — |
| `public/selectPopup.css` & `public/selectPopup.js` | Popup chọn tùy biến thân thiện mobile thay `<select>` mặc định (`window.enhanceAppSelects`) | — |
| `public/shibaCompanion.css` & `public/shibaCompanion.js` | Linh vật Shiba tương tác mép dưới màn hình (tự tránh nút Zalo & sheet overlay) | — |
| `public/leaderboardShare.js` | Lazy-load tạo thẻ thành tích BXH & cung cấp `encodeQrMatrix` sinh QR 100% offline cho BXH + Giới thiệu bạn bè | Cache trong `sw.js` `LAZY_ADMIN_PATHS` |
| `public/manifest.webmanifest` | PWA manifest (`"id": "/"`, tách riêng icon `"any"` và `"maskable"`) | — |
| `public/offline.html` & `public/offline.js` | Màn hình báo mất kết nối phân loại 4 nguyên nhân (`offline`, `timeout`, `server`, `connection`) | Được kiểm tra bởi `tests/pwa-startup.e2e.js` |
