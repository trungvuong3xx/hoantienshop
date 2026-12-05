/* global apiFetch, askUserConfirm, showToast */
/**
 * LiLa Loyalty & Leaderboard Reward Manager V2 (Stages 1, 2 & 3).
 * Strictly aligned with the 5 approved reward types:
 *   badge | avatar_frame | wallet_bonus | cashback_boost (capped) | perk
 */
(() => {
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  const fmtVnd = (n) => `${Math.round(Number(n || 0)).toLocaleString('vi-VN')}đ`;

  const REWARD_TYPE_OPTIONS = [
    { val: 'wallet_bonus', label: 'Tiền ví (VNĐ)' },
    { val: 'cashback_boost', label: '+% Cashback (có trần)' },
    { val: 'avatar_frame', label: 'Khung Avatar (0đ)' },
    { val: 'badge', label: 'Huy hiệu kỳ (0đ)' },
    { val: 'perk', label: 'Quyền lợi đặc biệt (0đ)' }
  ];

  const FRAME_OPTIONS = [
    { val: 'gold', label: 'Khung Vàng' },
    { val: 'silver', label: 'Khung Bạc' },
    { val: 'bronze', label: 'Khung Đồng' },
    { val: 'top10', label: 'Khung Top 10' }
  ];

  const PERK_OPTIONS = [
    { val: 'fast_withdraw', label: 'Ưu tiên duyệt rút nhanh' },
    { val: 'lb_highlight', label: 'Nổi bật trên BXH' }
  ];

  const CAMPAIGN_OPTIONS = [
    { val: 'none', label: 'Không chạy chiến dịch đặc biệt' },
    { val: 'double_11', label: 'Siêu Sale 11.11' },
    { val: 'double_12', label: 'Siêu Sale 12.12' },
    { val: 'tet', label: 'Chiến dịch Tết Nguyên Đán' },
    { val: 'custom', label: 'Chiến dịch tùy chỉnh' }
  ];

  let latestBannerCtx = { lbData: null, activeTab: 'spend' };

  // ================= 1. USER COSMETICS, REWARDS SHEET, HALL OF FAME & ACCOUNT CARD =================
  function getAvatarFrameClass(cosmetics) {
    const code = cosmetics?.frame?.code;
    if (code === 'gold' || code === 'silver' || code === 'bronze' || code === 'top10') {
      return `lila-frame-${code}`;
    }
    return '';
  }

  function hasActivePerk(cosmetics, perkCode) {
    return Boolean(Array.isArray(cosmetics?.perks) && cosmetics.perks.some((p) => p?.code === perkCode));
  }

  function daysLeftLabel(expiresAt) {
    if (!expiresAt) return '';
    const diffMs = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(diffMs) || diffMs <= 0) return 'Sắp hết hạn';
    const d = Math.ceil(diffMs / 86400000);
    return `Còn ${d} ngày`;
  }

  function renderLoyaltyBoardRewardsBanner(lbData, activeTab = 'spend') {
    const mount = document.getElementById('lbV2RewardsStrip');
    if (!mount) return;
    latestBannerCtx = { lbData, activeTab };

    const boardType = activeTab === 'cashback' ? 'cashback' : 'spend';
    const boardCfg = lbData?.configV2?.boards?.[boardType];
    if (!boardCfg || !boardCfg.enabled || !Array.isArray(boardCfg.tiers) || !boardCfg.tiers.length) {
      mount.innerHTML = '';
      mount.classList.add('hidden');
      return;
    }

    const minText =
      boardType === 'cashback'
        ? `Hoàn duyệt từ ${fmtVnd(boardCfg.minCashback)}`
        : `Chi tiêu duyệt từ ${fmtVnd(boardCfg.minSpend)}`;
    const maxRank = boardCfg.tiers.reduce((m, t) => Math.max(m, Number(t.rankTo || 0)), 0);

    const campaignRibbon =
      boardCfg.campaignTag && boardCfg.campaignTag !== 'none'
        ? `<div class="lb-v2-campaign-ribbon">🔥 ${esc(boardCfg.campaignBannerText || 'Chiến dịch Cao Điểm — Mở rộng quà tặng mùa giải!')}</div>`
        : '';

    // Motivational callout for ranks 4-10 or outside Top 10
    const myRank = boardType === 'cashback' ? lbData?.myRankCashback : lbData?.myRankSpend;
    const list = boardType === 'cashback' ? lbData?.topByCashback || [] : lbData?.topBySpend || [];
    let motivationHtml = '';
    if (myRank && myRank.rank >= 4 && myRank.rank <= maxRank) {
      const top3Item = list[2];
      const top3Val = top3Item ? Number(boardType === 'cashback' ? top3Item.totalCashback : top3Item.totalSpend) : null;
      const myVal = Number(boardType === 'cashback' ? myRank.totalCashback : myRank.totalSpend);
      const gapTop3 = top3Val !== null && Number.isFinite(top3Val) && top3Val > myVal ? top3Val - myVal : 0;
      motivationHtml = `<div class="lb-v2-motive-bar">🎯 Bạn đang trong vùng nhận quà <strong>Top ${maxRank}</strong>${gapTop3 > 0 ? ` — Còn <strong>${fmtVnd(gapTop3)}</strong> để vào Top 3!` : '!'}</div>`;
    } else if ((!myRank || myRank.rank > maxRank) && list.length > 0) {
      const targetIdx = Math.min(maxRank, list.length) - 1;
      const targetItem = list[targetIdx];
      const targetVal = targetItem && !targetItem.amountHidden
        ? Number(boardType === 'cashback' ? targetItem.totalCashback : targetItem.totalSpend)
        : null;
      const myVal = myRank ? Number(boardType === 'cashback' ? myRank.totalCashback : myRank.totalSpend) : 0;
      const gapGoal = targetVal !== null && targetVal > myVal ? targetVal - myVal : 0;
      motivationHtml = `<div class="lb-v2-motive-bar">✨ Mục tiêu gần: ${gapGoal > 0 ? `Còn <strong>${fmtVnd(gapGoal)}</strong> để lọt <strong>Top ${maxRank}</strong> nhận quà mùa giải!` : `Lọt <strong>Top ${maxRank}</strong> để nhận quà mùa giải kỳ này!`}</div>`;
    }

    const tierChips = boardCfg.tiers
      .slice(0, 5)
      .map((t) => {
        const rankLabel = t.rankFrom === t.rankTo ? `Top ${t.rankFrom}` : `Top ${t.rankFrom}–${t.rankTo}`;
        const rewardText = (t.rewards || []).map((r) => r.label).join(' + ');
        return `
          <div class="lb-v2-tier-chip">
            <span class="lb-v2-tier-rank">${esc(rankLabel)}</span>
            <span class="lb-v2-tier-desc">${esc(rewardText)}</span>
          </div>
        `;
      })
      .join('');

    mount.innerHTML = `
      <div class="lb-v2-rewards-card">
        ${campaignRibbon}
        <div class="lb-v2-rewards-head">
          <div>
            <strong>🎁 Giải thưởng kỳ này (Top 1–${maxRank})</strong>
            <span class="lb-v2-rewards-cond">Điều kiện: ${esc(minText)} • Tối thiểu ${Number(boardCfg.minApprovedOrders || 1)} đơn duyệt</span>
          </div>
          <div class="lb-v2-head-actions">
            <button type="button" class="lb-v2-mini-btn" data-loy-open="rules">Thể lệ</button>
            <button type="button" class="lb-v2-mini-btn" data-loy-open="seasons">Lịch sử mùa</button>
          </div>
        </div>
        ${motivationHtml}
        <div class="lb-v2-tiers-list">${tierChips}</div>
      </div>
    `;
    mount.classList.remove('hidden');
  }

  function ensureUserLoyaltyModal() {
    let modal = document.getElementById('loyUserSheetModal');
    if (modal) return modal;
    modal = document.createElement('div');
    modal.id = 'loyUserSheetModal';
    modal.className = 'modal-backdrop hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = `
      <div class="modal-box loy-user-sheet-card">
        <div class="loy-sheet-head">
          <h3 id="loyUserSheetTitle">Giải thưởng mùa giải</h3>
          <button type="button" class="loy-sheet-close" id="loyUserSheetClose" aria-label="Đóng">✕</button>
        </div>
        <div id="loyUserSheetBody" class="loy-sheet-body"></div>
      </div>
    `;
    document.body.appendChild(modal);
    modal.addEventListener('click', (e) => {
      if (e.target === modal || e.target.closest('#loyUserSheetClose')) {
        modal.classList.add('hidden');
      }
    });
    return modal;
  }

  function openRewardsRulesSheet() {
    const modal = ensureUserLoyaltyModal();
    const titleEl = document.getElementById('loyUserSheetTitle');
    const bodyEl = document.getElementById('loyUserSheetBody');
    const boardType = latestBannerCtx.activeTab === 'cashback' ? 'cashback' : 'spend';
    const boardCfg = latestBannerCtx.lbData?.configV2?.boards?.[boardType];
    const limitOneCash = latestBannerCtx.lbData?.configV2?.limitOneCashPerSeason !== false;

    if (titleEl) {
      titleEl.textContent = `🎁 Giải thưởng & Thể lệ — ${boardType === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'}`;
    }
    if (!boardCfg) {
      bodyEl.innerHTML = '<p class="adm-an-muted">Chưa có thông tin mùa giải.</p>';
      modal.classList.remove('hidden');
      return;
    }

    const tiersHtml = (boardCfg.tiers || [])
      .map((t) => {
        const rankLbl = t.rankFrom === t.rankTo ? `Hạng #${t.rankFrom}` : `Hạng #${t.rankFrom} – #${t.rankTo}`;
        const items = (t.rewards || []).map((r) => `<li>${esc(r.label)}</li>`).join('');
        return `
          <div class="loy-sheet-tier">
            <strong>${esc(rankLbl)}</strong>
            <ul>${items}</ul>
          </div>
        `;
      })
      .join('');

    const sideBadges = [];
    if (boardCfg.enableRookieBonus !== false) sideBadges.push('🌟 Tân binh Top 10 (lần đầu lọt Top 10)');
    if (boardCfg.enableClimberBonus !== false) sideBadges.push('🚀 Bứt phá mùa giải (tăng hạng nhiều nhất)');
    if (boardCfg.enableStreakBadge !== false) sideBadges.push('🔥 Chuỗi giữ hạng Top 10 liên tiếp');

    bodyEl.innerHTML = `
      <div class="loy-sheet-section">
        <h4>Cơ cấu giải thưởng</h4>
        ${tiersHtml}
      </div>
      ${sideBadges.length ? `<div class="loy-sheet-section"><h4>Huy hiệu vinh danh thêm (0đ)</h4><ul class="loy-sheet-rules">${sideBadges.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></div>` : ''}
      <div class="loy-sheet-section">
        <h4>Điều kiện &amp; Quy tắc công bằng</h4>
        <ul class="loy-sheet-rules">
          <li>Chỉ tính đơn hàng đã duyệt (<code>approved</code>) và không bị thu hồi trong kỳ theo giờ Việt Nam (UTC+7).</li>
          <li>Điều kiện tối thiểu bảng này: ${boardType === 'cashback' ? `Tiền hoàn duyệt từ <strong>${fmtVnd(boardCfg.minCashback)}</strong>` : `Chi tiêu duyệt từ <strong>${fmtVnd(boardCfg.minSpend)}</strong>`} và tối thiểu <strong>${Number(boardCfg.minApprovedOrders || 1)} đơn duyệt</strong>.</li>
          <li>Quy tắc đồng hạng: So sánh thành tích chính → thành tích phụ → số đơn duyệt → người đạt mốc sớm hơn.</li>
          ${limitOneCash ? '<li>Nếu đạt giải tiền mặt ở cả 2 bảng trong cùng 1 kỳ: nhận đủ Khung/Huy hiệu của cả 2 bảng và nhận 1 giải tiền mặt có giá trị cao hơn.</li>' : ''}
        </ul>
      </div>
    `;
    modal.classList.remove('hidden');
  }

  async function openSeasonHistorySheet() {
    const modal = ensureUserLoyaltyModal();
    const titleEl = document.getElementById('loyUserSheetTitle');
    const bodyEl = document.getElementById('loyUserSheetBody');
    if (titleEl) titleEl.textContent = '🏆 Lịch sử Mùa giải & Phần thưởng của bạn';
    bodyEl.innerHTML = '<p class="adm-an-muted">Đang tải dữ liệu mùa giải...</p>';
    modal.classList.remove('hidden');

    try {
      const [hofRes, myRes] = await Promise.all([
        apiFetch('/api/leaderboard/seasons?limit=10', { silentConnectionNotice: true }),
        apiFetch('/api/leaderboard/my-history?limit=15', { silentConnectionNotice: true }).catch(() => null)
      ]);

      const myRewards = myRes?.rewards || [];
      const myHtml = myRes
        ? `
          <div class="loy-sheet-section">
            <h4>Phần thưởng bạn đã nhận</h4>
            ${
              myRewards.length
                ? myRewards
                    .map(
                      (r) => `
                  <div class="loy-my-rw-row">
                    <div>
                      <strong>${esc(r.rewardLabel)}</strong>
                      <div class="adm-an-cell-sub">${esc(r.boardLabel)} • Kỳ ${esc(r.seasonKey)} • Top #${r.rank}</div>
                    </div>
                    <span class="loy-st is-${esc(r.status)}">${r.status === 'revoked' ? 'Đã thu hồi' : 'Đã nhận'}</span>
                  </div>
                `
                    )
                    .join('')
                : '<p class="adm-an-muted">Bạn chưa có phần thưởng mùa giải nào. Đua Top kỳ này để ghi danh nhé!</p>'
            }
          </div>
        `
        : '';

      const seasons = hofRes?.seasons || [];
      const hofHtml = `
        <div class="loy-sheet-section">
          <h4>Bảng Vàng các mùa đã chốt</h4>
          ${
            seasons.length
              ? seasons
                  .map(
                    (s) => `
                <div class="loy-hof-card">
                  <div class="loy-hof-head">
                    <strong>${esc(s.boardLabel)} — ${esc(s.seasonKey)}</strong>
                    <span class="adm-an-cell-sub">${s.winnersCount} người nhận giải</span>
                  </div>
                  <div class="loy-hof-top3">
                    ${(s.top3 || [])
                      .map(
                        (w) => `
                      <span class="loy-hof-pill">#${w.rank} ${esc(w.name)} (${fmtVnd(s.boardType === 'cashback' ? w.totalCashback : w.totalSpend)})</span>
                    `
                      )
                      .join('')}
                  </div>
                </div>
              `
                  )
                  .join('')
              : '<p class="adm-an-muted">Chưa có mùa giải nào hoàn tất chốt thưởng.</p>'
          }
        </div>
      `;

      bodyEl.innerHTML = `${myHtml}${hofHtml}`;
    } catch {
      bodyEl.innerHTML = '<p class="adm-an-muted">Không thể tải lịch sử mùa giải lúc này.</p>';
    }
  }

  function renderAccountLoyaltyCard(user) {
    const mount = document.getElementById('accountLoyaltyCard');
    if (!mount) return;
    const c = user?.activeCosmetics;
    if (!c) {
      mount.innerHTML = '';
      mount.classList.add('hidden');
      return;
    }

    const pills = [];
    if (c.frame?.label) pills.push(`<span class="loy-cos-pill is-frame">🖼️ ${esc(c.frame.label)} <small>${daysLeftLabel(c.frame.expiresAt)}</small></span>`);
    if (c.badge?.label) pills.push(`<span class="loy-cos-pill is-badge">🏅 ${esc(c.badge.label)}</span>`);
    if (c.streak?.label) pills.push(`<span class="loy-cos-pill is-streak">${esc(c.streak.label)}</span>`);
    (c.specialBadges || []).forEach((sb) => {
      if (sb?.label) pills.push(`<span class="loy-cos-pill is-badge">${esc(sb.label)}</span>`);
    });
    (c.perks || []).forEach((pk) => {
      if (pk?.label) pills.push(`<span class="loy-cos-pill is-perk">⚡ ${esc(pk.label)} <small>${daysLeftLabel(pk.expiresAt)}</small></span>`);
    });

    const boost = c.activeBoost;
    let boostHtml = '';
    if (boost && Number(boost.percent) > 0 && Number(boost.maxCapVnd) > 0) {
      const used = Math.max(0, Number(boost.usedAmountVnd || 0));
      const cap = Math.max(1, Number(boost.maxCapVnd || 1));
      const pct = Math.min(100, Math.round((used / cap) * 100));
      boostHtml = `
        <div class="loy-acc-boost">
          <div class="loy-acc-boost-head">
            <strong>🚀 Đang kích hoạt +${Number(boost.percent)}% Hoàn tiền</strong>
            <span>${daysLeftLabel(boost.expiresAt)}</span>
          </div>
          <div class="loy-acc-boost-sub">Đã dùng ${fmtVnd(used)} / Trần tối đa ${fmtVnd(cap)}</div>
          <div class="loy-budget-track"><div class="loy-budget-fill" style="width:${pct}%;background:#10b981;"></div></div>
        </div>
      `;
    }

    if (!pills.length && !boostHtml) {
      mount.innerHTML = '';
      mount.classList.add('hidden');
      return;
    }

    mount.innerHTML = `
      <div class="loy-acc-card">
        <div class="loy-acc-head">
          <strong>🏆 Quyền lợi &amp; Danh hiệu BXH đang hoạt động</strong>
          <button type="button" class="lb-v2-mini-btn" data-loy-open="seasons">Lịch sử</button>
        </div>
        ${pills.length ? `<div class="loy-acc-pills">${pills.join('')}</div>` : ''}
        ${boostHtml}
      </div>
    `;
    mount.classList.remove('hidden');
  }

  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-loy-open]');
    if (!trigger) return;
    const target = trigger.getAttribute('data-loy-open');
    if (target === 'rules') openRewardsRulesSheet();
    else if (target === 'seasons') void openSeasonHistorySheet();
  });

  window.getAvatarFrameClass = getAvatarFrameClass;
  window.hasActivePerk = hasActivePerk;
  window.renderLoyaltyBoardRewardsBanner = renderLoyaltyBoardRewardsBanner;
  window.renderAccountLoyaltyCard = renderAccountLoyaltyCard;

  // ================= 2. ADMIN LOYALTY & LEADERBOARD REWARD MANAGER V2 =================
  const adminMount = document.getElementById('admLoyaltyV2Mount');
  if (!adminMount) return;

  let state = {
    activeSubTab: 'spend', // 'spend' | 'cashback' | 'history' | 'roi'
    configV2: null,
    presets: [],
    preview: null,
    history: null,
    roi: null,
    loading: false
  };

  function calcBudget(boardCfg) {
    let fixedCash = 0;
    let boostCap = 0;
    for (const t of boardCfg?.tiers || []) {
      const slots = Math.max(0, Number(t.rankTo || t.rankFrom) - Number(t.rankFrom || 1) + 1);
      for (const r of t.rewards || []) {
        if (r.type === 'wallet_bonus') fixedCash += slots * Math.max(0, Number(r.value || 0));
        if (r.type === 'cashback_boost') boostCap += slots * Math.max(0, Number(r.maxCapVnd || 0));
      }
    }
    const total = fixedCash + boostCap;
    const limit = Math.max(0, Number(boardCfg?.budgetLimit || 0));
    const pct = total === 0 ? 0 : limit === 0 ? 999 : Math.round((total / limit) * 100);
    const level = total === 0 ? 'safe' : limit === 0 || pct > 100 ? 'exceeded' : pct >= 90 ? 'warning' : pct >= 70 ? 'notice' : 'safe';
    return { fixedCash, boostCap, total, limit, pct, level };
  }

  async function loadAdminConfigV2() {
    if (state.loading) return;
    state.loading = true;
    try {
      const data = await apiFetch('/api/admin/leaderboard/config-v2', { silentConnectionNotice: true });
      if (data?.ok) {
        state.configV2 = data.configV2;
        state.presets = data.presets || [];
        renderAdminManager();
      }
    } catch {
      /* non-fatal */
    } finally {
      state.loading = false;
    }
  }

  async function loadAdminHistory() {
    try {
      const data = await apiFetch('/api/admin/leaderboard/seasons/history?limit=25', { silentConnectionNotice: true });
      if (data?.ok) {
        state.history = data;
        renderAdminManager();
      }
    } catch {
      showToast('Không thể tải lịch sử chốt thưởng.');
    }
  }

  async function loadAdminRoi() {
    try {
      const data = await apiFetch('/api/admin/leaderboard/roi?limit=12', { silentConnectionNotice: true });
      if (data?.ok) {
        state.roi = data;
        renderAdminManager();
      }
    } catch {
      showToast('Không thể tải báo cáo ROI mùa giải.');
    }
  }

  function renderRewardRowEditor(tierIdx, rwIdx, rw) {
    const typeOpts = REWARD_TYPE_OPTIONS.map(
      (o) => `<option value="${o.val}"${rw.type === o.val ? ' selected' : ''}>${esc(o.label)}</option>`
    ).join('');

    let extraInputs = '';
    if (rw.type === 'wallet_bonus') {
      extraInputs = `<input type="number" class="loy-in loy-rw-val" data-ti="${tierIdx}" data-ri="${rwIdx}" min="0" step="5000" value="${Number(rw.value || 0)}" placeholder="VNĐ" title="Số tiền thưởng (VNĐ)" />`;
    } else if (rw.type === 'cashback_boost') {
      extraInputs = `
        <input type="number" class="loy-in loy-rw-val" data-ti="${tierIdx}" data-ri="${rwIdx}" min="1" max="10" value="${Number(rw.value || 2)}" placeholder="+%" title="Cộng thêm %" style="width:64px" />
        <input type="number" class="loy-in loy-rw-cap" data-ti="${tierIdx}" data-ri="${rwIdx}" min="5000" step="5000" value="${Number(rw.maxCapVnd || 20000)}" placeholder="Trần VNĐ" title="Trần chi phí tối đa / người (VNĐ)" style="width:104px" />
        <input type="number" class="loy-in loy-rw-days" data-ti="${tierIdx}" data-ri="${rwIdx}" min="1" max="90" value="${Number(rw.days || 7)}" placeholder="Ngày" title="Số ngày hiệu lực" style="width:62px" />
      `;
    } else if (rw.type === 'avatar_frame') {
      extraInputs = `
        <select class="loy-in loy-rw-code" data-ti="${tierIdx}" data-ri="${rwIdx}">
          ${FRAME_OPTIONS.map((f) => `<option value="${f.val}"${rw.code === f.val ? ' selected' : ''}>${esc(f.label)}</option>`).join('')}
        </select>
        <input type="number" class="loy-in loy-rw-days" data-ti="${tierIdx}" data-ri="${rwIdx}" min="1" max="90" value="${Number(rw.days || 30)}" placeholder="Ngày" style="width:64px" />
      `;
    } else if (rw.type === 'perk') {
      extraInputs = `
        <select class="loy-in loy-rw-code" data-ti="${tierIdx}" data-ri="${rwIdx}">
          ${PERK_OPTIONS.map((p) => `<option value="${p.val}"${rw.code === p.val ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}
        </select>
        <input type="number" class="loy-in loy-rw-days" data-ti="${tierIdx}" data-ri="${rwIdx}" min="1" max="90" value="${Number(rw.days || 30)}" placeholder="Ngày" style="width:64px" />
      `;
    } else {
      extraInputs = `
        <input type="text" class="loy-in loy-rw-label" data-ti="${tierIdx}" data-ri="${rwIdx}" maxlength="50" value="${esc(rw.label || 'Huy hiệu Mùa Giải')}" placeholder="Tên huy hiệu" />
        <input type="number" class="loy-in loy-rw-days" data-ti="${tierIdx}" data-ri="${rwIdx}" min="1" max="90" value="${Number(rw.days || 30)}" placeholder="Ngày" style="width:64px" />
      `;
    }

    return `
      <div class="loy-rw-line">
        <select class="loy-in loy-rw-type" data-ti="${tierIdx}" data-ri="${rwIdx}">${typeOpts}</select>
        ${extraInputs}
        <button type="button" class="loy-del-btn loy-del-rw" data-ti="${tierIdx}" data-ri="${rwIdx}" title="Xóa phần thưởng">✕</button>
      </div>
    `;
  }

  function renderPreviewPanel() {
    const p = state.preview;
    if (!p) return '';
    const rows = (p.candidates || [])
      .map((c) => {
        const riskBadge =
          c.risk.level === 'high'
            ? '<span class="loy-risk is-high">Rủi ro cao</span>'
            : c.risk.level === 'medium'
              ? '<span class="loy-risk is-med">Cần kiểm tra</span>'
              : '<span class="loy-risk is-low">An toàn</span>';
        const rwList = (c.rewards || [])
          .map((r) => (r.skippedCrossBoard ? `<del>${esc(r.label)}</del>` : esc(r.label)))
          .join(' • ');
        return `
          <tr>
            <td data-label="Chọn"><input type="checkbox" class="loy-preview-chk" data-uid="${esc(c.userId)}" ${c.eligible && c.risk.level !== 'high' ? 'checked' : ''} ${c.eligible ? '' : 'disabled'} /></td>
            <td data-label="Hạng"><strong>#${c.rank}</strong></td>
            <td data-label="Thành viên">
              <strong>${esc(c.name)}</strong> <span class="adm-an-cell-sub">(${esc(c.code)})</span>
              ${c.ineligibleReasons.length ? `<div class="loy-warn-txt">${esc(c.ineligibleReasons.join(' • '))}</div>` : ''}
              ${c.risk.flags.length ? `<div class="loy-warn-txt">${esc(c.risk.flags.join(' • '))}</div>` : ''}
            </td>
            <td data-label="Thành tích">${fmtVnd(p.boardType === 'cashback' ? c.totalCashback : c.totalSpend)} <span class="adm-an-cell-sub">(${c.approvedOrderCount} đơn)</span></td>
            <td data-label="Rủi ro">${riskBadge}</td>
            <td data-label="Phần thưởng">${rwList}</td>
          </tr>
        `;
      })
      .join('');

    const specialHtml = (p.specialAwards || []).length
      ? `
        <div class="loy-special-box">
          <strong>🌟 Giải phụ 0đ &amp; Chuỗi giữ hạng dự kiến:</strong>
          <div class="loy-acc-pills" style="margin-top:6px;">
            ${p.specialAwards.map((sa) => `<span class="loy-cos-pill is-badge">${esc(sa.label)} — ${esc(sa.name)} (#${sa.rank})</span>`).join('')}
          </div>
        </div>
      `
      : '';

    return `
      <div class="loy-preview-box">
        <div class="loy-preview-head">
          <div>
            <strong>📋 Xem trước Chốt thưởng: ${esc(p.boardLabel)} — Kỳ ${esc(p.seasonKey)}</strong>
            <div class="adm-an-cell-sub">Tiền mặt: <strong>${fmtVnd(p.projectedCash)}</strong> • Trần +% Boost: <strong>${fmtVnd(p.projectedBoostCap)}</strong> • Tổng tối đa: <strong>${fmtVnd(p.totalProjectedCost)}</strong> / Ngân sách ${fmtVnd(p.budgetLimit)}</div>
          </div>
          <button type="button" class="btn btn-ghost btn-xs" id="loyClosePreviewBtn">Đóng</button>
        </div>
        ${p.alreadySettled ? '<div class="loy-alert is-exceeded">Kỳ này đã được chốt thưởng trước đó (khóa chống trả trùng).</div>' : ''}
        ${p.pendingReviewSnapshot ? '<div class="loy-alert is-notice">Snapshot kỳ này đã được Cron đóng tự động ở trạng thái Chờ duyệt.</div>' : ''}
        ${p.exceedsBudget ? '<div class="loy-alert is-exceeded">Cảnh báo: Tổng chi phí vượt ngân sách trần! Hãy bỏ chọn bớt hoặc tăng trần ngân sách.</div>' : ''}
        <div class="table-responsive">
          <table class="data-table admin-data-table">
            <thead><tr><th>Chọn</th><th>Hạng</th><th>Thành viên</th><th>Thành tích</th><th>Rủi ro</th><th>Phần thưởng</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" class="text-center">Chưa có ứng viên nào trong kỳ này.</td></tr>'}</tbody>
          </table>
        </div>
        ${specialHtml}
        <div style="display:flex;gap:8px;margin-top:10px;justify-content:flex-end;">
          <button type="button" class="btn btn-primary btn-sm" id="loyConfirmSettleBtn" ${p.alreadySettled || p.exceedsBudget ? 'disabled' : ''}>Xác nhận Duyệt &amp; Trao thưởng</button>
        </div>
      </div>
    `;
  }

  function renderHistoryTab() {
    const h = state.history;
    if (!h) return '<p class="adm-an-muted">Đang tải lịch sử mùa giải...</p>';
    const snapRows = (h.snapshots || [])
      .map(
        (s) => `
        <tr>
          <td data-label="Mã kỳ"><strong>${esc(s.seasonKey)}</strong></td>
          <td data-label="Bảng">${s.boardType === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'}</td>
          <td data-label="Trạng thái"><span class="loy-st is-${s.status === 'pending_review' ? 'pending' : 'granted'}">${s.status === 'pending_review' ? 'Chờ duyệt' : 'Đã chốt'}</span></td>
          <td data-label="Số giải">${s.winnersCount} người</td>
          <td data-label="Chi phí">${fmtVnd(s.totalCashVnd)} / Trần +%: ${fmtVnd(s.totalBoostCapVnd)}</td>
          <td data-label="Người chốt">${esc(s.settledBy)} • ${s.settledAt ? new Date(s.settledAt).toLocaleString('vi-VN') : ''}</td>
        </tr>
      `
      )
      .join('');
    const rwRows = (h.rewards || [])
      .map(
        (r) => `
        <tr>
          <td data-label="Kỳ / Hạng"><strong>${esc(r.seasonKey)}</strong> (#${r.rank})</td>
          <td data-label="Thành viên">${esc(r.userName)} <span class="adm-an-cell-sub">(${esc(r.userCode)})</span></td>
          <td data-label="Phần thưởng">${esc(r.rewardLabel)}${r.rewardType === 'cashback_boost' ? ` <span class="adm-an-cell-sub">(đã dùng ${fmtVnd(r.usedAmountVnd)}/${fmtVnd(r.maxCapVnd)})</span>` : ''}</td>
          <td data-label="Trạng thái"><span class="loy-st is-${esc(r.status)}">${r.status === 'revoked' ? 'Đã thu hồi' : 'Đã trao'}</span></td>
          <td data-label="Thao tác">
            ${
              r.status === 'granted'
                ? `<button type="button" class="btn btn-danger-soft btn-xs loy-revoke-btn" data-rid="${esc(r.id)}">Thu hồi</button>`
                : `<span class="adm-an-cell-sub">${esc(r.revokeReason || '—')}</span>`
            }
          </td>
        </tr>
      `
      )
      .join('');

    return `
      <div class="loy-history-wrap">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
          <h4 style="margin:0;">Snapshot các mùa giải</h4>
          <button type="button" class="btn btn-outline btn-xs" id="loyAutoSnapBtn">Đóng Snapshot kỳ trước (Chờ duyệt)</button>
        </div>
        <div class="table-responsive">
          <table class="data-table admin-data-table">
            <thead><tr><th>Mã kỳ</th><th>Bảng</th><th>Trạng thái</th><th>Số giải</th><th>Chi phí</th><th>Người chốt</th></tr></thead>
            <tbody>${snapRows || '<tr><td colspan="6" class="text-center">Chưa có mùa giải nào được chốt.</td></tr>'}</tbody>
          </table>
        </div>
        <h4 style="margin-top:14px;">Sổ cái Phần thưởng (Reward Ledger)</h4>
        <div class="table-responsive">
          <table class="data-table admin-data-table">
            <thead><tr><th>Kỳ / Hạng</th><th>Thành viên</th><th>Phần thưởng</th><th>Trạng thái</th><th>Thao tác</th></tr></thead>
            <tbody>${rwRows || '<tr><td colspan="5" class="text-center">Chưa có giao dịch thưởng nào.</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderRoiTab() {
    const r = state.roi;
    if (!r) return '<p class="adm-an-muted">Đang tính toán báo cáo ROI mùa giải...</p>';
    const s = r.summary || {};
    const statusCls = s.overallStatus === 'high' ? 'is-exceeded' : s.overallStatus === 'watch' ? 'is-notice' : 'is-safe';
    const rows = (r.seasons || [])
      .map(
        (x) => `
        <tr>
          <td data-label="Mùa / Bảng"><strong>${esc(x.seasonKey)}</strong><div class="adm-an-cell-sub">${esc(x.boardLabel)}</div></td>
          <td data-label="GMV & Đơn">${fmtVnd(x.gmvVnd)}<div class="adm-an-cell-sub">${x.approvedOrdersCount} đơn • ${x.activeBuyersCount} user</div></td>
          <td data-label="Hoa hồng ròng"><strong>${fmtVnd(x.netLiLaRevenueVnd)}</strong></td>
          <td data-label="Thực chi thưởng">${fmtVnd(x.totalRewardCostVnd)}<div class="adm-an-cell-sub">Ví: ${fmtVnd(x.cashPaidVnd)} • Boost: ${fmtVnd(x.boostUsedVnd)}</div></td>
          <td data-label="CP / Ròng"><span class="loy-st is-${x.roiStatus === 'high' ? 'revoked' : x.roiStatus === 'watch' ? 'pending' : 'granted'}">${x.costToRevenuePct}%</span></td>
          <td data-label="Quay lại">${x.retentionPct !== null ? `${x.retentionPct}%` : '—'}</td>
        </tr>
      `
      )
      .join('');

    return `
      <div class="loy-roi-wrap">
        <div class="loy-roi-kpis">
          <div class="loy-roi-kpi"><span>Số mùa đã chốt</span><strong>${Number(s.settledSeasonsCount || 0)}</strong></div>
          <div class="loy-roi-kpi"><span>Tổng chi thưởng thực tế</span><strong>${fmtVnd(s.totalRewardCostVnd)}</strong></div>
          <div class="loy-roi-kpi"><span>Hoa hồng ròng LiLa</span><strong>${fmtVnd(s.totalNetRevenueVnd)}</strong></div>
          <div class="loy-roi-kpi ${statusCls}"><span>Tỷ lệ Chi / Ròng (Mục tiêu ≤ 20%)</span><strong>${Number(s.overallCostToRevenuePct || 0)}%</strong></div>
        </div>
        <div class="table-responsive" style="margin-top:10px;">
          <table class="data-table admin-data-table">
            <thead><tr><th>Mùa / Bảng</th><th>GMV &amp; Đơn</th><th>Hoa hồng ròng</th><th>Thực chi thưởng</th><th>CP / Ròng</th><th>Quay lại</th></tr></thead>
            <tbody>${rows || '<tr><td colspan="6" class="text-center">Chưa có dữ liệu ROI mùa giải đã chốt.</td></tr>'}</tbody>
          </table>
        </div>
      </div>
    `;
  }

  function renderAdminManager() {
    if (!state.configV2) {
      adminMount.innerHTML = '<p class="adm-an-muted">Đang tải cấu hình Loyalty V2...</p>';
      return;
    }

    const tabsHtml = `
      <div class="loy-tabs">
        <button type="button" class="loy-tab${state.activeSubTab === 'spend' ? ' active' : ''}" data-loy-tab="spend">🏆 Đại Gia LiLa</button>
        <button type="button" class="loy-tab${state.activeSubTab === 'cashback' ? ' active' : ''}" data-loy-tab="cashback">💎 Vua Hoàn Tiền</button>
        <button type="button" class="loy-tab${state.activeSubTab === 'history' ? ' active' : ''}" data-loy-tab="history">📜 Lịch sử &amp; Thu hồi</button>
        <button type="button" class="loy-tab${state.activeSubTab === 'roi' ? ' active' : ''}" data-loy-tab="roi">📊 Báo cáo ROI</button>
      </div>
    `;

    if (state.activeSubTab === 'history') {
      adminMount.innerHTML = `${tabsHtml}${renderHistoryTab()}`;
      return;
    }
    if (state.activeSubTab === 'roi') {
      adminMount.innerHTML = `${tabsHtml}${renderRoiTab()}`;
      return;
    }

    const boardKey = state.activeSubTab;
    const b = state.configV2.boards[boardKey];
    const budget = calcBudget(b);
    const barPct = Math.min(100, budget.pct === 999 ? 100 : budget.pct);
    const budgetMsg =
      budget.level === 'exceeded'
        ? `Vượt ngân sách trần (${fmtVnd(budget.total)} > ${fmtVnd(budget.limit)}) — không thể lưu!`
        : budget.level === 'warning'
          ? `Sát trần ngân sách (${budget.pct}%)`
          : budget.level === 'notice'
            ? `Đang dùng ${budget.pct}% ngân sách`
            : `An toàn (${budget.pct}% ngân sách • Tiền mặt: ${fmtVnd(budget.fixedCash)} • Trần +%: ${fmtVnd(budget.boostCap)})`;

    const presetBtns = (state.presets || [])
      .map(
        (pr) =>
          `<button type="button" class="btn btn-outline btn-xs loy-preset-btn" data-preset="${esc(pr.id)}" title="${esc(pr.desc)}">${esc(pr.name)}</button>`
      )
      .join('');

    const tiersHtml = (b.tiers || [])
      .map(
        (t, ti) => `
        <div class="loy-tier-card">
          <div class="loy-tier-head">
            <div class="loy-rank-range">
              <span>Từ Top</span>
              <input type="number" class="loy-in loy-rank-from" data-ti="${ti}" min="1" max="50" value="${t.rankFrom}" style="width:56px" />
              <span>đến</span>
              <input type="number" class="loy-in loy-rank-to" data-ti="${ti}" min="1" max="50" value="${t.rankTo}" style="width:56px" />
            </div>
            <div style="display:flex;gap:6px;">
              ${(t.rewards || []).length < 3 ? `<button type="button" class="btn btn-ghost btn-xs loy-add-rw" data-ti="${ti}">+ Quà</button>` : ''}
              <button type="button" class="btn btn-danger-soft btn-xs loy-del-tier" data-ti="${ti}">Xóa hạng</button>
            </div>
          </div>
          <div class="loy-rw-list">
            ${(t.rewards || []).map((rw, ri) => renderRewardRowEditor(ti, ri, rw)).join('')}
          </div>
        </div>
      `
      )
      .join('');

    adminMount.innerHTML = `
      ${tabsHtml}
      <div class="loy-board-pane">
        <div class="loy-presets-bar">
          <span class="adm-an-cell-sub">Áp dụng nhanh mẫu:</span>
          ${presetBtns}
        </div>
        <div class="loy-grid-3">
          <label class="loy-chk-label">
            <input type="checkbox" id="loyBoardEnabled" ${b.enabled ? 'checked' : ''} />
            <span>Bật trao thưởng cho bảng <strong>${boardKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'}</strong></span>
          </label>
          <label class="loy-chk-label">
            <input type="checkbox" id="loyLimitOneCash" ${state.configV2.limitOneCashPerSeason ? 'checked' : ''} />
            <span>Thắng cả 2 bảng chỉ nhận 1 giải tiền mặt cao hơn</span>
          </label>
        </div>
        <div class="loy-grid-3">
          <div class="form-group" style="margin:0">
            <label>Chu kỳ trao thưởng bảng này</label>
            <select id="loyPeriodMode" class="loy-in">
              <option value="weekly"${b.periodMode === 'weekly' ? ' selected' : ''}>Theo Tuần (Thứ 2 → CN)</option>
              <option value="monthly"${b.periodMode === 'monthly' ? ' selected' : ''}>Theo Tháng (01 → Cuối tháng)</option>
              <option value="yearly"${b.periodMode === 'yearly' ? ' selected' : ''}>Theo Năm</option>
              <option value="off"${b.periodMode === 'off' ? ' selected' : ''}>Tắt trao thưởng (Chỉ danh dự)</option>
            </select>
          </div>
          <div class="form-group" style="margin:0">
            <label>${boardKey === 'cashback' ? 'Tiền hoàn duyệt tối thiểu (VNĐ)' : 'Chi tiêu duyệt tối thiểu (VNĐ)'}</label>
            <input type="number" id="loyMinMetric" class="loy-in" min="0" step="10000" value="${boardKey === 'cashback' ? b.minCashback : b.minSpend}" />
          </div>
          <div class="form-group" style="margin:0">
            <label>Số đơn duyệt tối thiểu</label>
            <input type="number" id="loyMinOrders" class="loy-in" min="1" max="50" value="${b.minApprovedOrders}" />
          </div>
          <div class="form-group" style="margin:0">
            <label>Ngân sách trần / kỳ (VNĐ)</label>
            <input type="number" id="loyBudgetLimit" class="loy-in" min="0" step="10000" value="${b.budgetLimit}" />
          </div>
          <div class="form-group" style="margin:0">
            <label>Chiến dịch mùa cao điểm (11.11 / 12.12 / Tết)</label>
            <select id="loyCampaignTag" class="loy-in">
              ${CAMPAIGN_OPTIONS.map((co) => `<option value="${co.val}"${(b.campaignTag || 'none') === co.val ? ' selected' : ''}>${esc(co.label)}</option>`).join('')}
            </select>
          </div>
          <div class="form-group" style="margin:0">
            <label>Thông điệp Banner chiến dịch</label>
            <input type="text" id="loyCampaignBanner" class="loy-in" maxlength="96" value="${esc(b.campaignBannerText || '')}" placeholder="VD: Siêu sự kiện 12.12 — Mở rộng tới Top 20!" />
          </div>
        </div>
        <div class="loy-grid-3" style="margin-top:2px;">
          <label class="loy-chk-label"><input type="checkbox" id="loyRookieBonus" ${b.enableRookieBonus !== false ? 'checked' : ''} /><span>Tặng huy hiệu 0đ "🌟 Tân binh Top 10"</span></label>
          <label class="loy-chk-label"><input type="checkbox" id="loyClimberBonus" ${b.enableClimberBonus !== false ? 'checked' : ''} /><span>Tặng huy hiệu 0đ "🚀 Bứt phá mùa giải"</span></label>
          <label class="loy-chk-label"><input type="checkbox" id="loyStreakBadge" ${b.enableStreakBadge !== false ? 'checked' : ''} /><span>Gắn huy hiệu "🔥 Chuỗi giữ hạng Top 10"</span></label>
        </div>

        <div class="loy-budget-box is-${budget.level}">
          <div class="loy-budget-head">
            <strong>Dự toán chi phí tối đa: ${fmtVnd(budget.total)} / ${fmtVnd(budget.limit)}</strong>
            <span>${esc(budgetMsg)}</span>
          </div>
          <div class="loy-budget-track"><div class="loy-budget-fill" style="width:${barPct}%"></div></div>
        </div>

        <div class="loy-tiers-wrap">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
            <strong>Cấu hình Hạng &amp; Phần thưởng kết hợp (Hỗ trợ Top 1–20 • 5 loại chính thức)</strong>
            <button type="button" class="btn btn-outline btn-xs" id="loyAddTierBtn">+ Thêm dải hạng</button>
          </div>
          ${tiersHtml}
        </div>

        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;">
          <button type="button" class="btn btn-primary btn-sm" id="loySaveConfigBtn" ${b.enabled && budget.level === 'exceeded' ? 'disabled' : ''}>Lưu cấu hình 2 bảng</button>
          <button type="button" class="btn btn-outline btn-sm" id="loyPreviewSettleBtn">Xem trước &amp; Chốt thưởng ${boardKey === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'}</button>
        </div>

        ${renderPreviewPanel()}
      </div>
    `;
    if (typeof window !== 'undefined' && typeof window.enhanceAppSelects === 'function') {
      window.enhanceAppSelects(adminMount);
    }
  }

  adminMount.addEventListener('click', async (e) => {
    const tabBtn = e.target.closest('[data-loy-tab]');
    if (tabBtn) {
      state.activeSubTab = tabBtn.getAttribute('data-loy-tab');
      state.preview = null;
      if (state.activeSubTab === 'history') {
        await loadAdminHistory();
      } else if (state.activeSubTab === 'roi') {
        await loadAdminRoi();
      } else {
        renderAdminManager();
      }
      return;
    }

    if (e.target.closest('#loyAutoSnapBtn')) {
      try {
        const res = await apiFetch('/api/admin/leaderboard/seasons/auto-snapshot', { method: 'POST' });
        const createdCount = (res?.created || []).length;
        showToast(createdCount > 0 ? `Đã tạo ${createdCount} Snapshot chờ duyệt cho kỳ trước.` : 'Kỳ trước đã có Snapshot hoặc chưa bật chu kỳ tuần/tháng.');
        await loadAdminHistory();
      } catch (err) {
        showToast(err?.message || 'Không thể chạy đóng Snapshot tự động.');
      }
      return;
    }

    const presetBtn = e.target.closest('.loy-preset-btn');
    if (presetBtn && state.configV2) {
      const pid = presetBtn.getAttribute('data-preset');
      const preset = state.presets.find((p) => p.id === pid);
      if (preset) {
        const b = state.configV2.boards[state.activeSubTab];
        b.enabled = true;
        b.periodMode = preset.periodMode;
        b.budgetLimit = preset.budgetLimit;
        b.minSpend = preset.minSpend;
        b.minCashback = preset.minCashback;
        b.minApprovedOrders = preset.minApprovedOrders;
        b.campaignTag = preset.campaignTag || 'none';
        b.campaignBannerText = preset.campaignBannerText || '';
        b.tiers = JSON.parse(JSON.stringify(preset.tiers));
        renderAdminManager();
        showToast(`Đã áp dụng ${preset.name}. Bấm "Lưu cấu hình 2 bảng" để lưu.`);
      }
      return;
    }

    if (e.target.closest('#loyAddTierBtn') && state.configV2) {
      const b = state.configV2.boards[state.activeSubTab];
      const nextFrom = b.tiers.reduce((m, t) => Math.max(m, t.rankTo), 0) + 1;
      b.tiers.push({
        rankFrom: nextFrom,
        rankTo: Math.min(20, nextFrom + 2),
        rewards: [{ type: 'badge', code: `top_${nextFrom}`, days: 30, label: `Huy hiệu Top ${nextFrom}` }]
      });
      renderAdminManager();
      return;
    }

    const delTierBtn = e.target.closest('.loy-del-tier');
    if (delTierBtn && state.configV2) {
      const ti = Number(delTierBtn.getAttribute('data-ti'));
      state.configV2.boards[state.activeSubTab].tiers.splice(ti, 1);
      renderAdminManager();
      return;
    }

    const addRwBtn = e.target.closest('.loy-add-rw');
    if (addRwBtn && state.configV2) {
      const ti = Number(addRwBtn.getAttribute('data-ti'));
      const tier = state.configV2.boards[state.activeSubTab].tiers[ti];
      if (tier && tier.rewards.length < 3) {
        tier.rewards.push({ type: 'badge', code: 'season_badge', days: 30, label: 'Huy hiệu Mùa Giải' });
        renderAdminManager();
      }
      return;
    }

    const delRwBtn = e.target.closest('.loy-del-rw');
    if (delRwBtn && state.configV2) {
      const ti = Number(delRwBtn.getAttribute('data-ti'));
      const ri = Number(delRwBtn.getAttribute('data-ri'));
      const tier = state.configV2.boards[state.activeSubTab].tiers[ti];
      if (tier && tier.rewards.length > 1) {
        tier.rewards.splice(ri, 1);
        renderAdminManager();
      }
      return;
    }

    if (e.target.closest('#loySaveConfigBtn') && state.configV2) {
      try {
        const res = await apiFetch('/api/admin/leaderboard/config-v2', {
          method: 'POST',
          body: JSON.stringify({ configV2: state.configV2 })
        });
        if (res?.ok) {
          state.configV2 = res.configV2;
          renderAdminManager();
          showToast('Đã lưu cấu hình thưởng 2 bảng thành công!');
        }
      } catch (err) {
        showToast(err?.message || 'Không thể lưu cấu hình thưởng.');
      }
      return;
    }

    if (e.target.closest('#loyPreviewSettleBtn') && state.configV2) {
      try {
        const res = await apiFetch('/api/admin/leaderboard/seasons/preview', {
          method: 'POST',
          body: JSON.stringify({ boardType: state.activeSubTab })
        });
        if (res?.ok) {
          state.preview = res.preview;
          renderAdminManager();
        }
      } catch (err) {
        showToast(err?.message || 'Không thể xem trước chốt thưởng.');
      }
      return;
    }

    if (e.target.closest('#loyClosePreviewBtn')) {
      state.preview = null;
      renderAdminManager();
      return;
    }

    if (e.target.closest('#loyConfirmSettleBtn') && state.preview) {
      const excludedUserIds = [];
      adminMount.querySelectorAll('.loy-preview-chk').forEach((chk) => {
        if (!chk.checked && !chk.disabled) excludedUserIds.push(chk.getAttribute('data-uid'));
      });
      const confirmed = typeof askUserConfirm === 'function'
        ? await askUserConfirm(
            'Hệ thống sẽ đóng băng Snapshot mùa giải và trao thưởng cho các thành viên đã chọn. Thao tác tài chính này được ghi vào Sổ cái thưởng.',
            `Xác nhận chốt thưởng ${state.preview.boardLabel} (${state.preview.seasonKey})`,
            { okText: 'Xác nhận trao thưởng', variant: 'success' }
          )
        : false;
      if (!confirmed) return;

      try {
        const res = await apiFetch('/api/admin/leaderboard/seasons/settle', {
          method: 'POST',
          body: JSON.stringify({ boardType: state.activeSubTab, excludedUserIds })
        });
        if (res?.ok) {
          state.preview = null;
          showToast(`Đã chốt mùa ${res.snapshot.seasonKey} thành công (${res.snapshot.winnersCount} thành viên nhận thưởng)!`);
          renderAdminManager();
        }
      } catch (err) {
        showToast(err?.message || 'Không thể chốt thưởng.');
      }
      return;
    }

    const revokeBtn = e.target.closest('.loy-revoke-btn');
    if (revokeBtn) {
      const rid = revokeBtn.getAttribute('data-rid');
      const confirmed = typeof askUserConfirm === 'function'
        ? await askUserConfirm(
            'Nếu là thưởng tiền ví, hệ thống sẽ ghi bút toán bù trừ âm vào sổ cái (không xóa lịch sử) và gỡ khung/huy hiệu còn hạn.',
            'Thu hồi phần thưởng BXH?',
            { okText: 'Xác nhận thu hồi', variant: 'danger' }
          )
        : false;
      if (!confirmed) return;
      try {
        await apiFetch(`/api/admin/leaderboard/rewards/${encodeURIComponent(rid)}/revoke`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Admin thu hồi sau kiểm duyệt' })
        });
        showToast('Đã thu hồi phần thưởng và ghi nhận sổ cái.');
        await loadAdminHistory();
      } catch (err) {
        showToast(err?.message || 'Không thể thu hồi phần thưởng.');
      }
    }
  });

  adminMount.addEventListener('change', (e) => {
    if (!state.configV2 || state.activeSubTab === 'history' || state.activeSubTab === 'roi') return;
    const b = state.configV2.boards[state.activeSubTab];
    const t = e.target;

    if (t.id === 'loyBoardEnabled') b.enabled = t.checked;
    else if (t.id === 'loyLimitOneCash') state.configV2.limitOneCashPerSeason = t.checked;
    else if (t.id === 'loyPeriodMode') b.periodMode = t.value;
    else if (t.id === 'loyCampaignTag') b.campaignTag = t.value;
    else if (t.id === 'loyCampaignBanner') b.campaignBannerText = String(t.value || '').trim().slice(0, 96);
    else if (t.id === 'loyRookieBonus') b.enableRookieBonus = t.checked;
    else if (t.id === 'loyClimberBonus') b.enableClimberBonus = t.checked;
    else if (t.id === 'loyStreakBadge') b.enableStreakBadge = t.checked;
    else if (t.id === 'loyMinMetric') {
      const v = Math.max(0, Math.round(Number(t.value || 0)));
      if (state.activeSubTab === 'cashback') b.minCashback = v;
      else b.minSpend = v;
    } else if (t.id === 'loyMinOrders') b.minApprovedOrders = Math.max(1, Math.round(Number(t.value || 1)));
    else if (t.id === 'loyBudgetLimit') b.budgetLimit = Math.max(0, Math.round(Number(t.value || 0)));
    else if (t.classList.contains('loy-rank-from')) {
      const ti = Number(t.getAttribute('data-ti'));
      b.tiers[ti].rankFrom = Math.max(1, Math.round(Number(t.value || 1)));
      if (b.tiers[ti].rankTo < b.tiers[ti].rankFrom) b.tiers[ti].rankTo = b.tiers[ti].rankFrom;
    } else if (t.classList.contains('loy-rank-to')) {
      const ti = Number(t.getAttribute('data-ti'));
      b.tiers[ti].rankTo = Math.max(b.tiers[ti].rankFrom, Math.round(Number(t.value || b.tiers[ti].rankFrom)));
    } else if (t.classList.contains('loy-rw-type')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      const newType = t.value;
      const defaults = {
        wallet_bonus: { type: 'wallet_bonus', value: 20000, label: 'Thưởng 20.000đ' },
        cashback_boost: { type: 'cashback_boost', value: 2, maxCapVnd: 20000, days: 7, label: '+2% hoàn tiền (7 ngày, trần 20k)' },
        avatar_frame: { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng (30 ngày)' },
        badge: { type: 'badge', code: 'season_badge', days: 30, label: 'Huy hiệu Mùa Giải' },
        perk: { type: 'perk', code: 'fast_withdraw', days: 30, label: 'Ưu tiên duyệt rút nhanh' }
      };
      b.tiers[ti].rewards[ri] = defaults[newType] || defaults.badge;
    } else if (t.classList.contains('loy-rw-val')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      const rw = b.tiers[ti].rewards[ri];
      rw.value = Math.max(0, Math.round(Number(t.value || 0)));
      if (rw.type === 'wallet_bonus') rw.label = `Thưởng ${fmtVnd(rw.value)}`;
      if (rw.type === 'cashback_boost') rw.label = `+${rw.value}% hoàn tiền (${rw.days || 7} ngày, trần ${Math.round((rw.maxCapVnd || 20000) / 1000)}k)`;
    } else if (t.classList.contains('loy-rw-cap')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      const rw = b.tiers[ti].rewards[ri];
      rw.maxCapVnd = Math.max(5000, Math.round(Number(t.value || 20000)));
      rw.label = `+${rw.value || 2}% hoàn tiền (${rw.days || 7} ngày, trần ${Math.round(rw.maxCapVnd / 1000)}k)`;
    } else if (t.classList.contains('loy-rw-days')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      b.tiers[ti].rewards[ri].days = Math.max(1, Math.min(90, Math.round(Number(t.value || 30))));
    } else if (t.classList.contains('loy-rw-code')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      const rw = b.tiers[ti].rewards[ri];
      rw.code = t.value;
      const lbl = t.options?.[t.selectedIndex]?.textContent || t.value;
      rw.label = lbl;
    } else if (t.classList.contains('loy-rw-label')) {
      const ti = Number(t.getAttribute('data-ti'));
      const ri = Number(t.getAttribute('data-ri'));
      b.tiers[ti].rewards[ri].label = String(t.value || '').trim().slice(0, 60);
    }

    renderAdminManager();
  });

  window.loadAdminLoyaltyConfigV2 = loadAdminConfigV2;
})();
