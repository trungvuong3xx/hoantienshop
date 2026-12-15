function mapUserRow(row) { return {
      id: row.id,
      code: row.code,
      name: row.name || '',
      phone: row.phone,
      email: row.email || '',
      passwordHash: row.password_hash,
      role: row.role || 'user',
      tokenVersion: Number(row.token_version || 1),
      referredBy: row.referred_by || null,
      balanceAvailable: Math.round(Number(row.balance_available || 0)),
      balancePending: Math.round(Number(row.balance_pending || 0)),
      totalEarned: Math.round(Number(row.total_earned || 0)),
      totalWithdrawn: Math.round(Number(row.total_withdrawn || 0)),
      bankName: row.bank_name || '',
      bankAccount: row.bank_account || '',
      bankOwner: row.bank_owner || '',
      accountLocked: Boolean(row.account_locked),
      isDeleted: Boolean(row.is_deleted),
      deletedAt: row.deleted_at ? new Date(row.deleted_at).toISOString() : null,
      deletedByAdminId: row.deleted_by_admin_id || null,
      hasNegativeBalance: Boolean(row.has_negative_balance),
      customCashbackPercent: row.custom_cashback_percent !== null && row.custom_cashback_percent !== undefined
        ? Number(row.custom_cashback_percent)
        : null,
      totalApprovedSpend: Math.round(Number(row.total_approved_spend || 0)),
      vipTier: row.vip_tier || 'bronze',
      avatarUrl: row.avatar_url || '',
      hideFromLeaderboard: Boolean(row.hide_from_leaderboard),
      leaderboardAnonymous: Boolean(row.leaderboard_anonymous),
      leaderboardHideAmount: Boolean(row.leaderboard_hide_amount),
      lbNotifyDisabled: Boolean(row.lb_notify_disabled),
      activeCosmetics: row.active_cosmetics && typeof row.active_cosmetics === 'object' ? row.active_cosmetics : null,
      personalBoost: {
        configuredBoostPercent:
          row.personal_boost_percent !== null && row.personal_boost_percent !== undefined
            ? Number(row.personal_boost_percent)
            : null,
        maxOrders:
          row.personal_boost_max_orders !== null && row.personal_boost_max_orders !== undefined
            ? Math.trunc(Number(row.personal_boost_max_orders))
            : null,
        enabled: Boolean(row.personal_boost_enabled),
        showBadge: Boolean(row.personal_boost_show_badge),
        cycleId: row.personal_boost_cycle_id || null,
        startedAt: row.personal_boost_started_at ? new Date(row.personal_boost_started_at).toISOString() : null,
        endedAt: row.personal_boost_ended_at ? new Date(row.personal_boost_ended_at).toISOString() : null,
        updatedAt: row.personal_boost_updated_at ? new Date(row.personal_boost_updated_at).toISOString() : null
      },
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : new Date().toISOString()
    }; }
module.exports = { mapUserRow };
