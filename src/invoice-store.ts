import { existsSync, mkdirSync, readFileSync } from "fs";
import { join } from "path";
import { randomBytes, randomInt, randomUUID, createHash } from "crypto";
import { atomicWriteJson, createMutex } from "./file-lock.js";
import { isInvoicingEnabled, invoiceNowIso, invoiceTagReuseDays } from "./invoice-config.js";
import {
  Invoice,
  InvoiceAccount,
  InvoiceEvent,
  InvoicePayment,
  InvoiceWebhookDelivery,
  ReceivingAddress,
  TAG_MAX,
  TAG_MIN,
} from "./invoice-types.js";

function dataDir(): string {
  return process.env.DATA_DIR || "data";
}

function pathFor(name: string): string {
  return join(dataDir(), name);
}

interface Persisted {
  accounts: Record<string, InvoiceAccount>;
  invoices: Record<string, Invoice>;
  payments: Record<string, InvoicePayment>;
  events: Record<string, InvoiceEvent>;
  deliveries: Record<string, InvoiceWebhookDelivery>;
  usage: Record<string, number>;
}

const EMPTY: Persisted = {
  accounts: {},
  invoices: {},
  payments: {},
  events: {},
  deliveries: {},
  usage: {},
};

function readJsonFile<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

class InvoiceStore {
  private data: Persisted = { ...EMPTY, accounts: {}, invoices: {}, payments: {}, events: {}, deliveries: {}, usage: {} };
  private loaded = false;
  private lock = createMutex();

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.data = {
      accounts: readJsonFile(pathFor("invoice-accounts.json"), {}),
      invoices: readJsonFile(pathFor("invoices.json"), {}),
      payments: readJsonFile(pathFor("invoice-payments.json"), {}),
      events: readJsonFile(pathFor("invoice-events.json"), {}),
      deliveries: readJsonFile(pathFor("invoice-webhook-deliveries.json"), {}),
      usage: readJsonFile(pathFor("invoice-usage.json"), {}),
    };
    this.loaded = true;
  }

  private persistAll(): void {
    if (!existsSync(dataDir())) mkdirSync(dataDir(), { recursive: true });
    atomicWriteJson(pathFor("invoice-accounts.json"), this.data.accounts);
    atomicWriteJson(pathFor("invoices.json"), this.data.invoices);
    atomicWriteJson(pathFor("invoice-payments.json"), this.data.payments);
    atomicWriteJson(pathFor("invoice-events.json"), this.data.events);
    atomicWriteJson(pathFor("invoice-webhook-deliveries.json"), this.data.deliveries);
    atomicWriteJson(pathFor("invoice-usage.json"), this.data.usage);
  }

  private persistAccounts(): void {
    atomicWriteJson(pathFor("invoice-accounts.json"), this.data.accounts);
  }
  private persistInvoices(): void {
    atomicWriteJson(pathFor("invoices.json"), this.data.invoices);
  }
  private persistPayments(): void {
    atomicWriteJson(pathFor("invoice-payments.json"), this.data.payments);
  }
  private persistEvents(): void {
    atomicWriteJson(pathFor("invoice-events.json"), this.data.events);
  }
  private persistDeliveries(): void {
    atomicWriteJson(pathFor("invoice-webhook-deliveries.json"), this.data.deliveries);
  }
  private persistUsage(): void {
    atomicWriteJson(pathFor("invoice-usage.json"), this.data.usage);
  }

  initFiles(): void {
    if (!isInvoicingEnabled()) return;
    this.ensureLoaded();
    if (!existsSync(dataDir())) mkdirSync(dataDir(), { recursive: true });
    const files: Array<[string, unknown]> = [
      ["invoice-accounts.json", this.data.accounts],
      ["invoices.json", this.data.invoices],
      ["invoice-payments.json", this.data.payments],
      ["invoice-events.json", this.data.events],
      ["invoice-webhook-deliveries.json", this.data.deliveries],
      ["invoice-usage.json", this.data.usage],
    ];
    for (const [name, value] of files) {
      const p = pathFor(name);
      if (!existsSync(p)) atomicWriteJson(p, value);
    }
  }

  reloadForTests(): void {
    this.loaded = false;
    this.ensureLoaded();
  }

  withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.lock(async () => {
      this.ensureLoaded();
      return fn();
    });
  }

  getAccount(ownerId: string): InvoiceAccount | undefined {
    this.ensureLoaded();
    return this.data.accounts[ownerId];
  }

  upsertAccount(ownerId: string, mutate: (account: InvoiceAccount) => void): InvoiceAccount {
    this.ensureLoaded();
    const now = invoiceNowIso();
    let account = this.data.accounts[ownerId];
    if (!account) {
      account = { ownerId, addresses: [], createdAt: now, updatedAt: now };
      this.data.accounts[ownerId] = account;
    }
    mutate(account);
    account.updatedAt = now;
    this.persistAccounts();
    return account;
  }

  listAccounts(): InvoiceAccount[] {
    this.ensureLoaded();
    return Object.values(this.data.accounts);
  }

  getInvoice(id: string): Invoice | undefined {
    this.ensureLoaded();
    return this.data.invoices[id];
  }

  getInvoiceByPublicId(publicId: string): Invoice | undefined {
    this.ensureLoaded();
    return Object.values(this.data.invoices).find((i) => i.publicId === publicId);
  }

  listInvoicesByOwner(ownerId: string): Invoice[] {
    this.ensureLoaded();
    return Object.values(this.data.invoices).filter((i) => i.ownerId === ownerId);
  }

  listAllInvoices(): Invoice[] {
    this.ensureLoaded();
    return Object.values(this.data.invoices);
  }

  findInvoiceByIdempotency(ownerId: string, key: string): Invoice | undefined {
    this.ensureLoaded();
    return Object.values(this.data.invoices).find(
      (i) => i.ownerId === ownerId && i.idempotencyKey === key
    );
  }

  tagIsReserved(
    network: string,
    receivingAddress: string,
    tag: number,
    nowMs: number,
    exceptInvoiceId?: string
  ): boolean {
    this.ensureLoaded();
    const reuseMs = invoiceTagReuseDays() * 86_400_000;
    for (const inv of Object.values(this.data.invoices)) {
      if (exceptInvoiceId && inv.id === exceptInvoiceId) continue;
      if (inv.network !== network || inv.receivingAddress !== receivingAddress) continue;
      if (inv.destinationTag !== tag) continue;
      if (inv.status === "open" || inv.status === "partially_paid") return true;
      const closedAt = closedAtMs(inv);
      if (closedAt !== null && nowMs - closedAt < reuseMs) return true;
    }
    return false;
  }

  findReservedInvoiceForTag(
    network: string,
    receivingAddress: string,
    tag: number,
    nowMs: number
  ): { invoice: Invoice; reserved: boolean } | { invoice: Invoice; reserved: false } | null {
    this.ensureLoaded();
    const reuseMs = invoiceTagReuseDays() * 86_400_000;
    let released: Invoice | undefined;
    for (const inv of Object.values(this.data.invoices)) {
      if (inv.network !== network || inv.receivingAddress !== receivingAddress) continue;
      if (inv.destinationTag !== tag) continue;
      if (inv.status === "open" || inv.status === "partially_paid") {
        return { invoice: inv, reserved: true };
      }
      const closedAt = closedAtMs(inv);
      if (closedAt !== null && nowMs - closedAt < reuseMs) {
        return { invoice: inv, reserved: true };
      }
      released = inv;
    }
    if (released) return { invoice: released, reserved: false };
    return null;
  }

  allocateDestinationTag(network: string, receivingAddress: string, nowMs: number): number | null {
    this.ensureLoaded();
    for (let i = 0; i < 20; i++) {
      const tag = randomInt(TAG_MIN, TAG_MAX + 1);
      if (!this.tagIsReserved(network, receivingAddress, tag, nowMs)) return tag;
    }
    return null;
  }

  insertInvoice(invoice: Invoice): Invoice {
    this.ensureLoaded();
    this.data.invoices[invoice.id] = invoice;
    this.persistInvoices();
    return invoice;
  }

  updateInvoice(id: string, updates: Partial<Invoice>): Invoice | undefined {
    this.ensureLoaded();
    const current = this.data.invoices[id];
    if (!current) return undefined;
    const next = { ...current, ...updates, updatedAt: invoiceNowIso() };
    this.data.invoices[id] = next;
    this.persistInvoices();
    return next;
  }

  getPaymentByTx(network: string, txHash: string): InvoicePayment | undefined {
    this.ensureLoaded();
    const hash = txHash.toUpperCase();
    return Object.values(this.data.payments).find((p) => p.network === network && p.txHash === hash);
  }

  listPaymentsForInvoice(invoiceId: string): InvoicePayment[] {
    this.ensureLoaded();
    return Object.values(this.data.payments)
      .filter((p) => p.invoiceId === invoiceId)
      .sort((a, b) => a.closeTime.localeCompare(b.closeTime));
  }

  listPaymentsForOwner(ownerId: string): InvoicePayment[] {
    this.ensureLoaded();
    const ids = new Set(
      Object.values(this.data.invoices).filter((i) => i.ownerId === ownerId).map((i) => i.id)
    );
    const addresses = new Set(
      (this.data.accounts[ownerId]?.addresses || []).map((a) => `${a.network}:${a.address}`)
    );
    return Object.values(this.data.payments).filter((p) => {
      if (p.invoiceId && ids.has(p.invoiceId)) return true;
      return addresses.has(`${p.network}:${p.toAddress}`);
    });
  }

  listUnmatchedForOwner(ownerId: string): InvoicePayment[] {
    this.ensureLoaded();
    const addresses = new Set(
      (this.data.accounts[ownerId]?.addresses || []).map((a) => `${a.network}:${a.address}`)
    );
    return Object.values(this.data.payments)
      .filter((p) => p.matchType === "unmatched" && addresses.has(`${p.network}:${p.toAddress}`))
      .sort((a, b) => b.closeTime.localeCompare(a.closeTime));
  }

  insertPayment(payment: InvoicePayment): InvoicePayment {
    this.ensureLoaded();
    this.data.payments[payment.id] = payment;
    this.persistPayments();
    return payment;
  }

  updatePayment(id: string, updates: Partial<InvoicePayment>): InvoicePayment | undefined {
    this.ensureLoaded();
    const current = this.data.payments[id];
    if (!current) return undefined;
    const next = { ...current, ...updates };
    this.data.payments[id] = next;
    this.persistPayments();
    return next;
  }

  insertEvent(event: InvoiceEvent): InvoiceEvent {
    this.ensureLoaded();
    this.data.events[event.id] = event;
    this.persistEvents();
    return event;
  }

  getEvent(id: string): InvoiceEvent | undefined {
    this.ensureLoaded();
    return this.data.events[id];
  }

  getDelivery(id: string): InvoiceWebhookDelivery | undefined {
    this.ensureLoaded();
    return this.data.deliveries[id];
  }

  insertDelivery(delivery: InvoiceWebhookDelivery): InvoiceWebhookDelivery {
    this.ensureLoaded();
    this.data.deliveries[delivery.id] = delivery;
    this.persistDeliveries();
    return delivery;
  }

  updateDelivery(id: string, updates: Partial<InvoiceWebhookDelivery>): InvoiceWebhookDelivery | undefined {
    this.ensureLoaded();
    const current = this.data.deliveries[id];
    if (!current) return undefined;
    const next = { ...current, ...updates };
    this.data.deliveries[id] = next;
    this.persistDeliveries();
    return next;
  }

  listPendingDeliveries(nowIso: string): InvoiceWebhookDelivery[] {
    this.ensureLoaded();
    return Object.values(this.data.deliveries).filter(
      (d) => d.status === "pending" && d.nextAttemptAt <= nowIso
    );
  }

  listDeliveriesForOwner(ownerId: string): InvoiceWebhookDelivery[] {
    this.ensureLoaded();
    return Object.values(this.data.deliveries)
      .filter((d) => d.ownerId === ownerId)
      .sort((a, b) => b.nextAttemptAt.localeCompare(a.nextAttemptAt));
  }

  getUsage(ownerId: string, monthKey: string): number {
    this.ensureLoaded();
    return this.data.usage[`${ownerId}:${monthKey}`] || 0;
  }

  incrementUsage(ownerId: string, monthKey: string): number {
    this.ensureLoaded();
    const key = `${ownerId}:${monthKey}`;
    const next = (this.data.usage[key] || 0) + 1;
    this.data.usage[key] = next;
    this.persistUsage();
    return next;
  }

  updateAddressCursor(ownerId: string, address: string, network: string, ledger: number, hash?: string): void {
    this.ensureLoaded();
    const account = this.data.accounts[ownerId];
    if (!account) return;
    const rec = account.addresses.find((a) => a.address === address && a.network === network);
    if (!rec) return;
    rec.lastScannedLedger = ledger;
    if (hash) rec.lastScannedHash = hash;
    account.updatedAt = invoiceNowIso();
    this.persistAccounts();
  }
}

function closedAtMs(inv: Invoice): number | null {
  if (inv.status === "paid" || inv.status === "overpaid") {
    return inv.paidAt ? Date.parse(inv.paidAt) : Date.parse(inv.updatedAt);
  }
  if (inv.status === "void") {
    return inv.voidedAt ? Date.parse(inv.voidedAt) : Date.parse(inv.updatedAt);
  }
  if (inv.status === "expired") {
    return Date.parse(inv.expiresAt);
  }
  return null;
}

export function newInvoiceId(): string {
  return randomUUID();
}

export function newPublicId(): string {
  return randomBytes(16).toString("base64url");
}

export function newEventId(): string {
  return `evt_${randomUUID()}`;
}

export function newWebhookSecret(): string {
  return randomBytes(32).toString("hex");
}

export function hashIdempotencyBody(body: unknown): string {
  return createHash("sha256").update(JSON.stringify(stableJson(body))).digest("hex");
}

function stableJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableJson);
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) out[key] = stableJson(obj[key]);
  return out;
}

export function initInvoicingStorage(): void {
  invoiceStore.initFiles();
}

export const invoiceStore = new InvoiceStore();

export function receivingAddressOnAccount(
  account: InvoiceAccount | undefined,
  address: string,
  network: string
): ReceivingAddress | undefined {
  return account?.addresses.find((a) => a.address === address && a.network === network);
}
