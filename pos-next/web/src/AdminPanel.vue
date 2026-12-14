<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ApiError, api, cashMinor, formatMoney } from './api.js';
import type { RegisterContext } from './api.js';

type Category = { categoryId: string; name: string; sortOrder: number; enabled: boolean; version: number; productCount: number };
type Sku = { skuId: string; skuCode: string | null; spec: string; priceMinor: string; status: string; sellable: boolean; version?: number };
type Product = {
  productId: string; name: string; code: string; status: string; version: number; categoryName: string | null; singleSpec?: boolean;
  skus: Sku[];
};
type Staff = { staffId: string; name: string; role: string; registerId: string | null };
type Report = {
  businessDate: string; cashReceivedMinor: string; walletReceivedMinor?: string; channelReceivedMinor?: string;
  walletTopupCashMinor?: string;
  cashRefundedMinor: string; netCashMinor: string; paidOrderCount: number;
  pendingRefunds: { refundId: string; orderNo: string; amountMinor: string }[];
  shifts: { shiftId: string; registerId: string; open: boolean; expectedCashMinor: string; cashReceivedMinor: string; cashRefundedMinor: string }[];
};
type ExceptionItem = { exceptionId: string; kind: string; sourceRef: string; summary: string; status: string };
type WalletAccess = {
  memberId: string; memberNo: string; displayName: string; walletId: string; balanceMinor: string; availableMinor: string;
  openingStatus: string; walletStatus: string; canView: boolean; canSpend: boolean;
};
type HardwareCheck = {
  checkId: string; registerId: string; device: string; result: string; note: string; staffId: string; createdAt: string;
};
type HardwareEvent = {
  eventId: string; registerId: string; kind: string; sourceRef: string | null; note: string | null; staffId: string; createdAt: string;
};
type DiningTable = { tableId: string; name: string; seats: number; areaId: string; areaName: string };

const props = defineProps<{ register: RegisterContext }>();
const emit = defineEmits<{ close: []; refresh: [] }>();

const tab = ref<'catalog' | 'stock' | 'staff' | 'wallets' | 'report' | 'exceptions' | 'hardware'>('stock');
const error = ref('');
const active = ref(false);
const categories = ref<Category[]>([]);
const products = ref<Product[]>([]);
const staff = ref<Staff[]>([]);
const wallets = ref<WalletAccess[]>([]);
const report = ref<Report | null>(null);
const exceptions = ref<ExceptionItem[]>([]);
type InventoryRow = {
  skuId: string; name: string; spec: string; sellable?: boolean;
  onHandQty: string; reservedQty: string; availableQty: string;
  avgCostMinor?: string; inventoryValueMinor?: string;
  reorderQty?: string | null; lowStock?: boolean;
};
type StockMovement = {
  movementId: string; skuId: string; productName: string; spec: string; kind: string;
  quantityDelta: string; createdAt: string; purchaseReceiptId?: string | null;
  purchaseDocumentRef?: string | null; orderId?: string | null; adjustmentId?: string | null;
  unitCostMinor?: string | null; cogsMinor?: string | null;
};
type PurchaseLineDraft = { key: string; skuId: string; quantity: string; unitCost: string };
type InventoryDaily = {
  businessDate: string;
  totals: { purchaseCostMinor: string; saleCogsMinor: string; closingValueMinor: string };
  items: {
    skuId: string; name: string; spec: string;
    openingQty: string; purchaseQty: string; purchaseCostMinor: string;
    saleQty: string; saleCogsMinor: string; returnQty: string; adjustQty: string;
    closingQty: string; closingValueMinor: string;
  }[];
};
type Supplier = { supplierId: string; name: string; note: string | null };
type PurchaseReceipt = {
  receiptId: string; documentRef: string | null; supplierName: string | null;
  totalCostMinor: string; postedAt: string;
};
const inventory = ref<InventoryRow[]>([]);
const movements = ref<StockMovement[]>([]);
const suppliers = ref<Supplier[]>([]);
const purchases = ref<PurchaseReceipt[]>([]);
const hardwareChecks = ref<HardwareCheck[]>([]);
const hardwareEvents = ref<HardwareEvent[]>([]);
const diningTables = ref<DiningTable[]>([]);
const hardwareNote = ref('');

const categoryName = ref('新分类');
const productName = ref('');
const productCode = ref('');
const productPrice = ref('10.00');
const productCategory = ref('');
const countedQty = ref('');
const adjustSku = ref('');
const adjustReason = ref('盘点调整');
const roleStaff = ref('');
const roleValue = ref<'CASHIER' | 'SUPERVISOR'>('CASHIER');
const roleReason = ref('门店角色调整');
const reportDate = ref('');
const reviewNote = ref('已核对差异原因');
const skuProductId = ref('');
const skuSpec = ref('');
const skuCode = ref('');
const skuPrice = ref('10.00');
const hwRegister = ref('T1');
const hwDevice = ref<'SCANNER' | 'PRINTER' | 'DRAWER'>('SCANNER');
const hwResult = ref<'PASS' | 'FAIL' | 'SKIP'>('PASS');
const hwCheckNote = ref('本机验收通过');
const adjustWalletId = ref('');
const adjustAmount = ref('1.00');
const adjustSigned = ref<'CREDIT' | 'DEBIT'>('CREDIT');
const walletAdjustReason = ref('余款调整');
const purchaseLines = ref<PurchaseLineDraft[]>([
  { key: crypto.randomUUID(), skuId: '', quantity: '10', unitCost: '8.00' },
]);
const purchaseSupplier = ref('');
const purchaseRef = ref('');
const purchaseNote = ref('本机采购入库');
const supplierName = ref('');
const ledgerSku = ref('');
const reorderSku = ref('');
const reorderQty = ref('2');
const inventoryDaily = ref<InventoryDaily | null>(null);
const inventoryDate = ref('');

async function run(work: () => Promise<void>) {
  if (active.value) return;
  active.value = true;
  error.value = '';
  try { await work(); }
  catch (reason) { error.value = reason instanceof ApiError ? reason.message : '后台请求失败'; }
  finally { active.value = false; }
}

async function load() {
  const store = '/stores/STORE-01';
  categories.value = (await api<{ items: Category[] }>('/catalog/categories')).items;
  products.value = (await api<{ items: Product[] }>('/catalog/products')).items;
  staff.value = (await api<{ items: Staff[] }>(store + '/staff')).items;
  wallets.value = (await api<{ items: WalletAccess[] }>(store + '/wallets')).items;
  const dateQuery = reportDate.value ? '&businessDate=' + encodeURIComponent(reportDate.value) : '';
  report.value = await api<Report>('/reports/daily-reconciliation?storeId=STORE-01' + dateQuery);
  if (!reportDate.value) reportDate.value = report.value.businessDate;
  exceptions.value = (await api<{ items: ExceptionItem[] }>('/admin/legacy-exceptions')).items;
  inventory.value = (await api<{ items: InventoryRow[] }>(store + '/inventory')).items;
  movements.value = (await api<{ items: StockMovement[] }>(
    '/stock-pools/POOL-01/movements' + (ledgerSku.value ? '?skuId=' + encodeURIComponent(ledgerSku.value) : ''),
  )).items;
  suppliers.value = (await api<{ items: Supplier[] }>(store + '/suppliers')).items;
  purchases.value = (await api<{ items: PurchaseReceipt[] }>('/stock-pools/POOL-01/purchase-receipts')).items;
  const hardware = await api<{ items: HardwareCheck[]; events: HardwareEvent[]; note: string }>(store + '/hardware/checks');
  hardwareChecks.value = hardware.items;
  hardwareEvents.value = hardware.events;
  hardwareNote.value = hardware.note;
  diningTables.value = (await api<{ items: DiningTable[] }>(store + '/dining-tables')).items;
  if (!productCategory.value && categories.value[0]) productCategory.value = categories.value[0].categoryId;
  if (!adjustSku.value && inventory.value[0]) adjustSku.value = inventory.value[0].skuId;
  if (inventory.value[0]) {
    for (const line of purchaseLines.value) {
      if (!line.skuId) line.skuId = inventory.value[0].skuId;
    }
  }
  if (!reorderSku.value && inventory.value[0]) reorderSku.value = inventory.value[0].skuId;
  if (!purchaseSupplier.value && suppliers.value[0]) purchaseSupplier.value = suppliers.value[0].supplierId;
  const invDateQuery = inventoryDate.value ? '&businessDate=' + encodeURIComponent(inventoryDate.value) : '';
  inventoryDaily.value = await api<InventoryDaily>(
    '/reports/inventory-daily?storeId=STORE-01&poolId=POOL-01' + invDateQuery,
  );
  if (!inventoryDate.value) inventoryDate.value = inventoryDaily.value.businessDate;
  if (!roleStaff.value && staff.value[0]) roleStaff.value = staff.value[0].staffId;
  if (!skuProductId.value && products.value[0]) skuProductId.value = products.value[0].productId;
  if (!hwRegister.value) hwRegister.value = props.register.registerId;
  if (!adjustWalletId.value && wallets.value[0]) adjustWalletId.value = wallets.value[0].walletId;
}

onMounted(() => run(load));

function saveCategory() {
  return run(async () => {
    await api('/catalog/categories/' + crypto.randomUUID(), 'PUT', {
      name: categoryName.value.trim(), sortOrder: categories.value.length + 1, enabled: true,
    }, crypto.randomUUID());
    await load();
  });
}

function createProduct() {
  return run(async () => {
    const priceMinor = cashMinor(productPrice.value);
    if (!priceMinor) { error.value = '请输入有效售价'; return; }
    await api('/catalog/products', 'POST', {
      name: productName.value.trim(), code: productCode.value.trim(), categoryId: productCategory.value || undefined,
      singleSpec: true, priceMinor,
    }, crypto.randomUUID());
    productName.value = '';
    productCode.value = '';
    await load();
    emit('refresh');
  });
}

function addSku() {
  return run(async () => {
    const priceMinor = cashMinor(skuPrice.value);
    if (!priceMinor) { error.value = '请输入有效规格售价'; return; }
    if (!skuProductId.value || !skuSpec.value.trim() || !skuCode.value.trim()) {
      error.value = '请填写规格、条码和所属商品';
      return;
    }
    await api('/catalog/products/' + skuProductId.value + '/skus', 'POST', {
      spec: skuSpec.value.trim(), skuCode: skuCode.value.trim(), priceMinor,
    }, crypto.randomUUID());
    skuSpec.value = '';
    skuCode.value = '';
    await load();
    emit('refresh');
  });
}

function toggleProduct(product: Product) {
  return run(async () => {
    await api('/catalog/products/' + product.productId, 'PATCH', {
      expectedVersion: product.version, status: product.status === 'ACTIVE' ? 'DISABLED' : 'ACTIVE',
    }, crypto.randomUUID());
    await load();
    emit('refresh');
  });
}

function toggleSku(product: Product, skuId: string, sellable: boolean) {
  return run(async () => {
    await api('/stores/STORE-01/catalog/skus/' + skuId, 'PUT', { sellable: !sellable, stockPoolId: 'POOL-01' }, crypto.randomUUID());
    await load();
    emit('refresh');
  });
}

function adjustStock() {
  return run(async () => {
    if (!countedQty.value.trim()) { error.value = '请输入实盘数量'; return; }
    await api('/stock-pools/POOL-01/adjustments', 'POST', {
      skuId: adjustSku.value, countedQty: countedQty.value.trim(), reason: adjustReason.value.trim(),
    }, crypto.randomUUID());
    countedQty.value = '';
    await load();
    emit('refresh');
  });
}

function createSupplier() {
  return run(async () => {
    if (!supplierName.value.trim()) { error.value = '请输入供应商名称'; return; }
    await api('/stores/STORE-01/suppliers', 'POST', {
      name: supplierName.value.trim(), note: '后台新建',
    }, crypto.randomUUID());
    supplierName.value = '';
    await load();
  });
}

function addPurchaseLine() {
  purchaseLines.value.push({
    key: crypto.randomUUID(),
    skuId: inventory.value[0]?.skuId ?? '',
    quantity: '1',
    unitCost: '8.00',
  });
}

function removePurchaseLine(key: string) {
  if (purchaseLines.value.length <= 1) return;
  purchaseLines.value = purchaseLines.value.filter(line => line.key !== key);
}

function postPurchase() {
  return run(async () => {
    const lines = [];
    for (const line of purchaseLines.value) {
      const unitCostMinor = cashMinor(line.unitCost);
      if (!unitCostMinor) { error.value = '请输入有效进价'; return; }
      if (!line.quantity.trim() || !line.skuId) { error.value = '请完整填写入库行'; return; }
      lines.push({ skuId: line.skuId, quantity: line.quantity.trim(), unitCostMinor });
    }
    const skuSet = new Set(lines.map(line => line.skuId));
    if (skuSet.size !== lines.length) { error.value = '同一单据请合并相同规格'; return; }
    await api('/stock-pools/POOL-01/purchase-receipts', 'POST', {
      supplierId: purchaseSupplier.value || undefined,
      documentRef: purchaseRef.value.trim() || undefined,
      note: purchaseNote.value.trim() || undefined,
      lines,
    }, crypto.randomUUID());
    purchaseLines.value = [{
      key: crypto.randomUUID(),
      skuId: inventory.value[0]?.skuId ?? '',
      quantity: '10',
      unitCost: '8.00',
    }];
    await load();
    emit('refresh');
  });
}

function loadInventoryDaily() {
  return run(async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(inventoryDate.value)) {
      error.value = '营业日格式应为 YYYY-MM-DD';
      return;
    }
    inventoryDaily.value = await api<InventoryDaily>(
      '/reports/inventory-daily?storeId=STORE-01&poolId=POOL-01&businessDate='
      + encodeURIComponent(inventoryDate.value),
    );
  });
}

function saveReorder() {
  return run(async () => {
    const item = inventory.value.find(row => row.skuId === reorderSku.value);
    if (!item) { error.value = '请选择规格'; return; }
    await api('/stores/STORE-01/catalog/skus/' + item.skuId, 'PUT', {
      sellable: item.sellable !== false,
      stockPoolId: 'POOL-01',
      reorderQty: reorderQty.value.trim() || null,
    }, crypto.randomUUID());
    await load();
  });
}

function filterLedger() {
  return run(async () => {
    movements.value = (await api<{ items: StockMovement[] }>(
      '/stock-pools/POOL-01/movements' + (ledgerSku.value ? '?skuId=' + encodeURIComponent(ledgerSku.value) : ''),
    )).items;
  });
}

function changeRole() {
  return run(async () => {
    await api('/stores/STORE-01/staff/' + roleStaff.value + '/role', 'PUT', {
      role: roleValue.value, reason: roleReason.value.trim(),
    }, crypto.randomUUID());
    await load();
  });
}

function loadReport() {
  return run(async () => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(reportDate.value)) {
      error.value = '营业日格式应为 YYYY-MM-DD';
      return;
    }
    report.value = await api<Report>(
      '/reports/daily-reconciliation?storeId=STORE-01&businessDate=' + encodeURIComponent(reportDate.value),
    );
  });
}

function reviewException(item: ExceptionItem) {
  return run(async () => {
    await api('/admin/legacy-exceptions/' + item.exceptionId + '/review', 'POST', {
      note: reviewNote.value.trim() || undefined,
    }, crypto.randomUUID());
    await load();
  });
}

function toggleWalletSpend(item: WalletAccess) {
  return run(async () => {
    await api('/stores/STORE-01/wallets/' + item.walletId + '/access', 'PUT', {
      canSpend: !item.canSpend,
      reason: item.canSpend ? '关闭本店钱包扣款' : '开放本店钱包扣款',
    }, crypto.randomUUID());
    await load();
  });
}

function saveHardwareCheck() {
  return run(async () => {
    await api('/stores/STORE-01/hardware/checks', 'POST', {
      registerId: hwRegister.value,
      device: hwDevice.value,
      result: hwResult.value,
      note: hwCheckNote.value.trim(),
    }, crypto.randomUUID());
    await load();
  });
}

function adjustWallet() {
  return run(async () => {
    const magnitude = cashMinor(adjustAmount.value);
    if (!magnitude || BigInt(magnitude) <= 0n) {
      error.value = '请输入有效调整金额';
      return;
    }
    const item = wallets.value.find(row => row.walletId === adjustWalletId.value);
    if (!item) { error.value = '请选择钱包'; return; }
    const wallet = await api<{ walletId: string; version: number }>(
      '/stores/STORE-01/members/' + item.memberId + '/wallet',
    );
    const amountMinor = adjustSigned.value === 'DEBIT' ? '-' + magnitude : magnitude;
    await api('/stores/STORE-01/wallets/' + item.walletId + '/adjustments', 'POST', {
      amountMinor,
      expectedWalletVersion: wallet.version,
      reason: walletAdjustReason.value.trim(),
    }, crypto.randomUUID());
    await load();
  });
}
</script>

<template>
  <section class="operation admin-panel">
    <div class="panel-heading">
      <h2>门店后台</h2>
      <button :disabled="active" @click="emit('close')">返回收银台</button>
    </div>
    <p class="muted">{{ props.register.storeName }} · 主管 {{ props.register.staffName }}</p>
    <p v-if="error" class="message" role="alert">{{ error }}</p>
    <div class="action-group admin-tabs">
      <button :class="{ primary: tab === 'catalog' }" @click="tab = 'catalog'">商品目录</button>
      <button :class="{ primary: tab === 'stock' }" @click="tab = 'stock'">进销存</button>
      <button :class="{ primary: tab === 'staff' }" @click="tab = 'staff'">员工角色</button>
      <button :class="{ primary: tab === 'wallets' }" @click="tab = 'wallets'">钱包扣款</button>
      <button :class="{ primary: tab === 'hardware' }" @click="tab = 'hardware'">硬件验收</button>
      <button :class="{ primary: tab === 'report' }" @click="tab = 'report'">营业对账</button>
      <button :class="{ primary: tab === 'exceptions' }" @click="tab = 'exceptions'">差异审阅</button>
    </div>

    <div v-if="tab === 'catalog'" class="panel">
      <form class="operation-fields" @submit.prevent="saveCategory">
        <h3>分类</h3>
        <label>新分类名称 <input v-model="categoryName" required></label>
        <button :disabled="active">保存分类</button>
      </form>
      <p v-for="item in categories" :key="item.categoryId" class="ledger-line">
        <span>{{ item.name }}</span><small>{{ item.productCount }} 个商品</small>
      </p>
      <form class="operation-fields section-rule" @submit.prevent="createProduct">
        <h3>新建单规格商品</h3>
        <label>名称 <input v-model="productName" required></label>
        <label>商品码 <input v-model="productCode" required></label>
        <label>售价（元） <input v-model="productPrice" inputmode="decimal" required></label>
        <label>分类
          <select v-model="productCategory">
            <option v-for="item in categories" :key="item.categoryId" :value="item.categoryId">{{ item.name }}</option>
          </select>
        </label>
        <button class="primary" :disabled="active">保存商品</button>
      </form>
      <form class="operation-fields section-rule" @submit.prevent="addSku">
        <h3>追加规格</h3>
        <label>商品
          <select v-model="skuProductId">
            <option v-for="item in products" :key="item.productId" :value="item.productId">{{ item.name }} · {{ item.code }}</option>
          </select>
        </label>
        <label>规格名 <input v-model="skuSpec" required></label>
        <label>规格条码 <input v-model="skuCode" required></label>
        <label>售价（元） <input v-model="skuPrice" inputmode="decimal" required></label>
        <button class="primary" :disabled="active">保存规格</button>
      </form>
      <div v-for="product in products" :key="product.productId" class="admin-product">
        <div class="ledger-line">
          <strong>{{ product.name }} · {{ product.code }}</strong>
          <button :disabled="active" @click="toggleProduct(product)">{{ product.status === 'ACTIVE' ? '停用' : '启用' }}</button>
        </div>
        <div v-for="sku in product.skus" :key="sku.skuId" class="ledger-line">
          <span>{{ sku.spec }} · {{ sku.skuCode || '默认码' }} · {{ formatMoney(sku.priceMinor) }} · {{ sku.status }}</span>
          <button :disabled="active" @click="toggleSku(product, sku.skuId, sku.sellable)">{{ sku.sellable ? '下架' : '上架' }}</button>
        </div>
      </div>
    </div>

    <div v-else-if="tab === 'stock'" class="panel">
      <h3>库存余额</h3>
      <p v-if="inventory.some(item => item.lowStock)" class="message" role="status">有规格低于补货点，请安排采购入库。</p>
      <p v-for="item in inventory" :key="item.skuId" class="ledger-line">
        <span>{{ item.name }} · {{ item.spec }}{{ item.lowStock ? ' · 低库存' : '' }}</span>
        <b>
          可售 {{ item.availableQty }}
          · 均价 {{ formatMoney(item.avgCostMinor ?? '0') }}
          · 货值 {{ formatMoney(item.inventoryValueMinor ?? '0') }}
        </b>
      </p>

      <form class="operation-fields section-rule" @submit.prevent="createSupplier">
        <h3>供应商</h3>
        <label>名称 <input v-model="supplierName" required></label>
        <button :disabled="active">新建供应商</button>
      </form>
      <p v-for="item in suppliers" :key="item.supplierId" class="ledger-line">
        <span>{{ item.name }}</span><small>{{ item.note || item.supplierId }}</small>
      </p>

      <form class="operation-fields section-rule" @submit.prevent="postPurchase">
        <h3>采购入库（可多行）</h3>
        <div v-for="line in purchaseLines" :key="line.key" class="operation-fields">
          <label>规格
            <select v-model="line.skuId" required>
              <option v-for="item in inventory" :key="item.skuId" :value="item.skuId">{{ item.name }} · {{ item.spec }}</option>
            </select>
          </label>
          <label>数量 <input v-model="line.quantity" inputmode="decimal" required></label>
          <label>进价（元） <input v-model="line.unitCost" inputmode="decimal" required></label>
          <button type="button" :disabled="active || purchaseLines.length <= 1" @click="removePurchaseLine(line.key)">删除行</button>
        </div>
        <button type="button" :disabled="active" @click="addPurchaseLine">加一行</button>
        <label>供应商
          <select v-model="purchaseSupplier">
            <option value="">不指定</option>
            <option v-for="item in suppliers" :key="item.supplierId" :value="item.supplierId">{{ item.name }}</option>
          </select>
        </label>
        <label>单据号 <input v-model="purchaseRef" placeholder="可选"></label>
        <label>备注 <input v-model="purchaseNote"></label>
        <button class="primary" :disabled="active">确认入库</button>
      </form>
      <p v-for="item in purchases" :key="item.receiptId" class="ledger-line">
        <span>{{ item.documentRef || item.receiptId.slice(0, 8) }} · {{ item.supplierName || '无供应商' }}</span>
        <b>{{ formatMoney(item.totalCostMinor) }}</b>
      </p>

      <form class="operation-fields section-rule" @submit.prevent="saveReorder">
        <h3>补货点</h3>
        <label>规格
          <select v-model="reorderSku">
            <option v-for="item in inventory" :key="item.skuId" :value="item.skuId">
              {{ item.name }} · {{ item.spec }} · 当前 {{ item.reorderQty ?? '未设' }}
            </option>
          </select>
        </label>
        <label>低于数量告警 <input v-model="reorderQty" inputmode="decimal" required></label>
        <button :disabled="active">保存补货点</button>
      </form>

      <form class="operation-fields section-rule" @submit.prevent="adjustStock">
        <h3>盘点调整</h3>
        <label>规格
          <select v-model="adjustSku">
            <option v-for="item in inventory" :key="item.skuId" :value="item.skuId">{{ item.name }} · {{ item.spec }} · 现存 {{ item.onHandQty }}</option>
          </select>
        </label>
        <label>实盘数量 <input v-model="countedQty" inputmode="decimal" required></label>
        <label>原因 <input v-model="adjustReason" required></label>
        <button class="primary" :disabled="active">确认调整</button>
      </form>

      <form class="operation-fields section-rule" @submit.prevent="filterLedger">
        <h3>库存流水</h3>
        <label>规格筛选
          <select v-model="ledgerSku">
            <option value="">全部</option>
            <option v-for="item in inventory" :key="item.skuId" :value="item.skuId">{{ item.name }} · {{ item.spec }}</option>
          </select>
        </label>
        <button :disabled="active">刷新流水</button>
      </form>
      <p v-if="!movements.length" class="muted">暂无库存流水</p>
      <p v-for="item in movements" :key="item.movementId" class="ledger-line">
        <span>{{ item.kind }} · {{ item.productName }} · {{ item.spec }}
          <template v-if="item.kind === 'SALE' && item.cogsMinor"> · 成本 {{ formatMoney(item.cogsMinor) }}</template>
        </span>
        <b>{{ item.quantityDelta }}</b>
      </p>

      <form class="operation-fields section-rule" @submit.prevent="loadInventoryDaily">
        <h3>进销存日报</h3>
        <label>营业日 <input v-model="inventoryDate" placeholder="YYYY-MM-DD" required></label>
        <button :disabled="active">按日期查询</button>
      </form>
      <template v-if="inventoryDaily">
        <div class="ledger-line"><span>采购进货额</span><b>{{ formatMoney(inventoryDaily.totals.purchaseCostMinor) }}</b></div>
        <div class="ledger-line"><span>销售成本</span><b>{{ formatMoney(inventoryDaily.totals.saleCogsMinor) }}</b></div>
        <div class="ledger-line"><span>期末货值</span><b>{{ formatMoney(inventoryDaily.totals.closingValueMinor) }}</b></div>
        <p v-for="item in inventoryDaily.items" :key="item.skuId" class="ledger-line">
          <span>{{ item.name }} · {{ item.spec }} · 期初 {{ item.openingQty }} / 进 {{ item.purchaseQty }} / 销 {{ item.saleQty }} / 期末 {{ item.closingQty }}</span>
          <b>货值 {{ formatMoney(item.closingValueMinor) }}</b>
        </p>
      </template>
    </div>

    <div v-else-if="tab === 'staff'" class="panel">
      <p v-for="item in staff" :key="item.staffId" class="ledger-line">
        <span>{{ item.name }} · {{ item.staffId }}</span><b>{{ item.role }}</b>
      </p>
      <form class="operation-fields section-rule" @submit.prevent="changeRole">
        <label>员工
          <select v-model="roleStaff">
            <option v-for="item in staff" :key="item.staffId" :value="item.staffId">{{ item.name }}</option>
          </select>
        </label>
        <label>角色
          <select v-model="roleValue"><option>CASHIER</option><option>SUPERVISOR</option></select>
        </label>
        <label>原因 <input v-model="roleReason" required></label>
        <button class="primary" :disabled="active">保存角色</button>
      </form>
    </div>

    <div v-else-if="tab === 'wallets'" class="panel">
      <p class="muted">仅已核准且正常的钱包可开放本店扣款。</p>
      <article v-for="item in wallets" :key="item.walletId" class="admin-product">
        <div class="ledger-line">
          <strong>{{ item.displayName }} · {{ item.memberNo }}</strong>
          <button :disabled="active || (item.openingStatus !== 'APPROVED' || item.walletStatus !== 'ACTIVE') && !item.canSpend"
            @click="toggleWalletSpend(item)">
            {{ item.canSpend ? '关闭扣款' : '开放扣款' }}
          </button>
        </div>
        <p class="muted">可用 {{ formatMoney(item.availableMinor) }} · 期初 {{ item.openingStatus }} · 钱包 {{ item.walletStatus }}</p>
      </article>
      <form class="operation-fields section-rule" @submit.prevent="adjustWallet">
        <h3>余款调整（ADJUST）</h3>
        <label>钱包
          <select v-model="adjustWalletId">
            <option v-for="item in wallets" :key="item.walletId" :value="item.walletId">
              {{ item.displayName }} · {{ item.memberNo }} · {{ formatMoney(item.availableMinor) }}
            </option>
          </select>
        </label>
        <label>方向
          <select v-model="adjustSigned">
            <option value="CREDIT">调增</option>
            <option value="DEBIT">调减</option>
          </select>
        </label>
        <label>金额（元） <input v-model="adjustAmount" inputmode="decimal" required></label>
        <label>原因 <input v-model="walletAdjustReason" required></label>
        <button class="primary" :disabled="active">确认调整</button>
      </form>
    </div>

    <div v-else-if="tab === 'hardware'" class="panel">
      <p class="muted">{{ hardwareNote || '本机硬件验收登记，不代表真实外设已通过签字验收。' }}</p>
      <form class="operation-fields" @submit.prevent="saveHardwareCheck">
        <h3>登记验收结果</h3>
        <label>终端
          <select v-model="hwRegister">
            <option value="T1">T1</option>
            <option value="T2">T2</option>
          </select>
        </label>
        <label>设备
          <select v-model="hwDevice">
            <option value="SCANNER">扫码枪</option>
            <option value="PRINTER">小票机</option>
            <option value="DRAWER">钱箱</option>
          </select>
        </label>
        <label>结果
          <select v-model="hwResult">
            <option value="PASS">通过</option>
            <option value="FAIL">未通过</option>
            <option value="SKIP">暂缓</option>
          </select>
        </label>
        <label>备注 <input v-model="hwCheckNote" required></label>
        <button class="primary" :disabled="active">保存登记</button>
      </form>
      <h3 class="section-rule">最近登记</h3>
      <p v-if="!hardwareChecks.length" class="muted">尚无验收记录</p>
      <p v-for="item in hardwareChecks" :key="item.checkId" class="ledger-line">
        <span>{{ item.registerId }} · {{ item.device }} · {{ item.result }}</span>
        <small>{{ item.note }}</small>
      </p>
      <h3 class="section-rule">本机事件</h3>
      <p v-if="!hardwareEvents.length" class="muted">尚无开匣/打印/扫码事件</p>
      <p v-for="item in hardwareEvents" :key="item.eventId" class="ledger-line">
        <span>{{ item.registerId }} · {{ item.kind }}</span>
        <small>{{ item.note || item.sourceRef || item.eventId }}</small>
      </p>
      <h3 class="section-rule">餐饮桌台（只读）</h3>
      <p class="muted">桌台仅保留模型，首版不开放开台结账。</p>
      <p v-for="item in diningTables" :key="item.tableId" class="ledger-line">
        <span>{{ item.areaName }} · {{ item.name }}</span>
        <b>{{ item.seats }} 座</b>
      </p>
    </div>

    <div v-else-if="tab === 'report' && report" class="panel">
      <form class="operation-fields" @submit.prevent="loadReport">
        <label>营业日 <input v-model="reportDate" placeholder="YYYY-MM-DD" required></label>
        <button :disabled="active">按日期查询</button>
      </form>
      <p class="muted">营业日 {{ report.businessDate }}</p>
      <div class="ledger-line"><span>现金实收</span><b>{{ formatMoney(report.cashReceivedMinor) }}</b></div>
      <div class="ledger-line"><span>其中钱包充值现金</span><b>{{ formatMoney(report.walletTopupCashMinor ?? '0') }}</b></div>
      <div class="ledger-line"><span>钱包消费实收</span><b>{{ formatMoney(report.walletReceivedMinor ?? '0') }}</b></div>
      <div class="ledger-line"><span>扫码实收</span><b>{{ formatMoney(report.channelReceivedMinor ?? '0') }}</b></div>
      <div class="ledger-line"><span>已付现退款</span><b>{{ formatMoney(report.cashRefundedMinor) }}</b></div>
      <div class="ledger-line"><span>净现金</span><b>{{ formatMoney(report.netCashMinor) }}</b></div>
      <div class="ledger-line"><span>已收款订单</span><b>{{ report.paidOrderCount }}</b></div>
      <div v-for="shift in report.shifts" :key="shift.shiftId" class="ledger-line">
        <span>{{ shift.registerId }} · {{ shift.open ? '开放' : '已关班' }}</span>
        <b>应有 {{ formatMoney(shift.expectedCashMinor) }}</b>
      </div>
      <p v-if="!report.pendingRefunds.length" class="muted">没有待付现退款</p>
      <p v-for="item in report.pendingRefunds" :key="item.refundId" class="ledger-line">
        <span>{{ item.orderNo }}</span><b>{{ formatMoney(item.amountMinor) }}</b>
      </p>
    </div>

    <div v-else class="panel">
      <label class="operation-fields">审阅备注 <input v-model="reviewNote"></label>
      <p v-if="!exceptions.length" class="muted">暂无差异</p>
      <article v-for="item in exceptions" :key="item.exceptionId" class="admin-product">
        <div class="ledger-line">
          <strong>{{ item.kind }} · {{ item.sourceRef }}</strong>
          <button v-if="item.status === 'OPEN'" class="primary" :disabled="active" @click="reviewException(item)">标记已审阅</button>
          <small v-else>{{ item.status }}</small>
        </div>
        <p>{{ item.summary }}</p>
        <small>{{ item.status }}</small>
      </article>
    </div>
  </section>
</template>
