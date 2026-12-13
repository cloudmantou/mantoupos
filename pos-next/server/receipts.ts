import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from './db.js';
import { BusinessError, id, mutate, parse, reasonText, requireSupervisor } from './http.js';
import { actorFor } from './register.js';
import { recordHardwareEvent } from './hardware.js';

type Reader = Pick<PoolClient, 'query'>;
const orderParams = z.object({orderId:id});

const attemptFields = `a.id AS "printAttemptId",a.snapshot_id AS "receiptSnapshotId",1 AS "snapshotVersion",
  a.register_id AS "registerId",a.status,a.original_attempt_id AS "originalPrintAttemptId",a.reason,
  a.result_note AS "resultNote",a.requested_by AS "requestedBy",a.reported_by AS "reportedBy",
  a.created_at AS "createdAt",a.reported_at AS "reportedAt"`;

async function receipt(client: Reader, storeId: string, orderId: string, lock = false) {
  if (lock) {
    await client.query('SELECT id FROM orders WHERE id=$1 AND store_id=$2 FOR UPDATE',[orderId,storeId]);
  }
  const { rows:[row] } = await client.query(
    `SELECT o.id,rs.id AS snapshot_id,rs.content,p.confirmed_at,
      COALESCE((SELECT jsonb_agg(to_jsonb(attempt) ORDER BY attempt."createdAt",attempt."printAttemptId")
        FROM (SELECT ${attemptFields} FROM receipt_print_attempts a WHERE a.snapshot_id=rs.id) attempt),'[]'::jsonb) AS attempts
      FROM orders o LEFT JOIN receipt_snapshots rs ON rs.order_id=o.id
      LEFT JOIN payments p ON p.order_id=o.id WHERE o.id=$1 AND o.store_id=$2`, [orderId,storeId],
  );
  if (!row) throw new BusinessError(404,'ORDER_NOT_FOUND','未找到订单');
  if (!row.snapshot_id) throw new BusinessError(409,'RECEIPT_NOT_READY','该订单尚未生成成交小票');
  return { receiptSnapshotId:row.snapshot_id,snapshotVersion:1,content:row.content,soldAt:row.confirmed_at,attempts:row.attempts };
}

async function printAttempt(client: Reader, attemptId: string) {
  const { rows:[row] } = await client.query('SELECT '+attemptFields+' FROM receipt_print_attempts a WHERE a.id=$1',[attemptId]);
  return row;
}

export function receiptRoutes(api: FastifyInstance) {
  api.get('/orders/:orderId/receipt',async request => {
    const actor = await actorFor(request);
    const { orderId } = parse(orderParams,request.params);
    return receipt(pool, actor.storeId, orderId);
  });

  api.post('/orders/:orderId/receipt/prints',async (request,reply) => {
    const actor = await actorFor(request);
    const { orderId } = parse(orderParams,request.params);
    return mutate(request,reply,actor,'receipt-initial',{orderId},async client => {
      const snapshot = await receipt(client, actor.storeId, orderId, true);
      const { rows:[initial] } = await client.query(
        'SELECT id FROM receipt_print_attempts WHERE snapshot_id=$1 AND original_attempt_id IS NULL',[snapshot.receiptSnapshotId],
      );
      if (initial) return printAttempt(client,initial.id);
      const attemptId = randomUUID();
      await client.query('INSERT INTO receipt_print_attempts(id,snapshot_id,register_id,requested_by) VALUES ($1,$2,$3,$4)',
        [attemptId,snapshot.receiptSnapshotId,actor.registerId,actor.staffId]);
      return printAttempt(client,attemptId);
    },{replay:(client,saved) => printAttempt(client,z.object({printAttemptId:id}).parse(saved).printAttemptId)});
  });

  api.post('/orders/:orderId/receipt/reprints',async (request,reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { orderId } = parse(orderParams,request.params);
    const body = parse(z.object({originalPrintAttemptId:id,reason:reasonText,outputChecked:z.boolean().optional()}),request.body);
    return mutate(request,reply,actor,'receipt-reprint',{orderId,...body},async client => {
      const snapshot = await receipt(client, actor.storeId, orderId,true);
      const { rows:[prior] } = await client.query(
        'SELECT id,status FROM receipt_print_attempts WHERE id=$1 AND snapshot_id=$2 FOR UPDATE',
        [body.originalPrintAttemptId,snapshot.receiptSnapshotId],
      );
      if (!prior) throw new BusinessError(409,'PRINT_ATTEMPT_MISMATCH','原打印任务不属于这张小票');
      if (prior.status === 'PENDING' || (prior.status === 'UNKNOWN' && body.outputChecked !== true)) {
        throw new BusinessError(409,'PRINT_RESULT_UNVERIFIED','请先核实该任务是否已经出纸');
      }
      const attemptId = randomUUID();
      await client.query(
        `INSERT INTO receipt_print_attempts(id,snapshot_id,register_id,requested_by,original_attempt_id,reason)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [attemptId,snapshot.receiptSnapshotId,actor.registerId,actor.staffId,prior.id,body.reason],
      );
      return printAttempt(client,attemptId);
    },{replay:(client,saved) => printAttempt(client,z.object({printAttemptId:id}).parse(saved).printAttemptId)});
  });

  api.post('/receipts/print-attempts/:attemptId/result',async (request,reply) => {
    const actor = await actorFor(request);
    const { attemptId } = parse(z.object({attemptId:id}),request.params);
    const body = parse(z.object({result:z.enum(['SUCCESS','FAILED','UNKNOWN']),reason:reasonText.optional()}),request.body);
    if (body.result !== 'SUCCESS' && !body.reason) throw new BusinessError(422,'PRINT_NOTE_REQUIRED','请填写打印结果说明');
    return mutate(request,reply,actor,'receipt-result',{attemptId,...body},async client => {
      const { rows:[attempt] } = await client.query(
        `SELECT a.* FROM receipt_print_attempts a JOIN receipt_snapshots rs ON a.snapshot_id=rs.id
          JOIN orders o ON o.id=rs.order_id WHERE a.id=$1 AND o.store_id=$2 FOR UPDATE OF a`, [attemptId,actor.storeId],
      );
      if (!attempt) throw new BusinessError(404,'PRINT_ATTEMPT_NOT_FOUND','未找到打印任务');
      if (attempt.register_id !== actor.registerId) throw new BusinessError(403,'PRINT_REGISTER_FORBIDDEN','请在原打印终端报告结果');
      if (attempt.status === body.result && attempt.result_note === (body.reason ?? null)) {
        return {...await printAttempt(client,attemptId),recorded:false};
      }
      if (attempt.status === 'SUCCESS' || attempt.status === 'FAILED' || attempt.status === body.result) {
        throw new BusinessError(409,'PRINT_RESULT_CONFLICT','已有不同的打印结果，请核查');
      }
      await client.query('UPDATE receipt_print_attempts SET status=$2,result_note=$3,reported_by=$4,reported_at=now() WHERE id=$1',
        [attemptId,body.result,body.reason ?? null,actor.staffId]);
      if (body.result === 'SUCCESS') {
        await recordHardwareEvent(client, {
          storeId: actor.storeId,
          registerId: actor.registerId,
          staffId: actor.staffId,
          kind: 'PRINT_LAB',
          sourceRef: attemptId,
          note: attempt.original_attempt_id ? '小票补打出纸确认' : '小票初打出纸确认',
        });
      }
      return {...await printAttempt(client,attemptId),recorded:true};
    });
  });
}
