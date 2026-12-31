import assert from "node:assert/strict";
import { describe, it, before, after, afterEach } from "node:test";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-chars-min!!";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "xrplink-inv-wh-"));
process.env.INVOICING_ENABLED = "true";
process.env.X402_ENABLED = "false";
process.env.INVOICE_PAY_BASE_URL = "https://xrp-link.com";
delete process.env.DATABASE_URL;

const MERCHANT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const HOOK_URL = "https://hooks.example.com/invoice";

type Captured = { url: string; headers: Record<string, string>; body: string };

describe("Invoice webhook signing and retries", () => {
  let setXrplRpcForTests: typeof import("../src/xrpl-tx.js").setXrplRpcForTests;
  let setInvoiceNowForTests: typeof import("../src/invoice-config.js").setInvoiceNowForTests;
  let setWebhookDnsLookupForTests: typeof import("../src/webhook-url.js").setWebhookDnsLookupForTests;
  let createInvoice: typeof import("../src/invoice-service.js").createInvoice;
  let ownerFromApiKey: typeof import("../src/invoice-service.js").ownerFromApiKey;
  let addReceivingAddress: typeof import("../src/invoice-service.js").addReceivingAddress;
  let setWebhook: typeof import("../src/invoice-service.js").setWebhook;
  let rotateWebhookSecret: typeof import("../src/invoice-service.js").rotateWebhookSecret;
  let testWebhook: typeof import("../src/invoice-service.js").testWebhook;
  let listWebhookDeliveries: typeof import("../src/invoice-service.js").listWebhookDeliveries;
  let processInvoiceWebhookDeliveries: typeof import("../src/invoice-webhooks.js").processInvoiceWebhookDeliveries;
  let validateWebhookSignature: typeof import("../src/invoice-webhooks.js").validateWebhookSignature;
  let InvoiceServiceError: typeof import("../src/invoice-service.js").InvoiceServiceError;
  let invoiceStore: typeof import("../src/invoice-store.js").invoiceStore;
  let store: typeof import("../src/store.js").store;
  let now = Date.now();
  let fetchImpl: (url: string) => { status: number } | Promise<{ status: number }> = () => ({ status: 200 });
  const captured: Captured[] = [];
  let originalFetch: typeof fetch;

  before(async () => {
    setXrplRpcForTests = (await import("../src/xrpl-tx.js")).setXrplRpcForTests;
    setInvoiceNowForTests = (await import("../src/invoice-config.js")).setInvoiceNowForTests;
    setWebhookDnsLookupForTests = (await import("../src/webhook-url.js")).setWebhookDnsLookupForTests;
    ({
      createInvoice,
      ownerFromApiKey,
      addReceivingAddress,
      setWebhook,
      rotateWebhookSecret,
      testWebhook,
      listWebhookDeliveries,
      InvoiceServiceError,
    } = await import("../src/invoice-service.js"));
    ({ processInvoiceWebhookDeliveries, validateWebhookSignature } = await import("../src/invoice-webhooks.js"));
    invoiceStore = (await import("../src/invoice-store.js")).invoiceStore;
    store = (await import("../src/store.js")).store;
    setInvoiceNowForTests(() => now);
    setWebhookDnsLookupForTests(async () => ["8.8.8.8"]);
    setXrplRpcForTests(async (method, params) => {
      const p = Array.isArray(params) ? params[0] : params;
      if (method === "account_info") {
        return {
          status: "ok",
          result: { account_data: { Account: (p as any).account, Flags: 0x00020000 }, ledger_index: 1000, validated: true },
        };
      }
      if (method === "account_lines") {
        return { status: "ok", result: { lines: [] } };
      }
      return { status: "unavailable" };
    });
    originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers: Record<string, string> = {};
      const raw = init?.headers;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        for (const [k, v] of Object.entries(raw as Record<string, string>)) headers[k.toLowerCase()] = String(v);
      }
      captured.push({ url, headers, body: String(init?.body || "") });
      const outcome = await fetchImpl(url);
      return new Response(JSON.stringify({ ok: outcome.status < 300 }), {
        status: outcome.status,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
  });

  after(() => {
    setInvoiceNowForTests(null);
    setWebhookDnsLookupForTests(null);
    setXrplRpcForTests(null);
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    captured.length = 0;
    fetchImpl = () => ({ status: 200 });
    now = Date.now();
  });

  async function paidOwner() {
    const key = await store.createApiKey(`wh-${Date.now()}-${Math.random()}`, "paid");
    const owner = ownerFromApiKey(key);
    await addReceivingAddress(owner, { address: MERCHANT });
    return owner;
  }

  function hmac(body: string, timestamp: number, secret: string) {
    return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
  }

  it("signs deliveries so validateWebhookSignature accepts them", async () => {
    const owner = await paidOwner();
    const { webhookSecret } = await setWebhook(owner, HOOK_URL);
    fetchImpl = () => ({ status: 200 });
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    await processInvoiceWebhookDeliveries();
    assert.equal(captured.length, 1);
    const ts = Number(captured[0].headers["x-webhook-timestamp"]);
    const sig = captured[0].headers["x-webhook-signature"];
    assert.match(sig, /^sha256=[0-9a-f]{64}$/);
    assert.equal(hmac(captured[0].body, ts, webhookSecret), sig.replace(/^sha256=/, ""));
    const originalNow = Date.now;
    const restore = () => {
      Date.now = originalNow;
    };
    try {
      Date.now = () => ts * 1000;
      assert.equal(validateWebhookSignature(captured[0].body, sig, ts, webhookSecret), true);
    } finally {
      restore();
    }
    const deliveries = listWebhookDeliveries(owner);
    assert.equal(deliveries[0].status, "delivered");
    const file = join(process.env.DATA_DIR!, "invoice-webhook-deliveries.json");
    assert.ok(existsSync(file));
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    assert.ok(Object.values(persisted).some((d: any) => d.status === "delivered"));
  });

  it("retries 1m/5m/30m/2h/12h then marks failed", async () => {
    const owner = await paidOwner();
    await setWebhook(owner, HOOK_URL);
    fetchImpl = () => ({ status: 500 });
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    const delays = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
    for (let i = 0; i < delays.length; i++) {
      await processInvoiceWebhookDeliveries();
      const d = listWebhookDeliveries(owner)[0];
      assert.equal(d.status, "pending");
      assert.equal(d.attempts, i + 1);
      now += delays[i] + 1;
    }
    await processInvoiceWebhookDeliveries();
    const failed = listWebhookDeliveries(owner)[0];
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts, 6);
    assert.equal(captured.length, 6);
  });

  it("delivers on a later retry after a 5xx", async () => {
    const owner = await paidOwner();
    await setWebhook(owner, HOOK_URL);
    fetchImpl = () => ({ status: 503 });
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    await processInvoiceWebhookDeliveries();
    assert.equal(listWebhookDeliveries(owner)[0].status, "pending");
    fetchImpl = () => ({ status: 200 });
    now += 61_000;
    await processInvoiceWebhookDeliveries();
    assert.equal(listWebhookDeliveries(owner)[0].status, "delivered");
  });

  it("includes current and previous signatures during rotation overlap", async () => {
    const owner = await paidOwner();
    const first = await setWebhook(owner, HOOK_URL);
    const rotated = await rotateWebhookSecret(owner);
    fetchImpl = () => ({ status: 200 });
    await createInvoice(owner, { currency: "XRP", amount: "1" }, { createdVia: "api" });
    await processInvoiceWebhookDeliveries();
    const sig = captured[0].headers["x-webhook-signature"];
    const ts = Number(captured[0].headers["x-webhook-timestamp"]);
    const parts = sig.split(/\s+/);
    assert.equal(parts.length, 2);
    assert.equal(parts[0], `sha256=${hmac(captured[0].body, ts, rotated.webhookSecret)}`);
    assert.equal(parts[1], `sha256=${hmac(captured[0].body, ts, first.webhookSecret)}`);
  });

  it("refuses unsafe webhook URLs and fails pending deliveries to them", async () => {
    const owner = await paidOwner();
    await assert.rejects(
      () => setWebhook(owner, "http://127.0.0.1/hook"),
      (err: unknown) => err instanceof InvoiceServiceError && err.httpStatus === 400
    );
    await setWebhook(owner, HOOK_URL);
    const event = invoiceStore.insertEvent({
      id: "evt_unsafe",
      ownerId: owner.ownerId,
      invoiceId: "",
      type: "webhook.test",
      previousStatus: null,
      status: "open",
      createdAt: new Date(now).toISOString(),
    });
    invoiceStore.insertDelivery({
      id: "whd_unsafe",
      eventId: event.id,
      ownerId: owner.ownerId,
      url: "https://localhost/hook",
      attempts: 0,
      nextAttemptAt: new Date(now).toISOString(),
      status: "pending",
    });
    await processInvoiceWebhookDeliveries();
    const d = invoiceStore.getDelivery("whd_unsafe")!;
    assert.equal(d.status, "failed");
    assert.match(String(d.lastError), /blocked|private|HTTPS|localhost/i);
  });

  it("posts webhook.test through testWebhook", async () => {
    const owner = await paidOwner();
    await setWebhook(owner, HOOK_URL);
    fetchImpl = () => ({ status: 200 });
    const result = await testWebhook(owner);
    assert.equal(result.type, "webhook.test");
    assert.equal(captured.length, 1);
    const payload = JSON.parse(captured[0].body);
    assert.equal(payload.type, "webhook.test");
    assert.equal(payload.data.ok, true);
  });

  it("refuses invoice webhooks on Free", async () => {
    const key = await store.createApiKey(`wh-free-${Date.now()}`, "free");
    const owner = ownerFromApiKey(key);
    await assert.rejects(
      () => setWebhook(owner, HOOK_URL),
      (err: unknown) => err instanceof InvoiceServiceError && err.httpStatus === 403
    );
  });
});
