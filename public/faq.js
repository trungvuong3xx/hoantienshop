/**
 * LiLa Help Center & FAQ (Verified against actual Backend & Frontend behavior).
 * - Centralized, maintainable dataset (zero external dependencies)
 * - Vietnamese accent-insensitive search + synonym matching across titles & answers
 * - Category pills with live counts, pinned essential questions, smooth accordions & real in-app links
 */
(() => {
  const rootEl = document.getElementById('lilaFaqHelpCenter');
  if (!rootEl) return;

  const FAQ_CATEGORIES = [
    { id: 'all', label: 'Tất cả' },
    { id: 'start', label: 'Bắt đầu' },
    { id: 'cashback', label: 'Hoàn tiền' },
    { id: 'platforms', label: 'Shopee & TikTok' },
    { id: 'orders', label: 'Đơn hàng' },
    { id: 'wallet', label: 'Ví & Rút tiền' },
    { id: 'account', label: 'Tài khoản & VIP' },
    { id: 'referral', label: 'Giới thiệu' },
    { id: 'troubleshoot', label: 'Xử lý lỗi' }
  ];

  // Synonyms to improve Vietnamese search recall without external libraries
  const SYNONYM_MAP = {
    cashback: ['hoan tien', 'tien hoan'],
    'hoan tien': ['cashback', 'tien hoan'],
    avatar: ['anh dai dien', 'hinh dai dien'],
    'anh dai dien': ['avatar'],
    bank: ['ngan hang', 'chuyen khoan', 'stk'],
    'ngan hang': ['bank', 'stk', 'vietqr'],
    pass: ['mat khau', 'password'],
    'mat khau': ['pass', 'password', 'otp'],
    bxh: ['bang xep hang', 'top', 'dai gia', 'vua hoan tien'],
    'bang xep hang': ['bxh', 'top'],
    tiktok: ['tt', 'tik tok'],
    shopee: ['sp'],
    ref: ['gioi thieu', 'moi ban'],
    'gioi thieu': ['ref', 'moi ban']
  };

  function getMinWithdrawText() {
    const cfgVal = Number(window.lilaPublicConfig?.minWithdrawAmount || 50000);
    const val = Number.isFinite(cfgVal) && cfgVal > 0 ? cfgVal : 50000;
    return `${val.toLocaleString('vi-VN')}đ`;
  }

  function getReferralBountyText() {
    const cfgVal = Number(window.lilaPublicConfig?.referralBountyAmount ?? 10000);
    const val = Number.isFinite(cfgVal) && cfgVal >= 0 ? cfgVal : 10000;
    return `${val.toLocaleString('vi-VN')}đ`;
  }

  function buildFaqItems() {
    const minWithdraw = getMinWithdrawText();
    const refBounty = getReferralBountyText();

    return [
      // === 1. BẮT ĐẦU ===
      {
        id: 'start-what-is-lila',
        cat: 'start',
        featured: true,
        q: 'LiLa Cashback là gì và hoạt động như thế nào?',
        short: 'LiLa là nền tảng chia sẻ lại phần lớn hoa hồng tiếp thị liên kết (Affiliate) khi bạn mua sắm Shopee hoặc TikTok Shop qua link tạo từ LiLa.',
        steps: [
          'Bạn sao chép link sản phẩm từ ứng dụng Shopee hoặc TikTok Shop.',
          'Dán link vào ô tìm kiếm ở Trang chủ LiLa để nhận liên kết mua hàng có gắn mã theo dõi riêng.',
          'Bấm mở ứng dụng sàn từ LiLa và đặt mua như bình thường — khi đơn hoàn tất, tiền hoàn sẽ tự động cộng vào Ví LiLa của bạn.'
        ],
        links: [{ label: 'Tạo link hoàn tiền ngay', nav: 'home' }]
      },
      {
        id: 'start-register-login',
        cat: 'start',
        q: 'Cách đăng ký và đăng nhập tài khoản LiLa?',
        short: 'Bạn chỉ cần tạo tài khoản miễn phí ngay trên LiLa để hệ thống gắn mã theo dõi đơn hàng và cộng tiền hoàn vào đúng ví của bạn.',
        steps: [
          'Bấm nút Đăng ký hoặc Đăng nhập trên thanh đầu trang.',
          'Nhập họ tên, số điện thoại/email và mật khẩu theo hướng dẫn (có thể nhập mã giới thiệu từ bạn bè nếu có).',
          'Đăng nhập trước khi tạo link để đơn hàng được tự động ghi nhận vào tài khoản của bạn.'
        ],
        note: 'Bạn vẫn có thể xem trước mức hoàn tiền mà chưa cần đăng nhập, nhưng cần đăng nhập để nhận và rút tiền hoàn.'
      },
      {
        id: 'start-profile-avatar',
        cat: 'start',
        q: 'Cách cập nhật thông tin cá nhân và đổi ảnh đại diện?',
        short: 'Bạn có thể cập nhật họ tên, thông tin ngân hàng nhận tiền và ảnh đại diện trực tiếp trong mục Tài khoản.',
        steps: [
          'Mở tab Tài khoản trên thanh điều hướng.',
          'Bấm trực tiếp vào khung ảnh đại diện để chọn ảnh JPG, PNG hoặc WEBP, kéo căn giữa khuôn mặt, phóng to/thu nhỏ rồi bấm Lưu ảnh đại diện.',
          'Mở mục Thông tin cá nhân để cập nhật họ tên hoặc thông tin liên hệ.'
        ],
        links: [{ label: 'Mở trang Tài khoản', nav: 'account' }]
      },
      {
        id: 'faq-zalo-safety',
        cat: 'start',
        q: 'Quy định an toàn khi tham gia Cộng đồng Zalo & bảo mật tài khoản?',
        short: 'Ban Quản Trị LiLa KHÔNG BAO GIỜ chủ động nhắn tin riêng yêu cầu bạn cung cấp mật khẩu, mã OTP ngân hàng hoặc chuyển tiền cọc.',
        bullets: [
          'Mọi thao tác theo dõi đơn hàng và rút tiền hoàn chỉ diễn ra duy nhất trên website chính thức của LiLa.',
          'LiLa không bao giờ yêu cầu mật khẩu tài khoản Shopee hoặc TikTok của bạn.',
          'Nếu phát hiện tài khoản mạo danh trong nhóm Zalo, vui lòng báo ngay cho kênh hỗ trợ chính thức.'
        ]
      },

      // === 2. MUA SẮM & HOÀN TIỀN ===
      {
        id: 'cb-how-to-buy',
        cat: 'cashback',
        featured: true,
        q: 'Làm thế nào để mua hàng chắc chắn được ghi nhận hoàn tiền?',
        short: 'Luôn tạo link hoàn tiền trên LiLa trước khi thêm sản phẩm vào giỏ hàng và thanh toán ngay trong phiên đó.',
        steps: [
          'Xóa sản phẩm khỏi giỏ hàng nếu bạn đã thêm từ trước đó.',
          'Dán link sản phẩm vào LiLa (hoặc chọn sản phẩm trên Kệ Săn Deal / So sánh giá) rồi bấm nút Mở sàn mua hàng.',
          'Thêm mới sản phẩm vào giỏ và thanh toán ngay trên ứng dụng Shopee hoặc TikTok Shop, không bấm qua link review/Livestream khác trước khi thanh toán.'
        ],
        links: [{ label: 'Đi tới Trang chủ', nav: 'home' }]
      },
      {
        id: 'cb-why-different',
        cat: 'cashback',
        q: 'Tiền hoàn được tính như thế nào và vì sao mỗi sản phẩm có mức hoàn khác nhau?',
        short: 'Tiền hoàn được trích từ hoa hồng tiếp thị liên kết mà sàn thương mại điện tử chi trả cho từng ngành hàng và từng shop.',
        bullets: [
          'Mỗi sản phẩm, ngành hàng và gian hàng (Mall / Shop thường) có mức hoa hồng sàn khác nhau, thậm chí một số sản phẩm không tham gia chương trình hoa hồng nên có thể không phát sinh hoàn tiền.',
          'Mức hiển thị lúc tạo link là mức hoàn ước tính tối đa; số tiền chính thức luôn căn cứ theo báo cáo đối soát thực tế từ sàn sau khi áp dụng mã giảm giá và phí.',
          'Thành viên mua sắm nhiều hơn sẽ tự động lên hạng VIP để hưởng mức chia sẻ hoàn tiền cao hơn.'
        ]
      },
      {
        id: 'cb-not-tracked',
        cat: 'cashback',
        featured: true,
        q: 'Những trường hợp nào đơn hàng KHÔNG được ghi nhận hoàn tiền?',
        short: 'Sàn sẽ từ chối tính hoa hồng nếu hành trình mua hàng bị ghi đè tracking hoặc đơn không thỏa điều kiện.',
        bullets: [
          'Sản phẩm đã nằm sẵn trong giỏ hàng trước khi bạn bấm link từ LiLa.',
          'Bạn bấm vào link giới thiệu khác (Facebook, YouTube, Video, Livestream...) sau khi bấm link LiLa và trước lúc thanh toán.',
          'Bạn hủy đơn cũ rồi bấm "Mua lại" trực tiếp trong ứng dụng sàn mà không tạo lại link mới trên LiLa.',
          'Thiết bị bật trình chặn quảng cáo (AdBlock, DNS chặn tracking) làm rơi mã theo dõi.',
          'Đơn bị hủy, trả hàng/hoàn tiền, giao không thành công hoặc sản phẩm thuộc danh mục sàn không chi trả hoa hồng.'
        ]
      },
      {
        id: 'cb-voucher-multi',
        cat: 'cashback',
        q: 'Có được dùng mã giảm giá của sàn và mua nhiều sản phẩm cùng lúc không?',
        short: 'Bạn vẫn có thể áp dụng mã miễn phí vận chuyển / voucher của Shopee & TikTok Shop bình thường.',
        bullets: [
          'Tiền hoàn sẽ được sàn tính trên giá trị thanh toán thực tế sau khi trừ mã giảm giá (không tính phí vận chuyển).',
          'Nếu mua nhiều sản phẩm khác nhau, bạn nên tạo link trên LiLa cho từng sản phẩm và thêm lần lượt vào giỏ hàng trước khi thanh toán chung, tránh để sẵn đồ cũ trong giỏ từ trước.'
        ]
      },
      {
        id: 'cb-direct-app',
        cat: 'cashback',
        q: 'Sau khi bấm từ LiLa sang app Shopee/TikTok, tôi có thể xem thêm rồi mua sản phẩm khác không?',
        short: 'Để đảm bảo ghi nhận chính xác nhất, bạn nên mua đúng sản phẩm vừa tạo link trên LiLa.',
        note: 'Nếu bạn chuyển sang xem Livestream hoặc bấm vào video/quảng cáo của nhà sáng tạo khác trong ứng dụng, quyền ghi nhận đơn có thể bị chuyển sang nguồn đó.'
      },

      // === 3. SHOPEE, TIKTOK & SO SÁNH GIÁ ===
      {
        id: 'plat-tiktok-link',
        cat: 'platforms',
        q: 'Mua hàng TikTok Shop qua LiLa cần lưu ý gì quan trọng?',
        short: 'Bắt buộc dán link trang chi tiết sản phẩm TikTok Shop — hệ thống không hỗ trợ link Video hoặc Livestream.',
        steps: [
          'Trên ứng dụng TikTok, mở đúng trang chi tiết sản phẩm (có nút Mua ngay / Thêm vào giỏ).',
          'Bấm nút Chia sẻ ở góc trên bên phải → chọn Sao chép liên kết.',
          'Dán link vào LiLa để tạo link hoàn tiền hợp lệ có gắn mã theo dõi riêng.'
        ],
        note: 'Nếu bạn dán link Video/Livestream, LiLa sẽ chủ động thông báo từ chối để tránh trường hợp mua xong bị rớt đơn không có hoàn tiền.'
      },
      {
        id: 'plat-compare',
        cat: 'platforms',
        q: 'Cách sử dụng tính năng So sánh giá Shopee ↔ TikTok Shop?',
        short: 'Khi bạn dán link Shopee hoặc TikTok Shop ở Trang chủ, LiLa tự động tìm sản phẩm tương ứng ở sàn còn lại để bạn đối chiếu nhanh.',
        bullets: [
          'Hệ thống tự đối chiếu tên thương hiệu, dung tích/quy cách và số lượng combo để hạn chế hiển thị sản phẩm không cùng loại.',
          'Kết quả hiển thị rõ giá bán, mức hoàn dự kiến và nhãn chênh lệch ("TikTok Shop rẻ hơn Xđ", "Shopee rẻ hơn Xđ" hoặc "Giá tương đương").',
          'Bạn có thể bấm mua ngay ở sàn có lợi hơn — link mở sàn đều đã gắn sẵn mã hoàn tiền của bạn.'
        ],
        links: [{ label: 'Thử dán link so sánh', nav: 'home' }]
      },
      {
        id: 'plat-compare-diff',
        cat: 'platforms',
        q: 'Vì sao có lúc không tìm thấy sản phẩm tương ứng bên sàn còn lại hoặc giá khác nhau?',
        short: 'Giá bán và tồn kho do từng gian hàng trên Shopee và TikTok Shop tự điều chỉnh theo khung giờ Flash Sale và chương trình trợ giá riêng.',
        bullets: [
          'Một số sản phẩm chỉ bán độc quyền trên 1 sàn hoặc khác quy cách/combo nên bộ lọc chất lượng của LiLa sẽ không ghép nhầm.',
          'Giá thực tế trên ứng dụng sàn có thể chênh lệch nhẹ theo thời điểm Flash Sale, phân loại màu/size hoặc voucher riêng của tài khoản bạn.'
        ]
      },
      {
        id: 'plat-deal-shelf',
        cat: 'platforms',
        q: 'Kệ "Săn Deal Hoàn Tiền Cao" trên Trang chủ dùng như thế nào?',
        short: 'Kệ Deal tổng hợp nhanh các sản phẩm nổi bật theo nhóm (Đáng mua, Hoàn tiền cao, Deal hot) và danh mục để bạn bấm mua nhận hoàn tiền chỉ với 1 chạm.',
        note: 'Do giá và tồn kho sàn thay đổi liên tục, nếu một sản phẩm vừa hết hàng hoặc ngừng ưu đãi trên sàn, bạn có thể chọn sản phẩm khác hoặc dán trực tiếp link sản phẩm bạn muốn mua.'
      },

      // === 4. ĐƠN HÀNG & ĐỐI SOÁT ===
      {
        id: 'ord-when-appear',
        cat: 'orders',
        featured: true,
        q: 'Đặt hàng xong bao lâu thì đơn xuất hiện trong mục Đơn hàng?',
        short: 'Shopee thường đồng bộ sau 12–24 giờ (tối đa 48 giờ vào ngày sale lớn); TikTok Shop hỗ trợ nhận đơn tự động qua Postback và đồng bộ bù trong vòng 30 ngày.',
        steps: [
          'Mở tab Đơn hàng và bấm nút Làm mới để kiểm tra dữ liệu mới nhất.',
          'Nếu sau 24 giờ vẫn chưa thấy đơn, bạn có thể gửi mã đơn bổ sung ngay trong tab Đơn hàng (hoặc liên hệ hỗ trợ kèm mã đơn) để Admin kiểm tra đối soát.'
        ],
        links: [{ label: 'Mở tab Đơn hàng', nav: 'orders' }]
      },
      {
        id: 'ord-statuses',
        cat: 'orders',
        q: 'Ý nghĩa 3 trạng thái đơn hàng trên LiLa là gì?',
        short: 'Mỗi đơn hàng trên LiLa đi qua tiến trình 3 bước rõ ràng: Ghi nhận đơn → Sàn đối soát → Cộng vào ví.',
        bullets: [
          'Đang đối soát (vàng cam): Sàn đã ghi nhận đơn; tiền hoàn đang ở mục Tiền chờ duyệt trong khi chờ bạn nhận hàng và hết thời hạn đổi trả.',
          'Đã cộng vào ví (xanh lá): Sàn đã xác nhận đơn hợp lệ; tiền hoàn đã cộng vào Số dư khả dụng trong Ví LiLa và bạn có thể rút.',
          'Đơn bị huỷ (đỏ): Đơn hàng bị hủy, trả hàng hoàn tiền hoặc không đủ điều kiện nhận hoa hồng từ sàn nên không cộng tiền.'
        ],
        links: [{ label: 'Xem danh sách Đơn hàng', nav: 'orders' }]
      },
      {
        id: 'ord-change-reject',
        cat: 'orders',
        q: 'Vì sao đơn hàng bị từ chối hoặc số tiền hoàn thay đổi so với dự kiến ban đầu?',
        short: 'Số tiền hoàn thực tế luôn được chốt theo dữ liệu đối soát cuối cùng từ Shopee / TikTok Shop.',
        bullets: [
          'Giá trị đơn thay đổi do bạn áp thêm voucher, mua thiếu/đổi phân loại hoặc trả hàng một phần.',
          'Đơn bị hủy hoặc hoàn trả toàn phần sẽ chuyển sang trạng thái Đơn bị huỷ (nếu trước đó đã cộng tiền, hệ thống sẽ tự động bù trừ theo quy định đối soát).',
          'Bạn có thể bấm trực tiếp vào từng đơn hàng để mở bảng Thông tin đơn hàng xem tiến trình và lý do chi tiết (nếu có).'
        ]
      },
      {
        id: 'ord-dates-detail',
        cat: 'orders',
        q: 'Ngày ghi nhận và Cập nhật gần nhất trong Chi tiết đơn hàng khác nhau thế nào?',
        short: 'Ngày ghi nhận là thời điểm đơn hàng lần đầu được đồng bộ về LiLa; Cập nhật gần nhất là lúc trạng thái hoặc số tiền đối soát của đơn vừa thay đổi.',
        note: 'Toàn bộ thời gian trên LiLa hiển thị theo múi giờ Việt Nam (UTC+7). Bạn có thể bấm nút sao chép ngay cạnh Mã đơn hàng khi cần đối chiếu hoặc gửi hỗ trợ.'
      },

      // === 5. VÍ & RÚT TIỀN ===
      {
        id: 'wal-balances',
        cat: 'wallet',
        q: 'Số dư khả dụng và Tiền chờ duyệt khác nhau như thế nào?',
        short: 'Chỉ Số dư khả dụng mới dùng để tạo lệnh rút tiền; Tiền chờ duyệt là tiền hoàn tạm tính của các đơn đang chờ sàn chốt.',
        bullets: [
          'Tiền chờ duyệt: Tổng tiền hoàn dự kiến từ các đơn đang ở trạng thái Đang đối soát.',
          'Số dư khả dụng: Tiền hoàn từ các đơn đã được duyệt (Đã cộng vào ví) cộng với thưởng giới thiệu hợp lệ, sẵn sàng để rút về ngân hàng.',
          'Toàn bộ biến động cộng/trừ số dư đều được lưu minh bạch trong Lịch sử giao dịch của Ví.'
        ],
        links: [{ label: 'Mở Ví của tôi', nav: 'wallet' }]
      },
      {
        id: 'wal-withdraw-rules',
        cat: 'wallet',
        q: 'Điều kiện, hạn mức tối thiểu và phí rút tiền trên LiLa?',
        short: `Bạn có thể tạo lệnh rút bất cứ khi nào Số dư khả dụng đạt từ ${minWithdraw} trở lên — hoàn toàn miễn phí rút tiền.`,
        bullets: [
          `Hạn mức rút tối thiểu hiện tại: ${minWithdraw}.`,
          'Phí rút tiền: Miễn phí.',
          'Hình thức nhận tiền: Chuyển khoản ngân hàng (hỗ trợ VietQR) hoặc tài khoản nhận tiền bạn đã điền trong mục Ví.'
        ],
        links: [{ label: 'Tạo lệnh rút trong Ví', nav: 'wallet' }]
      },
      {
        id: 'wal-how-withdraw',
        cat: 'wallet',
        q: 'Cách liên kết ngân hàng và tạo lệnh rút tiền?',
        short: 'Bạn chỉ cần lưu thông tin tài khoản ngân hàng chính chủ và gửi yêu cầu rút ngay trong tab Ví.',
        steps: [
          'Mở tab Ví trên thanh điều hướng.',
          'Nhập chính xác Tên ngân hàng, Số tài khoản và Tên chủ tài khoản.',
          'Nhập số tiền muốn rút (từ mức tối thiểu trở lên) rồi bấm Gửi yêu cầu rút tiền.',
          'Theo dõi trạng thái lệnh rút ngay trong mục Lịch sử rút tiền của tab Ví.'
        ],
        links: [{ label: 'Đi tới Ví của tôi', nav: 'wallet' }]
      },
      {
        id: 'wal-reject-reason',
        cat: 'wallet',
        q: 'Vì sao lệnh rút tiền bị từ chối hoặc chưa nhận được chuyển khoản?',
        short: 'Lệnh rút thường bị từ chối nếu thông tin ngân hàng sai lệch (sai số tài khoản, sai tên ngân hàng hoặc tên chủ tài khoản không khớp).',
        note: 'Khi lệnh rút bị từ chối, toàn bộ số tiền rút sẽ được hoàn trả nguyên vẹn lại Số dư khả dụng trong Ví LiLa để bạn kiểm tra thông tin ngân hàng và tạo lại lệnh mới.'
      },

      // === 6. TÀI KHOẢN, VIP & BẢNG XẾP HẠNG ===
      {
        id: 'acc-vip-tiers',
        cat: 'account',
        q: 'Chương trình Hạng thành viên VIP trên LiLa có quyền lợi gì?',
        short: 'LiLa tự động nâng hạng VIP dựa trên tổng giá trị các đơn hàng đã được duyệt của bạn — hạng càng cao, ưu đãi chia sẻ hoàn tiền càng lớn.',
        bullets: [
          '🥉 Thành viên Đồng: Từ 0đ chi tiêu đã duyệt.',
          '🥈 Thành viên Bạc: Từ 2.000.000đ chi tiêu đã duyệt.',
          '🥇 Thành viên Vàng: Từ 6.000.000đ chi tiêu đã duyệt.',
          '💎 Thành viên Kim Cương: Từ 15.000.000đ chi tiêu đã duyệt.'
        ],
        note: 'Hạng mới sẽ tự động áp dụng cho các đơn hàng phát sinh mới sau thời điểm nâng hạng (không hồi tố đơn cũ).',
        links: [{ label: 'Xem hạng VIP của bạn', nav: 'leaderboard' }]
      },
      {
        id: 'acc-leaderboard',
        cat: 'account',
        q: 'Bảng Xếp Hạng Đại Gia LiLa & Vua Hoàn Tiền hoạt động như thế nào?',
        short: 'Bảng Xếp Hạng vinh danh các thành viên mua sắm tích cực theo 2 danh hiệu: Đại Gia LiLa (tổng chi tiêu đơn đã duyệt) và Vua Hoàn Tiền (tổng tiền hoàn đã duyệt).',
        bullets: [
          'Bạn có thể lọc xem theo Tuần này, Tháng này hoặc Toàn thời gian, đồng thời tải ảnh thành tích cá nhân để chia sẻ.',
          'Quyền riêng tư: Trong mục Tài khoản, bạn có thể tùy chọn Ẩn tên (chế độ ẩn danh), Ẩn số tiền hoặc Ẩn hoàn toàn khỏi Bảng Xếp Hạng bất kỳ lúc nào.'
        ],
        links: [{ label: 'Xem Bảng Xếp Hạng', nav: 'leaderboard' }]
      },
      {
        id: 'acc-password-otp',
        cat: 'account',
        q: 'Cách đổi mật khẩu hoặc lấy lại mật khẩu khi bị quên?',
        short: 'Bạn có thể tự đổi mật khẩu trong mục Tài khoản, hoặc dùng tính năng Quên mật khẩu để nhận mã OTP qua email đã đăng ký.',
        bullets: [
          'Đổi mật khẩu: Vào Tài khoản → Đổi mật khẩu (sau khi đổi, các phiên đăng nhập cũ trên thiết bị khác sẽ tự động đăng xuất để bảo mật).',
          'Quên mật khẩu: Ở màn hình Đăng nhập chọn "Quên mật khẩu?" để nhận mã OTP về email. Nếu email chưa được cấu hình hoặc bạn không nhận được mã, hãy liên hệ Zalo CSKH để được hỗ trợ cấp lại mật khẩu an toàn.'
        ],
        links: [{ label: 'Mở trang Tài khoản', nav: 'account' }]
      },

      // === 7. GIỚI THIỆU BẠN BÈ ===
      {
        id: 'ref-how',
        cat: 'referral',
        q: 'Chương trình Giới thiệu bạn bè nhận thưởng hoạt động thế nào?',
        short: `Chia sẻ link hoặc mã giới thiệu của bạn cho bạn bè — khi bạn bè đăng ký và có đơn hàng đầu tiên được duyệt, bạn nhận ngay thưởng ${refBounty} vào Ví LiLa.`,
        steps: [
          'Vào mục Tài khoản (hoặc khối Giới thiệu bạn bè) để sao chép Link giới thiệu hoặc Mã giới thiệu cá nhân.',
          'Gửi cho bạn bè đăng ký tài khoản mới thông qua link/mã đó.',
          `Khi đơn hàng đầu tiên của bạn bè hoàn tất đối soát (trạng thái Đã cộng vào ví), thưởng ${refBounty} sẽ tự động cộng vào Số dư khả dụng của bạn.`
        ],
        links: [{ label: 'Lấy link giới thiệu', nav: 'account' }]
      },
      {
        id: 'ref-not-counted',
        cat: 'referral',
        q: 'Những trường hợp nào lượt giới thiệu không được tính thưởng?',
        short: 'Thưởng giới thiệu chỉ áp dụng cho thành viên mới hợp lệ và có đơn hàng đầu tiên được sàn duyệt thành công.',
        bullets: [
          'Bạn bè đã có tài khoản trước đó hoặc không đăng ký qua link/mã giới thiệu của bạn.',
          'Đơn hàng đầu tiên của người được mời bị hủy, hoàn trả hoặc không đủ điều kiện đối soát.',
          'Các trường hợp tự tạo nhiều tài khoản ảo để trục lợi sẽ bị từ chối ghi nhận theo quy định chống gian lận.'
        ]
      },

      // === 8. XỬ LÝ LỖI & HỖ TRỢ ===
      {
        id: 'err-open-app',
        cat: 'troubleshoot',
        q: 'Không mở được ứng dụng Shopee/TikTok khi bấm link từ Zalo hoặc Facebook?',
        short: 'Trình duyệt mở sẵn bên trong Zalo/Facebook đôi khi chặn mở app trực tiếp — hãy mở LiLa bằng trình duyệt chính (Safari trên iPhone hoặc Chrome trên Android).',
        steps: [
          'Trong khung trình duyệt Zalo/Facebook, bấm nút 3 chấm (⋯) ở góc trên/dưới màn hình.',
          'Chọn "Mở bằng Safari" (iPhone) hoặc "Mở bằng Chrome" (Android).',
          'Tạo lại link hoàn tiền và bấm mở ứng dụng Shopee/TikTok như bình thường.'
        ]
      },
      {
        id: 'err-avatar-upload',
        cat: 'troubleshoot',
        q: 'Không tải lên được ảnh đại diện thì phải làm sao?',
        short: 'LiLa chấp nhận ảnh thật định dạng JPG, PNG hoặc WEBP (dung lượng ảnh gốc tối đa 8 MB).',
        bullets: [
          'Đảm bảo ảnh là file JPG, PNG hoặc WEBP hợp lệ (không dùng file ảnh động GIF, SVG hoặc ảnh bị lỗi).',
          'Nếu mạng Wi-Fi/4G chập chờn khi đang lưu, hãy đợi kết nối ổn định rồi bấm Lưu ảnh đại diện lại một lần nữa.'
        ],
        links: [{ label: 'Thử cập nhật tại Tài khoản', nav: 'account' }]
      },
      {
        id: 'err-pwa-install',
        cat: 'troubleshoot',
        q: 'Làm sao cài LiLa ra màn hình chính điện thoại (iPhone / Android) cho tiện dùng?',
        short: 'LiLa hỗ trợ cài như ứng dụng (PWA) không cần tải qua App Store/CH Play, giúp dán link nhanh và không bị trình duyệt Zalo chặn mở sàn.',
        bullets: [
          'Trên iPhone (Safari): Mở hoantiensan.online bằng Safari → bấm biểu tượng Chia sẻ (ô vuông có mũi tên lên) → chọn "Thêm vào MH chính".',
          'Trên Android (Chrome): Mở hoantiensan.online bằng Chrome → bấm dấu 3 chấm góc trên phải → chọn "Cài đặt ứng dụng" hoặc "Thêm vào màn hình chính".'
        ]
      }
    ];
  }

  function normalizeVi(str) {
    return String(str || '')
      .toLowerCase()
      .replace(/đ/g, 'd')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function expandQueryTokens(rawQuery) {
    const norm = normalizeVi(rawQuery);
    if (!norm) return [];
    const variants = new Set([norm]);
    for (const [key, syns] of Object.entries(SYNONYM_MAP)) {
      if (norm.includes(key)) {
        syns.forEach((s) => variants.add(norm.replace(key, s)));
      }
    }
    return [...variants];
  }

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  let activeCat = 'all';
  let searchQuery = '';
  let faqItems = [];

  function matchesSearch(item, variants) {
    if (!variants.length) return true;
    const hay = item._searchText;
    return variants.some((v) => {
      if (hay.includes(v)) return true;
      const words = v.split(' ').filter((w) => w.length >= 2);
      return words.length > 0 && words.every((w) => hay.includes(w));
    });
  }

  function renderFaqAnswer(item) {
    const parts = [];
    if (item.short) {
      parts.push(`<p class="faq-hc-lead">${esc(item.short)}</p>`);
    }
    if (Array.isArray(item.steps) && item.steps.length) {
      parts.push(`<ol class="faq-hc-steps">${item.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>`);
    }
    if (Array.isArray(item.bullets) && item.bullets.length) {
      parts.push(`<ul class="faq-hc-bullets">${item.bullets.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>`);
    }
    if (item.note) {
      parts.push(`<div class="faq-hc-note">${esc(item.note)}</div>`);
    }
    if (Array.isArray(item.links) && item.links.length) {
      parts.push(
        `<div class="faq-hc-links">${item.links
          .map((l) => `<button type="button" class="faq-hc-nav-chip" data-nav="${esc(l.nav)}">${esc(l.label)} →</button>`)
          .join('')}</div>`
      );
    }
    return parts.join('');
  }

  function renderHelpCenter() {
    faqItems = buildFaqItems().map((item) => ({
      ...item,
      _searchText: normalizeVi(
        [item.q, item.short, ...(item.steps || []), ...(item.bullets || []), item.note || ''].join(' ')
      )
    }));

    const catLabelMap = new Map(FAQ_CATEGORIES.map((c) => [c.id, c.label]));
    const variants = expandQueryTokens(searchQuery);
    const isSearching = variants.length > 0;

    // Count per category (under current search filter)
    const countByCat = new Map();
    let totalMatched = 0;
    for (const item of faqItems) {
      if (!matchesSearch(item, variants)) continue;
      totalMatched++;
      countByCat.set(item.cat, (countByCat.get(item.cat) || 0) + 1);
    }

    const filtered = faqItems.filter((item) => {
      if (activeCat !== 'all' && item.cat !== activeCat) return false;
      return matchesSearch(item, variants);
    });

    const pillsEl = rootEl.querySelector('#faqCatPills');
    const featuredEl = rootEl.querySelector('#faqFeaturedBox');
    const listEl = rootEl.querySelector('#faqAccordionList');
    const metaEl = rootEl.querySelector('#faqSearchMeta');
    const clearBtn = rootEl.querySelector('#faqSearchClearBtn');

    if (clearBtn) clearBtn.classList.toggle('hidden', !searchQuery);

    if (pillsEl) {
      pillsEl.innerHTML = FAQ_CATEGORIES.map((c) => {
        const cnt = c.id === 'all' ? totalMatched : (countByCat.get(c.id) || 0);
        const isActive = activeCat === c.id;
        return `<button type="button" role="tab" class="faq-cat-pill${isActive ? ' active' : ''}" data-faq-cat="${esc(c.id)}" aria-selected="${isActive ? 'true' : 'false'}"><span>${esc(c.label)}</span><span class="faq-cat-cnt">${cnt}</span></button>`;
      }).join('');
    }

    if (featuredEl) {
      const showFeatured = !isSearching && activeCat === 'all';
      featuredEl.classList.toggle('hidden', !showFeatured);
      if (showFeatured) {
        const featuredItems = faqItems.filter((i) => i.featured);
        featuredEl.innerHTML = `
          <div class="faq-featured-title">Câu hỏi quan trọng cần biết</div>
          <div class="faq-featured-grid">
            ${featuredItems
              .map(
                (i) =>
                  `<button type="button" class="faq-featured-chip" data-faq-jump="${esc(i.id)}">${esc(i.q)}</button>`
              )
              .join('')}
          </div>
        `;
      }
    }

    if (metaEl) {
      if (isSearching) {
        metaEl.textContent = `Tìm thấy ${filtered.length} câu hỏi phù hợp với "${searchQuery.trim()}"`;
        metaEl.classList.remove('hidden');
      } else {
        metaEl.textContent = '';
        metaEl.classList.add('hidden');
      }
    }

    if (!listEl) return;
    if (!filtered.length) {
      listEl.innerHTML = `
        <div class="faq-empty-state">
          <p class="faq-empty-title">Không tìm thấy câu hỏi phù hợp với "${esc(searchQuery.trim())}"</p>
          <p class="faq-empty-sub">Thử từ khóa ngắn gọn hơn hoặc chọn nhanh chủ đề gợi ý:</p>
          <div class="faq-empty-chips">
            <button type="button" class="faq-suggest-chip" data-faq-suggest="rút tiền">rút tiền</button>
            <button type="button" class="faq-suggest-chip" data-faq-suggest="không thấy đơn">không thấy đơn</button>
            <button type="button" class="faq-suggest-chip" data-faq-suggest="TikTok">TikTok</button>
            <button type="button" class="faq-suggest-chip" data-faq-suggest="VIP">hạng VIP</button>
            <button type="button" class="faq-suggest-chip" data-faq-suggest="ảnh đại diện">ảnh đại diện</button>
          </div>
        </div>
      `;
      return;
    }

    listEl.innerHTML = filtered
      .map((item, idx) => {
        const openAttr = (isSearching && idx === 0) || (!isSearching && activeCat === 'all' && idx === 0) ? ' open' : '';
        const catBadge = activeCat === 'all' ? `<span class="faq-item-cat">${esc(catLabelMap.get(item.cat) || '')}</span>` : '';
        return `
          <details class="faq-item faq-accordion faq-hc-item" id="${esc(item.id)}"${openAttr}>
            <summary>
              <div class="faq-summary-text">
                ${catBadge}
                <h4>${esc(item.q)}</h4>
              </div>
            </summary>
            <div class="faq-hc-answer">${renderFaqAnswer(item)}</div>
          </details>
        `;
      })
      .join('');
  }

  // Initial Help Center skeleton
  rootEl.innerHTML = `
    <div class="faq-hc-head">
      <div>
        <h2>Trung Tâm Trợ Giúp &amp; Câu Hỏi Thường Gặp (FAQ)</h2>
        <p class="faq-hc-sub">Giải đáp nhanh về cách nhận hoàn tiền Shopee &amp; TikTok Shop, đối soát đơn hàng, Ví, hạng VIP và xử lý lỗi.</p>
      </div>
    </div>
    <div class="faq-search-bar">
      <svg class="faq-search-icon" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      <input type="search" id="faqSearchInput" class="faq-search-input" placeholder="Tìm câu hỏi (VD: rút tiền, không thấy đơn, TikTok, VIP...)" autocomplete="off" aria-label="Tìm kiếm câu hỏi thường gặp" />
      <button type="button" id="faqSearchClearBtn" class="faq-search-clear hidden" aria-label="Xóa từ khóa tìm kiếm">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    <div class="faq-cat-pills" id="faqCatPills" role="tablist" aria-label="Chủ đề câu hỏi"></div>
    <div class="faq-featured-box" id="faqFeaturedBox"></div>
    <p class="faq-search-meta hidden" id="faqSearchMeta" role="status" aria-live="polite"></p>
    <div class="faq-list" id="faqAccordionList"></div>
    <div class="faq-hc-footer">
      <button type="button" class="btn btn-ghost btn-sm" id="faqBackTopBtn">↑ Lên đầu trang</button>
    </div>
  `;

  const searchInput = rootEl.querySelector('#faqSearchInput');
  const clearBtn = rootEl.querySelector('#faqSearchClearBtn');
  const backTopBtn = rootEl.querySelector('#faqBackTopBtn');
  let searchTimer = null;

  searchInput?.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchQuery = searchInput.value || '';
      renderHelpCenter();
    }, 120);
  });

  clearBtn?.addEventListener('click', () => {
    if (searchInput) searchInput.value = '';
    searchQuery = '';
    renderHelpCenter();
    searchInput?.focus();
  });

  rootEl.addEventListener('click', (e) => {
    const catBtn = e.target.closest('[data-faq-cat]');
    if (catBtn) {
      activeCat = catBtn.getAttribute('data-faq-cat') || 'all';
      renderHelpCenter();
      return;
    }

    const suggestBtn = e.target.closest('[data-faq-suggest]');
    if (suggestBtn) {
      const kw = suggestBtn.getAttribute('data-faq-suggest') || '';
      if (searchInput) searchInput.value = kw;
      searchQuery = kw;
      activeCat = 'all';
      renderHelpCenter();
      return;
    }

    const jumpBtn = e.target.closest('[data-faq-jump]');
    if (jumpBtn) {
      const targetId = jumpBtn.getAttribute('data-faq-jump');
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (targetEl) {
        targetEl.setAttribute('open', '');
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  });

  backTopBtn?.addEventListener('click', () => {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  // Expose helper to refresh dynamic values (minWithdrawAmount / referralBountyAmount) once publicConfig loads
  window.refreshLilaFaqHelpCenter = renderHelpCenter;

  renderHelpCenter();
})();
