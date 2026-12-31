import assert from "node:assert/strict";
import { describe, it, before, after, beforeEach } from "node:test";
import http from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-chars-min!!";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "xrplink-invoices-"));
process.env.INVOICING_ENABLED = "true";
process.env.X402_ENABLED = "false";
process.env.INVOICE_PAY_BASE_URL = "https://xrp-link.com";
delete process.env.X402_PAY_TO_ADDRESS;
delete process.env.DATABASE_URL;
delete process.env.ADMIN_API_KEY;

const MERCHANT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const OTHER = "rN7n7otQDd6FczFgLdSqtcsAUxDkw6fzRH";
const ISSUER = "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De";
const UNACTIVATED = "rpZNAnHcvr6TbaY7QJa9yrVfu6coDz9pPH";

function request(
  port: number,
  method: string,
  path: string,
  opts: { body?: any; headers?: Record<string, string> } = {}
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders; raw: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, `http://127.0.0.1:${port}`);
    const headers: Record<string, string> = { Connection: "close", ...opts.headers };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        agent: new http.Agent({ keepAlive: false }),
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          let body: any;
          try {
            body = JSON.parse(data);
          } catch {
            body = data;
          }
          resolve({ status: res.statusCode!, body, headers: res.headers, raw: data });
        });
      }
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(JSON.stringify(opts.body));
    req.end();
  });
}

describe("Invoicing REST", () => {
  let server: http.Server | null = null;
  let port = 0;
  let store: typeof import("../src/store.js").store;
  let setXrplRpcForTests: typeof import("../src/xrpl-tx.js").setXrplRpcForTests;
  let accountTx: any[] = [];

  function mockRpc() {
    setXrplRpcForTests(async (method, params) => {
      const p = Array.isArray(params) ? params[0] : params;
      if (method === "account_info") {
        const account = (p as any)?.account;
        if (account === UNACTIVATED) {
          return { status: "rpc_error", error: "actNotFound" };
        }
        return {
          status: "ok",
          result: {
            account_data: { Account: account, Flags: 0 },
            ledger_index: 12_345_678,
            validated: true,
          },
        };
      }
      if (method === "account_lines") {
        const account = (p as any)?.account;
        const peer = (p as any)?.peer;
        const lines =
          account === MERCHANT
            ? [{ currency: "RLUSD", account: peer || ISSUER }]
            : [];
        return { status: "ok", result: { lines } };
      }
      if (method === "account_tx") {
        return { status: "ok", result: { transactions: accountTx } };
      }
      if (method === "ledger") {
        return { status: "ok", result: { ledger_index: 12_345_678, validated: true } };
      }
      return { status: "unavailable" };
    });
  }

  before(async () => {
    const xrpl = await import("../src/xrpl-tx.js");
    setXrplRpcForTests = xrpl.setXrplRpcForTests;
    mockRpc();
    store = (await import("../src/store.js")).store;
    const { default: app } = await import("../src/app.js");
    server = await new Promise<http.Server>((resolve, reject) => {
      const s = app.listen(0, "127.0.0.1");
      s.once("error", reject);
      s.once("listening", () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no port");
    port = addr.port;
  });

  after(async () => {
    setXrplRpcForTests(null);
    if (!server) return;
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
  });

  beforeEach(() => {
    mockRpc();
    accountTx = [];
  });

  async function key(tier: "free" | "paid" | "pro" = "paid") {
    return store.createApiKey(`inv-${tier}-${Date.now()}-${Math.random()}`, tier);
  }

  it("returns 404 when invoicing is disabled", async () => {
    process.env.INVOICING_ENABLED = "false";
    const res = await request(port, "GET", "/api/v1/invoices");
    process.env.INVOICING_ENABLED = "true";
    assert.equal(res.status, 404);
    assert.equal(res.body.error, "INVOICING_DISABLED");
  });

  it("rejects seed, X-address, bad checksum, and unactivated accounts", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key };
    const seed = await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: "sEdTM1uX8pu2do5XvTnutH6HsfR" },
      headers,
    });
    assert.equal(seed.status, 400);
    assert.equal(seed.body.error, "INVALID_ADDRESS");

    const xaddr = await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: "XV5sbjUmgtydnDr9uJ5UX1CfQ4W9LvfVjz7c6NGiBjp33HP" },
      headers,
    });
    assert.equal(xaddr.status, 400);

    const bad = await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5DF" },
      headers,
    });
    assert.equal(bad.status, 400);

    const dead = await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: UNACTIVATED },
      headers,
    });
    assert.equal(dead.status, 400);
    assert.equal(dead.body.error, "ADDRESS_NOT_ACTIVATED");
  });

  it("adds an address, warns when RequireDest is unset, and creates an invoice", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key };
    const added = await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: MERCHANT, label: "ops" },
      headers,
    });
    assert.equal(added.status, 201);
    assert.equal(added.body.address.address, MERCHANT);
    assert.ok(added.body.warnings.some((w: string) => /RequireDest/i.test(w)));

    const created = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "12.5", description: "Website design" },
      headers,
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.status, "open");
    assert.equal(created.body.currency, "XRP");
    assert.equal(created.body.amount, "12.5");
    assert.ok(created.body.destinationTag >= 1);
    assert.ok(created.body.destinationTag <= 4294967295);
    assert.match(created.body.paymentUrl, /^https:\/\/xrp-link\.com\/pay\//);
    assert.equal(created.body.network, "mainnet");
  });

  it("refuses RLUSD invoices when the trust line is missing", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: OTHER }, headers });
    const created = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "RLUSD", amount: "10.00", receivingAddress: OTHER },
      headers,
    });
    assert.equal(created.status, 400);
    assert.equal(created.body.error, "RLUSD_TRUSTLINE_MISSING");
  });

  it("replays and conflicts on Idempotency-Key", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key, "Idempotency-Key": `idem-${Date.now()}` };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: MERCHANT }, headers });
    const a = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "1.00" },
      headers,
    });
    const b = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "1.00" },
      headers,
    });
    assert.equal(b.status, 200);
    assert.equal(b.body.id, a.body.id);
    const c = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "2.00" },
      headers,
    });
    assert.equal(c.status, 409);
    assert.equal(c.body.error, "IDEMPOTENCY_CONFLICT");
  });

  it("enforces the monthly invoice limit", async () => {
    process.env.INVOICE_LIMIT_FREE = "1";
    const k = await key("free");
    const headers = { "X-API-Key": k.key };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: MERCHANT }, headers });
    const a = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "1" },
      headers,
    });
    assert.equal(a.status, 201);
    const b = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "1" },
      headers,
    });
    delete process.env.INVOICE_LIMIT_FREE;
    assert.equal(b.status, 402);
    assert.equal(b.body.error, "INVOICE_LIMIT_REACHED");
    assert.equal(b.body.limit, 1);
    assert.ok(b.body.resetDate);
  });

  it("allocates unique destination tags under concurrent creates", async () => {
    const k = await key("pro");
    const headers = { "X-API-Key": k.key };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: MERCHANT }, headers });
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        request(port, "POST", "/api/v1/invoices", {
          body: { currency: "XRP", amount: "1", customerRef: `c-${i}` },
          headers,
        })
      )
    );
    const tags = results.filter((r) => r.status === 201).map((r) => r.body.destinationTag);
    assert.equal(tags.length, 50);
    assert.equal(new Set(tags).size, 50);
  });

  it("isolates invoices by owner and survives API key rotation", async () => {
    const { rotateUserApiKey } = await import("../src/key-rotation.js");
    const { userStore } = await import("../src/user-store.js");
    const { hash } = await import("bcryptjs");
    const { hashApiKey } = await import("../src/api-keys.js");
    const k1 = await key();
    const k2 = await key();
    const user = userStore.create(`inv-${Date.now()}@example.com`, await hash("password12", 10));
    userStore.update(user.id, { apiKeyIds: [hashApiKey(k1.key)], tier: "paid" });

    await request(port, "POST", "/api/v1/invoices/addresses", {
      body: { address: MERCHANT },
      headers: { "X-API-Key": k1.key },
    });
    const created = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "3" },
      headers: { "X-API-Key": k1.key },
    });
    assert.equal(created.status, 201);
    const other = await request(port, "GET", `/api/v1/invoices/${created.body.id}`, {
      headers: { "X-API-Key": k2.key },
    });
    assert.equal(other.status, 404);

    const owned = await request(port, "GET", `/api/v1/invoices/${created.body.id}`, {
      headers: { "X-API-Key": k1.key },
    });
    assert.equal(owned.status, 200);
    const rotated = await rotateUserApiKey(userStore.findById(user.id)!);
    assert.ok(rotated);
    const after = await request(port, "GET", `/api/v1/invoices/${created.body.id}`, {
      headers: { "X-API-Key": rotated.plaintext },
    });
    assert.equal(after.status, 200);
    assert.equal(after.body.id, created.body.id);
  });

  it("serves public pay pages with noindex, escaped HTML, minimal status.json, and QR SVG", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: MERCHANT }, headers });
    await request(port, "PUT", "/api/v1/invoices/account", {
      body: { displayName: '<script>alert(1)</script>' },
      headers,
    });
    const created = await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "5", description: '<b>x</b>' },
      headers,
    });
    const publicId = created.body.paymentUrl.split("/pay/")[1];
    const page = await request(port, "GET", `/pay/${publicId}`);
    assert.equal(page.status, 200);
    assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
    assert.ok(typeof page.body === "string");
    assert.ok(page.body.includes("&lt;script&gt;") || page.body.includes("&lt;b&gt;"));
    assert.ok(!page.body.includes("<script>alert"));

    const status = await request(port, "GET", `/pay/${publicId}/status.json`);
    assert.equal(status.status, 200);
    assert.deepEqual(Object.keys(status.body).sort(), ["amount", "currency", "expiresAt", "receivedAmount", "status"]);

    const qr = await request(port, "GET", `/pay/${publicId}/qr.svg`);
    assert.equal(qr.status, 200);
    assert.ok(String(qr.headers["content-type"] || "").includes("svg"));
    assert.match(qr.raw, /<svg/i);
  });

  it("exports CSV with formula-injection prefix and RFC 4180 escaping", async () => {
    const k = await key();
    const headers = { "X-API-Key": k.key };
    await request(port, "POST", "/api/v1/invoices/addresses", { body: { address: MERCHANT }, headers });
    await request(port, "POST", "/api/v1/invoices", {
      body: { currency: "XRP", amount: "7", description: '=SUM(A1), "quoted"', customerRef: "+evil" },
      headers,
    });
    const today = new Date().toISOString().slice(0, 10);
    const csv = await request(port, "GET", `/api/v1/invoices/export.csv?from=${today}&to=${today}`, { headers });
    assert.equal(csv.status, 200);
    assert.match(String(csv.headers["content-type"]), /csv/);
    const text = csv.raw;
    assert.match(text, /invoice_id,customer_ref,description/);
    assert.match(text, /'\+evil/);
    assert.match(text, /"'?=SUM\(A1\), ""quoted""/);
  });

  it("does not change TIER_PRODUCTS or add Stripe invoicing products", async () => {
    const { TIER_PRODUCTS } = await import("../src/billing.js");
    assert.deepEqual(Object.keys(TIER_PRODUCTS).sort(), ["paid", "pro"]);
    assert.equal(TIER_PRODUCTS.paid.lookupKey, "xrplink_paid");
    assert.equal(TIER_PRODUCTS.pro.lookupKey, "xrplink_pro");
    const billingSrc = readFileSync(join(process.cwd(), "src/billing.ts"), "utf8");
    assert.doesNotMatch(billingSrc, /xrplink_invoic/);
    const serviceSrc = readFileSync(join(process.cwd(), "src/invoice-service.ts"), "utf8");
    assert.doesNotMatch(serviceSrc, /from "\.\/billing/);
  });

  it("keeps mainnet RPC endpoints by default and switches on testnet", async () => {
    const xrpl = await import("../src/xrpl-tx.js");
    const prev = process.env.XRPL_LEDGER_NETWORK;
    delete process.env.XRPL_LEDGER_NETWORK;
    assert.deepEqual(xrpl.getXrplRpcEndpoints(), [
      "https://s1.ripple.com:51234",
      "https://s2.ripple.com:51234",
      "https://xrplcluster.com",
    ]);
    process.env.XRPL_LEDGER_NETWORK = "testnet";
    assert.ok(xrpl.getXrplRpcEndpoints().some((u) => u.includes("altnet.rippletest.net")));
    process.env.XRPL_RPC_URLS = "https://example.test/rpc";
    assert.deepEqual(xrpl.getXrplRpcEndpoints(), ["https://example.test/rpc"]);
    delete process.env.XRPL_RPC_URLS;
    if (prev === undefined) delete process.env.XRPL_LEDGER_NETWORK;
    else process.env.XRPL_LEDGER_NETWORK = prev;
  });

  it("refuses XRPL testnet when NODE_ENV=production", async () => {
    const original = process.env.NODE_ENV;
    const flare = process.env.FLARE_NETWORK;
    process.env.NODE_ENV = "production";
    process.env.FLARE_NETWORK = "flare";
    process.env.SESSION_SECRET = "valid-secret-32-chars-minimum!!!";
    process.env.XRPL_LEDGER_NETWORK = "testnet";
    const { validateEnv } = await import("../src/env-validation.js");
    const result = validateEnv();
    process.env.NODE_ENV = original;
    process.env.FLARE_NETWORK = flare;
    delete process.env.XRPL_LEDGER_NETWORK;
    assert.equal(result.valid, false);
    assert.ok(result.errors.some((e) => e.includes("XRPL_LEDGER_NETWORK")));
  });
});

describe("Invoicing flag off does not create data files", () => {
  it("does not write invoice JSON files when disabled at init", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xrplink-inv-off-"));
    const prevDir = process.env.DATA_DIR;
    const prevFlag = process.env.INVOICING_ENABLED;
    process.env.DATA_DIR = dir;
    process.env.INVOICING_ENABLED = "false";
    const { initInvoicingStorage } = await import("../src/invoice-store.js");
    initInvoicingStorage();
    const names = existsSync(dir) ? readdirSync(dir) : [];
    process.env.DATA_DIR = prevDir;
    process.env.INVOICING_ENABLED = prevFlag;
    assert.ok(!names.some((n) => n.startsWith("invoice")));
  });
});
