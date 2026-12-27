// Safe storage helper with try/catch to protect against private browsing restrictions
const safeStorage = {
  get(key, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
    try {
      return storage ? storage.getItem(key) : null;
    } catch {
      return null;
    }
  },
  set(key, val, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
    try {
      if (storage) storage.setItem(key, String(val));
      return true;
    } catch {
      return false;
    }
  },
  remove(key, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
    try {
      if (storage) storage.removeItem(key);
      return true;
    } catch {
      return false;
    }
  }
};

const TOKEN_KEY = 'hoantienshop_token_v1';
const USER_KEY = 'hoantienshop_user_v1';

// Purge any legacy token from localStorage; auth now uses HttpOnly cookie (hts_auth)
safeStorage.remove(TOKEN_KEY);

let currentUser = null;
let currentPersonalBoostPublic = null;
// Leaderboard state initialized at top to prevent TDZ ReferenceError on direct /#leaderboard reload
let latestLeaderboardData = null;
let activeLeaderboardTab = 'spend';
let activeLeaderboardPeriod = '';
let lbVisibleRowsCount = 8;
let lbMeObserver = null;
let lbShareScriptPromise = null;
let lbCurrentSharePayload = null;
let lbShareActiveRatio = 'story';
let lbShareState = 'idle'; // idle | generating | ready | error | sharing
let lbShareObjectUrl = '';
let lbShareBlob = null;
let lbShareRenderSeq = 0;
let lbSharePushedHistory = false;
const savedUser = safeStorage.get(USER_KEY);
if (savedUser) {
  try {
    currentUser = JSON.parse(savedUser);
  } catch {}
}
let authToken = currentUser ? 'httponly_cookie_session' : '';

// Helper with guard for safe event listener attachment
const on = (idOrEl, ev, fn) => {
  const el = typeof idOrEl === 'string' ? document.getElementById(idOrEl) : idOrEl;
  el?.addEventListener(ev, fn);
  return el;
};

// Helper for numeric input values that avoids treating 0 as falsy or forcing fallbacks on empty/0 inputs
function numOr(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const s = typeof val === 'string' ? val.trim() : val;
  if (s === '') {
    return typeof fallback === 'number' ? fallback : 0;
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : fallback;
}

let publicConfig = {
  siteName: 'LiLa',
  cashbackPercent: 70,
  taxDeductPercent: 10,
  referralBountyAmount: 10000,
  minWithdrawAmount: 50000,
  zaloGroupUrl: 'https://zalo.me/g/cl2cmiseoqienusnrbyr',
  zaloWidgetEnabled: true
};

// Capture ?ref=... referral code & ?src=lb_share deep link attribution from URL if present
try {
  const urlParams = new URLSearchParams(window.location.search);
  const urlRefCode = urlParams.get('ref');
  const urlRefSrc = String(urlParams.get('src') || '').trim().toLowerCase();
  if (urlRefCode) {
    const cleanRef = urlRefCode.trim().toUpperCase();
    safeStorage.set('hoantienshop_ref', cleanRef, sessionStorage);
    safeStorage.set('saved_ref_code', cleanRef, localStorage);
    if (urlRefSrc === 'lb_share') {
      safeStorage.set('lila_ref_source', 'lb_share', localStorage);
      const hitKey = `lila_lb_share_hit_${cleanRef}`;
      if (!safeStorage.get(hitKey, sessionStorage)) {
        safeStorage.set(hitKey, '1', sessionStorage);
        fetch('/api/referral/track-share-hit', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Requested-With': 'XMLHttpRequest'
          },
          credentials: 'same-origin',
          body: JSON.stringify({ ref: cleanRef })
        }).catch(() => {});
      }
    }
  }
} catch {}

function fmtVnd(amount) {
  return Number(amount || 0).toLocaleString('vi-VN') + 'đ';
}

function escapeCssAttr(val) {
  const str = String(val ?? '');
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(str);
  }
  return str.replace(/["\\]/g, '\\$&');
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHttpsUrl(rawUrl, raw = false) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') return '';
    return raw ? u.toString() : escapeHtml(u.toString());
  } catch {
    return '';
  }
}

function safeAppOrWebUrl(rawUrl, raw = false) {
  const s = String(rawUrl || '').trim();
  if (!s || /[\u0000-\u001F\u007F]/.test(s)) return '';
  try {
    const u = new URL(s);
    if (['https:', 'http:', 'shopee:', 'snssdk1180:'].includes(u.protocol)) {
      return raw ? s : escapeHtml(s);
    }
    return '';
  } catch {
    return '';
  }
}

const UI_ICONS = {
  eye: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>',
  checkCircle: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
  alertCircle: '<svg class="svg-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  infoCircle: '<svg class="svg-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  alertTriangle: '<svg class="svg-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  clock: '<svg class="svg-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  loader: '<svg class="svg-icon svg-spin" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>',
  sparkles: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/></svg>',
  shoppingBagLg: '<svg class="svg-icon" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>',
  shoppingCart: '<svg class="svg-icon" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/></svg>',
  link: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  copy: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  refresh: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>',
  landmark: '<svg class="svg-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="3" y1="22" x2="21" y2="22"/><line x1="6" y1="18" x2="6" y2="11"/><line x1="10" y1="18" x2="10" y2="11"/><line x1="14" y1="18" x2="14" y2="11"/><line x1="18" y1="18" x2="18" y2="11"/><polygon points="12 2 20 7 4 7"/></svg>',
  shareIos: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>',
  plusSquare: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
  smartphone: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="2" ry="2"/><line x1="12" y1="18" x2="12.01" y2="18"/></svg>',
  confirmAlert: '<svg class="svg-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  confirmCheck: '<svg class="svg-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>',
  lock: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>',
  unlock: '<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>',
  trophy: '<svg class="svg-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/><path d="M4 22h16"/><path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/><path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/><path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/></svg>',
  award: '<svg class="svg-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="6"/><path d="M15.477 12.89 17 22l-5-3-5 3 1.523-9.11"/></svg>'
};

function renderVipBadgeSvg(tierCodeOrIcon, onDark = false) {
  const key = String(tierCodeOrIcon || '').toLowerCase();
  // Diamond — faceted duotone gem
  if (key.includes('diamond') || key.includes('kim') || key.includes('💎')) {
    const stroke = onDark ? '#93c5fd' : '#2563eb';
    const fill = onDark ? 'rgba(147,197,253,0.28)' : 'rgba(37,99,235,0.16)';
    return `<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M6.5 4h11L21 9.5 12 20 3 9.5 6.5 4Z" fill="${fill}" stroke="${stroke}" stroke-width="1.9" stroke-linejoin="round"/><path d="M3 9.5h18M8.5 9.5 12 20l3.5-10.5M8.5 9.5 12 4l3.5 5.5" stroke="${stroke}" stroke-width="1.5" stroke-linejoin="round"/></svg>`;
  }
  // Gold — modern duotone crown
  if (key.includes('gold') || key.includes('vàng') || key.includes('🥇')) {
    const stroke = onDark ? '#fde047' : '#d97706';
    const fill = onDark ? 'rgba(253,224,71,0.28)' : 'rgba(245,158,11,0.2)';
    return `<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M3.5 17.5 5 8l4.5 3.5L12 6l2.5 5.5L19 8l1.5 9.5a1.5 1.5 0 0 1-1.5 1.5H5a1.5 1.5 0 0 1-1.5-1.5Z" fill="${fill}" stroke="${stroke}" stroke-width="1.9" stroke-linejoin="round"/></svg>`;
  }
  // Silver — modern duotone star shield
  if (key.includes('silver') || key.includes('bạc') || key.includes('🥈')) {
    const stroke = onDark ? '#e2e8f0' : '#475569';
    const fill = onDark ? 'rgba(226,232,240,0.24)' : 'rgba(100,116,139,0.16)';
    return `<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><path d="M12 3 19 6v5.5c0 4.2-2.9 7.6-7 8.8-4.1-1.2-7-4.6-7-8.8V6l7-3Z" fill="${fill}" stroke="${stroke}" stroke-width="1.9" stroke-linejoin="round"/><path d="m12 8.2 1.1 2.2 2.4.35-1.75 1.7.42 2.4L12 13.7l-2.17 1.15.42-2.4-1.75-1.7 2.4-.35L12 8.2Z" fill="${stroke}"/></svg>`;
  }
  // Bronze — modern duotone rosette medal
  const stroke = onDark ? '#fdba74' : '#b45309';
  const fill = onDark ? 'rgba(253,186,116,0.24)' : 'rgba(217,119,6,0.16)';
  return `<svg class="svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" aria-hidden="true"><circle cx="12" cy="9.5" r="5.5" fill="${fill}" stroke="${stroke}" stroke-width="1.9"/><path d="m8.8 14.3-1.3 6.2 4.5-2.2 4.5 2.2-1.3-6.2" stroke="${stroke}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
}

const STATUS_CLASS_MAP = {
  pending: 'st-pending',
  approved: 'st-approved',
  paid: 'st-paid',
  cancelled: 'st-cancelled',
  rejected: 'st-rejected'
};

function getStatusClass(status) {
  return STATUS_CLASS_MAP[String(status).toLowerCase()] || 'st-pending';
}

function showToast(msg, type = 'auto', opts = null) {
  const t = document.getElementById('toast');
  if (!t) return;
  const text = String(msg || '');
  let resolvedType = type;
  if (resolvedType === 'auto') {
    if (/lỗi|không thể|vui lòng|chưa đủ|tối thiểu|hết hạn|từ chối|vượt quá|trống|sai|không hợp lệ|thất bại|cần đăng nhập|đã bị khóa/i.test(text)) {
      resolvedType = 'error';
    } else if (/đang tải|đang cài|đã đăng xuất|đã hủy thao tác/i.test(text)) {
      resolvedType = 'info';
    } else {
      resolvedType = 'success';
    }
  }
  const iconSvg =
    resolvedType === 'error'
      ? UI_ICONS.alertCircle
      : resolvedType === 'info'
      ? UI_ICONS.infoCircle
      : UI_ICONS.checkCircle;

  const hasAction = Boolean(opts && opts.actionLabel && typeof opts.onAction === 'function');
  const durationMs = Math.max(1500, Number(opts?.durationMs) || (hasAction ? 5000 : 3000));

  t.classList.remove('toast-success', 'toast-error', 'toast-info', 'toast-has-action', 'hidden');
  t.classList.add(`toast-${resolvedType}`);
  if (hasAction) t.classList.add('toast-has-action');
  t.innerHTML = `<span class="toast-icon" aria-hidden="true">${iconSvg}</span><span class="toast-text">${escapeHtml(text)}</span>${
    hasAction ? `<button type="button" class="toast-action-btn">${escapeHtml(opts.actionLabel)}</button>` : ''
  }`;
  if (hasAction) {
    const actionBtn = t.querySelector('.toast-action-btn');
    if (actionBtn) {
      actionBtn.addEventListener('click', async () => {
        actionBtn.disabled = true;
        clearTimeout(showToast._timer);
        try {
          await opts.onAction();
        } finally {
          t.classList.add('hidden');
        }
      }, { once: true });
    }
  }
  t.setAttribute('role', 'status');
  t.setAttribute('aria-live', 'polite');
  t.setAttribute('aria-atomic', 'true');
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add('hidden'), durationMs);
}

async function copyText(text, msg = 'Đã sao chép thành công!') {
  if (!text) return;
  let copied = false;
  if (navigator?.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
  }
  if (!copied) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '-9999px';
      ta.style.left = '-9999px';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      copied = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch {}
  }
  if (copied) {
    showToast(msg);
  } else {
    showToast('Không thể tự động sao chép. Vui lòng sao chép thủ công!');
  }
}

function showConnectionNotice(message) {
  if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
  let notice = document.getElementById('connectionNotice');
  if (!notice) {
    notice = document.createElement('aside');
    notice.id = 'connectionNotice';
    notice.className = 'connection-notice';
    notice.setAttribute('role', 'alert');
    const text = document.createElement('span');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = 'Tải lại trang';
    retry.addEventListener('click', () => window.location.reload());
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'Đóng';
    dismiss.addEventListener('click', () => notice.remove());
    notice.append(text, retry, dismiss);
    document.body.prepend(notice);
  }
  notice.firstChild.textContent = message;
}

function hideConnectionNotice() {
  if (typeof document === 'undefined') return;
  document.getElementById('connectionNotice')?.remove();
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', hideConnectionNotice);
}

const SESSION_EXPECTED_LINK_PATHS = [
  '/api/convert',
  '/api/compare/shopee/link',
  '/api/compare/tiktok/link'
];

function isLinkAttributionUrl(url) {
  const s = String(url || '');
  return SESSION_EXPECTED_LINK_PATHS.some((p) => s.startsWith(p));
}

async function refreshAuthSession(options = {}) {
  if (typeof window !== 'undefined' && window.LilaSession && typeof window.LilaSession.refresh === 'function') {
    return window.LilaSession.refresh(options);
  }
  return null;
}

async function fetchRawWithAuthRetry(url, fetchOptions = {}) {
  const attempt = () =>
    fetch(url, {
      ...fetchOptions,
      credentials: 'same-origin',
      headers: {
        'X-Requested-With': 'XMLHttpRequest',
        ...(fetchOptions.headers || {})
      }
    });
  let res = await attempt();
  if (res.status === 401) {
    const refreshed = await refreshAuthSession({ reason: '401_retry' });
    if (refreshed) {
      res = await attempt();
    } else if (authToken) {
      await clearSession({ skipLogoutApi: true });
    }
  }
  return res;
}

if (typeof window !== 'undefined' && window.LilaSession && typeof window.LilaSession.configure === 'function') {
  window.LilaSession.configure({
    onSessionRefreshed(user, meta = {}) {
      if (!user) return;
      const prevCode = currentUser && currentUser.code ? String(currentUser.code) : '';
      authToken = 'httponly_cookie_session';
      currentUser = (meta.source === 'cross_tab' && !meta.accountSwitched && currentUser && prevCode && prevCode === String(user.code || ''))
        ? { ...currentUser, ...user }
        : user;
      safeStorage.set(
        USER_KEY,
        JSON.stringify({
          code: user.code,
          name: user.name,
          role: user.role
        })
      );
      syncAuthUi();
      if (meta.accountSwitched || (meta.source === 'cross_tab' && prevCode !== String(user.code || ''))) {
        void loadUserDashboard();
        void refreshGuestConversionAfterAuth(user);
      }
    },
    async onSessionExpired() {
      if (authToken) {
        await clearSession({ skipLogoutApi: true, preserveHomeInputs: true });
      }
    },
    async onLogoutSync() {
      if (authToken) {
        await clearSession({ skipLogoutApi: true });
      }
    },
    onVisibilityReturn() {
      if (authToken) {
        void loadUserDashboard();
      }
    }
  });
}

async function apiFetch(url, options = {}) {
  const anSessionId =
    typeof window !== 'undefined' && window.lilaAnalytics && typeof window.lilaAnalytics.getSessionId === 'function'
      ? window.lilaAnalytics.getSessionId()
      : '';
  const anVisitorId =
    typeof window !== 'undefined' && window.lilaAnalytics && typeof window.lilaAnalytics.getVisitorId === 'function'
      ? window.lilaAnalytics.getVisitorId()
      : '';
  const expectsLinkAuth = Boolean(authToken && isLinkAttributionUrl(url));
  const anPwa =
    typeof window !== 'undefined' && window.lilaAnalytics && typeof window.lilaAnalytics.isPwa === 'function'
      ? window.lilaAnalytics.isPwa() === true
      : false;
  const headers = {
    'Content-Type': 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(expectsLinkAuth ? { 'X-Lila-Session-Expected': '1' } : {}),
    ...(anSessionId ? { 'X-Analytics-Session': anSessionId } : {}),
    ...(anVisitorId ? { 'X-Analytics-Visitor': anVisitorId } : {}),
    ...(anPwa ? { 'X-Lila-Pwa': '1' } : {}),
    ...(options.headers || {})
  };

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 25000);

  let signal;
  if (options.signal) {
    if (typeof AbortSignal.any === 'function') {
      signal = AbortSignal.any([controller.signal, options.signal]);
    } else {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', () => controller.abort(), { once: true });
      }
      signal = controller.signal;
    }
  } else {
    signal = controller.signal;
  }

  try {
    const res = await fetch(url, {
      ...options,
      signal,
      headers,
      credentials: 'same-origin'
    });
    const data = await res.json().catch((err) => {
      if (err.name === 'AbortError' || timedOut) throw err;
      return {};
    });
    if (res.status === 401 && !url.includes('/api/auth/') && !options._retriedAfterRefresh) {
      const refreshedUser = await refreshAuthSession({ reason: '401_retry' });
      if (refreshedUser) {
        clearTimeout(timeoutId);
        return apiFetch(url, { ...options, _retriedAfterRefresh: true });
      }
      const isExpectedLink = expectsLinkAuth || data?.code === 'SESSION_REFRESH_REQUIRED';
      if (authToken) {
        await clearSession({ skipLogoutApi: true, preserveHomeInputs: isExpectedLink });
      }
      if (isExpectedLink) {
        clearTimeout(timeoutId);
        const msg = 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại để đơn hàng được tính hoàn tiền!';
        showToast(msg, 'error');
        if (typeof openAuthModal === 'function') {
          openAuthModal('login');
        }
        const expiredErr = new Error(msg);
        expiredErr.code = 'SESSION_EXPIRED';
        throw expiredErr;
      }
    } else if (res.status === 401 && authToken && !url.includes('/api/auth/')) {
      await clearSession({ skipLogoutApi: true });
    }
    if (!res.ok) {
      if (res.status >= 500 && !options.silentConnectionNotice) {
        showConnectionNotice('Máy chủ đang gặp lỗi. Vui lòng thử lại sau vài phút.');
      }
      const apiErr = new Error(data.error || `Lỗi kết nối (${res.status})`);
      apiErr.status = res.status;
      apiErr.code = data.code || '';
      apiErr.data = data;
      throw apiErr;
    }
    if (typeof hideConnectionNotice === 'function') {
      hideConnectionNotice();
    }
    return data;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.name === 'AbortError' || timedOut) {
      // If caller intentionally aborted via signal, preserve AbortError without masking as timeout
      if (options.signal?.aborted && !timedOut) {
        throw err;
      }
      const message = 'Kết nối quá lâu. Hãy kiểm tra Wi-Fi/4G/5G rồi tải lại trang. Nếu vừa gửi yêu cầu, hãy kiểm tra kết quả trước khi gửi lại.';
      if (!options.silentConnectionNotice) {
        showConnectionNotice(message);
      }
      throw new Error(message);
    }
    const errMsg = String(err?.message || '');
    const isNetworkErr =
      err instanceof TypeError ||
      errMsg.includes('Failed to fetch') ||
      errMsg.includes('Load failed') ||
      errMsg.includes('NetworkError');
    if (isNetworkErr) {
      const method = String(options.method || 'GET').toUpperCase();
      const canRetryGet =
        method === 'GET' &&
        !options._retriedNetwork &&
        !options.signal?.aborted &&
        navigator.onLine !== false;
      if (canRetryGet) {
        await new Promise((r) => setTimeout(r, 400));
        if (!options.signal?.aborted) {
          return apiFetch(url, { ...options, _retriedNetwork: true });
        }
      }
      const isHiddenTab = typeof document !== 'undefined' && document.visibilityState === 'hidden';
      const message = navigator.onLine === false
        ? 'Thiết bị đang mất mạng. Hãy bật Wi-Fi hoặc 4G/5G, tắt chế độ máy bay rồi tải lại trang.'
        : 'Không thể kết nối đến máy chủ. Hãy thử đổi Wi-Fi/4G/5G hoặc thử lại sau vài phút.';
      if (!options.silentConnectionNotice && !isHiddenTab) {
        showConnectionNotice(message);
      }
      throw new Error(message);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Lazy-load Admin CSS & JS bundles only when an Admin session is active
let adminAssetsPromise = null;

function ensureAdminAssetsLoaded() {
  if (typeof document === 'undefined' || !document.head) return Promise.resolve();
  if (adminAssetsPromise) return adminAssetsPromise;

  const loadStyle = (href) =>
    new Promise((resolve) => {
      if (document.querySelector(`link[href="${href}"]`)) return resolve();
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      link.onload = () => resolve();
      link.onerror = () => resolve();
      document.head.appendChild(link);
    });

  const loadScript = (src) =>
    new Promise((resolve) => {
      if (document.querySelector(`script[src="${src}"]`)) return resolve();
      const script = document.createElement('script');
      script.src = src;
      script.onload = () => resolve();
      script.onerror = () => resolve();
      document.head.appendChild(script);
    });

  adminAssetsPromise = Promise.all([
    loadStyle('/adminMobile.css?v=11'),
    loadScript('/csvImport.js?v=2.3.9'),
    loadScript('/tiktokReply.js?v=2'),
    loadScript('/adminMobile.js?v=6'),
    loadScript('/adminSettingsHub.js?v=4'),
    loadScript('/adminAnalytics.js?v=3')
  ]).then(() => true);

  return adminAssetsPromise;
}

// Lazy-load FAQ Help Center bundle (~31 KB) only when entering #view-guide / #faq
let faqAssetsPromise = null;

function ensureFaqLoaded() {
  if (typeof document === 'undefined' || !document.head) return Promise.resolve();
  if (typeof window !== 'undefined' && typeof window.refreshLilaFaqHelpCenter === 'function') {
    return Promise.resolve(true);
  }
  if (faqAssetsPromise) return faqAssetsPromise;
  faqAssetsPromise = new Promise((resolve) => {
    const src = '/faq.js?v=1.0.1';
    if (document.querySelector(`script[src="${src}"]`)) return resolve(true);
    const script = document.createElement('script');
    script.src = src;
    script.onload = () => resolve(true);
    script.onerror = () => {
      faqAssetsPromise = null;
      resolve(false);
    };
    document.head.appendChild(script);
  });
  return faqAssetsPromise;
}

// Track latest seen order/wallet watermarks for mobile bottom-nav notification dots
let latestUserActivitySnapshot = null;

function syncUserActivityNotifications(data) {
  if (!currentUser?.id || !data) return;
  const uid = currentUser.id;
  const ordTotal = Number(data.orderStatusCounts?.all ?? data.ordersPagination?.total ?? 0);
  const ordApproved = Number(data.orderStatusCounts?.approved ?? 0);
  const ledTotal = Number(data.ledgerPagination?.total ?? (data.ledger || []).length);
  const balAvail = Number(currentUser.balanceAvailable || 0);

  latestUserActivitySnapshot = { ordTotal, ordApproved, ledTotal, balAvail };

  const ordKey = `hts_seen_orders_${uid}`;
  const walKey = `hts_seen_wallet_${uid}`;
  const isViewingOrders = document.getElementById('view-orders')?.classList.contains('active');
  const isViewingWallet = document.getElementById('view-wallet')?.classList.contains('active');

  let seenOrders = null;
  let seenWallet = null;
  try {
    const rawOrd = safeStorage.get(ordKey);
    if (rawOrd) seenOrders = JSON.parse(rawOrd);
    const rawWal = safeStorage.get(walKey);
    if (rawWal) seenWallet = JSON.parse(rawWal);
  } catch {}

  const ordDot = document.getElementById('mobileOrdersNotifyDot');
  if (!seenOrders || isViewingOrders) {
    safeStorage.set(ordKey, JSON.stringify({ ordTotal, ordApproved }));
    ordDot?.classList.add('hidden');
  } else {
    const hasNewApproved = ordApproved > Number(seenOrders.ordApproved || 0);
    const hasNewOrders = ordTotal > Number(seenOrders.ordTotal || 0) || hasNewApproved;
    ordDot?.classList.toggle('hidden', !hasNewOrders);
    if (hasNewOrders && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      const shibaNotifySig = `${uid}:${ordTotal}:${ordApproved}`;
      if (window.__lilaLastShibaOrderSig !== shibaNotifySig) {
        window.__lilaLastShibaOrderSig = shibaNotifySig;
        window.dispatchEvent(new CustomEvent(hasNewApproved ? 'lila:cashback-confirmed' : 'lila:order-update'));
      }
    }
  }

  const walDot = document.getElementById('mobileWalletNotifyDot');
  if (!seenWallet || isViewingWallet) {
    safeStorage.set(walKey, JSON.stringify({ ledTotal, balAvail }));
    walDot?.classList.add('hidden');
  } else {
    const hasNewWallet = ledTotal > Number(seenWallet.ledTotal || 0) || balAvail > Number(seenWallet.balAvail || 0);
    walDot?.classList.toggle('hidden', !hasNewWallet);
  }
}

function markViewActivitySeen(viewName) {
  if (!currentUser?.id || !latestUserActivitySnapshot) return;
  const uid = currentUser.id;
  const { ordTotal, ordApproved, ledTotal, balAvail } = latestUserActivitySnapshot;
  if (viewName === 'orders') {
    safeStorage.set(`hts_seen_orders_${uid}`, JSON.stringify({ ordTotal, ordApproved }));
    document.getElementById('mobileOrdersNotifyDot')?.classList.add('hidden');
  } else if (viewName === 'wallet') {
    safeStorage.set(`hts_seen_wallet_${uid}`, JSON.stringify({ ledTotal, balAvail }));
    document.getElementById('mobileWalletNotifyDot')?.classList.add('hidden');
  }
}

function closeAllAppSheets() {
  if (typeof closeOrderDetailSheet === 'function') closeOrderDetailSheet();
  if (typeof setReferralSheetOpen === 'function') setReferralSheetOpen(false);
  if (typeof setWithdrawSheetOpen === 'function') setWithdrawSheetOpen(false);
  document.body?.classList?.remove('sheet-lock');
  window.LilaShiba?.sync?.();
}

// Navigation & History API
function switchView(viewName, updateHistory = true, options = {}) {
  closeAllAppSheets();
  let targetView = viewName;
  if (targetView === 'faq') {
    targetView = 'guide';
  }

  // Admin navigation guard: only authorized admin can activate view-admin
  if (targetView === 'admin') {
    if (!currentUser || currentUser.role !== 'admin') {
      showToast('Bạn không có quyền truy cập trang Quản trị.');
      switchView('home', true);
      return;
    }
  }

  document.querySelectorAll('.view-section').forEach((sec) => {
    sec.classList.toggle('active', sec.id === `view-${targetView}`);
  });
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    const navVal = btn.getAttribute('data-nav');
    btn.classList.toggle('active', navVal === targetView || (targetView === 'guide' && navVal === 'faq'));
  });

  if (
    targetView !== 'admin' &&
    currentUser?.role !== 'admin' &&
    typeof window !== 'undefined' &&
    window.lilaAnalytics &&
    typeof window.lilaAnalytics.trackPageView === 'function'
  ) {
    window.lilaAnalytics.trackPageView(targetView);
  }

  if (updateHistory) {
    try {
      history.pushState({ view: targetView }, '', `#${targetView}`);
    } catch {}
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try {
        window.scrollTo({ top: 0, behavior: 'auto' });
      } catch {}
    }
  }

  if (['wallet', 'orders'].includes(targetView)) {
    markViewActivitySeen(targetView);
  }
  if (['wallet', 'orders', 'account'].includes(targetView) && authToken && !options.skipReload) {
    loadUserDashboard();
  }
  if (targetView === 'admin' && authToken && currentUser?.role === 'admin' && !options.skipReload) {
    loadAdminDashboard();
  }
  if (targetView === 'leaderboard') {
    loadPublicLeaderboard();
  }
  if (targetView === 'guide') {
    void ensureFaqLoaded();
  }
  window.LilaShiba?.sync?.();
}

window.addEventListener('popstate', (e) => {
  const v = e.state?.view || window.location.hash.replace('#', '') || 'home';
  switchView(v, false);
});

// Event delegation for clicks across the app
document.body.addEventListener('click', (e) => {
  const navEl = e.target.closest('[data-nav]');
  if (navEl) {
    e.preventDefault();
    switchView(navEl.getAttribute('data-nav'));
    return;
  }

  const hbTabBtn = e.target.closest('[data-hb-tab]');
  if (hbTabBtn) {
    const tab = hbTabBtn.getAttribute('data-hb-tab');
    document.querySelectorAll('.hb-tab').forEach((btn) => {
      const isActive = btn.getAttribute('data-hb-tab') === tab;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    document.querySelectorAll('.hb-panel').forEach((panel) => {
      const isMatch = panel.id === `hb-panel-${tab}`;
      panel.classList.toggle('active', isMatch);
      panel.classList.toggle('hidden', !isMatch);
    });
    return;
  }

  const walletTabBtn = e.target.closest('[data-wallet-tab]');
  if (walletTabBtn) {
    const tab = walletTabBtn.getAttribute('data-wallet-tab');
    document.querySelectorAll('[data-wallet-tab]').forEach((btn) => {
      const isActive = btn.getAttribute('data-wallet-tab') === tab;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    document.getElementById('walletTabWithdrawals')?.classList.toggle('hidden', tab !== 'withdrawals');
    document.getElementById('walletTabLedger')?.classList.toggle('hidden', tab !== 'ledger');
    return;
  }

  const orderStatusBtn = e.target.closest('[data-order-status]');
  if (orderStatusBtn) {
    activeOrderStatusFilter = orderStatusBtn.getAttribute('data-order-status') || 'all';
    document.querySelectorAll('[data-order-status]').forEach((btn) => {
      const isActive = btn.getAttribute('data-order-status') === activeOrderStatusFilter;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    if (authToken) {
      userOrdersPage = 1;
      loadUserOrdersPage(1);
    } else {
      renderUserOrdersTable(userOrdersCache);
    }
    return;
  }

  const wdFilterBtn = e.target.closest('[data-wd-filter]');
  if (wdFilterBtn) {
    activeWalletWdFilter = wdFilterBtn.getAttribute('data-wd-filter') || 'all';
    document.querySelectorAll('[data-wd-filter]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-wd-filter') === activeWalletWdFilter);
    });
    renderUserWithdrawalsHistory();
    return;
  }

  const ledgerFilterBtn = e.target.closest('[data-ledger-filter]');
  if (ledgerFilterBtn) {
    activeWalletLedgerFilter = ledgerFilterBtn.getAttribute('data-ledger-filter') || 'all';
    document.querySelectorAll('[data-ledger-filter]').forEach((b) => {
      b.classList.toggle('active', b.getAttribute('data-ledger-filter') === activeWalletLedgerFilter);
    });
    renderUserLedgerHistory();
    return;
  }

  const orderPlatBtn = e.target.closest('[data-order-platform]');
  if (orderPlatBtn) {
    activeOrderPlatformFilter = orderPlatBtn.getAttribute('data-order-platform') || 'all';
    document.querySelectorAll('[data-order-platform]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-order-platform') === activeOrderPlatformFilter);
    });
    if (authToken) {
      userOrdersPage = 1;
      loadUserOrdersPage(1);
    } else {
      renderUserOrdersTable(userOrdersCache);
    }
    return;
  }

  const copyOrdSnBtn = e.target.closest('[data-copy-order-sn]');
  if (copyOrdSnBtn) {
    e.stopPropagation();
    const sn = copyOrdSnBtn.getAttribute('data-copy-order-sn') || '';
    if (sn) {
      copyText(sn, `Đã sao chép mã đơn #${sn}`);
      copyOrdSnBtn.classList.add('is-copied');
      setTimeout(() => copyOrdSnBtn.classList.remove('is-copied'), 1600);
    }
    return;
  }

  if (e.target.closest('#resetOrderFiltersBtn')) {
    resetUserOrderFilters();
    return;
  }

  if (e.target.closest('#retryOrdersLoadBtn')) {
    loadUserOrdersPage(userOrdersPage || 1);
    return;
  }

  if (e.target.closest('#closeOrderDetailSheetBtn') || e.target === document.getElementById('orderDetailSheetOverlay')) {
    closeOrderDetailSheet();
    return;
  }

  const detailNavBtn = e.target.closest('#orderDetailSheetOverlay [data-nav]');
  if (detailNavBtn) {
    closeOrderDetailSheet();
    // let the normal [data-nav] handler switch views right below
  }

  const detailRow = e.target.closest('[data-order-detail-id]');
  if (detailRow) {
    openOrderDetailSheet(detailRow.getAttribute('data-order-detail-id'));
    return;
  }

  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const copyMsg = copyBtn.getAttribute('data-copy-msg') || 'Đã sao chép thành công!';
    copyText(copyBtn.getAttribute('data-copy'), copyMsg);
    return;
  }

  const openAuthEl = e.target.closest('[data-open-auth]');
  if (openAuthEl) {
    openAuthModal(openAuthEl.getAttribute('data-open-auth') || 'login');
    return;
  }

  // Click on affiliate single input auto-selects text without inline onclick
  const affInput = e.target.closest('.aff-single-input');
  if (affInput) {
    affInput.select();
    return;
  }

  const qrBtn = e.target.closest('[data-vietqr]');
  if (qrBtn) {
    const rawImgUrl = qrBtn.getAttribute('data-vietqr') || '';
    const info = qrBtn.getAttribute('data-vietqr-info') || '';
    // Use raw unescaped URL with literal '&' for direct element.src property assignment
    const cleanImgUrl = rawImgUrl.replace(/&amp;/g, '&');
    const safeQr = safeHttpsUrl(cleanImgUrl, true);
    if (
      safeQr &&
      (safeQr.startsWith('https://img.vietqr.io/') || safeQr.startsWith('https://api.vietqr.io/'))
    ) {
      const modalImg = document.getElementById('vietQrModalImg');
      const modalInfo = document.getElementById('vietQrModalInfo');
      const modal = document.getElementById('vietQrModal');
      if (modalImg) modalImg.src = safeQr;
      if (modalInfo) modalInfo.textContent = info;
      modal?.classList.remove('hidden');
    } else {
      showToast('Đường dẫn VietQR không hợp lệ.');
    }
  }
});

on('closeVietQrModalBtn', 'click', () => {
  document.getElementById('vietQrModal')?.classList.add('hidden');
});

// Modal close on backdrop click & Escape key
document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      backdrop.classList.add('hidden');
    }
  });
});

// Modal a11y: Escape to close topmost dialog & Tab / Shift+Tab focus trap cycling
window.addEventListener('keydown', (e) => {
  const openModal =
    document.querySelector('#confirmActionModal:not(.hidden)') ||
    document.querySelector('.modal-backdrop:not(.hidden)');
  if (!openModal) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    if (openModal.id === 'confirmActionModal') {
      document.getElementById('confirmModalCancelBtn')?.click();
    } else {
      openModal.classList.add('hidden');
    }
    return;
  }

  if (e.key === 'Tab') {
    const focusableSelectors =
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    const focusables = Array.from(openModal.querySelectorAll(focusableSelectors)).filter(
      (el) => el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement
    );

    if (focusables.length === 0) {
      e.preventDefault();
      return;
    }

    const firstEl = focusables[0];
    const lastEl = focusables[focusables.length - 1];

    if (e.shiftKey) {
      if (document.activeElement === firstEl || !openModal.contains(document.activeElement)) {
        e.preventDefault();
        lastEl.focus();
      }
    } else {
      if (document.activeElement === lastEl || !openModal.contains(document.activeElement)) {
        e.preventDefault();
        firstEl.focus();
      }
    }
  }
});

let isBalanceHidden = safeStorage.get('hts_hide_balance') === '1';

let latestPendingWithdrawn = 0;
let latestUserWithdrawals = [];
let latestUserLedger = [];
let activeWalletWdFilter = 'all';
let activeWalletLedgerFilter = 'all';

function updateBalancePrivacyDisplay() {
  const maskText = '••••••đ';
  const availNum = Number(currentUser?.balanceAvailable || 0);
  const avail = currentUser ? fmtVnd(availNum) : '0đ';
  const pend = currentUser ? fmtVnd(currentUser.balancePending) : '0đ';
  const earned = currentUser ? fmtVnd(currentUser.totalEarned) : '0đ';
  const withdrawn = currentUser ? fmtVnd(currentUser.totalWithdrawn) : '0đ';
  const pendWd = fmtVnd(latestPendingWithdrawn);

  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };

  setTxt('headerUserBalance', isBalanceHidden ? '••••đ' : avail);
  setTxt('statAvailable', isBalanceHidden ? maskText : avail);
  setTxt('statPending', isBalanceHidden ? maskText : pend);
  setTxt('statTotalEarned', isBalanceHidden ? maskText : earned);
  setTxt('statWithdrawn', isBalanceHidden ? maskText : withdrawn);
  setTxt('statPendingWithdraw', isBalanceHidden ? maskText : pendWd);
  setTxt('userOrdSummaryPending', isBalanceHidden ? maskText : pend);
  setTxt('userOrdSummaryApproved', isBalanceHidden ? maskText : earned);

  const pendWdPill = document.getElementById('walletPendingWithdrawPill');
  if (pendWdPill) pendWdPill.classList.toggle('hidden', latestPendingWithdrawn <= 0);

  const negAlert = document.getElementById('walletNegativeBalanceAlert');
  if (negAlert) negAlert.classList.toggle('hidden', !(currentUser && availNum < 0));

  const amtInput = document.getElementById('withdrawAmountInput');
  const minW = numOr(publicConfig.minWithdrawAmount, 50000);
  if (amtInput) amtInput.setAttribute('min', String(minW));

  const privacyBtn = document.getElementById('toggleBalancePrivacyBtn');
  if (privacyBtn) {
    privacyBtn.innerHTML = isBalanceHidden
      ? `${UI_ICONS.eye}<span>Hiện số dư</span>`
      : `${UI_ICONS.eyeOff}<span>Ẩn số dư</span>`;
    privacyBtn.setAttribute('aria-pressed', isBalanceHidden ? 'true' : 'false');
  }
}

function updateWithdrawProgressBar() {
  const barBox = document.getElementById('withdrawThresholdBar');
  const textEl = document.getElementById('withdrawProgressText');
  const pctEl = document.getElementById('withdrawProgressPercent');
  const fillEl = document.getElementById('withdrawProgressFill');
  if (!barBox || !textEl || !pctEl || !fillEl) return;

  const minAmount = numOr(publicConfig.minWithdrawAmount, 50000);
  const available = Number(currentUser?.balanceAvailable || 0);
  const pct = minAmount > 0 ? Math.min(100, Math.max(0, Math.round((available / minAmount) * 100))) : 100;

  fillEl.style.width = `${pct}%`;
  pctEl.textContent = `${pct}%`;

  if (available >= minAmount) {
    barBox.classList.add('eligible');
    textEl.innerHTML = `<span class="inline-icon-row">${UI_ICONS.checkCircle}<span>Bạn đã đủ điều kiện rút tiền ngay!</span></span>`;
  } else {
    barBox.classList.remove('eligible');
    const remaining = Math.max(0, minAmount - available);
    textEl.textContent = `Cần thêm ${fmtVnd(remaining)} để đạt hạn mức tối thiểu (${fmtVnd(minAmount)})`;
  }
}

const walletPayoutState = { lastBank: '' };
const accountPayoutState = { lastBank: '' };

function isInAppWebView() {
  if (typeof navigator === 'undefined' || !navigator.userAgent) return false;
  const ua = String(navigator.userAgent || '');
  return (
    /(?:Zalo|FBAN|FBAV|FB_IAB|Orca-Android|Instagram|MicroMessenger|BytedanceWebview|musical_ly|TikTok|Telegram)/i.test(
      ua
    ) ||
    /\bLine\//i.test(ua) ||
    /;\s*wv\)/i.test(ua) ||
    (/Android/i.test(ua) && /Version\/[\d.]+\s+Chrome\//i.test(ua))
  );
}

function syncPayoutMethodFields({
  methodSelectId,
  bankGroupId,
  bankSelectId,
  accLabelId,
  accInputId,
  ownerLabelId,
  stateObj,
  preferredMethod = null
}) {
  const methodEl = document.getElementById(methodSelectId);
  const bankGroupEl = document.getElementById(bankGroupId);
  const bankSelectEl = document.getElementById(bankSelectId);
  const accLabelEl = document.getElementById(accLabelId);
  const accInputEl = document.getElementById(accInputId);
  const ownerLabelEl = document.getElementById(ownerLabelId);
  if (!methodEl || !bankSelectEl) return;

  if (preferredMethod === 'momo' || preferredMethod === 'bank') {
    methodEl.value = preferredMethod;
  }

  const isMomo = methodEl.value === 'momo';
  if (isMomo) {
    if (bankSelectEl.value && bankSelectEl.value !== 'MoMo') {
      stateObj.lastBank = bankSelectEl.value;
    }
    bankSelectEl.value = 'MoMo';
    bankGroupEl?.classList.add('hidden');
    if (accLabelEl) accLabelEl.textContent = 'Số điện thoại ví MoMo';
    if (accInputEl) accInputEl.placeholder = 'Nhập SĐT đăng ký ví MoMo (VD: 0912345678)...';
    if (ownerLabelEl) ownerLabelEl.textContent = 'Họ tên chủ ví MoMo (Không dấu)';
  } else {
    bankGroupEl?.classList.remove('hidden');
    if (bankSelectEl.value === 'MoMo') {
      bankSelectEl.value = stateObj.lastBank && stateObj.lastBank !== 'MoMo' ? stateObj.lastBank : '';
    }
    if (accLabelEl) accLabelEl.textContent = 'Số tài khoản ngân hàng';
    if (accInputEl) accInputEl.placeholder = 'Nhập chính xác số tài khoản ngân hàng...';
    if (ownerLabelEl) ownerLabelEl.textContent = 'Tên chủ tài khoản (Không dấu)';
  }
}

function syncAccountBankPasswordRequirement() {
  const savedAcc = String(currentUser?.bankAccount || '').replace(/\s+/g, '');
  const savedBank = String(currentUser?.bankName || '').trim();
  const savedEmail = String(currentUser?.email || '').trim().toLowerCase();
  const newAcc = String(document.getElementById('accBankAccount')?.value || '').replace(/\s+/g, '');
  const newBank = String(document.getElementById('accBankName')?.value || '').trim();
  const newEmail = String(document.getElementById('accProfileEmail')?.value || '').trim().toLowerCase();
  const isBankEdited = Boolean(newAcc || newBank);
  const isEmailChanged = document.getElementById('accProfileEmail') && newEmail !== savedEmail;
  const required =
    Boolean(isEmailChanged) ||
    (isBankEdited &&
      ((newAcc && newAcc !== savedAcc) || (newBank && newBank !== savedBank)));
  const pwdGroup = document.getElementById('accBankPasswordGroup');
  const pwdInput = document.getElementById('accBankCurrentPassword');
  pwdGroup?.classList.toggle('hidden', !required);
  if (pwdInput) pwdInput.required = required;
  return required;
}

function isSafeAvatarUrl(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  return trimmed.startsWith('/api/avatars/') || trimmed.startsWith('https://');
}

function renderAvatarEl(el, avatarUrl, fallbackInitial, altText = 'Ảnh đại diện') {
  if (!el) return;
  const safeInitial = String(fallbackInitial || 'U').trim().charAt(0).toUpperCase() || 'U';
  if (isSafeAvatarUrl(avatarUrl)) {
    const existingImg = el.querySelector('img');
    if (existingImg && existingImg.getAttribute('src') === avatarUrl) return;
    el.textContent = '';
    const img = document.createElement('img');
    img.src = avatarUrl;
    img.alt = altText;
    img.loading = 'lazy';
    img.decoding = 'async';
    img.onerror = () => {
      el.textContent = safeInitial;
    };
    el.appendChild(img);
  } else {
    el.textContent = safeInitial;
  }
}

function syncUserAvatarEverywhere(user) {
  const displayName = user?.name || 'Thành viên';
  const initial = displayName.trim().charAt(0).toUpperCase() || 'U';
  const avatarUrl = user && isSafeAvatarUrl(user.avatarUrl) ? user.avatarUrl : '';

  const accAvt = document.getElementById('accountAvatarInitial');
  const hdrAvt = document.getElementById('headerUserAvatar');
  renderAvatarEl(accAvt, avatarUrl, initial, displayName);
  renderAvatarEl(hdrAvt, avatarUrl, initial, displayName);

  const frameCls = typeof window.getAvatarFrameClass === 'function'
    ? window.getAvatarFrameClass(user?.activeCosmetics)
    : '';
  [accAvt, hdrAvt].forEach((el) => {
    if (!el) return;
    el.classList.remove('lila-frame-gold', 'lila-frame-silver', 'lila-frame-bronze', 'lila-frame-top10');
    if (frameCls) el.classList.add(frameCls);
  });
  if (typeof window.renderAccountLoyaltyCard === 'function') {
    window.renderAccountLoyaltyCard(user);
  }

  const mobileAvatarEl = document.getElementById('mobileNavAccountAvatar');
  const mobileIconSvg = document.getElementById('mobileNavAccountIconSvg');
  if (mobileAvatarEl && mobileIconSvg) {
    if (user && avatarUrl) {
      renderAvatarEl(mobileAvatarEl, avatarUrl, initial, displayName);
      mobileAvatarEl.classList.remove('hidden');
      mobileIconSvg.classList.add('hidden');
    } else {
      mobileAvatarEl.textContent = '';
      mobileAvatarEl.classList.add('hidden');
      mobileIconSvg.classList.remove('hidden');
    }
  }
}

function maskBankAccountNumber(raw) {
  const clean = String(raw || '').replace(/\s+/g, '');
  if (!clean) return '';
  if (clean.length <= 4) return clean;
  return `••••${clean.slice(-4)}`;
}

function getVipTierLabel(tierCode) {
  const key = String(tierCode || 'bronze').toLowerCase();
  if (key.includes('diamond') || key.includes('kim')) return 'Kim Cương';
  if (key.includes('gold') || key.includes('vàng')) return 'Vàng';
  if (key.includes('silver') || key.includes('bạc')) return 'Bạc';
  return 'Đồng';
}

function syncAccountProfileUi({ populateForm = false } = {}) {
  if (!currentUser) return;
  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  const displayName = currentUser.name || 'Thành viên';
  syncUserAvatarEverywhere(currentUser);
  setTxt('accountUserName', displayName);
  setTxt('accountUserPhone', currentUser.phone || 'Chưa cập nhật SĐT');
  setTxt('accountUserCode', currentUser.code || '...');

  const vipBadgeEl = document.getElementById('accountUserVipBadge');
  if (vipBadgeEl) {
    const tierCode = currentUser.vipTier || 'bronze';
    vipBadgeEl.innerHTML = `${renderVipBadgeSvg(tierCode, false)}<span>Hạng ${escapeHtml(getVipTierLabel(tierCode))}</span>`;
    vipBadgeEl.classList.remove('hidden');
  }
  renderAccountPersonalBoostBadge(currentPersonalBoostPublic);

  const bankSummaryEl = document.getElementById('accountBankSummary');
  if (bankSummaryEl) {
    if (currentUser.bankName && currentUser.bankAccount) {
      const maskedAcc = maskBankAccountNumber(currentUser.bankAccount);
      const ownerPart = currentUser.bankOwner ? ` • ${escapeHtml(currentUser.bankOwner)}` : '';
      bankSummaryEl.innerHTML = `${UI_ICONS.landmark}<span class="profile-bank-text">${escapeHtml(currentUser.bankName)} • ${escapeHtml(maskedAcc)}${ownerPart}</span><span class="profile-bank-edit">Sửa ›</span>`;
    } else {
      bankSummaryEl.innerHTML = `${UI_ICONS.landmark}<span class="profile-bank-text">Chưa lưu tài khoản nhận tiền</span><span class="profile-bank-edit">Thiết lập ›</span>`;
    }
  }

  const profilePanel = document.getElementById('accProfilePanel');
  const isEditingProfile =
    profilePanel &&
    !profilePanel.classList.contains('hidden') &&
    profilePanel.contains(document.activeElement);

  if (populateForm || !isEditingProfile) {
    const nameInput = document.getElementById('accProfileName');
    const emailInput = document.getElementById('accProfileEmail');
    const accBankSelect = document.getElementById('accBankName');
    const accBankAccInput = document.getElementById('accBankAccount');
    const accBankOwnerInput = document.getElementById('accBankOwner');
    if (nameInput) nameInput.value = currentUser.name || '';
    if (emailInput) emailInput.value = currentUser.email || '';
    if (accBankSelect) accBankSelect.value = currentUser.bankName || '';
    if (accBankAccInput) accBankAccInput.value = currentUser.bankAccount || '';
    if (accBankOwnerInput) accBankOwnerInput.value = currentUser.bankOwner || '';
    const inferredMethod = currentUser.bankName === 'MoMo' ? 'momo' : 'bank';
    if (currentUser.bankName && currentUser.bankName !== 'MoMo') {
      accountPayoutState.lastBank = currentUser.bankName;
    }
    syncPayoutMethodFields({
      methodSelectId: 'accBankMethod',
      bankGroupId: 'accBankNameGroup',
      bankSelectId: 'accBankName',
      accLabelId: 'accBankAccountLabel',
      accInputId: 'accBankAccount',
      ownerLabelId: 'accBankOwnerLabel',
      stateObj: accountPayoutState,
      preferredMethod: inferredMethod
    });
    syncAccountBankPasswordRequirement();
  }
  if (typeof syncLeaderboardPrivacyButton === 'function') {
    syncLeaderboardPrivacyButton();
  }
}

// Sync Auth UI
function syncAuthUi() {
  const navAuthArea = document.getElementById('navAuthArea');
  const navUserArea = document.getElementById('navUserArea');
  const navAdminBtn = document.getElementById('navAdminBtn');
  const mobileNavAdminBtn = document.getElementById('mobileNavAdminBtn');
  const headerMobileAdminBtn = document.getElementById('headerMobileAdminBtn');
  const accountAdminMenuBtn = document.getElementById('accountAdminMenuBtn');
  const walletGuestPrompt = document.getElementById('walletGuestPrompt');
  const walletAuthenticatedContent = document.getElementById('walletAuthenticatedContent');
  const ordersGuestPrompt = document.getElementById('ordersGuestPrompt');
  const ordersAuthenticatedContent = document.getElementById('ordersAuthenticatedContent');
  const accountGuestPrompt = document.getElementById('accountGuestPrompt');
  const accountAuthenticatedContent = document.getElementById('accountAuthenticatedContent');

  if (authToken && currentUser) {
    document.body.classList.add('is-authenticated');
    navAuthArea?.classList.add('hidden');
    navUserArea?.classList.remove('hidden');
    walletGuestPrompt?.classList.add('hidden');
    walletAuthenticatedContent?.classList.remove('hidden');
    ordersGuestPrompt?.classList.add('hidden');
    ordersAuthenticatedContent?.classList.remove('hidden');
    accountGuestPrompt?.classList.add('hidden');
    accountAuthenticatedContent?.classList.remove('hidden');

    const headerNameEl = document.getElementById('headerUserName');
    if (headerNameEl) headerNameEl.textContent = currentUser.name || '';
    updateBalancePrivacyDisplay();
    updateWithdrawProgressBar();
    syncAccountProfileUi();

    const isAdmin = currentUser.role === 'admin';
    navAdminBtn?.classList.toggle('hidden', !isAdmin);
    // Keep Mobile Bottom Nav strictly 5 items; expose Admin shortcut in top header & Account menu.
    mobileNavAdminBtn?.classList.add('hidden');
    headerMobileAdminBtn?.classList.toggle('hidden', !isAdmin);
    accountAdminMenuBtn?.classList.toggle('hidden', !isAdmin);
    if (isAdmin) {
      ensureAdminAssetsLoaded();
    }
  } else {
    document.body.classList.remove('is-authenticated');
    syncUserAvatarEverywhere(null);
    navAuthArea?.classList.remove('hidden');
    navUserArea?.classList.add('hidden');
    navAdminBtn?.classList.add('hidden');
    mobileNavAdminBtn?.classList.add('hidden');
    headerMobileAdminBtn?.classList.add('hidden');
    accountAdminMenuBtn?.classList.add('hidden');
    document.getElementById('mobileOrdersNotifyDot')?.classList.add('hidden');
    document.getElementById('mobileWalletNotifyDot')?.classList.add('hidden');
    walletGuestPrompt?.classList.remove('hidden');
    walletAuthenticatedContent?.classList.add('hidden');
    ordersGuestPrompt?.classList.remove('hidden');
    ordersAuthenticatedContent?.classList.add('hidden');
    accountGuestPrompt?.classList.remove('hidden');
    accountAuthenticatedContent?.classList.add('hidden');
  }
}

const PENDING_AFF_ACTION_KEY = 'lila_pending_aff_action_v1';
const PENDING_AFF_ACTION_TTL_MS = 5 * 60 * 1000;
let pendingAutoConvertAfterAuth = false;
let resetHomeDealClientState = () => {};

function getAffiliateCacheUserScope() {
  if (!authToken) return 'guest';
  const stableKey = String(currentUser?.code || currentUser?.id || '').trim();
  return stableKey ? `u:${stableKey}` : '';
}

function savePendingAffiliateAction(action) {
  if (!action || typeof action !== 'object') return;
  try {
    sessionStorage.setItem(
      PENDING_AFF_ACTION_KEY,
      JSON.stringify({ ...action, createdAt: Date.now() })
    );
  } catch (_) {}
}

function clearPendingAffiliateAction() {
  try {
    sessionStorage.removeItem(PENDING_AFF_ACTION_KEY);
  } catch (_) {}
}

function consumePendingAffiliateAction() {
  try {
    const raw = sessionStorage.getItem(PENDING_AFF_ACTION_KEY);
    sessionStorage.removeItem(PENDING_AFF_ACTION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (Date.now() - Number(parsed.createdAt || 0) > PENDING_AFF_ACTION_TTL_MS) return null;
    return parsed;
  } catch (_) {
    return null;
  }
}

function resetAllAffiliateClientCaches({ clearDom = true, clearCompareSection = true } = {}) {
  if (typeof createdTikTokCompareLinks !== 'undefined' && createdTikTokCompareLinks) {
    createdTikTokCompareLinks.clear();
  }
  if (clearDom && clearCompareSection && typeof resetTikTokComparison === 'function') {
    resetTikTokComparison();
  } else if (clearDom) {
    document.querySelectorAll('#tiktokCompareSection .tt-compare-card-feedback').forEach((el) => {
      el.innerHTML = '';
    });
  }
  if (typeof resetHomeDealClientState === 'function') {
    resetHomeDealClientState({ clearDom });
  }
}

function setSession(_token, user, meta = {}) {
  const prevUserCode = String(currentUser?.code || '').trim().toUpperCase();
  const nextUserCode = String(user?.code || '').trim().toUpperCase();
  const isDifferentAccount = Boolean(prevUserCode && nextUserCode && prevUserCode !== nextUserCode);
  const isGuestToMember = !authToken && Boolean(nextUserCode);

  authToken = 'httponly_cookie_session';
  currentUser = user;
  if (isDifferentAccount) {
    resetAllAffiliateClientCaches({ clearDom: true, clearCompareSection: true });
  } else if (isGuestToMember) {
    // Wipe guest link caches & rendered feedback links without destroying product cards so pending action can resume
    resetAllAffiliateClientCaches({ clearDom: true, clearCompareSection: false });
  }
  if (typeof window !== 'undefined' && window.LilaSession && typeof window.LilaSession.markAuthenticated === 'function') {
    window.LilaSession.markAuthenticated(user, meta?.accessExpiresAt || null, {
      emitType: meta?.emitType || null
    });
  }
  safeStorage.remove(TOKEN_KEY);
  // Only store minimal non-sensitive identity in localStorage; balance/account loaded from /api/user/me
  safeStorage.set(
    USER_KEY,
    JSON.stringify({
      code: user.code,
      name: user.name,
      role: user.role
    })
  );
  syncAuthUi();
  loadUserDashboard();
  refreshGuestConversionAfterAuth(user);
}

async function clearSession({ skipLogoutApi = false, preserveHomeInputs = false } = {}) {
  const preservedInput = preserveHomeInputs ? (document.getElementById('productUrlInput')?.value?.trim() || '') : '';
  const hadVisibleConversion = Boolean(
    preserveHomeInputs &&
    preservedInput &&
    (
      (conversionResultSection && !conversionResultSection.classList.contains('hidden')) ||
      (instantPreviewArea && !instantPreviewArea.classList.contains('hidden')) ||
      extractConvertibleUrlCandidate(preservedInput)
    )
  );
  authToken = '';
  currentUser = null;
  currentPersonalBoostPublic = null;
  renderAccountPersonalBoostBadge(null);
  const pbRowOnLogout = document.getElementById('userPersonalBoostRow');
  const pbBadgeOnLogout = document.getElementById('userPersonalBoostBadge');
  const pbNoteOnLogout = document.getElementById('userPersonalBoostNote');
  if (pbBadgeOnLogout) {
    pbBadgeOnLogout.textContent = '';
    pbBadgeOnLogout.classList.remove('is-exhausted');
  }
  if (pbNoteOnLogout) {
    pbNoteOnLogout.textContent = '';
    pbNoteOnLogout.classList.add('hidden');
  }
  if (pbRowOnLogout) pbRowOnLogout.classList.add('hidden');
  if (typeof window !== 'undefined' && window.LilaSession && typeof window.LilaSession.markLoggedOut === 'function') {
    window.LilaSession.markLoggedOut({ broadcast: !skipLogoutApi });
  }
  lastConvertedGuestText = preservedInput;
  pendingAutoConvertAfterAuth = hadVisibleConversion;
  if (!preserveHomeInputs) {
    clearPendingAffiliateAction();
  }
  lastPreviewedGuestUrl = '';
  walletPayoutState.lastBank = '';
  accountPayoutState.lastBank = '';
  userOrderStatusCountsCache = null;
  latestUserActivitySnapshot = null;
  activeOrderStatusFilter = 'all';
  activeOrderPlatformFilter = 'all';
  // ERR-06: Clear all client affiliate link caches & rendered Compare/Deals links so next user never inherits previous user's clickId
  resetAllAffiliateClientCaches({ clearDom: true, clearCompareSection: true });
  safeStorage.remove(TOKEN_KEY);
  safeStorage.remove(USER_KEY);
  if (conversionResultSection) conversionResultSection.classList.add('hidden');
  if (instantPreviewArea) instantPreviewArea.classList.add('hidden');
  if (resultCardsList) resultCardsList.innerHTML = '';
  document.getElementById('accProfilePanel')?.classList.add('hidden');
  document.getElementById('accPasswordPanel')?.classList.add('hidden');
  document.getElementById('toggleAccProfileBtn')?.classList.remove('active');
  document.getElementById('toggleAccPasswordBtn')?.classList.remove('active');
  if (!skipLogoutApi) {
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Requested-With': 'XMLHttpRequest' }
      });
    } catch (err) {
      console.warn('Logout network notice:', err);
    }
  }
  syncAuthUi();
  switchView('home');
}

// Floating Zalo Community Widget
function applyZaloWidget(cfg) {
  const box = document.getElementById('floatingZaloWidget');
  const link = document.getElementById('floatingZaloLink');
  if (!box || !link) return;

  const groupUrl = cfg?.zaloGroupUrl || '';
  const isEnabled = cfg?.zaloWidgetEnabled !== false;
  // Chỉ kích hoạt nếu server xác nhận bật và URL bắt đầu bằng https://zalo.me/
  const ok = isEnabled && /^https:\/\/zalo\.me\//.test(groupUrl);

  box.classList.toggle('hidden', !ok);
  if (ok) {
    link.href = groupUrl;
  }
}

// Public Settings & Config Application
function applyPublicSettings(data) {
  if (!data) return;
  publicConfig = { ...publicConfig, ...data };
  const navSiteNameEl = document.getElementById('navSiteName');
  if (navSiteNameEl && publicConfig.siteName) navSiteNameEl.textContent = publicConfig.siteName;
  const minLabel = document.getElementById('minWithdrawLabel');
  if (minLabel) minLabel.textContent = fmtVnd(publicConfig.minWithdrawAmount);
  document.querySelectorAll('[data-config="cashbackPercent"]').forEach((el) => {
    el.textContent = `${publicConfig.cashbackPercent}%`;
  });
  document.querySelectorAll('[data-config="minWithdrawAmount"]').forEach((el) => {
    el.textContent = fmtVnd(publicConfig.minWithdrawAmount);
  });
  document.querySelectorAll('[data-config="referralBountyAmount"]').forEach((el) => {
    el.textContent = fmtVnd(publicConfig.referralBountyAmount ?? 10000);
  });

  applyZaloWidget(publicConfig);
  updateWithdrawProgressBar();
}

// Public Config
async function initPublicConfig() {
  try {
    const data = await apiFetch('/api/public-config', { silentConnectionNotice: true });
    applyPublicSettings(data);
    window.lilaPublicConfig = data;
    window.publicConfig = data;
    if (typeof window.refreshLilaFaqHelpCenter === 'function') window.refreshLilaFaqHelpCenter();
  } catch (err) {
    console.warn('Init public config notice:', err);
  }
}

// Auth Modal Logic
const authModal = document.getElementById('authModal');
function getForgotZaloHref() {
  const rawSupport = String(publicConfig?.supportZalo || '').trim();
  if (/^https?:\/\//i.test(rawSupport)) return rawSupport;
  const digits = rawSupport.replace(/\D/g, '');
  if (digits.length >= 8) return `https://zalo.me/${digits}`;
  return publicConfig?.zaloGroupUrl || 'https://zalo.me/g/cl2cmiseoqienusnrbyr';
}

function openAuthModal(tab = 'login') {
  if (!authModal) return;
  authModal.classList.remove('hidden');
  document.querySelectorAll('.auth-tab').forEach((t) => {
    t.classList.toggle('active', t.getAttribute('data-auth-tab') === tab);
  });
  document.getElementById('loginFormBox')?.classList.toggle('hidden', tab !== 'login');
  document.getElementById('registerFormBox')?.classList.toggle('hidden', tab !== 'register');
  document.getElementById('forgotPasswordBox')?.classList.toggle('hidden', tab !== 'forgot');
  const titleEl = document.getElementById('authModalTitle');
  if (titleEl) {
    titleEl.textContent =
      tab === 'forgot'
        ? 'Quên mật khẩu'
        : tab === 'login'
          ? 'Đăng nhập tài khoản'
          : 'Đăng ký tài khoản';
  }
  if (tab === 'forgot') {
    document.getElementById('forgotStep1Form')?.classList.remove('hidden');
    document.getElementById('forgotStep2Form')?.classList.add('hidden');
    const zaloBtn = document.getElementById('forgotZaloSupportBtn');
    if (zaloBtn) zaloBtn.href = getForgotZaloHref();
    const loginId = document.getElementById('loginIdentifier')?.value?.trim() || '';
    const forgotId = document.getElementById('forgotIdentifier');
    if (forgotId && loginId && !forgotId.value) forgotId.value = loginId;
  }

  const savedRef =
    safeStorage.get('saved_ref_code', localStorage) ||
    safeStorage.get('hoantienshop_ref', sessionStorage);
  const regRefInput = document.getElementById('regRefCode');
  const regRefNotice = document.getElementById('regRefNotice');
  if (savedRef && regRefInput && !regRefInput.value) {
    regRefInput.value = savedRef.toUpperCase();
    regRefNotice?.classList.remove('hidden');
  }
}

on('openForgotPwdBtn', 'click', () => openAuthModal('forgot'));
on('backToLoginBtn', 'click', () => openAuthModal('login'));

let forgotOtpCooldownTimer = null;
function startForgotOtpCooldown(sec = 60) {
  const resendBtn = document.getElementById('resendForgotOtpBtn');
  if (!resendBtn) return;
  if (forgotOtpCooldownTimer) clearInterval(forgotOtpCooldownTimer);
  let left = sec;
  resendBtn.disabled = true;
  resendBtn.textContent = `Gửi lại mã sau ${left}s`;
  forgotOtpCooldownTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(forgotOtpCooldownTimer);
      forgotOtpCooldownTimer = null;
      resendBtn.disabled = false;
      resendBtn.textContent = 'Gửi lại mã xác nhận';
    } else {
      resendBtn.textContent = `Gửi lại mã sau ${left}s`;
    }
  }, 1000);
}

async function requestForgotPasswordOtp() {
  const identifier = document.getElementById('forgotIdentifier')?.value?.trim() || '';
  if (!identifier) {
    showToast('Vui lòng nhập Số điện thoại hoặc Email đã đăng ký.');
    return;
  }
  const btn = document.getElementById('sendForgotOtpBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang gửi mã...';
  }
  try {
    const turnstileToken = getTurnstileToken('loginTurnstile');
    const payload = { identifier };
    if (turnstileToken) payload.turnstileToken = turnstileToken;
    const res = await apiFetch('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    const hint = document.getElementById('forgotOtpHint');
    if (hint && res?.message) hint.textContent = res.message;
    document.getElementById('forgotStep1Form')?.classList.add('hidden');
    document.getElementById('forgotStep2Form')?.classList.remove('hidden');
    startForgotOtpCooldown(60);
    document.getElementById('forgotOtpInput')?.focus();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Gửi Mã Xác Nhận (OTP)';
    }
  }
}

on('forgotStep1Form', 'submit', async (e) => {
  e.preventDefault();
  await requestForgotPasswordOtp();
});
on('resendForgotOtpBtn', 'click', requestForgotPasswordOtp);

on('forgotStep2Form', 'submit', async (e) => {
  e.preventDefault();
  const identifier = document.getElementById('forgotIdentifier')?.value?.trim() || '';
  const otp = document.getElementById('forgotOtpInput')?.value?.trim() || '';
  const newPassword = document.getElementById('forgotNewPassword')?.value || '';
  const confirmPassword = document.getElementById('forgotConfirmPassword')?.value || '';

  if (!/^\d{6}$/.test(otp)) {
    showToast('Vui lòng nhập đúng mã xác nhận gồm 6 chữ số.');
    return;
  }
  if (newPassword.length < 6) {
    showToast('Mật khẩu mới phải có tối thiểu 6 ký tự.');
    return;
  }
  if (newPassword !== confirmPassword) {
    showToast('Mật khẩu xác nhận không khớp.');
    return;
  }
  const btn = document.getElementById('confirmResetPwdBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang đặt lại...';
  }
  try {
    const res = await apiFetch('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ identifier, otp, newPassword })
    });
    showToast(res?.message || 'Đặt lại mật khẩu thành công!');
    if (document.getElementById('forgotOtpInput')) document.getElementById('forgotOtpInput').value = '';
    if (document.getElementById('forgotNewPassword')) document.getElementById('forgotNewPassword').value = '';
    if (document.getElementById('forgotConfirmPassword')) document.getElementById('forgotConfirmPassword').value = '';
    if (document.getElementById('loginIdentifier')) document.getElementById('loginIdentifier').value = identifier;
    openAuthModal('login');
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Đặt Lại Mật Khẩu';
    }
  }
});

on('openLoginBtn', 'click', () => openAuthModal('login'));
on('openRegisterBtn', 'click', () => openAuthModal('register'));
on('walletLoginBtn', 'click', () => openAuthModal('login'));
on('walletRegisterBtn', 'click', () => openAuthModal('register'));
on('closeAuthModalBtn', 'click', () => {
  resetPasswordVisibility(authModal);
  authModal?.classList.add('hidden');
  window.LilaShiba?.sync?.();
});

document.querySelectorAll('.auth-tab').forEach((tabBtn) => {
  tabBtn.addEventListener('click', () => openAuthModal(tabBtn.getAttribute('data-auth-tab')));
});

// Helper to extract Cloudflare Turnstile token from DOM or Turnstile API if present
function getTurnstileToken(containerId) {
  try {
    if (containerId) {
      const container = document.getElementById(containerId);
      const tokenInContainer = container?.querySelector?.('[name="cf-turnstile-response"]')?.value;
      if (tokenInContainer) return tokenInContainer;
    }
    const tokenInput = document.querySelector('[name="cf-turnstile-response"]');
    if (tokenInput && tokenInput.value) {
      return tokenInput.value;
    }
    if (typeof window !== 'undefined' && window.turnstile && typeof window.turnstile.getResponse === 'function') {
      const resp = window.turnstile.getResponse();
      if (resp) return resp;
    }
  } catch (_) {}
  return '';
}

let isAuthSubmitting = false;

// Login execution with button lock & duplicate submit guard
async function handleDoLogin() {
  if (isAuthSubmitting) return;
  const btn = document.getElementById('doLoginBtn');
  const identifier = document.getElementById('loginIdentifier')?.value?.trim() || '';
  const password = document.getElementById('loginPassword')?.value || '';

  if (!identifier || !password) {
    showToast('Vui lòng nhập đầy đủ tài khoản và mật khẩu!');
    return;
  }

  isAuthSubmitting = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang đăng nhập...';
  }

  try {
    const turnstileToken = getTurnstileToken('loginTurnstile');
    const payload = { identifier, password };
    if (turnstileToken) payload.turnstileToken = turnstileToken;

    const data = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    setSession(data.token, data.user, {
      accessExpiresAt: data.accessExpiresAt || null,
      emitType: 'AUTH_LOGGED_IN'
    });
    authModal?.classList.add('hidden');
    showToast(`Xin chào ${data.user.name}!`);
    if (data.user.role === 'admin') {
      switchView('admin');
    }
  } catch (err) {
    showToast(err.message);
  } finally {
    isAuthSubmitting = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Đăng Nhập';
    }
  }
}

on('doLoginBtn', 'click', handleDoLogin);

// Register execution with button lock & duplicate submit guard
async function handleDoRegister() {
  if (isAuthSubmitting) return;
  const btn = document.getElementById('doRegisterBtn');
  const name = document.getElementById('regName')?.value?.trim() || '';
  const phone = document.getElementById('regPhone')?.value?.trim() || '';
  const email = document.getElementById('regEmail')?.value?.trim() || '';
  const password = document.getElementById('regPassword')?.value || '';
  const refCode = document.getElementById('regRefCode')?.value?.trim() || '';

  if (!name || !phone || !password) {
    showToast('Vui lòng điền đầy đủ họ tên, SĐT và mật khẩu!');
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Địa chỉ Email không hợp lệ.');
    return;
  }
  if (password.length < 6) {
    showToast('Mật khẩu phải có tối thiểu 6 ký tự.');
    return;
  }

  const agree = document.getElementById('regTermsAgree');
  if (!agree || !agree.checked) {
    showToast('Vui lòng đồng ý với Điều khoản dịch vụ & Chính sách bảo mật.');
    return;
  }

  isAuthSubmitting = true;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang tạo tài khoản...';
  }

  try {
    const turnstileToken = getTurnstileToken('registerTurnstile');
    const savedRefSrc = safeStorage.get('lila_ref_source', localStorage) || '';
    const payload = { name, phone, password, refCode };
    if (savedRefSrc) payload.refSource = savedRefSrc;
    if (email) payload.email = email;
    if (turnstileToken) payload.turnstileToken = turnstileToken;

    const data = await apiFetch('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    setSession(data.token, data.user, {
      accessExpiresAt: data.accessExpiresAt || null,
      emitType: 'AUTH_LOGGED_IN'
    });
    authModal?.classList.add('hidden');
    showToast('Đăng ký tài khoản thành công!');
  } catch (err) {
    showToast(err.message);
  } finally {
    isAuthSubmitting = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Đăng Ký Tài Khoản';
    }
  }
}

on('doRegisterBtn', 'click', handleDoRegister);

// Form submit listeners handle both button click and Enter key without duplicate invocation
on('loginFormBox', 'submit', (e) => {
  e.preventDefault();
  handleDoLogin();
});
on('registerFormBox', 'submit', (e) => {
  e.preventDefault();
  handleDoRegister();
});
on('withdrawFormBox', 'submit', handleSubmitWithdrawal);

const regRefCodeInput = document.getElementById('regRefCode');
if (regRefCodeInput) {
  regRefCodeInput.addEventListener('input', () => {
    regRefCodeInput.value = regRefCodeInput.value.toUpperCase();
    const notice = document.getElementById('regRefNotice');
    if (regRefCodeInput.value.trim()) {
      notice?.classList.remove('hidden');
    } else {
      notice?.classList.add('hidden');
    }
  });
}

on('logoutBtn', 'click', () => {
  clearSession();
  showToast('Đã đăng xuất tài khoản.');
});

on('accountLogoutBtn', 'click', async () => {
  const confirmed = await askUserConfirm(
    'Bạn có chắc muốn đăng xuất khỏi tài khoản LiLa trên thiết bị này?',
    'Đăng Xuất'
  );
  if (!confirmed) return;
  clearSession();
  showToast('Đã đăng xuất tài khoản.');
});

on('accountBankSummary', 'click', () => {
  const panel = document.getElementById('accProfilePanel');
  const toggleBtn = document.getElementById('toggleAccProfileBtn');
  if (panel && panel.classList.contains('hidden')) {
    toggleBtn?.click();
  }
  panel?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
});

on('copyAccountCodeBtn', 'click', () => {
  const code = currentUser?.code || document.getElementById('accountUserCode')?.textContent?.trim();
  if (code && code !== '...') {
    copyText(code, `Đã sao chép mã tài khoản: ${code}`);
  }
});

on('toggleBalancePrivacyBtn', 'click', () => {
  isBalanceHidden = !isBalanceHidden;
  safeStorage.set('hts_hide_balance', isBalanceHidden ? '1' : '0');
  updateBalancePrivacyDisplay();
});

on('refreshOrdersBtn', 'click', () => loadUserDashboard());

// ================= RECENT CLICKS (attribution stages) =================
const RECENT_CLICKS_INITIAL_LIMIT = 5;
const CLICK_STAGE_LABELS = {
  link_created: { text: 'Đã tạo link — chưa bấm mở sàn', cls: 'is-created' },
  opened: { text: 'Đã bấm mở sàn — chờ sàn báo đơn', cls: 'is-clicked' },
  clicked: { text: 'Đã ghi nhận lượt bấm — chờ sàn báo đơn', cls: 'is-clicked' },
  order_pending: { text: 'Sàn đã báo đơn — chờ đối soát', cls: 'is-pending' },
  order_approved: { text: 'Đã duyệt — tiền hoàn đã vào ví', cls: 'is-approved' },
  order_cancelled: { text: 'Đơn bị hủy/hoàn — không có tiền hoàn', cls: 'is-cancelled' }
};
let recentClicksState = { items: [], expanded: false };

function formatClickTimeAgo(iso) {
  const ms = Date.now() - Date.parse(iso || '');
  if (!Number.isFinite(ms) || ms < 0) return '';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'Vừa xong';
  if (min < 60) return `${min} phút trước`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} giờ trước`;
  return `${Math.floor(hr / 24)} ngày trước`;
}

function renderRecentClicksList() {
  const body = document.getElementById('recentClicksBody');
  if (!body) return;
  const items = Array.isArray(recentClicksState.items) ? recentClicksState.items : [];
  if (!items.length) {
    body.innerHTML = '<p class="recent-clicks-empty">Chưa có lượt bấm mua nào trong 30 ngày gần đây. Hãy dán link sản phẩm ở Trang chủ khi đã đăng nhập.</p>';
    return;
  }
  const visibleItems = recentClicksState.expanded ? items : items.slice(0, RECENT_CLICKS_INITIAL_LIMIT);
  const remaining = Math.max(0, items.length - RECENT_CLICKS_INITIAL_LIMIT);
  const toggleBtnHtml =
    remaining > 0
      ? `<button type="button" class="btn btn-outline btn-sm recent-clicks-toggle-btn" id="recentClicksToggleBtn">${
          recentClicksState.expanded ? 'Thu gọn' : `Xem thêm (còn ${remaining} lượt bấm)`
        }</button>`
      : '';

  body.innerHTML = `<ul class="recent-clicks-list">${visibleItems
    .map((c) => {
      const stageKey = c.telemetryStage || c.stage;
      const stage = CLICK_STAGE_LABELS[stageKey] || CLICK_STAGE_LABELS.clicked;
      const multiOrdersSuffix = Number(c.ordersCount || 0) > 1 ? ` (${c.ordersCount} đơn)` : '';
      const plat = c.platform === 'tiktok' ? 'TikTok Shop' : 'Shopee';
      const productHtml = c.productName
        ? `<span class="recent-click-product">${escapeHtml(c.productName)}</span>`
        : c.productId
        ? `<span class="recent-click-product is-fallback">Mã sản phẩm: ${escapeHtml(c.productId)}</span>`
        : '';
      const ticketBtnHtml =
        c.platform === 'tiktok' && (c.stage === 'clicked' || stageKey === 'opened' || stageKey === 'link_created')
          ? `<button type="button" class="recent-click-claim-btn" data-copy-tiktok-ticket="${escapeHtml(c.clickId)}" data-ticket-product="${escapeHtml(c.productName || c.productId || '')}" data-ticket-time="${escapeHtml(c.createdAt || '')}" title="Sao chép mẫu gửi tra soát đơn TikTok thiếu sau 24–48h">Mẫu tra soát</button>`
          : '';
      return `<li class="recent-click-item">
        <div class="recent-click-top"><span class="platform-pill ${c.platform === 'tiktok' ? 'tiktok' : 'shopee'}">${plat}</span><span class="recent-click-time">${escapeHtml(formatClickTimeAgo(c.createdAt))}</span></div>
        ${productHtml}
        <span class="recent-click-stage ${stage.cls}">${stage.text}${multiOrdersSuffix}</span>
        <div class="recent-click-actions">
          <button type="button" class="recent-click-code-btn" data-copy-click-id="${escapeHtml(c.clickId)}" title="Bấm để sao chép mã lượt bấm">
            <code class="recent-click-code">${escapeHtml(c.clickId)}</code>
            <span class="recent-click-copy-tag">Sao chép</span>
          </button>
          ${ticketBtnHtml}
        </div>
      </li>`;
    })
    .join('')}</ul>${toggleBtnHtml}`;
}

async function loadRecentClicks() {
  const body = document.getElementById('recentClicksBody');
  if (!body || !currentUser) return;
  body.innerHTML = '<p class="recent-clicks-empty">Đang tải...</p>';
  try {
    const res = await apiFetch('/api/user/clicks?limit=20', { silentConnectionNotice: true });
    recentClicksState = {
      items: Array.isArray(res?.items) ? res.items : [],
      expanded: false
    };
    renderRecentClicksList();
  } catch (err) {
    body.innerHTML = `<p class="recent-clicks-empty">${escapeHtml(err.message || 'Không thể tải lượt bấm mua lúc này.')}</p>`;
  }
}

document.getElementById('recentClicksBody')?.addEventListener('click', (e) => {
  const toggleBtn = e.target?.closest?.('#recentClicksToggleBtn');
  if (toggleBtn) {
    recentClicksState.expanded = !recentClicksState.expanded;
    renderRecentClicksList();
    return;
  }
  const ticketBtn = e.target?.closest?.('[data-copy-tiktok-ticket]');
  if (ticketBtn) {
    const clickId = ticketBtn.getAttribute('data-copy-tiktok-ticket') || '';
    const prod = ticketBtn.getAttribute('data-ticket-product') || '';
    const createdAt = ticketBtn.getAttribute('data-ticket-time') || '';
    const timeLabel = createdAt ? new Date(createdAt).toLocaleString('vi-VN') : '';
    const userCode = currentUser?.code || '';
    const tpl = [
      '[TRA SOÁT ĐƠN TIKTOK THIẾU]',
      `- Mã tài khoản: ${userCode || '(điền mã TV)'}`,
      `- Mã lượt bấm (clickId): ${clickId}`,
      `- Sản phẩm: ${prod || '(điền tên SP)'}`,
      `- Thời gian bấm link: ${timeLabel || '(điền giờ bấm)'}`,
      '- Mã đơn TikTok: (điền mã đơn 18 số)',
      '- Ảnh chụp chi tiết đơn hàng: (đính kèm khi gửi Zalo CSKH)'
    ].join('\n');
    if (typeof copyText === 'function') {
      void copyText(tpl, 'Đã chép mẫu tra soát! Hãy gửi kèm Mã đơn + ảnh đơn qua Zalo CSKH.');
    }
    return;
  }
  const copyBtn = e.target?.closest?.('[data-copy-click-id]');
  if (copyBtn) {
    const clickId = copyBtn.getAttribute('data-copy-click-id') || '';
    if (!clickId) return;
    if (typeof copyText === 'function') {
      void copyText(clickId, 'Đã sao chép mã lượt bấm!');
    } else if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard
        .writeText(clickId)
        .then(() => showToast('Đã sao chép mã lượt bấm!', 'success'))
        .catch(() => showToast('Không thể sao chép tự động.', 'error'));
    }
  }
});

document.getElementById('recentClicksPanel')?.addEventListener('toggle', (e) => {
  if (e.target.open) void loadRecentClicks();
});

// ================= HOME CONVERTER (CUSTOMER VIEW) =================
const productUrlInput = document.getElementById('productUrlInput');
const getCashbackLinkBtn = document.getElementById('getCashbackLinkBtn');
const clearInputBtn = document.getElementById('clearInputBtn');
const conversionResultSection = document.getElementById('conversionResultSection');
const resultCardsList = document.getElementById('resultCardsList');
const instantPreviewArea = document.getElementById('instantPreviewArea');
const instantPreviewCard = document.getElementById('instantPreviewCard');

let previewDebounceTimer = null;
let previewAbortController = null;
let isConverting = false;
let lastConvertedGuestText = '';
let lastPreviewedGuestUrl = '';

function extractConvertibleUrlCandidate(rawText) {
  if (!rawText || typeof rawText !== 'string') return '';
  const schemeMatch = rawText.match(/https?:\/\/[^\s<>"'`]+/i);
  if (schemeMatch) {
    let s = schemeMatch[0].replace(/[.,;:!?"'»`’”\…]+$/, '');
    while (s.length > 0 && [')', ']', '}'].includes(s[s.length - 1])) {
      const closeCh = s[s.length - 1];
      const openCh = closeCh === ')' ? '(' : closeCh === ']' ? '[' : '{';
      const opens = (s.split(openCh).length - 1);
      const closes = (s.split(closeCh).length - 1);
      if (closes > opens) {
        s = s.slice(0, -1).replace(/[.,;:!?"'»`’”\…]+$/, '');
      } else {
        break;
      }
    }
    return s;
  }
  const shortMatch = rawText.match(
    /(?:^|[\s<>"'(\[])((?:s\.shopee\.vn|vn\.shp\.ee|shp\.ee|shope\.ee|vt\.tiktok\.com|vm\.tiktok\.com)\/[a-zA-Z0-9_\-/?=&#.]+)/i
  );
  return shortMatch && shortMatch[1] ? 'https://' + shortMatch[1] : '';
}

if (productUrlInput) {
  productUrlInput.addEventListener('input', () => {
    const val = productUrlInput.value.trim();
    clearInputBtn?.classList.toggle('hidden', !val);
    clearTimeout(previewDebounceTimer);
    if (conversionResultSection) {
      conversionResultSection.classList.add('hidden');
    }
    const candidate = extractConvertibleUrlCandidate(val);
    if (candidate) {
      previewDebounceTimer = setTimeout(() => {
        fetchInstantPreview(candidate);
      }, 450);
    } else {
      lastConvertedGuestText = '';
      lastPreviewedGuestUrl = '';
      if (previewAbortController) previewAbortController.abort();
      if (instantPreviewArea) instantPreviewArea.classList.add('hidden');
    }
  });

  productUrlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleGetCashbackLink();
    }
  });

  productUrlInput.addEventListener('paste', () => {
    setTimeout(() => {
      const val = productUrlInput.value.trim();
      clearInputBtn?.classList.toggle('hidden', !val);
      if (extractConvertibleUrlCandidate(val)) {
        clearTimeout(previewDebounceTimer);
        if (previewAbortController) previewAbortController.abort();
        handleGetCashbackLink();
      }
    }, 60);
  });
}

on('pasteBtn', 'click', async () => {
  try {
    const text = await navigator.clipboard.readText();
    if (text && productUrlInput) {
      productUrlInput.value = text;
      clearInputBtn?.classList.remove('hidden');
      if (conversionResultSection) {
        conversionResultSection.classList.add('hidden');
      }
      clearTimeout(previewDebounceTimer);
      if (previewAbortController) previewAbortController.abort();
      if (extractConvertibleUrlCandidate(text)) {
        handleGetCashbackLink();
      }
    }
  } catch {
    productUrlInput?.focus();
    showToast('Hãy nhấn giữ hoặc Ctrl+V vào ô nhập để dán link.');
  }
});

if (clearInputBtn) {
  clearInputBtn.addEventListener('click', () => {
    clearTimeout(previewDebounceTimer);
    if (previewAbortController) previewAbortController.abort();
    lastConvertedGuestText = '';
    lastPreviewedGuestUrl = '';
    if (productUrlInput) productUrlInput.value = '';
    clearInputBtn.classList.add('hidden');
    if (instantPreviewArea) instantPreviewArea.classList.add('hidden');
    if (conversionResultSection) conversionResultSection.classList.add('hidden');
    productUrlInput?.focus();
  });
}

async function fetchInstantPreview(rawText) {
  if (!instantPreviewArea || !instantPreviewCard || !rawText || isConverting) return;
  if (conversionResultSection && !conversionResultSection.classList.contains('hidden')) return;
  const url = extractConvertibleUrlCandidate(rawText);
  if (!url) return;

  if (previewAbortController) {
    previewAbortController.abort();
  }
  previewAbortController = new AbortController();
  const signal = previewAbortController.signal;

  instantPreviewArea.classList.remove('hidden');
  instantPreviewCard.classList.add('loading');
  instantPreviewCard.innerHTML = `
    <div class="preview-skeleton" aria-label="Đang tra cứu sản phẩm">
      <div class="preview-skeleton-thumb"></div>
      <div class="preview-skeleton-body">
        <div class="skeleton-line w-80"></div>
        <div class="skeleton-line w-50"></div>
      </div>
    </div>
  `;

  try {
    const res = await apiFetch('/api/preview', {
      method: 'POST',
      body: JSON.stringify({ url }),
      signal,
      silentConnectionNotice: true
    });

    if (signal.aborted) return;
    if (!res || !res.found) {
      lastPreviewedGuestUrl = '';
      if (res && res.error) {
        instantPreviewArea.classList.remove('hidden');
        const isWarn = Boolean(res.isVideoLink);
        const bg = isWarn ? '#fffbeb' : '#fef2f2';
        const border = isWarn ? '#fcd34d' : '#fecaca';
        const color = isWarn ? '#92400e' : '#991b1b';
        instantPreviewCard.innerHTML = `
          <div style="display:flex;align-items:flex-start;gap:10px;padding:12px 14px;border-radius:12px;background:${bg};border:1px solid ${border};color:${color};font-size:13.5px;line-height:1.5;">
            <span style="flex-shrink:0;margin-top:2px;">${UI_ICONS.alertCircle || '⚠️'}</span>
            <span>${escapeHtml(res.error)}</span>
          </div>
        `;
        instantPreviewCard.setAttribute('role', 'alert');
      } else {
        instantPreviewArea.classList.add('hidden');
      }
      return;
    }
    lastPreviewedGuestUrl = !authToken ? url : '';
    renderInstantPreviewCard(res);
  } catch (err) {
    if (signal.aborted || err.name === 'AbortError') {
      // Previous preview request was aborted by subsequent input; silently ignore without altering subsequent state
      return;
    }
    instantPreviewArea.classList.remove('hidden');
    instantPreviewCard.textContent = 'Chưa tải được thông tin sản phẩm. Bạn có thể thử lại hoặc tiếp tục tạo link.';
    instantPreviewCard.setAttribute('role', 'status');
  } finally {
    if (!signal.aborted) {
      instantPreviewCard.classList.remove('loading');
    }
  }
}

function renderInstantPreviewCard(data) {
  if (!instantPreviewCard) return;

  const isShopee = data.platform === 'shopee';
  const isTikTok = data.platform === 'tiktok';

  const platBadge = isShopee
    ? `<span class="plat-badge-inline shopee">Shopee</span>`
    : isTikTok
    ? `<span class="plat-badge-inline tiktok">TikTok Shop</span>`
    : '<span>Sàn TMĐT</span>';

  const title = escapeHtml(data.productName || data.title || 'Sản phẩm hoàn tiền');
  const price = data.price > 0 ? fmtVnd(data.price) : 'Đang cập nhật';
  const estCashback = data.estimatedCashback > 0 ? `+${fmtVnd(data.estimatedCashback)}` : null;

  const safeThumbUrl = safeHttpsUrl(data.imageUrl);
  const thumbHtml = safeThumbUrl
    ? `<img src="${safeThumbUrl}" alt="${title}" class="ip-thumb" referrerpolicy="no-referrer" />`
    : `<div class="ip-thumb ip-thumb-fallback">${UI_ICONS.shoppingBagLg}</div>`;

  const cashbackPill = estCashback
    ? `<span class="cashback-pill">Hoàn tối đa: <strong>${estCashback}</strong></span>`
    : `<span class="cashback-pill" style="background:#f1f5f9;color:#475569;">Có hoàn tiền</span>`;

  const authNotice = !authToken
    ? `<div class="ip-auth-notice">
         <span class="inline-icon-wrap" aria-hidden="true">${UI_ICONS.alertTriangle}</span>
         <span>Bạn chưa đăng nhập. Nhấn Tạo link để nhận liên kết mua hàng, hoặc <button type="button" class="inline-link" data-open-auth="login">Đăng nhập ngay</button> để tích lũy tiền vào ví!</span>
       </div>`
    : '';

  instantPreviewCard.innerHTML = `
    <div class="ip-top-row">
      <span class="ip-status-badge inline-icon-row">${UI_ICONS.sparkles}<span>Đã tìm thấy sản phẩm</span></span>
      ${platBadge}
    </div>
    <div class="ip-main-row">
      ${thumbHtml}
      <div class="ip-info">
        <h4 class="ip-title">${title}</h4>
        <div class="ip-meta">
          <span class="ip-price">Giá bán: <strong>${price}</strong></span>
          ${cashbackPill}
        </div>
      </div>
    </div>
    <div class="ip-footer-row">
      ${authNotice}
      <button type="button" class="btn btn-primary btn-sm" id="btnTriggerConvertFromPreview">
        Tạo Link Hoàn Tiền Ngay
      </button>
    </div>
  `;

  on('btnTriggerConvertFromPreview', 'click', () => {
    handleGetCashbackLink();
  });
}

async function refreshGuestConversionAfterAuth(user) {
  if (!authToken || !user) return;
  if (user.role === 'admin') {
    lastConvertedGuestText = '';
    lastPreviewedGuestUrl = '';
    pendingAutoConvertAfterAuth = false;
    clearPendingAffiliateAction();
    conversionResultSection?.classList.add('hidden');
    instantPreviewArea?.classList.add('hidden');
    return;
  }

  const shouldResumeExpiredConvert = Boolean(pendingAutoConvertAfterAuth && lastConvertedGuestText);
  pendingAutoConvertAfterAuth = false;

  const hasVisibleGuestConversion =
    Boolean(lastConvertedGuestText) &&
    (
      shouldResumeExpiredConvert ||
      (conversionResultSection && !conversionResultSection.classList.contains('hidden'))
    );

  if (hasVisibleGuestConversion) {
    const targetText = lastConvertedGuestText;
    if (resultCardsList) {
      resultCardsList.querySelectorAll('.btn-open-aff').forEach((linkEl) => {
        linkEl.removeAttribute('href');
        linkEl.setAttribute('aria-disabled', 'true');
        linkEl.classList.add('is-refreshing-aff');
      });
      resultCardsList.querySelectorAll('[data-copy]').forEach((copyEl) => {
        copyEl.removeAttribute('data-copy');
        copyEl.classList.add('is-refreshing-aff');
        if (copyEl.tagName === 'INPUT') {
          copyEl.value = 'Đang gắn tài khoản hoàn tiền...';
        }
      });
      resultCardsList.querySelectorAll('.guest-card-note').forEach((noteEl) => {
        noteEl.classList.remove('is-error-note');
        noteEl.textContent = 'Đang gắn tài khoản của bạn vào liên kết mua sắm hoàn tiền...';
      });
    }
    if (productUrlInput && !productUrlInput.value.trim()) {
      productUrlInput.value = targetText;
      clearInputBtn?.classList.remove('hidden');
    }
    await handleGetCashbackLink({ refreshAfterAuth: true, sourceText: targetText });
    return;
  }

  const hasVisibleGuestPreview =
    instantPreviewArea && !instantPreviewArea.classList.contains('hidden');
  const candidatePreviewText = (productUrlInput?.value || lastPreviewedGuestUrl || '').trim();
  if (hasVisibleGuestPreview && extractConvertibleUrlCandidate(candidatePreviewText)) {
    instantPreviewCard?.querySelector('.ip-auth-notice')?.remove();
    await handleGetCashbackLink({ refreshAfterAuth: true, sourceText: candidatePreviewText });
    return;
  }

  // P2-2: Resume pending Guest -> Login action from Compare or Home Deals (never creates GUEST clicks)
  const pendingAction = consumePendingAffiliateAction();
  if (pendingAction && pendingAction.productId) {
    if (pendingAction.surface === 'compare') {
      const btn = document.querySelector(
        `.tt-compare-buy-btn[data-tt-buy-id="${escapeCssAttr(pendingAction.productId)}"][data-tt-target="${escapeCssAttr(pendingAction.platform || 'tiktok')}"]`
      );
      if (btn) {
        btn.click();
      }
    } else if (pendingAction.surface === 'home_deal') {
      const btn = document.querySelector(
        `[data-hd-buy-platform="${escapeCssAttr(pendingAction.platform || 'shopee')}"][data-hd-buy-id="${escapeCssAttr(pendingAction.productId)}"]`
      );
      if (btn) {
        btn.click();
      }
    }
  }
}

async function handleGetCashbackLink(rawOptions) {
  const opts =
    rawOptions &&
    typeof rawOptions === 'object' &&
    !('target' in rawOptions) &&
    !(typeof Event !== 'undefined' && rawOptions instanceof Event)
      ? rawOptions
      : {};
  const isRefreshAfterAuth = Boolean(opts.refreshAfterAuth);

  if (isConverting && !isRefreshAfterAuth) return;
  const text = String(opts.sourceText || productUrlInput?.value || '').trim();
  if (!text) {
    showToast('Vui lòng dán link sản phẩm Shopee hoặc TikTok Shop!');
    productUrlInput?.focus();
    return;
  }

  clearTimeout(previewDebounceTimer);
  if (previewAbortController) {
    previewAbortController.abort();
  }
  resetTikTokComparison();
  isConverting = true;
  if (getCashbackLinkBtn) {
    getCashbackLinkBtn.disabled = true;
    getCashbackLinkBtn.textContent = isRefreshAfterAuth
      ? 'Đang gắn tài khoản...'
      : 'Đang tạo link...';
  }

  try {
    const data = await apiFetch('/api/convert', {
      method: 'POST',
      body: JSON.stringify({ text })
    });

    const items = (data.items || []).filter((i) => i.status === 'success');
    if (items.length === 0) {
      const firstErr = data.items?.[0]?.error;
      if (isRefreshAfterAuth && resultCardsList) {
        renderAuthRefreshRetryNote();
      }
      showToast(firstErr || 'Không tìm thấy link sản phẩm Shopee hoặc TikTok Shop hợp lệ.');
      if (!isRefreshAfterAuth && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('lila:convert-error'));
      }
      return;
    }

    const isAuthenticated = Boolean(authToken && data.isLoggedIn === true);
    lastConvertedGuestText = !isAuthenticated ? text : '';
    lastPreviewedGuestUrl = '';

    if (instantPreviewArea) {
      instantPreviewArea.classList.add('hidden');
    }
    conversionResultSection?.classList.remove('hidden');
    if (!isRefreshAfterAuth) {
      conversionResultSection?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }

    const cardFooterNoticeHtml = !isAuthenticated
      ? `<div class="guest-card-note is-prominent" role="alert">
           <div class="guest-card-note-copy">
             <strong>⚠️ Bạn chưa đăng nhập — Đơn này sẽ KHÔNG tính hoàn tiền</strong>
             <span>Nếu mua bằng link bên dưới lúc chưa đăng nhập, hệ thống không biết cộng tiền cho tài khoản nào.</span>
           </div>
           <button type="button" class="btn btn-primary btn-xs" data-open-auth="login">Đăng nhập để nhận hoàn tiền</button>
         </div>`
      : isRefreshAfterAuth
      ? `<div class="auth-linked-card-note">
           ${UI_ICONS.checkCircle}
           <span>Đã gắn tài khoản <strong>${escapeHtml(
             currentUser?.code || currentUser?.name || ''
           )}</strong> — nhấn mua hàng để tích lũy tiền hoàn vào ví!</span>
         </div>`
      : '';

    if (resultCardsList) {
      if (items[0] && items[0].originalUrl) {
        saveRecentConvertedLink({
          url: items[0].originalUrl,
          title: items[0].productName || (items[0].platform === 'tiktok' ? 'Sản phẩm TikTok' : 'Sản phẩm Shopee'),
          platform: items[0].platform || 'shopee'
        });
      }
      resultCardsList.innerHTML = items
        .map((item) => {
          const isShopee = item.platform === 'shopee';
          const isTikTok = item.platform === 'tiktok';
          const openAppBtnText = isShopee ? 'Mở Shopee' : isTikTok ? 'Mở TikTok' : 'Mở Mua Hàng';

          const platLabel = isShopee
            ? `<span class="plat-badge-inline shopee">
                <svg class="plat-svg-icon" viewBox="0 0 24 24" width="15" height="15" fill="currentColor">
                  <path d="M19 7h-3V6a4 4 0 0 0-8 0v1H5a1 1 0 0 0-1 1v11a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V8a1 1 0 0 0-1-1zm-9-1a2 2 0 0 1 4 0v1h-4V6zm8 13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9h2v1.5a1 1 0 0 0 2 0V9h4v1.5a1 1 0 0 0 2 0V9h2v10z"/>
                  <path d="M13.5 13.5c-.3-.2-.7-.3-1.1-.4-.6-.2-.9-.3-.9-.6 0-.3.3-.5.7-.5.5 0 .9.2 1.2.4a.5.5 0 1 0 .6-.8c-.5-.3-1.1-.6-1.8-.6-1 0-1.7.6-1.7 1.5 0 .6.4 1.1 1.2 1.3.6.2.8.3.8.6 0 .3-.3.5-.8.5-.6 0-1.1-.3-1.4-.6a.5.5 0 1 0-.7.7c.5.5 1.2.8 2.1.8 1.1 0 1.8-.6 1.8-1.5 0-.7-.4-1.1-1.1-1.3z"/>
                </svg> Shopee
              </span>`
            : isTikTok
            ? `<span class="plat-badge-inline tiktok">
                <svg class="plat-svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="currentColor">
                  <path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.34 0 .67.06.98.17V8.89a6.45 6.45 0 0 0-.98-.07A6.33 6.33 0 0 0 3 15.16 6.33 6.33 0 0 0 9.34 21.5a6.33 6.33 0 0 0 6.33-6.34V8.47a8.28 8.28 0 0 0 4.81 1.53V6.69h-.89z"/>
                </svg> TikTok Shop
              </span>`
            : `<span class="inline-icon-row">${UI_ICONS.link}<span>Liên kết</span></span>`;

          const safeThumbUrl = safeHttpsUrl(item.imageUrl);
          const safeAffUrl = safeAppOrWebUrl(item.affiliateUrl);
          const rawOpenAffUrl = safeAppOrWebUrl(item.openAffiliateUrl || item.fullAffiliateUrl || item.affiliateUrl, true);
          const androidShopeeIntent = isShopee && rawOpenAffUrl ? buildAndroidShopeeIntentUrl(rawOpenAffUrl) : '';
          const safeOpenAffUrl = androidShopeeIntent ? escapeHtml(androidShopeeIntent) : safeAppOrWebUrl(rawOpenAffUrl);
          const isZeroCommTikTok = Boolean(isTikTok && item.estimatedCashback <= 0 && item.hasZeroCommission);

          const thumbHtml = safeThumbUrl
            ? `<img src="${safeThumbUrl}" alt="Sản phẩm" class="product-thumb" referrerpolicy="no-referrer" />`
            : `<div class="product-thumb product-thumb-fallback">${UI_ICONS.shoppingBagLg}</div>`;

          const priceInfoHtml =
            item.price > 0
              ? `<span class="prod-price-tag">Giá bán: <strong>${fmtVnd(item.price)}</strong></span>`
              : `<span class="prod-price-tag">Giá bán: <strong>Đang cập nhật</strong></span>`;

          const estCashbackStripHtml =
            item.estimatedCashback > 0
              ? `<div class="cp-cashback-strip">
                   <span class="cp-cashback-label">Hoàn tối đa</span>
                   <strong class="cp-cashback-value">+ ${fmtVnd(item.estimatedCashback)}</strong>
                 </div>`
              : isZeroCommTikTok
              ? `<div class="cp-cashback-strip is-zero-comm">
                   <strong class="cp-cashback-value is-zero-comm-text">Sản phẩm này hiện có hoa hồng 0đ</strong>
                 </div>`
              : `<div class="cp-cashback-strip">
                   <span class="cp-cashback-label">Trạng thái hoàn tiền</span>
                   <strong class="cp-cashback-value">Có hoàn tiền</strong>
                 </div>`;

          const rawTitle = item.productName || item.title || '';
          const displayItemTitle =
            rawTitle && !rawTitle.match(/^Sản phẩm (Shopee|TikTok)/i)
              ? rawTitle
              : isShopee
              ? 'Sản phẩm Shopee'
              : 'Sản phẩm TikTok Shop';

          const openLinkAttrs = getAffiliateLinkTargetAttrs(item.platform);
          const safeClickId = escapeHtml(item.clickId || '');
          const safeProductId = escapeHtml(item.productId || item.itemId || '');
          const safePlatform = isTikTok ? 'tiktok' : 'shopee';
          const directHandoffMode = androidShopeeIntent
            ? 'intent'
            : isMobileAppDeepLinkDevice()
            ? 'universal'
            : 'web';
          const ctaButtonHtml = safeOpenAffUrl
            ? `<a href="${safeOpenAffUrl}" ${openLinkAttrs} data-click-id="${safeClickId}" data-platform="${safePlatform}" data-product-id="${safeProductId}" data-source-surface="direct_convert" data-handoff-mode="${directHandoffMode}" class="btn ${isAuthenticated ? 'btn-cta' : 'btn-cta is-guest-cta'} btn-open-aff btn-icon-svg">
                 ${UI_ICONS.shoppingCart}
                 <span>${isAuthenticated ? `${openAppBtnText} (Mua ngay)` : `Tiếp tục mở ${isShopee ? 'Shopee' : isTikTok ? 'TikTok' : 'app'} (Không hoàn tiền)`}</span>
               </a>`
            : `<div style="color:#dc2626;font-size:13px;padding:8px 0;">Không thể tạo liên kết mở app cho sản phẩm này.</div>`;

          const topStatusBadgeHtml = isAuthenticated
            ? isZeroCommTikTok
              ? `<span class="valid-badge is-zero-comm-badge inline-icon-row">${UI_ICONS.alertTriangle}<span>Hoa hồng 0đ</span></span>`
              : `<span class="valid-badge inline-icon-row">${UI_ICONS.checkCircle}<span>Sẵn sàng mua nhận hoàn tiền</span></span>`
            : `<span class="valid-badge is-guest-warning inline-icon-row">${UI_ICONS.alertTriangle}<span>Chưa đăng nhập — Không tính hoàn</span></span>`;

          const webviewHintHtml =
            safeAffUrl && isInAppWebView()
              ? `<div class="webview-open-hint">
                   ${UI_ICONS.alertTriangle}
                   <span>Nếu đang mở trong Zalo / Messenger mà chưa tự chuyển sang App sàn, hãy nhấn nút <strong>•••</strong> góc trên chọn <strong>Mở bằng trình duyệt</strong> hoặc <button type="button" class="inline-link" data-copy="${safeAffUrl}" data-click-id="${safeClickId}" data-platform="${safePlatform}" data-product-id="${safeProductId}" data-source-surface="direct_convert" data-copy-msg="Đã sao chép link! Dán vào Chrome/Safari để mở App sàn.">Sao chép link mở App</button>.</span>
                 </div>`
              : '';

          const tiktokCartTipHtml =
            isTikTok && isAuthenticated && !isZeroCommTikTok
              ? `<div class="cp-tiktok-tip">Mẹo giữ đơn TikTok: nếu đã thêm sản phẩm vào giỏ từ video/live trước đó, hãy xóa khỏi giỏ cũ rồi mới bấm <strong>Mở TikTok</strong> đặt mua.</div>`
              : '';

          return `
            <div class="cashback-product-card">
              <div class="cp-top">
                ${topStatusBadgeHtml}
                ${platLabel}
              </div>

              <div class="cp-body">
                <!-- Product Details Row -->
                <div class="product-meta-row">
                  ${thumbHtml}
                  <div class="product-meta-info">
                    <h4>${escapeHtml(displayItemTitle)}</h4>
                    <div class="product-meta-sub">
                      ${priceInfoHtml}
                    </div>
                  </div>
                </div>

                ${estCashbackStripHtml}
                ${!isAuthenticated ? cardFooterNoticeHtml : ''}

                <!-- Nút Mua Hàng to rõ -->
                <div class="cp-cta-block">
                  ${ctaButtonHtml}
                  ${webviewHintHtml}
                  ${tiktokCartTipHtml}
                </div>

                <!-- Rút gọn link aff thành 1 ô ngang duy nhất (Bỏ hoàn toàn mã QR) -->
                <div class="cp-link-single-row">
                  <div class="aff-input-box" title="Bấm để sao chép link">
                    <span class="aff-link-icon">${UI_ICONS.link}</span>
                    <input
                      type="text"
                      class="aff-single-input"
                      value="${safeAffUrl}"
                      readonly
                      data-copy="${safeAffUrl}"
                      data-click-id="${safeClickId}"
                      data-platform="${safePlatform}"
                      data-product-id="${safeProductId}"
                      data-source-surface="direct_convert"
                      data-copy-msg="Đã sao chép link mua hàng hoàn tiền!"
                    />
                  </div>
                  <button
                    type="button"
                    class="btn btn-copy-inline btn-icon-svg"
                    data-copy="${safeAffUrl}"
                    data-click-id="${safeClickId}"
                    data-platform="${safePlatform}"
                    data-product-id="${safeProductId}"
                    data-source-surface="direct_convert"
                    data-copy-msg="Đã sao chép link mua hàng hoàn tiền!"
                    title="Sao chép link mua hàng"
                  >
                    ${UI_ICONS.copy}
                    <span>Sao chép</span>
                  </button>
                </div>

                ${isAuthenticated ? cardFooterNoticeHtml : ''}
              </div>
            </div>
          `;
        })
        .join('');
    }

    if (isRefreshAfterAuth) {
      showToast('Đã tự động gắn tài khoản hoàn tiền vào liên kết mua sắm!');
    } else if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('lila:convert-success', { detail: { count: items.length } }));
    }

    // Async 2-way Cross-Platform Price & Cashback Comparison (Shopee <-> TikTok Shop, non-blocking)
    const primaryItem = items.find((i) => i.platform === 'shopee' || i.platform === 'tiktok');
    const rawPrimaryTitle = String(primaryItem?.productName || primaryItem?.title || '').trim();
    const hasSearchableTitle =
      Boolean(primaryItem) &&
      rawPrimaryTitle.length >= 4 &&
      !/^(Sản phẩm (Shopee|TikTok)|Đang cập nhật)/i.test(rawPrimaryTitle);

    if (hasSearchableTitle) {
      const targetPlatform = primaryItem.platform === 'shopee' ? 'tiktok' : 'shopee';
      void loadCrossPlatformComparison(targetPlatform, {
        productName: rawPrimaryTitle,
        price: Number(primaryItem.price || 0),
        estimatedCashback: Number(primaryItem.estimatedCashback || 0),
        hasZeroCommission: Boolean(primaryItem.hasZeroCommission)
      });
    } else {
      resetTikTokComparison();
    }
  } catch (err) {
    if (isRefreshAfterAuth) {
      renderAuthRefreshRetryNote();
    }
    if (!isRefreshAfterAuth && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('lila:convert-error'));
    }
    showToast(err.message);
  } finally {
    isConverting = false;
    if (getCashbackLinkBtn) {
      getCashbackLinkBtn.disabled = false;
      getCashbackLinkBtn.textContent = 'Lấy Link Hoàn Tiền';
    }
  }
}

let tiktokCompareAbortController = null;
let tiktokCompareRenderSeq = 0;
const inFlightTikTokCompareLinks = new Set();
const createdTikTokCompareLinks = new Map();
const AFFILIATE_LINK_CACHE_TTL_MS = 15 * 60 * 1000;

function isIosMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = String(navigator.userAgent || '');
  const isTouchMac =
    /Macintosh/i.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
  return /iPhone|iPad|iPod/i.test(ua) || isTouchMac;
}

function isMobileAppDeepLinkDevice() {
  if (typeof navigator === 'undefined') return false;
  return /Android|Mobile/i.test(String(navigator.userAgent || '')) || isIosMobileDevice();
}

function isAndroidIntentCapableBrowser() {
  if (typeof navigator === 'undefined') return false;
  const ua = String(navigator.userAgent || '');
  if (!/Android/i.test(ua) || isInAppWebView()) return false;
  return /Chrome|SamsungBrowser|EdgA|CocCoc|OPR|Brave|Firefox/i.test(ua);
}

function buildAndroidShopeeIntentUrl(rawHttpsUrl) {
  if (!isAndroidIntentCapableBrowser()) return '';
  try {
    const parsed = new URL(String(rawHttpsUrl || '').trim());
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      (host !== 's.shopee.vn' && host !== 'shopee.vn' && host !== 'vn.shp.ee')
    ) {
      return '';
    }
    const targetNoHash = `${parsed.host}${parsed.pathname}${parsed.search}`;
    const fallbackUrl = encodeURIComponent(parsed.toString());
    return `intent://${targetNoHash}#Intent;scheme=https;package=com.shopee.vn;S.browser_fallback_url=${fallbackUrl};end`;
  } catch (_) {
    return '';
  }
}

function getAffiliateLinkTargetAttrs(platform = 'tiktok') {
  if (!isMobileAppDeepLinkDevice()) {
    return 'target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer"';
  }
  // On Mobile:
  // - Shopee: omit target="_blank", rel="noreferrer", and referrerpolicy="no-referrer" so native
  //   App Links / Universal Links & Android Intent launch com.shopee.vn cleanly.
  // - TikTok: omit target="_blank" & rel="noopener noreferrer", keep referrerpolicy="no-referrer".
  return platform === 'shopee' ? '' : 'referrerpolicy="no-referrer"';
}

function preOpenSafeAffiliateTab() {
  if (typeof window === 'undefined' || isInAppWebView() || isMobileAppDeepLinkDevice()) return null;
  try {
    const win = window.open('', '_blank');
    if (win) {
      try { win.opener = null; } catch (_) {}
    }
    return win || null;
  } catch (_) {
    return null;
  }
}

function getSafeGoPath(rawGoUrl) {
  const s = String(rawGoUrl || '').trim();
  return /^\/go\/[A-Za-z0-9_-]{4,64}$/.test(s) ? s : '';
}

const TIKTOK_COMPARE_DISCLAIMER =
  'Giá và tiền hoàn được tính theo giá bán công khai và hoa hồng dự kiến tại thời điểm tra cứu. Chưa bao gồm voucher cá nhân, mã giảm giá riêng hoặc ưu đãi trong tài khoản của bạn. Tiền hoàn thực tế phụ thuộc vào điều kiện ghi nhận đơn hàng và đối soát của nền tảng.';

function resetTikTokComparison() {
  tiktokCompareRenderSeq += 1;
  if (tiktokCompareAbortController) {
    tiktokCompareAbortController.abort();
    tiktokCompareAbortController = null;
  }
  const sec = document.getElementById('tiktokCompareSection');
  if (sec) {
    sec.classList.add('hidden');
    sec.innerHTML = '';
  }
}

function getCompareTargetUi(targetPlatform) {
  const isShopee = targetPlatform === 'shopee';
  const platformIcon = isShopee
    ? `<svg class="plat-svg-icon" viewBox="0 0 24 24" width="14" height="14" fill="currentColor" aria-hidden="true"><path d="M19 7h-3V6a4 4 0 0 0-8 0v1H5a1 1 0 0 0-1 1v11a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3V8a1 1 0 0 0-1-1zm-9-1a2 2 0 0 1 4 0v1h-4V6zm8 13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V9h2v1.5a1 1 0 0 0 2 0V9h4v1.5a1 1 0 0 0 2 0V9h2v10z"/><path d="M13.5 13.5c-.3-.2-.7-.3-1.1-.4-.6-.2-.9-.3-.9-.6 0-.3.3-.5.7-.5.5 0 .9.2 1.2.4a.5.5 0 1 0 .6-.8c-.5-.3-1.1-.6-1.8-.6-1 0-1.7.6-1.7 1.5 0 .6.4 1.1 1.2 1.3.6.2.8.3.8.6 0 .3-.3.5-.8.5-.6 0-1.1-.3-1.4-.6a.5.5 0 1 0-.7.7c.5.5 1.2.8 2.1.8 1.1 0 1.8-.6 1.8-1.5 0-.7-.4-1.1-1.1-1.3z"/></svg>`
    : `<svg class="plat-svg-icon" viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true"><path d="M19.59 6.69a4.83 4.83 0 0 1-3.77-4.25V2h-3.45v13.67a2.89 2.89 0 0 1-2.88 2.5 2.89 2.89 0 0 1-2.89-2.89 2.89 2.89 0 0 1 2.89-2.89c.34 0 .67.06.98.17V8.89a6.45 6.45 0 0 0-.98-.07A6.33 6.33 0 0 0 3 15.16 6.33 6.33 0 0 0 9.34 21.5a6.33 6.33 0 0 0 6.33-6.34V8.47a8.28 8.28 0 0 0 4.81 1.53V6.69h-.89z"/></svg>`;
  return {
    isShopee,
    badgeClass: isShopee ? 'shopee' : 'tiktok',
    platformIcon,
    platformName: isShopee ? 'Shopee' : 'TikTok Shop',
    heading: isShopee
      ? 'SO SÁNH GIÁ & HOÀN TIỀN TRÊN SHOPEE'
      : 'SO SÁNH GIÁ & HOÀN TIỀN TRÊN TIKTOK SHOP',
    priceLabel: isShopee ? 'Giá bán Shopee' : 'Giá bán TikTok Shop',
    ctaText: isShopee ? 'MUA SHOPEE NHẬN HOÀN TIỀN' : 'MUA TIKTOK NHẬN HOÀN TIỀN',
    openNowText: isShopee ? 'Mở Shopee ngay' : 'Mở TikTok ngay',
    copyMsg: isShopee ? 'Đã sao chép link Shopee hoàn tiền!' : 'Đã sao chép link TikTok hoàn tiền!',
    searchEndpoint: isShopee ? '/api/compare/shopee' : '/api/compare/tiktok',
    linkEndpoint: isShopee ? '/api/compare/shopee/link' : '/api/compare/tiktok/link'
  };
}

function renderTikTokComparisonLoading(targetPlatform = 'tiktok') {
  const sec = document.getElementById('tiktokCompareSection');
  if (!sec) return;
  const ui = getCompareTargetUi(targetPlatform);
  sec.classList.remove('hidden');
  sec.innerHTML = `
    <div class="tt-compare-header">
      <div class="tt-compare-header-top">
        <span class="tt-compare-plat-pill is-${ui.badgeClass}">${ui.platformIcon}<span>${ui.platformName}</span></span>
        <span class="tt-compare-headline-badge is-similar">Đang tìm sản phẩm tương đương...</span>
      </div>
    </div>
    <div class="tt-compare-skeleton-grid" aria-label="Đang tải so sánh ${ui.platformName}">
      <div class="tt-compare-skeleton-card"></div>
      <div class="tt-compare-skeleton-card"></div>
    </div>
  `;
}

function renderTikTokComparisonError(errorMsg, sourceItem, targetPlatform = 'tiktok') {
  const sec = document.getElementById('tiktokCompareSection');
  if (!sec) return;
  const ui = getCompareTargetUi(targetPlatform);
  sec.classList.remove('hidden');
  sec.innerHTML = `
    <div class="tt-compare-header">
      <div class="tt-compare-header-top">
        <span class="tt-compare-plat-pill is-${ui.badgeClass}">${ui.platformIcon}<span>${ui.platformName}</span></span>
      </div>
    </div>
    <div class="tt-compare-state-box">
      <p>${escapeHtml(errorMsg || `Hệ thống đối chiếu ${ui.platformName} tạm thời không phản hồi.`)}</p>
      <button type="button" class="tt-compare-retry-btn" id="btnRetryTikTokCompare">Thử tìm lại</button>
    </div>
    <p class="tt-compare-disclaimer">${escapeHtml(TIKTOK_COMPARE_DISCLAIMER)}</p>
  `;
  const retryBtn = document.getElementById('btnRetryTikTokCompare');
  if (retryBtn) {
    retryBtn.addEventListener('click', () => {
      void loadCrossPlatformComparison(targetPlatform, sourceItem);
    });
  }
}

function getCompareBadgeClass(status) {
  if (status === 'tiktok_cheaper' || status === 'target_cheaper') return 'is-tiktok-cheaper';
  if (status === 'shopee_cheaper' || status === 'source_cheaper') return 'is-shopee-cheaper';
  return 'is-similar';
}

function renderTikTokComparisonResults(data, sourceItem, targetPlatform = 'tiktok') {
  const sec = document.getElementById('tiktokCompareSection');
  if (!sec) return;
  const ui = getCompareTargetUi(targetPlatform);
  sec.classList.remove('hidden');

  const items = Array.isArray(data?.items) ? data.items.slice(0, 3) : [];
  const disclaimer = data?.disclaimer || TIKTOK_COMPARE_DISCLAIMER;

  if (items.length === 0) {
    sec.innerHTML = `
      <div class="tt-compare-header">
        <div class="tt-compare-header-top">
          <span class="tt-compare-plat-pill is-${ui.badgeClass}">${ui.platformIcon}<span>${ui.platformName}</span></span>
        </div>
      </div>
      <div class="tt-compare-state-box">
        <p>${escapeHtml(data?.message || `Chưa tìm thấy sản phẩm tương đương đủ độ chính xác trên ${ui.platformName}.`)}</p>
      </div>
      <p class="tt-compare-disclaimer">${escapeHtml(disclaimer)}</p>
    `;
    return;
  }

  const best = data?.bestComparison || null;
  const bestId = best?.bestTikTokProductId || best?.bestProductId || items[0]?.productId || items[0]?.itemId || '';
  const sourceHasZeroComm = Boolean(sourceItem?.hasZeroCommission);
  const hasShopeeCashbackMatch =
    ui.isShopee && items.some((p) => Number(p.estimatedCashback || 0) > 0);
  const isShopeeFavorable = Boolean(
    ui.isShopee &&
    (
      (sourceHasZeroComm && hasShopeeCashbackMatch) ||
      (best && (
        best.status === 'shopee_cheaper' ||
        best.status === 'target_cheaper' ||
        best.status === 'similar' ||
        best.status === 'same'
      ))
    )
  );
  const shopeeSwitchBannerHtml = isShopeeFavorable
    ? `<div class="tt-compare-shopee-switch-banner ${sourceHasZeroComm ? 'is-zero-source' : ''}">
         ${UI_ICONS.checkCircle}
         <span>${
           sourceHasZeroComm
             ? 'Gợi ý chuyển sang <strong>Shopee</strong> — có hoàn tiền &amp; tỷ lệ ghi nhận đơn ổn định hơn'
             : 'Gợi ý: Mua bên <strong>Shopee</strong> tỷ lệ ghi nhận đơn cao &amp; ổn định hơn'
         }</span>
       </div>`
    : '';

  const formatCompareTime = (isoStr) => {
    if (!isoStr) return '';
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
  };
  const fetchedTimeLabel = formatCompareTime(data?.fetchedAt);

  const formatCompactSales = (count) => {
    const n = Math.round(Number(count) || 0);
    if (n <= 0) return '';
    if (n >= 10000) return `${(n / 1000).toFixed(0)}k+`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k+`;
    return `${n.toLocaleString('vi-VN')}`;
  };

  const getMatchTierBadge = (tier) => {
    if (tier === 'exact') return '<span class="tt-compare-match-pill is-exact">Khớp chính xác</span>';
    if (tier === 'high') return '<span class="tt-compare-match-pill is-high">Cùng dòng SP</span>';
    return '<span class="tt-compare-match-pill is-similar">Gợi ý gần giống</span>';
  };

  const cardsHtml = items
    .map((prod) => {
      const pid = String(prod.productId || prod.itemId || '').trim();
      const sid = String(prod.shopId || '').trim();
      const vToken = String(prod.verifyToken || '').trim();
      const mScore = Number.isFinite(Number(prod.matchScore)) ? String(prod.matchScore) : '';
      const mTier = String(prod.matchTier || (prod.matchQuality === 'exact' ? 'high' : 'similar'));
      const safeImg = safeHttpsUrl(prod.imageUrl);
      const thumbHtml = safeImg
        ? `<img src="${safeImg}" alt="${escapeHtml(prod.title)}" class="tt-compare-thumb" referrerpolicy="no-referrer" loading="lazy" />`
        : `<div class="tt-compare-thumb tt-compare-thumb-fallback">${UI_ICONS.shoppingBagLg}</div>`;

      const isBestDeal =
        best &&
        (best.status === 'tiktok_cheaper' || best.status === 'shopee_cheaper' || best.status === 'target_cheaper') &&
        (mTier === 'exact' || mTier === 'high') &&
        bestId === pid;
      const badgeHtml = prod.comparisonLabel
        ? `<span class="tt-compare-card-badge ${getCompareBadgeClass(prod.comparisonStatus)}">${escapeHtml(prod.comparisonLabel)}</span>`
        : '';

      const highlightHtml =
        prod.highlightBadge && prod.highlightBadge.label
          ? `<span class="tt-compare-highlight-pill is-${escapeHtml(prod.highlightBadge.type || 'default')}">${escapeHtml(prod.highlightBadge.label)}</span>`
          : '';

      const trustParts = [];
      const ratingVal = Number(prod.rating || 0);
      const salesVal = Number(prod.sales || prod.unitsSold || 0);
      const sold7dVal = Number(prod.sold7d || 0);
      if (ratingVal > 0) trustParts.push(`⭐ ${ratingVal.toFixed(1)}`);
      if (salesVal > 0) trustParts.push(`Đã bán ${formatCompactSales(salesVal)}`);
      if (sold7dVal >= 20) trustParts.push(`+${formatCompactSales(sold7dVal)} tuần qua`);
      const trustLineHtml =
        trustParts.length > 0
          ? `<div class="tt-compare-trust-line">${escapeHtml(trustParts.join(' • '))}</div>`
          : '';

      const trustWarningHtml =
        prod.trustWarning && prod.trustWarning.message
          ? `<div class="tt-compare-trust-warning">${escapeHtml(prod.trustWarning.message)}</div>`
          : '';

      const priceDisplay = prod.hasPriceRange
        ? `Từ ${fmtVnd(prod.price)} <span class="tt-compare-price-range-tag">Nhiều phân loại</span>`
        : fmtVnd(prod.price);
      const cashbackText = prod.estimatedCashback > 0 ? `+ ${fmtVnd(prod.estimatedCashback)}` : '0đ';

      const isShopeeSwitchPick = Boolean(isShopeeFavorable && bestId === pid);

      return `
        <div class="tt-compare-card ${isBestDeal ? 'is-best-deal' : ''} ${isShopeeSwitchPick ? 'is-shopee-switch-pick' : ''}" data-tt-product-id="${escapeHtml(pid)}">
          <div class="tt-compare-card-top">
            ${thumbHtml}
            <div class="tt-compare-meta">
              <div class="tt-compare-prod-title" title="${escapeHtml(prod.title)}">${escapeHtml(prod.title)}</div>
              <div class="tt-compare-shop">Shop: ${escapeHtml(prod.shopName || ui.platformName)}</div>
              ${trustLineHtml}
              <div class="tt-compare-badges-row">
                ${getMatchTierBadge(mTier)}
                ${highlightHtml}
                ${badgeHtml}
              </div>
            </div>
          </div>

          <div class="tt-compare-pricing">
            <div class="tt-compare-price-row">
              <span>${ui.priceLabel}</span>
              <strong>${priceDisplay}</strong>
            </div>
            <div class="tt-compare-price-row is-cashback">
              <span>Hoàn tối đa ~</span>
              <strong>${cashbackText}</strong>
            </div>
          </div>
          ${trustWarningHtml}

          <div class="tt-compare-actions">
            <button
              type="button"
              class="tt-compare-buy-btn ${ui.isShopee ? 'is-shopee-btn' : ''}"
              data-tt-buy-id="${escapeHtml(pid)}"
              data-tt-shop-id="${escapeHtml(sid)}"
              data-tt-target="${escapeHtml(targetPlatform)}"
              data-tt-verify-token="${escapeHtml(vToken)}"
              data-tt-match-score="${escapeHtml(mScore)}"
              data-tt-match-tier="${escapeHtml(mTier)}"
            >
              ${UI_ICONS.shoppingCart}
              <span>${ui.ctaText}</span>
            </button>
            <div class="tt-compare-card-feedback" data-tt-feedback-id="${escapeHtml(pid)}"></div>
          </div>
        </div>
      `;
    })
    .join('');

  sec.innerHTML = `
    <div class="tt-compare-header">
      <div class="tt-compare-header-top">
        <span class="tt-compare-plat-pill is-${ui.badgeClass}">${ui.platformIcon}<span>${ui.platformName}</span></span>
      </div>
      ${shopeeSwitchBannerHtml}
    </div>
    <div class="tt-compare-grid">${cardsHtml}</div>
    <p class="tt-compare-disclaimer">
      ${fetchedTimeLabel ? `<span class="tt-compare-freshness">Đối chiếu lúc ${escapeHtml(fetchedTimeLabel)}</span> • ` : ''}${escapeHtml(disclaimer)}
    </p>
  `;

  sec.querySelectorAll('[data-tt-buy-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = btn.getAttribute('data-tt-buy-id');
      const sid = btn.getAttribute('data-tt-shop-id') || '';
      const target = btn.getAttribute('data-tt-target') || targetPlatform;
      const vToken = btn.getAttribute('data-tt-verify-token') || '';
      const mScore = btn.getAttribute('data-tt-match-score') || '';
      const mTier = btn.getAttribute('data-tt-match-tier') || '';
      if (pid) void handleBuyTikTokCompareItem(btn, pid, target, sid, { verifyToken: vToken, matchScore: mScore, matchTier: mTier });
    });
  });
}

async function handleBuyTikTokCompareItem(btnEl, productId, targetPlatform = 'tiktok', shopId = '', meta = {}) {
  const cleanId = String(productId || '').trim();
  const ui = getCompareTargetUi(targetPlatform);
  const flightKey = `${targetPlatform}:${cleanId}`;
  if (!cleanId || inFlightTikTokCompareLinks.has(flightKey)) return;

  const feedbackEl = document.querySelector(`[data-tt-feedback-id="${escapeCssAttr(cleanId)}"]`);
  if (!authToken && !meta?.allowGuest) {
    if (feedbackEl) {
      feedbackEl.innerHTML = `
        <div class="tt-compare-guest-hint">
          ⚠️ Bạn chưa đăng nhập — mua ngay sẽ <strong>không được tính hoàn tiền</strong>.
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:6px;">
            <button type="button" class="inline-link" data-open-auth="login">Đăng nhập để hoàn tiền</button>
            <button type="button" class="inline-link" data-force-guest-compare="1">Tiếp tục mua (không hoàn tiền)</button>
          </div>
        </div>
      `;
      feedbackEl.querySelector('[data-open-auth="login"]')?.addEventListener('click', () => {
        savePendingAffiliateAction({
          surface: 'compare',
          platform: targetPlatform,
          productId: cleanId,
          shopId: shopId || ''
        });
      });
      feedbackEl.querySelector('[data-force-guest-compare]')?.addEventListener('click', () => {
        void handleBuyTikTokCompareItem(btnEl, productId, targetPlatform, shopId, { ...meta, allowGuest: true });
      });
    }
    showToast('Vui lòng đăng nhập để mua hàng được hoàn tiền!', 'info');
    return;
  }

  const userScope = getAffiliateCacheUserScope();
  const sessionKey = userScope ? `${targetPlatform}:${cleanId}:${userScope}` : '';

  // Reuse already-generated affiliate link for the same product & exact user within 15-min TTL
  const cachedEntry = sessionKey ? createdTikTokCompareLinks.get(sessionKey) : null;
  const cachedAffUrl =
    cachedEntry && Date.now() - Number(cachedEntry.createdAt || 0) < AFFILIATE_LINK_CACHE_TTL_MS
      ? cachedEntry.url
      : '';
  if (sessionKey && cachedEntry && !cachedAffUrl) {
    createdTikTokCompareLinks.delete(sessionKey);
  }
  const isMobileDeepLink = isMobileAppDeepLinkDevice();
  if (cachedAffUrl) {
    const rawCached = safeAppOrWebUrl(cachedAffUrl, true);
    const cachedMobileTarget = (ui.isShopee && rawCached ? buildAndroidShopeeIntentUrl(rawCached) : '') || rawCached;
    const cachedOpenTarget = isMobileDeepLink ? cachedMobileTarget : (getSafeGoPath(cachedEntry?.goUrl) || rawCached);
    if (cachedOpenTarget) {
      const cachedMode = cachedOpenTarget.startsWith('intent://')
        ? 'intent'
        : cachedOpenTarget.startsWith('/go/')
        ? 'go_redirect'
        : isMobileDeepLink
        ? 'universal'
        : 'web';
      window.lilaAnalytics?.trackClickOpen?.({
        clickId: cachedEntry?.clickId || '',
        platform: targetPlatform,
        productId: cleanId,
        sourceSurface: ui.isShopee ? 'compare_tt_to_sp' : 'compare_sp_to_tt',
        handoffMode: cachedMode
      });
      if (isMobileDeepLink) {
        window.location.assign(cachedOpenTarget);
      } else {
        window.open(cachedOpenTarget, '_blank', 'noopener,noreferrer');
      }
      showToast(`Đang mở sản phẩm ${ui.platformName} qua link hoàn tiền!`);
      return;
    }
  }

  const capturedSeq = tiktokCompareRenderSeq;
  inFlightTikTokCompareLinks.add(flightKey);
  const originalHtml = btnEl.innerHTML;
  btnEl.disabled = true;
  btnEl.textContent = 'Đang tạo link hoàn tiền...';
  if (feedbackEl) feedbackEl.innerHTML = '';
  const preWin = preOpenSafeAffiliateTab();

  try {
    const reqBody = ui.isShopee
      ? {
          itemId: cleanId,
          productName: btnEl.closest('.tt-compare-card')?.querySelector('.tt-compare-prod-title')?.textContent?.trim() || '',
          ...(shopId ? { shopId } : {}),
          ...(meta?.verifyToken ? { verifyToken: meta.verifyToken } : {}),
          ...(meta?.matchScore ? { matchScore: Number(meta.matchScore) } : {}),
          ...(meta?.matchTier ? { matchTier: meta.matchTier } : {})
        }
      : {
          productId: cleanId,
          productName: btnEl.closest('.tt-compare-card')?.querySelector('.tt-compare-prod-title')?.textContent?.trim() || '',
          ...(meta?.verifyToken ? { verifyToken: meta.verifyToken } : {}),
          ...(meta?.matchScore ? { matchScore: Number(meta.matchScore) } : {}),
          ...(meta?.matchTier ? { matchTier: meta.matchTier } : {})
        };
    const res = await apiFetch(ui.linkEndpoint, {
      method: 'POST',
      body: JSON.stringify(reqBody)
    });

    const rawAffUrl = safeAppOrWebUrl(res?.affiliateUrl, true);
    const rawOpenAffUrl = safeAppOrWebUrl(res?.openAffiliateUrl, true) || rawAffUrl;
    const safeGoPath = getSafeGoPath(res?.goUrl);
    if (!res?.ok || !rawAffUrl) {
      throw new Error(res?.error || `Không thể tạo link Affiliate ${ui.platformName} hợp lệ.`);
    }

    if (sessionKey) {
      createdTikTokCompareLinks.set(sessionKey, {
        url: rawOpenAffUrl,
        goUrl: safeGoPath,
        clickId: res?.clickId || '',
        createdAt: Date.now()
      });
    }
    if (capturedSeq !== tiktokCompareRenderSeq) {
      if (preWin && !preWin.closed) {
        try { preWin.close(); } catch (_) {}
      }
      return;
    }

    const mobileDirectTarget = (ui.isShopee && rawOpenAffUrl ? buildAndroidShopeeIntentUrl(rawOpenAffUrl) : '') || rawOpenAffUrl;
    const openTargetUrl = isMobileDeepLink ? mobileDirectTarget : (safeGoPath || rawOpenAffUrl);
    const isAndroidIntentTarget = openTargetUrl.startsWith('intent://');
    const compareHandoffMode = isAndroidIntentTarget
      ? 'intent'
      : openTargetUrl.startsWith('/go/')
      ? 'go_redirect'
      : isMobileDeepLink
      ? 'universal'
      : 'web';
    const compareSurface = ui.isShopee ? 'compare_tt_to_sp' : 'compare_sp_to_tt';
    let opened = false;
    if (isMobileDeepLink) {
      // ERR-10: Android Chrome blocks async intent:// after await apiFetch (expired user gesture) without throwing.
      // Leave opened=false for intent:// & iOS so user taps the highlighted <a href="intent://..."> in a fresh gesture.
      if (!isIosMobileDevice() && !isAndroidIntentTarget) {
        try {
          window.lilaAnalytics?.trackClickOpen?.({
            clickId: res?.clickId || '',
            platform: targetPlatform,
            productId: cleanId,
            sourceSurface: compareSurface,
            handoffMode: compareHandoffMode
          });
          window.location.assign(openTargetUrl);
          opened = true;
        } catch (_) {
          opened = false;
        }
      }
    } else {
      if (preWin && !preWin.closed) {
        try {
          preWin.location.replace(openTargetUrl);
          opened = true;
        } catch (_) {
          opened = false;
        }
      }
      if (!opened) {
        opened = Boolean(window.open(openTargetUrl, '_blank', 'noopener,noreferrer'));
      }
      if (opened && !openTargetUrl.startsWith('/go/')) {
        window.lilaAnalytics?.trackClickOpen?.({
          clickId: res?.clickId || '',
          platform: targetPlatform,
          productId: cleanId,
          sourceSurface: compareSurface,
          handoffMode: compareHandoffMode
        });
      }
    }
    const safeOpenUrlHtml = escapeHtml(openTargetUrl);
    const safeAffUrlHtml = escapeHtml(rawAffUrl);
    const safeClickIdHtml = escapeHtml(res?.clickId || '');
    const openLinkAttrs = getAffiliateLinkTargetAttrs(targetPlatform);
    const guestHintHtml =
      res.isLoggedIn === false
        ? '<div class="tt-compare-guest-hint">⚠️ Chưa đăng nhập nên đơn sẽ không tính hoàn. <button type="button" class="inline-link" data-open-auth="login">Đăng nhập ngay</button></div>'
        : '';

    if (feedbackEl) {
      feedbackEl.innerHTML = `
        <div class="tt-compare-ready-links ${!opened ? 'is-highlight' : ''}">
          <a href="${safeOpenUrlHtml}" ${openLinkAttrs} data-click-id="${safeClickIdHtml}" data-platform="${escapeHtml(targetPlatform)}" data-product-id="${escapeHtml(cleanId)}" data-source-surface="${compareSurface}" data-handoff-mode="${compareHandoffMode}" class="tt-compare-open-now">${ui.openNowText}</a>
          <button type="button" class="tt-compare-copy-btn" data-copy="${safeAffUrlHtml}" data-click-id="${safeClickIdHtml}" data-platform="${escapeHtml(targetPlatform)}" data-product-id="${escapeHtml(cleanId)}" data-source-surface="${compareSurface}" data-copy-msg="${ui.copyMsg}">Sao chép</button>
        </div>
        ${guestHintHtml}
      `;
      if (isMobileDeepLink && opened && !isIosMobileDevice()) {
        setTimeout(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
            feedbackEl.querySelector('.tt-compare-ready-links')?.classList.add('is-highlight');
          }
        }, 700);
      }
    }

    if (opened) {
      showToast(`Đã tạo link hoàn tiền ${ui.platformName} thành công!`);
    } else {
      showToast(`Đã tạo link ${ui.platformName}! Bấm "${ui.openNowText}" để mở ngay.`);
    }
  } catch (err) {
    if (preWin && !preWin.closed) {
      try { preWin.close(); } catch (_) {}
    }
    if (capturedSeq !== tiktokCompareRenderSeq) {
      return;
    }
    const msg = err?.message || `Không thể tạo link hoàn tiền ${ui.platformName} lúc này.`;
    if (feedbackEl) {
      feedbackEl.innerHTML = `<div class="tt-compare-card-error">${escapeHtml(msg)}</div>`;
    }
    showToast(msg);
  } finally {
    inFlightTikTokCompareLinks.delete(flightKey);
    if (capturedSeq === tiktokCompareRenderSeq) {
      btnEl.disabled = false;
      btnEl.innerHTML = originalHtml;
    }
  }
}

async function loadCrossPlatformComparison(targetPlatform, sourceItem) {
  if (!sourceItem || !sourceItem.productName) {
    resetTikTokComparison();
    return;
  }

  const ui = getCompareTargetUi(targetPlatform);
  if (tiktokCompareAbortController) {
    tiktokCompareAbortController.abort();
  }
  const controller = new AbortController();
  tiktokCompareAbortController = controller;
  const currentSeq = ++tiktokCompareRenderSeq;

  renderTikTokComparisonLoading(targetPlatform);

  try {
    const payload = ui.isShopee
      ? {
          productName: sourceItem.productName,
          tiktokPrice: sourceItem.price || 0,
          tiktokEstimatedCashback: sourceItem.estimatedCashback || 0
        }
      : {
          productName: sourceItem.productName,
          shopeePrice: sourceItem.price || 0,
          shopeeEstimatedCashback: sourceItem.estimatedCashback || 0
        };

    const data = await apiFetch(ui.searchEndpoint, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal: controller.signal,
      silentConnectionNotice: true
    });

    if (controller.signal.aborted || currentSeq !== tiktokCompareRenderSeq) return;
    renderTikTokComparisonResults(data, sourceItem, targetPlatform);
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError' || currentSeq !== tiktokCompareRenderSeq) return;
    renderTikTokComparisonError(
      err?.message || `Hệ thống đối chiếu ${ui.platformName} tạm thời không phản hồi.`,
      sourceItem,
      targetPlatform
    );
  }
}

async function loadTikTokPriceComparison(shopeeItem) {
  return loadCrossPlatformComparison('tiktok', shopeeItem);
}

function renderAuthRefreshRetryNote() {
  if (!resultCardsList) return;
  const notes = resultCardsList.querySelectorAll('.guest-card-note');
  if (notes.length > 0) {
    notes.forEach((noteEl) => {
      noteEl.classList.add('is-error-note');
      noteEl.innerHTML =
        'Chưa cập nhật được liên kết theo tài khoản vừa đăng nhập do lỗi mạng. <button type="button" class="inline-link retry-auth-convert-btn">Bấm để tạo lại link hoàn tiền</button>';
    });
    resultCardsList.querySelectorAll('.retry-auth-convert-btn').forEach((btnEl) => {
      btnEl.addEventListener('click', () => {
        refreshGuestConversionAfterAuth(currentUser);
      });
    });
  }
}

on('getCashbackLinkBtn', 'click', () => handleGetCashbackLink());

// ================= USER WALLET & ORDERS =================
const wdBankAccountInput = document.getElementById('wdBankAccount');
const wdPasswordConfirmGroup = document.getElementById('wdPasswordConfirmGroup');

function syncWithdrawalMethodUi(preferredMethod = null) {
  syncPayoutMethodFields({
    methodSelectId: 'wdMethod',
    bankGroupId: 'wdBankNameGroup',
    bankSelectId: 'wdBankName',
    accLabelId: 'wdBankAccountLabel',
    accInputId: 'wdBankAccount',
    ownerLabelId: 'wdBankOwnerLabel',
    stateObj: walletPayoutState,
    preferredMethod
  });
  syncWithdrawalPasswordRequirement();
}

function syncWithdrawalPasswordRequirement() {
  const savedAcc = String(currentUser?.bankAccount || '').replace(/\s+/g, '');
  const savedBank = String(currentUser?.bankName || '').trim();
  const newAcc = String(wdBankAccountInput?.value || '').replace(/\s+/g, '');
  const newBank = String(document.getElementById('wdBankName')?.value || '').trim();
  const required =
    !savedAcc ||
    newAcc !== savedAcc ||
    Boolean(savedBank && newBank && newBank !== savedBank);
  wdPasswordConfirmGroup?.classList.toggle('hidden', !required);
  const input = document.getElementById('wdCurrentPassword');
  if (input) input.required = required;
  return required;
}
wdBankAccountInput?.addEventListener('input', syncWithdrawalPasswordRequirement);

on('wdMethod', 'change', () => {
  syncWithdrawalMethodUi();
});
on('wdBankName', 'change', () => {
  const val = document.getElementById('wdBankName')?.value || '';
  if (val === 'MoMo') {
    requestAnimationFrame(() => {
      syncWithdrawalMethodUi('momo');
      wdBankAccountInput?.focus();
    });
  } else {
    if (val) walletPayoutState.lastBank = val;
    syncWithdrawalPasswordRequirement();
  }
});

// Self-Service Account Profile & Password Settings
on('toggleAccProfileBtn', 'click', () => {
  const profilePanel = document.getElementById('accProfilePanel');
  const pwdPanel = document.getElementById('accPasswordPanel');
  const profileBtn = document.getElementById('toggleAccProfileBtn');
  const pwdBtn = document.getElementById('toggleAccPasswordBtn');
  if (!profilePanel || !profileBtn) return;
  const willOpen = profilePanel.classList.contains('hidden');
  profilePanel.classList.toggle('hidden', !willOpen);
  profileBtn.classList.toggle('active', willOpen);
  profileBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (willOpen) {
    pwdPanel?.classList.add('hidden');
    pwdBtn?.classList.remove('active');
    pwdBtn?.setAttribute('aria-expanded', 'false');
    syncAccountProfileUi({ populateForm: true });
  }
});

on('toggleAccPasswordBtn', 'click', () => {
  const profilePanel = document.getElementById('accProfilePanel');
  const pwdPanel = document.getElementById('accPasswordPanel');
  const profileBtn = document.getElementById('toggleAccProfileBtn');
  const pwdBtn = document.getElementById('toggleAccPasswordBtn');
  if (!pwdPanel || !pwdBtn) return;
  const willOpen = pwdPanel.classList.contains('hidden');
  pwdPanel.classList.toggle('hidden', !willOpen);
  pwdBtn.classList.toggle('active', willOpen);
  pwdBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  if (willOpen) {
    profilePanel?.classList.add('hidden');
    profileBtn?.classList.remove('active');
    profileBtn?.setAttribute('aria-expanded', 'false');
  }
});

on('accBankMethod', 'change', () => {
  syncPayoutMethodFields({
    methodSelectId: 'accBankMethod',
    bankGroupId: 'accBankNameGroup',
    bankSelectId: 'accBankName',
    accLabelId: 'accBankAccountLabel',
    accInputId: 'accBankAccount',
    ownerLabelId: 'accBankOwnerLabel',
    stateObj: accountPayoutState
  });
  syncAccountBankPasswordRequirement();
});
on('accBankName', 'change', () => {
  const val = document.getElementById('accBankName')?.value || '';
  if (val === 'MoMo') {
    requestAnimationFrame(() => {
      syncPayoutMethodFields({
        methodSelectId: 'accBankMethod',
        bankGroupId: 'accBankNameGroup',
        bankSelectId: 'accBankName',
        accLabelId: 'accBankAccountLabel',
        accInputId: 'accBankAccount',
        ownerLabelId: 'accBankOwnerLabel',
        stateObj: accountPayoutState,
        preferredMethod: 'momo'
      });
      syncAccountBankPasswordRequirement();
      document.getElementById('accBankAccount')?.focus();
    });
  } else {
    if (val) accountPayoutState.lastBank = val;
    syncAccountBankPasswordRequirement();
  }
  if (typeof syncLeaderboardPrivacyButton === 'function') {
    syncLeaderboardPrivacyButton();
  }
});
on('accBankAccount', 'input', syncAccountBankPasswordRequirement);
on('accProfileEmail', 'input', syncAccountBankPasswordRequirement);

on('accProfileForm', 'submit', async (e) => {
  e.preventDefault();
  if (!authToken) return;
  const name = document.getElementById('accProfileName')?.value?.trim() || '';
  const email = document.getElementById('accProfileEmail')?.value?.trim() || '';
  const method = document.getElementById('accBankMethod')?.value || 'bank';
  const bankName =
    method === 'momo'
      ? 'MoMo'
      : document.getElementById('accBankName')?.value?.trim() || '';
  const bankAccount =
    document.getElementById('accBankAccount')?.value?.replace(/\s+/g, '') || '';
  const bankOwner =
    document.getElementById('accBankOwner')?.value?.trim().toUpperCase() || '';
  const currentPassword =
    document.getElementById('accBankCurrentPassword')?.value || '';

  if (name.length < 2) {
    showToast('Vui lòng nhập Họ và tên hợp lệ (tối thiểu 2 ký tự).');
    return;
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Địa chỉ Email không hợp lệ.');
    return;
  }
  if ((bankAccount || bankOwner) && !bankName) {
    showToast('Vui lòng chọn Ngân hàng nhận tiền.');
    return;
  }
  if (bankName && (!bankAccount || bankAccount.length < 4 || !bankOwner || bankOwner.length < 2)) {
    showToast('Vui lòng nhập đầy đủ Số tài khoản (tối thiểu 4 số) và Tên chủ tài khoản.');
    return;
  }

  const saveBtn = document.getElementById('saveAccProfileBtn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Đang lưu...';
  }
  try {
    const payload = { name, email, bankName, bankAccount, bankOwner };
    if (currentPassword) payload.currentPassword = currentPassword;
    const res = await apiFetch('/api/user/profile', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (res?.user) {
      currentUser = res.user;
      safeStorage.set(
        USER_KEY,
        JSON.stringify({
          code: currentUser.code,
          name: currentUser.name,
          role: currentUser.role
        })
      );
      const pwdInput = document.getElementById('accBankCurrentPassword');
      if (pwdInput) pwdInput.value = '';
      syncAuthUi();
      if (document.getElementById('wdBankName')) {
        document.getElementById('wdBankName').value = currentUser.bankName || '';
      }
      if (document.getElementById('wdBankAccount')) {
        document.getElementById('wdBankAccount').value = currentUser.bankAccount || '';
      }
      if (document.getElementById('wdBankOwner')) {
        document.getElementById('wdBankOwner').value = currentUser.bankOwner || '';
      }
      syncWithdrawalMethodUi(currentUser.bankName === 'MoMo' ? 'momo' : 'bank');
      document.getElementById('accProfilePanel')?.classList.add('hidden');
      const profileBtn = document.getElementById('toggleAccProfileBtn');
      profileBtn?.classList.remove('active');
      profileBtn?.setAttribute('aria-expanded', 'false');
    }
    showToast('Đã lưu thông tin hồ sơ & tài khoản nhận tiền!');
  } catch (err) {
    showToast(err.message);
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Lưu Thông Tin Hồ Sơ';
    }
  }
});

on('accPasswordForm', 'submit', async (e) => {
  e.preventDefault();
  if (!authToken) return;
  const currentPassword = document.getElementById('accOldPassword')?.value || '';
  const newPassword = document.getElementById('accNewPassword')?.value || '';
  const confirmPassword = document.getElementById('accConfirmPassword')?.value || '';

  if (!currentPassword || !newPassword) {
    showToast('Vui lòng nhập đầy đủ mật khẩu hiện tại và mật khẩu mới.');
    return;
  }
  if (newPassword.length < 6) {
    showToast('Mật khẩu mới phải có tối thiểu 6 ký tự.');
    return;
  }
  if (newPassword !== confirmPassword) {
    showToast('Mật khẩu xác nhận không khớp với mật khẩu mới!');
    return;
  }

  const saveBtn = document.getElementById('saveAccPasswordBtn');
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Đang cập nhật...';
  }
  try {
    const res = await apiFetch('/api/user/change-password', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, newPassword })
    });
    ['accOldPassword', 'accNewPassword', 'accConfirmPassword'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    document.getElementById('accPasswordPanel')?.classList.add('hidden');
    const pwdBtn = document.getElementById('toggleAccPasswordBtn');
    pwdBtn?.classList.remove('active');
    pwdBtn?.setAttribute('aria-expanded', 'false');
    showToast(res?.message || 'Đổi mật khẩu thành công!');
  } catch (err) {
    showToast(err.message);
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Cập Nhật Mật Khẩu Mới';
    }
  }
});

const USER_ORDERS_LIMIT = 10;
let userOrdersPage = 1;
let userLedgerPage = 1;
let userOrdersTotalPages = 1;
let userOrdersCache = [];
let activeOrderStatusFilter = 'all';
let activeOrderPlatformFilter = 'all';
let userOrderStatusCountsCache = null;

const ORD_COPY_SVG = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const ORD_CHEVRON_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
const ORD_STATUS_ICONS = {
  pending: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  approved: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  cancelled: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>'
};

function renderUserOrdersSkeleton() {
  const ordBody = document.getElementById('userOrdersTableBody');
  if (!ordBody) return;
  const rowHtml = `
    <tr class="ord-skeleton-row">
      <td colspan="4">
        <div class="ord-skeleton-box">
          <div class="ord-skel-line w-40"></div>
          <div class="ord-skel-line w-85"></div>
          <div class="ord-skel-line w-55"></div>
        </div>
      </td>
    </tr>`;
  ordBody.innerHTML = rowHtml + rowHtml + rowHtml;
}

function renderUserOrdersError(message) {
  const ordBody = document.getElementById('userOrdersTableBody');
  if (!ordBody) return;
  ordBody.innerHTML = `
    <tr>
      <td colspan="4" class="text-center">
        <div class="orders-error-box">
          <strong>Không thể tải danh sách đơn hàng</strong>
          <p>${escapeHtml(message || 'Kết nối đang gián đoạn. Vui lòng thử lại sau giây lát.')}</p>
          <button type="button" class="btn btn-primary btn-sm" id="retryOrdersLoadBtn">Thử lại</button>
        </div>
      </td>
    </tr>`;
}

function resetUserOrderFilters() {
  activeOrderStatusFilter = 'all';
  activeOrderPlatformFilter = 'all';
  const searchInp = document.getElementById('userOrderSearchInput');
  if (searchInp) searchInp.value = '';
  document.getElementById('clearOrderSearchBtn')?.classList.add('hidden');
  document.querySelectorAll('[data-order-status]').forEach((btn) => {
    const isAll = btn.getAttribute('data-order-status') === 'all';
    btn.classList.toggle('active', isAll);
    btn.setAttribute('aria-selected', isAll ? 'true' : 'false');
  });
  document.querySelectorAll('[data-order-platform]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-order-platform') === 'all');
  });
  if (authToken) {
    userOrdersPage = 1;
    loadUserOrdersPage(1);
  } else {
    renderUserOrdersTable(userOrdersCache);
  }
}

function formatOrderDateVn(iso, mode = 'full') {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  try {
    if (mode === 'short') {
      return d.toLocaleDateString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric'
      });
    }
    const timeStr = d.toLocaleTimeString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
    const dateStr = d.toLocaleDateString('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric'
    });
    return `${timeStr} • ${dateStr}`;
  } catch {
    return mode === 'short' ? d.toLocaleDateString('vi-VN') : d.toLocaleString('vi-VN');
  }
}

let activeOrderDetailReqSeq = 0;

function getOrderItemStatusMeta(status) {
  const s = String(status || 'unknown').toLowerCase();
  const map = {
    completed: { label: 'Hoàn thành', cls: 'is-completed' },
    pending: { label: 'Chờ xử lý', cls: 'is-pending' },
    cancelled: { label: 'Đã hủy', cls: 'is-cancelled' },
    refunded: { label: 'Hoàn trả', cls: 'is-refunded' },
    partially_refunded: { label: 'Hoàn 1 phần', cls: 'is-partially_refunded' },
    unknown: { label: 'Chưa rõ', cls: 'is-unknown' }
  };
  return map[s] || map.unknown;
}

function getOrderItemsSummaryBadgeHtml(summaryStatus) {
  const map = {
    partially_cancelled: { label: 'Một phần đã hủy', cls: 'is-danger' },
    partially_refunded: { label: 'Một phần hoàn trả', cls: '' },
    partially_cancelled_and_refunded: { label: 'Hủy/Hoàn 1 phần', cls: 'is-danger' },
    has_pending: { label: 'Có món chờ duyệt', cls: 'is-info' },
    has_unknown: { label: 'Cần đối soát', cls: '' }
  };
  const info = map[String(summaryStatus || '')];
  if (!info) return '';
  return `<span class="ord-items-summary-pill ${info.cls}">${info.label}</span>`;
}

function renderOrderItemsChipHtml(order, interactive = false) {
  const count = Number(order?.itemCount || (Array.isArray(order?.items) ? order.items.length : 0));
  if (count <= 1) return '';
  const extraLabel = `+${count - 1} món nữa · ${count} sản phẩm`;
  const sumBadge = getOrderItemsSummaryBadgeHtml(order?.itemsSummaryStatus);
  if (interactive) {
    const ordKey = escapeHtml(order.id || order.orderSn || '');
    const ordSnEsc = escapeHtml(order.orderSn || '');
    const platEsc = escapeHtml(order.platform || 'shopee');
    return `<div class="ord-items-chip-row"><button type="button" class="ord-items-chip" data-ord-action="view-items" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" title="Xem chi tiết ${count} sản phẩm trong đơn">${extraLabel}</button>${sumBadge}</div>`;
  }
  return `<div class="ord-items-chip-row"><span class="ord-items-chip is-user">${extraLabel}</span>${sumBadge}</div>`;
}

function renderUserOrderItemsSectionHtml(order) {
  const items = Array.isArray(order?.items) ? order.items : [];
  if (items.length === 0) {
    const productNameRaw = String(order?.productName || '').trim() || 'Đơn hàng mua sắm';
    const isLongProduct = productNameRaw.length > 88;
    return `
      <div>
        <div class="ord-detail-section-title">Sản phẩm</div>
        <div class="ord-detail-product-box">
          <div class="ord-detail-product${isLongProduct ? ' is-clamped' : ''}" id="ordDetailProdText">${escapeHtml(productNameRaw)}</div>
          ${isLongProduct ? '<button type="button" class="ord-product-toggle" id="ordDetailProdToggle" aria-expanded="false">Xem thêm</button>' : ''}
        </div>
      </div>`;
  }

  const fmtCbCell = (it) => {
    if (it.cashbackDeterminable === false || it.allocatedCashback === null || it.allocatedCashback === undefined) {
      return '<span class="ord-subitem-cb is-zero">Chưa tách riêng</span>';
    }
    const val = Math.max(0, Number(it.allocatedCashback || 0));
    const isExcluded = it.status === 'cancelled' || it.status === 'refunded';
    return `<span class="ord-subitem-cb${isExcluded || val === 0 ? ' is-zero' : ''}">${isExcluded || val === 0 ? fmtVnd(val) : `+${fmtVnd(val)}`}</span>`;
  };

  const renderSubName = (rawName) => {
    const clean = String(rawName || 'Sản phẩm');
    const esc = escapeHtml(clean);
    const isLong = clean.length > 65;
    return isLong
      ? `<div class="ord-subitem-name is-clamped" data-expandable="1" title="${esc}">${esc}</div>`
      : `<div class="ord-subitem-name">${esc}</div>`;
  };

  const rowsHtml = items.map((it) => {
    const st = getOrderItemStatusMeta(it.status);
    const refundNote = Number(it.refundAmount || 0) > 0
      ? `<span>Hoàn trả: ${fmtVnd(it.refundAmount)}</span>`
      : '';
    const varNote = it.variationName ? `<span>${escapeHtml(it.variationName)}</span>` : '';
    return `
      <tr>
        <td>
          ${renderSubName(it.productName)}
          <div class="ord-subitem-meta"><span class="ord-item-st-pill ${st.cls}">${st.label}</span>${varNote}${refundNote}</div>
        </td>
        <td class="is-num">${Number(it.qty ?? 1)}</td>
        <td class="is-num">${fmtVnd(it.amount || 0)}</td>
        <td class="is-num">${fmtCbCell(it)}</td>
      </tr>`;
  }).join('');

  const cardsHtml = items.map((it) => {
    const st = getOrderItemStatusMeta(it.status);
    const refundNote = Number(it.refundAmount || 0) > 0
      ? `<span>Hoàn trả: ${fmtVnd(it.refundAmount)}</span>`
      : '';
    const varNote = it.variationName ? `<span>${escapeHtml(it.variationName)}</span>` : '';
    return `
      <div class="ord-subitem-card">
        ${renderSubName(it.productName)}
        <div class="ord-subitem-meta"><span class="ord-item-st-pill ${st.cls}">${st.label}</span><span>SL: ${Number(it.qty ?? 1)}</span>${varNote}${refundNote}</div>
        <div class="ord-subitem-card-foot">
          <span>Giá trị: <strong>${fmtVnd(it.amount || 0)}</strong></span>
          <span>Hoàn tiền: ${fmtCbCell(it)}</span>
        </div>
      </div>`;
  }).join('');

  const totalCb = String(order.status || '').toLowerCase() === 'cancelled'
    ? 0
    : Math.max(0, Number(order.userCashbackAmount || 0));
  const allocNote = order.cashbackAllocatable === false
    ? '<div class="ord-subitems-note">Chưa thể tách chính xác tiền hoàn riêng cho từng món do báo cáo sàn thiếu hoa hồng theo sản phẩm. Tổng tiền hoàn đơn chính vẫn chính xác tuyệt đối.</div>'
    : '';

  return `
    <div>
      <div class="ord-detail-section-title">Chi tiết sản phẩm (${items.length} món)</div>
      <div class="ord-subitems-wrap has-cards">
        <table class="ord-subitems-table">
          <thead>
            <tr>
              <th>Sản phẩm</th>
              <th class="is-num">SL</th>
              <th class="is-num">Giá trị</th>
              <th class="is-num">Hoàn tiền</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <div class="ord-subitems-cards">${cardsHtml}</div>
        <div class="ord-subitems-total-row">
          <span>Tổng hoàn tiền đơn chính</span>
          <strong>${totalCb > 0 ? `+${fmtVnd(totalCb)}` : fmtVnd(0)}</strong>
        </div>
        ${allocNote}
      </div>
    </div>`;
}

function closeOrderDetailSheet() {
  activeOrderDetailReqSeq += 1;
  const overlay = document.getElementById('orderDetailSheetOverlay');
  if (!overlay) return;
  overlay.classList.remove('is-open');
  overlay.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('sheet-lock');
}

function renderOrderDetailSheetContent(order, body, footer) {
  const rawStatus = String(order.status || 'pending').toLowerCase();
  const isApproved = rawStatus === 'approved';
  const isCancelled = rawStatus === 'cancelled' || Boolean(order.claimRejected);
  const isPending = !isApproved && !isCancelled;
  const cashbackVal = Math.max(0, Number(order.userCashbackAmount || 0));
  const stCls = getStatusClass(isCancelled ? 'cancelled' : rawStatus);
  const stIcon = isApproved ? ORD_STATUS_ICONS.approved : isCancelled ? ORD_STATUS_ICONS.cancelled : ORD_STATUS_ICONS.pending;
  const stLabel = isApproved
    ? 'Đã cộng vào ví'
    : isCancelled
      ? (order.claimRejected ? 'Từ chối xác minh' : 'Đơn bị huỷ')
      : (order.claimPending ? 'Chờ xác minh' : 'Đang đối soát');
  const plat = String(order.platform || '').toLowerCase();
  const platBadge = plat === 'tiktok'
    ? '<span class="plat-badge-inline tiktok">TikTok Shop</span>'
    : '<span class="plat-badge-inline shopee">Shopee</span>';
  const cbToneCls = isApproved ? 'is-approved' : isCancelled ? 'is-cancelled' : 'is-pending';
  const cbPrefix = isCancelled || cashbackVal <= 0 ? '' : '+';
  const cbSubLabel = isApproved
    ? (cashbackVal > 0
      ? 'Tiền hoàn đã cộng vào số dư khả dụng trong Ví'
      : 'Đơn hoàn tất (sản phẩm không phát sinh hoa hồng sàn)')
    : isCancelled
      ? 'Đơn không đủ điều kiện nhận hoàn tiền'
      : (order.claimPending
        ? 'Tiền hoàn dự kiến • Đang chờ Admin xác minh đơn'
        : 'Tiền hoàn dự kiến • Đang chờ sàn xác nhận');

  const createdShort = formatOrderDateVn(order.createdAt, 'short');
  const createdFull = formatOrderDateVn(order.createdAt, 'full');
  const updatedFull = order.updatedAt ? formatOrderDateVn(order.updatedAt, 'full') : createdFull;
  const updatedShort = order.updatedAt ? formatOrderDateVn(order.updatedAt, 'short') : '';

  // Timeline strictly mirrors real backend status (never shows all green unless status === 'approved')
  const step1Conn = isApproved ? 'is-conn-done' : isCancelled ? 'is-conn-cancelled' : 'is-conn-active';
  const step2Cls = isApproved
    ? 'is-done is-conn-done'
    : isCancelled
      ? 'is-cancelled'
      : 'is-active';
  const step2Dot = isApproved ? '✓' : isCancelled ? '✕' : '•••';
  const step2Label = isCancelled
    ? (order.claimRejected ? 'Từ chối' : 'Đơn bị huỷ')
    : (order.claimPending ? 'Chờ xác minh' : 'Sàn đối soát');
  const step2Sub = isApproved
    ? 'Đã xác nhận'
    : isCancelled
      ? (updatedShort || 'Không đạt')
      : 'Đang kiểm tra';

  const step3Cls = isApproved ? 'is-done' : isCancelled ? 'is-stopped' : '';
  const step3Dot = isApproved ? '✓' : isCancelled ? '—' : '3';
  const step3Sub = isApproved
    ? (updatedShort || 'Hoàn tất')
    : isCancelled
      ? 'Không cộng tiền'
      : 'Chờ duyệt';

  const noteCls = isApproved ? 'is-approved' : isCancelled ? 'is-cancelled' : 'is-pending';
  const noteIcon = isApproved ? '✓' : isCancelled ? '!' : 'i';
  const noteText = isApproved
    ? (cashbackVal > 0
      ? 'Tiền hoàn đã được cộng vào số dư khả dụng trong Ví LiLa. Bạn có thể kiểm tra biến động số dư hoặc tạo lệnh rút khi đủ hạn mức.'
      : 'Đơn hàng đã hoàn tất đối soát với sàn nhưng không phát sinh hoa hồng nên tiền hoàn bằng 0đ.')
    : isCancelled
      ? escapeHtml(order.rejectReason || order.claimRejectReason || 'Đơn hàng bị hủy, hoàn trả hoặc không đủ điều kiện đối soát từ sàn.')
      : (order.claimPending
        ? 'Yêu cầu bổ sung đơn của bạn đã được tiếp nhận và đang chờ Admin đối chiếu với báo cáo sàn.'
        : 'Đơn hàng đã được ghi nhận thành công. Sàn đang xác nhận đơn giao thành công và không phát sinh trả hàng trước khi cộng tiền vào ví.');

  const orderAmtRow = Number(order.orderAmount) > 0
    ? `<div class="ord-detail-row"><span>Giá trị đơn hàng</span><strong>${fmtVnd(order.orderAmount)}</strong></div>`
    : '';

  const snEsc = escapeHtml(order.orderSn || '—');
  const sheetPanel = document.getElementById('orderDetailSheetPanel');
  const hasSubitems = Array.isArray(order.items) && order.items.length > 0;
  sheetPanel?.classList.toggle('has-subitems', hasSubitems);
  const productSectionHtml = renderUserOrderItemsSectionHtml(order);

  body.innerHTML = `
    <div class="ord-detail-hero ${cbToneCls}">
      <div class="ord-detail-hero-top">
        ${platBadge}
        <span class="status-badge ${stCls}"><span class="ord-status-icon">${stIcon}</span>${stLabel}</span>
      </div>
      <div class="ord-detail-amount ${cbToneCls}">${cbPrefix}${fmtVnd(cashbackVal)}</div>
      <div class="ord-detail-amount-sub">${cbSubLabel}</div>
    </div>

    <div class="ord-timeline" aria-label="Tiến trình đối soát">
      <div class="ord-step is-done ${step1Conn}">
        <span class="ord-step-dot">✓</span>
        <span class="ord-step-label">Ghi nhận đơn</span>
        <span class="ord-step-date">${createdShort}</span>
      </div>
      <div class="ord-step ${step2Cls}">
        <span class="ord-step-dot">${step2Dot}</span>
        <span class="ord-step-label">${step2Label}</span>
        <span class="ord-step-date">${step2Sub}</span>
      </div>
      <div class="ord-step ${step3Cls}">
        <span class="ord-step-dot">${step3Dot}</span>
        <span class="ord-step-label">Cộng vào ví</span>
        <span class="ord-step-date">${step3Sub}</span>
      </div>
    </div>

    ${productSectionHtml}

    <div class="ord-detail-meta">
      <div class="ord-detail-row">
        <span>Mã đơn hàng</span>
        <strong class="ord-detail-sn-val">
          <span class="ord-detail-sn-text" title="#${snEsc}">#${snEsc}</span>
          ${order.orderSn ? `<button type="button" class="ord-copy-sn-btn" data-copy-order-sn="${snEsc}" aria-label="Sao chép mã đơn ${snEsc}" title="Sao chép mã đơn">${ORD_COPY_SVG}</button>` : ''}
        </strong>
      </div>
      <div class="ord-detail-row"><span>Ngày ghi nhận</span><strong>${createdFull}</strong></div>
      <div class="ord-detail-row"><span>Cập nhật gần nhất</span><strong>${updatedFull}</strong></div>
      ${orderAmtRow}
    </div>

    <div class="ord-detail-note-box ${noteCls}">
      <strong aria-hidden="true">${noteIcon}</strong>
      <span>${noteText}</span>
    </div>
  `;

  const actionHtml = isApproved
    ? '<button type="button" class="btn btn-primary" data-nav="wallet">Đi tới Ví của tôi</button>'
    : isPending
      ? '<button type="button" class="btn btn-outline" data-nav="guide">Xem quy trình đối soát</button><button type="button" class="btn btn-primary" data-nav="wallet">Xem Ví của tôi</button>'
      : '<button type="button" class="btn btn-outline" data-nav="guide">Tìm hiểu điều kiện hoàn tiền</button>';

  if (footer) {
    footer.innerHTML = `<div class="ord-detail-actions">${actionHtml}</div>`;
  }

  const toggleBtn = document.getElementById('ordDetailProdToggle');
  const prodTextEl = document.getElementById('ordDetailProdText');
  toggleBtn?.addEventListener('click', () => {
    const expanded = toggleBtn.getAttribute('aria-expanded') === 'true';
    prodTextEl?.classList.toggle('is-clamped', expanded);
    toggleBtn.setAttribute('aria-expanded', expanded ? 'false' : 'true');
    toggleBtn.textContent = expanded ? 'Xem thêm' : 'Thu gọn';
  });
}

function openOrderDetailSheet(orderIdOrSn) {
  const overlay = document.getElementById('orderDetailSheetOverlay');
  const body = document.getElementById('orderDetailSheetBody');
  const footer = document.getElementById('orderDetailSheetFooter');
  if (!overlay || !body) return;
  const order = (userOrdersCache || []).find(
    (o) => String(o.id || '') === String(orderIdOrSn) || String(o.orderSn || '') === String(orderIdOrSn)
  );
  if (!order) return;

  const reqSeq = ++activeOrderDetailReqSeq;
  renderOrderDetailSheetContent(order, body, footer);
  body.scrollTop = 0;
  overlay.classList.add('is-open');
  overlay.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sheet-lock');

  if (authToken) {
    const key = order.id || order.orderSn;
    apiFetch(`/api/user/orders/${encodeURIComponent(key)}`)
      .then((res) => {
        if (reqSeq !== activeOrderDetailReqSeq) return;
        if (res?.order) {
          renderOrderDetailSheetContent(res.order, body, footer);
        }
      })
      .catch(() => {});
  }
}

function syncOrderStatusCounts(orders, serverCounts = null) {
  let counts;
  if (serverCounts && typeof serverCounts === 'object') {
    counts = {
      all: Number(serverCounts.all || 0),
      pending: Number(serverCounts.pending || 0),
      approved: Number(serverCounts.approved || 0),
      cancelled: Number(serverCounts.cancelled || 0)
    };
    userOrderStatusCountsCache = counts;
  } else if (userOrderStatusCountsCache) {
    counts = userOrderStatusCountsCache;
  } else {
    const list = Array.isArray(orders) ? orders : [];
    counts = { all: list.length, pending: 0, approved: 0, cancelled: 0 };
    for (const o of list) {
      const st = String(o.status || 'pending').toLowerCase();
      if (st === 'approved') counts.approved += 1;
      else if (st === 'cancelled') counts.cancelled += 1;
      else counts.pending += 1;
    }
  }
  const setCnt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.textContent = String(val);
  };
  setCnt('ordCountAll', counts.all);
  setCnt('ordCountPending', counts.pending);
  setCnt('ordCountApproved', counts.approved);
  setCnt('ordCountCancelled', counts.cancelled);
}

function renderUserOrdersTable(orders, serverCounts = null) {
  const ordBody = document.getElementById('userOrdersTableBody');
  if (!ordBody) return;
  const sourceOrders = Array.isArray(orders) ? orders : [];
  userOrdersCache = sourceOrders;
  syncOrderStatusCounts(sourceOrders, serverCounts);

  const filteredOrders =
    serverCounts || (activeOrderStatusFilter === 'all' && activeOrderPlatformFilter === 'all')
      ? sourceOrders
      : sourceOrders.filter((o) => {
          const st = String(o.status || 'pending').toLowerCase();
          const stOk =
            activeOrderStatusFilter === 'all'
              ? true
              : activeOrderStatusFilter === 'pending'
              ? st !== 'approved' && st !== 'cancelled'
              : st === activeOrderStatusFilter;
          const plat = String(o.platform || 'shopee').toLowerCase();
          const platOk = activeOrderPlatformFilter === 'all' || plat === activeOrderPlatformFilter;
          return stOk && platOk;
        });

  if (filteredOrders.length === 0) {
    const searchQuery = document.getElementById('userOrderSearchInput')?.value?.trim() || '';
    const isFilterEmpty =
      activeOrderStatusFilter !== 'all' || activeOrderPlatformFilter !== 'all' || Boolean(searchQuery);
    const emptyTitle = isFilterEmpty
      ? 'Không tìm thấy đơn hàng phù hợp'
      : 'Chưa có đơn hàng nào được ghi nhận';
    const emptyDesc = isFilterEmpty
      ? searchQuery
        ? `Không có đơn nào khớp với "${escapeHtml(searchQuery)}". Thử từ khóa khác hoặc xóa bộ lọc.`
        : 'Không có đơn hàng nào ở bộ lọc hiện tại.'
      : 'Đơn hàng đặt qua liên kết LiLa sẽ tự động đồng bộ lên hệ thống sau 12h–24h.';
    const emptyCta = isFilterEmpty
      ? '<button type="button" class="btn btn-outline btn-sm" id="resetOrderFiltersBtn">Xóa bộ lọc</button>'
      : '<button type="button" class="btn btn-primary btn-sm" data-nav="home">Dán link mua sắm ngay</button>';
    ordBody.innerHTML = `
      <tr>
        <td colspan="4" class="text-center">
          <div class="table-empty-state">
            <span class="table-empty-icon" aria-hidden="true">${UI_ICONS.shoppingBagLg}</span>
            <strong>${emptyTitle}</strong>
            <p>${emptyDesc}</p>
            ${emptyCta}
          </div>
        </td>
      </tr>`;
    return;
  }
  ordBody.innerHTML = filteredOrders
    .map((o) => {
      const stCls = getStatusClass(o.status);
      const isApproved = o.status === 'approved';
      const isCancelled = o.status === 'cancelled';
      const stIcon = isApproved
        ? ORD_STATUS_ICONS.approved
        : isCancelled
        ? ORD_STATUS_ICONS.cancelled
        : ORD_STATUS_ICONS.pending;
      const stLabel = isApproved
        ? 'Đã cộng ví'
        : isCancelled
        ? 'Đã huỷ'
        : 'Đang đối soát';
      const plat = String(o.platform || '').toLowerCase();
      const platBadge =
        plat === 'tiktok'
          ? '<span class="plat-badge-inline tiktok">TikTok</span>'
          : '<span class="plat-badge-inline shopee">Shopee</span>';
      const dt = o.createdAt ? new Date(o.createdAt).toLocaleDateString('vi-VN') : '—';
      const orderAmtStr = Number(o.orderAmount) > 0 ? ` • ${fmtVnd(o.orderAmount)}` : '';
      const cbToneCls = isApproved ? 'is-approved' : isCancelled ? 'is-cancelled' : 'is-pending';
      const cbPrefix = isCancelled ? '' : '+';
      const snEsc = escapeHtml(o.orderSn || '');
      const ordIdEsc = escapeHtml(o.id || o.orderSn || '');
      const rejectNote = isCancelled && (o.rejectReason || o.claimRejectReason)
        ? `<div class="ord-context-note is-cancelled">${escapeHtml(o.rejectReason || o.claimRejectReason)}</div>`
        : '';
      return `
        <tr class="order-row-${stCls} order-card-clickable" data-order-detail-id="${ordIdEsc}">
          <td class="ord-col-id" data-label="Mã đơn">
            <div class="ord-top-meta">
              ${platBadge}
              <span class="ord-meta-sub">${dt}${orderAmtStr}</span>
            </div>
            <div class="ord-id-row">
              <strong>#${snEsc}</strong>
              <button type="button" class="ord-copy-sn-btn" data-copy-order-sn="${snEsc}" aria-label="Sao chép mã đơn ${snEsc}" title="Sao chép mã đơn">${ORD_COPY_SVG}</button>
            </div>
          </td>
          <td class="ord-col-product" data-label="Sản phẩm">
            <div class="ord-product-name">${escapeHtml(o.productName || 'Đơn hàng mua sắm')}</div>
            ${renderOrderItemsChipHtml(o, false)}
            <div class="ord-sn-bar">
              <span class="ord-sn-code">#${snEsc}</span>
              <button type="button" class="ord-copy-sn-btn" data-copy-order-sn="${snEsc}" aria-label="Sao chép mã đơn ${snEsc}" title="Sao chép mã đơn">${ORD_COPY_SVG}</button>
            </div>
            ${rejectNote}
          </td>
          <td class="ord-col-cashback" data-label="Tiền hoàn">
            <span class="ord-cashback-right">
              <strong class="ord-cashback-val ${cbToneCls}">${cbPrefix}${fmtVnd(o.userCashbackAmount)}</strong>
              <span class="ord-chevron" aria-hidden="true">${ORD_CHEVRON_SVG}</span>
            </span>
          </td>
          <td class="ord-col-status" data-label="Trạng thái">
            <span class="status-badge ${stCls}"><span class="ord-status-icon">${stIcon}</span>${stLabel}</span>
          </td>
        </tr>
      `;
    })
    .join('');
}

async function loadUserOrdersPage(page = 1) {
  if (!authToken) return;
  renderUserOrdersSkeleton();
  try {
    const q = document.getElementById('userOrderSearchInput')?.value?.trim() || '';
    const params = new URLSearchParams({
      orderPage: String(Math.max(1, Number(page) || 1)),
      orderLimit: String(USER_ORDERS_LIMIT)
    });
    if (q) params.set('q', q);
    if (activeOrderStatusFilter && activeOrderStatusFilter !== 'all') {
      params.set('orderStatus', activeOrderStatusFilter);
    }
    if (activeOrderPlatformFilter && activeOrderPlatformFilter !== 'all') {
      params.set('orderPlatform', activeOrderPlatformFilter);
    }
    const data = await apiFetch('/api/user/me?' + params.toString());
    if (data.user) {
      currentUser = data.user;
      updateBalancePrivacyDisplay();
    }
    const orders = data.orders || [];
    renderUserOrdersTable(orders, data.orderStatusCounts || null);
    const state = updateAdminPaginationUi({
      infoId: 'userOrdersPageInfo',
      prevBtnId: 'userOrdersPrevBtn',
      nextBtnId: 'userOrdersNextBtn',
      pagination: data.ordersPagination,
      fallbackTotal: orders.length,
      itemLabel: 'đơn'
    });
    userOrdersPage = state.page;
    userOrdersTotalPages = state.totalPages;
  } catch (err) {
    renderUserOrdersError(err.message);
    showToast(err.message);
  }
}

function fmtWalletDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm} ${d.toLocaleDateString('vi-VN')}`;
}

function renderUserLedgerHistory() {
  const ledBody = document.getElementById('userLedgerTableBody');
  if (!ledBody) return;
  const list = (latestUserLedger || []).filter((l) => {
    const amt = Number(l.amount || 0);
    if (activeWalletLedgerFilter === 'in') return amt >= 0;
    if (activeWalletLedgerFilter === 'out') return amt < 0;
    return true;
  });
  if (list.length === 0) {
    const isFiltered = activeWalletLedgerFilter !== 'all';
    ledBody.innerHTML = `
      <tr>
        <td colspan="3" class="text-center">
          <div class="table-empty-state">
            <strong>${isFiltered ? 'Không có giao dịch ở mục lọc này' : 'Chưa có biến động số dư'}</strong>
            <p>${isFiltered ? 'Hãy chọn "Tất cả" để xem đầy đủ lịch sử biến động số dư.' : 'Tiền hoàn từ các đơn hàng thành công và thưởng giới thiệu sẽ được ghi nhận chi tiết tại đây.'}</p>
          </div>
        </td>
      </tr>`;
    return;
  }
  ledBody.innerHTML = list
    .map((l) => {
      const isPos = Number(l.amount) >= 0;
      const color = isPos ? 'var(--emerald, #059669)' : 'var(--danger, #dc2626)';
      const prefix = isPos ? '+' : '';
      const dirBadge = isPos
        ? '<span class="ledger-dir-badge is-in" aria-hidden="true">↘</span>'
        : '<span class="ledger-dir-badge is-out" aria-hidden="true">↗</span>';
      return `
        <tr>
          <td data-label="Thời gian">${fmtWalletDateTime(l.createdAt)}</td>
          <td data-label="Nội dung"><span class="ledger-note-wrap">${dirBadge}<span>${escapeHtml(l.note)}</span></span></td>
          <td data-label="Số tiền"><strong style="color:${color};font-variant-numeric:tabular-nums;">${prefix}${fmtVnd(l.amount)}</strong></td>
        </tr>
      `;
    })
    .join('');
}

function renderUserWithdrawalsHistory() {
  const wdBody = document.getElementById('userWithdrawalsTableBody');
  if (!wdBody) return;
  const list = (latestUserWithdrawals || []).filter((w) => {
    const st = String(w.status || 'pending').toLowerCase();
    if (activeWalletWdFilter === 'all') return true;
    if (activeWalletWdFilter === 'rejected') return st === 'rejected' || st === 'cancelled';
    return st === activeWalletWdFilter;
  });
  if (list.length === 0) {
    const isFiltered = activeWalletWdFilter !== 'all';
    const minW = fmtVnd(numOr(publicConfig.minWithdrawAmount, 50000));
    wdBody.innerHTML = `
      <tr>
        <td colspan="4" class="text-center">
          <div class="table-empty-state">
            <strong>${isFiltered ? 'Không có lệnh rút ở trạng thái này' : 'Chưa có lịch sử rút tiền'}</strong>
            <p>${isFiltered ? 'Hãy chọn "Tất cả" để xem toàn bộ lịch sử rút tiền của bạn.' : `Khi số dư khả dụng đạt từ ${minW}, bạn có thể gửi yêu cầu rút miễn phí về Ngân hàng hoặc MoMo.`}</p>
          </div>
        </td>
      </tr>`;
    return;
  }
  wdBody.innerHTML = list
    .map((w) => {
      const st = String(w.status || 'pending').toLowerCase();
      const stCls = getStatusClass(st);
      const stLabel =
        st === 'paid'
          ? 'Đã chuyển khoản'
          : st === 'rejected'
          ? 'Từ chối'
          : st === 'cancelled'
          ? 'Đã huỷ'
          : 'Chờ thanh toán';
      return `
        <tr>
          <td data-label="Ngày">${fmtWalletDateTime(w.createdAt)}</td>
          <td data-label="Số tiền"><strong style="font-variant-numeric:tabular-nums;">${fmtVnd(w.amount)}</strong></td>
          <td data-label="Tài khoản">${escapeHtml(w.bankName)} - ${escapeHtml(w.bankAccount)}</td>
          <td data-label="Trạng thái"><span class="status-badge ${stCls}">${stLabel}</span></td>
        </tr>
      `;
    })
    .join('');
}

async function loadUserDashboard(prefetchedData = null) {
  if (!authToken) return;
  const refreshBtn = document.getElementById('refreshWalletBtn');
  const refreshOrdersBtn = document.getElementById('refreshOrdersBtn');
  const ledBodyEl = document.getElementById('userLedgerTableBody');
  const wdBodyEl = document.getElementById('userWithdrawalsTableBody');
  if (refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.classList.add('is-spinning');
  }
  if (refreshOrdersBtn) {
    refreshOrdersBtn.disabled = true;
    refreshOrdersBtn.classList.add('is-spinning');
  }
  ledBodyEl?.classList.add('wallet-tbody-loading');
  wdBodyEl?.classList.add('wallet-tbody-loading');
  try {
    const q = document.getElementById('userOrderSearchInput')?.value?.trim() || '';
    const params = new URLSearchParams({
      orderPage: String(userOrdersPage),
      ledgerPage: String(userLedgerPage),
      orderLimit: String(USER_ORDERS_LIMIT)
    });
    if (q) params.set('q', q);
    if (activeOrderStatusFilter && activeOrderStatusFilter !== 'all') {
      params.set('orderStatus', activeOrderStatusFilter);
    }
    if (activeOrderPlatformFilter && activeOrderPlatformFilter !== 'all') {
      params.set('orderPlatform', activeOrderPlatformFilter);
    }
    const data =
      prefetchedData && prefetchedData.user
        ? prefetchedData
        : await apiFetch('/api/user/me?' + params.toString());
    if (!authToken) return;
    currentUser = data.user;
    if (typeof window !== 'undefined' && window.LilaSession && typeof window.LilaSession.markAuthenticated === 'function') {
      window.LilaSession.markAuthenticated(data.user, data.accessExpiresAt || null);
    }
    latestPendingWithdrawn = Number(
      data.pendingWithdrawn ??
        (Array.isArray(data.withdrawals)
          ? data.withdrawals
              .filter((w) => String(w.status || '').toLowerCase() === 'pending')
              .reduce((sum, w) => sum + Math.max(0, Math.round(Number(w.amount || 0))), 0)
          : 0)
    );
    updateNotificationBadge(data.unreadNotificationCount ?? 0);
    currentPersonalBoostPublic = data.personalBoostPublic || null;
    renderUserVipProgress(data.vipInfo, data.displayRate, data.personalBoostPublic);
    safeStorage.set(
      USER_KEY,
      JSON.stringify({
        code: currentUser.code,
        name: currentUser.name,
        role: currentUser.role
      })
    );
    syncAuthUi();

    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    setTxt('walletUserName', currentUser.name || '');
    updateBalancePrivacyDisplay();
    updateWithdrawProgressBar();
    syncAccountProfileUi();
    setTxt('userRefCount', data.referralCount || 0);

    const refInputEl = document.getElementById('userReferralLinkInput');
    if (refInputEl && currentUser.code) {
      refInputEl.value = `${window.location.origin}/?ref=${encodeURIComponent(currentUser.code)}`;
    }

    if (document.getElementById('view-account')?.classList.contains('active')) loadUserReferrals();

    if (currentUser.bankName && document.getElementById('wdBankName')) {
      if (currentUser.bankName !== 'MoMo') {
        walletPayoutState.lastBank = currentUser.bankName;
      }
      document.getElementById('wdBankName').value = currentUser.bankName;
    }
    if (currentUser.bankAccount && document.getElementById('wdBankAccount')) {
      document.getElementById('wdBankAccount').value = currentUser.bankAccount;
    }
    if (currentUser.bankOwner && document.getElementById('wdBankOwner')) {
      document.getElementById('wdBankOwner').value = currentUser.bankOwner;
    }
    if (currentUser.bankName === 'MoMo') {
      syncWithdrawalMethodUi('momo');
    } else {
      syncWithdrawalPasswordRequirement();
    }

    // Orders Table
    const orders = data.orders || [];
    renderUserOrdersTable(orders, data.orderStatusCounts || null);
    const ordPagState = updateAdminPaginationUi({
      infoId: 'userOrdersPageInfo',
      prevBtnId: 'userOrdersPrevBtn',
      nextBtnId: 'userOrdersNextBtn',
      pagination: data.ordersPagination,
      fallbackTotal: orders.length,
      itemLabel: 'đơn'
    });
    userOrdersPage = ordPagState.page;
    userOrdersTotalPages = ordPagState.totalPages;
    syncUserActivityNotifications(data);

    // Balance History Table
    const ledger = data.ledger || [];
    latestUserLedger = ledger;
    const ledgerState = updateAdminPaginationUi({ infoId: 'userLedgerPageInfo', prevBtnId: 'userLedgerPrevBtn', nextBtnId: 'userLedgerNextBtn', pagination: data.ledgerPagination, fallbackTotal: ledger.length, itemLabel: 'giao dịch' });
    userLedgerPage = ledgerState.page;
    renderUserLedgerHistory();

    // Withdrawals Table
    const wds = data.withdrawals || [];
    latestUserWithdrawals = wds;
    renderUserWithdrawalsHistory();
  } catch (err) {
    showToast(err.message);
  } finally {
    ledBodyEl?.classList.remove('wallet-tbody-loading');
    wdBodyEl?.classList.remove('wallet-tbody-loading');
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('is-spinning');
    }
    if (refreshOrdersBtn) {
      refreshOrdersBtn.disabled = false;
      refreshOrdersBtn.classList.remove('is-spinning');
    }
  }
}

// ================= REFERRAL PROGRAM =================
async function loadUserReferrals() {
  if (!authToken || !currentUser) return;
  try {
    const data = await apiFetch('/api/user/referrals');
    if (!data) return;

    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    const myCode = (data.referralCode || currentUser.code || '').toUpperCase();
    setTxt('userMyRefCodeDisplay', myCode || '...');

    const refLink = `${window.location.origin}/?ref=${encodeURIComponent(myCode)}`;
    const refInput = document.getElementById('userReferralLinkInput');
    if (refInput) refInput.value = refLink;

    const totalCount = data.referralCount ?? data.stats?.totalFriends ?? 0;
    const completedCount = data.completedFriends ?? data.stats?.completedFriends ?? 0;
    const pendingCount = data.pendingFriends ?? data.stats?.pendingFriends ?? 0;
    const totalBonus = data.totalBountyEarned ?? data.stats?.totalBountyEarned ?? 0;

    setTxt('userRefCount', totalCount);
    setTxt('refTotalFriends', `${totalCount} người`);
    setTxt('refCompletedFriends', `${completedCount} người`);
    setTxt('refPendingFriends', `${pendingCount} người`);
    setTxt('refBonusEarned', fmtVnd(totalBonus));

    const tbody = document.getElementById('refFriendsTableBody');
    if (tbody) {
      const list = data.referrals || data.friends || [];
      if (list.length === 0) {
        tbody.innerHTML =
          '<tr><td colspan="5" class="text-center" style="padding:14px;color:#64748b;">Chưa có bạn bè nào đăng ký qua link của bạn. Hãy sao chép link và chia sẻ ngay!</td></tr>';
      } else {
        tbody.innerHTML = list
          .map((f, i) => {
            const isDone = f.status === 'completed';
            const badge = isDone
              ? `<span class="status-badge status-approved inline-icon-badge">${UI_ICONS.checkCircle}<span>Đã có đơn</span></span>`
              : `<span class="status-badge status-pending inline-icon-badge">${UI_ICONS.clock}<span>Chờ đơn đầu</span></span>`;
            const bonusText = isDone
              ? `<strong style="color:#16a34a;">+${fmtVnd(f.bonusEarned)}</strong>`
              : '<span style="color:#94a3b8;">0đ</span>';
            const dStr = f.createdAt ? new Date(f.createdAt).toLocaleDateString('vi-VN') : '-';
            return `
            <tr>
              <td data-label="STT">${i + 1}</td>
              <td data-label="SĐT bạn bè"><strong>${escapeHtml(f.maskedPhone)}</strong></td>
              <td data-label="Ngày tham gia">${dStr}</td>
              <td data-label="Trạng thái">${badge}</td>
              <td data-label="Tiền thưởng">${bonusText}</td>
            </tr>
          `;
          })
          .join('');
      }
    }
  } catch (err) {
    console.warn('loadUserReferrals error:', err);
  }
}

on('copyRefCodeBtn', 'click', () => {
  const code = document.getElementById('userMyRefCodeDisplay')?.textContent?.trim() || currentUser?.code;
  if (code && code !== '...') {
    copyText(code, `Đã sao chép mã giới thiệu: ${code}!`);
  }
});

on('copyRefLinkBtn', 'click', () => {
  const val = document.getElementById('userReferralLinkInput')?.value;
  const bountyText = fmtVnd(publicConfig.referralBountyAmount ?? 10000);
  if (val) copyText(val, `Đã sao chép link giới thiệu! Nhận ${bountyText} khi bạn bè hoàn thành đơn đầu tiên.`);
});

on('shareZaloBtn', 'click', () => {
  const refLink = document.getElementById('userReferralLinkInput')?.value;
  if (!refLink) return;
  const title = 'Mua Shopee & TikTok nhận tiền hoàn';
  const text = `Tớ đang dùng LiLa để nhận tiền hoàn khi mua sắm trên Shopee & TikTok! Bấm vào đây đăng ký cùng tớ nhé: ${refLink}`;

  if (navigator.share) {
    navigator.share({ title, text, url: refLink }).catch(() => {});
  } else {
    const zaloUrl = `https://zalo.me/share?url=${encodeURIComponent(refLink)}&title=${encodeURIComponent(text)}`;
    window.open(zaloUrl, '_blank', 'noopener,noreferrer');
  }
});

on('showRefQrBtn', 'click', async () => {
  const refLink = document.getElementById('userReferralLinkInput')?.value;
  if (!refLink) return;
  const qrModal = document.getElementById('refQrModal');
  const qrImg = document.getElementById('refQrImg');
  const qrCodeText = document.getElementById('refQrCodeText');

  document.getElementById('refQrOfflineFallback')?.remove();
  if (qrCodeText && currentUser) {
    qrCodeText.textContent = currentUser.code || '';
  }
  qrModal?.classList.remove('hidden');

  if (qrImg) {
    qrImg.classList.remove('hidden');
    try {
      const shareMod = await ensureLeaderboardShareModule();
      const matrix = shareMod?.encodeQrMatrix?.(refLink);
      if (matrix && matrix.length > 0 && typeof document !== 'undefined') {
        const size = 260;
        const quiet = 3;
        const n = matrix.length;
        const cell = Math.floor(size / (n + quiet * 2));
        const actualSize = cell * (n + quiet * 2);
        const canvas = document.createElement('canvas');
        canvas.width = actualSize;
        canvas.height = actualSize;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, actualSize, actualSize);
          ctx.fillStyle = '#0f172a';
          for (let r = 0; r < n; r += 1) {
            for (let c = 0; c < n; c += 1) {
              if (matrix[r][c]) {
                ctx.fillRect((c + quiet) * cell, (r + quiet) * cell, cell, cell);
              }
            }
          }
          qrImg.src = canvas.toDataURL('image/png');
          return;
        }
      }
      throw new Error('QR matrix unavailable');
    } catch {
      qrImg.classList.add('hidden');
      if (!document.getElementById('refQrOfflineFallback')) {
        const box = document.createElement('div');
        box.id = 'refQrOfflineFallback';
        box.className = 'qr-offline-fallback';
        box.textContent =
          'Không thể tạo ảnh QR lúc này. Bạn có thể sao chép trực tiếp Mã giới thiệu hoặc Link giới thiệu để gửi cho bạn bè.';
        qrImg.after(box);
      }
    }
  }
});

on('closeRefQrModalBtn', 'click', () => {
  document.getElementById('refQrModal')?.classList.add('hidden');
});
on('closeRefQrModalActionBtn', 'click', () => {
  document.getElementById('refQrModal')?.classList.add('hidden');
});

on('toggleRefFriendsBtn', 'click', () => {
  const panel = document.getElementById('refFriendsPanel');
  if (!panel) return;
  panel.classList.toggle('hidden');
});

function setReferralSheetOpen(isOpen) {
  const overlay = document.getElementById('referralSheetOverlay');
  const trigger = document.getElementById('openReferralSheetBtn');
  if (!overlay) return;
  overlay.classList.toggle('is-open', Boolean(isOpen));
  overlay.setAttribute('aria-modal', isOpen ? 'true' : 'false');
  if (trigger) {
    trigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }
  document.body.classList.toggle('sheet-lock', Boolean(isOpen));
}

on('openReferralSheetBtn', 'click', () => setReferralSheetOpen(true));
on('closeReferralSheetBtn', 'click', () => setReferralSheetOpen(false));
on('referralSheetOverlay', 'click', (e) => {
  if (e.target && e.target.id === 'referralSheetOverlay') {
    setReferralSheetOpen(false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const refOverlay = document.getElementById('referralSheetOverlay');
    if (refOverlay && refOverlay.classList.contains('is-open')) {
      setReferralSheetOpen(false);
    }
    const wdOverlay = document.getElementById('withdrawSheetOverlay');
    if (wdOverlay && wdOverlay.classList.contains('is-open')) {
      setWithdrawSheetOpen(false);
    }
    const ordDetailOverlay = document.getElementById('orderDetailSheetOverlay');
    if (ordDetailOverlay && ordDetailOverlay.classList.contains('is-open')) {
      closeOrderDetailSheet();
    }
  }
});

on('refreshWalletBtn', 'click', () => { userLedgerPage = 1; loadUserDashboard(); });
on('userLedgerPrevBtn', 'click', () => { userLedgerPage = Math.max(1, userLedgerPage - 1); loadUserDashboard(); });
on('userLedgerNextBtn', 'click', () => { userLedgerPage++; loadUserDashboard(); });
on('userOrderSearchBtn', 'click', () => {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches) {
    document.getElementById('userOrderSearchInput')?.blur();
  }
  loadUserOrdersPage(1);
});
on('userOrderSearchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches) {
      e.target?.blur?.();
    }
    loadUserOrdersPage(1);
  }
});
on('userOrdersPrevBtn', 'click', () => {
  if (userOrdersPage > 1) loadUserOrdersPage(userOrdersPage - 1);
});
on('userOrdersNextBtn', 'click', () => {
  if (userOrdersPage < userOrdersTotalPages) loadUserOrdersPage(userOrdersPage + 1);
});

function askUserConfirm(message, title = 'Xác Nhận Yêu Cầu', options = {}) {
  if (message && typeof message === 'object') {
    const cfg = message;
    message = cfg.message || '';
    title = cfg.title || 'Xác Nhận Yêu Cầu';
    options = {
      okText: cfg.okText || cfg.confirmText,
      cancelText: cfg.cancelText,
      variant: cfg.variant || (cfg.danger === true ? 'danger' : cfg.danger === false ? 'success' : 'auto')
    };
  }
  const modal = document.getElementById('confirmActionModal');
  const titleEl = document.getElementById('confirmModalTitle');
  const iconEl = document.getElementById('confirmModalIcon');
  const msgEl = document.getElementById('confirmModalMessage');
  const okBtn = document.getElementById('confirmModalOkBtn');
  const cancelBtn = document.getElementById('confirmModalCancelBtn');
  const closeBtn = document.getElementById('closeConfirmModalBtn');

  if (!modal || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(false);
  }

  const combinedText = `${title || ''} ${message || ''}`;
  let variant = options.variant || 'auto';
  if (variant === 'auto') {
    if (/xóa|hủy|từ chối|khóa|dọn rác|đặt lại số dư|reset/i.test(combinedText) && !/mở khóa/i.test(combinedText)) {
      variant = 'danger';
    } else if (/cảnh báo|chú ý|mở khóa/i.test(combinedText)) {
      variant = 'warning';
    } else {
      variant = 'success';
    }
  }

  if (iconEl) {
    iconEl.classList.remove('is-danger', 'is-warning', 'is-success', 'is-brand', 'is-info', 'is-indigo');
    if (variant === 'danger') {
      iconEl.classList.add('is-danger');
      iconEl.innerHTML = UI_ICONS.confirmAlert;
    } else if (variant === 'warning') {
      iconEl.classList.add('is-warning');
      iconEl.innerHTML = UI_ICONS.confirmAlert;
    } else {
      iconEl.classList.add('is-success');
      iconEl.innerHTML = UI_ICONS.confirmCheck;
    }
  }

  okBtn.classList.remove('btn-success', 'btn-danger', 'btn-warning', 'btn-primary');
  if (variant === 'danger') {
    okBtn.classList.add('btn-danger');
    okBtn.textContent = options.okText || (/xóa|dọn rác/i.test(combinedText) ? 'Xác nhận xóa' : 'Xác nhận');
  } else if (variant === 'warning') {
    okBtn.classList.add('btn-warning');
    okBtn.textContent = options.okText || 'Xác nhận';
  } else {
    okBtn.classList.add('btn-success');
    okBtn.textContent = options.okText || 'Xác nhận';
  }
  cancelBtn.textContent = options.cancelText || 'Hủy bỏ';

  return new Promise((resolve) => {
    if (titleEl) titleEl.textContent = title;
    msgEl.textContent = message;
    modal.classList.remove('hidden');

    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      modal.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      closeBtn?.removeEventListener('click', onCancel);
      modal.removeEventListener('click', onBackdrop);
      document?.removeEventListener('keydown', onEsc);
      resolve(result);
    };

    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => {
      if (e.target === modal) finish(false);
    };
    const onEsc = (e) => {
      if (e.key === 'Escape') finish(false);
    };

    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    closeBtn?.addEventListener('click', onCancel);
    modal.addEventListener('click', onBackdrop);
    document?.addEventListener('keydown', onEsc);
    okBtn.focus?.();
  });
}

let isWithdrawalSubmitting = false;

async function handleSubmitWithdrawal(event) {
  event?.preventDefault();
  if (isWithdrawalSubmitting) return;
  if (!currentUser?.id) { showToast('Vui lòng đăng nhập trước khi rút tiền.'); return; }
  const submittingUserId = currentUser.id;
  const method = document.getElementById('wdMethod')?.value || 'bank';
  const bankName = document.getElementById('wdBankName')?.value?.trim() || '';
  const bankAccount = document.getElementById('wdBankAccount')?.value?.trim() || '';
  const bankOwner = document.getElementById('wdBankOwner')?.value?.trim() || '';
  const amountStr = (document.getElementById('withdrawAmountInput') || document.getElementById('wdAmount'))?.value?.trim() || '';
  const currentPassword = document.getElementById('wdCurrentPassword')?.value || '';

  const amount = Number(amountStr);
  const minAmount = numOr(publicConfig.minWithdrawAmount, 50000);
  const available = currentUser?.balanceAvailable || 0;

  const intentStorageKey = `hts_withdraw_intents_${submittingUserId}`;
  const fingerprint = JSON.stringify([method, bankName.trim(), bankAccount.replace(/\s+/g, ''), bankOwner.trim().toUpperCase(), amount]);
  let pendingIntentKey;
  try {
    pendingIntentKey = JSON.parse(safeStorage.get(intentStorageKey, sessionStorage) || '{}')?.[fingerprint];
  } catch { /* Storage is checked again before any request is sent. */ }

  if (!amountStr || isNaN(amount) || !Number.isInteger(amount) || amount <= 0) {
    showToast('Vui lòng nhập số tiền rút hợp lệ (số nguyên dương)!');
    return;
  }
  if (amount < minAmount) {
    showToast(`Số tiền rút tối thiểu là ${fmtVnd(minAmount)}.`);
    return;
  }
  if (amount > available && !pendingIntentKey) {
    showToast(`Số dư khả dụng (${fmtVnd(available)}) không đủ để rút ${fmtVnd(amount)}.`);
    return;
  }
  if (!bankName || !bankAccount || !bankOwner) {
    showToast('Vui lòng nhập đầy đủ thông tin tài khoản ngân hàng nhận tiền.');
    return;
  }

  if (syncWithdrawalPasswordRequirement() && !currentPassword) {
    showToast('Vui lòng nhập mật khẩu đăng nhập để xác nhận tài khoản nhận tiền.');
    document.getElementById('wdCurrentPassword')?.focus();
    return;
  }

  const btn = document.getElementById('submitWithdrawBtn');
  isWithdrawalSubmitting = true;
  if (btn) btn.disabled = true;
  // Each unresolved payload keeps its key across retries and reloads in this tab.
  // Passwords are never stored. Account identity isolates different logins.
  let intents;
  try {
    const ok = await askUserConfirm(
      `• Số tiền: ${fmtVnd(amount)}\n• Ngân hàng: ${bankName}\n• Số tài khoản: ${bankAccount}\n• Chủ tài khoản: ${bankOwner}\n\nBạn có chắc chắn muốn gửi yêu cầu rút tiền này không?`,
      'Xác Nhận Yêu Cầu Rút Tiền'
    );
    if (!ok || currentUser?.id !== submittingUserId || !authToken) return;
    intents = JSON.parse(safeStorage.get(intentStorageKey, sessionStorage) || '{}');
    if (!intents || typeof intents !== 'object' || Array.isArray(intents)) throw new Error('Không thể đọc trạng thái yêu cầu rút tiền.');
    const idempotencyKey = intents[fingerprint] || (
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : 'wd_' + Date.now() + '_' + Math.random().toString(36).slice(2)
    );
    intents[fingerprint] = idempotencyKey;
    if (!safeStorage.set(intentStorageKey, JSON.stringify(intents), sessionStorage)) {
      throw new Error('Không thể lưu trạng thái chống gửi trùng. Vui lòng cho phép lưu trữ trong trình duyệt rồi thử lại.');
    }
    if (btn) btn.textContent = 'Đang gửi yêu cầu...';
    const result = await apiFetch('/api/user/withdraw', {
      method: 'POST',
      headers: {
        'Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        method,
        bankName,
        bankAccount,
        bankOwner,
        amount,
        currentPassword
      })
    });
    if (!result?.withdrawal?.id) throw new Error('Chưa xác nhận được kết quả rút tiền. Vui lòng kiểm tra lịch sử hoặc gửi lại cùng thông tin.');
    // Only release the key after an acknowledged result. Network/HTTP errors keep it.
    delete intents[fingerprint];
    safeStorage.set(intentStorageKey, JSON.stringify(intents), sessionStorage);
    if (currentUser?.id !== submittingUserId || !authToken) return;
    const amtInput = document.getElementById('withdrawAmountInput') || document.getElementById('wdAmount');
    if (amtInput) amtInput.value = '';
    if (document.getElementById('wdCurrentPassword')) {
      document.getElementById('wdCurrentPassword').value = '';
    }
    showToast('Đã gửi yêu cầu rút tiền thành công!');
    if (typeof setWithdrawSheetOpen === 'function') {
      setWithdrawSheetOpen(false);
    }
    await loadUserDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    isWithdrawalSubmitting = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Gửi Yêu Cầu Rút Tiền';
    }
  }
}

on('btnMaxWithdraw', 'click', () => {
  const available = currentUser?.balanceAvailable || 0;
  const amtInput = document.getElementById('withdrawAmountInput') || document.getElementById('wdAmount');
  if (amtInput) {
    amtInput.value = Math.floor(available);
  }
  const minAmount = numOr(publicConfig.minWithdrawAmount, 50000);
  if (available < minAmount) {
    showToast(`Số dư khả dụng (${fmtVnd(available)}) chưa đủ hạn mức rút tối thiểu (${fmtVnd(minAmount)}).`);
    return;
  }
  showToast(`Đã điền số dư tối đa: ${fmtVnd(Math.floor(available))}`);
});

// ================= ADMIN DASHBOARD =================
let latestAdminUsers = [];
let latestAdminOrders = [];
let currentAdminSettings = null;
const admOrdCommission = document.getElementById('admOrdCommission');
const admOrdPreview70 = document.getElementById('admOrdPreview70');

function updateAdminSplitPreview() {
  if (!admOrdCommission || !admOrdPreview70) return;
  const gross = Number(admOrdCommission.value || 0);
  const taxRate = numOr(document.getElementById('admTaxDeductPercent')?.value, 10);
  const cbRate = numOr(document.getElementById('admCashbackPercent')?.value, 70);
  const net = Math.round(gross * (1 - taxRate / 100));
  const userGet = Math.round((net * cbRate) / 100);
  const adminGet = net - userGet;
  admOrdPreview70.value = `Khách: ${fmtVnd(userGet)} | Bạn: ${fmtVnd(adminGet)}`;
}

if (admOrdCommission) {
  admOrdCommission.addEventListener('input', updateAdminSplitPreview);
}

function loadAdminSettings(settings) {
  const s = settings || {};
  window.currentAdminSettings = s;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };

  setVal('admSiteName', s.siteName || 'LiLa');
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
  setVal('admPostbackUrl', s.postbackUrlTemplate || '');
  setVal('admTaxDeductPercent', s.taxDeductPercent ?? 10);
  setVal('admCashbackPercent', s.cashbackPercent ?? 70);
  setVal('admMinWithdraw', s.minWithdrawAmount ?? 50000);
  setVal('admReferralBounty', s.referralBountyAmount ?? 10000);
  setVal('admShortener', s.shortenerProvider || 'none');
  setVal('admSupportZalo', s.supportZalo || '');
  setVal('admResendApiKey', s.resendApiKey || '');
  setVal('admMailFrom', s.mailFrom || '');
  setVal('admZaloGroupUrl', s.zaloGroupUrl || '');

  const zaloWidgetEl = document.getElementById('admZaloWidgetEnabled');
  if (zaloWidgetEl) {
    zaloWidgetEl.checked = s.zaloWidgetEnabled !== false;
  }
  const vipEnabledEl = document.getElementById('admVipTiersEnabled');
  if (vipEnabledEl) {
    vipEnabledEl.checked = s.vipTiersEnabled !== false;
  }
  const pbFeatureEl = document.getElementById('admPersonalBoostFeatureEnabled');
  if (pbFeatureEl) {
    pbFeatureEl.checked = s.personalBoostFeatureEnabled !== false;
  }
  renderAdminVipTiersTable(s.vipTiers || []);

  const lbSeason = s.leaderboardSeason || {};
  const lbModeEl = document.getElementById('admLbSeasonMode');
  if (lbModeEl) lbModeEl.value = lbSeason.mode || 'all_time';
  const lbNameEl = document.getElementById('admLbSeasonName');
  if (lbNameEl) lbNameEl.value = lbSeason.seasonName || '';
  const lbShowAllEl = document.getElementById('admLbShowAllTimeTab');
  if (lbShowAllEl) lbShowAllEl.checked = lbSeason.showAllTimeTab !== false;

  const lbRew = s.leaderboardRewards || {};
  const lbRewEnEl = document.getElementById('admLbRewardsEnabled');
  if (lbRewEnEl) lbRewEnEl.checked = Boolean(lbRew.enabled);
  const lbRewTypeEl = document.getElementById('admLbRewardType');
  if (lbRewTypeEl) lbRewTypeEl.value = lbRew.rewardType || 'cashback_boost';
  setVal('admLbRewardsMinSpend', lbRew.minSpend ?? 500000);
  setVal('admLbRewardsBoostDays', lbRew.boostDays ?? 7);
  setVal('admLbRewardsBudgetLimit', lbRew.budgetLimit ?? 100000);
  setVal('admLbRewardVal1', lbRew.ranks?.top1?.value ?? 3);
  setVal('admLbRewardVal2', lbRew.ranks?.top2?.value ?? 2);
  setVal('admLbRewardVal3', lbRew.ranks?.top3?.value ?? 1);
  setVal('admLbRewardBadge1', lbRew.ranks?.top1?.badge || 'Quán Quân Kỳ');
  setVal('admLbRewardBadge2', lbRew.ranks?.top2?.badge || 'Á Quân Kỳ');
  setVal('admLbRewardBadge3', lbRew.ranks?.top3?.badge || 'Top 3 Kỳ');
  setVal('admLbRewardTop1', lbRew.top1 || '');
  setVal('admLbRewardTop2', lbRew.top2 || '');
  setVal('admLbRewardTop3', lbRew.top3 || '');

  window.AdminSettingsHub?.sync?.(s);
}

const ADMIN_PAGE_LIMIT = 50;
let adminOrdersPage = 1;
let adminOrdersTotalPages = 1;
let adminUsersPage = 1;
let adminUsersTotalPages = 1;
let adminWithdrawalsPage = 1;
let adminWithdrawalsTotalPages = 1;
let latestAdminWithdrawals = [];

function updateAdminPaginationUi({ infoId, prevBtnId, nextBtnId, pagination, fallbackTotal, itemLabel }) {
  const page = Math.max(1, Number(pagination?.page) || 1);
  const total = Number.isFinite(Number(pagination?.total)) ? Number(pagination.total) : fallbackTotal;
  const totalPages = Math.max(1, Number(pagination?.totalPages) || 1);
  const infoEl = document.getElementById(infoId);
  if (infoEl) {
    infoEl.textContent = `Trang ${page} / ${totalPages} (${total} ${itemLabel})`;
  }
  const prevBtn = document.getElementById(prevBtnId);
  if (prevBtn) prevBtn.disabled = page <= 1;
  const nextBtn = document.getElementById(nextBtnId);
  if (nextBtn) nextBtn.disabled = page >= totalPages;
  return { page, totalPages };
}

const ADMIN_SVG = {
  check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  x: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  undo: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 14 4 9 9 4"/><path d="M20 20v-7a4 4 0 0 0-4-4H4"/></svg>',
  edit: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>',
  trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>',
  qr: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="3" height="3"/><line x1="21" y1="14" x2="21" y2="14.01"/><line x1="21" y1="21" x2="14" y2="21"/><line x1="21" y1="17" x2="21" y2="21"/></svg>',
  sliders: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
  refresh: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>'
};

const ADMIN_TAB_PANES = {
  orders: 'admTabOrders',
  withdrawals: 'admTabWithdrawals',
  users: 'admTabUsers',
  analytics: 'admTabAnalytics',
  settings: 'admTabSettings'
};

function switchAdminTab(tabKey) {
  if (!ADMIN_TAB_PANES[tabKey]) return;
  const tabBtns = document.querySelectorAll('[data-admin-tab]');
  if (tabBtns && tabBtns.forEach) {
    tabBtns.forEach((btn) => {
      const isMatch = btn.getAttribute('data-admin-tab') === tabKey;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute?.('aria-selected', isMatch ? 'true' : 'false');
    });
  }
  Object.entries(ADMIN_TAB_PANES).forEach(([key, paneId]) => {
    const pane = document.getElementById(paneId);
    if (pane) pane.classList.toggle('active', key === tabKey);
  });
  if (tabKey === 'analytics') {
    void ensureAdminAssetsLoaded().then(() => {
      if (typeof window.loadAdminAnalyticsDashboard === 'function') {
        void window.loadAdminAnalyticsDashboard();
      }
    });
  }
}

(function bindAdminTabs() {
  const btns = document.querySelectorAll('[data-admin-tab]');
  if (btns && btns.forEach) {
    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        switchAdminTab(btn.getAttribute('data-admin-tab'));
      });
    });
  }
})();

const ORD_MORE_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';

function syncAdminOrderStatusChips(counts) {
  if (counts && typeof counts === 'object') {
    const setCount = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(Math.max(0, Number(val || 0)));
    };
    setCount('admChipCountAll', counts.all);
    setCount('admChipCountPending', counts.pending);
    setCount('admChipCountApproved', counts.approved);
    setCount('admChipCountCancelled', counts.cancelled);
    setCount('admChipCountUnassigned', counts.unassigned || 0);
  }
  const activeStatus = document.getElementById('admOrderStatusFilter')?.value?.trim() || '';
  document.querySelectorAll('#admOrderStatusChips [data-ord-status-chip]').forEach((btn) => {
    const val = btn.getAttribute('data-ord-status-chip') || '';
    const isActive = val === activeStatus;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
}

function renderAdminOrdersTable(orders) {
  const ordTbody = document.getElementById('admOrdersTableBody');
  if (!ordTbody) return;
  if (!Array.isArray(orders) || orders.length === 0) {
    ordTbody.innerHTML =
      '<tr><td colspan="10" class="text-center">Chưa có đơn hàng nào.</td></tr>';
    return;
  }
  const formatOrdDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    const dd = String(d.getDate()).padStart(2, '0');
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const yyyy = d.getFullYear();
    return `${dd}/${mm}/${yyyy}`;
  };
  ordTbody.innerHTML = orders
    .map((o) => {
      const ordKey = escapeHtml(o.id || o.orderSn);
      const ordSnEsc = escapeHtml(o.orderSn);
      const stNorm = String(o.status || 'pending').toLowerCase();
      const plat = String(o.platform || 'shopee').toLowerCase() === 'tiktok' ? 'tiktok' : 'shopee';
      const platEsc = escapeHtml(plat);
      const platLabel = plat === 'tiktok' ? 'TikTok' : 'Shopee';

      const primaryBtn =
        stNorm === 'pending'
          ? `<button type="button" class="btn btn-success btn-xs btn-icon-svg ord-primary-btn" data-ord-action="approve" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-ord-status="pending" title="Duyệt đơn và cộng tiền hoàn vào ví khách">${ADMIN_SVG.check}<span>Duyệt</span></button>`
          : stNorm === 'approved'
          ? `<button type="button" class="btn btn-outline btn-xs btn-icon-svg ord-primary-btn ord-btn-unapprove" data-ord-action="unapprove" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-ord-status="approved" title="Hoàn tác duyệt và thu hồi tiền hoàn về chờ duyệt">${ADMIN_SVG.undo}<span>Hoàn tác</span></button>`
          : `<button type="button" class="btn btn-outline btn-xs btn-icon-svg ord-primary-btn" data-ord-action="reopen" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-ord-status="cancelled" title="Khôi phục về trạng thái chờ duyệt">${ADMIN_SVG.refresh}<span>Khôi phục</span></button>`;

      const menuItems = [
        `<button type="button" class="ord-menu-item" data-ord-action="view-items" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}">${UI_ICONS.infoCircle}<span>Chi tiết sản phẩm</span></button>`,
        stNorm === 'cancelled' && (o.merchant || o.rejectReason)
          ? `<button type="button" class="ord-menu-item" data-ord-action="reject-reason" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}">${UI_ICONS.infoCircle}<span>Xem lý do hủy</span></button>`
          : '',
        `<button type="button" class="ord-menu-item" data-ord-action="edit" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}">${ADMIN_SVG.edit}<span>Chỉnh sửa</span></button>`,
        stNorm !== 'cancelled'
          ? `<button type="button" class="ord-menu-item is-warn" data-ord-action="cancel" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-ord-status="${escapeHtml(stNorm)}">${ADMIN_SVG.x}<span>${stNorm === 'pending' ? 'Từ chối / Hủy đơn' : 'Hủy đơn'}</span></button>`
          : '',
        stNorm === 'approved'
          ? `<button type="button" class="ord-menu-item is-danger is-disabled" data-ord-action="delete-blocked" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" title="Hoàn tác về Chờ đối soát trước khi xóa">${ADMIN_SVG.trash}<span>Xóa đơn (cần hoàn tác)</span></button>`
          : `<button type="button" class="ord-menu-item is-danger" data-ord-action="delete" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-ord-status="${escapeHtml(stNorm)}">${ADMIN_SVG.trash}<span>Xóa đơn</span></button>`
      ]
        .filter(Boolean)
        .join('');

      const actionButtons = `${primaryBtn}
        <details class="ord-more-menu">
          <summary class="ord-more-trigger" aria-label="Thao tác khác cho đơn ${ordSnEsc}" title="Thao tác khác">${ORD_MORE_SVG}</summary>
          <div class="ord-more-menu-list" role="menu">${menuItems}</div>
        </details>`;

      const dt = formatOrdDate(o.createdAt);
      const stCls = getStatusClass(stNorm);
      const stLabel =
        stNorm === 'approved' ? 'Đã duyệt' : stNorm === 'cancelled' ? 'Đã hủy' : 'Chờ đối soát';
      const rowCls = stNorm === 'pending' ? ' class="is-order-pending"' : '';
      const rawRate = o.lockedCashbackRate ?? o.cashbackRate;
      const pbPct = Number(o.personalBoostPercent || 0);
      const baseRateLabel =
        o.baseCashbackRate !== null && o.baseCashbackRate !== undefined && Number.isFinite(Number(o.baseCashbackRate))
          ? Number(o.baseCashbackRate)
          : Math.max(0, Math.round((Number(rawRate || 0) - pbPct) * 100) / 100);
      const rateTag =
        stNorm !== 'cancelled' && rawRate !== undefined && rawRate !== null && Number.isFinite(Number(rawRate))
          ? o.hasCustomCashback
            ? '<div class="ord-rate-sub">Tùy chỉnh</div>'
            : pbPct > 0
              ? `<div class="ord-rate-sub ord-boost-sub" title="Tỷ lệ chuẩn ${baseRateLabel}% + Boost riêng ${pbPct}%">${Number(rawRate)}% (${baseRateLabel}%+${pbPct}%)</div>`
              : `<div class="ord-rate-sub">${Number(rawRate)}%</div>`
          : '';
      const netComm = Number(o.netCommission || o.totalCommission || 0);
      const cbAmt = Number(o.userCashbackAmount || 0);
      const profitAmt =
        stNorm === 'cancelled'
          ? 0
          : Math.round(Number(o.adminShareAmount ?? Math.max(0, netComm - cbAmt)));
      const cashbackHtml =
        stNorm === 'cancelled'
          ? '<span class="ord-muted-dash">—</span>'
          : `<strong class="ord-cb-val">${fmtVnd(cbAmt)}</strong>${rateTag}`;
      const profitHtml =
        stNorm === 'cancelled'
          ? '<span class="ord-muted-dash">—</span>'
          : stNorm === 'pending'
          ? `<strong class="ord-profit-pending">${fmtVnd(profitAmt)}</strong><div class="ord-rate-sub">Dự kiến</div>`
          : `<strong class="ord-profit-confirmed">${fmtVnd(profitAmt)}</strong>`;
      const prodNameEsc = escapeHtml(o.productName || '');

      const isUnassigned = !o.userId;
      const userCellHtml = isUnassigned
        ? `<div class="ord-unassigned-cell">
             <span class="ord-unassigned-pill" title="Đơn chưa xác định tài khoản khách hàng">Chưa rõ khách</span>
             ${o.clickId ? `<code class="ord-unassigned-click" title="Mã click gốc">${escapeHtml(o.clickId)}</code>` : ''}
             <button type="button" class="ord-assign-user-btn" data-ord-action="edit" data-ord-id="${ordKey}" data-ord-sn="${ordSnEsc}" data-ord-plat="${platEsc}" data-focus-user="1">Gắn khách</button>
           </div>`
        : `<span class="ord-user-code">${escapeHtml(o.userCode || 'GUEST')}</span>`;

      return `
        <tr${rowCls} data-ord-status="${escapeHtml(stNorm)}">
          <td class="ord-col-date">${dt}</td>
          <td class="ord-col-sn">
            <div class="ord-sn-cell">
              <div class="ord-sn-row">
                <code class="ord-sn-code" title="${ordSnEsc}">${ordSnEsc}</code>
                <button type="button" class="ord-sn-copy-btn" data-copy-order-sn="${ordSnEsc}" title="Sao chép mã đơn ${ordSnEsc}" aria-label="Sao chép mã đơn ${ordSnEsc}">${UI_ICONS.copy}</button>
              </div>
              <span class="platform-pill ${plat}">${platLabel}</span>
            </div>
          </td>
          <td class="ord-col-user">${userCellHtml}</td>
          <td class="ord-col-product" title="${prodNameEsc}"><div class="ord-product-clamp" title="${prodNameEsc}">${prodNameEsc}</div>${renderOrderItemsChipHtml(o, true)}</td>
          <td class="ord-col-num"><strong>${Number(o.orderAmount) > 0 ? fmtVnd(o.orderAmount) : '—'}</strong></td>
          <td class="ord-col-num"><strong>${fmtVnd(o.grossCommission || o.totalCommission)}</strong></td>
          <td class="ord-col-num">${cashbackHtml}</td>
          <td class="ord-col-num" title="${stNorm === 'cancelled' ? 'Đơn đã hủy' : `Lợi nhuận ròng = Hoa hồng sau thuế (${fmtVnd(netComm)}) − Hoàn khách (${fmtVnd(cbAmt)})`}">${profitHtml}</td>
          <td class="ord-col-status"><span class="status-badge ${stCls}">${stLabel}</span></td>
          <td class="ord-col-actions"><div class="admin-action-group">${actionButtons}</div></td>
        </tr>
      `;
    })
    .join('');
}

function renderAdminUsersTable(users) {
  const userTbody = document.getElementById('admUsersTableBody');
  if (!userTbody) return;
  if (!Array.isArray(users) || users.length === 0) {
    userTbody.innerHTML =
      '<tr><td colspan="6" class="text-center">Chưa có người dùng nào.</td></tr>';
    return;
  }
  userTbody.innerHTML = users
    .map((u) => {
      const lockBadge = u.accountLocked
        ? '<span class="status-badge st-cancelled">Đã khóa</span>'
        : '<span class="status-badge st-approved">Hoạt động</span>';
      const customRateBadge =
        u.customCashbackPercent !== null && u.customCashbackPercent !== undefined
          ? `<div style="margin-top:4px;"><span class="status-badge" style="background:#eef2ff;color:#4f46e5;">Hoàn riêng: ${escapeHtml(String(u.customCashbackPercent))}%</span></div>`
          : '';
      const pb = u.personalBoost;
      let boostBadge = '';
      if (pb && pb.configuredBoostPercent > 0) {
        const quotaTxt = pb.maxOrders !== null && pb.maxOrders !== undefined ? ` (${pb.usedOrders}/${pb.maxOrders})` : '';
        if (pb.status === 'overflow') {
          boostBadge = `<div><span class="usr-boost-badge is-overflow">⚠️ Bonus ${escapeHtml(String(pb.configuredBoostPercent))}%${quotaTxt} · Overflow</span></div>`;
        } else if (pb.status === 'active' && pb.isOverriddenByCustomRate) {
          boostBadge = `<div><span class="usr-boost-badge is-disabled">Bonus ${escapeHtml(String(pb.configuredBoostPercent))}% · Ghi đè bởi ${escapeHtml(String(pb.customOverrideRate))}%</span></div>`;
        } else if (pb.status === 'active') {
          const shownPct = pb.appliedBoostPercent > 0 ? pb.appliedBoostPercent : pb.configuredBoostPercent;
          boostBadge = `<div><span class="usr-boost-badge">⚡ Bonus ${escapeHtml(String(shownPct))}%${quotaTxt}${pb.showBadge ? '' : ' · Ẩn'}</span></div>`;
        } else if (pb.status === 'exhausted') {
          boostBadge = `<div><span class="usr-boost-badge is-exhausted">Bonus hết lượt${quotaTxt}</span></div>`;
        } else if (pb.status === 'disabled') {
          boostBadge = `<div><span class="usr-boost-badge is-disabled">Bonus đang tắt</span></div>`;
        }
      }
      return `
        <tr>
          <td><strong>${escapeHtml(u.code)}</strong>${customRateBadge}${boostBadge}</td>
          <td>
            <div>${escapeHtml(u.name || 'Chưa cập nhật')}</div>
            <div style="font-size:12px;color:#64748b;">${escapeHtml(u.phone)}</div>
          </td>
          <td><strong style="color:#059669;">${fmtVnd(u.balanceAvailable)}</strong></td>
          <td>${fmtVnd(u.balancePending)}</td>
          <td>${lockBadge}</td>
          <td>
            <button type="button" class="btn btn-outline btn-xs btn-icon-svg" data-manage-user="${escapeHtml(
              u.id
            )}">${ADMIN_SVG.sliders}<span>Quản lý</span></button>
          </td>
        </tr>
      `;
    })
    .join('');
}

function applyAdminKpiStats(st) {
  if (!st || typeof st !== 'object') return;
  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  setTxt('admTotalComm', fmtVnd(st.totalCommission || 0));
  setTxt(
    'admTotalCommSub',
    `Duyệt: ${fmtVnd(st.confirmedCommission || 0)} · Chờ: ${fmtVnd(st.pendingCommission || 0)}`
  );
  setTxt('admUserShare', fmtVnd(st.totalUserCashback || 0));
  setTxt(
    'admUserShareSub',
    `Duyệt: ${fmtVnd(st.confirmedUserCashback || 0)} · Chờ: ${fmtVnd(st.pendingUserCashback || 0)}`
  );
  setTxt('admProfit', fmtVnd(st.totalAdminProfit || 0));
  const marginTxt =
    Number.isFinite(Number(st.avgAdminMarginPercent)) && Number(st.avgAdminMarginPercent) > 0
      ? ` · TB ${st.avgAdminMarginPercent}% sau thuế`
      : '';
  setTxt(
    'admProfitSub',
    `Duyệt: ${fmtVnd(st.confirmedAdminProfit || 0)} · Chờ: ${fmtVnd(st.pendingAdminProfit || 0)}${marginTxt}`
  );
  setTxt('admUsersOrders', `${st.totalUsers || 0} / ${st.totalOrders || 0}`);
  setTxt(
    'admUsersOrdersSub',
    `Chờ: ${st.pendingOrdersCount ?? 0} · Duyệt: ${st.confirmedOrdersCount ?? 0} · Hủy: ${st.cancelledOrdersCount ?? 0}`
  );
  setTxt('admTabOrdersBadge', String(st.totalOrders ?? latestAdminOrders.length));
  if (st.pendingWithdrawals !== undefined) {
    setTxt('admTabWithdrawalsBadge', String(st.pendingWithdrawals ?? 0));
  }
  if (st.totalUsers !== undefined) {
    setTxt('admTabUsersBadge', String(st.totalUsers ?? latestAdminUsers.length));
  }
}

function getAdminOrdersFilterParams(page = 1, opts = {}) {
  const q = document.getElementById('admOrderSearchInput')?.value?.trim() || '';
  const status = document.getElementById('admOrderStatusFilter')?.value?.trim() || '';
  const platform = document.getElementById('admOrderPlatformFilter')?.value?.trim() || '';
  const dateFrom = document.getElementById('admOrderDateFrom')?.value?.trim() || '';
  const dateTo = document.getElementById('admOrderDateTo')?.value?.trim() || '';
  const limitSel = Number(document.getElementById('admOrdersLimitSelect')?.value || ADMIN_PAGE_LIMIT);
  const limit = [20, 50, 100].includes(limitSel) ? limitSel : ADMIN_PAGE_LIMIT;

  const clearDateBtn = document.getElementById('admOrderDateClearBtn');
  if (clearDateBtn) clearDateBtn.classList.toggle('hidden', !(dateFrom || dateTo));

  const params = new URLSearchParams({
    page: String(Math.max(1, Number(page) || 1)),
    limit: String(limit)
  });
  if (q) params.set('q', q);
  if (status) params.set('status', status);
  if (platform) params.set('platform', platform);
  if (dateFrom) params.set('dateFrom', dateFrom);
  if (dateTo) params.set('dateTo', dateTo);
  if (opts.includeStats) params.set('includeStats', '1');
  return params;
}

async function loadAdminOrdersPage(page = 1, opts = {}) {
  const tbody = document.getElementById('admOrdersTableBody');
  tbody?.classList.add('admin-tbody-loading');
  try {
    const params = getAdminOrdersFilterParams(page, opts);
    const data = await apiFetch('/api/admin/orders?' + params.toString());
    latestAdminOrders = data.orders || [];
    renderAdminOrdersTable(latestAdminOrders);
    syncAdminOrderStatusChips(data.statusCounts);
    if (data.stats) applyAdminKpiStats(data.stats);
    const state = updateAdminPaginationUi({
      infoId: 'admOrdersPageInfo',
      prevBtnId: 'admOrdersPrevBtn',
      nextBtnId: 'admOrdersNextBtn',
      pagination: data.pagination,
      fallbackTotal: latestAdminOrders.length,
      itemLabel: 'đơn'
    });
    adminOrdersPage = state.page;
    adminOrdersTotalPages = state.totalPages;
  } catch (err) {
    showToast(err.message);
  } finally {
    tbody?.classList.remove('admin-tbody-loading');
  }
}

async function loadAdminUsersPage(page = 1) {
  const tbody = document.getElementById('admUsersTableBody');
  tbody?.classList.add('admin-tbody-loading');
  try {
    const q = document.getElementById('admUserSearchInput')?.value?.trim() || '';
    const params = new URLSearchParams({
      page: String(Math.max(1, Number(page) || 1)),
      limit: String(ADMIN_PAGE_LIMIT)
    });
    if (q) params.set('q', q);
    const data = await apiFetch('/api/admin/users?' + params.toString());
    latestAdminUsers = data.users || [];
    renderAdminUsersTable(latestAdminUsers);
    const state = updateAdminPaginationUi({
      infoId: 'admUsersPageInfo',
      prevBtnId: 'admUsersPrevBtn',
      nextBtnId: 'admUsersNextBtn',
      pagination: data.pagination,
      fallbackTotal: latestAdminUsers.length,
      itemLabel: 'tài khoản'
    });
    adminUsersPage = state.page;
    adminUsersTotalPages = state.totalPages;
  } catch (err) {
    showToast(err.message);
  } finally {
    tbody?.classList.remove('admin-tbody-loading');
  }
}

function renderAdminWithdrawalsTable(withdrawals) {
  const wdTbody = document.getElementById('admWithdrawalsTableBody');
  if (!wdTbody) return;
  if (!Array.isArray(withdrawals) || withdrawals.length === 0) {
    wdTbody.innerHTML =
      '<tr><td colspan="6" class="text-center">Chưa có lệnh rút tiền nào.</td></tr>';
    return;
  }
  wdTbody.innerHTML = withdrawals
    .map((w) => {
      const qrBtnHtml = w.vietQrUrl
        ? `<button type="button" class="btn btn-outline btn-xs btn-icon-svg" data-vietqr="${escapeHtml(
            w.vietQrUrl
          )}" data-vietqr-info="Chuyển ${fmtVnd(w.amount)} tới ${escapeHtml(
            w.bankName
          )} - ${escapeHtml(w.bankAccount)} (${escapeHtml(
            w.bankOwner
          )})" style="background:#eff6ff;color:#1e40af;border-color:#bfdbfe;">${ADMIN_SVG.qr}<span>Mã QR Chuyển Tiền</span></button>`
        : '';

      const wdActions =
        w.status === 'pending'
          ? `<button type="button" class="btn btn-success btn-xs btn-icon-svg" data-wd-action="paid" data-wd-id="${escapeHtml(
              w.id
            )}">${ADMIN_SVG.check}<span>Đã chuyển</span></button>
             <button type="button" class="btn btn-danger btn-xs btn-icon-svg" data-wd-action="rejected" data-wd-id="${escapeHtml(
               w.id
             )}">${ADMIN_SVG.x}<span>Từ chối</span></button>
             <button type="button" class="btn btn-ghost btn-xs text-danger btn-icon-svg" data-wd-delete="${escapeHtml(
               w.id
             )}">${ADMIN_SVG.trash}<span>Lưu trữ</span></button>`
          : w.status === 'rejected' || w.status === 'cancelled'
          ? `<button type="button" class="btn btn-ghost btn-xs text-danger btn-icon-svg" data-wd-delete="${escapeHtml(
              w.id
            )}">${ADMIN_SVG.trash}<span>Lưu trữ</span></button>`
          : '<span style="color:#94a3b8;font-size:12px;">Hoàn tất</span>';

      const dt = w.createdAt ? new Date(w.createdAt).toLocaleDateString('vi-VN') : '—';
      const stCls = getStatusClass(w.status);
      return `
        <tr>
          <td>${dt}</td>
          <td><strong>${escapeHtml(w.userCode || w.userId)}</strong>${w.hasFastWithdrawPerk ? '<div><span class="loy-fast-wd-pill">⚡ Ưu tiên rút nhanh</span></div>' : ''}</td>
          <td><strong style="color:#059669;">${fmtVnd(w.amount)}</strong></td>
          <td>
            <div>${escapeHtml(w.bankName)} - <strong>${escapeHtml(
        w.bankAccount
      )}</strong></div>
            <div style="font-size:12px;color:#64748b;">${escapeHtml(w.bankOwner)}</div>
            <div style="margin-top:4px;">${qrBtnHtml}</div>
          </td>
          <td><span class="status-badge ${stCls}">${escapeHtml(w.status)}</span></td>
          <td><div class="admin-action-group">${wdActions}</div></td>
        </tr>
      `;
    })
    .join('');
}

async function loadAdminWithdrawalsPage(page = 1) {
  const tbody = document.getElementById('admWithdrawalsTableBody');
  tbody?.classList.add('admin-tbody-loading');
  try {
    const q = document.getElementById('admWithdrawalSearchInput')?.value?.trim() || '';
    const status = document.getElementById('admWithdrawalStatusFilter')?.value?.trim() || '';
    const params = new URLSearchParams({
      page: String(Math.max(1, Number(page) || 1)),
      limit: String(ADMIN_PAGE_LIMIT)
    });
    if (q) params.set('q', q);
    if (status) params.set('status', status);
    const data = await apiFetch('/api/admin/withdrawals?' + params.toString());
    latestAdminWithdrawals = data.withdrawals || [];
    renderAdminWithdrawalsTable(latestAdminWithdrawals);
    const state = updateAdminPaginationUi({
      infoId: 'admWithdrawalsPageInfo',
      prevBtnId: 'admWithdrawalsPrevBtn',
      nextBtnId: 'admWithdrawalsNextBtn',
      pagination: data.pagination,
      fallbackTotal: latestAdminWithdrawals.length,
      itemLabel: 'lệnh rút'
    });
    adminWithdrawalsPage = state.page;
    adminWithdrawalsTotalPages = state.totalPages;
  } catch (err) {
    showToast(err.message);
  } finally {
    tbody?.classList.remove('admin-tbody-loading');
  }
}

function renderAdminHealthAlerts(alerts) {
  const box = document.getElementById('admHealthAlerts');
  if (!box) return;
  const list = Array.isArray(alerts) ? alerts : [];
  if (list.length === 0) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.innerHTML = list
    .map((a) => {
      const sev = a.severity === 'critical' ? 'critical' : a.severity === 'info' ? 'info' : 'warning';
      return `<div class="admin-health-alert is-${sev}"><strong>${escapeHtml(a.title)}</strong><span>${escapeHtml(a.detail)}</span></div>`;
    })
    .join('');
  box.classList.remove('hidden');
}

async function loadAdminDashboard() {
  await ensureAdminAssetsLoaded();
  const previousPages = { orders: adminOrdersPage, users: adminUsersPage, withdrawals: adminWithdrawalsPage };
  try {
    const data = await apiFetch('/api/admin/dashboard');
    if (typeof window.loadAdminLoyaltyConfigV2 === 'function') {
      void window.loadAdminLoyaltyConfigV2();
    }
    const st = data.stats || {};
    const s = data.settings || {};
    currentAdminSettings = s;
    latestAdminOrders = data.orders || [];
    latestAdminUsers = data.users || [];
    latestAdminWithdrawals = data.withdrawals || [];
    const dashPag = data.pagination || {};
    const ordPagState = updateAdminPaginationUi({
      infoId: 'admOrdersPageInfo',
      prevBtnId: 'admOrdersPrevBtn',
      nextBtnId: 'admOrdersNextBtn',
      pagination: data.ordersPagination || (dashPag.ordersTotalPages ? {
        page: dashPag.page || 1,
        total: dashPag.totalOrders,
        totalPages: dashPag.ordersTotalPages
      } : null),
      fallbackTotal: latestAdminOrders.length,
      itemLabel: 'đơn'
    });
    adminOrdersPage = ordPagState.page;
    adminOrdersTotalPages = ordPagState.totalPages;
    const wdPagState = updateAdminPaginationUi({
      infoId: 'admWithdrawalsPageInfo',
      prevBtnId: 'admWithdrawalsPrevBtn',
      nextBtnId: 'admWithdrawalsNextBtn',
      pagination: data.withdrawalsPagination || (dashPag.withdrawalsTotalPages ? {
        page: dashPag.page || 1,
        total: dashPag.totalWithdrawals,
        totalPages: dashPag.withdrawalsTotalPages
      } : null),
      fallbackTotal: latestAdminWithdrawals.length,
      itemLabel: 'lệnh rút'
    });
    adminWithdrawalsPage = wdPagState.page;
    adminWithdrawalsTotalPages = wdPagState.totalPages;
    const usrPagState = updateAdminPaginationUi({
      infoId: 'admUsersPageInfo',
      prevBtnId: 'admUsersPrevBtn',
      nextBtnId: 'admUsersNextBtn',
      pagination: data.usersPagination || (dashPag.usersTotalPages ? {
        page: dashPag.page || 1,
        total: dashPag.totalUsers,
        totalPages: dashPag.usersTotalPages
      } : null),
      fallbackTotal: latestAdminUsers.length,
      itemLabel: 'tài khoản'
    });
    adminUsersPage = usrPagState.page;
    adminUsersTotalPages = usrPagState.totalPages;
    const dbStatus = data.dbStatus || {};

    const dbTextEl = document.getElementById('admDbStatusText');
    if (dbTextEl) {
      dbTextEl.classList?.remove('db-warn');
      if (dbStatus.mode === 'postgres') {
        dbTextEl.textContent = 'Cloud PostgreSQL đã kết nối — Dữ liệu bền vững';
        dbTextEl.style.color = '#86efac';
      } else if (dbStatus.mode === 'ephemeral_tmp') {
        dbTextEl.textContent =
          'Cảnh báo: Đang chạy bộ nhớ tạm (/tmp) trên Vercel — Hãy gắn DATABASE_URL trong Vercel Settings.';
        dbTextEl.style.color = '#fde68a';
        dbTextEl.classList?.add('db-warn');
      } else {
        dbTextEl.textContent = 'Chế độ Local JSON (Lưu trên ổ cứng máy tính)';
        dbTextEl.style.color = '#86efac';
      }
    }

    applyAdminKpiStats(st);
    renderAdminHealthAlerts(data.healthAlerts);

    if (!window.AdminSettingsHub?.isDirty?.()) {
      loadAdminSettings(s);
    }

    // Orders Table
    renderAdminOrdersTable(latestAdminOrders);
    syncAdminOrderStatusChips(
      data.orderStatusCounts || {
        all: st.totalOrders ?? latestAdminOrders.length,
        pending: st.pendingOrdersCount ?? 0,
        approved: st.confirmedOrdersCount ?? 0,
        cancelled: st.cancelledOrdersCount ?? 0
      }
    );

    // Withdrawals Table
    renderAdminWithdrawalsTable(latestAdminWithdrawals);

    // Users Table
    renderAdminUsersTable(latestAdminUsers);
    // Preserve the active filters and pages after a mutation or manual refresh.
    const hasValue = id => Boolean(document.getElementById(id)?.value?.trim());
    await Promise.all([
      previousPages.orders > 1 ||
      hasValue('admOrderSearchInput') ||
      hasValue('admOrderStatusFilter') ||
      hasValue('admOrderPlatformFilter') ||
      hasValue('admOrderDateFrom') ||
      hasValue('admOrderDateTo')
        ? loadAdminOrdersPage(previousPages.orders)
        : Promise.resolve(),
      previousPages.users > 1 || hasValue('admUserSearchInput')
        ? loadAdminUsersPage(previousPages.users) : Promise.resolve(),
      previousPages.withdrawals > 1 || hasValue('admWithdrawalSearchInput') || hasValue('admWithdrawalStatusFilter')
        ? loadAdminWithdrawalsPage(previousPages.withdrawals) : Promise.resolve()
    ]);
  } catch (err) {
    showToast(err.message);
  }
}

// Prevent browser password managers from autofilling saved admin usernames into search bars.
on('loginIdentifier', 'keydown', (e) => {
  if (e.key === 'Enter') {
    const pwdEl = document.getElementById('loginPassword');
    if (pwdEl && !pwdEl.value) {
      e.preventDefault();
      pwdEl.focus();
    }
  }
});

['admOrderSearchInput', 'admWithdrawalSearchInput', 'admUserSearchInput'].forEach((id) => {
  const unlock = (e) => {
    if (e.currentTarget && e.currentTarget.readOnly) e.currentTarget.readOnly = false;
  };
  on(id, 'touchstart', unlock);
  on(id, 'pointerdown', unlock);
  on(id, 'focus', unlock);
});

on('refreshAdminBtn', 'click', loadAdminDashboard);
on('admOrderSearchBtn', 'click', () => loadAdminOrdersPage(1));
on('admOrderSearchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    loadAdminOrdersPage(1);
  }
});
on('admOrderStatusFilter', 'change', () => {
  syncAdminOrderStatusChips();
  loadAdminOrdersPage(1);
});
on('admOrderPlatformFilter', 'change', () => loadAdminOrdersPage(1));
(() => {
  const isoToVnDate = (iso) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || '').trim());
    return m ? `${m[3]}/${m[2]}/${m[1]}` : '';
  };
  const vnDateToIso = (vn) => {
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(String(vn || '').trim());
    if (!m) return '';
    const dd = Number(m[1]);
    const mm = Number(m[2]);
    const yyyy = Number(m[3]);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31 || yyyy < 2000 || yyyy > 2100) return '';
    const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
    if (dt.getUTCFullYear() !== yyyy || dt.getUTCMonth() + 1 !== mm || dt.getUTCDate() !== dd) return '';
    return `${String(yyyy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  };
  const formatTypingVnDate = (raw) => {
    const digits = String(raw || '').replace(/\D/g, '').slice(0, 8);
    if (digits.length <= 2) return digits;
    if (digits.length <= 4) return `${digits.slice(0, 2)}/${digits.slice(2)}`;
    return `${digits.slice(0, 2)}/${digits.slice(2, 4)}/${digits.slice(4)}`;
  };

  [
    ['admOrderDateFrom', 'admOrderDateFromText'],
    ['admOrderDateTo', 'admOrderDateToText']
  ].forEach(([nativeId, textId]) => {
    const nativeEl = document.getElementById(nativeId);
    const textEl = document.getElementById(textId);
    if (!nativeEl || !textEl) return;

    nativeEl.addEventListener('change', () => {
      textEl.value = isoToVnDate(nativeEl.value);
      loadAdminOrdersPage(1);
    });
    textEl.addEventListener('input', () => {
      const formatted = formatTypingVnDate(textEl.value);
      if (textEl.value !== formatted) textEl.value = formatted;
      if (!formatted) {
        if (nativeEl.value) {
          nativeEl.value = '';
          loadAdminOrdersPage(1);
        }
        return;
      }
      const iso = vnDateToIso(formatted);
      if (iso && nativeEl.value !== iso) {
        nativeEl.value = iso;
        loadAdminOrdersPage(1);
      }
    });
    textEl.addEventListener('blur', () => {
      const val = textEl.value.trim();
      if (!val) {
        if (nativeEl.value) {
          nativeEl.value = '';
          loadAdminOrdersPage(1);
        }
        return;
      }
      const iso = vnDateToIso(val);
      if (iso) {
        textEl.value = isoToVnDate(iso);
        if (nativeEl.value !== iso) {
          nativeEl.value = iso;
          loadAdminOrdersPage(1);
        }
      } else {
        textEl.value = isoToVnDate(nativeEl.value);
        showToast('Ngày không hợp lệ — vui lòng nhập theo định dạng dd/MM/yyyy.', 'error');
      }
    });
  });

  document.querySelectorAll('[data-date-pick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-date-pick');
      const nativeEl = targetId ? document.getElementById(targetId) : null;
      if (!nativeEl) return;
      if (typeof nativeEl.showPicker === 'function') {
        try {
          nativeEl.showPicker();
          return;
        } catch {}
      }
      nativeEl.focus();
      nativeEl.click();
    });
  });

  on('admOrderDateClearBtn', 'click', () => {
    ['admOrderDateFrom', 'admOrderDateTo', 'admOrderDateFromText', 'admOrderDateToText'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    loadAdminOrdersPage(1);
  });
})();
on('admOrdersLimitSelect', 'change', () => loadAdminOrdersPage(1));
on('admOrderExportCsvBtn', 'click', async () => {
  const btn = document.getElementById('admOrderExportCsvBtn');
  if (btn) btn.disabled = true;
  try {
    const params = getAdminOrdersFilterParams(1);
    params.delete('page');
    params.delete('limit');
    const res = await fetchRawWithAuthRetry('/api/admin/orders/export?' + params.toString(), {
      method: 'GET'
    });
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(errBody.error || `Không thể xuất CSV (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const todayStr = new Date().toISOString().slice(0, 10);
    a.href = url;
    a.download = `lila-don-hang-${todayStr}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
    showToast('Đã xuất danh sách đơn hàng ra file CSV chuẩn Excel!');
  } catch (err) {
    showToast(err.message || 'Không thể xuất file CSV lúc này.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});
on('admOrderStatusChips', 'click', (e) => {
  const chip = e.target.closest('[data-ord-status-chip]');
  if (!chip) return;
  const nextStatus = chip.getAttribute('data-ord-status-chip') || '';
  const sel = document.getElementById('admOrderStatusFilter');
  if (sel) {
    sel.value = nextStatus;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    syncAdminOrderStatusChips();
    loadAdminOrdersPage(1);
  }
});

if (typeof document !== 'undefined') {
  const positionOrderMoreMenu = (detailsEl) => {
    const trigger = detailsEl.querySelector('.ord-more-trigger');
    const list = detailsEl.querySelector('.ord-more-menu-list');
    if (!trigger || !list) return;
    const tr = trigger.getBoundingClientRect();
    if (tr.bottom < 0 || tr.top > window.innerHeight || tr.right < 0 || tr.left > window.innerWidth) {
      detailsEl.open = false;
      return;
    }
    list.style.position = 'fixed';
    list.style.top = '0px';
    list.style.left = 'auto';
    list.style.right = `${Math.max(12, Math.round(window.innerWidth - tr.right))}px`;
    const menuH = list.offsetHeight || 132;
    const spaceBelow = window.innerHeight - tr.bottom;
    const topPx =
      spaceBelow >= menuH + 14
        ? Math.round(tr.bottom + 6)
        : Math.max(12, Math.round(tr.top - menuH - 6));
    list.style.top = `${topPx}px`;
  };
  const closeAllOrderMoreMenus = () => {
    document.querySelectorAll('details.ord-more-menu[open]').forEach((el) => {
      el.open = false;
    });
  };
  const syncOpenOrderMoreMenus = () => {
    document.querySelectorAll('details.ord-more-menu[open]').forEach((el) => {
      positionOrderMoreMenu(el);
    });
  };
  document.addEventListener('toggle', (e) => {
    const target = e.target;
    if (!(target instanceof HTMLDetailsElement) || !target.classList.contains('ord-more-menu') || !target.open) return;
    document.querySelectorAll('details.ord-more-menu[open]').forEach((other) => {
      if (other !== target) other.open = false;
    });
    positionOrderMoreMenu(target);
  }, true);
  document.addEventListener('click', (e) => {
    if (e.target && e.target.closest && e.target.closest('details.ord-more-menu')) return;
    closeAllOrderMoreMenus();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    closeAllOrderMoreMenus();
  });
  window.addEventListener('resize', syncOpenOrderMoreMenus, { passive: true });
  window.addEventListener('scroll', syncOpenOrderMoreMenus, { passive: true, capture: true });
}
on('admOrdersPrevBtn', 'click', () => {
  if (adminOrdersPage > 1) loadAdminOrdersPage(adminOrdersPage - 1);
});
on('admOrdersNextBtn', 'click', () => {
  if (adminOrdersPage < adminOrdersTotalPages) loadAdminOrdersPage(adminOrdersPage + 1);
});

on('admUserSearchBtn', 'click', () => loadAdminUsersPage(1));
on('admUserSearchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    loadAdminUsersPage(1);
  }
});
on('admUsersPrevBtn', 'click', () => {
  if (adminUsersPage > 1) loadAdminUsersPage(adminUsersPage - 1);
});
on('admUsersNextBtn', 'click', () => {
  if (adminUsersPage < adminUsersTotalPages) loadAdminUsersPage(adminUsersPage + 1);
});

on('admWithdrawalSearchBtn', 'click', () => loadAdminWithdrawalsPage(1));
on('admWithdrawalSearchInput', 'keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    loadAdminWithdrawalsPage(1);
  }
});
on('admWithdrawalStatusFilter', 'change', () => loadAdminWithdrawalsPage(1));
on('admWithdrawalsPrevBtn', 'click', () => {
  if (adminWithdrawalsPage > 1) loadAdminWithdrawalsPage(adminWithdrawalsPage - 1);
});
on('admWithdrawalsNextBtn', 'click', () => {
  if (adminWithdrawalsPage < adminWithdrawalsTotalPages) loadAdminWithdrawalsPage(adminWithdrawalsPage + 1);
});

on('syncShopeeNowBtn', 'click', async () => {
  const btn = document.getElementById('syncShopeeNowBtn');
  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang đồng bộ...';
  }
  try {
    const res = await apiFetch('/api/admin/sync-shopee', { method: 'POST', body: '{}' });
    const warn = res.errors && res.errors.length ? ` (${res.errors.join(' | ')})` : '';
    showToast(`Đã đồng bộ tự động ${res.syncedCount || 0} đơn hàng!${warn}`);
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml || 'Đồng bộ đơn tự động';
    }
  }
});

on('cleanTestDataBtn', 'click', async () => {
  const btn = document.getElementById('cleanTestDataBtn');
  if (btn) { btn.disabled = true; btn.textContent = 'Đang kiểm tra...'; }
  try {
    const res = await apiFetch('/api/admin/cleanup-test-data', { method: 'POST', body: '{}' });
    showToast(res.message);
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Kiểm tra dữ liệu thử'; }
  }
});

on('copyPostbackUrlBtn', 'click', async () => {
  const input = document.getElementById('admPostbackUrl');
  let val = input?.value || '';
  try {
    const res = await apiFetch('/api/admin/reveal-postback-url');
    if (res && res.postbackUrl) {
      val = res.postbackUrl;
      if (input) input.value = val;
    }
  } catch (_) {}
  if (!val) return;
  copyText(val, 'Đã sao chép Link Postback AccessTrade (kèm Token thật)!');
});

async function saveAdminSettings() {
  const btn = document.getElementById('saveAdminSettingsBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang lưu cấu hình...';
  }
  try {
    const zaloWidgetCheckbox = document.getElementById('admZaloWidgetEnabled');
    const zaloWidgetEnabled = zaloWidgetCheckbox ? Boolean(zaloWidgetCheckbox.checked) : true;
    const zaloGroupUrl = document.getElementById('admZaloGroupUrl')?.value?.trim() || '';
    const newAdminPassword = document.getElementById('admNewPass')?.value?.trim() || '';
    const currentPassword = document.getElementById('admCurrentPass')?.value || '';

    if (newAdminPassword && !currentPassword) {
      showToast('Vui lòng nhập Mật khẩu Admin hiện tại để đổi mật khẩu mới!');
      document.getElementById('admCurrentPass')?.focus?.();
      return;
    }

    const payload = {
      shopeeMode: document.getElementById('admShopeeMode')?.value,
      shopeeAffiliateId: document.getElementById('admShopeeAffiliateId')?.value?.trim() || '',
      shopeeAppId: document.getElementById('admShopeeAppId')?.value?.trim() || '',
      shopeeAppSecret: document.getElementById('admShopeeAppSecret')?.value?.trim() || '',
      addlivetagApiKey: document.getElementById('admAddlivetagApiKey')?.value?.trim() || '',
      tiktokMode: document.getElementById('admTiktokMode')?.value,
      tiktokDeepLinkTemplate:
        document.getElementById('admTiktokDeepLink')?.value?.trim() || '',
      accesstradeApiKey: document.getElementById('admAccesstradeApiKey')?.value?.trim() || '',
      taxDeductPercent: numOr(
        document.getElementById('admTaxDeductPercent')?.value,
        currentAdminSettings?.taxDeductPercent ?? 10
      ),
      cashbackPercent: numOr(
        document.getElementById('admCashbackPercent')?.value,
        currentAdminSettings?.cashbackPercent ?? 70
      ),
      minWithdrawAmount: numOr(
        document.getElementById('admMinWithdraw')?.value,
        currentAdminSettings?.minWithdrawAmount ?? 50000
      ),
      referralBountyAmount: numOr(
        document.getElementById('admReferralBounty')?.value,
        currentAdminSettings?.referralBountyAmount ?? 0
      ),
      shortenerProvider: document.getElementById('admShortener')?.value || 'none',
      supportZalo: document.getElementById('admSupportZalo')?.value?.trim() || '',
      resendApiKey: document.getElementById('admResendApiKey')?.value?.trim() || '',
      mailFrom: document.getElementById('admMailFrom')?.value?.trim() || '',
      zaloGroupUrl,
      zaloWidgetEnabled,
      currentPassword,
      newAdminPassword
    };

    const res = await apiFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
    if (document.getElementById('admCurrentPass')) document.getElementById('admCurrentPass').value = '';
    if (document.getElementById('admNewPass')) document.getElementById('admNewPass').value = '';
    showToast('Đã lưu cấu hình hệ thống thành công!');
    const saveHint = document.querySelector?.('#admTabSettings .save-bar-hint');
    if (saveHint) saveHint.textContent = 'Đã lưu cấu hình';
    await initPublicConfig();
    if (typeof applyZaloWidget === 'function') {
      applyZaloWidget(publicConfig);
    }
    await loadAdminDashboard();
    return res;
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Lưu Cấu Hình';
    }
  }
}

on('saveAdminSettingsBtn', 'click', saveAdminSettings);

on('admSaveOrderBtn', 'click', async () => {
  const btn = document.getElementById('admSaveOrderBtn');
  const orderSn = document.getElementById('admOrdSn')?.value?.trim() || '';
  const userCode = document.getElementById('admOrdUserCode')?.value?.trim() || '';
  const platform = document.getElementById('admOrdPlatform')?.value || 'shopee';
  const productName = document.getElementById('admOrdProduct')?.value?.trim() || '';
  const orderAmount = Number(document.getElementById('admOrdAmount')?.value || 0);
  const totalCommission = Number(document.getElementById('admOrdCommission')?.value || 0);
  const status = document.getElementById('admOrdStatus')?.value || 'pending';

  const origHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang lưu...';
  }

  try {
    await apiFetch('/api/admin/orders', {
      method: 'POST',
      body: JSON.stringify({
        orderSn,
        userCode,
        platform,
        productName,
        orderAmount,
        totalCommission,
        status
      })
    });
    if (document.getElementById('admOrdSn')) document.getElementById('admOrdSn').value = '';
    if (document.getElementById('admOrdCommission')) {
      document.getElementById('admOrdCommission').value = '';
    }
    showToast('Đã lưu đơn hàng & cập nhật số dư!');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml || 'Lưu Đơn Hàng';
    }
  }
});

// Admin View delegation for Orders and Withdrawals actions
const viewAdmin = document.getElementById('view-admin');
if (viewAdmin) {
  viewAdmin.addEventListener('click', async (e) => {
    const copySnBtn = e.target.closest('[data-copy-order-sn]');
    if (copySnBtn) {
      const sn = copySnBtn.getAttribute('data-copy-order-sn');
      if (sn) copyText(sn, `Đã sao chép mã đơn ${sn}`);
      return;
    }

    const ordActionBtn = e.target.closest('[data-ord-action]');
    if (ordActionBtn) {
      const parentMenu = ordActionBtn.closest('details.ord-more-menu');
      if (parentMenu) parentMenu.open = false;

      const action = ordActionBtn.getAttribute('data-ord-action');
      const orderId = ordActionBtn.getAttribute('data-ord-id');
      const orderSn = ordActionBtn.getAttribute('data-ord-sn');
      const orderPlat = (ordActionBtn.getAttribute('data-ord-plat') || '').toLowerCase();
      const expectedStatus = ordActionBtn.getAttribute('data-ord-status') || '';
      const order = latestAdminOrders.find((o) => {
        if (orderId && o.id && o.id === orderId) return true;
        const oPlat = String(o.platform || 'shopee').toLowerCase();
        if (orderPlat && o.orderSn === orderSn && oPlat === orderPlat) return true;
        return !orderPlat && (o.id || o.orderSn) === (orderId || orderSn);
      });
      const resolvedPlatform = order?.platform || orderPlat || undefined;
      const cbAmtNum = Number(order?.userCashbackAmount || 0);

      const postOrderStatusUpdate = async (payload) => {
        try {
          return await apiFetch('/api/admin/orders', {
            method: 'POST',
            body: JSON.stringify(payload)
          });
        } catch (err) {
          if (err?.code === 'NEGATIVE_WALLET_WARNING') {
            const forceOk = await askUserConfirm(
              `${err.message}\n\nBạn có chắc chắn muốn tiếp tục thu hồi số tiền này không?`,
              'Cảnh Báo Ví Khách Không Đủ Số Dư'
            );
            if (!forceOk) return null;
            return await apiFetch('/api/admin/orders', {
              method: 'POST',
              body: JSON.stringify({ ...payload, confirmNegativeWallet: true })
            });
          }
          if (err?.code === 'ORDER_STATUS_CONFLICT') {
            showToast(err.message, 'error');
            await loadAdminDashboard();
            return null;
          }
          throw err;
        }
      };

      if (action === 'approve') {
        ordActionBtn.disabled = true;
        try {
          const res = await postOrderStatusUpdate({
            id: order?.id,
            orderSn,
            platform: resolvedPlatform,
            status: 'approved',
            expectedCurrentStatus: expectedStatus || 'pending'
          });
          if (!res) return;
          await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
          const amtText = cbAmtNum > 0 ? ` (+${fmtVnd(cbAmtNum)})` : '';
          showToast(`Đã duyệt đơn #${orderSn}${amtText}`, 'success', {
            durationMs: 5000,
            actionLabel: 'Hoàn tác',
            onAction: async () => {
              try {
                const undoRes = await postOrderStatusUpdate({
                  id: order?.id,
                  orderSn,
                  platform: resolvedPlatform,
                  status: 'pending',
                  expectedCurrentStatus: 'approved'
                });
                if (undoRes) {
                  showToast(`Đã hoàn tác đơn #${orderSn} về Chờ đối soát.`);
                  await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
                }
              } catch (undoErr) {
                showToast(undoErr.message, 'error');
              }
            }
          });
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }

      if (action === 'unapprove') {
        const revokeLine =
          cbAmtNum > 0
            ? `\nSố tiền hoàn ${fmtVnd(cbAmtNum)} sẽ bị thu hồi khỏi ví khả dụng của khách về trạng thái Chờ đối soát.`
            : '';
        const confirmed = await askUserConfirm(
          `Xác nhận hoàn tác duyệt đơn #${orderSn}?${revokeLine}`,
          'Hoàn Tác Duyệt Đơn Hàng'
        );
        if (!confirmed) {
          return;
        }
        ordActionBtn.disabled = true;
        try {
          const res = await postOrderStatusUpdate({
            id: order?.id,
            orderSn,
            platform: resolvedPlatform,
            status: 'pending',
            expectedCurrentStatus: expectedStatus || 'approved'
          });
          if (!res) return;
          showToast(`Đã hoàn tác duyệt đơn #${orderSn}, tiền hoàn đã chuyển về Chờ duyệt!`);
          await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }

      if (action === 'cancel') {
        const extraWarn =
          (expectedStatus || order?.status) === 'approved' && cbAmtNum > 0
            ? `\nLưu ý: Đơn đã duyệt — ${fmtVnd(cbAmtNum)} sẽ bị thu hồi khỏi ví khả dụng của khách.`
            : '\nTiền hoàn sẽ không được cộng vào ví khách.';
        const confirmed = await askUserConfirm(
          `Xác nhận hủy đơn hàng #${orderSn}?${extraWarn}`,
          'Xác Nhận Hủy Đơn Hàng'
        );
        if (!confirmed) {
          return;
        }
        ordActionBtn.disabled = true;
        try {
          const res = await postOrderStatusUpdate({
            id: order?.id,
            orderSn,
            platform: resolvedPlatform,
            status: 'cancelled',
            expectedCurrentStatus: expectedStatus || order?.status || 'pending'
          });
          if (!res) return;
          showToast(`Đã chuyển đơn #${orderSn} sang trạng thái Đã hủy!`);
          await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }

      if (action === 'reopen') {
        ordActionBtn.disabled = true;
        try {
          const res = await postOrderStatusUpdate({
            id: order?.id,
            orderSn,
            platform: resolvedPlatform,
            status: 'pending',
            expectedCurrentStatus: expectedStatus || 'cancelled'
          });
          if (!res) return;
          showToast(`Đã khôi phục đơn #${orderSn} về Chờ duyệt!`);
          await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }

      if (action === 'view-items') {
        if (order) {
          openAdminOrderDetailModal(order);
        }
        return;
      }

      if (action === 'edit') {
        if (order) {
          openOrderEditModal(order, { focusUser: ordActionBtn.getAttribute('data-focus-user') === '1' });
        }
        return;
      }

      if (action === 'reject-reason') {
        const plat = ordActionBtn.getAttribute('data-ord-plat') || order?.platform || 'tiktok';
        ordActionBtn.disabled = true;
        try {
          const info = await apiFetch(
            `/api/admin/orders/${encodeURIComponent(orderSn)}/accesstrade-details?platform=${encodeURIComponent(plat)}`,
            { method: 'POST' }
          );
          const sourceLabel = info.cached ? '(Đã lưu trong DB)' : '(Tra cứu mới từ AccessTrade)';
          const merchantLine = info.merchant ? `Merchant: ${info.merchant}\n` : '';
          await askUserConfirm(
            `Đơn #${orderSn} ${sourceLabel}\n${merchantLine}Lý do hủy: ${info.rejectReason || 'Không có thông tin chi tiết.'}`,
            'Lý Do Hủy Đơn AccessTrade',
            { variant: 'info' }
          );
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }

      if (action === 'delete-blocked') {
        showToast('Đơn đã duyệt không thể xóa trực tiếp. Vui lòng Hoàn tác về Chờ đối soát trước khi xóa.', 'info');
        return;
      }

      if (action === 'delete') {
        const confirmed = await askUserConfirm(
          `Bạn có chắc chắn muốn xóa vĩnh viễn đơn hàng #${orderSn} không?`,
          'Xóa Vĩnh Viễn Đơn Hàng'
        );
        if (!confirmed) {
          return;
        }
        ordActionBtn.disabled = true;
        try {
          await apiFetch('/api/admin/orders/delete', {
            method: 'POST',
            body: JSON.stringify({ id: order?.id, orderSn, platform: resolvedPlatform })
          });
          showToast(`Đã xóa vĩnh viễn đơn hàng #${orderSn}!`);
          await loadAdminOrdersPage(adminOrdersPage, { includeStats: true });
        } catch (err) {
          showToast(err.message);
        } finally {
          ordActionBtn.disabled = false;
        }
        return;
      }
    }

    const wdBtn = e.target.closest('[data-wd-action]');
    if (wdBtn) {
      const id = wdBtn.getAttribute('data-wd-id');
      const status = wdBtn.getAttribute('data-wd-action');
      const label = status === 'paid' ? 'ĐÃ CHUYỂN TIỀN' : 'TỪ CHỐI';
      const withdrawal = latestAdminWithdrawals.find(item => item.id === id);
      const recipient = withdrawal ? `\n${fmtVnd(withdrawal.amount)} · ${withdrawal.bankName}\n${withdrawal.bankAccount} · ${withdrawal.bankOwner}` : '';
      const confirmed = await askUserConfirm(
        `Xác nhận đánh dấu ${label} cho yêu cầu rút tiền #${id}?${recipient}`,
        'Cập Nhật Lệnh Rút Tiền'
      );
      if (!confirmed) {
        return;
      }
      wdBtn.disabled = true;
      try {
        await apiFetch('/api/admin/withdrawals/update', {
          method: 'POST',
          body: JSON.stringify({ id, status })
        });
        showToast('Đã cập nhật trạng thái rút tiền!');
        await loadAdminDashboard();
      } catch (err) {
        showToast(err.message);
      } finally {
        wdBtn.disabled = false;
      }
      return;
    }

    const wdDeleteBtn = e.target.closest('[data-wd-delete]');
    if (wdDeleteBtn) {
      const id = wdDeleteBtn.getAttribute('data-wd-delete');
      const confirmed = await askUserConfirm(
        `Lưu trữ yêu cầu rút tiền #${id}?\nNếu lệnh đang chờ duyệt, tiền sẽ được hoàn lại vào ví khách. Lệnh được ẩn khỏi danh sách nhưng lịch sử đối soát vẫn được giữ.`,
        'Lưu Trữ Yêu Cầu Rút Tiền'
      );
      if (!confirmed) {
        return;
      }
      wdDeleteBtn.disabled = true;
      try {
        await apiFetch('/api/admin/withdrawals/delete', {
          method: 'POST',
          body: JSON.stringify({ id, hardDelete: true })
        });
        showToast('Đã lưu trữ yêu cầu rút tiền!');
        await loadAdminDashboard();
      } catch (err) {
        showToast(err.message);
      } finally {
        wdDeleteBtn.disabled = false;
      }
      return;
    }

    const manageUserBtn = e.target.closest('[data-manage-user]');
    if (manageUserBtn) {
      const uid = manageUserBtn.getAttribute('data-manage-user');
      const targetUser = latestAdminUsers.find((u) => u.id === uid);
      if (targetUser) {
        openUserManageModal(targetUser);
      }
    }
  });
}

// Admin User Management Modal Functions
const userManageModal = document.getElementById('userManageModal');
let currentManagingUser = null;
let lastAdminResetTempPwd = '';
let manageResetCountdownTimer = null;

function getSystemDefaultCashbackRate() {
  const fromSettings = Number(document.getElementById('admCashbackPercent')?.value);
  if (Number.isFinite(fromSettings) && fromSettings > 0) return fromSettings;
  const fromPublic = Number(publicConfig?.cashbackPercent);
  if (Number.isFinite(fromPublic) && fromPublic > 0) return fromPublic;
  return 70;
}

function syncUserManageSummary(user) {
  if (!user) return;
  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };

  setTxt('manageHeaderUserCode', user.code ? `#${user.code}` : '');
  setTxt('manageUserCode', user.code || '—');
  setTxt('manageUserName', user.name || 'Chưa cập nhật');
  setTxt('manageUserPhone', user.phone || '—');
  setTxt('manageUserBalance', fmtVnd(user.balanceAvailable || 0));

  const statusEl = document.getElementById('manageUserStatus');
  if (statusEl) {
    if (user.isDeleted) {
      statusEl.innerHTML = '<span class="status-badge st-cancelled">Đã lưu trữ (Vô hiệu hóa)</span>';
    } else if (user.accountLocked) {
      statusEl.innerHTML = '<span class="status-badge st-cancelled">Đang bị khóa</span>';
    } else {
      statusEl.innerHTML = '<span class="status-badge st-approved">Đang hoạt động</span>';
    }
  }

  const defaultRate = getSystemDefaultCashbackRate();
  const hasCustomRate =
    user.customCashbackPercent !== null &&
    user.customCashbackPercent !== undefined &&
    user.customCashbackPercent !== '';
  const rateText = hasCustomRate
    ? `Riêng ${user.customCashbackPercent}%`
    : `Mặc định ${defaultRate}%`;

  const summaryRateEl = document.getElementById('manageSummaryRateBadge');
  if (summaryRateEl) {
    summaryRateEl.textContent = rateText;
    summaryRateEl.classList.toggle('is-custom', hasCustomRate);
  }
  const headerRateEl = document.getElementById('manageRateHeaderBadge');
  if (headerRateEl) {
    headerRateEl.textContent = rateText;
    headerRateEl.classList.toggle('is-custom', hasCustomRate);
  }
  const rateBoxEl = document.getElementById('manageRateStatusBox');
  if (rateBoxEl) {
    rateBoxEl.classList.toggle('is-custom', hasCustomRate);
    rateBoxEl.innerHTML = hasCustomRate
      ? `Đang dùng: <strong>Tỷ lệ riêng (${escapeHtml(String(user.customCashbackPercent))}%)</strong> — ghi đè mặc định hệ thống (${escapeHtml(String(defaultRate))}%).`
      : `Đang dùng: <strong>Mặc định hệ thống (${escapeHtml(String(defaultRate))}%)</strong>.`;
  }
  const resetRateBtn = document.getElementById('btnResetCustomCashbackRate');
  if (resetRateBtn) {
    resetRateBtn.disabled = !hasCustomRate;
  }

  const lockBtn = document.getElementById('btnToggleUserLock');
  const lockTitle = document.getElementById('manageLockTitle');
  const lockDesc = document.getElementById('manageLockDesc');
  if (lockTitle) {
    lockTitle.textContent = user.accountLocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản tạm thời';
  }
  if (lockDesc) {
    lockDesc.textContent = user.accountLocked
      ? 'Tài khoản đang bị khóa đăng nhập và rút tiền. Bấm bên dưới để khôi phục hoạt động.'
      : 'Chặn đăng nhập & rút tiền, thu hồi phiên cũ. Có thể mở khóa lại bất cứ lúc nào.';
  }
  if (lockBtn) {
    lockBtn.innerHTML = user.accountLocked
      ? `${UI_ICONS.unlock}<span>Mở Khóa Tài Khoản</span>`
      : `${UI_ICONS.lock}<span>Khóa Tài Khoản Này</span>`;
    lockBtn.className = user.accountLocked
      ? 'btn btn-success btn-sm btn-icon-svg um-full-btn'
      : 'btn btn-outline btn-sm btn-icon-svg um-full-btn';
    lockBtn.disabled = Boolean(user.isDeleted || user.role === 'admin');
  }

  const delBtn = document.getElementById('btnDeleteUser');
  if (delBtn) {
    delBtn.disabled = Boolean(user.isDeleted || user.role === 'admin');
    const delSpan = delBtn.querySelector('span');
    if (delSpan) {
      delSpan.textContent = user.isDeleted ? 'Tài Khoản Đã Lưu Trữ' : 'Lưu Trữ Tài Khoản';
    }
  }
}

function setManageAdjustType(type) {
  const cleanType = type === 'minus' ? 'minus' : 'plus';
  const hiddenInput = document.getElementById('manageAdjustType');
  if (hiddenInput) hiddenInput.value = cleanType;

  const plusBtn = document.getElementById('btnAdjustTypePlus');
  const minusBtn = document.getElementById('btnAdjustTypeMinus');
  if (plusBtn) {
    plusBtn.classList.toggle('is-active', cleanType === 'plus');
    plusBtn.setAttribute('aria-pressed', String(cleanType === 'plus'));
  }
  if (minusBtn) {
    minusBtn.classList.toggle('is-active', cleanType === 'minus');
    minusBtn.setAttribute('aria-pressed', String(cleanType === 'minus'));
  }

  const submitBtn = document.getElementById('btnAdjustUserBalance');
  const submitLabel = document.getElementById('btnAdjustUserBalanceLabel');
  if (submitBtn) {
    submitBtn.classList.toggle('is-minus-mode', cleanType === 'minus');
  }
  if (submitLabel) {
    submitLabel.textContent = cleanType === 'minus' ? 'Xác Nhận Trừ Tiền' : 'Xác Nhận Cộng Tiền';
  }
  updateManageBalancePreview();
}

function updateManageBalancePreview() {
  const box = document.getElementById('manageAdjustPreview');
  if (!box || !currentManagingUser) return;
  const rawAmt = Number(document.getElementById('manageAdjustAmount')?.value || 0);
  const type = document.getElementById('manageAdjustType')?.value === 'minus' ? 'minus' : 'plus';

  if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
    box.classList.add('hidden');
    return;
  }

  const before = Number(currentManagingUser.balanceAvailable || 0);
  const delta = type === 'minus' ? -Math.round(rawAmt) : Math.round(rawAmt);
  const after = before + delta;

  const beforeEl = document.getElementById('managePreviewBefore');
  const deltaEl = document.getElementById('managePreviewDelta');
  const afterEl = document.getElementById('managePreviewAfter');
  const warnEl = document.getElementById('managePreviewWarn');

  if (beforeEl) beforeEl.textContent = fmtVnd(before);
  if (deltaEl) deltaEl.textContent = `${delta >= 0 ? '+' : '-'}${fmtVnd(Math.abs(delta))}`;
  if (afterEl) afterEl.textContent = after < 0 ? `-${fmtVnd(Math.abs(after))}` : fmtVnd(after);

  box.classList.remove('hidden', 'is-plus', 'is-minus', 'is-negative');
  if (after < 0) {
    box.classList.add('is-minus', 'is-negative');
    if (warnEl) {
      warnEl.textContent = 'Cảnh báo: Số dư dự kiến sau khi trừ sẽ bị âm. Vui lòng kiểm tra kỹ trước khi xác nhận.';
      warnEl.classList.remove('hidden');
    }
  } else {
    box.classList.add(type === 'minus' ? 'is-minus' : 'is-plus');
    if (warnEl) {
      warnEl.textContent = '';
      warnEl.classList.add('hidden');
    }
  }
}

function syncUserManageAccordions() {
  if (!userManageModal) return;
  const isDesktop = window.innerWidth >= 768;
  userManageModal.querySelectorAll('details[data-um-section]').forEach((detailsEl) => {
    if (isDesktop) {
      detailsEl.open = true;
    } else {
      detailsEl.open = detailsEl.dataset.umSection === 'balance';
    }
  });
}

function openUserManageModal(user) {
  currentManagingUser = { ...user };
  if (!userManageModal) return;

  if (document.getElementById('manageUserId')) {
    document.getElementById('manageUserId').value = user.id;
  }

  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.value = v;
  };
  setVal('manageNewPassword', '');
  clearManageResetResult();
  resetPasswordVisibility(userManageModal);
  setVal('manageAdjustAmount', '');
  setVal('manageAdjustNote', '');
  setVal(
    'manageCustomCashbackRate',
    user.customCashbackPercent !== null && user.customCashbackPercent !== undefined
      ? String(user.customCashbackPercent)
      : ''
  );

  const advDetails = userManageModal.querySelector('.manage-advanced');
  if (advDetails) advDetails.open = false;

  setManageAdjustType('plus');
  syncUserManageSummary(currentManagingUser);
  syncUserManagePersonalBoost(currentManagingUser, { populateInputs: true });
  syncUserManageAccordions();
  updateManageBalancePreview();

  userManageModal.classList.remove('hidden');
}

function clearManageResetResult() {
  if (manageResetCountdownTimer) {
    clearInterval(manageResetCountdownTimer);
    manageResetCountdownTimer = null;
  }
  lastAdminResetTempPwd = '';
  const box = document.getElementById('manageResetResultBox');
  const valEl = document.getElementById('manageResetPwdValue');
  const countEl = document.getElementById('manageResetCountdown');
  if (valEl) valEl.textContent = '';
  if (countEl) countEl.textContent = '60';
  if (box) box.classList.add('hidden');
}

function showManageResetResult(tempPwd) {
  clearManageResetResult();
  lastAdminResetTempPwd = tempPwd;
  const box = document.getElementById('manageResetResultBox');
  const valEl = document.getElementById('manageResetPwdValue');
  const countEl = document.getElementById('manageResetCountdown');
  if (valEl) valEl.textContent = tempPwd;
  let remaining = 60;
  if (countEl) countEl.textContent = String(remaining);
  if (box) box.classList.remove('hidden');

  manageResetCountdownTimer = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearManageResetResult();
    } else if (countEl) {
      countEl.textContent = String(remaining);
    }
  }, 1000);
}

on('closeUserManageModalBtn', 'click', () => {
  clearManageResetResult();
  resetPasswordVisibility(userManageModal);
  userManageModal?.classList.add('hidden');
});

on('btnHideResetPwd', 'click', () => {
  clearManageResetResult();
});

on('btnCopyManageCode', 'click', () => {
  if (!currentManagingUser?.code) return;
  copyText(currentManagingUser.code, `Đã sao chép mã khách ${currentManagingUser.code}`);
});

on('btnCopyManagePhone', 'click', () => {
  if (!currentManagingUser?.phone) return;
  copyText(currentManagingUser.phone, `Đã sao chép SĐT ${currentManagingUser.phone}`);
});

on('btnAdjustTypePlus', 'click', () => setManageAdjustType('plus'));
on('btnAdjustTypeMinus', 'click', () => setManageAdjustType('minus'));
on('manageAdjustAmount', 'input', updateManageBalancePreview);

if (userManageModal) {
  userManageModal.addEventListener('focusin', (e) => {
    if (window.innerWidth < 768 && e.target && e.target.matches('input:not([type="hidden"])')) {
      setTimeout(() => {
        e.target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 220);
    }
  });
}

on('btnCopyResetPwd', 'click', () => {
  if (!lastAdminResetTempPwd) return;
  copyText(lastAdminResetTempPwd, 'Đã sao chép mật khẩu tạm!');
});

on('btnCopyResetMsg', 'click', () => {
  if (!lastAdminResetTempPwd || !currentManagingUser) return;
  const label = currentManagingUser.phone || currentManagingUser.code || currentManagingUser.name || '';
  const msg = `Mật khẩu tạm tài khoản LiLa của bạn (${label}) là: ${lastAdminResetTempPwd}. Vui lòng đăng nhập tại https://hoantiensan.online và đổi lại mật khẩu mới nhé!`;
  copyText(msg, 'Đã sao chép tin nhắn gửi Zalo cho khách!');
});

on('btnGenerateRandomPwd', 'click', () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%';
  if (!window.crypto || typeof window.crypto.getRandomValues !== 'function') {
    showToast('Trình duyệt không hỗ trợ tạo mật khẩu an toàn.');
    return;
  }
  const rand = new Uint32Array(12);
  window.crypto.getRandomValues(rand);
  let pwd = '';
  for (let i = 0; i < 12; i++) {
    pwd += chars.charAt(rand[i] % chars.length);
  }
  const input = document.getElementById('manageNewPassword');
  if (input) {
    input.value = pwd;
    input.type = 'text';
    syncPasswordToggleUi(input);
    showToast('Đã tạo mật khẩu ngẫu nhiên an toàn. Bấm "Lưu Mật Khẩu" để áp dụng.');
  }
});

on('btnResetUserPassword', 'click', async () => {
  if (!currentManagingUser) return;
  const newPassword = document.getElementById('manageNewPassword')?.value?.trim() || '';
  if (newPassword.length < 6) {
    showToast('Mật khẩu mới phải có ít nhất 6 ký tự.');
    return;
  }
  const btn = document.getElementById('btnResetUserPassword');
  const origHtml = btn?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Đang lưu...';
  }
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({
        userId: currentManagingUser.id,
        action: 'reset_password',
        newPassword
      })
    });
    showToast(res.message);
    showManageResetResult(newPassword);
    const pwdInput = document.getElementById('manageNewPassword');
    if (pwdInput) {
      pwdInput.value = '';
      pwdInput.type = 'password';
      syncPasswordToggleUi(pwdInput);
    }
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      if (origHtml) btn.innerHTML = origHtml;
    }
  }
});

on('btnAdjustUserBalance', 'click', async () => {
  if (!currentManagingUser) return;
  const type = document.getElementById('manageAdjustType')?.value === 'minus' ? 'minus' : 'plus';
  const rawAmt = Math.round(Number(document.getElementById('manageAdjustAmount')?.value || 0));
  const note = document.getElementById('manageAdjustNote')?.value?.trim() || '';

  if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
    showToast('Vui lòng nhập số tiền lớn hơn 0.');
    return;
  }

  const amount = type === 'minus' ? -rawAmt : rawAmt;
  const before = Number(currentManagingUser.balanceAvailable || 0);
  const after = before + amount;
  const actionLabel = type === 'minus' ? 'TRỪ' : 'CỘNG';
  const afterText = after < 0 ? `-${fmtVnd(Math.abs(after))}` : fmtVnd(after);

  const confirmed = await askUserConfirm(
    `Xác nhận ${actionLabel} ${fmtVnd(rawAmt)} cho ${currentManagingUser.code} (${currentManagingUser.name || currentManagingUser.phone})?\n• Số dư hiện tại: ${fmtVnd(before)}\n• Số dư dự kiến sau điều chỉnh: ${afterText}${note ? `\n• Lý do: ${note}` : ''}`,
    type === 'minus' ? 'Xác Nhận Trừ Số Dư' : 'Xác Nhận Cộng Số Dư'
  );
  if (!confirmed) return;

  const btn = document.getElementById('btnAdjustUserBalance');
  const labelEl = document.getElementById('btnAdjustUserBalanceLabel');
  const prevLabel = labelEl?.textContent || '';
  if (btn) btn.disabled = true;
  if (labelEl) labelEl.textContent = 'Đang xử lý...';

  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({
        userId: currentManagingUser.id,
        action: 'adjust_balance',
        amount,
        note
      })
    });
    showToast(res.message);
    currentManagingUser.balanceAvailable = after;
    const amtInput = document.getElementById('manageAdjustAmount');
    const noteInput = document.getElementById('manageAdjustNote');
    if (amtInput) amtInput.value = '';
    if (noteInput) noteInput.value = '';
    syncUserManageSummary(currentManagingUser);
    updateManageBalancePreview();
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
    if (labelEl) labelEl.textContent = prevLabel || (type === 'minus' ? 'Xác Nhận Trừ Tiền' : 'Xác Nhận Cộng Tiền');
  }
});

on('btnResetUserBalanceZero', 'click', async () => {
  if (!currentManagingUser) return;
  const confirmed = await askUserConfirm(
    `Bạn có chắc chắn muốn đặt toàn bộ số dư khả dụng (${fmtVnd(currentManagingUser.balanceAvailable || 0)}) của khách hàng ${currentManagingUser.code} về 0đ không?`,
    'Đặt Lại Số Dư = 0đ'
  );
  if (!confirmed) {
    return;
  }
  const btn = document.getElementById('btnResetUserBalanceZero');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({ userId: currentManagingUser.id, action: 'reset_balance' })
    });
    showToast(res.message);
    currentManagingUser.balanceAvailable = 0;
    syncUserManageSummary(currentManagingUser);
    updateManageBalancePreview();
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

on('btnToggleUserLock', 'click', async () => {
  if (!currentManagingUser) return;
  const willUnlock = Boolean(currentManagingUser.accountLocked);
  const confirmed = await askUserConfirm(
    willUnlock
      ? `Mở khóa tài khoản ${currentManagingUser.code} (${currentManagingUser.phone})?\nKhách hàng sẽ có thể đăng nhập và rút tiền trở lại.`
      : `Khóa tài khoản ${currentManagingUser.code} (${currentManagingUser.phone})?\nKhách hàng sẽ bị chặn đăng nhập, chặn rút tiền và đăng xuất khỏi toàn bộ thiết bị hiện tại.`,
    willUnlock ? 'Mở Khóa Tài Khoản' : 'Khóa Tài Khoản Thành Viên'
  );
  if (!confirmed) return;

  const btn = document.getElementById('btnToggleUserLock');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({ userId: currentManagingUser.id, action: 'toggle_lock' })
    });
    showToast(res.message);
    currentManagingUser.accountLocked = !willUnlock;
    syncUserManageSummary(currentManagingUser);
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = Boolean(currentManagingUser?.isDeleted || currentManagingUser?.role === 'admin');
  }
});

on('btnDeleteUser', 'click', async () => {
  if (!currentManagingUser) return;
  const confirmed = await askUserConfirm(
    `Lưu trữ tài khoản ${currentManagingUser.code} (${currentManagingUser.phone})?\nTài khoản sẽ bị khóa vĩnh viễn và các phiên đăng nhập cũ bị thu hồi. Thông tin, số điện thoại và lịch sử giao dịch vẫn được giữ.`,
    'Lưu Trữ Tài Khoản Thành Viên'
  );
  if (!confirmed) {
    return;
  }
  const btn = document.getElementById('btnDeleteUser');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({ userId: currentManagingUser.id, action: 'delete' })
    });
    showToast(res.message);
    clearManageResetResult();
    resetPasswordVisibility(userManageModal);
    userManageModal?.classList.add('hidden');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// ================= ADMIN ORDER DETAIL MODAL (MULTI-ITEM) =================
const adminOrderDetailModal = document.getElementById('adminOrderDetailModal');
let currentAdmDetailOrder = null;
let activeAdmDetailReqSeq = 0;

function closeAdminOrderDetailModal() {
  activeAdmDetailReqSeq += 1;
  adminOrderDetailModal?.classList.add('hidden');
}

function renderAdminOrderDetailContent(detail) {
  const titleEl = document.getElementById('admOrdDetailTitle');
  const metaEl = document.getElementById('admOrdDetailMeta');
  const bodyEl = document.getElementById('admOrdDetailBody');
  if (!bodyEl) return;

  if (titleEl) titleEl.textContent = `Đơn hàng #${detail.orderSn || ''}`;
  const plat = String(detail.platform || 'shopee').toLowerCase() === 'tiktok' ? 'tiktok' : 'shopee';
  const stNorm = String(detail.status || 'pending').toLowerCase();
  const stLabel = stNorm === 'approved' ? 'Đã duyệt' : stNorm === 'cancelled' ? 'Đã hủy' : 'Chờ đối soát';
  if (metaEl) {
    metaEl.innerHTML = `<span class="platform-pill ${plat}">${plat === 'tiktok' ? 'TikTok Shop' : 'Shopee'}</span> <span class="status-badge ${getStatusClass(stNorm)}">${stLabel}</span> ${getOrderItemsSummaryBadgeHtml(detail.itemsSummaryStatus)} <span>Khách: <strong>${escapeHtml(detail.userCode || 'GUEST')}</strong></span>`;
  }

  const fs = detail.financialSummary || {};
  const rateSub = fs.hasCustomCashback
    ? 'Tỷ lệ tùy chỉnh'
    : Number(fs.personalBoostPercent || 0) > 0
      ? `Chuẩn ${fs.baseCashbackRate ?? '—'}% + Boost riêng +${fs.personalBoostPercent}%`
      : fs.lockedCashbackRate != null
        ? `Chuẩn ${fs.lockedCashbackRate}%`
        : '—';
  const lbSub = Number(fs.boostAppliedVnd || 0) > 0 ? `Gồm thưởng BXH: ${fmtVnd(fs.boostAppliedVnd)}` : '';
  const refundCard = Number(fs.totalRefundAmount || 0) > 0
    ? `<div class="adm-ord-fin-card"><span>Tổng hoàn trả</span><strong style="color:#b91c1c;">${fmtVnd(fs.totalRefundAmount)}</strong></div>`
    : '';

  const items = Array.isArray(detail.items) ? detail.items : [];
  let itemsHtml;
  if (items.length === 0) {
    itemsHtml = `
      <div class="ord-detail-product-box" style="padding:12px;border:1px solid #e2e8f0;border-radius:12px;background:#f8fafc;">
        <div class="ord-detail-section-title" style="margin:0 0 4px;">Sản phẩm</div>
        <div class="ord-detail-product">${escapeHtml(detail.productName || 'Không có dữ liệu chi tiết từng món (đơn cũ hoặc TikTok)')}</div>
      </div>`;
  } else {
    const renderAdmSubName = (rawName) => {
      const clean = String(rawName || 'Sản phẩm');
      const esc = escapeHtml(clean);
      const isLong = clean.length > 65;
      return isLong
        ? `<div class="ord-subitem-name is-clamped" data-expandable="1" title="${esc}">${esc}</div>`
        : `<div class="ord-subitem-name">${esc}</div>`;
    };
    const rowsHtml = items.map((it) => {
      const st = getOrderItemStatusMeta(it.status);
      const commText = it.commissionKnown === false ? '—' : fmtVnd(it.commission || 0);
      const cbText = it.cashbackDeterminable === false || it.allocatedCashback === null ? '—' : fmtVnd(it.allocatedCashback || 0);
      const metaParts = [];
      if (it.itemId) metaParts.push(`ID: ${escapeHtml(it.itemId)}`);
      if (it.modelId) metaParts.push(`Model: ${escapeHtml(it.modelId)}`);
      if (it.sku) metaParts.push(`SKU: ${escapeHtml(it.sku)}`);
      if (it.variationName) metaParts.push(escapeHtml(it.variationName));
      if (Number(it.refundAmount || 0) > 0) metaParts.push(`Hoàn trả: ${fmtVnd(it.refundAmount)}`);
      const stTitle = it.originalStatus ? ` title="Trạng thái gốc từ sàn: ${escapeHtml(it.originalStatus)}"` : '';
      return `
        <tr>
          <td>
            ${renderAdmSubName(it.productName)}
            ${metaParts.length ? `<div class="ord-subitem-meta">${metaParts.join(' · ')}</div>` : ''}
          </td>
          <td class="is-num">${Number(it.qty ?? 1)}</td>
          <td class="is-num">${fmtVnd(it.amount || 0)}</td>
          <td class="is-num">${commText}</td>
          <td class="is-num"><span class="ord-subitem-cb">${cbText}</span></td>
          <td><span class="ord-item-st-pill ${st.cls}"${stTitle}>${st.label}</span></td>
        </tr>`;
    }).join('');

    const cardsHtml = items.map((it) => {
      const st = getOrderItemStatusMeta(it.status);
      const commText = it.commissionKnown === false ? '—' : fmtVnd(it.commission || 0);
      const cbText = it.cashbackDeterminable === false || it.allocatedCashback === null ? '—' : fmtVnd(it.allocatedCashback || 0);
      const stTitle = it.originalStatus ? ` title="Trạng thái gốc từ sàn: ${escapeHtml(it.originalStatus)}"` : '';
      return `
        <div class="ord-subitem-card">
          ${renderAdmSubName(it.productName)}
          <div class="ord-subitem-meta"><span class="ord-item-st-pill ${st.cls}"${stTitle}>${st.label}</span><span>SL: ${Number(it.qty ?? 1)}</span>${it.modelId ? `<span>Model: ${escapeHtml(it.modelId)}</span>` : ''}${Number(it.refundAmount || 0) > 0 ? `<span>Hoàn trả: ${fmtVnd(it.refundAmount)}</span>` : ''}</div>
          <div class="ord-subitem-card-foot">
            <span>Giá: <strong>${fmtVnd(it.amount || 0)}</strong></span>
            <span>HH: <strong>${commText}</strong></span>
            <span>Hoàn: <strong style="color:#047857;">${cbText}</strong></span>
          </div>
        </div>`;
    }).join('');

    itemsHtml = `
      <div>
        <div class="ord-detail-section-title">Danh sách sản phẩm con (${items.length} món · ${fs.totalQty ?? items.length} SL)</div>
        <div class="ord-subitems-wrap has-cards">
          <table class="ord-subitems-table">
            <thead>
              <tr>
                <th>Sản phẩm</th>
                <th class="is-num">SL</th>
                <th class="is-num">Giá trị</th>
                <th class="is-num">Hoa hồng</th>
                <th class="is-num">Hoàn khách</th>
                <th>Trạng thái</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
          <div class="ord-subitems-cards">${cardsHtml}</div>
          ${detail.cashbackAllocatable === false ? '<div class="ord-subitems-note">Chưa thể tách tiền hoàn riêng từng món do thiếu hoa hồng sản phẩm. Tổng đơn chính vẫn chính xác.</div>' : ''}
        </div>
      </div>`;
  }

  bodyEl.innerHTML = `
    ${itemsHtml}
    <div>
      <div class="ord-detail-section-title">Tổng hợp tài chính đơn chính</div>
      <div class="adm-ord-fin-grid">
        <div class="adm-ord-fin-card"><span>Tổng giá trị SP</span><strong>${fmtVnd(fs.totalItemAmount ?? detail.orderAmount ?? 0)}</strong><div class="adm-ord-fin-sub">Hợp lệ: ${fmtVnd(fs.validItemAmount ?? detail.orderAmount ?? 0)}</div></div>
        ${refundCard}
        <div class="adm-ord-fin-card"><span>Hoa hồng gốc</span><strong>${fmtVnd(fs.grossCommission ?? detail.grossCommission ?? 0)}</strong></div>
        <div class="adm-ord-fin-card"><span>Thuế (${fs.lockedTaxRate ?? 10}%)</span><strong>${fmtVnd(fs.taxAmount ?? detail.taxAmount ?? 0)}</strong></div>
        <div class="adm-ord-fin-card"><span>Hoa hồng ròng</span><strong>${fmtVnd(fs.netCommission ?? detail.netCommission ?? 0)}</strong></div>
        <div class="adm-ord-fin-card is-cb"><span>Hoàn khách</span><strong>${fmtVnd(fs.userCashbackAmount ?? detail.userCashbackAmount ?? 0)}</strong><div class="adm-ord-fin-sub">${rateSub}${lbSub ? ` · ${lbSub}` : ''}</div></div>
        <div class="adm-ord-fin-card is-profit"><span>Phần còn lại LiLa</span><strong>${fmtVnd(fs.adminShareAmount ?? detail.adminShareAmount ?? 0)}</strong></div>
      </div>
    </div>
  `;
  bodyEl.scrollTop = 0;
}

async function openAdminOrderDetailModal(order) {
  if (!adminOrderDetailModal || !order) return;
  currentAdmDetailOrder = order;
  const reqSeq = ++activeAdmDetailReqSeq;
  const titleEl = document.getElementById('admOrdDetailTitle');
  const bodyEl = document.getElementById('admOrdDetailBody');
  if (titleEl) titleEl.textContent = `Đơn hàng #${order.orderSn || ''}`;
  if (bodyEl) bodyEl.innerHTML = '<div style="padding:24px;text-align:center;color:#64748b;">Đang tải chi tiết sản phẩm...</div>';
  adminOrderDetailModal.classList.remove('hidden');

  try {
    const key = order.id || order.orderSn;
    const res = await apiFetch(`/api/admin/orders/${encodeURIComponent(key)}`);
    if (reqSeq !== activeAdmDetailReqSeq) return;
    if (res?.order) {
      currentAdmDetailOrder = res.order;
      renderAdminOrderDetailContent(res.order);
    }
  } catch (err) {
    if (reqSeq !== activeAdmDetailReqSeq) return;
    renderAdminOrderDetailContent(order);
    showToast(err.message || 'Không thể tải chi tiết đơn hàng.', 'error');
  }
}

on('closeAdmOrdDetailBtn', 'click', closeAdminOrderDetailModal);
on('admOrdDetailCloseFootBtn', 'click', closeAdminOrderDetailModal);
on('admOrdDetailEditBtn', 'click', () => {
  const ord = currentAdmDetailOrder;
  closeAdminOrderDetailModal();
  if (ord) openOrderEditModal(ord);
});
adminOrderDetailModal?.addEventListener('click', (e) => {
  if (e.target === adminOrderDetailModal) closeAdminOrderDetailModal();
});
document.getElementById('admOrdDetailBody')?.addEventListener('click', (e) => {
  const nameEl = e.target.closest('.ord-subitem-name[data-expandable="1"]');
  if (nameEl) nameEl.classList.toggle('is-clamped');
});
document.getElementById('orderDetailSheetBody')?.addEventListener('click', (e) => {
  const nameEl = e.target.closest('.ord-subitem-name[data-expandable="1"]');
  if (nameEl) nameEl.classList.toggle('is-clamped');
});

// ================= ORDER EDIT MODAL =================
const orderEditModal = document.getElementById('orderEditModal');
let currentEditingOrder = null;

function openOrderEditModal(order, opts = {}) {
  currentEditingOrder = order;
  if (!orderEditModal) return;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };
  const isUnassigned = !order.userId;
  setVal('editOrdId', order.id || '');
  setVal('editOrdSn', order.orderSn || '');
  setVal('editOrdUserCode', isUnassigned ? '' : (order.userCode || ''));
  setVal('editOrdPlatform', order.platform || 'shopee');
  setVal('editOrdProduct', order.productName || '');
  setVal('editOrdAmount', order.orderAmount || 0);
  setVal('editOrdCommission', order.grossCommission || order.totalCommission || 0);
  setVal('editOrdCashbackAmount', order.userCashbackAmount || 0);
  setVal('editOrdStatus', order.status || 'pending');

  const hintEl = document.getElementById('editOrdUserHint');
  if (hintEl) {
    if (isUnassigned) {
      hintEl.textContent = order.clickId
        ? `Đơn phát sinh từ click khách chưa đăng nhập (${order.clickId}). Nhập mã KH (VD: U123456) hoặc SĐT để gắn đơn.`
        : 'Đơn chưa gắn tài khoản khách hàng. Nhập mã KH hoặc SĐT để gắn đơn.';
      hintEl.classList.remove('hidden');
    } else {
      hintEl.textContent = '';
      hintEl.classList.add('hidden');
    }
  }

  const excWrap = document.getElementById('editOrdBoostExceptionWrap');
  const excChk = document.getElementById('editOrdAllowBoostException');
  const excReasonWrap = document.getElementById('editOrdBoostReasonWrap');
  const excReasonInput = document.getElementById('editOrdBoostExceptionReason');
  if (excChk) excChk.checked = false;
  if (excReasonInput) excReasonInput.value = '';
  if (excReasonWrap) excReasonWrap.classList.add('hidden');
  if (excWrap) {
    const isPendingOrd = String(order.status || 'pending').toLowerCase() === 'pending';
    excWrap.classList.toggle('hidden', !isPendingOrd);
  }

  orderEditModal.classList.remove('hidden');
  if (opts.focusUser || isUnassigned) {
    setTimeout(() => document.getElementById('editOrdUserCode')?.focus(), 50);
  }
}

on('editOrdAllowBoostException', 'change', (e) => {
  const wrap = document.getElementById('editOrdBoostReasonWrap');
  if (wrap) wrap.classList.toggle('hidden', !e.target?.checked);
});

on('closeOrderEditModalBtn', 'click', () => {
  orderEditModal?.classList.add('hidden');
});
on('cancelOrderEditBtn', 'click', () => {
  orderEditModal?.classList.add('hidden');
});

on('btnAutoCalcCashback', 'click', () => {
  const gross = Number(document.getElementById('editOrdCommission')?.value || 0);
  const taxRate = numOr(currentAdminSettings?.taxDeductPercent, 10);
  const cbRate = numOr(currentAdminSettings?.cashbackPercent, 70);
  const net = Math.round(gross * (1 - taxRate / 100));
  const cb = Math.round((net * cbRate) / 100);
  if (document.getElementById('editOrdCashbackAmount')) {
    document.getElementById('editOrdCashbackAmount').value = cb;
  }
  showToast(`Đã tính tiền hoàn: ${fmtVnd(cb)} (${cbRate}% sau thuế)`);
});

on('saveOrderEditBtn', 'click', async () => {
  const btn = document.getElementById('saveOrderEditBtn');
  const id = document.getElementById('editOrdId')?.value;
  const orderSn = document.getElementById('editOrdSn')?.value?.trim();
  const userCode = document.getElementById('editOrdUserCode')?.value?.trim();
  const platform = document.getElementById('editOrdPlatform')?.value;
  const productName = document.getElementById('editOrdProduct')?.value?.trim();
  const orderAmount = Number(document.getElementById('editOrdAmount')?.value || 0);
  const totalCommission = Number(document.getElementById('editOrdCommission')?.value || 0);
  const userCashbackAmount = Number(document.getElementById('editOrdCashbackAmount')?.value || 0);
  const status = document.getElementById('editOrdStatus')?.value;

  const snapshot = currentEditingOrder && (!id || currentEditingOrder.id === id) ? currentEditingOrder : null;
  const hadUserId = Boolean(snapshot?.userId);
  const prevCodeUpper = String(snapshot?.userCode || '').trim().toUpperCase();
  const nextCodeUpper = String(userCode || '').trim().toUpperCase();
  const isAssigningCustomer = Boolean(
    id &&
      snapshot &&
      userCode &&
      ((!hadUserId && nextCodeUpper !== 'GUEST') || (hadUserId && nextCodeUpper !== prevCodeUpper))
  );

  const prevCashback = Number(snapshot?.userCashbackAmount || 0);
  const cashbackEdited = Boolean(!snapshot || Math.abs(userCashbackAmount - prevCashback) >= 1);
  const otherFieldsChanged =
    !snapshot ||
    orderSn !== String(snapshot.orderSn || '').trim() ||
    platform !== String(snapshot.platform || 'shopee') ||
    productName !== String(snapshot.productName || '').trim() ||
    orderAmount !== Number(snapshot.orderAmount || 0) ||
    totalCommission !== Number(snapshot.grossCommission || snapshot.totalCommission || 0) ||
    status !== String(snapshot.status || 'pending') ||
    cashbackEdited;

  const allowBoostException = Boolean(document.getElementById('editOrdAllowBoostException')?.checked);
  const boostExceptionReason = String(document.getElementById('editOrdBoostExceptionReason')?.value || '').trim();
  if (allowBoostException) {
    if (boostExceptionReason.length < 5 || boostExceptionReason.length > 200) {
      showToast('Vui lòng nhập lý do đặc cách áp dụng Boost (từ 5 đến 200 ký tự).', 'error');
      document.getElementById('editOrdBoostExceptionReason')?.focus();
      return;
    }
    const confirmed = await askUserConfirm({
      title: 'Xác nhận đặc cách Personal Boost',
      message: `Bạn có chắc chắn muốn đặc cách áp dụng Personal Boost (bỏ qua kiểm tra thời điểm mua) cho đơn #${orderSn}?\nLý do: "${boostExceptionReason}"`,
      confirmLabel: 'Xác nhận đặc cách',
      cancelLabel: 'Hủy'
    });
    if (!confirmed) return;
  }

  if (btn) btn.disabled = true;

  try {
    let assignResult = null;
    let currentStatus = snapshot?.status;
    if (isAssigningCustomer) {
      assignResult = await apiFetch(`/api/admin/orders/${encodeURIComponent(id)}/assign-user`, {
        method: 'POST',
        body: JSON.stringify({
          userQuery: userCode,
          expectedCurrentStatus: snapshot?.status,
          expectedUserId: snapshot?.userId || null,
          recalculateVipRate: true,
          ...(allowBoostException ? { allowBoostException: true, boostExceptionReason } : {})
        })
      });
      currentStatus = assignResult?.order?.status || currentStatus;
    }

    if (otherFieldsChanged || !isAssigningCustomer) {
      const payload = {
        id,
        orderSn,
        ...(isAssigningCustomer ? {} : { userCode }),
        platform,
        productName,
        orderAmount,
        totalCommission,
        ...(cashbackEdited ? { userCashbackAmount } : {}),
        status,
        ...(allowBoostException && !isAssigningCustomer ? { allowBoostException: true, boostExceptionReason } : {}),
        ...(currentStatus ? { expectedCurrentStatus: currentStatus } : {})
      };
      await apiFetch('/api/admin/orders', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    }

    orderEditModal?.classList.add('hidden');
    if (isAssigningCustomer && assignResult?.canUndo && (!otherFieldsChanged || status === 'pending')) {
      const assignedCode = assignResult?.order?.userCode || userCode;
      showToast(`Đã gắn đơn #${orderSn} cho ${assignedCode}!`, 'success', {
        durationMs: 6000,
        actionLabel: 'Hoàn tác',
        onAction: async () => {
          try {
            await apiFetch(`/api/admin/orders/${encodeURIComponent(id)}/revert-assignment`, {
              method: 'POST',
              body: '{}'
            });
            showToast(`Đã hoàn tác gắn khách cho đơn #${orderSn}!`, 'info');
            await loadAdminDashboard();
          } catch (revertErr) {
            showToast(revertErr.message || 'Không thể hoàn tác thao tác này.', 'error');
          }
        }
      });
    } else {
      showToast(`Đã lưu thay đổi cho đơn #${orderSn}!`);
    }
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// ================= CSV IMPORT & RECONCILIATION =================
let isCsvImporting = false;

function showCsvImportReport(message, errors = []) {
  let panel = document.getElementById('csvImportReport');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'csvImportReport';
    panel.className = 'panel';
    panel.setAttribute('role', 'status');
    panel.setAttribute('aria-live', 'polite');
    const input = document.getElementById('admCsvInput');
    const anchor = input?.closest('details') || input?.closest('.admin-toolbar-actions');
    if (!anchor) return;
    anchor.after(panel);
  }
  panel.replaceChildren();
  const summary = document.createElement('p');
  summary.textContent = message;
  panel.append(summary);
  if (errors.length) {
    const details = document.createElement('details');
    const title = document.createElement('summary');
    title.textContent = `Xem ${errors.length} lỗi đối soát`;
    details.append(title);
    const list = document.createElement('ul');
    for (const error of errors) {
      const item = document.createElement('li');
      item.textContent = String(error);
      list.append(item);
    }
    details.append(list);
    panel.append(details);
  }
}

async function processAdminCsvImportText(text, filename = '', triggerEl = null) {
  if (isCsvImporting) {
    showToast('Đang nhập dữ liệu đối soát. Vui lòng chờ hoàn tất.');
    return false;
  }

  const MAX_CSV_CHARS = 2 * 1024 * 1024;
  if (String(text || '').length > MAX_CSV_CHARS) {
    showToast('Kích thước dữ liệu CSV vượt quá giới hạn 2MB.');
    return false;
  }

  const csvFileInput = document.getElementById('admCsvInput');
  let totalImported = 0;
  let confirmedRows = 0;
  let totalRows = 0;
  let activeBatchSize = 0;
  let phase = 'read';
  const allChunkErrors = [];
  let succeeded = false;
  try {
    isCsvImporting = true;
    if (csvFileInput) csvFileInput.disabled = true;
    if (triggerEl && triggerEl !== csvFileInput) triggerEl.disabled = true;
    await ensureAdminAssetsLoaded();
    const { rows, totalEstComm, duplicateRows, sourceRows, multiItemOrders, totalSubItems } = window.CashbackCsv.parse(text, filename);

    if (rows.length === 0) {
      showToast('Không tìm thấy dòng dữ liệu đơn hàng hợp lệ nào trong file CSV.');
      return false;
    }

    const tiktokCount = rows.filter((r) => r.platform === 'tiktok').length;
    const shopeeCount = rows.length - tiktokCount;
    const platSummary =
      tiktokCount > 0 && shopeeCount > 0
        ? `Shopee: ${shopeeCount} · TikTok: ${tiktokCount}`
        : tiktokCount > 0
        ? `TikTok / AccessTrade (${tiktokCount})`
        : `Shopee (${shopeeCount})`;
    const multiLine = multiItemOrders > 0
      ? `\n• Đơn nhiều sản phẩm: ${multiItemOrders} đơn (${totalSubItems} sản phẩm con)`
      : '';

    const confirmMsg = `• Số đơn hợp lệ: ${rows.length} (${platSummary})${multiLine}\n• Số dòng nguồn: ${sourceRows}\n• Số dòng cùng đơn đã gộp: ${duplicateRows}\n• Tổng hoa hồng ước tính: ${fmtVnd(
      totalEstComm
    )}\n\nBạn có muốn tiếp tục nhập và cập nhật ví khách hàng không?`;
    const confirmed = await askUserConfirm(confirmMsg, 'Xác Nhận Nhập CSV Đối Soát');
    if (!confirmed) return false;
    totalRows = rows.length;
    phase = 'import';

    // Batch requests with BOTH row cap (500) and UTF-8 byte budget (160KB < server 200KB limit) to prevent 413 on long Vietnamese titles
    const MAX_ROWS_PER_CHUNK = 500;
    const MAX_CHUNK_BYTES = 160 * 1024;
    const utf8ByteLen = (str) =>
      typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(str).length : new Blob([str]).size;
    const chunks = [];
    let curChunk = [];
    let curBytes = 16; // {"rows":[]}
    for (const row of rows) {
      const rowBytes = utf8ByteLen(JSON.stringify(row)) + 1;
      if (curChunk.length > 0 && (curChunk.length >= MAX_ROWS_PER_CHUNK || curBytes + rowBytes > MAX_CHUNK_BYTES)) {
        chunks.push(curChunk);
        curChunk = [];
        curBytes = 16;
      }
      curChunk.push(row);
      curBytes += rowBytes;
    }
    if (curChunk.length > 0) chunks.push(curChunk);

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx];
      if (chunk.length === 0) continue;
      activeBatchSize = chunk.length;
      showCsvImportReport(`Đang xử lý lô ${idx + 1}/${chunks.length}. Đã xác nhận nhập ${totalImported}/${totalRows} đơn.`, allChunkErrors);
      const res = await apiFetch('/api/admin/import-orders', {
        method: 'POST',
        body: JSON.stringify({ rows: chunk })
      });
      if (!Number.isInteger(res?.importedCount) || res.importedCount < 0 || res.importedCount > chunk.length ||
          !Array.isArray(res.errors) || res.importedCount + res.errors.length !== chunk.length) {
        throw new Error('Phản hồi nhập CSV không đầy đủ; chưa thể xác nhận kết quả lô hiện tại.');
      }
      totalImported += res.importedCount;
      confirmedRows += chunk.length;
      activeBatchSize = 0;
      if (Array.isArray(res?.errors) && res.errors.length > 0) {
        allChunkErrors.push(...res.errors);
      }
    }

    phase = 'refresh';
    succeeded = totalImported > 0;
    showCsvImportReport(`Đã xử lý ${confirmedRows}/${totalRows} đơn: ${totalImported} đơn được server xác nhận nhập, ${allChunkErrors.length} lỗi đối soát.`, allChunkErrors);

    if (totalImported === 0) {
      const errDetail = allChunkErrors.length ? `: ${allChunkErrors[0]}` : '';
      showToast(`Không có đơn hàng nào được nhập thành công${errDetail}.`);
    } else if (allChunkErrors.length > 0) {
      showToast(`Đã nhập ${totalImported} đơn hàng (${allChunkErrors.length} lỗi: ${allChunkErrors[0]}).`);
      await loadAdminDashboard();
    } else {
      showToast(`Đã nhập & đối soát thành công ${totalImported} đơn hàng!`);
      await loadAdminDashboard();
    }
    return succeeded;
  } catch (err) {
    let message;
    if (phase === 'read') message = `Không thể đọc hoặc kiểm tra CSV: ${err.message}`;
    else if (phase === 'refresh') message = `Server đã xác nhận nhập ${totalImported} đơn, nhưng chưa tải lại được danh sách. Hãy tải lại trang. ${err.message}`;
    else message = `Nhập CSV bị gián đoạn. Đã xác nhận nhập ${totalImported} đơn; ${allChunkErrors.length} lỗi đối soát; ${activeBatchSize} đơn ở lô hiện tại chưa rõ kết quả; ${Math.max(0, totalRows - confirmedRows - activeBatchSize)} đơn chưa gửi. Giữ nguyên nội dung và tên file rồi chọn lại để đối soát; không coi lô mất phản hồi là đã thất bại. ${err.message}`;
    showCsvImportReport(message, allChunkErrors);
    showToast(phase === 'import' ? 'Nhập CSV bị gián đoạn. Xem chi tiết trong bảng kết quả nhập.' : message);
    return false;
  } finally {
    isCsvImporting = false;
    if (csvFileInput) csvFileInput.disabled = false;
    if (triggerEl && triggerEl !== csvFileInput) triggerEl.disabled = false;
  }
}

on('admCsvInput', 'change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const MAX_CSV_SIZE = 2 * 1024 * 1024; // Enforce 2MB client-side limit
  if (file.size > MAX_CSV_SIZE) {
    showToast('Kích thước file CSV vượt quá giới hạn 2MB.');
    e.target.value = '';
    return;
  }
  try {
    const text = await file.text();
    await processAdminCsvImportText(text, file.name, e.target);
  } finally {
    e.target.value = '';
  }
});

on('admPasteCsvBtn', 'click', async (e) => {
  const textarea = document.getElementById('admPasteCsvInput');
  const text = String(textarea?.value || '').trim();
  if (!text) {
    showToast('Vui lòng dán nội dung CSV hoặc bảng chuyển đổi (bao gồm dòng tiêu đề).');
    textarea?.focus();
    return;
  }
  const ok = await processAdminCsvImportText(text, 'pasted_conversions.tsv', e.currentTarget);
  if (ok && textarea) {
    textarea.value = '';
  }
});

// ==================== PWA INSTALL & HOME SCREEN CONTROLLER ====================
let deferredInstallPrompt = null;
const pwaInstallBanner = document.getElementById('pwaInstallBanner');
const pwaBannerDesc = document.getElementById('pwaBannerDesc');
const pwaInstallBtn = document.getElementById('pwaInstallBtn');
const pwaDismissBtn = document.getElementById('pwaDismissBtn');
const pwaGuideModal = document.getElementById('pwaGuideModal');
const pwaGuideContent = document.getElementById('pwaGuideContent');

// Register Service Worker if supported + show update banner when a new version is waiting
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    let pendingWorker = null;
    let reloadingForUpdate = false;
    let updateDismissed = false;
    let userRequestedSwUpdate = false;

    const showUpdateBanner = (worker) => {
      pendingWorker = worker || pendingWorker;
      if (updateDismissed) return;
      const banner = document.getElementById('pwaUpdateBanner');
      const reloadBtn = document.getElementById('pwaReloadUpdateBtn');
      const dismissBtn = document.getElementById('pwaDismissUpdateBtn');
      if (!banner) return;
      banner.classList.remove('hidden');
      if (reloadBtn && !reloadBtn.dataset.bound) {
        reloadBtn.dataset.bound = '1';
        reloadBtn.addEventListener('click', () => {
          userRequestedSwUpdate = true;
          reloadBtn.disabled = true;
          reloadBtn.textContent = 'Đang cập nhật...';
          try { pendingWorker?.postMessage?.({ type: 'SKIP_WAITING' }); } catch {}
          setTimeout(() => {
            if (!reloadingForUpdate) {
              reloadingForUpdate = true;
              window.location.reload();
            }
          }, 700);
        });
      }
      if (dismissBtn && !dismissBtn.dataset.bound) {
        dismissBtn.dataset.bound = '1';
        dismissBtn.addEventListener('click', () => {
          updateDismissed = true;
          banner.classList.add('hidden');
        });
      }
      if (!banner.dataset.backdropBound) {
        banner.dataset.backdropBound = '1';
        banner.addEventListener('click', (e) => {
          if (e.target === banner) {
            updateDismissed = true;
            banner.classList.add('hidden');
          }
        });
      }
    };

    let hadController = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController) {
        hadController = true;
        return;
      }
      // Only auto-reload the tab where the user explicitly clicked Update;
      // background tabs keep their unsaved forms and show a non-intrusive notice.
      if (userRequestedSwUpdate && !reloadingForUpdate) {
        reloadingForUpdate = true;
        window.location.reload();
      } else if (!reloadingForUpdate) {
        showToast('Phiên bản mới đã sẵn sàng. Hãy tải lại trang khi hoàn tất thao tác.', 'info');
      }
    });

    navigator.serviceWorker.register('/sw.js').then((reg) => {
      if (reg.waiting && navigator.serviceWorker.controller) {
        showUpdateBanner(reg.waiting);
      }
      reg.addEventListener('updatefound', () => {
        const nextWorker = reg.installing;
        if (!nextWorker) return;
        nextWorker.addEventListener('statechange', () => {
          if (nextWorker.state === 'installed' && navigator.serviceWorker.controller) {
            showUpdateBanner(nextWorker);
          }
        });
      });
      reg.update().catch(() => {});
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          reg.update().catch(() => {});
        }
      });
    }).catch(() => {});
  });
}

function isPwaStandalone() {
  return (
    (typeof window.matchMedia === 'function' &&
      (window.matchMedia('(display-mode: standalone)').matches ||
        window.matchMedia('(display-mode: fullscreen)').matches)) ||
    window.navigator.standalone === true ||
    (document.referrer || '').includes('android-app://')
  );
}

function isIosDevice() {
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const isIosUa = /iphone|ipad|ipod/i.test(ua);
  const isIpadOs = (platform === 'MacIntel' || /Macintosh/i.test(ua)) && navigator.maxTouchPoints > 1;
  return (isIosUa || isIpadOs) && !window.MSStream;
}

function getIosInstallContext() {
  const ua = navigator.userAgent || '';
  const isIos = isIosDevice();
  const isAndroid = /Android/i.test(ua);
  const standalone = isPwaStandalone();

  if (!isIos) {
    return { isIos: false, isAndroid, standalone, browser: isAndroid ? 'android' : 'desktop' };
  }

  if (/\bZalo\b/i.test(ua)) {
    return { isIos: true, isAndroid: false, standalone, browser: 'zalo' };
  }
  if (/\b(FBAN|FBAV|FB_IAB|FBIOS|Messenger|FBMD)\b/i.test(ua)) {
    return { isIos: true, isAndroid: false, standalone, browser: 'facebook' };
  }
  if (/\b(Instagram|Line|MicroMessenger|BytedanceWebview|musical_ly|TikTok|Twitter|Snapchat)\b/i.test(ua)) {
    return { isIos: true, isAndroid: false, standalone, browser: 'other_inapp' };
  }
  if (/\b(CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|GSA)\b/i.test(ua)) {
    return { isIos: true, isAndroid: false, standalone, browser: 'ios_other_browser' };
  }
  if (/AppleWebKit/i.test(ua) && /Safari/i.test(ua)) {
    return { isIos: true, isAndroid: false, standalone, browser: 'safari' };
  }
  return { isIos: true, isAndroid: false, standalone, browser: 'unknown_ios' };
}

const IOS_A2HS_STORAGE_KEY = 'hts_ios_a2hs_state';
const IOS_A2HS_COOLDOWN_MS = 7 * 86400 * 1000;
let iosA2hsShownThisSession = false;

const IOS_A2HS_ICONS = {
  share: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>',
  shareSm: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/></svg>',
  plusSquare: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
  plusSquareSm: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="4"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>',
  dots: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2.2"/><circle cx="12" cy="12" r="2.2"/><circle cx="19" cy="12" r="2.2"/></svg>',
  compass: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
  arrowRight: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>'
};

function readIosA2hsState() {
  try {
    const raw = safeStorage.get(IOS_A2HS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function saveIosA2hsDismissed(browser) {
  try {
    const prev = readIosA2hsState() || {};
    safeStorage.set(
      IOS_A2HS_STORAGE_KEY,
      JSON.stringify({
        dismissedAt: Date.now(),
        browser: browser || 'safari',
        dismissCount: Number(prev.dismissCount || 0) + 1
      })
    );
  } catch {}
}

function shouldAutoShowIosA2hs() {
  const ctx = getIosInstallContext();
  if (!ctx.isIos || ctx.standalone) return false;
  if (ctx.browser === 'unknown_ios') return false;
  if (iosA2hsShownThisSession) return false;

  // Do not interrupt active modals or update banner
  const busyIds = ['pwaUpdateBanner', 'authModal', 'confirmActionModal', 'pwaGuideModal'];
  if (busyIds.some((id) => {
    const el = document.getElementById(id);
    return el && !el.classList.contains('hidden');
  })) {
    return false;
  }

  const saved = readIosA2hsState();
  if (saved && saved.dismissedAt) {
    // If user dismissed in Zalo/Facebook and then switched to Safari, show the Safari guide!
    const switchedToSafari = saved.browser !== 'safari' && ctx.browser === 'safari';
    if (!switchedToSafari && Date.now() - Number(saved.dismissedAt) < IOS_A2HS_COOLDOWN_MS) {
      return false;
    }
  }
  return true;
}

function renderIosA2hsSheet(ctx) {
  const sheet = document.getElementById('iosA2hsSheet');
  const titleEl = document.getElementById('iosA2hsTitle');
  const subEl = document.getElementById('iosA2hsSubtitle');
  const bodyEl = document.getElementById('iosA2hsBody');
  if (!sheet || !titleEl || !subEl || !bodyEl) return;

  if (ctx.browser === 'safari') {
    titleEl.textContent = 'Cài LiLa lên màn hình chính';
    subEl.textContent = 'Trải nghiệm LiLa nhanh chóng như một ứng dụng thực thụ!';
    bodyEl.innerHTML = `
      <div class="ios-a2hs-visual" aria-hidden="true">
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill is-pulse">${IOS_A2HS_ICONS.share}</span>
          <span>1. Chia sẻ</span>
        </div>
        <span class="ios-a2hs-arrow">${IOS_A2HS_ICONS.arrowRight}</span>
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill is-brand">${IOS_A2HS_ICONS.plusSquare}</span>
          <span>2. Thêm vào MH chính</span>
        </div>
      </div>
      <div class="ios-a2hs-steps">
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">1</span>
          <div>Nhấn nút <span class="ios-a2hs-inline-chip">${IOS_A2HS_ICONS.shareSm} Chia sẻ</span> trên thanh công cụ Safari.</div>
        </div>
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">2</span>
          <div>Cuộn xuống chọn <span class="ios-a2hs-inline-chip">${IOS_A2HS_ICONS.plusSquareSm} Thêm vào MH chính</span>, sau đó nhấn <strong>Thêm</strong>.</div>
        </div>
      </div>
      <div class="ios-a2hs-note">Vị trí nút Chia sẻ có thể nằm ở thanh dưới hoặc trên cùng tùy cài đặt Safari của bạn.</div>
      <div class="ios-a2hs-footer">
        <button type="button" class="btn btn-primary" id="iosA2hsAckBtn">Đã hiểu</button>
      </div>
    `;
  } else if (ctx.browser === 'zalo' || ctx.browser === 'facebook') {
    const appName = ctx.browser === 'zalo' ? 'Zalo' : 'Facebook';
    titleEl.textContent = 'Mở LiLa bằng Safari để cài đặt';
    subEl.textContent = `Trình duyệt trong ${appName} chưa hỗ trợ thêm trực tiếp ra màn hình chính.`;
    bodyEl.innerHTML = `
      <div class="ios-a2hs-visual is-inapp" aria-hidden="true">
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill is-dark is-pulse">${IOS_A2HS_ICONS.dots}</span>
          <span>1. Menu góc</span>
        </div>
        <span class="ios-a2hs-arrow">${IOS_A2HS_ICONS.arrowRight}</span>
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill">${IOS_A2HS_ICONS.compass}</span>
          <span>2. Mở bằng Safari</span>
        </div>
      </div>
      <div class="ios-a2hs-steps">
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">1</span>
          <div>Nhấn nút menu <strong>•••</strong> ở góc trình duyệt ${appName}.</div>
        </div>
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">2</span>
          <div>Chọn <strong>Mở bằng Safari</strong> (hoặc Mở bằng trình duyệt ngoài).</div>
        </div>
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">3</span>
          <div>Sau khi mở bằng Safari, nhấn <strong>Chia sẻ</strong> → <strong>Thêm vào MH chính</strong>.</div>
        </div>
      </div>
      <div class="ios-a2hs-footer">
        <button type="button" class="btn btn-outline" id="iosA2hsCopyUrlBtn">Sao chép link</button>
        <button type="button" class="btn btn-primary" id="iosA2hsAckBtn">Đã hiểu</button>
      </div>
    `;
  } else {
    titleEl.textContent = 'Mở LiLa bằng Safari để cài đặt';
    subEl.textContent = 'Dùng trình duyệt Safari mặc định trên iPhone/iPad để ghim LiLa ra màn hình chính.';
    bodyEl.innerHTML = `
      <div class="ios-a2hs-visual is-inapp" aria-hidden="true">
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill is-pulse">${IOS_A2HS_ICONS.compass}</span>
          <span>1. Mở Safari</span>
        </div>
        <span class="ios-a2hs-arrow">${IOS_A2HS_ICONS.arrowRight}</span>
        <div class="ios-a2hs-tile">
          <span class="ios-a2hs-icon-pill is-brand">${IOS_A2HS_ICONS.plusSquare}</span>
          <span>2. Thêm vào MH chính</span>
        </div>
      </div>
      <div class="ios-a2hs-steps">
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">1</span>
          <div>Mở trang LiLa bằng trình duyệt <strong>Safari</strong> trên thiết bị của bạn.</div>
        </div>
        <div class="ios-a2hs-step">
          <span class="ios-a2hs-step-num">2</span>
          <div>Nhấn nút <strong>Chia sẻ</strong> trên Safari và chọn <strong>Thêm vào MH chính</strong>.</div>
        </div>
      </div>
      <div class="ios-a2hs-footer">
        <button type="button" class="btn btn-outline" id="iosA2hsCopyUrlBtn">Sao chép link</button>
        <button type="button" class="btn btn-primary" id="iosA2hsAckBtn">Đã hiểu</button>
      </div>
    `;
  }
}

function showIosA2hsSheet({ manual = false } = {}) {
  const ctx = getIosInstallContext();
  if (ctx.standalone) {
    if (manual) showToast('LiLa đã được cài đặt trên màn hình chính của bạn!');
    return;
  }
  if (!ctx.isIos) return;
  if (!manual && !shouldAutoShowIosA2hs()) return;

  const sheet = document.getElementById('iosA2hsSheet');
  if (!sheet) return;
  renderIosA2hsSheet(ctx);
  sheet.classList.remove('hidden');
  iosA2hsShownThisSession = true;
}

function hideIosA2hsSheet(rememberDismiss = false) {
  const sheet = document.getElementById('iosA2hsSheet');
  if (!sheet) return;
  sheet.classList.add('hidden');
  if (rememberDismiss) {
    const ctx = getIosInstallContext();
    saveIosA2hsDismissed(ctx.browser);
  }
}

function handleManualInstallGuideTrigger() {
  const ctx = getIosInstallContext();
  if (ctx.standalone) {
    showToast('LiLa đã được cài đặt trên màn hình chính của bạn!');
    return;
  }
  if (ctx.isIos) {
    showIosA2hsSheet({ manual: true });
    return;
  }
  if (deferredInstallPrompt) {
    deferredInstallPrompt.prompt();
    deferredInstallPrompt.userChoice
      .then((choice) => {
        if (choice && choice.outcome === 'accepted') {
          hidePwaBanner();
          showToast('Đang cài đặt LiLa ra màn hình chính...');
        }
      })
      .catch(() => openPwaGuideModal('android'))
      .finally(() => {
        deferredInstallPrompt = null;
      });
    return;
  }
  openPwaGuideModal('android');
}

function showPwaBanner() {
  if (isPwaStandalone()) return;
  // iOS uses the dedicated compact iOS Bottom Sheet instead of the Android banner
  if (isIosDevice()) {
    showIosA2hsSheet({ manual: false });
    return;
  }
  const dismissedTime = safeStorage.get('hts_pwa_dismissed');
  if (dismissedTime && Date.now() - Number(dismissedTime) < 2 * 86400 * 1000) {
    return;
  }
  if (!pwaInstallBanner) return;

  if (pwaBannerDesc) {
    pwaBannerDesc.textContent = 'Thêm LiLa ra màn hình chính để truy cập nhanh.';
  }

  pwaInstallBanner.classList.remove('hidden');
}

function hidePwaBanner() {
  pwaInstallBanner?.classList.add('hidden');
}

function openPwaGuideModal(type = 'ios') {
  if (!pwaGuideModal || !pwaGuideContent) return;

  if (type === 'ios') {
    pwaGuideContent.innerHTML = `
      <div class="pwa-step-item">
        <div class="pwa-step-num">1</div>
        <div class="pwa-step-text">
          Trên trình duyệt Safari của iPhone, nhấn nút <strong>Chia sẻ</strong> (biểu tượng hình vuông có mũi tên hướng lên <span class="pwa-guide-highlight inline-icon-badge">${UI_ICONS.shareIos}<span>Chia sẻ</span></span> ở thanh dưới cùng).
        </div>
      </div>
      <div class="pwa-step-item">
        <div class="pwa-step-num">2</div>
        <div class="pwa-step-text">
          Cuộn xuống dưới và chọn dòng <span class="pwa-guide-highlight inline-icon-badge">${UI_ICONS.plusSquare}<span>Thêm vào MH chính</span></span> (Add to Home Screen).
        </div>
      </div>
      <div class="pwa-step-item">
        <div class="pwa-step-num">3</div>
        <div class="pwa-step-text">
          Nhấn nút <strong>Thêm</strong> (Add) ở góc trên bên phải màn hình. Biểu tượng ứng dụng <strong>LiLa</strong> sẽ xuất hiện ngay trên màn hình chính của bạn!
        </div>
      </div>
    `;
  } else {
    pwaGuideContent.innerHTML = `
      <div class="pwa-step-item">
        <div class="pwa-step-num">1</div>
        <div class="pwa-step-text">
          Nhấn vào biểu tượng <strong>Menu 3 chấm (⋮)</strong> ở góc trên bên phải trình duyệt Chrome / Cốc Cốc / Samsung Internet.
        </div>
      </div>
      <div class="pwa-step-item">
        <div class="pwa-step-num">2</div>
        <div class="pwa-step-text">
          Chọn mục <span class="pwa-guide-highlight inline-icon-badge">${UI_ICONS.smartphone}<span>Cài đặt ứng dụng</span></span> hoặc <strong>Thêm vào màn hình chính</strong>.
        </div>
      </div>
      <div class="pwa-step-item">
        <div class="pwa-step-num">3</div>
        <div class="pwa-step-text">
          Nhấn <strong>Cài đặt</strong> để hoàn tất. Bạn có thể mở LiLa trực tiếp từ màn hình điện thoại bất cứ lúc nào!
        </div>
      </div>
    `;
  }

  pwaGuideModal.classList.remove('hidden');
}

function closePwaGuideModal() {
  pwaGuideModal?.classList.add('hidden');
}

// Listen for browser install prompt (Chrome / Edge / Samsung Internet / Android)
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  showPwaBanner();
});

if (pwaInstallBtn) {
  pwaInstallBtn.addEventListener('click', async () => {
    if (deferredInstallPrompt) {
      try {
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice && choice.outcome === 'accepted') {
          hidePwaBanner();
          showToast('Đang cài đặt LiLa ra màn hình chính...');
        }
      } catch (err) {
        openPwaGuideModal(isIosDevice() ? 'ios' : 'android');
      } finally {
        deferredInstallPrompt = null;
      }
    } else if (isIosDevice()) {
      openPwaGuideModal('ios');
    } else {
      openPwaGuideModal('android');
    }
  });
}

if (pwaDismissBtn) {
  pwaDismissBtn.addEventListener('click', () => {
    safeStorage.set('hts_pwa_dismissed', String(Date.now()));
    hidePwaBanner();
  });
}

on('closePwaGuideBtn', 'click', closePwaGuideModal);
on('ackPwaGuideBtn', 'click', closePwaGuideModal);
on('iosA2hsCloseBtn', 'click', () => hideIosA2hsSheet(true));

document.addEventListener('click', (e) => {
  if (e.target.closest('#iosA2hsAckBtn')) {
    hideIosA2hsSheet(true);
    return;
  }
  if (e.target.closest('#iosA2hsCopyUrlBtn')) {
    copyText(window.location.origin + '/', 'Đã sao chép link LiLa! Hãy mở Safari và dán vào thanh địa chỉ.');
    return;
  }
  if (e.target.closest('[data-open-install-guide]')) {
    handleManualInstallGuideTrigger();
  }
});

// Swipe-down-to-close on iOS A2HS sheet
(function bindIosA2hsSwipeClose() {
  const sheet = document.getElementById('iosA2hsSheet');
  const card = sheet?.querySelector('.ios-a2hs-card');
  if (!sheet || !card) return;
  let startY = 0;
  let dragging = false;
  card.addEventListener('touchstart', (e) => {
    if (card.scrollTop > 0 || sheet.classList.contains('hidden')) return;
    startY = e.touches[0].clientY;
    dragging = true;
  }, { passive: true });
  card.addEventListener('touchend', (e) => {
    if (!dragging) return;
    dragging = false;
    const dy = (e.changedTouches?.[0]?.clientY || startY) - startY;
    if (dy > 60) hideIosA2hsSheet(true);
  }, { passive: true });
})();

// Auto-trigger banner after initial page load only on iOS or when Android install prompt is available
setTimeout(() => {
  if (isIosDevice()) {
    showIosA2hsSheet({ manual: false });
  } else if (deferredInstallPrompt) {
    showPwaBanner();
  }
}, 2200);

// ================= BOOTSTRAP INITIALIZATION =================
const PASSWORD_EYE_SVG = '<svg class="svg-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const PASSWORD_EYE_OFF_SVG = '<svg class="svg-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/><path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/><path d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';

function syncPasswordToggleUi(input) {
  if (!input || !input.parentElement) return;
  const btn = input.parentElement.querySelector('.btn-toggle-password');
  if (!btn) return;
  const isVisible = input.type === 'text';
  btn.setAttribute('aria-pressed', isVisible ? 'true' : 'false');
  btn.setAttribute('aria-label', isVisible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
  btn.title = isVisible ? 'Ẩn mật khẩu' : 'Hiện mật khẩu';
  btn.innerHTML = isVisible ? PASSWORD_EYE_OFF_SVG : PASSWORD_EYE_SVG;
}

function resetPasswordVisibility(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return;
  container.querySelectorAll('.password-field-wrap input').forEach((input) => {
    if (input.type === 'text') {
      input.type = 'password';
      syncPasswordToggleUi(input);
    }
  });
}

function initPasswordVisibilityToggles() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('input[type="password"]').forEach((input) => {
    if (input.dataset.pwdToggleReady === '1') return;
    input.dataset.pwdToggleReady = '1';
    const parent = input.parentElement;
    if (!parent) return;

    const wrap = document.createElement('div');
    wrap.className = 'password-field-wrap';
    parent.insertBefore(wrap, input);
    wrap.appendChild(input);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn-toggle-password';
    toggleBtn.setAttribute('aria-label', 'Hiện mật khẩu');
    toggleBtn.setAttribute('aria-pressed', 'false');
    toggleBtn.title = 'Hiện mật khẩu';
    toggleBtn.innerHTML = PASSWORD_EYE_SVG;

    toggleBtn.addEventListener('click', () => {
      const nextType = input.type === 'password' ? 'text' : 'password';
      input.type = nextType;
      syncPasswordToggleUi(input);
      input.focus({ preventScroll: true });
    });

    wrap.appendChild(toggleBtn);
  });

  document.addEventListener('submit', (e) => {
    if (e.target && typeof e.target.querySelectorAll === 'function') {
      resetPasswordVisibility(e.target);
    }
  });
}

async function initBoot() {
  initPasswordVisibilityToggles();
  syncAuthUi();
  try {
    const qs = new URLSearchParams(window.location.search || '');
    if (qs.get('link_expired') === '1') {
      showToast('Liên kết rút gọn đã hết hạn (sau 30 ngày). Hãy dán lại link sản phẩm để tạo link hoàn tiền mới nhé!');
      qs.delete('link_expired');
      const cleanQuery = qs.toString();
      const nextUrl = `${window.location.pathname}${cleanQuery ? `?${cleanQuery}` : ''}${window.location.hash || ''}`;
      window.history.replaceState({}, '', nextUrl);
    }
  } catch (_) {}
  // Font download must not block the first paint or application scripts.
  const font = document.getElementById('webFont');
  if (font) {
    const enableFont = () => { font.media = 'all'; };
    if (font.sheet) enableFont();
    else font.addEventListener('load', enableFont, { once: true });
  }

  // Show the requested screen immediately; refresh authoritative data in parallel.
  const initialHash = window.location.hash.replace('#', '');
  if (['home', 'wallet', 'admin', 'guide', 'faq', 'terms', 'leaderboard'].includes(initialHash) || ['orders', 'account'].includes(initialHash)) {
    switchView(initialHash, false, { skipReload: true });
  }
  const hasExpectedSession = Boolean(
    authToken || (window.LilaSession && typeof window.LilaSession.isSessionExpected === 'function' && window.LilaSession.isSessionExpected())
  );
  const userReady = authToken
    ? loadUserDashboard()
    : hasExpectedSession
      ? refreshAuthSession().then((restored) => (restored ? loadUserDashboard() : null))
      : Promise.resolve(null);
  const adminReady = userReady.then(() => {
    if (document.getElementById('view-admin')?.classList.contains('active')) {
      if (authToken && currentUser?.role === 'admin') return loadAdminDashboard();
      switchView('home', false);
    }
  });
  await Promise.all([initPublicConfig(), adminReady]);
}

// ================= MOBILE VISUAL VIEWPORT & VIRTUAL KEYBOARD MANAGER =================
function initMobileViewportManager() {
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.documentElement) return;
  const root = document.documentElement;
  const vv = window.visualViewport;
  let rafId = 0;
  let lastWidth = Math.round(vv ? vv.width : window.innerWidth);
  let baselineHeight = Math.round(vv ? vv.height : window.innerHeight);

  const isEditable = (el) => {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      return !['checkbox', 'radio', 'hidden', 'button', 'submit', 'reset', 'file'].includes(t);
    }
    return Boolean(el.isContentEditable);
  };

  const sync = () => {
    rafId = 0;
    const width = Math.round(vv ? vv.width : window.innerWidth);
    const height = Math.round(vv ? vv.height : window.innerHeight);
    const offsetTop = Math.max(0, Math.round(vv ? vv.offsetTop : 0));
    const isMobile = width <= 640;

    if (!isMobile) {
      root.classList.remove('kb-open');
      root.style.removeProperty('--vvh');
      root.style.removeProperty('--vv-top');
      root.style.removeProperty('--kb-height');
      return;
    }

    // Reset baseline height on orientation change
    if (Math.abs(width - lastWidth) > 80) {
      lastWidth = width;
      baselineHeight = Math.max(height, window.innerHeight);
    }

    const active = document.activeElement;
    if (!isEditable(active)) {
      baselineHeight = Math.max(baselineHeight, height, window.innerHeight);
    } else if (height > baselineHeight) {
      baselineHeight = height;
    }

    const kbDelta = Math.max(0, Math.max(baselineHeight, window.innerHeight) - height - offsetTop);
    const kbOpen = kbDelta > 110 || (isEditable(active) && baselineHeight - height > 110);

    root.style.setProperty('--vvh', `${height}px`);
    root.style.setProperty('--vv-top', `${offsetTop}px`);
    root.style.setProperty('--kb-height', `${kbDelta}px`);
    root.classList.toggle('kb-open', kbOpen);

    if (kbOpen && isEditable(active) && active.closest?.('.modal-box')) {
      active.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }
  };

  const scheduleSync = () => {
    if (!rafId) rafId = window.requestAnimationFrame(sync);
  };

  if (vv) {
    vv.addEventListener('resize', scheduleSync, { passive: true });
    vv.addEventListener('scroll', scheduleSync, { passive: true });
  }
  window.addEventListener('resize', scheduleSync, { passive: true });
  window.addEventListener('orientationchange', () => {
    setTimeout(scheduleSync, 120);
  }, { passive: true });

  document.addEventListener('focusin', (e) => {
    if (!isEditable(e.target)) return;
    scheduleSync();
    if (e.target.closest?.('.modal-box')) {
      setTimeout(() => {
        scheduleSync();
        if (document.activeElement === e.target) {
          e.target.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        }
      }, 220);
    }
  });

  document.addEventListener('focusout', () => {
    setTimeout(scheduleSync, 140);
  });

  sync();
}

initMobileViewportManager();

function syncShibaToggleButton() {
  const btn = document.getElementById('toggleShibaCompanionBtn');
  const label = document.getElementById('toggleShibaCompanionLabel');
  if (!btn || !label) return;
  const mode = window.LilaShiba?.getMode?.() || 'active';
  const isHidden = mode === 'hidden';
  btn.setAttribute('aria-pressed', isHidden ? 'false' : 'true');
  label.textContent = isHidden
    ? 'Đang ẩn'
    : mode === 'sleep'
      ? 'Đang ngủ'
      : 'Đang bật';
}

on('toggleShibaCompanionBtn', 'click', () => {
  if (!window.LilaShiba) return;
  const mode = window.LilaShiba.getMode();
  if (mode === 'hidden') {
    window.LilaShiba.show();
    showToast('Đã gọi bé Shiba LiLa quay lại!');
  } else {
    window.LilaShiba.hide();
    showToast('Đã ẩn bé Shiba. Bạn có thể gọi lại bất cứ lúc nào tại mục Tôi.');
  }
  syncShibaToggleButton();
});

function syncLeaderboardPrivacyButton() {
  const btn = document.getElementById('toggleLeaderboardPrivacyBtn');
  const label = document.getElementById('toggleLeaderboardPrivacyLabel');
  if (btn && label) {
    const isHidden = Boolean(currentUser?.hideFromLeaderboard);
    btn.setAttribute('aria-pressed', isHidden ? 'false' : 'true');
    label.textContent = isHidden ? 'Đang ẩn để bảo mật' : 'Đang hiển thị công khai';
  }
  const anonBtn = document.getElementById('toggleLbAnonymousBtn');
  const anonLabel = document.getElementById('toggleLbAnonymousLabel');
  if (anonBtn && anonLabel) {
    const isAnon = Boolean(currentUser?.leaderboardAnonymous);
    anonBtn.setAttribute('aria-pressed', isAnon ? 'true' : 'false');
    anonLabel.textContent = isAnon ? 'Đang ẩn danh ("Người dùng ẩn danh")' : 'Hiện tên đầy đủ của bạn';
  }
  const amtBtn = document.getElementById('toggleLbHideAmountBtn');
  const amtLabel = document.getElementById('toggleLbHideAmountLabel');
  if (amtBtn && amtLabel) {
    const hideAmt = Boolean(currentUser?.leaderboardHideAmount);
    amtBtn.setAttribute('aria-pressed', hideAmt ? 'true' : 'false');
    amtLabel.textContent = hideAmt ? 'Đang che số tiền với người khác' : 'Đang hiển thị số tiền';
  }
  const celBtn = document.getElementById('toggleLbCelebrateBtn');
  const celLabel = document.getElementById('toggleLbCelebrateLabel');
  if (celBtn && celLabel) {
    const disabled = safeStorage.get('lila_lb_celebrate_disabled', localStorage) === '1';
    celBtn.setAttribute('aria-pressed', disabled ? 'false' : 'true');
    celLabel.textContent = disabled ? 'Đã tắt hiệu ứng lên hạng' : 'Đang bật pháo giấy & Shiba';
  }
  const ntfBtn = document.getElementById('toggleLbNotifyBtn');
  const ntfLabel = document.getElementById('toggleLbNotifyLabel');
  if (ntfBtn && ntfLabel) {
    const disabled = Boolean(currentUser?.lbNotifyDisabled);
    ntfBtn.setAttribute('aria-pressed', disabled ? 'false' : 'true');
    ntfLabel.textContent = disabled ? 'Đã tắt thông báo BXH' : 'Nhắc khi bị vượt hoặc sắp lên hạng';
  }
}

async function updateLeaderboardPrivacySettings(patch, toastMsg) {
  if (!authToken || !currentUser) return;
  const btns = [
    document.getElementById('toggleLeaderboardPrivacyBtn'),
    document.getElementById('toggleLbAnonymousBtn'),
    document.getElementById('toggleLbHideAmountBtn')
  ].filter(Boolean);
  btns.forEach((b) => { b.disabled = true; });
  try {
    const res = await apiFetch('/api/user/leaderboard-privacy', {
      method: 'POST',
      body: JSON.stringify(patch)
    });
    if (res?.user) {
      currentUser = { ...currentUser, ...res.user };
    } else {
      currentUser = { ...currentUser, ...patch };
    }
    syncLeaderboardPrivacyButton();
    if (toastMsg) showToast(toastMsg);
    if (typeof loadPublicLeaderboard === 'function') {
      loadPublicLeaderboard();
    }
  } catch (err) {
    showToast(err.message || 'Không thể cập nhật quyền riêng tư BXH.');
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

async function setLeaderboardPrivacy(hideFromLeaderboard) {
  const next = Boolean(hideFromLeaderboard);
  return updateLeaderboardPrivacySettings(
    { hideFromLeaderboard: next },
    next
      ? 'Đã ẩn thông tin của bạn khỏi Bảng xếp hạng công khai.'
      : 'Đã bật hiển thị tên của bạn trên Bảng xếp hạng!'
  );
}

on('toggleLeaderboardPrivacyBtn', 'click', () => {
  if (!authToken || !currentUser) return;
  setLeaderboardPrivacy(!Boolean(currentUser.hideFromLeaderboard));
});

on('toggleLbAnonymousBtn', 'click', () => {
  if (!authToken || !currentUser) return;
  const next = !Boolean(currentUser.leaderboardAnonymous);
  updateLeaderboardPrivacySettings(
    { leaderboardAnonymous: next },
    next
      ? 'Đã bật chế độ ẩn danh — bạn vẫn được tính hạng nhưng tên sẽ được ẩn với người khác.'
      : 'Đã tắt chế độ ẩn danh — hiển thị tên đầy đủ của bạn.'
  );
});

on('toggleLbHideAmountBtn', 'click', () => {
  if (!authToken || !currentUser) return;
  const next = !Boolean(currentUser.leaderboardHideAmount);
  updateLeaderboardPrivacySettings(
    { leaderboardHideAmount: next },
    next
      ? 'Đã ẩn số tiền cụ thể của bạn với người khác trên Bảng xếp hạng.'
      : 'Đã bật hiển thị số tiền của bạn trên Bảng xếp hạng.'
  );
});

on('toggleLbCelebrateBtn', 'click', () => {
  const wasDisabled = safeStorage.get('lila_lb_celebrate_disabled', localStorage) === '1';
  const nextDisabled = !wasDisabled;
  safeStorage.set('lila_lb_celebrate_disabled', nextDisabled ? '1' : '0', localStorage);
  syncLeaderboardPrivacyButton();
  showToast(nextDisabled ? 'Đã tắt hiệu ứng chúc mừng lên hạng.' : 'Đã bật hiệu ứng pháo giấy & Shiba khi lên hạng!');
});

on('toggleLbNotifyBtn', 'click', () => {
  if (!authToken || !currentUser) return;
  const nextDisabled = !Boolean(currentUser.lbNotifyDisabled);
  updateLeaderboardPrivacySettings(
    { lbNotifyDisabled: nextDisabled },
    nextDisabled
      ? 'Đã tắt thông báo biến động Bảng xếp hạng.'
      : 'Đã bật thông báo khi bị vượt hạng hoặc sắp lên hạng!'
  );
});

let shibaAssetsLoaded = false;
function loadShibaCompanionAssets() {
  if (shibaAssetsLoaded) return;
  if (typeof window === 'undefined' || typeof document === 'undefined' || !document.head || typeof document.createElement !== 'function') {
    return;
  }
  shibaAssetsLoaded = true;
  if (!document.querySelector('link[href="/shibaCompanion.css?v=8"]')) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/shibaCompanion.css?v=8';
    document.head.appendChild(link);
  }
  if (!document.querySelector('script[src="/shibaCompanion.js?v=7"]')) {
    const script = document.createElement('script');
    script.src = '/shibaCompanion.js?v=7';
    script.defer = true;
    script.onload = () => syncShibaToggleButton();
    document.head.appendChild(script);
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('lila:shiba-mode-changed', syncShibaToggleButton);
  const scheduleShibaBoot = () => {
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(loadShibaCompanionAssets, { timeout: 600 });
    } else {
      setTimeout(loadShibaCompanionAssets, 250);
    }
  };
  if (typeof document !== 'undefined' && document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', scheduleShibaBoot, { once: true });
  } else {
    scheduleShibaBoot();
  }
}

on('logoutAllDevicesBtn', 'click', async () => {
  const confirmed = await askUserConfirm(
    'Đăng xuất khỏi tất cả điện thoại và trình duyệt đang đăng nhập tài khoản này?',
    'Đăng Xuất Mọi Thiết Bị'
  );
  if (!confirmed) return;
  try {
    await apiFetch('/api/auth/logout-all', { method: 'POST', body: '{}' });
    await clearSession({ skipLogoutApi: true });
    showToast('Đã đăng xuất khỏi tất cả thiết bị.');
  } catch (err) {
    showToast(err.message);
  }
});

// Global Escape key listener fallback (closes topmost modal without closing stacked base modals)
if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const confirmEl = document.getElementById('confirmActionModal');
      if (confirmEl && !confirmEl.classList.contains('hidden')) {
        return;
      }
      const modalIds = [
        'authModal',
        'userManageModal',
        'adminOrderDetailModal',
        'orderEditModal',
        'vietQrModal',
        'refQrModal',
        'pwaGuideModal'
      ];
      for (const mId of modalIds) {
        const el = document.getElementById(mId);
        if (el && !el.classList.contains('hidden')) {
          if (mId === 'userManageModal') {
            clearManageResetResult();
            resetPasswordVisibility(el);
          }
          el.classList.add('hidden');
        }
      }
    }
  });

  // Backdrop click on userManageModal also clears any active temporary-password countdown timer (LOW-11)
  document.getElementById('userManageModal')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      clearManageResetResult();
      resetPasswordVisibility(e.currentTarget);
      e.currentTarget.classList.add('hidden');
    }
  });

  // Global CSP-compliant image fallback handler (useCapture=true since <img> error does not bubble)
  document.addEventListener(
    'error',
    (e) => {
      const target = e.target;
      if (target && target.tagName === 'IMG') {
        if (target.id === 'refQrImg') {
          target.classList.add('hidden');
          if (!document.getElementById('refQrOfflineFallback')) {
            const box = document.createElement('div');
            box.id = 'refQrOfflineFallback';
            box.className = 'qr-offline-fallback';
            box.textContent =
              'Thiết bị chưa tải được ảnh QR lúc này. Bạn có thể sao chép trực tiếp Mã giới thiệu hoặc Link giới thiệu để gửi cho bạn bè.';
            target.after(box);
          }
          return;
        }
        const isPreviewThumb = target.classList.contains('ip-thumb');
        const isProductThumb = target.classList.contains('product-thumb');
        if (isPreviewThumb || isProductThumb) {
          const fallback = document.createElement('div');
          fallback.className = isPreviewThumb
            ? 'ip-thumb ip-thumb-fallback'
            : 'product-thumb product-thumb-fallback';
          fallback.setAttribute('aria-hidden', 'true');
          fallback.innerHTML = UI_ICONS.shoppingBagLg;
          target.replaceWith(fallback);
        }
      }
    },
    true
  );
}

if (typeof window !== 'undefined') {
  window.loadAdminSettings = loadAdminSettings;
  window.saveAdminSettings = saveAdminSettings;
  window.applyZaloWidget = applyZaloWidget;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    loadAdminSettings,
    saveAdminSettings,
    applyZaloWidget
  };
}

// ================= NOTIFICATION CENTER & CUSTOM USER CASHBACK RATE =================
let lastNotifSyncAt = 0;

function updateNotificationBadge(count) {
  const badge = document.getElementById('notifBadge');
  if (!badge) return;
  const n = Math.max(0, Number(count) || 0);
  if (n > 0) {
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.remove('hidden');
  } else {
    badge.textContent = '0';
    badge.classList.add('hidden');
  }
}

function formatRelativeTimeVi(isoStr) {
  const ts = new Date(isoStr).getTime();
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Vừa xong';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} phút trước`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} giờ trước`;
  return `${Math.floor(diffSec / 86400)} ngày trước`;
}

function renderNotificationsList(items = []) {
  const listEl = document.getElementById('notifList');
  if (!listEl) return;
  if (!Array.isArray(items) || items.length === 0) {
    listEl.innerHTML = '<div class="notif-empty">Chưa có thông báo nào.</div>';
    return;
  }
  listEl.innerHTML = items
    .map(
      (n) => `
      <div class="notif-item ${n.isRead ? '' : 'is-unread'}" data-notif-id="${escapeHtml(n.id)}" data-notif-view="${escapeHtml(n.metadata?.targetView || '')}" data-notif-tab="${escapeHtml(n.metadata?.lbTab || '')}">
        <span class="notif-item-dot" aria-hidden="true"></span>
        <div class="notif-item-body">
          <div class="notif-item-title">${escapeHtml(n.title)}</div>
          <div class="notif-item-msg">${escapeHtml(n.message)}</div>
          <div class="notif-item-time">${escapeHtml(formatRelativeTimeVi(n.createdAt))}</div>
        </div>
      </div>`
    )
    .join('');
}

async function fetchAndRenderNotifications() {
  const listEl = document.getElementById('notifList');
  if (listEl && !listEl.children.length) {
    listEl.innerHTML = '<div class="notif-empty">Đang tải thông báo...</div>';
  }
  try {
    const res = await apiFetch('/api/notifications?page=1&limit=20');
    lastNotifSyncAt = Date.now();
    updateNotificationBadge(res.unreadCount || 0);
    renderNotificationsList(res.items || []);
  } catch (err) {
    if (listEl) {
      listEl.innerHTML = `<div class="notif-empty">${escapeHtml(err.message)}</div>`;
    }
  }
}

function setNotifDrawerOpen(isOpen) {
  const dd = document.getElementById('notifDropdown');
  const backdrop = document.getElementById('notifBackdrop');
  const btn = document.getElementById('notifBellBtn');
  if (dd) dd.classList.toggle('hidden', !isOpen);
  if (backdrop) backdrop.classList.toggle('hidden', !isOpen);
  if (btn) btn.setAttribute('aria-expanded', String(Boolean(isOpen)));
}

on('notifBellBtn', 'click', async (e) => {
  e.stopPropagation();
  const dd = document.getElementById('notifDropdown');
  if (!dd) return;
  const willOpen = dd.classList.contains('hidden');
  setNotifDrawerOpen(willOpen);
  if (willOpen) {
    const listEl = document.getElementById('notifList');
    if (listEl) {
      listEl.innerHTML = '<div class="notif-skeleton"><div class="skeleton-line w-70"></div><div class="skeleton-line w-90"></div></div>'.repeat(3);
    }
    await fetchAndRenderNotifications();
  }
});

on('notifBackdrop', 'click', () => setNotifDrawerOpen(false));
on('notifCloseBtn', 'click', () => setNotifDrawerOpen(false));

on('notifMarkAllBtn', 'click', async (e) => {
  e.stopPropagation();
  try {
    const res = await apiFetch('/api/notifications/mark-read', {
      method: 'POST',
      body: JSON.stringify({ all: true })
    });
    updateNotificationBadge(res.unreadCount || 0);
    document.querySelectorAll('#notifList .notif-item.is-unread').forEach((el) => {
      el.classList.remove('is-unread');
    });
  } catch (err) {
    showToast(err.message);
  }
});

on('notifList', 'click', async (e) => {
  const item = e.target.closest('[data-notif-id]');
  if (!item) return;
  const id = item.getAttribute('data-notif-id');
  const targetView = item.getAttribute('data-notif-view');
  const lbTab = item.getAttribute('data-notif-tab');
  if (id && item.classList.contains('is-unread')) {
    item.classList.remove('is-unread');
    try {
      const res = await apiFetch('/api/notifications/mark-read', {
        method: 'POST',
        body: JSON.stringify({ id })
      });
      updateNotificationBadge(res.unreadCount || 0);
    } catch (_) {}
  }
  if (targetView === 'leaderboard') {
    setNotifDrawerOpen(false);
    if (lbTab === 'cashback' || lbTab === 'spend') {
      activeLeaderboardTab = lbTab;
    }
    if (typeof switchView === 'function') switchView('leaderboard');
  }
});

document.addEventListener('click', (e) => {
  const wrap = document.getElementById('notifBellWrap');
  const dd = document.getElementById('notifDropdown');
  if (dd && !dd.classList.contains('hidden') && !dd.contains(e.target) && (!wrap || !wrap.contains(e.target))) {
    setNotifDrawerOpen(false);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    const dd = document.getElementById('notifDropdown');
    if (dd && !dd.classList.contains('hidden')) {
      setNotifDrawerOpen(false);
    }
  }
});

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible' || !currentUser) return;
  if (Date.now() - lastNotifSyncAt < 60000) return;
  lastNotifSyncAt = Date.now();
  try {
    const res = await apiFetch('/api/notifications?page=1&limit=1');
    updateNotificationBadge(res.unreadCount || 0);
  } catch (_) {}
});

async function submitUserCustomCashbackRate(rateValue) {
  if (!currentManagingUser) return;
  const btn = document.getElementById('btnSaveCustomCashbackRate');
  const resetBtn = document.getElementById('btnResetCustomCashbackRate');
  if (btn) btn.disabled = true;
  if (resetBtn) resetBtn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({
        userId: currentManagingUser.id,
        action: 'set_cashback_rate',
        customCashbackPercent: rateValue
      })
    });
    currentManagingUser.customCashbackPercent = res.customCashbackPercent ?? null;
    if (res.personalBoost) {
      currentManagingUser.personalBoost = res.personalBoost;
    }
    const input = document.getElementById('manageCustomCashbackRate');
    if (input) {
      input.value =
        res.customCashbackPercent !== null && res.customCashbackPercent !== undefined
          ? String(res.customCashbackPercent)
          : '';
    }
    syncUserManageSummary(currentManagingUser);
    syncUserManagePersonalBoost(currentManagingUser, { populateInputs: false });
    showToast(res.message);
    await loadAdminUsersPage(adminUsersPage);
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
    if (resetBtn) {
      const hasCustom =
        currentManagingUser?.customCashbackPercent !== null &&
        currentManagingUser?.customCashbackPercent !== undefined &&
        currentManagingUser?.customCashbackPercent !== '';
      resetBtn.disabled = !hasCustom;
    }
  }
}

on('btnSaveCustomCashbackRate', 'click', async () => {
  const raw = document.getElementById('manageCustomCashbackRate')?.value?.trim() ?? '';
  if (raw === '') {
    await submitUserCustomCashbackRate(null);
    return;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    showToast('Vui lòng nhập % hoàn tiền hợp lệ (>= 0).');
    return;
  }
  await submitUserCustomCashbackRate(num);
});

on('btnResetCustomCashbackRate', 'click', async () => {
  await submitUserCustomCashbackRate(null);
});

let isSavingPersonalBoost = false;

function getManageBoostSummaryFallback(user) {
  const defaultRate = Number(currentAdminSettings?.cashbackPercent ?? 70);
  if (user && user.personalBoost && typeof user.personalBoost === 'object') {
    return user.personalBoost;
  }
  const hasCustom =
    user?.customCashbackPercent !== null &&
    user?.customCashbackPercent !== undefined &&
    user?.customCashbackPercent !== '';
  const customRate = hasCustom ? Number(user.customCashbackPercent) : null;
  return {
    featureEnabled: currentAdminSettings?.personalBoostFeatureEnabled !== false,
    status: 'not_configured',
    enabled: false,
    showBadge: false,
    configuredBoostPercent: null,
    appliedBoostPercent: 0,
    standardTierRate: defaultRate,
    customOverrideRate: customRate,
    displayRate: customRate !== null ? customRate : defaultRate,
    effectiveOrderRate: customRate !== null ? customRate : defaultRate,
    isCappedByMaxRate: false,
    isOverriddenByCustomRate: customRate !== null,
    maxOrders: null,
    usedOrders: 0,
    remainingOrders: null,
    overflowCount: 0,
    cycleId: null
  };
}

function validateManageBoostInputs() {
  const errEl = document.getElementById('manageBoostLiveValidation');
  const saveBtn = document.getElementById('btnSavePersonalBoost');
  const pctEl = document.getElementById('manageBoostPercent');
  const maxEl = document.getElementById('manageBoostMaxOrders');
  if (!errEl || !pctEl || !currentManagingUser) return true;

  const pb = getManageBoostSummaryFallback(currentManagingUser);
  const baseRate = Number(pb.standardTierRate ?? 70);
  const rawPct = pctEl.value.trim();
  const rawMax = maxEl ? maxEl.value.trim() : '';

  let errMsg = '';
  if (rawPct !== '') {
    const pct = Number(rawPct);
    const isKeepingGrandfathered =
      pb.configuredBoostPercent !== null &&
      pb.configuredBoostPercent !== undefined &&
      Math.round(pct * 100) === Math.round(Number(pb.configuredBoostPercent) * 100);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
      errMsg = 'Mức cộng thêm phải lớn hơn 0% và tối đa 100%.';
    } else if (Math.round((baseRate + pct) * 100) / 100 > 100 && !isKeepingGrandfathered) {
      const maxAllowed = Math.max(0, Math.round((100 - baseRate) * 100) / 100);
      errMsg = `Tổng tỷ lệ (${baseRate}% + ${pct}% = ${Math.round((baseRate + pct) * 100) / 100}%) vượt trần 100%. Tối đa cho hạng hiện tại là +${maxAllowed}%.`;
    }
  }
  if (!errMsg && rawMax !== '') {
    const m = Number(rawMax);
    if (!Number.isInteger(m) || m < 1 || m > 1000) {
      errMsg = 'Giới hạn N đơn phải là số nguyên từ 1 đến 1000 (hoặc để trống).';
    }
  }

  if (errMsg) {
    errEl.textContent = errMsg;
    errEl.classList.remove('hidden');
    if (saveBtn) saveBtn.disabled = true;
    return false;
  }
  errEl.textContent = '';
  errEl.classList.add('hidden');
  if (saveBtn) saveBtn.disabled = isSavingPersonalBoost;
  return true;
}

function syncUserManagePersonalBoost(user, { populateInputs = false } = {}) {
  const pb = getManageBoostSummaryFallback(user);
  const statusLabels = {
    not_configured: 'Chưa bật',
    disabled: 'Đã tắt',
    active: 'Đang áp dụng',
    exhausted: 'Đã hết lượt',
    overflow: 'Vượt lượt (Overflow)'
  };

  const headerPill = document.getElementById('manageBoostHeaderBadge');
  if (headerPill) {
    headerPill.textContent = statusLabels[pb.status] || 'Chưa bật';
    headerPill.classList.toggle('is-custom', pb.status === 'active');
  }

  const statusBox = document.getElementById('manageBoostStatusBox');
  if (statusBox) {
    statusBox.className = 'um-boost-status-box';
    if (pb.status === 'active') statusBox.classList.add('is-active');
    else if (pb.status === 'exhausted') statusBox.classList.add('is-exhausted');
    else if (pb.status === 'overflow') statusBox.classList.add('is-overflow');

    const fmtBoostDt = (iso) => {
      if (!iso) return '';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return '';
      return d.toLocaleString('vi-VN', {
        timeZone: 'Asia/Ho_Chi_Minh',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      });
    };
    const metaParts = [];
    if (pb.cycleId) metaParts.push(`Đợt: ${escapeHtml(String(pb.cycleId))}`);
    if (pb.startedAt) metaParts.push(`Bắt đầu: ${escapeHtml(fmtBoostDt(pb.startedAt))}`);
    if (pb.endedAt) metaParts.push(`Tắt lúc: ${escapeHtml(fmtBoostDt(pb.endedAt))}`);
    const metaLineHtml = metaParts.length ? `<div class="um-boost-meta-line">${metaParts.join(' · ')}</div>` : '';

    const limitLabel = pb.maxOrders !== null && pb.maxOrders !== undefined
      ? `${pb.usedOrders}/${pb.maxOrders} đơn`
      : `${pb.usedOrders} đơn (không giới hạn)`;
    if (pb.status === 'not_configured') {
      statusBox.innerHTML = 'Trạng thái: <strong>Chưa kích hoạt</strong>. Nhập mức cộng thêm (+%) bên dưới để tặng ưu đãi riêng.';
    } else if (pb.status === 'active') {
      statusBox.innerHTML = `Trạng thái: <strong>Đang áp dụng (Bonus ${escapeHtml(String(pb.appliedBoostPercent))}%)</strong> · Đã dùng <strong>${escapeHtml(limitLabel)}</strong> · Hiển thị khách: <strong>${pb.showBadge ? 'Có' : 'Ẩn'}</strong>.${metaLineHtml}`;
    } else if (pb.status === 'exhausted') {
      statusBox.innerHTML = `Trạng thái: <strong>Đã hết lượt (${escapeHtml(limitLabel)})</strong>. Đơn mới tự động quay về tỷ lệ chuẩn (${escapeHtml(String(pb.standardTierRate))}%).${metaLineHtml}`;
    } else if (pb.status === 'overflow') {
      statusBox.innerHTML = `Trạng thái: <strong>Vượt hạn mức (${pb.usedOrders}/${pb.maxOrders} đơn)</strong>. Đã tự dừng cấp thêm lượt mới.${metaLineHtml}`;
    } else {
      statusBox.innerHTML = `Trạng thái: <strong>Đã tắt bởi Admin</strong> · Mức đã cấu hình: Bonus ${escapeHtml(String(pb.configuredBoostPercent || 0))}% · Đã dùng ${escapeHtml(limitLabel)}.${metaLineHtml}`;
    }
  }

  const warnBox = document.getElementById('manageBoostWarningBox');
  if (warnBox) {
    const warnings = [];
    let isDanger = false;
    if (pb.status === 'overflow') {
      isDanger = true;
      warnings.push(
        `⚠️ Cảnh báo Overflow: hiện có ${pb.usedOrders}/${pb.maxOrders} đơn chiếm lượt Boost (vượt ${pb.overflowCount} đơn, thường do khôi phục đơn đã hủy). Hệ thống chặn cấp mới cho tới khi số lượt về dưới ${pb.maxOrders}.`
      );
    }
    if (pb.featureEnabled === false) {
      isDanger = true;
      warnings.push('⚠️ Kill-switch toàn sàn đang TẮT trong Cài đặt VIP — Personal Boost tạm dừng cho mọi đơn mới.');
    }
    if (pb.isOverriddenByCustomRate) {
      warnings.push(
        `ℹ️ Thành viên đang có Tỷ lệ hoàn tiền riêng (${pb.customOverrideRate}%). Tỷ lệ riêng luôn ghi đè trực tiếp; Bonus riêng sẽ KHÔNG cộng chồng và KHÔNG tốn lượt.`
      );
    }
    if (pb.isCappedByMaxRate) {
      warnings.push(
        `ℹ️ Hạng hiện tại (${pb.standardTierRate}%) áp dụng thực tế Bonus ${pb.appliedBoostPercent}% (cấu hình +${pb.configuredBoostPercent}%, tổng tối đa 100%).`
      );
    }
    if (warnings.length > 0) {
      warnBox.innerHTML = warnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('');
      warnBox.classList.toggle('is-danger', isDanger);
      warnBox.classList.remove('hidden');
    } else {
      warnBox.innerHTML = '';
      warnBox.classList.add('hidden');
    }
  }

  const setTxt = (id, txt) => {
    const el = document.getElementById(id);
    if (el) el.textContent = txt;
  };
  setTxt('manageBoostBaseRate', `${pb.standardTierRate}%`);
  setTxt('manageBoostEffectiveRate', `${pb.effectiveOrderRate}%`);
  setTxt(
    'manageBoostUsed',
    pb.maxOrders !== null && pb.maxOrders !== undefined ? `${pb.usedOrders}/${pb.maxOrders}` : String(pb.usedOrders || 0)
  );
  setTxt(
    'manageBoostRemaining',
    pb.status === 'not_configured'
      ? '—'
      : pb.maxOrders === null || pb.maxOrders === undefined
        ? 'Không giới hạn'
        : `${pb.remainingOrders} đơn`
  );

  if (populateInputs) {
    const pctEl = document.getElementById('manageBoostPercent');
    const maxEl = document.getElementById('manageBoostMaxOrders');
    const badgeEl = document.getElementById('manageBoostShowBadge');
    if (pctEl) pctEl.value = pb.configuredBoostPercent !== null && pb.configuredBoostPercent !== undefined ? String(pb.configuredBoostPercent) : '';
    if (maxEl) maxEl.value = pb.maxOrders !== null && pb.maxOrders !== undefined ? String(pb.maxOrders) : '';
    if (badgeEl) badgeEl.checked = Boolean(pb.showBadge);
  }

  const toggleBtn = document.getElementById('btnTogglePersonalBoost');
  if (toggleBtn) {
    const hasConfig = pb.configuredBoostPercent !== null && pb.configuredBoostPercent > 0;
    toggleBtn.disabled = !hasConfig || isSavingPersonalBoost;
    toggleBtn.textContent = pb.enabled ? 'Tắt Boost' : 'Bật Lại Boost';
  }

  const resetBtn = document.getElementById('btnResetPersonalBoostCycle');
  if (resetBtn) {
    const showReset = Boolean(pb.cycleId && (pb.usedOrders > 0 || pb.status === 'exhausted' || pb.status === 'overflow'));
    resetBtn.classList.toggle('hidden', !showReset);
    resetBtn.disabled = isSavingPersonalBoost;
  }

  validateManageBoostInputs();
}

async function submitUserPersonalBoost({ enabled, configuredBoostPercent, maxOrders, showBadge, resetCycle = false }) {
  if (!currentManagingUser || isSavingPersonalBoost) return;
  isSavingPersonalBoost = true;
  const saveBtn = document.getElementById('btnSavePersonalBoost');
  const toggleBtn = document.getElementById('btnTogglePersonalBoost');
  const resetBtn = document.getElementById('btnResetPersonalBoostCycle');
  if (saveBtn) saveBtn.disabled = true;
  if (toggleBtn) toggleBtn.disabled = true;
  if (resetBtn) resetBtn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/users/action', {
      method: 'POST',
      body: JSON.stringify({
        userId: currentManagingUser.id,
        action: 'set_personal_boost',
        enabled: Boolean(enabled),
        configuredBoostPercent,
        maxOrders,
        showBadge: Boolean(showBadge),
        resetCycle: Boolean(resetCycle)
      })
    });
    if (res.user) {
      currentManagingUser = { ...currentManagingUser, ...res.user };
    } else if (res.personalBoost) {
      currentManagingUser.personalBoost = res.personalBoost;
    }
    syncUserManagePersonalBoost(currentManagingUser, { populateInputs: true });
    showToast(res.message || 'Đã cập nhật cấu hình Boost riêng!');
    await loadAdminUsersPage(adminUsersPage);
  } catch (err) {
    showToast(err.message || 'Không thể lưu cấu hình Boost riêng.', 'error');
  } finally {
    isSavingPersonalBoost = false;
    syncUserManagePersonalBoost(currentManagingUser, { populateInputs: false });
  }
}

on('manageBoostPercent', 'input', validateManageBoostInputs);
on('manageBoostMaxOrders', 'input', validateManageBoostInputs);

on('btnSavePersonalBoost', 'click', async () => {
  if (!currentManagingUser) return;
  if (!validateManageBoostInputs()) return;
  const rawPct = document.getElementById('manageBoostPercent')?.value?.trim() ?? '';
  const rawMax = document.getElementById('manageBoostMaxOrders')?.value?.trim() ?? '';
  const showBadge = Boolean(document.getElementById('manageBoostShowBadge')?.checked);
  if (rawPct === '') {
    showToast('Vui lòng nhập mức cộng thêm (+%) lớn hơn 0%.', 'error');
    document.getElementById('manageBoostPercent')?.focus();
    return;
  }
  const pct = Number(rawPct);
  const maxOrders = rawMax === '' ? null : Number(rawMax);
  const pb = getManageBoostSummaryFallback(currentManagingUser);
  if (pb.enabled && pb.usedOrders > 0 && (pb.configuredBoostPercent !== pct || pb.maxOrders !== maxOrders)) {
    const ok = await askUserConfirm({
      title: 'Cập nhật Boost đang chạy?',
      message: `Thành viên ${currentManagingUser.code} đang có đợt Boost đã dùng ${pb.usedOrders} lượt. Lưu thay đổi sẽ giữ nguyên số lượt đã dùng và áp dụng mức mới (+${pct}%) cho các đơn phát sinh tiếp theo (không ảnh hưởng đơn cũ).`,
      confirmLabel: 'Xác nhận lưu',
      cancelLabel: 'Hủy'
    });
    if (!ok) return;
  }
  await submitUserPersonalBoost({
    enabled: true,
    configuredBoostPercent: pct,
    maxOrders,
    showBadge,
    resetCycle: false
  });
});

on('btnTogglePersonalBoost', 'click', async () => {
  if (!currentManagingUser) return;
  const pb = getManageBoostSummaryFallback(currentManagingUser);
  const nextEnabled = !pb.enabled;
  const showBadge = Boolean(document.getElementById('manageBoostShowBadge')?.checked);
  if (!nextEnabled) {
    const ok = await askUserConfirm({
      title: 'Tắt Boost riêng?',
      message: `Tắt Boost riêng cho ${currentManagingUser.code}? Đơn mới sẽ quay về tỷ lệ chuẩn; các đơn cũ và số lượt đã sử dụng (${pb.usedOrders}) vẫn được bảo toàn.`,
      confirmLabel: 'Tắt Boost',
      cancelLabel: 'Hủy'
    });
    if (!ok) return;
  }
  await submitUserPersonalBoost({
    enabled: nextEnabled,
    configuredBoostPercent: pb.configuredBoostPercent,
    maxOrders: pb.maxOrders,
    showBadge,
    resetCycle: false
  });
});

on('btnResetPersonalBoostCycle', 'click', async () => {
  if (!currentManagingUser) return;
  if (!validateManageBoostInputs()) return;
  const rawPct = document.getElementById('manageBoostPercent')?.value?.trim() ?? '';
  const rawMax = document.getElementById('manageBoostMaxOrders')?.value?.trim() ?? '';
  const showBadge = Boolean(document.getElementById('manageBoostShowBadge')?.checked);
  const pb = getManageBoostSummaryFallback(currentManagingUser);
  const pct = rawPct !== '' ? Number(rawPct) : pb.configuredBoostPercent;
  const maxOrders = rawMax === '' ? null : Number(rawMax);
  if (!(pct > 0)) {
    showToast('Vui lòng nhập mức cộng thêm (+%) hợp lệ trước khi tạo đợt mới.', 'error');
    return;
  }
  const ok = await askUserConfirm({
    title: 'Tạo đợt Boost mới (Reset bộ đếm)?',
    message: `Tạo đợt ưu đãi mới (+${pct}%${maxOrders ? `, giới hạn ${maxOrders} đơn` : ', không giới hạn'}) cho ${currentManagingUser.code}?\nBộ đếm lượt sẽ đặt về 0 và chỉ tính các đơn đặt sau thời điểm này. Lịch sử đơn cũ không thay đổi.`,
    confirmLabel: 'Tạo đợt mới',
    cancelLabel: 'Hủy'
  });
  if (!ok) return;
  await submitUserPersonalBoost({
    enabled: true,
    configuredBoostPercent: pct,
    maxOrders,
    showBadge,
    resetCycle: true
  });
});

on('admBroadcastSendBtn', 'click', async () => {
  const titleEl = document.getElementById('admBroadcastTitle');
  const msgEl = document.getElementById('admBroadcastMessage');
  const title = titleEl?.value?.trim() || '';
  const message = msgEl?.value?.trim() || '';
  if (!title || !message) {
    showToast('Vui lòng nhập đầy đủ tiêu đề và nội dung thông báo.');
    return;
  }
  const btn = document.getElementById('admBroadcastSendBtn');
  if (btn) btn.disabled = true;
  try {
    const res = await apiFetch('/api/admin/notifications/broadcast', {
      method: 'POST',
      body: JSON.stringify({ title, message })
    });
    showToast(res.message || 'Đã gửi thông báo toàn sàn!');
    if (titleEl) titleEl.value = '';
    if (msgEl) msgEl.value = '';
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

// ================= VIP TIERING PROGRESS, ADMIN TABLE & PUBLIC LEADERBOARD =================
let latestVipTiersAdmin = [];

function renderAccountPersonalBoostBadge(personalBoostPublic) {
  const pill = document.getElementById('accountPersonalBoostBadge');
  if (!pill) return;
  if (!personalBoostPublic || typeof personalBoostPublic !== 'object') {
    pill.textContent = '';
    pill.classList.add('hidden');
    pill.classList.remove('is-exhausted');
    return;
  }
  if (personalBoostPublic.status === 'active' && Number(personalBoostPublic.appliedBoostPercent) > 0) {
    const remTxt =
      personalBoostPublic.maxOrders !== null && personalBoostPublic.maxOrders !== undefined
        ? ` · Còn ${personalBoostPublic.remainingOrders}/${personalBoostPublic.maxOrders} đơn`
        : '';
    pill.textContent = `⚡ Bonus ${personalBoostPublic.appliedBoostPercent}%${remTxt}`;
    pill.classList.remove('hidden', 'is-exhausted');
  } else if (personalBoostPublic.status === 'exhausted') {
    pill.textContent = `✓ Hết Bonus (${personalBoostPublic.usedOrders}/${personalBoostPublic.maxOrders})`;
    pill.classList.remove('hidden');
    pill.classList.add('is-exhausted');
  } else {
    pill.textContent = '';
    pill.classList.add('hidden');
    pill.classList.remove('is-exhausted');
  }
}

function renderUserVipProgress(vipInfo, displayRate, personalBoostPublic = null) {
  const card = document.getElementById('userVipCard');
  if (!card) return;
  if (!vipInfo || vipInfo.enabled === false) {
    card.classList.add('hidden');
    renderAccountPersonalBoostBadge(personalBoostPublic);
    return;
  }
  card.classList.remove('hidden');

  const badgeEl = document.getElementById('userVipBadge');
  const rateEl = document.getElementById('userEffectiveRateBadge');
  const fillEl = document.getElementById('userVipProgressFill');
  const noteEl = document.getElementById('userVipProgressNote');
  const pbRow = document.getElementById('userPersonalBoostRow');
  const pbBadge = document.getElementById('userPersonalBoostBadge');
  const pbNote = document.getElementById('userPersonalBoostNote');

  const cur = vipInfo.currentTier || { code: 'bronze', name: 'Thành viên Đồng', minSpend: 0, cashbackPercent: 70 };
  const next = vipInfo.nextTier || null;
  const spend = Math.max(0, Number(vipInfo.totalApprovedSpend || 0));
  const shownRate = Number.isFinite(Number(displayRate)) ? Number(displayRate) : cur.cashbackPercent;

  if (badgeEl) badgeEl.innerHTML = `${renderVipBadgeSvg(cur.code || cur.icon, true)}<span>${escapeHtml(cur.name)}</span>`;
  if (rateEl) rateEl.textContent = `Hoàn ${shownRate}%`;

  if (pbRow && pbBadge) {
    if (personalBoostPublic && personalBoostPublic.status === 'active' && Number(personalBoostPublic.appliedBoostPercent) > 0) {
      const remTxt =
        personalBoostPublic.maxOrders !== null && personalBoostPublic.maxOrders !== undefined
          ? ` · Còn ${personalBoostPublic.remainingOrders}/${personalBoostPublic.maxOrders} đơn`
          : '';
      pbBadge.textContent = `⚡ Bonus ${personalBoostPublic.appliedBoostPercent}%${remTxt}`;
      pbBadge.classList.remove('is-exhausted');
      if (pbNote) {
        pbNote.textContent = 'Bonus áp dụng tự động khi còn lượt tại thời điểm đơn hàng được ghi nhận.';
        pbNote.classList.remove('hidden');
      }
      pbRow.classList.remove('hidden');
    } else if (personalBoostPublic && personalBoostPublic.status === 'exhausted') {
      pbBadge.textContent = `✓ Đã dùng hết Bonus (${personalBoostPublic.usedOrders}/${personalBoostPublic.maxOrders} đơn)`;
      pbBadge.classList.add('is-exhausted');
      if (pbNote) {
        pbNote.textContent = '';
        pbNote.classList.add('hidden');
      }
      pbRow.classList.remove('hidden');
    } else {
      pbBadge.textContent = '';
      pbBadge.classList.remove('is-exhausted');
      if (pbNote) {
        pbNote.textContent = '';
        pbNote.classList.add('hidden');
      }
      pbRow.classList.add('hidden');
    }
  }
  renderAccountPersonalBoostBadge(personalBoostPublic);

  if (!next) {
    if (fillEl) fillEl.style.width = '100%';
    if (noteEl) {
      noteEl.textContent = `Tổng chi tiêu đã duyệt: ${fmtVnd(spend)} — Bạn đã đạt hạng cao nhất!`;
    }
    return;
  }

  const baseMin = Number(cur.minSpend || 0);
  const nextMin = Number(next.minSpend || 0);
  const span = Math.max(1, nextMin - baseMin);
  const pct = Math.min(100, Math.max(0, Math.round(((spend - baseMin) / span) * 100)));
  const remaining = Math.max(0, nextMin - spend);

  if (fillEl) fillEl.style.width = `${pct}%`;
  if (noteEl) {
    noteEl.textContent = `Đã tích lũy ${fmtVnd(spend)} / ${fmtVnd(nextMin)} — Còn ${fmtVnd(remaining)} để lên ${next.name} (${next.cashbackPercent}%)`;
  }
}

function renderAdminVipTiersTable(tiers = []) {
  latestVipTiersAdmin = Array.isArray(tiers) ? tiers.map((t) => ({ ...t })) : [];
  const tbody = document.getElementById('admVipTiersTableBody');
  if (!tbody) return;
  if (latestVipTiersAdmin.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" class="text-center">Chưa có cấu hình bậc VIP.</td></tr>';
    return;
  }
  tbody.innerHTML = latestVipTiersAdmin
    .map(
      (t, idx) => `
      <tr data-vip-row="${idx}">
        <td><strong>${escapeHtml(t.icon || '🏅')} ${escapeHtml(t.code)}</strong></td>
        <td><input type="text" class="adm-vip-name" value="${escapeHtml(t.name || '')}" maxlength="60" /></td>
        <td><input type="number" class="adm-vip-spend" value="${Number(t.minSpend || 0)}" min="0" step="100000" /></td>
        <td><input type="number" class="adm-vip-rate" value="${Number(t.cashbackPercent ?? 70)}" min="0" step="0.5" /></td>
      </tr>`
    )
    .join('');
}

on('admSaveVipTiersBtn', 'click', async () => {
  const tbody = document.getElementById('admVipTiersTableBody');
  const enabled = document.getElementById('admVipTiersEnabled')?.checked !== false;
  const personalBoostFeatureEnabled =
    document.getElementById('admPersonalBoostFeatureEnabled')?.checked !== false;
  if (!tbody) return;
  const rows = Array.from(tbody.querySelectorAll('tr[data-vip-row]'));
  const updated = rows.map((row, idx) => {
    const base = latestVipTiersAdmin[idx] || {};
    const name = row.querySelector('.adm-vip-name')?.value?.trim() || base.name || `Hạng ${idx + 1}`;
    const minSpend = Number(row.querySelector('.adm-vip-spend')?.value ?? base.minSpend ?? 0);
    const cashbackPercent = Number(row.querySelector('.adm-vip-rate')?.value ?? base.cashbackPercent ?? 70);
    return {
      code: base.code || `tier_${idx}`,
      icon: base.icon || '🏅',
      name,
      minSpend,
      cashbackPercent
    };
  });

  const btn = document.getElementById('admSaveVipTiersBtn');
  if (btn) btn.disabled = true;
  try {
    await apiFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({
        vipTiersEnabled: enabled,
        personalBoostFeatureEnabled,
        vipTiers: updated
      })
    });
    showToast('Đã lưu bảng cấu hình phân hạng VIP!');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
});

on('admLbPresetZeroCostBtn', 'click', () => {
  const typeEl = document.getElementById('admLbRewardType');
  if (typeEl) typeEl.value = 'cashback_boost';
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('admLbRewardsMinSpend', 500000);
  set('admLbRewardsBoostDays', 7);
  set('admLbRewardVal1', 3);
  set('admLbRewardVal2', 2);
  set('admLbRewardVal3', 1);
  set('admLbRewardBadge1', 'Quán Quân Kỳ');
  set('admLbRewardBadge2', 'Á Quân Kỳ');
  set('admLbRewardBadge3', 'Top 3 Kỳ');
  set('admLbRewardTop1', '+3% hoàn tiền (7 ngày)');
  set('admLbRewardTop2', '+2% hoàn tiền (7 ngày)');
  set('admLbRewardTop3', '+1% hoàn tiền (7 ngày)');
  showToast('Đã áp dụng mẫu thưởng 0đ tiền mặt (+3% / +2% / +1%) — nhấn Lưu để cập nhật!');
});

on('admLbPresetWalletBtn', 'click', () => {
  const typeEl = document.getElementById('admLbRewardType');
  if (typeEl) typeEl.value = 'wallet_bonus';
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  set('admLbRewardsMinSpend', 1000000);
  set('admLbRewardsBudgetLimit', 100000);
  set('admLbRewardVal1', 50000);
  set('admLbRewardVal2', 30000);
  set('admLbRewardVal3', 15000);
  set('admLbRewardBadge1', 'Quán Quân Kỳ');
  set('admLbRewardBadge2', 'Á Quân Kỳ');
  set('admLbRewardBadge3', 'Top 3 Kỳ');
  set('admLbRewardTop1', 'Thưởng 50.000đ');
  set('admLbRewardTop2', 'Thưởng 30.000đ');
  set('admLbRewardTop3', 'Thưởng 15.000đ');
  showToast('Đã áp dụng mẫu thưởng Ví (50k / 30k / 15k) — nhấn Lưu để cập nhật!');
});

on('admSaveLbSeasonBtn', 'click', async () => {
  const mode = document.getElementById('admLbSeasonMode')?.value || 'all_time';
  const seasonName = document.getElementById('admLbSeasonName')?.value?.trim() || '';
  const showAllTimeTab = document.getElementById('admLbShowAllTimeTab')?.checked !== false;
  const rewardsEnabled = Boolean(document.getElementById('admLbRewardsEnabled')?.checked);
  const rewardType = document.getElementById('admLbRewardType')?.value || 'cashback_boost';
  const rewardsMinSpend = Math.max(0, Number(document.getElementById('admLbRewardsMinSpend')?.value || 500000));
  const boostDays = Math.max(1, Number(document.getElementById('admLbRewardsBoostDays')?.value || 7));
  const budgetLimit = Math.max(0, Number(document.getElementById('admLbRewardsBudgetLimit')?.value || 100000));
  const ranks = {
    top1: {
      value: Math.max(0, Number(document.getElementById('admLbRewardVal1')?.value || 0)),
      badge: document.getElementById('admLbRewardBadge1')?.value?.trim() || 'Quán Quân Kỳ',
      label: document.getElementById('admLbRewardTop1')?.value?.trim() || ''
    },
    top2: {
      value: Math.max(0, Number(document.getElementById('admLbRewardVal2')?.value || 0)),
      badge: document.getElementById('admLbRewardBadge2')?.value?.trim() || 'Á Quân Kỳ',
      label: document.getElementById('admLbRewardTop2')?.value?.trim() || ''
    },
    top3: {
      value: Math.max(0, Number(document.getElementById('admLbRewardVal3')?.value || 0)),
      badge: document.getElementById('admLbRewardBadge3')?.value?.trim() || 'Top 3 Kỳ',
      label: document.getElementById('admLbRewardTop3')?.value?.trim() || ''
    }
  };
  const btn = document.getElementById('admSaveLbSeasonBtn');
  if (btn) btn.disabled = true;
  try {
    await apiFetch('/api/admin/settings', {
      method: 'POST',
      body: JSON.stringify({
        leaderboardSeason: { mode, seasonName, showAllTimeTab },
        leaderboardRewards: {
          enabled: rewardsEnabled,
          rewardType,
          minSpend: rewardsMinSpend,
          boostDays,
          budgetLimit,
          ranks
        }
      })
    });
    showToast('Đã lưu cấu hình Mùa giải & Phần thưởng BXH!');
    await loadAdminDashboard();
  } catch (err) {
    showToast(err.message || 'Không thể lưu cấu hình mùa giải.');
  } finally {
    if (btn) btn.disabled = false;
  }
});

function renderVipProgressBlockHtml(overallSpend, tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) return '';
  const spend = Math.max(0, Math.round(Number(overallSpend || 0)));
  let currentIdx = 0;
  for (let i = 0; i < tiers.length; i += 1) {
    if (spend >= Number(tiers[i].minSpend || 0)) currentIdx = i;
  }
  const curr = tiers[currentIdx];
  const next = tiers[currentIdx + 1] || null;
  const currShort = String(curr?.name || '').replace(/^Thành viên\s+/i, '');

  if (!next) {
    return `
      <div class="lb-vip-progress-box" data-open-vip-sheet="1" role="button" tabindex="0">
        <div class="lb-vip-progress-top">
          <span>${renderVipBadgeSvg(curr.code || curr.icon, false)} Hạng tối đa: ${escapeHtml(currShort)} (${curr.cashbackPercent}%)</span>
          <span class="lb-vip-progress-link">Quyền lợi ›</span>
        </div>
        <div class="lb-vip-bar"><div class="lb-vip-bar-fill" style="width:100%"></div></div>
        <div class="lb-vip-progress-sub"><span>Bạn đang hưởng mức hoàn tiền cao nhất LiLa!</span><span>100%</span></div>
      </div>
    `;
  }

  const nextShort = String(next.name || '').replace(/^Thành viên\s+/i, '');
  const baseMin = Number(curr?.minSpend || 0);
  const nextMin = Math.max(baseMin + 1, Number(next.minSpend || 1));
  const remain = Math.max(0, Math.round(nextMin - spend));
  const pct = Math.max(4, Math.min(100, Math.round(((spend - baseMin) / (nextMin - baseMin)) * 100)));

  return `
    <div class="lb-vip-progress-box" data-open-vip-sheet="1" role="button" tabindex="0">
      <div class="lb-vip-progress-top">
        <span>Tiến trình lên hạng ${escapeHtml(nextShort)}</span>
        <span class="lb-vip-progress-link">${renderVipBadgeSvg(next.code || next.icon, false)} ${escapeHtml(nextShort)} (${next.cashbackPercent}%) ›</span>
      </div>
      <div class="lb-vip-bar"><div class="lb-vip-bar-fill" style="width:${pct}%"></div></div>
      <div class="lb-vip-progress-sub">
        <span>Còn <strong>${fmtVnd(remain)}</strong> nữa để lên hạng ${escapeHtml(nextShort)}</span>
        <span>${pct}%</span>
      </div>
    </div>
  `;
}

function openLbVipSheet() {
  const overlay = document.getElementById('lbVipSheetOverlay');
  const bodyEl = document.getElementById('lbVipSheetBody');
  if (!overlay || !bodyEl) return;
  const tiers = Array.isArray(latestLeaderboardData?.vipTiers) ? latestLeaderboardData.vipTiers : [];
  const overallSpend = Number(latestLeaderboardData?.myOverallSpend ?? currentUser?.totalApprovedSpend ?? 0);
  const myTierCode = String(latestLeaderboardData?.myVipTier?.code || currentUser?.vipTier || '').toLowerCase();

  if (tiers.length === 0) {
    bodyEl.innerHTML = '<p style="font-size:13px;color:var(--text-muted);">Chưa có dữ liệu hạng thành viên.</p>';
  } else {
    bodyEl.innerHTML = `
      <div class="lb-vip-sheet-list">
        ${tiers
          .map((t) => {
            const shortName = String(t.name || t.code || '').replace(/^Thành viên\s+/i, '');
            const isCurrent = Boolean(authToken && myTierCode && String(t.code || '').toLowerCase() === myTierCode);
            const minSpend = Number(t.minSpend || 0);
            const spendLabel = minSpend > 0 ? `Tích lũy từ ${fmtVnd(minSpend)} đơn duyệt` : 'Hạng mặc định khi đăng ký';
            const remain = minSpend > overallSpend ? ` • Còn thiếu ${fmtVnd(minSpend - overallSpend)}` : '';
            return `
              <div class="lb-vip-sheet-row${isCurrent ? ' is-current' : ''}">
                <div class="lb-vip-sheet-row-left">
                  <span>${renderVipBadgeSvg(t.code || t.icon, false)}</span>
                  <div>
                    <div class="lb-vip-sheet-row-title">
                      <span>Hạng ${escapeHtml(shortName)}</span>
                      ${isCurrent ? '<span class="lb-vip-now-tag">Hạng hiện tại</span>' : ''}
                    </div>
                    <div class="lb-vip-sheet-row-sub">${spendLabel}${authToken && !isCurrent && remain ? remain : ''}</div>
                  </div>
                </div>
                <div class="lb-vip-sheet-rate">${Number(t.cashbackPercent || 0)}%</div>
              </div>
            `;
          })
          .join('')}
      </div>
      <div class="lb-approved-note" style="margin-top:12px;text-align:center;">Chỉ tính tổng giá trị đơn hàng đã duyệt • Quyền lợi hoàn tiền tự động áp dụng cho đơn mới.</div>
    `;
  }
  overlay.classList.add('is-open');
  overlay.setAttribute('aria-hidden', 'false');
}

function closeLbVipSheet() {
  const overlay = document.getElementById('lbVipSheetOverlay');
  if (!overlay) return;
  overlay.classList.remove('is-open');
  overlay.setAttribute('aria-hidden', 'true');
}

function renderRankTrendHtml(delta) {
  if (!Number.isFinite(Number(delta))) return '';
  const n = Math.round(Number(delta));
  if (n > 0) return `<span class="lb-trend is-up" title="Tăng ${n} hạng">▲</span>`;
  if (n < 0) return `<span class="lb-trend is-down" title="Giảm ${Math.abs(n)} hạng">▼</span>`;
  return '<span class="lb-trend is-flat" title="Giữ nguyên hạng">•</span>';
}

function renderBadgesHtml(badges) {
  if (!Array.isArray(badges) || badges.length === 0) return '';
  return `
    <div class="lb-badges-block">
      <div class="lb-badges-title">Huy hiệu đạt được (${badges.length})</div>
      <div class="lb-badges-grid">
        ${badges
          .map((b) => `<span class="lb-badge-chip badge-${escapeHtml(b.code || '')}" title="${escapeHtml(b.desc || '')}">${escapeHtml(b.name || '')}</span>`)
          .join('')}
      </div>
    </div>
  `;
}

function observeMyRankVisibility() {
  if (lbMeObserver) {
    lbMeObserver.disconnect();
    lbMeObserver = null;
  }
  const stickyBar = document.getElementById('leaderboardMyRank');
  if (!stickyBar || stickyBar.classList.contains('hidden')) return;
  const targets = [
    document.querySelector('#view-leaderboard .lb-stage-shell .is-me'),
    document.getElementById('leaderboardSideMyCard')
  ].filter((el) => el && !el.classList.contains('hidden'));
  if (targets.length === 0 || typeof IntersectionObserver !== 'function') {
    stickyBar.classList.remove('is-in-view');
    return;
  }
  const visibleMap = new Map();
  lbMeObserver = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => visibleMap.set(entry.target, entry.isIntersecting));
      const anyVisible = Array.from(visibleMap.values()).some(Boolean);
      stickyBar.classList.toggle('is-in-view', anyVisible);
    },
    { threshold: 0.15 }
  );
  targets.forEach((el) => lbMeObserver.observe(el));
}

function renderLbListCardHtml(item, isCashback) {
  const metricVal = isCashback ? item.totalCashback : item.totalSpend;
  const isMe = Boolean(item.isSelf || (currentUser && item.code && currentUser.code === item.code));
  const metricDisplay = item.amountHidden && !isMe ? '•••.•••đ' : fmtVnd(metricVal);
  const rawTier = String(item.vipTier || '').toLowerCase();
  const tierCode = ['bronze', 'silver', 'gold', 'diamond'].includes(rawTier) ? rawTier : 'bronze';
  const shortTier = String(item.vipTierName || '').replace(/^Thành viên\s+/i, '') || 'Đồng';
  const initial = item.isAnonymous && !isMe
    ? '?'
    : (String(item.displayName || 'U').trim().charAt(0).toUpperCase() || 'U');
  const avatarInner = (!item.isAnonymous || isMe) && isSafeAvatarUrl(item.avatarUrl)
    ? `<img src="${escapeHtml(item.avatarUrl)}" alt="${escapeHtml(item.displayName)}" loading="lazy" />`
    : escapeHtml(initial);
  const trendHtml = renderRankTrendHtml(item.rankDelta);

  const hasProgress = item.gapToAbove !== null && item.gapToAbove !== undefined && item.aboveRank !== null && item.aboveRank !== undefined;
  const gapNum = hasProgress ? Math.max(0, Math.round(Number(item.gapToAbove) || 0)) : null;
  const pctNum = hasProgress && Number.isFinite(Number(item.progressToAbove))
    ? Math.max(4, Math.min(100, Math.round(Number(item.progressToAbove))))
    : null;
  const nearTop3 = Boolean(item.rank === 4 && hasProgress && pctNum !== null && pctNum >= 85);

  let progressHtml = '';
  if (hasProgress && pctNum !== null) {
    const gapCopy = gapNum <= 0
      ? `Ngang điểm hạng #${item.aboveRank}`
      : `Còn <strong>${fmtVnd(gapNum)}</strong> để vượt hạng #${item.aboveRank}`;
    const overtakeBtn = isMe && gapNum > 0
      ? `<button type="button" class="lb-me-overtake-btn" data-nav="home">Mua sắm để vượt #${item.aboveRank}</button>`
      : '';
    progressHtml = `
      <div class="lb-card-progress">
        <div class="lb-progress-row">
          <span class="lb-progress-text">${gapCopy}</span>
          ${overtakeBtn}
        </div>
        <div class="lb-progress-track" aria-hidden="true">
          <div class="lb-progress-fill" style="width:${pctNum}%"></div>
        </div>
      </div>
    `;
  }

  const frameCls = typeof window.getAvatarFrameClass === 'function'
    ? window.getAvatarFrameClass(item.activeCosmetics)
    : '';
  const hasHighlightPerk = typeof window.hasActivePerk === 'function'
    ? window.hasActivePerk(item.activeCosmetics, 'lb_highlight')
    : false;
  const seasonBadgeHtml = item.activeCosmetics?.badge?.label
    ? `<span class="lb-cos-badge-pill">🏅 ${escapeHtml(item.activeCosmetics.badge.label)}</span>`
    : '';
  const streakBadgeHtml = item.activeCosmetics?.streak?.label
    ? `<span class="lb-cos-badge-pill is-streak">${escapeHtml(item.activeCosmetics.streak.label)}</span>`
    : '';

  return `
    <li class="lb-card${isMe ? ' is-me' : ''}${hasHighlightPerk ? ' is-lb-highlight' : ''}" data-lb-rank="${item.rank}">
      <div class="lb-card-main">
        <div class="lb-rank-col">
          <span class="lb-rank-badge">${item.rank}</span>
          ${trendHtml}
        </div>
        <span class="lb-avatar tier-${tierCode}${frameCls ? ` ${frameCls}` : ''}">${avatarInner}</span>
        <div class="lb-info">
          <div class="lb-name-line">
            <strong class="lb-name">${escapeHtml(item.displayName)}</strong>
            ${isMe ? '<span class="lb-me-badge">BẠN</span>' : ''}
          </div>
          <div class="lb-badges-line">
            <button type="button" class="lb-card-tier-pill tier-${tierCode}" data-open-vip-sheet="1">${renderVipBadgeSvg(item.vipTier || item.vipTierIcon, false)}<span>${escapeHtml(shortTier)}</span></button>
            ${seasonBadgeHtml}
            ${streakBadgeHtml}
            ${nearTop3 ? '<span class="lb-near-top3-pill">Sắp vào Top 3</span>' : ''}
          </div>
        </div>
        <div class="lb-metric-col">
          <strong class="lb-metric-val">${metricDisplay}</strong>
        </div>
      </div>
      ${progressHtml}
    </li>
  `;
}

function renderLeaderboardTable(mode = 'spend', { animate = false } = {}) {
  const nextTab = mode === 'cashback' ? 'cashback' : 'spend';
  if (nextTab !== activeLeaderboardTab) {
    lbVisibleRowsCount = 8;
  }
  activeLeaderboardTab = nextTab;
  if (typeof window.renderLoyaltyBoardRewardsBanner === 'function' && latestLeaderboardData) {
    window.renderLoyaltyBoardRewardsBanner(latestLeaderboardData, activeLeaderboardTab);
  }
  const viewEl = document.getElementById('view-leaderboard');
  const headerEl = document.getElementById('lbMetricHeader');
  const heroTitleEl = document.getElementById('lbHeroTitle');
  const taglineEl = document.getElementById('lbTagline');
  const seasonBadgeEl = document.getElementById('lbSeasonBadge');
  const periodTabsEl = document.getElementById('lbPeriodTabs');
  const periodSeasonBtn = document.getElementById('lbPeriodSeasonBtn');
  const tbody = document.getElementById('leaderboardTableBody');
  const tableWrap = document.getElementById('leaderboardTableWrap');
  const listHeadingEl = document.getElementById('leaderboardListHeading');
  const sheetNoteEl = document.getElementById('leaderboardSheetNote');
  const myRankEl = document.getElementById('leaderboardMyRank');
  const sideMyCardEl = document.getElementById('leaderboardSideMyCard');

  const isCashback = activeLeaderboardTab === 'cashback';
  viewEl?.classList.toggle('lb-mode-cashback', isCashback);

  document.querySelectorAll('[data-lb-tab]').forEach((btn) => {
    const isActive = btn.getAttribute('data-lb-tab') === activeLeaderboardTab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });

  if (heroTitleEl) {
    heroTitleEl.textContent = isCashback ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
  }
  if (taglineEl) {
    taglineEl.textContent = isCashback
      ? 'Ai là người săn Cashback giỏi nhất LiLa?'
      : 'Ai là đại gia mua sắm của LiLa?';
  }
  if (headerEl) {
    headerEl.textContent = isCashback ? 'Tổng tiền hoàn' : 'Tổng mua sắm';
  }
  if (!tbody) return;

  const data = latestLeaderboardData || { topBySpend: [], topByCashback: [] };
  const season = data.season || { mode: 'all_time', activePeriod: 'all_time', label: 'Toàn thời gian', showAllTimeTab: true };
  if (seasonBadgeEl) {
    const isTimed = season.activePeriod === 'weekly' || season.activePeriod === 'monthly' || season.activePeriod === 'yearly';
    const countdown = isTimed && Number.isFinite(Number(season.daysRemaining))
      ? ` • Kết thúc sau ${season.daysRemaining} ngày`
      : '';
    seasonBadgeEl.textContent = `${season.label || 'Toàn thời gian'}${countdown}`;
  }
  if (periodTabsEl) {
    periodTabsEl.classList.remove('hidden');
    const currentPeriodKey = season.activePeriod || activeLeaderboardPeriod || 'all_time';
    periodTabsEl.querySelectorAll('[data-lb-period]').forEach((b) => {
      const isAct = b.getAttribute('data-lb-period') === currentPeriodKey;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
  }

  const list = isCashback ? data.topByCashback : data.topBySpend;
  const myRank = isCashback ? data.myRankCashback : data.myRankSpend;
  const myPrivacyHidden = Boolean(data.myPrivacyHidden || currentUser?.hideFromLeaderboard);

  const shareIconSvg = '<svg class="svg-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>';

  // 1. Mobile Sticky Floating My Rank Bar + Desktop Sidebar Personal Card
  if (myRankEl) {
    myRankEl.classList.remove('is-unranked', 'is-privacy-hidden', 'is-in-view', 'hidden');
    if (myPrivacyHidden && authToken && currentUser && currentUser.role !== 'admin') {
      myRankEl.classList.add('is-privacy-hidden');
      myRankEl.innerHTML = `
        <div class="lb-my-bar-left">
          <div class="lb-my-bar-meta">
            <div class="lb-my-bar-title">Bạn đang ẩn khỏi Bảng xếp hạng</div>
            <div class="lb-my-bar-sub">Hạng VIP &amp; tiền hoàn vẫn được tính bình thường</div>
          </div>
        </div>
        <button type="button" class="btn btn-primary btn-xs" data-lb-enable-public="1">Bật hiển thị</button>
      `;
    } else if (myRank) {
      const val = isCashback ? myRank.totalCashback : myRank.totalSpend;
      const initial = String(myRank.displayName || currentUser?.name || 'U').trim().charAt(0).toUpperCase() || 'U';
      const avatarSrc = isSafeAvatarUrl(myRank.avatarUrl || currentUser?.avatarUrl)
        ? (myRank.avatarUrl || currentUser?.avatarUrl)
        : '';
      const avatarInner = avatarSrc
        ? `<img src="${escapeHtml(avatarSrc)}" alt="${escapeHtml(myRank.displayName)}" loading="lazy" />`
        : escapeHtml(initial);
      const hasGap = Number.isFinite(Number(myRank.gapToNextRank)) && Number(myRank.gapToNextRank) > 0 && myRank.nextRank;
      const hasLead = myRank.rank === 1 && Number.isFinite(Number(myRank.leadOverSecond));
      const estOrdersText = myRank.estimatedOrdersNeeded ? ` — chỉ cần ~${myRank.estimatedOrdersNeeded} đơn nữa!` : '';
      const subLine = hasGap
        ? `Cách #${myRank.nextRank} còn ${fmtVnd(myRank.gapToNextRank)}${estOrdersText}`
        : hasLead
          ? `Dẫn trước #2 là ${fmtVnd(myRank.leadOverSecond)}`
          : (myRank.rank === 1 ? 'Đang dẫn đầu bảng xếp hạng!' : `${myRank.approvedOrderCount || 0} đơn đã duyệt`);
      const rankDisp = myRank.rank > 99 ? '99+' : `#${myRank.rank}`;
      myRankEl.innerHTML = `
        <div class="lb-my-bar-left">
          <div class="lb-my-bar-rank"><span>${rankDisp}</span>${renderRankTrendHtml(myRank.rankDelta)}</div>
          <span class="lb-user-avatar">${avatarInner}</span>
          <div class="lb-my-bar-meta">
            <div class="lb-my-bar-title">Bạn • ${fmtVnd(val)}</div>
            <div class="lb-my-bar-sub">${subLine}</div>
          </div>
        </div>
        <button type="button" class="lb-my-bar-share-btn" data-lb-share="1" title="Chia sẻ thành tích" aria-label="Chia sẻ thành tích">${shareIconSvg}</button>
      `;
    } else if (authToken && currentUser && currentUser.role !== 'admin') {
      myRankEl.classList.add('is-unranked');
      myRankEl.innerHTML = `
        <div class="lb-my-bar-left">
          <div class="lb-my-bar-meta">
            <div class="lb-my-bar-title">Chưa có đơn duyệt trong kỳ này</div>
            <div class="lb-my-bar-sub">Mua sắm qua LiLa để lên bảng xếp hạng nhé!</div>
          </div>
        </div>
        <button type="button" class="btn btn-primary btn-xs" data-nav="home">Mua ngay</button>
      `;
    } else {
      myRankEl.classList.add('hidden');
    }
  }

  if (sideMyCardEl) {
    if (myPrivacyHidden && authToken && currentUser && currentUser.role !== 'admin') {
      sideMyCardEl.classList.remove('hidden');
      sideMyCardEl.innerHTML = `
        <div class="lb-side-my-head">
          <div>
            <strong>Chế độ riêng tư đang bật</strong>
            <div class="lb-user-orders-sub">Bạn đang ẩn tên khỏi BXH công khai. Hạng VIP &amp; hoàn tiền vẫn giữ nguyên.</div>
          </div>
        </div>
        <div class="lb-side-my-actions">
          <button type="button" class="btn btn-primary btn-sm" data-lb-enable-public="1">Hiển thị lại trên BXH</button>
        </div>
      `;
    } else if (myRank) {
      const val = isCashback ? myRank.totalCashback : myRank.totalSpend;
      const initial = String(myRank.displayName || currentUser?.name || 'U').trim().charAt(0).toUpperCase() || 'U';
      const avatarSrc = isSafeAvatarUrl(myRank.avatarUrl || currentUser?.avatarUrl)
        ? (myRank.avatarUrl || currentUser?.avatarUrl)
        : '';
      const avatarInner = avatarSrc
        ? `<img src="${escapeHtml(avatarSrc)}" alt="${escapeHtml(myRank.displayName)}" loading="lazy" />`
        : escapeHtml(initial);
      const hasGap = Number.isFinite(Number(myRank.gapToNextRank)) && Number(myRank.gapToNextRank) > 0 && myRank.nextRank;
      const hasLead = myRank.rank === 1 && Number.isFinite(Number(myRank.leadOverSecond));
      const estOrdersHtml = myRank.estimatedOrdersNeeded
        ? ` — chỉ cần khoảng <strong>${myRank.estimatedOrdersNeeded} đơn</strong> nữa!`
        : '';
      const gapText = hasGap
        ? `<div>Cách hạng <strong>#${myRank.nextRank}</strong> còn <strong>${fmtVnd(myRank.gapToNextRank)}</strong>${estOrdersHtml}</div>`
        : hasLead
          ? `<div>Bạn đang dẫn trước hạng <strong>#2</strong> là <strong>${fmtVnd(myRank.leadOverSecond)}</strong></div>
             <div class="lb-lead-bar-wrap"><div class="lb-lead-bar"><div class="lb-lead-fill" style="width:${Number(myRank.leadPercent || 65)}%"></div></div></div>`
          : (myRank.rank === 1 ? '<div>Bạn đang giữ ngôi vị <strong>Top #1</strong>!</div>' : `<div>Đã hoàn thành <strong>${myRank.approvedOrderCount || 0} đơn</strong> duyệt</div>`);
      const vipProgressHtml = renderVipProgressBlockHtml(
        data.myOverallSpend ?? currentUser?.totalApprovedSpend ?? 0,
        data.vipTiers || []
      );
      sideMyCardEl.classList.remove('hidden');
      sideMyCardEl.innerHTML = `
        <div class="lb-side-my-head">
          <span class="lb-user-avatar" style="width:46px;height:46px;font-size:16px;">${avatarInner}</span>
          <div style="min-width:0;flex:1;">
            <span class="lb-side-my-rank-pill">Hạng #${myRank.rank} ${renderRankTrendHtml(myRank.rankDelta)}</span>
            <div class="lb-side-my-val">${fmtVnd(val)}</div>
            <div class="lb-user-orders-sub">${myRank.approvedOrderCount || 0} đơn đã duyệt</div>
          </div>
        </div>
        <div class="lb-side-my-gap">${gapText}<span class="lb-approved-note">Chỉ tính đơn đã duyệt</span></div>
        <div class="lb-side-my-actions">
          <button type="button" class="btn btn-primary btn-sm btn-icon-svg lb-accent-btn" data-lb-share="1">${shareIconSvg}<span>Chia sẻ ảnh</span></button>
        </div>
        ${vipProgressHtml}
        ${renderBadgesHtml(myRank.badges)}
      `;
    } else if (authToken && currentUser && currentUser.role !== 'admin') {
      sideMyCardEl.classList.remove('hidden');
      sideMyCardEl.innerHTML = `
        <div>
          <strong>Vị trí của bạn</strong>
          <div class="lb-user-orders-sub" style="margin-top:4px;">Bạn chưa có đơn đã duyệt trong kỳ xếp hạng này. Lên đơn qua LiLa để ghi tên lên bảng vinh danh nhé!</div>
        </div>
        <div class="lb-side-my-actions">
          <button type="button" class="btn btn-primary btn-sm" data-nav="home">Tạo link hoàn tiền</button>
        </div>
      `;
    } else {
      sideMyCardEl.classList.remove('hidden');
      sideMyCardEl.innerHTML = `
        <div>
          <strong>Xem thứ hạng của bạn</strong>
          <div class="lb-user-orders-sub" style="margin-top:4px;">Đăng nhập để theo dõi vị trí, huy hiệu và chia sẻ thành tích hoàn tiền cùng LiLa.</div>
        </div>
        <div class="lb-side-my-actions">
          <button type="button" class="btn btn-primary btn-sm" data-open-auth="login">Đăng nhập ngay</button>
        </div>
      `;
    }
  }

  // 2. Top 3 Pedestal Podium (Always displays 3 pedestals 2-1-3 with inviting empty slots if < 3 users)
  const podiumEl = document.getElementById('leaderboardPodium');
  if (!Array.isArray(list) || list.length === 0) {
    if (podiumEl) {
      podiumEl.innerHTML = '';
      podiumEl.classList.add('hidden');
    }
    listHeadingEl?.classList.add('hidden');
    tableWrap?.classList.add('hidden');
    tbody.innerHTML = '';
    if (sheetNoteEl) {
      sheetNoteEl.innerHTML = `
        <div class="lb-empty-cta">
          <h4>Chưa có ai trong kỳ này, bạn có thể là người đầu tiên!</h4>
          <p>Chỉ cần 1 đơn mua sắm qua LiLa được duyệt để chiếm ngay ngôi đầu bảng.</p>
          <button type="button" class="btn btn-primary btn-sm lb-accent-btn" data-nav="home">Mua sắm ngay</button>
        </div>
      `;
      sheetNoteEl.classList.remove('hidden');
    }
    observeMyRankVisibility();
    return;
  }

  const top3 = list.slice(0, 3);
  const slotOrder = [
    { rank: 2, item: top3[1] || null },
    { rank: 1, item: top3[0] || null },
    { rank: 3, item: top3[2] || null }
  ];

  const crownSvg = '<svg class="lb-podium-crown" viewBox="0 0 36 26" width="32" height="23" fill="none" aria-hidden="true"><path d="M3 22 6 7l7 6 5-10 5 10 7-6 3 15a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" fill="#fde047" stroke="#ca8a04" stroke-width="1.8" stroke-linejoin="round"/></svg>';

  if (podiumEl) {
    podiumEl.innerHTML = slotOrder
      .map(({ rank, item }) => {
        if (!item) {
          return `
            <div class="lb-podium-card rank-${rank} is-empty" data-lb-rank="${rank}">
              <div class="lb-podium-avatar-wrap">
                ${rank === 1 ? crownSvg : ''}
                <div class="lb-podium-avatar">?</div>
                <span class="lb-podium-rank-dot">${rank}</span>
              </div>
              <div class="lb-podium-name">Chờ chủ nhân</div>
              <div class="lb-podium-val" style="opacity:0.7;">—</div>
            </div>
          `;
        }
        const val = isCashback ? item.totalCashback : item.totalSpend;
        const isMe = Boolean(item.isSelf || (currentUser && item.code && currentUser.code === item.code));
        const valDisplay = item.amountHidden && !isMe ? '•••.•••đ' : fmtVnd(val);
        const initial = item.isAnonymous && !isMe
          ? '?'
          : (String(item.displayName || 'U').trim().charAt(0).toUpperCase() || 'U');
        const avatarInner = (!item.isAnonymous || isMe) && isSafeAvatarUrl(item.avatarUrl)
          ? `<img src="${escapeHtml(item.avatarUrl)}" alt="${escapeHtml(item.displayName)}" loading="lazy" />`
          : escapeHtml(initial);
        const shortTier = String(item.vipTierName || '').replace(/^Thành viên\s+/i, '');
        const tierPillHtml = shortTier
          ? `<span class="lb-podium-tier" data-open-vip-sheet="1" role="button" tabindex="0" title="Xem quyền lợi cấp bậc">${renderVipBadgeSvg(item.vipTier || item.vipTierIcon, false)}<span>${escapeHtml(shortTier)}</span></span>`
          : '';
        const rew = data.rewards;
        const rewardText = rew?.enabled ? (rank === 1 ? rew.top1 : rank === 2 ? rew.top2 : rew.top3) : '';
        const rewardPillHtml = rewardText
          ? `<span class="lb-podium-reward" title="Phần thưởng Top ${rank}">🎁 ${escapeHtml(rewardText)}</span>`
          : '';
        const podiumFrameCls = typeof window.getAvatarFrameClass === 'function'
          ? window.getAvatarFrameClass(item.activeCosmetics)
          : '';
        const podiumBadgeHtml = item.activeCosmetics?.badge?.label
          ? `<span class="lb-podium-cos-badge">🏅 ${escapeHtml(item.activeCosmetics.badge.label)}</span>`
          : '';
        return `
          <div class="lb-podium-card rank-${rank}${isMe ? ' is-me' : ''}" data-lb-rank="${rank}">
            <div class="lb-podium-avatar-wrap">
              ${rank === 1 ? crownSvg : ''}
              <div class="lb-podium-avatar${podiumFrameCls ? ` ${podiumFrameCls}` : ''}">${avatarInner}</div>
              <span class="lb-podium-rank-dot">${rank}</span>
            </div>
            <div class="lb-podium-name" title="${escapeHtml(item.displayName)}">${escapeHtml(item.displayName)}${isMe ? ' (Bạn)' : ''}</div>
            ${tierPillHtml}
            ${podiumBadgeHtml}
            <div class="lb-podium-val">${valDisplay}</div>
            ${rewardPillHtml}
          </div>
        `;
      })
      .join('');
    podiumEl.classList.remove('hidden');
  }

  // 3. Ranks #4+ inside the Rising White Sheet (Mẫu A: Premium Compact Leaderboard Card)
  const tableRows = list.slice(3);
  const moreWrap = document.getElementById('leaderboardMoreWrap');
  if (tableRows.length === 0) {
    listHeadingEl?.classList.add('hidden');
    tableWrap?.classList.add('hidden');
    if (moreWrap) {
      moreWrap.classList.add('hidden');
      moreWrap.innerHTML = '';
    }
    tbody.innerHTML = '';
    if (sheetNoteEl) {
      const amInTop3 = Boolean(myRank && myRank.rank <= 3);
      const nextOpenRank = Math.min(4, list.length + 1);
      const ghostNums = [nextOpenRank, nextOpenRank + 1, nextOpenRank + 2];
      const ghostSlotsHtml = ghostNums
        .map(
          (n) => `
            <div class="lb-ghost-row" aria-hidden="true">
              <div class="lb-ghost-left">
                <span class="lb-ghost-rank">#${n}</span>
                <span class="lb-ghost-avt">?</span>
                <span class="lb-ghost-label">Vị trí đang trống</span>
              </div>
              <span class="lb-ghost-val">—</span>
            </div>
          `
        )
        .join('');
      const rewardHintHtml = data.rewards?.enabled
        ? `<p style="color:var(--lb-accent);font-weight:700;">🎁 Top 3 kỳ này nhận ngay: ${escapeHtml(data.rewards.top1)} • ${escapeHtml(data.rewards.top2)} • ${escapeHtml(data.rewards.top3)}</p>`
        : '';
      const ctaHtml = amInTop3
        ? `
          <div class="lb-empty-cta">
            <h4>Giữ vững ngôi vị, mời bạn bè cùng đua</h4>
            ${rewardHintHtml || '<p>Mời bạn bè mua sắm qua LiLa — nhận thêm thưởng giới thiệu hấp dẫn.</p>'}
            <button type="button" class="btn btn-primary btn-sm lb-accent-btn" data-open-referral="1">Mời bạn bè ngay</button>
          </div>
        `
        : `
          <div class="lb-empty-cta">
            <h4>Hạng #${nextOpenRank} đang chờ bạn</h4>
            ${rewardHintHtml || '<p>Chỉ cần 1 đơn mua sắm qua LiLa là có tên trên bảng vinh danh</p>'}
            <button type="button" class="btn btn-primary btn-sm lb-accent-btn" data-nav="home">Mua sắm ngay</button>
          </div>
        `;
      sheetNoteEl.innerHTML = `<div class="lb-ghost-slots">${ghostSlotsHtml}</div>${ctaHtml}`;
      sheetNoteEl.classList.remove('hidden');
    }
  } else {
    sheetNoteEl?.classList.add('hidden');
    if (listHeadingEl) {
      listHeadingEl.textContent = 'Từ hạng #4';
      listHeadingEl.classList.remove('hidden');
    }
    tableWrap?.classList.remove('hidden');

    const visibleRows = tableRows.slice(0, lbVisibleRowsCount);
    const itemsHtml = visibleRows.map((item) => renderLbListCardHtml(item, isCashback));

    // If logged-in user is ranked below the currently visible rows (e.g. outside top 20), append ··· + their card
    if (myRank && Number(myRank.rank) > 3) {
      const alreadyShown = visibleRows.some(
        (r) => r.isSelf || (currentUser && r.code && currentUser.code === r.code) || Number(r.rank) === Number(myRank.rank)
      );
      const lastVisibleRank = visibleRows.length > 0 ? Number(visibleRows[visibleRows.length - 1].rank) : 3;
      if (!alreadyShown && Number(myRank.rank) > lastVisibleRank) {
        itemsHtml.push('<li class="lb-list-ellipsis" aria-hidden="true">•••</li>');
        itemsHtml.push(renderLbListCardHtml(myRank, isCashback));
      }
    }

    // Ghost empty rows (#5, #6) ONLY when total leaderboard has 4 or 5 members
    if (list.length === 4 || list.length === 5) {
      const ghostRanks = list.length === 4 ? [5, 6] : [6];
      ghostRanks.forEach((ghostRank) => {
        itemsHtml.push(`
          <li class="lb-card-ghost" data-lb-ghost-rank="${ghostRank}">
            <span class="lb-ghost-rank">${ghostRank}</span>
            <span class="lb-ghost-copy">Chỗ trống, mua sắm để chiếm</span>
            <button type="button" class="lb-ghost-cta" data-nav="home">Mua sắm ngay</button>
          </li>
        `);
      });
    }

    tbody.innerHTML = itemsHtml.join('');

    if (moreWrap) {
      const remaining = tableRows.length - visibleRows.length;
      if (remaining > 0) {
        moreWrap.innerHTML = `<button type="button" class="lb-more-btn" id="lbLoadMoreBtn">Xem thêm (${remaining} thành viên)</button>`;
        moreWrap.classList.remove('hidden');
      } else {
        moreWrap.innerHTML = '';
        moreWrap.classList.add('hidden');
      }
    }
  }

  // 4. Real VIP Tiers Benefits Card
  const vipCardEl = document.getElementById('leaderboardVipCard');
  if (vipCardEl) {
    const tiers = Array.isArray(data.vipTiers) ? data.vipTiers : [];
    if (tiers.length > 0) {
      const myTierCode = String(currentUser?.vipTier || '').toLowerCase();
      vipCardEl.innerHTML = `
        <div class="lb-vip-head">
          <h3>Quyền lợi hạng thành viên</h3>
          <span>Tích lũy đơn đã duyệt</span>
        </div>
        <div class="lb-vip-grid">
          ${tiers
            .map((t) => {
              const shortName = String(t.name || t.code || '').replace(/^Thành viên\s+/i, '');
              const isCurrent = Boolean(authToken && myTierCode && String(t.code || '').toLowerCase() === myTierCode);
              const spendLabel = Number(t.minSpend || 0) > 0 ? `Từ ${fmtVnd(t.minSpend)}` : 'Mặc định';
              return `
                <div class="lb-vip-item${isCurrent ? ' is-current' : ''}">
                  <div class="lb-vip-item-top">
                    <span class="lb-vip-name">${renderVipBadgeSvg(t.code || t.icon, false)}<span>${escapeHtml(shortName)}</span></span>
                    <span class="lb-vip-rate">${Number(t.cashbackPercent || 0)}%</span>
                  </div>
                  <div class="lb-vip-spend">${spendLabel}${isCurrent ? ' • <span class="lb-vip-now-tag">Hạng của bạn</span>' : ''}</div>
                </div>
              `;
            })
            .join('')}
        </div>
      `;
      vipCardEl.classList.remove('hidden');
    } else {
      vipCardEl.classList.add('hidden');
    }
  }

  if (animate) {
    [podiumEl, tableWrap].forEach((el) => {
      if (!el || el.classList.contains('hidden')) return;
      el.classList.remove('lb-tab-animate');
      void el.offsetWidth;
      el.classList.add('lb-tab-animate');
    });
  }

  observeMyRankVisibility();
  checkLeaderboardRankUpCelebration(data, activeLeaderboardTab);
}

// Item 8: Lightweight GPU Confetti (1.5s) + Haptic + Shiba Rank-Up Celebration
function triggerLeaderboardCelebration({ title, sub }) {
  const disabled = safeStorage.get('lila_lb_celebrate_disabled', localStorage) === '1';
  const reducedMotion = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (disabled) return;

  if (!reducedMotion && navigator.vibrate) {
    try { navigator.vibrate([25, 40, 25]); } catch {}
  }

  if (!reducedMotion) {
    const layer = document.getElementById('lbConfettiLayer');
    if (layer) {
      const colors = ['#ee4d2d', '#f59e0b', '#10b981', '#3b82f6', '#fde047'];
      layer.innerHTML = '';
      for (let i = 0; i < 30; i += 1) {
        const piece = document.createElement('span');
        piece.className = 'lb-confetti-piece';
        piece.style.left = `${Math.round(Math.random() * 96 + 2)}%`;
        piece.style.background = colors[i % colors.length];
        piece.style.animationDelay = `${(Math.random() * 0.35).toFixed(2)}s`;
        piece.style.setProperty('--cx', `${Math.round((Math.random() - 0.5) * 140)}px`);
        piece.style.setProperty('--cr', `${Math.round((Math.random() > 0.5 ? 1 : -1) * (360 + Math.random() * 360))}deg`);
        layer.appendChild(piece);
      }
      layer.classList.remove('hidden');
      setTimeout(() => {
        layer.classList.add('hidden');
        layer.innerHTML = '';
      }, 1750);
    }
  }

  const modal = document.getElementById('lbCelebrateModal');
  const titleEl = document.getElementById('lbCelebrateTitle');
  const subEl = document.getElementById('lbCelebrateSub');
  if (titleEl) titleEl.textContent = title || 'Chúc mừng bạn vừa lên hạng!';
  if (subEl) subEl.textContent = sub || 'Chia sẻ ngay thành tích của bạn với bạn bè nhé!';
  if (modal) modal.classList.remove('hidden');
}

function checkLeaderboardRankUpCelebration(data, mode) {
  if (!authToken || !currentUser || !currentUser.code || !data) return;
  const viewEl = document.getElementById('view-leaderboard');
  if (!viewEl || !viewEl.classList.contains('active')) return;

  const isCashback = mode === 'cashback';
  const myRank = isCashback ? data.myRankCashback : data.myRankSpend;
  const rankKey = `lila_last_seen_rank_${currentUser.code}_${mode}`;
  const tierKey = `lila_last_seen_tier_${currentUser.code}`;

  if (myRank && Number.isFinite(Number(myRank.rank))) {
    const currRank = Number(myRank.rank);
    const prevRaw = safeStorage.get(rankKey, localStorage);
    safeStorage.set(rankKey, String(currRank), localStorage);
    if (prevRaw) {
      const prevRank = Number(prevRaw);
      if (Number.isFinite(prevRank) && currRank < prevRank) {
        const boardName = isCashback ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
        triggerLeaderboardCelebration({
          title: `Bạn vừa lên hạng #${currRank}!`,
          sub: `Tuyệt vời! Bạn đã thăng hạng từ #${prevRank} lên #${currRank} bảng ${boardName}.`
        });
        return;
      }
    }
  }

  const tierOrder = ['bronze', 'silver', 'gold', 'diamond'];
  const currTierCode = String(data.myVipTier?.code || currentUser.vipTier || '').toLowerCase();
  const currTierIdx = tierOrder.indexOf(currTierCode);
  if (currTierIdx >= 0) {
    const prevTierCode = safeStorage.get(tierKey, localStorage);
    safeStorage.set(tierKey, currTierCode, localStorage);
    if (prevTierCode) {
      const prevTierIdx = tierOrder.indexOf(prevTierCode);
      if (prevTierIdx >= 0 && currTierIdx > prevTierIdx) {
        const shortName = String(data.myVipTier?.name || currTierCode).replace(/^Thành viên\s+/i, '');
        triggerLeaderboardCelebration({
          title: `Chúc mừng lên hạng ${shortName}!`,
          sub: `Bạn đã mở khóa mức hoàn tiền ${data.myVipTier?.cashbackPercent || ''}% cho đơn hàng mới.`
        });
      }
    }
  }
}

on('closeLbCelebrateBtn', 'click', () => {
  document.getElementById('lbCelebrateModal')?.classList.add('hidden');
});

on('lbCelebrateShareBtn', 'click', () => {
  document.getElementById('lbCelebrateModal')?.classList.add('hidden');
  openLeaderboardShareModal();
});

async function loadPublicLeaderboard(periodOverride) {
  if (periodOverride === 'weekly' || periodOverride === 'monthly' || periodOverride === 'yearly' || periodOverride === 'all_time' || periodOverride === 'season') {
    if (periodOverride !== activeLeaderboardPeriod) {
      lbVisibleRowsCount = 8;
    }
    activeLeaderboardPeriod = periodOverride;
  }
  const tbody = document.getElementById('leaderboardTableBody');
  const tableWrap = document.getElementById('leaderboardTableWrap');
  try {
    const q = activeLeaderboardPeriod ? `?period=${encodeURIComponent(activeLeaderboardPeriod)}` : '';
    const data = await apiFetch(`/api/leaderboard${q}`);
    latestLeaderboardData = data;
    if (data?.season?.activePeriod) {
      activeLeaderboardPeriod = data.season.activePeriod;
    }
    renderLeaderboardTable(activeLeaderboardTab);
  } catch (err) {
    tableWrap?.classList.remove('hidden');
    if (tbody) {
      tbody.innerHTML = `<li class="lb-error-card"><div class="lb-error-box"><span>${escapeHtml(err.message || 'Không thể tải bảng xếp hạng.')}</span><button type="button" class="btn btn-outline btn-sm" id="lbRetryBtn">Thử lại</button></div></li>`;
    }
  }
}

function buildLeaderboardShareDeepLink() {
  const refCode = currentUser?.code || '';
  const tab = activeLeaderboardTab === 'cashback' ? 'cashback' : 'spend';
  if (!refCode) return `${window.location.origin}/?src=lb_share&tab=${tab}`;
  return `${window.location.origin}/?ref=${encodeURIComponent(refCode)}&src=lb_share&tab=${tab}`;
}

function revokeLbShareObjectUrl() {
  if (lbShareObjectUrl) {
    try { URL.revokeObjectURL(lbShareObjectUrl); } catch {}
    lbShareObjectUrl = '';
  }
  lbShareBlob = null;
  const img = document.getElementById('lbSharePreviewImg');
  if (img) {
    img.removeAttribute('src');
    img.classList.add('hidden');
  }
}

function setLbShareUiState(nextState, errMsg = '') {
  lbShareState = nextState;
  const loadingEl = document.getElementById('lbShareLoading');
  const errorEl = document.getElementById('lbShareError');
  const errorTextEl = document.getElementById('lbShareErrorText');
  const imgEl = document.getElementById('lbSharePreviewImg');
  const nativeBtn = document.getElementById('lbShareNativeBtn');
  const dlBtn = document.getElementById('lbShareDownloadBtn');

  loadingEl?.classList.toggle('hidden', nextState !== 'generating');
  errorEl?.classList.toggle('hidden', nextState !== 'error');
  if (nextState === 'error' && errorTextEl && errMsg) {
    errorTextEl.textContent = errMsg;
  }
  imgEl?.classList.toggle('hidden', nextState !== 'ready' && nextState !== 'sharing');

  const actionsDisabled = nextState === 'generating' || nextState === 'error' || nextState === 'sharing';
  if (nativeBtn) {
    nativeBtn.disabled = actionsDisabled;
    nativeBtn.textContent = nextState === 'sharing' ? 'Đang chia sẻ...' : 'Chia sẻ ngay';
  }
  if (dlBtn) {
    dlBtn.disabled = nextState === 'generating' || nextState === 'error';
  }
}

function closeLeaderboardShareModal({ fromPopState = false } = {}) {
  const modal = document.getElementById('lbShareModal');
  const wasOpen = modal && !modal.classList.contains('hidden');
  if (modal) modal.classList.add('hidden');
  lbShareRenderSeq += 1;
  revokeLbShareObjectUrl();
  lbShareState = 'idle';
  if (wasOpen && lbSharePushedHistory && !fromPopState) {
    lbSharePushedHistory = false;
    try { window.history.back(); } catch {}
  } else if (fromPopState) {
    lbSharePushedHistory = false;
  }
}

function ensureLeaderboardShareModule() {
  if (window.LiLaLeaderboardShare && typeof window.LiLaLeaderboardShare.encodeQrMatrix === 'function') {
    return Promise.resolve(window.LiLaLeaderboardShare);
  }
  if (lbShareScriptPromise) return lbShareScriptPromise;
  lbShareScriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/leaderboardShare.js?v=2';
    s.onload = () => resolve(window.LiLaLeaderboardShare);
    s.onerror = () => {
      lbShareScriptPromise = null;
      reject(new Error('Không thể tải mô-đun tạo ảnh chia sẻ.'));
    };
    document.head.appendChild(s);
  });
  return lbShareScriptPromise;
}

async function renderCurrentShareCanvas() {
  const canvas = document.getElementById('lbShareCanvas');
  const imgEl = document.getElementById('lbSharePreviewImg');
  const hideCheck = document.getElementById('lbShareHideAmountCheck');
  if (!canvas || !lbCurrentSharePayload) return;

  const seq = ++lbShareRenderSeq;
  revokeLbShareObjectUrl();
  setLbShareUiState('generating');

  try {
    const mod = await ensureLeaderboardShareModule();
    if (seq !== lbShareRenderSeq) return;
    await mod.renderAchievementCard(canvas, {
      ...lbCurrentSharePayload,
      ratio: lbShareActiveRatio,
      hideAmount: Boolean(hideCheck?.checked),
      shareUrl: buildLeaderboardShareDeepLink()
    });
    if (seq !== lbShareRenderSeq) return;

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (seq !== lbShareRenderSeq) return;
    if (!blob) throw new Error('Không thể xuất ảnh PNG từ bộ nhớ trình duyệt.');

    lbShareBlob = blob;
    lbShareObjectUrl = URL.createObjectURL(blob);
    if (imgEl) {
      imgEl.src = lbShareObjectUrl;
    }
    setLbShareUiState('ready');
  } catch (err) {
    if (seq !== lbShareRenderSeq) return;
    setLbShareUiState('error', err?.message || 'Không thể tạo ảnh chia sẻ. Vui lòng thử lại.');
  }
}

async function openLeaderboardShareModal() {
  const modal = document.getElementById('lbShareModal');
  // Prevent opening multiple popups or spamming while generating
  if (lbShareState === 'generating' && modal && !modal.classList.contains('hidden')) {
    return;
  }
  const data = latestLeaderboardData;
  const isCashback = activeLeaderboardTab === 'cashback';
  const myRank = isCashback ? data?.myRankCashback : data?.myRankSpend;
  if (!myRank) {
    showToast('Bạn cần có ít nhất 1 đơn duyệt để tạo ảnh chia sẻ thành tích.');
    return;
  }
  lbCurrentSharePayload = {
    mode: activeLeaderboardTab,
    rank: myRank.rank,
    displayName: myRank.displayName || currentUser?.name || 'Thành viên LiLa',
    avatarUrl: myRank.avatarUrl || currentUser?.avatarUrl || '',
    isAnonymous: Boolean(currentUser?.leaderboardAnonymous || myRank.isAnonymous),
    vipTierName: myRank.vipTierName || '',
    totalSpend: myRank.totalSpend,
    totalCashback: myRank.totalCashback,
    seasonLabel: data?.season?.label || 'Toàn thời gian',
    refCode: currentUser?.code || ''
  };
  const hideCheck = document.getElementById('lbShareHideAmountCheck');
  if (hideCheck) {
    hideCheck.checked = Boolean(currentUser?.leaderboardHideAmount);
  }
  const statsEl = document.getElementById('lbShareStatsHint');
  if (statsEl) {
    const st = data?.myShareStats || { clicks: 0, registrations: 0 };
    if (st.clicks > 0 || st.registrations > 0) {
      statsEl.textContent = `Ảnh chia sẻ của bạn đã thu hút ${st.clicks} lượt quét & ${st.registrations} bạn đăng ký!`;
      statsEl.classList.remove('hidden');
    } else {
      statsEl.classList.add('hidden');
    }
  }
  if (modal && modal.classList.contains('hidden')) {
    modal.classList.remove('hidden');
    try {
      window.history.pushState({ lbShareOpen: true }, '');
      lbSharePushedHistory = true;
    } catch {}
  }
  await renderCurrentShareCanvas();
}

on('lbShareHideAmountCheck', 'change', () => {
  if (lbShareState === 'idle') return;
  renderCurrentShareCanvas();
});

on('lbShareRetryBtn', 'click', () => {
  renderCurrentShareCanvas();
});

on('closeLbShareModalBtn', 'click', () => {
  closeLeaderboardShareModal();
});

on('lbShareDownloadBtn', 'click', () => {
  const canvas = document.getElementById('lbShareCanvas');
  if (!lbShareObjectUrl && !canvas) return;
  const link = document.createElement('a');
  link.download = `lila-top-${lbCurrentSharePayload?.rank || 1}-${lbShareActiveRatio}.png`;
  link.href = lbShareObjectUrl || canvas.toDataURL('image/png');
  document.body.appendChild(link);
  link.click();
  link.remove();
  showToast('Đã tải ảnh thành tích PNG!');
});

on('lbShareCopyLinkBtn', 'click', async () => {
  const shareUrl = buildLeaderboardShareDeepLink();
  const refCode = currentUser?.code || '';
  const titleText = activeLeaderboardTab === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
  const text = refCode
    ? `Tôi đang đứng Top #${lbCurrentSharePayload?.rank || 1} ${titleText} tại LiLa Cashback! Mua sắm hoàn tiền cùng mình trên LiLa, nhập mã ${refCode} để nhận ưu đãi: ${shareUrl}`
    : `Tôi đang đứng Top #${lbCurrentSharePayload?.rank || 1} ${titleText} tại LiLa Cashback! ${shareUrl}`;
  try {
    await navigator.clipboard.writeText(text);
    showToast('Đã sao chép lời mời kèm link giới thiệu!');
  } catch {
    showToast(shareUrl);
  }
});

on('lbShareNativeBtn', 'click', async () => {
  if (lbShareState !== 'ready') return;
  const shareUrl = buildLeaderboardShareDeepLink();
  const titleText = activeLeaderboardTab === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa';
  const shareText = `Tôi đang đứng Top #${lbCurrentSharePayload?.rank || 1} ${titleText} tại LiLa Cashback!`;

  if (navigator.share) {
    setLbShareUiState('sharing');
    try {
      const file = lbShareBlob
        ? new File([lbShareBlob], `lila-top-${lbCurrentSharePayload?.rank || 1}-${lbShareActiveRatio}.png`, { type: 'image/png' })
        : null;
      if (file && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ title: 'Thành tích LiLa Cashback', text: shareText, url: shareUrl, files: [file] });
        setLbShareUiState('ready');
        return;
      }
      await navigator.share({ title: 'Thành tích LiLa Cashback', text: shareText, url: shareUrl });
      setLbShareUiState('ready');
      return;
    } catch (err) {
      setLbShareUiState('ready');
      if (err && err.name === 'AbortError') return;
    }
  }
  // Fallback when browser does not support Web Share API: download PNG with clear feedback
  document.getElementById('lbShareDownloadBtn')?.click();
  showToast('Trình duyệt không hỗ trợ chia sẻ trực tiếp — đã tải ảnh PNG để bạn chia sẻ!');
});

if (typeof window !== 'undefined') {
  window.addEventListener('popstate', () => {
    const modal = document.getElementById('lbShareModal');
    if (modal && !modal.classList.contains('hidden')) {
      closeLeaderboardShareModal({ fromPopState: true });
    }
  });
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const shareModal = document.getElementById('lbShareModal');
    if (shareModal && (!shareModal.classList.contains('hidden') || lbShareObjectUrl)) {
      closeLeaderboardShareModal();
      return;
    }
    const celModal = document.getElementById('lbCelebrateModal');
    if (celModal && !celModal.classList.contains('hidden')) {
      celModal.classList.add('hidden');
      return;
    }
    const vipSheet = document.getElementById('lbVipSheetOverlay');
    if (vipSheet && vipSheet.classList.contains('is-open')) {
      closeLbVipSheet();
    }
  });
}

document.addEventListener('click', (e) => {
  const lbBtn = e.target.closest('[data-lb-tab]');
  if (lbBtn) {
    renderLeaderboardTable(lbBtn.getAttribute('data-lb-tab'), { animate: true });
    return;
  }
  const periodBtn = e.target.closest('[data-lb-period]');
  if (periodBtn) {
    const nextPeriod = periodBtn.getAttribute('data-lb-period');
    if (nextPeriod && nextPeriod !== activeLeaderboardPeriod) {
      loadPublicLeaderboard(nextPeriod);
    }
    return;
  }
  if (e.target.closest('[data-lb-share]')) {
    openLeaderboardShareModal();
    return;
  }
  const ratioBtn = e.target.closest('[data-lb-share-ratio]');
  if (ratioBtn) {
    const nextRatio = ratioBtn.getAttribute('data-lb-share-ratio') === 'square' ? 'square' : 'story';
    if (nextRatio !== lbShareActiveRatio) {
      lbShareActiveRatio = nextRatio;
      document.querySelectorAll('[data-lb-share-ratio]').forEach((b) => {
        const isAct = b.getAttribute('data-lb-share-ratio') === lbShareActiveRatio;
        b.classList.toggle('active', isAct);
        b.setAttribute('aria-selected', isAct ? 'true' : 'false');
      });
      renderCurrentShareCanvas().catch(() => {});
    }
    return;
  }
  if (e.target.closest('[data-open-vip-sheet]')) {
    openLbVipSheet();
    return;
  }
  if (e.target.closest('#closeLbVipSheetBtn') || e.target.id === 'lbVipSheetOverlay') {
    closeLbVipSheet();
    return;
  }
  if (e.target.closest('[data-open-referral]')) {
    if (typeof switchView === 'function') switchView('account');
    setTimeout(() => {
      if (typeof setReferralSheetOpen === 'function') {
        setReferralSheetOpen(true);
        return;
      }
      const refBtn = document.getElementById('openReferralSheetBtn');
      if (refBtn && getComputedStyle(refBtn).display !== 'none') {
        refBtn.click();
      } else {
        document.getElementById('referralSheetOverlay')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 120);
    return;
  }
  if (e.target.closest('[data-lb-enable-public]')) {
    setLeaderboardPrivacy(false);
    return;
  }
  if (e.target.id === 'lbShareModal') {
    closeLeaderboardShareModal();
    return;
  }
  if (e.target.closest('#lbLoadMoreBtn')) {
    lbVisibleRowsCount += 10;
    renderLeaderboardTable(activeLeaderboardTab);
    return;
  }
  if (e.target.closest('#lbRetryBtn')) {
    const tbody = document.getElementById('leaderboardTableBody');
    if (tbody) {
      tbody.innerHTML = '<li class="lb-skeleton-card"><div class="skeleton-row"><div class="skeleton-line w-60"></div><div class="skeleton-line w-30"></div></div></li>';
    }
    loadPublicLeaderboard();
    return;
  }
  if (e.target.closest('#lbJumpToMyRankBtn')) {
    const target = document.querySelector('#view-leaderboard .is-me');
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    return;
  }
  if (e.target.closest('#lbBackToTopBtn')) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  const recentChip = e.target.closest('[data-recent-url]');
  if (recentChip) {
    const url = recentChip.getAttribute('data-recent-url');
    if (url && productUrlInput) {
      productUrlInput.value = url;
      clearInputBtn?.classList.remove('hidden');
      handleGetCashbackLink();
    }
  }
});

if (typeof window !== 'undefined') {
  window.addEventListener('scroll', () => {
    const btn = document.getElementById('lbBackToTopBtn');
    const lbView = document.getElementById('view-leaderboard');
    if (!btn || !lbView) return;
    const shouldShow = lbView.classList.contains('active') && (window.scrollY || 0) > 360;
    btn.classList.toggle('hidden', !shouldShow);
  }, { passive: true });
}

// ================= RECENT CONVERTED LINKS (LOCAL HISTORY, MAX 3) =================
const RECENT_LINKS_STORAGE_KEY = 'lila_recent_links_v1';

function loadRecentConvertedLinks() {
  try {
    const raw = localStorage.getItem(RECENT_LINKS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x.url === 'string').slice(0, 3) : [];
  } catch {
    return [];
  }
}

function renderRecentConvertedLinks() {
  const strip = document.getElementById('recentLinksStrip');
  if (!strip) return;
  const list = loadRecentConvertedLinks();
  if (!list.length) {
    strip.classList.add('hidden');
    strip.innerHTML = '';
    return;
  }
  strip.classList.remove('hidden');
  strip.innerHTML =
    '<span class="recent-links-label">Vừa tạo:</span>' +
    list
      .map((item) => {
        const prefix = item.platform === 'tiktok' ? 'TikTok' : 'Shopee';
        const shortTitle = String(item.title || prefix).slice(0, 22);
        return `<button type="button" class="recent-link-chip" data-recent-url="${escapeHtml(item.url)}" title="${escapeHtml(item.title || item.url)}">${escapeHtml(shortTitle)}</button>`;
      })
      .join('');
}

function saveRecentConvertedLink(entry) {
  if (!entry || !entry.url) return;
  try {
    const current = loadRecentConvertedLinks().filter((x) => x.url !== entry.url);
    current.unshift({
      url: String(entry.url).slice(0, 500),
      title: String(entry.title || '').slice(0, 80),
      platform: entry.platform === 'tiktok' ? 'tiktok' : 'shopee'
    });
    localStorage.setItem(RECENT_LINKS_STORAGE_KEY, JSON.stringify(current.slice(0, 3)));
    renderRecentConvertedLinks();
  } catch {
    // Ignore storage quota errors
  }
}

function setWithdrawSheetOpen(isOpen) {
  const overlay = document.getElementById('withdrawSheetOverlay');
  if (!overlay) return;
  overlay.classList.toggle('is-open', Boolean(isOpen));
  overlay.setAttribute('aria-modal', isOpen ? 'true' : 'false');
  document.body.classList.toggle('sheet-lock', Boolean(isOpen));
}

on('walletQuickWithdrawBtn', 'click', () => {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches) {
    setWithdrawSheetOpen(true);
    setTimeout(() => document.getElementById('withdrawAmountInput')?.focus(), 260);
    return;
  }
  const panel = document.getElementById('withdrawPanel');
  if (panel) {
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => document.getElementById('withdrawAmountInput')?.focus(), 320);
  }
});

on('closeWithdrawSheetBtn', 'click', () => setWithdrawSheetOpen(false));
on('withdrawSheetOverlay', 'click', (e) => {
  if (e.target && e.target.id === 'withdrawSheetOverlay') {
    setWithdrawSheetOpen(false);
  }
});

// Withdraw live VND formatted preview + quick amount chips
function updateWithdrawAmountPreview() {
  const inp = document.getElementById('withdrawAmountInput');
  const prev = document.getElementById('withdrawAmountPreview');
  if (!inp || !prev) return;
  const val = Number(inp.value || 0);
  if (Number.isFinite(val) && val > 0) {
    prev.textContent = `Số tiền rút: ${fmtVnd(val)}`;
    prev.classList.remove('hidden');
  } else {
    prev.textContent = '';
    prev.classList.add('hidden');
  }
}

on('withdrawAmountInput', 'input', updateWithdrawAmountPreview);
document.querySelectorAll('.wd-quick-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const inp = document.getElementById('withdrawAmountInput');
    if (!inp) return;
    const raw = chip.getAttribute('data-wd-amount');
    if (raw === 'max') {
      document.getElementById('btnMaxWithdraw')?.click();
    } else {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) inp.value = String(n);
    }
    updateWithdrawAmountPreview();
    try { navigator.vibrate?.(10); } catch {}
  });
});

// Order Search Clear Button
const ordSearchInp = document.getElementById('userOrderSearchInput');
const ordSearchClear = document.getElementById('clearOrderSearchBtn');
if (ordSearchInp && ordSearchClear) {
  const syncOrdClear = () => ordSearchClear.classList.toggle('hidden', !ordSearchInp.value.trim());
  ordSearchInp.addEventListener('input', syncOrdClear);
  ordSearchClear.addEventListener('click', () => {
    ordSearchInp.value = '';
    syncOrdClear();
    loadUserOrdersPage(1);
    ordSearchInp.focus();
  });
}

// Swipe-down-to-close on mobile Bottom Sheets (#withdrawSheetOverlay & #referralSheetOverlay)
function attachSwipeDownToClose(overlayId, panelSelector, closeFn) {
  const overlay = document.getElementById(overlayId);
  const panel = overlay?.querySelector(panelSelector);
  if (!overlay || !panel) return;
  let startY = 0;
  let dragging = false;
  panel.addEventListener('touchstart', (e) => {
    if (panel.scrollTop > 0 || !overlay.classList.contains('is-open')) return;
    startY = e.touches[0].clientY;
    dragging = true;
  }, { passive: true });
  panel.addEventListener('touchend', (e) => {
    if (!dragging) return;
    dragging = false;
    const deltaY = (e.changedTouches?.[0]?.clientY || startY) - startY;
    if (deltaY > 75) closeFn();
  }, { passive: true });
}
attachSwipeDownToClose('withdrawSheetOverlay', '.app-sheet-panel', () => setWithdrawSheetOpen(false));
attachSwipeDownToClose('referralSheetOverlay', '.referral-card', () => setReferralSheetOpen(false));
attachSwipeDownToClose('orderDetailSheetOverlay', '.order-detail-sheet', () => closeOrderDetailSheet());

// Auto-blur URL input when clicking Get Cashback Link so mobile keyboard reveals result card
on('getCashbackLinkBtn', 'click', () => {
  if (typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 640px)').matches) {
    document.getElementById('productUrlInput')?.blur();
  }
});

// Mobile Pull-to-Refresh on Orders, Wallet & Leaderboard
(function initMobilePullToRefresh() {
  if (typeof window.matchMedia !== 'function' || !window.matchMedia('(max-width: 768px)').matches) return;
  const indicator = document.createElement('div');
  indicator.className = 'ptr-indicator';
  indicator.textContent = 'Thả ra để làm mới...';
  document.body.appendChild(indicator);
  let startY = 0;
  let pulling = false;
  let triggered = false;
  window.addEventListener('touchstart', (e) => {
    if (window.scrollY > 2 || document.body.classList.contains('sheet-lock')) return;
    startY = e.touches[0].clientY;
    pulling = true;
    triggered = false;
  }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (!pulling) return;
    const dy = e.touches[0].clientY - startY;
    if (dy > 65 && window.scrollY <= 2) {
      indicator.classList.add('is-visible');
      triggered = true;
    } else if (dy < 30) {
      indicator.classList.remove('is-visible');
      triggered = false;
    }
  }, { passive: true });
  window.addEventListener('touchend', () => {
    if (!pulling) return;
    pulling = false;
    indicator.classList.remove('is-visible');
    if (!triggered) return;
    triggered = false;
    const activeView = document.querySelector('.view-section.active')?.id;
    if (activeView === 'view-orders' && typeof loadUserOrdersPage === 'function') {
      loadUserOrdersPage(1);
      showToast('Đang làm mới danh sách đơn hàng...');
    } else if (activeView === 'view-wallet' && typeof loadUserDashboard === 'function') {
      loadUserDashboard();
      showToast('Đang cập nhật số dư ví...');
    } else if (activeView === 'view-leaderboard' && typeof loadPublicLeaderboard === 'function') {
      loadPublicLeaderboard();
      showToast('Đang cập nhật bảng xếp hạng...');
    }
  }, { passive: true });
})();

// PWA Share Target: handle ?shared_url= / ?text= / ?url= shared from Shopee/TikTok on Android
(function handlePwaShareTarget() {
  try {
    const params = new URLSearchParams(window.location.search);
    const shared = params.get('shared_url') || params.get('url') || params.get('text') || '';
    if (!shared.trim()) return;
    const urlInput = document.getElementById('productUrlInput');
    if (urlInput) {
      urlInput.value = shared.trim();
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
      const cleanUrl = window.location.pathname + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);
      setTimeout(() => document.getElementById('getCashbackLinkBtn')?.click(), 300);
    }
  } catch {}
})();

on('walletQuickHistoryBtn', 'click', () => {
  const panel = document.getElementById('walletHistoryPanel');
  if (panel) {
    panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
});

// ================= USER AVATAR CROPPER & UPLOADER =================
(function initUserAvatarUploader() {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const MAX_SOURCE_BYTES = 8 * 1024 * 1024; // 8 MB source image limit (downscaled smoothly before upload)
  const MAX_WORK_DIM = 1400; // Cap working bitmap dimension to avoid mobile RAM spikes on 12-48MP photos
  const OUTPUT_SIZE = 320; // Crisp 320x320 square avatar (~18-45 KB WebP)
  const MIN_ZOOM = 1;
  const MAX_ZOOM = 3;
  const ZOOM_STEP = 0.2;
  const ALLOWED_TYPES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);

  const avatarBtn = document.getElementById('accountAvatarBtn');
  const fileInput = document.getElementById('avatarFileInput');
  const spinnerEl = document.getElementById('accountAvatarSpinner');
  const cropModal = document.getElementById('avatarCropModal');
  const cropStage = document.getElementById('avatarCropStage');
  const cropCanvas = document.getElementById('avatarCropCanvas');
  const zoomSlider = document.getElementById('avatarZoomSlider');
  const zoomOutBtn = document.getElementById('avatarZoomOutBtn');
  const zoomInBtn = document.getElementById('avatarZoomInBtn');
  const zoomValueEl = document.getElementById('avatarZoomValue');
  const resetBtn = document.getElementById('avatarCropResetBtn');
  const closeBtn = document.getElementById('avatarCropCloseBtn');
  const cancelBtn = document.getElementById('avatarCropCancelBtn');
  const confirmBtn = document.getElementById('avatarCropConfirmBtn');
  const confirmLabelEl = document.getElementById('avatarCropConfirmLabel');
  const saveSpinnerEl = document.getElementById('avatarSaveSpinner');
  const errorEl = document.getElementById('avatarCropError');

  if (!avatarBtn || !fileInput || !cropModal || !cropCanvas) return;

  let isAvatarUploading = false;
  let activeSource = null; // { drawable, width, height, dispose() }
  let activeObjectUrl = null;
  let baseScale = 1;
  let zoom = 1;
  let offsetX = 0;
  let offsetY = 0;
  const activePointers = new Map();
  let dragState = null;
  let pinchState = null;
  let renderRafId = null;

  function setCropError(msg) {
    if (!errorEl) return;
    if (msg) {
      errorEl.textContent = msg;
      errorEl.classList.remove('hidden');
    } else {
      errorEl.textContent = '';
      errorEl.classList.add('hidden');
    }
  }

  function revokeActiveObjectUrl() {
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {}
      activeObjectUrl = null;
    }
  }

  function disposeActiveSource() {
    if (activeSource) {
      try {
        activeSource.dispose?.();
      } catch {}
      activeSource = null;
    }
    revokeActiveObjectUrl();
  }

  function syncZoomControls() {
    if (zoomSlider) zoomSlider.value = zoom.toFixed(2);
    if (zoomValueEl) zoomValueEl.textContent = `${zoom.toFixed(1)}x`;
    if (zoomOutBtn) zoomOutBtn.disabled = isAvatarUploading || !activeSource || zoom <= MIN_ZOOM + 0.005;
    if (zoomInBtn) zoomInBtn.disabled = isAvatarUploading || !activeSource || zoom >= MAX_ZOOM - 0.005;
    if (resetBtn) resetBtn.disabled = isAvatarUploading || !activeSource;
    if (zoomSlider) zoomSlider.disabled = isAvatarUploading || !activeSource;
    if (confirmBtn) confirmBtn.disabled = isAvatarUploading || !activeSource;
    if (cancelBtn) cancelBtn.disabled = isAvatarUploading;
    if (closeBtn) closeBtn.disabled = isAvatarUploading;
  }

  function clampOffsets() {
    if (!activeSource) return;
    const drawW = activeSource.width * baseScale * zoom;
    const drawH = activeSource.height * baseScale * zoom;
    const maxOffsetX = Math.max(0, (drawW - OUTPUT_SIZE) / 2);
    const maxOffsetY = Math.max(0, (drawH - OUTPUT_SIZE) / 2);
    offsetX = Math.max(-maxOffsetX, Math.min(maxOffsetX, offsetX));
    offsetY = Math.max(-maxOffsetY, Math.min(maxOffsetY, offsetY));
  }

  function drawCropFrame() {
    renderRafId = null;
    if (!activeSource || !cropCanvas) return;
    const ctx = cropCanvas.getContext('2d');
    if (!ctx) return;
    clampOffsets();
    ctx.clearRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);

    const drawW = activeSource.width * baseScale * zoom;
    const drawH = activeSource.height * baseScale * zoom;
    const dx = (OUTPUT_SIZE - drawW) / 2 + offsetX;
    const dy = (OUTPUT_SIZE - drawH) / 2 + offsetY;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(activeSource.drawable, dx, dy, drawW, drawH);
  }

  function scheduleCropRender() {
    if (renderRafId != null) return;
    renderRafId = requestAnimationFrame(drawCropFrame);
  }

  function setZoomKeepingCenter(nextZoom) {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(nextZoom) || MIN_ZOOM));
    if (activeSource && zoom > 0) {
      const factor = clamped / zoom;
      offsetX *= factor;
      offsetY *= factor;
    }
    zoom = clamped;
    clampOffsets();
    syncZoomControls();
    scheduleCropRender();
  }

  function closeCropModal() {
    if (isAvatarUploading) return;
    if (renderRafId != null) {
      cancelAnimationFrame(renderRafId);
      renderRafId = null;
    }
    cropModal.classList.add('hidden');
    setCropError('');
    activePointers.clear();
    dragState = null;
    pinchState = null;
    disposeActiveSource();
    const ctx = cropCanvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
    fileInput.value = '';
    syncZoomControls();
  }

  function openCropModalWithSource(source) {
    disposeActiveSource();
    activeSource = source;
    // Cover scale: fills the 320x320 square without stretching or leaving gaps
    baseScale = Math.max(OUTPUT_SIZE / source.width, OUTPUT_SIZE / source.height);
    zoom = MIN_ZOOM;
    offsetX = 0;
    offsetY = 0;
    activePointers.clear();
    dragState = null;
    pinchState = null;
    setCropError('');
    cropModal.classList.remove('hidden');
    syncZoomControls();
    drawCropFrame();
  }

  function validateSelectedFile(file) {
    if (!file) return null;
    const type = String(file.type || '').toLowerCase();
    const extMatch = /\.(jpe?g|png|webp)$/i.test(file.name || '');
    if ((!type || !ALLOWED_TYPES.has(type)) && !extMatch) {
      return 'Định dạng ảnh chưa hỗ trợ. Vui lòng chọn ảnh JPG, PNG hoặc WEBP.';
    }
    if (file.size <= 0) {
      return 'File ảnh bị lỗi hoặc trống. Vui lòng chọn ảnh khác.';
    }
    if (file.size > MAX_SOURCE_BYTES) {
      return 'Ảnh quá lớn (tối đa 8 MB). Vui lòng chọn ảnh nhẹ hơn.';
    }
    return null;
  }

  /**
   * Decode image respecting EXIF Orientation (mobile camera photos) and cap working dimensions
   * to MAX_WORK_DIM so 12MP-48MP photos never freeze mobile Safari/Chrome.
   */
  async function loadNormalizedSource(file) {
    let rawDrawable = null;
    let rawW = 0;
    let rawH = 0;
    let closeRaw = () => {};

    if (typeof createImageBitmap === 'function') {
      try {
        const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
        rawDrawable = bmp;
        rawW = bmp.width;
        rawH = bmp.height;
        closeRaw = () => {
          try { bmp.close(); } catch {}
        };
      } catch {
        rawDrawable = null;
      }
    }

    if (!rawDrawable) {
      const url = URL.createObjectURL(file);
      activeObjectUrl = url;
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('File ảnh bị hỏng hoặc không hợp lệ.'));
        el.src = url;
      });
      rawDrawable = img;
      rawW = img.naturalWidth || img.width || 0;
      rawH = img.naturalHeight || img.height || 0;
      closeRaw = () => revokeActiveObjectUrl();
    }

    if (!rawW || !rawH) {
      closeRaw();
      throw new Error('Ảnh bị lỗi hoặc không đọc được kích thước.');
    }

    // Downscale oversized photos once onto a lightweight offscreen canvas
    const longest = Math.max(rawW, rawH);
    if (longest > MAX_WORK_DIM) {
      const scale = MAX_WORK_DIM / longest;
      const w = Math.max(1, Math.round(rawW * scale));
      const h = Math.max(1, Math.round(rawH * scale));
      const workCanvas = document.createElement('canvas');
      workCanvas.width = w;
      workCanvas.height = h;
      const wctx = workCanvas.getContext('2d');
      if (wctx) {
        wctx.imageSmoothingEnabled = true;
        wctx.imageSmoothingQuality = 'high';
        wctx.drawImage(rawDrawable, 0, 0, w, h);
        closeRaw();
        return {
          drawable: workCanvas,
          width: w,
          height: h,
          dispose: () => {
            workCanvas.width = 0;
            workCanvas.height = 0;
          }
        };
      }
    }

    return {
      drawable: rawDrawable,
      width: rawW,
      height: rawH,
      dispose: closeRaw
    };
  }

  function exportCompressedBlob() {
    // Ensure final frame is drawn synchronously before encoding
    drawCropFrame();
    return new Promise((resolve, reject) => {
      cropCanvas.toBlob(
        (webpBlob) => {
          if (webpBlob && webpBlob.type === 'image/webp' && webpBlob.size > 0) {
            return resolve(webpBlob);
          }
          // Fallback to JPEG on browsers without WebP canvas encoding (e.g. older iOS Safari)
          cropCanvas.toBlob(
            (jpegBlob) => {
              if (jpegBlob && jpegBlob.size > 0) return resolve(jpegBlob);
              return reject(new Error('Không thể xử lý ảnh trên trình duyệt này.'));
            },
            'image/jpeg',
            0.86
          );
        },
        'image/webp',
        0.86
      );
    });
  }

  avatarBtn.addEventListener('click', () => {
    if (!authToken || !currentUser) {
      showToast('Vui lòng đăng nhập để thay đổi ảnh đại diện.');
      return;
    }
    if (isAvatarUploading) {
      showToast('Đang tải ảnh đại diện lên, vui lòng chờ giây lát...');
      return;
    }
    fileInput.value = '';
    fileInput.click();
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file) return; // User cancelled picker -> no changes

    const errMsg = validateSelectedFile(file);
    if (errMsg) {
      showToast(errMsg);
      fileInput.value = '';
      return;
    }

    spinnerEl?.classList.remove('hidden');
    try {
      const normalized = await loadNormalizedSource(file);
      openCropModalWithSource(normalized);
    } catch {
      disposeActiveSource();
      showToast('File ảnh bị hỏng hoặc không hợp lệ. Vui lòng chọn ảnh JPG, PNG hoặc WEBP.');
      fileInput.value = '';
    } finally {
      spinnerEl?.classList.add('hidden');
    }
  });

  // Pointer/Touch drag (1 finger) & Pinch-to-Zoom (2 fingers) inside circular crop stage
  if (cropStage) {
    const getPinchMetrics = () => {
      const pts = [...activePointers.values()];
      if (pts.length < 2) return null;
      const dx = pts[1].x - pts[0].x;
      const dy = pts[1].y - pts[0].y;
      return {
        dist: Math.max(1, Math.hypot(dx, dy)),
        midX: (pts[0].x + pts[1].x) / 2,
        midY: (pts[0].y + pts[1].y) / 2
      };
    };

    cropStage.addEventListener('pointerdown', (e) => {
      if (!activeSource || isAvatarUploading) return;
      e.preventDefault();
      cropStage.setPointerCapture?.(e.pointerId);
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

      if (activePointers.size === 1) {
        dragState = {
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          startOffsetX: offsetX,
          startOffsetY: offsetY
        };
        pinchState = null;
      } else if (activePointers.size === 2) {
        const m = getPinchMetrics();
        if (m) {
          pinchState = {
            startDist: m.dist,
            startZoom: zoom,
            startMidX: m.midX,
            startMidY: m.midY,
            startOffsetX: offsetX,
            startOffsetY: offsetY
          };
          dragState = null;
        }
      }
    });

    cropStage.addEventListener('pointermove', (e) => {
      if (!activeSource || isAvatarUploading || !activePointers.has(e.pointerId)) return;
      e.preventDefault();
      activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const stageRect = cropStage.getBoundingClientRect();
      const ratioX = OUTPUT_SIZE / Math.max(1, stageRect.width);
      const ratioY = OUTPUT_SIZE / Math.max(1, stageRect.height);

      if (activePointers.size >= 2 && pinchState) {
        const m = getPinchMetrics();
        if (!m) return;
        const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, pinchState.startZoom * (m.dist / pinchState.startDist)));
        const factor = nextZoom / Math.max(0.01, pinchState.startZoom);
        offsetX = pinchState.startOffsetX * factor + (m.midX - pinchState.startMidX) * ratioX;
        offsetY = pinchState.startOffsetY * factor + (m.midY - pinchState.startMidY) * ratioY;
        zoom = nextZoom;
        clampOffsets();
        syncZoomControls();
        scheduleCropRender();
        return;
      }

      if (dragState && dragState.pointerId === e.pointerId) {
        offsetX = dragState.startOffsetX + (e.clientX - dragState.startX) * ratioX;
        offsetY = dragState.startOffsetY + (e.clientY - dragState.startY) * ratioY;
        scheduleCropRender();
      }
    });

    const handlePointerEnd = (e) => {
      activePointers.delete(e.pointerId);
      if (activePointers.size === 1) {
        const [[remainId, pt]] = activePointers.entries();
        dragState = {
          pointerId: remainId,
          startX: pt.x,
          startY: pt.y,
          startOffsetX: offsetX,
          startOffsetY: offsetY
        };
        pinchState = null;
      } else {
        dragState = null;
        pinchState = null;
      }
    };
    cropStage.addEventListener('pointerup', handlePointerEnd);
    cropStage.addEventListener('pointercancel', handlePointerEnd);

    // Desktop mouse wheel zoom inside crop stage
    cropStage.addEventListener(
      'wheel',
      (e) => {
        if (!activeSource || isAvatarUploading) return;
        e.preventDefault();
        const delta = e.deltaY < 0 ? 0.12 : -0.12;
        setZoomKeepingCenter(zoom + delta);
      },
      { passive: false }
    );
  }

  zoomSlider?.addEventListener('input', () => {
    setZoomKeepingCenter(Number(zoomSlider.value || MIN_ZOOM));
  });

  zoomOutBtn?.addEventListener('click', () => {
    setZoomKeepingCenter(zoom - ZOOM_STEP);
  });

  zoomInBtn?.addEventListener('click', () => {
    setZoomKeepingCenter(zoom + ZOOM_STEP);
  });

  resetBtn?.addEventListener('click', () => {
    if (!activeSource || isAvatarUploading) return;
    zoom = MIN_ZOOM;
    offsetX = 0;
    offsetY = 0;
    syncZoomControls();
    scheduleCropRender();
  });

  closeBtn?.addEventListener('click', closeCropModal);
  cancelBtn?.addEventListener('click', closeCropModal);
  cropModal.addEventListener('click', (e) => {
    if (e.target === cropModal) closeCropModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !cropModal.classList.contains('hidden')) {
      closeCropModal();
    }
  });

  async function uploadAvatarBlobWithRetry(blob, signal) {
    const headers = {
      'Content-Type': blob.type || 'image/webp'
    };
    if (authToken && authToken !== '__cookie_session__' && authToken !== 'httponly_cookie_session') {
      headers.Authorization = `Bearer ${authToken}`;
    }
    return fetchRawWithAuthRetry('/api/user/avatar', {
      method: 'POST',
      headers,
      body: blob,
      signal
    });
  }

  confirmBtn?.addEventListener('click', async () => {
    if (!activeSource || isAvatarUploading) return;
    if (!authToken || !currentUser) {
      setCropError('Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.');
      return;
    }

    isAvatarUploading = true;
    setCropError('');
    syncZoomControls();
    if (confirmLabelEl) confirmLabelEl.textContent = 'Đang lưu...';
    saveSpinnerEl?.classList.remove('hidden');
    spinnerEl?.classList.remove('hidden');

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);

    try {
      const blob = await exportCompressedBlob();
      const res = await uploadAvatarBlobWithRetry(blob, controller.signal);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Không thể lưu ảnh đại diện (${res.status}).`);
      }

      if (data.user) {
        currentUser = { ...currentUser, ...data.user };
      } else if (data.avatarUrl) {
        currentUser = { ...currentUser, avatarUrl: data.avatarUrl };
      }
      safeStorage.set(
        USER_KEY,
        JSON.stringify({
          code: currentUser.code,
          name: currentUser.name,
          role: currentUser.role,
          avatarUrl: currentUser.avatarUrl || ''
        })
      );
      syncUserAvatarEverywhere(currentUser);

      // Sync own avatar immediately inside cached leaderboard if already loaded
      if (latestLeaderboardData && currentUser.code) {
        const patchList = (arr) => {
          if (!Array.isArray(arr)) return;
          for (const item of arr) {
            if (item && item.code === currentUser.code) {
              item.avatarUrl = currentUser.avatarUrl || '';
            }
          }
        };
        patchList(latestLeaderboardData.topBySpend);
        patchList(latestLeaderboardData.topByCashback);
        if (latestLeaderboardData.myRankSpend) latestLeaderboardData.myRankSpend.avatarUrl = currentUser.avatarUrl || '';
        if (latestLeaderboardData.myRankCashback) latestLeaderboardData.myRankCashback.avatarUrl = currentUser.avatarUrl || '';
        renderLeaderboardTable(activeLeaderboardTab);
      }

      isAvatarUploading = false;
      closeCropModal();
      showToast('Đã cập nhật ảnh đại diện thành công!');
    } catch (err) {
      const isNetworkErr =
        err?.name === 'AbortError' ||
        err instanceof TypeError ||
        String(err?.message || '').includes('Failed to fetch');
      const friendlyMsg = isNetworkErr
        ? 'Mất kết nối mạng khi tải ảnh. Kiểm tra Wi-Fi/4G rồi bấm Lưu để thử lại.'
        : (err?.message || 'Không thể tải ảnh đại diện. Vui lòng thử lại.');
      setCropError(friendlyMsg);
      showToast(friendlyMsg);
    } finally {
      clearTimeout(timeoutId);
      isAvatarUploading = false;
      if (confirmLabelEl) confirmLabelEl.textContent = 'Lưu ảnh đại diện';
      saveSpinnerEl?.classList.add('hidden');
      spinnerEl?.classList.add('hidden');
      syncZoomControls();
    }
  });
})();

renderRecentConvertedLinks();

// ================= HOMEPAGE DEAL DISCOVERY SHELF ("SĂN DEAL HOÀN TIỀN CAO") =================
(() => {
  const sectionEl = document.getElementById('homeDealsSection');
  const gridEl = document.getElementById('homeDealsGrid');
  const subEl = document.getElementById('homeDealsSub');
  const groupTabsEl = document.getElementById('homeDealsGroupTabs');
  const catStripEl = document.getElementById('homeDealsCatStrip');
  const moreWrapEl = document.getElementById('homeDealsMoreWrap');
  const moreBtnEl = document.getElementById('homeDealsMoreBtn');
  const disclaimerEl = document.getElementById('homeDealsDisclaimer');
  if (!sectionEl || !gridEl) return;

  let activeGroup = 'worth_buying';
  let activeCategory = 'all';
  let dealAbortController = null;
  let dealRenderSeq = 0;
  let currentItems = [];
  let visibleCount = 6;
  const clientDealCache = new Map();
  const inFlightDealBuy = new Set();
  const createdDealLinks = new Map();
  const CLIENT_CACHE_TTL_MS = 5 * 60 * 1000;

  // ERR-06: Expose clean reset hook so clearSession / account switch wipes cached deal links & DOM anchors
  resetHomeDealClientState = ({ clearDom = true } = {}) => {
    createdDealLinks.clear();
    clientDealCache.clear();
    if (clearDom && gridEl) {
      gridEl.querySelectorAll('.hd-card-feedback').forEach((el) => {
        el.innerHTML = '';
      });
    }
  };

  function getInitialVisibleCount() {
    return window.innerWidth >= 900 ? 8 : 6;
  }

  function formatCompactCount(count) {
    const n = Math.round(Number(count) || 0);
    if (n <= 0) return '';
    if (n >= 10000) return `${(n / 1000).toFixed(0)}k+`;
    if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k+`;
    return `${n.toLocaleString('vi-VN')}`;
  }

  function renderDealSkeletons() {
    const count = getInitialVisibleCount();
    gridEl.innerHTML = Array.from({ length: count })
      .map(() => '<div class="hd-skeleton-card" aria-hidden="true"></div>')
      .join('');
    if (moreWrapEl) moreWrapEl.classList.add('hidden');
  }

  function renderDealsGrid() {
    if (!currentItems.length) {
      gridEl.innerHTML =
        '<div class="hd-empty-state">Chưa có sản phẩm phù hợp trong mục này. Hãy thử chọn ngành hàng hoặc nhóm khác nhé!</div>';
      if (moreWrapEl) moreWrapEl.classList.add('hidden');
      return;
    }

    const slice = currentItems.slice(0, visibleCount);
    gridEl.innerHTML = slice
      .map((item) => {
        const isShopee = item.platform === 'shopee';
        const platLabel = isShopee ? 'Shopee' : 'TikTok';
        const safeImg = safeHttpsUrl(item.imageUrl);
        const imgHtml = safeImg
          ? `<img src="${safeImg}" alt="${escapeHtml(item.title)}" class="hd-card-img" referrerpolicy="no-referrer" loading="lazy" />`
          : `<div class="hd-card-img hd-card-img-fallback">${UI_ICONS.shoppingBagLg}</div>`;

        const highlightHtml =
          item.highlightBadge && item.highlightBadge.label
            ? `<span class="hd-highlight-badge is-${escapeHtml(item.highlightBadge.type || 'default')}">${escapeHtml(item.highlightBadge.label)}</span>`
            : '';

        const trustParts = [];
        if (Number(item.rating) > 0) trustParts.push(`⭐ ${Number(item.rating).toFixed(1)}`);
        if (Number(item.sales) > 0) trustParts.push(`Đã bán ${formatCompactCount(item.sales)}`);
        if (Number(item.sold7d) >= 20) trustParts.push(`+${formatCompactCount(item.sold7d)} tuần`);
        const trustHtml = trustParts.length
          ? `<div class="hd-trust-line">${escapeHtml(trustParts.join(' • '))}</div>`
          : '';

        const priceText = item.hasPriceRange ? `Từ ${fmtVnd(item.price)}` : fmtVnd(item.price);
        const cbText = item.estimatedCashback > 0 ? `+ ${fmtVnd(item.estimatedCashback)}` : '0đ';
        const uid = `${item.platform}:${item.productId}`;

        return `
          <article class="hd-card" data-hd-uid="${escapeHtml(uid)}">
            <div class="hd-media">
              ${imgHtml}
              <span class="hd-plat-tag is-${isShopee ? 'shopee' : 'tiktok'}">${platLabel}</span>
              ${highlightHtml}
            </div>
            <div class="hd-body">
              <div class="hd-title" title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</div>
              ${trustHtml}
              <div class="hd-pricing">
                <div class="hd-price-val">${priceText}</div>
                <div class="hd-cashback-pill">Hoàn ~ <strong>${cbText}</strong></div>
              </div>
              <button
                type="button"
                class="hd-buy-btn ${isShopee ? 'is-shopee' : 'is-tiktok'}"
                data-hd-buy-platform="${escapeHtml(item.platform)}"
                data-hd-buy-id="${escapeHtml(item.productId)}"
                data-hd-shop-id="${escapeHtml(item.shopId || '')}"
                data-hd-verify-token="${escapeHtml(item.verifyToken || '')}"
              >
                Mua nhận hoàn tiền
              </button>
              <div class="hd-card-feedback" data-hd-feedback="${escapeHtml(uid)}"></div>
            </div>
          </article>
        `;
      })
      .join('');

    if (moreWrapEl) {
      if (visibleCount < currentItems.length) {
        moreWrapEl.classList.remove('hidden');
      } else {
        moreWrapEl.classList.add('hidden');
      }
    }

    gridEl.querySelectorAll('[data-hd-buy-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const platform = btn.getAttribute('data-hd-buy-platform') || 'shopee';
        const pid = btn.getAttribute('data-hd-buy-id') || '';
        const sid = btn.getAttribute('data-hd-shop-id') || '';
        const vToken = btn.getAttribute('data-hd-verify-token') || '';
        if (pid) void handleHomeDealBuy(btn, platform, pid, sid, vToken);
      });
    });
  }

  async function handleHomeDealBuy(btnEl, platform, productId, shopId, verifyToken, options = {}) {
    const uid = `${platform}:${productId}`;
    if (inFlightDealBuy.has(uid)) return;

    const isShopee = platform === 'shopee';
    const platName = isShopee ? 'Shopee' : 'TikTok Shop';
    const endpoint = isShopee ? '/api/compare/shopee/link' : '/api/compare/tiktok/link';
    const feedbackEl = gridEl.querySelector(`[data-hd-feedback="${escapeCssAttr(uid)}"]`);

    if (!authToken && !options?.allowGuest) {
      if (feedbackEl) {
        feedbackEl.innerHTML = `
          <div class="hd-guest-note">
            ⚠️ Chưa đăng nhập — mua ngay sẽ <strong>không được hoàn tiền</strong>.
            <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
              <button type="button" class="inline-link" data-open-auth="login">Đăng nhập ngay</button>
              <button type="button" class="inline-link" data-force-guest-deal="1">Mở không hoàn tiền</button>
            </div>
          </div>
        `;
        feedbackEl.querySelector('[data-open-auth="login"]')?.addEventListener('click', () => {
          savePendingAffiliateAction({
            surface: 'home_deal',
            platform,
            productId,
            shopId: shopId || ''
          });
        });
        feedbackEl.querySelector('[data-force-guest-deal]')?.addEventListener('click', () => {
          void handleHomeDealBuy(btnEl, platform, productId, shopId, verifyToken, { ...options, allowGuest: true });
        });
      }
      showToast('Hãy đăng nhập để mua deal được hoàn tiền!', 'info');
      return;
    }

    const userScope = getAffiliateCacheUserScope();
    const sessionKey = userScope ? `${uid}:${userScope}` : '';

    const cachedDealEntry = sessionKey ? createdDealLinks.get(sessionKey) : null;
    const cachedUrl =
      cachedDealEntry && Date.now() - Number(cachedDealEntry.createdAt || 0) < AFFILIATE_LINK_CACHE_TTL_MS
        ? cachedDealEntry.url
        : '';
    if (sessionKey && cachedDealEntry && !cachedUrl) {
      createdDealLinks.delete(sessionKey);
    }
    const isMobileDeepLink = isMobileAppDeepLinkDevice();
    if (cachedUrl) {
      const rawCached = safeAppOrWebUrl(cachedUrl, true);
      const cachedMobileTarget = (isShopee && rawCached ? buildAndroidShopeeIntentUrl(rawCached) : '') || rawCached;
      const cachedOpenTarget = isMobileDeepLink ? cachedMobileTarget : (getSafeGoPath(cachedDealEntry?.goUrl) || rawCached);
      if (cachedOpenTarget) {
        if (!cachedOpenTarget.startsWith('/go/')) {
          const cachedMode = cachedOpenTarget.startsWith('intent://')
            ? 'intent'
            : isMobileDeepLink
            ? 'universal'
            : 'web';
          window.lilaAnalytics?.trackClickOpen?.({
            clickId: cachedDealEntry?.clickId || '',
            platform,
            productId,
            sourceSurface: 'home_deal_shelf',
            handoffMode: cachedMode
          });
        }
        if (isMobileDeepLink) {
          window.location.assign(cachedOpenTarget);
        } else {
          window.open(cachedOpenTarget, '_blank', 'noopener,noreferrer');
        }
        showToast(`Đang mở sản phẩm ${platName} qua link hoàn tiền!`);
        return;
      }
    }

    inFlightDealBuy.add(uid);
    const origText = btnEl.textContent;
    btnEl.disabled = true;
    btnEl.textContent = 'Đang tạo link...';
    if (feedbackEl) feedbackEl.innerHTML = '';
    const preWin = preOpenSafeAffiliateTab();

    try {
      const body = isShopee
        ? {
            itemId: productId,
            productName: btnEl.closest('.hd-card')?.querySelector('.hd-title')?.textContent?.trim() || '',
            ...(shopId ? { shopId } : {}),
            ...(verifyToken ? { verifyToken } : {}),
            source: 'home_deal_shelf',
            dealGroup: activeGroup
          }
        : {
            productId,
            productName: btnEl.closest('.hd-card')?.querySelector('.hd-title')?.textContent?.trim() || '',
            ...(verifyToken ? { verifyToken } : {}),
            source: 'home_deal_shelf',
            dealGroup: activeGroup
          };

      const res = await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify(body)
      });

      const rawUrl = safeAppOrWebUrl(res?.affiliateUrl, true);
      const rawOpenUrl = safeAppOrWebUrl(res?.openAffiliateUrl, true) || rawUrl;
      const safeGoPath = getSafeGoPath(res?.goUrl);
      if (!res?.ok || !rawUrl) {
        throw new Error(res?.error || `Không thể tạo link hoàn tiền ${platName}.`);
      }

      if (sessionKey) {
        createdDealLinks.set(sessionKey, {
          url: rawOpenUrl,
          goUrl: safeGoPath,
          clickId: res?.clickId || '',
          createdAt: Date.now()
        });
      }
      const mobileDirectTarget = (isShopee && rawOpenUrl ? buildAndroidShopeeIntentUrl(rawOpenUrl) : '') || rawOpenUrl;
      const openTargetUrl = isMobileDeepLink ? mobileDirectTarget : (safeGoPath || rawOpenUrl);
      const isAndroidIntentTarget = openTargetUrl.startsWith('intent://');
      const dealHandoffMode = isAndroidIntentTarget
        ? 'intent'
        : openTargetUrl.startsWith('/go/')
        ? 'go_redirect'
        : isMobileDeepLink
        ? 'universal'
        : 'web';
      let opened = false;
      if (isMobileDeepLink) {
        // ERR-10: Android Chrome blocks async intent:// after await apiFetch without throwing.
        // Leave opened=false for intent:// & iOS so user taps the highlighted anchor in a fresh gesture.
        if (!isIosMobileDevice() && !isAndroidIntentTarget) {
          try {
            window.lilaAnalytics?.trackClickOpen?.({
              clickId: res?.clickId || '',
              platform,
              productId,
              sourceSurface: 'home_deal_shelf',
              handoffMode: dealHandoffMode
            });
            window.location.assign(openTargetUrl);
            opened = true;
          } catch (_) {
            opened = false;
          }
        }
      } else {
        if (preWin && !preWin.closed) {
          try {
            preWin.location.replace(openTargetUrl);
            opened = true;
          } catch (_) {
            opened = false;
          }
        }
        if (!opened) {
          opened = Boolean(window.open(openTargetUrl, '_blank', 'noopener,noreferrer'));
        }
        if (opened && !openTargetUrl.startsWith('/go/')) {
          window.lilaAnalytics?.trackClickOpen?.({
            clickId: res?.clickId || '',
            platform,
            productId,
            sourceSurface: 'home_deal_shelf',
            handoffMode: dealHandoffMode
          });
        }
      }
      const safeUrlHtml = escapeHtml(openTargetUrl);
      const safeDealClickId = escapeHtml(res?.clickId || '');
      const openLinkAttrs = getAffiliateLinkTargetAttrs(platform);
      const guestNote =
        res.isLoggedIn === false
          ? '<div class="hd-guest-note">⚠️ Chưa đăng nhập — <button type="button" class="inline-link" data-open-auth="login">Đăng nhập</button> để được hoàn tiền.</div>'
          : '';

      if (feedbackEl) {
        feedbackEl.innerHTML = `
          <a href="${safeUrlHtml}" ${openLinkAttrs} data-click-id="${safeDealClickId}" data-platform="${escapeHtml(platform)}" data-product-id="${escapeHtml(productId)}" data-source-surface="home_deal_shelf" data-handoff-mode="${dealHandoffMode}" class="hd-open-now ${!opened ? 'is-highlight' : ''}">Mở ${platName} ngay</a>
          ${guestNote}
        `;
        if (isMobileDeepLink && opened && !isIosMobileDevice()) {
          setTimeout(() => {
            if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
              feedbackEl.querySelector('.hd-open-now')?.classList.add('is-highlight');
            }
          }, 700);
        }
      }
      showToast(
        opened
          ? `Đã tạo link hoàn tiền ${platName}!`
          : `Đã tạo link! Bấm "Mở ${platName} ngay" bên dưới.`
      );
    } catch (err) {
      if (preWin && !preWin.closed) {
        try { preWin.close(); } catch (_) {}
      }
      const msg = err?.message || `Không thể tạo link ${platName} lúc này.`;
      if (feedbackEl) feedbackEl.innerHTML = `<div class="hd-err-note">${escapeHtml(msg)}</div>`;
      showToast(msg);
    } finally {
      inFlightDealBuy.delete(uid);
      btnEl.disabled = false;
      btnEl.textContent = origText;
    }
  }

  async function loadHomeDeals(group, category, isInitial = false) {
    activeGroup = group;
    activeCategory = category;
    visibleCount = getInitialVisibleCount();

    const dealUserScope = getAffiliateCacheUserScope() || 'guest';
    const cacheKey = `${group}:${category}:${dealUserScope}`;
    const hit = clientDealCache.get(cacheKey);
    if (hit && hit.expiresAt > Date.now()) {
      currentItems = hit.data.items || [];
      if (subEl && hit.data.fetchedAt) {
        const t = new Date(hit.data.fetchedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
        subEl.textContent = `Cập nhật lúc ${t} • Shopee & TikTok Shop`;
      }
      renderDealsGrid();
      return;
    }

    if (dealAbortController) dealAbortController.abort();
    const controller = new AbortController();
    dealAbortController = controller;
    const seq = ++dealRenderSeq;

    renderDealSkeletons();

    try {
      const qs = new URLSearchParams({ group, category, limit: '16' });
      const data = await apiFetch(`/api/deals/home?${qs.toString()}`, {
        method: 'GET',
        signal: controller.signal,
        silentConnectionNotice: true
      });
      if (controller.signal.aborted || seq !== dealRenderSeq) return;

      if (!data?.ok || !Array.isArray(data.items)) {
        if (isInitial) sectionEl.classList.add('hidden');
        return;
      }

      clientDealCache.set(cacheKey, { data, expiresAt: Date.now() + CLIENT_CACHE_TTL_MS });
      currentItems = data.items;
      if (isInitial && currentItems.length === 0) {
        sectionEl.classList.add('hidden');
        return;
      }
      sectionEl.classList.remove('hidden');

      if (subEl && data.fetchedAt) {
        const t = new Date(data.fetchedAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
        subEl.textContent = `Cập nhật lúc ${t} • Shopee & TikTok Shop`;
      }
      if (disclaimerEl && data.disclaimer) {
        disclaimerEl.textContent = data.disclaimer;
      }
      renderDealsGrid();
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError' || seq !== dealRenderSeq) return;
      if (isInitial) {
        sectionEl.classList.add('hidden');
      } else {
        gridEl.innerHTML =
          '<div class="hd-empty-state">Tạm thời chưa tải được dữ liệu mục này. Vui lòng thử lại sau ít giây.</div>';
      }
    }
  }

  if (groupTabsEl) {
    groupTabsEl.querySelectorAll('[data-deal-group]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const g = btn.getAttribute('data-deal-group');
        if (!g || g === activeGroup) return;
        groupTabsEl.querySelectorAll('[data-deal-group]').forEach((b) => {
          const isAct = b === btn;
          b.classList.toggle('active', isAct);
          b.setAttribute('aria-selected', String(isAct));
        });
        void loadHomeDeals(g, activeCategory, false);
      });
    });
  }

  if (catStripEl) {
    catStripEl.querySelectorAll('[data-deal-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = btn.getAttribute('data-deal-cat');
        if (!c || c === activeCategory) return;
        catStripEl.querySelectorAll('[data-deal-cat]').forEach((b) => {
          const isAct = b === btn;
          b.classList.toggle('active', isAct);
          b.setAttribute('aria-selected', String(isAct));
        });
        void loadHomeDeals(activeGroup, c, false);
      });
    });
  }

  if (moreBtnEl) {
    moreBtnEl.addEventListener('click', () => {
      visibleCount += getInitialVisibleCount();
      renderDealsGrid();
    });
  }

  // Non-blocking lazy load after initial homepage paint
  setTimeout(() => {
    void loadHomeDeals(activeGroup, activeCategory, true);
  }, 200);
})();

// Customer outbound affiliate click & copy tracker (Đợt 3 P0-5 — captures clickId across Direct, Compare, Deals, /go/, intent:// & Copy)
(() => {
  document.addEventListener('click', (e) => {
    const tracker = window.lilaAnalytics;
    if (!tracker) return;

    const copyEl = e.target.closest('[data-copy][data-click-id]');
    if (copyEl) {
      const clickId = String(copyEl.getAttribute('data-click-id') || '').trim();
      if (clickId && typeof tracker.trackClickOpen === 'function') {
        tracker.trackClickOpen({
          clickId,
          platform: copyEl.getAttribute('data-platform') || 'shopee',
          productId: copyEl.getAttribute('data-product-id') || '',
          sourceSurface: copyEl.getAttribute('data-source-surface') || 'direct_convert',
          handoffMode: 'copy'
        });
      }
      return;
    }

    const link = e.target.closest('a[href]');
    if (!link) return;
    const href = String(link.getAttribute('href') || '');
    const explicitClickId = String(link.getAttribute('data-click-id') || '').trim();
    const isGoPath = /^\/go\/([A-Za-z0-9_-]{4,64})$/.test(href);
    const isIntentShopee = /^intent:\/\/[^#]*shopee\.vn/i.test(href);
    const isShopeeOut = isIntentShopee || /s\.shopee\.vn\/an_redir|shopee\.vn/i.test(href);
    const isTiktokOut = /go\.isclix\.com|shorten\.asia|shop\.tiktok\.com/i.test(href);
    if (!explicitClickId && !isGoPath && !isShopeeOut && !isTiktokOut) return;

    // Note: /go/:clickId already records open_count server-side on redirect, so skip duplicate /open beacon for /go/ links
    if (isGoPath) return;

    const platform =
      link.getAttribute('data-platform') ||
      (isTiktokOut ? 'tiktok' : 'shopee');
    const sourceSurface =
      link.getAttribute('data-source-surface') ||
      (link.closest('.home-deals-section')
        ? 'home_deal_shelf'
        : link.closest('#tiktokCompareSection, .tt-compare-card')
          ? 'compare'
          : 'direct_convert');
    const handoffMode =
      link.getAttribute('data-handoff-mode') ||
      (isIntentShopee ? 'intent' : isMobileAppDeepLinkDevice() ? 'universal' : 'web');

    if (explicitClickId && typeof tracker.trackClickOpen === 'function') {
      tracker.trackClickOpen({
        clickId: explicitClickId,
        platform,
        productId: link.getAttribute('data-product-id') || '',
        sourceSurface,
        handoffMode
      });
    } else if (typeof tracker.trackOutboundClick === 'function') {
      tracker.trackOutboundClick({
        platform,
        productId: link.getAttribute('data-product-id') || '',
        sourceSurface
      });
    }
  });
})();

// 12.12 Mega Sale Campaign Banner (auto-hides after 2026-12-12 23:59:59+07:00)
(() => {
  if (typeof document === 'undefined') return;
  const banner = document.getElementById('sale1212Banner');
  if (!banner) return;

  const SALE_START_MS = Date.parse('2026-12-12T00:00:00+07:00');
  const SALE_END_MS = Date.parse('2026-12-12T23:59:59+07:00');

  if (Date.now() > SALE_END_MS) {
    banner.classList.add('hidden');
    return;
  }

  const badgeTextEl = document.getElementById('sale1212BadgeText');
  const headlineEl = document.getElementById('sale1212Headline');
  const timerLabelEl = document.getElementById('sale1212TimerLabel');
  const dEl = document.getElementById('sale1212Days');
  const hEl = document.getElementById('sale1212Hours');
  const mEl = document.getElementById('sale1212Mins');
  const sEl = document.getElementById('sale1212Secs');
  const tipsModal = document.getElementById('sale1212TipsModal');

  let timerId = null;
  let lastPhase = '';

  function pad2(n) {
    return String(Math.max(0, n)).padStart(2, '0');
  }

  function renderCountdown() {
    const now = Date.now();
    if (now > SALE_END_MS) {
      banner.classList.add('hidden');
      if (timerId) {
        clearInterval(timerId);
        timerId = null;
      }
      return;
    }

    const isLive = now >= SALE_START_MS;
    const phase = isLive ? 'live' : 'countdown';
    if (phase !== lastPhase) {
      lastPhase = phase;
      if (badgeTextEl) badgeTextEl.textContent = isLive ? 'ĐANG DIỄN RA · 12.12' : '12.12 SIÊU SALE';
      if (timerLabelEl) timerLabelEl.textContent = isLive ? 'Kết thúc Sale 12/12 sau' : 'Đếm ngược tới 0H · 12/12';
      if (headlineEl) {
        headlineEl.innerHTML = isLive
          ? 'Siêu Sale 12/12 ĐANG MỞ — <span class="sale1212-accent">Áp full mã sàn, nhận thêm tiền hoàn về ví ngay!</span>'
          : 'Săn Sale 12/12 qua LiLa — <span class="sale1212-accent">Áp full mã sàn, nhận thêm tiền hoàn về ví!</span>';
      }
    }

    const targetMs = isLive ? SALE_END_MS : SALE_START_MS;
    const diff = Math.max(0, targetMs - now);
    const d = Math.floor(diff / 86400000);
    const h = Math.floor((diff % 86400000) / 3600000);
    const m = Math.floor((diff % 3600000) / 60000);
    const s = Math.floor((diff % 60000) / 1000);

    if (dEl) dEl.textContent = pad2(d);
    if (hEl) hEl.textContent = pad2(h);
    if (mEl) mEl.textContent = pad2(m);
    if (sEl) sEl.textContent = pad2(s);
  }

  function closeTipsModal() {
    tipsModal?.classList.add('hidden');
  }

  on('sale1212DismissBtn', 'click', () => {
    banner.classList.add('hidden');
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  });

  on('sale1212FocusBtn', 'click', () => {
    const inp = document.getElementById('productUrlInput');
    if (inp) {
      inp.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => inp.focus(), 220);
    }
  });

  on('sale1212TipsBtn', 'click', () => {
    tipsModal?.classList.remove('hidden');
  });
  on('sale1212TipsCloseBtn', 'click', closeTipsModal);
  on('sale1212TipsDoneBtn', 'click', closeTipsModal);
  tipsModal?.addEventListener('click', (e) => {
    if (e.target === tipsModal) closeTipsModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && tipsModal && !tipsModal.classList.contains('hidden')) {
      closeTipsModal();
    }
  });

  renderCountdown();
  banner.classList.remove('hidden');
  timerId = setInterval(renderCountdown, 1000);
})();

// Deferred bootstrap invocation at end of script so all top-level bindings are initialized before boot (LOW-06)
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initBoot);
  } else if (typeof window !== 'undefined' && window.location) {
    initBoot();
  }
}
