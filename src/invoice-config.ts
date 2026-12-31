import { DEFAULT_RLUSD_ISSUER, DEFAULT_RLUSD_ISSUER_TESTNET } from "./x402-service.js";
import { getXrplLedgerNetwork, type XrplLedgerNetwork } from "./xrpl-tx.js";
import { Tier } from "./types.js";

let nowOverride: (() => number) | null = null;

export function setInvoiceNowForTests(fn: (() => number) | null): void {
  nowOverride = fn;
}

export function invoiceNowMs(): number {
  return nowOverride ? nowOverride() : Date.now();
}

export function invoiceNowIso(): string {
  return new Date(invoiceNowMs()).toISOString();
}

export function isInvoicingEnabled(): boolean {
  return process.env.INVOICING_ENABLED === "true";
}

export function invoicePayBaseUrl(): string {
  const raw = process.env.INVOICE_PAY_BASE_URL || process.env.DOMAIN || "https://xrp-link.com";
  return raw.replace(/\/$/, "");
}

export function invoiceDefaultExpiryHours(): number {
  return readPositiveInt("INVOICE_DEFAULT_EXPIRY_HOURS", 168);
}

export function invoiceMaxExpiryHours(): number {
  return readPositiveInt("INVOICE_MAX_EXPIRY_HOURS", 2160);
}

export function invoiceTagReuseDays(): number {
  return readPositiveInt("INVOICE_TAG_REUSE_DAYS", 30);
}

export function invoicePollIntervalMs(): number {
  return readPositiveInt("INVOICE_POLL_INTERVAL_MS", 15_000);
}

export function invoiceRlusdIssuer(network: XrplLedgerNetwork = getXrplLedgerNetwork()): string {
  const override = (process.env.INVOICE_RLUSD_ISSUER || "").trim();
  if (override) return override;
  return network === "testnet" ? DEFAULT_RLUSD_ISSUER_TESTNET : DEFAULT_RLUSD_ISSUER;
}

const INVOICE_LIMIT_DEFAULTS: Record<Tier, number> = {
  free: 10,
  paid: 250,
  pro: 2000,
};

export function invoiceMonthlyLimit(tier: Tier): number {
  const envName =
    tier === "free" ? "INVOICE_LIMIT_FREE" : tier === "paid" ? "INVOICE_LIMIT_PAID" : "INVOICE_LIMIT_PRO";
  return readPositiveInt(envName, INVOICE_LIMIT_DEFAULTS[tier]);
}

export function invoiceWebhooksAllowed(tier: Tier): boolean {
  return tier === "paid" || tier === "pro";
}

export function invoiceUsageMonthKey(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export function invoiceUsageResetDate(now = new Date()): string {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const next = month === 12 ? new Date(Date.UTC(year + 1, 0, 1)) : new Date(Date.UTC(year, month, 1));
  return next.toISOString().slice(0, 10);
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw && /^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    if (n > 0) return n;
  }
  return fallback;
}

export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw && /^\d+$/.test(raw)) return parseInt(raw, 10);
  return fallback;
}
