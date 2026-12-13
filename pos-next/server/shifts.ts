import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from './db.js';
import { BusinessError, hash, id, money, mutate, parse, reasonText, type Actor } from './http.js';
import { actorFor } from './register.js';

type Reader = Pick<PoolClient, 'query'>;
export type LockedShift = { id:string; register_id:string; date_text:string; closed_at:Date | null };

export async function lockShifts(client: PoolClient, storeId: string, ids: (string | null)[]) {
  const { rows } = await client.query<LockedShift>(
    `SELECT id,register_id,closed_at,business_date::text AS date_text FROM shifts
      WHERE store_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR UPDATE`,
    [storeId, ids.filter(id => id !== null)],
  );
  return new Map(rows.map(row => [row.id, row]));
}

export async function shiftSummary(client: Reader, actor: Actor, shiftId: string) {
  const { rows: [row] } = await client.query(
    `SELECT sh.id,sh.register_id,sh.business_date::text AS business_date,sh.opening_cash,
            (COALESCE((SELECT sum(received_minor) FROM payments WHERE shift_id=sh.id AND method='CASH'),0)
             + COALESCE((SELECT sum(amount_minor) FROM wallet_topups WHERE shift_id=sh.id),0))::text AS received,
            (SELECT COALESCE(sum(amount_minor),0)::text FROM refund_cash_disbursements WHERE payout_shift_id=sh.id) AS refunded,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('orderId',o.id,'version',o.version) ORDER BY o.id)
              FROM orders o WHERE o.shift_id=sh.id AND o.status='PENDING_PAYMENT'
            ),'[]'::jsonb) AS pending_sales,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('refundId',r.id,'version',r.version,'amountMinor',p.amount_minor::text) ORDER BY r.id)
              FROM refund_payments p JOIN refunds r ON r.id=p.refund_id
              WHERE p.assigned_shift_id=sh.id AND r.status='PENDING_CASH_DISBURSEMENT'
            ),'[]'::jsonb) AS pending_refunds, sc.summary AS closure
     FROM shifts sh LEFT JOIN shift_closures sc ON sc.shift_id=sh.id
     WHERE sh.id=$1 AND sh.store_id=$2`, [shiftId, actor.storeId],
  );
  if (!row) throw new BusinessError(404, 'SHIFT_NOT_FOUND', '未找到班次');
  if (row.register_id !== actor.registerId && actor.role !== 'SUPERVISOR') {
    throw new BusinessError(403, 'SHIFT_FORBIDDEN', '此班次不属于当前终端');
  }
  if (row.closure) return row.closure;
  const values = {
    shiftId, registerId: row.register_id, businessDate: row.business_date, shiftStatus: 'OPEN',
    openingCashMinor: row.opening_cash, cashReceivedMinor: row.received, cashRefundedMinor: row.refunded,
    expectedCashMinor: (BigInt(row.opening_cash) + BigInt(row.received) - BigInt(row.refunded)).toString(),
    pendingSales: row.pending_sales, pendingRefunds: row.pending_refunds,
  };
  return { ...values, summaryVersion: hash(JSON.stringify(values)), countedCashMinor: null, differenceMinor: null };
}

export function shiftRoutes(api: FastifyInstance) {
  api.get('/shifts/:shiftId/summary', async request => {
    const actor = await actorFor(request);
    const { shiftId } = parse(z.object({ shiftId:id }), request.params);
    return shiftSummary(pool, actor, shiftId);
  });

  api.post('/shifts/:shiftId/close', async (request, reply) => {
    const actor = await actorFor(request);
    const { shiftId } = parse(z.object({ shiftId:id }), request.params);
    const body = parse(z.object({ expectedSummaryVersion:z.string().regex(/^[a-f0-9]{64}$/),
      countedCashMinor:money, differenceReason:reasonText.optional() }), request.body);
    return mutate(request, reply, actor, 'close-shift', { shiftId, ...body }, async client => {
      await lockShifts(client, actor.storeId, [shiftId]);
      const summary = await shiftSummary(client, actor, shiftId);
      if (summary.registerId !== actor.registerId) {
        throw new BusinessError(403, 'SHIFT_FORBIDDEN', '请在本终端执行关班');
      }
      if (summary.shiftStatus === 'CLOSED') {
        if (summary.summaryVersion === body.expectedSummaryVersion &&
            summary.countedCashMinor === body.countedCashMinor &&
            summary.differenceReason === (body.differenceReason ?? null)) return summary;
        throw new BusinessError(409, 'SHIFT_ALREADY_CLOSED', '该班次已关班，请查阅归档');
      }
      if (summary.pendingSales.length || summary.pendingRefunds.length) {
        throw new BusinessError(409, 'SHIFT_HAS_PENDING_CASH', '班次有待核对现金，请先处理', {
          pendingSales:summary.pendingSales, pendingRefunds:summary.pendingRefunds,
        });
      }
      if (summary.summaryVersion !== body.expectedSummaryVersion) {
        throw new BusinessError(409, 'SUMMARY_CHANGED', '账目已更新，请重新核对摘要');
      }
      const difference = BigInt(body.countedCashMinor) - BigInt(summary.expectedCashMinor);
      if (difference !== 0n && !body.differenceReason) {
        throw new BusinessError(422, 'DIFFERENCE_REASON_REQUIRED', '请填写实点差额说明');
      }
      const { rows: [shift] } = await client.query(
        'UPDATE shifts SET closed_at=now() WHERE id=$1 RETURNING closed_at', [shiftId],
      );
      const closure = {
        ...summary, shiftStatus:'CLOSED', shiftCloseId:randomUUID(), countedCashMinor:body.countedCashMinor,
        differenceMinor:difference.toString(), differenceReason:body.differenceReason ?? null,
        closedBy:actor.staffId, closedAt:shift.closed_at.toISOString(),
      };
      await client.query(
        'INSERT INTO shift_closures(id,shift_id,closed_by,summary,closed_at) VALUES ($1,$2,$3,$4,$5)',
        [closure.shiftCloseId, shiftId, actor.staffId, JSON.stringify(closure), shift.closed_at],
      );
      return closure;
    });
  });
}
