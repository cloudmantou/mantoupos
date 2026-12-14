import type { PoolClient } from 'pg';
import { BusinessError, decimalQuantity, type Actor } from './http.js';

type Reader = Pick<PoolClient, 'query'>;

export async function openShift(client: PoolClient, actor: Actor, shiftId: string) {
  const result = await client.query(
    'SELECT id FROM shifts WHERE id=$1 AND store_id=$2 AND register_id=$3 AND closed_at IS NULL FOR UPDATE',
    [shiftId, actor.storeId, actor.registerId],
  );
  if (result.rowCount !== 1) throw new BusinessError(409, 'SHIFT_NOT_OPEN', '请在当前终端开班后操作');
}

export async function ownedOrder(client: Reader, actor: Actor, orderId: string, lock = false) {
  const { rows: [order] } = await client.query(
    'SELECT * FROM orders WHERE id=$1 AND store_id=$2' + (lock ? ' FOR UPDATE' : ''), [orderId, actor.storeId],
  );
  if (!order) throw new BusinessError(404, 'ORDER_NOT_FOUND', '未找到订单');
  if (order.register_id !== actor.registerId) throw new BusinessError(403, 'REGISTER_FORBIDDEN', '请在原收银终端操作');
  return order;
}

export async function orderDetail(client: Reader, storeId: string, orderId: string) {
  // A single statement keeps the returned status, lines, and payment on one read snapshot.
  const { rows: [row] } = await client.query(
    `SELECT o.*,
      p.id AS payment_id, p.method AS payment_method, p.wallet_id AS payment_wallet_id,
      p.channel_ref AS payment_channel_ref,
      p.tendered_minor, p.received_minor, p.change_minor,
      rs.id AS receipt_id, m.display_name AS member_name,
      COALESCE((SELECT sum(rp.amount_minor) FROM refunds r JOIN refund_payments rp ON rp.refund_id=r.id
        WHERE r.order_id=o.id AND r.status='COMPLETED'),0)::text AS refunded_minor,
      COALESCE((SELECT sum(rp.amount_minor) FROM refunds r JOIN refund_payments rp ON rp.refund_id=r.id
        WHERE r.order_id=o.id AND r.status IN ('PENDING_APPROVAL','PENDING_CASH_DISBURSEMENT')),0)::text AS refund_reserved_minor,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('refundId',r.id,'refundStatus',r.status,'amountMinor',rp.amount_minor::text)
        ORDER BY r.created_at,r.id) FROM refunds r JOIN refund_payments rp ON rp.refund_id=r.id WHERE r.order_id=o.id),'[]'::jsonb) AS refunds,
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'orderLineId', l.id, 'skuId', l.sku_id, 'stockPoolId', l.pool_id,
          'name', l.product_name, 'spec', l.spec, 'quantityMilli', l.quantity::text,
          'listPriceMinor', l.list_price_minor::text,
          'unitPriceMinor', l.unit_price_minor::text, 'linePayableMinor', l.payable_minor::text,
          'priceOverrideReason', l.price_override_reason,
          'priceOverrideBy', l.price_override_by,
          'reservationStatus', r.status
        ) ORDER BY l.sku_id)
        FROM order_lines l LEFT JOIN reservations r ON r.line_id=l.id WHERE l.order_id=o.id
      ), '[]'::jsonb) AS lines
    FROM orders o LEFT JOIN payments p ON p.order_id=o.id
    LEFT JOIN receipt_snapshots rs ON rs.order_id=o.id
    LEFT JOIN members m ON m.id=o.member_id
    WHERE o.id=$1 AND o.store_id=$2`, [orderId, storeId],
  );
  if (!row) throw new BusinessError(404, 'ORDER_NOT_FOUND', '未找到订单');
  const received = row.received_minor ?? '0';
  return {
    orderId: row.id as string, orderNo: 'POS-' + row.number, orderStatus: row.status as string,
    version: row.version as number, registerId: row.register_id as string, saleShiftId: row.shift_id as string,
    lines: row.lines.map(({ quantityMilli, ...line }: { quantityMilli: string; [k: string]: unknown }) => ({
      ...line, quantity: decimalQuantity(quantityMilli),
    })),
    subtotalMinor: (row.subtotal_minor ?? row.payable_minor) as string,
    discountMinor: (row.discount_minor ?? '0') as string,
    discountReason: row.discount_reason as string | null,
    discountBy: row.discount_by as string | null,
    payableMinor: row.payable_minor as string, receivedMinor: received as string,
    remainingMinor: (BigInt(row.payable_minor) - BigInt(received)).toString(),
    paymentId: row.payment_id as string | null,
    paymentMethod: (row.payment_method as string | null) ?? null,
    walletId: row.payment_wallet_id as string | null,
    channelRef: row.payment_channel_ref as string | null,
    tenderedMinor: row.tendered_minor as string | null, changeMinor: row.change_minor as string | null,
    receiptSnapshotId: row.receipt_id as string | null,
    refundedMinor: row.refunded_minor as string, refundReservedMinor: row.refund_reserved_minor as string,
    refundableMinor: (BigInt(received) - BigInt(row.refunded_minor) - BigInt(row.refund_reserved_minor)).toString(),
    refunds: row.refunds,
    memberId: row.member_id as string | null,
    memberName: row.member_name as string | null,
    heldAt: row.held_at as string | null,
  };
}

export function checkVersion(order: { version: number; status: string }, expectedVersion: number, status: string) {
  if (order.version !== expectedVersion || order.status !== status) {
    throw new BusinessError(409, 'ORDER_VERSION_CONFLICT', '订单状态已变化，请重新查询', {
      version: order.version, orderStatus: order.status,
    });
  }
}

export async function lockStock(client: PoolClient, orderId: string) {
  const { rows } = await client.query(
    `SELECT l.id AS line_id, l.pool_id, l.sku_id, l.quantity, i.on_hand, i.reserved,
            i.avg_cost_minor, s.price_minor, l.list_price_minor, l.unit_price_minor,
            l.price_override_reason, r.status AS reserve_status
       FROM order_lines l JOIN inventory i ON i.pool_id=l.pool_id AND i.sku_id=l.sku_id
       JOIN skus s ON s.id=l.sku_id LEFT JOIN reservations r ON r.line_id=l.id
       WHERE l.order_id=$1 ORDER BY i.pool_id,i.sku_id FOR UPDATE OF i`, [orderId],
  );
  return rows;
}
