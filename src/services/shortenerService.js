const logger = require('../utils/logger');

function isValidShortenedResult(text, expectedHost) {
  try {
    const u = new URL(String(text || '').trim());
    return u.protocol === 'https:' && u.hostname.toLowerCase() === expectedHost && (!u.port || u.port === '443');
  } catch {
    return false;
  }
}

/**
 * Shorten a long URL using free public shorteners (is.gd or tinyurl.com).
 */
async function shortenUrl(longUrl, provider = 'isgd') {
  const normProvider = String(provider || 'none').trim().toLowerCase();
  logger.logEnter('shortenUrl', { provider: normProvider, longUrl });
  if (!longUrl || !['isgd', 'tinyurl'].includes(normProvider)) {
    logger.logLeave('shortenUrl', { shortUrl: longUrl, skipped: true });
    return longUrl;
  }

  try {
    if (normProvider === 'tinyurl') {
      const api = `https://tinyurl.com/api-create.php?url=${encodeURIComponent(longUrl)}`;
      const res = await fetch(api, { method: 'GET', signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const text = (await res.text()).trim();
        if (isValidShortenedResult(text, 'tinyurl.com')) {
          logger.logLeave('shortenUrl', { shortUrl: text, provider: 'tinyurl' });
          return text;
        }
      }
    }

    if (normProvider === 'isgd') {
      const isgdApi = `https://is.gd/create.php?format=simple&url=${encodeURIComponent(longUrl)}`;
      const res = await fetch(isgdApi, { method: 'GET', signal: AbortSignal.timeout(6000) });
      if (res.ok) {
        const text = (await res.text()).trim();
        if (isValidShortenedResult(text, 'is.gd')) {
          logger.logLeave('shortenUrl', { shortUrl: text, provider: 'isgd' });
          return text;
        }
      }
    }
  } catch (err) {
    logger.warning('shortenUrl', 'Shortener API failed, returning original affiliate URL', {
      provider,
      error: err.message
    });
  }

  logger.logLeave('shortenUrl', { shortUrl: longUrl, fallback: true });
  return longUrl;
}

module.exports = {
  shortenUrl
};
