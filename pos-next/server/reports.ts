import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from './db.js';
import { actorFor } from './register.js';
import { BusinessError, checkStore, decimalQuantity, id, mutate, parse, requireSupervisor } from './http.js';

export function reportRoutes(api: FastifyInstance) {
  api.get('/reports/daily-reconciliation', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const query = parse(z.object({
      storeId: id,
      businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }), request.query);
    checkStore(actor, query.storeId);
    const date = query.businessDate ?? (await pool.query(
      `SELECT COALESCE(
          (SELECT business_date::text FROM shifts WHERE store_id=$1 ORDER BY business_date DESC, opened_at DESC LIMIT 1),
          (SELECT to_char(now() AT TIME ZONE zone,'YYYY-MM-DD') FROM stores WHERE id=$1)
        ) AS d`,
      [query.storeId],
    )).rows[0].d;
    const { rows: [cash] } = await pool.query(
      `SELECT (COALESCE(sum(p.received_minor) FILTER (WHERE p.method='CASH'),0)
               + COALESCE((SELECT sum(t.amount_minor) FROM wallet_topups t JOIN shifts ts ON ts.id=t.shift_id
                            WHERE ts.store_id=$1 AND ts.business_date=$2::date),0))::text AS "cashReceivedMinor",
              COALESCE(sum(p.received_minor) FILTER (WHERE p.method='WALLET'),0)::text AS "walletReceivedMinor",
              COALESCE(sum(p.received_minor) FILTER (WHERE p.method IN ('WECHAT','ALIPAY')),0)::text AS "channelReceivedMinor",
              COALESCE((SELECT sum(t.amount_minor) FROM wallet_topups t JOIN shifts ts ON ts.id=t.shift_id
                         WHERE ts.store_id=$1 AND ts.business_date=$2::date),0)::text AS "walletTopupCashMinor",
              COALESCE((SELECT sum(d.amount_minor) FROM refund_cash_disbursements d
                         JOIN shifts s ON s.id=d.payout_shift_id
                        WHERE s.store_id=$1 AND d.business_date=$2::date),0)::text AS "cashRefundedMinor",
              count(DISTINCT p.order_id)::int AS "paidOrderCount"
         FROM payments p JOIN shifts s ON s.id=p.shift_id
        WHERE s.store_id=$1 AND s.business_date=$2::date`,
      [query.storeId, date],
    );
    const { rows: shifts } = await pool.query(
      `SELECT sh.id AS "shiftId", sh.register_id AS "registerId", sh.opening_cash::text AS "openingCashMinor",
              sh.closed_at IS NULL AS open,
              (COALESCE((SELECT sum(received_minor) FROM payments p WHERE p.shift_id=sh.id AND p.method='CASH'),0)
               + COALESCE((SELECT sum(amount_minor) FROM wallet_topups t WHERE t.shift_id=sh.id),0))::text AS "cashReceivedMinor",
              COALESCE((SELECT sum(amount_minor) FROM refund_cash_disbursements d WHERE d.payout_shift_id=sh.id),0)::text AS "cashRefundedMinor",
              sc.summary
         FROM shifts sh LEFT JOIN shift_closures sc ON sc.shift_id=sh.id
        WHERE sh.store_id=$1 AND sh.business_date=$2::date
        ORDER BY sh.opened_at, sh.id`,
      [query.storeId, date],
    );
    const { rows: pending } = await pool.query(
      `SELECT r.id AS "refundId", o.id AS "orderId", 'POS-'||o.number AS "orderNo", rp.amount_minor::text AS "amountMinor",
              rp.assigned_register_id AS "assignedRegisterId"
         FROM refunds r JOIN refund_payments rp ON rp.refund_id=r.id JOIN orders o ON o.id=r.order_id
        WHERE o.store_id=$1 AND r.status='PENDING_CASH_DISBURSEMENT'
        ORDER BY r.created_at`,
      [query.storeId],
    );
    const received = BigInt(cash.cashReceivedMinor);
    const refunded = BigInt(cash.cashRefundedMinor);
    return {
      storeId: query.storeId,
      businessDate: date,
      cashReceivedMinor: cash.cashReceivedMinor,
      walletReceivedMinor: cash.walletReceivedMinor,
      channelReceivedMinor: cash.channelReceivedMinor,
      walletTopupCashMinor: cash.walletTopupCashMinor,
      cashRefundedMinor: cash.cashRefundedMinor,
      netCashMinor: (received - refunded).toString(),
      paidOrderCount: cash.paidOrderCount,
      pendingRefunds: pending,
      shifts: shifts.map(shift => ({
        ...shift,
        expectedCashMinor: (BigInt(shift.openingCashMinor) + BigInt(shift.cashReceivedMinor) - BigInt(shift.cashRefundedMinor)).toString(),
      })),
    };
  });

  api.get('/reports/inventory-daily', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const query = parse(z.object({
      storeId: id,
      poolId: id.default('POOL-01'),
      businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    }), request.query);
    checkStore(actor, query.storeId);
    const stockPool = await pool.query(
      'SELECT id FROM stock_pools WHERE id=$1 AND store_id=$2',
      [query.poolId, query.storeId],
    );
    if (!stockPool.rowCount) throw new BusinessError(403, 'POOL_FORBIDDEN', '当前终端无权访问此库存池');
    const date = query.businessDate ?? (await pool.query(
      `SELECT to_char(now() AT TIME ZONE zone,'YYYY-MM-DD') AS d FROM stores WHERE id=$1`,
      [query.storeId],
    )).rows[0].d;
    const { rows } = await pool.query(
      `WITH day_move AS (
         SELECT m.sku_id,
                COALESCE(sum(m.delta) FILTER (WHERE m.purchase_receipt_line_id IS NOT NULL),0) AS purchase_milli,
                COALESCE(sum(pl.line_cost_minor) FILTER (WHERE m.purchase_receipt_line_id IS NOT NULL),0) AS purchase_cost,
                COALESCE(sum(-m.delta) FILTER (
                  WHERE m.purchase_receipt_line_id IS NULL AND m.return_receipt_id IS NULL AND m.adjustment_id IS NULL
                ),0) AS sale_milli,
                COALESCE(sum(m.cogs_minor) FILTER (
                  WHERE m.purchase_receipt_line_id IS NULL AND m.return_receipt_id IS NULL AND m.adjustment_id IS NULL
                ),0) AS sale_cogs,
                COALESCE(sum(m.delta) FILTER (WHERE m.return_receipt_id IS NOT NULL),0) AS return_milli,
                COALESCE(sum(m.delta) FILTER (WHERE m.adjustment_id IS NOT NULL),0) AS adjust_milli
           FROM inventory_movements m
           JOIN stock_pools sp ON sp.id=m.pool_id AND sp.store_id=$1
           JOIN stores st ON st.id=sp.store_id
           LEFT JOIN purchase_receipt_lines pl ON pl.id=m.purchase_receipt_line_id
          WHERE m.pool_id=$2
            AND (m.created_at AT TIME ZONE st.zone)::date = $3::date
          GROUP BY m.sku_id
       )
       SELECT i.sku_id AS "skuId", p.name, s.spec,
              i.on_hand AS "closingMilli", i.avg_cost_minor::text AS "avgCostMinor",
              COALESCE(d.purchase_milli,0) AS "purchaseMilli",
              COALESCE(d.purchase_cost,0)::text AS "purchaseCostMinor",
              COALESCE(d.sale_milli,0) AS "saleMilli",
              COALESCE(d.sale_cogs,0)::text AS "saleCogsMinor",
              COALESCE(d.return_milli,0) AS "returnMilli",
              COALESCE(d.adjust_milli,0) AS "adjustMilli"
         FROM inventory i
         JOIN skus s ON s.id=i.sku_id
         JOIN products p ON p.id=s.product_id
         LEFT JOIN day_move d ON d.sku_id=i.sku_id
        WHERE i.pool_id=$2
        ORDER BY p.id, s.id`,
      [query.storeId, query.poolId, date],
    );
    const items = rows.map(row => {
      const closing = BigInt(row.closingMilli);
      const purchase = BigInt(row.purchaseMilli);
      const sale = BigInt(row.saleMilli);
      const ret = BigInt(row.returnMilli);
      const adjust = BigInt(row.adjustMilli);
      const opening = closing - purchase + sale - ret - adjust;
      const avg = BigInt(row.avgCostMinor);
      return {
        skuId: row.skuId,
        name: row.name,
        spec: row.spec,
        openingQty: decimalQuantity(opening),
        purchaseQty: decimalQuantity(purchase),
        purchaseCostMinor: row.purchaseCostMinor,
        saleQty: decimalQuantity(sale),
        saleCogsMinor: row.saleCogsMinor,
        returnQty: decimalQuantity(ret),
        adjustQty: decimalQuantity(adjust),
        closingQty: decimalQuantity(closing),
        avgCostMinor: row.avgCostMinor,
        closingValueMinor: ((closing * avg) / 1000n).toString(),
      };
    }).filter(item =>
      item.openingQty !== '0' || item.purchaseQty !== '0' || item.saleQty !== '0'
      || item.returnQty !== '0' || item.adjustQty !== '0' || item.closingQty !== '0',
    );
    const totals = items.reduce((acc, item) => ({
      purchaseCostMinor: (BigInt(acc.purchaseCostMinor) + BigInt(item.purchaseCostMinor)).toString(),
      saleCogsMinor: (BigInt(acc.saleCogsMinor) + BigInt(item.saleCogsMinor)).toString(),
      closingValueMinor: (BigInt(acc.closingValueMinor) + BigInt(item.closingValueMinor)).toString(),
    }), { purchaseCostMinor: '0', saleCogsMinor: '0', closingValueMinor: '0' });
    return {
      storeId: query.storeId,
      stockPoolId: query.poolId,
      businessDate: date,
      totals,
      items,
    };
  });

  api.get('/admin/legacy-exceptions', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const query = parse(z.object({ status: z.enum(['OPEN', 'REVIEWED']).optional() }), request.query);
    const { rows } = await pool.query(
      `SELECT id AS "exceptionId", kind, source_ref AS "sourceRef", summary, status, evidence
         FROM legacy_exceptions WHERE ($1::text IS NULL OR status=$1) ORDER BY id`,
      [query.status ?? null],
    );
    return { items: rows };
  });

  api.post('/admin/legacy-exceptions/:exceptionId/review', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { exceptionId } = parse(z.object({ exceptionId: id }), request.params);
    const body = parse(z.object({
      note: z.string().trim().min(1).max(200).optional(),
    }), request.body ?? {});
    return mutate(request, reply, actor, 'review-exception', { exceptionId, note: body.note ?? null }, async client => {
      const { rows: [row] } = await client.query(
        'SELECT id, status FROM legacy_exceptions WHERE id=$1 FOR UPDATE',
        [exceptionId],
      );
      if (!row) throw new BusinessError(404, 'EXCEPTION_NOT_FOUND', '未找到差异记录');
      if (row.status === 'REVIEWED') {
        return { exceptionId, status: 'REVIEWED', alreadyReviewed: true };
      }
      await client.query(
        `UPDATE legacy_exceptions
            SET status='REVIEWED',
                evidence = evidence || jsonb_build_object(
                  'reviewedBy', $2::text,
                  'reviewedAt', now(),
                  'reviewNote', COALESCE($3::text, '')
                )
          WHERE id=$1`,
        [exceptionId, actor.staffId, body.note ?? null],
      );
      return { exceptionId, status: 'REVIEWED', alreadyReviewed: false };
    });
  });

  api.get('/stores/:storeId/dining-tables', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const { rows } = await pool.query(
      `SELECT t.id AS "tableId", t.name, t.seats, a.id AS "areaId", a.name AS "areaName"
         FROM dining_tables t JOIN dining_areas a ON a.id=t.area_id
        WHERE a.store_id=$1 ORDER BY a.id, t.id`,
      [storeId],
    );
    return { items: rows, note: '餐饮桌台仅保留历史模型，首版不开放开台结账。' };
  });
}
