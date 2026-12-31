import { ApiKey, Tier } from "./types.js";
import { StoredUser } from "./user-store.js";
import { formatError } from "./mcp/errors.js";
import {
  getXrplLedgerNetwork,
  xrplLedgerExplorerTxUrl,
  xrplRpc,
} from "./xrpl-tx.js";
import { attestXrpPayment } from "./attest.js";
import { assertSafeWebhookUrl, UnsafeWebhookUrlError } from "./webhook-url.js";
import {
  invoiceDefaultExpiryHours,
  invoiceMaxExpiryHours,
  invoiceMonthlyLimit,
  invoiceNowIso,
  invoiceNowMs,
  invoicePayBaseUrl,
  invoiceRlusdIssuer,
  invoiceUsageMonthKey,
  invoiceUsageResetDate,
  invoiceWebhooksAllowed,
} from "./invoice-config.js";
import { AmountError, parseInvoiceAmount, minXrpScaled, scaledToDrops, formatScaled, parseToScaled } from "./invoice-amounts.js";
import { validateClassicAddress } from "./invoice-address.js";
import { ownerIdForUser, ownerTier, resolveOwnerId } from "./invoice-owner.js";
import {
  hashIdempotencyBody,
  invoiceStore,
  newInvoiceId,
  newPublicId,
  newWebhookSecret,
  receivingAddressOnAccount,
} from "./invoice-store.js";
import {
  assetMatchesInvoice,
  countsTowardInvoice,
  remainingAmount,
  recomputeInvoice,
  isRlusdCurrency,
  type DeliveredAsset,
} from "./invoice-matching.js";
import { enqueueTestWebhook, recordInvoiceEvent } from "./invoice-webhooks.js";
import {
  Invoice,
  InvoiceCreatedVia,
  InvoiceCurrency,
  InvoicePayment,
  InvoiceResponse,
  LSF_REQUIRE_DEST_TAG,
} from "./invoice-types.js";

export class InvoiceServiceError extends Error {
  httpStatus: number;
  body: Record<string, unknown>;
  constructor(httpStatus: number, code: string, ctx?: Record<string, string>, extra?: Record<string, unknown>) {
    const formatted = formatError(code, ctx);
    super(formatted.message);
    this.httpStatus = httpStatus;
    this.body = { ...formatted, ...extra };
  }
}

function fail(status: number, code: string, ctx?: Record<string, string>, extra?: Record<string, unknown>): never {
  throw new InvoiceServiceError(status, code, ctx, extra);
}

export type OwnerCtx = { ownerId: string; tier: Tier; apiKeyRecord?: ApiKey };

export function ownerFromApiKey(apiKeyRecord: ApiKey): OwnerCtx {
  return { ownerId: resolveOwnerId(apiKeyRecord), tier: ownerTier(apiKeyRecord), apiKeyRecord };
}

export function ownerFromUser(user: StoredUser): OwnerCtx {
  return { ownerId: ownerIdForUser(user), tier: user.tier };
}

function toResponse(invoice: Invoice, payments?: InvoicePayment[]): InvoiceResponse {
  const matched = (payments || invoiceStore.listPaymentsForInvoice(invoice.id)).filter(
    (p) => p.invoiceId === invoice.id && p.matchType !== "unmatched"
  );
  return {
    id: invoice.id,
    status: invoice.status,
    network: invoice.network,
    currency: invoice.currency,
    issuer: invoice.issuer,
    amount: invoice.amount,
    receivedAmount: invoice.receivedAmount,
    remainingAmount: remainingAmount(invoice),
    overpaidAmount: invoice.overpaidAmount,
    receivingAddress: invoice.receivingAddress,
    destinationTag: invoice.destinationTag,
    paymentUrl: `${invoicePayBaseUrl()}/pay/${invoice.publicId}`,
    receiptUrl: `${invoicePayBaseUrl()}/pay/${invoice.publicId}/receipt`,
    expiresAt: invoice.expiresAt,
    hasLatePayment: invoice.hasLatePayment,
    customerRef: invoice.customerRef,
    description: invoice.description,
    metadata: invoice.metadata,
    payments: matched.map((p) => ({
      txHash: p.txHash,
      deliveredAmount: p.deliveredAmount,
      currency: p.currency,
      issuer: p.issuer,
      fromAddress: p.fromAddress,
      closeTime: p.closeTime,
      late: p.late,
      explorerUrl: xrplLedgerExplorerTxUrl(p.txHash, invoice.network),
      attestationId: p.attestationId,
    })),
    createdAt: invoice.createdAt,
    paidAt: invoice.paidAt,
    publicId: invoice.publicId,
  };
}

function clampStr(value: unknown, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (!s) return undefined;
  return s.slice(0, max);
}

function parseMetadata(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) fail(400, "MISSING_PARAMS", undefined, { message: "metadata must be an object of strings" });
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 10) fail(400, "MISSING_PARAMS", undefined, { message: "metadata supports at most 10 keys" });
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (typeof v !== "string") fail(400, "MISSING_PARAMS", undefined, { message: "metadata values must be strings" });
    out[k.slice(0, 200)] = v.slice(0, 200);
  }
  return out;
}

export async function addReceivingAddress(
  owner: OwnerCtx,
  body: { address?: string; label?: string }
): Promise<{ address: ReturnType<typeof publicAddress>; warnings: string[] }> {
  const checked = validateClassicAddress(String(body.address || ""));
  if (!checked.ok) fail(400, "INVALID_ADDRESS");
  const network = getXrplLedgerNetwork();
  const info = await xrplRpc("account_info", [{ account: checked.address, ledger_index: "validated", strict: true }]);
  if (info.status === "unavailable") fail(503, "INTERNAL_ERROR", undefined, { message: "XRPL lookup unavailable" });
  if (info.status === "rpc_error" && (info.error === "actNotFound" || info.result?.error === "actNotFound")) {
    fail(400, "ADDRESS_NOT_ACTIVATED");
  }
  if (info.status !== "ok" || !info.result?.account_data) fail(400, "ADDRESS_NOT_FOUND");
  const flags = Number(info.result.account_data.Flags || 0);
  const requireDestTag = (flags & LSF_REQUIRE_DEST_TAG) === LSF_REQUIRE_DEST_TAG;
  const ledgerIndex = Number(info.result.ledger_index || info.result.ledger_current_index || 0);
  const lines = await xrplRpc("account_lines", [
    { account: checked.address, ledger_index: "validated", peer: invoiceRlusdIssuer(network) },
  ]);
  let rlusdTrustline = false;
  if (lines.status === "ok" && Array.isArray(lines.result?.lines)) {
    rlusdTrustline = lines.result.lines.some(
      (line: any) =>
        (isRlusdCurrency(line.currency) || line.currency === "RLUSD") &&
        line.account === invoiceRlusdIssuer(network)
    );
  }
  const warnings: string[] = [];
  if (!requireDestTag) {
    warnings.push("RequireDest is not set on this account. Payments without a destination tag cannot be matched to an invoice.");
  }
  if (!rlusdTrustline) {
    warnings.push("No RLUSD trust line to the configured issuer. RLUSD invoices will be refused until one exists.");
  }

  const rec = await invoiceStore.withLock(() => {
    const account = invoiceStore.upsertAccount(owner.ownerId, (acc) => {
      const existing = acc.addresses.find((a) => a.address === checked.address && a.network === network);
      if (existing) {
        existing.label = clampStr(body.label, 80) || existing.label;
        existing.rlusdTrustline = rlusdTrustline;
        existing.requireDestTag = requireDestTag;
        return;
      }
      acc.addresses.push({
        address: checked.address,
        network,
        label: clampStr(body.label, 80),
        rlusdTrustline,
        requireDestTag,
        watchFromLedger: ledgerIndex,
        lastScannedLedger: ledgerIndex,
        addedAt: invoiceNowIso(),
      });
    });
    return account.addresses.find((a) => a.address === checked.address && a.network === network)!;
  });
  return { address: publicAddress(rec), warnings };
}

function publicAddress(rec: {
  address: string;
  network: string;
  label?: string;
  rlusdTrustline: boolean;
  requireDestTag: boolean;
  watchFromLedger: number;
  lastScannedLedger: number;
  addedAt: string;
}) {
  return {
    address: rec.address,
    network: rec.network,
    label: rec.label,
    rlusdTrustline: rec.rlusdTrustline,
    requireDestTag: rec.requireDestTag,
    watchFromLedger: rec.watchFromLedger,
    lastScannedLedger: rec.lastScannedLedger,
    addedAt: rec.addedAt,
  };
}

export function listReceivingAddresses(owner: OwnerCtx) {
  const account = invoiceStore.getAccount(owner.ownerId);
  return (account?.addresses || []).filter((a) => a.network === getXrplLedgerNetwork()).map(publicAddress);
}

export async function removeReceivingAddress(owner: OwnerCtx, address: string): Promise<void> {
  const checked = validateClassicAddress(address);
  if (!checked.ok) fail(400, "INVALID_ADDRESS");
  const network = getXrplLedgerNetwork();
  await invoiceStore.withLock(() => {
    const account = invoiceStore.getAccount(owner.ownerId);
    const rec = receivingAddressOnAccount(account, checked.address, network);
    if (!rec) fail(404, "ADDRESS_NOT_FOUND");
    const open = invoiceStore.listInvoicesByOwner(owner.ownerId).some(
      (i) =>
        i.receivingAddress === checked.address &&
        i.network === network &&
        (i.status === "open" || i.status === "partially_paid")
    );
    if (open) fail(409, "INVOICE_NOT_VOIDABLE", undefined, { message: "Stop watching is refused while open invoices exist on this address" });
    invoiceStore.upsertAccount(owner.ownerId, (acc) => {
      acc.addresses = acc.addresses.filter((a) => !(a.address === checked.address && a.network === network));
    });
  });
}

export async function createInvoice(
  owner: OwnerCtx,
  body: Record<string, unknown>,
  opts: { createdVia: InvoiceCreatedVia; idempotencyKey?: string }
): Promise<{ invoice: InvoiceResponse; created: boolean }> {
  const network = getXrplLedgerNetwork();
  const currency = String(body.currency || "").toUpperCase() as InvoiceCurrency;
  if (currency !== "XRP" && currency !== "RLUSD") fail(400, "INVALID_CURRENCY");
  let amountScaled: bigint;
  try {
    amountScaled = parseInvoiceAmount(String(body.amount ?? ""));
  } catch (err) {
    if (err instanceof AmountError) fail(400, "INVALID_AMOUNT");
    throw err;
  }
  if (currency === "XRP" && amountScaled < minXrpScaled()) fail(400, "INVALID_AMOUNT");

  const expiresInHoursRaw = body.expiresInHours;
  const expiresInHours =
    expiresInHoursRaw === undefined || expiresInHoursRaw === null
      ? invoiceDefaultExpiryHours()
      : Number(expiresInHoursRaw);
  if (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > invoiceMaxExpiryHours()) {
    fail(400, "INVALID_EXPIRY");
  }

  const description = clampStr(body.description, 280);
  const customerRef = clampStr(body.customerRef, 80);
  const metadata = parseMetadata(body.metadata);
  const idempotencyKey = opts.idempotencyKey ? String(opts.idempotencyKey).slice(0, 200) : undefined;
  const bodyHash = hashIdempotencyBody({
    receivingAddress: body.receivingAddress ?? null,
    currency,
    amount: String(body.amount),
    description: description ?? null,
    customerRef: customerRef ?? null,
    expiresInHours,
    metadata: metadata ?? null,
  });

  return invoiceStore.withLock(async () => {
    if (idempotencyKey) {
      const existing = invoiceStore.findInvoiceByIdempotency(owner.ownerId, idempotencyKey);
      if (existing) {
        if (existing.idempotencyBodyHash && existing.idempotencyBodyHash !== bodyHash) {
          fail(409, "IDEMPOTENCY_CONFLICT");
        }
        return { invoice: toResponse(existing), created: false };
      }
    }

    const monthKey = invoiceUsageMonthKey(new Date(invoiceNowMs()));
    const used = invoiceStore.getUsage(owner.ownerId, monthKey);
    const limit = invoiceMonthlyLimit(owner.tier);
    if (used >= limit) {
      fail(402, "INVOICE_LIMIT_REACHED", undefined, {
        limit,
        used,
        resetDate: invoiceUsageResetDate(new Date(invoiceNowMs())),
      });
    }

    const account = invoiceStore.getAccount(owner.ownerId);
    const watched = (account?.addresses || []).filter((a) => a.network === network);
    let receivingAddress = typeof body.receivingAddress === "string" ? body.receivingAddress.trim() : "";
    if (!receivingAddress) {
      if (watched.length === 1) receivingAddress = watched[0].address;
      else fail(400, "MISSING_PARAMS", undefined, { message: "receivingAddress is required when multiple addresses are registered" });
    } else {
      const checked = validateClassicAddress(receivingAddress);
      if (!checked.ok) fail(400, "INVALID_ADDRESS");
      receivingAddress = checked.address;
    }
    const rec = receivingAddressOnAccount(account, receivingAddress, network);
    if (!rec) fail(400, "ADDRESS_NOT_FOUND");
    if (currency === "RLUSD" && !rec.rlusdTrustline) fail(400, "RLUSD_TRUSTLINE_MISSING");

    const tag = invoiceStore.allocateDestinationTag(network, receivingAddress, invoiceNowMs());
    if (tag === null) fail(503, "TAG_SPACE_EXHAUSTED");

    const now = invoiceNowMs();
    const invoice: Invoice = {
      id: newInvoiceId(),
      publicId: newPublicId(),
      ownerId: owner.ownerId,
      network,
      receivingAddress,
      destinationTag: tag,
      currency,
      issuer: currency === "RLUSD" ? invoiceRlusdIssuer(network) : null,
      amount: formatScaled(amountScaled),
      amountDrops: currency === "XRP" ? scaledToDrops(amountScaled) : null,
      description,
      customerRef,
      metadata,
      status: "open",
      receivedAmount: "0",
      overpaidAmount: "0",
      hasLatePayment: false,
      expiresAt: new Date(now + expiresInHours * 3600_000).toISOString(),
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
      createdVia: opts.createdVia,
      idempotencyKey,
      idempotencyBodyHash: idempotencyKey ? bodyHash : undefined,
    };
    invoiceStore.insertInvoice(invoice);
    invoiceStore.incrementUsage(owner.ownerId, monthKey);
    recordInvoiceEvent({
      ownerId: owner.ownerId,
      invoice,
      type: "invoice.created",
      previousStatus: null,
    });
    return { invoice: toResponse(invoice, []), created: true };
  });
}

export function getOwnedInvoice(owner: OwnerCtx, id: string): InvoiceResponse {
  const invoice = invoiceStore.getInvoice(id);
  if (!invoice || invoice.ownerId !== owner.ownerId) fail(404, "INVOICE_NOT_FOUND");
  return toResponse(invoice);
}

export function getPublicInvoice(publicId: string): Invoice | undefined {
  return invoiceStore.getInvoiceByPublicId(publicId);
}

export function listOwnedInvoices(
  owner: OwnerCtx,
  query: {
    status?: string;
    currency?: string;
    customerRef?: string;
    from?: string;
    to?: string;
    limit?: number;
    cursor?: string;
  }
): { invoices: InvoiceResponse[]; nextCursor?: string } {
  let items = invoiceStore.listInvoicesByOwner(owner.ownerId);
  if (query.status) items = items.filter((i) => i.status === query.status);
  if (query.currency) items = items.filter((i) => i.currency === query.currency);
  if (query.customerRef) items = items.filter((i) => i.customerRef === query.customerRef);
  if (query.from) items = items.filter((i) => i.createdAt >= query.from!);
  if (query.to) items = items.filter((i) => i.createdAt <= query.to!);
  items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id.localeCompare(b.id)));
  const limit = Math.min(Math.max(query.limit || 20, 1), 100);
  let start = 0;
  if (query.cursor) {
    const idx = items.findIndex((i) => i.id === query.cursor);
    if (idx >= 0) start = idx + 1;
  }
  const page = items.slice(start, start + limit);
  const nextCursor = start + limit < items.length ? page[page.length - 1]?.id : undefined;
  return { invoices: page.map((i) => toResponse(i)), nextCursor };
}

export async function voidInvoice(owner: OwnerCtx, id: string): Promise<InvoiceResponse> {
  return invoiceStore.withLock(() => {
    const invoice = invoiceStore.getInvoice(id);
    if (!invoice || invoice.ownerId !== owner.ownerId) fail(404, "INVOICE_NOT_FOUND");
    if (invoice.status !== "open" && invoice.status !== "partially_paid") fail(409, "INVOICE_NOT_VOIDABLE");
    const previous = invoice.status;
    const updated = invoiceStore.updateInvoice(id, {
      status: "void",
      voidedAt: invoiceNowIso(),
    })!;
    recordInvoiceEvent({ ownerId: owner.ownerId, invoice: updated, type: "invoice.voided", previousStatus: previous });
    return toResponse(updated);
  });
}

export function listUnmatched(owner: OwnerCtx) {
  return invoiceStore.listUnmatchedForOwner(owner.ownerId);
}

export async function attachPayment(owner: OwnerCtx, txHash: string, invoiceId: string): Promise<InvoiceResponse> {
  const hash = txHash.replace(/^0x/i, "").toUpperCase();
  return invoiceStore.withLock(() => {
    const invoice = invoiceStore.getInvoice(invoiceId);
    if (!invoice || invoice.ownerId !== owner.ownerId) fail(404, "INVOICE_NOT_FOUND");
    const payment =
      invoiceStore.getPaymentByTx(invoice.network, hash) ||
      invoiceStore.listPaymentsForOwner(owner.ownerId).find((p) => p.txHash === hash);
    if (!payment) fail(404, "PAYMENT_NOT_FOUND");
    if (payment.matchType !== "unmatched" && payment.invoiceId && payment.invoiceId !== invoice.id) {
      fail(409, "PAYMENT_ALREADY_MATCHED");
    }
    if (payment.matchType !== "unmatched" && payment.invoiceId === invoice.id && !payment.unmatchedReason) {
      fail(409, "PAYMENT_ALREADY_MATCHED");
    }
    if (payment.toAddress !== invoice.receivingAddress || payment.network !== invoice.network) {
      fail(400, "PAYMENT_NOT_FOUND", undefined, { message: "Payment is not to this invoice's receiving address" });
    }
    const late = Date.parse(payment.closeTime) > Date.parse(invoice.expiresAt);
    const assetOk = assetMatchesInvoice(invoice, syntheticAsset(payment));
    const unmatchedReason = assetOk.ok ? undefined : assetOk.reason;
    const updatedPayment = invoiceStore.updatePayment(payment.id, {
      invoiceId: invoice.id,
      matchType: "manual",
      unmatchedReason,
      late,
    })!;
    const recomputed = recomputeInvoice(invoice, invoiceStore.listPaymentsForInvoice(invoice.id), invoiceNowMs());
    const previous = invoice.status;
    const next = invoiceStore.updateInvoice(invoice.id, recomputed)!;
    if (recomputed.status !== previous) {
      recordInvoiceEvent({
        ownerId: owner.ownerId,
        invoice: next,
        type: eventTypeForStatus(recomputed.status),
        previousStatus: previous,
        payment: updatedPayment,
      });
    }
    recordInvoiceEvent({
      ownerId: owner.ownerId,
      invoice: next,
      type: "invoice.payment_attached",
      previousStatus: next.status,
      payment: updatedPayment,
    });
    if (updatedPayment.late && (next.status === "paid" || next.status === "overpaid" || next.status === "expired")) {
      recordInvoiceEvent({
        ownerId: owner.ownerId,
        invoice: next,
        type: "invoice.late_payment",
        previousStatus: next.status,
        payment: updatedPayment,
      });
    }
    return toResponse(next);
  });
}

function syntheticAsset(payment: InvoicePayment): DeliveredAsset {
  const scaled = parseToScaled(payment.deliveredAmount || "0");
  if (scaled <= 0n) return { kind: "zero" };
  if (payment.currency === "XRP") {
    return { kind: "xrp", drops: scaledToDrops(scaled), scaled, decimal: payment.deliveredAmount };
  }
  return {
    kind: "issued",
    currency: payment.currency,
    issuer: payment.issuer,
    value: payment.deliveredAmount,
    scaled,
    decimal: payment.deliveredAmount,
  };
}

function eventTypeForStatus(status: Invoice["status"]): "invoice.partially_paid" | "invoice.paid" | "invoice.overpaid" | "invoice.expired" | "invoice.voided" {
  if (status === "partially_paid") return "invoice.partially_paid";
  if (status === "paid") return "invoice.paid";
  if (status === "overpaid") return "invoice.overpaid";
  if (status === "expired") return "invoice.expired";
  return "invoice.voided";
}

export async function attestInvoicePayment(owner: OwnerCtx, invoiceId: string, txHash: string) {
  const hash = txHash.replace(/^0x/i, "").toUpperCase();
  const invoice = invoiceStore.getInvoice(invoiceId);
  if (!invoice || invoice.ownerId !== owner.ownerId) fail(404, "INVOICE_NOT_FOUND");
  if (invoice.currency !== "XRP") fail(400, "ATTESTATION_NOT_SUPPORTED_FOR_RLUSD");
  const payment = invoiceStore.listPaymentsForInvoice(invoice.id).find((p) => p.txHash === hash);
  if (!payment || !countsTowardInvoice(payment, invoice)) fail(404, "PAYMENT_NOT_FOUND");
  const result = await attestXrpPayment({
    txHash: hash,
    apiKeyRecord: owner.apiKeyRecord,
  });
  if (result.kind === "ok") {
    invoiceStore.updatePayment(payment.id, { attestationId: result.body.id });
  }
  return result;
}

export async function setWebhook(owner: OwnerCtx, url: string) {
  if (!invoiceWebhooksAllowed(owner.tier)) fail(403, "FORBIDDEN", undefined, { message: "Invoice webhooks require Paid or Pro" });
  try {
    await assertSafeWebhookUrl(url);
  } catch (err) {
    if (err instanceof UnsafeWebhookUrlError) fail(400, "INVALID_URL", { message: err.message });
    fail(400, "INVALID_URL");
  }
  const secret = newWebhookSecret();
  invoiceStore.upsertAccount(owner.ownerId, (acc) => {
    acc.webhookUrl = url;
    acc.webhookSecret = secret;
    delete acc.webhookSecretPrev;
    delete acc.webhookSecretPrevExpiresAt;
  });
  return { url, webhookSecret: secret, message: "Save this signing secret now. It will not be shown again." };
}

export async function rotateWebhookSecret(owner: OwnerCtx) {
  if (!invoiceWebhooksAllowed(owner.tier)) fail(403, "FORBIDDEN");
  const account = invoiceStore.getAccount(owner.ownerId);
  if (!account?.webhookUrl || !account.webhookSecret) fail(404, "NOT_FOUND");
  const secret = newWebhookSecret();
  const prev = account.webhookSecret;
  invoiceStore.upsertAccount(owner.ownerId, (acc) => {
    acc.webhookSecretPrev = prev;
    acc.webhookSecretPrevExpiresAt = new Date(invoiceNowMs() + 24 * 3600_000).toISOString();
    acc.webhookSecret = secret;
  });
  return { webhookSecret: secret, message: "Save this signing secret now. The previous secret remains valid for 24 hours." };
}

export async function testWebhook(owner: OwnerCtx) {
  if (!invoiceWebhooksAllowed(owner.tier)) fail(403, "FORBIDDEN");
  const account = invoiceStore.getAccount(owner.ownerId);
  if (!account?.webhookUrl) fail(400, "MISSING_URL");
  const event = enqueueTestWebhook(owner.ownerId);
  const { processInvoiceWebhookDeliveries } = await import("./invoice-webhooks.js");
  await processInvoiceWebhookDeliveries();
  return { id: event.id, type: event.type };
}

export function listWebhookDeliveries(owner: OwnerCtx) {
  return invoiceStore.listDeliveriesForOwner(owner.ownerId).slice(0, 50).map((d) => ({
    id: d.id,
    eventId: d.eventId,
    url: d.url,
    attempts: d.attempts,
    status: d.status,
    lastStatusCode: d.lastStatusCode,
    lastError: d.lastError,
    nextAttemptAt: d.nextAttemptAt,
    deliveredAt: d.deliveredAt,
  }));
}

export function getAccountPublic(owner: OwnerCtx) {
  const account = invoiceStore.getAccount(owner.ownerId);
  return {
    displayName: account?.displayName,
    webhookUrl: account?.webhookUrl,
    hasWebhookSecret: Boolean(account?.webhookSecret),
    addresses: listReceivingAddresses(owner),
  };
}

export function setDisplayName(owner: OwnerCtx, displayName: string | undefined) {
  const name = clampStr(displayName, 80);
  invoiceStore.upsertAccount(owner.ownerId, (acc) => {
    acc.displayName = name;
  });
  return getAccountPublic(owner);
}

export function invoiceResponse(invoice: Invoice): InvoiceResponse {
  return toResponse(invoice);
}
