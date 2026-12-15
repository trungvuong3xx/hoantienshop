/* Shared CSV/TSV reader: used by the browser and executable regression tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CashbackCsv = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const key = value => String(value || '').normalize('NFC').toLowerCase().replace(/\s+/g, '');
  const PLACEHOLDER_RE = /^(-|–|—|none|n\/a|null|undefined)$/i;
  const cleanCell = value => {
    const s = String(value ?? '').trim();
    return PLACEHOLDER_RE.test(s) ? '' : s;
  };

  function detectDelimiter(headerLine) {
    const tabs = (headerLine.match(/\t/g) || []).length;
    const semis = (headerLine.match(/;/g) || []).length;
    const commas = (headerLine.match(/,/g) || []).length;
    if (tabs > 0 && tabs >= commas && tabs >= semis) return '\t';
    if (semis > commas) return ';';
    return ',';
  }

  function readRecords(text) {
    text = String(text).replace(/^\uFEFF/, '').replace(/^(?:\r?\n)+/, '');
    const header = text.split(/\r?\n/, 1)[0] || '';
    const delimiter = detectDelimiter(header);
    const records = []; let row = [], cell = '', quoted = false, closed = false;
    const pushCell = () => { row.push(cell.trim()); cell = ''; closed = false; };
    const pushRow = () => { pushCell(); if (row.some(v => v !== '')) records.push(row); row = []; };
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') { quoted = false; closed = true; }
        else cell += c;
      } else if (c === delimiter) pushCell();
      else if (c === '\r' || c === '\n') { pushRow(); if (c === '\r' && text[i + 1] === '\n') i++; }
      else if (c === '"' && cell.trim() === '' && !closed) { cell = ''; quoted = true; }
      else if (closed && /\s/.test(c)) continue;
      else if (delimiter === '\t' && c === '"') { cell += c; }
      else if (closed || c === '"') throw new Error('CSV có dấu nháy không hợp lệ.');
      else cell += c;
    }
    if (quoted) throw new Error('CSV thiếu dấu nháy đóng.');
    if (cell || row.length || closed) pushRow();
    return records;
  }

  function money(raw, column, opts = {}) {
    let s = String(raw ?? '').trim().replace(/(?:VND|₫|đ|\s)/gi, '');
    if (!s || !/^[0-9]+(?:[.,][0-9]+)*$/.test(s)) throw new Error(`Giá trị không hợp lệ ở cột ${column}.`);
    const dot = s.lastIndexOf('.'), comma = s.lastIndexOf(',');
    if (dot >= 0 && comma >= 0) {
      const decimal = dot > comma ? '.' : ',', thousands = decimal === '.' ? ',' : '.';
      const parts = s.split(decimal);
      if (parts.length !== 2 || !/^\d{1,4}$/.test(parts[1])) throw new Error(`Số tiền không rõ định dạng ở cột ${column}.`);
      const groups = parts[0].split(thousands);
      if (groups.length > 1 && (!/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some(v => !/^\d{3}$/.test(v)))) throw new Error(`Phân cách hàng nghìn không hợp lệ: ${column}.`);
      s = groups.join('') + '.' + parts[1];
    } else if (dot >= 0 || comma >= 0) {
      const sep = dot >= 0 ? '.' : ',';
      const parts = s.split(sep);
      if (parts.length > 2) {
        if (/^\d{1,3}$/.test(parts[0]) && parts.slice(1).every(v => /^\d{3}$/.test(v))) s = parts.join('');
        else throw new Error(`Phân cách hàng nghìn không hợp lệ: ${column}.`);
      } else if (parts.length === 2) {
        if (sep === '.' && opts.dotIsDecimal && /^\d{1,4}$/.test(parts[1])) {
          s = parts.join('.');
        } else if (parts[1].length <= 4 && (parts[1].length !== 3 || parts[0].length > 3)) {
          s = parts.join('.');
        } else if (/^\d{1,3}$/.test(parts[0]) && /^\d{3}$/.test(parts[1])) {
          s = parts.join('');
        } else {
          throw new Error(`Số tiền không rõ định dạng ở cột ${column}.`);
        }
      } else {
        throw new Error(`Số tiền không rõ định dạng ở cột ${column}.`);
      }
    }
    const value = Number(s);
    if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER / 100) throw new Error(`Số tiền vượt giới hạn: ${column}.`);
    return value;
  }

  function inferDotDecimalMode(records, colIndices, isShopeeSchema) {
    let sawDotThousands = false;
    let sawDotDecimal = false;
    for (let i = 1; i < records.length; i++) {
      for (const idx of colIndices) {
        if (idx === undefined) continue;
        const s = String(records[i][idx] ?? '').trim().replace(/(?:VND|₫|đ|\s)/gi, '');
        if (!s) continue;
        if (/^\d{1,3}(?:\.\d{3}){2,}(?:,\d+)?$/.test(s) || /^\d{1,3}(?:\.\d{3})+,\d+$/.test(s)) {
          sawDotThousands = true;
        } else if (/\.\d{1,2}$/.test(s) || /\.\d{4,}$/.test(s) || /^\d{4,}\.\d+$/.test(s) || /,.*\.\d+$/.test(s)) {
          sawDotDecimal = true;
        }
      }
    }
    if (sawDotThousands) return false;
    if (sawDotDecimal || isShopeeSchema) return true;
    return false;
  }

  function statusOf(value) {
    const status = String(value || '').trim().toLowerCase();
    if (['1', 'hoàn thành', 'đã hoàn thành', 'completed', 'approved', 'đã duyệt', 'đã thanh toán'].includes(status)) return 'approved';
    if (['2', '-1', 'đã hủy', 'đã huỷ', 'bị hủy', 'bị huỷ', 'hủy', 'huỷ', 'từ chối', 'không hợp lệ', 'trả hàng/hoàn tiền', 'trả hàng', 'đã trả hàng', 'đã hoàn tiền', 'hoàn tiền', 'cancelled', 'canceled', 'rejected', 'refunded', 'returned', 'return/refund', 'invalid'].includes(status)) return 'cancelled';
    if (['0', 'pending', 'unpaid', 'uncompleted', 'chưa hoàn thành', 'chờ duyệt', 'tạm duyệt', 'tạm giữ', 'pre-approved', 'pre_approved', 'đang chờ', 'đang chờ xử lý', 'đang kiểm duyệt', 'chưa thanh toán', 'đang xử lý', 'đang giao', 'đang giao hàng'].includes(status)) return 'pending';
    throw new Error('Trạng thái CSV chưa được hỗ trợ: ' + (status || '(trống)'));
  }

  function parseSalesTime(raw) {
    const s = cleanCell(raw);
    if (!s) return null;
    // YYYY/MM/DD HH:mm[:ss] or YYYY-MM-DD HH:mm[:ss] (AccessTrade / Shopee VN time UTC+7)
    const ymd = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(s);
    if (ymd) {
      const t = Date.parse(`${ymd[1]}-${ymd[2]}-${ymd[3]}T${ymd[4]}:${ymd[5]}:${ymd[6] || '00'}+07:00`);
      return Number.isFinite(t) && t > 0 ? Math.trunc(t) : null;
    }
    // DD/MM/YYYY HH:mm:ss (VN locale export)
    const dmy = /^(\d{2})[-/](\d{2})[-/](\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
    if (dmy) {
      const t = Date.parse(`${dmy[3]}-${dmy[2]}-${dmy[1]}T${dmy[4]}:${dmy[5]}:${dmy[6] || '00'}+07:00`);
      return Number.isFinite(t) && t > 0 ? Math.trunc(t) : null;
    }
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : null;
  }

  function reportTime(filename) {
    const match = /^AffiliateCommissionReport_(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*\(\d+\))?\.csv$/i.exec(filename || '');
    if (!match) return null;
    const [, y, m, d, h, min] = match;
    const iso = `${y}-${m}-${d}T${h}:${min}:00+07:00`;
    const time = Date.parse(iso);
    if (!Number.isFinite(time) || new Date(time + 7 * 3600000).toISOString().slice(0, 16) !== `${y}-${m}-${d}T${h}:${min}`) throw new Error('Ngày xuất báo cáo trong tên file không hợp lệ.');
    return time;
  }

  function parse(text, filename = '') {
    const records = readRecords(text);
    if (records.length < 2) throw new Error('File CSV không có dữ liệu.');
    const headers = records[0].map(key);
    if (new Set(headers).size !== headers.length) throw new Error('CSV có tiêu đề cột trùng nhau.');
    const index = aliases => aliases.map(key).map(k => headers.indexOf(k)).find(i => i >= 0);
    const columns = {
      orderSn: index(['ID đơn hàng', 'Mã đơn hàng', 'Mã đơn', 'order id', 'order_id', 'orderSn', 'conversion_id', 'transaction_id']),
      txId: index(['Transaction ID', 'transaction_id', 'Mã chuyển đổi', 'conversion_id']),
      status: index(['Trạng thái đặt hàng', 'Trạng thái đơn hàng', 'order status', 'status', 'trạng thái']),
      commission: index(['Tổng hoa hồng đơn hàng(₫)', 'total commission', 'pub_commission', 'hoa hồng', 'commission', 'hoa hồng (vnđ)', 'hoa hồng (₫)', 'hoa hồng publisher', 'reward']),
      amount: index(['Giá trị đơn hàng (₫)', 'Giá trị đơn hàng', 'order value', 'billing', 'total_amount', 'order amount', 'Giá trị chuyển đổi', 'Giá trị', 'value', 'product_price']),
      quantity: index(['Số lượng', 'quantity', 'qty']),
      attribution: index(['Sub_id1', 'sub id 1', 'sub_id', 'sub1', 'UTM Source', 'utm_source']),
      platform: index(['Advertiser', 'merchant', 'chiến dịch', 'nhà cung cấp', 'platform']),
      product: index(['Tên Item', 'Sản phẩm', 'Tên sản phẩm', 'Product Name', 'productName', 'product_name']),
      itemId: index(['Item id', 'item_id', 'Mã sản phẩm', 'Product ID', 'product_id']),
      modelId: index(['ID Model', 'model_id']),
      salesTime: index(['Thời gian mua', 'Sales time', 'sales_time', 'Thời gian đặt hàng']),
      rejectReason: index(['Lý do bị hủy', 'Lý do hủy', 'Rejection reason', 'reason_rejected']),
      itemCommission: index(['Tổng hoa hồng sản phẩm(₫)', 'total item commission']),
      itemStatus: index(['Trạng thái sản phẩm liên kết']),
      mcnFee: index(['Phí quản lý MCN(₫)'])
    };
    for (const field of ['orderSn', 'status', 'commission', 'amount']) if (columns[field] === undefined) throw new Error('CSV thiếu cột bắt buộc: ' + field);
    const groups = new Map(); let duplicateRows = 0;
    const eventTime = reportTime(filename);
    const isShopeeSchema = eventTime !== null || (columns.itemStatus !== undefined && columns.mcnFee !== undefined);
    const isAccessTradeSchema = !isShopeeSchema && (
      columns.txId !== undefined ||
      headers.includes('advertiser') ||
      headers.includes('utmsource') ||
      headers.includes('utm_source') ||
      headers.includes('mãsảnphẩm') ||
      headers.includes('productid')
    );
    const isAccessTradeConversion = isAccessTradeSchema && (columns.txId !== undefined || columns.itemId !== undefined);
    const amountHeaderKey = headers[columns.amount] || '';
    const isUnitPriceAmount = isAccessTradeConversion && columns.quantity !== undefined &&
      ['giátrị', 'value', 'product_price', 'giátrịchuyểnđổi'].includes(amountHeaderKey);
    const moneyOpts = { dotIsDecimal: inferDotDecimalMode(records, [columns.commission, columns.amount, columns.itemCommission, columns.mcnFee], isShopeeSchema) };
    for (let i = 1; i < records.length; i++) {
      const cells = records[i];
      if (cells.length !== headers.length) throw new Error(`Dòng ${i + 1}: số cột không khớp tiêu đề.`);
      const val = field => (columns[field] !== undefined ? (cells[columns[field]] || '') : '');
      try {
        const orderSn = val('orderSn').toUpperCase();
        if (orderSn.length < 2 || orderSn.length > 64 || !/^[A-Z0-9_.-]+$/.test(orderSn)) throw new Error('Mã đơn không hợp lệ.');
        const status = statusOf(val('status'));
        if (columns.itemStatus !== undefined && statusOf(val('itemStatus')) !== status) throw new Error('Trạng thái đơn và sản phẩm khác nhau; cần đối soát riêng.');
        const rawMcnFee = cleanCell(val('mcnFee'));
        if (columns.mcnFee !== undefined && rawMcnFee && money(rawMcnFee, 'Phí quản lý MCN', moneyOpts) !== 0) throw new Error('Đơn có phí MCN; cần xác nhận cơ sở chia hoa hồng trước khi nhập.');
        const rawMerchant = cleanCell(val('platform'));
        const merchantLower = rawMerchant.toLowerCase();
        const rawTxId = cleanCell(val('txId'));
        const inferredPlatform =
          merchantLower.includes('tiktok') || (isAccessTradeSchema && rawTxId.toLowerCase().startsWith('tiktok_cps_'))
            ? 'tiktok'
            : 'shopee';
        const resolvedMerchant = rawMerchant || (inferredPlatform === 'tiktok' && isAccessTradeSchema ? 'tiktok_cps' : null);

        const rawCommStr = val('commission');
        const rawOrderCommission = isAccessTradeSchema && PLACEHOLDER_RE.test(String(rawCommStr || '').trim())
          ? 0
          : money(rawCommStr, 'Tổng hoa hồng đơn hàng', moneyOpts);
        const rawUnitAmount = money(val('amount'), 'Giá trị đơn hàng', moneyOpts);
        let qty = 1;
        if (isUnitPriceAmount) {
          const rawQtyStr = cleanCell(val('quantity'));
          if (rawQtyStr) {
            const parsedQty = Number(rawQtyStr.replace(/,/g, ''));
            if (!Number.isFinite(parsedQty) || parsedQty <= 0 || !Number.isInteger(parsedQty)) {
              throw new Error('Số lượng không hợp lệ.');
            }
            qty = parsedQty;
          }
        }
        const rawOrderAmount = rawUnitAmount * qty;
        const rawItemCommission = columns.itemCommission !== undefined && val('itemCommission') !== ''
          ? money(val('itemCommission'), 'Tổng hoa hồng sản phẩm', moneyOpts)
          : null;
        const itemIdentity = `${cleanCell(val('itemId'))}|${cleanCell(val('modelId'))}`;
        const productName = cleanCell(val('product')).slice(0, 150);
        const userCode = cleanCell(val('attribution')) || 'GUEST';
        const purchaseTime = parseSalesTime(val('salesTime'));
        const rejectReason = cleanCell(val('rejectReason')).slice(0, 500) || null;
        const entry = {
          lineNo: i + 1,
          orderSn,
          txId: rawTxId && rawTxId.toUpperCase() !== orderSn ? rawTxId : '',
          status,
          platform: inferredPlatform,
          merchant: resolvedMerchant,
          userCode,
          rawOrderCommission,
          rawOrderAmount,
          rawItemCommission,
          totalCommission: Math.round(rawOrderCommission),
          orderAmount: Math.round(rawOrderAmount),
          productName,
          itemIdentity,
          signature: `${rawTxId || itemIdentity}|${rawOrderAmount}|${rawOrderCommission}|${rawItemCommission ?? ''}|${productName}`,
          eventTime,
          purchaseTime,
          rejectReason
        };
        const groupKey = JSON.stringify([entry.platform, orderSn]);
        if (!groups.has(groupKey)) groups.set(groupKey, []);
        groups.get(groupKey).push(entry);
      } catch (error) { throw new Error(`Dòng ${i + 1}: ${error.message}`); }
    }

    const buildOutputRow = (base, overrides = {}) => {
      const out = {
        orderSn: base.orderSn,
        status: overrides.status ?? base.status,
        platform: base.platform,
        userCode: overrides.userCode ?? base.userCode,
        totalCommission: overrides.totalCommission ?? base.totalCommission,
        orderAmount: overrides.orderAmount ?? base.orderAmount,
        productName: overrides.productName ?? base.productName,
        eventTime: base.eventTime
      };
      const purchaseTime = overrides.purchaseTime !== undefined ? overrides.purchaseTime : base.purchaseTime;
      if (purchaseTime) out.purchaseTime = purchaseTime;
      const merchant = overrides.merchant !== undefined ? overrides.merchant : base.merchant;
      if (merchant) out.merchant = merchant;
      const rejectReason = overrides.rejectReason !== undefined ? overrides.rejectReason : base.rejectReason;
      if (rejectReason) out.rejectReason = rejectReason;
      return out;
    };

    const rows = [];
    for (const entries of groups.values()) {
      const first = entries[0];
      if (entries.length === 1) {
        rows.push(buildOutputRow(first));
        continue;
      }

      const conflictMsg = 'Các dòng cùng mã đơn có trạng thái, chủ đơn hoặc tổng tiền khác nhau; không thể tự gộp.';

      // AccessTrade Conversion Report: multiple transactions (e.g., main SKU + _bonus) share 1 order_id.
      // Deduplicate identical transactions and sum per-transaction billing & commission like webhook/API sync.
      if (isAccessTradeConversion) {
        const uniqueTx = [];
        const seenTxKeys = new Set();
        let resolvedUserCode = 'GUEST';
        for (const e of entries) {
          if (e.userCode && e.userCode !== 'GUEST') {
            if (resolvedUserCode !== 'GUEST' && resolvedUserCode !== e.userCode) {
              throw new Error(`Dòng ${e.lineNo}: ${conflictMsg}`);
            }
            resolvedUserCode = e.userCode;
          }
          const dedupKey = e.txId ? `tx:${e.txId}` : `sig:${e.signature}`;
          if (seenTxKeys.has(dedupKey)) {
            duplicateRows++;
            continue;
          }
          seenTxKeys.add(dedupKey);
          uniqueTx.push(e);
        }

        const hasPending = uniqueTx.some(e => e.status === 'pending');
        const hasApproved = uniqueTx.some(e => e.status === 'approved');
        const aggStatus = hasPending ? 'pending' : hasApproved ? 'approved' : 'cancelled';

        let aggAmount = 0;
        let aggComm = 0;
        for (const e of uniqueTx) {
          if (aggStatus === 'approved') {
            if (e.status === 'approved') {
              aggAmount += e.rawOrderAmount;
              aggComm += e.rawOrderCommission;
            }
          } else if (aggStatus === 'pending') {
            if (e.status !== 'cancelled') {
              aggAmount += e.rawOrderAmount;
              aggComm += e.rawOrderCommission;
            }
          } else {
            aggAmount += e.rawOrderAmount;
          }
        }

        const bestProductEntry = uniqueTx.reduce((best, e) => {
          if (!e.productName) return best;
          if (!best || !best.productName) return e;
          return e.rawOrderAmount > best.rawOrderAmount ? e : best;
        }, first);
        const earliestPurchase = uniqueTx.reduce((min, e) => {
          if (!e.purchaseTime) return min;
          return min === null || e.purchaseTime < min ? e.purchaseTime : min;
        }, null);
        const resolvedMerchant = uniqueTx.find(e => e.merchant)?.merchant || first.merchant || null;
        const resolvedReject = uniqueTx.find(e => e.rejectReason)?.rejectReason || null;

        duplicateRows += Math.max(0, uniqueTx.length - 1);
        rows.push(buildOutputRow(first, {
          status: aggStatus,
          userCode: resolvedUserCode,
          totalCommission: aggStatus === 'cancelled' ? 0 : Math.round(aggComm),
          orderAmount: Math.round(aggAmount),
          productName: bestProductEntry.productName || '',
          purchaseTime: earliestPurchase,
          merchant: resolvedMerchant,
          rejectReason: resolvedReject
        }));
        continue;
      }

      const uniqueEntries = [];
      const seenSignatures = new Set();
      for (const e of entries) {
        if (e.status !== first.status || e.userCode !== first.userCode) {
          throw new Error(`Dòng ${e.lineNo}: ${conflictMsg}`);
        }
        if (seenSignatures.has(e.signature)) {
          duplicateRows++;
          continue;
        }
        seenSignatures.add(e.signature);
        uniqueEntries.push(e);
      }

      if (uniqueEntries.length === 1) {
        rows.push(buildOutputRow(uniqueEntries[0]));
        continue;
      }

      const nonZeroOrdComms = uniqueEntries.filter(e => e.rawOrderCommission > 0);
      const allSameComm = uniqueEntries.every(e => e.totalCommission === first.totalCommission);
      const allSameAmt = uniqueEntries.every(e => e.orderAmount === first.orderAmount);
      const itemKeys = uniqueEntries.map(e => e.itemIdentity).filter(k => k !== '|');
      const hasDistinctItems = itemKeys.length === uniqueEntries.length && new Set(itemKeys).size === uniqueEntries.length;

      // Case 1: Repeated order-level totals across rows (same commission and amount on every row)
      if (allSameComm && allSameAmt && (nonZeroOrdComms.length === uniqueEntries.length || !isShopeeSchema || !hasDistinctItems)) {
        duplicateRows += uniqueEntries.length - 1;
        rows.push(buildOutputRow(first));
        continue;
      }

      // Case 2: Shopee multi-item order (order-level commission on 1 row, 0 on remaining item rows; per-item purchase value summed)
      if (!isShopeeSchema) {
        throw new Error(`Dòng ${uniqueEntries[1].lineNo}: ${conflictMsg}`);
      }
      if (nonZeroOrdComms.length > 1) {
        throw new Error(`Dòng ${nonZeroOrdComms[1].lineNo}: ${conflictMsg}`);
      }
      if (columns.itemId !== undefined && !hasDistinctItems) {
        const dupItem = uniqueEntries.find((e, idx) => idx > 0 && uniqueEntries.slice(0, idx).some(p => p.itemIdentity === e.itemIdentity && p.productName === e.productName));
        if (dupItem) {
          throw new Error(`Dòng ${dupItem.lineNo}: ${conflictMsg}`);
        }
      }

      const orderCommRaw = nonZeroOrdComms.length === 1 ? nonZeroOrdComms[0].rawOrderCommission : 0;
      if (orderCommRaw > 0 && columns.itemCommission !== undefined) {
        const sumItemComm = uniqueEntries.reduce((sum, e) => sum + (e.rawItemCommission || 0), 0);
        if (sumItemComm <= 0 || orderCommRaw > sumItemComm + 1) {
          throw new Error(`Dòng ${uniqueEntries[1].lineNo}: ${conflictMsg}`);
        }
      }

      const totalOrderAmount = Math.round(uniqueEntries.reduce((sum, e) => sum + e.rawOrderAmount, 0));
      const bestProductEntry = uniqueEntries.reduce((best, e) => {
        if (!e.productName) return best;
        if (!best || !best.productName) return e;
        return e.rawOrderAmount > best.rawOrderAmount ? e : best;
      }, first);

      duplicateRows += uniqueEntries.length - 1;
      rows.push(buildOutputRow(first, {
        totalCommission: Math.round(orderCommRaw),
        orderAmount: totalOrderAmount,
        productName: bestProductEntry.productName
      }));
    }
    return { rows, sourceRows: records.length - 1, duplicateRows, totalEstComm: rows.reduce((sum, r) => sum + r.totalCommission, 0) };
  }
  return { parse, readRecords, money, reportTime, parseSalesTime };
});
