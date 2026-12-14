import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool, transaction } from './db.js';
import { actorFor } from './register.js';
import { BusinessError, checkStore, decimalQuantity, id, milli, money, mutate, parse, quantity, reasonText, version } from './http.js';
import { checkVersion, lockStock, openShift, orderDetail, ownedOrder } from './order-store.js';
import { recordHardwareEvent } from './hardware.js';
import { resolvePricingAuthorizer, type PricingScope } from './elevation.js';
import type { PoolClient } from 'pg';

async function assertMemberVisible(client: PoolClient, storeId: string, memberId: string) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM members m JOIN member_wallets w ON w.member_id=m.id
       JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1 AND a.can_view
      WHERE m.id=$2 AND m.status='ACTIVE'`,
    [storeId, memberId],
  );
  if (!rowCount) throw new BusinessError(422, 'MEMBER_UNAVAILABLE', '会员不可用或本店无权查看');
}

const orderParams = z.object({ orderId: id });
const linesSchema = z.array(z.object({
  skuId: id,
  quantity,
  unitPriceMinor: money.optional(),
  priceOverrideReason: reasonText.optional(),
})).max(80)
  .refine(lines => new Set(lines.map(line => line.skuId)).size === lines.length, '相同规格请合并数量');

export function orderRoutes(api: FastifyInstance) {
  api.post('/orders', async (request,reply) => {
    const actor = await actorFor(request);
    const body = parse(z.object({ storeId:id,shiftId:id,memberId:id.optional() }),request.body);
    checkStore(actor,body.storeId);
    return mutate(request,reply,actor,'new-order',body,async client => {
      await openShift(client,actor,body.shiftId);
      if(body.memberId) await assertMemberVisible(client,actor.storeId,body.memberId);
      const orderId=randomUUID();
      await client.query(
        "INSERT INTO orders(id,store_id,register_id,shift_id,staff_id,status,member_id) VALUES ($1,$2,$3,$4,$5,'DRAFT',$6)",
        [orderId,actor.storeId,actor.registerId,body.shiftId,actor.staffId,body.memberId??null],
      );
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.get('/orders', async request => {
    const actor = await actorFor(request);
    const q = parse(z.object({ storeId:id.optional(),shiftId:id.optional(),orderNo:id.optional(),
      status:z.enum(['DRAFT','HELD','PENDING_PAYMENT','COMPLETED','CANCELED']).optional(),
      after:z.string().regex(/^\d{1,18}$/).optional(), limit:z.coerce.number().int().min(1).max(100).default(20) }), request.query);
    if(q.storeId) checkStore(actor,q.storeId);
    const {rows} = await pool.query(
      `SELECT o.id AS "orderId",'POS-'||o.number AS "orderNo",o.number::text AS cursor,
              o.status AS "orderStatus",o.shift_id AS "saleShiftId",o.register_id AS "registerId",
              o.payable_minor AS "payableMinor",COALESCE(p.received_minor,0)::text AS "receivedMinor",
              o.created_at AS "createdAt", o.member_id AS "memberId"
       FROM orders o LEFT JOIN payments p ON p.order_id=o.id
       WHERE o.store_id=$1 AND ($2::text IS NULL OR o.shift_id=$2)
          AND ($3::text IS NULL OR 'POS-'||o.number=$3)
          AND ($4::bigint IS NULL OR o.number<$4)
          AND ($5::text IS NULL OR o.status=$5)
          ORDER BY o.number DESC LIMIT $6`,
      [actor.storeId,q.shiftId??null,q.orderNo??null,q.after??null,q.status??null,q.limit+1],
    );
    const items=rows.slice(0,q.limit);
    return {items,nextCursor:rows.length>q.limit?items.at(-1)?.cursor:null};
  });

  api.get('/orders/:orderId', async request => {
    const actor = await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    return orderDetail(pool,actor.storeId,orderId);
  });

  api.put('/orders/:orderId/cart', async request => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({
      expectedVersion:version,
      lines:linesSchema,
      memberId:id.nullable().optional(),
      discountMinor:money.optional(),
      discountReason:reasonText.optional(),
      elevationToken:z.string().regex(/^[a-f0-9]{64}$/).optional(),
    }),request.body);
    return transaction(async client => {
      const initial=await ownedOrder(client,actor,orderId);
      await openShift(client,actor,initial.shift_id);
      const order=await ownedOrder(client,actor,orderId,true);
      checkVersion(order,body.expectedVersion,'DRAFT');
      if(body.memberId) await assertMemberVisible(client,actor.storeId,body.memberId);
      const priorOverrides = new Map((await client.query(
        `SELECT sku_id, unit_price_minor::text AS unit_price_minor, price_override_reason, price_override_by
           FROM order_lines WHERE order_id=$1 AND price_override_reason IS NOT NULL`,
        [orderId],
      )).rows.map(row => [row.sku_id as string, row]));
      const neededScopes = new Set<PricingScope>();
      for (const line of body.lines) {
        if (line.unitPriceMinor === undefined) continue;
        const { rows: [sku] } = await client.query(
          'SELECT price_minor FROM skus WHERE id=$1', [line.skuId],
        );
        if (sku && BigInt(line.unitPriceMinor) !== BigInt(sku.price_minor)) neededScopes.add('PRICE_OVERRIDE');
      }
      let discountPreview = body.discountMinor !== undefined ? BigInt(body.discountMinor) : BigInt(order.discount_minor ?? 0);
      if (body.discountMinor !== undefined && discountPreview > 0n
        && (body.discountMinor !== String(order.discount_minor) || body.discountReason !== undefined)) {
        neededScopes.add('ORDER_DISCOUNT');
      }
      let pricingAuthorizer: string | null = null;
      if (neededScopes.size) {
        pricingAuthorizer = await resolvePricingAuthorizer(
          client, actor, body.elevationToken, [...neededScopes],
        );
      }
      let subtotal=0n;
      await client.query('DELETE FROM order_lines WHERE order_id=$1',[orderId]);
      for(const line of body.lines) {
        const {rows:[sku]}=await client.query(
          `SELECT s.id,s.spec,s.price_minor,p.name,i.pool_id FROM skus s JOIN products p ON p.id=s.product_id
             JOIN store_skus ss ON ss.sku_id=s.id AND ss.store_id=p.store_id AND ss.sellable
             JOIN inventory i ON i.sku_id=s.id AND i.pool_id=ss.pool_id
             JOIN stock_pools sp ON sp.id=i.pool_id AND sp.store_id=p.store_id
             WHERE s.id=$1 AND p.store_id=$2 AND p.status='ACTIVE' AND s.status='ACTIVE'`,[line.skuId,actor.storeId],
        );
        if(!sku) throw new BusinessError(422,'SKU_UNAVAILABLE','商品规格不可用');
        const listPrice=BigInt(sku.price_minor);
        const prior=priorOverrides.get(line.skuId);
        let unitPrice=listPrice;
        let overrideReason: string | null = null;
        let overrideBy: string | null = null;
        if(line.unitPriceMinor !== undefined) {
          unitPrice=BigInt(line.unitPriceMinor);
          if(unitPrice !== listPrice) {
            if(!line.priceOverrideReason) {
              throw new BusinessError(422,'PRICE_OVERRIDE_REASON_REQUIRED','改价须填写授权原因');
            }
            overrideReason=line.priceOverrideReason;
            overrideBy=pricingAuthorizer;
          }
        } else if(prior) {
          unitPrice=BigInt(prior.unit_price_minor);
          overrideReason=prior.price_override_reason;
          overrideBy=prior.price_override_by;
        }
        const units=milli(line.quantity);
        const lineAmount=(units*unitPrice+500n)/1000n;
        subtotal+=lineAmount;
        await client.query(
          `INSERT INTO order_lines(
             id,order_id,sku_id,pool_id,product_name,spec,quantity,
             unit_price_minor,payable_minor,list_price_minor,price_override_reason,price_override_by
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [randomUUID(),orderId,sku.id,sku.pool_id,sku.name,sku.spec,units.toString(),
            unitPrice.toString(),lineAmount.toString(),listPrice.toString(),overrideReason,overrideBy],
        );
      }
      let discount=body.discountMinor !== undefined ? BigInt(body.discountMinor) : BigInt(order.discount_minor ?? 0);
      let discountReason = body.discountReason ?? order.discount_reason ?? null;
      let discountBy = order.discount_by ?? null;
      if(body.discountMinor !== undefined || body.discountReason !== undefined) {
        if(discount > 0n) {
          if(!body.discountReason && !order.discount_reason) {
            throw new BusinessError(422,'DISCOUNT_REASON_REQUIRED','整单优惠须填写授权原因');
          }
          discountReason = body.discountReason ?? order.discount_reason;
          discountBy = neededScopes.has('ORDER_DISCOUNT') ? pricingAuthorizer : order.discount_by;
        } else {
          discountReason = null;
          discountBy = null;
        }
      }
      if(discount > subtotal) throw new BusinessError(422,'DISCOUNT_TOO_LARGE','整单优惠不能超过商品小计');
      const payable = subtotal - discount;
      await client.query(
        `UPDATE orders SET subtotal_minor=$2, discount_minor=$3, discount_reason=$4, discount_by=$5,
                payable_minor=$6, version=version+1,
                member_id=CASE WHEN $7::boolean THEN $8 ELSE member_id END
          WHERE id=$1`,
        [orderId, subtotal.toString(), discount.toString(), discountReason, discountBy, payable.toString(),
          body.memberId!==undefined, body.memberId??null],
      );
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.post('/orders/:orderId/checkout', async (request,reply) => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({expectedVersion:version,expectedPayableMinor:money}),request.body);
    const initial=await ownedOrder(pool,actor,orderId);
    return mutate(request,reply,actor,'checkout',{orderId,...body},async client => {
      await openShift(client,actor,initial.shift_id);
      const order=await ownedOrder(client,actor,orderId,true);
      checkVersion(order,body.expectedVersion,'DRAFT');
      if(order.payable_minor!==body.expectedPayableMinor) throw new BusinessError(409,'QUOTE_CHANGED','应收金额已变化，请重新报价');
      const stock=await lockStock(client,orderId);
      if(!stock.length) throw new BusinessError(409,'EMPTY_CART','请先添加商品');
      for(const line of stock) {
        if(!line.price_override_reason && line.price_minor!==line.unit_price_minor) {
          throw new BusinessError(409,'QUOTE_CHANGED','商品价格已变化，请重新报价');
        }
        const available=BigInt(line.on_hand)-BigInt(line.reserved);
        if(available<BigInt(line.quantity)) throw new BusinessError(409,'OUT_OF_STOCK','可售库存不足',{
          skuId:line.sku_id,availableQty:decimalQuantity(available),
        });
        await client.query('UPDATE inventory SET reserved=reserved+$3 WHERE pool_id=$1 AND sku_id=$2',
          [line.pool_id,line.sku_id,line.quantity]);
        await client.query("INSERT INTO reservations VALUES ($1,'HELD')",[line.line_id]);
      }
      await client.query("UPDATE orders SET status='PENDING_PAYMENT',version=version+1 WHERE id=$1",[orderId]);
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.post('/orders/:orderId/cancel', async (request,reply) => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({expectedVersion:version,reason:z.string().trim().min(1).max(200),cashNotTaken:z.boolean().optional()}),request.body);
    const {rows:[preview]}=await pool.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2',[orderId,actor.storeId]);
    if(!preview) throw new BusinessError(404,'ORDER_NOT_FOUND','未找到订单');
    if(preview.status!=='HELD') await ownedOrder(pool,actor,orderId);
    return mutate(request,reply,actor,'cancel',{orderId,...body},async client => {
      const currentShift=await client.query(
        'SELECT id FROM shifts WHERE store_id=$1 AND register_id=$2 AND closed_at IS NULL',[actor.storeId,actor.registerId],
      );
      if(!currentShift.rowCount) throw new BusinessError(409,'SHIFT_NOT_OPEN','请在当前终端开班后操作');
      const {rows:[order]}=await client.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2 FOR UPDATE',[orderId,actor.storeId]);
      if(!order) throw new BusinessError(404,'ORDER_NOT_FOUND','未找到订单');
      if(order.status!=='HELD' && order.register_id!==actor.registerId) {
        throw new BusinessError(403,'REGISTER_FORBIDDEN','请在原收银终端操作');
      }
      if(order.status!=='HELD') await openShift(client,actor,order.shift_id);
      if(order.status==='PENDING_PAYMENT' && body.cashNotTaken!==true) {
        throw new BusinessError(409,'CASH_STATUS_UNKNOWN','确认未收现金后才能取消');
      }
      if(!['DRAFT','HELD','PENDING_PAYMENT'].includes(order.status) || order.version!==body.expectedVersion) {
        throw new BusinessError(409,'ORDER_VERSION_CONFLICT','订单状态已变化，不能取消');
      }
      if(order.status==='PENDING_PAYMENT') {
        const stock=await lockStock(client,orderId);
        for(const line of stock) {
          if(line.reserve_status!=='HELD') throw new BusinessError(409,'RESERVATION_INVALID','预留状态异常，请核对订单');
          await client.query('UPDATE inventory SET reserved=reserved-$3 WHERE pool_id=$1 AND sku_id=$2',
            [line.pool_id,line.sku_id,line.quantity]);
          await client.query("UPDATE reservations SET status='RELEASED' WHERE line_id=$1",[line.line_id]);
        }
      }
      await client.query("UPDATE orders SET status='CANCELED',held_at=NULL,held_by=NULL,version=version+1 WHERE id=$1",[orderId]);
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.post('/orders/:orderId/payments', async (request,reply) => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({
      method:z.enum(['CASH','WALLET','WECHAT','ALIPAY']),
      expectedShiftId:id,
      expectedVersion:version,
      tenderedMinor:money.optional(),
      expectedWalletVersion:version.optional(),
      labOutcome:z.enum(['SUCCESS','FAIL']).default('SUCCESS'),
    }),request.body);
    if(body.method==='CASH' && body.tenderedMinor===undefined) {
      throw new BusinessError(422,'INVALID_INPUT','现金收款须填写实交金额');
    }
    const op = body.method==='CASH' ? 'cash-payment'
      : body.method==='WALLET' ? 'wallet-payment'
      : 'channel-payment';
    const initial=await ownedOrder(pool,actor,orderId);
    return mutate(request,reply,actor,op,{orderId,...body},async client => {
      if(initial.shift_id!==body.expectedShiftId) throw new BusinessError(409,'SHIFT_MISMATCH','原订单的收款班次已变化');
      await openShift(client,actor,initial.shift_id);
      const order=await ownedOrder(client,actor,orderId,true);
      if(order.status==='COMPLETED') {
        const original=await orderDetail(client,actor.storeId,orderId);
        throw new BusinessError(409,'ORDER_ALREADY_PAID','原单已收款，请查询原付款', {paymentId:original.paymentId});
      }
      checkVersion(order,body.expectedVersion,'PENDING_PAYMENT');
      const payable=BigInt(order.payable_minor);
      let tendered=payable;
      let changeMinor='0';
      let walletId: string | null = null;
      let channelRef: string | null = null;
      if(body.method==='CASH') {
        tendered=BigInt(body.tenderedMinor!);
        if(tendered<payable) throw new BusinessError(422,'INSUFFICIENT_TENDER','实交金额不足',{
          payableMinor:payable.toString(), shortageMinor:(payable-tendered).toString(),
        });
        changeMinor=(tendered-payable).toString();
      } else if(body.method==='WALLET') {
        if(!order.member_id) throw new BusinessError(422,'MEMBER_REQUIRED','钱包收款须先关联会员');
        const {rows:[wallet]}=await client.query(
          `SELECT w.id,w.balance_minor,w.reserved_minor,w.version,w.status,w.opening_status,a.can_spend
             FROM member_wallets w
             JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1
            WHERE w.member_id=$2 FOR UPDATE OF w`,
          [actor.storeId,order.member_id],
        );
        if(!wallet) throw new BusinessError(422,'WALLET_UNAVAILABLE','本店无权使用该会员钱包');
        if(wallet.status!=='ACTIVE' || wallet.opening_status!=='APPROVED' || !wallet.can_spend) {
          throw new BusinessError(409,'WALLET_SPEND_BLOCKED','钱包未核准或本店未开放扣款');
        }
        if(body.expectedWalletVersion !== undefined && wallet.version !== body.expectedWalletVersion) {
          throw new BusinessError(409,'WALLET_VERSION_CONFLICT','钱包余额已变化，请重新查询');
        }
        const available=BigInt(wallet.balance_minor)-BigInt(wallet.reserved_minor);
        if(available<payable) throw new BusinessError(422,'INSUFFICIENT_WALLET','钱包可用余额不足',{
          payableMinor:payable.toString(), availableMinor:available.toString(),
        });
        walletId=wallet.id;
      } else {
        // First-store lab channel: no live WeChat/Alipay credentials; success/fail is explicit.
        if(body.labOutcome==='FAIL') {
          throw new BusinessError(409,'CHANNEL_PAYMENT_FAILED',
            (body.method==='WECHAT'?'微信':'支付宝')+'收款未成功，请改用现金或重试扫码');
        }
        channelRef = `${body.method}-LAB-${order.number}-${order.version}`;
      }
      const stock=await lockStock(client,orderId);
      if(!stock.length || stock.some(line=>line.reserve_status!=='HELD')) {
        throw new BusinessError(409,'RESERVATION_INVALID','库存预留无效，请核对订单');
      }
      for(const line of stock) {
        const unitCost = BigInt(line.avg_cost_minor ?? 0);
        const qty = BigInt(line.quantity);
        const cogs = (qty * unitCost + 500n) / 1000n;
        await client.query('UPDATE inventory SET reserved=reserved-$3,on_hand=on_hand-$3 WHERE pool_id=$1 AND sku_id=$2',
          [line.pool_id,line.sku_id,line.quantity]);
        await client.query(
          'UPDATE order_lines SET unit_cost_minor=$2, cogs_minor=$3 WHERE id=$1',
          [line.line_id, unitCost.toString(), cogs.toString()],
        );
        await client.query("UPDATE reservations SET status='CONSUMED' WHERE line_id=$1",[line.line_id]);
        await client.query(
          `INSERT INTO inventory_movements(id,pool_id,sku_id,order_id,line_id,delta,unit_cost_minor,cogs_minor)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [randomUUID(),line.pool_id,line.sku_id,orderId,line.line_id,(-qty).toString(),
            unitCost.toString(), cogs.toString()],
        );
      }
      const paymentId=randomUUID();
      const receiptSnapshotId=randomUUID();
      if(walletId) {
        const {rows:[spent]}=await client.query(
          `UPDATE member_wallets
              SET balance_minor=balance_minor-$2, version=version+1
            WHERE id=$1 AND status='ACTIVE' AND opening_status='APPROVED'
              AND balance_minor-reserved_minor>=$2
            RETURNING balance_minor`,
          [walletId,payable.toString()],
        );
        if(!spent) throw new BusinessError(409,'WALLET_SPEND_FAILED','钱包扣款失败，请重新查询余额');
        await client.query(
          `INSERT INTO wallet_entries(id,wallet_id,store_id,kind,amount_minor,balance_after_minor,source_ref)
           VALUES ($1,$2,$3,'SPEND',$4,$5,$6)`,
          [randomUUID(),walletId,actor.storeId,(-payable).toString(),spent.balance_minor,paymentId],
        );
      }
      await client.query(
        `INSERT INTO payments(id,order_id,shift_id,staff_id,tendered_minor,received_minor,change_minor,method,wallet_id,channel_ref)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [paymentId,orderId,order.shift_id,actor.staffId,tendered.toString(),payable.toString(),changeMinor,body.method,walletId,channelRef],
      );
      if(body.method==='CASH') {
        await recordHardwareEvent(client, {
          storeId: actor.storeId, registerId: actor.registerId, staffId: actor.staffId,
          kind: 'DRAWER_OPEN', sourceRef: paymentId, note: '现金收款开匣',
        });
      }
      await client.query("UPDATE orders SET status='COMPLETED',version=version+1 WHERE id=$1",[orderId]);
      const detail=await orderDetail(client,actor.storeId,orderId);
      await client.query('INSERT INTO receipt_snapshots VALUES ($1,$2,$3)',
        [receiptSnapshotId,orderId,JSON.stringify({...detail,receiptSnapshotId})]);
      return {...detail,receiptSnapshotId,paymentStatus:'CONFIRMED'};
    });
  });

  api.post('/orders/:orderId/hold', async (request,reply) => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({expectedVersion:version}),request.body);
    const initial=await ownedOrder(pool,actor,orderId);
    return mutate(request,reply,actor,'hold-order',{orderId,...body},async client => {
      await openShift(client,actor,initial.shift_id);
      const order=await ownedOrder(client,actor,orderId,true);
      checkVersion(order,body.expectedVersion,'DRAFT');
      const lines=await client.query('SELECT id FROM order_lines WHERE order_id=$1',[orderId]);
      if(!lines.rowCount) throw new BusinessError(409,'EMPTY_CART','请先添加商品再挂单');
      await client.query(
        "UPDATE orders SET status='HELD',held_at=now(),held_by=$2,version=version+1 WHERE id=$1",
        [orderId,actor.staffId],
      );
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.post('/orders/:orderId/resume', async (request,reply) => {
    const actor=await actorFor(request);
    const {orderId}=parse(orderParams,request.params);
    const body=parse(z.object({expectedVersion:version,shiftId:id}),request.body);
    return mutate(request,reply,actor,'resume-order',{orderId,...body},async client => {
      await openShift(client,actor,body.shiftId);
      const {rows:[order]}=await client.query('SELECT * FROM orders WHERE id=$1 AND store_id=$2 FOR UPDATE',[orderId,actor.storeId]);
      if(!order) throw new BusinessError(404,'ORDER_NOT_FOUND','未找到订单');
      if(order.status!=='HELD' || order.version!==body.expectedVersion) {
        throw new BusinessError(409,'ORDER_VERSION_CONFLICT','挂单状态已变化，请重新查询',{
          version:order.version,orderStatus:order.status,
        });
      }
      await client.query(
        "UPDATE orders SET status='DRAFT',register_id=$2,shift_id=$3,staff_id=$4,held_at=NULL,held_by=NULL,version=version+1 WHERE id=$1",
        [orderId,actor.registerId,body.shiftId,actor.staffId],
      );
      return orderDetail(client,actor.storeId,orderId);
    });
  });

  api.get('/payments/:paymentId', async request => {
    const actor=await actorFor(request);
    const {paymentId}=parse(z.object({paymentId:id}),request.params);
    const {rows:[payment]}=await pool.query(
      `SELECT p.id AS "paymentId",p.order_id AS "orderId",p.method,p.wallet_id AS "walletId",
              p.channel_ref AS "channelRef",
              p.tendered_minor AS "tenderedMinor", p.received_minor AS "receivedMinor",
              p.change_minor AS "changeMinor",p.shift_id AS "saleShiftId", p.confirmed_at AS "confirmedAt"
       FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.id=$1 AND o.store_id=$2`,[paymentId,actor.storeId],
    );
    if(!payment) throw new BusinessError(404,'PAYMENT_NOT_FOUND','未找到付款记录');
    return {...payment,paymentStatus:'CONFIRMED'};
  });
}
