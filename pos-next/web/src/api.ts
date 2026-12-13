export type Shift = {
  shiftId: string;
  openingCashMinor: string;
  receivedMinor: string;
  refundedMinor: string;
  expectedCashMinor: string;
};

export type RegisterContext = {
  staffId: string;
  staffName: string;
  role: 'CASHIER' | 'SUPERVISOR';
  registerId: string;
  storeName: string;
  businessDate: string;
  shift: Shift | null;
  lastClosedShiftId: string | null;
  payoutShifts: { shiftId: string; registerId: string; businessDate: string }[];
};

export type CatalogItem = {
  productId: string;
  name: string;
  skuId: string;
  skuCode: string | null;
  spec: string;
  priceMinor: string;
  availableQty: string;
};

export type CatalogResult = {
  match: 'NONE' | 'SKU' | 'VARIANTS' | 'CANDIDATES';
  items: CatalogItem[];
};

export type OrderStatus = 'DRAFT' | 'HELD' | 'PENDING_PAYMENT' | 'CANCELED' | 'COMPLETED';

export type OrderSummary = {
  orderId: string;
  orderNo: string;
  orderStatus: OrderStatus;
  payableMinor: string;
  receivedMinor: string;
};

export type Order = OrderSummary & {
  registerId: string;
  saleShiftId: string;
  version: number;
  lines: {
    orderLineId: string;
    skuId: string;
    name: string;
    spec: string;
    quantity: string;
    listPriceMinor: string;
    unitPriceMinor: string;
    linePayableMinor: string;
    priceOverrideReason: string | null;
    priceOverrideBy: string | null;
  }[];
  subtotalMinor: string;
  discountMinor: string;
  discountReason: string | null;
  discountBy: string | null;
  tenderedMinor: string | null;
  changeMinor: string | null;
  paymentId: string | null;
  paymentMethod: 'CASH' | 'WALLET' | 'WECHAT' | 'ALIPAY' | null;
  walletId: string | null;
  channelRef: string | null;
  receiptSnapshotId: string | null;
  refundedMinor: string;
  refundReservedMinor: string;
  refundableMinor: string;
  refunds: { refundId: string; refundStatus: RefundStatus; amountMinor: string }[];
  memberId: string | null;
  memberName: string | null;
  heldAt: string | null;
};

export type MemberHit = {
  memberId: string;
  memberNo: string;
  displayName: string;
  mobileMasked: string;
  openingStatus: string;
  balanceMinor: string;
};

export type WalletView = MemberHit & {
  walletId: string;
  reservedMinor: string;
  availableMinor: string;
  walletStatus: string;
  version: number;
  canSpend: boolean;
  snapshotBalanceMinor: string;
  ledgerNetMinor: string;
  differenceMinor: string;
  openingNote: string | null;
};

export type WalletEntry = {
  entryId: string;
  kind: string;
  amountMinor: string;
  balanceAfterMinor: string | null;
  storeId: string | null;
  sourceRef: string | null;
  occurredAt: string | null;
  scope: 'CURRENT' | 'LEGACY';
  status?: string;
};

export type RefundStatus = 'PENDING_APPROVAL' | 'REJECTED' | 'PENDING_CASH_DISBURSEMENT' | 'COMPLETED';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, method = 'GET', body?: unknown, key?: string): Promise<T> {
  const headers = new Headers();
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  if (key) headers.set('Idempotency-Key', key);
  const response = await fetch('/api/v1' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store', signal: AbortSignal.timeout(10000),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok) throw new ApiError(response.status, data.code, data.message ?? '请求未完成，请重试');
  return data;
}

export function formatMoney(minor: string | null) {
  const value = BigInt(minor ?? '0');
  const magnitude = value < 0n ? -value : value;
  const whole = (magnitude / 100n).toLocaleString('zh-CN');
  return (value < 0n ? '−¥' : '¥') + whole + '.' + (magnitude % 100n).toString().padStart(2, '0');
}

export function cashMinor(input: string) {
  const value = input.trim();
  if (!/^\d{1,10}(\.\d{1,2})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString();
}
