import { ref } from 'vue';
import { ApiError } from './api.js';
import type { Order, RefundStatus } from './api.js';

export type PrintStatus = 'PENDING' | 'SUCCESS' | 'FAILED' | 'UNKNOWN';
export type PrintAttempt = {
  printAttemptId: string;
  registerId: string;
  status: PrintStatus;
  originalPrintAttemptId: string | null;
  reason: string | null;
  resultNote: string | null;
  recorded?: boolean;
};
export type Receipt = {
  receiptSnapshotId: string;
  snapshotVersion: number;
  soldAt: string;
  content: Order;
  attempts: PrintAttempt[];
};
export type Refund = {
  refundId: string;
  orderId: string;
  refundStatus: RefundStatus;
  reason: string;
  refundPaymentId: string;
  originalPaymentId: string;
  originalPaymentMethod?: 'CASH' | 'WALLET' | 'WECHAT' | 'ALIPAY';
  settlement?: 'CASH' | 'WALLET' | 'CHANNEL';
  amountMinor: string;
  refundReservedMinor: string;
  refundedMinor: string;
  assignedRegisterId: string | null;
  assignedShiftId: string | null;
  cashDisbursementId: string | null;
  payoutShiftId: string | null;
  businessDate: string | null;
  lines: {
    refundLineId: string;
    orderLineId: string;
    name: string;
    spec: string;
    quantity: string;
    receivedQty: string;
    amountMinor: string;
    returnStatus: 'PENDING' | 'RECEIVED';
  }[];
};
export type ShiftSummary = {
  shiftId: string;
  registerId: string;
  businessDate: string;
  shiftStatus: 'OPEN' | 'CLOSED';
  openingCashMinor: string;
  cashReceivedMinor: string;
  cashRefundedMinor: string;
  expectedCashMinor: string;
  countedCashMinor: string | null;
  differenceMinor: string | null;
  differenceReason?: string;
  closedBy?: string;
  summaryVersion: string;
  shiftCloseId?: string;
  pendingSales: { orderId: string }[];
  pendingRefunds: { refundId: string; amountMinor: string }[];
};

export function useOperation() {
  const busy = ref(false);
  const error = ref('');
  async function run(work: () => Promise<void>) {
    if (busy.value) return;
    busy.value = true;
    error.value = '';
    try {
      await work();
    } catch (reason) {
      error.value = reason instanceof ApiError ? reason.message : '连接中断，请重新查询状态。';
    } finally {
      busy.value = false;
    }
  }
  return { busy, error, run };
}
