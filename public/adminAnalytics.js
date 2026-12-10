/* global apiFetch, fetchRawWithAuthRetry, authToken, escapeHtml, showToast, openUserManageModal, latestAdminUsers, fmtDateTime, fmtVnd, currentUser */
// ================= ADMIN LILA ANALYTICS DASHBOARD (P0 + P1 + Stage 3) =================
(() => {
  const rangeGroup = document.getElementById('admAnRangeGroup');
  const sourceFilterEl = document.getElementById('admAnSourceFilter');
  const deviceFilterEl = document.getElementById('admAnDeviceFilter');
  const refreshBtn = document.getElementById('admAnRefreshBtn');
  const errorBarEl = document.getElementById('admAnErrorBar');
  const errorTextEl = document.getElementById('admAnErrorText');
  const retryBtn = document.getElementById('admAnRetryBtn');
  const memberSearchEl = document.getElementById('admAnMemberSearch');
  const memberSortEl = document.getElementById('admAnMemberSort');
  const prodPlatEl = document.getElementById('admAnProdPlatform');
  const membersBody = document.getElementById('admAnMembersBody');
  const membersPrevBtn = document.getElementById('admAnMembersPrev');
  const membersNextBtn = document.getElementById('admAnMembersNext');
  const membersPageInfoEl = document.getElementById('admAnMembersPageInfo');
  const productsBody = document.getElementById('admAnProductsBody');
  const sourcesStrip = document.getElementById('admAnSourcesStrip');
  const modalEl = document.getElementById('admAnMemberModal');
  const modalCloseBtn = document.getElementById('admAnModalCloseBtn');
  const modalTitleEl = document.getElementById('admAnModalTitle');
  const modalSubEl = document.getElementById('admAnModalSub');
  const timelinePlatEl = document.getElementById('admAnTimelinePlat');
  const timelineBody = document.getElementById('admAnTimelineBody');
  const timelinePrevBtn = document.getElementById('admAnTimelinePrev');
  const timelineNextBtn = document.getElementById('admAnTimelineNext');
  const timelinePageInfoEl = document.getElementById('admAnTimelinePageInfo');
  const trendChartEl = document.getElementById('admAnTrendChart');
  const rtSummaryEl = document.getElementById('admAnRealtimeSummary');
  const rtFilterEl = document.getElementById('admAnRealtimeFilter');
  const rtSessionsEl = document.getElementById('admAnRealtimeSessions');
  const rtClicksEl = document.getElementById('admAnRealtimeClicks');
  const funnelBodyEl = document.getElementById('admAnFunnelBody');
  const attrFunnelGridEl = document.getElementById('admAnAttrFunnelGrid');
  const diagInputEl = document.getElementById('admClickDiagInput');
  const diagBtnEl = document.getElementById('admClickDiagBtn');
  const diagResultEl = document.getElementById('admClickDiagResult');
  const platClickDateEl = document.getElementById('admPlatClickDate');
  const platClickPlatEl = document.getElementById('admPlatClickPlatform');
  const platClickCountEl = document.getElementById('admPlatClickCount');
  const platClickNoteEl = document.getElementById('admPlatClickNote');
  const platClickSaveBtn = document.getElementById('admPlatClickSaveBtn');
  const platClickTableBody = document.getElementById('admPlatClickTableBody');
  const exportMembersBtn = document.getElementById('admAnExportMembersBtn');
  const exportProductsBtn = document.getElementById('admAnExportProductsBtn');
  if (!membersBody || !productsBody) return;

  let activeRange = '7';
  let activeSource = '';
  let activeDevice = '';
  let activeMemberId = null;
  let membersPage = 1;
  let timelinePage = 1;
  let searchDebounce = null;
  let realtimeTimer = null;
  let activeAbort = null;
  let dashboardSeq = 0;
  let membersSeq = 0;
  let timelineSeq = 0;

  const MEMBERS_PAGE_SIZE = 20;
  const TIMELINE_PAGE_SIZE = 25;

  const SOURCE_LABELS = {
    zalo: 'Zalo',
    facebook: 'Facebook',
    tiktok: 'TikTok',
    google: 'Google',
    share_link: 'Link chia sẻ',
    utm: 'Chiến dịch UTM',
    referral: 'Website khác',
    direct: 'Trực tiếp'
  };

  const SURFACE_LABELS = {
    direct_convert: 'Dán link chính',
    compare_sp_to_tt: 'So sánh SP → TT',
    compare_tt_to_sp: 'So sánh TT → SP',
    home_deal_shelf: 'Kệ Săn Deal',
    leaderboard: 'Bảng xếp hạng'
  };

  function fmtAnTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
  }

  function setText(id, val) {
    const el = document.getElementById(id);
    if (el) el.textContent = Number(val || 0).toLocaleString('vi-VN');
  }

  function showAnalyticsError(msg) {
    if (errorTextEl) errorTextEl.textContent = msg || 'Không thể tải dữ liệu Analytics. Vui lòng thử lại.';
    errorBarEl?.classList.remove('hidden');
  }

  function hideAnalyticsError() {
    errorBarEl?.classList.add('hidden');
  }

  function isAbortErr(err) {
    return err?.name === 'AbortError' || /abort/i.test(String(err?.message || ''));
  }

  function buildFilterQuery(extra = {}) {
    const p = new URLSearchParams();
    p.set('range', String(activeRange));
    if (activeSource) p.set('source', activeSource);
    if (activeDevice) p.set('device', activeDevice);
    Object.entries(extra).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
    });
    return p.toString();
  }

  function updatePager(prevBtn, nextBtn, infoEl, page, total, limit, hasMore, unitLabel) {
    const totalPages = Math.max(1, Math.ceil((total || 0) / limit));
    if (prevBtn) prevBtn.disabled = page <= 1;
    if (nextBtn) nextBtn.disabled = !hasMore;
    if (infoEl) {
      infoEl.textContent = total > 0 ? `Trang ${page} / ${totalPages} • ${total.toLocaleString('vi-VN')} ${unitLabel}` : `Trang ${page}`;
    }
  }

  async function loadOverview(signal, seq) {
    const data = await apiFetch(`/api/admin/analytics/overview?${buildFilterQuery()}`, {
      silentConnectionNotice: true,
      signal
    });
    if (seq !== dashboardSeq || !data?.ok) return;
    const k = data.kpis || {};
    const d = data.deltas || {};
    setText('anKpiVisitors', k.uniqueVisitors);
    setText('anKpiPageViews', k.pageViews);
    setText('anKpiSessions', k.sessions);
    setText('anKpiValidClicks', k.validClicks);
    setText('anKpiShopeeClicks', k.shopeeClicks);
    setText('anKpiTiktokClicks', k.tiktokClicks);
    setText('anKpiActiveMembers', k.activeMembers);
    setText('anKpiAnonVisitors', k.anonymousVisitors);

    const setDelta = (id, pct, extra = '') => {
      const el = document.getElementById(id);
      if (!el) return;
      const n = Number(pct || 0);
      const cls = n > 0 ? 'is-up' : n < 0 ? 'is-down' : 'is-flat';
      const arrow = n > 0 ? '▲' : n < 0 ? '▼' : '•';
      el.className = `adm-an-kpi-sub ${cls}`;
      el.textContent = `${arrow} ${n > 0 ? '+' : ''}${n}% kỳ trước${extra ? ` • ${extra}` : ''}`;
    };
    setDelta('anDeltaVisitors', d.uniqueVisitorsPct, `${k.newVisitors ?? 0} mới / ${k.returningVisitors ?? 0} quay lại`);
    setDelta('anDeltaPageViews', d.pageViewsPct, `${k.avgPagesPerSession ?? 0} trang/phiên`);
    setDelta('anDeltaSessions', d.sessionsPct);
    const wvParts = [];
    if (Number(k.tiktokWebViewClicks || 0) > 0) {
      wvParts.push(`TikTok WebView: ${k.tiktokWebViewClicks}/${k.tiktokClicks ?? 0}`);
    } else if (Number(k.webViewClicks || 0) > 0) {
      wvParts.push(`${k.webViewClicks} từ WebView`);
    }
    setDelta('anDeltaClicks', d.validClicksPct, wvParts.join(' • '));

    const list = data.sources || [];
    if (sourcesStrip) {
      sourcesStrip.innerHTML = list.length
        ? list
            .map(
              (s) =>
                `<button type="button" class="adm-an-source-chip${activeSource === s.source ? ' is-active' : ''}" data-an-pick-source="${escapeHtml(s.source)}"><strong>${escapeHtml(SOURCE_LABELS[s.source] || s.source)}</strong>: ${Number(s.visitors || 0)} khách • ${Number(s.clicks || 0)} click</button>`
            )
            .join('')
        : '<span class="adm-an-muted">Chưa có dữ liệu nguồn truy cập trong kỳ này.</span>';
    }

    const sourcesTableBody = document.getElementById('admAnSourcesTableBody');
    if (sourcesTableBody) {
      sourcesTableBody.innerHTML = list.length
        ? list
            .map(
              (s) => `
                <tr>
                  <td data-label="Nguồn"><strong>${escapeHtml(SOURCE_LABELS[s.source] || s.source)}</strong></td>
                  <td data-label="Visitors">${Number(s.visitors || 0).toLocaleString('vi-VN')}</td>
                  <td data-label="Phiên">${Number(s.sessions || 0).toLocaleString('vi-VN')}</td>
                  <td data-label="Click hợp lệ"><strong>${Number(s.clicks || 0).toLocaleString('vi-VN')}</strong></td>
                  <td data-label="Click / Phiên">${Number(s.clickRatePct || 0)}%</td>
                  <td data-label="Đơn khớp">${Number(s.orders || 0).toLocaleString('vi-VN')}</td>
                  <td data-label="Cashback duyệt">${fmtVnd(s.approvedCashback || 0)}</td>
                </tr>
              `
            )
            .join('')
        : '<tr><td colspan="7" class="text-center">Chưa có dữ liệu nguồn truy cập trong kỳ này.</td></tr>';
    }
  }

  async function loadMembers(signal) {
    const mySeq = ++membersSeq;
    const q = (memberSearchEl?.value || '').trim();
    const sort = memberSortEl?.value || 'clicks';
    membersBody.innerHTML = '<tr><td colspan="7" class="text-center">Đang tải danh sách thành viên...</td></tr>';
    try {
      const qs = buildFilterQuery({ sort, q, page: membersPage, limit: MEMBERS_PAGE_SIZE });
      const data = await apiFetch(`/api/admin/analytics/members?${qs}`, {
        silentConnectionNotice: true,
        signal
      });
      if (mySeq !== membersSeq) return;
      const items = data?.items || [];
      updatePager(
        membersPrevBtn,
        membersNextBtn,
        membersPageInfoEl,
        data?.page || membersPage,
        data?.total || items.length,
        MEMBERS_PAGE_SIZE,
        Boolean(data?.hasMore),
        'thành viên'
      );
      if (!items.length) {
        membersBody.innerHTML = '<tr><td colspan="7" class="text-center">Chưa có thành viên nào hoạt động trong kỳ này.</td></tr>';
        return;
      }
      membersBody.innerHTML = items
        .map((m) => {
          const srcLabel = SOURCE_LABELS[m.lastSource] || m.lastSource || 'Trực tiếp';
          return `
            <tr>
              <td data-label="Thành viên">
                <div>
                  <strong>${escapeHtml(m.name)}</strong>
                  <div class="adm-an-cell-sub">${escapeHtml(m.userCode || '')}${m.phone ? ` • ${escapeHtml(m.phone)}` : ''}</div>
                </div>
              </td>
              <td data-label="Nguồn gần nhất"><span class="adm-an-badge">${escapeHtml(srcLabel)}</span></td>
              <td data-label="Phiên">${Number(m.sessionsCount || 0)}</td>
              <td data-label="Tổng Click"><strong>${Number(m.totalClicks || 0)}</strong></td>
              <td data-label="Shopee / TikTok"><span class="adm-an-sp">${Number(m.shopeeClicks || 0)}</span> / <span class="adm-an-tt">${Number(m.tiktokClicks || 0)}</span></td>
              <td data-label="Hoạt động cuối">${escapeHtml(fmtAnTime(m.lastSeenAt))}</td>
              <td class="adm-an-card-action">
                <button type="button" class="btn btn-sm btn-secondary adm-an-view-member" data-an-uid="${escapeHtml(m.userId)}">
                  Xem timeline
                </button>
              </td>
            </tr>
          `;
        })
        .join('');

      membersBody.querySelectorAll('.adm-an-view-member').forEach((btn) => {
        btn.addEventListener('click', () => {
          const uid = btn.getAttribute('data-an-uid');
          if (uid) {
            timelinePage = 1;
            void openMemberTimeline(uid);
          }
        });
      });
    } catch (err) {
      if (isAbortErr(err) || mySeq !== membersSeq) return;
      membersBody.innerHTML = '<tr><td colspan="7" class="text-center">Lỗi tải danh sách thành viên. Bấm "Thử lại" ở trên.</td></tr>';
      showAnalyticsError('Không thể tải bảng thành viên. Vui lòng thử lại.');
    }
  }

  async function loadProducts(signal, seq) {
    const plat = prodPlatEl?.value || '';
    productsBody.innerHTML = '<tr><td colspan="6" class="text-center">Đang tải sản phẩm...</td></tr>';
    try {
      const qs = buildFilterQuery({ platform: plat, limit: 20 });
      const data = await apiFetch(`/api/admin/analytics/products?${qs}`, {
        silentConnectionNotice: true,
        signal
      });
      if (seq != null && seq !== dashboardSeq) return;
      const items = data?.items || [];
      if (!items.length) {
        productsBody.innerHTML = '<tr><td colspan="6" class="text-center">Chưa có lượt click sản phẩm nào trong kỳ này.</td></tr>';
        return;
      }
      productsBody.innerHTML = items
        .map(
          (p) => `
          <tr>
            <td data-label="Sản phẩm">
              <div>
                <div class="adm-an-prod-name" title="${escapeHtml(p.productName)}">${escapeHtml(p.productName)}</div>
                <div class="adm-an-cell-sub">ID: ${escapeHtml(p.productId)}</div>
              </div>
            </td>
            <td data-label="Sàn"><span class="adm-an-plat is-${escapeHtml(p.platform)}">${p.platform === 'tiktok' ? 'TikTok' : 'Shopee'}</span></td>
            <td data-label="Valid / Raw"><strong>${Number(p.validClicks || 0)}</strong> <span class="adm-an-muted">/ ${Number(p.rawClicks || 0)}</span></td>
            <td data-label="Người click">${Number(p.uniqueClickers || 0)}</td>
            <td data-label="Deal / So sánh">${Number(p.dealClicks || 0)} / ${Number(p.compareClicks || 0)}</td>
            <td data-label="Đơn khớp">${Number(p.ordersCount || 0) > 0 ? `<strong>${p.ordersCount} đơn</strong>` : '—'}</td>
          </tr>
        `
        )
        .join('');
    } catch (err) {
      if (isAbortErr(err)) return;
      productsBody.innerHTML = '<tr><td colspan="6" class="text-center">Lỗi tải danh sách sản phẩm.</td></tr>';
      showAnalyticsError('Không thể tải Top sản phẩm. Vui lòng thử lại.');
    }
  }

  async function openMemberTimeline(userId) {
    const mySeq = ++timelineSeq;
    activeMemberId = userId;
    if (modalEl) modalEl.classList.remove('hidden');
    if (timelineBody) timelineBody.innerHTML = '<tr><td colspan="5" class="text-center">Đang tải lịch sử...</td></tr>';
    try {
      const plat = timelinePlatEl?.value || '';
      const qs = new URLSearchParams({
        range: String(activeRange),
        page: String(timelinePage),
        limit: String(TIMELINE_PAGE_SIZE)
      });
      if (plat) qs.set('platform', plat);
      const data = await apiFetch(
        `/api/admin/analytics/members/${encodeURIComponent(userId)}/timeline?${qs.toString()}`,
        { silentConnectionNotice: true }
      );
      if (mySeq !== timelineSeq) return;
      if (!data?.ok) {
        if (timelineBody) timelineBody.innerHTML = '<tr><td colspan="5" class="text-center">Không thể tải lịch sử thành viên.</td></tr>';
        return;
      }
      const m = data.member || {};
      if (modalTitleEl) modalTitleEl.textContent = `${m.name || 'Thành viên'} (${m.userCode || ''})`;
      if (modalSubEl) {
        modalSubEl.textContent = `${m.sessionsCount || 0} phiên • ${m.pageViews || 0} lượt xem • Nguồn: ${SOURCE_LABELS[m.lastSource] || m.lastSource || 'Trực tiếp'} • ${m.lastDevice || 'mobile'}${m.lastBrowser ? ` (${m.lastBrowser})` : ''}`;
      }

      const rows = data.timeline || [];
      updatePager(
        timelinePrevBtn,
        timelineNextBtn,
        timelinePageInfoEl,
        data.page || timelinePage,
        data.total || rows.length,
        TIMELINE_PAGE_SIZE,
        Boolean(data.hasMore),
        'sự kiện'
      );
      if (!rows.length) {
        timelineBody.innerHTML = '<tr><td colspan="5" class="text-center">Chưa có hành động nào trong khoảng thời gian này.</td></tr>';
        return;
      }
      timelineBody.innerHTML = rows
        .map((ev) => {
          const isClick = ev.eventType === 'affiliate_click' || ev.eventType === 'product_click';
          const actionLabel =
            ev.eventType === 'affiliate_click'
              ? `Click mua ${ev.platform === 'tiktok' ? 'TikTok' : 'Shopee'}`
              : ev.eventType === 'page_view'
                ? `Xem trang: ${ev.viewName || 'home'}`
                : ev.eventType;
          const prodLine = isClick && ev.productName ? `<div class="adm-an-prod-name">${escapeHtml(ev.productName)}</div>` : '';
          const surfLabel = SURFACE_LABELS[ev.sourceSurface] || ev.sourceSurface || '—';
          const srcLabel = SOURCE_LABELS[ev.trafficSource] || ev.trafficSource || 'Trực tiếp';
          const ordHtml = ev.orderSn
            ? `<span class="adm-an-order-badge is-${escapeHtml(ev.orderStatus || 'pending')}">#${escapeHtml(ev.orderSn)} (${escapeHtml(ev.orderStatus || 'pending')})</span>`
            : isClick
              ? '<span class="adm-an-muted">Chưa có đơn</span>'
              : '—';

          return `
            <tr>
              <td data-label="Thời gian" style="white-space:nowrap">${escapeHtml(fmtAnTime(ev.createdAt))}</td>
              <td data-label="Hành động">
                <div>
                  <strong>${escapeHtml(actionLabel)}</strong>
                  ${prodLine}
                </div>
              </td>
              <td data-label="Vị trí">${escapeHtml(surfLabel)}${ev.dealGroup ? `<div class="adm-an-cell-sub">${escapeHtml(ev.dealGroup)}</div>` : ''}</td>
              <td data-label="Nguồn đến"><span class="adm-an-badge">${escapeHtml(srcLabel)}</span></td>
              <td data-label="Đối chiếu đơn">${ordHtml}</td>
            </tr>
          `;
        })
        .join('');
    } catch (err) {
      if (isAbortErr(err) || mySeq !== timelineSeq) return;
      if (timelineBody) timelineBody.innerHTML = '<tr><td colspan="5" class="text-center">Lỗi kết nối khi tải lịch sử thành viên.</td></tr>';
    }
  }

  async function loadTrendChart(signal, seq) {
    if (!trendChartEl) return;
    const trendRange = activeRange === 'yesterday' ? '7' : String(Math.max(7, Number(activeRange) || 7));
    const data = await apiFetch(`/api/admin/analytics/trend?${buildFilterQuery({ range: trendRange })}`, {
      silentConnectionNotice: true,
      signal
    });
    if (seq !== dashboardSeq) return;
    const series = data?.series || [];
    if (!series.length) {
      trendChartEl.innerHTML = '<span class="adm-an-muted">Chưa có dữ liệu xu hướng.</span>';
      return;
    }
    const maxVal = Math.max(1, ...series.map((d) => Math.max(d.visitors || 0, d.clicks || 0)));
    const w = 640;
    const h = 150;
    const padX = 24;
    const padY = 18;
    const usableW = w - padX * 2;
    const usableH = h - padY * 2;
    const stepX = usableW / Math.max(1, series.length);
    const barW = Math.max(2, Math.min(18, stepX * 0.34));

    const bars = series
      .map((d, idx) => {
        const x = padX + idx * stepX + stepX * 0.14;
        const vH = Math.round(((d.visitors || 0) / maxVal) * usableH);
        const cH = Math.round(((d.clicks || 0) / maxVal) * usableH);
        const label = d.day.slice(5);
        const showLabel = series.length <= 10 || idx % Math.ceil(series.length / 7) === 0 || idx === series.length - 1;
        return `
          <g>
            <rect x="${x.toFixed(1)}" y="${(h - padY - vH).toFixed(1)}" width="${barW.toFixed(1)}" height="${vH}" rx="2" fill="#3b82f6" opacity="0.85">
              <title>${d.day}: ${d.visitors} visitors</title>
            </rect>
            <rect x="${(x + barW + 1.5).toFixed(1)}" y="${(h - padY - cH).toFixed(1)}" width="${barW.toFixed(1)}" height="${cH}" rx="2" fill="#ee4d2d" opacity="0.9">
              <title>${d.day}: ${d.clicks} valid clicks</title>
            </rect>
            ${showLabel ? `<text x="${(x + barW).toFixed(1)}" y="${h - 4}" text-anchor="middle" font-size="9" fill="#64748b">${label}</text>` : ''}
          </g>
        `;
      })
      .join('');

    trendChartEl.innerHTML = `
      <div class="adm-an-legend">
        <span><i style="background:#3b82f6"></i> Visitors</span>
        <span><i style="background:#ee4d2d"></i> Valid Clicks</span>
      </div>
      <svg viewBox="0 0 ${w} ${h}" class="adm-an-svg" role="img" aria-label="Biểu đồ Visitors và Valid Clicks theo ngày">
        <line x1="${padX}" y1="${h - padY}" x2="${w - padX}" y2="${h - padY}" stroke="#e2e8f0" stroke-width="1" />
        ${bars}
      </svg>
    `;
  }

  async function loadRealtime(signal) {
    if (!rtSessionsEl || !rtClicksEl) return;
    const filter = encodeURIComponent(rtFilterEl?.value || 'all');
    const data = await apiFetch(`/api/admin/analytics/realtime?filter=${filter}`, {
      silentConnectionNotice: true,
      signal
    });
    if (!data?.ok) return;
    const o = data.online || { total: 0, members: 0, anonymous: 0 };
    if (rtSummaryEl) {
      const upd = data.updatedAt ? ` • Cập nhật ${fmtAnTime(data.updatedAt)}` : '';
      rtSummaryEl.textContent = `Đang online: ${o.total} người (${o.members} thành viên • ${o.anonymous} khách ẩn danh)${upd}`;
    }

    const sessions = data.activeSessions || [];
    rtSessionsEl.innerHTML = sessions.length
      ? sessions
          .slice(0, 8)
          .map(
            (s) => `
          <div class="adm-an-rt-item">
            <div>
              <strong>${escapeHtml(s.name)}</strong> ${s.userCode ? `<span class="adm-an-cell-sub">(${escapeHtml(s.userCode)})</span>` : ''}
              <div class="adm-an-cell-sub">Đang xem: <strong>${escapeHtml(s.currentView)}</strong> • ${escapeHtml(SOURCE_LABELS[s.trafficSource] || s.trafficSource)} • ${escapeHtml(s.deviceType)}</div>
            </div>
            <span class="adm-an-cell-sub">${escapeHtml(fmtAnTime(s.lastSeenAt))}</span>
          </div>
        `
          )
          .join('')
      : '<div class="adm-an-muted">Chưa có phiên hoạt động trong 5 phút qua.</div>';

    const clicks = data.recentClicks || [];
    rtClicksEl.innerHTML = clicks.length
      ? clicks
          .slice(0, 8)
          .map(
            (c) => `
          <div class="adm-an-rt-item">
            <div>
              <span class="adm-an-plat is-${escapeHtml(c.platform)}">${c.platform === 'tiktok' ? 'TT' : 'SP'}</span>
              <strong>${escapeHtml(c.actorName)}</strong>
              <div class="adm-an-prod-name" title="${escapeHtml(c.productName)}">${escapeHtml(c.productName)}</div>
            </div>
            <span class="adm-an-cell-sub">${escapeHtml(fmtAnTime(c.createdAt))}</span>
          </div>
        `
          )
          .join('')
      : '<div class="adm-an-muted">Chưa có lượt click sản phẩm nào gần đây.</div>';
  }

  async function loadFunnel(signal, seq) {
    if (!funnelBodyEl) return;
    const data = await apiFetch(`/api/admin/analytics/funnel?${buildFilterQuery()}`, {
      silentConnectionNotice: true,
      signal
    });
    if (seq !== dashboardSeq || !data?.ok) return;
    const funnels = Array.isArray(data.funnels) && data.funnels.length ? data.funnels : null;
    if (funnels) {
      funnelBodyEl.innerHTML = funnels
        .map((fn) => {
          const stepsHtml = (fn.steps || [])
            .map((s, idx) => {
              const barPct = Math.max(4, Math.min(100, Math.round(Number(s.rateFromFirst || 0))));
              const rateMeta =
                idx === 0
                  ? '<span class="adm-an-fn-pill">100% gốc</span>'
                  : `<span class="adm-an-fn-pill is-cr">CR ${Number(s.rateFromPrev || 0)}%</span><span class="adm-an-fn-pill is-drop">Rơi ${Number(s.dropOffFromPrev || 0)}%</span>`;
              return `
                <div class="adm-an-funnel-row">
                  <div class="adm-an-funnel-head">
                    <span>${escapeHtml(s.label)}</span>
                    <strong>${Number(s.value || 0).toLocaleString('vi-VN')} <small>${escapeHtml(fn.unit || '')}</small></strong>
                  </div>
                  <div class="adm-an-funnel-track">
                    <div class="adm-an-funnel-fill" style="width:${barPct}%"></div>
                  </div>
                  <div class="adm-an-fn-rates">${rateMeta}</div>
                </div>
              `;
            })
            .join('');
          const cashbackRow =
            fn.id === 'cashback'
              ? `<div class="adm-an-funnel-cashback"><span>Tổng Cashback đã duyệt (thực tế)</span><strong>${fmtVnd(fn.approvedCashback || data.approvedCashback || 0)}</strong></div>`
              : '';
          return `
            <div class="adm-an-funnel-card">
              <div class="adm-an-fn-card-head">
                <h4>${escapeHtml(fn.title)}</h4>
                <p>${escapeHtml(fn.subtitle)}</p>
              </div>
              <div class="adm-an-funnel-list">${stepsHtml}</div>
              ${cashbackRow}
            </div>
          `;
        })
        .join('');
      return;
    }
    const steps = data.steps || [];
    const maxVal = Math.max(1, ...steps.map((s) => Number(s.value || 0)));
    funnelBodyEl.innerHTML = steps
      .map((s) => {
        const pct = Math.max(4, Math.round((Number(s.value || 0) / maxVal) * 100));
        return `<div class="adm-an-funnel-row"><div class="adm-an-funnel-head"><span>${escapeHtml(s.label)}</span><strong>${Number(s.value || 0).toLocaleString('vi-VN')}</strong></div><div class="adm-an-funnel-track"><div class="adm-an-funnel-fill" style="width:${pct}%"></div></div></div>`;
      })
      .join('');
  }

  async function loadDevices(signal, seq) {
    const grid = document.getElementById('admAnDevicesGrid');
    if (!grid) return;
    const data = await apiFetch(`/api/admin/analytics/devices?${buildFilterQuery()}`, {
      silentConnectionNotice: true,
      signal
    });
    if (seq !== dashboardSeq || !data?.ok) return;

    const renderGroupCard = (title, items) => {
      const list = Array.isArray(items) ? items : [];
      const maxV = Math.max(1, ...list.map((i) => Number(i.visitors || 0)));
      const rows = list.length
        ? list
            .map((i) => {
              const w = Math.max(4, Math.round((Number(i.visitors || 0) / maxV) * 100));
              const isWebView = /webview/i.test(i.key || '');
              return `
                <div class="adm-an-dev-row">
                  <div class="adm-an-dev-top">
                    <span>${escapeHtml(i.key)}${isWebView ? ' <em class="adm-an-wv-tag">In-App</em>' : ''}</span>
                    <strong>${Number(i.visitors || 0)} khách • ${Number(i.clickRatePct || 0)}% click/phiên</strong>
                  </div>
                  <div class="adm-an-funnel-track"><div class="adm-an-funnel-fill${isWebView ? ' is-warn' : ''}" style="width:${w}%"></div></div>
                </div>
              `;
            })
            .join('')
        : '<div class="adm-an-muted">Chưa có dữ liệu.</div>';
      return `<div class="adm-an-dev-card"><h4>${escapeHtml(title)}</h4>${rows}</div>`;
    };

    const pwa = data.pwa || { visitors: 0, totalVisitors: 0 };
    const pwaPct = pwa.totalVisitors > 0 ? Math.round((pwa.visitors / pwa.totalVisitors) * 100) : 0;
    grid.innerHTML =
      renderGroupCard('Loại thiết bị', data.devices) +
      renderGroupCard('Trình duyệt & WebView', data.browsers) +
      renderGroupCard(`Hệ điều hành (PWA: ${pwa.visitors}/${pwa.totalVisitors} • ${pwaPct}%)`, data.osList);
  }

  // AN-08: Reliable CSV download via fetch + Blob (never blocked by popup blockers, works with Bearer/cookie)
  async function downloadAnalyticsCsv(type) {
    try {
      const qs = buildFilterQuery({ type });
      const res = await fetchRawWithAuthRetry(`/api/admin/analytics/export.csv?${qs}`, {
        method: 'GET',
        headers: authToken && authToken !== 'httponly_cookie_session'
          ? { Authorization: `Bearer ${authToken}` }
          : {}
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `lila-analytics-${type}-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Đã tải xuống file CSV thành công.');
    } catch {
      showToast('Không thể xuất file CSV lúc này. Vui lòng thử lại.');
    }
  }

  function ensureRealtimePolling() {
    if (realtimeTimer) clearInterval(realtimeTimer);
    realtimeTimer = setInterval(() => {
      const pane = document.getElementById('admTabAnalytics');
      const adminView = document.getElementById('view-admin');
      if (
        document.visibilityState === 'visible' &&
        pane?.classList.contains('active') &&
        adminView?.classList.contains('active') &&
        currentUser?.role === 'admin'
      ) {
        void loadRealtime().catch(() => {});
      }
    }, 15000);
  }

  // Đợt 3 (P3-1): Independent 5-Stage Attribution Funnel (Shopee vs TikTok)
  function renderPlatformAttrCard(p) {
    if (!p || !p.stages) return '';
    const st = p.stages;
    const isTikTok = p.platform === 'tiktok';
    const linksTotal = Number(st.linksCreated?.total || 0);
    const openedTotal = Number(st.outboundClicks?.uniqueClicksOpened || 0);
    const platClicks = st.platformConfirmedClicks;
    const syncedTotal = Number(st.syncedOrders?.total || 0);
    const attrOrders = Number(st.syncedOrders?.attributedToClicks || 0);
    const settle = st.settlement || {};

    const stage3Val = platClicks?.hasData
      ? `<strong>${Number(platClicks.total || 0).toLocaleString('vi-VN')}</strong> <small>click (${platClicks.snapshotDays} ngày)</small>`
      : '<span class="adm-an-muted">Chưa nhập đối chiếu</span>';
    const stage3Rate =
      platClicks?.hasData && platClicks.handoffReachPct !== null
        ? `<span class="adm-an-fn-pill is-cr">Tới sàn: ${platClicks.handoffReachPct}%</span>`
        : '<span class="adm-an-fn-pill">Tầng 3: nhập thủ công</span>';

    const orderPerOutText =
      st.syncedOrders?.orderPerOutboundPct !== null && st.syncedOrders?.orderPerOutboundPct !== undefined
        ? `Đơn khớp / Mở sàn: ${st.syncedOrders.orderPerOutboundPct}%`
        : 'Chưa đủ lượt mở sàn';

    const deviceRows = (p.breakdowns?.byDeviceOs || [])
      .slice(0, 6)
      .map(
        (d) => `
          <div class="adm-attr-mini-row">
            <span>${escapeHtml(d.key)}${d.isWebView ? ' <em class="adm-an-wv-tag">WebView</em>' : ''}</span>
            <span><strong>${d.linksCreated}</strong> tạo · <strong>${d.outboundClicks}</strong> mở (${d.openRatePct}%) · <strong>${d.ordersCount}</strong> đơn</span>
          </div>
        `
      )
      .join('');

    const surfaceRows = (p.breakdowns?.bySurface || [])
      .map(
        (s) => `
          <div class="adm-attr-mini-row">
            <span>${escapeHtml(s.label)}</span>
            <span><strong>${s.linksCreated}</strong> tạo · <strong>${s.outboundClicks}</strong> mở (${s.openRatePct}%) · <strong>${s.ordersCount}</strong> đơn</span>
          </div>
        `
      )
      .join('');

    const rejectHtml = (settle.topRejectReasons || []).length
      ? `<div class="adm-attr-rejects"><strong>Lý do hủy phổ biến:</strong> ${(settle.topRejectReasons || [])
          .map((r) => `${escapeHtml(r.reason)} (${r.count})`)
          .join(' • ')}</div>`
      : '';

    return `
      <div class="adm-attr-card is-${isTikTok ? 'tiktok' : 'shopee'}">
        <div class="adm-attr-card-head">
          <div>
            <h4><span class="adm-an-plat is-${isTikTok ? 'tiktok' : 'shopee'}">${isTikTok ? 'TikTok Shop' : 'Shopee'}</span> ${escapeHtml(p.label)}</h4>
            <p class="adm-attr-note">${escapeHtml(p.reconciliationNote || '')}</p>
          </div>
        </div>

        <div class="adm-attr-stages">
          <div class="adm-attr-stage">
            <div class="adm-attr-stage-top">
              <span><strong>Tầng 1</strong> · Link đã tạo</span>
              <strong>${linksTotal.toLocaleString('vi-VN')} <small>link</small></strong>
            </div>
            <div class="adm-attr-stage-sub">
              Thành viên: ${Number(st.linksCreated?.memberLinks || 0)} · Guest: ${Number(st.linksCreated?.guestLinks || 0)} · WebView: ${Number(st.linksCreated?.webViewLinks || 0)}${isTikTok ? ` · SP 0đ: ${Number(st.linksCreated?.zeroCommissionLinks || 0)}` : ''}
            </div>
          </div>

          <div class="adm-attr-stage">
            <div class="adm-attr-stage-top">
              <span><strong>Tầng 2</strong> · Khách bấm mở sàn (click_id)</span>
              <strong>${openedTotal.toLocaleString('vi-VN')} <small>lượt (${Number(st.outboundClicks?.openRatePct || 0)}%)</small></strong>
            </div>
            <div class="adm-attr-stage-sub">
              Tổng lần mở: ${Number(st.outboundClicks?.totalOpenCount || 0)} · Xác nhận chuyển App: ${Number(st.outboundClicks?.appSwitchObservedCount || 0)}
            </div>
          </div>

          <div class="adm-attr-stage is-tier3">
            <div class="adm-attr-stage-top">
              <span><strong>Tầng 3</strong> · Click sàn xác nhận</span>
              <span>${stage3Val}</span>
            </div>
            <div class="adm-attr-stage-sub">${stage3Rate}</div>
          </div>

          <div class="adm-attr-stage">
            <div class="adm-attr-stage-top">
              <span><strong>Tầng 4A</strong> · Đơn đã đồng bộ về LiLa</span>
              <strong>${syncedTotal.toLocaleString('vi-VN')} <small>đơn (khớp ${attrOrders})</small></strong>
            </div>
            <div class="adm-attr-stage-sub">
              ${escapeHtml(orderPerOutText)} · Chưa gắn khách: ${Number(st.syncedOrders?.unassignedOrders || 0)}
            </div>
          </div>

          <div class="adm-attr-stage is-settle">
            <div class="adm-attr-stage-top">
              <span><strong>Tầng 4B</strong> · Duyệt / Chờ / Hủy</span>
              <strong>${Number(settle.approvedOrders || 0)} duyệt · ${Number(settle.pendingOrders || 0)} chờ · ${Number(settle.cancelledOrders || 0)} hủy</strong>
            </div>
            <div class="adm-attr-stage-sub">
              HH gốc: ${fmtVnd(settle.grossCommission || 0)} · Hoàn khách duyệt: <strong>${fmtVnd(settle.userCashbackAmount || 0)}</strong> · Đơn 0đ: ${Number(settle.zeroCommissionOrders || 0)} · Chờ &gt;25d: ${Number(settle.agingPendingOver25d || 0)}
            </div>
            ${rejectHtml}
          </div>
        </div>

        <div class="adm-attr-breakdowns">
          <div class="adm-attr-mini-box">
            <h5>Theo Thiết bị / OS / WebView</h5>
            ${deviceRows || '<div class="adm-an-muted">Chưa có dữ liệu thiết bị.</div>'}
          </div>
          <div class="adm-attr-mini-box">
            <h5>Theo Bề mặt tạo link</h5>
            ${surfaceRows || '<div class="adm-an-muted">Chưa có dữ liệu bề mặt.</div>'}
          </div>
        </div>
      </div>
    `;
  }

  async function loadAttributionFunnel(signal, seq) {
    if (!attrFunnelGridEl) return;
    const data = await apiFetch(`/api/admin/analytics/attribution-funnel?${buildFilterQuery()}`, {
      silentConnectionNotice: true,
      signal
    });
    if (seq !== dashboardSeq || !data?.ok) return;
    attrFunnelGridEl.innerHTML = renderPlatformAttrCard(data.shopee) + renderPlatformAttrCard(data.tiktok);
  }

  async function loadPlatformClickSnapshots(signal, seq) {
    if (!platClickTableBody) return;
    const data = await apiFetch('/api/admin/analytics/platform-clicks', {
      silentConnectionNotice: true,
      signal
    });
    if (seq != null && seq !== dashboardSeq) return;
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) {
      platClickTableBody.innerHTML = '<tr><td colspan="5" class="text-center">Chưa có bản ghi đối chiếu click sàn nào.</td></tr>';
      return;
    }
    platClickTableBody.innerHTML = items
      .slice(0, 30)
      .map(
        (s) => `
          <tr>
            <td data-label="Ngày">${escapeHtml(s.dayVn)}</td>
            <td data-label="Sàn"><span class="adm-an-plat is-${escapeHtml(s.platform)}">${s.platform === 'tiktok' ? 'TikTok' : 'Shopee'}</span></td>
            <td data-label="Click sàn"><strong>${Number(s.platformClicks || 0).toLocaleString('vi-VN')}</strong></td>
            <td data-label="Ghi chú">${escapeHtml(s.sourceNote || '—')}</td>
            <td data-label="Cập nhật">${escapeHtml(fmtAnTime(s.updatedAt))}</td>
          </tr>
        `
      )
      .join('');
  }

  async function submitPlatformClickSnapshot() {
    const dayVn = String(platClickDateEl?.value || '').trim();
    const platform = String(platClickPlatEl?.value || 'tiktok').trim();
    const platformClicks = Number(platClickCountEl?.value);
    const sourceNote = String(platClickNoteEl?.value || '').trim();
    if (!dayVn || !Number.isFinite(platformClicks) || platformClicks < 0) {
      showToast('Vui lòng chọn ngày và nhập số click hợp lệ (>= 0).');
      return;
    }
    if (platClickSaveBtn) platClickSaveBtn.disabled = true;
    try {
      const res = await apiFetch('/api/admin/analytics/platform-clicks', {
        method: 'POST',
        body: JSON.stringify({ dayVn, platform, platformClicks, sourceNote })
      });
      if (!res?.ok) throw new Error(res?.error || 'Không thể lưu đối chiếu click sàn.');
      showToast(`Đã lưu đối chiếu ${platformClicks.toLocaleString('vi-VN')} click ${platform === 'tiktok' ? 'TikTok' : 'Shopee'} ngày ${dayVn}!`);
      if (platClickCountEl) platClickCountEl.value = '';
      if (platClickNoteEl) platClickNoteEl.value = '';
      await Promise.all([loadPlatformClickSnapshots(undefined, dashboardSeq), loadAttributionFunnel(undefined, dashboardSeq)]);
    } catch (err) {
      showToast(err?.message || 'Lỗi lưu đối chiếu click sàn.');
    } finally {
      if (platClickSaveBtn) platClickSaveBtn.disabled = false;
    }
  }

  async function runClickDiagnostics(rawQuery) {
    if (!diagResultEl) return;
    const q = String(rawQuery ?? diagInputEl?.value ?? '').trim();
    if (!q) {
      showToast('Nhập Click ID, Mã đơn, Mã thành viên hoặc SĐT để tra soát.');
      return;
    }
    if (diagInputEl && diagInputEl.value !== q) diagInputEl.value = q;
    diagResultEl.innerHTML = '<span class="adm-an-muted">Đang truy vết hành trình 4 chặng...</span>';
    try {
      const data = await apiFetch(`/api/admin/clicks/diagnose?q=${encodeURIComponent(q)}`, {
        silentConnectionNotice: true
      });
      if (!data?.ok) throw new Error(data?.error || 'Không tra soát được mã này.');

      if (data.mode === 'member_clicks') {
        const items = data.items || [];
        diagResultEl.innerHTML = `
          <div class="adm-diag-member-head">
            <strong>Thành viên: ${escapeHtml(data.user?.name || '')} (${escapeHtml(data.user?.code || '')})</strong> — ${items.length} click gần nhất (bấm vào Click ID để khám chi tiết 4 chặng)
          </div>
          ${
            items.length
              ? `<div class="table-wrap"><table class="data-table adm-an-table">
                  <thead><tr><th>Thời gian</th><th>Click ID</th><th>Sàn</th><th>Sản phẩm</th><th>Tầng 2 (Mở sàn)</th><th>Đơn</th></tr></thead>
                  <tbody>${items
                    .map(
                      (c) => `
                        <tr>
                          <td>${escapeHtml(fmtAnTime(c.createdAt))}</td>
                          <td><button type="button" class="inline-link" data-diag-click-id="${escapeHtml(c.clickId)}"><code>${escapeHtml(c.clickId)}</code></button></td>
                          <td><span class="adm-an-plat is-${escapeHtml(c.platform)}">${c.platform === 'tiktok' ? 'TikTok' : 'Shopee'}</span></td>
                          <td>${escapeHtml(c.productName || c.productId || '—')}</td>
                          <td>${c.opened ? `✅ Đã mở (${c.openCount}x${c.handoffMode ? ` · ${escapeHtml(c.handoffMode)}` : ''})` : '⏸ Chưa mở'}${c.isWebView ? ' · <em class="adm-an-wv-tag">WebView</em>' : ''}</td>
                          <td>${c.orderSn ? `<strong>${escapeHtml(c.orderSn)}</strong> (${escapeHtml(c.orderStatus || '')})` : 'Chưa có đơn'}</td>
                        </tr>
                      `
                    )
                    .join('')}</tbody>
                </table></div>`
              : '<div class="adm-an-muted">Thành viên này chưa có lượt tạo link nào.</div>'
          }
        `;
        return;
      }

      const d = data.diagnosis || {};
      const c = data.click;
      const ords = Array.isArray(data.orders) ? data.orders : [];
      const sevClass = d.severity === 'ok' ? 'is-ok' : d.severity === 'warn' ? 'is-warn' : 'is-info';

      const clickInfoHtml = c
        ? `
          <div class="adm-diag-timeline">
            <div class="adm-diag-step is-done">
              <div class="adm-diag-step-title">1. Tạo link (Tầng 1)</div>
              <div><code>${escapeHtml(c.clickId)}</code> · <strong>${escapeHtml(c.userCode)}</strong> ${c.userName ? `(${escapeHtml(c.userName)})` : ''}</div>
              <div>Sàn: <strong>${c.platform === 'tiktok' ? 'TikTok Shop' : 'Shopee'}</strong> · Bề mặt: ${escapeHtml(SURFACE_LABELS[c.source] || c.source)} · Phương thức: ${escapeHtml(c.usedMethod || '—')}</div>
              <div>Sản phẩm: ${escapeHtml(c.productName || c.productId || '—')}${c.hasZeroCommission ? ' · <strong style="color:#dc2626">Báo hoa hồng 0đ</strong>' : ''}</div>
              <div>Thiết bị: ${escapeHtml([c.os, c.browser, c.deviceType].filter(Boolean).join(' / ') || 'Chưa ghi nhận')}${c.isWebView ? ' · <em class="adm-an-wv-tag">In-App WebView</em>' : ''}${c.isPwa ? ' · <strong>PWA</strong>' : ''} · Lúc: ${escapeHtml(fmtAnTime(c.createdAt))}</div>
            </div>
            <div class="adm-diag-step ${c.opened ? 'is-done' : 'is-missing'}">
              <div class="adm-diag-step-title">2. Khách bấm mở sàn (Tầng 2)</div>
              <div>${
                c.opened
                  ? `✅ Đã mở <strong>${c.openCount}</strong> lần (lần đầu: ${escapeHtml(fmtAnTime(c.firstOpenedAt))}) · Chế độ: <strong>${escapeHtml(c.handoffMode || 'web')}</strong> · Chuyển App: ${c.appSwitchObserved ? 'Có (visibilitychange)' : 'Chưa xác nhận'}`
                  : '⏸ Chưa ghi nhận lượt bấm mở sàn cho Click ID này.'
              }</div>
            </div>
            <div class="adm-diag-step ${ords.length ? 'is-done' : 'is-missing'}">
              <div class="adm-diag-step-title">3. Đơn hàng đồng bộ về LiLa (Tầng 4)</div>
              <div>${
                ords.length
                  ? ords
                      .map(
                        (o) =>
                          `<div>• <strong>${escapeHtml(o.orderSn)}</strong> [${escapeHtml(o.status)}] — Giá trị ${fmtVnd(o.orderAmount)} · HH gốc ${fmtVnd(o.grossCommission)} · Hoàn khách <strong>${fmtVnd(o.userCashbackAmount)}</strong>${o.syncDelayHours != null ? ` · Độ trễ: ${o.syncDelayHours}h` : ''}${o.rejectReason ? ` · Lý do hủy: ${escapeHtml(o.rejectReason)}` : ''}</div>`
                      )
                      .join('')
                  : '⏸ Chưa có đơn hàng nào liên kết với Click ID này.'
              }</div>
            </div>
          </div>
        `
        : '';

      diagResultEl.innerHTML = `
        <div class="adm-diag-verdict ${sevClass}">
          <div class="adm-diag-verdict-title">${escapeHtml(d.title || 'Kết quả tra soát')}</div>
          <p>${escapeHtml(d.explanation || '')}</p>
          <div class="adm-diag-next"><strong>Khuyến nghị:</strong> ${escapeHtml(d.nextAction || '')}</div>
        </div>
        ${clickInfoHtml}
      `;
    } catch (err) {
      diagResultEl.innerHTML = `<div class="adm-an-muted" style="color:#dc2626">${escapeHtml(err?.message || 'Lỗi tra soát.')}</div>`;
    }
  }

  async function loadAllAnalytics() {
    if (!currentUser || currentUser.role !== 'admin') return;
    // AN-06: Cancel stale requests when filters switch rapidly
    if (activeAbort) {
      try { activeAbort.abort(); } catch {}
    }
    activeAbort = new AbortController();
    const signal = activeAbort.signal;
    const seq = ++dashboardSeq;
    hideAnalyticsError();
    ensureRealtimePolling();

    const results = await Promise.allSettled([
      loadOverview(signal, seq),
      loadTrendChart(signal, seq),
      loadRealtime(signal),
      loadFunnel(signal, seq),
      loadAttributionFunnel(signal, seq),
      loadPlatformClickSnapshots(signal, seq),
      loadDevices(signal, seq),
      loadMembers(signal),
      loadProducts(signal, seq)
    ]);

    if (seq !== dashboardSeq) return;
    const failed = results.filter((r) => r.status === 'rejected' && !isAbortErr(r.reason));
    if (failed.length > 0) {
      showAnalyticsError('Một số khối dữ liệu Analytics gặp lỗi kết nối. Bấm "Thử lại" để tải lại.');
    }
  }

  window.loadAdminAnalyticsDashboard = loadAllAnalytics;

  rtFilterEl?.addEventListener('change', () => void loadRealtime().catch(() => {}));
  exportMembersBtn?.addEventListener('click', () => void downloadAnalyticsCsv('members'));
  exportProductsBtn?.addEventListener('click', () => void downloadAnalyticsCsv('products'));
  retryBtn?.addEventListener('click', () => void loadAllAnalytics());

  if (platClickDateEl && !platClickDateEl.value) {
    const vnToday = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
    platClickDateEl.value = vnToday;
  }
  platClickSaveBtn?.addEventListener('click', () => void submitPlatformClickSnapshot());
  diagBtnEl?.addEventListener('click', () => void runClickDiagnostics());
  diagInputEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runClickDiagnostics();
    }
  });
  diagResultEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-diag-click-id]');
    if (!btn) return;
    const cid = btn.getAttribute('data-diag-click-id');
    if (cid) void runClickDiagnostics(cid);
  });

  rangeGroup?.querySelectorAll('[data-an-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = String(btn.getAttribute('data-an-range') || '7');
      if (r === activeRange) return;
      activeRange = r;
      membersPage = 1;
      rangeGroup.querySelectorAll('[data-an-range]').forEach((b) => b.classList.toggle('active', b === btn));
      void loadAllAnalytics();
    });
  });

  sourceFilterEl?.addEventListener('change', () => {
    activeSource = sourceFilterEl.value || '';
    membersPage = 1;
    void loadAllAnalytics();
  });

  deviceFilterEl?.addEventListener('change', () => {
    activeDevice = deviceFilterEl.value || '';
    membersPage = 1;
    void loadAllAnalytics();
  });

  refreshBtn?.addEventListener('click', () => void loadAllAnalytics());

  // Analytics 2.0 Sub-tab navigation
  const subtabsEl = document.getElementById('admAnSubtabs');
  subtabsEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-an-subtab]');
    if (!btn) return;
    const target = btn.getAttribute('data-an-subtab');
    subtabsEl.querySelectorAll('[data-an-subtab]').forEach((b) => {
      const active = b === btn;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('#admTabAnalytics [data-an-subpane]').forEach((p) => {
      p.classList.toggle('active', p.getAttribute('data-an-subpane') === target);
    });
  });

  // Clickable traffic source chip drill-down
  sourcesStrip?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-an-pick-source]');
    if (!chip) return;
    const src = chip.getAttribute('data-an-pick-source') || '';
    activeSource = activeSource === src ? '' : src;
    if (sourceFilterEl) sourceFilterEl.value = activeSource;
    membersPage = 1;
    void loadAllAnalytics();
  });

  memberSortEl?.addEventListener('change', () => {
    membersPage = 1;
    void loadMembers();
  });
  memberSearchEl?.addEventListener('input', () => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => {
      membersPage = 1;
      void loadMembers();
    }, 280);
  });
  membersPrevBtn?.addEventListener('click', () => {
    if (membersPage > 1) {
      membersPage--;
      void loadMembers();
    }
  });
  membersNextBtn?.addEventListener('click', () => {
    membersPage++;
    void loadMembers();
  });
  prodPlatEl?.addEventListener('change', () => void loadProducts(undefined, dashboardSeq));
  timelinePlatEl?.addEventListener('change', () => {
    if (activeMemberId) {
      timelinePage = 1;
      void openMemberTimeline(activeMemberId);
    }
  });
  timelinePrevBtn?.addEventListener('click', () => {
    if (activeMemberId && timelinePage > 1) {
      timelinePage--;
      void openMemberTimeline(activeMemberId);
    }
  });
  timelineNextBtn?.addEventListener('click', () => {
    if (activeMemberId) {
      timelinePage++;
      void openMemberTimeline(activeMemberId);
    }
  });
  modalCloseBtn?.addEventListener('click', () => modalEl?.classList.add('hidden'));
  modalEl?.addEventListener('click', (e) => {
    if (e.target === modalEl) modalEl.classList.add('hidden');
  });
})();

