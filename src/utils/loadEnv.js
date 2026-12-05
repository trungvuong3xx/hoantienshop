const fs = require('fs');
const path = require('path');

/**
 * Parse a .env file supporting optional `export `, single/double quotes, and inline `#` comments.
 */
function parseEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const content = fs.readFileSync(filePath, 'utf8');
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) {
      line = line.slice(7).trim();
    }
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    if (!k) continue;
    let v = line.slice(eqIdx + 1).trim();

    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    } else {
      const commentIdx = v.indexOf(' #');
      if (commentIdx !== -1) {
        v = v.slice(0, commentIdx).trim();
      }
    }
    result[k] = v;
  }
  return result;
}

/**
 * Load `.env` into `process.env` without overwriting existing host-provided env vars.
 * Automatically skipped when `NODE_ENV === 'test'` unless `respectTestEnv: false`.
 */
function loadEnvConfig({
  envPath = path.join(__dirname, '..', '..', '.env'),
  respectTestEnv = true
} = {}) {
  if (respectTestEnv && process.env.NODE_ENV === 'test') return {};
  try {
    const parsed = parseEnvFile(envPath);
    for (const [k, v] of Object.entries(parsed)) {
      if (!process.env[k]) {
        process.env[k] = v;
      }
    }
    return parsed;
  } catch {
    // Non-blocking for cloud environments where env is injected by host
    return {};
  }
}

module.exports = {
  parseEnvFile,
  loadEnvConfig
};
