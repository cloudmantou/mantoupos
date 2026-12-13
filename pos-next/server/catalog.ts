import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, transaction } from './db.js';
import { actorFor } from './register.js';
import {
  BusinessError, checkStore, decimalQuantity, id, milli, money, mutate, parse, quantity, reasonText, requireSupervisor,
} from './http.js';

const storeParams = z.object({ storeId: id });
const productParams = z.object({ productId: id });
const skuParams = z.object({ productId: id, skuId: id });

function requireCatalogAdmin(actor: Parameters<typeof requireSupervisor>[0]) {
  requireSupervisor(actor);
}

export function catalogAdminRoutes(api: FastifyInstance) {
  api.get('/stores', async request => {
    const actor = await actorFor(request);
    const { rows } = await pool.query(
      `SELECT s.id AS "storeId", s.name, s.zone, s.merchant_id AS "merchantId",
              COALESCE((SELECT jsonb_agg(r.id ORDER BY r.id) FROM registers r WHERE r.store_id=s.id),'[]'::jsonb) AS registers
         FROM stores s WHERE s.id=$1`,
      [actor.storeId],
    );
    return { items: rows };
  });

  api.get('/catalog/categories', async request => {
    const actor = await actorFor(request);
    const { rows } = await pool.query(
      `SELECT c.id AS "categoryId", c.name, c.sort_order AS "sortOrder", c.enabled, c.version,
              (SELECT count(*)::int FROM products p WHERE p.category_id=c.id) AS "productCount"
         FROM categories c WHERE c.store_id=$1 ORDER BY c.sort_order, c.id`,
      [actor.storeId],
    );
    return { items: rows };
  });

  api.put('/catalog/categories/:categoryId', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { categoryId } = parse(z.object({ categoryId: id }), request.params);
    const body = parse(z.object({
      name: z.string().trim().min(1).max(40),
      sortOrder: z.number().int().min(0).max(9999),
      enabled: z.boolean(),
      expectedVersion: z.number().int().min(1).optional(),
    }), request.body);
    return mutate(request, reply, actor, 'save-category', { categoryId, ...body }, async client => {
      const { rows: [existing] } = await client.query('SELECT * FROM categories WHERE id=$1 AND store_id=$2 FOR UPDATE', [categoryId, actor.storeId]);
      if (existing && body.expectedVersion && existing.version !== body.expectedVersion) {
        throw new BusinessError(409, 'CATEGORY_VERSION_CONFLICT', '分类已被其他人更新');
      }
      const { rows: [saved] } = await client.query(
        `INSERT INTO categories(id,store_id,name,sort_order,enabled,version)
         VALUES ($1,$2,$3,$4,$5,1)
         ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name, sort_order=EXCLUDED.sort_order,
           enabled=EXCLUDED.enabled, version=categories.version+1
         RETURNING id AS "categoryId", name, sort_order AS "sortOrder", enabled, version`,
        [categoryId, actor.storeId, body.name, body.sortOrder, body.enabled],
      );
      return saved;
    });
  });

  api.get('/catalog/products', async request => {
    const actor = await actorFor(request);
    const query = parse(z.object({ q: z.string().trim().max(80).optional() }), request.query);
    const { rows } = await pool.query(
      `SELECT p.id AS "productId", p.name, p.code, p.status, p.single_spec AS "singleSpec", p.version,
              p.category_id AS "categoryId", c.name AS "categoryName",
              COALESCE((SELECT jsonb_agg(jsonb_build_object(
                'skuId', s.id, 'skuCode', s.code, 'spec', s.spec, 'priceMinor', s.price_minor::text,
                'status', s.status, 'sellable', ss.sellable, 'stockPoolId', ss.pool_id
              ) ORDER BY s.id) FROM skus s LEFT JOIN store_skus ss ON ss.sku_id=s.id AND ss.store_id=p.store_id
                WHERE s.product_id=p.id),'[]'::jsonb) AS skus
         FROM products p LEFT JOIN categories c ON c.id=p.category_id
        WHERE p.store_id=$1 AND ($2::text IS NULL OR p.name ILIKE '%'||$2||'%' OR p.code=$2)
        ORDER BY p.id`,
      [actor.storeId, query.q ?? null],
    );
    return { items: rows };
  });

  api.post('/catalog/products', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const body = parse(z.object({
      name: z.string().trim().min(1).max(80),
      code: z.string().trim().min(1).max(80),
      categoryId: id.optional(),
      singleSpec: z.boolean().default(true),
      spec: z.string().trim().min(1).max(40).default('默认规格'),
      skuCode: z.string().trim().min(1).max(80).optional(),
      priceMinor: money,
    }), request.body);
    return mutate(request, reply, actor, 'create-product', body, async client => {
      if (body.categoryId) {
        const category = await client.query('SELECT id FROM categories WHERE id=$1 AND store_id=$2', [body.categoryId, actor.storeId]);
        if (!category.rowCount) throw new BusinessError(422, 'CATEGORY_NOT_FOUND', '分类不存在');
      }
      const productId = randomUUID();
      const skuId = randomUUID();
      await client.query(
        `INSERT INTO products(id,store_id,name,code,category_id,status,version,single_spec)
         VALUES ($1,$2,$3,$4,$5,'ACTIVE',1,$6)`,
        [productId, actor.storeId, body.name, body.code, body.categoryId ?? null, body.singleSpec],
      );
      await client.query(
        'INSERT INTO skus(id,product_id,code,spec,price_minor,status,version) VALUES ($1,$2,$3,$4,$5,\'ACTIVE\',1)',
        [skuId, productId, body.singleSpec ? (body.skuCode ?? null) : (body.skuCode ?? body.code), body.spec, body.priceMinor],
      );
      await client.query(
        "INSERT INTO store_skus(store_id,sku_id,pool_id,sellable) VALUES ($1,$2,'POOL-01',true)",
        [actor.storeId, skuId],
      );
      await client.query(
        "INSERT INTO inventory(pool_id,sku_id,on_hand,reserved,avg_cost_minor) VALUES ('POOL-01',$1,0,0,0) ON CONFLICT DO NOTHING",
        [skuId],
      );
      await client.query(
        'INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES ($1,\'PRODUCT\',$2,NULL) ON CONFLICT DO NOTHING',
        [body.code, productId],
      );
      if (body.skuCode) {
        await client.query(
          'INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES ($1,\'SKU\',$2,$3) ON CONFLICT DO NOTHING',
          [body.skuCode, productId, skuId],
        );
      }
      return { productId, skuId, name: body.name, code: body.code, priceMinor: body.priceMinor };
    });
  });

  api.patch('/catalog/products/:productId', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { productId } = parse(productParams, request.params);
    const body = parse(z.object({
      expectedVersion: z.number().int().min(1),
      name: z.string().trim().min(1).max(80).optional(),
      code: z.string().trim().min(1).max(80).optional(),
      categoryId: id.nullable().optional(),
      status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    }), request.body);
    return mutate(request, reply, actor, 'update-product', { productId, ...body }, async client => {
      const { rows: [product] } = await client.query('SELECT * FROM products WHERE id=$1 AND store_id=$2 FOR UPDATE', [productId, actor.storeId]);
      if (!product) throw new BusinessError(404, 'PRODUCT_NOT_FOUND', '未找到商品');
      if (product.version !== body.expectedVersion) throw new BusinessError(409, 'PRODUCT_VERSION_CONFLICT', '商品已被其他人更新');
      const { rows: [saved] } = await client.query(
        `UPDATE products SET name=COALESCE($3,name), code=COALESCE($4,code),
                category_id=CASE WHEN $5::boolean THEN $6 ELSE category_id END,
                status=COALESCE($7,status), version=version+1
           WHERE id=$1 AND store_id=$2
           RETURNING id AS "productId", name, code, category_id AS "categoryId", status, version`,
        [productId, actor.storeId, body.name ?? null, body.code ?? null, body.categoryId !== undefined, body.categoryId ?? null, body.status ?? null],
      );
      if (body.code) {
        await client.query(
          'INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES ($1,\'PRODUCT\',$2,NULL) ON CONFLICT DO NOTHING',
          [body.code, productId],
        );
      }
      return saved;
    });
  });

  api.post('/catalog/products/:productId/skus', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { productId } = parse(productParams, request.params);
    const body = parse(z.object({
      spec: z.string().trim().min(1).max(40),
      skuCode: z.string().trim().min(1).max(80),
      priceMinor: money,
    }), request.body);
    return mutate(request, reply, actor, 'create-sku', { productId, ...body }, async client => {
      const { rows: [product] } = await client.query('SELECT * FROM products WHERE id=$1 AND store_id=$2 FOR UPDATE', [productId, actor.storeId]);
      if (!product) throw new BusinessError(404, 'PRODUCT_NOT_FOUND', '未找到商品');
      const duplicate = await client.query('SELECT id FROM skus WHERE product_id=$1 AND spec=$2', [productId, body.spec]);
      if (duplicate.rowCount) throw new BusinessError(409, 'SKU_SPEC_CONFLICT', '同一商品内规格必须唯一');
      const skuId = randomUUID();
      await client.query(
        'INSERT INTO skus(id,product_id,code,spec,price_minor,status,version) VALUES ($1,$2,$3,$4,$5,\'ACTIVE\',1)',
        [skuId, productId, body.skuCode, body.spec, body.priceMinor],
      );
      await client.query("INSERT INTO store_skus(store_id,sku_id,pool_id,sellable) VALUES ($1,$2,'POOL-01',true)", [actor.storeId, skuId]);
      await client.query("INSERT INTO inventory(pool_id,sku_id,on_hand,reserved,avg_cost_minor) VALUES ('POOL-01',$1,0,0,0)", [skuId]);
      await client.query(
        'INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES ($1,\'SKU\',$2,$3) ON CONFLICT DO NOTHING',
        [body.skuCode, productId, skuId],
      );
      await client.query('UPDATE products SET single_spec=false, version=version+1 WHERE id=$1', [productId]);
      return { productId, skuId, spec: body.spec, skuCode: body.skuCode, priceMinor: body.priceMinor };
    });
  });

  api.put('/catalog/products/:productId/skus/:skuId', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { productId, skuId } = parse(skuParams, request.params);
    const body = parse(z.object({
      expectedVersion: z.number().int().min(1),
      spec: z.string().trim().min(1).max(40).optional(),
      skuCode: z.string().trim().min(1).max(80).nullable().optional(),
      priceMinor: money.optional(),
      status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    }), request.body);
    return mutate(request, reply, actor, 'update-sku', { productId, skuId, ...body }, async client => {
      const { rows: [sku] } = await client.query(
        'SELECT s.* FROM skus s JOIN products p ON p.id=s.product_id WHERE s.id=$1 AND s.product_id=$2 AND p.store_id=$3 FOR UPDATE OF s',
        [skuId, productId, actor.storeId],
      );
      if (!sku) throw new BusinessError(404, 'SKU_NOT_FOUND', '未找到规格');
      if (sku.version !== body.expectedVersion) throw new BusinessError(409, 'SKU_VERSION_CONFLICT', '规格已被其他人更新');
      if (body.spec) {
        const duplicate = await client.query('SELECT id FROM skus WHERE product_id=$1 AND spec=$2 AND id<>$3', [productId, body.spec, skuId]);
        if (duplicate.rowCount) throw new BusinessError(409, 'SKU_SPEC_CONFLICT', '同一商品内规格必须唯一');
      }
      const { rows: [saved] } = await client.query(
        `UPDATE skus SET spec=COALESCE($2,spec), code=CASE WHEN $3::boolean THEN $4 ELSE code END,
                price_minor=COALESCE($5,price_minor), status=COALESCE($6,status), version=version+1
           WHERE id=$1
           RETURNING id AS "skuId", spec, code AS "skuCode", price_minor AS "priceMinor", status, version`,
        [skuId, body.spec ?? null, body.skuCode !== undefined, body.skuCode ?? null, body.priceMinor ?? null, body.status ?? null],
      );
      if (body.skuCode) {
        await client.query(
          'INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES ($1,\'SKU\',$2,$3) ON CONFLICT DO NOTHING',
          [body.skuCode, productId, skuId],
        );
      }
      return saved;
    });
  });

  api.put('/stores/:storeId/catalog/skus/:skuId', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { storeId, skuId } = parse(storeParams.extend({ skuId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      sellable: z.boolean(),
      stockPoolId: id.default('POOL-01'),
      reorderQty: quantity.or(z.literal('0')).nullable().optional(),
    }), request.body);
    return mutate(request, reply, actor, 'list-sku', { storeId, skuId, ...body }, async client => {
      const sku = await client.query(
        'SELECT s.id FROM skus s JOIN products p ON p.id=s.product_id WHERE s.id=$1 AND p.store_id=$2',
        [skuId, storeId],
      );
      if (!sku.rowCount) throw new BusinessError(404, 'SKU_NOT_FOUND', '未找到规格');
      const poolRow = await client.query('SELECT id FROM stock_pools WHERE id=$1 AND store_id=$2', [body.stockPoolId, storeId]);
      if (!poolRow.rowCount) throw new BusinessError(422, 'POOL_NOT_FOUND', '库存池不存在');
      if (!body.sellable) {
        const reserved = await client.query('SELECT reserved FROM inventory WHERE pool_id=$1 AND sku_id=$2', [body.stockPoolId, skuId]);
        if (reserved.rows[0] && BigInt(reserved.rows[0].reserved) > 0n) {
          throw new BusinessError(409, 'SKU_RESERVED', '仍有在途预留，不能下架');
        }
      }
      const reorderInput = body.reorderQty;
      const reorderTouched = reorderInput !== undefined;
      let reorderMilli: bigint | null = null;
      if (reorderTouched && reorderInput !== null && reorderInput !== undefined) {
        reorderMilli = reorderInput === '0' ? 0n : milli(reorderInput);
      }
      // null reorderQty clears the alert threshold; omitted leaves existing value.
      const { rows: [saved] } = await client.query(
        `INSERT INTO store_skus(store_id,sku_id,pool_id,sellable,reorder_qty_milli) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (store_id,sku_id) DO UPDATE SET
           pool_id=EXCLUDED.pool_id,
           sellable=EXCLUDED.sellable,
           reorder_qty_milli=CASE WHEN $6 THEN $5 ELSE store_skus.reorder_qty_milli END
         RETURNING store_id AS "storeId", sku_id AS "skuId", pool_id AS "stockPoolId", sellable,
                   reorder_qty_milli AS "reorderMilli"`,
        [storeId, skuId, body.stockPoolId, body.sellable,
          reorderMilli === null ? null : reorderMilli.toString(), reorderTouched],
      );
      await client.query(
        'INSERT INTO inventory(pool_id,sku_id,on_hand,reserved,avg_cost_minor) VALUES ($1,$2,0,0,0) ON CONFLICT DO NOTHING',
        [body.stockPoolId, skuId],
      );
      return {
        ...saved,
        reorderQty: saved.reorderMilli === null || saved.reorderMilli === undefined
          ? null : decimalQuantity(saved.reorderMilli),
      };
    });
  });

  api.post('/stock-pools/:poolId/adjustments', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { poolId } = parse(z.object({ poolId: id }), request.params);
    const body = parse(z.object({ skuId: id, countedQty: quantity.or(z.literal('0')), reason: reasonText }), request.body);
    return mutate(request, reply, actor, 'adjust-stock', { poolId, ...body }, async client => {
      const poolRow = await client.query('SELECT id FROM stock_pools WHERE id=$1 AND store_id=$2', [poolId, actor.storeId]);
      if (!poolRow.rowCount) throw new BusinessError(403, 'POOL_FORBIDDEN', '当前终端无权调整此库存池');
      const { rows: [stock] } = await client.query(
        'SELECT on_hand, reserved FROM inventory WHERE pool_id=$1 AND sku_id=$2 FOR UPDATE',
        [poolId, body.skuId],
      );
      if (!stock) throw new BusinessError(404, 'STOCK_NOT_FOUND', '未找到库存余额');
      const counted = body.countedQty === '0' ? 0n : milli(body.countedQty);
      if (counted < BigInt(stock.reserved)) {
        throw new BusinessError(409, 'COUNT_BELOW_RESERVED', '实盘数量不能低于已预留数量', {
          reservedQty: decimalQuantity(stock.reserved),
        });
      }
      const previous = BigInt(stock.on_hand);
      const delta = counted - previous;
      if (delta === 0n) throw new BusinessError(409, 'COUNT_UNCHANGED', '实盘数量与账面一致，无需调整');
      const adjustmentId = randomUUID();
      const movementId = randomUUID();
      await client.query(
        `INSERT INTO stock_adjustments(id,pool_id,sku_id,counted_qty,previous_on_hand,delta,reason,staff_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [adjustmentId, poolId, body.skuId, counted.toString(), previous.toString(), delta.toString(), body.reason, actor.staffId],
      );
      await client.query('UPDATE inventory SET on_hand=$3 WHERE pool_id=$1 AND sku_id=$2', [poolId, body.skuId, counted.toString()]);
      await client.query(
        'INSERT INTO inventory_movements(id,pool_id,sku_id,order_id,line_id,delta,adjustment_id) VALUES ($1,$2,$3,NULL,NULL,$4,$5)',
        [movementId, poolId, body.skuId, delta.toString(), adjustmentId],
      );
      return {
        adjustmentId, stockMovementId: movementId, stockPoolId: poolId, skuId: body.skuId,
        previousQty: decimalQuantity(previous), countedQty: decimalQuantity(counted),
        quantityDelta: decimalQuantity(delta), reason: body.reason,
      };
    });
  });

  api.put('/stores/:storeId/staff/:staffId/role', async (request, reply) => {
    const actor = await actorFor(request);
    requireCatalogAdmin(actor);
    const { storeId, staffId } = parse(storeParams.extend({ staffId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({ role: z.enum(['CASHIER', 'SUPERVISOR']), reason: reasonText }), request.body);
    return mutate(request, reply, actor, 'change-role', { storeId, staffId, ...body }, async client => {
      const { rows: [staff] } = await client.query('SELECT * FROM staff WHERE id=$1 AND store_id=$2 FOR UPDATE', [staffId, storeId]);
      if (!staff) throw new BusinessError(404, 'STAFF_NOT_FOUND', '未找到员工');
      if (staff.role === body.role) return { staffId, role: staff.role, unchanged: true };
      if (staff.role === 'SUPERVISOR' && body.role === 'CASHIER') {
        const { rows: [count] } = await client.query(
          "SELECT count(*)::int AS n FROM staff WHERE store_id=$1 AND role='SUPERVISOR'", [storeId],
        );
        if (count.n <= 1) throw new BusinessError(409, 'LAST_SUPERVISOR', '门店至少保留一名主管');
      }
      await client.query('UPDATE staff SET role=$2 WHERE id=$1', [staffId, body.role]);
      const auditId = randomUUID();
      await client.query(
        `INSERT INTO staff_role_audits(id,store_id,staff_id,previous_role,new_role,changed_by,reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [auditId, storeId, staffId, staff.role, body.role, actor.staffId, body.reason],
      );
      return { staffId, previousRole: staff.role, role: body.role, auditId };
    });
  });

  api.get('/stores/:storeId/staff', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(storeParams, request.params);
    checkStore(actor, storeId);
    requireCatalogAdmin(actor);
    const { rows } = await pool.query(
      `SELECT id AS "staffId", name, role, register_id AS "registerId" FROM staff WHERE store_id=$1 ORDER BY id`,
      [storeId],
    );
    return { items: rows };
  });
}
