import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { pool } from './db.js';
import { BusinessError, checkStore, decimalQuantity, hash, id, money, mutate, parse, type Actor } from './http.js';

const cookieKey = 'pos_session';
const cookieFlags = 'Path=/api/v1; HttpOnly; SameSite=Strict';
const storeParams = z.object({ storeId: id });

function sessionToken(request: FastifyRequest) {
  return /(?:^|;\s*)pos_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1];
}

export async function actorFor(request: FastifyRequest): Promise<Actor> {
  const token = sessionToken(request);
  if (!token) throw new BusinessError(401, 'AUTH_REQUIRED', '请先登录收银台');
  const { rows: [actor] } = await pool.query<Actor>(
    `SELECT s.id AS "staffId",s.name AS "staffName",s.store_id AS "storeId",s.role,
            a.register_id AS "registerId"
       FROM sessions a JOIN staff s ON s.id=a.staff_id
       JOIN registers r ON r.id=a.register_id AND r.store_id=s.store_id
       WHERE a.token_hash=$1 AND a.expires_at>now()
         AND (s.register_id IS NULL OR s.register_id=a.register_id)`, [hash(token)],
  );
  if (!actor) throw new BusinessError(401, 'AUTH_REQUIRED', '会话已失效，请重新登录');
  return actor;
}

export function registerRoutes(api: FastifyInstance) {
  api.post('/auth/sessions', async (request, reply) => {
    const body = parse(z.object({ staffId: id, registerId: id, password: z.string().min(1).max(160) }), request.body);
    const { rows: [staff] } = await pool.query('SELECT * FROM staff WHERE id=$1', [body.staffId]);
    const salt = staff?.salt ?? '00000000000000000000000000000000';
    const expected = staff ? Buffer.from(staff.password_hash, 'hex') : Buffer.alloc(64);
    const supplied = scryptSync(body.password, salt, 64);
    if (!timingSafeEqual(supplied, expected) || !staff) {
      throw new BusinessError(401, 'INVALID_CREDENTIALS', '工号或密码不正确');
    }
    const register = await pool.query('SELECT id FROM registers WHERE id=$1 AND store_id=$2', [body.registerId, staff.store_id]);
    if (!register.rowCount || (staff.register_id && staff.register_id !== body.registerId)) {
      throw new BusinessError(403, 'REGISTER_FORBIDDEN', '工号未获此终端授权');
    }
    const token = randomBytes(32).toString('hex');
    await pool.query("INSERT INTO sessions VALUES ($1,$2,$3,now()+interval '12 hours')", [hash(token), staff.id, body.registerId]);
    return reply.header('Set-Cookie', `${cookieKey}=${token}; ${cookieFlags}; Max-Age=43200`).send({
      staffId: staff.id, staffName: staff.name, registerId: body.registerId, storeId: staff.store_id, role: staff.role,
      capabilities: staff.role === 'SUPERVISOR'
        ? ['CASH_SALE', 'OPEN_SHIFT', 'HOLD_ORDER', 'MEMBER_LOOKUP', 'CATALOG_ADMIN', 'INVENTORY_ADJUST', 'ROLE_ADMIN', 'REPORT']
        : ['CASH_SALE', 'OPEN_SHIFT', 'HOLD_ORDER', 'MEMBER_LOOKUP'],
    });
  });

  api.delete('/auth/session', async (request, reply) => {
    const token = sessionToken(request);
    if (token) await pool.query('DELETE FROM sessions WHERE token_hash=$1', [hash(token)]);
    return reply.header('Set-Cookie', `${cookieKey}=; ${cookieFlags}; Max-Age=0`).code(204).send();
  });

  api.get('/stores/:storeId/register-context', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(storeParams, request.params);
    checkStore(actor, storeId);
    const { rows: [context] } = await pool.query(
      `SELECT s.name AS "storeName",to_char(now() AT TIME ZONE s.zone,'YYYY-MM-DD') AS "businessDate",
              sh.id AS "shiftId",sh.business_date::text AS "shiftDate",sh.opening_cash AS "openingCashMinor",
              (COALESCE((SELECT sum(received_minor) FROM payments p WHERE p.shift_id=sh.id AND p.method='CASH'),0)
               + COALESCE((SELECT sum(amount_minor) FROM wallet_topups t WHERE t.shift_id=sh.id),0))::text AS "receivedMinor",
              COALESCE((SELECT sum(amount_minor) FROM refund_cash_disbursements d WHERE d.payout_shift_id=sh.id),0)::text AS "refundedMinor",
              (SELECT id FROM shifts WHERE store_id=s.id AND register_id=$2 AND closed_at IS NOT NULL
                ORDER BY closed_at DESC,id LIMIT 1) AS "lastClosedShiftId",
              CASE WHEN $3='SUPERVISOR' THEN COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'shiftId',active.id,'registerId',active.register_id,'businessDate',active.business_date::text) ORDER BY active.register_id)
                FROM shifts active WHERE active.store_id=s.id AND active.closed_at IS NULL),'[]'::jsonb) END AS "payoutShifts"
         FROM stores s LEFT JOIN shifts sh ON sh.store_id=s.id AND sh.register_id=$2 AND sh.closed_at IS NULL
         WHERE s.id=$1`, [storeId, actor.registerId, actor.role],
    );
    const shift = context.shiftId ? {
      shiftId: context.shiftId, businessDate: context.shiftDate, status: 'OPEN',
      openingCashMinor: context.openingCashMinor, receivedMinor: context.receivedMinor,
      refundedMinor: context.refundedMinor,
      expectedCashMinor: (BigInt(context.openingCashMinor) + BigInt(context.receivedMinor) - BigInt(context.refundedMinor)).toString(),
    } : null;
    return { ...actor, storeName: context.storeName, businessDate: context.businessDate, shift,
      lastClosedShiftId:context.lastClosedShiftId, payoutShifts:context.payoutShifts ?? [],
      paymentMethods: ['CASH', 'WALLET', 'WECHAT', 'ALIPAY'] };
  });

  api.post('/stores/:storeId/shifts', async (request, reply) => {
    const actor = await actorFor(request);
    const { storeId } = parse(storeParams, request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({ openingCashMinor: money }), request.body);
    return mutate(request, reply, actor, 'open-shift', body, async client => {
      await client.query('SELECT id FROM registers WHERE id=$1 FOR UPDATE', [actor.registerId]);
      const { rows: [existing] } = await client.query(
        'SELECT *,business_date::text AS date_text FROM shifts WHERE register_id=$1 AND closed_at IS NULL', [actor.registerId],
      );
      if (existing && existing.opening_cash !== body.openingCashMinor) {
        throw new BusinessError(409, 'SHIFT_ALREADY_OPEN', '当前终端已有开放班次，期初现金未更改', { shiftId: existing.id });
      }
      const shift = existing ?? (await client.query(
        `INSERT INTO shifts(id,store_id,register_id,opened_by,business_date,opening_cash)
         SELECT $1,id,$3,$4,(now() AT TIME ZONE zone)::date,$5 FROM stores WHERE id=$2
         RETURNING *,business_date::text AS date_text`,
        [randomUUID(), storeId, actor.registerId, actor.staffId, body.openingCashMinor],
      )).rows[0];
      return { shiftId: shift.id, storeId, registerId: actor.registerId, businessDate: shift.date_text,
        status: 'OPEN', openingCashMinor: shift.opening_cash };
    });
  });
}

const catalogSql = `SELECT p.id AS "productId", p.name, p.code AS "productCode",
  s.id AS "skuId",COALESCE(s.code, CASE WHEN NOT EXISTS (
    SELECT 1 FROM skus other WHERE other.product_id=p.id AND other.id<>s.id
  ) THEN p.code END) AS "skuCode", s.spec,s.price_minor AS "priceMinor",
  i.pool_id AS "stockPoolId",i.on_hand AS "onHandMilli",i.reserved AS "reservedMilli"
  FROM products p JOIN skus s ON s.product_id=p.id
  JOIN store_skus ss ON ss.sku_id=s.id AND ss.store_id=p.store_id AND ss.sellable
  JOIN inventory i ON i.sku_id=s.id AND i.pool_id=ss.pool_id
  JOIN stock_pools sp ON sp.id=i.pool_id AND sp.store_id=p.store_id
  WHERE p.status='ACTIVE' AND s.status='ACTIVE'`;

function stockFields<T extends { onHandMilli: string; reservedMilli: string }>(row: T) {
  const { onHandMilli, reservedMilli, ...fields } = row;
  return { ...fields, onHandQty: decimalQuantity(onHandMilli), reservedQty: decimalQuantity(reservedMilli),
    availableQty: decimalQuantity(BigInt(onHandMilli) - BigInt(reservedMilli)) };
}

export function inventoryRoutes(api: FastifyInstance) {
  api.get('/stores/:storeId/catalog/search', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(storeParams, request.params);
    checkStore(actor, storeId);
    const { q } = parse(z.object({ q: z.string().trim().max(120).default('') }), request.query);
    const exactSku = q ? (await pool.query(catalogSql+' AND p.store_id=$1 AND s.code=$2 ORDER BY s.id LIMIT 40', [storeId,q])).rows : [];
    const exactCode = !exactSku.length && q ? (await pool.query(
      catalogSql + ` AND p.store_id=$1 AND EXISTS (
        SELECT 1 FROM catalog_codes c
         WHERE c.enabled AND c.code=$2 AND c.product_id=p.id
           AND (c.kind='PRODUCT' OR c.sku_id=s.id)
      ) ORDER BY s.id LIMIT 40`, [storeId, q],
    )).rows : [];
    const rows = exactSku.length ? exactSku : exactCode.length ? exactCode : (await pool.query(
      catalogSql + " AND p.store_id=$1 AND ($2='' OR p.code=$2 OR p.name ILIKE '%'||$2||'%') ORDER BY p.id,s.id LIMIT 80", [storeId,q],
    )).rows;
    const items = rows.map(stockFields);
    const match = items.length === 0 ? 'NONE' : items.length === 1 ? 'SKU' :
      new Set(rows.map(row => row.productId)).size === 1 ? 'VARIANTS' : 'CANDIDATES';
    return { match, items };
  });

  api.get('/stores/:storeId/products/:productId', async request => {
    const actor = await actorFor(request);
    const { storeId, productId } = parse(storeParams.extend({ productId: id }), request.params);
    checkStore(actor, storeId);
    const { rows } = await pool.query(catalogSql+' AND p.store_id=$1 AND p.id=$2 ORDER BY s.id', [storeId,productId]);
    if (!rows.length) throw new BusinessError(404, 'PRODUCT_NOT_FOUND', '未找到商品');
    return { productId, name: rows[0].name, items: rows.map(stockFields) };
  });

  api.get('/stores/:storeId/inventory', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(storeParams, request.params);
    checkStore(actor, storeId);
    const query = parse(z.object({ skuId: id.optional(), productId: id.optional() }), request.query);
    const { rows } = await pool.query(
      `SELECT p.id AS "productId", p.name, p.code AS "productCode",
              s.id AS "skuId", COALESCE(s.code, p.code) AS "skuCode", s.spec,
              s.price_minor AS "priceMinor", i.pool_id AS "stockPoolId",
              i.on_hand AS "onHandMilli", i.reserved AS "reservedMilli",
              i.avg_cost_minor::text AS "avgCostMinor",
              ss.sellable, ss.reorder_qty_milli AS "reorderMilli"
         FROM inventory i
         JOIN stock_pools sp ON sp.id=i.pool_id AND sp.store_id=$1
         JOIN skus s ON s.id=i.sku_id
         JOIN products p ON p.id=s.product_id AND p.store_id=$1
         JOIN store_skus ss ON ss.sku_id=s.id AND ss.store_id=$1 AND ss.pool_id=i.pool_id
        WHERE ($2::text IS NULL OR s.id=$2) AND ($3::text IS NULL OR p.id=$3)
        ORDER BY i.pool_id, p.id, s.id LIMIT 200`,
      [storeId, query.skuId ?? null, query.productId ?? null],
    );
    return {
      items: rows.map(row => {
        const availableMilli = BigInt(row.onHandMilli) - BigInt(row.reservedMilli);
        const avgCost = BigInt(row.avgCostMinor);
        const reorderMilli = row.reorderMilli === null || row.reorderMilli === undefined
          ? null : BigInt(row.reorderMilli);
        return {
          productId: row.productId,
          name: row.name,
          productCode: row.productCode,
          skuId: row.skuId,
          skuCode: row.skuCode,
          spec: row.spec,
          priceMinor: row.priceMinor,
          stockPoolId: row.stockPoolId,
          sellable: row.sellable,
          onHandQty: decimalQuantity(row.onHandMilli),
          reservedQty: decimalQuantity(row.reservedMilli),
          availableQty: decimalQuantity(availableMilli),
          avgCostMinor: row.avgCostMinor,
          inventoryValueMinor: ((availableMilli * avgCost) / 1000n).toString(),
          reorderQty: reorderMilli === null ? null : decimalQuantity(reorderMilli),
          lowStock: reorderMilli !== null && availableMilli <= reorderMilli,
        };
      }),
    };
  });

  api.get('/stock-pools/:poolId/movements', async request => {
    const actor = await actorFor(request);
    const { poolId } = parse(z.object({ poolId:id }), request.params);
    const query = parse(z.object({ skuId:id.optional(), orderId:id.optional() }), request.query);
    if (!(await pool.query('SELECT id FROM stock_pools WHERE id=$1 AND store_id=$2',[poolId,actor.storeId])).rowCount) {
      throw new BusinessError(403, 'POOL_FORBIDDEN', '当前终端无权访问此库存池');
    }
    const { rows } = await pool.query(
      `SELECT m.id AS "movementId", m.pool_id AS "stockPoolId", m.sku_id AS "skuId",
              p.name AS "productName", s.spec,
              m.order_id AS "orderId", m.line_id AS "orderLineId", m.delta,
              m.unit_cost_minor::text AS "unitCostMinor", m.cogs_minor::text AS "cogsMinor",
              m.created_at AS "createdAt", m.return_receipt_id AS "returnReceiptId",
              m.adjustment_id AS "adjustmentId", m.purchase_receipt_line_id AS "purchaseReceiptLineId",
              pr.id AS "purchaseReceiptId", pr.document_ref AS "purchaseDocumentRef",
              CASE
                WHEN m.purchase_receipt_line_id IS NOT NULL THEN 'PURCHASE'
                WHEN m.adjustment_id IS NOT NULL THEN 'ADJUST'
                WHEN m.return_receipt_id IS NOT NULL THEN 'RETURN'
                ELSE 'SALE'
              END AS kind
         FROM inventory_movements m
         JOIN skus s ON s.id=m.sku_id
         JOIN products p ON p.id=s.product_id
         LEFT JOIN purchase_receipt_lines pl ON pl.id=m.purchase_receipt_line_id
         LEFT JOIN purchase_receipts pr ON pr.id=pl.receipt_id
        WHERE m.pool_id=$1 AND ($2::text IS NULL OR m.sku_id=$2)
          AND ($3::text IS NULL OR m.order_id=$3)
        ORDER BY m.created_at DESC, m.id LIMIT 200`,
      [poolId,query.skuId ?? null,query.orderId ?? null],
    );
    return { items: rows.map(({delta,...row})=>({...row,quantityDelta:decimalQuantity(delta)})) };
  });
}
