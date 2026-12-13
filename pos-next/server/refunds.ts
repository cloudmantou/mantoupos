import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from './db.js';
import { BusinessError, decimalQuantity, id, milli, money, mutate, parse, quantity, reasonText, requireSupervisor } from './http.js';
import { actorFor } from './register.js';
import { lockRefund, refundDetail, refundRecord } from './refund-store.js';
import { lockShifts, type LockedShift } from './shifts.js';

const refundParams = z.object({ refundId:id });
const reason = reasonText;
const requestKey = z.string().min(1).max(160);
const requestLines = z.array(z.object({orderLineId:id,quantity})).min(1).max(80)
  .refine(lines => new Set(lines.map(line => line.orderLineId)).size === lines.length, '相同商品行须合并');

function conflict(code: string, message: string) {
  return new BusinessError(409, code, message);
}

async function returnResult(client: PoolClient, receiptId: string, stockPoolId: string) {
  const { rows: [row] } = await client.query(
    `SELECT rr.*,m.id AS movement_id, (SELECT sum(quantity) FROM return_receipts
      WHERE refund_line_id=rr.refund_line_id)::text AS cumulative
     FROM return_receipts rr LEFT JOIN inventory_movements m ON m.return_receipt_id=rr.id WHERE rr.id=$1`,
    [receiptId],
  );
  return {
    returnReceiptId:receiptId, returnReceiptRef:row.receipt_ref, refundLineId:row.refund_line_id,
    receivedQty:decimalQuantity(row.quantity), cumulativeReceivedQty:decimalQuantity(row.cumulative),
    restockedQty:row.movement_id ? decimalQuantity(row.quantity) : '0', disposition:row.disposition,
    stockPoolId, stockMovementId:row.movement_id,
  };
}

export function refundRoutes(api: FastifyInstance) {
  api.post('/orders/:orderId/refunds', async (request, reply) => {
    const actor = await actorFor(request);
    const { orderId } = parse(z.object({orderId:id}), request.params);
    const body = parse(z.object({lines:requestLines,reason}), request.body);
    const sortedLines = [...body.lines].sort((a,b) => a.orderLineId.localeCompare(b.orderLineId));
    return mutate(request, reply, actor, 'request-refund', {orderId, ...body, lines:sortedLines}, async client => {
      const { rows: [order] } = await client.query(
        'SELECT id,status FROM orders WHERE id=$1 AND store_id=$2 FOR UPDATE', [orderId, actor.storeId],
      );
      if (!order) throw new BusinessError(404, 'ORDER_NOT_FOUND', '未找到订单');
      if (order.status !== 'COMPLETED') throw conflict('ORDER_NOT_PAID', '仅已收款订单可以退款');
      const { rows: [payment] } = await client.query(
        `SELECT p.id,p.received_minor,
            COALESCE((SELECT sum(rp.amount_minor) FROM refund_payments rp JOIN refunds r ON r.id=rp.refund_id
              WHERE rp.original_payment_id=p.id AND r.status<>'REJECTED'),0)::text AS used
          FROM payments p WHERE p.order_id=$1`, [orderId],
      );
      if (!payment) throw conflict('PAYMENT_NOT_FOUND', '缺少原付款');
      const { rows } = await client.query(
        `SELECT ol.id,ol.quantity,ol.payable_minor,
            COALESCE(SUM(rl.quantity) FILTER (WHERE r.status<>'REJECTED'),0)::text AS used_qty,
            COALESCE(SUM(rl.amount_minor) FILTER (WHERE r.status<>'REJECTED'),0)::text AS used_amount
          FROM order_lines ol LEFT JOIN refund_lines rl ON rl.order_line_id=ol.id
          LEFT JOIN refunds r ON r.id=rl.refund_id
          WHERE ol.order_id=$1 AND ol.id=ANY($2::text[]) GROUP BY ol.id`,
        [orderId, sortedLines.map(line => line.orderLineId)],
      );
      const amounts = sortedLines.map(line => {
        const original = rows.find(row => row.id === line.orderLineId);
        if (!original) throw conflict('ORDER_LINE_MISMATCH', '退款商品行不属于原单');
        const units = milli(line.quantity);
        const sold = BigInt(original.quantity);
        const left = sold - BigInt(original.used_qty);
        if (units > left) throw conflict('REFUND_QUANTITY_EXCEEDED', '超过原商品行可退数量');
        const total = BigInt(original.payable_minor);
        const amountLeft = total - BigInt(original.used_amount);
        const prorated = (units * total + sold / 2n) / sold;
        const amount = units === left || prorated > amountLeft ? amountLeft : prorated;
        return { orderLineId:line.orderLineId, units, amount };
      });
      const total = amounts.reduce((sum,line) => sum + line.amount, 0n);
      if (total <= 0n || total > BigInt(payment.received_minor) - BigInt(payment.used)) {
        throw conflict('REFUND_AMOUNT_EXCEEDED', '退款须在原付款可退金额内');
      }
      const refundId = randomUUID();
      await client.query("INSERT INTO refunds(id,order_id,requested_by,reason,status) VALUES ($1,$2,$3,$4,'PENDING_APPROVAL')",
        [refundId, orderId, actor.staffId, body.reason]);
      for (const line of amounts) {
        await client.query('INSERT INTO refund_lines VALUES ($1,$2,$3,$4,$5)',
          [randomUUID(),refundId,line.orderLineId,line.units.toString(),line.amount.toString()]);
      }
      await client.query('INSERT INTO refund_payments(id,refund_id,original_payment_id,amount_minor) VALUES ($1,$2,$3,$4)',
        [randomUUID(),refundId,payment.id,total.toString()]);
      return refundDetail(client, actor, refundId);
    });
  });

  api.get('/refunds/:refundId', async request => {
    const actor = await actorFor(request);
    const { refundId } = parse(refundParams, request.params);
    return refundDetail(pool, actor, refundId);
  });

  api.post('/refunds/:refundId/decision', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { refundId } = parse(refundParams, request.params);
    const body = parse(z.object({
      action:z.enum(['APPROVE','REJECT','ASSIGN_CASH','UNASSIGN_CASH']), reason,
      assignedRegisterId:id.optional(), assignedShiftId:id.optional(), cashNotDelivered:z.boolean().optional(),
    }), request.body);
    const initial = await refundRecord(pool, actor, refundId);
    return mutate(request, reply, actor, 'refund-decision', {refundId, ...body}, async client => {
      const { rows:[sessionShift] } = await client.query(
        'SELECT id FROM shifts WHERE register_id=$1 AND store_id=$2 AND closed_at IS NULL', [actor.registerId,actor.storeId],
      );
      const shifts = await lockShifts(client, actor.storeId,
        [initial.assigned_shift_id, body.assignedShiftId ?? null, sessionShift?.id ?? null]);
      const refund = await lockRefund(client, actor, refundId);
      const currentShift = shifts.get(sessionShift?.id);
      const auditShift = currentShift && !currentShift.closed_at ? currentShift.id : null;
      if (refund.assigned_shift_id !== initial.assigned_shift_id) {
        throw conflict('ASSIGNMENT_CHANGED', '退款分派已变化，请重新查询');
      }
      if (body.action === 'APPROVE' || body.action === 'REJECT') {
        if (refund.status !== 'PENDING_APPROVAL') throw conflict('REFUND_STATUS_CONFLICT', '只有待审批退款可审批');
        if (body.assignedRegisterId || body.assignedShiftId) throw conflict('ASSIGNMENT_INVALID', '请批准后单独分派');
        if (body.action === 'REJECT') {
          await client.query("UPDATE refunds SET status='REJECTED',version=version+1 WHERE id=$1", [refundId]);
        } else if (refund.original_payment_method === 'WALLET') {
          if (!refund.original_wallet_id) throw conflict('WALLET_REFUND_MISSING', '原钱包付款缺少钱包引用');
          const { rows: [credited] } = await client.query(
            `UPDATE member_wallets SET balance_minor=balance_minor+$2, version=version+1
              WHERE id=$1 RETURNING balance_minor`,
            [refund.original_wallet_id, refund.amount_minor],
          );
          if (!credited) throw conflict('WALLET_REFUND_FAILED', '钱包退回失败');
          await client.query(
            `INSERT INTO wallet_entries(id,wallet_id,store_id,kind,amount_minor,balance_after_minor,source_ref)
             VALUES ($1,$2,$3,'REFUND',$4,$5,$6)`,
            [randomUUID(), refund.original_wallet_id, actor.storeId, refund.amount_minor, credited.balance_minor, refundId],
          );
          await client.query("UPDATE refunds SET status='COMPLETED',version=version+1 WHERE id=$1", [refundId]);
        } else if (['WECHAT', 'ALIPAY'].includes(refund.original_payment_method)) {
          // Lab channel refund: mark completed without live provider call or cash drawer payout.
          await client.query("UPDATE refunds SET status='COMPLETED',version=version+1 WHERE id=$1", [refundId]);
        } else {
          await client.query("UPDATE refunds SET status='PENDING_CASH_DISBURSEMENT',version=version+1 WHERE id=$1", [refundId]);
        }
      } else {
        if (refund.original_payment_method !== 'CASH') {
          throw conflict('NON_CASH_REFUND_NO_ASSIGN', '非现金退款无需现金分派');
        }
        if (refund.status !== 'PENDING_CASH_DISBURSEMENT') throw conflict('REFUND_STATUS_CONFLICT', '只有待付现退款可分派');
        if (refund.assigned_shift_id && (body.action === 'UNASSIGN_CASH' || refund.assigned_shift_id !== body.assignedShiftId)
            && body.cashNotDelivered !== true) {
          throw conflict('CASH_STATUS_UNKNOWN', '请先核清交付结果，并确认尚未交付现金');
        }
        if (body.action === 'ASSIGN_CASH') {
          const target = shifts.get(body.assignedShiftId ?? '');
          if (!target || target.closed_at || target.register_id !== body.assignedRegisterId) {
            throw conflict('ASSIGNMENT_SHIFT_NOT_OPEN', '目标终端和开放班次不匹配');
          }
          await client.query('UPDATE refund_payments SET assigned_shift_id=$2,assigned_register_id=$3 WHERE id=$1',
            [refund.payment_id, target.id, target.register_id]);
        } else {
          await client.query('UPDATE refund_payments SET assigned_shift_id=NULL,assigned_register_id=NULL WHERE id=$1', [refund.payment_id]);
        }
        await client.query('UPDATE refunds SET version=version+1 WHERE id=$1', [refundId]);
      }
      await client.query(
        `INSERT INTO refund_decisions(id,refund_id,staff_id,register_id,shift_id,assigned_shift_id,action,reason,cash_not_delivered)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [randomUUID(),refundId,actor.staffId,actor.registerId,auditShift,body.assignedShiftId ?? refund.assigned_shift_id,
          body.action,body.reason,body.cashNotDelivered ?? false],
      );
      return refundDetail(client, actor, refundId);
    });
  });

  api.post('/refunds/:refundId/cash-disbursements', async (request, reply) => {
    const actor = await actorFor(request);
    const { refundId } = parse(refundParams, request.params);
    const body = parse(z.object({refundPaymentId:id,expectedShiftId:id,deliveredAmountMinor:money}), request.body);
    let refund: Awaited<ReturnType<typeof lockRefund>>;
    let shift: LockedShift | undefined;
    return mutate(request, reply, actor, 'cash-disbursement', {refundId, ...body}, async client => {
      if (refund.payment_id !== body.refundPaymentId || refund.amount_minor !== body.deliveredAmountMinor) {
        throw conflict('DISBURSEMENT_MISMATCH', '交付金额或退款分摊与原记录不符');
      }
      if (refund.disbursement_id) {
        if (refund.payout_shift_id !== body.expectedShiftId) throw conflict('PAYOUT_SHIFT_MISMATCH', '请使用原付现班次');
      } else {
        if (refund.status !== 'PENDING_CASH_DISBURSEMENT' || refund.assigned_shift_id !== body.expectedShiftId) {
          throw conflict('PAYOUT_SHIFT_MISMATCH', '退款尚未批准分派至该班次');
        }
        if (!shift || shift.closed_at || shift.register_id !== actor.registerId) {
          throw conflict('SHIFT_NOT_OPEN', '实际付现班次必须开放');
        }
        await client.query(
          `INSERT INTO refund_cash_disbursements(id,refund_payment_id,payout_shift_id,register_id,staff_id,
              amount_minor,business_date,request_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(),refund.payment_id,shift.id,actor.registerId,actor.staffId,
            refund.amount_minor,shift.date_text,parse(requestKey,request.headers['idempotency-key'])],
        );
        await client.query("UPDATE refunds SET status='COMPLETED',version=version+1 WHERE id=$1",[refundId]);
      }
      const detail = await refundDetail(client, actor, refundId);
      return {
        refundId, refundPaymentId:detail.refundPaymentId, cashDisbursementId:detail.cashDisbursementId,
        status:'DISBURSED', refundStatus:detail.refundStatus, amountMinor:detail.amountMinor,
        refundedMinor:detail.refundedMinor, payoutShiftId:detail.payoutShiftId,
        businessDate:detail.businessDate, confirmedAt:detail.confirmedAt,
      };
    }, {
      authorize:async client => {
        const shifts = await lockShifts(client, actor.storeId, [body.expectedShiftId]);
        shift = shifts.get(body.expectedShiftId);
        refund = await lockRefund(client, actor, refundId);
        const registerId = refund.payout_register_id ?? refund.assigned_register_id;
        if (registerId && registerId !== actor.registerId) {
          throw new BusinessError(403,'PAYOUT_REGISTER_FORBIDDEN','请在指定付现终端确认');
        }
      },
    });
  });

  api.post('/refunds/:refundId/returns', async (request, reply) => {
    const actor = await actorFor(request);
    const { refundId } = parse(refundParams, request.params);
    const body = parse(z.object({refundLineId:id,returnReceiptRef:id,receivedQty:quantity,
      disposition:z.enum(['SELLABLE','DAMAGED']),note:reason.optional()}), request.body);
    if (body.disposition === 'DAMAGED' && !body.note) {
      throw new BusinessError(422,'DAMAGE_NOTE_REQUIRED','损坏签收须填写说明');
    }
    const units = milli(body.receivedQty);
    return mutate(request, reply, actor, 'return-receipt', {...body,receivedQty:units.toString(),refundId}, async client => {
      const refund = await lockRefund(client, actor, refundId);
      if (refund.status !== 'COMPLETED') throw conflict('REFUND_NOT_DISBURSED', '退款完成后才可签收回库');
      const { rows:[line] } = await client.query(
        `SELECT l.quantity,ol.id AS order_line_id,ol.pool_id,ol.sku_id,
          COALESCE((SELECT sum(quantity) FROM return_receipts WHERE refund_line_id=l.id),0)::text AS received
          FROM refund_lines l JOIN order_lines ol ON ol.id=l.order_line_id WHERE l.id=$1 AND l.refund_id=$2`,
        [body.refundLineId,refundId],
      );
      if (!line) throw conflict('REFUND_LINE_MISMATCH','签收商品行不属于此退款');
      const { rows:[existing] } = await client.query(
        'SELECT * FROM return_receipts WHERE refund_line_id=$1 AND receipt_ref=$2',[body.refundLineId,body.returnReceiptRef],
      );
      if (existing) {
        if (BigInt(existing.quantity) !== units || existing.disposition !== body.disposition || existing.note !== (body.note ?? null)) {
          throw conflict('RETURN_RECEIPT_CONFLICT','同一签收引用的数量或处置不一致');
        }
        return returnResult(client, existing.id, line.pool_id);
      }
      if (units + BigInt(line.received) > BigInt(line.quantity)) {
        throw conflict('RETURN_QUANTITY_EXCEEDED','超过退款行可签收数量');
      }
      const receiptId = randomUUID();
      await client.query(
        `INSERT INTO return_receipts(id,refund_line_id,receipt_ref,quantity,disposition,note,staff_id,register_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [receiptId,body.refundLineId,body.returnReceiptRef,units.toString(),body.disposition,body.note ?? null,actor.staffId,actor.registerId],
      );
      if (body.disposition === 'SELLABLE') {
        await client.query('UPDATE inventory SET on_hand=on_hand+$3 WHERE pool_id=$1 AND sku_id=$2',
          [line.pool_id,line.sku_id,units.toString()]);
        await client.query(
          'INSERT INTO inventory_movements(id,pool_id,sku_id,order_id,line_id,delta,return_receipt_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
          [randomUUID(),line.pool_id,line.sku_id,refund.order_id,line.order_line_id,units.toString(),receiptId],
        );
      }
      return returnResult(client, receiptId, line.pool_id);
    });
  });
}
