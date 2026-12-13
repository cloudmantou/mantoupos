import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { pool } from './db.js';
import { actorFor } from './register.js';
import { BusinessError, checkStore, id, money, mutate, parse, reasonText, requireSupervisor, version } from './http.js';
import { openShift } from './order-store.js';
import { recordHardwareEvent } from './hardware.js';

async function walletForStore(storeId: string, memberId: string) {
  const { rows: [row] } = await pool.query(
    `SELECT m.id AS "memberId", m.member_no AS "memberNo", m.display_name AS "displayName",
            m.mobile_masked AS "mobileMasked", m.status AS "memberStatus",
            w.id AS "walletId", w.balance_minor::text AS "balanceMinor", w.reserved_minor::text AS "reservedMinor",
            (w.balance_minor-w.reserved_minor)::text AS "availableMinor", w.opening_status AS "openingStatus",
            w.status AS "walletStatus", w.version, a.can_view AS "canView", a.can_spend AS "canSpend",
            r.snapshot_balance_minor::text AS "snapshotBalanceMinor", r.ledger_net_minor::text AS "ledgerNetMinor",
            r.difference_minor::text AS "differenceMinor", r.note AS "openingNote"
       FROM members m
       JOIN member_wallets w ON w.member_id=m.id
       JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1
       LEFT JOIN wallet_opening_reviews r ON r.wallet_id=w.id
      WHERE m.id=$2`,
    [storeId, memberId],
  );
  if (!row || !row.canView) throw new BusinessError(404, 'MEMBER_NOT_FOUND', '未找到可查询的会员');
  return row;
}

export function memberRoutes(api: FastifyInstance) {
  api.get('/stores/:storeId/members/search', async request => {
    const actor = await actorFor(request);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const { q } = parse(z.object({ q: z.string().trim().min(1).max(40) }), request.query);
    const { rows } = await pool.query(
      `SELECT m.id AS "memberId", m.member_no AS "memberNo", m.display_name AS "displayName",
              m.mobile_masked AS "mobileMasked", w.opening_status AS "openingStatus",
              w.balance_minor::text AS "balanceMinor"
         FROM members m
         JOIN member_wallets w ON w.member_id=m.id
         JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1 AND a.can_view
        WHERE m.status='ACTIVE' AND (m.member_no=$2 OR m.mobile_masked=$2 OR m.display_name ILIKE '%'||$2||'%')
        ORDER BY m.member_no LIMIT 20`,
      [storeId, q],
    );
    return { items: rows };
  });

  api.get('/stores/:storeId/members/:memberId/wallet', async request => {
    const actor = await actorFor(request);
    const { storeId, memberId } = parse(z.object({ storeId: id, memberId: id }), request.params);
    checkStore(actor, storeId);
    return walletForStore(storeId, memberId);
  });

  api.get('/stores/:storeId/wallets', async request => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId } = parse(z.object({ storeId: id }), request.params);
    checkStore(actor, storeId);
    const { rows } = await pool.query(
      `SELECT m.id AS "memberId", m.member_no AS "memberNo", m.display_name AS "displayName",
              w.id AS "walletId", w.balance_minor::text AS "balanceMinor",
              (w.balance_minor-w.reserved_minor)::text AS "availableMinor",
              w.opening_status AS "openingStatus", w.status AS "walletStatus",
              a.can_view AS "canView", a.can_spend AS "canSpend"
         FROM wallet_store_access a
         JOIN member_wallets w ON w.id=a.wallet_id
         JOIN members m ON m.id=w.member_id
        WHERE a.store_id=$1
        ORDER BY m.member_no`,
      [storeId],
    );
    return { items: rows };
  });

  api.put('/stores/:storeId/wallets/:walletId/access', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId, walletId } = parse(z.object({ storeId: id, walletId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      canSpend: z.boolean(),
      reason: reasonText,
    }), request.body);
    return mutate(request, reply, actor, 'wallet-access', { storeId, walletId, ...body }, async client => {
      const { rows: [wallet] } = await client.query(
        `SELECT w.id, w.opening_status, w.status FROM member_wallets w
          JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1
         WHERE w.id=$2 FOR UPDATE OF w`,
        [storeId, walletId],
      );
      if (!wallet) throw new BusinessError(404, 'WALLET_NOT_FOUND', '未找到本店可管理的钱包');
      if (body.canSpend && (wallet.opening_status !== 'APPROVED' || wallet.status !== 'ACTIVE')) {
        throw new BusinessError(409, 'WALLET_SPEND_BLOCKED', '仅已核准且正常的钱包可开放扣款');
      }
      const { rows: [saved] } = await client.query(
        `UPDATE wallet_store_access SET can_spend=$3
          WHERE wallet_id=$1 AND store_id=$2
          RETURNING wallet_id AS "walletId", can_view AS "canView", can_spend AS "canSpend"`,
        [walletId, storeId, body.canSpend],
      );
      return { ...saved, reason: body.reason };
    });
  });

  api.get('/wallets/:walletId/entries', async request => {
    const actor = await actorFor(request);
    const { walletId } = parse(z.object({ walletId: id }), request.params);
    const query = parse(z.object({ scope: z.enum(['current', 'legacy', 'all']).default('all') }), request.query);
    const access = await pool.query(
      'SELECT can_view FROM wallet_store_access WHERE wallet_id=$1 AND store_id=$2',
      [walletId, actor.storeId],
    );
    if (!access.rows[0]?.can_view) throw new BusinessError(403, 'WALLET_FORBIDDEN', '当前门店无权查看此钱包');
    const current = query.scope === 'legacy' ? [] : (await pool.query(
      `SELECT id AS "entryId", kind, amount_minor::text AS "amountMinor", balance_after_minor::text AS "balanceAfterMinor",
              store_id AS "storeId", source_ref AS "sourceRef", created_at AS "occurredAt", 'CURRENT' AS scope
         FROM wallet_entries WHERE wallet_id=$1 ORDER BY created_at, id`,
      [walletId],
    )).rows;
    const legacy = query.scope === 'current' ? [] : (await pool.query(
      `SELECT id AS "entryId", 'LEGACY' AS kind, amount_minor::text AS "amountMinor", NULL AS "balanceAfterMinor",
              source_store_ref AS "storeId", legacy_order_no AS "sourceRef", occurred_at AS "occurredAt",
              status, 'LEGACY' AS scope
         FROM legacy_wallet_entries WHERE wallet_id=$1 ORDER BY occurred_at, id`,
      [walletId],
    )).rows;
    return { walletId, items: [...legacy, ...current] };
  });

  api.post('/stores/:storeId/wallets/:walletId/adjustments', async (request, reply) => {
    const actor = await actorFor(request);
    requireSupervisor(actor);
    const { storeId, walletId } = parse(z.object({ storeId: id, walletId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      amountMinor: z.string().regex(/^-?(0|[1-9]\d{0,11})$/),
      expectedWalletVersion: version,
      reason: reasonText,
    }), request.body);
    if (body.amountMinor === '0' || body.amountMinor === '-0') {
      throw new BusinessError(422, 'INVALID_INPUT', '调整金额不能为 0');
    }
    return mutate(request, reply, actor, 'wallet-adjust', { storeId, walletId, ...body }, async client => {
      const { rows: [wallet] } = await client.query(
        `SELECT w.id, w.balance_minor, w.reserved_minor, w.version, w.status, a.can_view
           FROM member_wallets w
           JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1
          WHERE w.id=$2 FOR UPDATE OF w`,
        [storeId, walletId],
      );
      if (!wallet?.can_view) throw new BusinessError(404, 'WALLET_NOT_FOUND', '未找到本店可调整的钱包');
      if (wallet.status !== 'ACTIVE') {
        throw new BusinessError(409, 'WALLET_ADJUST_BLOCKED', '仅正常状态钱包可做余款调整');
      }
      if (wallet.version !== body.expectedWalletVersion) {
        throw new BusinessError(409, 'WALLET_VERSION_CONFLICT', '钱包余额已变化，请重新查询');
      }
      const delta = BigInt(body.amountMinor);
      const nextBalance = BigInt(wallet.balance_minor) + delta;
      if (nextBalance < 0n) {
        throw new BusinessError(422, 'INSUFFICIENT_WALLET', '调整后余额不能为负', {
          balanceMinor: wallet.balance_minor.toString(),
          amountMinor: body.amountMinor,
        });
      }
      if (nextBalance < BigInt(wallet.reserved_minor)) {
        throw new BusinessError(422, 'WALLET_RESERVED', '调整后余额不能低于已预留金额');
      }
      const adjustId = randomUUID();
      const { rows: [saved] } = await client.query(
        `UPDATE member_wallets SET balance_minor=$2, version=version+1
          WHERE id=$1 RETURNING balance_minor, version`,
        [walletId, nextBalance.toString()],
      );
      await client.query(
        `INSERT INTO wallet_entries(id,wallet_id,store_id,kind,amount_minor,balance_after_minor,source_ref)
         VALUES ($1,$2,$3,'ADJUST',$4,$5,$6)`,
        [randomUUID(), walletId, storeId, body.amountMinor, saved.balance_minor, adjustId],
      );
      return {
        adjustId,
        walletId,
        amountMinor: body.amountMinor,
        balanceMinor: saved.balance_minor.toString(),
        version: saved.version,
        reason: body.reason,
      };
    });
  });

  api.post('/stores/:storeId/wallets/:walletId/topups', async (request, reply) => {
    const actor = await actorFor(request);
    const { storeId, walletId } = parse(z.object({ storeId: id, walletId: id }), request.params);
    checkStore(actor, storeId);
    const body = parse(z.object({
      shiftId: id,
      amountMinor: money,
      tenderedMinor: money,
      expectedWalletVersion: version,
      note: z.string().trim().min(1).max(120).optional(),
    }), request.body);
    if (BigInt(body.amountMinor) <= 0n) {
      throw new BusinessError(422, 'INVALID_INPUT', '充值金额须大于 0');
    }
    if (BigInt(body.tenderedMinor) < BigInt(body.amountMinor)) {
      throw new BusinessError(422, 'INSUFFICIENT_TENDER', '实交现金不足充值金额', {
        amountMinor: body.amountMinor,
        tenderedMinor: body.tenderedMinor,
      });
    }
    return mutate(request, reply, actor, 'wallet-topup', { storeId, walletId, ...body }, async client => {
      await openShift(client, actor, body.shiftId);
      const { rows: [wallet] } = await client.query(
        `SELECT w.id, w.balance_minor, w.version, w.status, w.opening_status, a.can_view
           FROM member_wallets w
           JOIN wallet_store_access a ON a.wallet_id=w.id AND a.store_id=$1
          WHERE w.id=$2 FOR UPDATE OF w`,
        [storeId, walletId],
      );
      if (!wallet?.can_view) throw new BusinessError(404, 'WALLET_NOT_FOUND', '未找到本店可充值的钱包');
      if (wallet.status !== 'ACTIVE' || wallet.opening_status !== 'APPROVED') {
        throw new BusinessError(409, 'WALLET_TOPUP_BLOCKED', '仅已核准且正常的钱包可充值');
      }
      if (wallet.version !== body.expectedWalletVersion) {
        throw new BusinessError(409, 'WALLET_VERSION_CONFLICT', '钱包余额已变化，请重新查询');
      }
      const changeMinor = (BigInt(body.tenderedMinor) - BigInt(body.amountMinor)).toString();
      const topupId = randomUUID();
      const { rows: [credited] } = await client.query(
        `UPDATE member_wallets
            SET balance_minor=balance_minor+$2, version=version+1
          WHERE id=$1 AND status='ACTIVE' AND opening_status='APPROVED'
          RETURNING balance_minor, version`,
        [walletId, body.amountMinor],
      );
      if (!credited) throw new BusinessError(409, 'WALLET_TOPUP_FAILED', '钱包充值失败，请重新查询');
      await client.query(
        `INSERT INTO wallet_entries(id,wallet_id,store_id,kind,amount_minor,balance_after_minor,source_ref)
         VALUES ($1,$2,$3,'TOPUP',$4,$5,$6)`,
        [randomUUID(), walletId, storeId, body.amountMinor, credited.balance_minor, topupId],
      );
      await client.query(
        `INSERT INTO wallet_topups(id,wallet_id,store_id,shift_id,register_id,staff_id,amount_minor,tendered_minor,change_minor,note)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [topupId, walletId, storeId, body.shiftId, actor.registerId, actor.staffId,
          body.amountMinor, body.tenderedMinor, changeMinor, body.note ?? null],
      );
      await recordHardwareEvent(client, {
        storeId, registerId: actor.registerId, staffId: actor.staffId,
        kind: 'DRAWER_OPEN', sourceRef: topupId, note: '钱包现金充值开匣',
      });
      return {
        topupId,
        walletId,
        amountMinor: body.amountMinor,
        tenderedMinor: body.tenderedMinor,
        changeMinor,
        balanceMinor: credited.balance_minor.toString(),
        version: credited.version,
        shiftId: body.shiftId,
      };
    });
  });
}
