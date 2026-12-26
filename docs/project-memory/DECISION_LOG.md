# DECISION LOG — LiLa Cashback

> **Cập nhật lần cuối:** 2026-12-15
> **Quy tắc:** Nếu AI Agent đề xuất giải pháp trái với bất kỳ quyết định `Đang hiệu lực` nào dưới đây, AI **phải**: (1) Chỉ rõ sự khác biệt, (2) Giải thích lý do, (3) Phân tích lợi ích & rủi ro, (4) Xin phê duyệt trước khi thay đổi. **Không tự ý đảo ngược quyết định cũ.**

---

## DEC-001 — Giữ tỷ lệ hoàn tiền mặc định 70% + Thuế 10% + VIP 4 hạng (70%–80%)
* **Ngày ghi nhận:** 2026-11-26 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/dbService.js`, Admin Settings.
* **Nội dung:** Tỷ lệ hoàn mặc định là `70%` sau thuế `10%` (khách nhận `63%` hoa hồng gốc, Admin giữ `27%`). Khách mua nhiều tự động lên hạng VIP (Bạc 73%, Vàng 76%, Kim Cương 80%).
* **Lý do & Phương án đã loại bỏ:** Đã phân tích phương án cạnh tranh 90% sau thuế 11% (Admin chỉ còn `8,9%` hoa hồng gốc $\rightarrow$ biên lợi nhuận quá mỏng). Chủ dự án quyết định giữ **70%** để đảm bảo lợi nhuận vận hành bền vững.
* **Điều kiện thay đổi:** Chỉ đổi khi chủ dự án yêu cầu trực tiếp hoặc tự chỉnh trong Admin Settings.

## DEC-002 — Không lưu/xem mật khẩu dạng plaintext; Admin dùng luồng Cấp lại mật khẩu tạm
* **Ngày ghi nhận:** 2026-11-25 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/cashbackController.js`, `public/app.js`, `public/index.html`.
* **Nội dung:** Mật khẩu người dùng chỉ lưu dạng hash bất đối xứng (`scrypt`/async hash). Admin không xem được mật khẩu cũ mà dùng chức năng **Cấp lại mật khẩu mới** (kèm tạo ngẫu nhiên, hộp hiển thị tạm tự ẩn sau 60s, nút Copy MK & Copy tin nhắn gửi Zalo) + tự động thu hồi toàn bộ phiên cũ.
* **Phương án đã loại bỏ:** Lưu mật khẩu mã hóa 2 chiều để Admin xem lại (rủi ro bảo mật nghiêm trọng).

## DEC-003 — Không xóa vật lý tài khoản người dùng (Soft-Delete / Lưu trữ)
* **Ngày ghi nhận:** 2026-11-20 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/dbService.js`, `src/repositories/postgresRepository.js`, `cashbackController.js`.
* **Nội dung:** Hành động `delete` chỉ đặt `isDeleted = true`, `accountLocked = true`, thu hồi phiên, và bảo lưu toàn bộ bản ghi user/order/ledger để đối soát tài chính.

## DEC-004 — TikTok Shop dùng AccessTrade API v2 nghiêm ngặt, không fallback deeplink mù
* **Ngày ghi nhận:** 2026-11-25 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/tiktokService.js`.
* **Nội dung:** Chặn link Video/Livestream TikTok; gọi AccessTrade TikTok v2 API truyền cả `sub1` & `utm_source`; từ chối nếu `aff_url` trả về thiếu `subId`; không fallback sang deeplink mù khi API v2 lỗi để tránh mất hoa hồng của khách.

## DEC-005 — Pin Vercel Serverless tại Singapore (`sin1`) & tăng `apiFetch` timeout lên 25s
* **Ngày ghi nhận:** 2026-11-26 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `vercel.json`, `public/app.js`.
* **Lý do:** Đặt function sát Neon PostgreSQL tại khu vực Singapore giúp giảm mạnh độ trễ truy vấn và tránh timeout giả trên mạng di động Việt Nam.

## DEC-006 — Gỡ dòng "Giá thực trả sau hoàn" & thống nhất nhãn so sánh giá
* **Ngày ghi nhận:** 2026-11-27 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `public/app.js`, `src/services/compare/*`, `src/services/tiktokCompareService.js`.
* **Nội dung:**
  * Không hiển thị dòng *"Giá thực trả sau hoàn"* trên thẻ kết quả chính và thẻ so sánh (chỉ hiển thị Giá bán + Hoàn tối đa).
  * Không hiển thị dòng hoa hồng gốc nội bộ (`grossCommission`) trên thẻ so sánh public.
  * Thống nhất nhãn so sánh: `TikTok Shop rẻ hơn Xđ`, `Shopee rẻ hơn Xđ`, `Giá tương đương`.

## DEC-007 — Không dùng mã nhúng tự động của AccessTrade (`Coupon embed`, `Product Generation`, `Autolink`)
* **Ngày ghi nhận:** 2026-11-27 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** Tích hợp AccessTrade.
* **Lý do:** Các widget nhúng sẵn dồn toàn bộ click về 1 tài khoản publisher chung, **không gắn được `clickId`/`sub1` riêng cho từng khách hàng LiLa** nên không thể chia hoàn tiền. Nếu làm kho Voucher/Deal Hot về sau, bắt buộc phải lấy dữ liệu qua API để backend LiLa tự gắn mã tracking riêng của từng user.

## DEC-008 — Bố cục Quản lý thành viên (`#userManageModal`): Desktop 2 cột Card, Mobile Bottom Sheet + Accordion
* **Ngày ghi nhận:** 2026-11-27 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `public/index.html`, `public/styles.css`, `public/app.js`.
* **Nội dung:** Desktop (`>= 768px`) dùng modal `860px` chia 2 cột Card cân đối (Trái: Số dư & % Hoàn; Phải: Mật khẩu & Kiểm soát tài khoản); Mobile (`< 768px`) dùng Bottom Sheet `94dvh`, mở sẵn mục Điều chỉnh số dư, 3 mục còn lại dạng Accordion 1 chạm. Mọi thao tác đổi tiền & khóa tài khoản bắt buộc đi qua `askUserConfirm`.

## DEC-009 — Kiến trúc So sánh giá dạng Module (`src/services/compare/*`) giữ Facade `tiktokCompareService.js`
* **Ngày ghi nhận:** 2026-11-27 / 2026-11-28 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/tiktokCompareService.js`, `src/services/compare/*`.
* **Nội dung:** Tách chuẩn hóa tiêu đề, từ điển thương hiệu, chấm điểm khớp, cache, circuit breaker và adapters thành các module nhỏ dưới `src/services/compare/`, trong khi giữ `tiktokCompareService.js` làm facade tương thích ngược cho routes & tests.

## DEC-010 — Chuẩn hóa `public/sessionManager.js` làm đầu mối đồng bộ Session & Chống rớt định danh trước Rate-limit
* **Ngày ghi nhận:** 2026-11-30 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `public/sessionManager.js`, `public/app.js`, `src/services/cashbackController.js`, `server.js`.
* **Nội dung:**
  * Tập trung hóa vòng đời refresh/đồng bộ đa tab qua `window.LilaSession` (`navigator.locks` + `BroadcastChannel` + `storage` + proactive timer 4 phút trước `accessExpiresAt`).
  * `X-Lila-Session-Expected: 1` chỉ gắn trên đúng 3 endpoint tạo link (`/api/convert`, `/api/compare/shopee/link`, `/api/compare/tiktok/link`) với middleware `guardExpectedSession` đặt **trước** rate-limiter; khi refresh thất bại, client phải dừng hẳn quy trình tạo link và mở popup đăng nhập — tuyệt đối không fallback thành click `GUEST`.

## DEC-011 — Tách quy trình Gắn khách (`assign-user` / `revert-assignment`) khỏi Sửa đơn chung
* **Ngày ghi nhận:** 2026-11-30 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/cashbackController.js`, `src/services/dbService.js`, `public/app.js`.
* **Nội dung:** Việc gắn hoặc đổi thành viên trên đơn chưa duyệt đi qua `POST /api/admin/orders/:id/assign-user` (và hoàn tác tức thời qua `/revert-assignment`) sử dụng `withOrderedUserLocks` đa user theo thứ tự cố định, validate nghiêm bằng `.filter()` + `isValidVnPhone` (từ chối `400/404/409` thay vì xóa `userId = null`), khóa đổi khách trên đơn `approved`/`cancelled`, và lưu `lastAssignmentSnapshot` phục vụ hoàn tác an toàn.

## DEC-012 — Chốt tài chính quan trọng phải idempotent & transactional
* **Ngày ghi nhận:** 2026-12-01 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `dbService`, `loyalty/rewardEngine.js`, `webhookReceiptService.js`, `withdrawalRepository.js`.
* **Nội dung:**
  * Boost và snapshot gắn khách phải được persist xuống PostgreSQL để không lặp thưởng hoặc mất Hoàn tác sau cold start.
  * Chốt mùa BXH và receipt webhook phải có khóa nghiệp vụ atomic; mỗi luồng retry/phòng đa instance chỉ được ghi nhận một lần.
  * Thưởng referral đã phát sinh không bị tính lại theo số cấu hình mới; chỉ người chưa có thưởng mới nhận mức hiện tại.

## DEC-013 — Chuẩn hóa `enc:v2:` AAD, `scrypt-sha256$`, Route Mô-đun & Tải Chậm Bundle Khách (`P2`)
* **Ngày ghi nhận:** 2026-12-05 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/utils/secretCrypto.js`, `src/services/dbService.js`, `src/middleware/auth.js`, `src/routes/*`, `public/adminAnalytics.js`, `public/faq.js`, `public/app.js`.
* **Nội dung:**
  * Mọi cấu hình nhạy cảm mới lưu bằng AES-256-GCM **`enc:v2:`** gắn AAD theo tên trường (chống tráo trường), fail-closed khi thiếu khóa mã hóa, đồng thời giữ tương thích ngược giải mã `enc:v1:` và hỗ trợ khóa xoay `SETTINGS_ENCRYPTION_KEY_PREV`.
  * Mọi hash mật khẩu SHA-256 cũ chưa đăng nhập lại được tự động bọc bằng `scrypt-sha256$` trong migration DB (`CURRENT_SCHEMA_VERSION = '2026_12_05_p2_v1'`) và tự nâng cấp lên `scrypt$` thuần ngay khi user đăng nhập.
  * Tách route backend sang `src/middleware/auth.js` + `src/routes/*` (giữ `cashbackController.js` làm facade tương thích ngược), áp `adminApiLimiter` đồng nhất cho `/api/admin/*` và mở `POST /api/admin/settings/reveal-secrets` cho thao tác xem bí mật có kiểm toán.
  * Tách Admin Analytics (`public/adminAnalytics.js`) và tải chậm `public/faq.js` để giữ shell khách gọn nhẹ; sinh mã QR giới thiệu 100% offline qua `encodeQrMatrix` (không gửi link giới thiệu ra bên thứ ba).

## DEC-014 — Shopee Production chỉ nhập CSV thủ công (không dùng API kéo đơn tự động)
* **Ngày ghi nhận:** 2026-12-10 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/shopeeService.js`, `src/services/cashbackController.js`, `public/csvImport.js`, Cron sync & vận hành đối soát.
* **Nội dung:** Chủ dự án xác nhận trên Production, **Shopee Affiliate không có API kéo đơn tự động** — toàn bộ đơn Shopee được nhập thủ công qua file CSV xuất từ Shopee Affiliate (`AffiliateCommissionReport_*.csv` $\rightarrow$ `public/csvImport.js` $\rightarrow$ `POST /api/admin/import-orders`), và link Shopee tạo bằng chế độ **`an_redir`** chính chủ. Các job Cron tự động (`0 3 * * *` UTC Vercel & mỗi 4 giờ GitHub Actions) chủ yếu phục vụ đồng bộ **TikTok Shop (AccessTrade)** và bảo trì hệ thống.
* **Lưu ý cho AI Agent:** Không đề xuất hoặc mặc định rằng Shopee Production đang kéo đơn tự động qua Shopee Open API GraphQL; mọi tối ưu đối soát Shopee ưu tiên độ chính xác, tốc độ và an toàn cho luồng nhập CSV thủ công (giữ nhánh Open API dự phòng nguyên vẹn nhưng không đặt làm phụ thuộc chính).

## DEC-015 — Cơ chế Ưu đãi cộng thêm (Personal Boost v2.2) độc lập với Tỷ Lệ Riêng & Leaderboard Boost V2
* **Ngày ghi nhận:** 2026-12-15 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/personalBoostPolicy.js`, `src/services/dbService.js`, `src/services/cashbackController.js`, `src/routes/webhookCronRoutes.js`, `src/routes/adminSettingsRoutes.js`, `src/services/adminHealthService.js`, `src/services/userMapper.js`, `src/services/orderMapper.js`, `src/repositories/postgresRepository.js`, `public/{index.html,app.js,styles.css,adminSettingsHub.js,csvImport.js,sw.js}`.
* **Nội dung:**
  * **Thứ tự ưu tiên bất biến:** `customOverrideRate (Tỷ Lệ Hoàn Tiền Riêng) > standardTierRate + appliedBoostPercent > standardTierRate`. Khi khách có `customCashbackPercent`, Personal Boost **không cộng chồng** và **không tiêu tốn lượt**.
  * **Không đổi hạng VIP thật & kẹp trần 100%:** Tách biệt `configuredBoostPercent` và `appliedBoostPercent = min(configuredBoostPercent, max(0, 100 - standardTierRate))`; đơn mới lưu snapshot đầy đủ (`baseCashbackRate`, `personalBoostPercent`, `personalBoostCycleId`, `lockedCashbackRate`), đơn cũ không bao giờ bị tính lại.
  * **Tính lượt từ dữ liệu đơn (không counter thủ công):** Đếm `usedOrders` trực tiếp từ bảng `orders` theo `personal_boost_cycle_id` với trạng thái chiếm lượt `pending`/`approved` (`grossCommission > 0`); đơn `cancelled` giải phóng lượt; đơn hoa hồng `0đ` không chiếm lượt; tắt/bật lại Boost giữ nguyên `cycleId` & `usedOrders` (chỉ tạo `cycleId` mới khi Admin chủ động xác nhận **Tạo đợt mới**).
  * **3 sự kiện cấp lượt (E1/E2/E3) & Chống hồi tố (`purchaseTime >= startedAt`):** Chỉ cấp tại (E1) đơn mới hợp lệ, (E2) gắn khách lần đầu từ `GUEST` khi còn `pending`, (E3) đơn `pending` nhảy hoa hồng từ đúng `0đ` lên `> 0đ`. Mọi trường hợp bắt buộc `purchaseTime >= startedAt` (UTC+7); đơn thiếu `purchaseTime` không tự cấp Boost (chỉ có ngoại lệ Admin kèm `allowBoostException` + `boostExceptionReason` bắt buộc và audit log `personal_boost_exception_grant`).
  * **Khôi phục đơn hủy (Overflow non-blocking) & Đổi khách `X -> Y`:** Khôi phục đơn hủy giữ nguyên snapshot tài chính cũ; nếu `usedOrders > maxOrders` chuyển trạng thái `overflow` (chặn cấp đơn mới, không làm lỗi webhook, bật cảnh báo Admin #10 `PERSONAL_BOOST_OVERFLOW`). Đổi khách `X -> Y` trên đơn `pending` thu hồi ngay snapshot Boost cũ của X, xét quyền Y theo quy tắc chuẩn, và lưu đủ `lastAssignmentSnapshot` để Hoàn tác khôi phục trọn vẹn.
  * **Hiển thị ẩn mặc định & Kill-switch bảo toàn dữ liệu:** `showBadge` mặc định `false` (ẩn hoàn toàn `personalBoostPublic` & `cashbackPercent` khỏi API khách hàng trong khi tiền hoàn ước tính vẫn tính đúng mức thực tế); `displayRate` trên `/api/user/me` hiển thị `customCashbackPercent` nếu có, ngược lại hiển thị `standardTierRate` (Boost chỉ nằm ở badge riêng khi bật). Rollback vận hành dùng kill-switch `settings.personalBoostFeatureEnabled = false` hoặc rollback code, **không `DROP COLUMN`** để bảo toàn lịch sử snapshot.
* **Lý do & Phương án đã loại bỏ:** Loại bỏ cột counter `boost_applied_orders` tăng/giảm thủ công (dễ drift khi retry/hủy/khôi phục); loại bỏ cộng chồng lên `customCashbackPercent`; loại bỏ đánh dấu webhook receipt hoàn tất trước khi OCC commit (`processing` tách riêng `committed`).

## DEC-016 — Shopee Multi-Item Order Detail theo phương án 1 đơn chính + JSONB `orders.network_items`
* **Ngày ghi nhận:** 2026-12-26 | **Trạng thái:** `Đang hiệu lực`
* **Phạm vi:** `src/services/orderItemsService.js`, `public/csvImport.js`, `src/services/cashbackController.js`, `src/services/orderReconciliationService.js`, `src/services/dbService.js`, `src/routes/webhookCronRoutes.js`, `src/repositories/postgresRepository.js`, `public/{index.html,app.js,styles.css,adminMobile.css,sw.js}`.
* **Nội dung:**
  * **Không tạo bảng con / không tách nhiều dòng `orders`:** Tận dụng cột JSONB `orders.network_items` sẵn có; lưu danh sách sản phẩm con Shopee dưới dạng **JSON Array** (`Array.isArray`), tách biệt hoàn toàn với cấu trúc object-map `{ [txId]: ... }` của TikTok AccessTrade (có guard `!Array.isArray` ở `webhookCronRoutes.js`).
  * **Wire format gọn + Canonical JSONB:** `csvImport.js` lược bỏ các trường mặc định/rỗng để giữ gọn gói HTTP dưới trần `160KB/lô` (server giữ nguyên giới hạn `200KB` / `413`); backend (`orderItemsService.js`) validate nghiêm ngặt (`M25`) và hydrate đầy đủ schema chuẩn trước khi lưu.
  * **Bảo toàn toàn vẹn tài chính & quyền riêng tư:** Hủy/hoàn 1 món cập nhật độc lập và điều chỉnh qua Ledger Delta Reconciler theo snapshot tỷ lệ đã khóa; phân bổ tiền hoàn hiển thị bằng **Largest Remainder**; 1 đơn nhiều món chỉ chiếm tối đa 1 lượt Personal Boost; `ON CONFLICT` ở `batchSyncOrders`/`persistOrderToPostgres` chặn stale pending ghi đè `network_items`; Admin xem đủ hoa hồng từng món qua `GET /api/admin/orders/:id` (`#adminOrderDetailModal`), khách chỉ xem phần đã sanitize qua `GET /api/user/orders/:id` (`#orderDetailSheetOverlay`).
