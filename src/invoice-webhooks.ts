import { createHmac, randomUUID } from "crypto";
import { assertSafeWebhookUrl, UnsafeWebhookUrlError } from "./webhook-url.js";
import { validateWebhookSignature } from "./webhook-service.js";
import { invoiceStore, newEventId } from "./invoice-store.js";
import { invoiceNowIso, invoiceNowMs, invoicePayBaseUrl } from "./invoice-config.js";
import { Invoice, InvoiceEvent, InvoiceEventType, InvoicePayment, InvoiceStatus } from "./invoice-types.js";

const BACKOFF_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  12 * 60 * 60_000,
];

export { validateWebhookSignature };

function signPayload(payload: string, timestamp: number, secret: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
}

export function invoiceWebhookSignatureHeader(
  body: string,
  timestamp: number,
  secret: string,
  prevSecret?: string
): string {
  const current = `sha256=${signPayload(body, timestamp, secret)}`;
  if (!prevSecret) return current;
  return `${current} sha256=${signPayload(body, timestamp, prevSecret)}`;
}

export function buildInvoiceWebhookPayload(event: InvoiceEvent, invoice: Invoice, payment?: InvoicePayment) {
  return {
    id: event.id,
    type: event.type,
    createdAt: event.createdAt,
    data: {
      invoice: {
        id: invoice.id,
        status: event.status,
        previousStatus: event.previousStatus,
        amount: invoice.amount,
        receivedAmount: invoice.receivedAmount,
        currency: invoice.currency,
        destinationTag: invoice.destinationTag,
        customerRef: invoice.customerRef,
        paymentUrl: `${invoicePayBaseUrl()}/pay/${invoice.publicId}`,
      },
      payment: payment
        ? { txHash: payment.txHash, deliveredAmount: payment.deliveredAmount, late: payment.late }
        : undefined,
    },
  };
}

function queueDelivery(ownerId: string, eventId: string, url: string): void {
  invoiceStore.insertDelivery({
    id: `whd_${randomUUID()}`,
    eventId,
    ownerId,
    url,
    attempts: 0,
    nextAttemptAt: invoiceNowIso(),
    status: "pending",
  });
}

export function recordInvoiceEvent(opts: {
  ownerId: string;
  invoice: Invoice;
  type: InvoiceEventType;
  previousStatus: InvoiceStatus | null;
  payment?: InvoicePayment;
}): InvoiceEvent {
  const event: InvoiceEvent = {
    id: newEventId(),
    ownerId: opts.ownerId,
    invoiceId: opts.invoice.id,
    type: opts.type,
    previousStatus: opts.previousStatus,
    status: opts.invoice.status,
    paymentTxHash: opts.payment?.txHash,
    createdAt: invoiceNowIso(),
  };
  invoiceStore.insertEvent(event);
  const account = invoiceStore.getAccount(opts.ownerId);
  if (account?.webhookUrl && account.webhookSecret) {
    queueDelivery(opts.ownerId, event.id, account.webhookUrl);
  }
  return event;
}

export function enqueueTestWebhook(ownerId: string): InvoiceEvent {
  const account = invoiceStore.getAccount(ownerId);
  const event: InvoiceEvent = {
    id: newEventId(),
    ownerId,
    invoiceId: "",
    type: "webhook.test",
    previousStatus: null,
    status: "open",
    createdAt: invoiceNowIso(),
  };
  invoiceStore.insertEvent(event);
  if (account?.webhookUrl) {
    queueDelivery(ownerId, event.id, account.webhookUrl);
  }
  return event;
}

export async function processInvoiceWebhookDeliveries(): Promise<void> {
  const pending = invoiceStore.listPendingDeliveries(invoiceNowIso());
  for (const delivery of pending) {
    await attemptDelivery(delivery.id);
  }
}

async function attemptDelivery(deliveryId: string): Promise<void> {
  const d = invoiceStore.getDelivery(deliveryId);
  if (!d || d.status !== "pending") return;
  const event = invoiceStore.getEvent(d.eventId);
  const account = invoiceStore.getAccount(d.ownerId);
  if (!event || !account?.webhookUrl || !account.webhookSecret) {
    invoiceStore.updateDelivery(d.id, { status: "failed", lastError: "missing webhook config" });
    return;
  }

  const invoice = event.invoiceId ? invoiceStore.getInvoice(event.invoiceId) : undefined;
  const payment =
    event.paymentTxHash && invoice
      ? invoiceStore.listPaymentsForInvoice(invoice.id).find((p) => p.txHash === event.paymentTxHash)
      : undefined;

  const payload =
    event.type === "webhook.test"
      ? { id: event.id, type: "webhook.test", createdAt: event.createdAt, data: { ok: true } }
      : invoice
        ? buildInvoiceWebhookPayload(event, invoice, payment)
        : { id: event.id, type: event.type, createdAt: event.createdAt, data: {} };
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(invoiceNowMs() / 1000);
  const prevOk =
    account.webhookSecretPrev &&
    account.webhookSecretPrevExpiresAt &&
    Date.parse(account.webhookSecretPrevExpiresAt) > invoiceNowMs()
      ? account.webhookSecretPrev
      : undefined;
  const signature = invoiceWebhookSignatureHeader(body, timestamp, account.webhookSecret, prevOk);

  try {
    await assertSafeWebhookUrl(d.url);
  } catch (err) {
    const message = err instanceof UnsafeWebhookUrlError ? err.message : "unsafe webhook url";
    invoiceStore.updateDelivery(d.id, {
      status: "failed",
      lastError: message,
      attempts: d.attempts + 1,
    });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(d.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Timestamp": String(timestamp),
        "X-Webhook-Signature": signature,
        "X-Webhook-Id": event.id,
        "X-Webhook-Event": event.type,
      },
      body,
      signal: controller.signal,
      redirect: "manual",
    });
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`redirect ${response.status}`);
    }
    if (response.status >= 200 && response.status < 300) {
      invoiceStore.updateDelivery(d.id, {
        status: "delivered",
        attempts: d.attempts + 1,
        lastStatusCode: response.status,
        deliveredAt: invoiceNowIso(),
      });
      return;
    }
    throw new Error(`HTTP ${response.status}`);
  } catch (err) {
    const attempts = d.attempts + 1;
    const lastError = err instanceof Error ? err.message : String(err);
    const lastStatusCode = lastError.startsWith("HTTP ")
      ? Number(lastError.slice(5).split(/[^\d]/)[0]) || undefined
      : undefined;
    if (attempts > BACKOFF_MS.length) {
      invoiceStore.updateDelivery(d.id, { status: "failed", attempts, lastError, lastStatusCode });
      return;
    }
    const delay = BACKOFF_MS[attempts - 1];
    invoiceStore.updateDelivery(d.id, {
      status: "pending",
      attempts,
      lastError,
      lastStatusCode,
      nextAttemptAt: new Date(invoiceNowMs() + delay).toISOString(),
    });
  } finally {
    clearTimeout(timeout);
  }
}
