import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { transaction } from './db.js';

export type Actor = { staffId: string; staffName: string; storeId: string; registerId: string; role: string };
export class BusinessError extends Error {
  constructor(public httpStatus: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
  response() {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export const id = z.string().min(1).max(80);
export const money = z.string().regex(/^(0|[1-9]\d{0,11})$/);
export const quantity = z.string().regex(/^(0|[1-9]\d{0,5})(\.\d{1,3})?$/)
  .refine(value => milli(value) > 0n, '数量必须大于零');
export const version = z.number().int().min(1);
export const reasonText = z.string().trim().min(1).max(200);

export function requireSupervisor(actor: Actor) {
  if (actor.role !== 'SUPERVISOR') throw new BusinessError(403, 'SUPERVISOR_REQUIRED', '此操作需要主管授权');
}

export function milli(value: string) {
  const [whole, decimal = ''] = value.split('.');
  return BigInt(whole) * 1000n + BigInt(decimal.padEnd(3, '0'));
}
export function decimalQuantity(value: string | bigint) {
  const n = BigInt(value);
  const positive = n < 0n ? -n : n;
  const fraction = (positive % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return (n < 0n ? '-' : '') + (positive / 1000n).toString() + (fraction ? '.' + fraction : '');
}
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new BusinessError(422, 'INVALID_INPUT', '请检查输入', result.error.issues.map(issue => issue.message));
  return result.data;
}

export function checkStore(actor: Actor, storeId: string) {
  if (actor.storeId !== storeId) throw new BusinessError(403, 'STORE_FORBIDDEN', '当前收银终端无权访问此门店');
}

export async function mutate(
  request: FastifyRequest, reply: FastifyReply, actor: Actor,
  operation: string, contents: unknown,
  execute: (client: PoolClient) => Promise<unknown>,
  options?: {
    authorize?: (client: PoolClient) => Promise<void>;
    replay?: (client: PoolClient, response: unknown) => Promise<unknown>;
  },
) {
  const key = parse(z.string().min(1).max(160), request.headers['idempotency-key']);
  const fingerprint = hash(JSON.stringify(contents));
  const args = [actor.registerId, actor.staffId, operation, key];
  const result = await transaction(async client => {
    await options?.authorize?.(client);
    await client.query(
      'INSERT INTO idempotency(register_id,staff_id,operation,key,fingerprint) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
      [...args, fingerprint],
    );
    const scope = 'register_id=$1 AND staff_id=$2 AND operation=$3 AND key=$4';
    const { rows: [saved] } = await client.query('SELECT fingerprint,http_status,response FROM idempotency WHERE '+scope+' FOR UPDATE', args);
    if (saved.fingerprint !== fingerprint) {
      return { status: 409, body: { code: 'IDEMPOTENCY_CONFLICT', message: '此请求编号已用于不同的操作参数' } };
    }
    if (saved.http_status !== null) {
      const body = saved.http_status < 400 && options?.replay
        ? await options.replay(client, saved.response) : saved.response;
      return { status: saved.http_status, body };
    }

    await client.query('SAVEPOINT action');
    let status = 200;
    let body: unknown;
    try {
      body = await execute(client);
    } catch (error) {
      if (!(error instanceof BusinessError)) throw error;
      await client.query('ROLLBACK TO SAVEPOINT action');
      status = error.httpStatus;
      body = error.response();
    }
    await client.query('UPDATE idempotency SET http_status=$5,response=$6 WHERE '+scope, [...args, status, JSON.stringify(body)]);
    return { status, body };
  });
  return reply.code(result.status).send(result.body);
}
