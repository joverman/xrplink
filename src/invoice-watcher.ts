import { randomUUID } from "crypto";
import { xrplRpc } from "./xrpl-tx.js";
import {
  isInvoicingEnabled,
  invoiceNowIso,
  invoiceNowMs,
  invoicePollIntervalMs,
} from "./invoice-config.js";
import { invoiceStore } from "./invoice-store.js";
import {
  assetMatchesInvoice,
  currencyLabel,
  deliveredFromTx,
  hasPartialPaymentFlag,
  isIncomingSuccessPayment,
  paymentCloseTimeIso,
  recomputeInvoice,
  unwrapAccountTx,
} from "./invoice-matching.js";
import { recordInvoiceEvent, processInvoiceWebhookDeliveries } from "./invoice-webhooks.js";
import { Invoice, InvoicePayment, InvoiceStatus, UnmatchedReason } from "./invoice-types.js";

let timer: NodeJS.Timeout | null = null;
let ticking = false;

export function startInvoiceWatcher(): void {
  if (!isInvoicingEnabled()) return;
  if (timer) return;
  const interval = invoicePollIntervalMs();
  timer = setInterval(() => {
    runWatcherTick().catch((err) => {
      console.warn("Invoice watcher tick failed:", err instanceof Error ? err.message : String(err));
    });
  }, interval);
  timer.unref?.();
}

export function stopInvoiceWatcher(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

export async function runWatcherTick(): Promise<void> {
  if (!isInvoicingEnabled()) return;
  if (ticking) return;
  ticking = true;
  try {
    await scanWatchedAddresses();
    await expireOpenInvoices();
    await processInvoiceWebhookDeliveries();
  } finally {
    ticking = false;
  }
}

async function scanWatchedAddresses(): Promise<void> {
  const accounts = invoiceStore.listAccounts();
  for (const account of accounts) {
    for (const rec of account.addresses) {
      try {
        await scanOneAddress(account.ownerId, rec.address, rec.network, rec.watchFromLedger, rec.lastScannedLedger);
      } catch (err) {
        console.warn(
          `Invoice watcher: address ${rec.address} on ${rec.network} failed:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }
}

async function scanOneAddress(
  ownerId: string,
  address: string,
  network: string,
  watchFromLedger: number,
  lastScannedLedger: number
): Promise<void> {
  const minLedger = Math.max(watchFromLedger, Math.max(0, lastScannedLedger - 5));
  let marker: unknown = undefined;
  let maxSeen = lastScannedLedger;
  let lastHash: string | undefined;
  let pages = 0;
  do {
    const params: Record<string, unknown> = {
      account: address,
      ledger_index_min: minLedger,
      ledger_index_max: "validated",
      forward: true,
      limit: 200,
    };
    if (marker) params.marker = marker;
    const outcome = await xrplRpc("account_tx", [params]);
    if (outcome.status === "unavailable") {
      console.warn(`Invoice watcher: XRPL RPC unavailable for ${address}; cursor unchanged`);
      return;
    }
    if (outcome.status !== "ok") {
      console.warn(`Invoice watcher: account_tx error for ${address}: ${outcome.error}`);
      return;
    }
    const txs = Array.isArray(outcome.result?.transactions) ? outcome.result.transactions : [];
    for (const raw of txs) {
      const entry = unwrapAccountTx(raw);
      if (!isIncomingSuccessPayment(entry, address)) continue;
      const ledgerIndex = Number(entry!.tx.ledger_index || entry!.tx.inLedger || raw.ledger_index || 0);
      await ingestPayment(ownerId, address, network, entry!, ledgerIndex);
      if (ledgerIndex > maxSeen) maxSeen = ledgerIndex;
      lastHash = entry!.hash;
    }
    marker = outcome.result?.marker;
    pages += 1;
  } while (marker && pages < 50);

  if (maxSeen !== lastScannedLedger || lastHash) {
    invoiceStore.updateAddressCursor(ownerId, address, network, maxSeen, lastHash);
  }
}

async function ingestPayment(
  ownerId: string,
  address: string,
  network: string,
  entry: NonNullable<ReturnType<typeof unwrapAccountTx>>,
  ledgerIndex: number
): Promise<void> {
  const txHash = entry.hash;
  if (!txHash || txHash.length < 16) return;
  await invoiceStore.withLock(() => {
    if (invoiceStore.getPaymentByTx(network, txHash)) return;
    const asset = deliveredFromTx(entry.tx);
    const tag = typeof entry.tx.DestinationTag === "number" ? entry.tx.DestinationTag : null;
    const closeTime = paymentCloseTimeIso(entry.tx);
    const nowMs = invoiceNowMs();

    let invoiceId: string | null = null;
    let matchType: InvoicePayment["matchType"] = "unmatched";
    let unmatchedReason: UnmatchedReason | undefined;
    let late = false;
    let matchedInvoice: Invoice | undefined;

    if (asset.kind === "unavailable" || asset.kind === "zero") {
      unmatchedReason = "zero_amount";
    } else if (tag === null) {
      unmatchedReason = "no_tag";
    } else {
      const found = invoiceStore.findReservedInvoiceForTag(network, address, tag, nowMs);
      if (!found) {
        unmatchedReason = "unknown_tag";
      } else if (!found.reserved) {
        unmatchedReason = "after_tag_release";
      } else {
        matchedInvoice = found.invoice;
        invoiceId = found.invoice.id;
        if (found.invoice.status === "void") {
          matchType = "tag";
          unmatchedReason = "invoice_void";
        } else {
          const fit = assetMatchesInvoice(found.invoice, asset);
          if (!fit.ok) {
            matchType = "tag";
            unmatchedReason = fit.reason;
          } else {
            matchType = "tag";
            late = Date.parse(closeTime) > Date.parse(found.invoice.expiresAt);
          }
        }
      }
    }

    const payment: InvoicePayment = {
      id: randomUUID(),
      network: network as InvoicePayment["network"],
      txHash,
      ledgerIndex,
      closeTime,
      fromAddress: entry.tx.Account,
      toAddress: address,
      destinationTag: tag,
      currency: currencyLabel(asset),
      issuer: asset.kind === "issued" ? asset.issuer : null,
      deliveredAmount: asset.kind === "xrp" || asset.kind === "issued" ? asset.decimal : "0",
      partialPaymentFlag: hasPartialPaymentFlag(entry.tx),
      invoiceId,
      matchType,
      unmatchedReason,
      late,
      recordedAt: invoiceNowIso(),
    };
    invoiceStore.insertPayment(payment);

    if (asset.kind === "unavailable") {
      console.warn(`Invoice watcher: delivered_amount unavailable for ${txHash}`);
    }

    if (!matchedInvoice || !invoiceId) return;
    if (matchedInvoice.status === "void") return;

    const previous: InvoiceStatus = matchedInvoice.status;
    const payments = invoiceStore.listPaymentsForInvoice(invoiceId);
    const recomputed = recomputeInvoice(matchedInvoice, payments, nowMs);
    const next = invoiceStore.updateInvoice(invoiceId, recomputed)!;

    if (unmatchedReason === "wrong_currency" || unmatchedReason === "wrong_issuer") {
      recordInvoiceEvent({
        ownerId,
        invoice: next,
        type: "invoice.payment_attached",
        previousStatus: previous,
        payment,
      });
      return;
    }

    if (recomputed.status !== previous) {
      recordInvoiceEvent({
        ownerId,
        invoice: next,
        type: statusEvent(recomputed.status),
        previousStatus: previous,
        payment,
      });
    }
    if (late) {
      recordInvoiceEvent({
        ownerId,
        invoice: next,
        type: "invoice.late_payment",
        previousStatus: previous,
        payment,
      });
    }
  });
}

function statusEvent(
  status: InvoiceStatus
): "invoice.partially_paid" | "invoice.paid" | "invoice.overpaid" | "invoice.expired" | "invoice.voided" {
  if (status === "partially_paid") return "invoice.partially_paid";
  if (status === "paid") return "invoice.paid";
  if (status === "overpaid") return "invoice.overpaid";
  if (status === "expired") return "invoice.expired";
  return "invoice.voided";
}

async function expireOpenInvoices(): Promise<void> {
  const nowMs = invoiceNowMs();
  await invoiceStore.withLock(() => {
    for (const invoice of invoiceStore.listAllInvoices()) {
      if (invoice.status !== "open" && invoice.status !== "partially_paid") continue;
      if (nowMs <= Date.parse(invoice.expiresAt)) continue;
      const previous = invoice.status;
      const recomputed = recomputeInvoice(invoice, invoiceStore.listPaymentsForInvoice(invoice.id), nowMs);
      const next = invoiceStore.updateInvoice(invoice.id, recomputed)!;
      if (next.status !== previous) {
        recordInvoiceEvent({
          ownerId: invoice.ownerId,
          invoice: next,
          type: statusEvent(next.status),
          previousStatus: previous,
        });
      }
    }
  });
}
