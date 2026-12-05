# KNOWN ISSUES & WATCHLIST — LiLa Cashback

> **Cập nhật lần cuối:** 2026-12-05
> Ghi nhận các hạn chế hiện tại, vấn đề đang chờ xử lý và thông tin chưa xác minh (`[Chưa xác minh]`).

---

## 1. Hạn chế kỹ thuật & Điểm cần theo dõi
1. **Tiếp tục chia nhỏ các file lớn còn lại (`public/app.js` ~10.350 dòng, `public/styles.css` ~14.700 dòng, `src/services/cashbackController.js` ~5.280 dòng, `src/services/dbService.js` ~4.450 dòng):**
   * *Tiến độ P2 (2026-12-05):* Đã tách `src/middleware/auth.js`, 5 module `src/routes/*` (giảm ~1.500 dòng từ `cashbackController.js`), tách `public/adminAnalytics.js` (~760 dòng) & lazy-load `public/faq.js`. Phần Admin Orders/Users/Withdrawals và Customer Views còn lại có thể tiếp tục tách ở đợt nâng cấp kiến trúc tiếp theo nếu cần.
   * *Biện pháp:* Luôn tìm kiếm chính xác trước khi sửa, dùng tiền tố class riêng theo component (VD: `.um-*`, `.tt-compare-*`), và bắt buộc chạy `npm run lint` + `npm test` + Playwright E2E sau khi sửa.
2. **File untracked trong workspace local (`public/videos/`, `tools/video_build/`) và thư mục công cụ cũ (`tools/startup-optimization/`, `tools/tiktok-reply-deploy.tar.gz`):**
   * *Trạng thái:* `public/videos/` và `tools/video_build/` đã đưa vào `.gitignore` / `.vercelignore` (`BUG-025`). Các tệp cũ `tools/startup-optimization/` và `tools/tiktok-reply-deploy.tar.gz` vẫn đang được theo dõi trong git — chỉ xóa khi chủ dự án xác nhận không cần lưu trữ lịch sử nữa.
3. **Đồng bộ đơn thật đầu tiên qua AccessTrade Postback trên Production:**
   * *Trạng thái:* Đã kiểm thử ping test thật `200 OK` trên `https://hoantiensan.online` và E2E 5 bước cục bộ, nhưng **chưa có đơn hàng TikTok Shop thật phát sinh sau thời điểm sửa Postback** (Log AccessTrade trước đó trống).
   * *Cần theo dõi:* Kiểm tra tab `Lịch sử Postback` trên AccessTrade sau khi có đơn TikTok Shop thật đầu tiên để xác nhận nâng trạng thái `BUG-011` và đối soát `sub1` thực tế.
4. **Phạm vi chiến dịch Postback AccessTrade hiện tại:**
   * Hiện cấu hình trên AccessTrade (`/tool/post_back`) đang chọn duy nhất chiến dịch **`TIKTOK SHOP CPS`**. Nếu sau này mở rộng thêm chiến dịch khác trên AccessTrade (Shopee AT, Lazada...) thì cần bổ sung trong mục Campaign của AccessTrade.
5. **Khóa mã hóa `SETTINGS_ENCRYPTION_KEY` trên Production:**
   * Vercel Production hiện đang dùng fallback `JWT_SECRET` để giải mã các dòng `enc:v1:` trong DB (chưa tách biến `SETTINGS_ENCRYPTION_KEY`). Từ P2 (2026-12-05), `secretCrypto.js` đã hỗ trợ giải mã song song `enc:v1:` / `enc:v2:` và xoay khóa không gián đoạn qua `SETTINGS_ENCRYPTION_KEY_PREV` + `scripts/rotate-settings-key.js` (có `PG_SSL_CA`). Khi tách khóa riêng trên Vercel: đặt `SETTINGS_ENCRYPTION_KEY_PREV = <JWT_SECRET hiện tại>`, đặt `SETTINGS_ENCRYPTION_KEY = <khóa mới>`, chạy `scripts/rotate-settings-key.js --apply` rồi gỡ `SETTINGS_ENCRYPTION_KEY_PREV` sau khi xác minh.
6. **Theme hệ thống (Single Light Theme):**
   * Hiện LiLa chỉ có 1 Light Theme định nghĩa qua `:root` trong `public/styles.css`. Một số khối cũ ngoài `#userManageModal` vẫn còn mã màu hex cứng; nếu sau này bổ sung Dark Mode cần rà soát lại toàn bộ các khối cũ.

## 2. Thông tin chưa xác minh `[Chưa xác minh]`
* `[Chưa xác minh]` **Giá trị thực tế của các biến môi trường trên Vercel Dashboard** (đã xác minh danh sách đủ 13 tên biến Production cần thiết mà không mở giá trị bí mật; GitHub Actions Secrets cũng đã xác minh có đủ `DATABASE_URL` và `BACKUP_ENCRYPTION_KEY`).
* `[Chưa xác minh]` **Hạn mức gói cước hiện tại (quota/billing tier)** của Neon PostgreSQL, Upstash Redis, Resend và Vercel Blob/Supabase Storage.
* `[Chưa xác minh]` **Chi tiết nguồn ảnh Avatar trên Production** (đang dùng Vercel Blob, Supabase Storage hay fallback Postgres — phụ thuộc biến nào được điền trên Vercel).
* `[Chưa xác minh]` **Lịch sử hoạt động thực tế của các file tài liệu kiểm toán cũ trong `docs/`** (từ 2026-11-16 đến 2026-11-21): được giữ nguyên làm tư liệu lịch sử, không xóa, nhưng nhiều hạng mục trong đó đã được khắc phục qua các đợt nâng cấp 2026-11-23 $\rightarrow$ 2026-11-28.
