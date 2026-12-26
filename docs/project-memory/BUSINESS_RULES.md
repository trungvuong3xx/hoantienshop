# BUSINESS RULES — LiLa Cashback

> **Cập nhật lần cuối:** 2026-12-26
> **Nguồn xác minh:** `src/services/personalBoostPolicy.js`, `src/services/dbService.js`, `src/services/cashbackController.js`, `src/routes/*`, `src/services/tiktokService.js`, `src/services/shopeeService.js`, `src/services/compare/*`, `src/services/loyalty/rewardEngine.js`, `src/services/avatarStorageService.js`.
> **Cảnh báo:** Không được tự ý thay đổi bất kỳ công thức tài chính, tỷ lệ mặc định hay quy tắc khóa/lưu trữ nào dưới đây nếu chưa được chủ dự án phê duyệt.

---

## 1. Công thức Cashback & Tỷ lệ hoàn tiền (BẤT BIẾN)
* **Hàm nguồn:** `calculateCommissionSplit(grossCommission, cashbackPercent, taxDeductPercent)` trong `src/services/dbService.js` (dùng số nguyên basis points `rate * 100 / 10000` chống sai số làm tròn IEEE-754 và giới hạn trần đầu vào `<= 1e12` VNĐ).
* **Công thức 2 tầng:**
  1. `taxAmount = Math.round((gross * Math.round(taxRate * 100)) / 10000)` *(mặc định `taxDeductPercent = 10%`, giới hạn an toàn `0–50%`)*.
  2. `netCommission = Math.max(0, gross - taxAmount)`.
  3. `userCashbackAmount = Math.round((netCommission * Math.round(cbRate * 100)) / 10000)` *(mặc định `cashbackPercent = 70%`)*.
  4. `adminShareAmount = Math.max(0, netCommission - userCashbackAmount)`.
* **Thứ tự ưu tiên xác định `%` hoàn tiền của User (`resolveOrderCashbackPolicy` / `resolveUserCashbackRate`, `DEC-015`):**
  1. **Tỷ lệ riêng của thành viên (`user.customCashbackPercent`):** Ghi đè hoàn toàn hệ thống (Admin cài thủ công, chỉ áp dụng cho đơn phát sinh mới, không hồi tố đơn cũ). **Ưu tiên cao nhất — không cộng chồng Personal Boost và không tiêu tốn lượt Boost.**
  2. **Hạng VIP chuẩn (`resolveBaseVipCashbackRate`):** Tự động tính từ tổng chi tiêu đơn `approved` (`resolveVipTier(user.totalApprovedSpend, settings)` ưu tiên hơn `user.vipTier` lưu cache để tránh drift; cấu hình fallback trong code `DEFAULT_VIP_TIERS`: Đồng `70%`, Bạc `73%`, Vàng `76%`, Kim Cương `80%`; cấu hình runtime Production có thể được Admin tùy chỉnh trong `settings.vipTiers`, VD `70/72/75/80%`).
  3. **Ưu đãi cộng thêm cá nhân — Personal Boost (`user.personalBoost`, `DEC-015`):** Cộng thêm `appliedBoostPercent = min(configuredBoostPercent, max(0, 100 - standardTierRate))` vào tỷ lệ chuẩn theo hạng VIP cho các đơn đủ điều kiện khi `settings.personalBoostFeatureEnabled !== false` (kill-switch toàn sàn), không thay đổi bậc VIP thật, không vượt trần `100%`:
     * **3 sự kiện được phép cấp (E1/E2/E3):** (E1) đơn mới hợp lệ; (E2) đơn `GUEST` được gắn khách lần đầu khi còn `pending`; (E3) đơn `pending` chuyển `grossCommission` từ đúng `0đ` lên `> 0đ`.
     * **Chống cấp hồi tố:** Bắt buộc `purchaseTime >= startedAt` (múi giờ VN UTC+7). Thiếu hoặc sai `purchaseTime` sẽ không tự cấp Boost (chỉ mở ngoại lệ Admin kèm lý do bắt buộc `boostExceptionReason` & audit log `personal_boost_exception_grant`).
     * **Đếm lượt theo dữ liệu đơn (không counter thủ công):** `N` (`maxOrders`, để trống = không giới hạn) là số đơn đang chiếm quota (`pending`/`approved`, `grossCommission > 0`) trong cùng `cycleId`; đơn `cancelled` tự giải phóng lượt; đơn hoa hồng `0đ` không tiêu tốn lượt; đơn hủy khôi phục giữ nguyên snapshot tài chính cũ (nếu `usedOrders > maxOrders` chuyển `overflow` và cảnh báo Admin #10 `PERSONAL_BOOST_OVERFLOW`).
     * **Ẩn mặc định (`showBadge = false`):** Khi tắt hiển thị, không gửi phần trăm Boost/metadata ra API khách hàng (`personalBoostPublic: null`, bỏ `cashbackPercent` khỏi preview/convert/compare/deals) nhưng vẫn tính đúng tiền VNĐ ước tính; `displayRate` trên `/api/user/me` trả `customCashbackPercent` (nếu có) hoặc `standardTierRate`.
     * **Độc lập với Leaderboard Boost V2:** Personal Boost áp lên tỷ lệ hoàn đơn (`lockedCashbackRate`), còn Leaderboard Boost V2 cộng phần thưởng VNĐ riêng (`boost_applied_vnd`) với tổng tiền hoàn khách luôn bị kẹp `<= netCommission`.
  4. **Mặc định toàn sàn:** `db.settings.cashbackPercent` (mặc định **70%** — chủ dự án đã chốt giữ 70%, không nâng lên 90%).
* **Ước tính hoàn tiền trên thẻ kết quả Shopee:** Tỷ lệ nền AddLiveTag được giới hạn trần **2.5%** (`8d60a7f`) và nhãn hiển thị là **"Hoàn tối đa"** (không hiển thị dòng "Giá thực trả sau hoàn" trên thẻ kết quả & thẻ so sánh — đã gỡ theo yêu cầu `b3e09b7`).

## 2. Sổ cái (Ledger), Ví & Rút tiền
* **Nguyên tắc sổ cái:** Mọi biến động số dư (`balanceAvailable`, `balancePending`, `totalEarned`) được tính lại từ sổ cái `ledger` thông qua `recalculateUserWallet()` dưới khóa tuần tự `withUserLock(userId)` — **tuyệt đối không cộng/trừ số dư trực tiếp bỏ qua ledger**.
* **Đơn hàng & Chuyển trạng thái:**
  * `pending` $\rightarrow$ cộng vào `balancePending` (chờ duyệt).
  * `approved` $\rightarrow$ chuyển sang `balanceAvailable` (khả dụng rút được) + ghi nhận `ledger` + xét tự động nâng hạng VIP & thưởng giới thiệu đơn đầu.
  * `cancelled` / `rejected` $\rightarrow$ không cộng tiền; nếu trước đó đã `approved` thì đối soát thu hồi qua bút toán bù trừ.
* **Điều chỉnh số dư thủ công (Admin):**
  * Ghi bút toán `admin_adjustment` vào `ledger` + ghi `recordAuditLog`.
  * Trên UI Admin (`#userManageModal`), **bắt buộc có hộp preview Trước $\rightarrow$ Sau và hộp thoại xác nhận `askUserConfirm`** trước khi gửi API.
* **Rút tiền (`withdrawalRepository.js` & `cashbackController.js`):**
  * Mức rút tối thiểu mặc định: `minWithdrawAmount = 50.000đ` (cấu hình trong Admin).
  * Khấu trừ nguyên tử (`executeAtomicWithdrawal`) chống race-condition / double-withdraw.
  * Hỗ trợ tạo mã QR thanh toán qua **VietQR** cho Admin duyệt chuyển khoản.

## 3. Affiliate Tracking & Đối soát đơn hàng
* **Shopee Affiliate (`shopeeService.js`, `converterService.js`, `orderItemsService.js`):**
  * **Chế độ vận hành Production thực tế (`DEC-014`):** Shopee chỉ sử dụng **`an_redir`** (Universal Redirect gắn `sub_id = clickId`) và **nhập đơn thủ công bằng file CSV Shopee** (`csvImport.js` / `POST /api/admin/import-orders`, hỗ trợ `pending`, hoa hồng thập phân & gộp đa item quà tặng 0đ) — **KHÔNG có API kéo đơn Shopee tự động trên Production** (mã nguồn vẫn giữ nhánh `openapi` dự phòng khi cần về sau).
  * **Shopee Multi-Item Order Detail (`DEC-016`):** Mỗi mã đơn Shopee (`(platform, order_sn)`) luôn giữ **duy nhất 1 dòng trong `orders`**; chi tiết từng sản phẩm con lưu thành mảng JSONB trong `orders.network_items` (tách biệt với object-map của TikTok AccessTrade bằng `Array.isArray`). Khóa `itemKey` ổn định theo thứ tự `itemId+modelId` → `productId+modelId` → `itemId/productId(+sku/variation)` → `sku(+variation)` → dual FNV-1a 64-bit (`fp:<16-hex>`). Hủy/hoàn 1 món chỉ cập nhật đúng món đó và tính lại tổng đơn + chênh lệch `ledger` mà không hủy cả đơn khi còn món hợp lệ; chế độ `delta` giữ nguyên các món không có mặt trong file mới; tiền hoàn hiển thị từng món phân bổ bằng **Largest Remainder** bảo đảm `SUM === userCashbackAmount` (nếu thiếu hoa hồng từng món thì hiển thị chưa tách riêng); 1 đơn nhiều món chỉ chiếm tối đa **1 lượt Personal Boost**; API khách (`/api/user/orders/:id`, `/api/user/me`) tuyệt đối không lộ hoa hồng nội bộ, biên lợi nhuận hay metadata Personal Boost khi `showBadge = false`.
  * URL sản phẩm Shopee có dấu ngoặc cân bằng `()`/`[]` phải được giữ nguyên khi bóc tách (`cf00347`).
* **TikTok Shop Affiliate (`tiktokService.js`):**
  * Sử dụng **AccessTrade TikTok Shop API v2** (`/v2/tiktokshop_product_feeds/create_link`), truyền đồng thời `sub1 = clickId` và `utm_source = clickId`.
  * **Chặn link Video/Nội dung:** Nếu khách dán link Video/Livestream TikTok, hệ thống từ chối và hướng dẫn lấy link trang chi tiết sản phẩm.
  * **Không fallback sang deeplink mù** khi API v2 lỗi (`054665f`) và từ chối link trả về nếu `aff_url` thiếu `subId` (chống mất đơn).
  * **Cứng hóa link & chống rớt đơn (`lila-pwa-v86`):** Mở app TikTok dùng trực tiếp `fullAffiliateUrl` (`go.isclix.com`, bỏ hop trung gian `shorten.asia`, chỉ giữ link ngắn cho ô sao chép); toàn bộ nút/link mở sàn gắn `rel="noopener noreferrer" referrerpolicy="no-referrer"` + `/go/:clickId` (`Referrer-Policy: no-referrer`), mở tab đồng bộ chống chặn popup iOS và cache link tối đa 15 phút; sản phẩm có metadata thực tế nhưng hoa hồng `0đ` (`hasZeroCommission`) hiển thị rõ **`Sản phẩm này hiện có hoa hồng 0đ`**; giao diện Đơn hàng nhắc mốc đồng bộ `6–48h` + nút **Mẫu tra soát** 1 chạm cho lượt bấm TikTok chờ đơn.
  * **Nhận đơn 2 lớp:**
    1. Real-time qua AccessTrade Postback (`GET/POST /api/webhooks/accesstrade?token=...&order_id={order_id}&transaction_id={transaction_id}&utm_source={utm_source}&reward={reward}&product_price={product_price}&quantity={quantity}&status={status}&campaign_id={campaign_id}&product_id={product_id}&sales_time={sales_time}`) xác thực bằng `POSTBACK_TOKEN`, tự cộng dồn nhiều transaction (SP chính + bonus) cùng `order_id` qua `network_items` (JSONB). Ping test có `{order_id}` trả `200 { status: 'ok', testPing: true }` không ghi DB.
    2. Đồng bộ bù qua AccessTrade Publisher API (`/v1/order-list`, 30 ngày gần nhất) qua Vercel Cron (`0 3 * * *` UTC), GitHub Actions Cron mỗi 4 giờ (`sync-orders-cron.yml`, `15 */4 * * *`) hoặc nút Sync Admin.

## 4. So sánh giá 2 chiều Shopee $\leftrightarrow$ TikTok Shop
* **Kiến trúc:** Facade `src/services/tiktokCompareService.js` $\rightarrow$ Động cơ module `src/services/compare/*`.
* **Quy tắc khớp sản phẩm nghiêm ngặt:**
  * Tự chuẩn hóa từ lách kiểm duyệt TikTok (`N. ú.m` $\rightarrow$ `Núm`) **chỉ trên chuỗi tìm kiếm/chấm điểm**, tuyệt đối không đụng vào URL/Product ID Affiliate.
  * Bắt buộc khớp đơn vị/dung tích/combo (`compareUnits`): từ chối đơn lẻ vs combo, hoặc sai số lượng/dung tích (VD: 50ml vs 15ml).
  * **Brand Gate:** Nếu sản phẩm nguồn có tên thương hiệu đặc trưng (`Greenfinger`, `Bebegrow`, `La Roche Posay`...), ứng viên phải khớp thương hiệu.
  * Không trả về `productLink` thô hay `grossCommission` / biên lợi nhuận nội bộ ra public frontend (`f90f086`).
  * Nhãn so sánh thống nhất: **`TikTok Shop rẻ hơn Xđ`**, **`Shopee rẻ hơn Xđ`**, **`Giá tương đương`** (`2c4192a`).
  * **Gợi ý chuyển sang Shopee (chiều TikTok $\rightarrow$ Shopee):** Khi sản phẩm TikTok nguồn có hoa hồng `0đ` (và Shopee có hoàn tiền) hoặc Shopee rẻ/tương đương, hiển thị banner gợi ý chuyển sang Shopee & làm nổi bật thẻ Shopee tốt nhất.

## 5. Giới thiệu bạn bè (Referral)
* Thưởng cố định đơn đầu mặc định: `referralBountyAmount = 10.000đ` (cấu hình trong Admin `0–1.000.000đ`).
* Điều kiện: Người được mời đăng ký qua link/mã giới thiệu và có **đơn hàng đầu tiên đạt trạng thái `approved` (không có `clawbackAt`)** $\rightarrow$ hệ thống tự cộng thưởng vào ví người giới thiệu qua `ledger`; mức thưởng đã cấp được đóng băng theo lịch sử `ledger`, tự động thu hồi nếu đơn bạn bè bị hủy/clawback hoặc bỏ liên kết `referredBy`.
* Mã QR giới thiệu bạn bè được sinh **100% offline** trên trình duyệt bằng `encodeQrMatrix` (không gửi referral link ra bên thứ ba).

## 6. Bảng xếp hạng (Đại Gia LiLa & Vua Hoàn Tiền)
* **2 chế độ vinh danh:**
  * **Đại Gia LiLa (`spend`):** Xếp hạng theo tổng giá trị đơn hàng `approved`.
  * **Vua Hoàn Tiền (`cashback`):** Xếp hạng theo tổng tiền hoàn `approved` (Top 1 nhận huy hiệu `cashback_king`).
* **Quy tắc hiển thị & riêng tư:**
  * Loại trừ tài khoản `isDeleted`, `accountLocked`, `role === 'admin'`, hoặc user bật `hideFromLeaderboard`.
  * Ẩn thông tin nhạy cảm (`maskLeaderboardDisplay`) nếu tên giống SĐT/email.
  * Hỗ trợ chế độ mùa giải: `all_time`, `weekly`, `monthly`, `yearly` + lưu snapshot xếp hạng để tính `rankDelta` (tối đa 7 ngày).

## 7. Xác thực, Phiên đăng nhập & Quản lý thành viên
* **Chính sách phiên (`getSessionPolicy`):**
  * **User thường:** Access token 1 giờ; Refresh token trượt 30 ngày (tối đa 90 ngày).
  * **Admin:** Access token 30 phút; Refresh token trượt 7 ngày (tối đa 14 ngày).
  * Cơ chế xoay vòng Refresh Token (`rotateRefreshSession`) có `REFRESH_MULTI_TAB_GRACE_MS = 15s` để tránh xung đột đa tab.
* **Quên mật khẩu OTP:** Gửi qua Resend API; nếu mail lỗi trả `503 MAIL_DELIVERY_FAILED` kèm hướng dẫn nhắn Zalo CSKH. Bản ghi OTP/phiên hết hạn được dọn tự động trong `/api/cron/sync-shopee` (`pruneExpiredAuthRecords`).
* **Bảo mật Admin (`POST /api/admin/users/action`):**
  * **Không bao giờ lưu/xem mật khẩu cũ dạng plaintext.** Admin chỉ cấp lại mật khẩu mới $\rightarrow$ lập tức thu hồi toàn bộ phiên cũ (`revokeUserSessions`).
  * **Khóa tài khoản (`toggle_lock`):** Chặn đăng nhập & rút tiền, thu hồi phiên cũ, có thể mở khóa lại (bắt buộc `askUserConfirm`).
  * **Lưu trữ tài khoản (`delete` / soft-delete):** Đặt `isDeleted = true`, `accountLocked = true`, thu hồi phiên cũ; **không bao giờ xóa vật lý** bản ghi người dùng để bảo toàn đối soát đơn hàng/sổ cái. Không cho phép xóa tài khoản `role === 'admin'`.
* **Upload Avatar (`avatarStorageService.js`):** Kiểm tra **magic bytes** thực tế — chỉ chấp nhận `JPEG`, `PNG`, `WEBP`, giới hạn cứng `2 MB` trên server (từ chối SVG/HTML/GIF).
* **Thông báo (`notificationService.js`):** Chuông thông báo cá nhân (đơn mới/duyệt/hủy, rút tiền, nâng hạng VIP) + Admin gửi Thông báo toàn sàn (Broadcast, có rate-limit).
