import assert from "node:assert/strict";
import { describe, it, before, after } from "node:test";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-chars-min!!";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "xrplink-inv-mcp-"));
process.env.INVOICING_ENABLED = "true";
process.env.X402_ENABLED = "false";
process.env.INVOICE_PAY_BASE_URL = "https://xrp-link.com";
delete process.env.DATABASE_URL;
delete process.env.ADMIN_API_KEY;

const MERCHANT = "rHb9CJAWyB4rj91VRWn96DkukG4bwdtyTh";
const MCP_ACCEPT = "application/json, text/event-stream";

function parseSse(data: string): any {
  const lines = data.split("\n");
  for (const line of lines) {
    if (line.startsWith("data: ")) {
      try {
        return JSON.parse(line.slice(6));
      } catch {
        /* continue */
      }
    }
  }
  try {
    return JSON.parse(data);
  } catch {
    return data;
  }
}

function request(
  port: number,
  method: string,
  path: string,
  body?: any,
  headers?: Record<string, string>
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders; raw: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, `http://127.0.0.1:${port}`);
    const req = http.request(
      {
        method,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        agent: new http.Agent({ keepAlive: false }),
        headers: {
          "Content-Type": "application/json",
          Accept: MCP_ACCEPT,
          Connection: "close",
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          resolve({ status: res.statusCode!, body: parseSse(data), headers: res.headers, raw: data });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

describe("Invoice MCP tools", () => {
  let server: http.Server | null = null;
  let port = 0;
  let store: typeof import("../src/store.js").store;
  let tools: typeof import("../src/mcp/tools.js").tools;

  before(async () => {
    const xrpl = await import("../src/xrpl-tx.js");
    xrpl.setXrplRpcForTests(async (method, params) => {
      const p = Array.isArray(params) ? params[0] : params;
      if (method === "account_info") {
        return {
          status: "ok",
          result: { account_data: { Account: (p as any)?.account, Flags: 0x00020000 }, ledger_index: 99, validated: true },
        };
      }
      if (method === "account_lines") {
        return { status: "ok", result: { lines: [{ currency: "RLUSD", account: "rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De" }] } };
      }
      return { status: "unavailable" };
    });
    store = (await import("../src/store.js")).store;
    tools = (await import("../src/mcp/tools.js")).tools;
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
    const xrpl = await import("../src/xrpl-tx.js");
    xrpl.setXrplRpcForTests(null);
    if (!server) return;
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server!.close((err) => (err ? reject(err) : resolve())));
  });

  async function mcpCall(name: string, args: Record<string, unknown>, apiKey?: string) {
    const headers: Record<string, string> = {};
    if (apiKey) headers["X-API-Key"] = apiKey;
    const init = await request(port, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }, headers);
    const sessionId = init.headers["mcp-session-id"] as string | undefined;
    const call = await request(
      port,
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
      { ...headers, ...(sessionId ? { "mcp-session-id": sessionId } : {}) }
    );
    return call;
  }

  it("lists seven tools, each with a description, argument descriptions, and hints", () => {
    assert.equal(tools.length, 7);
    const names = tools.map((t) => t.name);
    assert.deepEqual(names, [
      "verify_xrp_payment",
      "get_attestation_status",
      "lookup_attestation_by_tx",
      "get_server_info",
      "create_invoice",
      "get_invoice",
      "list_invoices",
    ]);
    for (const tool of tools) {
      assert.ok(tool.description && tool.description.length > 20, `${tool.name} needs a real description`);
      assert.ok(tool.annotations, `${tool.name} missing annotations`);
      assert.equal(typeof tool.annotations!.readOnlyHint, "boolean", `${tool.name} missing readOnlyHint`);
      assert.equal(typeof tool.annotations!.destructiveHint, "boolean", `${tool.name} missing destructiveHint`);
      const props = (tool.inputSchema as { properties?: Record<string, { description?: string }> }).properties || {};
      for (const [arg, schema] of Object.entries(props)) {
        assert.ok(schema.description && schema.description.length > 5, `${tool.name}.${arg} missing description`);
      }
    }
    assert.equal(tools.find((t) => t.name === "get_invoice")!.annotations!.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === "list_invoices")!.annotations!.readOnlyHint, true);
    assert.equal(tools.find((t) => t.name === "create_invoice")!.annotations!.readOnlyHint, false);
    assert.equal(tools.find((t) => t.name === "create_invoice")!.annotations!.destructiveHint, false);
  });

  it("returns HTTP 200 tool errors when invoice tools are called without a key", async () => {
    const res = await mcpCall("create_invoice", { amount: "1", currency: "XRP" });
    assert.equal(res.status, 200);
    const result = res.body.result || res.body;
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /API key required/i);
  });

  it("creates, gets, and lists invoices through MCP with an API key", async () => {
    const key = await store.createApiKey(`mcp-inv-${Date.now()}`, "paid");
    const add = await request(port, "POST", "/api/v1/invoices/addresses", { address: MERCHANT }, { "X-API-Key": key.key });
    assert.equal(add.status, 201);

    const created = await mcpCall("create_invoice", { amount: "9.50", currency: "XRP", description: "MCP job" }, key.key);
    assert.equal(created.status, 200);
    const createdResult = created.body.result || created.body;
    assert.notEqual(createdResult.isError, true);
    const invoice = JSON.parse(createdResult.content[0].text);
    assert.equal(invoice.amount, "9.5");
    assert.equal(invoice.currency, "XRP");
    assert.ok(invoice.paymentUrl);

    const got = await mcpCall("get_invoice", { id: invoice.id }, key.key);
    assert.equal(got.status, 200);
    const gotInvoice = JSON.parse((got.body.result || got.body).content[0].text);
    assert.equal(gotInvoice.id, invoice.id);

    const listed = await mcpCall("list_invoices", { currency: "XRP" }, key.key);
    const page = JSON.parse((listed.body.result || listed.body).content[0].text);
    assert.ok(page.invoices.some((i: { id: string }) => i.id === invoice.id));

    const other = await store.createApiKey(`mcp-other-${Date.now()}`, "paid");
    const hidden = await mcpCall("get_invoice", { id: invoice.id }, other.key);
    const hiddenResult = hidden.body.result || hidden.body;
    assert.equal(hiddenResult.isError, true);
  });

  it("lists invoice tools without a key and never returns HTTP 403", async () => {
    const init = await request(port, "POST", "/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    });
    const sessionId = init.headers["mcp-session-id"] as string | undefined;
    const listed = await request(
      port,
      "POST",
      "/mcp",
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      sessionId ? { "mcp-session-id": sessionId } : {}
    );
    assert.equal(listed.status, 200);
    const toolsList = listed.body.result?.tools || listed.body.tools;
    assert.ok(Array.isArray(toolsList));
    assert.ok(toolsList.some((t: { name: string }) => t.name === "create_invoice"));
    assert.notEqual(listed.status, 403);
  });
});
