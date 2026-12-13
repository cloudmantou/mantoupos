<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ApiError, api, formatMoney } from './api.js';
import type { Order, RefundStatus, RegisterContext } from './api.js';
import { useOperation } from './operations.js';
import type { Refund } from './operations.js';

type Payout = {
  key: string;
  body: { refundPaymentId: string; expectedShiftId: string; deliveredAmountMinor: string };
};
type ReturnResult = { returnReceiptId: string; stockMovementId: string | null; restockedQty: string };

const props = defineProps<{ order: Order; register: RegisterContext }>();
const emit = defineEmits<{ close: []; refresh: [] }>();
const { busy, error, run } = useOperation();
const orderPath = '/orders/' + props.order.orderId;
const labels: Record<RefundStatus, string> = {
  PENDING_APPROVAL:'待审批', REJECTED:'已拒绝', PENDING_CASH_DISBURSEMENT:'待付现', COMPLETED:'已完成',
};
const refund = ref<Refund | null>(null);
const nonCashSettlement = computed(() => {
  const method = refund.value?.originalPaymentMethod ?? props.order.paymentMethod;
  return refund.value?.settlement === 'WALLET' || refund.value?.settlement === 'CHANNEL'
    || method === 'WALLET' || method === 'WECHAT' || method === 'ALIPAY';
});
const walletSettlement = computed(() => refund.value?.settlement === 'WALLET'
  || (refund.value?.originalPaymentMethod ?? props.order.paymentMethod) === 'WALLET');
const channelSettlement = computed(() => refund.value?.settlement === 'CHANNEL'
  || ['WECHAT', 'ALIPAY'].includes(refund.value?.originalPaymentMethod ?? props.order.paymentMethod ?? ''));
const selection = ref('');
const applyQty = ref('1');
const applyReason = ref('');
const actionReason = ref('');
const assignment = ref('');
const cashNotDelivered = ref(false);
const gaveCash = ref(false);
const pending = ref<Payout | null>(null);
const receiveLine = ref('');
const receiveQty = ref('1');
const receiptRef = ref('');
const disposition = ref<'SELLABLE' | 'DAMAGED'>('SELLABLE');
const returnNote = ref('');
const lastReturn = ref<ReturnResult | null>(null);
const confirmedLabel = computed(() => {
  if (!refund.value) return labels.PENDING_APPROVAL;
  if (walletSettlement.value && refund.value.refundStatus === 'COMPLETED') return '已退回钱包';
  if (channelSettlement.value && refund.value.refundStatus === 'COMPLETED') return '已退回原支付渠道';
  if (refund.value.refundStatus === 'COMPLETED' && refund.value.cashDisbursementId) return '已付现';
  if (refund.value.refundStatus === 'PENDING_CASH_DISBURSEMENT' && !refund.value.assignedShiftId) return '待付现 · 未分派';
  return labels[refund.value.refundStatus];
});
const payoutOwner = computed(() => refund.value?.assignedRegisterId === props.register.registerId);
const payoutShiftOpen = computed(() => payoutOwner.value && refund.value?.assignedShiftId === props.register.shift?.shiftId);
const currentReceiveLine = computed(() => refund.value?.lines.find(line => line.refundLineId === receiveLine.value));
const estimate = computed(() => {
  const line = props.order.lines.find(item => item.orderLineId === selection.value);
  if (!line || !/^\d{1,6}(\.\d{1,3})?$/.test(applyQty.value)) return null;
  const sold = Math.round(Number(line.quantity) * 1000);
  const units = Math.round(Number(applyQty.value) * 1000);
  return units > 0 && units <= sold
    ? ((BigInt(line.linePayableMinor) * BigInt(units) + BigInt(Math.floor(sold / 2))) / BigInt(sold)).toString() : null;
});

function payoutKey(refundId: string) {
  return 'pos-next:' + props.register.registerId + ':refund-payout:' + refundId;
}

function setPending(refundId: string, attempt: Payout | null) {
  if (attempt) localStorage.setItem(payoutKey(refundId), JSON.stringify(attempt));
  else localStorage.removeItem(payoutKey(refundId));
  pending.value = attempt;
}

async function loadRefund(refundId: string) {
  const detail = await api<Refund>('/refunds/' + refundId);
  refund.value = detail;
  if (detail.cashDisbursementId) setPending(refundId, null);
  else {
    const saved = localStorage.getItem(payoutKey(refundId));
    pending.value = saved ? JSON.parse(saved) : null;
  }
  if (!detail.lines.some(line => line.refundLineId === receiveLine.value && line.returnStatus === 'PENDING')) {
    receiveLine.value = detail.lines.find(line => line.returnStatus === 'PENDING')?.refundLineId ?? '';
  }
}

onMounted(() => run(async () => {
  selection.value = props.order.lines[0]?.orderLineId ?? '';
  const current = props.order.refunds.find(item => localStorage.getItem(payoutKey(item.refundId))) ?? props.order.refunds.at(-1);
  if (current) await loadRefund(current.refundId);
}));

function open(refundId: string) {
  return run(async () => {
    gaveCash.value = false;
    lastReturn.value = null;
    await loadRefund(refundId);
  });
}

function apply() {
  return run(async () => {
    const created = await api<Refund>(orderPath + '/refunds','POST',{
      lines:[{orderLineId:selection.value,quantity:applyQty.value}],reason:applyReason.value,
    },crypto.randomUUID());
    applyReason.value = '';
    await loadRefund(created.refundId);
    emit('refresh');
  });
}

function decision(action: 'APPROVE' | 'REJECT' | 'ASSIGN_CASH' | 'UNASSIGN_CASH') {
  return run(async () => {
    const current = refund.value;
    if (!current || pending.value) return;
    const target = props.register.payoutShifts.find(item => item.shiftId === assignment.value);
    await api('/refunds/' + current.refundId + '/decision','POST',{
      action, reason:actionReason.value,
      assignedRegisterId:action === 'ASSIGN_CASH' ? target?.registerId : undefined,
      assignedShiftId:action === 'ASSIGN_CASH' ? target?.shiftId : undefined,
      cashNotDelivered:cashNotDelivered.value,
    },crypto.randomUUID());
    actionReason.value = '';
    cashNotDelivered.value = false;
    gaveCash.value = false;
    await loadRefund(current.refundId);
    emit('refresh');
  });
}

async function submitPayout(refundId: string, attempt: Payout) {
  try {
    await api('/refunds/' + refundId + '/cash-disbursements','POST',attempt.body,attempt.key);
  } catch (reason) {
    if (reason instanceof ApiError && reason.status < 500) {
      await loadRefund(refundId);
      if (refund.value?.cashDisbursementId) {
        emit('refresh');
        return;
      }
      throw reason;
    }
    error.value = '付现结果待核对。请查询或重试原确认，避免再次交付现金。';
    return;
  }
  await loadRefund(refundId);
  gaveCash.value = false;
  emit('refresh');
}

function payout() {
  return run(async () => {
    const current = refund.value;
    if (!current?.assignedShiftId || !gaveCash.value || !payoutShiftOpen.value || pending.value) return;
    const attempt: Payout = {
      key:crypto.randomUUID(), body:{refundPaymentId:current.refundPaymentId,expectedShiftId:current.assignedShiftId,
        deliveredAmountMinor:current.amountMinor},
    };
    setPending(current.refundId,attempt);
    await submitPayout(current.refundId,attempt);
  });
}

function reconcile(retry: boolean) {
  return run(async () => {
    const current = refund.value;
    if (!current) return;
    const attempt = pending.value;
    await loadRefund(current.refundId);
    if (refund.value?.cashDisbursementId) emit('refresh');
    else if (retry && attempt) await submitPayout(current.refundId,attempt);
    else if (attempt) error.value = '原退款尚未确认，可重试原请求。';
  });
}

function receive() {
  return run(async () => {
    const current = refund.value;
    if (!current || !currentReceiveLine.value) return;
    lastReturn.value = await api<ReturnResult>('/refunds/' + current.refundId + '/returns','POST',{
      refundLineId:receiveLine.value,returnReceiptRef:receiptRef.value.trim(),receivedQty:receiveQty.value,
      disposition:disposition.value,note:returnNote.value.trim() || undefined,
    },crypto.randomUUID());
    await loadRefund(current.refundId);
    emit('refresh');
  });
}
</script>

<template>
  <section class="panel operation">
    <div class="panel-heading"><h2>部分退款 · {{ order.orderNo }}</h2><button @click="emit('close')">返回订单</button></div>
    <p v-if="error" class="message" role="alert">{{ error }}</p>
    <div class="operation-layout">
      <div class="operation-fields">
        <div class="ledger-line"><span>原单实收</span><b>{{ formatMoney(order.receivedMinor) }}</b></div>
        <div class="ledger-line"><span>已付现</span><b>{{ formatMoney(order.refundedMinor) }}</b></div>
        <div class="ledger-line"><span>退款预占</span><b>{{ formatMoney(order.refundReservedMinor) }}</b></div>
        <div class="ledger-line"><span>当前可退</span><b>{{ formatMoney(order.refundableMinor) }}</b></div>
        <div v-if="order.refunds.length" class="operation-fields">
          <h3>退款记录</h3>
          <button v-for="item in order.refunds" :key="item.refundId" :disabled="busy" @click="open(item.refundId)">
            {{ labels[item.refundStatus] }} · {{ formatMoney(item.amountMinor) }} · {{ item.refundId.slice(0,8) }}
          </button>
        </div>
        <form v-if="order.refundableMinor !== '0' && !pending" class="operation-fields section-rule" @submit.prevent="apply">
          <h3>申请退款</h3>
          <label>原商品行
            <select v-model="selection">
              <option v-for="line in order.lines" :key="line.orderLineId" :value="line.orderLineId">
                {{ line.name }} · {{ line.spec }}（原售 {{ line.quantity }}）
              </option>
            </select>
          </label>
          <label>退款数量 <input v-model="applyQty" inputmode="decimal" required></label>
          <div v-if="estimate" class="ledger-line"><span>预计退款</span><b>{{ formatMoney(estimate) }}</b></div>
          <label>申请原因 <input v-model="applyReason" required></label>
          <button class="primary" :disabled="busy || estimate === null">提交退款申请</button>
        </form>
      </div>
      <div v-if="refund" class="operation-fields">
        <div class="ledger-line"><strong class="operation-status">{{ confirmedLabel }}</strong><b>{{ formatMoney(refund.amountMinor) }}</b></div>
        <small>退款编号 {{ refund.refundId }}</small>
        <div v-for="line in refund.lines" :key="line.refundLineId" class="ledger-line">
          <span>{{ line.name }} · {{ line.spec }} × {{ line.quantity }}</span><span>已签收 {{ line.receivedQty }}</span>
        </div>
        <p v-if="refund.assignedRegisterId" class="muted">付现终端 {{ refund.assignedRegisterId }} · 班次 {{ refund.assignedShiftId?.slice(0,8) }}</p>
        <button v-if="!pending && refund.refundStatus !== 'COMPLETED'" :disabled="busy" @click="reconcile(false)">刷新退款状态</button>
        <div v-if="!pending && register.role === 'SUPERVISOR' &&
            ['PENDING_APPROVAL','PENDING_CASH_DISBURSEMENT'].includes(refund.refundStatus)" class="operation-fields section-rule">
          <label>操作原因 <input v-model="actionReason" required></label>
          <div v-if="refund.refundStatus === 'PENDING_APPROVAL'" class="action-group">
            <button class="primary" :disabled="busy || !actionReason.trim()" @click="decision('APPROVE')">
              {{ walletSettlement ? '批准并退回钱包' : channelSettlement ? '批准并退回渠道' : '批准退款' }}
            </button>
            <button :disabled="busy || !actionReason.trim()" @click="decision('REJECT')">拒绝退款</button>
          </div>
          <template v-else-if="!nonCashSettlement">
            <label>目标付现班次
              <select v-model="assignment">
                <option value="">选择开放班次</option>
                <option v-for="shift in register.payoutShifts" :key="shift.shiftId" :value="shift.shiftId">
                  {{ shift.registerId }} · {{ shift.businessDate }} · {{ shift.shiftId.slice(0,8) }}
                </option>
              </select>
            </label>
            <label v-if="refund.assignedShiftId" class="check-option"><input v-model="cashNotDelivered" type="checkbox"> 已核清结果且尚未交付现金</label>
            <div class="action-group">
              <button class="primary" :disabled="busy || !assignment || !actionReason.trim() ||
                Boolean(refund.assignedShiftId && refund.assignedShiftId !== assignment && !cashNotDelivered)"
                @click="decision('ASSIGN_CASH')">分派付现</button>
              <button v-if="refund.assignedShiftId" :disabled="busy || !cashNotDelivered || !actionReason.trim()"
                @click="decision('UNASSIGN_CASH')">解除分派</button>
            </div>
          </template>
        </div>
        <div v-if="pending" class="operation-fields section-rule">
          <strong>付现结果待核对</strong>
          <div class="action-group">
            <button :disabled="busy" @click="reconcile(false)">查询原退款</button>
            <button class="primary" :disabled="busy" @click="reconcile(true)">重试原付现确认</button>
          </div>
        </div>
        <div v-else-if="!nonCashSettlement && refund.refundStatus === 'PENDING_CASH_DISBURSEMENT' && payoutShiftOpen" class="operation-fields section-rule">
          <label class="check-option"><input v-model="gaveCash" type="checkbox"> 已向顾客交付 {{ formatMoney(refund.amountMinor) }} 现金</label>
          <button class="primary" :disabled="busy || !gaveCash" @click="payout">确认现金付现</button>
        </div>
        <template v-if="refund.refundStatus === 'COMPLETED'">
          <small v-if="refund.cashDisbursementId">付现流水 {{ refund.cashDisbursementId }} · 营业日 {{ refund.businessDate }}</small>
          <small v-else-if="walletSettlement">退款已退回会员钱包</small>
          <small v-else-if="channelSettlement">退款已按原支付渠道退回（本机模拟）</small>
          <form v-if="currentReceiveLine" class="operation-fields section-rule" @submit.prevent="receive">
            <h3>退货签收</h3>
            <label>退款商品行
              <select v-model="receiveLine">
                <option v-for="line in refund.lines.filter(item => item.returnStatus === 'PENDING')" :key="line.refundLineId" :value="line.refundLineId">{{ line.name }} · {{ line.spec }}</option>
              </select>
            </label>
            <label>签收引用 <input v-model="receiptRef" required></label>
            <label>签收数量 <input v-model="receiveQty" inputmode="decimal" required></label>
            <label>退货处置 <select v-model="disposition"><option value="SELLABLE">可售回库</option><option value="DAMAGED">损坏登记</option></select></label>
            <label v-if="disposition === 'DAMAGED'">损坏说明 <input v-model="returnNote" required></label>
            <button class="primary" :disabled="busy">确认签收</button>
          </form>
          <p v-else class="operation-status">签收已登记</p>
          <small v-if="lastReturn">签收 {{ lastReturn.returnReceiptId }} · 回库 {{ lastReturn.restockedQty }} 件</small>
        </template>
      </div>
    </div>
  </section>
</template>
