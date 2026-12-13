<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { api, formatMoney } from './api.js';
import type { Order, RegisterContext } from './api.js';
import { useOperation } from './operations.js';
import type { PrintAttempt, PrintStatus, Receipt } from './operations.js';

const props = defineProps<{ order: Order; register: RegisterContext }>();
const emit = defineEmits<{ close: [] }>();
const path = '/orders/' + props.order.orderId + '/receipt';
const { busy, error, run } = useOperation();
const receipt = ref<Receipt | null>(null);
const selectedId = ref('');
const note = ref('');
const reprintReason = ref('');
const outputChecked = ref(false);
const attempt = computed(() => receipt.value?.attempts.find(item => item.printAttemptId === selectedId.value));
const labels: Record<PrintStatus, string> = { PENDING:'待打印', SUCCESS:'打印成功', FAILED:'打印失败', UNKNOWN:'出纸结果未知' };
const soldAt = computed(() => receipt.value && new Date(receipt.value.soldAt).toLocaleString('zh-CN', { timeZone:'Asia/Taipei',hour12:false }));

async function refresh() {
  receipt.value = await api<Receipt>(path);
  if (!selectedId.value) selectedId.value = receipt.value.attempts.at(-1)?.printAttemptId ?? '';
}

onMounted(() => run(refresh));

function initiate(reprint: boolean) {
  return run(async () => {
    const prior = attempt.value;
    const next = await api<PrintAttempt>(path + (reprint ? '/reprints' : '/prints'), 'POST', reprint ? {
      originalPrintAttemptId:prior?.printAttemptId, reason:reprintReason.value, outputChecked:outputChecked.value,
    } : {}, crypto.randomUUID());
    selectedId.value = next.printAttemptId;
    reprintReason.value = '';
    outputChecked.value = false;
    note.value = '';
    await refresh();
  });
}

function report(result: Exclude<PrintStatus, 'PENDING'>, openDialog = false) {
  return run(async () => {
    const current = attempt.value;
    if (!current) return;
    const explanation = openDialog ? '已打开浏览器打印，待确认是否出纸' : note.value.trim();
    const saved = await api<PrintAttempt>('/receipts/print-attempts/' + current.printAttemptId + '/result', 'POST', {
      result, reason:explanation || undefined,
    }, crypto.randomUUID());
    if (openDialog && saved.recorded) window.print();
    note.value = '';
    await refresh();
  });
}
</script>

<template>
  <section class="panel operation">
    <div class="panel-heading"><h2>销售小票</h2><button @click="emit('close')">返回订单</button></div>
    <p v-if="error" class="message" role="alert">{{ error }}</p>
    <div v-if="receipt" class="receipt-layout">
      <article class="print-ticket" aria-label="小票预览">
        <h3>{{ register.storeName }}</h3>
        <p>{{ receipt.content.orderNo }} · {{ soldAt }}</p>
        <div v-for="line in receipt.content.lines" :key="line.orderLineId" class="ticket-line">
          <span>{{ line.name }} {{ line.spec }} × {{ line.quantity }}
            <template v-if="line.priceOverrideReason">（改价）</template>
          </span><b>{{ formatMoney(line.linePayableMinor) }}</b>
        </div>
        <div v-if="receipt.content.discountMinor && receipt.content.discountMinor !== '0'" class="ticket-line">
          <span>优惠</span><b>−{{ formatMoney(receipt.content.discountMinor) }}</b>
        </div>
        <div class="ticket-line"><strong>实收</strong><b>{{ formatMoney(receipt.content.receivedMinor) }}</b></div>
        <div class="ticket-line"><span>实交／找零</span><b>{{ formatMoney(receipt.content.tenderedMinor) }} ／ {{ formatMoney(receipt.content.changeMinor) }}</b></div>
      </article>
      <div class="operation-fields">
        <button v-if="!receipt.attempts.length" class="primary" :disabled="busy" @click="initiate(false)">领取初打任务</button>
        <label v-else>打印任务
          <select v-model="selectedId" :disabled="busy" @change="note = ''; outputChecked = false">
            <option v-for="item in receipt.attempts" :key="item.printAttemptId" :value="item.printAttemptId">
              {{ item.originalPrintAttemptId ? '补打' : '初打' }} · {{ labels[item.status] }} · {{ item.registerId }}
            </option>
          </select>
        </label>
        <div v-if="attempt" class="operation-fields">
          <p class="operation-status">{{ labels[attempt.status] }}</p>
          <small v-if="attempt.resultNote">{{ attempt.resultNote }}</small>
          <template v-if="attempt.registerId === register.registerId && ['PENDING','UNKNOWN'].includes(attempt.status)">
            <button v-if="attempt.status === 'PENDING'" class="primary" :disabled="busy" @click="report('UNKNOWN', true)">打开打印对话框</button>
            <label>打印结果说明 <input v-model="note" placeholder="例如缺纸"></label>
            <div class="action-group">
              <button :disabled="busy" @click="report('SUCCESS')">确认已出纸</button>
              <button :disabled="busy || !note.trim()" @click="report('FAILED')">记录打印失败</button>
              <button v-if="attempt.status === 'PENDING'" :disabled="busy || !note.trim()" @click="report('UNKNOWN')">记录结果未知</button>
            </div>
          </template>
          <form v-if="register.role === 'SUPERVISOR' && attempt.status !== 'PENDING'" class="operation-fields" @submit.prevent="initiate(true)">
            <label>补打原因 <input v-model="reprintReason" required></label>
            <label v-if="attempt.status === 'UNKNOWN'" class="check-option"><input v-model="outputChecked" type="checkbox"> 已核实是否出纸</label>
            <button class="primary" :disabled="busy || (attempt.status === 'UNKNOWN' && !outputChecked)">授权补打</button>
          </form>
        </div>
      </div>
    </div>
  </section>
</template>
