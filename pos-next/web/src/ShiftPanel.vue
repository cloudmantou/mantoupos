<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { ApiError, api, cashMinor, formatMoney } from './api.js';
import { useOperation } from './operations.js';
import type { ShiftSummary } from './operations.js';

const props = defineProps<{ shiftId: string }>();
const emit = defineEmits<{ close: []; closed: [] }>();
const { busy, error, run } = useOperation();
const summary = ref<ShiftSummary | null>(null);
const cash = ref('');
const reason = ref('');
const path = '/shifts/' + props.shiftId;
const difference = computed(() => {
  const value = cashMinor(cash.value);
  return value === null || !summary.value ? null : (BigInt(value) - BigInt(summary.value.expectedCashMinor)).toString();
});
const pendingCount = computed(() => (summary.value?.pendingSales.length ?? 0) + (summary.value?.pendingRefunds.length ?? 0));

async function load() {
  summary.value = await api<ShiftSummary>(path + '/summary');
}
onMounted(() => run(load));

function close() {
  return run(async () => {
    const current = summary.value;
    const countedCashMinor = cashMinor(cash.value);
    if (!current || current.shiftStatus !== 'OPEN' || countedCashMinor === null) return;
    try {
      summary.value = await api<ShiftSummary>(path + '/close','POST',{
        expectedSummaryVersion:current.summaryVersion,countedCashMinor,differenceReason:reason.value.trim() || undefined,
      },crypto.randomUUID());
      emit('closed');
    } catch (err) {
      await load();
      if (summary.value?.shiftStatus === 'CLOSED') emit('closed');
      if (!(err instanceof ApiError) && summary.value?.shiftStatus === 'CLOSED') return;
      throw err;
    }
  });
}
</script>

<template>
  <section class="panel operation shift-panel">
    <div class="panel-heading"><h2>班次交班</h2><button @click="emit('close')">返回收银台</button></div>
    <p v-if="error" class="message" role="alert">{{ error }}</p>
    <div v-if="summary" class="operation-fields">
      <div class="ledger-line"><span>{{ summary.registerId }} · {{ summary.businessDate }}</span><b class="operation-status">{{ summary.shiftStatus === 'OPEN' ? '班次开放' : '已关班' }}</b></div>
      <div class="ledger-line"><span>期初现金</span><b>{{ formatMoney(summary.openingCashMinor) }}</b></div>
      <div class="ledger-line"><span>销售现金实收</span><b>{{ formatMoney(summary.cashReceivedMinor) }}</b></div>
      <div class="ledger-line"><span>已付现退款</span><b>{{ formatMoney(summary.cashRefundedMinor) }}</b></div>
      <div class="ledger-line total"><strong>应有现金</strong><b data-testid="closing-expected">{{ formatMoney(summary.expectedCashMinor) }}</b></div>
      <template v-if="summary.shiftStatus === 'CLOSED'">
        <div class="ledger-line"><span>实点现金</span><b>{{ formatMoney(summary.countedCashMinor) }}</b></div>
        <div class="ledger-line"><span>实点差额</span><b>{{ formatMoney(summary.differenceMinor) }}</b></div>
        <div v-if="summary.differenceReason" class="ledger-line"><span>差额说明</span><span>{{ summary.differenceReason }}</span></div>
        <small>归档 {{ summary.shiftCloseId }} · 经办人 {{ summary.closedBy }}</small>
      </template>
      <template v-else>
        <div v-if="pendingCount" class="message">
          有 {{ pendingCount }} 笔待核对现金，处理后才能关班。
          <p v-for="item in summary.pendingRefunds" :key="item.refundId">待付现 {{ formatMoney(item.amountMinor) }} · {{ item.refundId.slice(0,8) }}</p>
          <p v-for="item in summary.pendingSales" :key="item.orderId">待收款订单 {{ item.orderId.slice(0,8) }}</p>
        </div>
        <form class="operation-fields" @submit.prevent="close">
          <label>实点现金（元） <input v-model="cash" required inputmode="decimal"></label>
          <div v-if="difference !== null" class="ledger-line"><span>实点差额</span><b>{{ formatMoney(difference) }}</b></div>
          <label v-if="difference !== null && difference !== '0'">差额说明 <input v-model="reason" required></label>
          <div class="action-group">
            <button type="button" :disabled="busy" @click="run(load)">刷新班次摘要</button>
            <button class="primary" :disabled="busy || pendingCount > 0 || difference === null">确认关班</button>
          </div>
        </form>
      </template>
    </div>
  </section>
</template>
