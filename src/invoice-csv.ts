import { Invoice, InvoicePayment } from "./invoice-types.js";
import { invoiceStore } from "./invoice-store.js";

export const CSV_COLUMNS = [
  "invoice_id",
  "customer_ref",
  "description",
  "created_at_utc",
  "expires_at_utc",
  "network",
  "receiving_address",
  "destination_tag",
  "currency",
  "issuer",
  "invoice_amount",
  "status",
  "received_amount",
  "overpaid_amount",
  "paid_at_utc",
  "has_late_payment",
  "payment_tx_hash",
  "payment_close_time_utc",
  "payment_from_address",
  "payment_delivered_amount",
  "payment_currency",
  "payment_late",
  "payment_match_type",
  "attestation_id",
  "flare_verified_tx",
] as const;

function formulaSafe(value: string): string {
  if (/^[=+\-@]/.test(value)) return `'${value}`;
  return value;
}

function csvEscape(value: string): string {
  const safe = formulaSafe(value);
  if (/[",\n\r]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
  return safe;
}

function cell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  return csvEscape(String(value));
}

function inDateRange(iso: string, from: string, to: string): boolean {
  const day = iso.slice(0, 10);
  return day >= from && day <= to;
}

export function exportInvoicesCsv(
  ownerId: string,
  opts: { from: string; to: string; status?: string; includeUnmatched?: boolean }
): string {
  const lines = [CSV_COLUMNS.join(",")];
  const invoices = invoiceStore
    .listInvoicesByOwner(ownerId)
    .filter((i) => inDateRange(i.createdAt, opts.from, opts.to))
    .filter((i) => (opts.status ? i.status === opts.status : true))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  for (const invoice of invoices) {
    const payments = invoiceStore
      .listPaymentsForInvoice(invoice.id)
      .filter((p) => p.matchType !== "unmatched");
    if (payments.length === 0) {
      lines.push(invoiceRow(invoice));
    } else {
      for (const p of payments) lines.push(invoiceRow(invoice, p));
    }
  }

  if (opts.includeUnmatched) {
    const unmatched = invoiceStore
      .listUnmatchedForOwner(ownerId)
      .filter((p) => inDateRange(p.closeTime, opts.from, opts.to));
    for (const p of unmatched) {
      lines.push(
        [
          "",
          "",
          "",
          "",
          "",
          cell(p.network),
          cell(p.toAddress),
          cell(p.destinationTag),
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          "",
          ...paymentCells(p),
        ].join(",")
      );
    }
  }

  return lines.join("\n") + "\n";
}

function invoiceRow(invoice: Invoice, p?: InvoicePayment): string {
  return [
    cell(invoice.id),
    cell(invoice.customerRef),
    cell(invoice.description),
    cell(invoice.createdAt),
    cell(invoice.expiresAt),
    cell(invoice.network),
    cell(invoice.receivingAddress),
    cell(invoice.destinationTag),
    cell(invoice.currency),
    cell(invoice.issuer),
    cell(invoice.amount),
    cell(invoice.status),
    cell(invoice.receivedAmount),
    cell(invoice.overpaidAmount),
    cell(invoice.paidAt),
    cell(invoice.hasLatePayment),
    ...paymentCells(p),
  ].join(",");
}

function paymentCells(p?: InvoicePayment): string[] {
  if (!p) return ["", "", "", "", "", "", "", "", ""];
  return [
    cell(p.txHash),
    cell(p.closeTime),
    cell(p.fromAddress),
    cell(p.deliveredAmount),
    cell(p.currency),
    cell(p.late),
    cell(p.matchType),
    cell(p.attestationId),
    cell(p.attestationId || ""),
  ];
}
