# BUG FIX HISTORY — LiLa Cashback

> **Cập nhật lần cuối:** 2026-11-30  
> **Quy định trạng thái:**  
> `[1-Phát hiện]` Chưa sửa · `[2-Đang xử lý]` Đang làm · `[3-Đã sửa/Chưa test đủ]` · `[4-Đã sửa & Test PASS]` · `[5-Xác nhận ổn định]` · `[6-Đã thay thế]`  
> **Bắt buộc:** AI Agent phải tìm kiếm trong file này trước khi đề xuất sửa lỗi để tránh sửa lặp hoặc ghi đè giải pháp cũ.

---

## Bảng tra cứu nhanh

| Mã | Ngày | Module | Tóm tắt lỗi | Trạng thái |
|---|---|---|---|---|
| `BUG-001` | 2026-11-20 | `dbService` / Postgres | Xóa nhầm user khi sync Postgres & lệch số user active | `[5-Xác nhận ổn định]` |
| `BUG-002` | 2026-11-23 | `cashbackController` / `sw.js` | Lộ secret trên Admin UI, thiếu mask 8 secret, thiếu FK | `[5-Xác nhận ổn định]` |
| `BUG-003` | 2026-11-25 | `csvImport` / `orderMapper` | Lỗi đọc dấu chấm thập phân & trạng thái `pending` CSV Shopee | `[5-Xác nhận ổn định]` |
| `BUG-004` | 2026-11-25 | `tiktokService` | Dán link video TikTok tạo link mù gây mất đơn hoàn tiền | `[5-Xác nhận ổn định]` |
| `BUG-005` | 2026-11-25 | `cashbackController` / `dbService` | Đổi MK / Khóa user không thu hồi Refresh Session cũ (`AUD-01`) | `[5-Xác nhận ổn định]` |
| `BUG-006` | 2026-11-25 | `cashbackController` | Quên mật khẩu báo thành công giả khi Resend gửi mail lỗi (`AUD-02`) | `[5-Xác nhận ổn định]` |
| `BUG-007` | 2026-11-25 | `.github/workflows/*` | CI `verify.yml` thiếu Chromium trước `npm test`; Backup thiếu `pg_dump` v18 | `[5-Xác nhận ổn định]` |
| `BUG-008` | 2026-11-26 | `shopeeService` | AddLiveTag ước tính hoàn tiền quá cao do không giới hạn trần 2.5% | `[5-Xác nhận ổn định]` |
| `BUG-009` | 2026-11-26 | `cashbackController` / Postgres | Lệch version cache Bảng xếp hạng giữa các serverless instance | `[5-Xác nhận ổn định]` |
| `BUG-010` | 2026-11-27 | `urlResolver` / `shopeeService` | Cắt cụt URL Shopee chứa dấu ngoặc `()` / `[]` | `[4-Đã sửa & Test PASS]` |
| `BUG-011` | 2026-11-27 | `AccessTrade Postback` / Vercel | Postback URL trỏ domain cũ + token rỗng do thiếu `POSTBACK_TOKEN` trên Vercel | `[5-Xác nhận ổn định]` |
| `BUG-012` | 2026-11-27 | `public/app.js` & `sw.js` | Hay hiện banner "mất mạng" giả khi chuyển app trên mobile & banner dính vĩnh viễn | `[4-Đã sửa & Test PASS]` |
| `BUG-013` | 2026-11-27 | `tiktokCompareService` / `compare/*` | So sánh giá ra sản phẩm rác không liên quan (VD: `N. ú.m Greenfinger Bebegrow` ra vải ủi/ván trượt) | `[6-Đã thay thế]` *(nâng cấp lên engine `src/services/compare/*`)* |
| `BUG-014` | 2026-11-27 | `public/app.js` (`#userManageModal`) | Toast in lộ mật khẩu ngẫu nhiên; cộng/trừ tiền & khóa tài khoản thiếu xác nhận | `[4-Đã sửa & Test PASS]` |
| `BUG-015` | 2026-11-28 | `cashbackController` / `dbService` / `app.js` | Audit BXH V5: lỗi scope `no-undef` trigger thông báo, báo vượt hạng giả, thiếu cột PG `lb_notify_disabled`, lệch nhãn `#4` khi < 3 user, sticky bar trùng thẻ cá nhân | `[4-Đã sửa & Test PASS]` |
| `BUG-016` | 2026-11-28 | `dbService` (Postgres `clicks`) | Bảng `clicks` trên PostgreSQL thiếu cột `source` & `deal_group`, khiến `appendClickRecords` làm rơi thông tin attribution (`compare_sp_to_tt`, `compare_tt_to_sp`, `home_deal_shelf`) khi persist lên PG | `[4-Đã sửa & Test PASS]` |
| `BUG-016` | 2026-11-28 | `index.html` / `styles.css` / `app.js` | Popup Chia sẻ ảnh BXH (`#lbShareModal`) & `#lbCelebrateModal` bị render xuống cuối trang thay vì nổi overlay | `[4-Đã sửa & Test PASS]` |
| `BUG-017` | 2026-11-28 | `analyticsService.js` / `public/analytics.js` / `public/app.js` | Audit LiLa Analytics GĐ 1 (`AN-01`..`AN-04`): race condition mất nguồn truy cập khi click < 5s, đếm trùng `page_view`/retry, lẫn traffic của Admin, lệch `page_views` qua nửa đêm, `activeMembers + anonymousVisitors > uniqueVisitors`, mở nhiều tab tạo nhiều session | `[4-Đã sửa & Test PASS]` |
| `BUG-018` | 2026-11-29 | `avatarStorageService.js` / `cashbackController.js` / `public/app.js` / `public/styles.css` / `public/index.html` | Nâng cấp Upload & Crop Avatar: sửa mất cache BXH gây ảnh cũ 404 sau khi đổi avatar, thêm `cleanupOrphanAvatars` chống rác Storage, sửa EXIF orientation & downscale ảnh 12-48MP, thêm pinch-to-zoom/tappable `−`/`+`/proportional zoom, sửa nút đóng vỡ ký tự & padding Mobile Safe Area | `[4-Đã sửa & Test PASS]` |
| `BUG-019` | 2026-11-29 | `src/services/loyalty/rewardEngine.js` / `dbService.js` / `cashbackController.js` | Nâng cấp Hệ thống Thưởng BXH V2 (GĐ 1): sửa 3 lỗi P0/P1 cũ — (1) `cashback_boost` chỉ gửi thông báo mà không cộng tiền thật & không có trần `maxCapVnd`; (2) `periodTag` theo ngày `YYYY-MM-DD` cho phép chốt trùng cùng tháng/tuần (đổi sang canonical `seasonKey` + `UNIQUE(season_key, board_type)`); (3) kiểm tra `budgetLimit` nằm trong vòng lặp sau khi đã cộng Top 1/2 & gán nhầm loại sổ cái `'referral_bonus'` (chuyển pre-flight check trước khi ghi ledger & tách riêng `'leaderboard_reward'` / `'leaderboard_reward_clawback'`) | `[4-Đã sửa & Test PASS]` |
| `BUG-020` | 2026-11-30 | `cashbackController.js` / `postgresRepository.js` / `public/app.js` / `public/index.html` | Đơn hàng phát sinh không rõ User (`userId: null`, `userCode: clickId`): (1) Access cookie `hts_auth` hết hạn sau 1h khiến `/api/convert` & `/api/compare/*/link` trả `200 OK` gắn `GUEST` mà `apiFetch` không refresh token, đồng thời UI chỉ kiểm tra `!authToken` nên không báo chưa đăng nhập; (2) thẻ kết quả khách chưa đăng nhập vẫn hiện nút xanh "Sẵn sàng mua nhận hoàn tiền"; (3) thiếu bộ lọc & nút gắn khách cho đơn `unassigned` ở Admin | `[4-Đã sửa & Test PASS]` |
| `BUG-020` | 2026-11-29 | `cashbackController.js` / `index.html` / `app.js` / `styles.css` / `adminMobile.*` | Audit Quản lý Đơn hàng Admin — Đợt 1 (`ORD-01`, `ORD-04`, `ORD-05`, `ORD-08`): KPI ghi cứng `(30%)` gây hiểu nhầm & gộp chung đã duyệt/chờ duyệt; bảng Desktop bẻ dòng Mã đơn/Ngày/Khách & thiếu cột Lợi nhuận; thanh tab Admin Mobile 5 tab bị rớt xuống 2 hàng | `[4-Đã sửa & Test PASS]` |
| `BUG-021` | 2026-11-29 | `cashbackController.js` / `postgresRepository.js` / `index.html` / `app.js` / `styles.css` / `adminMobile.*` | Audit Quản lý Đơn hàng Admin — Đợt 2 (`ORD-03`, `ORD-06`, `ORD-07`, `ORD-09`, `ORD-11`): cụm nút thao tác Web lộn xộn dễ bấm nhầm tiền; thiếu kiểm soát `expectedCurrentStatus` & cảnh báo ví âm khi hoàn tác duyệt; thiếu chip lọc trạng thái nhanh kèm bộ đếm server; thanh Bottom Nav Mobile chen 6 mục khi đăng nhập Admin | `[4-Đã sửa & Test PASS]` |
| `BUG-022` | 2026-11-29 | `cashbackController.js` / `postgresRepository.js` / `index.html` / `app.js` / `styles.css` / `adminMobile.css` | Audit Quản lý Đơn hàng Admin — Đợt 3 (`ORD-02`, `ORD-10`): chặn xóa cứng trực tiếp đơn đã `approved` (trả `409 ORDER_APPROVED_DELETE_BLOCKED`); thêm lọc khoảng ngày `dateFrom`/`dateTo`, chọn `20/50/100` dòng/trang, Xuất CSV chuẩn Excel (UTF-8 BOM, bọc mã đơn, chống formula injection), và refresh nhẹ `GET /api/admin/orders?includeStats=1` không tải lại toàn Dashboard | `[4-Đã sửa & Test PASS]` |
| `BUG-023` | 2026-11-30 | `server.js` / `cashbackController.js` / `dbService.js` / `sessionManager.js` / `app.js` / `sw.js` | Khắc phục triệt để sau Audit `BUG-020`: (1) Bỏ fallback tạo `GUEST` click khi `refresh` thất bại sau `401 SESSION_REFRESH_REQUIRED`; (2) đưa `guardExpectedSession` chạy TRƯỚC rate-limiter trên đúng 3 endpoint tạo link và gỡ khỏi `/api/deals/home` & `/api/compare/{tiktok,shopee}`; (3) tạo `public/sessionManager.js` đồng bộ đa tab (`navigator.locks` + `BroadcastChannel` + `storage`) & proactive refresh theo `accessExpiresAt`; (4) chuẩn hóa endpoint `assign-user` + `revert-assignment` chống gõ nhầm mã xóa `userId=null`, trùng SĐT (`409`), khóa chéo user deterministic & index PG `idx_orders_unassigned_created`; (5) chặn reload giả lúc cài SW lần đầu giúp popup bàn phím 360px PASS | `[4-Đã sửa & Test PASS]` |

---

## Chi tiết từng lỗi & Lưu ý chống tái phát

### `BUG-001` — Đồng bộ Postgres cắt nhầm user (2026-11-20 · `128dd38`, `d07c50b`)
* **Module:** `src/services/dbService.js`, `src/repositories/postgresRepository.js`
* **Nguyên nhân:** Logic sync cũ xóa bản ghi user không có trong bộ nhớ tạm khi cold start.
* **Giải pháp:** Bỏ destructive user pruning, luôn bảo toàn tài khoản & đảm bảo Admin tồn tại; mọi thao tác xóa user chỉ là soft-delete (`isDeleted = true`).
* **Lưu ý chống tái phát:** Tuyệt đối không xóa vật lý bảng `users` trong bất kỳ luồng sync hay Admin action nào.

### `BUG-004` — Link Video TikTok & Fallback deeplink làm mất đơn (2026-11-25 · `054665f`, `6480979`)
* **Module:** `src/services/tiktokService.js`
* **Biểu hiện:** Khách dán link Video/Live TikTok hoặc khi AccessTrade v2 lỗi, hệ thống fallback sang deeplink không có tracking chuẩn dẫn tới rớt đơn.
* **Giải pháp:** Chặn link Video/Nội dung với thông báo hướng dẫn lấy link sản phẩm; bỏ fallback deeplink mù khi AT v2 lỗi; kiểm tra `aff_url` bắt buộc chứa `subId`.
* **Kiểm thử:** `tests/test_accesstrade_resilience.js` (12/12 PASS).

### `BUG-005` & `BUG-006` — Thu hồi phiên & Báo lỗi gửi mail OTP (2026-11-25 · `e229e85`)
* **Module:** `src/services/cashbackController.js`, `src/services/dbService.js`
* **Giải pháp:** Gọi `revokeUserSessions(userId)` khi Admin đổi mật khẩu, khóa/mở khóa, lưu trữ user, hoặc đổi mật khẩu Admin. Kiểm tra `mailResult.sent` ở `/api/auth/forgot-password` (trả `503 MAIL_DELIVERY_FAILED` nếu lỗi). Thêm `pruneExpiredAuthRecords()` vào Cron.
* **Kiểm thử:** `npm test` (37/37 PASS).

### `BUG-011` — AccessTrade Postback chưa bắn đơn về (2026-11-27)
* **Module:** Vercel Env + AccessTrade `/tool/post_back` + `webhookSecurityService.js`
* **Nguyên nhân:** (1) Postback trên AccessTrade trỏ domain cũ `hoantienshop.vercel.app` với chuỗi mẫu `{SECRET_POSTBACK_TOKEN}`; (2) Production chưa có biến `POSTBACK_TOKEN` khiến `verifyWebhookRequest` trả `403`.
* **Giải pháp:** Cấu hình `POSTBACK_TOKEN` trên Vercel Production, Redeploy, cập nhật Postback URL trên AccessTrade về `https://hoantiensan.online/api/webhooks/accesstrade?token=...`.
* **Kiểm thử:** Bắn test thật lên production: token sai $\rightarrow$ `401`, token đúng với `{order_id}` $\rightarrow$ `200 { status: 'ok', testPing: true }`; E2E 5 bước TikTok $\rightarrow$ Postback $\rightarrow$ Ví PASS.

### `BUG-012` — Hay báo "mất mạng" giả trên Mobile (2026-11-27 · `b3e09b7`)
* **Module:** `public/app.js` (`apiFetch`, `showConnectionNotice`), `public/sw.js` (`navigationResponse`)
* **Nguyên nhân:** (1) Chuyển app sang Shopee/TikTok khiến OS ngắt `fetch` ném `TypeError: Load failed`, kích hoạt banner đỏ; (2) Request phụ (`/api/preview`, `/api/compare/*`) lỗi cũng bật banner toàn trang; (3) Thiếu `hideConnectionNotice()` nên banner dính mãi dù mạng đã hồi phục; (4) `sw.js` văng thẳng `offline.html` thay vì dùng cache shell `/`.
* **Giải pháp:** Thêm `hideConnectionNotice()` tự ẩn khi `online` hoặc request thành công; auto-retry 1 lần (400ms) cho `GET` bị `Load failed`; thêm `silentConnectionNotice: true` cho request phụ và ẩn khi `visibilityState === 'hidden'`; `sw.js` fallback về cache `/` trước `offline.html`.
* **Kiểm thử:** `tests/pwa-startup.e2e.js` PASS + kiểm thử 4 kịch bản `apiFetch` PASS.
* **Lưu ý chống tái phát:** Khi sửa `apiFetch`, phải giữ guard `typeof hideConnectionNotice === 'function'` và `typeof document !== 'undefined'` vì `tests/pwa-startup.e2e.js` chạy `apiFetch` trong `vm.runInNewContext` không có DOM.

### `BUG-013` — So sánh giá TikTok $\rightarrow$ Shopee trả sản phẩm không liên quan (2026-11-27 · `0625d71`, sau đó nâng cấp sang `src/services/compare/*`)
* **Module:** `src/services/tiktokCompareService.js` $\rightarrow$ `src/services/compare/*`
* **Biểu hiện:** Dán `[LIVE] Đồ dùng trẻ em N. ú.m Greenfinger Bebegrow mềm mại, chịu nhiệt tốt` (179k) trả về vải ủi, ván trượt, xẻng cào (46k–54k).
* **Nguyên nhân:** Không gộp từ lách kiểm duyệt (`N. ú.m`); fallback query lấy 5 từ đầu cắt mất thương hiệu `Greenfinger Bebegrow`; thiếu chốt chặn thương hiệu (Brand Gate) và ngưỡng khớp thấp (`0.34`).
* **Giải pháp:** Chuẩn hóa từ lách kiểm duyệt (`N. ú.m` $\rightarrow$ `Núm`), giữ thương hiệu trong fallback query, thêm Brand Gate, sau đó module hóa hoàn chỉnh thành `src/services/compare/*` với `brandDictionary.js` và `productMatcher.js`.
* **Kiểm thử:** `tests/test_tiktok_compare.js` PASS + `npm run test:compare-accuracy`.

### `BUG-014` — Lộ mật khẩu trên Toast & thiếu xác nhận tài chính ở `#userManageModal` (2026-11-27 · `0625d71`)
* **Module:** `public/index.html`, `public/app.js`, `public/styles.css`, `public/adminMobile.js`
* **Nguyên nhân:** `btnGenerateRandomPwd` gọi `showToast('... ' + pwd)`; `btnAdjustUserBalance` và `btnToggleUserLock` không có `askUserConfirm`; preview số dư phụ thuộc `adminMobile.js`.
* **Giải pháp:** Xóa mật khẩu khỏi toast; thêm tự ẩn mật khẩu tạm sau 60s; tích hợp Segmented Toggle Cộng/Trừ + Preview Trước/Sau trực tiếp trong `index.html`/`app.js` + bắt buộc `askUserConfirm` cho điều chỉnh số dư & khóa tài khoản.
* **Kiểm thử:** Playwright E2E 6 viewport (`1280`, `320`, `360`, `375`, `390`, `430`) PASS 6/6 + `npm run lint` PASS.

### `BUG-015` — Kiểm toán Bảng Xếp Hạng V5 (2026-11-28)
* **Module:** `src/services/cashbackController.js`, `src/services/dbService.js`, `src/services/userMapper.js`, `public/app.js`, `public/sw.js`
* **Nguyên nhân:** (1) `notifyOrderEvent()` ở top-level gọi `triggerLeaderboardRankNotifications` khai báo trong closure `registerCashbackRoutes` gây lỗi ESLint `no-undef` và không kích hoạt thông báo; (2) báo vượt hạng giả khi người dẫn đầu mua thêm đơn; (3) thiếu cột `lb_notify_disabled` trong PostgreSQL `users`; (4) khối CTA hardcode `#4` kể cả khi chỉ có 1–2 user; (5) Sticky My Rank Bar chưa theo dõi `#leaderboardSideMyCard` trên Mobile.
* **Giải pháp:** Thêm module-level hook `leaderboardRankNotifyHook`; chỉ báo `lb_overtaken` khi `rankDelta` thực sự thay đổi; bổ sung cột PG `lb_notify_disabled`; tính động `nextOpenRank = Math.min(4, list.length + 1)`; mở rộng `IntersectionObserver` theo dõi cả `#leaderboardSideMyCard`.
* **Kiểm thử:** `npm run lint` (0 lỗi), 4 bộ test hồi quy PASS 100%, Playwright 8 viewport (`320`–`1920px`) × 2 tab PASS 16/16 (`0px` overflow, `0` lỗi JS).

### `BUG-016` — Rơi trường attribution `source` & `deal_group` của `clicks` trên PostgreSQL (2026-11-28)
* **Module:** `src/services/dbService.js` (`clicks` DDL, `appendClickRecords`, `findClickById`, PG state hydrate)
* **Nguyên nhân:** Các endpoint `/api/compare/*/link` gắn `source` (`compare_sp_to_tt`, `compare_tt_to_sp`, `home_deal_shelf`) và `dealGroup` vào `clickRecord`, nhưng bảng `clicks` trên PostgreSQL chỉ có 9 cột cũ nên dữ liệu attribution bị bỏ qua khi lưu vào DB.
* **Giải pháp:** Thêm idempotent `ALTER TABLE clicks ADD COLUMN IF NOT EXISTS source TEXT; ALTER TABLE clicks ADD COLUMN IF NOT EXISTS deal_group TEXT;`, cập nhật `INSERT` trong `appendClickRecords` và map lại trong `finalClicks` & `findClickById`.
* **Kiểm thử:** Thêm `tests/compare/test_affiliate_attribution.js` PASS, chạy lại 5 bộ test compare/deals + `npm run lint` (0 lỗi).

### `BUG-020` — Audit Quản lý Đơn hàng Admin — Đợt 1 (`ORD-01`, `ORD-04`, `ORD-05`, `ORD-08`, 2026-11-29)
* **Module:** `src/services/cashbackController.js`, `public/index.html`, `public/app.js`, `public/styles.css`, `public/adminMobile.css`, `public/adminMobile.js`, `public/sw.js`
* **Biểu hiện:** (1) Thẻ KPI hiển thị cứng `Lợi Nhuận Ròng Của Bạn (30%)` và gộp đơn `approved` + `pending` không phân tách; (2) Bảng đơn hàng Desktop bẻ dòng giữa chừng ở Mã đơn, Ngày, Mã khách và thiếu cột Lợi nhuận thực tế; (3) Thanh tab Admin Mobile bị rớt nút thứ 5 (`LiLa Analytics`) xuống hàng 2 do grid cố định 4 cột.
* **Giải pháp:** Tách chỉ số `confirmed*` / `pending*` trong `GET /api/admin/dashboard` và hiển thị `.stat-sub` dưới 4 thẻ KPI; nâng cấp bảng lên 10 cột (`Lợi nhuận` = `adminShareAmount`, `white-space: nowrap` cho Ngày/Mã đơn/Khách/Tiền, copy mã đơn 1 chạm, cập nhật cả 2 block CSS Desktop & ánh xạ `nth-child` Mobile); chuyển `.admin-tabs-nav` Mobile sang cuộn ngang 1 hàng + nhãn gọn `Thống kê`.
* **Kiểm thử:** `npm run lint` (0 lỗi), `tests/test_due_diligence_fixes.js` (7/7 PASS), `tests/test_security_audit_remediation.js` PASS, Playwright E2E Desktop `1280px` & Mobile `360px`/`390px` PASS (`snLines=1`, `dateLines=1`, `userLines=1`, 5 tab 1 hàng, 0px overflow).
* **Lưu ý chống tái phát:** `public/styles.css` có **2** block quy tắc Desktop cho `#admTabOrders .admin-data-table` (~dòng 6079 và ~dòng 10145) và `public/adminMobile.css` ánh xạ cell theo `td:nth-child(N)` — khi thêm/bớt cột bảng đơn hàng phải đồng bộ cả 3 nơi và cập nhật `tests/test_due_diligence_fixes.js`.

### `BUG-023` — Kế hoạch khắc phục triệt để Attribution Session đa tab & Admin Gắn khách an toàn (2026-11-30)
* **Module:** `server.js`, `src/services/cashbackController.js`, `src/services/dbService.js`, `public/sessionManager.js`, `public/app.js`, `public/index.html`, `public/sw.js` (`lila-pwa-v76`)
* **Nguyên nhân phát hiện khi Audit `BUG-020`:**
  1. `apiFetch` khi gặp `401 SESSION_REFRESH_REQUIRED` nếu `refreshAuthSession()` thất bại vẫn xóa session rồi retry lại request đó dưới danh nghĩa `GUEST`, tạo click/link mù thay vì dừng lại yêu cầu đăng nhập.
  2. `rejectIfExpectedSessionExpired` đặt sau `convertIpLimiter` / `convertLimiter` và áp dụng nhầm cả lên `GET /api/deals/home` và search đối chiếu; CORS chưa khai báo `X-Lila-Session-Expected` và `credentials: true`.
  3. Chưa có đồng bộ đa tab (`navigator.locks` + `BroadcastChannel`), chưa có proactive refresh trước khi `hts_auth` hết hạn (phải trả `accessExpiresAt`), còn 2 listener `visibilitychange` và SW `controllerchange` tự reload ngay lần đầu chưa có controller (làm hỏng đo đạc `kb-open` / làm mới trang đột ngột).
  4. `POST /api/admin/orders` dùng `.find()` theo SĐT/Mã (dễ nhầm nếu trùng SĐT hoặc ghi `userId = null` khi gõ sai mã), thiếu endpoint riêng cho Gắn khách + Hoàn tác an toàn trên đơn chưa duyệt.
* **Giải pháp:**
  1. Thêm `guardExpectedSession` chạy **trước** mọi rate-limiter trên đúng 3 endpoint tạo link (`/api/convert`, `/api/compare/shopee/link`, `/api/compare/tiktok/link`); bỏ `rejectIfExpectedSessionExpired` khỏi `/api/deals/home` và 2 endpoint search; trả `accessExpiresAt` ở `register`/`login`/`refresh`/`user/me`.
  2. Tạo `public/sessionManager.js` (`window.LilaSession`) quản lý single-flight + `navigator.locks` + `BroadcastChannel('lila_auth_sync')` + `storage` fallback + proactive timer 4 phút trước hết hạn + 1 `visibilitychange` duy nhất; sửa `apiFetch` dừng ngay khi refresh thất bại (giữ link đã dán, mở popup đăng nhập, tuyệt đối không tạo `GUEST` click); Compare & Home Deals cảnh báo/xác nhận trước khi mở link ở trạng thái khách; sửa `hadController` cho SW `controllerchange`.
  3. Chuẩn hóa `POST /api/admin/orders/:id/assign-user`, `POST /api/admin/orders/:id/revert-assignment` (`withOrderedUserLocks`, `resolveUniqueMemberByQuery`, `isValidVnPhone`, chặn đổi user đơn `approved`/`cancelled`, `expectedUserId`/`expectedCurrentStatus`, tính lại VIP rate, `lastAssignmentSnapshot`, audit log đầy đủ) + index PG `idx_orders_unassigned_created` + Toast Hoàn tác 6s.
* **Kiểm thử:** `npm run lint` (0 lỗi); `npm test` (`41/41` PASS 100%, gồm `test_session_attribution_guard.js`, `test_admin_order_assign.js`, `test_mobile_keyboard_popups.js`); Playwright E2E `tests/test_session_multitab.e2e.js`, `tests/guest-to-login-convert.e2e.js` & `tests/test_loyalty_reward_engine.js` PASS.
