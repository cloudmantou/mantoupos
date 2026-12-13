import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actorFor } from './register.js';
import {
  BusinessError, checkStore, decimalQuantity, id, milli, money, mutate, parse, quantity, requireSupervisor,
} from './http.js';
import { pool } from './db.js';

const purchaseLines = z.array(z.object({
  skuId: id,
  quantity,
  unitCostMinor: money,
})).min(1).max(80)
  .refine(lines => new Set(lines.map(line => line.skuId)).size === lines.length, '相同规格请合并为一行');

export function purchaseRoutes(api: FastifyInstance) {
  api.get('/stores/:storeId/suppliers', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const { rows } = await pool.query(
      `SELECT id AS "supplierId", name, note, created_at AS "createdAt"
         FROM suppliers WHERE store_id=$1 ORDER BY name, id`,
      [storeId],
    );
    return { items: rows };
  });

  api.post('/stores/:storeId/suppliers', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      name: z.string().trim().min(1).max(80),
      note: z.string().trim().max(200).optional(),
    }), request.body);
    return mutate(request, reply, actor, 'create-supplier', { storeId, ...body }, async client => {
      const supplierId = randomUUID();
      await client.query(
        'INSERT INTO suppliers(id,store_id,name,note) VALUES ($1,$2,$3,$4)',
        [supplierId, storeId, body.name, body.note ?? null],
      );
      return { supplierId, storeId, name: body.name, note: body.note ?? null };
    });
  });

  api.get('/stock-pools/:poolId/purchase-receipts', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { poolId } = parse(z.object({ poolId: id }), request.params);
    const query = parse(z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }), request.query);
    if (!(await pool.query('SELECT id FROM stock_pools WHERE id=$1 AND store_id=$2', [poolId, actor.storeId])).rowCount) {
      throw new BusinessError(403, 'POOL_FORBIDDEN', '当前终端无权访问此库存池');
    }
    const { rows } = await pool.query(
      `SELECT r.id AS "receiptId", r.document_ref AS "documentRef", r.note, r.total_cost_minor::text AS "totalCostMinor",
              r.posted_at AS "postedAt", r.staff_id AS "staffId",
              s.id AS "supplierId", s.name AS "supplierName",
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'lineId', l.id, 'skuId', l.sku_id, 'quantity', l.quantity::text,
                  'unitCostMinor', l.unit_cost_minor::text, 'lineCostMinor', l.line_cost_minor::text,
                  'name', p.name, 'spec', sk.spec
                ) ORDER BY l.sku_id)
                FROM purchase_receipt_lines l
                JOIN skus sk ON sk.id=l.sku_id
                JOIN products p ON p.id=sk.product_id
                WHERE l.receipt_id=r.id
              ), '[]'::jsonb) AS lines
         FROM purchase_receipts r
         LEFT JOIN suppliers s ON s.id=r.supplier_id
        WHERE r.pool_id=$1
        ORDER BY r.posted_at DESC, r.id DESC
        LIMIT $2`,
      [poolId, query.limit],
    );
    return {
      items: rows.map(row => ({
        ...row,
        lines: row.lines.map((line: { quantity: string; [k: string]: unknown }) => ({
          ...line,
          quantity: decimalQuantity(line.quantity),
        })),
      })),
    };
  });

  api.post('/stock-pools/:poolId/purchase-receipts', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { poolId } = parse(z.object({ poolId: id }), request.params);
    const body = parse(z.object({
      supplierId: id.optional(),
      documentRef: z.string().trim().min(1).max(80).optional(),
      note: z.string().trim().max(200).optional(),
      lines: purchaseLines,
    }), request.body);
    return mutate(request, reply, actor, 'purchase-receipt', { poolId, ...body }, async client => {
      const poolRow = await client.query(
        'SELECT id, store_id FROM stock_pools WHERE id=$1 AND store_id=$2 FOR UPDATE',
        [poolId, actor.storeId],
      );
      if (!poolRow.rowCount) throw new BusinessError(403, 'POOL_FORBIDDEN', '当前终端无权入库到此库存池');
      if (body.supplierId) {
        const supplier = await client.query(
          'SELECT id FROM suppliers WHERE id=$1 AND store_id=$2',
          [body.supplierId, actor.storeId],
        );
        if (!supplier.rowCount) throw new BusinessError(422, 'SUPPLIER_NOT_FOUND', '未找到供应商');
      }
      const receiptId = randomUUID();
      let totalCost = 0n;
      const postedLines: {
        lineId: string; skuId: string; quantity: string; unitCostMinor: string; lineCostMinor: string;
        onHandQty: string; avgCostMinor: string; stockMovementId: string;
      }[] = [];

      await client.query(
        `INSERT INTO purchase_receipts(id,store_id,pool_id,supplier_id,document_ref,note,staff_id,total_cost_minor)
         VALUES ($1,$2,$3,$4,$5,$6,$7,0)`,
        [receiptId, actor.storeId, poolId, body.supplierId ?? null, body.documentRef ?? null, body.note ?? null, actor.staffId],
      );

      for (const line of body.lines) {
        const mapped = await client.query(
          `SELECT ss.sku_id FROM store_skus ss
             JOIN skus s ON s.id=ss.sku_id JOIN products p ON p.id=s.product_id
            WHERE ss.store_id=$1 AND ss.sku_id=$2 AND ss.pool_id=$3 AND s.status='ACTIVE' AND p.status='ACTIVE'`,
          [actor.storeId, line.skuId, poolId],
        );
        if (!mapped.rowCount) throw new BusinessError(422, 'SKU_UNAVAILABLE', '规格未在本店库存池上架', { skuId: line.skuId });
        await client.query(
          'INSERT INTO inventory(pool_id,sku_id,on_hand,reserved,avg_cost_minor) VALUES ($1,$2,0,0,0) ON CONFLICT DO NOTHING',
          [poolId, line.skuId],
        );
        const { rows: [stock] } = await client.query(
          'SELECT on_hand, reserved, avg_cost_minor FROM inventory WHERE pool_id=$1 AND sku_id=$2 FOR UPDATE',
          [poolId, line.skuId],
        );
        const qty = milli(line.quantity);
        const unitCost = BigInt(line.unitCostMinor);
        const lineCost = (qty * unitCost + 500n) / 1000n;
        const prevOnHand = BigInt(stock.on_hand);
        const prevAvg = BigInt(stock.avg_cost_minor);
        const nextOnHand = prevOnHand + qty;
        const nextAvg = prevOnHand === 0n
          ? unitCost
          : (prevOnHand * prevAvg + qty * unitCost) / nextOnHand;
        const lineId = randomUUID();
        const movementId = randomUUID();
        await client.query(
          `INSERT INTO purchase_receipt_lines(id,receipt_id,sku_id,quantity,unit_cost_minor,line_cost_minor)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [lineId, receiptId, line.skuId, qty.toString(), unitCost.toString(), lineCost.toString()],
        );
        await client.query(
          'UPDATE inventory SET on_hand=$3, avg_cost_minor=$4 WHERE pool_id=$1 AND sku_id=$2',
          [poolId, line.skuId, nextOnHand.toString(), nextAvg.toString()],
        );
        await client.query(
          `INSERT INTO inventory_movements(id,pool_id,sku_id,order_id,line_id,delta,purchase_receipt_line_id)
           VALUES ($1,$2,$3,NULL,NULL,$4,$5)`,
          [movementId, poolId, line.skuId, qty.toString(), lineId],
        );
        totalCost += lineCost;
        postedLines.push({
          lineId, skuId: line.skuId, quantity: decimalQuantity(qty),
          unitCostMinor: unitCost.toString(), lineCostMinor: lineCost.toString(),
          onHandQty: decimalQuantity(nextOnHand), avgCostMinor: nextAvg.toString(),
          stockMovementId: movementId,
        });
      }

      await client.query(
        'UPDATE purchase_receipts SET total_cost_minor=$2 WHERE id=$1',
        [receiptId, totalCost.toString()],
      );
      return {
        receiptId, stockPoolId: poolId, supplierId: body.supplierId ?? null,
        documentRef: body.documentRef ?? null, note: body.note ?? null,
        totalCostMinor: totalCost.toString(), lines: postedLines,
      };
    });
  });
}
