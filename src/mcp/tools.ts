import { Tool } from "@modelcontextprotocol/sdk/types.js";
import { config, activeNetwork } from "../config.js";
import { store } from "../store.js";
import { whiteLabel } from "../white-label.js";
import { attestXrpPayment } from "../attest.js";
import { FDC_XRP_PAYMENT_LUT_LIMIT_DAYS } from "../xrpl-tx.js";
import { attestationViewForMcp } from "../attestation-view.js";
import { getMcpContext } from "./context.js";
import { checkVerifyRateLimit } from "../rate-limit.js";

export const tools: Tool[] = [
  {
    name: "verify_xrp_payment",
    description: "Submit a native XRP Payment hash for FDC attestation on Flare. Only Payments from the last 14 days can be proven. Subscription API keys inside quota are not charged extra (Paid: 20 mainnet attestations per billing period; Pro: 100). Failed prepares do not consume quota. Without a key, or over quota, the tool returns an x402 payment challenge (RLUSD first, then XRP via the XRPL facilitator). Over-quota subscribers can upgrade or buy a single extra attestation. A valid PAYMENT-SIGNATURE pays for exactly one attestation. Status checks are free. Proof takes ~90-180 seconds; use get_attestation_status.",
    inputSchema: {
      type: "object",
      properties: {
        txHash: {
          type: "string",
          description: "XRP transaction hash (64 hex characters, with or without 0x prefix). Example: 388076B7245A60A13D6A764C8D0B5919F8A77E04E720C32CA1E30E9B7A291F22",
        },
      },
      required: ["txHash"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true, title: "Verify XRP payment" },
  },
  {
    name: "get_attestation_status",
    description: "Get the current status of an attestation by its UUID. Unauthenticated callers receive the public receipt subset. The owning API key receives the full proof.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Attestation UUID returned from verify_xrp_payment" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Get attestation status" },
  },
  {
    name: "lookup_attestation_by_tx",
    description: "Look up an attestation by its original XRP transaction hash. Unauthenticated callers receive the public receipt subset. The owning API key receives the full proof.",
    inputSchema: {
      type: "object",
      properties: {
        txHash: {
          type: "string",
          description: "XRP transaction hash (64 hex characters). Example: 388076B7245A60A13D6A764C8D0B5919F8A77E04E720C32CA1E30E9B7A291F22",
        },
      },
      required: ["txHash"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Lookup attestation by tx" },
  },
  {
    name: "get_server_info",
    description: "Get XRPLink server information, network details, contract addresses, and white-label branding. Does not include wallet balances or tenant data.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Get server info" },
  },
  {
    name: "create_invoice",
    description: "Create a non-custodial XRPL invoice in XRP or RLUSD. The payer sends funds directly to the merchant's registered receiving address with the allocated destination tag. XRPLink never holds funds, never builds or signs the payment, and never stores private keys. Returns a hosted payment page URL. Requires X-API-Key. Disabled unless INVOICING_ENABLED=true.",
    inputSchema: {
      type: "object",
      properties: {
        amount: { type: "string", description: "Decimal string, e.g. \"49.00\". At most 6 decimal places. XRP minimum 0.000001." },
        currency: { type: "string", enum: ["XRP", "RLUSD"], description: "Invoice currency. RLUSD receipts are ledger-verified only; Flare attestation is XRP-only." },
        receivingAddress: { type: "string", description: "Classic r-address the merchant registered. Optional if exactly one address is registered." },
        description: { type: "string", description: "Optional invoice description, max 280 characters. Shown on the payment page." },
        customerRef: { type: "string", description: "Optional merchant reference, max 80 characters." },
        expiresInHours: { type: "integer", minimum: 1, maximum: 2160, description: "Hours until expiry. Default 168 (7 days), maximum 2160 (90 days)." },
        metadata: { type: "object", additionalProperties: { type: "string" }, description: "Optional string map, max 10 keys, 200 characters each." },
        idempotencyKey: { type: "string", description: "If reused with the same body, returns the original invoice. A different body returns a conflict." },
      },
      required: ["amount", "currency"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Create invoice" },
  },
  {
    name: "get_invoice",
    description: "Get one invoice this API key's merchant owns, including matched payments. Other merchants' invoices return not found. Non-custodial: funds go to the merchant address, not XRPLink. Requires X-API-Key.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Invoice UUID returned by create_invoice" },
      },
      required: ["id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Get invoice" },
  },
  {
    name: "list_invoices",
    description: "List invoices for this merchant. Filter by status, currency, customerRef, and created-at range. Non-custodial invoicing: XRPLink never holds funds. Requires X-API-Key.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Filter: open, partially_paid, paid, overpaid, expired, or void" },
        currency: { type: "string", enum: ["XRP", "RLUSD"], description: "Filter by invoice currency" },
        customerRef: { type: "string", description: "Filter by exact customer reference" },
        from: { type: "string", description: "Inclusive created-at lower bound (ISO date or datetime)" },
        to: { type: "string", description: "Inclusive created-at upper bound (ISO date or datetime)" },
        limit: { type: "integer", description: "Page size, max 100, default 20" },
        cursor: { type: "string", description: "Invoice id to page after, from the previous nextCursor" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "List invoices" },
  },
];

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

function toolOk(payload: unknown) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

/**
 * Quota/x402-aware verify. Requires an API key in MCP context (HTTP header or
 * stdio MCP_API_KEY). Unauthenticated stdio no longer spends the Flare wallet.
 */
export async function handleVerifyXrpPayment(args: Record<string, unknown>) {
  const requestContext = getMcpContext();
  const apiKey = requestContext.apiKey || (typeof args.apiKey === "string" ? args.apiKey : undefined);
  if (requestContext.http || requestContext.clientIp) {
    const limited = checkVerifyRateLimit(requestContext.clientIp || "unknown", apiKey);
    if (!limited.allowed) {
      return toolError(`Rate limit exceeded. Retry after ${limited.retryAfterSec}s.`);
    }
  }
  const result = await attestXrpPayment({
    txHash: args.txHash as string,
    apiKeyHeader: apiKey,
    apiKeyRecord: requestContext.apiKeyRecord,
    paymentSignature: requestContext.paymentSignature,
  });

  if (result.kind === "ok") {
    const extra =
      result.body.status === "pending"
        ? { message: `Submitted to voting round ${result.body.roundId}. Use get_attestation_status in ~90 seconds to check.` }
        : {};
    return toolOk({ ...result.body, ...extra });
  }

  if (result.kind === "payment_required") {
    return toolError(
      [
        result.body.message,
        "",
        "This is an x402 Payment Required challenge. Sign an XRPL Payment for one of the accepts entries and retry with a PAYMENT-SIGNATURE header.",
        "",
        JSON.stringify(
          {
            code: result.body.code,
            paymentRequired: result.body.paymentRequired,
            priceUsd: result.body.priceUsd,
            priceXrp: result.body.priceXrp,
            priceRlusd: result.body.priceRlusd,
            limit: result.body.limit,
            used: result.body.used,
            resetDate: result.body.resetDate,
            upgradeUrl: result.body.upgradeUrl,
          },
          null,
          2
        ),
      ].join("\n")
    );
  }

  const rawMessage = String(result.body.message || result.body.error || "Request failed");
  const code = result.body.code || result.body.error;
  const message =
    code === "MISSING_API_KEY" || code === "INVALID_API_KEY"
      ? `API key required. ${rawMessage}`
      : rawMessage;
  const extras: string[] = [];
  if (code) extras.push(`Code: ${code}`);
  if (result.body.limit !== undefined) extras.push(`Limit: ${result.body.limit}`);
  if (result.body.used !== undefined) extras.push(`Used: ${result.body.used}`);
  if (result.body.resetDate) extras.push(`Reset: ${result.body.resetDate}`);
  return toolError(extras.length ? `${message}\n\n${extras.join("\n")}` : message);
}

export async function handleGetAttestationStatus(args: Record<string, unknown>) {
  const id = args.id as string;
  const a = await store.getAttestation(id);
  if (!a) return { isError: true, content: [{ type: "text" as const, text: `Attestation not found: ${id}` }] };
  return { content: [{ type: "text" as const, text: JSON.stringify(attestationViewForMcp(a), null, 2) }] };
}

export async function handleLookupByTx(args: Record<string, unknown>) {
  const txHash = (args.txHash as string).replace(/^0x/i, "").toUpperCase();
  const a = await store.getByTxHash(txHash);
  if (!a) return { isError: true, content: [{ type: "text" as const, text: `No attestation found for txHash: ${txHash}` }] };
  return { content: [{ type: "text" as const, text: JSON.stringify(attestationViewForMcp(a), null, 2) }] };
}

export async function handleCreateInvoice(args: Record<string, unknown>) {
  const ctx = getMcpContext();
  if (!ctx.apiKeyRecord) {
    return toolError("API key required. Pass an X-API-Key header. Invoice tools never return HTTP 403.");
  }
  try {
    const { isInvoicingEnabled } = await import("../invoice-config.js");
    if (!isInvoicingEnabled()) {
      return toolError("Invoicing is disabled. Set INVOICING_ENABLED=true.");
    }
    const { createInvoice, ownerFromApiKey } = await import("../invoice-service.js");
    const result = await createInvoice(ownerFromApiKey(ctx.apiKeyRecord), args, {
      createdVia: "mcp",
      idempotencyKey: typeof args.idempotencyKey === "string" ? args.idempotencyKey : undefined,
    });
    return toolOk(result.invoice);
  } catch (err) {
    if (err && typeof err === "object" && "body" in err) {
      const body = (err as { body: Record<string, unknown> }).body;
      return toolError(String(body.message || body.error || "create_invoice failed"));
    }
    return toolError(err instanceof Error ? err.message : "create_invoice failed");
  }
}

export async function handleGetInvoice(args: Record<string, unknown>) {
  const ctx = getMcpContext();
  if (!ctx.apiKeyRecord) {
    return toolError("API key required. Pass an X-API-Key header. Invoice tools never return HTTP 403.");
  }
  try {
    const { isInvoicingEnabled } = await import("../invoice-config.js");
    if (!isInvoicingEnabled()) {
      return toolError("Invoicing is disabled. Set INVOICING_ENABLED=true.");
    }
    const { getOwnedInvoice, ownerFromApiKey } = await import("../invoice-service.js");
    return toolOk(getOwnedInvoice(ownerFromApiKey(ctx.apiKeyRecord), String(args.id || "")));
  } catch (err) {
    if (err && typeof err === "object" && "body" in err) {
      const body = (err as { body: Record<string, unknown> }).body;
      return toolError(String(body.message || body.error || "get_invoice failed"));
    }
    return toolError(err instanceof Error ? err.message : "get_invoice failed");
  }
}

export async function handleListInvoices(args: Record<string, unknown>) {
  const ctx = getMcpContext();
  if (!ctx.apiKeyRecord) {
    return toolError("API key required. Pass an X-API-Key header. Invoice tools never return HTTP 403.");
  }
  try {
    const { isInvoicingEnabled } = await import("../invoice-config.js");
    if (!isInvoicingEnabled()) {
      return toolError("Invoicing is disabled. Set INVOICING_ENABLED=true.");
    }
    const { listOwnedInvoices, ownerFromApiKey } = await import("../invoice-service.js");
    return toolOk(
      listOwnedInvoices(ownerFromApiKey(ctx.apiKeyRecord), {
        status: typeof args.status === "string" ? args.status : undefined,
        currency: typeof args.currency === "string" ? args.currency : undefined,
        customerRef: typeof args.customerRef === "string" ? args.customerRef : undefined,
        from: typeof args.from === "string" ? args.from : undefined,
        to: typeof args.to === "string" ? args.to : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
        cursor: typeof args.cursor === "string" ? args.cursor : undefined,
      })
    );
  } catch (err) {
    if (err && typeof err === "object" && "body" in err) {
      const body = (err as { body: Record<string, unknown> }).body;
      return toolError(String(body.message || body.error || "list_invoices failed"));
    }
    return toolError(err instanceof Error ? err.message : "list_invoices failed");
  }
}

export async function handleGetServerInfo() {
  const wl = whiteLabel.get();
  return {
    content: [{ type: "text" as const, text: JSON.stringify({
      brand: wl.brandName,
      network: config.network,
      sourceId: activeNetwork.sourceId,
      rpc: activeNetwork.rpc,
      paymentVerifier: config.paymentVerifierAddress || "not configured",
      chainId: activeNetwork.chainId,
      fdcHub: activeNetwork.fdcHub,
      verifierBaseUrl: activeNetwork.verifierBaseUrl,
      xrpPaymentLookbackDays: FDC_XRP_PAYMENT_LUT_LIMIT_DAYS,
      companyUrl: wl.companyUrl,
      uptime: process.uptime(),
    }, null, 2) }],
  };
}
