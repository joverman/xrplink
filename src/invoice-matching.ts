import { TF_PARTIAL_PAYMENT, XrplIssuedAmount, XrplTxResult, RIPPLE_EPOCH } from "./xrpl-tx.js";
import { RLUSD_HEX } from "./x402-service.js";
import {
  AmountError,
  addScaled,
  dropsToScaled,
  formatScaled,
  parseToScaled,
  remainingScaled,
} from "./invoice-amounts.js";
import { Invoice, InvoicePayment, InvoiceStatus, UnmatchedReason } from "./invoice-types.js";

export function isRlusdCurrency(currency: string | undefined | null): boolean {
  if (!currency) return false;
  const c = currency.toUpperCase();
  return c === "RLUSD" || c === RLUSD_HEX;
}

export type DeliveredAsset =
  | { kind: "xrp"; drops: string; scaled: bigint; decimal: string }
  | { kind: "issued"; currency: string; issuer: string | null; value: string; scaled: bigint; decimal: string }
  | { kind: "zero" }
  | { kind: "unavailable" };

export function deliveredFromTx(tx: XrplTxResult): DeliveredAsset {
  const raw = tx.meta?.delivered_amount ?? tx.meta?.DeliveredAmount ?? tx.Amount;
  if (raw === "unavailable") return { kind: "unavailable" };
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    if (raw === "0") return { kind: "zero" };
    try {
      const scaled = dropsToScaled(raw);
      return { kind: "xrp", drops: raw, scaled, decimal: formatScaled(scaled) };
    } catch {
      return { kind: "unavailable" };
    }
  }
  if (raw && typeof raw === "object") {
    const issued = raw as XrplIssuedAmount;
    if (!issued.value) return { kind: "unavailable" };
    try {
      const scaled = parseToScaled(issued.value);
      if (scaled <= 0n) return { kind: "zero" };
      return {
        kind: "issued",
        currency: issued.currency || "",
        issuer: issued.issuer || null,
        value: issued.value,
        scaled,
        decimal: formatScaled(scaled),
      };
    } catch {
      return { kind: "unavailable" };
    }
  }
  return { kind: "unavailable" };
}

export function paymentCloseTimeIso(tx: XrplTxResult & { close_time_iso?: string }): string {
  if (typeof tx.close_time_iso === "string" && tx.close_time_iso) {
    const d = new Date(tx.close_time_iso);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof tx.date === "number") {
    return new Date((RIPPLE_EPOCH + tx.date) * 1000).toISOString();
  }
  return new Date(0).toISOString();
}

export function hasPartialPaymentFlag(tx: XrplTxResult): boolean {
  return ((tx.Flags || 0) & TF_PARTIAL_PAYMENT) === TF_PARTIAL_PAYMENT;
}

export function countsTowardInvoice(payment: InvoicePayment, invoice: Invoice): boolean {
  if (payment.invoiceId !== invoice.id) return false;
  if (payment.unmatchedReason) return false;
  if (payment.matchType === "unmatched") return false;
  try {
    if (parseToScaled(payment.deliveredAmount) <= 0n) return false;
  } catch {
    return false;
  }
  if (invoice.currency === "XRP") return payment.currency === "XRP";
  return isRlusdCurrency(payment.currency) && payment.issuer === invoice.issuer;
}

export function sumCounted(invoice: Invoice, payments: InvoicePayment[]): bigint {
  let total = 0n;
  for (const p of payments) {
    if (!countsTowardInvoice(p, invoice)) continue;
    try {
      total = addScaled(total, parseToScaled(p.deliveredAmount));
    } catch {
      /* skip malformed */
    }
  }
  return total;
}

export function deriveStatus(invoice: Invoice, received: bigint, nowMs: number): InvoiceStatus {
  if (invoice.status === "void") return "void";
  const amount = parseToScaled(invoice.amount);
  const expired = nowMs > Date.parse(invoice.expiresAt);
  if (received === 0n) return expired ? "expired" : "open";
  if (received < amount) return expired ? "expired" : "partially_paid";
  if (received === amount) return "paid";
  return "overpaid";
}

export interface StatusRecompute {
  status: InvoiceStatus;
  receivedAmount: string;
  overpaidAmount: string;
  hasLatePayment: boolean;
  paidAt?: string;
}

export function recomputeInvoice(
  invoice: Invoice,
  payments: InvoicePayment[],
  nowMs: number
): StatusRecompute {
  const amount = parseToScaled(invoice.amount);
  const received = sumCounted(invoice, payments);
  const status = deriveStatus(invoice, received, nowMs);
  const overpaid = received > amount ? received - amount : 0n;
  const late = payments.some((p) => p.invoiceId === invoice.id && p.late && countsTowardInvoice(p, invoice));
  let paidAt = invoice.paidAt;
  if ((status === "paid" || status === "overpaid") && !paidAt) {
    const counted = payments
      .filter((p) => countsTowardInvoice(p, invoice))
      .sort((a, b) => a.closeTime.localeCompare(b.closeTime));
    let running = 0n;
    for (const p of counted) {
      try {
        running = addScaled(running, parseToScaled(p.deliveredAmount));
      } catch {
        continue;
      }
      if (running >= amount) {
        paidAt = p.closeTime;
        break;
      }
    }
  }
  return {
    status,
    receivedAmount: formatScaled(received),
    overpaidAmount: formatScaled(overpaid),
    hasLatePayment: late || invoice.hasLatePayment,
    paidAt,
  };
}

export function remainingAmount(invoice: Invoice): string {
  try {
    const amount = parseToScaled(invoice.amount);
    const received = parseToScaled(invoice.receivedAmount || "0");
    return formatScaled(remainingScaled(amount, received));
  } catch {
    return invoice.amount;
  }
}

export function assetMatchesInvoice(
  invoice: Invoice,
  asset: DeliveredAsset
): { ok: true } | { ok: false; reason: UnmatchedReason } {
  if (asset.kind === "unavailable" || asset.kind === "zero") {
    return { ok: false, reason: "zero_amount" };
  }
  if (invoice.currency === "XRP") {
    if (asset.kind !== "xrp") return { ok: false, reason: "wrong_currency" };
    return { ok: true };
  }
  if (asset.kind !== "issued") return { ok: false, reason: "wrong_currency" };
  if (!isRlusdCurrency(asset.currency)) return { ok: false, reason: "wrong_currency" };
  if (!asset.issuer || asset.issuer !== invoice.issuer) return { ok: false, reason: "wrong_issuer" };
  return { ok: true };
}

export function currencyLabel(asset: DeliveredAsset): string {
  if (asset.kind === "xrp") return "XRP";
  if (asset.kind === "issued") return isRlusdCurrency(asset.currency) ? "RLUSD" : asset.currency;
  return "unknown";
}

export function unwrapAccountTx(entry: any): {
  tx: XrplTxResult;
  meta: XrplTxResult["meta"];
  validated: boolean;
  hash: string;
} | null {
  const tx = (entry?.tx || entry?.tx_json || entry) as XrplTxResult;
  if (!tx || typeof tx !== "object") return null;
  const meta = (entry?.meta || entry?.meta_json || tx.meta) as XrplTxResult["meta"];
  const validated = entry?.validated === true || tx.validated === true;
  const hash = String(entry?.hash || tx.hash || "").replace(/^0x/i, "").toUpperCase();
  return { tx: { ...tx, meta }, meta, validated, hash };
}

export function isIncomingSuccessPayment(entry: ReturnType<typeof unwrapAccountTx>, address: string): boolean {
  if (!entry) return false;
  if (!entry.validated) return false;
  if (entry.tx.TransactionType !== "Payment") return false;
  if (entry.meta?.TransactionResult !== "tesSUCCESS") return false;
  if (entry.tx.Destination !== address) return false;
  if (entry.tx.Account === address) return false;
  return true;
}

export function assertPositiveAmount(_value: string): void {
  void _value;
}

export { AmountError };
