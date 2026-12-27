// Service Worker for LiLa PWA
const CACHE_NAME = 'lila-pwa-v101';
const OFFLINE_URL = '/offline.html';
// Lean customer shell assets; admin & secondary assets are lazy-loaded and cached on demand.
const SHELL_ASSETS = ["/","/styles.css?v=2.9.69","/selectPopup.css?v=6","/analytics.js?v=1.0.6","/loyaltyRewards.js?v=2.0.2","/sessionManager.js?v=1.0.4","/app.js?v=2.9.72","/selectPopup.js?v=5"];
const OFFLINE_ASSETS = ['/offline.js', '/icon.svg'];
const LAZY_ADMIN_PATHS = ['/adminMobile.css', '/csvImport.js', '/tiktokReply.js', '/adminMobile.js', '/adminSettingsHub.js', '/adminAnalytics.js', '/faq.js', '/leaderboardShare.js'];

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(
        [OFFLINE_URL, '/offline.js', '/icon.svg', ...SHELL_ASSETS].map(
          (url) => new Request(url, { cache: 'reload' })
        )
      )
    )
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((cacheNames) =>
        Promise.all(
          cacheNames
            .filter((name) => name.startsWith('lila-pwa-') && name !== CACHE_NAME)
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

async function navigationResponse(request) {
  const controller = new AbortController();
  let timer;
  let reason = 'connection';
  try {
    return await Promise.race([
      (async () => {
        const response = await fetch(request, { signal: controller.signal });
        if (response.status >= 500) {
          reason = 'server';
          throw new Error('Server unavailable');
        }
        // Opaque redirects (status 0) or null-body statuses (204/205/304) must be returned directly
        // because constructing new Response(body, { status }) throws RangeError.
        if (
          response.type === 'opaqueredirect' ||
          response.type === 'opaque' ||
          response.status === 0 ||
          response.status === 204 ||
          response.status === 205 ||
          response.status === 304
        ) {
          return response;
        }
        // Include body download in the deadline, not just response headers.
        const body = await response.arrayBuffer();
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers
        });
      })(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reason = 'timeout';
          controller.abort();
          reject(new Error('Navigation timeout'));
        }, 10000);
      })
    ]);
  } catch {
    try {
      const reqUrl = new URL(request.url);
      if (reqUrl.pathname === '/' || reqUrl.pathname === '/index.html') {
        const cachedShell = await caches.match('/');
        if (cachedShell) return cachedShell;
      }
    } catch (_) {}
    const cached = await caches.match(OFFLINE_URL);
    const html = cached
      ? await cached.text()
      : '<h1>Không thể mở LiLa</h1><p>Kiểm tra Wi-Fi hoặc 4G/5G rồi mở lại ứng dụng.</p>';
    const headers = new Headers(cached ? cached.headers : undefined);
    headers.set('Content-Type', 'text/html; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    return new Response(html.replace('data-reason="connection"', `data-reason="${reason}"`), {
      status: 503,
      headers
    });
  } finally {
    clearTimeout(timer);
  }
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin || event.request.method !== 'GET') return;

  // API, authentication and affiliate redirect routes always stay live (never cached).
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/go/')) return;

  // Document navigations use Network-First with timeout + offline shell fallback.
  // Never overwrite '/' in the active versioned cache via SWR so HTML and versioned JS/CSS stay coherent.
  if (event.request.mode === 'navigate') {
    event.respondWith(navigationResponse(event.request));
    return;
  }

  const assetKey = url.pathname + url.search;
  const isVersionedShellAsset = assetKey !== '/' && SHELL_ASSETS.includes(assetKey);

  // Stale-While-Revalidate for versioned core shell assets, offline helper assets & lazy-loaded admin assets
  if (isVersionedShellAsset || OFFLINE_ASSETS.includes(url.pathname) || LAZY_ADMIN_PATHS.includes(url.pathname)) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(assetKey);
        const networkUpdate = fetch(event.request)
          .then((res) => {
            if (res && res.status === 200) {
              cache.put(assetKey, res.clone());
            }
            return res;
          })
          .catch(() => null);

        if (cached) {
          event.waitUntil(networkUpdate);
          return cached;
        }
        const fresh = await networkUpdate;
        if (fresh) return fresh;
        return Response.error();
      })
    );
  }
});
