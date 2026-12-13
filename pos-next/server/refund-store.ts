import type { PoolClient } from 'pg';
import { BusinessError, decimalQuantity, type Actor } from './http.js';

type Reader = Pick<PoolClient, 'query'>;

const refundSql = `SELECT r.*, p.id AS payment_id, p.original_payment_id, p.amount_minor,
    p.assigned_shift_id,p.assigned_register_id,d.id AS disbursement_id, d.payout_shift_id,
    d.register_id AS payout_register_id, d.business_date::text AS payout_date,d.confirmed_at,
    op.method AS original_payment_method, op.wallet_id AS original_wallet_id
    FROM refunds r JOIN orders o ON o.id=r.order_id JOIN refund_payments p ON p.refund_id=r.id
    JOIN payments op ON op.id=p.original_payment_id
    LEFT JOIN refund_cash_disbursements d ON d.refund_payment_id=p.id
    WHERE r.id=$1 AND o.store_id=$2`;

export async function refundRecord(client: Reader, actor: Actor, refundId: string) {
  const { rows: [refund] } = await client.query(refundSql, [refundId, actor.storeId]);
  if (!refund) throw new BusinessError(404, 'REFUND_NOT_FOUND', '未找到退款');
  return refund;
}

export async function lockRefund(client: PoolClient, actor: Actor, refundId: string) {
  const { rows: [order] } = await client.query(
    `SELECT o.id FROM orders o JOIN refunds r ON r.order_id=o.id
      WHERE r.id=$1 AND o.store_id=$2 FOR UPDATE OF o`, [refundId, actor.storeId],
  );
  if (!order) throw new BusinessError(404, 'REFUND_NOT_FOUND', '未找到退款');
  return refundRecord(client, actor, refundId);
}

export async function refundDetail(client: Reader, actor: Actor, refundId: string) {
  const { rows: [row] } = await client.query(
    `SELECT refund.*, (
        SELECT jsonb_agg(jsonb_build_object(
          'refundLineId', l.id, 'orderLineId', l.order_line_id,
          'name', ol.product_name, 'spec',ol.spec,'skuId',ol.sku_id,
          'quantityMilli',l.quantity::text,'amountMinor',l.amount_minor::text,
          'receivedMilli', COALESCE((SELECT sum(rr.quantity) FROM return_receipts rr WHERE rr.refund_line_id=l.id),0)::text
        ) ORDER BY l.order_line_id)
        FROM refund_lines l JOIN order_lines ol ON ol.id=l.order_line_id WHERE l.refund_id=refund.id
      ) AS lines
      FROM (${refundSql}) refund`, [refundId, actor.storeId],
  );
  if (!row) throw new BusinessError(404, 'REFUND_NOT_FOUND', '未找到退款');
  const reserved = ['PENDING_APPROVAL','PENDING_CASH_DISBURSEMENT'].includes(row.status);
  const settled = row.status === 'COMPLETED';
  return {
    refundId, orderId:row.order_id, refundStatus:row.status, version:row.version, reason:row.reason,
    refundPaymentId:row.payment_id, originalPaymentId:row.original_payment_id, amountMinor:row.amount_minor,
    originalPaymentMethod:row.original_payment_method,
    settlement: row.original_payment_method === 'WALLET' ? 'WALLET'
      : ['WECHAT','ALIPAY'].includes(row.original_payment_method) ? 'CHANNEL' : 'CASH',
    refundReservedMinor:reserved ? row.amount_minor : '0',
    refundedMinor:settled ? row.amount_minor : '0',
    assignedRegisterId:row.assigned_register_id, assignedShiftId:row.assigned_shift_id,
    cashDisbursementId:row.disbursement_id, payoutShiftId:row.payout_shift_id, businessDate:row.payout_date,
    confirmedAt:row.confirmed_at ?? (settled && row.original_payment_method !== 'CASH' ? row.created_at : null),
    lines: row.lines.map(({ quantityMilli, receivedMilli, ...line }: Record<string, string>) => ({
      ...line, quantity:decimalQuantity(quantityMilli), receivedQty:decimalQuantity(receivedMilli),
      returnStatus: BigInt(receivedMilli) === BigInt(quantityMilli) ? 'RECEIVED' : 'PENDING',
    })),
  };
}
