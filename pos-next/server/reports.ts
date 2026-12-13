import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from './db.js';
import { actorFor } from './register.js';
import { BusinessError, checkStore, id, mutate, parse, requireSupervisor } from './http.js';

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
