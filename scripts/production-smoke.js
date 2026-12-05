// Public, read-only production probes: no login, conversion, or financial mutations.
async function run() {
  const origin = new URL(process.argv[2]);
  if (
    origin.username ||
    origin.password ||
    (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))
  ) {
    throw new Error('Use HTTPS or localhost HTTP.');
  }

  const routes = [
    '/',
    '/api/health',
    '/api/public-config',
    '/sw.js',
    '/app.js',
    '/manifest.webmanifest',
    '/selectPopup.js',
    '/selectPopup.css'
  ];

  const checks = [];
  for (const route of routes) {
    const started = Date.now();
    try {
      const response = await fetch(new URL(route, origin.origin), {
        signal: AbortSignal.timeout(15000),
        redirect: 'error'
      });
      const body = await response.text();
      let valid = response.status === 200;
      const missingHeaders = [];

      if (route === '/api/health') {
        const data = JSON.parse(body);
        valid &&= data.status === 'ok' && data.database?.isPersistent === true;
      } else if (route === '/api/public-config') {
        const data = JSON.parse(body);
        valid &&= data !== null && typeof data === 'object' && !Array.isArray(data);
      } else if (route === '/manifest.webmanifest') {
        const manifest = JSON.parse(body);
        valid &&= Boolean(manifest && manifest.name && Array.isArray(manifest.icons) && manifest.icons.length > 0);
      } else if (route === '/') {
        valid &&= body.includes('LiLa') && body.includes('app.js');
        const requiredHeaders = [
          'content-security-policy',
          'x-frame-options',
          'x-content-type-options',
          'referrer-policy'
        ];
        if (origin.protocol === 'https:') {
          requiredHeaders.push('strict-transport-security');
        }
        for (const h of requiredHeaders) {
          if (!response.headers.get(h)) missingHeaders.push(h);
        }
        valid &&= missingHeaders.length === 0;
      } else if (route === '/sw.js') {
        valid &&= body.includes('CACHE_NAME') && !body.trimStart().startsWith('<');
      } else {
        valid &&= !body.trimStart().startsWith('<');
      }

      checks.push({
        route,
        status: valid ? 'PASS' : 'FAIL',
        http: response.status,
        ...(missingHeaders.length ? { missingHeaders } : {}),
        ms: Date.now() - started
      });
    } catch {
      checks.push({ route, status: 'FAIL', ms: Date.now() - started });
    }
  }
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), checks }, null, 2));
  if (checks.some((c) => c.status === 'FAIL')) process.exitCode = 1;
}
run().catch(() => {
  console.error('Usage: npm run check:production -- https://your-site');
  process.exitCode = 1;
});
