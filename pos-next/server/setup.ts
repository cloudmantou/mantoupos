import { randomBytes, scryptSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pool, transaction } from './db.js';

const credentialsFile = new URL('../.local/test-credentials.json', import.meta.url);
const accounts = [
  { id: 'CASHIER-01', name: '收银员 01', role: 'CASHIER', register: 'T1' },
  { id: 'CASHIER-02', name: '收银员 02', role: 'CASHIER', register: 'T2' },
  { id: 'SUPERVISOR-01', name: '主管 01', role: 'SUPERVISOR', register: null },
] as const;

type Credentials = Record<string, string> & { pins?: Record<string, string> };
try {
  let passwords: Credentials;
  try {
    passwords = JSON.parse(await readFile(credentialsFile, 'utf-8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    passwords = Object.fromEntries(accounts.map(a => [a.id, randomBytes(12).toString('base64url')]));
    await writeFile(credentialsFile, JSON.stringify(passwords, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  }
  for (const a of accounts) {
    if (!passwords[a.id] || typeof passwords[a.id] !== 'string') throw new Error('本机测试凭据不完整');
  }

  const ddl = await readFile(new URL('./schema.sql', import.meta.url), 'utf-8');
  await transaction(async client => {
    const db = await client.query('SELECT current_database() AS name, inet_server_addr() IS NULL AS local');
    if (db.rows[0].name !== 'pos_next_test' || !db.rows[0].local) throw new Error('只允许初始化本机 pos_next_test');
    await client.query(ddl);
    await client.query(
      "INSERT INTO stores VALUES ('STORE-01','首店现金演练店','Asia/Taipei') ON CONFLICT DO NOTHING",
    );
    await client.query("INSERT INTO registers VALUES ('T1','STORE-01'),('T2','STORE-01') ON CONFLICT DO NOTHING");
    await client.query("INSERT INTO stock_pools VALUES ('POOL-01','STORE-01') ON CONFLICT DO NOTHING");
    await client.query(
      "INSERT INTO products VALUES ('PRODUCT-X','STORE-01','商品 X','0200000000011'), " +
      "('PRODUCT-Y','STORE-01','商品 Y','Y-TEST') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO skus VALUES ('SKU-X','PRODUCT-X',NULL,'默认规格',3000), " +
      "('SKU-YA','PRODUCT-Y','2000000000022','标准',2000), ('SKU-YB','PRODUCT-Y','2000000000039','加大',2500) " +
      'ON CONFLICT DO NOTHING',
    );
    await client.query(
      "INSERT INTO inventory(pool_id,sku_id,on_hand) VALUES ('POOL-01','SKU-X',6000), " +
      "('POOL-01','SKU-YA',4000),('POOL-01','SKU-YB',1000) ON CONFLICT DO NOTHING",
    );
    const pins: Record<string, string> = { ...(passwords.pins ?? {}) };
    for (const account of accounts) {
      const salt = randomBytes(16).toString('hex');
      const hash = scryptSync(passwords[account.id], salt, 64).toString('hex');
      await client.query(
        "INSERT INTO staff(id,store_id,name,role,register_id,salt,password_hash) VALUES ($1,'STORE-01',$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        [account.id, account.name, account.role, account.register, salt, hash],
      );
      if (account.role === 'SUPERVISOR') {
        if (!pins[account.id]) pins[account.id] = passwords[account.id];
        const pinSalt = randomBytes(16).toString('hex');
        const pinHash = scryptSync(pins[account.id], pinSalt, 64).toString('hex');
        await client.query(
          "UPDATE staff SET pin_salt=$2, pin_hash=$3 WHERE id=$1 AND role='SUPERVISOR'",
          [account.id, pinSalt, pinHash],
        );
      }
    }
    if (!passwords.pins) {
      passwords.pins = pins;
      await writeFile(credentialsFile, JSON.stringify(passwords, null, 2) + '\n', { mode: 0o600 });
    }
    await client.query("UPDATE stores SET merchant_id='MERCHANT-01' WHERE id='STORE-01'");
    await client.query(
      "INSERT INTO categories VALUES ('CAT-TEST','STORE-01','演练商品',1,true,1) ON CONFLICT DO NOTHING",
    );
    await client.query(
      "UPDATE products SET category_id='CAT-TEST', status='ACTIVE', single_spec=(id='PRODUCT-X') WHERE store_id='STORE-01'",
    );
    await client.query(
      "INSERT INTO store_skus(store_id,sku_id,pool_id,sellable) VALUES " +
      "('STORE-01','SKU-X','POOL-01',true),('STORE-01','SKU-YA','POOL-01',true),('STORE-01','SKU-YB','POOL-01',true) " +
      'ON CONFLICT DO NOTHING',
    );
    await client.query(
      "INSERT INTO catalog_codes(code,kind,product_id,sku_id) VALUES " +
      "('0200000000011','PRODUCT','PRODUCT-X',NULL)," +
      "('Y-TEST','PRODUCT','PRODUCT-Y',NULL)," +
      "('2000000000022','SKU','PRODUCT-Y','SKU-YA')," +
      "('2000000000039','SKU','PRODUCT-Y','SKU-YB') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO members VALUES " +
      "('MEMBER-01','MERCHANT-01','M0001','138****0001','测试会员甲','STORE-01','ACTIVE')," +
      "('MEMBER-02','MERCHANT-01','M0002','138****0002','测试会员乙','STORE-01','ACTIVE') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO member_wallets VALUES " +
      "('WALLET-01','MEMBER-01','MERCHANT-01','CNY','ACTIVE',5000,0,'APPROVED',1)," +
      "('WALLET-02','MEMBER-02','MERCHANT-01','CNY','BLOCKED',12000,0,'BLOCKED',1) ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO wallet_store_access VALUES ('WALLET-01','STORE-01',true,true),('WALLET-02','STORE-01',true,false) ON CONFLICT DO NOTHING",
    );
    await client.query(
      "UPDATE wallet_store_access SET can_spend=true WHERE wallet_id='WALLET-01' AND store_id='STORE-01'",
    );
    await client.query(
      "UPDATE wallet_store_access SET can_spend=false WHERE wallet_id='WALLET-02' AND store_id='STORE-01'",
    );
    await client.query(
      "INSERT INTO wallet_opening_reviews VALUES " +
      "('OPEN-01','WALLET-01',5000,5000,0,5000,'SUPERVISOR-01','期初与流水净额一致')," +
      "('OPEN-02','WALLET-02',12000,8000,4000,12000,NULL,'当前余额与历史流水净额不一致，暂停扣款') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO wallet_entries VALUES " +
      "('WENTRY-01','WALLET-01','STORE-01','OPENING',5000,5000,'OPEN-01',now()) ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO legacy_wallet_entries VALUES " +
      "('LEGACY-W-01','WALLET-01','STORE-01','OLD-1001',5000,'A',now() - interval '20 days')," +
      "('LEGACY-W-02','WALLET-02','0','OLD-2001',8000,'A',now() - interval '12 days') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO legacy_exceptions(id,kind,source_ref,summary,status,evidence) VALUES " +
      "('EX-WALLET-02','WALLET_OPENING','MEMBER-02','测试会员乙当前余额与历史流水净额不一致，钱包扣款保持关闭','OPEN'," +
      "'{\"snapshotBalanceMinor\":\"12000\",\"ledgerNetMinor\":\"8000\",\"differenceMinor\":\"4000\"}'::jsonb)," +
      "('EX-STOCK-Y','INVENTORY_OPENING','PRODUCT-Y','多规格商品期初按 SKU 核对，商品合计仅作对照','OPEN'," +
      "'{\"skuOnHand\":{\"SKU-YA\":\"4\",\"SKU-YB\":\"1\"}}'::jsonb) ON CONFLICT DO NOTHING",
    );
    await client.query("INSERT INTO dining_areas VALUES ('AREA-01','STORE-01','历史堂食区') ON CONFLICT DO NOTHING");
    await client.query(
      "INSERT INTO dining_tables VALUES ('TABLE-01','AREA-01','A1',4),('TABLE-02','AREA-01','A2',2) ON CONFLICT DO NOTHING",
    );
    await client.query(
      "INSERT INTO suppliers VALUES ('SUP-01','STORE-01','演练供应商','本机入库测试') ON CONFLICT DO NOTHING",
    );
    await client.query(
      "UPDATE store_skus SET reorder_qty_milli=2000 WHERE store_id='STORE-01' AND sku_id='SKU-X' AND reorder_qty_milli IS NULL",
    );
  });
  console.log('本机测试数据已就绪，测试登录凭据位于 .local/test-credentials.json。');
} finally {
  await pool.end();
}
