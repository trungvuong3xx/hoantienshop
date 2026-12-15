(function initAdminSettingsHub() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.AdminSettingsHub) return;

  const GROUPS = [
    {
      id: 'cashback',
      title: 'Hoàn tiền & Giới thiệu',
      desc: 'Thuế khấu trừ, % hoàn mặc định và thưởng mời bạn bè.',
      count: 3,
      financial: true
    },
    {
      id: 'vip',
      title: 'Phân hạng VIP',
      desc: 'Ngưỡng chi tiêu tích lũy và % hoàn riêng cho 4 hạng.',
      count: 5,
      financial: true
    },
    {
      id: 'wallet',
      title: 'Ví & Rút tiền',
      desc: 'Hạn mức rút tối thiểu và quy tắc bảo vệ số dư ví.',
      count: 1,
      financial: true
    },
    {
      id: 'leaderboard',
      title: 'BXH & Thưởng mùa giải',
      desc: 'Chu kỳ mùa giải Podium và trình phát thưởng Loyalty V2.',
      count: 14,
      financial: false
    },
    {
      id: 'ui_community',
      title: 'Giao diện & Cộng đồng',
      desc: 'Tên thương hiệu, hotline CSKH và nút Zalo cộng đồng.',
      count: 4,
      financial: false
    },
    {
      id: 'integrations',
      title: 'Tích hợp Sàn & Email',
      desc: 'Shopee, TikTok Shop, AddLiveTag, AccessTrade và Resend OTP.',
      count: 14,
      financial: true
    },
    {
      id: 'security',
      title: 'Bảo mật & Nhật ký',
      desc: 'Đổi mật khẩu quản trị, trạng thái bảo vệ và lịch sử sửa.',
      count: 2,
      financial: true
    }
  ];

  const REGISTRY = [
    { key: 'taxDeductPercent', inputId: 'admTaxDeductPercent', groupId: 'cashback', label: '% Khấu trừ Thuế sàn (TNCN)', keywords: 'thue tncn khau tru hoa hong cashback', requiresConfirm: true },
    { key: 'cashbackPercent', inputId: 'admCashbackPercent', groupId: 'cashback', label: '% Hoa hồng hoàn mặc định', keywords: 'hoan tien cashback ty le chia se', requiresConfirm: true },
    { key: 'referralBountyAmount', inputId: 'admReferralBounty', groupId: 'cashback', label: 'Thưởng giới thiệu đơn đầu (VNĐ)', keywords: 'gioi thieu moi ban be referral thuong', requiresConfirm: true },
    { key: 'vipTiersEnabled', inputId: 'admVipTiersEnabled', groupId: 'vip', label: 'Bật tự động phân hạng VIP', keywords: 'vip hang thanh vien tu dong', requiresConfirm: true },
    { key: 'personalBoostFeatureEnabled', inputId: 'admPersonalBoostFeatureEnabled', groupId: 'vip', label: 'Bật tính năng Ưu đãi cộng thêm (Boost riêng)', keywords: 'personal boost uu dai cong them kill switch', requiresConfirm: true },
    { key: 'vipTiers', inputId: 'admVipTiersTableBody', groupId: 'vip', label: 'Bảng 4 bậc VIP (Đồng, Bạc, Vàng, Kim Cương)', keywords: 'vip dong bac vang kim cuong nguong chi tieu', requiresConfirm: true },
    { key: 'minWithdrawAmount', inputId: 'admMinWithdraw', groupId: 'wallet', label: 'Số tiền rút tối thiểu (VNĐ)', keywords: 'rut tien vi han muc toi thieu withdraw', requiresConfirm: true },
    { key: 'leaderboardSeason.mode', inputId: 'admLbSeasonMode', groupId: 'leaderboard', label: 'Chu kỳ mùa giải BXH', keywords: 'bang xep hang bxh mua giai tuan thang nam', requiresConfirm: false },
    { key: 'leaderboardSeason.seasonName', inputId: 'admLbSeasonName', groupId: 'leaderboard', label: 'Tên hiển thị mùa giải', keywords: 'ten mua giai bxh podium', requiresConfirm: false },
    { key: 'leaderboardSeason.showAllTimeTab', inputId: 'admLbShowAllTimeTab', groupId: 'leaderboard', label: 'Hiển thị tab Toàn thời gian', keywords: 'toan thoi gian bxh tab', requiresConfirm: false },
    { key: 'leaderboardRewards.enabled', inputId: 'admLbRewardsEnabled', groupId: 'leaderboard', label: 'Bật phần thưởng Top 3 theo kỳ', keywords: 'phan thuong top 3 podium qua tang bxh', requiresConfirm: true },
    { key: 'leaderboardRewards.rewardType', inputId: 'admLbRewardType', groupId: 'leaderboard', label: 'Loại phần thưởng Top 3', keywords: 'loai phan thuong boost vi huy hieu', requiresConfirm: true },
    { key: 'leaderboardRewards.minSpend', inputId: 'admLbRewardsMinSpend', groupId: 'leaderboard', label: 'Chi tiêu tối thiểu nhận thưởng BXH', keywords: 'chi tieu toi thieu bxh thuong', requiresConfirm: false },
    { key: 'leaderboardRewards.budgetLimit', inputId: 'admLbRewardsBudgetLimit', groupId: 'leaderboard', label: 'Ngân sách tối đa/kỳ BXH', keywords: 'ngan sach budget bxh', requiresConfirm: true },
    { key: 'siteName', inputId: 'admSiteName', groupId: 'ui_community', label: 'Tên website / Thương hiệu', keywords: 'ten web thuong hieu lila brand', requiresConfirm: false },
    { key: 'supportZalo', inputId: 'admSupportZalo', groupId: 'ui_community', label: 'SĐT / Zalo Hỗ trợ (Hotline CSKH)', keywords: 'zalo hotline cskh sdt ho tro', requiresConfirm: false },
    { key: 'zaloGroupUrl', inputId: 'admZaloGroupUrl', groupId: 'ui_community', label: 'Link Nhóm Zalo Cộng Đồng', keywords: 'nhom zalo cong dong group link', requiresConfirm: false },
    { key: 'zaloWidgetEnabled', inputId: 'admZaloWidgetEnabled', groupId: 'ui_community', label: 'Hiển thị nút Zalo nổi toàn trang', keywords: 'nut zalo noi widget giao dien', requiresConfirm: false },
    { key: 'shopeeMode', inputId: 'admShopeeMode', groupId: 'integrations', label: 'Chế độ Shopee Affiliate', keywords: 'shopee an_redir openapi affiliate', requiresConfirm: true },
    { key: 'shopeeAffiliateId', inputId: 'admShopeeAffiliateId', groupId: 'integrations', label: 'Mã Shopee Affiliate ID', keywords: 'shopee affiliate id publisher', requiresConfirm: true },
    { key: 'shopeeAppId', inputId: 'admShopeeAppId', groupId: 'integrations', label: 'Shopee Open API - App ID', keywords: 'shopee open api app id', requiresConfirm: false },
    { key: 'shopeeAppSecret', inputId: 'admShopeeAppSecret', groupId: 'integrations', label: 'Shopee Open API - Secret Key', keywords: 'shopee secret key', requiresConfirm: true, sensitive: true },
    { key: 'addlivetagApiKey', inputId: 'admAddlivetagApiKey', groupId: 'integrations', label: 'AddLiveTag API Key', keywords: 'addlivetag bcat95 gia hoa hong san pham', requiresConfirm: true, sensitive: true },
    { key: 'tiktokMode', inputId: 'admTiktokMode', groupId: 'integrations', label: 'Chế độ TikTok Shop', keywords: 'tiktok deeplink openapi tat', requiresConfirm: true },
    { key: 'tiktokDeepLinkTemplate', inputId: 'admTiktokDeepLink', groupId: 'integrations', label: 'Mẫu DeepLink TikTok', keywords: 'tiktok deeplink isclix accesstrade', requiresConfirm: true },
    { key: 'tiktokAppKey', inputId: 'admTiktokAppKey', groupId: 'integrations', label: 'TikTok Open API - App Key', keywords: 'tiktok open api app key', requiresConfirm: false },
    { key: 'tiktokAppSecret', inputId: 'admTiktokAppSecret', groupId: 'integrations', label: 'TikTok Open API - App Secret', keywords: 'tiktok app secret', requiresConfirm: true, sensitive: true },
    { key: 'tiktokAccessToken', inputId: 'admTiktokAccessToken', groupId: 'integrations', label: 'TikTok Open API - Access Token', keywords: 'tiktok access token', requiresConfirm: true, sensitive: true },
    { key: 'accesstradeApiKey', inputId: 'admAccesstradeApiKey', groupId: 'integrations', label: 'AccessTrade API Key', keywords: 'accesstrade api key keo don tiktok', requiresConfirm: true, sensitive: true },
    { key: 'postbackUrlTemplate', inputId: 'admPostbackUrl', groupId: 'integrations', label: 'Link Postback AccessTrade 24/7', keywords: 'postback webhook accesstrade token', requiresConfirm: false },
    { key: 'shortenerProvider', inputId: 'admShortener', groupId: 'integrations', label: 'Rút gọn link phụ', keywords: 'rut gon link shortener tinyurl isgd', requiresConfirm: false },
    { key: 'resendApiKey', inputId: 'admResendApiKey', groupId: 'integrations', label: 'Resend API Key (OTP Email)', keywords: 'resend email otp quen mat khau', requiresConfirm: true, sensitive: true },
    { key: 'mailFrom', inputId: 'admMailFrom', groupId: 'integrations', label: 'Email người gửi (From)', keywords: 'email from resend gui mail', requiresConfirm: false },
    { key: 'newAdminPassword', inputId: 'admNewPass', groupId: 'security', label: 'Đổi mật khẩu Quản trị viên', keywords: 'mat khau password bao mat admin doi mk', requiresConfirm: true, sensitive: true }
  ];

  const KEY_LABELS = REGISTRY.reduce((acc, item) => {
    acc[item.key] = item.label;
    return acc;
  }, {
    vipTiers: 'Bảng 4 bậc VIP',
    leaderboardSeason: 'Chu kỳ mùa giải BXH',
    leaderboardRewards: 'Phần thưởng Top 3 BXH'
  });

  const state = {
    activeGroup: 'overview',
    activeLbSubtab: 'display',
    snapshot: null,
    settingsVersion: 1,
    history: [],
    dirtyGroups: new Set(),
    saving: false,
    initialized: false
  };

  function foldVi(str) {
    return String(str || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/Đ/g, 'D')
      .toLowerCase()
      .trim();
  }

  function esc(str) {
    if (typeof window.escapeHtml === 'function') return window.escapeHtml(String(str ?? ''));
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtMoney(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v)) return '0đ';
    return `${Math.round(v).toLocaleString('vi-VN')}đ`;
  }

  function fmtTimeShort(iso) {
    if (!iso) return '';
    try {
      const d = new Date(iso);
      return d.toLocaleString('vi-VN', {
        hour: '2-digit',
        minute: '2-digit',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      });
    } catch {
      return String(iso);
    }
  }

  function getHub() {
    return document.getElementById('admSettingsHub');
  }

  function getGroupMeta(groupId) {
    return GROUPS.find((g) => g.id === groupId) || null;
  }

  function readGroupValues(groupId) {
    const val = (id) => document.getElementById(id)?.value ?? '';
    const trim = (id) => String(val(id)).trim();
    const num = (id, fb = 0) => {
      const raw = val(id);
      if (raw === '' || raw === null || raw === undefined) return fb;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fb;
    };
    const chk = (id, fb = false) => {
      const el = document.getElementById(id);
      return el ? Boolean(el.checked) : fb;
    };

    if (groupId === 'cashback') {
      return {
        taxDeductPercent: num('admTaxDeductPercent', 10),
        cashbackPercent: num('admCashbackPercent', 70),
        referralBountyAmount: num('admReferralBounty', 10000)
      };
    }
    if (groupId === 'vip') {
      const tbody = document.getElementById('admVipTiersTableBody');
      const rows = tbody ? Array.from(tbody.querySelectorAll('tr[data-vip-row]')) : [];
      const baseTiers = Array.isArray(state.snapshot?.vipTiers) ? state.snapshot.vipTiers : [];
      const vipTiers = rows.map((row, idx) => {
        const base = baseTiers[idx] || {};
        return {
          code: base.code || `tier_${idx}`,
          icon: base.icon || '🏅',
          name: row.querySelector('.adm-vip-name')?.value?.trim() || base.name || `Hạng ${idx + 1}`,
          minSpend: Number(row.querySelector('.adm-vip-spend')?.value ?? base.minSpend ?? 0),
          cashbackPercent: Number(row.querySelector('.adm-vip-rate')?.value ?? base.cashbackPercent ?? 70)
        };
      });
      return {
        vipTiersEnabled: chk('admVipTiersEnabled', true),
        personalBoostFeatureEnabled: chk('admPersonalBoostFeatureEnabled', true),
        vipTiers
      };
    }
    if (groupId === 'wallet') {
      return {
        minWithdrawAmount: num('admMinWithdraw', 50000)
      };
    }
    if (groupId === 'leaderboard') {
      return {
        leaderboardSeason: {
          mode: val('admLbSeasonMode') || 'all_time',
          seasonName: trim('admLbSeasonName'),
          showAllTimeTab: chk('admLbShowAllTimeTab', true)
        },
        leaderboardRewards: {
          enabled: chk('admLbRewardsEnabled', false),
          rewardType: val('admLbRewardType') || 'cashback_boost',
          minSpend: Math.max(0, num('admLbRewardsMinSpend', 500000)),
          boostDays: Math.max(1, num('admLbRewardsBoostDays', 7)),
          budgetLimit: Math.max(0, num('admLbRewardsBudgetLimit', 100000)),
          ranks: {
            top1: { value: Math.max(0, num('admLbRewardVal1', 0)), badge: trim('admLbRewardBadge1') || 'Quán Quân Kỳ', label: trim('admLbRewardTop1') },
            top2: { value: Math.max(0, num('admLbRewardVal2', 0)), badge: trim('admLbRewardBadge2') || 'Á Quân Kỳ', label: trim('admLbRewardTop2') },
            top3: { value: Math.max(0, num('admLbRewardVal3', 0)), badge: trim('admLbRewardBadge3') || 'Top 3 Kỳ', label: trim('admLbRewardTop3') }
          }
        }
      };
    }
    if (groupId === 'ui_community') {
      return {
        siteName: trim('admSiteName') || 'LiLa',
        supportZalo: trim('admSupportZalo'),
        zaloGroupUrl: trim('admZaloGroupUrl'),
        zaloWidgetEnabled: chk('admZaloWidgetEnabled', true)
      };
    }
    if (groupId === 'integrations') {
      return {
        shopeeMode: val('admShopeeMode') || 'an_redir',
        shopeeAffiliateId: trim('admShopeeAffiliateId'),
        shopeeAppId: trim('admShopeeAppId'),
        shopeeAppSecret: trim('admShopeeAppSecret'),
        addlivetagApiKey: trim('admAddlivetagApiKey'),
        tiktokMode: val('admTiktokMode') || 'deeplink',
        tiktokDeepLinkTemplate: trim('admTiktokDeepLink'),
        tiktokAppKey: trim('admTiktokAppKey'),
        tiktokAppSecret: trim('admTiktokAppSecret'),
        tiktokAccessToken: trim('admTiktokAccessToken'),
        accesstradeApiKey: trim('admAccesstradeApiKey'),
        shortenerProvider: val('admShortener') || 'none',
        resendApiKey: trim('admResendApiKey'),
        mailFrom: trim('admMailFrom')
      };
    }
    if (groupId === 'security') {
      return {
        currentPassword: val('admCurrentPass'),
        newAdminPassword: trim('admNewPass')
      };
    }
    return {};
  }

  function snapshotForGroup(groupId) {
    const s = state.snapshot || {};
    if (groupId === 'cashback') {
      return {
        taxDeductPercent: Number(s.taxDeductPercent ?? 10),
        cashbackPercent: Number(s.cashbackPercent ?? 70),
        referralBountyAmount: Number(s.referralBountyAmount ?? 10000)
      };
    }
    if (groupId === 'vip') {
      return {
        vipTiersEnabled: s.vipTiersEnabled !== false,
        vipTiers: (Array.isArray(s.vipTiers) ? s.vipTiers : []).map((t) => ({
          code: t.code,
          icon: t.icon || '🏅',
          name: String(t.name || ''),
          minSpend: Number(t.minSpend || 0),
          cashbackPercent: Number(t.cashbackPercent || 70)
        }))
      };
    }
    if (groupId === 'wallet') {
      return {
        minWithdrawAmount: Number(s.minWithdrawAmount ?? 50000)
      };
    }
    if (groupId === 'leaderboard') {
      const sea = s.leaderboardSeason || {};
      const rew = s.leaderboardRewards || {};
      return {
        leaderboardSeason: {
          mode: sea.mode || 'all_time',
          seasonName: String(sea.seasonName || ''),
          showAllTimeTab: sea.showAllTimeTab !== false
        },
        leaderboardRewards: {
          enabled: Boolean(rew.enabled),
          rewardType: rew.rewardType || 'cashback_boost',
          minSpend: Number(rew.minSpend ?? 500000),
          boostDays: Number(rew.boostDays ?? 7),
          budgetLimit: Number(rew.budgetLimit ?? 100000),
          ranks: {
            top1: { value: Number(rew.ranks?.top1?.value ?? 3), badge: String(rew.ranks?.top1?.badge || 'Quán Quân Kỳ'), label: String(rew.top1 || rew.ranks?.top1?.label || '') },
            top2: { value: Number(rew.ranks?.top2?.value ?? 2), badge: String(rew.ranks?.top2?.badge || 'Á Quân Kỳ'), label: String(rew.top2 || rew.ranks?.top2?.label || '') },
            top3: { value: Number(rew.ranks?.top3?.value ?? 1), badge: String(rew.ranks?.top3?.badge || 'Top 3 Kỳ'), label: String(rew.top3 || rew.ranks?.top3?.label || '') }
          }
        }
      };
    }
    if (groupId === 'ui_community') {
      return {
        siteName: String(s.siteName || 'LiLa'),
        supportZalo: String(s.supportZalo || ''),
        zaloGroupUrl: String(s.zaloGroupUrl || ''),
        zaloWidgetEnabled: s.zaloWidgetEnabled !== false
      };
    }
    if (groupId === 'integrations') {
      return {
        shopeeMode: s.shopeeMode || 'an_redir',
        shopeeAffiliateId: String(s.shopeeAffiliateId || ''),
        shopeeAppId: String(s.shopeeAppId || ''),
        shopeeAppSecret: String(s.shopeeAppSecret || ''),
        addlivetagApiKey: String(s.addlivetagApiKey || ''),
        tiktokMode: s.tiktokMode || 'deeplink',
        tiktokDeepLinkTemplate: String(s.tiktokDeepLinkTemplate || ''),
        tiktokAppKey: String(s.tiktokAppKey || ''),
        tiktokAppSecret: String(s.tiktokAppSecret || ''),
        tiktokAccessToken: String(s.tiktokAccessToken || ''),
        accesstradeApiKey: String(s.accesstradeApiKey || ''),
        shortenerProvider: s.shortenerProvider || 'none',
        resendApiKey: String(s.resendApiKey || ''),
        mailFrom: String(s.mailFrom || '')
      };
    }
    if (groupId === 'security') {
      return { currentPassword: '', newAdminPassword: '' };
    }
    return {};
  }

  function computeGroupDiff(groupId) {
    const prev = snapshotForGroup(groupId);
    const curr = readGroupValues(groupId);
    const diffs = [];
    for (const key of Object.keys(curr)) {
      if (JSON.stringify(prev[key]) !== JSON.stringify(curr[key])) {
        diffs.push({ key, from: prev[key], to: curr[key] });
      }
    }
    return { prev, curr, diffs };
  }

  function updateConditionalFields() {
    const shopeeMode = document.getElementById('admShopeeMode')?.value || 'an_redir';
    document.getElementById('admShopeeOpenApiFields')?.classList.toggle('hidden', shopeeMode !== 'openapi');

    const ttMode = document.getElementById('admTiktokMode')?.value || 'deeplink';
    document.getElementById('admTiktokDeepLinkField')?.classList.toggle('hidden', ttMode !== 'deeplink');
    document.getElementById('admTiktokOpenApiFields')?.classList.toggle('hidden', ttMode !== 'openapi');

    const lbRewOn = Boolean(document.getElementById('admLbRewardsEnabled')?.checked);
    document.getElementById('admLbRewardsConfigBox')?.classList.toggle('hidden', !lbRewOn);
  }

  function computeSystemAlerts(s) {
    const alerts = [];
    if (!s) return alerts;
    if (!s.shopeeAffiliateId && s.shopeeMode !== 'openapi') {
      alerts.push({ groupId: 'integrations', level: 'danger', text: 'Chưa cấu hình Mã Shopee Affiliate ID — link Shopee có thể không nhận được hoa hồng.' });
    }
    if (s.shopeeMode === 'openapi' && (!s.shopeeAppId || !s.shopeeAppSecret)) {
      alerts.push({ groupId: 'integrations', level: 'warning', text: 'Đang bật Shopee Open API nhưng chưa đủ App ID / Secret Key.' });
    }
    if (s.tiktokMode === 'openapi' && (!s.tiktokAppKey || !s.tiktokAppSecret || !s.tiktokAccessToken)) {
      alerts.push({ groupId: 'integrations', level: 'warning', text: 'Đang bật TikTok Open API nhưng thiếu App Key / Secret / Access Token.' });
    }
    if (s.securityStatus && s.securityStatus.hasEmailOtp === false) {
      alerts.push({ groupId: 'integrations', level: 'info', text: 'Chưa cấu hình Resend API Key — tính năng gửi OTP quên mật khẩu qua Email đang tắt.' });
    }
    return alerts;
  }

  function getGroupSummaryLine(groupId, s) {
    if (!s) return '';
    if (groupId === 'cashback') return `Thuế ${s.taxDeductPercent ?? 10}% • Hoàn ${s.cashbackPercent ?? 70}% • Ref ${fmtMoney(s.referralBountyAmount ?? 10000)}`;
    if (groupId === 'vip') return `${s.vipTiersEnabled !== false ? 'Đang bật' : 'Đang tắt'} • ${(s.vipTiers || []).length || 4} hạng thành viên`;
    if (groupId === 'wallet') return `Rút tối thiểu ${fmtMoney(s.minWithdrawAmount ?? 50000)} • Phí 0đ`;
    if (groupId === 'leaderboard') {
      const m = { all_time: 'Toàn thời gian', weekly: 'Theo Tuần', monthly: 'Theo Tháng', yearly: 'Theo Năm' };
      return `Chu kỳ: ${m[s.leaderboardSeason?.mode] || 'Toàn thời gian'} • Quà Podium: ${s.leaderboardRewards?.enabled ? 'Bật' : 'Tắt'}`;
    }
    if (groupId === 'ui_community') return `${s.siteName || 'LiLa'} • Nút Zalo nổi: ${s.zaloWidgetEnabled !== false ? 'Bật' : 'Tắt'}`;
    if (groupId === 'integrations') return `Shopee: ${s.shopeeMode || 'an_redir'} • TikTok: ${s.tiktokMode || 'deeplink'}`;
    if (groupId === 'security') return `Mã hóa AES-256-GCM • ${state.history.length} bản ghi nhật ký`;
    return '';
  }

  function renderOverview() {
    const s = state.snapshot || {};
    const verEl = document.getElementById('admSetVersionBadge');
    if (verEl) verEl.textContent = `Phiên bản #${state.settingsVersion}`;

    const alerts = computeSystemAlerts(s);
    const alertsBox = document.getElementById('admSetAlertsBox');
    if (alertsBox) {
      if (alerts.length === 0) {
        alertsBox.classList.add('hidden');
        alertsBox.innerHTML = '';
      } else {
        alertsBox.classList.remove('hidden');
        alertsBox.innerHTML = alerts
          .map(
            (a) => `
              <button type="button" class="adm-set-alert-item is-${a.level}" data-set-jump="${a.groupId}">
                <span class="adm-set-alert-dot" aria-hidden="true">!</span>
                <span class="adm-set-alert-text">${esc(a.text)}</span>
                <span class="adm-set-alert-go">Kiểm tra →</span>
              </button>
            `
          )
          .join('');
      }
    }

    const alertsByGroup = new Set(alerts.map((a) => a.groupId));
    const grid = document.getElementById('admSetOverviewGrid');
    if (grid) {
      grid.innerHTML = GROUPS.map((g) => {
        const hasWarn = alertsByGroup.has(g.id);
        const isDirty = state.dirtyGroups.has(g.id);
        const summary = getGroupSummaryLine(g.id, s);
        return `
          <button type="button" class="adm-set-ov-card${hasWarn ? ' has-warn' : ''}${isDirty ? ' is-dirty' : ''}" data-set-jump="${g.id}">
            <div class="adm-set-ov-top">
              <strong class="adm-set-ov-title">${esc(g.title)}</strong>
              <span class="adm-set-ov-pills">
                ${isDirty ? '<span class="adm-set-mini-pill is-dirty">Chưa lưu</span>' : ''}
                ${hasWarn ? '<span class="adm-set-mini-pill is-warn">Cần kiểm tra</span>' : ''}
                <span class="adm-set-mini-pill">${g.count} mục</span>
              </span>
            </div>
            <p class="adm-set-ov-desc">${esc(g.desc)}</p>
            <div class="adm-set-ov-foot">
              <span class="adm-set-ov-summary">${esc(summary)}</span>
              <span class="adm-set-ov-arrow" aria-hidden="true">›</span>
            </div>
          </button>
        `;
      }).join('');
    }

    // Update sidebar badges
    GROUPS.forEach((g) => {
      const badgeEl = document.querySelector(`[data-nav-badge="${g.id}"]`);
      if (!badgeEl) return;
      const parts = [];
      if (state.dirtyGroups.has(g.id)) parts.push('<span class="adm-set-dot is-dirty" title="Có thay đổi chưa lưu"></span>');
      if (alertsByGroup.has(g.id)) parts.push('<span class="adm-set-dot is-warn" title="Cấu hình cần kiểm tra">!</span>');
      badgeEl.innerHTML = parts.join('');
    });

    // Security badges
    const secBadges = document.getElementById('admSetSecurityBadges');
    if (secBadges) {
      const st = s.securityStatus || {};
      secBadges.innerHTML = `
        <span class="adm-set-sec-chip ${st.hasSettingsEncryption ? 'is-ok' : 'is-warn'}">Mã hóa khóa bí mật AES-256-GCM: ${st.hasSettingsEncryption ? 'Đang bật' : 'Chưa rõ'}</span>
        <span class="adm-set-sec-chip ${st.hasTurnstile ? 'is-ok' : 'is-neutral'}">Cloudflare Turnstile: ${st.hasTurnstile ? 'Đang bật' : 'Tắt (Env)'}</span>
        <span class="adm-set-sec-chip ${st.hasEmailOtp ? 'is-ok' : 'is-warn'}">OTP Quên mật khẩu Email: ${st.hasEmailOtp ? 'Sẵn sàng' : 'Chưa cấu hình'}</span>
      `;
    }
  }

  function formatDiffSummary(entry) {
    if (entry.passwordChanged) return 'Đổi mật khẩu tài khoản Quản trị viên';
    if (entry.changes && Object.keys(entry.changes).length > 0) {
      return Object.entries(entry.changes)
        .slice(0, 4)
        .map(([k, d]) => {
          const lbl = KEY_LABELS[k] || k;
          if (typeof d?.from === 'object' || typeof d?.to === 'object') {
            return `${lbl}: đã cập nhật`;
          }
          return `${lbl}: ${d?.from ?? 'trống'} → ${d?.to ?? 'trống'}`;
        })
        .join(' • ');
    }
    const keys = (entry.keysUpdated || []).slice(0, 4).map((k) => KEY_LABELS[k] || k);
    return keys.length ? `Cập nhật: ${keys.join(', ')}` : 'Cập nhật cấu hình hệ thống';
  }

  function renderHistory() {
    const list = state.history || [];
    const recentEl = document.getElementById('admSetOverviewRecent');
    const fullEl = document.getElementById('admSetHistoryList');
    const renderItems = (items) => {
      if (!items.length) return '<p class="adm-set-empty-muted">Chưa có lịch sử thay đổi cấu hình nào.</p>';
      return items
        .map(
          (item) => `
            <div class="adm-set-hist-item">
              <div class="adm-set-hist-top">
                <strong>${esc(item.adminName || 'Quản Trị Viên')}</strong>
                <span class="adm-set-hist-time">${esc(fmtTimeShort(item.createdAt))}</span>
              </div>
              <div class="adm-set-hist-diff">${esc(formatDiffSummary(item))}</div>
            </div>
          `
        )
        .join('');
    };
    if (recentEl) recentEl.innerHTML = renderItems(list.slice(0, 4));
    if (fullEl) fullEl.innerHTML = renderItems(list);
  }

  async function fetchSettingsHistory() {
    if (typeof window.apiFetch !== 'function') return;
    try {
      const res = await window.apiFetch('/api/admin/settings/history?limit=25', { silentConnectionNotice: true });
      if (Array.isArray(res?.history)) {
        state.history = res.history;
        renderHistory();
        renderOverview();
      }
    } catch {
      /* non-fatal */
    }
  }

  function updateSaveBar() {
    const bar = document.getElementById('admSetGroupSaveBar');
    const statusEl = document.getElementById('admSetSaveStatus');
    const saveBtn = document.getElementById('admSetGroupSaveBtn');
    const discardBtn = document.getElementById('admSetDiscardBtn');
    if (!bar || !statusEl || !saveBtn || !discardBtn) return;

    const g = state.activeGroup;
    const hideBar = g === 'overview' || (g === 'leaderboard' && state.activeLbSubtab === 'loyalty_v2');
    bar.classList.toggle('hidden', hideBar);
    if (hideBar) return;

    const { diffs } = computeGroupDiff(g);
    const isDirty = diffs.length > 0;
    if (isDirty) state.dirtyGroups.add(g);
    else state.dirtyGroups.delete(g);

    bar.classList.toggle('is-dirty', isDirty);
    if (state.saving) {
      statusEl.textContent = 'Đang lưu cấu hình lên hệ thống...';
      saveBtn.disabled = true;
      discardBtn.disabled = true;
    } else if (isDirty) {
      statusEl.textContent = `Đang chỉnh sửa • ${diffs.length} thay đổi chưa lưu`;
      saveBtn.disabled = false;
      discardBtn.disabled = false;
    } else {
      statusEl.textContent = 'Đã đồng bộ • Chưa có thay đổi mới';
      saveBtn.disabled = true;
      discardBtn.disabled = true;
    }

    renderOverview();
  }

  function applyGroupSnapshotToDom(groupId) {
    if (!state.snapshot) return;
    const s = state.snapshot;
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v;
    };
    const setChk = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.checked = Boolean(v);
    };

    if (groupId === 'cashback') {
      setVal('admTaxDeductPercent', s.taxDeductPercent ?? 10);
      setVal('admCashbackPercent', s.cashbackPercent ?? 70);
      setVal('admReferralBounty', s.referralBountyAmount ?? 10000);
    } else if (groupId === 'vip') {
      setChk('admVipTiersEnabled', s.vipTiersEnabled !== false);
      setChk('admPersonalBoostFeatureEnabled', s.personalBoostFeatureEnabled !== false);
      if (typeof window.renderAdminVipTiersTable === 'function') {
        window.renderAdminVipTiersTable(s.vipTiers || []);
      }
    } else if (groupId === 'wallet') {
      setVal('admMinWithdraw', s.minWithdrawAmount ?? 50000);
    } else if (groupId === 'leaderboard') {
      const sea = s.leaderboardSeason || {};
      const rew = s.leaderboardRewards || {};
      setVal('admLbSeasonMode', sea.mode || 'all_time');
      setVal('admLbSeasonName', sea.seasonName || '');
      setChk('admLbShowAllTimeTab', sea.showAllTimeTab !== false);
      setChk('admLbRewardsEnabled', Boolean(rew.enabled));
      setVal('admLbRewardType', rew.rewardType || 'cashback_boost');
      setVal('admLbRewardsMinSpend', rew.minSpend ?? 500000);
      setVal('admLbRewardsBoostDays', rew.boostDays ?? 7);
      setVal('admLbRewardsBudgetLimit', rew.budgetLimit ?? 100000);
      setVal('admLbRewardVal1', rew.ranks?.top1?.value ?? 3);
      setVal('admLbRewardVal2', rew.ranks?.top2?.value ?? 2);
      setVal('admLbRewardVal3', rew.ranks?.top3?.value ?? 1);
      setVal('admLbRewardBadge1', rew.ranks?.top1?.badge || 'Quán Quân Kỳ');
      setVal('admLbRewardBadge2', rew.ranks?.top2?.badge || 'Á Quân Kỳ');
      setVal('admLbRewardBadge3', rew.ranks?.top3?.badge || 'Top 3 Kỳ');
      setVal('admLbRewardTop1', rew.top1 || '');
      setVal('admLbRewardTop2', rew.top2 || '');
      setVal('admLbRewardTop3', rew.top3 || '');
    } else if (groupId === 'ui_community') {
      setVal('admSiteName', s.siteName || 'LiLa');
      setVal('admSupportZalo', s.supportZalo || '');
      setVal('admZaloGroupUrl', s.zaloGroupUrl || '');
      setChk('admZaloWidgetEnabled', s.zaloWidgetEnabled !== false);
    } else if (groupId === 'integrations') {
      setVal('admShopeeMode', s.shopeeMode || 'an_redir');
      setVal('admShopeeAffiliateId', s.shopeeAffiliateId || '');
      setVal('admShopeeAppId', s.shopeeAppId || '');
      setVal('admShopeeAppSecret', s.shopeeAppSecret || '');
      setVal('admAddlivetagApiKey', s.addlivetagApiKey || '');
      setVal('admTiktokMode', s.tiktokMode || 'deeplink');
      setVal('admTiktokDeepLink', s.tiktokDeepLinkTemplate || '');
      setVal('admTiktokAppKey', s.tiktokAppKey || '');
      setVal('admTiktokAppSecret', s.tiktokAppSecret || '');
      setVal('admTiktokAccessToken', s.tiktokAccessToken || '');
      setVal('admAccesstradeApiKey', s.accesstradeApiKey || '');
      setVal('admShortener', s.shortenerProvider || 'none');
      setVal('admResendApiKey', s.resendApiKey || '');
      setVal('admMailFrom', s.mailFrom || '');
    } else if (groupId === 'security') {
      setVal('admCurrentPass', '');
      setVal('admNewPass', '');
    }
    updateConditionalFields();
    state.dirtyGroups.delete(groupId);
    updateSaveBar();
  }

  async function navigateToGroup(nextGroup, { skipGuard = false, focusInputId = '' } = {}) {
    const hub = getHub();
    if (!hub) return;
    if (!skipGuard && state.activeGroup !== 'overview' && state.activeGroup !== nextGroup && state.dirtyGroups.has(state.activeGroup)) {
      const ok = typeof window.askUserConfirm === 'function'
        ? await window.askUserConfirm(
            'Bạn có thay đổi chưa lưu ở nhóm hiện tại. Nếu chuyển sang mục khác, các chỉnh sửa chưa lưu sẽ bị hủy.',
            'Chưa lưu thay đổi',
            { okText: 'Hủy thay đổi & Chuyển', cancelText: 'Ở lại', variant: 'warning' }
          )
        : true;
      if (!ok) return;
      applyGroupSnapshotToDom(state.activeGroup);
    }

    state.activeGroup = nextGroup;
    hub.setAttribute('data-active-group', nextGroup);
    hub.setAttribute('data-mobile-view', nextGroup === 'overview' ? 'overview' : 'detail');

    const titleEl = document.getElementById('admSetMobileTitle');
    const meta = getGroupMeta(nextGroup);
    if (titleEl) titleEl.textContent = meta ? meta.title : 'Tổng quan cấu hình';

    document.querySelectorAll('#admSetNav .adm-set-nav-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-set-nav') === nextGroup);
    });
    document.querySelectorAll('#admSettingsHub .adm-set-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.getAttribute('data-set-panel') === nextGroup);
    });

    if (nextGroup === 'security' && state.history.length === 0) {
      fetchSettingsHistory();
    }

    updateConditionalFields();
    updateSaveBar();

    if (focusInputId) {
      setTimeout(() => {
        const target = document.getElementById(focusInputId);
        const wrap = target?.closest('.form-group, .admin-highlight-box, .adm-set-vip-table-wrap') || target;
        if (wrap) {
          wrap.scrollIntoView({ behavior: 'smooth', block: 'center' });
          wrap.classList.remove('adm-set-highlight');
          void wrap.offsetWidth;
          wrap.classList.add('adm-set-highlight');
          setTimeout(() => wrap.classList.remove('adm-set-highlight'), 1800);
        }
        target?.focus?.({ preventScroll: true });
      }, 60);
    }
  }

  async function saveActiveGroup() {
    const g = state.activeGroup;
    if (g === 'overview' || state.saving) return;

    const { curr, diffs } = computeGroupDiff(g);
    if (diffs.length === 0) {
      window.showToast?.('Chưa có thay đổi nào để lưu.');
      return;
    }

    if (g === 'security') {
      if (curr.newAdminPassword && !curr.currentPassword) {
        window.showToast?.('Vui lòng nhập Mật khẩu Admin hiện tại để đổi mật khẩu mới!');
        document.getElementById('admCurrentPass')?.focus?.();
        return;
      }
      if (curr.newAdminPassword && curr.newAdminPassword.length < 6) {
        window.showToast?.('Mật khẩu Admin mới phải có ít nhất 6 ký tự.');
        document.getElementById('admNewPass')?.focus?.();
        return;
      }
    }

    const needsConfirm = diffs.some((d) => {
      const reg = REGISTRY.find((r) => r.key === d.key || d.key.startsWith(`${r.key}.`));
      return Boolean(reg?.requiresConfirm || d.key === 'vipTiers' || d.key === 'leaderboardRewards');
    });

    if (needsConfirm && typeof window.askUserConfirm === 'function') {
      const lines = diffs
        .slice(0, 6)
        .map((d) => {
          const reg = REGISTRY.find((r) => r.key === d.key);
          const lbl = KEY_LABELS[d.key] || d.key;
          if (reg?.sensitive) return `• ${lbl}: Cập nhật khóa bảo mật mới`;
          if (typeof d.from === 'object' || typeof d.to === 'object') return `• ${lbl}: Đã thay đổi cấu trúc/giá trị`;
          return `• ${lbl}: ${d.from ?? '(trống)'} → ${d.to ?? '(trống)'}`;
        })
        .join('\n');
      const ok = await window.askUserConfirm(
        `Các thay đổi sau có ảnh hưởng tới tài chính, hoa hồng hoặc bảo mật (chỉ áp dụng cho phát sinh mới, không hồi tố đơn cũ):\n\n${lines}`,
        `Xác nhận lưu "${getGroupMeta(g)?.title || 'Cấu hình'}"`,
        { okText: 'Xác nhận áp dụng', cancelText: 'Kiểm tra lại', variant: 'warning' }
      );
      if (!ok) return;
    }

    const payload = {
      ...curr,
      expectedSettingsVersion: state.settingsVersion
    };

    state.saving = true;
    updateSaveBar();
    try {
      const res = await window.apiFetch('/api/admin/settings', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (res?.settingsVersion) {
        state.settingsVersion = Number(res.settingsVersion);
      }
      if (g === 'security') {
        const cp = document.getElementById('admCurrentPass');
        const np = document.getElementById('admNewPass');
        if (cp) cp.value = '';
        if (np) np.value = '';
      }
      state.dirtyGroups.delete(g);
      window.showToast?.(`Đã lưu cấu hình "${getGroupMeta(g)?.title || ''}" thành công!`);
      if (typeof window.initPublicConfig === 'function') {
        await window.initPublicConfig();
      }
      const activePublicConfig = window.lilaPublicConfig || window.publicConfig;
      if (typeof window.applyZaloWidget === 'function' && activePublicConfig) {
        window.applyZaloWidget(activePublicConfig);
      }
      if (typeof window.loadAdminDashboard === 'function') {
        await window.loadAdminDashboard();
      }
      await fetchSettingsHistory();
    } catch (err) {
      window.showToast?.(err?.message || 'Không thể lưu cấu hình.');
    } finally {
      state.saving = false;
      updateSaveBar();
    }
  }

  function renderSearchResults(rawQuery) {
    const box = document.getElementById('admSetSearchResults');
    const clearBtn = document.getElementById('admSetSearchClear');
    if (!box) return;
    const q = foldVi(rawQuery);
    if (clearBtn) clearBtn.classList.toggle('hidden', !q);
    if (!q) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    const matches = REGISTRY.filter((item) => {
      const g = getGroupMeta(item.groupId);
      const hay = foldVi(`${item.label} ${item.keywords} ${g?.title || ''} ${g?.desc || ''}`);
      return hay.includes(q);
    }).slice(0, 8);

    if (matches.length === 0) {
      box.innerHTML = '<div class="adm-set-sr-empty">Không tìm thấy cấu hình phù hợp.</div>';
    } else {
      box.innerHTML = matches
        .map((m) => {
          const g = getGroupMeta(m.groupId);
          return `
            <button type="button" class="adm-set-sr-item" data-sr-group="${m.groupId}" data-sr-input="${m.inputId}" role="option">
              <strong>${esc(m.label)}</strong>
              <span>${esc(g?.title || '')}</span>
            </button>
          `;
        })
        .join('');
    }
    box.classList.remove('hidden');
  }

  function bindEvents() {
    if (state.initialized) return;
    const hub = getHub();
    if (!hub) return;
    state.initialized = true;

    hub.addEventListener('click', (e) => {
      const navBtn = e.target.closest('[data-set-nav]');
      if (navBtn) {
        navigateToGroup(navBtn.getAttribute('data-set-nav'));
        return;
      }
      const jumpBtn = e.target.closest('[data-set-jump]');
      if (jumpBtn) {
        navigateToGroup(jumpBtn.getAttribute('data-set-jump'));
        return;
      }
      const srItem = e.target.closest('[data-sr-group]');
      if (srItem) {
        const gId = srItem.getAttribute('data-sr-group');
        const inId = srItem.getAttribute('data-sr-input');
        const searchIn = document.getElementById('admSetSearchInput');
        if (searchIn) searchIn.value = '';
        renderSearchResults('');
        if (gId === 'leaderboard') {
          setLbSubtab('display');
        }
        navigateToGroup(gId, { focusInputId: inId });
        return;
      }
      const subBtn = e.target.closest('[data-lb-subtab]');
      if (subBtn) {
        setLbSubtab(subBtn.getAttribute('data-lb-subtab'));
        return;
      }
      if (e.target.closest('#admSetMobileBackBtn')) {
        navigateToGroup('overview');
        return;
      }
      if (e.target.closest('#admSetGroupSaveBtn')) {
        saveActiveGroup();
        return;
      }
      if (e.target.closest('#admSetDiscardBtn')) {
        applyGroupSnapshotToDom(state.activeGroup);
        window.showToast?.('Đã khôi phục giá trị trước khi chỉnh sửa.');
        return;
      }
      if (e.target.closest('#admSetRefreshHistoryBtn')) {
        fetchSettingsHistory();
        return;
      }
      if (e.target.closest('#admSetSearchClear')) {
        const searchIn = document.getElementById('admSetSearchInput');
        if (searchIn) {
          searchIn.value = '';
          searchIn.focus();
        }
        renderSearchResults('');
      }
    });

    const onFieldMutate = (e) => {
      if (e.target.id === 'admSetSearchInput') return;
      if (e.target.closest('#admLoyaltyV2Mount')) return;
      if (e.target.id === 'admShopeeMode' || e.target.id === 'admTiktokMode' || e.target.id === 'admLbRewardsEnabled') {
        updateConditionalFields();
      }
      if (state.activeGroup !== 'overview') {
        updateSaveBar();
      }
    };
    hub.addEventListener('input', onFieldMutate);
    hub.addEventListener('change', onFieldMutate);

    const searchIn = document.getElementById('admSetSearchInput');
    if (searchIn) {
      searchIn.addEventListener('input', () => renderSearchResults(searchIn.value));
      searchIn.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          searchIn.value = '';
          renderSearchResults('');
        }
      });
    }

    document.addEventListener('click', (e) => {
      if (!e.target.closest('.adm-set-search-wrap')) {
        document.getElementById('admSetSearchResults')?.classList.add('hidden');
      }
    });

    // Preset buttons inside Leaderboard should mark group dirty immediately
    ['admLbPresetZeroCostBtn', 'admLbPresetWalletBtn'].forEach((id) => {
      document.getElementById(id)?.addEventListener('click', () => {
        setTimeout(() => updateSaveBar(), 20);
      });
    });
  }

  function setLbSubtab(sub) {
    state.activeLbSubtab = sub === 'loyalty_v2' ? 'loyalty_v2' : 'display';
    document.querySelectorAll('[data-lb-subtab]').forEach((b) => {
      const active = b.getAttribute('data-lb-subtab') === state.activeLbSubtab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('[data-lb-subpane]').forEach((p) => {
      p.classList.toggle('active', p.getAttribute('data-lb-subpane') === state.activeLbSubtab);
    });
    updateSaveBar();
  }

  function sync(settings) {
    bindEvents();
    state.snapshot = JSON.parse(JSON.stringify(settings || {}));
    state.settingsVersion = Number(settings?.settingsVersion || state.settingsVersion || 1);
    updateConditionalFields();
    renderOverview();
    updateSaveBar();
    if (state.history.length === 0) {
      fetchSettingsHistory();
    }
  }

  window.AdminSettingsHub = {
    sync,
    navigateToGroup,
    saveActiveGroup,
    isDirty: () => state.dirtyGroups.size > 0,
    getRegistry: () => REGISTRY.slice(),
    getGroups: () => GROUPS.slice()
  };

  bindEvents();
  if (window.currentAdminSettings) {
    sync(window.currentAdminSettings);
  }
})();
