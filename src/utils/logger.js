const { AsyncLocalStorage } = require('async_hooks');

/**
 * Structured logger following [] formatting and | separator convention
 * with AsyncLocalStorage request tracing support.
 */

const requestContextStorage = new AsyncLocalStorage();

/**
 * Run a callback inside a request tracing context carrying requestId.
 */
function runWithRequestContext(context, fn) {
  return requestContextStorage.run(context || {}, fn);
}

/**
 * Retrieve the active requestId from AsyncLocalStorage context, if any.
 */
function getRequestId() {
  const store = requestContextStorage.getStore();
  return store?.requestId || null;
}

const SENSITIVE_KEY_RE = /(password|passwd|token|secret|authorization|cookie|set-cookie|apikey|api_key|bankaccount|bank_account|bankowner|bank_owner|otp|credential|refresh|email|phone|jwt|bearer|privatekey|private_key|x-api-key|x-postback-token|postbacktoken|clientsecret|appsecret)/i;

const SENSITIVE_QUERY_PARAM_RE = /([?&](?:token|secret|key|code|password|passwd|apikey|api_key|access_token|refresh_token|auth|sig|signature|cookie|otp)=)[^&#\s]*/gi;
const URI_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s]*)@/gi;

function sanitizeStringForLog(str) {
  return String(str)
    .replace(URI_CREDENTIALS_RE, '$1***:***@')
    .replace(SENSITIVE_QUERY_PARAM_RE, '$1[REDACTED]')
    .replace(/[\r\n]+/g, ' ');
}

function redactValue(val, depth = 0, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return sanitizeStringForLog(val);
  if (typeof val === 'bigint') return `${val.toString()}n`;
  if (typeof val === 'function' || typeof val === 'symbol') return String(val);
  if (val instanceof Error) {
    return {
      name: sanitizeStringForLog(val.name || 'Error'),
      message: sanitizeStringForLog(val.message || ''),
      ...(val.code !== undefined ? { code: sanitizeStringForLog(String(val.code)) } : {})
    };
  }
  if (depth > 4) return typeof val === 'object' ? '[TRUNCATED]' : val;
  if (typeof val === 'object') {
    if (seen.has(val)) return '[CIRCULAR]';
    seen.add(val);
    if (Array.isArray(val)) return val.map((item) => redactValue(item, depth + 1, seen));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== undefined && v !== null && v !== '') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactValue(v, depth + 1, seen);
      }
    }
    return out;
  }
  return val;
}

function safeStringify(val) {
  try {
    return JSON.stringify(val, (_k, v) => (typeof v === 'bigint' ? `${v.toString()}n` : v));
  } catch {
    return '[UNSERIALIZABLE]';
  }
}

function formatMeta(meta = {}) {
  const ctxReqId = getRequestId();
  const baseMeta = ctxReqId && meta.reqId === undefined ? { reqId: ctxReqId, ...meta } : meta;
  const safeMeta = redactValue(baseMeta);
  const entries = Object.entries(safeMeta).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '';
  return entries
    .map(([k, v]) => `[${sanitizeStringForLog(k)}: ${typeof v === 'object' ? safeStringify(v) : sanitizeStringForLog(v)}]`)
    .join(' | ');
}

function timestamp() {
  return new Date().toISOString();
}

function logEnter(fnName, params = {}) {
  const metaStr = formatMeta(params);
  console.log(`[${timestamp()}] | [ENTER] | [${sanitizeStringForLog(fnName)}]${metaStr ? ' | ' + metaStr : ''}`);
}

function logLeave(fnName, result = {}) {
  const metaStr = formatMeta(result);
  console.log(`[${timestamp()}] | [LEAVE] | [${sanitizeStringForLog(fnName)}]${metaStr ? ' | ' + metaStr : ''}`);
}

function log(fnName, message, meta = {}) {
  const metaStr = formatMeta(meta);
  console.log(`[${timestamp()}] | [INFO] | [${sanitizeStringForLog(fnName)}] | [${sanitizeStringForLog(message)}]${metaStr ? ' | ' + metaStr : ''}`);
}

function warning(fnName, message, meta = {}) {
  const metaStr = formatMeta(meta);
  console.warn(`[${timestamp()}] | [WARN] | [${sanitizeStringForLog(fnName)}] | [${sanitizeStringForLog(message)}]${metaStr ? ' | ' + metaStr : ''}`);
}

function error(fnName, message, meta = {}) {
  const metaStr = formatMeta(meta);
  console.error(`[${timestamp()}] | [ERROR] | [${sanitizeStringForLog(fnName)}] | [${sanitizeStringForLog(message)}]${metaStr ? ' | ' + metaStr : ''}`);
}

module.exports = {
  logEnter,
  logLeave,
  log,
  warning,
  error,
  runWithRequestContext,
  getRequestId
};
