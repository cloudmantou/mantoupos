CREATE TABLE IF NOT EXISTS stores (
    id text PRIMARY KEY,
    name text NOT NULL,
    zone text NOT NULL
);
CREATE TABLE IF NOT EXISTS registers (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores
);
CREATE TABLE IF NOT EXISTS staff (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    name text NOT NULL,
    role text NOT NULL CHECK (role IN ('CASHIER', 'SUPERVISOR')),
    register_id text REFERENCES registers,
    salt text NOT NULL,
    password_hash text NOT NULL
);
ALTER TABLE staff ADD COLUMN IF NOT EXISTS pin_salt text;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS pin_hash text;
CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY,
    staff_id text NOT NULL REFERENCES staff,
    register_id text NOT NULL REFERENCES registers,
    expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS supervisor_elevations (
    token_hash text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    register_id text NOT NULL REFERENCES registers,
    cashier_staff_id text NOT NULL REFERENCES staff,
    supervisor_staff_id text NOT NULL REFERENCES staff,
    scopes text[] NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS supervisor_elevations_register
    ON supervisor_elevations (register_id, cashier_staff_id, expires_at DESC);
CREATE TABLE IF NOT EXISTS shifts (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    register_id text NOT NULL REFERENCES registers,
    opened_by text NOT NULL REFERENCES staff,
    business_date date NOT NULL,
    opening_cash bigint NOT NULL CHECK (opening_cash >= 0),
    opened_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS shifts_one_open_per_register ON shifts (register_id) WHERE closed_at IS NULL;

CREATE TABLE IF NOT EXISTS stock_pools (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores
);
CREATE TABLE IF NOT EXISTS products (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    name text NOT NULL,
    code text NOT NULL,
    UNIQUE (store_id, code)
);
CREATE TABLE IF NOT EXISTS skus (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES products,
    code text,
    spec text NOT NULL,
    price_minor bigint NOT NULL CHECK (price_minor >= 0)
);
CREATE TABLE IF NOT EXISTS inventory (
    pool_id text REFERENCES stock_pools,
    sku_id text REFERENCES skus,
    on_hand bigint NOT NULL CHECK (on_hand >= 0),
    reserved bigint NOT NULL DEFAULT 0 CHECK (reserved >= 0 AND reserved <= on_hand),
    PRIMARY KEY (pool_id, sku_id)
);
ALTER TABLE inventory ADD COLUMN IF NOT EXISTS avg_cost_minor bigint NOT NULL DEFAULT 0 CHECK (avg_cost_minor >= 0);

CREATE SEQUENCE IF NOT EXISTS order_number_seq;
CREATE TABLE IF NOT EXISTS orders (
    id text PRIMARY KEY,
    number bigint NOT NULL UNIQUE DEFAULT nextval('order_number_seq'),
    store_id text NOT NULL REFERENCES stores,
    register_id text NOT NULL REFERENCES registers,
    shift_id text NOT NULL REFERENCES shifts,
    staff_id text NOT NULL REFERENCES staff,
    status text NOT NULL CHECK (status IN ('DRAFT', 'PENDING_PAYMENT', 'COMPLETED', 'CANCELED')),
    version integer NOT NULL DEFAULT 1,
    payable_minor bigint NOT NULL DEFAULT 0 CHECK (payable_minor >= 0),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_store_number ON orders (store_id, number DESC);
CREATE TABLE IF NOT EXISTS order_lines (
    id text PRIMARY KEY,
    order_id text NOT NULL REFERENCES orders,
    sku_id text NOT NULL REFERENCES skus,
    pool_id text NOT NULL,
    product_name text NOT NULL,
    spec text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity > 0),
    unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
    payable_minor bigint NOT NULL CHECK (payable_minor >= 0),
    UNIQUE (order_id, sku_id),
    FOREIGN KEY (pool_id, sku_id) REFERENCES inventory (pool_id, sku_id)
);
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS list_price_minor bigint;
UPDATE order_lines SET list_price_minor = unit_price_minor WHERE list_price_minor IS NULL;
ALTER TABLE order_lines ALTER COLUMN list_price_minor SET NOT NULL;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS price_override_reason text;
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS price_override_by text REFERENCES staff;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS subtotal_minor bigint NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_reason text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS discount_by text REFERENCES staff;
UPDATE orders o SET subtotal_minor = COALESCE((
  SELECT sum(l.payable_minor) FROM order_lines l WHERE l.order_id = o.id
), o.payable_minor + o.discount_minor)
WHERE o.subtotal_minor = 0 AND (o.payable_minor > 0 OR o.discount_minor > 0);
CREATE TABLE IF NOT EXISTS reservations (
    line_id text PRIMARY KEY REFERENCES order_lines,
    status text NOT NULL CHECK (status IN ('HELD', 'CONSUMED', 'RELEASED'))
);
CREATE TABLE IF NOT EXISTS payments (
    id text PRIMARY KEY,
    order_id text NOT NULL UNIQUE REFERENCES orders,
    shift_id text NOT NULL REFERENCES shifts,
    staff_id text NOT NULL REFERENCES staff,
    tendered_minor bigint NOT NULL,
    received_minor bigint NOT NULL CHECK (received_minor >= 0),
    change_minor bigint NOT NULL CHECK (change_minor >= 0),
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    CHECK (tendered_minor = received_minor + change_minor)
);
CREATE INDEX IF NOT EXISTS payments_shift ON payments (shift_id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS method text NOT NULL DEFAULT 'CASH';
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_method_check;
ALTER TABLE payments ADD CONSTRAINT payments_method_check CHECK (method IN ('CASH', 'WALLET', 'WECHAT', 'ALIPAY'));
ALTER TABLE payments ADD COLUMN IF NOT EXISTS channel_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS payments_channel_ref
    ON payments (method, channel_ref) WHERE channel_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS receipt_snapshots (
    id text PRIMARY KEY,
    order_id text NOT NULL UNIQUE REFERENCES orders,
    content jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS inventory_movements (
    id text PRIMARY KEY,
    pool_id text NOT NULL,
    sku_id text NOT NULL,
    order_id text NOT NULL REFERENCES orders,
    line_id text NOT NULL UNIQUE REFERENCES order_lines,
    delta bigint NOT NULL CHECK (delta < 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (pool_id, sku_id) REFERENCES inventory (pool_id, sku_id)
);
CREATE INDEX IF NOT EXISTS inventory_movements_pool ON inventory_movements (pool_id, created_at DESC);
CREATE TABLE IF NOT EXISTS idempotency (
    register_id text REFERENCES registers,
    staff_id text REFERENCES staff,
    operation text,
    key text,
    fingerprint text NOT NULL,
    http_status integer,
    response jsonb,
    PRIMARY KEY (register_id, staff_id, operation, key)
);

CREATE TABLE IF NOT EXISTS receipt_print_attempts (
    id text PRIMARY KEY,
    snapshot_id text NOT NULL REFERENCES receipt_snapshots,
    register_id text NOT NULL REFERENCES registers,
    requested_by text NOT NULL REFERENCES staff,
    original_attempt_id text REFERENCES receipt_print_attempts,
    reason text,
    status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCESS','FAILED','UNKNOWN')),
    result_note text,
    reported_by text REFERENCES staff,
    created_at timestamptz NOT NULL DEFAULT now(),
    reported_at timestamptz,
    CHECK ((original_attempt_id IS NULL) = (reason IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS receipt_one_initial_print
    ON receipt_print_attempts (snapshot_id) WHERE original_attempt_id IS NULL;

CREATE TABLE IF NOT EXISTS refunds (
    id text PRIMARY KEY,
    order_id text NOT NULL REFERENCES orders,
    requested_by text NOT NULL REFERENCES staff,
    reason text NOT NULL,
    status text NOT NULL CHECK (status IN ('PENDING_APPROVAL','REJECTED','PENDING_CASH_DISBURSEMENT','COMPLETED')),
    version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS refunds_order ON refunds (order_id, created_at);

CREATE TABLE IF NOT EXISTS refund_lines (
    id text PRIMARY KEY,
    refund_id text NOT NULL REFERENCES refunds,
    order_line_id text NOT NULL REFERENCES order_lines,
    quantity bigint NOT NULL CHECK (quantity > 0),
    amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
    UNIQUE (refund_id, order_line_id)
);
CREATE INDEX IF NOT EXISTS refund_lines_order_line ON refund_lines (order_line_id);

CREATE TABLE IF NOT EXISTS refund_payments (
    id text PRIMARY KEY,
    refund_id text NOT NULL UNIQUE REFERENCES refunds,
    original_payment_id text NOT NULL REFERENCES payments,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    assigned_shift_id text REFERENCES shifts,
    assigned_register_id text REFERENCES registers,
    CHECK ((assigned_shift_id IS NULL) = (assigned_register_id IS NULL))
);
CREATE INDEX IF NOT EXISTS refund_payments_assigned_shift ON refund_payments (assigned_shift_id);

CREATE TABLE IF NOT EXISTS refund_decisions (
    id text PRIMARY KEY,
    refund_id text NOT NULL REFERENCES refunds,
    staff_id text NOT NULL REFERENCES staff,
    register_id text NOT NULL REFERENCES registers,
    shift_id text REFERENCES shifts,
    assigned_shift_id text REFERENCES shifts,
    action text NOT NULL CHECK (action IN ('APPROVE','REJECT','ASSIGN_CASH','UNASSIGN_CASH')),
    reason text NOT NULL,
    cash_not_delivered boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS refund_cash_disbursements (
    id text PRIMARY KEY,
    refund_payment_id text NOT NULL UNIQUE REFERENCES refund_payments,
    payout_shift_id text NOT NULL REFERENCES shifts,
    register_id text NOT NULL REFERENCES registers,
    staff_id text NOT NULL REFERENCES staff,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    business_date date NOT NULL,
    request_key text NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS disbursements_shift ON refund_cash_disbursements (payout_shift_id);

CREATE TABLE IF NOT EXISTS return_receipts (
    id text PRIMARY KEY,
    refund_line_id text NOT NULL REFERENCES refund_lines,
    receipt_ref text NOT NULL,
    quantity bigint NOT NULL CHECK (quantity > 0),
    disposition text NOT NULL CHECK (disposition IN ('SELLABLE','DAMAGED')),
    note text,
    staff_id text NOT NULL REFERENCES staff,
    register_id text NOT NULL REFERENCES registers,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (refund_line_id, receipt_ref)
);

ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS return_receipt_id text REFERENCES return_receipts;
ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS inventory_movements_line_id_key;
ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS inventory_movements_delta_check;
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conrelid='inventory_movements'::regclass
        AND conname='inventory_movement_direction'
    ) THEN
        ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movement_direction
            CHECK ((return_receipt_id IS NULL AND delta < 0) OR (return_receipt_id IS NOT NULL AND delta > 0));
    END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_one_sale_movement
    ON inventory_movements (line_id) WHERE return_receipt_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_one_return_movement
    ON inventory_movements (return_receipt_id) WHERE return_receipt_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shift_closures (
    id text PRIMARY KEY,
    shift_id text NOT NULL UNIQUE REFERENCES shifts,
    closed_by text NOT NULL REFERENCES staff,
    summary jsonb NOT NULL,
    closed_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stores ADD COLUMN IF NOT EXISTS merchant_id text NOT NULL DEFAULT 'MERCHANT-01';

CREATE TABLE IF NOT EXISTS categories (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    name text NOT NULL,
    sort_order integer NOT NULL DEFAULT 0,
    enabled boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id text REFERENCES categories;
ALTER TABLE products ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE products ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;
ALTER TABLE products ADD COLUMN IF NOT EXISTS single_spec boolean NOT NULL DEFAULT true;
ALTER TABLE skus ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ACTIVE';
ALTER TABLE skus ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS store_skus (
    store_id text NOT NULL REFERENCES stores,
    sku_id text NOT NULL REFERENCES skus,
    pool_id text NOT NULL REFERENCES stock_pools,
    sellable boolean NOT NULL DEFAULT true,
    PRIMARY KEY (store_id, sku_id)
);
ALTER TABLE store_skus ADD COLUMN IF NOT EXISTS reorder_qty_milli bigint
    CHECK (reorder_qty_milli IS NULL OR reorder_qty_milli >= 0);

CREATE TABLE IF NOT EXISTS catalog_codes (
    code text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('PRODUCT', 'SKU')),
    product_id text NOT NULL REFERENCES products,
    sku_id text REFERENCES skus,
    enabled boolean NOT NULL DEFAULT true,
    PRIMARY KEY (code, kind, product_id)
);

CREATE TABLE IF NOT EXISTS stock_adjustments (
    id text PRIMARY KEY,
    pool_id text NOT NULL REFERENCES stock_pools,
    sku_id text NOT NULL REFERENCES skus,
    counted_qty bigint NOT NULL CHECK (counted_qty >= 0),
    previous_on_hand bigint NOT NULL CHECK (previous_on_hand >= 0),
    delta bigint NOT NULL,
    reason text NOT NULL,
    staff_id text NOT NULL REFERENCES staff,
    created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE inventory_movements ALTER COLUMN order_id DROP NOT NULL;
ALTER TABLE inventory_movements ALTER COLUMN line_id DROP NOT NULL;
ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS adjustment_id text REFERENCES stock_adjustments;

CREATE TABLE IF NOT EXISTS suppliers (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    name text NOT NULL,
    note text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS suppliers_store ON suppliers (store_id, name);

CREATE TABLE IF NOT EXISTS purchase_receipts (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    pool_id text NOT NULL REFERENCES stock_pools,
    supplier_id text REFERENCES suppliers,
    document_ref text,
    note text,
    staff_id text NOT NULL REFERENCES staff,
    total_cost_minor bigint NOT NULL DEFAULT 0 CHECK (total_cost_minor >= 0),
    posted_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS purchase_receipts_pool ON purchase_receipts (pool_id, posted_at DESC);

CREATE TABLE IF NOT EXISTS purchase_receipt_lines (
    id text PRIMARY KEY,
    receipt_id text NOT NULL REFERENCES purchase_receipts,
    sku_id text NOT NULL REFERENCES skus,
    quantity bigint NOT NULL CHECK (quantity > 0),
    unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
    line_cost_minor bigint NOT NULL CHECK (line_cost_minor >= 0),
    UNIQUE (receipt_id, sku_id)
);

ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS purchase_receipt_line_id text REFERENCES purchase_receipt_lines;
ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS unit_cost_minor bigint CHECK (unit_cost_minor IS NULL OR unit_cost_minor >= 0);
ALTER TABLE inventory_movements ADD COLUMN IF NOT EXISTS cogs_minor bigint CHECK (cogs_minor IS NULL OR cogs_minor >= 0);
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS unit_cost_minor bigint CHECK (unit_cost_minor IS NULL OR unit_cost_minor >= 0);
ALTER TABLE order_lines ADD COLUMN IF NOT EXISTS cogs_minor bigint CHECK (cogs_minor IS NULL OR cogs_minor >= 0);
ALTER TABLE inventory_movements DROP CONSTRAINT IF EXISTS inventory_movement_direction;
ALTER TABLE inventory_movements ADD CONSTRAINT inventory_movement_direction CHECK (
    (adjustment_id IS NULL AND return_receipt_id IS NULL AND purchase_receipt_line_id IS NULL
      AND delta < 0 AND line_id IS NOT NULL AND order_id IS NOT NULL)
    OR (adjustment_id IS NULL AND return_receipt_id IS NOT NULL AND purchase_receipt_line_id IS NULL AND delta > 0)
    OR (adjustment_id IS NOT NULL AND return_receipt_id IS NULL AND purchase_receipt_line_id IS NULL
      AND line_id IS NULL AND order_id IS NULL AND delta <> 0)
    OR (purchase_receipt_line_id IS NOT NULL AND adjustment_id IS NULL AND return_receipt_id IS NULL
      AND line_id IS NULL AND order_id IS NULL AND delta > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS inventory_one_adjustment_movement
    ON inventory_movements (adjustment_id) WHERE adjustment_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inventory_one_purchase_movement
    ON inventory_movements (purchase_receipt_line_id) WHERE purchase_receipt_line_id IS NOT NULL;

ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
    CHECK (status IN ('DRAFT', 'HELD', 'PENDING_PAYMENT', 'COMPLETED', 'CANCELED'));
ALTER TABLE orders ADD COLUMN IF NOT EXISTS member_id text;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS held_at timestamptz;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS held_by text REFERENCES staff;

CREATE TABLE IF NOT EXISTS staff_role_audits (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    staff_id text NOT NULL REFERENCES staff,
    previous_role text NOT NULL,
    new_role text NOT NULL,
    changed_by text NOT NULL REFERENCES staff,
    reason text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS members (
    id text PRIMARY KEY,
    merchant_id text NOT NULL,
    member_no text NOT NULL,
    mobile_masked text NOT NULL,
    display_name text NOT NULL,
    registered_store_id text REFERENCES stores,
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
    UNIQUE (merchant_id, member_no)
);

CREATE TABLE IF NOT EXISTS member_wallets (
    id text PRIMARY KEY,
    member_id text NOT NULL UNIQUE REFERENCES members,
    merchant_id text NOT NULL,
    currency text NOT NULL DEFAULT 'CNY',
    status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'BLOCKED')),
    balance_minor bigint NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
    reserved_minor bigint NOT NULL DEFAULT 0 CHECK (reserved_minor >= 0 AND reserved_minor <= balance_minor),
    opening_status text NOT NULL CHECK (opening_status IN ('PENDING', 'APPROVED', 'BLOCKED')),
    version integer NOT NULL DEFAULT 1
);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS wallet_id text REFERENCES member_wallets;

CREATE TABLE IF NOT EXISTS wallet_store_access (
    wallet_id text NOT NULL REFERENCES member_wallets,
    store_id text NOT NULL REFERENCES stores,
    can_view boolean NOT NULL DEFAULT true,
    can_spend boolean NOT NULL DEFAULT false,
    PRIMARY KEY (wallet_id, store_id)
);

CREATE TABLE IF NOT EXISTS wallet_opening_reviews (
    id text PRIMARY KEY,
    wallet_id text NOT NULL UNIQUE REFERENCES member_wallets,
    snapshot_balance_minor bigint NOT NULL,
    ledger_net_minor bigint NOT NULL,
    difference_minor bigint NOT NULL,
    approved_balance_minor bigint NOT NULL,
    approved_by text,
    note text,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS wallet_entries (
    id text PRIMARY KEY,
    wallet_id text NOT NULL REFERENCES member_wallets,
    store_id text REFERENCES stores,
    kind text NOT NULL CHECK (kind IN ('OPENING', 'TOPUP', 'SPEND', 'REFUND', 'ADJUST')),
    amount_minor bigint NOT NULL,
    balance_after_minor bigint NOT NULL,
    source_ref text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_entry_source
    ON wallet_entries (wallet_id, kind, source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS legacy_wallet_entries (
    id text PRIMARY KEY,
    wallet_id text NOT NULL REFERENCES member_wallets,
    source_store_ref text,
    legacy_order_no text,
    amount_minor bigint NOT NULL,
    status text NOT NULL,
    occurred_at timestamptz
);

CREATE TABLE IF NOT EXISTS legacy_exceptions (
    id text PRIMARY KEY,
    kind text NOT NULL,
    source_ref text NOT NULL,
    summary text NOT NULL,
    status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'REVIEWED')),
    evidence jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE IF NOT EXISTS dining_areas (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    name text NOT NULL
);
CREATE TABLE IF NOT EXISTS dining_tables (
    id text PRIMARY KEY,
    area_id text NOT NULL REFERENCES dining_areas,
    name text NOT NULL,
    seats integer NOT NULL DEFAULT 2
);

CREATE TABLE IF NOT EXISTS wallet_topups (
    id text PRIMARY KEY,
    wallet_id text NOT NULL REFERENCES member_wallets,
    store_id text NOT NULL REFERENCES stores,
    shift_id text NOT NULL REFERENCES shifts,
    register_id text NOT NULL REFERENCES registers,
    staff_id text NOT NULL REFERENCES staff,
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    tendered_minor bigint NOT NULL CHECK (tendered_minor >= 0),
    change_minor bigint NOT NULL CHECK (change_minor >= 0),
    note text,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (tendered_minor = amount_minor + change_minor)
);
CREATE INDEX IF NOT EXISTS wallet_topups_shift ON wallet_topups (shift_id);

CREATE TABLE IF NOT EXISTS hardware_events (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    register_id text NOT NULL REFERENCES registers,
    staff_id text NOT NULL REFERENCES staff,
    kind text NOT NULL CHECK (kind IN ('DRAWER_OPEN', 'PRINT_LAB', 'SCANNER_LAB')),
    source_ref text,
    note text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hardware_events_store ON hardware_events (store_id, created_at DESC);

CREATE TABLE IF NOT EXISTS hardware_checks (
    id text PRIMARY KEY,
    store_id text NOT NULL REFERENCES stores,
    register_id text NOT NULL REFERENCES registers,
    device text NOT NULL CHECK (device IN ('SCANNER', 'PRINTER', 'DRAWER')),
    result text NOT NULL CHECK (result IN ('PASS', 'FAIL', 'SKIP')),
    note text NOT NULL,
    staff_id text NOT NULL REFERENCES staff,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS hardware_checks_store ON hardware_checks (store_id, created_at DESC);
