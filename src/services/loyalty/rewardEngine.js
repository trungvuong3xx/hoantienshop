/**
 * LiLa Loyalty & Leaderboard Reward Engine (Stage 1 — Lean 5-Reward Architecture).
 *
 * Strictly supports the 5 approved reward types:
 *   1. badge          — Exclusive season badge/title (0đ cash)
 *   2. avatar_frame   — Time-limited Avatar frame: gold | silver | bronze | top10 (0đ cash)
 *   3. wallet_bonus   — Direct wallet credit (hard budget cap, dedicated `leaderboard_reward` ledger type)
 *   4. cashback_boost — Temporary +% cashback with MANDATORY `maxCapVnd` per user & `boostDays`
 *   5. perk           — Special privilege: `fast_withdraw` | `lb_highlight` (0đ cash)
 *
 * Guarantees:
 *   - 100% independent configs for `spend` (Đại Gia LiLa) & `cashback` (Vua Hoàn Tiền)
 *   - Canonical season keys (`2026-W48`, `2026-11`, `2026`) prevent double-payout across days
 *   - Pre-flight worst-case budget validation BEFORE writing any ledger entry
 *   - Immutable season snapshots + separate `leaderboard_reward_ledger` + non-destructive revoke
 */

const crypto = require('crypto');
const logger = require('../../utils/logger');
const { getPgPool } = require('../dbService');

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;
const OFFICIAL_REWARD_TYPES = ['badge', 'avatar_frame', 'wallet_bonus', 'cashback_boost', 'perk'];
const VALID_BOARD_TYPES = ['spend', 'cashback'];
const VALID_PERIOD_MODES = ['off', 'weekly', 'monthly', 'yearly'];
const VALID_FRAMES = ['gold', 'silver', 'bronze', 'top10'];
const VALID_PERKS = ['fast_withdraw', 'lb_highlight'];
const VALID_CAMPAIGNS = ['none', 'double_11', 'double_12', 'tet', 'custom'];

function maskPublicWinnerName(rawName, isAnonymous = false) {
  if (isAnonymous) return 'Người dùng ẩn danh';
  const s = String(rawName || '').trim();
  if (!s) return 'Thành viên LiLa';
  const compact = s.replace(/[\s.-]/g, '');
  if (/^\+?\d{9,12}$/.test(compact)) {
    return `${compact.slice(0, 3)}****${compact.slice(-3)}`;
  }
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) {
    const [local, domain] = s.split('@');
    const visible = local.slice(0, Math.min(2, local.length));
    return `${visible}***@${domain}`;
  }
  return s;
}

// Memory fallbacks (unit tests / non-PG environments)
const memSnapshots = new Map(); // key: `${seasonKey}:${boardType}`
const memRewardLedger = new Map(); // key: rewardId

let pgLoyaltySchemaReady = false;

async function ensureLoyaltySchema(pool) {
  if (pgLoyaltySchemaReady || !pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS leaderboard_season_snapshots (
        id TEXT PRIMARY KEY,
        season_key TEXT NOT NULL,
        board_type TEXT NOT NULL,
        season_name TEXT,
        period_mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'settled',
        total_cash_vnd INT NOT NULL DEFAULT 0,
        total_boost_cap_vnd INT NOT NULL DEFAULT 0,
        winners_count INT NOT NULL DEFAULT 0,
        config_snapshot_json JSONB,
        rankings_json JSONB,
        settled_by TEXT,
        settled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (season_key, board_type)
      );
      CREATE INDEX IF NOT EXISTS idx_lss_settled_at ON leaderboard_season_snapshots (settled_at DESC);

      CREATE TABLE IF NOT EXISTS leaderboard_reward_ledger (
        id TEXT PRIMARY KEY,
        season_key TEXT NOT NULL,
        board_type TEXT NOT NULL,
        user_id TEXT NOT NULL,
        user_code TEXT,
        user_name TEXT,
        rank INT NOT NULL,
        reward_type TEXT NOT NULL,
        reward_value INT NOT NULL DEFAULT 0,
        reward_code TEXT,
        reward_label TEXT,
        max_cap_vnd INT NOT NULL DEFAULT 0,
        used_amount_vnd INT NOT NULL DEFAULT 0,
        expires_at TIMESTAMPTZ NULL,
        status TEXT NOT NULL DEFAULT 'granted',
        wallet_ledger_ref TEXT,
        revoke_reason TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_lrl_user_status ON leaderboard_reward_ledger (user_id, status, expires_at);
      CREATE INDEX IF NOT EXISTS idx_lrl_season_board ON leaderboard_reward_ledger (season_key, board_type);

      ALTER TABLE users ADD COLUMN IF NOT EXISTS active_cosmetics JSONB;
    `);
    pgLoyaltySchemaReady = true;
  } catch (err) {
    logger.warning('ensureLoyaltySchema', 'Failed to ensure loyalty tables', { error: err?.message });
  }
}

function getVnDateParts(nowMs = Date.now()) {
  const d = new Date(nowMs + VN_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    dow: d.getUTCDay()
  };
}

/**
 * Canonical season key prevents double-payout on different days of the same week/month/year.
 * Examples: `2026-W48`, `2026-11`, `2026`, `all_time`.
 */
function getCanonicalSeasonKey(periodMode, nowMs = Date.now()) {
  const mode = String(periodMode || 'monthly').toLowerCase();
  const p = getVnDateParts(nowMs);
  if (mode === 'weekly') {
    const vnDate = new Date(Date.UTC(p.year, p.month - 1, p.day));
    const dayNum = vnDate.getUTCDay() || 7;
    vnDate.setUTCDate(vnDate.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(vnDate.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((vnDate - yearStart) / 86400000) + 1) / 7);
    return `${vnDate.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
  }
  if (mode === 'monthly') {
    return `${p.year}-${String(p.month).padStart(2, '0')}`;
  }
  if (mode === 'yearly') {
    return `${p.year}`;
  }
  return 'all_time';
}

/**
 * Returns the canonical seasonKey + VN window boundaries for the PREVIOUS completed week/month.
 * Used by Cron auto-snapshot so ended seasons are frozen as `pending_review` for Admin approval.
 */
function getPreviousSeasonWindow(periodMode, nowMs = Date.now()) {
  const mode = String(periodMode || 'monthly').toLowerCase();
  const p = getVnDateParts(nowMs);

  if (mode === 'weekly') {
    // Current VN week Monday 00:00 -> subtract 7 days for previous week
    const dowMon0 = (p.dow + 6) % 7;
    const curMonUtc = Date.UTC(p.year, p.month - 1, p.day - dowMon0) - VN_OFFSET_MS;
    const prevMonUtc = curMonUtc - 7 * 24 * 60 * 60 * 1000;
    const prevSunEndUtc = curMonUtc - 1;
    const seasonKey = getCanonicalSeasonKey('weekly', prevMonUtc + 12 * 3600 * 1000);
    return {
      periodMode: 'weekly',
      seasonKey,
      startMs: prevMonUtc,
      endMs: prevSunEndUtc,
      label: `Tuần ${seasonKey}`
    };
  }

  if (mode === 'monthly') {
    const prevYear = p.month === 1 ? p.year - 1 : p.year;
    const prevMonth = p.month === 1 ? 12 : p.month - 1;
    const startMs = Date.UTC(prevYear, prevMonth - 1, 1) - VN_OFFSET_MS;
    const endMs = Date.UTC(p.year, p.month - 1, 1) - VN_OFFSET_MS - 1;
    const seasonKey = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
    return {
      periodMode: 'monthly',
      seasonKey,
      startMs,
      endMs,
      label: `Tháng ${String(prevMonth).padStart(2, '0')}/${prevYear}`
    };
  }

  return null;
}

/**
 * Resolve VN time boundaries `[startMs, endMs]` for a given `seasonKey` (`2026-11`, `2026-W48`, `2026`).
 */
function getSeasonKeyTimeWindow(seasonKey) {
  const key = String(seasonKey || '').trim();
  const monthMatch = key.match(/^(\d{4})-(\d{2})$/);
  if (monthMatch) {
    const y = Number(monthMatch[1]);
    const m = Number(monthMatch[2]);
    const startMs = Date.UTC(y, m - 1, 1) - VN_OFFSET_MS;
    const endMs = Date.UTC(y, m, 1) - VN_OFFSET_MS - 1;
    return { startMs, endMs };
  }
  const weekMatch = key.match(/^(\d{4})-W(\d{2})$/);
  if (weekMatch) {
    const y = Number(weekMatch[1]);
    const w = Number(weekMatch[2]);
    const jan4 = new Date(Date.UTC(y, 0, 4));
    const jan4Dow = jan4.getUTCDay() || 7;
    const week1Mon = Date.UTC(y, 0, 4 - (jan4Dow - 1));
    const startMs = week1Mon + (w - 1) * 7 * 86400000 - VN_OFFSET_MS;
    const endMs = startMs + 7 * 86400000 - 1;
    return { startMs, endMs };
  }
  const yearMatch = key.match(/^(\d{4})$/);
  if (yearMatch) {
    const y = Number(yearMatch[1]);
    return {
      startMs: Date.UTC(y, 0, 1) - VN_OFFSET_MS,
      endMs: Date.UTC(y + 1, 0, 1) - VN_OFFSET_MS - 1
    };
  }
  return null;
}

const REWARD_PRESETS = {
  starter_saving: {
    id: 'starter_saving',
    name: 'Mẫu 1: Khởi Đầu Tiết Kiệm',
    desc: '60k tiền mặt (Top 1–3) + Khung Avatar & Huy hiệu Top 1–5',
    periodMode: 'monthly',
    budgetLimit: 100000,
    minSpend: 500000,
    minCashback: 20000,
    minApprovedOrders: 2,
    tiers: [
      {
        rankFrom: 1,
        rankTo: 1,
        rewards: [
          { type: 'wallet_bonus', value: 30000, label: 'Thưởng 30.000đ' },
          { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng 30 ngày' },
          { type: 'badge', code: 'season_champion', days: 30, label: 'Quán Quân Mùa' }
        ]
      },
      {
        rankFrom: 2,
        rankTo: 2,
        rewards: [
          { type: 'wallet_bonus', value: 20000, label: 'Thưởng 20.000đ' },
          { type: 'avatar_frame', code: 'silver', days: 30, label: 'Khung Bạc 30 ngày' },
          { type: 'badge', code: 'season_runner_up', days: 30, label: 'Á Quân Mùa' }
        ]
      },
      {
        rankFrom: 3,
        rankTo: 3,
        rewards: [
          { type: 'wallet_bonus', value: 10000, label: 'Thưởng 10.000đ' },
          { type: 'avatar_frame', code: 'bronze', days: 30, label: 'Khung Đồng 30 ngày' },
          { type: 'badge', code: 'season_top3', days: 30, label: 'Top 3 Mùa' }
        ]
      },
      {
        rankFrom: 4,
        rankTo: 5,
        rewards: [{ type: 'badge', code: 'season_top5', days: 30, label: 'Huy hiệu Top 5' }]
      }
    ]
  },
  boost_growth: {
    id: 'boost_growth',
    name: 'Mẫu 2: Đua Top Kích Mua (0đ tiền mặt)',
    desc: '0đ tiền mặt cố định • +% Cashback có trần 80k kích thích mua tiếp + Top 1–10',
    periodMode: 'weekly',
    budgetLimit: 100000,
    minSpend: 300000,
    minCashback: 15000,
    minApprovedOrders: 2,
    tiers: [
      {
        rankFrom: 1,
        rankTo: 1,
        rewards: [
          { type: 'cashback_boost', value: 3, days: 7, maxCapVnd: 40000, label: '+3% hoàn tiền (7 ngày, trần 40k)' },
          { type: 'avatar_frame', code: 'gold', days: 14, label: 'Khung Vàng 14 ngày' },
          { type: 'badge', code: 'season_champion', days: 14, label: 'Quán Quân Tuần' }
        ]
      },
      {
        rankFrom: 2,
        rankTo: 2,
        rewards: [
          { type: 'cashback_boost', value: 2, days: 7, maxCapVnd: 25000, label: '+2% hoàn tiền (7 ngày, trần 25k)' },
          { type: 'avatar_frame', code: 'silver', days: 14, label: 'Khung Bạc 14 ngày' }
        ]
      },
      {
        rankFrom: 3,
        rankTo: 3,
        rewards: [
          { type: 'cashback_boost', value: 2, days: 7, maxCapVnd: 15000, label: '+2% hoàn tiền (7 ngày, trần 15k)' },
          { type: 'avatar_frame', code: 'bronze', days: 14, label: 'Khung Đồng 14 ngày' }
        ]
      },
      {
        rankFrom: 4,
        rankTo: 10,
        rewards: [{ type: 'badge', code: 'season_top10', days: 14, label: 'Huy hiệu Top 10' }]
      }
    ]
  },
  multi_tier: {
    id: 'multi_tier',
    name: 'Mẫu 3: Thưởng Đa Tầng Top 1–10',
    desc: '80k tiền ví (Top 1–3) + Boost +% có trần cho Top 4–10 (trần tổng 170k)',
    periodMode: 'monthly',
    budgetLimit: 200000,
    minSpend: 500000,
    minCashback: 20000,
    minApprovedOrders: 2,
    tiers: [
      {
        rankFrom: 1,
        rankTo: 1,
        rewards: [
          { type: 'wallet_bonus', value: 40000, label: 'Thưởng 40.000đ' },
          { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng 30 ngày' },
          { type: 'perk', code: 'fast_withdraw', days: 30, label: 'Ưu tiên duyệt rút nhanh' }
        ]
      },
      {
        rankFrom: 2,
        rankTo: 2,
        rewards: [
          { type: 'wallet_bonus', value: 25000, label: 'Thưởng 25.000đ' },
          { type: 'avatar_frame', code: 'silver', days: 30, label: 'Khung Bạc 30 ngày' }
        ]
      },
      {
        rankFrom: 3,
        rankTo: 3,
        rewards: [
          { type: 'wallet_bonus', value: 15000, label: 'Thưởng 15.000đ' },
          { type: 'avatar_frame', code: 'bronze', days: 30, label: 'Khung Đồng 30 ngày' }
        ]
      },
      {
        rankFrom: 4,
        rankTo: 5,
        rewards: [
          { type: 'cashback_boost', value: 2, days: 7, maxCapVnd: 20000, label: '+2% hoàn tiền (7 ngày, trần 20k)' },
          { type: 'avatar_frame', code: 'top10', days: 30, label: 'Khung Top 10' }
        ]
      },
      {
        rankFrom: 6,
        rankTo: 10,
        rewards: [
          { type: 'cashback_boost', value: 1, days: 7, maxCapVnd: 10000, label: '+1% hoàn tiền (7 ngày, trần 10k)' },
          { type: 'badge', code: 'season_top10', days: 30, label: 'Huy hiệu Top 10' }
        ]
      }
    ]
  },
  zero_cash: {
    id: 'zero_cash',
    name: 'Mẫu 4: 0đ Tiền Mặt (Vinh Danh & Quyền Lợi)',
    desc: 'Chi phí 0đ • Khung Avatar + Huy hiệu + Ưu tiên rút nhanh cho Top 1–10',
    periodMode: 'monthly',
    budgetLimit: 0,
    minSpend: 200000,
    minCashback: 10000,
    minApprovedOrders: 1,
    tiers: [
      {
        rankFrom: 1,
        rankTo: 1,
        rewards: [
          { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng 30 ngày' },
          { type: 'badge', code: 'season_champion', days: 30, label: 'Quán Quân Mùa' },
          { type: 'perk', code: 'fast_withdraw', days: 30, label: 'Ưu tiên duyệt rút nhanh' }
        ]
      },
      {
        rankFrom: 2,
        rankTo: 3,
        rewards: [
          { type: 'avatar_frame', code: 'silver', days: 30, label: 'Khung Bạc 30 ngày' },
          { type: 'badge', code: 'season_top3', days: 30, label: 'Top 3 Mùa' },
          { type: 'perk', code: 'lb_highlight', days: 30, label: 'Nổi bật trên BXH' }
        ]
      },
      {
        rankFrom: 4,
        rankTo: 10,
        rewards: [
          { type: 'avatar_frame', code: 'top10', days: 30, label: 'Khung Top 10' },
          { type: 'badge', code: 'season_top10', days: 30, label: 'Huy hiệu Top 10' }
        ]
      }
    ]
  },
  peak_campaign: {
    id: 'peak_campaign',
    name: 'Mẫu 5: Chiến Dịch Cao Điểm (11.11 / 12.12 / Tết — Top 1–20)',
    desc: 'Top 1–3 tiền + Khung + Rút nhanh • Top 4–10 +2% Boost (trần 20k) • Top 11–20 Huy hiệu sự kiện 0đ',
    periodMode: 'monthly',
    budgetLimit: 250000,
    minSpend: 500000,
    minCashback: 25000,
    minApprovedOrders: 2,
    campaignTag: 'double_12',
    campaignBannerText: 'Siêu sự kiện 12.12 — Mở rộng giải thưởng tới Top 20!',
    tiers: [
      {
        rankFrom: 1,
        rankTo: 1,
        rewards: [
          { type: 'wallet_bonus', value: 50000, label: 'Thưởng Chiến dịch 50.000đ' },
          { type: 'avatar_frame', code: 'gold', days: 30, label: 'Khung Vàng Sự Kiện' },
          { type: 'perk', code: 'fast_withdraw', days: 30, label: 'Ưu tiên duyệt rút nhanh' }
        ]
      },
      {
        rankFrom: 2,
        rankTo: 3,
        rewards: [
          { type: 'wallet_bonus', value: 25000, label: 'Thưởng Chiến dịch 25.000đ' },
          { type: 'avatar_frame', code: 'silver', days: 30, label: 'Khung Bạc Sự Kiện' },
          { type: 'perk', code: 'lb_highlight', days: 30, label: 'Nổi bật trên BXH' }
        ]
      },
      {
        rankFrom: 4,
        rankTo: 10,
        rewards: [
          { type: 'cashback_boost', value: 2, days: 7, maxCapVnd: 20000, label: '+2% hoàn tiền (7 ngày, trần 20k)' },
          { type: 'avatar_frame', code: 'top10', days: 30, label: 'Khung Top 10 Sự Kiện' }
        ]
      },
      {
        rankFrom: 11,
        rankTo: 20,
        rewards: [
          { type: 'badge', code: 'campaign_top20', days: 30, label: 'Huy hiệu Top 20 Sự Kiện' }
        ]
      }
    ]
  }
};

function sanitizeRewardItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '').trim().toLowerCase();
  if (!OFFICIAL_REWARD_TYPES.includes(type)) return null;

  const days = Math.max(1, Math.min(90, Math.round(Number(raw.days ?? 30))));
  const customLabel = String(raw.label || '').trim().slice(0, 72);

  if (type === 'wallet_bonus') {
    const value = Math.max(0, Math.min(5000000, Math.round(Number(raw.value || 0))));
    if (value <= 0) return null;
    return {
      type,
      value,
      code: 'wallet_bonus',
      days: 0,
      maxCapVnd: value,
      label: customLabel || `Thưởng ${value.toLocaleString('vi-VN')}đ`
    };
  }

  if (type === 'cashback_boost') {
    const value = Math.max(1, Math.min(10, Math.round(Number(raw.value || 1))));
    // MANDATORY maxCapVnd to prevent unbounded financial exposure
    const maxCapVnd = Math.max(5000, Math.min(500000, Math.round(Number(raw.maxCapVnd || 20000))));
    return {
      type,
      value,
      code: `boost_${value}pct`,
      days,
      maxCapVnd,
      label: customLabel || `+${value}% hoàn tiền (${days} ngày, trần ${Math.round(maxCapVnd / 1000)}k)`
    };
  }

  if (type === 'avatar_frame') {
    const code = VALID_FRAMES.includes(String(raw.code || '').toLowerCase())
      ? String(raw.code).toLowerCase()
      : 'gold';
    const frameNames = { gold: 'Khung Vàng', silver: 'Khung Bạc', bronze: 'Khung Đồng', top10: 'Khung Top 10' };
    return {
      type,
      value: 0,
      code,
      days,
      maxCapVnd: 0,
      label: customLabel || `${frameNames[code]} (${days} ngày)`
    };
  }

  if (type === 'perk') {
    const code = VALID_PERKS.includes(String(raw.code || '').toLowerCase())
      ? String(raw.code).toLowerCase()
      : 'fast_withdraw';
    const perkNames = { fast_withdraw: 'Ưu tiên duyệt rút nhanh', lb_highlight: 'Nổi bật trên BXH' };
    return {
      type,
      value: 0,
      code,
      days,
      maxCapVnd: 0,
      label: customLabel || perkNames[code]
    };
  }

  // badge
  const code = String(raw.code || 'season_badge').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'season_badge';
  return {
    type: 'badge',
    value: 0,
    code,
    days,
    maxCapVnd: 0,
    label: customLabel || 'Huy hiệu Mùa Giải'
  };
}

function normalizeBoardConfig(rawBoard = {}, boardType = 'spend', legacyRewards = null) {
  const defaultPreset = boardType === 'cashback' ? REWARD_PRESETS.zero_cash : REWARD_PRESETS.starter_saving;
  const hasRaw = rawBoard && typeof rawBoard === 'object' && Object.keys(rawBoard).length > 0;

  const rawPeriod = String(rawBoard?.periodMode || (hasRaw ? 'monthly' : defaultPreset.periodMode)).toLowerCase();
  const periodMode = VALID_PERIOD_MODES.includes(rawPeriod) ? rawPeriod : 'monthly';
  const enabled = hasRaw ? Boolean(rawBoard.enabled) : Boolean(legacyRewards?.enabled);
  const seasonName = String(rawBoard?.seasonName || '').trim().slice(0, 60);
  const budgetLimit = Math.max(0, Math.round(Number(rawBoard?.budgetLimit ?? (hasRaw ? 100000 : defaultPreset.budgetLimit))));
  const minSpend = Math.max(0, Math.round(Number(rawBoard?.minSpend ?? defaultPreset.minSpend)));
  const minCashback = Math.max(0, Math.round(Number(rawBoard?.minCashback ?? defaultPreset.minCashback)));
  const minApprovedOrders = Math.max(1, Math.min(50, Math.round(Number(rawBoard?.minApprovedOrders ?? defaultPreset.minApprovedOrders))));

  const rawTiers = Array.isArray(rawBoard?.tiers) && rawBoard.tiers.length > 0
    ? rawBoard.tiers
    : defaultPreset.tiers;

  const tiers = [];
  for (const t of rawTiers.slice(0, 12)) {
    const rankFrom = Math.max(1, Math.min(50, Math.round(Number(t?.rankFrom || 1))));
    const rankTo = Math.max(rankFrom, Math.min(50, Math.round(Number(t?.rankTo || rankFrom))));
    const rewards = (Array.isArray(t?.rewards) ? t.rewards : [])
      .map(sanitizeRewardItem)
      .filter(Boolean)
      .slice(0, 3);
    if (rewards.length > 0) {
      tiers.push({ rankFrom, rankTo, rewards });
    }
  }
  tiers.sort((a, b) => a.rankFrom - b.rankFrom || a.rankTo - b.rankTo);

  const rawCampaign = String(rawBoard?.campaignTag || defaultPreset.campaignTag || 'none').toLowerCase();
  const campaignTag = VALID_CAMPAIGNS.includes(rawCampaign) ? rawCampaign : 'none';
  const campaignBannerText = String(rawBoard?.campaignBannerText || defaultPreset.campaignBannerText || '').trim().slice(0, 96);
  const enableRookieBonus = hasRaw ? rawBoard.enableRookieBonus !== false : true;
  const enableClimberBonus = hasRaw ? rawBoard.enableClimberBonus !== false : true;
  const enableStreakBadge = hasRaw ? rawBoard.enableStreakBadge !== false : true;

  return {
    boardType,
    enabled,
    periodMode,
    seasonName,
    budgetLimit,
    minSpend,
    minCashback,
    minApprovedOrders,
    campaignTag,
    campaignBannerText,
    enableRookieBonus,
    enableClimberBonus,
    enableStreakBadge,
    tiers
  };
}

function getNormalizedLeaderboardConfigV2(settings = {}) {
  const rawV2 = settings?.leaderboardConfigV2 && typeof settings.leaderboardConfigV2 === 'object'
    ? settings.leaderboardConfigV2
    : {};
  const legacyRewards = settings?.leaderboardRewards || null;
  const limitOneCashPerSeason = rawV2.limitOneCashPerSeason !== false;

  const spend = normalizeBoardConfig(rawV2.boards?.spend, 'spend', legacyRewards);
  const cashback = normalizeBoardConfig(rawV2.boards?.cashback, 'cashback', legacyRewards);

  return {
    version: 2,
    limitOneCashPerSeason,
    boards: {
      spend,
      cashback
    }
  };
}

/**
 * Compute worst-case financial cost & 4-tier warning level for a board config.
 */
function estimateBoardBudget(boardCfg) {
  let fixedCashMax = 0;
  let boostCapMax = 0;
  let maxWinners = 0;
  const seenRanks = new Set();

  for (const tier of boardCfg?.tiers || []) {
    const slots = Math.max(0, tier.rankTo - tier.rankFrom + 1);
    for (let r = tier.rankFrom; r <= tier.rankTo; r++) seenRanks.add(r);
    for (const rw of tier.rewards || []) {
      if (rw.type === 'wallet_bonus') fixedCashMax += slots * (rw.value || 0);
      if (rw.type === 'cashback_boost') boostCapMax += slots * (rw.maxCapVnd || 0);
    }
  }
  maxWinners = seenRanks.size;
  const totalWorstCase = fixedCashMax + boostCapMax;
  const budgetLimit = Math.max(0, Number(boardCfg?.budgetLimit || 0));

  let usagePct = 0;
  let warningLevel = 'safe';
  if (totalWorstCase === 0) {
    usagePct = 0;
    warningLevel = 'safe';
  } else if (budgetLimit === 0) {
    usagePct = 999;
    warningLevel = 'exceeded';
  } else {
    usagePct = Math.round((totalWorstCase / budgetLimit) * 100);
    if (usagePct > 100) warningLevel = 'exceeded';
    else if (usagePct >= 90) warningLevel = 'warning';
    else if (usagePct >= 70) warningLevel = 'notice';
    else warningLevel = 'safe';
  }

  return {
    budgetLimit,
    fixedCashMax,
    boostCapMax,
    totalWorstCase,
    remainingBudget: Math.max(0, budgetLimit - totalWorstCase),
    maxWinners,
    usagePct,
    warningLevel
  };
}

function getActiveUserCosmetics(user, nowMs = Date.now()) {
  const raw = user?.activeCosmetics && typeof user.activeCosmetics === 'object'
    ? user.activeCosmetics
    : null;
  if (!raw) return { frame: null, badge: null, perks: [], activeBoost: null, specialBadges: [], streak: null };

  const isAlive = (item) => !item?.expiresAt || Date.parse(item.expiresAt) > nowMs;
  const frame = raw.frame && isAlive(raw.frame) ? raw.frame : null;
  const badge = raw.badge && isAlive(raw.badge) ? raw.badge : null;
  const perks = Array.isArray(raw.perks) ? raw.perks.filter((p) => p && isAlive(p)) : [];
  const specialBadges = Array.isArray(raw.specialBadges) ? raw.specialBadges.filter((b) => b && isAlive(b)) : [];
  const streak = raw.streak && Number(raw.streak.count || 0) >= 2 && isAlive(raw.streak) ? raw.streak : null;
  const boost = raw.activeBoost && isAlive(raw.activeBoost) && Number(raw.activeBoost.usedAmountVnd || 0) < Number(raw.activeBoost.maxCapVnd || 0)
    ? raw.activeBoost
    : null;

  return { frame, badge, perks, activeBoost: boost, specialBadges, streak };
}

function assessCandidateRisk(db, userObj, entry) {
  const flags = [];
  if (!userObj) return { level: 'high', flags: ['Không tìm thấy tài khoản hợp lệ'] };
  if (userObj.accountLocked || userObj.isDeleted) {
    return { level: 'high', flags: ['Tài khoản đang bị khóa hoặc đã lưu trữ'] };
  }

  const userOrders = (db.orders || []).filter((o) => o.userId === userObj.id);
  const cancelledCount = userOrders.filter((o) => o.status === 'cancelled' || Boolean(o.clawbackAt)).length;
  const totalOrders = userOrders.length;
  if (totalOrders >= 4 && cancelledCount / totalOrders > 0.5) {
    flags.push(`Tỷ lệ đơn hủy cao (${cancelledCount}/${totalOrders})`);
  }
  if ((entry.approvedOrderCount || 0) === 1 && (entry.totalSpend || 0) >= 3000000) {
    flags.push('Chỉ có 1 đơn giá trị lớn đột biến');
  }
  if (userObj.bankAccount) {
    const cleanAcc = String(userObj.bankAccount).replace(/\s+/g, '');
    const shared = (db.users || []).filter(
      (u) => u.id !== userObj.id && !u.isDeleted && String(u.bankAccount || '').replace(/\s+/g, '') === cleanAcc
    );
    if (shared.length > 0) {
      flags.push(`Trùng STK ngân hàng với ${shared.length} tài khoản khác`);
    }
  }

  const level = flags.length >= 2 ? 'high' : flags.length === 1 ? 'medium' : 'low';
  return { level, flags };
}

async function hasSnapshot(seasonKey, boardType) {
  const pool = getPgPool();
  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query(
      'SELECT id, status, settled_at FROM leaderboard_season_snapshots WHERE season_key = $1 AND board_type = $2 LIMIT 1',
      [seasonKey, boardType]
    );
    return res.rows[0] || null;
  }
  return memSnapshots.get(`${seasonKey}:${boardType}`) || null;
}

async function getPreviousSettledSnapshots(boardType, excludeSeasonKey = '', limit = 6) {
  const pool = getPgPool();
  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query(
      `SELECT season_key, season_name, rankings_json, settled_at
       FROM leaderboard_season_snapshots
       WHERE board_type = $1 AND status = 'settled' AND season_key <> $2
       ORDER BY settled_at DESC
       LIMIT $3`,
      [boardType, excludeSeasonKey || '', limit]
    );
    return res.rows.map((r) => ({
      seasonKey: r.season_key,
      seasonName: r.season_name,
      rankings: Array.isArray(r.rankings_json) ? r.rankings_json : [],
      settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null
    }));
  }
  return [...memSnapshots.values()]
    .filter((s) => s.boardType === boardType && s.status === 'settled' && s.seasonKey !== excludeSeasonKey)
    .sort((a, b) => String(b.settledAt).localeCompare(String(a.settledAt)))
    .slice(0, limit);
}

/**
 * Compute Stage 2 zero-cost side awards (`rookie_top10`, `weekly_climber`) & Stage 3 `season_streak`.
 */
function computeSpecialAwardsAndStreaks({ candidates, priorSnapshots, boardCfg }) {
  const specialAwards = [];
  const eligibleTop10 = (candidates || []).filter((c) => c.eligible && c.rank <= 10);
  if (eligibleTop10.length === 0) return specialAwards;

  const historicalTop10Users = new Set();
  for (const snap of priorSnapshots || []) {
    for (const r of snap.rankings || []) {
      if (Number(r.rank || 99) <= 10 && r.userId) historicalTop10Users.add(String(r.userId));
    }
  }

  // 1. Rookie Top 10 (0đ badge)
  if (boardCfg.enableRookieBonus !== false) {
    const rookies = eligibleTop10.filter((c) => !historicalTop10Users.has(String(c.userId))).slice(0, 3);
    for (const rk of rookies) {
      specialAwards.push({
        type: 'rookie_top10',
        userId: rk.userId,
        code: rk.code,
        name: rk.name,
        rank: rk.rank,
        badgeCode: 'rookie_top10',
        label: '🌟 Tân binh Top 10'
      });
    }
  }

  // 2. Biggest Rank Climber vs most recent settled snapshot (0đ badge)
  if (boardCfg.enableClimberBonus !== false && priorSnapshots && priorSnapshots.length > 0) {
    const lastRankMap = new Map();
    for (const r of priorSnapshots[0].rankings || []) {
      if (r.userId) lastRankMap.set(String(r.userId), Number(r.rank || 99));
    }
    let bestClimber = null;
    for (const c of candidates || []) {
      if (!c.eligible) continue;
      const prevRank = lastRankMap.get(String(c.userId));
      if (prevRank && prevRank - c.rank >= 2) {
        const jump = prevRank - c.rank;
        if (!bestClimber || jump > bestClimber.jump) {
          bestClimber = { ...c, prevRank, jump };
        }
      }
    }
    if (bestClimber) {
      specialAwards.push({
        type: 'weekly_climber',
        userId: bestClimber.userId,
        code: bestClimber.code,
        name: bestClimber.name,
        rank: bestClimber.rank,
        prevRank: bestClimber.prevRank,
        jump: bestClimber.jump,
        badgeCode: 'season_climber',
        label: `🚀 Bứt phá +${bestClimber.jump} bậc`
      });
    }
  }

  // 3. Stage 3 Multi-Season Top 10 Streak (0đ badge)
  if (boardCfg.enableStreakBadge !== false && priorSnapshots && priorSnapshots.length > 0) {
    for (const c of eligibleTop10) {
      let streakCount = 1;
      for (const snap of priorSnapshots) {
        const inTop10 = (snap.rankings || []).some(
          (r) => String(r.userId) === String(c.userId) && Number(r.rank || 99) <= 10
        );
        if (inTop10) streakCount += 1;
        else break;
      }
      if (streakCount >= 2) {
        specialAwards.push({
          type: 'season_streak',
          userId: c.userId,
          code: c.code,
          name: c.name,
          rank: c.rank,
          streakCount,
          badgeCode: `streak_${streakCount}`,
          label: `🔥 Chuỗi ${streakCount} kỳ Top 10`
        });
      }
    }
  }

  return specialAwards;
}

async function getOtherBoardCashWinners(seasonKey, boardType) {
  const otherBoard = boardType === 'spend' ? 'cashback' : 'spend';
  const pool = getPgPool();
  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query(
      `SELECT user_id, MAX(reward_value)::int AS cash_val
       FROM leaderboard_reward_ledger
       WHERE season_key = $1 AND board_type = $2 AND reward_type = 'wallet_bonus' AND status = 'granted'
       GROUP BY user_id`,
      [seasonKey, otherBoard]
    );
    return new Map(res.rows.map((r) => [r.user_id, Number(r.cash_val || 0)]));
  }
  const map = new Map();
  for (const r of memRewardLedger.values()) {
    if (r.seasonKey === seasonKey && r.boardType === otherBoard && r.rewardType === 'wallet_bonus' && r.status === 'granted') {
      map.set(r.userId, Math.max(map.get(r.userId) || 0, Number(r.rewardValue || 0)));
    }
  }
  return map;
}

/**
 * Preview season settlement (read-only): evaluates eligibility, cross-board cash cap, risk flags & exact cost.
 */
async function previewSeasonSettlement({ db, boardType, rankedList, seasonWindow, seasonKeyOverride = null, nowMs = Date.now() }) {
  const cleanBoard = VALID_BOARD_TYPES.includes(boardType) ? boardType : 'spend';
  const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
  const boardCfg = cfgV2.boards[cleanBoard];
  const effectivePeriod = seasonWindow?.activePeriod || boardCfg.periodMode || 'monthly';
  const seasonKey = seasonKeyOverride || getCanonicalSeasonKey(effectivePeriod, nowMs);
  const existingSnap = await hasSnapshot(seasonKey, cleanBoard);
  const alreadySettled = Boolean(existingSnap && existingSnap.status === 'settled');
  const pendingReviewSnapshot = Boolean(existingSnap && existingSnap.status === 'pending_review');
  const otherBoardCash = cfgV2.limitOneCashPerSeason
    ? await getOtherBoardCashWinners(seasonKey, cleanBoard)
    : new Map();
  const priorSnapshots = await getPreviousSettledSnapshots(cleanBoard, seasonKey, 6);

  const maxRank = boardCfg.tiers.reduce((m, t) => Math.max(m, t.rankTo), 0);
  const candidates = [];
  let projectedCash = 0;
  let projectedBoostCap = 0;

  const findTierForRank = (rank) => boardCfg.tiers.find((t) => rank >= t.rankFrom && rank <= t.rankTo) || null;

  for (let idx = 0; idx < Math.min(rankedList.length, maxRank); idx++) {
    const entry = rankedList[idx];
    const rank = idx + 1;
    const tier = findTierForRank(rank);
    if (!tier) continue;

    const userObj = (db.users || []).find((u) => u.id === entry.userId);
    const metricVal = cleanBoard === 'cashback' ? Number(entry.totalCashback || 0) : Number(entry.totalSpend || 0);
    const minMetric = cleanBoard === 'cashback' ? boardCfg.minCashback : boardCfg.minSpend;
    const meetsMetric = metricVal >= minMetric;
    const meetsOrders = Number(entry.approvedOrderCount || 0) >= boardCfg.minApprovedOrders;
    const eligible = Boolean(userObj && !userObj.isDeleted && !userObj.accountLocked && meetsMetric && meetsOrders);

    const ineligibleReasons = [];
    if (!meetsMetric) {
      ineligibleReasons.push(
        cleanBoard === 'cashback'
          ? `Chưa đạt mức hoàn tối thiểu ${minMetric.toLocaleString('vi-VN')}đ`
          : `Chưa đạt chi tiêu tối thiểu ${minMetric.toLocaleString('vi-VN')}đ`
      );
    }
    if (!meetsOrders) {
      ineligibleReasons.push(`Chưa đủ ${boardCfg.minApprovedOrders} đơn duyệt`);
    }

    const otherCash = otherBoardCash.get(entry.userId) || 0;
    const resolvedRewards = tier.rewards.map((rw) => {
      if (rw.type === 'wallet_bonus' && cfgV2.limitOneCashPerSeason && otherCash > 0) {
        return { ...rw, skippedCrossBoard: true, skipReason: `Đã nhận thưởng tiền ${otherCash.toLocaleString('vi-VN')}đ ở bảng kia` };
      }
      return { ...rw, skippedCrossBoard: false };
    });

    if (eligible) {
      for (const rw of resolvedRewards) {
        if (rw.skippedCrossBoard) continue;
        if (rw.type === 'wallet_bonus') projectedCash += rw.value;
        if (rw.type === 'cashback_boost') projectedBoostCap += rw.maxCapVnd;
      }
    }

    const risk = assessCandidateRisk(db, userObj, entry);
    const isAnonymous = Boolean(userObj?.leaderboardAnonymous || entry.isAnonymous);
    const hideAmount = Boolean(userObj?.leaderboardHideAmount || entry.hideAmount);
    const safeDisplayName = maskPublicWinnerName(entry.displayName || userObj?.name, isAnonymous);
    candidates.push({
      rank,
      userId: entry.userId,
      code: userObj?.code || entry.code,
      name: userObj?.name || entry.displayName,
      displayName: safeDisplayName,
      isAnonymous,
      hideAmount,
      totalSpend: entry.totalSpend || 0,
      totalCashback: entry.totalCashback || 0,
      approvedOrderCount: entry.approvedOrderCount || 0,
      eligible,
      ineligibleReasons,
      risk,
      rewards: resolvedRewards
    });
  }

  const specialAwards = computeSpecialAwardsAndStreaks({ candidates, priorSnapshots, boardCfg });

  const totalProjectedCost = projectedCash + projectedBoostCap;
  const exceedsBudget = boardCfg.budgetLimit > 0
    ? totalProjectedCost > boardCfg.budgetLimit
    : totalProjectedCost > 0;

  return {
    seasonKey,
    boardType: cleanBoard,
    boardLabel: cleanBoard === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa',
    periodLabel: seasonWindow?.label || effectivePeriod,
    alreadySettled,
    pendingReviewSnapshot,
    settledAt: existingSnap?.settled_at || existingSnap?.settledAt || null,
    enabled: boardCfg.enabled,
    budgetLimit: boardCfg.budgetLimit,
    projectedCash,
    projectedBoostCap,
    totalProjectedCost,
    exceedsBudget,
    candidates,
    specialAwards
  };
}

/**
 * Execute season settlement atomically after pre-flight budget & duplicate-season verification.
 */
async function settleSeasonRewards({
  db,
  boardType,
  rankedList,
  seasonWindow,
  seasonKeyOverride = null,
  adminUser,
  excludedUserIds = [],
  withUserLock,
  appendLedgerEntry,
  recalculateUserWallet,
  createNotification,
  recordAuditLog,
  saveDb
}) {
  const preview = await previewSeasonSettlement({ db, boardType, rankedList, seasonWindow, seasonKeyOverride });
  if (!preview.enabled) {
    const err = new Error(`Bảng ${preview.boardLabel} chưa bật chế độ trao thưởng.`);
    err.status = 400;
    throw err;
  }
  if (preview.alreadySettled) {
    const err = new Error(`Mùa giải ${preview.seasonKey} (${preview.boardLabel}) đã được chốt thưởng trước đó.`);
    err.status = 409;
    throw err;
  }

  const excludedSet = new Set((Array.isArray(excludedUserIds) ? excludedUserIds : []).map(String));
  const winners = preview.candidates.filter((c) => c.eligible && !excludedSet.has(String(c.userId)));
  if (winners.length === 0) {
    const err = new Error('Không có thành viên nào đủ điều kiện nhận thưởng sau khi lọc.');
    err.status = 400;
    throw err;
  }

  // PRE-FLIGHT BUDGET CHECK (fixes P1 bug: never writes partial wallet entries before failing!)
  let totalCash = 0;
  let totalBoostCap = 0;
  for (const w of winners) {
    for (const rw of w.rewards) {
      if (rw.skippedCrossBoard) continue;
      if (rw.type === 'wallet_bonus') totalCash += rw.value;
      if (rw.type === 'cashback_boost') totalBoostCap += rw.maxCapVnd;
    }
  }
  const totalWorstCase = totalCash + totalBoostCap;
  if ((preview.budgetLimit > 0 && totalWorstCase > preview.budgetLimit) || (preview.budgetLimit === 0 && totalWorstCase > 0)) {
    const err = new Error(
      `Tổng chi phí tối đa (${totalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${preview.budgetLimit.toLocaleString('vi-VN')}đ).`
    );
    err.status = 400;
    throw err;
  }

  const pool = getPgPool();
  if (pool) await ensureLoyaltySchema(pool);

  // Serialize cross-board settlement for the same seasonKey in memory so concurrent spend+cashback
  // settles cannot both observe otherCash = 0 (CRIT-07).
  const seasonLockKey = String(preview.seasonKey || '');
  const prevSeasonChain = settlingSeasonLocks.get(seasonLockKey) || Promise.resolve();
  let releaseSeasonLock;
  const currentSeasonLock = new Promise((resolve) => { releaseSeasonLock = resolve; });
  settlingSeasonLocks.set(seasonLockKey, prevSeasonChain.then(() => currentSeasonLock));
  await prevSeasonChain;

  try {
    // Recompute preview inside season lock so cross-board cash winners are strictly fresh
    const lockedPreview = await previewSeasonSettlement({ db, boardType, rankedList, seasonWindow, seasonKeyOverride });
    if (!lockedPreview.enabled) {
      const err = new Error(`Bảng ${lockedPreview.boardLabel} chưa bật chế độ trao thưởng.`);
      err.status = 400;
      throw err;
    }
    if (lockedPreview.alreadySettled) {
      const err = new Error(`Mùa giải ${lockedPreview.seasonKey} (${lockedPreview.boardLabel}) đã được chốt thưởng trước đó.`);
      err.status = 409;
      throw err;
    }
    const lockedWinners = lockedPreview.candidates.filter((c) => c.eligible && !excludedSet.has(String(c.userId)));
    if (lockedWinners.length === 0) {
      const err = new Error('Không có thành viên nào đủ điều kiện nhận thưởng sau khi lọc.');
      err.status = 400;
      throw err;
    }

    let lockedTotalCash = 0;
    let lockedTotalBoostCap = 0;
    for (const w of lockedWinners) {
      for (const rw of w.rewards) {
        if (rw.skippedCrossBoard) continue;
        if (rw.type === 'wallet_bonus') lockedTotalCash += rw.value;
        if (rw.type === 'cashback_boost') lockedTotalBoostCap += rw.maxCapVnd;
      }
    }
    const lockedTotalWorstCase = lockedTotalCash + lockedTotalBoostCap;
    if ((lockedPreview.budgetLimit > 0 && lockedTotalWorstCase > lockedPreview.budgetLimit) || (lockedPreview.budgetLimit === 0 && lockedTotalWorstCase > 0)) {
      const err = new Error(
        `Tổng chi phí tối đa (${lockedTotalWorstCase.toLocaleString('vi-VN')}đ) vượt ngân sách trần (${lockedPreview.budgetLimit.toLocaleString('vi-VN')}đ).`
      );
      err.status = 400;
      throw err;
    }

    // Atomically claim (season, board) BEFORE any payout so concurrent settle calls cannot both pay.
    const claim = await claimSeasonSettlement(pool, {
      seasonKey: lockedPreview.seasonKey,
      boardType: lockedPreview.boardType,
      seasonName: lockedPreview.periodLabel,
      periodMode: seasonWindow?.activePeriod || 'monthly',
      settledBy: adminUser?.name || 'Admin'
    });

    const nowIso = new Date().toISOString();
    const snapshotId = claim.id;
    const grantedRows = [];
    const cosmeticUpdates = new Map(); // userId -> { next, prev }
    const pendingNotifications = [];
    let snapshotObj = null;
    const prevMemSnap = memSnapshots.get(`${lockedPreview.seasonKey}:${lockedPreview.boardType}`);

    // Rollback checkpoints for in-memory state if saveDb() fails (CRIT-08)
    const prevLedgerLen = Array.isArray(db.ledger) ? db.ledger.length : 0;
    const prevAuditLen = Array.isArray(db.auditLogs) ? db.auditLogs.length : 0;
    const userBackups = new Map();

    try {
    for (const w of lockedWinners) {
      const userObj = (db.users || []).find((u) => u.id === w.userId && !u.isDeleted && !u.accountLocked);
      if (!userObj) continue;
      if (!userBackups.has(userObj.id)) {
        userBackups.set(userObj.id, {
          userObj,
          snapshot: structuredClone(userObj)
        });
      }

      const prevCosmetics = userObj.activeCosmetics ? structuredClone(userObj.activeCosmetics) : null;
      const curCosmetics = getActiveUserCosmetics(userObj);
      const activeLabels = [];

      for (let rIdx = 0; rIdx < w.rewards.length; rIdx++) {
        const rw = w.rewards[rIdx];
        if (rw.skippedCrossBoard) continue;

        const rewardId = `lbr_${crypto.randomBytes(6).toString('hex')}`;
        const expiresAt = rw.days > 0 ? new Date(Date.now() + rw.days * 24 * 60 * 60 * 1000).toISOString() : null;
        let walletLedgerRef = null;

        if (rw.type === 'wallet_bonus' && rw.value > 0) {
          walletLedgerRef = `lb_reward:${lockedPreview.seasonKey}:${lockedPreview.boardType}:${userObj.id}:${rIdx}`;
          await withUserLock(userObj.id, async () => {
            appendLedgerEntry(
              userObj.id,
              'leaderboard_reward',
              rw.value,
              walletLedgerRef,
              `Thưởng Top #${w.rank} ${lockedPreview.boardLabel} (${lockedPreview.seasonKey}): +${rw.value.toLocaleString('vi-VN')}đ`
            );
            recalculateUserWallet(userObj.id, { persist: false });
          });
        } else if (rw.type === 'cashback_boost') {
          curCosmetics.activeBoost = {
            rewardId,
            seasonKey: lockedPreview.seasonKey,
            boardType: lockedPreview.boardType,
            percent: rw.value,
            maxCapVnd: rw.maxCapVnd,
            usedAmountVnd: 0,
            expiresAt,
            label: rw.label
          };
        } else if (rw.type === 'avatar_frame') {
          curCosmetics.frame = { rewardId, code: rw.code, label: rw.label, expiresAt, seasonKey: lockedPreview.seasonKey };
        } else if (rw.type === 'badge') {
          curCosmetics.badge = { rewardId, code: rw.code, label: rw.label, expiresAt, seasonKey: lockedPreview.seasonKey };
        } else if (rw.type === 'perk') {
          curCosmetics.perks = (curCosmetics.perks || []).filter((p) => p.code !== rw.code);
          curCosmetics.perks.push({ rewardId, code: rw.code, label: rw.label, expiresAt, seasonKey: lockedPreview.seasonKey });
        }

        activeLabels.push(rw.label);
        const row = {
          id: rewardId,
          seasonKey: lockedPreview.seasonKey,
          boardType: lockedPreview.boardType,
          userId: userObj.id,
          userCode: userObj.code,
          userName: userObj.name,
          rank: w.rank,
          rewardType: rw.type,
          rewardValue: rw.value || 0,
          rewardCode: rw.code || '',
          rewardLabel: rw.label,
          maxCapVnd: rw.maxCapVnd || 0,
          usedAmountVnd: 0,
          expiresAt,
          status: 'granted',
          walletLedgerRef,
          revokeReason: null,
          createdAt: nowIso,
          updatedAt: nowIso
        };
        grantedRows.push(row);
      }

      // Apply Stage 2 & 3 zero-cost special awards & streaks for this winner
      const userSpecials = (lockedPreview.specialAwards || []).filter((sa) => String(sa.userId) === String(userObj.id));
      for (const sa of userSpecials) {
        const expires30d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        if (sa.type === 'season_streak') {
          curCosmetics.streak = {
            count: sa.streakCount,
            boardType: lockedPreview.boardType,
            label: sa.label,
            seasonKey: lockedPreview.seasonKey,
            expiresAt: expires30d
          };
        } else {
          curCosmetics.specialBadges = (curCosmetics.specialBadges || []).filter((b) => b.code !== sa.badgeCode);
          curCosmetics.specialBadges.push({
            code: sa.badgeCode,
            label: sa.label,
            seasonKey: lockedPreview.seasonKey,
            expiresAt: expires30d
          });
        }
        activeLabels.push(sa.label);
      }

      userObj.activeCosmetics = curCosmetics;
      cosmeticUpdates.set(userObj.id, { next: curCosmetics, prev: prevCosmetics });

      if (activeLabels.length > 0 && typeof createNotification === 'function') {
        pendingNotifications.push({
          userId: userObj.id,
          type: 'lb_reward_won',
          title: `Chúc mừng Top #${w.rank} ${lockedPreview.boardLabel}!`,
          message: `Kỳ ${lockedPreview.periodLabel}: Bạn nhận được ${activeLabels.join(' + ')}.`,
          dedupeKey: `lb_reward_v2:${lockedPreview.seasonKey}:${lockedPreview.boardType}:${userObj.id}`,
          metadata: { targetView: 'leaderboard', lbTab: lockedPreview.boardType, rank: w.rank, rewards: activeLabels }
        });
      }
    }

    snapshotObj = {
      id: snapshotId,
      seasonKey: lockedPreview.seasonKey,
      boardType: lockedPreview.boardType,
      seasonName: lockedPreview.periodLabel,
      periodMode: seasonWindow?.activePeriod || 'monthly',
      status: 'settled',
      totalCashVnd: lockedTotalCash,
      totalBoostCapVnd: lockedTotalBoostCap,
      winnersCount: lockedWinners.length,
      configSnapshot: getNormalizedLeaderboardConfigV2(db.settings).boards[lockedPreview.boardType],
      rankings: lockedWinners.map((w) => ({
        rank: w.rank,
        userId: w.userId,
        code: w.code,
        displayName: w.displayName || maskPublicWinnerName(w.name, w.isAnonymous),
        isAnonymous: Boolean(w.isAnonymous),
        hideAmount: Boolean(w.hideAmount),
        totalSpend: w.totalSpend,
        totalCashback: w.totalCashback
      })),
      settledBy: adminUser?.name || 'Admin',
      settledAt: nowIso
    };

    recordAuditLog(db, {
      adminId: adminUser?.id || 'admin',
      adminName: adminUser?.name || 'Quản Trị Viên',
      action: 'settle_leaderboard_season_v2',
      targetId: `${lockedPreview.seasonKey}:${lockedPreview.boardType}`,
      details: {
        seasonKey: lockedPreview.seasonKey,
        boardType: lockedPreview.boardType,
        totalCashVnd: lockedTotalCash,
        totalBoostCapVnd: lockedTotalBoostCap,
        winnersCount: lockedWinners.length,
        grantedCount: grantedRows.length
      }
    });

    if (pool) {
      // Commit wallet ledger, users, auditLogs, hoantienshop_state.version, AND loyalty tables
      // atomically inside ONE single PostgreSQL transaction (CRIT-08)!
      await saveDb(db, {
        onBeforeCommit: async (client) => {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`loy_settle:${snapshotObj.seasonKey}`]);
          await commitSettlementOnClient(client, { claim, snapshotObj, grantedRows, cosmeticUpdates });
        }
      });
    } else {
      await saveDb(db);
      for (const row of grantedRows) memRewardLedger.set(row.id, row);
      memSnapshots.set(`${snapshotObj.seasonKey}:${snapshotObj.boardType}`, snapshotObj);
    }
    } catch (err) {
      await releaseSeasonClaim(pool, claim);
      // Roll back in-memory ledger, audit logs, users, and memory loyalty caches cleanly
      if (Array.isArray(db.ledger) && db.ledger.length > prevLedgerLen) {
        db.ledger.length = prevLedgerLen;
      }
      if (Array.isArray(db.auditLogs) && db.auditLogs.length > prevAuditLen) {
        db.auditLogs.splice(0, db.auditLogs.length - prevAuditLen);
      }
      for (const { userObj, snapshot } of userBackups.values()) {
        Object.assign(userObj, snapshot);
      }
      for (const row of grantedRows) memRewardLedger.delete(row.id);
      if (prevMemSnap) memSnapshots.set(`${lockedPreview.seasonKey}:${lockedPreview.boardType}`, prevMemSnap);
      else memSnapshots.delete(`${lockedPreview.seasonKey}:${lockedPreview.boardType}`);
      throw err;
    } finally {
      settlingKeys.delete(claim.key);
    }

    for (const note of pendingNotifications) {
      void createNotification(note).catch(() => {});
    }
    return { snapshot: snapshotObj, grantedRows };
  } finally {
    releaseSeasonLock();
    if (settlingSeasonLocks.get(seasonLockKey) === currentSeasonLock) {
      settlingSeasonLocks.delete(seasonLockKey);
    }
  }
}

/**
 * In-process guard for memory mode and a cheap fast-fail; the authoritative claim for PostgreSQL
 * is the unique (season_key, board_type) row that is switched to status `settling`.
 */
const settlingKeys = new Set();
const settlingSeasonLocks = new Map();

async function claimSeasonSettlement(pool, { seasonKey, boardType, seasonName, periodMode, settledBy }) {
  const key = `${seasonKey}:${boardType}`;
  const conflict = () => {
    const err = new Error(`Mùa giải ${seasonKey} (${boardType}) đang được chốt hoặc đã được chốt thưởng trước đó.`);
    err.status = 409;
    return err;
  };
  if (settlingKeys.has(key)) throw conflict();
  settlingKeys.add(key);
  try {
    if (!pool) {
      const existing = memSnapshots.get(key);
      if (existing && existing.status === 'settled') throw conflict();
      return { id: `snap_${crypto.randomBytes(6).toString('hex')}`, key };
    }
    const id = `snap_${crypto.randomBytes(6).toString('hex')}`;
    const inserted = await pool.query(
      `INSERT INTO leaderboard_season_snapshots (id, season_key, board_type, season_name, period_mode, status, settled_by, settled_at)
       VALUES ($1,$2,$3,$4,$5,'settling',$6,NOW())
       ON CONFLICT (season_key, board_type) DO NOTHING
       RETURNING id`,
      [id, seasonKey, boardType, seasonName, periodMode, settledBy]
    );
    if (inserted.rows[0]) return { id, key, kind: 'new' };
    const reclaimed = await pool.query(
      `UPDATE leaderboard_season_snapshots
       SET status = 'settling', settled_by = $3, settled_at = NOW()
       WHERE season_key = $1 AND board_type = $2
         AND (status = 'pending_review' OR (status = 'settling' AND settled_at < NOW() - INTERVAL '10 minutes'))
       RETURNING id`,
      [seasonKey, boardType, settledBy]
    );
    if (!reclaimed.rows[0]) throw conflict();
    return { id: reclaimed.rows[0].id, key, kind: 'pending_review' };
  } catch (err) {
    settlingKeys.delete(key);
    throw err;
  }
}

async function releaseSeasonClaim(pool, claim) {
  if (!pool || !claim) return;
  try {
    if (claim.kind === 'new') {
      await pool.query("DELETE FROM leaderboard_season_snapshots WHERE id = $1 AND status = 'settling'", [claim.id]);
    } else {
      await pool.query("UPDATE leaderboard_season_snapshots SET status = 'pending_review' WHERE id = $1 AND status = 'settling'", [claim.id]);
    }
  } catch (err) {
    logger.warning('releaseSeasonClaim', 'Failed to release season claim', { error: err.message });
  }
}

/**
 * Writes every PostgreSQL side-effect of a settlement (reward rows, cosmetics, final snapshot)
 * on the caller's active transaction client so wallet ledger + loyalty tables commit atomically (CRIT-08).
 */
async function commitSettlementOnClient(client, { claim, snapshotObj, grantedRows, cosmeticUpdates }) {
  for (const row of grantedRows) {
    await client.query(
      `INSERT INTO leaderboard_reward_ledger (
        id, season_key, board_type, user_id, user_code, user_name, rank,
        reward_type, reward_value, reward_code, reward_label,
        max_cap_vnd, used_amount_vnd, expires_at, status, wallet_ledger_ref
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        row.id, row.seasonKey, row.boardType, row.userId, row.userCode, row.userName, row.rank,
        row.rewardType, row.rewardValue, row.rewardCode, row.rewardLabel,
        row.maxCapVnd, 0, row.expiresAt, row.status, row.walletLedgerRef
      ]
    );
  }
  for (const [userId, { next }] of cosmeticUpdates) {
    await client.query('UPDATE users SET active_cosmetics = $1::jsonb WHERE id = $2', [JSON.stringify(next), userId]);
  }
  const settled = await client.query(
    `UPDATE leaderboard_season_snapshots SET
       season_name = $2, period_mode = $3, status = 'settled',
       total_cash_vnd = $4, total_boost_cap_vnd = $5, winners_count = $6,
       config_snapshot_json = $7::jsonb, rankings_json = $8::jsonb,
       settled_by = $9, settled_at = NOW()
     WHERE id = $1 AND status = 'settling'`,
    [
      claim.id, snapshotObj.seasonName, snapshotObj.periodMode, snapshotObj.totalCashVnd,
      snapshotObj.totalBoostCapVnd, snapshotObj.winnersCount,
      JSON.stringify(snapshotObj.configSnapshot), JSON.stringify(snapshotObj.rankings),
      snapshotObj.settledBy
    ]
  );
  if (settled.rowCount !== 1) {
    const err = new Error('Mùa giải đã được xử lý bởi một thao tác khác.');
    err.status = 409;
    throw err;
  }
}

/**
 * Non-destructive revoke: writes compensating `leaderboard_reward_clawback` ledger entry,
 * removes active cosmetics/boost, and updates status to `revoked`.
 */
async function revokeLeaderboardReward({
  db,
  rewardId,
  reason = 'Điều chỉnh sau đối soát',
  adminUser,
  withUserLock,
  appendLedgerEntry,
  recalculateUserWallet,
  createNotification,
  recordAuditLog,
  saveDb
}) {
  const pool = getPgPool();
  let row = null;
  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query('SELECT * FROM leaderboard_reward_ledger WHERE id = $1 LIMIT 1', [rewardId]);
    if (res.rows[0]) {
      const r = res.rows[0];
      row = {
        id: r.id,
        seasonKey: r.season_key,
        boardType: r.board_type,
        userId: r.user_id,
        userCode: r.user_code,
        userName: r.user_name,
        rank: r.rank,
        rewardType: r.reward_type,
        rewardValue: Number(r.reward_value || 0),
        rewardCode: r.reward_code,
        rewardLabel: r.reward_label,
        status: r.status
      };
    }
  } else {
    row = memRewardLedger.get(rewardId) || null;
  }

  if (!row) {
    const err = new Error('Không tìm thấy bản ghi phần thưởng.');
    err.status = 404;
    throw err;
  }
  if (row.status === 'revoked') {
    const err = new Error('Phần thưởng này đã được thu hồi trước đó.');
    err.status = 409;
    throw err;
  }

  const cleanReason = String(reason || 'Điều chỉnh sau đối soát').trim().slice(0, 160);
  const userObj = (db.users || []).find((u) => u.id === row.userId);
  const prevLedgerLen = Array.isArray(db.ledger) ? db.ledger.length : 0;
  const prevAuditLen = Array.isArray(db.auditLogs) ? db.auditLogs.length : 0;
  const prevUserSnapshot = userObj ? structuredClone(userObj) : null;

  const lockKey = userObj?.id || `lbr:${row.id}`;
  await withUserLock(lockKey, async () => {
    // Re-check status inside lock to guard against concurrent double-revoke in memory mode
    if (!pool && memRewardLedger.get(rewardId)?.status === 'revoked') {
      const err = new Error('Phần thưởng này đã được thu hồi trước đó.');
      err.status = 409;
      throw err;
    }

    try {
      if (row.rewardType === 'wallet_bonus' && row.rewardValue > 0 && userObj) {
        appendLedgerEntry(
          userObj.id,
          'leaderboard_reward_clawback',
          -Math.abs(row.rewardValue),
          `lb_revoke:${row.id}`,
          `Thu hồi thưởng BXH (${row.seasonKey}): -${row.rewardValue.toLocaleString('vi-VN')}đ (${cleanReason})`
        );
        recalculateUserWallet(userObj.id, { persist: false });
      }

      if (userObj && userObj.activeCosmetics && typeof userObj.activeCosmetics === 'object') {
        const c = { ...userObj.activeCosmetics };
        if (c.frame?.rewardId === row.id) c.frame = null;
        if (c.badge?.rewardId === row.id) c.badge = null;
        if (c.activeBoost?.rewardId === row.id) c.activeBoost = null;
        if (Array.isArray(c.perks)) c.perks = c.perks.filter((p) => p?.rewardId !== row.id);
        userObj.activeCosmetics = c;
      }

      recordAuditLog(db, {
        adminId: adminUser?.id || 'admin',
        adminName: adminUser?.name || 'Quản Trị Viên',
        action: 'revoke_leaderboard_reward',
        targetId: row.id,
        details: { userId: row.userId, rewardType: row.rewardType, rewardValue: row.rewardValue, reason: cleanReason }
      });

      if (pool) {
        // Atomically transition reward status='granted' -> 'revoked' inside the SAME PG transaction as wallet clawback (CRIT-08)
        await saveDb(db, {
          onBeforeCommit: async (client) => {
            const upd = await client.query(
              `UPDATE leaderboard_reward_ledger
               SET status = 'revoked', revoke_reason = $2, updated_at = NOW()
               WHERE id = $1 AND status = 'granted'
               RETURNING id`,
              [row.id, cleanReason]
            );
            if (upd.rowCount !== 1) {
              const err = new Error('Phần thưởng này đã được thu hồi trước đó.');
              err.status = 409;
              throw err;
            }
          }
        });
      } else {
        await saveDb(db);
        row.status = 'revoked';
        row.revokeReason = cleanReason;
        row.updatedAt = new Date().toISOString();
      }
    } catch (err) {
      if (Array.isArray(db.ledger) && db.ledger.length > prevLedgerLen) {
        db.ledger.length = prevLedgerLen;
      }
      if (Array.isArray(db.auditLogs) && db.auditLogs.length > prevAuditLen) {
        db.auditLogs.splice(0, db.auditLogs.length - prevAuditLen);
      }
      if (userObj && prevUserSnapshot) {
        Object.assign(userObj, prevUserSnapshot);
      }
      throw err;
    }
  });

  if (userObj && typeof createNotification === 'function') {
    void createNotification({
      userId: userObj.id,
      type: 'lb_reward_revoked',
      title: 'Điều chỉnh phần thưởng Bảng xếp hạng',
      message: `Phần thưởng "${row.rewardLabel}" (${row.seasonKey}) đã được thu hồi. Lý do: ${cleanReason}.`,
      dedupeKey: `lb_revoke:${row.id}`,
      metadata: { targetView: 'wallet' }
    }).catch(() => {});
  }

  return { ok: true, rewardId: row.id, status: 'revoked' };
}

/**
 * Apply active `cashback_boost` when an order is approved, strictly enforcing:
 * 1) `maxCapVnd - usedAmountVnd` cap (atomically in PostgreSQL WHERE clause),
 * 2) total user cashback <= 100% of `netCommission` (never net loss to LiLa - HIGH-11).
 */
async function applyActiveBoostForUserOrder({ userObj, netCommission, currentCashback = 0, client = null }) {
  if (!userObj || !Number.isFinite(netCommission) || netCommission <= 0) return { extraCashback: 0, boostPercent: 0 };
  const cosmetics = getActiveUserCosmetics(userObj);
  const boost = cosmetics.activeBoost;
  if (!boost || !boost.percent || boost.percent <= 0) return { extraCashback: 0, boostPercent: 0 };

  const remainingCap = Math.max(0, Number(boost.maxCapVnd || 0) - Number(boost.usedAmountVnd || 0));
  const maxAllowedByNet = Math.max(0, Math.round(netCommission) - Math.max(0, Math.round(Number(currentCashback || 0))));
  if (remainingCap <= 0 || maxAllowedByNet <= 0) return { extraCashback: 0, boostPercent: 0 };

  const rawExtra = Math.round((netCommission * Number(boost.percent)) / 100);
  const extraCashback = Math.min(rawExtra, remainingCap, maxAllowedByNet);
  if (extraCashback <= 0) return { extraCashback: 0, boostPercent: 0 };

  const pool = client ? null : getPgPool();
  const executor = client || pool;
  if (executor) {
    if (pool) await ensureLoyaltySchema(pool);
    const upd = await executor.query(
      `UPDATE leaderboard_reward_ledger
       SET used_amount_vnd = used_amount_vnd + $1, updated_at = NOW()
       WHERE id = $2
         AND status = 'granted'
         AND (expires_at IS NULL OR expires_at > NOW())
         AND used_amount_vnd + $1 <= max_cap_vnd
       RETURNING used_amount_vnd, max_cap_vnd`,
      [extraCashback, boost.rewardId]
    );
    if (upd.rowCount !== 1) {
      return { extraCashback: 0, boostPercent: Number(boost.percent), remainingCapAfter: 0 };
    }
    const nextUsed = Number(upd.rows[0].used_amount_vnd || 0);
    const maxCap = Number(upd.rows[0].max_cap_vnd || boost.maxCapVnd || 0);
    boost.usedAmountVnd = nextUsed;
    userObj.activeCosmetics = { ...cosmetics, activeBoost: boost };
    await executor.query('UPDATE users SET active_cosmetics = $1::jsonb WHERE id = $2', [
      JSON.stringify(userObj.activeCosmetics),
      userObj.id
    ]);
    return { extraCashback, boostPercent: Number(boost.percent), remainingCapAfter: Math.max(0, maxCap - nextUsed) };
  }

  // Memory / JSON mode
  boost.usedAmountVnd = Number(boost.usedAmountVnd || 0) + extraCashback;
  userObj.activeCosmetics = { ...cosmetics, activeBoost: boost };
  if (memRewardLedger.has(boost.rewardId)) {
    const rec = memRewardLedger.get(boost.rewardId);
    rec.usedAmountVnd = boost.usedAmountVnd;
  }
  return { extraCashback, boostPercent: Number(boost.percent), remainingCapAfter: Math.max(0, remainingCap - extraCashback) };
}

async function listSeasonHistory({ limit = 25 } = {}) {
  const safeLimit = Math.min(50, Math.max(5, Number(limit) || 25));
  const pool = getPgPool();
  if (pool) {
    await ensureLoyaltySchema(pool);
    const [snapsRes, ledgerRes] = await Promise.all([
      pool.query(
        `SELECT id, season_key, board_type, season_name, period_mode, status,
                total_cash_vnd, total_boost_cap_vnd, winners_count, settled_by, settled_at
         FROM leaderboard_season_snapshots
         ORDER BY settled_at DESC
         LIMIT $1`,
        [safeLimit]
      ),
      pool.query(
        `SELECT id, season_key, board_type, user_id, user_code, user_name, rank,
                reward_type, reward_value, reward_label, max_cap_vnd, used_amount_vnd,
                expires_at, status, revoke_reason, created_at
         FROM leaderboard_reward_ledger
         ORDER BY created_at DESC
         LIMIT $1`,
        [safeLimit * 2]
      )
    ]);
    return {
      snapshots: snapsRes.rows.map((r) => ({
        id: r.id,
        seasonKey: r.season_key,
        boardType: r.board_type,
        seasonName: r.season_name,
        periodMode: r.period_mode,
        status: r.status,
        totalCashVnd: r.total_cash_vnd || 0,
        totalBoostCapVnd: r.total_boost_cap_vnd || 0,
        winnersCount: r.winners_count || 0,
        settledBy: r.settled_by || '',
        settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null
      })),
      rewards: ledgerRes.rows.map((r) => ({
        id: r.id,
        seasonKey: r.season_key,
        boardType: r.board_type,
        userId: r.user_id,
        userCode: r.user_code || '',
        userName: r.user_name || '',
        rank: r.rank,
        rewardType: r.reward_type,
        rewardValue: r.reward_value || 0,
        rewardLabel: r.reward_label || '',
        maxCapVnd: r.max_cap_vnd || 0,
        usedAmountVnd: r.used_amount_vnd || 0,
        expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
        status: r.status,
        revokeReason: r.revoke_reason || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
      }))
    };
  }

  return {
    snapshots: [...memSnapshots.values()]
      .sort((a, b) => String(b.settledAt).localeCompare(String(a.settledAt)))
      .slice(0, safeLimit),
    rewards: [...memRewardLedger.values()]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, safeLimit * 2)
  };
}

/**
 * Stage 2 Cron: Automatically freezes a `pending_review` snapshot for the previous completed
 * weekly/monthly season if not yet snapshotted. Never auto-credits cash — waits for Admin review!
 */
async function autoSnapshotEndedSeasons({ db, computeRankedListForWindow, nowMs = Date.now() }) {
  const cfgV2 = getNormalizedLeaderboardConfigV2(db.settings);
  const pool = getPgPool();
  if (pool) await ensureLoyaltySchema(pool);

  const created = [];
  const skipped = [];

  for (const boardType of VALID_BOARD_TYPES) {
    const boardCfg = cfgV2.boards[boardType];
    if (!boardCfg?.enabled || !['weekly', 'monthly'].includes(boardCfg.periodMode)) {
      skipped.push({ boardType, reason: 'disabled_or_non_periodic' });
      continue;
    }

    const prevWin = getPreviousSeasonWindow(boardCfg.periodMode, nowMs);
    if (!prevWin) {
      skipped.push({ boardType, reason: 'no_prev_window' });
      continue;
    }

    const existing = await hasSnapshot(prevWin.seasonKey, boardType);
    if (existing) {
      skipped.push({ boardType, seasonKey: prevWin.seasonKey, reason: `exists:${existing.status}` });
      continue;
    }

    const rankedList = typeof computeRankedListForWindow === 'function'
      ? computeRankedListForWindow(db, boardType, prevWin)
      : [];

    const preview = await previewSeasonSettlement({
      db,
      boardType,
      rankedList,
      seasonWindow: { activePeriod: prevWin.periodMode, label: prevWin.label },
      seasonKeyOverride: prevWin.seasonKey,
      nowMs
    });

    const eligibleWinners = preview.candidates.filter((c) => c.eligible);
    const snapId = `snap_${crypto.randomBytes(6).toString('hex')}`;
    const nowIso = new Date(nowMs).toISOString();
    const snapshotObj = {
      id: snapId,
      seasonKey: prevWin.seasonKey,
      boardType,
      seasonName: boardCfg.seasonName || prevWin.label,
      periodMode: prevWin.periodMode,
      status: 'pending_review',
      totalCashVnd: preview.projectedCash,
      totalBoostCapVnd: preview.projectedBoostCap,
      winnersCount: eligibleWinners.length,
      configSnapshot: boardCfg,
      rankings: eligibleWinners.map((w) => ({
        rank: w.rank,
        userId: w.userId,
        code: w.code,
        displayName: w.displayName || maskPublicWinnerName(w.name, w.isAnonymous),
        isAnonymous: Boolean(w.isAnonymous),
        hideAmount: Boolean(w.hideAmount),
        totalSpend: w.totalSpend,
        totalCashback: w.totalCashback
      })),
      settledBy: 'cron_auto_snapshot',
      settledAt: nowIso
    };

    if (pool) {
      await pool.query(
        `INSERT INTO leaderboard_season_snapshots (
          id, season_key, board_type, season_name, period_mode, status,
          total_cash_vnd, total_boost_cap_vnd, winners_count,
          config_snapshot_json, rankings_json, settled_by, settled_at
        ) VALUES ($1,$2,$3,$4,$5,'pending_review',$6,$7,$8,$9::jsonb,$10::jsonb,$11,NOW())
        ON CONFLICT (season_key, board_type) DO NOTHING`,
        [
          snapshotObj.id, snapshotObj.seasonKey, snapshotObj.boardType, snapshotObj.seasonName,
          snapshotObj.periodMode, snapshotObj.totalCashVnd, snapshotObj.totalBoostCapVnd,
          snapshotObj.winnersCount, JSON.stringify(snapshotObj.configSnapshot),
          JSON.stringify(snapshotObj.rankings), snapshotObj.settledBy
        ]
      );
    } else {
      memSnapshots.set(`${snapshotObj.seasonKey}:${snapshotObj.boardType}`, snapshotObj);
    }

    created.push({
      id: snapshotObj.id,
      seasonKey: snapshotObj.seasonKey,
      boardType,
      winnersCount: snapshotObj.winnersCount,
      projectedCash: snapshotObj.totalCashVnd
    });
  }

  return { created, skipped };
}

/**
 * Stage 2: Public Hall of Fame — recent settled seasons with Top 3 winners (safe public fields).
 */
async function getPublicSeasonHallOfFame({ limit = 10 } = {}) {
  const safeLimit = Math.min(20, Math.max(3, Number(limit) || 10));
  const pool = getPgPool();
  let snaps = [];

  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query(
      `SELECT id, season_key, board_type, season_name, period_mode, winners_count, rankings_json, settled_at
       FROM leaderboard_season_snapshots
       WHERE status = 'settled'
       ORDER BY settled_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    snaps = res.rows.map((r) => ({
      id: r.id,
      seasonKey: r.season_key,
      boardType: r.board_type,
      boardLabel: r.board_type === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa',
      seasonName: r.season_name || r.season_key,
      periodMode: r.period_mode,
      winnersCount: r.winners_count || 0,
      top3: (Array.isArray(r.rankings_json) ? r.rankings_json : []).slice(0, 3).map((x) => {
        const isAnon = Boolean(x.isAnonymous);
        const hideAmt = Boolean(x.hideAmount);
        return {
          rank: x.rank,
          name: maskPublicWinnerName(x.displayName || x.name, isAnon),
          isAnonymous: isAnon,
          hideAmount: hideAmt,
          totalSpend: hideAmt ? null : Number(x.totalSpend || 0),
          totalCashback: hideAmt ? null : Number(x.totalCashback || 0)
        };
      }),
      settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null
    }));
  } else {
    snaps = [...memSnapshots.values()]
      .filter((s) => s.status === 'settled')
      .sort((a, b) => String(b.settledAt).localeCompare(String(a.settledAt)))
      .slice(0, safeLimit)
      .map((s) => ({
        id: s.id,
        seasonKey: s.seasonKey,
        boardType: s.boardType,
        boardLabel: s.boardType === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa',
        seasonName: s.seasonName || s.seasonKey,
        periodMode: s.periodMode,
        winnersCount: s.winnersCount || 0,
        top3: (s.rankings || []).slice(0, 3).map((x) => {
          const isAnon = Boolean(x.isAnonymous);
          const hideAmt = Boolean(x.hideAmount);
          return {
            rank: x.rank,
            name: maskPublicWinnerName(x.displayName || x.name, isAnon),
            isAnonymous: isAnon,
            hideAmount: hideAmt,
            totalSpend: hideAmt ? null : Number(x.totalSpend || 0),
            totalCashback: hideAmt ? null : Number(x.totalCashback || 0)
          };
        }),
        settledAt: s.settledAt
      }));
  }

  return snaps;
}

/**
 * Stage 2: Authenticated user's personal season reward history + active cosmetics/boost progress.
 */
async function getUserSeasonHistory({ db, userId, limit = 20 }) {
  const safeLimit = Math.min(40, Math.max(5, Number(limit) || 20));
  const userObj = (db.users || []).find((u) => u.id === userId) || null;
  const activeCosmetics = getActiveUserCosmetics(userObj);

  const pool = getPgPool();
  let rewards = [];
  if (pool) {
    await ensureLoyaltySchema(pool);
    const res = await pool.query(
      `SELECT id, season_key, board_type, rank, reward_type, reward_value, reward_code,
              reward_label, max_cap_vnd, used_amount_vnd, expires_at, status, revoke_reason, created_at
       FROM leaderboard_reward_ledger
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [userId, safeLimit]
    );
    rewards = res.rows.map((r) => ({
      id: r.id,
      seasonKey: r.season_key,
      boardType: r.board_type,
      boardLabel: r.board_type === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa',
      rank: r.rank,
      rewardType: r.reward_type,
      rewardValue: Number(r.reward_value || 0),
      rewardCode: r.reward_code || '',
      rewardLabel: r.reward_label || '',
      maxCapVnd: Number(r.max_cap_vnd || 0),
      usedAmountVnd: Number(r.used_amount_vnd || 0),
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      status: r.status,
      revokeReason: r.revoke_reason || null,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null
    }));
  } else {
    rewards = [...memRewardLedger.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, safeLimit)
      .map((r) => ({
        ...r,
        boardLabel: r.boardType === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa'
      }));
  }

  return { activeCosmetics, rewards };
}

/**
 * Stage 2: Admin Season ROI Report (integrates actual wallet payouts + boost usage vs LiLa net commission).
 */
async function getSeasonRoiReport({ db, limit = 12 } = {}) {
  const safeLimit = Math.min(24, Math.max(3, Number(limit) || 12));
  const pool = getPgPool();
  let snapshots = [];
  let allRewards = [];

  if (pool) {
    await ensureLoyaltySchema(pool);
    const [snapsRes, rwRes] = await Promise.all([
      pool.query(
        `SELECT id, season_key, board_type, season_name, period_mode, status,
                total_cash_vnd, total_boost_cap_vnd, winners_count, rankings_json, settled_at
         FROM leaderboard_season_snapshots
         WHERE status = 'settled'
         ORDER BY settled_at DESC
         LIMIT $1`,
        [safeLimit]
      ),
      pool.query(
        `SELECT season_key, board_type, reward_type, reward_value, max_cap_vnd, used_amount_vnd, status
         FROM leaderboard_reward_ledger
         WHERE status = 'granted'`
      )
    ]);
    snapshots = snapsRes.rows.map((r) => ({
      id: r.id,
      seasonKey: r.season_key,
      boardType: r.board_type,
      seasonName: r.season_name || r.season_key,
      periodMode: r.period_mode,
      winnersCount: r.winners_count || 0,
      rankings: Array.isArray(r.rankings_json) ? r.rankings_json : [],
      settledAt: r.settled_at ? new Date(r.settled_at).toISOString() : null
    }));
    allRewards = rwRes.rows.map((r) => ({
      seasonKey: r.season_key,
      boardType: r.board_type,
      rewardType: r.reward_type,
      rewardValue: Number(r.reward_value || 0),
      maxCapVnd: Number(r.max_cap_vnd || 0),
      usedAmountVnd: Number(r.used_amount_vnd || 0),
      status: r.status
    }));
  } else {
    snapshots = [...memSnapshots.values()]
      .filter((s) => s.status === 'settled')
      .sort((a, b) => String(b.settledAt).localeCompare(String(a.settledAt)))
      .slice(0, safeLimit);
    allRewards = [...memRewardLedger.values()].filter((r) => r.status === 'granted');
  }

  const approvedOrders = (db.orders || []).filter((o) => o.status === 'approved' && !o.clawbackAt);

  // Build per-board chronologically ordered snapshots for retention calculation
  const byBoard = { spend: [], cashback: [] };
  for (const s of [...snapshots].reverse()) {
    if (byBoard[s.boardType]) byBoard[s.boardType].push(s);
  }
  const retentionMap = new Map();
  for (const board of VALID_BOARD_TYPES) {
    const arr = byBoard[board];
    for (let i = 1; i < arr.length; i++) {
      const prevSet = new Set((arr[i - 1].rankings || []).map((x) => String(x.userId)));
      const curList = (arr[i].rankings || []).map((x) => String(x.userId));
      const retained = prevSet.size > 0 ? curList.filter((uid) => prevSet.has(uid)).length : 0;
      const pct = prevSet.size > 0 ? Math.round((retained / prevSet.size) * 100) : 0;
      retentionMap.set(`${arr[i].seasonKey}:${board}`, pct);
    }
  }

  let sumRewardCost = 0;
  let sumNetRevenue = 0;
  let sumGmv = 0;

  const seasons = snapshots.map((s) => {
    const rwList = allRewards.filter((r) => r.seasonKey === s.seasonKey && r.boardType === s.boardType);
    const cashPaidVnd = rwList
      .filter((r) => r.rewardType === 'wallet_bonus')
      .reduce((acc, r) => acc + r.rewardValue, 0);
    const boostCapVnd = rwList
      .filter((r) => r.rewardType === 'cashback_boost')
      .reduce((acc, r) => acc + r.maxCapVnd, 0);
    const boostUsedVnd = rwList
      .filter((r) => r.rewardType === 'cashback_boost')
      .reduce((acc, r) => acc + r.usedAmountVnd, 0);
    const totalRewardCostVnd = cashPaidVnd + boostUsedVnd;

    const win = getSeasonKeyTimeWindow(s.seasonKey);
    const seasonOrders = win
      ? approvedOrders.filter((o) => {
          const ts = Date.parse(o.updatedAt || o.createdAt || '');
          return Number.isFinite(ts) && ts >= win.startMs && ts <= win.endMs;
        })
      : approvedOrders;

    let gmvVnd = 0;
    let netLiLaRevenueVnd = 0;
    const activeBuyers = new Set();
    for (const o of seasonOrders) {
      gmvVnd += Math.max(0, Number(o.orderAmount || 0));
      const orderNetShare =
        o.adminShareAmount !== undefined && o.adminShareAmount !== null
          ? Number(o.adminShareAmount)
          : Math.max(0, Number(o.netCommission || o.totalCommission || 0) - Number(o.userCashbackAmount || 0));
      netLiLaRevenueVnd += Math.max(0, Math.round(Number.isFinite(orderNetShare) ? orderNetShare : 0));
      if (o.userId) activeBuyers.add(o.userId);
    }

    const costToRevenuePct = netLiLaRevenueVnd > 0
      ? Math.round((totalRewardCostVnd / netLiLaRevenueVnd) * 1000) / 10
      : totalRewardCostVnd > 0 ? 100 : 0;

    const roiStatus = costToRevenuePct <= 15 ? 'healthy' : costToRevenuePct <= 20 ? 'watch' : 'high';
    sumRewardCost += totalRewardCostVnd;
    sumNetRevenue += netLiLaRevenueVnd;
    sumGmv += gmvVnd;

    return {
      seasonKey: s.seasonKey,
      boardType: s.boardType,
      boardLabel: s.boardType === 'cashback' ? 'Vua Hoàn Tiền' : 'Đại Gia LiLa',
      seasonName: s.seasonName,
      winnersCount: s.winnersCount,
      activeBuyersCount: activeBuyers.size,
      approvedOrdersCount: seasonOrders.length,
      gmvVnd,
      netLiLaRevenueVnd,
      cashPaidVnd,
      boostCapVnd,
      boostUsedVnd,
      totalRewardCostVnd,
      costToRevenuePct,
      roiStatus,
      retentionPct: retentionMap.get(`${s.seasonKey}:${s.boardType}`) ?? null,
      settledAt: s.settledAt
    };
  });

  const overallCostPct = sumNetRevenue > 0
    ? Math.round((sumRewardCost / sumNetRevenue) * 1000) / 10
    : sumRewardCost > 0 ? 100 : 0;

  return {
    summary: {
      settledSeasonsCount: seasons.length,
      totalRewardCostVnd: sumRewardCost,
      totalNetRevenueVnd: sumNetRevenue,
      totalGmvVnd: sumGmv,
      overallCostToRevenuePct: overallCostPct,
      targetMaxPct: 20,
      overallStatus: overallCostPct <= 15 ? 'healthy' : overallCostPct <= 20 ? 'watch' : 'high'
    },
    seasons
  };
}

function clearMemoryLoyalty() {
  memSnapshots.clear();
  memRewardLedger.clear();
}

module.exports = {
  OFFICIAL_REWARD_TYPES,
  REWARD_PRESETS,
  getCanonicalSeasonKey,
  getPreviousSeasonWindow,
  getSeasonKeyTimeWindow,
  getNormalizedLeaderboardConfigV2,
  estimateBoardBudget,
  getActiveUserCosmetics,
  previewSeasonSettlement,
  settleSeasonRewards,
  revokeLeaderboardReward,
  applyActiveBoostForUserOrder,
  listSeasonHistory,
  autoSnapshotEndedSeasons,
  getPublicSeasonHallOfFame,
  getUserSeasonHistory,
  getSeasonRoiReport,
  ensureLoyaltySchema,
  clearMemoryLoyalty
};
