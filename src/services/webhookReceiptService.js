const crypto = require('crypto');
const { getPgPool } = require('./dbService');
const { parseTimestamp } = require('./orderReconciliationService');

function canonical(value, depth = 0) {
  if (depth > 32) {
    const err = new Error('Webhook payload nesting depth exceeded');
    err.status = 400;
    throw err;
  }
  if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k], depth + 1)])
    );
  }
  return value;
}

function computeWebhookReceipt(provider, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const safe = { ...p };
  delete safe.token;
  delete safe.sig;
  const hash = crypto.createHash('sha256').update(JSON.stringify(canonical(safe, 0))).digest('hex');
  const eventId = p.event_id || p.eventId;
  const key = crypto.createHash('sha256').update(JSON.stringify([provider, eventId || hash])).digest('hex');
  return { key, hash };
}

async function acceptWebhookReceipt(db, provider, payload, existing, nextStatus) {
  const { key, hash } = computeWebhookReceipt(provider, payload);
  const pool = getPgPool();
  const p = payload && typeof payload === 'object' ? payload : {};
  const eventTime = parseTimestamp(p.eventTime || p.event_time || p.update_time || p.timestamp || p.confirmed_date);
  // Resurrecting a cancelled order back to approved ALWAYS requires a provider eventTime
  // (matches orderReconciliationService.js). Authenticated clawbacks (approved -> cancelled)
  // from partner GET postbacks (e.g. AccessTrade 10-macro URL) omit event_time and MUST be permitted.
  const requiresEventTime = Boolean(
    existing &&
    existing.status === 'cancelled' &&
    nextStatus === 'approved' &&
    !eventTime
  );

  if (pool) {
    // Read-only idempotency pre-check. The actual INSERT into webhook_receipts is committed
    // atomically INSIDE syncSnapshotToPostgres() in the same transaction as orders/ledger,
    // preventing permanent silent event loss if the process crashes before saveDb() commits.
    const existingRow = (
      await pool.query('SELECT payload_hash FROM webhook_receipts WHERE receipt_key=$1', [key])
    ).rows[0];
    if (existingRow) {
      if (existingRow.payload_hash !== hash) {
        const error = new Error('Webhook event ID reused with a different payload');
        error.status = 409;
        throw error;
      }
      return false;
    }
    if (requiresEventTime) {
      const error = new Error('A provider event time is required to change a finalized order; reconcile with provider API.');
      error.status = 409;
      throw error;
    }
    const localStored = (db.webhookReceipts || []).find((r) => r.key === key)?.hash;
    if (localStored && localStored !== hash) {
      const error = new Error('Webhook event ID reused with a different payload');
      error.status = 409;
      throw error;
    }
    if (!localStored) {
      (db.webhookReceipts ||= []).push({ key, hash, state: 'processing', createdAt: Date.now() });
    }
    return true;
  }

  // In-memory / local JSON mode:
  // 1) Check committed receipts first (equivalent to PG webhook_receipts table).
  const committed = (db.committedWebhookReceipts || []).find((r) => r.key === key);
  if (committed) {
    if (committed.hash !== hash) {
      const error = new Error('Webhook event ID reused with a different payload');
      error.status = 409;
      throw error;
    }
    return false;
  }

  // 2) Check request-scoped in-flight processing queue (cleared on releaseWebhookReceipt / reloadStateFromPostgres).
  const processing = (db.webhookReceipts || []).find((r) => r.key === key);
  if (processing) {
    if (processing.hash !== hash) {
      const error = new Error('Webhook event ID reused with a different payload');
      error.status = 409;
      throw error;
    }
    return false;
  }
  if (requiresEventTime) {
    const error = new Error('A provider event time is required to change a finalized order; reconcile with provider API.');
    error.status = 409;
    throw error;
  }
  (db.webhookReceipts ||= []).push({ key, hash, state: 'processing', createdAt: Date.now() });
  return true;
}

/**
 * Removes an uncommitted processing receipt entry from request state if saveDb() fails or hits STATE_CONFLICT.
 * Committed receipts (PG webhook_receipts / db.committedWebhookReceipts) are NEVER removed.
 */
async function releaseWebhookReceipt(db, provider, payload) {
  const { key, hash } = computeWebhookReceipt(provider, payload);
  if (Array.isArray(db?.webhookReceipts)) {
    db.webhookReceipts = db.webhookReceipts.filter((r) => !(r.key === key && r.hash === hash));
  }
}

module.exports = { acceptWebhookReceipt, releaseWebhookReceipt, computeWebhookReceipt };
