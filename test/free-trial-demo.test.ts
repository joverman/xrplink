/**
 * Homepage demo receipt (real attested mainnet fixture) and free-account
 * lifetime trial (FREE_TRIAL_ATTESTATIONS, per user not per key).
 */
import assert from "node:assert/strict";
import { describe, it, before, after, afterEach } from "node:test";
import http from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.SESSION_SECRET = process.env.SESSION_SECRET || "test-session-secret-32-chars-min!!";
process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.FLARE_NETWORK = "flare";
process.env.DATA_DIR = process.env.DATA_DIR || mkdtempSync(join(tmpdir(), "xrplink-trial-"));

function generateTestTxHash(suffix: string): string {
  const timestamp = Date.now().toString(16).toUpperCase();
  const random = Math.random().toString(16).slice(2).toUpperCase();
  const suffixHex = Buffer.from(suffix).toString("hex").toUpperCase();
  return (timestamp + random + suffixHex).padEnd(64, "0").slice(0, 64);
}

function request(
  port: number,
  method: string,
  path: string,
  opts: { body?: any; headers?: Record<string, string>; cookie?: string } = {}
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders; raw: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(path, `http://127.0.0.1:${port}`);
    const headers: Record<string, string> = {
      Connection: "close",
      ...opts.headers,
    };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.cookie) headers.Cookie = opts.cookie;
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

function cookiePairs(setCookie: string | string[] | undefined): string[] {
  if (!setCookie) return [];
  return Array.isArray(setCookie) ? setCookie : [setCookie];
}

function sessionCookieHeader(setCookie: string | string[] | undefined): string {
  const line = cookiePairs(setCookie).find((c) => c.startsWith("xrplink_session="));
  if (!line) return "";
  return line.split(";")[0];
}

function originFor(port: number): string {
  return `http://127.0.0.1:${port}`;
}

describe("getFreeTrialAttestations", () => {
  const original = process.env.FREE_TRIAL_ATTESTATIONS;

  afterEach(() => {
    if (original === undefined) delete process.env.FREE_TRIAL_ATTESTATIONS;
    else process.env.FREE_TRIAL_ATTESTATIONS = original;
  });

  it("defaults to 3, treats 0 as disabled, and ignores junk", async () => {
    const { getFreeTrialAttestations } = await import("../src/attestation-quota.js");
    delete process.env.FREE_TRIAL_ATTESTATIONS;
    assert.equal(getFreeTrialAttestations(), 3);
    process.env.FREE_TRIAL_ATTESTATIONS = "";
    assert.equal(getFreeTrialAttestations(), 3);
    process.env.FREE_TRIAL_ATTESTATIONS = "0";
    assert.equal(getFreeTrialAttestations(), 0);
    process.env.FREE_TRIAL_ATTESTATIONS = "5";
    assert.equal(getFreeTrialAttestations(), 5);
    process.env.FREE_TRIAL_ATTESTATIONS = "-2";
    assert.equal(getFreeTrialAttestations(), 3);
    process.env.FREE_TRIAL_ATTESTATIONS = "nope";
    assert.equal(getFreeTrialAttestations(), 3);
  });

  it("builds a lifetime trial-exceeded error, not a monthly reset", async () => {
    const { buildTrialExceededError } = await import("../src/attestation-quota.js");
    const error = buildTrialExceededError({ used: 3, limit: 3 });
    assert.equal(error.code, "QUOTA_EXCEEDED");
    assert.equal(error.tier, "free");
    assert.equal(error.limit, 3);
    assert.equal(error.used, 3);
    assert.equal(error.resetDate, "never");
    assert.match(error.message, /lifetime trial/i);
    assert.doesNotMatch(error.message, /resets on/i);
    assert.equal(error.upgradeUrl, "/pricing");
  });
});

describe("Demo receipt and free trial", () => {
  let server: http.Server | null = null;
  let port = 0;
  let store: typeof import("../src/store.js").store;
  let userStore: typeof import("../src/user-store.js").userStore;
  let setFdcMocksForTests: typeof import("../src/attest.js").setFdcMocksForTests;
  let rotateUserApiKey: typeof import("../src/key-rotation.js").rotateUserApiKey;
  const password = "password12";

  before(async () => {
    const { default: app } = await import("../src/app.js");
    store = (await import("../src/store.js")).store;
    userStore = (await import("../src/user-store.js")).userStore;
    setFdcMocksForTests = (await import("../src/attest.js")).setFdcMocksForTests;
    rotateUserApiKey = (await import("../src/key-rotation.js")).rotateUserApiKey;
    const { config } = await import("../src/config.js");
    assert.equal(config.network, "flare");

    server = await new Promise<http.Server>((resolve, reject) => {
      const s = app.listen(0, "127.0.0.1");
      s.once("error", reject);
      s.once("listening", () => resolve(s));
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("test server did not bind");
    port = addr.port;
  });

  after(async () => {
    setFdcMocksForTests(null);
    if (!server) return;
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server!.close((err) => (err ? reject(err) : resolve()));
    });
  });

  afterEach(() => {
    setFdcMocksForTests(null);
  });

  async function signup(email: string) {
    const res = await request(port, "POST", "/auth/signup", { body: { email, password } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const cookie = sessionCookieHeader(res.headers["set-cookie"]);
    assert.ok(cookie);
    return { cookie, apiKey: res.body.apiKey as string, trial: res.body.trial, body: res.body };
  }

  it("serves the homepage demo hash as a verified attested receipt without XRPL fallback", async () => {
    const { DEMO_RECEIPT_TX_HASH, DEMO_RECEIPT_ATTESTATION } = await import("../src/demo-receipt.js");
    const html = await request(port, "GET", `/receipt/${DEMO_RECEIPT_TX_HASH}`);
    assert.equal(html.status, 200);
    assert.match(html.raw, /Verified on Flare/);
    assert.match(html.raw, /Verified Payment Receipt/);
    assert.doesNotMatch(html.raw, /Not Yet Attested/);
    assert.match(html.raw, new RegExp(DEMO_RECEIPT_TX_HASH));
    assert.match(html.raw, /XRPLinkTest/);
    assert.match(html.raw, /1,393,372/);

    const json = await request(port, "GET", `/receipt/${DEMO_RECEIPT_TX_HASH}?format=json`);
    assert.equal(json.status, 200);
    assert.equal(json.body.status, "verified");
    assert.equal(json.body.txHash, DEMO_RECEIPT_TX_HASH);
    assert.equal(json.body.payment.sourceAddress, "rL7pkkJpNTJUTPcrYeWm9Sav9oJH8kXMRR");
    assert.equal(json.body.payment.memo, "XRPLinkTest");
    assert.equal(json.body.roundId, DEMO_RECEIPT_ATTESTATION.roundId);
    assert.equal(json.body.verifiedTxHash, DEMO_RECEIPT_ATTESTATION.verifiedTxHash);
    assert.equal(json.body.proof.merkleProofLength, 3);
  });

  it("shows remaining trial on signup, /me, session, and key status", async () => {
    const email = `trial-status-${Date.now()}@example.com`;
    const created = await signup(email);
    assert.equal(created.trial.limit, 3);
    assert.equal(created.trial.used, 0);
    assert.equal(created.trial.remaining, 3);

    const me = await request(port, "GET", "/me", { cookie: created.cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.trial.remaining, 3);
    assert.equal(me.body.apiKeys[0].trial.remaining, 3);
    assert.equal(me.body.apiKeys[0].tier, "free");

    const session = await request(port, "GET", "/auth/session", { cookie: created.cookie });
    assert.equal(session.status, 200);
    assert.equal(session.body.user.trial.remaining, 3);

    const dash = await request(port, "GET", "/dashboard", { cookie: created.cookie });
    assert.equal(dash.status, 200);
    assert.match(dash.raw, /Trial attestations remaining/);
    assert.match(dash.raw, /Try attestations on us/);
  });

  it("lets a free signup attest up to the lifetime trial then 402s", async () => {
    const email = `trial-use-${Date.now()}@example.com`;
    const created = await signup(email);
    setFdcMocksForTests({
      prepareRequest: async () => "0xabi",
      submitRequest: async () => ({ roundId: 42, txHash: "0xfdc" }),
      isAlreadyVerified: async () => false,
    });

    for (let i = 0; i < 3; i++) {
      const txHash = generateTestTxHash(`T${i}`);
      const res = await request(port, "POST", "/api/v1/verify/xrp-payment", {
        headers: { "X-API-Key": created.apiKey },
        body: { txHash },
      });
      assert.equal(res.status, 202, JSON.stringify(res.body));
    }

    const me = await request(port, "GET", "/me", { cookie: created.cookie });
    assert.equal(me.body.user.trial.used, 3);
    assert.equal(me.body.user.trial.remaining, 0);

    const blocked = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": created.apiKey },
      body: { txHash: generateTestTxHash("T3") },
    });
    assert.equal(blocked.status, 402, JSON.stringify(blocked.body));
    assert.equal(blocked.body.code, "QUOTA_EXCEEDED");
    assert.match(String(blocked.body.message), /lifetime trial/i);
    assert.equal(blocked.body.resetDate, "never");
  });

  it("does not reset trial usage when the API key is regenerated", async () => {
    const email = `trial-rotate-${Date.now()}@example.com`;
    const created = await signup(email);
    setFdcMocksForTests({
      prepareRequest: async () => "0xabi",
      submitRequest: async () => ({ roundId: 7, txHash: "0xfdc" }),
      isAlreadyVerified: async () => false,
    });

    const first = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": created.apiKey },
      body: { txHash: generateTestTxHash("ROT") },
    });
    assert.equal(first.status, 202, JSON.stringify(first.body));

    const user = userStore.findByEmail(email)!;
    const rotated = await rotateUserApiKey(user);
    assert.ok(rotated);
    const old = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": created.apiKey },
      body: { txHash: generateTestTxHash("OLD") },
    });
    assert.notEqual(old.status, 202);
    assert.ok(old.status === 401 || old.status === 402, `old key status ${old.status}`);

    const after = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": rotated.plaintext },
      body: { txHash: generateTestTxHash("NEW") },
    });
    assert.equal(after.status, 202, JSON.stringify(after.body));

    const fresh = userStore.findByEmail(email)!;
    assert.equal(fresh.trialAttestationsUsed, 2);
    const me = await request(port, "GET", "/me", {
      cookie: created.cookie,
    });
    // rotation bumps sessionVersion so the old cookie is dead; check store instead
    assert.equal(me.status, 401);
    assert.equal(userStore.getTrialAttestationsUsed(fresh), 2);
  });

  it("releases trial reservation when FDC prepare fails", async () => {
    const { attestXrpPayment } = await import("../src/attest.js");
    const { FdcVerifierError } = await import("../src/fdc-service.js");
    const email = `trial-fail-${Date.now()}@example.com`;
    const created = await signup(email);
    setFdcMocksForTests({
      prepareRequest: async () => {
        throw new FdcVerifierError("Verifier returned non-VALID status: INVALID: TRANSACTION DOES NOT EXIST", {
          verifierStatus: "INVALID: TRANSACTION DOES NOT EXIST",
        });
      },
      submitRequest: async () => {
        throw new Error("FdcHub should not be called");
      },
      isAlreadyVerified: async () => false,
    });

    const result = await attestXrpPayment({
      txHash: generateTestTxHash("FAIL"),
      apiKeyHeader: created.apiKey,
    });
    assert.equal(result.kind, "error");
    const user = userStore.findByEmail(email)!;
    assert.equal(userStore.getTrialAttestationsUsed(user), 0);
  });

  it("does not consume trial for a paid subscriber", async () => {
    const email = `trial-paid-${Date.now()}@example.com`;
    const created = await signup(email);
    const user = userStore.findByEmail(email)!;
    userStore.update(user.id, { tier: "paid" });
    const keyId = userStore.findById(user.id)!.apiKeyIds[0];
    await store.updateApiKeyTier(keyId, "paid");

    setFdcMocksForTests({
      prepareRequest: async () => "0xabi",
      submitRequest: async () => ({ roundId: 9, txHash: "0xfdc" }),
      isAlreadyVerified: async () => false,
    });

    const res = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": created.apiKey },
      body: { txHash: generateTestTxHash("PAID") },
    });
    assert.equal(res.status, 202, JSON.stringify(res.body));
    const fresh = userStore.findByEmail(email)!;
    assert.equal(userStore.getTrialAttestationsUsed(fresh), 0);
  });

  it("disables the trial when FREE_TRIAL_ATTESTATIONS=0", async () => {
    const previous = process.env.FREE_TRIAL_ATTESTATIONS;
    process.env.FREE_TRIAL_ATTESTATIONS = "0";
    try {
      const email = `trial-off-${Date.now()}@example.com`;
      const created = await signup(email);
      assert.equal(created.trial.limit, 0);
      assert.equal(created.trial.remaining, 0);

      const res = await request(port, "POST", "/api/v1/verify/xrp-payment", {
        headers: { "X-API-Key": created.apiKey },
        body: { txHash: generateTestTxHash("OFF") },
      });
      assert.equal(res.status, 402, JSON.stringify(res.body));
      assert.equal(res.body.code, "QUOTA_EXCEEDED");
    } finally {
      if (previous === undefined) delete process.env.FREE_TRIAL_ATTESTATIONS;
      else process.env.FREE_TRIAL_ATTESTATIONS = previous;
    }
  });

  it("does not give a trial to a free API key that is not linked to a user", async () => {
    const loose = await store.createApiKey("unattached-free", "free");
    const res = await request(port, "POST", "/api/v1/verify/xrp-payment", {
      headers: { "X-API-Key": loose.key },
      body: { txHash: generateTestTxHash("LOOSE") },
    });
    assert.equal(res.status, 402, JSON.stringify(res.body));
    assert.equal(res.body.code, "QUOTA_EXCEEDED");
  });
});
