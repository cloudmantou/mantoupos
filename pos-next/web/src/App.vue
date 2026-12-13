<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ApiError, api, cashMinor, formatMoney } from './api.js';
import type { CatalogItem, CatalogResult, MemberHit, Order, OrderStatus, OrderSummary, RegisterContext, WalletEntry, WalletView } from './api.js';
import ReceiptPanel from './ReceiptPanel.vue';
import RefundPanel from './RefundPanel.vue';
import ShiftPanel from './ShiftPanel.vue';
import AdminPanel from './AdminPanel.vue';

type PaymentMethod = 'CASH' | 'WALLET' | 'WECHAT' | 'ALIPAY';
type PaymentAttempt = {
  orderId: string;
  key: string;
  body: {
    method: PaymentMethod;
    expectedShiftId: string;
    expectedVersion: number;
    tenderedMinor?: string;
    expectedWalletVersion?: number;
    labOutcome?: 'SUCCESS' | 'FAIL';
  };
};

const storePath = '/stores/STORE-01';
const requestedRegister = new URLSearchParams(location.search).get('terminal');
const registerId = ref(requestedRegister === 'T2' ? 'T2' : 'T1');
const staffId = ref('');
const password = ref('');
const opening = ref('200.00');
const register = ref<RegisterContext | null>(null);
const order = ref<Order | null>(null);
const query = ref('');
const results = ref<CatalogResult>({ match: 'NONE', items: [] });
const tender = ref('');
const pending = ref<PaymentAttempt | null>(null);
const active = ref(false);
const loading = ref(true);
const error = ref('');
const historyVisible = ref(false);
const history = ref<OrderSummary[]>([]);
const operationPanel = ref<'receipt' | 'refund' | 'shift' | 'admin' | 'holds' | null>(null);
const heldOrders = ref<OrderSummary[]>([]);
const memberQuery = ref('');
const memberHits = ref<MemberHit[]>([]);
const wallet = ref<WalletView | null>(null);
const walletEntries = ref<WalletEntry[]>([]);
const topupAmount = ref('50.00');
const topupTender = ref('50.00');
const discountYuan = ref('0.00');
const discountReason = ref('整单优惠');
const overrideSkuId = ref('');
const overridePrice = ref('');
const overrideReason = ref('主管授权改价');
const elevationToken = ref('');
const elevationExpiresAt = ref('');
const elevationSupervisor = ref('');
const elevationVisible = ref(false);
const elevationPin = ref('');
const elevationSupervisorId = ref('SUPERVISOR-01');
const elevationPending = ref<'override' | 'discount' | null>(null);
const inspectedShiftId = ref('');
const cancelVisible = ref(false);
const cashNotTaken = ref(false);
const scanner = ref<HTMLInputElement | null>(null);
const tenderInput = ref<HTMLInputElement | null>(null);

const statusLabel: Record<OrderStatus, string> = {
  DRAFT: '草稿', HELD: '已挂单', PENDING_PAYMENT: '已锁库 · 待收款', CANCELED: '已取消', COMPLETED: '已收款',
};
const shift = computed(() => register.value?.shift);
const payable = computed(() => order.value?.payableMinor ?? '0');
const change = computed(() => {
  const amount = cashMinor(tender.value);
  return amount === null || BigInt(amount) < BigInt(payable.value)
    ? '0' : (BigInt(amount) - BigInt(payable.value)).toString();
});
const canEdit = computed(() => Boolean(shift.value) && !active.value && !pending.value &&
  (!order.value || (order.value.orderStatus === 'DRAFT' && order.value.registerId === register.value?.registerId)));
const ownsOrder = computed(() => order.value?.registerId === register.value?.registerId);

function storageKey(type: 'order' | 'payment') {
  return 'pos-next:' + (register.value?.registerId ?? registerId.value) + ':' + type;
}

function showOrder(detail: Order | null) {
  order.value = detail;
  if (detail) localStorage.setItem(storageKey('order'), detail.orderId);
  else localStorage.removeItem(storageKey('order'));
}

function rememberPayment(attempt: PaymentAttempt | null) {
  if (attempt) localStorage.setItem(storageKey('payment'), JSON.stringify(attempt));
  else localStorage.removeItem(storageKey('payment'));
  pending.value = attempt;
}

const canPayWallet = computed(() => Boolean(
  order.value?.memberId && wallet.value?.canSpend && wallet.value.openingStatus === 'APPROVED'
    && wallet.value.walletStatus === 'ACTIVE'
    && BigInt(wallet.value.availableMinor) >= BigInt(payable.value),
));

async function act(operation: () => Promise<void>) {
  if (active.value) return;
  active.value = true;
  error.value = '';
  try {
    await operation();
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === 'AUTH_REQUIRED') {
      register.value = null;
      order.value = null;
      pending.value = null;
    }
    error.value = reason instanceof ApiError ? reason.message : '连接中断，请稍后再试。';
  } finally {
    active.value = false;
  }
}

async function refreshContext() {
  register.value = await api<RegisterContext>(storePath + '/register-context');
  registerId.value = register.value.registerId;
}

async function search(value = query.value) {
  results.value = await api<CatalogResult>(storePath + '/catalog/search?q=' + encodeURIComponent(value));
}

async function restore() {
  const payment = localStorage.getItem(storageKey('payment'));
  pending.value = payment ? JSON.parse(payment) : null;
  const currentId = pending.value?.orderId ?? localStorage.getItem(storageKey('order'));
  if (currentId) {
    try {
      await checkOrder(currentId);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 404 && !pending.value) showOrder(null);
      else throw reason;
    }
  }
  await search('');
}

onMounted(async () => {
  await act(async () => {
    try {
      await refreshContext();
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 401) return;
      throw reason;
    }
    if (shift.value) await restore();
  });
  loading.value = false;
});

function login() {
  return act(async () => {
    await api('/auth/sessions', 'POST', { staffId: staffId.value.trim(), registerId: registerId.value, password: password.value });
    password.value = '';
    await refreshContext();
    if (shift.value) await restore();
  });
}

function logout() {
  return act(async () => {
    await api('/auth/session', 'DELETE');
    register.value = null;
    pending.value = null;
    order.value = null;
    tender.value = '';
    query.value = '';
    historyVisible.value = false;
    operationPanel.value = null;
  });
}

function openShift() {
  return act(async () => {
    const openingCashMinor = cashMinor(opening.value);
    if (openingCashMinor === null) {
      error.value = '请输入有效的期初现金金额';
      return;
    }
    await api(storePath + '/shifts', 'POST', { openingCashMinor }, crypto.randomUUID());
    await refreshContext();
    await restore();
  });
}

function cartPayload(current: Order, nextLines: Map<string, string>, extras: {
  discountMinor?: string;
  discountReason?: string;
  priceBySku?: Record<string, { unitPriceMinor: string; priceOverrideReason: string }>;
  elevationToken?: string;
} = {}) {
  const payload: {
    expectedVersion: number;
    lines: {
      skuId: string;
      quantity: string;
      unitPriceMinor?: string;
      priceOverrideReason?: string;
    }[];
    discountMinor?: string;
    discountReason?: string;
    elevationToken?: string;
  } = {
    expectedVersion: current.version,
    lines: Array.from(nextLines, ([id, value]) => {
      const existing = current.lines.find(line => line.skuId === id);
      const forced = extras.priceBySku?.[id];
      if (forced) {
        return { skuId: id, quantity: value, unitPriceMinor: forced.unitPriceMinor, priceOverrideReason: forced.priceOverrideReason };
      }
      if (existing?.priceOverrideReason) {
        return {
          skuId: id,
          quantity: value,
          unitPriceMinor: existing.unitPriceMinor,
          priceOverrideReason: existing.priceOverrideReason,
        };
      }
      return { skuId: id, quantity: value };
    }),
  };
  if (extras.discountMinor !== undefined) {
    payload.discountMinor = extras.discountMinor;
    payload.discountReason = extras.discountReason;
  }
  if (extras.elevationToken) payload.elevationToken = extras.elevationToken;
  return payload;
}

function elevationStillValid() {
  return Boolean(elevationToken.value && elevationExpiresAt.value
    && new Date(elevationExpiresAt.value).getTime() > Date.now() + 5000);
}

async function ensureElevation(scopes: ('PRICE_OVERRIDE' | 'ORDER_DISCOUNT')[]) {
  if (register.value?.role === 'SUPERVISOR') return undefined;
  if (elevationStillValid()) return elevationToken.value;
  elevationPending.value = scopes.includes('PRICE_OVERRIDE') ? 'override' : 'discount';
  elevationVisible.value = true;
  elevationPin.value = '';
  throw new ApiError(403, 'SUPERVISOR_REQUIRED', '请先完成主管 PIN 授权');
}

function submitElevation() {
  return act(async () => {
    const pendingAction = elevationPending.value;
    const scopes: ('PRICE_OVERRIDE' | 'ORDER_DISCOUNT')[] =
      pendingAction === 'override' ? ['PRICE_OVERRIDE', 'ORDER_DISCOUNT'] : ['ORDER_DISCOUNT', 'PRICE_OVERRIDE'];
    const granted = await api<{
      elevationToken: string; expiresAt: string; supervisorName: string;
    }>('/auth/supervisor-elevation', 'POST', {
      supervisorStaffId: elevationSupervisorId.value.trim(),
      pin: elevationPin.value,
      scopes,
      ttlSeconds: 300,
    });
    elevationToken.value = granted.elevationToken;
    elevationExpiresAt.value = granted.expiresAt;
    elevationSupervisor.value = granted.supervisorName;
    elevationVisible.value = false;
    elevationPin.value = '';
    if (pendingAction === 'override') await applyPriceOverride(true);
    else if (pendingAction === 'discount') await applyDiscount(true);
    elevationPending.value = null;
  });
}

function openDrawer() {
  return act(async () => {
    if (!shift.value) return;
    await api(storePath + '/hardware/drawer-open', 'POST', {
      shiftId: shift.value.shiftId,
      reason: '收银台手动开匣',
    }, crypto.randomUUID());
  });
}

async function updateLine(skuId: string, delta: number) {
  if (!shift.value) return;
  if (!order.value) {
    showOrder(await api<Order>('/orders', 'POST', { storeId: 'STORE-01', shiftId: shift.value.shiftId }, crypto.randomUUID()));
  }
  const current = order.value!;
  if (current.orderStatus !== 'DRAFT' || !ownsOrder.value) return;
  const lines = new Map(current.lines.map(line => [line.skuId, line.quantity]));
  const quantity = Math.round((Number(lines.get(skuId) ?? '0') + delta) * 1000) / 1000;
  if (quantity > 0) lines.set(skuId, String(quantity));
  else lines.delete(skuId);
  try {
    showOrder(await api<Order>('/orders/' + current.orderId + '/cart', 'PUT', cartPayload(current, lines)));
  } catch (reason) {
    if (reason instanceof ApiError && reason.code === 'ORDER_VERSION_CONFLICT') await checkOrder(current.orderId);
    throw reason;
  }
}

async function applyDiscount(fromElevation = false) {
  const runBody = async () => {
    const current = order.value;
    if (!current || !shift.value || current.orderStatus !== 'DRAFT' || !ownsOrder.value) return;
    const discountMinor = cashMinor(discountYuan.value);
    if (discountMinor === null) { error.value = '请输入有效优惠金额'; return; }
    const token = BigInt(discountMinor) > 0n
      ? await ensureElevation(['ORDER_DISCOUNT'])
      : undefined;
    const lines = new Map(current.lines.map(line => [line.skuId, line.quantity]));
    showOrder(await api<Order>('/orders/' + current.orderId + '/cart', 'PUT', cartPayload(current, lines, {
      discountMinor,
      discountReason: discountReason.value.trim() || undefined,
      elevationToken: token,
    })));
  };
  if (fromElevation) return runBody();
  return act(runBody);
}

async function applyPriceOverride(fromElevation = false) {
  const runBody = async () => {
    const current = order.value;
    if (!current || !shift.value || current.orderStatus !== 'DRAFT' || !ownsOrder.value) return;
    if (!overrideSkuId.value) { error.value = '请选择要改价的商品行'; return; }
    const unitPriceMinor = cashMinor(overridePrice.value);
    if (unitPriceMinor === null) { error.value = '请输入有效改价金额'; return; }
    if (!overrideReason.value.trim()) { error.value = '请填写改价原因'; return; }
    const lines = new Map(current.lines.map(line => [line.skuId, line.quantity]));
    if (!lines.has(overrideSkuId.value)) { error.value = '购物车中没有该商品'; return; }
    const existing = current.lines.find(line => line.skuId === overrideSkuId.value);
    const needsAuth = Boolean(existing && existing.listPriceMinor !== unitPriceMinor);
    const token = needsAuth ? await ensureElevation(['PRICE_OVERRIDE']) : undefined;
    showOrder(await api<Order>('/orders/' + current.orderId + '/cart', 'PUT', cartPayload(current, lines, {
      priceBySku: {
        [overrideSkuId.value]: {
          unitPriceMinor,
          priceOverrideReason: overrideReason.value.trim(),
        },
      },
      elevationToken: token,
    })));
  };
  if (fromElevation) return runBody();
  return act(runBody);
}

function scan() {
  if (!canEdit.value) return;
  return act(async () => {
    const value = query.value.trim();
    await search(value);
    const match = results.value.items[0];
    const exact = results.value.match === 'SKU' && match && (match.skuCode === value || results.value.items.length === 1);
    if (exact && match) {
      await updateLine(match.skuId, 1);
      await api(storePath + '/hardware/scan-events', 'POST', {
        code: value, skuId: match.skuId, note: '销售扫码',
      }, crypto.randomUUID()).catch(() => undefined);
      query.value = '';
      await search('');
    }
    scanner.value?.focus();
  });
}

function add(item: CatalogItem) {
  if (!canEdit.value) return;
  return act(async () => {
    await updateLine(item.skuId, 1);
    query.value = '';
    await search('');
    scanner.value?.focus();
  });
}

function checkout() {
  return act(async () => {
    const current = order.value;
    if (!current || !ownsOrder.value || !current.lines.length || current.orderStatus !== 'DRAFT') return;
    try {
      showOrder(await api<Order>('/orders/' + current.orderId + '/checkout', 'POST', {
        expectedVersion: current.version, expectedPayableMinor: current.payableMinor,
      }, crypto.randomUUID()));
    } catch (reason) {
      // A lost response can leave a committed reservation. Refresh before the next action.
      if (!(reason instanceof ApiError) || reason.code === 'ORDER_VERSION_CONFLICT') await checkOrder(current.orderId);
      if (reason instanceof ApiError && reason.code === 'OUT_OF_STOCK') await search();
      if (reason instanceof ApiError && reason.code === 'QUOTE_CHANGED') await updateLine(current.lines[0].skuId, 0);
      throw reason;
    }
    await search();
    tenderInput.value?.focus();
  });
}

function cancel() {
  return act(async () => {
    const current = order.value;
    if (!current || !ownsOrder.value || pending.value) return;
    showOrder(await api<Order>('/orders/' + current.orderId + '/cancel', 'POST', {
      expectedVersion: current.version, reason: '收银员取消订单', cashNotTaken: cashNotTaken.value,
    }, crypto.randomUUID()));
    cancelVisible.value = false;
    cashNotTaken.value = false;
    await search();
  });
}

async function checkOrder(orderId: string) {
  const detail = await api<Order>('/orders/' + orderId);
  showOrder(detail);
  if (detail.memberId) await loadWallet(detail.memberId);
  else {
    wallet.value = null;
    walletEntries.value = [];
  }
  if (detail.orderStatus === 'COMPLETED' && pending.value?.orderId === orderId) rememberPayment(null);
}

async function sendPayment(attempt: PaymentAttempt) {
  let detail: Order;
  try {
    detail = await api<Order>('/orders/' + attempt.orderId + '/payments', 'POST', attempt.body, attempt.key);
  } catch (reason) {
    if (reason instanceof ApiError && reason.status < 500) {
      if (reason.code === 'INSUFFICIENT_TENDER' || reason.code === 'INSUFFICIENT_WALLET' || reason.code === 'CHANNEL_PAYMENT_FAILED') {
        rememberPayment(null);
      }
      else await checkOrder(attempt.orderId);
      if (reason.code === 'ORDER_ALREADY_PAID' && order.value?.orderStatus === 'COMPLETED') {
        await refreshContext();
        await search();
        return;
      }
      throw reason;
    }
    error.value = attempt.body.method === 'WALLET'
      ? '钱包收款结果待确认。请查询原单或重试原请求，避免重复扣款。'
      : attempt.body.method === 'WECHAT' || attempt.body.method === 'ALIPAY'
        ? '扫码收款结果待确认。请查询原单或重试原请求，避免重复扫码。'
        : '收款结果待确认。请查询原单或重试原请求，避免再次收现金。';
    return;
  }
  showOrder(detail);
  rememberPayment(null);
  if (detail.memberId) await loadWallet(detail.memberId);
  await refreshContext();
  await search();
}

function pay() {
  return act(async () => {
    const current = order.value;
    if (!current || !ownsOrder.value || current.orderStatus !== 'PENDING_PAYMENT' || pending.value) return;
    const tenderedMinor = cashMinor(tender.value);
    if (tenderedMinor === null) {
      error.value = '请输入有效的实交金额';
      return;
    }
    const attempt: PaymentAttempt = {
      orderId: current.orderId, key: crypto.randomUUID(),
      body: { method: 'CASH', expectedShiftId: current.saleShiftId, expectedVersion: current.version, tenderedMinor },
    };
    rememberPayment(attempt);
    await sendPayment(attempt);
  });
}

function payWallet() {
  return act(async () => {
    const current = order.value;
    if (!current || !ownsOrder.value || current.orderStatus !== 'PENDING_PAYMENT' || pending.value || !wallet.value) return;
    if (!canPayWallet.value) {
      error.value = '当前会员钱包不可扣款或余额不足';
      return;
    }
    const attempt: PaymentAttempt = {
      orderId: current.orderId, key: crypto.randomUUID(),
      body: {
        method: 'WALLET',
        expectedShiftId: current.saleShiftId,
        expectedVersion: current.version,
        expectedWalletVersion: wallet.value.version,
      },
    };
    rememberPayment(attempt);
    await sendPayment(attempt);
  });
}

function payChannel(method: 'WECHAT' | 'ALIPAY', labOutcome: 'SUCCESS' | 'FAIL' = 'SUCCESS') {
  return act(async () => {
    const current = order.value;
    if (!current || !ownsOrder.value || current.orderStatus !== 'PENDING_PAYMENT' || pending.value) return;
    const attempt: PaymentAttempt = {
      orderId: current.orderId, key: crypto.randomUUID(),
      body: {
        method, expectedShiftId: current.saleShiftId, expectedVersion: current.version, labOutcome,
      },
    };
    rememberPayment(attempt);
    await sendPayment(attempt);
  });
}

function paymentLabel(method: string | null | undefined) {
  if (method === 'WALLET') return '钱包实扣';
  if (method === 'WECHAT') return '微信实收';
  if (method === 'ALIPAY') return '支付宝实收';
  return '实交现金';
}

function lookupPayment(retry: boolean) {
  return act(async () => {
    const attempt = pending.value;
    if (!attempt) return;
    await checkOrder(attempt.orderId);
    if (order.value?.orderStatus === 'COMPLETED') {
      await refreshContext();
      await search();
    } else if (retry) {
      await sendPayment(attempt);
    } else {
      error.value = '原单尚未显示收款成功，可重试原请求。';
    }
  });
}

function newOrder() {
  showOrder(null);
  tender.value = '';
  error.value = '';
  cancelVisible.value = false;
  wallet.value = null;
  walletEntries.value = [];
  memberHits.value = [];
  scanner.value?.focus();
}

function showHistory() {
  return act(async () => {
    operationPanel.value = null;
    if (!historyVisible.value) {
      const response = await api<{ items: OrderSummary[] }>('/orders?storeId=STORE-01');
      history.value = response.items;
    }
    historyVisible.value = !historyVisible.value;
  });
}

function showHolds() {
  return act(async () => {
    historyVisible.value = false;
    const response = await api<{ items: OrderSummary[] }>('/orders?storeId=STORE-01&status=HELD');
    heldOrders.value = response.items;
    operationPanel.value = 'holds';
  });
}

function holdCurrent() {
  return act(async () => {
    const current = order.value;
    if (!current || current.orderStatus !== 'DRAFT' || !current.lines.length) return;
    showOrder(await api<Order>('/orders/' + current.orderId + '/hold', 'POST', { expectedVersion: current.version }, crypto.randomUUID()));
  });
}

function resumeHeld(orderId: string) {
  return act(async () => {
    if (!shift.value) return;
    const detail = await api<Order>('/orders/' + orderId);
    showOrder(await api<Order>('/orders/' + orderId + '/resume', 'POST', {
      expectedVersion: detail.version, shiftId: shift.value.shiftId,
    }, crypto.randomUUID()));
    operationPanel.value = null;
    await search('');
  });
}

function searchMembers() {
  return act(async () => {
    const q = memberQuery.value.trim();
    if (!q) { memberHits.value = []; wallet.value = null; walletEntries.value = []; return; }
    memberHits.value = (await api<{ items: MemberHit[] }>(storePath + '/members/search?q=' + encodeURIComponent(q))).items;
  });
}

async function loadWallet(memberId: string) {
  walletEntries.value = [];
  const next = await api<WalletView>(storePath + '/members/' + memberId + '/wallet');
  const entries = (await api<{ items: WalletEntry[] }>('/wallets/' + next.walletId + '/entries')).items;
  wallet.value = next;
  walletEntries.value = entries;
}

function attachMember(memberId: string) {
  return act(async () => {
    if (!shift.value) return;
    if (!order.value) {
      showOrder(await api<Order>('/orders', 'POST', { storeId: 'STORE-01', shiftId: shift.value.shiftId, memberId }, crypto.randomUUID()));
    } else if (order.value.orderStatus === 'DRAFT' && ownsOrder.value) {
      const lines = new Map(order.value.lines.map(line => [line.skuId, line.quantity]));
      showOrder(await api<Order>('/orders/' + order.value.orderId + '/cart', 'PUT', {
        ...cartPayload(order.value, lines),
        memberId,
      }));
    }
    await loadWallet(memberId);
    memberHits.value = [];
  });
}

function topupWallet() {
  return act(async () => {
    if (!shift.value || !wallet.value) return;
    const amountMinor = cashMinor(topupAmount.value);
    const tenderedMinor = cashMinor(topupTender.value);
    if (!amountMinor || BigInt(amountMinor) <= 0n) {
      error.value = '请输入有效充值金额';
      return;
    }
    if (!tenderedMinor || BigInt(tenderedMinor) < BigInt(amountMinor)) {
      error.value = '实交现金须不少于充值金额';
      return;
    }
    await api(storePath + '/wallets/' + wallet.value.walletId + '/topups', 'POST', {
      shiftId: shift.value.shiftId,
      amountMinor,
      tenderedMinor,
      expectedWalletVersion: wallet.value.version,
      note: '收银台现金充值',
    }, crypto.randomUUID());
    await loadWallet(wallet.value.memberId);
    await refreshContext();
  });
}

function viewOrder(id: string) {
  return act(async () => {
    await checkOrder(id);
    tender.value = '';
    cancelVisible.value = false;
    historyVisible.value = false;
  });
}

function openShiftSummary() {
  const id = shift.value?.shiftId ?? register.value?.lastClosedShiftId;
  if (!id) return;
  inspectedShiftId.value = id;
  historyVisible.value = false;
  operationPanel.value = 'shift';
}

function refreshOperationData() {
  return act(async () => {
    await refreshContext();
    if (order.value) await checkOrder(order.value.orderId);
    if (shift.value) await search();
  });
}
</script>

<template>
  <header class="top">
    <div class="top-inner">
      <div class="brand">
        <span class="register-icon" aria-hidden="true"><i></i></span>
        <h1>收银台</h1>
        <span v-if="register" class="store">{{ register.storeName }}</span>
      </div>
      <div v-if="register" class="top-actions">
        <span>{{ register.registerId }} · {{ register.staffName }}</span>
        <button class="top-button" :disabled="active" @click="showHistory">订单记录</button>
        <button class="top-button" :disabled="active" @click="showHolds">挂单</button>
        <button v-if="register.role === 'SUPERVISOR'" class="top-button" :disabled="active" @click="operationPanel = 'admin'; historyVisible = false">门店后台</button>
        <button v-if="shift || register.lastClosedShiftId" class="top-button" :disabled="active" @click="openShiftSummary">交班</button>
        <button class="top-button" :disabled="active" @click="logout">退出</button>
      </div>
    </div>
  </header>

  <main>
    <p v-if="loading" class="loading">正在连接收银台…</p>
    <template v-else>
      <p v-if="error" class="message" role="alert">{{ error }}</p>

      <form v-if="!register" class="access panel" @submit.prevent="login">
        <h2>收银员登录</h2>
        <label>终端
          <select v-model="registerId"><option>T1</option><option>T2</option></select>
        </label>
        <label>工号 <input v-model="staffId" autocomplete="username" required></label>
        <label>密码 <input v-model="password" type="password" autocomplete="current-password" required></label>
        <button class="primary" :disabled="active">登录</button>
      </form>

      <ReceiptPanel v-else-if="operationPanel === 'receipt' && order" :key="order.orderId"
        :order="order" :register="register" @close="operationPanel = null" />
      <RefundPanel v-else-if="operationPanel === 'refund' && order" :key="order.orderId"
        :order="order" :register="register" @close="operationPanel = null" @refresh="refreshOperationData" />
      <ShiftPanel v-else-if="operationPanel === 'shift'" :key="inspectedShiftId"
        :shift-id="inspectedShiftId" @close="operationPanel = null" @closed="refreshOperationData" />
      <AdminPanel v-else-if="operationPanel === 'admin'" :register="register"
        @close="operationPanel = null" @refresh="refreshOperationData" />
      <section v-else-if="operationPanel === 'holds'" class="panel history">
        <div class="panel-heading"><h2>挂单</h2><button :disabled="active" @click="operationPanel = null">返回收银台</button></div>
        <p v-if="!heldOrders.length" class="muted">暂无挂单</p>
        <button v-for="item in heldOrders" :key="item.orderId" class="history-row" :disabled="active || !shift" @click="resumeHeld(item.orderId)">
          <strong>{{ item.orderNo }}</strong><span>{{ statusLabel[item.orderStatus] }}</span><b>{{ formatMoney(item.payableMinor) }}</b>
        </button>
      </section>

      <section v-else-if="historyVisible" class="panel history">
        <div class="panel-heading"><h2>订单记录</h2><button :disabled="active" @click="showHistory">返回收银台</button></div>
        <p v-if="!history.length" class="muted">暂无订单</p>
        <button v-for="item in history" :key="item.orderId" class="history-row" :disabled="active" @click="viewOrder(item.orderId)">
          <strong>{{ item.orderNo }}</strong><span>{{ statusLabel[item.orderStatus] }}</span><b>{{ formatMoney(item.payableMinor) }}</b>
        </button>
      </section>

      <form v-else-if="!shift && order?.orderStatus !== 'COMPLETED'" class="access panel" @submit.prevent="openShift">
        <h2>开班</h2>
        <p class="muted">{{ register.registerId }} · {{ register.businessDate }}</p>
        <label>期初现金（元）
          <input v-model="opening" inputmode="decimal" required>
        </label>
        <button class="primary" :disabled="active">确认开班</button>
      </form>

      <template v-else>
        <div v-if="shift" class="shift-bar" aria-label="当前班次">
          <div class="shift-status"><span></span> 班次开放 <small>{{ register.businessDate }}</small></div>
          <div><small>期初现金</small><b>{{ formatMoney(shift.openingCashMinor) }}</b></div>
          <div><small>现金实收</small><b>{{ formatMoney(shift.receivedMinor) }}</b></div>
          <div v-if="shift.refundedMinor !== '0'"><small>已付现退款</small><b>{{ formatMoney(shift.refundedMinor) }}</b></div>
          <div data-testid="shift-expected"><small>应有现金</small><b>{{ formatMoney(shift.expectedCashMinor) }}</b></div>
          <button type="button" class="top-button" :disabled="active" @click="openDrawer">手动开匣</button>
          <small v-if="elevationStillValid()" class="muted">主管授权 · {{ elevationSupervisor }}</small>
        </div>
        <div class="workspace">
          <section class="panel catalog">
            <div class="panel-heading"><h2>商品</h2></div>
            <form class="search" @submit.prevent="scan">
              <span aria-hidden="true"></span>
              <input ref="scanner" v-model="query" aria-label="条码或商品名称" placeholder="扫描条码或搜索商品" autocomplete="off" :disabled="!canEdit">
              <button type="submit" :disabled="!canEdit">查询</button>
            </form>
            <div class="catalog-label">{{ results.match === 'VARIANTS' ? '请选择商品规格' : '本店库存' }}</div>
            <p v-if="!results.items.length" class="muted empty">未找到商品</p>
            <div v-for="item in results.items" :key="item.skuId" class="product">
              <div><strong>{{ item.name }}<template v-if="item.spec"> · {{ item.spec }}</template></strong><small>{{ item.skuCode }}</small></div>
              <b>{{ formatMoney(item.priceMinor) }}</b>
              <span class="available">可售 {{ item.availableQty }}</span>
              <button class="square add" :aria-label="'添加 ' + item.skuId" :disabled="!canEdit || item.availableQty === '0'" @click="add(item)">+</button>
            </div>
          </section>

          <section class="panel cart">
            <div class="panel-heading">
              <h2>当前订单</h2>
              <span v-if="order" class="order-state" :class="order.orderStatus.toLowerCase()">{{ statusLabel[order.orderStatus] }}</span>
            </div>
            <small v-if="order" class="order-reference">{{ order.orderNo }}</small>
            <p v-if="!order?.lines.length" class="muted empty">扫描商品条码或从左侧添加商品</p>

            <div v-for="line in order?.lines" :key="line.skuId" class="cart-line">
              <strong>{{ line.name }}<template v-if="line.spec"> · {{ line.spec }}</template>
                <small v-if="line.priceOverrideReason" class="muted"> · 改价 {{ formatMoney(line.unitPriceMinor) }}（挂牌 {{ formatMoney(line.listPriceMinor) }}）</small>
              </strong>
              <div class="quantity">
                <button v-if="canEdit" class="square" :aria-label="'减少 ' + line.skuId" @click="act(() => updateLine(line.skuId, -1))">−</button>
                <span :data-testid="'qty-' + line.skuId">{{ line.quantity }}</span>
                <button v-if="canEdit" class="square" :aria-label="'增加 ' + line.skuId" @click="act(() => updateLine(line.skuId, 1))">+</button>
              </div>
              <b>{{ formatMoney(line.linePayableMinor) }}</b>
            </div>
            <form v-if="canEdit && order?.lines.length"
              class="operation-fields section-rule" @submit.prevent="applyPriceOverride()">
              <h3>授权改价</h3>
              <p v-if="register?.role !== 'SUPERVISOR'" class="muted">需主管 PIN 授权后生效</p>
              <label>商品行
                <select v-model="overrideSkuId" required>
                  <option disabled value="">选择规格</option>
                  <option v-for="line in order.lines" :key="line.skuId" :value="line.skuId">
                    {{ line.name }} · {{ line.spec || '默认' }} · 现价 {{ formatMoney(line.unitPriceMinor) }}
                  </option>
                </select>
              </label>
              <label>成交单价（元） <input v-model="overridePrice" inputmode="decimal" required></label>
              <label>改价原因 <input v-model="overrideReason" required></label>
              <button :disabled="active">确认改价</button>
            </form>
            <form v-if="canEdit && order?.lines.length"
              class="operation-fields" @submit.prevent="applyDiscount()">
              <h3>整单优惠</h3>
              <p v-if="register?.role !== 'SUPERVISOR'" class="muted">需主管 PIN 授权后生效</p>
              <label>优惠金额（元） <input v-model="discountYuan" inputmode="decimal" required></label>
              <label>优惠原因 <input v-model="discountReason" required></label>
              <button :disabled="active">确认优惠</button>
            </form>
            <form v-if="elevationVisible" class="operation-fields section-rule" @submit.prevent="submitElevation">
              <h3>主管授权</h3>
              <label>主管工号 <input v-model="elevationSupervisorId" required></label>
              <label>主管 PIN <input v-model="elevationPin" type="password" required autocomplete="one-time-code"></label>
              <div class="action-group">
                <button type="button" :disabled="active" @click="elevationVisible = false; elevationPending = null">取消</button>
                <button class="primary" :disabled="active">确认授权</button>
              </div>
            </form>

            <div v-if="canEdit" class="member-box">
              <form class="search" @submit.prevent="searchMembers">
                <input v-model="memberQuery" aria-label="会员编号或手机号" placeholder="会员编号或手机号" autocomplete="off">
                <button type="submit">查会员</button>
              </form>
              <button v-for="item in memberHits" :key="item.memberId" class="history-row" :disabled="active" @click="attachMember(item.memberId)">
                <strong>{{ item.displayName }}</strong><span>{{ item.memberNo }}</span><b>{{ formatMoney(item.balanceMinor) }}</b>
              </button>
              <p v-if="order?.memberName" class="muted">当前会员 {{ order.memberName }}</p>
              <p v-if="wallet" class="muted">账面 {{ formatMoney(wallet.balanceMinor) }} · 可用 {{ formatMoney(wallet.availableMinor) }} · 期初 {{ wallet.openingStatus }}{{ wallet.canSpend ? ' · 本店可扣钱包' : ' · 本店暂不扣钱包' }}</p>
              <p v-if="wallet && wallet.differenceMinor !== '0'" class="muted">期初差额 {{ formatMoney(wallet.differenceMinor) }}（账面 {{ formatMoney(wallet.snapshotBalanceMinor) }} / 流水净额 {{ formatMoney(wallet.ledgerNetMinor) }}）</p>
              <form v-if="wallet && wallet.openingStatus === 'APPROVED' && wallet.walletStatus === 'ACTIVE'"
                class="operation-fields section-rule" @submit.prevent="topupWallet">
                <h3>钱包现金充值</h3>
                <label>充值金额（元） <input v-model="topupAmount" inputmode="decimal" required></label>
                <label>实交现金（元） <input v-model="topupTender" inputmode="decimal" required></label>
                <button class="primary" :disabled="active">确认充值并开匣</button>
              </form>
              <div v-if="walletEntries.length" class="wallet-entries">
                <small>钱包流水</small>
                <p v-for="entry in walletEntries" :key="entry.entryId" class="ledger-line">
                  <span>{{ entry.scope === 'LEGACY' ? '历史' : entry.kind }} · {{ entry.sourceRef || entry.entryId }}</span>
                  <b>{{ formatMoney(entry.amountMinor) }}</b>
                </p>
              </div>
            </div>
            <div v-if="order && (order.discountMinor && order.discountMinor !== '0')" class="amount-row">
              <span>小计</span><b>{{ formatMoney(order.subtotalMinor) }}</b>
            </div>
            <div v-if="order && order.discountMinor && order.discountMinor !== '0'" class="amount-row">
              <span>优惠{{ order.discountReason ? ' · ' + order.discountReason : '' }}</span>
              <b>−{{ formatMoney(order.discountMinor) }}</b>
            </div>
            <div class="total"><strong>应收</strong><b data-testid="payable">{{ formatMoney(payable) }}</b></div>

            <template v-if="order?.orderStatus === 'COMPLETED'">
              <div class="amount-row"><span>{{ paymentLabel(order.paymentMethod) }}</span><b>{{ formatMoney(order.tenderedMinor) }}</b></div>
              <div v-if="order.paymentMethod === 'CASH'" class="amount-row"><span>找零</span><b>{{ formatMoney(order.changeMinor) }}</b></div>
              <div v-if="order.channelRef" class="receipt"><span>渠道单号</span><code>{{ order.channelRef }}</code></div>
              <div class="receipt"><span>付款流水</span><code data-testid="payment-id">{{ order.paymentId }}</code></div>
              <div class="cash-actions">
                <button :disabled="active" @click="operationPanel = 'receipt'">销售小票</button>
                <button :disabled="active" @click="operationPanel = 'refund'">部分退款</button>
              </div>
              <button class="primary full" :disabled="active" @click="newOrder">{{ shift ? '开始新订单' : '返回开班' }}</button>
            </template>
            <button v-else-if="order?.orderStatus === 'CANCELED' || order?.orderStatus === 'HELD' || (order && !ownsOrder)"
              class="primary full" :disabled="active || Boolean(pending)" @click="newOrder">开始新订单</button>

            <div v-else-if="pending" class="pending">
              <strong>收款结果待确认</strong>
              <button :disabled="active" @click="lookupPayment(false)">查询原单</button>
              <button class="primary" :disabled="active" @click="lookupPayment(true)">重试原请求</button>
            </div>
            <template v-else-if="cancelVisible">
              <label v-if="order?.orderStatus === 'PENDING_PAYMENT'" class="cash-ack">
                <input v-model="cashNotTaken" type="checkbox"> 确认尚未收取现金
              </label>
              <div class="cancel-actions">
                <button :disabled="active" @click="cancelVisible = false">返回</button>
                <button class="danger" :disabled="active || (order?.orderStatus === 'PENDING_PAYMENT' && !cashNotTaken)" @click="cancel">确认取消</button>
              </div>
            </template>
            <form v-else-if="order?.orderStatus === 'PENDING_PAYMENT'" class="cash" @submit.prevent="pay">
              <label class="amount-row">实交金额（元） <input ref="tenderInput" v-model="tender" inputmode="decimal" placeholder="0.00" required @input="error = ''"></label>
              <div class="amount-row change"><span>找零</span><b>{{ formatMoney(change) }}</b></div>
              <button class="primary full" :disabled="active">确认现金收款</button>
              <div class="cash-actions">
                <button type="button" :disabled="active" @click="payChannel('WECHAT')">微信收款（模拟）</button>
                <button type="button" :disabled="active" @click="payChannel('ALIPAY')">支付宝收款（模拟）</button>
              </div>
              <button v-if="canPayWallet" type="button" class="full" :disabled="active" @click="payWallet">钱包全额支付</button>
              <p v-else-if="order.memberId && wallet && !wallet.canSpend" class="muted">本店未开放该会员钱包扣款</p>
              <p class="muted">扫码收款当前为本机模拟通道，未接真实商户号。</p>
            </form>
            <button v-else class="primary full" :disabled="!canEdit || !order?.lines.length" @click="checkout">锁定库存</button>
            <button v-if="canEdit && order?.orderStatus === 'DRAFT' && order.lines.length" class="full" :disabled="active" @click="holdCurrent">挂单</button>

            <button v-if="order && (ownsOrder || order.orderStatus === 'HELD') && !pending && !cancelVisible && ['DRAFT', 'HELD', 'PENDING_PAYMENT'].includes(order.orderStatus)"
              class="quiet full" :disabled="active" @click="cancelVisible = true; cashNotTaken = false">取消订单</button>
          </section>
        </div>
      </template>
    </template>
  </main>
</template>
