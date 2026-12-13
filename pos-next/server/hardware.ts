import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from './db.js';
import { actorFor } from './register.js';
import { BusinessError, checkStore, id, mutate, parse, reasonText, requireSupervisor } from './http.js';
import { openShift } from './order-store.js';

export async function recordHardwareEvent(
  client: PoolClient,
  input: {
    storeId: string;
    registerId: string;
    staffId: string;
    kind: 'DRAWER_OPEN' | 'PRINT_LAB' | 'SCANNER_LAB';
    sourceRef?: string | null;
    note?: string | null;
  },
) {
  const eventId = randomUUID();
  await client.query(
    `INSERT INTO hardware_events(id,store_id,register_id,staff_id,kind,source_ref,note)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [eventId, input.storeId, input.registerId, input.staffId, input.kind, input.sourceRef ?? null, input.note ?? null],
  );
  return eventId;
}

export function hardwareRoutes(api: FastifyInstance) {
  api.post('/stores/:storeId/hardware/drawer-open', async (request, reply) => {
    const actor = await actorFor(request);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      shiftId: id,
      reason: reasonText,
    }), request.body);
    return mutate(request, reply, actor, 'drawer-open', { storeId, ...body }, async client => {
      await openShift(client, actor, body.shiftId);
      const eventId = await recordHardwareEvent(client, {
        storeId, registerId: actor.registerId, staffId: actor.staffId,
        kind: 'DRAWER_OPEN', note: body.reason,
      });
      return { eventId, kind: 'DRAWER_OPEN', registerId: actor.registerId, reason: body.reason };
    });
  });

  api.post('/stores/:storeId/hardware/scan-events', async (request, reply) => {
    const actor = await actorFor(request);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      code: z.string().trim().min(1).max(120),
      skuId: id.optional(),
      note: z.string().trim().max(120).optional(),
    }), request.body);
    return mutate(request, reply, actor, 'scanner-lab', { storeId, ...body }, async client => {
      const eventId = await recordHardwareEvent(client, {
        storeId, registerId: actor.registerId, staffId: actor.staffId,
        kind: 'SCANNER_LAB',
        sourceRef: body.skuId ?? body.code,
        note: body.note ?? `扫码 ${body.code}`,
      });
      return { eventId, kind: 'SCANNER_LAB', code: body.code, skuId: body.skuId ?? null };
    });
  });

  api.get('/stores/:storeId/hardware/checks', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const { rows } = await pool.query(
      `SELECT id AS "checkId", register_id AS "registerId", device, result, note,
              staff_id AS "staffId", created_at AS "createdAt"
         FROM hardware_checks WHERE store_id=$1
         ORDER BY created_at DESC, id LIMIT 40`,
      [storeId],
    );
    const { rows: events } = await pool.query(
      `SELECT id AS "eventId", register_id AS "registerId", kind, source_ref AS "sourceRef",
              note, staff_id AS "staffId", created_at AS "createdAt"
         FROM hardware_events WHERE store_id=$1
         ORDER BY created_at DESC, id LIMIT 40`,
      [storeId],
    );
    return {
      items: rows,
      events,
      note: '本机硬件验收登记，不代表真实外设已通过签字验收。',
    };
  });

  api.post('/stores/:storeId/hardware/checks', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      registerId: id,
      device: z.enum(['SCANNER', 'PRINTER', 'DRAWER']),
      result: z.enum(['PASS', 'FAIL', 'SKIP']),
      note: reasonText,
    }), request.body);
    return mutate(request, reply, actor, 'hardware-check', { storeId, ...body }, async client => {
      const register = await client.query(
        'SELECT id FROM registers WHERE id=$1 AND store_id=$2',
        [body.registerId, storeId],
      );
      if (!register.rowCount) throw new BusinessError(422, 'REGISTER_NOT_FOUND', '终端不属于本店');
      const checkId = randomUUID();
      await client.query(
        `INSERT INTO hardware_checks(id,store_id,register_id,device,result,note,staff_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [checkId, storeId, body.registerId, body.device, body.result, body.note, actor.staffId],
      );
      if (body.device === 'DRAWER' && body.result === 'PASS') {
        await recordHardwareEvent(client, {
          storeId, registerId: body.registerId, staffId: actor.staffId,
          kind: 'DRAWER_OPEN', sourceRef: checkId, note: '硬件验收弹匣测试',
        });
      }
      if (body.device === 'PRINTER' && body.result === 'PASS') {
        await recordHardwareEvent(client, {
          storeId, registerId: body.registerId, staffId: actor.staffId,
          kind: 'PRINT_LAB', sourceRef: checkId, note: body.note,
        });
      }
      if (body.device === 'SCANNER' && body.result === 'PASS') {
        await recordHardwareEvent(client, {
          storeId, registerId: body.registerId, staffId: actor.staffId,
          kind: 'SCANNER_LAB', sourceRef: checkId, note: body.note,
        });
      }
      return { checkId, ...body };
    });
  });
}
