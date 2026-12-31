import assert from "node:assert/strict";
import { describe, it, before, afterEach } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-chars-min!!";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "xrplink-inv-match-"));
process.env.INVOICING_ENABLED = "true";
process.env.X402_ENABLED = "false";
process.env.INVOICE_PAY_BASE_URL = "https://xrp-link.com";
process.env.INVOICE_TAG_REUSE_DAYS = "30";
delete process.env.DATABASE_URL;

const MERCHANT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const PAYER = "rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH";
const ISSUER = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De";
const OTHER_ISSUER = "rQhWct2fv4Vc4KRjRgMrxa8xPN9Zx9iLKV";
const RLUSD_HEX = "524C555344000000000000000000000000000000";

function txHash(label: string): string {
  return Buffer.from(label.padEnd(32, "0")).toString("hex").slice(0, 64).toUpperCase();
}

describe("Invoice payment matching", () => {
  let setXrplRpcForTests: typeof import("../src/xrpl-tx.js").setXrplRpcForTests;
  let setInvoiceNowForTests: typeof import("../src/invoice-config.js").setInvoiceNowForTests;
  let createInvoice: typeof import("../src/invoice-service.js").createInvoice;
  let ownerFromApiKey: typeof import("../src/invoice-service.js").ownerFromApiKey;
  let addReceivingAddress: typeof import("../src/invoice-service.js").addReceivingAddress;
  let runWatcherTick: typeof import("../src/invoice-watcher.js").runWatcherTick;
  let invoiceStore: typeof import("../src/invoice-store.js").invoiceStore;
  let store: typeof import("../src/store.js").store;
  let parseToScaled: typeof import("../src/invoice-amounts.js").parseToScaled;
  let formatScaled: typeof import("../src/invoice-amounts.js").formatScaled;
  let addScaled: typeof import("../src/invoice-amounts.js").addScaled;
  let accountTx: any[] = [];
  let now = Date.parse("2026-06-01T00:00:00.000Z");

  before(async () => {
    setXrplRpcForTests = (await import("../src/xrpl-tx.js")).setXrplRpcForTests;
    setInvoiceNowForTests = (await import("../src/invoice-config.js")).setInvoiceNowForTests;
    ({ createInvoice, ownerFromApiKey, addReceivingAddress } = await import("../src/invoice-service.js"));
    runWatcherTick = (await import("../src/invoice-watcher.js")).runWatcherTick;
    invoiceStore = (await import("../src/invoice-store.js")).invoiceStore;
    store = (await import("../src/store.js")).store;
    ({ parseToScaled, formatScaled, addScaled } = await import("../src/invoice-amounts.js"));
    setInvoiceNowForTests(() => now);
    setXrplRpcForTests(async (method, params) => {
      const p = Array.isArray(params) ? params[0] : params;
      if (method === "account_info") {
        return {
          status: "ok",
          result: { account_data: { Account: (p as any).account, Flags: 0x00020000 }, ledger_index: 1000, validated: true },
        };
      }
      if (method === "account_lines") {
        return { status: "ok", result: { lines: [{ currency: "RLUSD", account: ISSUER }] } };
      }
      if (method === "account_tx") {
        return { status: "ok", result: { transactions: accountTx } };
      }
      return { status: "unavailable" };
    });
  });

  afterEach(() => {
    accountTx = [];
    now = Date.parse("2026-06-01T00:00:00.000Z");
  });

  async function merchant() {
    const key = await store.createApiKey(`m-${Date.now()}-${Math.random()}`, "paid");
    const owner = ownerFromApiKey(key);
    await addReceivingAddress(owner, { address: MERCHANT });
    return owner;
  }

  function xrpPayment(opts: {
    hash: string;
    drops: string;
    tag?: number | null;
    date?: number;
    flags?: number;
    result?: string;
    destination?: string;
    account?: string;
    amountDrops?: string;
    validated?: boolean;
  }) {
    const delivered = opts.drops;
    const amount = opts.amountDrops || delivered;
    return {
      hash: opts.hash,
      validated: opts.validated !== false,
      tx: {
        Account: opts.account || PAYER,
        Destination: opts.destination || MERCHANT,
        Amount: amount,
        DestinationTag: opts.tag === null ? undefined : opts.tag,
        TransactionType: "Payment",
        Flags: opts.flags || 0,
        hash: opts.hash,
        date: opts.date ?? 800_000_000,
        ledger_index: 1001,
      },
      meta: {
        TransactionResult: opts.result || "tesSUCCESS",
        delivered_amount: delivered,
      },
    };
  }

  function rlusdPayment(opts: {
    hash: string;
    value: string;
    tag: number;
    issuer?: string;
    currency?: string;
    date?: number;
  }) {
    return {
      hash: opts.hash,
      validated: true,
      tx: {
        Account: PAYER,
        Destination: MERCHANT,
        Amount: { currency: opts.currency || "RLUSD", issuer: opts.issuer || ISSUER, value: opts.value },
        DestinationTag: opts.tag,
        TransactionType: "Payment",
        hash: opts.hash,
        date: opts.date ?? 800_000_000,
        ledger_index: 1001,
      },
      meta: {
        TransactionResult: "tesSUCCESS",
        delivered_amount: {
          currency: opts.currency || "RLUSD",
          issuer: opts.issuer || ISSUER,
          value: opts.value,
        },
      },
    };
  }

  it("marks a shortfall as partially_paid", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("part"), drops: "400000", tag: inv.invoice.destinationTag })];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "partially_paid");
    assert.equal(fresh.receivedAmount, "0.4");
  });

  it("sums several partials to paid and credits delivered_amount not Amount", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    const tag = inv.invoice.destinationTag;
    accountTx = [
      xrpPayment({ hash: txHash("p1"), drops: "400000", tag, flags: 0x00020000, amountDrops: "1000000" }),
      xrpPayment({ hash: txHash("p2"), drops: "600000", tag, flags: 0x00020000, amountDrops: "1000000" }),
    ];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "paid");
    assert.equal(fresh.receivedAmount, "1");
  });

  it("marks a single overpayment as overpaid", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("over"), drops: "1500000", tag: inv.invoice.destinationTag })];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "overpaid");
    assert.equal(fresh.overpaidAmount, "0.5");
  });

  it("records no-tag payments as unmatched", async () => {
    const owner = await merchant();
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("notag"), drops: "1000000", tag: null })];
    await runWatcherTick();
    const unmatched = invoiceStore.listUnmatchedForOwner(owner.ownerId);
    assert.ok(unmatched.some((p) => p.unmatchedReason === "no_tag"));
  });

  it("records unknown tags as unmatched", async () => {
    const owner = await merchant();
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("unk"), drops: "1000000", tag: 42 })];
    await runWatcherTick();
    const unmatched = invoiceStore.listUnmatchedForOwner(owner.ownerId);
    assert.ok(unmatched.some((p) => p.unmatchedReason === "unknown_tag"));
  });

  it("rejects RLUSD from a different issuer and other IOUs", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "RLUSD", amount: "10" }, { createdVia: "api" });
    const tag = inv.invoice.destinationTag;
    accountTx = [
      rlusdPayment({ hash: txHash("badiss"), value: "10", tag, issuer: OTHER_ISSUER }),
      rlusdPayment({ hash: txHash("usd"), value: "10", tag, currency: "USD", issuer: ISSUER }),
    ];
    await runWatcherTick();
    const payments = invoiceStore.listPaymentsForOwner(owner.ownerId);
    assert.ok(payments.some((p) => p.txHash === txHash("badiss") && p.unmatchedReason === "wrong_issuer"));
    assert.ok(payments.some((p) => p.txHash === txHash("usd") && p.unmatchedReason === "wrong_currency"));
    assert.equal(invoiceStore.getInvoice(inv.invoice.id)!.status, "open");
  });

  it("accepts RLUSD hex currency code to the invoice issuer", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "RLUSD", amount: "10" }, { createdVia: "api" });
    accountTx = [rlusdPayment({ hash: txHash("hex"), value: "10", tag: inv.invoice.destinationTag, currency: RLUSD_HEX })];
    await runWatcherTick();
    assert.equal(invoiceStore.getInvoice(inv.invoice.id)!.status, "paid");
  });

  it("records XRP paid to an RLUSD invoice but does not count it", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "RLUSD", amount: "10" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("xrp2rl"), drops: "10000000", tag: inv.invoice.destinationTag })];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "open");
    assert.equal(fresh.receivedAmount, "0");
    const pays = invoiceStore.listPaymentsForInvoice(inv.invoice.id);
    assert.equal(pays[0].unmatchedReason, "wrong_currency");
  });

  it("ignores failed payments and outgoing payments", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [
      xrpPayment({ hash: txHash("tec"), drops: "1000000", tag: inv.invoice.destinationTag, result: "tecUNFUNDED_PAYMENT" }),
      xrpPayment({ hash: txHash("out"), drops: "1000000", tag: inv.invoice.destinationTag, account: MERCHANT, destination: PAYER }),
    ];
    await runWatcherTick();
    assert.equal(invoiceStore.listPaymentsForInvoice(inv.invoice.id).length, 0);
    assert.equal(invoiceStore.getInvoice(inv.invoice.id)!.status, "open");
  });

  it("ignores non-Payment transactions", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [
      {
        hash: txHash("offer"),
        validated: true,
        tx: { Account: PAYER, Destination: MERCHANT, TransactionType: "OfferCreate", hash: txHash("offer") },
        meta: { TransactionResult: "tesSUCCESS" },
      },
    ];
    await runWatcherTick();
    assert.equal(invoiceStore.getPaymentByTx("mainnet", txHash("offer")), undefined);
    assert.equal(invoiceStore.listPaymentsForInvoice(inv.invoice.id).length, 0);
    assert.equal(invoiceStore.getInvoice(inv.invoice.id)!.status, "open");
  });

  it("counts a late payment after expiry and flags it", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1", expiresInHours: 1 }, { createdVia: "api" });
    now = Date.parse(inv.invoice.expiresAt) + 60_000;
    const closeRipple = Math.floor(now / 1000) - 946684800;
    accountTx = [xrpPayment({ hash: txHash("late"), drops: "1000000", tag: inv.invoice.destinationTag, date: closeRipple })];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "paid");
    assert.equal(fresh.hasLatePayment, true);
    const pay = invoiceStore.listPaymentsForInvoice(inv.invoice.id)[0];
    assert.equal(pay.late, true);
  });

  it("keeps a short payment after expiry as expired with receivedAmount", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1", expiresInHours: 1 }, { createdVia: "api" });
    now = Date.parse(inv.invoice.expiresAt) + 60_000;
    const closeRipple = Math.floor(now / 1000) - 946684800;
    accountTx = [xrpPayment({ hash: txHash("short"), drops: "400000", tag: inv.invoice.destinationTag, date: closeRipple })];
    await runWatcherTick();
    const fresh = invoiceStore.getInvoice(inv.invoice.id)!;
    assert.equal(fresh.status, "expired");
    assert.equal(fresh.receivedAmount, "0.4");
  });

  it("does not duplicate the same tx across overlap/restart", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    accountTx = [xrpPayment({ hash: txHash("dup"), drops: "1000000", tag: inv.invoice.destinationTag })];
    await runWatcherTick();
    invoiceStore.reloadForTests();
    await runWatcherTick();
    assert.equal(invoiceStore.listPaymentsForInvoice(inv.invoice.id).length, 1);
  });

  it("releases tags after the reuse window and records after_tag_release", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1", expiresInHours: 1 }, { createdVia: "api" });
    const tag = inv.invoice.destinationTag;
    now = Date.parse(inv.invoice.expiresAt) + 31 * 86_400_000;
    await runWatcherTick();
    const closeRipple = Math.floor(now / 1000) - 946684800;
    accountTx = [xrpPayment({ hash: txHash("released"), drops: "1000000", tag, date: closeRipple })];
    await runWatcherTick();
    const unmatched = invoiceStore.listUnmatchedForOwner(owner.ownerId);
    assert.ok(unmatched.some((p) => p.unmatchedReason === "after_tag_release"));
  });

  it("compares decimals exactly so 0.1 + 0.2 = 0.3", () => {
    const sum = addScaled(parseToScaled("0.1"), parseToScaled("0.2"));
    assert.equal(formatScaled(sum), "0.3");
    assert.equal(sum, parseToScaled("0.3"));
  });

  it("does not mix testnet and mainnet invoices when matching tags", async () => {
    const owner = await merchant();
    const inv = await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    const tag = inv.invoice.destinationTag;
    const payment = {
      id: "p-testnet",
      network: "testnet" as const,
      txHash: txHash("tn"),
      ledgerIndex: 1,
      closeTime: new Date(now).toISOString(),
      fromAddress: PAYER,
      toAddress: MERCHANT,
      destinationTag: tag,
      currency: "XRP",
      issuer: null,
      deliveredAmount: "1",
      partialPaymentFlag: false,
      invoiceId: null,
      matchType: "unmatched" as const,
      late: false,
      recordedAt: new Date(now).toISOString(),
    };
    invoiceStore.insertPayment(payment);
    const found = invoiceStore.findReservedInvoiceForTag("testnet", MERCHANT, tag, now);
    assert.equal(found, null);
    const main = invoiceStore.findReservedInvoiceForTag("mainnet", MERCHANT, tag, now);
    assert.ok(main && main.reserved);
  });
});
