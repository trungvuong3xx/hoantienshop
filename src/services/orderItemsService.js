'use strict';

const logger = require('../utils/logger');

const ITEM_STATUSES = Object.freeze([
  'pending',
  'completed',
  'cancelled',
  'refunded',
  'partially_refunded',
  'unknown'
]);

const PLACEHOLDER_RE = /^(-|–|—|none|n\/a|null|undefined)$/i;
const MAX_ITEMS_PER_ORDER = 200;
const MAX_MONEY_VALUE = Number.MAX_SAFE_INTEGER / 100;

function cleanStr(value, maxLen = 200) {
  if (value === null || value === undefined) return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const s = String(value).trim();
  if (!s || PLACEHOLDER_RE.test(s)) return '';
  return maxLen > 0 ? s.slice(0, maxLen) : s;
}

function normId(value, maxLen = 100) {
  const s = cleanStr(value, maxLen);
  if (!s) return '';
  if (/^\d+(?:\.\d+)?e[+-]?\d+$/i.test(s)) {
    return s.toUpperCase();
  }
  return s;
}

function normText(value) {
  return cleanStr(value, 300)
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

const SCIENTIFIC_NUMERIC_ID_RE = /^([1-9])(?:\.(\d+))?E\+?(\d+)$/i;
const FULL_NUMERIC_ID_RE = /^[1-9]\d{6,30}$/;

function isScientificNumericId(value) {
  const s = normId(value).replace(',', '.');
  const m = SCIENTIFIC_NUMERIC_ID_RE.exec(s);
  if (!m) return false;
  const frac = m[2] || '';
  const exp = Number.parseInt(m[3], 10);
  return Number.isInteger(exp) && exp >= 6 && exp <= 30 && frac.length <= exp;
}

function isFullNumericId(value) {
  return FULL_NUMERIC_ID_RE.test(normId(value));
}

/**
 * Check whether exactly ONE ID is Excel-truncated scientific notation (e.g. 2.6038E+11)
 * and the OTHER is a full integer ID string (e.g. 260380222631).
 * Never matches two distinct full numeric IDs or two scientific IDs.
 */
function areScientificAndFullEquivalent(a, b) {
  const na = normId(a);
  const nb = normId(b);
  if (!na || !nb || na === nb) return false;
  const aSci = isScientificNumericId(na);
  const bSci = isScientificNumericId(nb);
  const aFull = isFullNumericId(na);
  const bFull = isFullNumericId(nb);
  if (!((aSci && bFull) || (bSci && aFull))) return false;

  const sciVal = (aSci ? na : nb).replace(',', '.');
  const fullVal = aFull ? na : nb;
  const m = SCIENTIFIC_NUMERIC_ID_RE.exec(sciVal);
  if (!m) return false;

  const lead = m[1];
  const frac = m[2] || '';
  const exp = Number.parseInt(m[3], 10);
  if (Math.abs(fullVal.length - (exp + 1)) > 1) return false;

  const center = BigInt((lead + frac) + '0'.repeat(exp - frac.length));
  const fullBig = BigInt(fullVal);
  const effectiveFracLen = Math.max(frac.length, Math.min(5, exp));
  const halfUlp = exp > effectiveFracLen ? 5n * (10n ** BigInt(exp - effectiveFracLen - 1)) : 0n;
  const diff = fullBig >= center ? fullBig - center : center - fullBig;
  return diff <= halfUlp;
}

function scientificIdCount(item) {
  return (isScientificNumericId(item?.itemId || item?.productId) ? 1 : 0) +
    (isScientificNumericId(item?.modelId) ? 1 : 0);
}

function preferFullNumericId(existingVal, incomingVal) {
  const na = normId(existingVal);
  const nb = normId(incomingVal);
  if (!na) return nb;
  if (!nb) return na;
  if (isScientificNumericId(na) && isFullNumericId(nb)) return nb;
  if (isFullNumericId(na) && isScientificNumericId(nb)) return na;
  return nb;
}

function areEquivalentShopeeItems(itemA, itemB) {
  const idA = normId(itemA?.itemId || itemA?.productId);
  const idB = normId(itemB?.itemId || itemB?.productId);
  const modA = normId(itemA?.modelId);
  const modB = normId(itemB?.modelId);

  const idSciMatch = areScientificAndFullEquivalent(idA, idB);
  const modSciMatch = areScientificAndFullEquivalent(modA, modB);
  if (!idSciMatch && !modSciMatch) return false;
  if (!(Boolean(idA && idB) && (idA === idB || idSciMatch))) return false;
  if (!((!modA && !modB) || (Boolean(modA && modB) && (modA === modB || modSciMatch)))) return false;

  const varA = normText(itemA?.variationName);
  const varB = normText(itemB?.variationName);
  if (varA && varB && varA !== varB) return false;

  const skuA = normText(itemA?.sku);
  const skuB = normText(itemB?.sku);
  if (skuA && skuB && skuA !== skuB) return false;

  return true;
}

function scoreEquivalentCandidate(a, b) {
  let score = 0;
  const nameA = normText(a?.productName);
  const nameB = normText(b?.productName);
  if (nameA && nameB && nameA === nameB) score += 4;
  if (Math.round(Number(a?.amount || 0)) === Math.round(Number(b?.amount || 0))) score += 2;
  if (Math.round(Number(a?.qty ?? 1)) === Math.round(Number(b?.qty ?? 1))) score += 1;
  return score;
}

/**
 * Pure JS dual FNV-1a (64-bit hex) so browser csvImport.js and Node backend
 * produce identical deterministic fallback itemKey fingerprints (M23).
 */
function fnv1a64Hex(input) {
  const str = String(input || '');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (code + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Stable item identity hierarchy (NEVER uses productName alone when IDs exist):
 * 1. itemId + modelId
 * 2. productId + modelId
 * 3. itemId/productId (+ sku or variationName if present)
 * 4. sku (+ variationName if present)
 * 5. Deterministic dual FNV-1a fingerprint from normalized name, variation, unit price & qty
 */
function buildStableItemKey(item = {}) {
  const itemId = normId(item.itemId);
  const productId = normId(item.productId);
  const modelId = normId(item.modelId);
  const sku = normText(item.sku);
  const variation = normText(item.variationName);

  if (itemId && modelId) return `im:${itemId}:${modelId}`;
  if (productId && modelId) return `pm:${productId}:${modelId}`;
  const baseId = itemId || productId;
  if (baseId) {
    const variant = sku || variation;
    return variant ? `iv:${baseId}:${variant.slice(0, 64)}` : `id:${baseId}`;
  }
  if (sku) {
    return `sku:${sku.slice(0, 64)}:${variation.slice(0, 64)}`;
  }
  const unitPrice = Math.max(0, Math.round(Number(item.unitPrice || item.amount || 0)));
  const qty = Math.max(1, Math.round(Number(item.qty || 1)));
  const seed = JSON.stringify([normText(item.productName), variation, unitPrice, qty]);
  return `fp:${fnv1a64Hex(seed)}`;
}

/**
 * Normalize raw Shopee/VN/EN item status into the canonical 6-value enum while
 * preserving originalStatus for audit reconciliation.
 */
function normalizeItemStatus(rawStatus, refundAmount = 0, amount = 0) {
  const originalStatus = cleanStr(rawStatus, 100);
  const safeRefund = Number.isFinite(Number(refundAmount)) && Number(refundAmount) > 0 ? Number(refundAmount) : 0;
  const safeAmount = Number.isFinite(Number(amount)) && Number(amount) > 0 ? Number(amount) : 0;

  const isPartialRefundByAmount = safeRefund > 0 && (safeAmount <= 0 || safeRefund < safeAmount);
  const isFullRefundByAmount = safeRefund > 0 && safeAmount > 0 && safeRefund >= safeAmount;

  if (!originalStatus) {
    if (safeRefund > 0) {
      return {
        status: isPartialRefundByAmount ? 'partially_refunded' : 'refunded',
        originalStatus
      };
    }
    return { status: 'unknown', originalStatus: '' };
  }

  const s = originalStatus.normalize('NFC').toLowerCase();

  // Explicit partial refund keywords first
  if (
    s === 'partially_refunded' ||
    s === 'partial_refund' ||
    s.includes('hoàn trả một phần') ||
    s.includes('hoàn tiền một phần') ||
    s.includes('trả hàng một phần') ||
    s.includes('partially refunded') ||
    s.includes('partial refund')
  ) {
    return { status: 'partially_refunded', originalStatus };
  }

  // Return / refund keywords
  if (
    s === 'refunded' ||
    s === 'returned' ||
    s === 'return/refund' ||
    s.includes('trả hàng/hoàn tiền') ||
    s.includes('trả hàng') ||
    s.includes('hoàn tiền') ||
    s.includes('hoàn trả') ||
    s.includes('refund') ||
    s.includes('return')
  ) {
    return {
      status: isPartialRefundByAmount ? 'partially_refunded' : 'refunded',
      originalStatus
    };
  }

  // Cancelled keywords (checked before completed/approved)
  if (
    s === '2' ||
    s === '-1' ||
    s === 'cancelled' ||
    s === 'canceled' ||
    s === 'rejected' ||
    s === 'invalid' ||
    s === 'void' ||
    s === 'voided' ||
    s === 'failed' ||
    s === 'đã hủy' ||
    s === 'đã huỷ' ||
    s === 'bị hủy' ||
    s === 'bị huỷ' ||
    s === 'hủy' ||
    s === 'huỷ' ||
    s === 'từ chối' ||
    s === 'không hợp lệ'
  ) {
    return { status: 'cancelled', originalStatus };
  }

  // Completed / approved keywords
  if (
    s === '1' ||
    s === 'completed' ||
    s === 'approved' ||
    s === 'hoàn thành' ||
    s === 'đã hoàn thành' ||
    s === 'đã duyệt' ||
    s === 'đã thanh toán'
  ) {
    if (isFullRefundByAmount) return { status: 'refunded', originalStatus };
    if (isPartialRefundByAmount) return { status: 'partially_refunded', originalStatus };
    return { status: 'completed', originalStatus };
  }

  // Pending keywords
  if (
    s === '0' ||
    s === 'pending' ||
    s === 'unpaid' ||
    s === 'uncompleted' ||
    s === 'chưa hoàn thành' ||
    s === 'chờ duyệt' ||
    s === 'tạm duyệt' ||
    s === 'tạm giữ' ||
    s === 'pre-approved' ||
    s === 'pre_approved' ||
    s === 'đang chờ' ||
    s === 'đang chờ xử lý' ||
    s === 'đang kiểm duyệt' ||
    s === 'chưa thanh toán' ||
    s === 'đang xử lý' ||
    s === 'đang giao' ||
    s === 'đang giao hàng'
  ) {
    if (isFullRefundByAmount) return { status: 'refunded', originalStatus };
    if (isPartialRefundByAmount) return { status: 'partially_refunded', originalStatus };
    return { status: 'pending', originalStatus };
  }

  return { status: 'unknown', originalStatus };
}

function createValidationError(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'INVALID_NETWORK_ITEMS';
  return err;
}

function assertOptionalString(val, label, idx) {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string' && typeof val !== 'number') {
    throw createValidationError(`Sản phẩm con #${idx + 1}: trường ${label} phải là chuỗi ký tự.`);
  }
  return cleanStr(val, 250);
}

function assertNonNegativeMoney(val, label, idx, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val !== 'number' && typeof val !== 'string') {
    throw createValidationError(`Sản phẩm con #${idx + 1}: ${label} không hợp lệ.`);
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0 || num > MAX_MONEY_VALUE) {
    throw createValidationError(`Sản phẩm con #${idx + 1}: ${label} phải là số hữu hạn không âm.`);
  }
  return num;
}

/**
 * Strictly validate and normalize an incoming Shopee networkItems JSONB array (M25).
 * Produces clean whitelisted plain objects with zero prototype-pollution risk.
 */
function validateAndNormalizeNetworkItems(rawItems, opts = {}) {
  const nowIso = opts.updatedAtIso || new Date().toISOString();
  if (!Array.isArray(rawItems)) {
    throw createValidationError('Danh sách sản phẩm con (networkItems) phải là một mảng JSON hợp lệ.');
  }
  if (rawItems.length === 0) {
    throw createValidationError('Danh sách sản phẩm con (networkItems) không được rỗng.');
  }
  if (rawItems.length > MAX_ITEMS_PER_ORDER) {
    throw createValidationError(`Số lượng sản phẩm con vượt quá giới hạn ${MAX_ITEMS_PER_ORDER} món mỗi đơn.`);
  }

  const normalized = [];
  const seenKeys = new Set();

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw createValidationError(`Sản phẩm con #${i + 1}: cấu trúc JSON không hợp lệ.`);
    }
    for (const forbidden of ['__proto__', 'constructor', 'prototype']) {
      if (Object.prototype.hasOwnProperty.call(raw, forbidden)) {
        throw createValidationError(`Sản phẩm con #${i + 1}: chứa khóa không được phép.`);
      }
    }

    const itemId = normId(assertOptionalString(raw.itemId, 'itemId', i), 100);
    const productId = normId(assertOptionalString(raw.productId, 'productId', i), 100) || itemId;
    const modelId = normId(assertOptionalString(raw.modelId, 'modelId', i), 100);
    const productName = assertOptionalString(raw.productName, 'productName', i).slice(0, 150);
    const variationName = assertOptionalString(raw.variationName, 'variationName', i).slice(0, 100);
    const sku = assertOptionalString(raw.sku, 'sku', i).slice(0, 100);
    const itemNote = assertOptionalString(raw.itemNote, 'itemNote', i).slice(0, 300);

    if (raw.qty !== undefined && raw.qty !== null && raw.qty !== '') {
      const parsedQty = Number(raw.qty);
      if (!Number.isInteger(parsedQty) || parsedQty < 0 || parsedQty > 100000) {
        throw createValidationError(`Sản phẩm con #${i + 1}: số lượng (qty) phải là số nguyên không âm.`);
      }
    }
    const qty = raw.qty !== undefined && raw.qty !== null && raw.qty !== '' ? Number(raw.qty) : 1;

    const amountRaw = assertNonNegativeMoney(raw.amount, 'amount', i, 0);
    const amount = Math.round(amountRaw);
    const unitPriceRaw = assertNonNegativeMoney(
      raw.unitPrice,
      'unitPrice',
      i,
      qty > 0 ? amount / qty : amount
    );
    const unitPrice = Math.round(unitPriceRaw);
    const refundAmount = Math.round(assertNonNegativeMoney(raw.refundAmount, 'refundAmount', i, 0));
    const commissionRawVal = assertNonNegativeMoney(
      raw.commissionRaw !== undefined ? raw.commissionRaw : raw.commission,
      'commission',
      i,
      0
    );
    const commission = Math.round(
      assertNonNegativeMoney(raw.commission !== undefined ? raw.commission : commissionRawVal, 'commission', i, 0)
    );
    const commissionKnown = raw.commissionKnown !== false;
    const amountShared = Boolean(raw.amountShared);

    if (raw.status !== undefined && raw.status !== null && typeof raw.status !== 'string') {
      if (!(typeof raw.status === 'number' && Number.isInteger(raw.status) && [0, 1, 2, -1].includes(raw.status))) {
        throw createValidationError(`Sản phẩm con #${i + 1}: trạng thái (status) phải là chuỗi ký tự.`);
      }
    }
    if (raw.originalStatus !== undefined && raw.originalStatus !== null && typeof raw.originalStatus !== 'string') {
      throw createValidationError(`Sản phẩm con #${i + 1}: originalStatus phải là chuỗi ký tự.`);
    }

    const rawOriginal = raw.originalStatus !== undefined && raw.originalStatus !== null && String(raw.originalStatus).trim()
      ? raw.originalStatus
      : raw.status;
    const rawStatusStr = typeof raw.status === 'string' && ITEM_STATUSES.includes(raw.status.trim().toLowerCase())
      ? raw.status.trim().toLowerCase()
      : null;

    let finalStatus;
    let finalOriginalStatus;
    if (rawStatusStr) {
      // Honor explicit canonical enum status while still reflecting partial/full refund amounts
      finalStatus = rawStatusStr;
      if (refundAmount > 0 && finalStatus !== 'cancelled' && finalStatus !== 'refunded') {
        finalStatus = amount > 0 && refundAmount >= amount ? 'refunded' : 'partially_refunded';
      }
      finalOriginalStatus = cleanStr(rawOriginal, 100);
    } else {
      const norm = normalizeItemStatus(rawOriginal, refundAmount, amount);
      finalStatus = norm.status;
      finalOriginalStatus = norm.originalStatus;
    }

    if (qty === 0 && finalStatus !== 'cancelled' && finalStatus !== 'refunded') {
      throw createValidationError(`Sản phẩm con #${i + 1}: số lượng (qty) phải là số nguyên dương.`);
    }

    const rawKey = raw.itemKey !== undefined && raw.itemKey !== null ? cleanStr(raw.itemKey, 160) : '';
    const computedKey = buildStableItemKey({
      itemId,
      productId,
      modelId,
      sku,
      variationName,
      productName,
      unitPrice,
      amount,
      qty
    });
    const itemKey = rawKey && !rawKey.includes('__proto__') ? rawKey : computedKey;

    if (seenKeys.has(itemKey)) {
      throw createValidationError(`Sản phẩm con #${i + 1}: trùng khóa định danh (${itemKey}).`);
    }
    seenKeys.add(itemKey);

    const updatedAt = raw.updatedAt && typeof raw.updatedAt === 'string' && !Number.isNaN(Date.parse(raw.updatedAt))
      ? new Date(raw.updatedAt).toISOString()
      : nowIso;

    const cleanObj = {
      itemKey,
      itemId,
      productId,
      modelId,
      productName,
      variationName,
      sku,
      qty,
      unitPrice,
      amount,
      commission,
      commissionRaw: Math.round(commissionRawVal * 10000) / 10000,
      commissionKnown,
      amountShared,
      refundAmount,
      status: finalStatus,
      originalStatus: finalOriginalStatus,
      itemNote,
      updatedAt
    };
    if (raw.missingInSnapshot === true) {
      cleanObj.missingInSnapshot = true;
    }
    normalized.push(cleanObj);
  }

  return normalized;
}

/**
 * Merge incoming Shopee items into existing JSONB array by stable itemKey.
 * - delta mode (default): untouched existing items remain unchanged (M08).
 * - snapshot mode: untouched items are only marked cancelled if platform explicitly
 *   reported whole-order cancellation with 0 commission; otherwise flagged missingInSnapshot.
 */
function mergeOrderNetworkItems(existingItems, incomingItems, opts = {}) {
  logger.logEnter('mergeOrderNetworkItems', {
    existingCount: Array.isArray(existingItems) ? existingItems.length : 0,
    incomingCount: Array.isArray(incomingItems) ? incomingItems.length : 0,
    importMode: opts.importMode || 'delta'
  });

  const nowIso = opts.updatedAtIso || new Date().toISOString();
  const importMode = opts.importMode === 'snapshot' ? 'snapshot' : 'delta';
  const orderLevelCancelled = Boolean(opts.orderLevelCancelled);
  const incomingOrderCommission = Math.max(0, Number(opts.incomingOrderCommission || 0));

  const map = new Map();
  const safeExisting = Array.isArray(existingItems) ? existingItems : [];
  for (const rawEx of safeExisting) {
    if (!rawEx || typeof rawEx !== 'object' || Array.isArray(rawEx)) continue;
    const key = cleanStr(rawEx.itemKey, 160) || buildStableItemKey(rawEx);
    map.set(key, { ...rawEx, itemKey: key });
  }

  // Pass 1: Self-heal already-corrupted existingItems containing both an Excel
  // scientific-notation duplicate and its full-digit counterpart.
  const fullEntries = [];
  const sciEntries = [];
  for (const entry of map.entries()) {
    if (scientificIdCount(entry[1]) === 0) fullEntries.push(entry);
    else sciEntries.push(entry);
  }
  const pairedFullKeys = new Set();
  let healedScientificDuplicatesCount = 0;
  for (const [sciKey, sciItem] of sciEntries) {
    let bestFullKey = null;
    let bestFullItem = null;
    let bestScore = -1;
    for (const [fullKey, fullItem] of fullEntries) {
      if (pairedFullKeys.has(fullKey)) continue;
      if (!areEquivalentShopeeItems(sciItem, fullItem)) continue;
      const sc = scoreEquivalentCandidate(sciItem, fullItem);
      if (sc > bestScore) {
        bestScore = sc;
        bestFullKey = fullKey;
        bestFullItem = fullItem;
      }
    }
    if (bestFullKey !== null) {
      map.delete(sciKey);
      map.set(bestFullKey, {
        ...bestFullItem,
        productName: bestFullItem.productName || sciItem.productName || '',
        variationName: bestFullItem.variationName || sciItem.variationName || '',
        sku: bestFullItem.sku || sciItem.sku || '',
        itemNote: bestFullItem.itemNote || sciItem.itemNote || ''
      });
      pairedFullKeys.add(bestFullKey);
      healedScientificDuplicatesCount += 1;
    }
  }

  // Pass 2: Upsert safeIncoming (exact-key reservation + 1-to-1 scientific equivalence).
  const safeIncoming = Array.isArray(incomingItems) ? incomingItems : [];
  const exactIncomingKeys = new Set();
  for (const inc of safeIncoming) {
    const incKey = inc.itemKey || buildStableItemKey(inc);
    if (map.has(incKey)) exactIncomingKeys.add(incKey);
  }

  const matchedMapKeys = new Set();
  let upgradedScientificIds = false;
  let preservedFullIdsFromScientific = false;

  for (const inc of safeIncoming) {
    const key = inc.itemKey || buildStableItemKey(inc);
    if (map.has(key)) {
      const prev = map.get(key);
      const merged = {
        ...prev,
        ...inc,
        itemKey: key,
        productName: inc.productName || prev.productName || '',
        variationName: inc.variationName || prev.variationName || '',
        sku: inc.sku || prev.sku || '',
        itemNote: inc.itemNote || prev.itemNote || '',
        updatedAt: inc.updatedAt || nowIso
      };
      delete merged.missingInSnapshot;
      map.set(key, merged);
      matchedMapKeys.add(key);
      continue;
    }

    let bestKey = null;
    let bestPrev = null;
    let bestScore = -1;
    for (const [exKey, exVal] of map.entries()) {
      if (matchedMapKeys.has(exKey) || exactIncomingKeys.has(exKey)) continue;
      if (!areEquivalentShopeeItems(exVal, inc)) continue;
      const sc = scoreEquivalentCandidate(exVal, inc);
      if (sc > bestScore) {
        bestScore = sc;
        bestKey = exKey;
        bestPrev = exVal;
      }
    }

    if (bestKey !== null) {
      const resolvedItemId = preferFullNumericId(bestPrev.itemId, inc.itemId);
      const resolvedProductId = preferFullNumericId(bestPrev.productId, inc.productId) || resolvedItemId;
      const resolvedModelId = preferFullNumericId(bestPrev.modelId, inc.modelId);
      const resolvedKey = buildStableItemKey({
        ...bestPrev,
        ...inc,
        itemId: resolvedItemId,
        productId: resolvedProductId,
        modelId: resolvedModelId
      });
      const merged = {
        ...bestPrev,
        ...inc,
        itemKey: resolvedKey,
        itemId: resolvedItemId,
        productId: resolvedProductId,
        modelId: resolvedModelId,
        productName: inc.productName || bestPrev.productName || '',
        variationName: inc.variationName || bestPrev.variationName || '',
        sku: inc.sku || bestPrev.sku || '',
        itemNote: inc.itemNote || bestPrev.itemNote || '',
        updatedAt: inc.updatedAt || nowIso
      };
      delete merged.missingInSnapshot;
      if (resolvedKey !== bestKey) {
        map.delete(bestKey);
      }
      map.set(resolvedKey, merged);
      matchedMapKeys.add(resolvedKey);
      if (scientificIdCount(merged) < scientificIdCount(bestPrev)) upgradedScientificIds = true;
      if (scientificIdCount(inc) > scientificIdCount(merged)) preservedFullIdsFromScientific = true;
    } else {
      map.set(key, { ...inc, itemKey: key, updatedAt: inc.updatedAt || nowIso });
      matchedMapKeys.add(key);
    }
  }

  // Pass 3: Handle untouched existing items.
  const allExistingLegacyUnpriced =
    safeExisting.length > 0 && safeExisting.every((it) => it && it.commissionKnown === false);
  let untouchedExistingCount = 0;

  for (const [key, prev] of map.entries()) {
    if (matchedMapKeys.has(key)) continue;
    untouchedExistingCount += 1;
    if (orderLevelCancelled && incomingOrderCommission === 0 && (importMode === 'snapshot' || allExistingLegacyUnpriced)) {
      map.set(key, {
        ...prev,
        status: 'cancelled',
        originalStatus: prev.originalStatus && prev.status === 'cancelled' ? prev.originalStatus : 'Đơn đã hủy',
        commission: 0,
        commissionRaw: 0,
        updatedAt: nowIso
      });
    } else if (importMode === 'snapshot') {
      map.set(key, { ...prev, missingInSnapshot: true });
    }
    // delta mode: leave untouched item completely unchanged (M08)
  }

  if (opts._mergeMeta && typeof opts._mergeMeta === 'object') {
    opts._mergeMeta.healedScientificDuplicates = healedScientificDuplicatesCount > 0;
    opts._mergeMeta.healedScientificDuplicatesCount = healedScientificDuplicatesCount;
    opts._mergeMeta.upgradedScientificIds = upgradedScientificIds;
    opts._mergeMeta.preservedFullIdsFromScientific = preservedFullIdsFromScientific;
    opts._mergeMeta.untouchedExistingCount = untouchedExistingCount;
  }

  const result = Array.from(map.values());
  logger.logLeave('mergeOrderNetworkItems', {
    mergedCount: result.length,
    healedScientificDuplicatesCount,
    upgradedScientificIds,
    preservedFullIdsFromScientific,
    untouchedExistingCount
  });
  return result;
}

/**
 * Aggregate master order metrics and statuses from canonical Shopee networkItems array.
 * Keeps orders.status strictly within pending | approved | cancelled.
 */
function aggregateOrderItems(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return {
      itemCount: 0,
      totalQty: 0,
      activeQty: 0,
      completedCount: 0,
      pendingCount: 0,
      cancelledCount: 0,
      refundedCount: 0,
      partiallyRefundedCount: 0,
      unknownCount: 0,
      totalAmount: 0,
      validAmount: 0,
      totalRefundAmount: 0,
      sumItemCommission: 0,
      allItemsHaveKnownCommission: false,
      anyAmountShared: false,
      masterStatus: opts.incomingStatus || 'pending',
      itemsSummaryStatus: null,
      resolvedOrderAmount: Math.max(0, Math.round(Number(opts.incomingOrderAmount || 0))),
      resolvedGrossCommission: Math.max(0, Math.round(Number(opts.incomingOrderCommission || 0))),
      primaryProductName: cleanStr(opts.fallbackProductName, 150)
    };
  }

  let totalQty = 0;
  let activeQty = 0;
  let completedCount = 0;
  let pendingCount = 0;
  let cancelledCount = 0;
  let refundedCount = 0;
  let partiallyRefundedCount = 0;
  let unknownCount = 0;
  let totalAmount = 0;
  let validAmount = 0;
  let totalRefundAmount = 0;
  let sumItemCommission = 0;
  let allItemsHaveKnownCommission = true;
  let anyAmountShared = false;
  let bestActiveItem = null;
  let bestAnyItem = null;

  for (const it of list) {
    const qty = it.qty !== undefined && it.qty !== null && Number.isFinite(Number(it.qty))
      ? Math.max(0, Math.round(Number(it.qty)))
      : 1;
    const amt = Math.max(0, Number(it.amount || 0));
    const refund = Math.max(0, Number(it.refundAmount || 0));
    const commVal = Math.max(0, Number(it.commissionRaw !== undefined ? it.commissionRaw : it.commission || 0));
    const st = ITEM_STATUSES.includes(it.status) ? it.status : 'unknown';

    totalQty += qty;
    totalAmount += amt;
    totalRefundAmount += refund;
    if (it.amountShared) anyAmountShared = true;
    if (it.commissionKnown === false) allItemsHaveKnownCommission = false;

    if (!bestAnyItem || (it.productName && (!bestAnyItem.productName || amt > Number(bestAnyItem.amount || 0)))) {
      bestAnyItem = it;
    }

    if (st === 'cancelled') {
      cancelledCount += 1;
      continue;
    }
    if (st === 'refunded') {
      refundedCount += 1;
      continue;
    }

    activeQty += qty;
    const itemEligibleAmt = st === 'partially_refunded' ? Math.max(0, amt - refund) : amt;
    validAmount += itemEligibleAmt;
    sumItemCommission += commVal;

    if (!bestActiveItem || (it.productName && (!bestActiveItem.productName || itemEligibleAmt > Number(bestActiveItem.amount || 0)))) {
      bestActiveItem = it;
    }

    if (st === 'completed') completedCount += 1;
    else if (st === 'pending') pendingCount += 1;
    else if (st === 'partially_refunded') partiallyRefundedCount += 1;
    else unknownCount += 1;
  }

  const totalExcluded = cancelledCount + refundedCount;
  const masterStatus =
    totalExcluded === list.length
      ? 'cancelled'
      : pendingCount > 0 || unknownCount > 0
        ? 'pending'
        : 'approved';

  let itemsSummaryStatus = 'all_valid';
  if (totalExcluded === list.length) {
    itemsSummaryStatus = 'all_cancelled';
  } else if (unknownCount > 0) {
    itemsSummaryStatus = 'has_unknown';
  } else if (cancelledCount > 0 && (refundedCount > 0 || partiallyRefundedCount > 0)) {
    itemsSummaryStatus = 'partially_cancelled_and_refunded';
  } else if (cancelledCount > 0) {
    itemsSummaryStatus = 'partially_cancelled';
  } else if (refundedCount > 0 || partiallyRefundedCount > 0) {
    itemsSummaryStatus = 'partially_refunded';
  } else if (pendingCount > 0) {
    itemsSummaryStatus = 'has_pending';
  }

  const incomingOrderAmt = Math.max(0, Number(opts.incomingOrderAmount || 0));
  const incomingOrderComm = Math.max(0, Number(opts.incomingOrderCommission || 0));
  const isPartialDelta = Boolean(opts.isPartialDelta);

  let resolvedOrderAmount;
  if (anyAmountShared && incomingOrderAmt > 0) {
    resolvedOrderAmount = Math.round(incomingOrderAmt);
  } else if (masterStatus === 'cancelled') {
    resolvedOrderAmount = Math.round(totalAmount);
  } else {
    resolvedOrderAmount = Math.round(validAmount);
  }

  let resolvedGrossCommission;
  if (masterStatus === 'cancelled') {
    resolvedGrossCommission = 0;
  } else if (!allItemsHaveKnownCommission) {
    resolvedGrossCommission = Math.round(incomingOrderComm);
  } else if (isPartialDelta) {
    // Authoritative recompute from merged eligible items when a delta report only updated a subset of items
    resolvedGrossCommission = Math.round(sumItemCommission);
  } else if (incomingOrderComm > 0 && (sumItemCommission === 0 || incomingOrderComm <= sumItemCommission + 1)) {
    // Preserve Shopee order-level commission cap (e.g., sumItemComm 12,500 -> capped 10,000)
    // and single/order-level bonus reports where itemComm is 0
    resolvedGrossCommission = Math.round(incomingOrderComm);
  } else {
    resolvedGrossCommission = Math.round(sumItemCommission);
  }

  const primaryProductName =
    (bestActiveItem && cleanStr(bestActiveItem.productName, 150)) ||
    (bestAnyItem && cleanStr(bestAnyItem.productName, 150)) ||
    cleanStr(opts.fallbackProductName, 150);

  return {
    itemCount: list.length,
    totalQty,
    activeQty,
    completedCount,
    pendingCount,
    cancelledCount,
    refundedCount,
    partiallyRefundedCount,
    unknownCount,
    totalAmount: Math.round(totalAmount),
    validAmount: Math.round(validAmount),
    totalRefundAmount: Math.round(totalRefundAmount),
    sumItemCommission: Math.round(sumItemCommission * 10000) / 10000,
    allItemsHaveKnownCommission,
    anyAmountShared,
    masterStatus,
    itemsSummaryStatus,
    resolvedOrderAmount,
    resolvedGrossCommission,
    primaryProductName
  };
}

/**
 * Deterministic Largest Remainder (Hamilton method) cashback allocation per sub-item.
 * Guarantees SUM(allocatedCashback) === order.userCashbackAmount when determinable.
 */
function allocateItemCashback(items, orderUserCashbackAmount, orderStatus) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return { allocatable: true, items: [] };
  }

  const statusNorm = String(orderStatus || 'pending').toLowerCase();
  const totalCashback = statusNorm === 'cancelled'
    ? 0
    : Math.max(0, Math.round(Number(orderUserCashbackAmount || 0)));

  const results = list.map((it) => {
    const isExcluded = it.status === 'cancelled' || it.status === 'refunded';
    return {
      itemKey: it.itemKey || buildStableItemKey(it),
      isExcluded,
      weight: isExcluded ? 0 : Math.max(0, Number(it.commissionRaw !== undefined ? it.commissionRaw : it.commission || 0)),
      commissionKnown: it.commissionKnown !== false,
      allocatedCashback: 0,
      cashbackDeterminable: true
    };
  });

  if (totalCashback === 0) {
    return { allocatable: true, items: results };
  }

  const eligible = results.filter((r) => !r.isExcluded);
  if (eligible.length === 0) {
    return { allocatable: true, items: results };
  }

  if (eligible.length === 1) {
    eligible[0].allocatedCashback = totalCashback;
    return { allocatable: true, items: results };
  }

  const totalWeight = eligible.reduce((s, r) => s + r.weight, 0);
  const allKnown = eligible.every((r) => r.commissionKnown);
  if (!allKnown || totalWeight <= 0) {
    for (const r of eligible) {
      r.allocatedCashback = null;
      r.cashbackDeterminable = false;
    }
    return { allocatable: false, items: results };
  }

  let floorSum = 0;
  const enriched = eligible.map((r) => {
    const exact = (totalCashback * r.weight) / totalWeight;
    const floored = Math.floor(exact);
    floorSum += floored;
    r.allocatedCashback = floored;
    return { ref: r, remainder: exact - floored };
  });

  let remaining = totalCashback - floorSum;
  if (remaining > 0) {
    enriched.sort((a, b) => {
      if (Math.abs(b.remainder - a.remainder) > 1e-12) return b.remainder - a.remainder;
      if (b.ref.weight !== a.ref.weight) return b.ref.weight - a.ref.weight;
      return String(a.ref.itemKey).localeCompare(String(b.ref.itemKey));
    });
    for (let i = 0; i < remaining; i++) {
      enriched[i % enriched.length].ref.allocatedCashback += 1;
    }
  }

  return { allocatable: true, items: results };
}

function getShopeeItemsArray(order) {
  return Array.isArray(order?.networkItems) ? order.networkItems : [];
}

/**
 * Compute lightweight summary metadata for list endpoints (no full sub-item payload).
 */
function computeOrderListItemSummary(order) {
  const items = getShopeeItemsArray(order);
  if (items.length === 0) {
    return { itemCount: 0, itemsSummaryStatus: null };
  }
  const agg = aggregateOrderItems(items, {
    incomingStatus: order?.status,
    incomingOrderAmount: order?.orderAmount,
    incomingOrderCommission: order?.grossCommission
  });
  return {
    itemCount: agg.itemCount,
    itemsSummaryStatus: agg.itemsSummaryStatus
  };
}

function attachAdminOrderListSummary(order) {
  if (!order) return order;
  const summary = computeOrderListItemSummary(order);
  return {
    ...order,
    itemCount: summary.itemCount,
    itemsSummaryStatus: summary.itemsSummaryStatus
  };
}

/**
 * Strict customer-facing sanitizer for Shopee sub-items.
 * NEVER exposes commission, admin margin, locked rates, or Personal Boost metadata.
 */
function sanitizeOrderItemsForUser(order) {
  const rawItems = getShopeeItemsArray(order);
  if (rawItems.length === 0) {
    return {
      itemCount: 0,
      itemsSummaryStatus: null,
      cashbackAllocatable: true,
      items: []
    };
  }
  const agg = aggregateOrderItems(rawItems, {
    incomingStatus: order?.status,
    incomingOrderAmount: order?.orderAmount,
    incomingOrderCommission: order?.grossCommission
  });
  const alloc = allocateItemCashback(rawItems, order?.userCashbackAmount, order?.status);
  const items = rawItems.map((it, idx) => {
    const a = alloc.items[idx] || { allocatedCashback: null, cashbackDeterminable: false };
    return {
      itemKey: cleanStr(it.itemKey, 160) || buildStableItemKey(it),
      productName: cleanStr(it.productName, 150) || 'Sản phẩm',
      variationName: cleanStr(it.variationName, 100),
      qty: it.qty !== undefined && it.qty !== null && Number.isFinite(Number(it.qty)) ? Math.max(0, Math.round(Number(it.qty))) : 1,
      amount: Math.max(0, Math.round(Number(it.amount || 0))),
      refundAmount: Math.max(0, Math.round(Number(it.refundAmount || 0))),
      status: ITEM_STATUSES.includes(it.status) ? it.status : 'unknown',
      allocatedCashback: a.allocatedCashback,
      cashbackDeterminable: Boolean(a.cashbackDeterminable)
    };
  });
  return {
    itemCount: items.length,
    itemsSummaryStatus: agg.itemsSummaryStatus,
    cashbackAllocatable: alloc.allocatable,
    items
  };
}

/**
 * Full Admin order detail payload including per-item commission, refund, status,
 * allocated cashback, and master financial summary.
 */
function buildAdminOrderDetailView(order) {
  if (!order) return null;
  const rawItems = getShopeeItemsArray(order);
  const agg = aggregateOrderItems(rawItems, {
    incomingStatus: order?.status,
    incomingOrderAmount: order?.orderAmount,
    incomingOrderCommission: order?.grossCommission
  });
  const alloc = allocateItemCashback(rawItems, order?.userCashbackAmount, order?.status);
  const items = rawItems.map((it, idx) => {
    const a = alloc.items[idx] || { allocatedCashback: null, cashbackDeterminable: false };
    return {
      itemKey: cleanStr(it.itemKey, 160) || buildStableItemKey(it),
      itemId: normId(it.itemId),
      productId: normId(it.productId),
      modelId: normId(it.modelId),
      productName: cleanStr(it.productName, 150) || 'Sản phẩm',
      variationName: cleanStr(it.variationName, 100),
      sku: cleanStr(it.sku, 100),
      qty: it.qty !== undefined && it.qty !== null && Number.isFinite(Number(it.qty)) ? Math.max(0, Math.round(Number(it.qty))) : 1,
      unitPrice: Math.max(0, Math.round(Number(it.unitPrice || it.amount || 0))),
      amount: Math.max(0, Math.round(Number(it.amount || 0))),
      commission: Math.max(0, Math.round(Number(it.commission || 0))),
      commissionRaw: Math.max(0, Number(it.commissionRaw !== undefined ? it.commissionRaw : it.commission || 0)),
      commissionKnown: it.commissionKnown !== false,
      refundAmount: Math.max(0, Math.round(Number(it.refundAmount || 0))),
      status: ITEM_STATUSES.includes(it.status) ? it.status : 'unknown',
      originalStatus: cleanStr(it.originalStatus, 100),
      itemNote: cleanStr(it.itemNote, 300),
      missingInSnapshot: Boolean(it.missingInSnapshot),
      updatedAt: it.updatedAt || null,
      allocatedCashback: a.allocatedCashback,
      cashbackDeterminable: Boolean(a.cashbackDeterminable)
    };
  });

  const netComm = Math.round(Number(order.netCommission ?? order.totalCommission ?? 0));
  const userCb = Math.round(Number(order.userCashbackAmount || 0));
  const isCancelled = String(order.status || '').toLowerCase() === 'cancelled';

  return {
    ...order,
    itemCount: items.length,
    itemsSummaryStatus: items.length > 0 ? agg.itemsSummaryStatus : null,
    cashbackAllocatable: alloc.allocatable,
    items,
    financialSummary: {
      totalItemAmount: items.length > 0 ? agg.totalAmount : Math.round(Number(order.orderAmount || 0)),
      validItemAmount: items.length > 0 ? agg.validAmount : Math.round(Number(order.orderAmount || 0)),
      totalRefundAmount: items.length > 0 ? agg.totalRefundAmount : 0,
      totalQty: items.length > 0 ? agg.totalQty : 1,
      activeQty: items.length > 0 ? agg.activeQty : (isCancelled ? 0 : 1),
      grossCommission: Math.round(Number(order.grossCommission || 0)),
      taxAmount: Math.round(Number(order.taxAmount || 0)),
      netCommission: netComm,
      lockedTaxRate: order.lockedTaxRate ?? null,
      lockedCashbackRate: order.lockedCashbackRate ?? order.cashbackRate ?? null,
      baseCashbackRate: order.baseCashbackRate ?? null,
      personalBoostPercent: Number(order.personalBoostPercent || 0),
      personalBoostCycleId: order.personalBoostCycleId || null,
      hasCustomCashback: Boolean(order.hasCustomCashback),
      boostAppliedVnd: Math.max(0, Math.round(Number(order.boostAppliedVnd || 0))),
      userCashbackAmount: userCb,
      adminShareAmount: isCancelled ? 0 : Math.round(Number(order.adminShareAmount ?? Math.max(0, netComm - userCb)))
    }
  };
}

module.exports = {
  ITEM_STATUSES,
  fnv1a64Hex,
  buildStableItemKey,
  isScientificNumericId,
  isFullNumericId,
  areScientificAndFullEquivalent,
  areEquivalentShopeeItems,
  normalizeItemStatus,
  validateAndNormalizeNetworkItems,
  mergeOrderNetworkItems,
  aggregateOrderItems,
  allocateItemCashback,
  computeOrderListItemSummary,
  attachAdminOrderListSummary,
  sanitizeOrderItemsForUser,
  buildAdminOrderDetailView
};
