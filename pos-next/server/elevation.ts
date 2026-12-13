import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { pool } from './db.js';
import { BusinessError, hash, id, parse, type Actor } from './http.js';
import { actorFor } from './register.js';

export const pricingScope = z.enum(['PRICE_OVERRIDE', 'ORDER_DISCOUNT']);
export type PricingScope = z.infer<typeof pricingScope>;

type Reader = Pick<PoolClient, 'query'>;

export async function resolvePricingAuthorizer(
  client: Reader,
  actor: Actor,
  elevationToken: string | undefined,
  needed: PricingScope[],
) {
  if (actor.role === 'SUPERVISOR') return actor.staffId;
  if (!elevationToken) {
    throw new BusinessError(403, 'SUPERVISOR_REQUIRED', '改价或优惠需要主管授权');
  }
  const { rows: [row] } = await client.query(
    `SELECT supervisor_staff_id, scopes, expires_at, register_id, cashier_staff_id, store_id
       FROM supervisor_elevations WHERE token_hash=$1`,
    [hash(elevationToken)],
  );
  if (!row) throw new BusinessError(403, 'ELEVATION_INVALID', '主管授权无效，请重新输入 PIN');
  if (row.store_id !== actor.storeId || row.register_id !== actor.registerId || row.cashier_staff_id !== actor.staffId) {
    throw new BusinessError(403, 'ELEVATION_FORBIDDEN', '主管授权不属于当前收银员或终端');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    throw new BusinessError(403, 'ELEVATION_EXPIRED', '主管授权已过期，请重新输入 PIN');
  }
  const scopes = new Set(row.scopes as string[]);
  for (const scope of needed) {
    if (!scopes.has(scope)) {
      throw new BusinessError(403, 'ELEVATION_SCOPE', '当前主管授权不包含此项操作');
    }
  }
  return row.supervisor_staff_id as string;
}

export function elevationRoutes(api: FastifyInstance) {
  api.post('/auth/supervisor-elevation', async request => {
    const actor = await actorFor(request);
    const body = parse(z.object({
      supervisorStaffId: id,
      pin: z.string().min(4).max(32),
      scopes: z.array(pricingScope).min(1).max(4),
      ttlSeconds: z.number().int().min(60).max(900).default(300),
    }), request.body);
    const scopes = [...new Set(body.scopes)];
    const { rows: [supervisor] } = await pool.query(
      `SELECT id, name, role, store_id, pin_salt, pin_hash, salt, password_hash
         FROM staff WHERE id=$1`,
      [body.supervisorStaffId],
    );
    const pinSalt = supervisor?.pin_salt ?? supervisor?.salt ?? '00000000000000000000000000000000';
    const pinHash = supervisor?.pin_hash ?? supervisor?.password_hash;
    const expected = pinHash ? Buffer.from(pinHash, 'hex') : Buffer.alloc(64);
    const supplied = scryptSync(body.pin, pinSalt, 64);
    if (!timingSafeEqual(supplied, expected) || !supervisor || supervisor.role !== 'SUPERVISOR'
      || supervisor.store_id !== actor.storeId) {
      throw new BusinessError(401, 'INVALID_SUPERVISOR_PIN', '主管工号或 PIN 不正确');
    }
    const token = randomBytes(32).toString('hex');
    const { rows: [saved] } = await pool.query(
      `INSERT INTO supervisor_elevations(token_hash,store_id,register_id,cashier_staff_id,supervisor_staff_id,scopes,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,now() + make_interval(secs => $7))
       RETURNING expires_at AS "expiresAt"`,
      [hash(token), actor.storeId, actor.registerId, actor.staffId, supervisor.id, scopes, body.ttlSeconds],
    );
    return {
      elevationToken: token,
      expiresAt: saved.expiresAt,
      supervisorStaffId: supervisor.id,
      supervisorName: supervisor.name,
      scopes,
      registerId: actor.registerId,
      cashierStaffId: actor.staffId,
    };
  });
}
