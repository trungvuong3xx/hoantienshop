# CHANGELOG — LiLa Cashback

> **Cập nhật lần cuối:** 2026-11-30  
> Ghi nhận các mốc nâng cấp quan trọng đã triển khai trên nhánh `main`.

---

## 2026-11-30
* **Khắc phục triệt để Attribution Session đa tab, Guard Rate-limit & Admin Gắn khách an toàn (`lila-pwa-v76`, `BUG-023`):**
  * **Kiến trúc Session tập trung (`public/sessionManager.js`, `public/app.js`, `server.js`):** Tạo `window.LilaSession` dùng `navigator.locks` + `BroadcastChannel` + `storage` fallback, proactive refresh trước 4 phút theo `accessExpiresAt` trả về từ auth/me endpoints; sửa `apiFetch` dừng ngay khi refresh thất bại (giữ nguyên link đã dán, mở popup đăng nhập, **không bao giờ retry thành `GUEST` click**); cấu hình `guardExpectedSession` chạy **trước** rate-limiter trên đúng 3 endpoint tạo link và thêm `credentials: true` + `X-Lila-Session-Expected` vào CORS; vá lỗi SW `controllerchange` reload lần cài đầu tiên.
  * **Compare & Kệ Deal (`public/app.js`):** Cảnh báo và yêu cầu đăng nhập trước khi mở tab hoặc ghi click `GUEST` khi người dùng chưa đăng nhập.
  * **Admin Gắn khách an toàn (`src/services/cashbackController.js`, `src/services/dbService.js`):** Bổ sung `POST /api/admin/orders/:id/assign-user` & `revert-assignment` (dùng `withOrderedUserLocks`, `.filter()` chặn trùng SĐT `409`, chặn sai SĐT `400`/sai mã `404` không làm mất `userId`, chặn đổi khách đơn `approved`/`cancelled` `409`, snapshot Hoàn tác 6s, audit log chi tiết, tính lại tỷ lệ VIP) và partial index PostgreSQL `idx_orders_unassigned_created`.
  * **Kiểm thử:** `npm run lint` 0 lỗi; `npm test` **41/41** PASS (gồm `test_session_attribution_guard.js`, `test_admin_order_assign.js`, `test_mobile_keyboard_popups.js`); Playwright `test_session_multitab.e2e.js`, `guest-to-login-convert.e2e.js`, `test_loyalty_reward_engine.js` PASS.
* **Vá lỗi rớt định danh User khi tạo link & Bổ sung lọc/gắn khách cho đơn `Chưa gắn khách` (`lila-pwa-v75`, `BUG-020`):**
  * **Chống hết hạn phiên ngầm (`cashbackController.js`, `public/app.js`):** Bổ sung header `X-Lila-Session-Expected: 1` từ `apiFetch` và helper `rejectIfExpectedSessionExpired` trên `/api/convert`, `/api/compare/*/link`, `/api/deals/home` để trả `401 SESSION_REFRESH_REQUIRED` trước khi tạo `clickId` `GUEST`, buộc trình duyệt tự xoay `hts_refresh` lấy cookie mới (hoặc đồng bộ đăng xuất & báo rõ); bổ sung tự làm mới phiên khi quay lại tab sau > 20 phút.
  * **Chống nhầm lẫn cho khách chưa đăng nhập (`public/app.js`, `public/styles.css`):** Kiểm tra `data.isLoggedIn !== false`, chuyển nhãn đầu thẻ thành cảnh báo vàng `⚠️ Chưa đăng nhập — Không tính hoàn`, đưa hộp nhắc kèm nút **Đăng nhập để nhận hoàn tiền** lên ngay trên nút mở app ở Convert, So sánh giá và Kệ Deal.
  * **Quản trị đơn chưa rõ khách (`postgresRepository.js`, `public/index.html`, `public/app.js`):** Thêm chip lọc **Chưa gắn khách** (`status=unassigned` + bộ đếm), hiển thị badge `Chưa rõ khách` + mã click gốc + nút **Gắn khách** mở thẳng modal chỉnh sửa và focus vào ô Mã KH/SĐT.
  * **Kiểm thử:** `npm run lint` 0 lỗi; `node tests/test_session_attribution_guard.js`, `tests/test_upsert_order.js`, `tests/compare/test_affiliate_attribution.js` PASS.

## 2026-11-29
* **Quản trị Đơn hàng & Đối soát Admin — Đợt 3 (`ORD-02`, `ORD-10`, Lọc ngày, Page size, Xuất CSV chuẩn Excel, `lila-pwa-v69`):**
  * **Chặn xóa cứng đơn đã duyệt (`ORD-02`):** `POST /api/admin/orders/delete` trả `409 ORDER_APPROVED_DELETE_BLOCKED` nếu đơn đang ở trạng thái `approved` (yêu cầu Hoàn tác về `pending` trước khi xóa); menu `⋯` trên UI hiển thị rõ trạng thái cần hoàn tác.
  * **Lọc khoảng ngày, chọn số dòng/trang & Xuất CSV chuẩn Excel:** Bổ sung `dateFrom`/`dateTo` (giờ VN UTC+7) vào `queryOrdersPaginated` & `computeOrderStatusCounts`; thêm chọn `20 / 50 / 100` dòng/trang; thêm `GET /api/admin/orders/export` xuất CSV có UTF-8 BOM, bọc mã đơn dài dạng Excel text (`="SN"`) chống biến dạng khoa học, và chặn CSV formula injection (`=`, `+`, `-`, `@`).
  * **Cập nhật nhẹ không reload toàn Dashboard (`ORD-10`):** `GET /api/admin/orders?includeStats=1` trả kèm `stats` KPI; mọi thao tác duyệt/hoàn tác/hủy/khôi phục/xóa chỉ refresh nhẹ KPI + trang đơn hiện tại, không tải lại toàn bộ Users/Withdrawals/Settings.
  * **Kiểm thử:** `npm run lint` 0 lỗi; `test_due_diligence_fixes.js` (7/7) & `test_security_audit_remediation.js` PASS; Playwright E2E + API Đợt 3 PASS (`409` chặn xóa đơn duyệt, lọc ngày, CSV BOM + chống formula injection, 0 lời gọi `/api/admin/dashboard` sau khi duyệt, Mobile 360px 0px overflow).
* **Quản trị Đơn hàng & Đối soát Admin — Đợt 2 (`ORD-03`, `ORD-06`, `ORD-07`, `ORD-09`, `ORD-11`, `lila-pwa-v67`):**
  * **Bảo vệ thao tác tài chính & Concurrency (`cashbackController.js`, `app.js`):** Bổ sung `expectedCurrentStatus` (trả `409 ORDER_STATUS_CONFLICT` khi trạng thái đã bị thay đổi bởi thao tác khác), cảnh báo `409 NEGATIVE_WALLET_WARNING` khi hoàn tác/hủy đơn đã duyệt mà số dư khả dụng của khách nhỏ hơn tiền hoàn (bắt buộc Admin xác nhận lần 2 với `confirmNegativeWallet: true`), ghi `previousStatus` vào Audit Log; thêm Toast **`Đã duyệt đơn #SN (+Xđ) · Hoàn tác`** hiển thị 5 giây cho phép thu hồi nhanh bằng 1 chạm.
  * **Chuẩn hóa cụm nút Web & Mobile (`ORD-06`, `ORD-07`):** Quy nhất toàn bộ dòng đơn hàng thành **1 nút thao tác chính** (`Duyệt` / `Hoàn tác` / `Khôi phục`) + **menu phụ `⋯`** (`<details class="ord-more-menu">`: Chỉnh sửa, Từ chối/Hủy đơn, Xem lý do hủy, Xóa đơn), tự đóng khi mở dòng khác/bấm ra ngoài/nhấn `Escape`; thu gọn khoảng đệm thẻ đơn đã duyệt/đã hủy trên Mobile.
  * **Chip lọc trạng thái nhanh + `statusCounts` từ server (`ORD-09`):** Bổ sung `computeOrderStatusCounts` trong `postgresRepository.js` trả bộ đếm `all/pending/approved/cancelled` theo đúng `q` và `platform` hiện tại; thêm hàng chip lọc nhanh (`Tất cả`, `Chờ đối soát`, `Đã duyệt`, `Đã huỷ`) đồng bộ 2 chiều với dropdown `#admOrderStatusFilter`.
  * **Bottom Nav Mobile 5 mục gọn gàng (`ORD-11`):** Giữ thanh điều hướng đáy Mobile cố định **5 mục** (ẩn `#mobileNavAdminBtn`), chuyển lối tắt **Admin** lên thanh header trên cùng (`#headerMobileAdminBtn`, chỉ hiện với tài khoản `role === 'admin'`).
  * **Kiểm thử:** `npm run lint` 0 lỗi; `test_due_diligence_fixes.js` (7/7) & `test_security_audit_remediation.js` PASS; Playwright E2E + API Đợt 2 PASS (`409` conflict/negative wallet, 5s Undo Toast hoàn tác thật, Desktop `1280px` & Mobile `360px`/`390px` 0px overflow, 5 mục bottom nav).
* **Quản trị Đơn hàng & Đối soát Admin — Đợt 1 (`ORD-01`, `ORD-04`, `ORD-05`, `ORD-08`, `lila-pwa-v66`):**
  * **KPI đối soát chính xác (`cashbackController.js`, `index.html`, `app.js`):** Bỏ nhãn cứng `(30%)` trên thẻ **Lợi Nhuận Ròng Thực Tế** (vì thực tế là trung bình gia quyền VIP/Custom Rate); bổ sung chỉ số tách biệt `Duyệt` (confirmed) và `Chờ` (pending) vào `GET /api/admin/dashboard` và hiển thị phụ dưới cả 4 thẻ KPI tổng toàn sàn.
  * **Bảng đơn hàng Desktop 10 cột chuẩn đối soát (`index.html`, `app.js`, `styles.css`):** Bổ sung cột **Lợi nhuận** (`adminShareAmount = netCommission - userCashbackAmount`, gắn nhãn `Dự kiến` cho đơn chờ duyệt), hiển thị tỷ lệ chia sẻ dưới **Hoàn khách**, nút sao chép nhanh mã đơn 1 chạm (`[data-copy-order-sn]`), nền nhấn nhẹ cho hàng `pending`; khóa `white-space: nowrap` cho Ngày (`dd/MM/yyyy`), Mã đơn (monospace), Khách và các cột tiền để không còn bị bẻ dòng giữa chừng.
  * **Sửa thanh tab Admin Mobile 5 tab & Card 10 cột (`adminMobile.css`, `adminMobile.js`):** Chuyển `.admin-tabs-nav` từ lưới 4 cột sang thanh cuộn ngang 1 dòng (`flex-wrap: nowrap`), thêm nhãn gọn `analytics: 'Thống kê'`, và cập nhật lại toàn bộ ánh xạ `nth-child` cho Card Đơn hàng Mobile 10 cột (lưới tài chính 2×2).
  * **Kiểm thử:** `npm run lint` 0 lỗi; `tests/test_due_diligence_fixes.js` (7/7 PASS) & `tests/test_security_audit_remediation.js` PASS; Playwright E2E Desktop `1280px` + Mobile `360px`/`390px` PASS (`snLines=1`, `dateLines=1`, `userLines=1`, 5 tab cùng 1 hàng, 0px tràn ngang).
* **Hệ thống Loyalty & Phần thưởng Bảng Xếp Hạng V2 — Hoàn thiện cả 3 Giai đoạn (`lila-pwa-v68`, `BUG-019`):**
  * **GĐ 1 — Động cơ thưởng 2 bảng độc lập & Sửa 3 lỗi P0/P1 (`src/services/loyalty/rewardEngine.js`, `dbService.js`, `cashbackController.js`):** Tách cấu hình 100% giữa **Đại Gia LiLa** (`spend`) & **Vua Hoàn Tiền** (`cashback`), whitelist đúng 5 loại thưởng (`badge`, `avatar_frame`, `wallet_bonus`, `cashback_boost` có trần cứng `maxCapVnd`, `perk`), chống chốt trùng theo `seasonKey` + `UNIQUE(season_key, board_type)`, pre-flight kiểm tra ngân sách, tách sổ cái `'leaderboard_reward'` / `'leaderboard_reward_clawback'`, nối cộng thưởng `cashback_boost` thật vào `upsertNetworkOrder`, hiển thị Khung Avatar (`gold`/`silver`/`bronze`/`top10`), Huy hiệu mùa, Highlight BXH (`lb_highlight`) và gắn nhãn `⚡ Ưu tiên rút nhanh` (`fast_withdraw`) trong danh sách Rút tiền Admin.
  * **GĐ 2 — Tự động hóa Cron, Thưởng phụ 0đ, Lịch sử mùa giải & Báo cáo ROI:** Tích hợp `autoSnapshotEndedSeasons` vào Cron `/api/cron/sync-shopee` (và nút thủ công Admin) tự đóng Snapshot kỳ trước ở trạng thái `pending_review` chờ Admin duyệt; tự động tặng huy hiệu 0đ **🌟 Tân binh Top 10** & **🚀 Bứt phá mùa giải**; bổ sung API & UI **Lịch sử mùa giải / Bảng Vàng** (`/api/leaderboard/seasons`, `/api/leaderboard/my-history`), **Thẻ Quyền lợi & Tiến độ Boost** trong Hồ sơ (`#account`), Bottom Sheet **Thể lệ & Quà**, và tab **📊 Báo cáo ROI mùa giải** (`/api/admin/leaderboard/roi`, đo `Chi phí thưởng / Hoa hồng ròng LiLa` so với ngưỡng ≤ 20% + tỷ lệ quay lại).
  * **GĐ 3 — Mở rộng Top 1–20, Chuỗi giữ hạng & Chiến dịch Cao điểm (11.11 / 12.12 / Tết):** Mở rộng dải thưởng tới Top 20 kèm **Mẫu 5: Chiến dịch Cao điểm** (`peak_campaign`), tự tính **🔥 Chuỗi giữ hạng Top 10 nhiều kỳ liên tiếp** (`season_streak`), thêm thanh mục tiêu gần cho Top 4–10 & Top 11+, và Ribbon sự kiện chiến dịch trên Bảng xếp hạng.
  * **Kiểm thử:** `npm run lint` 0 lỗi; `node tests/test_loyalty_reward_engine.js` PASS 100% toàn bộ GĐ 1–3.
* **Nâng cấp toàn diện Trung Tâm Trợ Giúp & FAQ (`public/faq.js`, `lila-pwa-v63`):**
  * Tái cấu trúc từ 5 câu hỏi tĩnh thành **Trung tâm trợ giúp tập trung (29 câu hỏi / 8 chủ đề)** đối chiếu 100% với mã nguồn & cấu hình thực tế của LiLa (không đưa tính năng nội bộ Admin/Analytics vào FAQ công khai, không bịa chính sách chưa xác minh).
  * Sửa 4 nội dung cũ/sai lệch (đơn hàng & gửi mã đơn nằm ở tab Đơn hàng thay vì Ví; bỏ công thức nội bộ `70% / 10% thuế` và cập nhật đúng 4 hạng VIP; cập nhật TikTok Shop Postback & chặn link Video/Live; bổ sung hướng dẫn So sánh giá 2 chiều, Kệ Deal, Đổi Avatar, BXH + quyền riêng tư, Giới thiệu bạn bè, cài PWA).
  * Tự động đồng bộ mức rút tối thiểu (`minWithdrawAmount`) và thưởng giới thiệu (`referralBountyAmount`) từ `/api/public-config`.
  * Bổ sung tìm kiếm thời gian thực **tiếng Việt có dấu / không dấu / từ đồng nghĩa**, nút xóa từ khóa, bộ lọc chủ đề kèm bộ đếm, khu vực **Câu hỏi quan trọng**, Accordion mượt, nút điều hướng trực tiếp sang các tab thật (`home`, `orders`, `wallet`, `leaderboard`, `account`) và nút **Lên đầu trang**.
  * **Kiểm thử:** `npm run lint` 0 lỗi, Playwright E2E `tests/test_faq_help_center.js` trên Mobile `360px` PASS toàn bộ.
* **Nâng cấp toàn diện Thông Tin Đơn Hàng (Order Details Bottom Sheet / Modal, `lila-pwa-v61`):**
  * **Header & Footer cố định + Theme-safe (`index.html`, `styles.css`):** Thêm tiêu đề `Thông tin đơn hàng` tách biệt với thanh kéo trên Mobile và nút đóng `36×36px`; cố định thanh nút hành động `.ord-detail-footer` có `env(safe-area-inset-bottom)` ở đáy popup; chuyển toàn bộ màu cứng (`#ffffff`, `#f8fafc`, `#0f172a`) sang biến CSS theme (`--bg-card`, `--bg-soft`, `--border`, `--text-main`, `--text-muted`).
  * **Timeline 3 bước có thanh nối tiến trình (`app.js`, `styles.css`):** Phản ánh chính xác 100% trạng thái thực từ Backend (`pending`: chỉ Bước 1 xanh, Bước 2 vàng đang kiểm tra, Bước 3 chờ duyệt; `approved`: cả 3 bước xanh; `cancelled`/`claimRejected`: Bước 2 đỏ kèm lý do, Bước 3 nét đứt không cộng tiền).
  * **Chính xác dữ liệu & UX chi tiết:** Chuẩn hóa giờ Việt Nam `UTC+7` (`formatOrderDateVn`, chống `Invalid Date`), xử lý đơn duyệt `0đ` cashback không báo nhầm đã cộng tiền, hiển thị đúng mức chia sẻ VIP áp dụng `(sau thuế)`, thu gọn/mở rộng (`Xem thêm / Thu gọn`) tên sản phẩm dài > 88 ký tự, và hiệu ứng phản hồi màu xanh khi sao chép mã đơn.
  * **Kiểm thử:** `npm run lint` 0 lỗi, `tests/test_upsert_order.js` PASS 7/7, Playwright E2E trên Mobile `360px` PASS toàn bộ 3 trạng thái & không tràn ngang.
* **Kiểm toán & Nâng cấp toàn diện Upload/Crop Ảnh Đại Diện (`lila-pwa-v60`, `BUG-018`):**
  * **Crop & Hiệu suất ảnh (`public/app.js`):** Dùng `createImageBitmap(file, { imageOrientation: 'from-image' })` chống xoay sai chiều ảnh điện thoại; tự downscale ảnh 12–48MP về tối đa `1400px` trước khi thao tác kéo/zoom để không treo Safari/Chrome Mobile; giải phóng bộ nhớ `ImageBitmap` + `ObjectURL` + canvas sau khi đóng; thêm multi-touch **pinch-to-zoom** (2 ngón), wheel-to-zoom, tỷ lệ pan 1:1 theo `stageRect`, giữ nguyên tâm khuôn mặt khi zoom, auto-refresh phiên khi gặp `401` + `X-Requested-With`.
  * **UI/UX & Mobile 320–430px (`public/index.html`, `public/styles.css`):** Thay nút đóng vỡ ký tự bằng SVG `✕` trong nút `36×36px`; thêm nút bấm `−` / `+` thực thụ kèm nhãn tỷ lệ zoom (`1.0x`) và spinner khi lưu; chuẩn hóa padding & Safe Area (`env(safe-area-inset-bottom)`); kích thước khung crop responsive `min(244px, 68vw, 38dvh)` không bị cắt nút trên màn nhỏ/xoay ngang.
  * **Backend Storage & Đồng bộ BXH (`avatarStorageService.js`, `cashbackController.js`):** Bổ sung `leaderboardCache.version = -1` ngay sau khi đổi avatar để BXH cập nhật tức thì không bị 404 ảnh cũ; thêm `cleanupOrphanAvatars(userId, keepAvatarId)` đảm bảo tối đa 1 bản ghi ảnh/user trong `user_avatars` (không bao giờ tích tụ rác Storage).
  * **Kiểm thử:** `npm run lint` 0 lỗi, Playwright E2E `tests/test_avatar_upload.js` PASS toàn bộ.

## 2026-11-27 — 2026-11-28
* **LiLa Analytics — Giai đoạn 3 Cải thiện Frontend & Trải nghiệm Mobile/Desktop (`AN-06`, `AN-08`, `AN-09`, `lila-pwa-v57`):**
  * **`AN-06`:** Thêm `AbortController` + sequence guard chống ghi đè kết quả khi đổi bộ lọc nhanh; bổ sung thanh báo lỗi `#admAnErrorBar` kèm nút **Thử lại** thay vì nuốt lỗi im lặng.
  * **`AN-08`:** Bổ sung phân trang `Trang trước / Trang sau` (kèm `total` & `hasMore` từ server) cho bảng **Thành viên** và **Timeline Modal**; đổi xuất CSV sang `fetch` + `Blob` + `<a download>` (không bị chặn popup).
  * **`AN-09`:** Bổ sung bộ lọc **Hôm qua**, **90 ngày**, **Nguồn truy cập** và **Thiết bị** xuyên suốt Backend/Frontend; chuyển 3 bảng Analytics trên Mobile (`<= 768px`, 320–430px) sang dạng **Card List xếp dọc** không cần cuộn ngang.
* **LiLa Analytics — Giai đoạn 2 Tối ưu Backend, Database & Hiệu suất (`AN-05`, `AN-07`):**
  * **`AN-05`:** Hoàn thiện `rollupDailyAnalytics()` tổng hợp đầy đủ 7 chỉ số (`visitors`, `unique_users`, `sessions`, `page_views`, `raw_clicks`, `valid_clicks`, `affiliate_clicks`) theo ngày giờ VN; nâng cấp `getAnalyticsDailyTrend()` hỗ trợ tới 90 ngày với cơ chế đọc lai (đọc ngày đã chốt từ `analytics_daily_rollups`, đọc ngày hiện tại/chưa chốt từ bảng raw).
  * **`AN-07`:** Thêm cột `last_view` trên `analytics_sessions` (auto-migrate `ADD COLUMN IF NOT EXISTS`) và bỏ hoàn toàn correlated subquery ở `/api/admin/analytics/realtime`; thêm composite index `idx_ae_created_type_valid (created_at DESC, event_type, is_valid)` và L1 RAM cache 30 giây cho `/overview`, `/funnel`, `/trend`.
* **LiLa Analytics — Giai đoạn 1 Sửa lỗi Độ Chính Xác Dữ Liệu (`AN-01` → `AN-04`, `lila-pwa-v56`):**
  * **`AN-01`:** Nâng cấp `upsertSession` cho phép cập nhật `traffic_source` (và `utm_*`, `referrer_host`, `ref_code`, `is_pwa`) từ `direct` lên nguồn thật khi client batch gửi sau server click; rút ngắn initial flush `public/analytics.js` xuống `300ms`.
  * **`AN-02`:** Chèn `analytics_events` trước (`ON CONFLICT DO NOTHING RETURNING`) rồi mới cộng delta vào `analytics_sessions` để chống đếm trùng khi retry; dedup `trackPageView` trong `2s` (chống đếm đôi `home` lúc boot); loại trừ hoàn toàn tài khoản `role === 'admin'` và view `#admin` ở cả Frontend & Backend.
  * **`AN-03`:** Đếm `pageViews` và `clicks` theo nguồn trực tiếp từ `analytics_events.created_at >= cutoff` (hết lệch số liệu khi phiên vắt qua nửa đêm `00:00` VN).
  * **`AN-04`:** Tách rạch ròi `anonymousVisitors` (loại trừ `visitor_id` đã có phiên đăng nhập trong cùng kỳ) ở cả `/overview` và `/realtime`; chuyển `session_id` sang `localStorage` timeout 30 phút để mở nhiều tab vẫn tính 1 Session duy nhất.
  * Mở rộng hồi quy trong `tests/test_analytics_p0.js` (`npm run lint` 0 lỗi, toàn bộ test PASS).
* **Thiết kế lại danh sách Bảng Xếp Hạng từ hạng #4+ (Mẫu A — Premium Compact Leaderboard Card, `lila-pwa-v53`):**
  * Chuyển danh sách `#4+` từ `<table>` sang `<ol class="lb-list">` với mini card phẳng đồng bộ Podium: huy hiệu số hạng tròn, avatar viền theo màu cấp bậc VIP, tên in đậm, pill cấp bậc có icon (mở Bottom Sheet VIP), số tiền căn phải theo màu tab; bỏ số đơn duyệt và thanh kéo `.lb-sheet-notch`, đổi tiêu đề thành `Từ hạng #4`.
  * Tính `aboveRank`, `gapToAbove`, `progressToAbove` ngay tầng server trong `GET /api/leaderboard` kèm lớp bảo vệ riêng tư (trả `null` nếu người hiện tại hoặc người phía trên bật `amountHidden`).
  * Hiển thị thanh tiến trình cạnh tranh (`Còn Xđ để vượt hạng #Y`), nhãn `Sắp vào Top 3` cho hạng `#4`, thẻ nhấn `BẠN` + nút `Mua sắm để vượt #X`, 2 hàng trống nét đứt `#5/#6` khi có 4–5 người, và nút `Xem thêm` phân trang client (8 dòng đầu, +10 mỗi lần bấm).
* **Kiểm toán toàn diện P0 + P1 + P2 & Xác minh Affiliate Attribution (2026-11-28):**
  * Kiểm chứng trực tiếp live redirect HTTP 301/302 và Publisher ID cho cả **Shopee** (`s.shopee.vn/an_redir` $\rightarrow$ `mmp_pid=an_17346310715`) và **TikTok Shop** (AccessTrade v2 `shorten.asia` $\rightarrow$ `go.isclix.com/deep_link/7110811489339796158/6648523843406889655` giữ nguyên `sub1` & `utm_source`).
  * Sửa `BUG-016`: Bổ sung cột `source` và `deal_group` cho bảng `clicks` trên PostgreSQL để giữ trọn attribution cho `compare_sp_to_tt`, `compare_tt_to_sp` và `home_deal_shelf`.
  * Bổ sung `tests/compare/test_affiliate_attribution.js`; xác minh 5 bộ test + `npm run lint` 0 lỗi.
* **Nâng cấp toàn diện Bảng Xếp Hạng V5 & Kiểm toán QA (`lila-pwa-v49`):**
  * Thiết kế lại sân khấu Podium Vàng/Bạc/Đồng cho 2 danh hiệu **Đại Gia LiLa** (Cam-Vàng) & **Vua Hoàn Tiền** (Xanh Ngọc), gộp 1 nút Chia sẻ duy nhất, tránh mascot Shiba đè nút trên Mobile.
  * Thêm bộ lọc trực tiếp **Tuần này / Tháng này / Toàn thời gian** (UTC+7 + đếm ngược + index PG `idx_orders_status_updated_at`), khối CTA động `#4` với 3 slot mờ, khoảng cách tới hạng kế / dẫn trước Top #2, thanh tiến trình VIP + Bottom Sheet quyền lợi.
  * Thêm quyền riêng tư BXH lọc ngay tầng server (`hide_from_leaderboard`, `leaderboard_anonymous`, `leaderboard_hide_amount`, `lb_notify_disabled`), Ảnh chia sẻ PNG tích hợp QR Code chuẩn ISO/IEC 18004 (9:16 Story & 1:1 Post) + Deep Link tracking, Confetti 1.5s + Shiba chúc mừng lên hạng, thông báo biến động BXH (giờ yên tĩnh 22h–7h VN), và Cấu hình Mùa giải + Phần thưởng Top 3 trong Admin Settings (2C).
  * Kiểm toán toàn diện & sửa 5 lỗi P1/P2 (`BUG-015`): `npm run lint` 0 lỗi, 4 suite hồi quy PASS, Playwright 8 viewport (`320–1920px`) PASS 16/16.
* **So sánh giá 2 chiều Shopee $\leftrightarrow$ TikTok Shop (`195f843`, `79de75b`, `f90f086`, `2c4192a`, `0625d71`, và refactor `src/services/compare/*`):**
  * Thêm so sánh giá 2 chiều kèm nút mua tạo link affiliate có tracking riêng cho từng user.
  * Thêm nguồn AddLiveTag Market Search fallback cho chiều TikTok $\rightarrow$ Shopee.
  * Tái cấu trúc thành động cơ module `src/services/compare/*` (brand dictionary, obfuscated-word normalizer `N. ú.m` $\rightarrow$ `Núm`, strict unit/combo matcher, circuit breaker, compare cache).
  * Thống nhất nhãn `TikTok Shop rẻ hơn Xđ` / `Shopee rẻ hơn Xđ`; ẩn hoa hồng gốc nội bộ & bỏ dòng "Giá thực trả sau hoàn".
* **Thiết kế lại Modal Quản lý thành viên (`0625d71`, `lila-pwa-v38`):**
  * Desktop `860px` 2 cột Card; Mobile Bottom Sheet `94dvh` + Accordion (tối ưu 320px–430px).
  * Thêm Segmented Toggle Cộng/Trừ, hộp xem trước số dư Trước/Thay đổi/Sau (cảnh báo số dư âm), bắt buộc xác nhận cho điều chỉnh số dư & khóa tài khoản, tự ẩn mật khẩu tạm sau 60s.
* **Khắc phục lỗi báo "mất mạng" giả (`b3e09b7`, `lila-pwa-v36`):**
  * Thêm `hideConnectionNotice()`, auto-retry 1x cho `GET` khi bị OS ngắt kết nối lúc chuyển app, im lặng với request phụ/tab ẩn, và `sw.js` fallback shell `/`.
* **Hoàn thiện AccessTrade Postback 24/7 (Production):**
  * Cấu hình `POSTBACK_TOKEN` trên Vercel Production & cập nhật Postback URL trên AccessTrade về `https://hoantiensan.online/api/webhooks/accesstrade` (đã test HTTP 200 live & E2E 5 bước).
* **Nâng cấp Trang chủ, Ví, Bảng xếp hạng, Upload Avatar & Admin Dashboard (`4d7a146`, `971d388`, `19303f4`, `c53f2b1`, `3f7fcbd`):**
  * Thêm upload ảnh đại diện có cropper mobile & kiểm tra magic bytes.
  * Nâng cấp UI/UX 4 giai đoạn cho Trang chủ, Ví/Rút tiền, Bảng xếp hạng (Đại Gia LiLa / Vua Hoàn Tiền) và Admin Dashboard.

## 2026-11-26
* **Trải nghiệm Mobile & PWA v2.9 (`b8d7545`, `de767c8`, `d907e75`, `524049f`, `46b2ad7`):**
  * Pin Vercel region sang `sin1` (Singapore), tăng `apiFetch` timeout lên 25s.
  * Thêm Bottom Sheet hướng dẫn cài app iOS (nhận diện Safari, Zalo, Facebook, iPad) và banner cập nhật PWA Mẫu 2.
  * Nâng cấp Tab Đơn hàng khách hàng (3-tier cards, Detail Bottom Sheet, bộ lọc sàn) & Admin Mobile cards.
  * Thêm linh vật **Shiba Companion** tương tác mép dưới màn hình (`951ca71`, `91b8e3d`).
  * Giới hạn trần tỷ lệ nền AddLiveTag Shopee ở `2.5%` và đổi nhãn thành "Hoàn tối đa" (`8d60a7f`).

## 2026-11-25
* **Bảo mật phiên, Audit & CI/CD (`a073c67`, `054665f`, `e229e85`, `4dcdc96`, `2c3a82c`, `731af49`):**
  * Triển khai Rotating Refresh Token đa tab, thu hồi phiên khi Admin đổi MK/khóa/lưu trữ, dọn OTP/phiên hết hạn qua Cron.
  * Chuyển TikTok sang AccessTrade v2 API, chặn link video.
  * Thêm nút con mắt ẩn/hiện mật khẩu cho toàn bộ 16 ô mật khẩu & hộp copy MK/tin Zalo cho Admin (`v20`).
  * Sửa GitHub Actions `verify.yml` (Chromium) và `backup-postgres.yml` (`postgresql-client-18`).
