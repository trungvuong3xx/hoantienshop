(function initLilaSessionManager(globalScope) {
  'use strict';

  const STORAGE_KEYS = {
    token: 'hts_token',
    expiresAt: 'hts_access_expires_at',
    lastRefreshOkAt: 'hts_last_refresh_ok_at',
    activeUserCode: 'hts_active_user_code',
    syncEvent: 'hts_auth_sync_evt'
  };

  const PROACTIVE_BUFFER_MS = 4 * 60 * 1000;
  const VISIBILITY_STALE_MS = 20 * 60 * 1000;
  const CHANNEL_NAME = 'lila_auth_sync';

  let currentUser = null;
  let accessExpiresAt = readStoredNumber(STORAGE_KEYS.expiresAt);
  let lastAuthVerifiedAt = readStoredNumber(STORAGE_KEYS.lastRefreshOkAt) || 0;
  let status = safeStorageGet(STORAGE_KEYS.token) ? 'verifying' : 'guest';
  let refreshInFlight = null;
  let proactiveTimer = null;
  let channel = null;
  const seenNonces = new Set();

  const hooks = {
    onSessionRefreshed: null,
    onSessionExpired: null,
    onLogoutSync: null,
    onVisibilityReturn: null
  };

  function readStoredNumber(key) {
    const raw = safeStorageGet(key);
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  function safeStorageGet(key) {
    try {
      return globalScope.localStorage ? globalScope.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, val) {
    try {
      if (!globalScope.localStorage) return;
      if (val === null || val === undefined) {
        globalScope.localStorage.removeItem(key);
      } else {
        globalScope.localStorage.setItem(key, String(val));
      }
    } catch {
      // Ignore quota / privacy mode storage errors
    }
  }

  function clearRefreshTimer() {
    if (proactiveTimer) {
      clearTimeout(proactiveTimer);
      proactiveTimer = null;
    }
  }

  function scheduleProactiveRefresh() {
    clearRefreshTimer();
    if (!safeStorageGet(STORAGE_KEYS.token)) return;
    if (!Number.isFinite(accessExpiresAt) || accessExpiresAt <= 0) return;

    const leadMs = accessExpiresAt - Date.now() - PROACTIVE_BUFFER_MS;
    const delayMs = Math.max(10000, Math.min(leadMs, 24 * 60 * 60 * 1000));
    proactiveTimer = setTimeout(() => {
      if (!safeStorageGet(STORAGE_KEYS.token)) return;
      void refresh({ reason: 'proactive' });
    }, delayMs);
    if (proactiveTimer && typeof proactiveTimer.unref === 'function') {
      proactiveTimer.unref();
    }
  }

  function sanitizeSyncUser(user) {
    if (!user || typeof user !== 'object') return null;
    return {
      id: user.id || null,
      code: user.code || '',
      name: user.name || '',
      role: user.role || 'user',
      avatarUrl: user.avatarUrl || ''
    };
  }

  function broadcastEvent(payload) {
    const safePayload = payload && typeof payload === 'object' ? { ...payload } : {};
    if (safePayload.user) {
      safePayload.user = sanitizeSyncUser(safePayload.user);
    }
    const msg = {
      ...safePayload,
      ts: Date.now(),
      nonce: Math.random().toString(36).slice(2, 8)
    };
    if (channel) {
      try {
        channel.postMessage(msg);
      } catch {
        // Fallback handled below
      }
    }
    safeStorageSet(STORAGE_KEYS.syncEvent, JSON.stringify(msg));
  }

  function markAuthenticated(user, expiresAtMs, { emitType = null } = {}) {
    currentUser = user || currentUser;
    status = 'authenticated';
    lastAuthVerifiedAt = Date.now();
    safeStorageSet(STORAGE_KEYS.token, 'cookie-session');
    safeStorageSet(STORAGE_KEYS.lastRefreshOkAt, lastAuthVerifiedAt);
    if (currentUser && currentUser.code) {
      safeStorageSet(STORAGE_KEYS.activeUserCode, currentUser.code);
    }

    const parsedExp = Number(expiresAtMs);
    if (Number.isFinite(parsedExp) && parsedExp > Date.now()) {
      accessExpiresAt = parsedExp;
      safeStorageSet(STORAGE_KEYS.expiresAt, parsedExp);
    } else if (!accessExpiresAt || accessExpiresAt <= Date.now()) {
      // Fallback: 55m from now when endpoint didn't supply explicit exp
      accessExpiresAt = Date.now() + 55 * 60 * 1000;
      safeStorageSet(STORAGE_KEYS.expiresAt, accessExpiresAt);
    }

    scheduleProactiveRefresh();
    if (emitType && currentUser) {
      broadcastEvent({
        type: emitType,
        user: sanitizeSyncUser(currentUser),
        userId: currentUser.id || null,
        userCode: currentUser.code || null,
        accessExpiresAt
      });
    }
  }

  function markLoggedOut({ broadcast = false } = {}) {
    clearRefreshTimer();
    currentUser = null;
    accessExpiresAt = null;
    lastAuthVerifiedAt = 0;
    status = 'guest';
    safeStorageSet(STORAGE_KEYS.token, null);
    safeStorageSet(STORAGE_KEYS.expiresAt, null);
    safeStorageSet(STORAGE_KEYS.lastRefreshOkAt, null);
    safeStorageSet(STORAGE_KEYS.activeUserCode, null);
    safeStorageSet(STORAGE_KEYS.syncEvent, null);
    if (broadcast) {
      broadcastEvent({ type: 'AUTH_LOGGED_OUT' });
    }
  }

  const LOCK_STORAGE_KEY = 'hts_auth_refresh_lock';
  const LOCK_LEASE_MS = 8000;

  async function withCrossTabLock(fn) {
    const locks = globalScope.navigator && globalScope.navigator.locks;
    if (locks && typeof locks.request === 'function') {
      return locks.request('lila_auth_refresh', { mode: 'exclusive' }, fn);
    }
    // Fallback localStorage lease mutex for older WebViews (e.g. Zalo/iOS without navigator.locks)
    const ownerId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const waitDeadline = Date.now() + LOCK_LEASE_MS;
    let acquired = false;
    while (Date.now() < waitDeadline) {
      let existing = null;
      try {
        existing = JSON.parse(safeStorageGet(LOCK_STORAGE_KEY) || 'null');
      } catch {
        existing = null;
      }
      if (!existing || !existing.exp || existing.exp <= Date.now()) {
        safeStorageSet(LOCK_STORAGE_KEY, JSON.stringify({ id: ownerId, exp: Date.now() + LOCK_LEASE_MS }));
        try {
          const check = JSON.parse(safeStorageGet(LOCK_STORAGE_KEY) || 'null');
          if (check && check.id === ownerId) {
            acquired = true;
            break;
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    try {
      return await fn();
    } finally {
      if (acquired) {
        try {
          const cur = JSON.parse(safeStorageGet(LOCK_STORAGE_KEY) || 'null');
          if (cur && cur.id === ownerId) {
            safeStorageSet(LOCK_STORAGE_KEY, null);
          }
        } catch {
          safeStorageSet(LOCK_STORAGE_KEY, null);
        }
      }
    }
  }

  function readCachedUserFallback() {
    if (currentUser) return currentUser;
    try {
      const raw = safeStorageGet('hoantienshop_user_v1') || safeStorageGet('hts_user');
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && (parsed.code || parsed.name)) {
          return parsed;
        }
      }
    } catch {
      // ignore malformed cached user
    }
    const code = safeStorageGet(STORAGE_KEYS.activeUserCode);
    return code ? { code } : null;
  }

  async function performRefreshNetworkCall(reason) {
    const callStartedAt = Date.now();
    const hadTokenBeforeLock = Boolean(safeStorageGet(STORAGE_KEYS.token));
    return withCrossTabLock(async () => {
      // If another tab logged out while this tab waited for the lock, do not send a doomed refresh
      if (hadTokenBeforeLock && !safeStorageGet(STORAGE_KEYS.token)) {
        return null;
      }

      // If another tab already refreshed recently (while this tab waited or shortly before), reuse it
      const storedExp = readStoredNumber(STORAGE_KEYS.expiresAt);
      const recentRefreshAt = readStoredNumber(STORAGE_KEYS.lastRefreshOkAt) || 0;
      const refreshedByPeerTab =
        recentRefreshAt >= callStartedAt ||
        (reason === 'proactive' && Date.now() - recentRefreshAt < 60000);
      if (
        refreshedByPeerTab &&
        storedExp &&
        storedExp - Date.now() > PROACTIVE_BUFFER_MS + 30000 &&
        safeStorageGet(STORAGE_KEYS.token)
      ) {
        accessExpiresAt = storedExp;
        lastAuthVerifiedAt = recentRefreshAt;
        status = 'authenticated';
        scheduleProactiveRefresh();
        const resolvedUser = readCachedUserFallback();
        if (resolvedUser) {
          currentUser = resolvedUser;
          if (typeof hooks.onSessionRefreshed === 'function') {
            hooks.onSessionRefreshed(resolvedUser, { source: 'cross_tab', reason, reusedCrossTab: true });
          }
          return resolvedUser;
        }
        return { ok: true, reusedCrossTab: true };
      }

      const res = await globalScope.fetch('/api/auth/refresh', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest'
        },
        credentials: 'same-origin'
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || !data.user) {
        return null;
      }

      markAuthenticated(data.user, data.accessExpiresAt, { emitType: 'AUTH_REFRESHED' });
      if (typeof hooks.onSessionRefreshed === 'function') {
        hooks.onSessionRefreshed(data.user, { source: 'refresh', reason });
      }
      return data.user;
    });
  }

  async function refresh({ reason = 'manual' } = {}) {
    if (refreshInFlight) return refreshInFlight;

    status = 'verifying';
    refreshInFlight = (async () => {
      try {
        const user = await performRefreshNetworkCall(reason);
        if (!user) {
          status = 'expired';
          clearRefreshTimer();
          if (typeof hooks.onSessionExpired === 'function') {
            await hooks.onSessionExpired({ reason });
          }
          return null;
        }
        return user;
      } catch {
        status = safeStorageGet(STORAGE_KEYS.token) ? 'verifying' : 'guest';
        return null;
      } finally {
        refreshInFlight = null;
      }
    })();

    return refreshInFlight;
  }

  function handleSyncMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.nonce) {
      if (seenNonces.has(msg.nonce)) return;
      seenNonces.add(msg.nonce);
      if (seenNonces.size > 50) {
        const oldest = seenNonces.values().next().value;
        if (oldest !== undefined) seenNonces.delete(oldest);
      }
    }
    if (msg.type === 'AUTH_LOGGED_OUT') {
      markLoggedOut({ broadcast: false });
      // Always notify host app so Tab B clears its in-memory authToken even if Tab A already removed localStorage[hts_token]
      if (typeof hooks.onLogoutSync === 'function') {
        void hooks.onLogoutSync();
      }
      return;
    }
    if (msg.type === 'AUTH_REFRESHED' || msg.type === 'AUTH_LOGGED_IN') {
      const prevCode = currentUser && currentUser.code ? String(currentUser.code) : '';
      const nextCode = msg.userCode ? String(msg.userCode) : '';
      const accountSwitched = Boolean(nextCode && prevCode && nextCode !== prevCode);
      const nextUser = msg.user || currentUser;
      markAuthenticated(nextUser, msg.accessExpiresAt, { emitType: null });
      if (typeof hooks.onSessionRefreshed === 'function') {
        hooks.onSessionRefreshed(nextUser, {
          source: 'cross_tab',
          accountSwitched,
          eventType: msg.type
        });
      }
    }
  }

  function initCrossTabListeners() {
    if (typeof globalScope.BroadcastChannel === 'function') {
      try {
        channel = new globalScope.BroadcastChannel(CHANNEL_NAME);
        channel.onmessage = (evt) => handleSyncMessage(evt && evt.data);
      } catch {
        channel = null;
      }
    }

    if (typeof globalScope.addEventListener === 'function') {
      globalScope.addEventListener('storage', (evt) => {
        if (!evt) return;
        if (evt.key === STORAGE_KEYS.token && !evt.newValue) {
          handleSyncMessage({ type: 'AUTH_LOGGED_OUT' });
          return;
        }
        if (evt.key === STORAGE_KEYS.syncEvent && evt.newValue) {
          try {
            handleSyncMessage(JSON.parse(evt.newValue));
          } catch {
            // Ignore malformed sync payload
          }
        }
      });
    }

    function handleTabWakeup() {
      if (!safeStorageGet(STORAGE_KEYS.token)) return;
      const nearExpiry = Boolean(accessExpiresAt && Date.now() >= accessExpiresAt - PROACTIVE_BUFFER_MS);
      const staleVerification = Date.now() - lastAuthVerifiedAt > VISIBILITY_STALE_MS;
      if (nearExpiry || staleVerification) {
        void refresh({ reason: 'visibility' }).finally(() => {
          if (typeof hooks.onVisibilityReturn === 'function') {
            hooks.onVisibilityReturn();
          }
        });
      } else if (typeof hooks.onVisibilityReturn === 'function') {
        hooks.onVisibilityReturn();
      }
    }

    const doc = globalScope.document;
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', () => {
        if (doc.visibilityState !== 'visible') return;
        handleTabWakeup();
      });
    }

    if (typeof globalScope.addEventListener === 'function') {
      globalScope.addEventListener('pageshow', (evt) => {
        if (evt && evt.persisted) {
          handleTabWakeup();
        }
      });
    }
  }

  initCrossTabListeners();

  globalScope.LilaSession = {
    configure(nextHooks = {}) {
      Object.assign(hooks, nextHooks);
    },
    markAuthenticated,
    markLoggedOut,
    refresh,
    getStatus() {
      return status;
    },
    getAccessExpiresAt() {
      return accessExpiresAt;
    },
    getLastVerifiedAt() {
      return lastAuthVerifiedAt;
    },
    isSessionExpected() {
      return Boolean(safeStorageGet(STORAGE_KEYS.token));
    },
    getUser() {
      return currentUser;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
