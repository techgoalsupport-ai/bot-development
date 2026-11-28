import { db } from '../database/sqlite.ts';
import { getActiveTenantId } from '../database/tenantContext.ts';
import { notifyTransactionPaid, notifyTransactionFailed } from './telegramService.ts';

export interface TransactionRecord {
  id: string;
  orderId: string;
  trxId?: string;
  customerNumber: string;
  customerName: string;
  productName: string;
  variantName: string;
  category: string;
  nominal: number;
  uniqueCode: number;
  total: number;
  sellingPrice: number;
  costPrice: number;
  discountAmount: number;
  profit: number;
  status: 'pending' | 'paid' | 'cancel';
  paymentUrl?: string;
  promoId?: number | null;
  xavieraProductId?: string;
  xavieraVariantId?: string;
  supplierOrderId?: string;
  supplierStatus?: '' | 'processing' | 'fulfilled' | 'failed';
  credentialsJson?: string;
  snk?: string;
  deliveryError?: string;
  createdAt: string;
  updatedAt: string;
}

export interface TransactionSummary {
  totalCount: number;
  paidCount: number;
  pendingCount: number;
  cancelCount: number;
  totalRevenue: number;
  totalProfit: number;
  revenue7d: number;
  prevRevenue7d: number;
  revenueChangePercent: number;
  profit7d: number;
  paidCount7d: number;
  margin7dPercent: number;
}

interface DbTransactionRow {
  id: string;
  order_id: string;
  trx_id: string | null;
  customer_number: string;
  customer_name: string | null;
  product_name: string;
  variant_name: string;
  category?: string | null;
  nominal: number;
  unique_code: number;
  total: number;
  selling_price?: number | null;
  cost_price?: number | null;
  discount_amount?: number | null;
  profit?: number | null;
  status: string;
  payment_url: string | null;
  promo_id: number | null;
  xaviera_product_id?: string | null;
  xaviera_variant_id?: string | null;
  supplier_order_id?: string | null;
  supplier_status?: string | null;
  credentials_json?: string | null;
  snk?: string | null;
  delivery_error?: string | null;
  created_at: string;
  updated_at: string;
}

function sanitizeHttpsPaymentUrl(rawUrl?: string | null): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function computeTransactionProfit(params: {
  nominal: number;
  sellingPrice?: number | null;
  costPrice?: number | null;
  discountAmount?: number | null;
}): {
  sellingPrice: number;
  costPrice: number;
  discountAmount: number;
  profit: number;
} {
  const nominal = Math.max(0, Math.round(Number(params.nominal) || 0));
  const costPrice = Math.max(0, Math.round(Number(params.costPrice) || 0));
  const discountAmount = Math.max(0, Math.round(Number(params.discountAmount) || 0));
  const sellingPrice = Math.max(
    0,
    Math.round(Number(params.sellingPrice) || (nominal + discountAmount))
  );
  const profit = costPrice > 0 ? Math.max(0, sellingPrice - costPrice - discountAmount) : 0;
  return { sellingPrice, costPrice, discountAmount, profit };
}

function mapRowToRecord(row: DbTransactionRow): TransactionRecord {
  const nominal = Number(row.nominal) || 0;
  const costPrice = Number(row.cost_price) || 0;
  const discountAmount = Number(row.discount_amount) || 0;
  const sellingPrice = Number(row.selling_price) || (nominal + discountAmount);
  const storedProfit = row.profit !== null && row.profit !== undefined ? Number(row.profit) : null;
  const profit =
    storedProfit !== null && Number.isFinite(storedProfit)
      ? storedProfit
      : costPrice > 0
      ? Math.max(0, sellingPrice - costPrice - discountAmount)
      : 0;

  return {
    id: row.id,
    orderId: row.order_id,
    trxId: row.trx_id || '',
    customerNumber: row.customer_number,
    customerName: row.customer_name || `Pelanggan-${row.customer_number.slice(-4)}`,
    productName: row.product_name,
    variantName: row.variant_name,
    category: (row.category || '').trim(),
    nominal,
    uniqueCode: Number(row.unique_code),
    total: Number(row.total),
    sellingPrice,
    costPrice,
    discountAmount,
    profit,
    status: (row.status as any) || 'pending',
    paymentUrl: sanitizeHttpsPaymentUrl(row.payment_url),
    promoId: row.promo_id ?? null,
    xavieraProductId: (row.xaviera_product_id || '').trim(),
    xavieraVariantId: (row.xaviera_variant_id || '').trim(),
    supplierOrderId: (row.supplier_order_id || '').trim(),
    supplierStatus: ((row.supplier_status || '').trim() as any) || '',
    credentialsJson: row.credentials_json || '',
    snk: row.snk || '',
    deliveryError: row.delivery_error || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Membaca seluruh data transaksi dari SQLite database
 */
export function getAllTransactions(): TransactionRecord[] {
  try {
    const rows = db.prepare(`
      SELECT * FROM transactions
      ORDER BY created_at DESC
    `).all() as DbTransactionRow[];

    return rows.map(mapRowToRecord);
  } catch (err) {
    console.error('Gagal membaca transaksi dari SQLite:', err);
    return [];
  }
}

/**
 * Mendaftarkan transaksi baru dengan status 'pending' ke SQLite
 */
export function recordTransaction(data: {
  orderId: string;
  trxId?: string;
  customerNumber: string;
  customerName?: string;
  productName: string;
  variantName: string;
  category?: string;
  nominal: number;
  uniqueCode: number;
  total: number;
  sellingPrice?: number;
  costPrice?: number;
  discountAmount?: number;
  paymentUrl?: string;
  promoId?: number | null;
  xavieraProductId?: string;
  xavieraVariantId?: string;
  status?: 'pending' | 'paid' | 'cancel';
}): TransactionRecord {
  const now = new Date().toISOString();
  const cleanNumber = data.customerNumber.replace(/[^0-9]/g, '');
  const id = `TRX-${data.orderId}`;
  const status = data.status || 'pending';
  const promoId = data.promoId ? Number(data.promoId) : null;
  const customerName = data.customerName || `Pelanggan-${cleanNumber.slice(-4)}`;
  const category = (data.category || '').trim();
  const xavieraProductId = (data.xavieraProductId || '').trim();
  const xavieraVariantId = (data.xavieraVariantId || '').trim();
  const safePaymentUrl = sanitizeHttpsPaymentUrl(data.paymentUrl);
  const financials = computeTransactionProfit({
    nominal: data.nominal,
    sellingPrice: data.sellingPrice,
    costPrice: data.costPrice,
    discountAmount: data.discountAmount,
  });

  try {
    const existing = db.prepare(`
      SELECT * FROM transactions
      WHERE order_id = ? OR (trx_id != '' AND trx_id = ?)
    `).get(data.orderId, data.trxId || '') as DbTransactionRow | undefined;

    if (existing) {
      db.prepare(`
        UPDATE transactions
        SET trx_id = ?,
            customer_number = ?,
            customer_name = ?,
            product_name = ?,
            variant_name = ?,
            category = CASE WHEN ? != '' THEN ? ELSE category END,
            nominal = ?,
            unique_code = ?,
            total = ?,
            selling_price = ?,
            cost_price = ?,
            discount_amount = ?,
            profit = ?,
            status = ?,
            payment_url = ?,
            promo_id = COALESCE(?, promo_id),
            xaviera_product_id = CASE WHEN ? != '' THEN ? ELSE xaviera_product_id END,
            xaviera_variant_id = CASE WHEN ? != '' THEN ? ELSE xaviera_variant_id END,
            updated_at = ?
        WHERE id = ?
      `).run(
        data.trxId || existing.trx_id || '',
        cleanNumber,
        customerName,
        data.productName,
        data.variantName,
        category,
        category,
        Math.round(data.nominal),
        Math.round(data.uniqueCode),
        Math.round(data.total),
        financials.sellingPrice,
        financials.costPrice,
        financials.discountAmount,
        financials.profit,
        status,
        safePaymentUrl || sanitizeHttpsPaymentUrl(existing.payment_url),
        promoId,
        xavieraProductId,
        xavieraProductId,
        xavieraVariantId,
        xavieraVariantId,
        now,
        existing.id
      );

      return {
        id: existing.id,
        orderId: existing.order_id,
        trxId: data.trxId || existing.trx_id || '',
        customerNumber: cleanNumber,
        customerName,
        productName: data.productName,
        variantName: data.variantName,
        category: category || (existing.category || '').trim(),
        nominal: Math.round(data.nominal),
        uniqueCode: Math.round(data.uniqueCode),
        total: Math.round(data.total),
        sellingPrice: financials.sellingPrice,
        costPrice: financials.costPrice,
        discountAmount: financials.discountAmount,
        profit: financials.profit,
        status,
        paymentUrl: safePaymentUrl || sanitizeHttpsPaymentUrl(existing.payment_url),
        promoId: promoId ?? existing.promo_id ?? null,
        xavieraProductId: xavieraProductId || (existing.xaviera_product_id || '').trim(),
        xavieraVariantId: xavieraVariantId || (existing.xaviera_variant_id || '').trim(),
        createdAt: existing.created_at,
        updatedAt: now,
      };
    } else {
      db.prepare(`
        INSERT INTO transactions (
          id, order_id, trx_id, customer_number, customer_name,
          product_name, variant_name, category, nominal, unique_code, total,
          selling_price, cost_price, discount_amount, profit,
          status, payment_url, promo_id, xaviera_product_id, xaviera_variant_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        data.orderId,
        data.trxId || '',
        cleanNumber,
        customerName,
        data.productName,
        data.variantName,
        category,
        Math.round(data.nominal),
        Math.round(data.uniqueCode),
        Math.round(data.total),
        financials.sellingPrice,
        financials.costPrice,
        financials.discountAmount,
        financials.profit,
        status,
        safePaymentUrl,
        promoId,
        xavieraProductId,
        xavieraVariantId,
        now,
        now
      );

      return {
        id,
        orderId: data.orderId,
        trxId: data.trxId || '',
        customerNumber: cleanNumber,
        customerName,
        productName: data.productName,
        variantName: data.variantName,
        category,
        nominal: Math.round(data.nominal),
        uniqueCode: Math.round(data.uniqueCode),
        total: Math.round(data.total),
        sellingPrice: financials.sellingPrice,
        costPrice: financials.costPrice,
        discountAmount: financials.discountAmount,
        profit: financials.profit,
        status,
        paymentUrl: safePaymentUrl,
        promoId,
        xavieraProductId,
        xavieraVariantId,
        createdAt: now,
        updatedAt: now,
      };
    }
  } catch (err) {
    console.error('Gagal menyimpan transaksi ke SQLite:', err);
    return {
      id,
      orderId: data.orderId,
      trxId: data.trxId || '',
      customerNumber: cleanNumber,
      customerName,
      productName: data.productName,
      variantName: data.variantName,
      category,
      nominal: Math.round(data.nominal),
      uniqueCode: Math.round(data.uniqueCode),
      total: Math.round(data.total),
      sellingPrice: financials.sellingPrice,
      costPrice: financials.costPrice,
      discountAmount: financials.discountAmount,
      profit: financials.profit,
      status,
      paymentUrl: safePaymentUrl,
      promoId,
      createdAt: now,
      updatedAt: now,
    };
  }
}

function triggerTransactionStatusNotification(existing: DbTransactionRow, newStatus: 'paid' | 'cancel'): void {
  try {
    const tenantId = getActiveTenantId() || 't_wanzt';
    let storeName = 'Toko Anda';
    try {
      const storeRow = db.prepare('SELECT store_name FROM store_info WHERE id = 1').get() as any;
      if (storeRow?.store_name) storeName = storeRow.store_name;
    } catch {}

    if (newStatus === 'paid') {
      notifyTransactionPaid(tenantId, {
        orderId: existing.order_id,
        productName: existing.product_name,
        variantName: existing.variant_name,
        totalPrice: existing.total,
        buyerNumber: existing.customer_number,
        storeName,
      }).catch((err) => console.error('[TelegramNotif] Error kirim paid:', err));
    } else if (newStatus === 'cancel') {
      notifyTransactionFailed(tenantId, {
        orderId: existing.order_id,
        productName: existing.product_name,
        variantName: existing.variant_name,
        totalPrice: existing.total,
        reason: 'Batas waktu pembayaran habis / dibatalkan',
        storeName,
      }).catch((err) => console.error('[TelegramNotif] Error kirim failed:', err));
    }
  } catch (notifErr) {
    console.error('[TelegramNotif] Error trigger:', notifErr);
  }
}

/**
 * Memperbarui status transaksi secara atomik hanya dari 'pending' ke 'paid' atau 'cancel'.
 * Mengembalikan record baru jika transisi berhasil, atau null jika tidak ditemukan / sudah final.
 */
export function updateTransactionStatus(
  identifier: string,
  newStatus: 'pending' | 'paid' | 'cancel'
): TransactionRecord | null {
  if (!identifier) return null;
  if (newStatus === 'pending') return null;

  const now = new Date().toISOString();

  try {
    const transitionResult = db.transaction(() => {
      const existing = db.prepare(`
        SELECT * FROM transactions
        WHERE order_id = ? OR trx_id = ? OR id = ?
      `).get(identifier, identifier, identifier) as DbTransactionRow | undefined;

      if (!existing || existing.status !== 'pending') {
        return null;
      }

      const updateRes = db.prepare(`
        UPDATE transactions
        SET status = ?, updated_at = ?
        WHERE id = ? AND status = 'pending'
      `).run(newStatus, now, existing.id);

      if (updateRes.changes !== 1) {
        return null;
      }

      if (newStatus === 'cancel' && existing.promo_id) {
        db.prepare(`
          UPDATE promo_codes
          SET used_count = MAX(0, used_count - 1), updated_at = ?
          WHERE id = ? AND used_count > 0
        `).run(now, existing.promo_id);
      }

      return existing;
    })();

    if (!transitionResult) return null;

    triggerTransactionStatusNotification(transitionResult, newStatus);

    return {
      ...mapRowToRecord(transitionResult),
      status: newStatus,
      updatedAt: now,
    };
  } catch (err) {
    console.error('Gagal memperbarui status transaksi di SQLite:', err);
    return null;
  }
}

export interface WebhookTransitionResult {
  ok: boolean;
  reason?:
    | 'not_found'
    | 'already_processed'
    | 'invalid_transition'
    | 'amount_mismatch'
    | 'trx_mismatch'
    | 'db_error';
  transaction?: TransactionRecord;
}

function resolveWebhookPaidAmount(
  payloadData: Record<string, any>,
  existing: DbTransactionRow
): number | null {
  if (!payloadData || typeof payloadData !== 'object') return null;

  const parseFinite = (val: unknown): number | null => {
    if (val === undefined || val === null || val === '') return null;
    const num = Number(val);
    return Number.isFinite(num) && num >= 0 ? num : null;
  };

  const totalAmount = parseFinite(payloadData.total_amount);
  if (totalAmount !== null) {
    return totalAmount;
  }

  const paidAmount = parseFinite(payloadData.paid_amount);
  if (paidAmount !== null) {
    return paidAmount;
  }

  const baseAmount = parseFinite(payloadData.amount);
  if (baseAmount !== null) {
    const uniqueCode = parseFinite(payloadData.unique_code);
    if (
      uniqueCode !== null &&
      existing.unique_code > 0 &&
      uniqueCode === existing.unique_code
    ) {
      return baseAmount + uniqueCode;
    }
    return baseAmount;
  }

  return null;
}

/**
 * Memproses pembaruan status dari webhook LunasQRIS secara atomik dan terverifikasi:
 * - Memastikan order/trx ada dan konsisten
 * - Hanya mengizinkan transisi dari status 'pending'
 * - Memverifikasi nominal bayar webhook >= total tagihan SQLite saat status 'paid'
 */
export function applyLunasQrisWebhookUpdate(params: {
  orderId?: string;
  trxId?: string;
  targetStatus: 'paid' | 'cancel';
  payloadData?: Record<string, any>;
}): WebhookTransitionResult {
  const cleanOrderId = (params.orderId || '').trim();
  const cleanTrxId = (params.trxId || '').trim();
  if (!cleanOrderId && !cleanTrxId) {
    return { ok: false, reason: 'not_found' };
  }

  const now = new Date().toISOString();

  try {
    let transitionedRow: DbTransactionRow | null = null;

    const outcome: WebhookTransitionResult = db.transaction((): WebhookTransitionResult => {
      let existing: DbTransactionRow | undefined;

      if (cleanOrderId) {
        existing = db
          .prepare('SELECT * FROM transactions WHERE order_id = ?')
          .get(cleanOrderId) as DbTransactionRow | undefined;
      }
      if (!existing && cleanTrxId) {
        existing = db
          .prepare('SELECT * FROM transactions WHERE trx_id = ?')
          .get(cleanTrxId) as DbTransactionRow | undefined;
      }

      if (!existing) {
        return { ok: false, reason: 'not_found' };
      }

      if (cleanTrxId && existing.trx_id && existing.trx_id !== cleanTrxId) {
        return { ok: false, reason: 'trx_mismatch', transaction: mapRowToRecord(existing) };
      }

      if (cleanOrderId && existing.order_id !== cleanOrderId) {
        return { ok: false, reason: 'trx_mismatch', transaction: mapRowToRecord(existing) };
      }

      if (existing.status !== 'pending') {
        if (existing.status === params.targetStatus) {
          return {
            ok: false,
            reason: 'already_processed',
            transaction: mapRowToRecord(existing),
          };
        }
        return {
          ok: false,
          reason: 'invalid_transition',
          transaction: mapRowToRecord(existing),
        };
      }

      if (params.targetStatus === 'paid') {
        const expectedTotal = Number(existing.total);
        const reportedPaid = resolveWebhookPaidAmount(params.payloadData || {}, existing);
        if (
          !Number.isFinite(expectedTotal) ||
          expectedTotal <= 0 ||
          reportedPaid === null ||
          reportedPaid < expectedTotal
        ) {
          return {
            ok: false,
            reason: 'amount_mismatch',
            transaction: mapRowToRecord(existing),
          };
        }
      }

      const res = db
        .prepare(`UPDATE transactions SET status = ?, updated_at = ? WHERE id = ? AND status = 'pending'`)
        .run(params.targetStatus, now, existing.id);

      if (res.changes !== 1) {
        return { ok: false, reason: 'already_processed', transaction: mapRowToRecord(existing) };
      }

      if (params.targetStatus === 'cancel' && existing.promo_id) {
        db.prepare(`
          UPDATE promo_codes
          SET used_count = MAX(0, used_count - 1), updated_at = ?
          WHERE id = ? AND used_count > 0
        `).run(now, existing.promo_id);
      }

      transitionedRow = existing;
      return {
        ok: true,
        transaction: {
          ...mapRowToRecord(existing),
          status: params.targetStatus,
          updatedAt: now,
        },
      };
    })();

    if (outcome.ok && transitionedRow) {
      triggerTransactionStatusNotification(transitionedRow, params.targetStatus);
    }

    return outcome;
  } catch (err) {
    console.error('Gagal memproses webhook transaksi di SQLite:', err);
    return { ok: false, reason: 'db_error' };
  }
}

export function getTransactionByOrderId(orderId: string): TransactionRecord | null {
  if (!orderId) return null;
  try {
    const row = db
      .prepare('SELECT * FROM transactions WHERE order_id = ? OR id = ?')
      .get(orderId, orderId) as DbTransactionRow | undefined;
    return row ? mapRowToRecord(row) : null;
  } catch (err) {
    console.error('Gagal membaca transaksi by order_id:', err);
    return null;
  }
}

/**
 * Mengklaim eksekusi pemenuhan order ke supplier Xaviera secara atomik agar tidak pernah double-order.
 */
export function claimTransactionFulfillment(orderId: string): {
  claimed: boolean;
  existing?: TransactionRecord;
  reason?: 'not_found' | 'already_fulfilled' | 'in_progress';
} {
  if (!orderId) return { claimed: false, reason: 'not_found' };
  const now = new Date().toISOString();
  try {
    return db.transaction(() => {
      const existing = db
        .prepare('SELECT * FROM transactions WHERE order_id = ? OR id = ?')
        .get(orderId, orderId) as DbTransactionRow | undefined;

      if (!existing) {
        return { claimed: false as const, reason: 'not_found' as const };
      }
      const status = (existing.supplier_status || '').trim();
      if (status === 'fulfilled') {
        return {
          claimed: false as const,
          existing: mapRowToRecord(existing),
          reason: 'already_fulfilled' as const,
        };
      }
      if (status === 'processing') {
        return {
          claimed: false as const,
          existing: mapRowToRecord(existing),
          reason: 'in_progress' as const,
        };
      }

      const upd = db
        .prepare(
          `UPDATE transactions
           SET supplier_status = 'processing', updated_at = ?
           WHERE id = ? AND (supplier_status = '' OR supplier_status IS NULL OR supplier_status = 'failed')`
        )
        .run(now, existing.id);

      if (upd.changes !== 1) {
        return {
          claimed: false as const,
          existing: mapRowToRecord(existing),
          reason: 'in_progress' as const,
        };
      }

      return {
        claimed: true as const,
        existing: mapRowToRecord(existing),
      };
    })();
  } catch (err) {
    console.error('Gagal mengklaim fulfillment transaksi:', err);
    return { claimed: false, reason: 'in_progress' };
  }
}

/**
 * Menyimpan hasil eksekusi order supplier Xaviera (ID order, kredensial akun, atau pesan error).
 */
export function completeTransactionFulfillment(
  orderId: string,
  result: {
    supplierOrderId?: string;
    supplierStatus: 'fulfilled' | 'failed';
    credentials?: unknown[];
    snk?: string;
    deliveryError?: string;
  }
): void {
  if (!orderId) return;
  const now = new Date().toISOString();
  try {
    const credentialsJson = result.credentials ? JSON.stringify(result.credentials) : '';
    db.prepare(
      `UPDATE transactions
       SET supplier_order_id = ?,
           supplier_status = ?,
           credentials_json = ?,
           snk = ?,
           delivery_error = ?,
           updated_at = ?
       WHERE order_id = ? OR id = ?`
    ).run(
      (result.supplierOrderId || '').trim(),
      result.supplierStatus,
      credentialsJson,
      (result.snk || '').trim(),
      (result.deliveryError || '').trim(),
      now,
      orderId,
      orderId
    );
  } catch (err) {
    console.error('Gagal menyimpan hasil fulfillment transaksi:', err);
  }
}

/**
 * Menghapus transaksi berdasarkan ID atau Order ID dari SQLite
 */
export function deleteTransaction(identifier: string): boolean {
  try {
    const result = db.prepare(`
      DELETE FROM transactions
      WHERE id = ? OR order_id = ?
    `).run(identifier, identifier);

    return result.changes > 0;
  } catch (err) {
    console.error('Gagal menghapus transaksi dari SQLite:', err);
    return false;
  }
}

/**
 * Menghitung ringkasan statistik transaksi via SQL agregasi
 */
export function getTransactionSummary(): TransactionSummary {
  try {
    const nowMs = Date.now();
    const sevenDaysAgoIso = new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString();
    const fourteenDaysAgoIso = new Date(nowMs - 14 * 24 * 60 * 60 * 1000).toISOString();

    const row = db.prepare(`
      SELECT
        COUNT(*) as totalCount,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) as paidCount,
        COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) as pendingCount,
        COALESCE(SUM(CASE WHEN status = 'cancel' THEN 1 ELSE 0 END), 0) as cancelCount,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN (CASE WHEN nominal > 0 THEN nominal ELSE total END) ELSE 0 END), 0) as totalRevenue,
        COALESCE(SUM(CASE WHEN status = 'paid' THEN COALESCE(profit, 0) ELSE 0 END), 0) as totalProfit,
        COALESCE(SUM(CASE WHEN status = 'paid' AND COALESCE(NULLIF(updated_at, ''), created_at) >= ? THEN (CASE WHEN nominal > 0 THEN nominal ELSE total END) ELSE 0 END), 0) as revenue7d,
        COALESCE(SUM(CASE WHEN status = 'paid' AND COALESCE(NULLIF(updated_at, ''), created_at) >= ? AND COALESCE(NULLIF(updated_at, ''), created_at) < ? THEN (CASE WHEN nominal > 0 THEN nominal ELSE total END) ELSE 0 END), 0) as prevRevenue7d,
        COALESCE(SUM(CASE WHEN status = 'paid' AND COALESCE(NULLIF(updated_at, ''), created_at) >= ? THEN COALESCE(profit, 0) ELSE 0 END), 0) as profit7d,
        COALESCE(SUM(CASE WHEN status = 'paid' AND COALESCE(NULLIF(updated_at, ''), created_at) >= ? THEN 1 ELSE 0 END), 0) as paidCount7d
      FROM transactions
    `).get(
      sevenDaysAgoIso,
      fourteenDaysAgoIso,
      sevenDaysAgoIso,
      sevenDaysAgoIso,
      sevenDaysAgoIso
    ) as any;

    const revenue7d = Number(row?.revenue7d || 0);
    const prevRevenue7d = Number(row?.prevRevenue7d || 0);
    const profit7d = Number(row?.profit7d || 0);
    const revenueChangePercent =
      prevRevenue7d > 0
        ? Math.round(((revenue7d - prevRevenue7d) / prevRevenue7d) * 1000) / 10
        : revenue7d > 0
        ? 100
        : 0;
    const margin7dPercent =
      revenue7d > 0 ? Math.round((profit7d / revenue7d) * 1000) / 10 : 0;

    return {
      totalCount: Number(row?.totalCount || 0),
      paidCount: Number(row?.paidCount || 0),
      pendingCount: Number(row?.pendingCount || 0),
      cancelCount: Number(row?.cancelCount || 0),
      totalRevenue: Number(row?.totalRevenue || 0),
      totalProfit: Number(row?.totalProfit || 0),
      revenue7d,
      prevRevenue7d,
      revenueChangePercent,
      profit7d,
      paidCount7d: Number(row?.paidCount7d || 0),
      margin7dPercent,
    };
  } catch (err) {
    console.error('Gagal menghitung ringkasan transaksi dari SQLite:', err);
    return {
      totalCount: 0,
      paidCount: 0,
      pendingCount: 0,
      cancelCount: 0,
      totalRevenue: 0,
      totalProfit: 0,
      revenue7d: 0,
      prevRevenue7d: 0,
      revenueChangePercent: 0,
      profit7d: 0,
      paidCount7d: 0,
      margin7dPercent: 0,
    };
  }
}
