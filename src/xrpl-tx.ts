/**
 * XRPL JSON-RPC lookup and FDC XRPPayment preflight.
 *
 * Flare's IXRPPayment attestation (@custom:lutlimit 0x127500) can only prove
 * native XRP Payments whose ledger close time is within 1,209,600 seconds
 * (14 days). The hosted XRP indexer returns INVALID: TRANSACTION DOES NOT EXIST
 * for older hashes even when the Payment is still on XRPL mainnet.
 */

export const RIPPLE_EPOCH = 946684800;

/** IXRPPayment lutlimit 0x127500 = 1,209,600 seconds = 14 days. */
export const FDC_XRP_PAYMENT_LUT_LIMIT_SECONDS = 0x127500;
export const FDC_XRP_PAYMENT_LUT_LIMIT_DAYS = FDC_XRP_PAYMENT_LUT_LIMIT_SECONDS / 86400;

export type XrplLedgerNetwork = "mainnet" | "testnet";

const MAINNET_RPC_ENDPOINTS = [
  "https://s1.ripple.com:51234",
  "https://s2.ripple.com:51234",
  "https://xrplcluster.com",
];

const TESTNET_RPC_ENDPOINTS = [
  "https://s.altnet.rippletest.net:51234/",
  "https://testnet.xrpl-labs.com/",
];

export function getXrplLedgerNetwork(): XrplLedgerNetwork {
  const v = (process.env.XRPL_LEDGER_NETWORK || "mainnet").trim().toLowerCase();
  return v === "testnet" ? "testnet" : "mainnet";
}

export function getXrplRpcEndpoints(): string[] {
  const raw = process.env.XRPL_RPC_URLS;
  if (raw && raw.trim()) {
    return raw.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return getXrplLedgerNetwork() === "testnet" ? [...TESTNET_RPC_ENDPOINTS] : [...MAINNET_RPC_ENDPOINTS];
}

export function xrplLedgerExplorerTxUrl(txHash: string, network: XrplLedgerNetwork = getXrplLedgerNetwork()): string {
  const host = network === "mainnet" ? "https://livenet.xrpl.org" : "https://testnet.xrpl.org";
  return `${host}/transactions/${txHash}`;
}

type RpcOutcome =
  | { status: "ok"; result: any }
  | { status: "rpc_error"; error: string; result?: any }
  | { status: "unavailable" };

type RpcFn = (method: string, params: unknown) => Promise<RpcOutcome>;

let rpcOverride: RpcFn | null = null;

export function setXrplRpcForTests(fn: RpcFn | null): void {
  rpcOverride = fn;
}

async function postXrplJson(endpoint: string, body: unknown): Promise<any> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * JSON-RPC with the same endpoint fallback and 10s timeout as lookupXrplTx.
 * Used for tx, account_tx, account_info, account_lines, and ledger.
 */
export async function xrplRpc(method: string, params: unknown): Promise<RpcOutcome> {
  if (rpcOverride) return rpcOverride(method, params);

  const endpoints = getXrplRpcEndpoints();
  let lastError: Error | null = null;
  let lastRpcError: string | null = null;
  let lastResult: any;
  let sawNotFound = false;

  for (const endpoint of endpoints) {
    try {
      const payload = { method, params: Array.isArray(params) ? params : [params] };
      const data: any = await postXrplJson(endpoint, payload);
      const result = data?.result;
      const rpcError = result?.error || data?.error;
      if (rpcError === "txnNotFound" || rpcError === "actNotFound") {
        sawNotFound = true;
        lastRpcError = String(rpcError);
        lastResult = result;
        continue;
      }
      if (result && !result.error && !data?.error) {
        return { status: "ok", result };
      }
      if (rpcError) {
        lastRpcError = String(rpcError);
        lastResult = result;
        continue;
      }
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      console.warn(`XRPL endpoint ${endpoint} failed:`, lastError.message);
    }
  }

  if (sawNotFound || lastRpcError) {
    return { status: "rpc_error", error: lastRpcError || "error", result: lastResult };
  }
  if (lastError) {
    console.error("All XRPL endpoints failed:", lastError.message);
    return { status: "unavailable" };
  }
  return { status: "unavailable" };
}

export interface XrplIssuedAmount {
  currency?: string;
  issuer?: string;
  value?: string;
}

export interface XrplTxResult {
  Account: string;
  Destination?: string;
  Amount?: string | XrplIssuedAmount;
  Fee?: string;
  Flags?: number;
  InvoiceID?: string;
  Memos?: { Memo: { MemoData?: string; MemoType?: string } }[];
  DestinationTag?: number;
  TransactionType: string;
  hash?: string;
  meta?: {
    TransactionResult?: string;
    delivered_amount?: string | XrplIssuedAmount;
    DeliveredAmount?: string | XrplIssuedAmount;
  };
  date?: number;
  validated?: boolean;
  ledger_index?: number;
  inLedger?: number;
}

/** tfPartialPayment — must not be set on an exact x402 Payment. */
export const TF_PARTIAL_PAYMENT = 0x00020000;

export type XrplLookup =
  | { status: "found"; tx: XrplTxResult }
  | { status: "not_found" }
  | { status: "unavailable" };

export type XrplPreflightCode =
  | "TX_NOT_ON_LEDGER"
  | "TX_NOT_PAYMENT"
  | "TX_NOT_NATIVE_XRP"
  | "TX_TOO_OLD";

export interface XrplPreflightOk {
  ok: true;
}

export interface XrplPreflightFail {
  ok: false;
  code: XrplPreflightCode;
  httpStatus: number;
  ageDays?: number;
  windowDays?: number;
  closedAt?: string;
  transactionType?: string;
}

export type XrplPreflightResult = XrplPreflightOk | XrplPreflightFail;

type LookupFn = (txHash: string) => Promise<XrplLookup>;
type NowFn = () => number;

let lookupOverride: LookupFn | null = null;
let nowOverride: NowFn | null = null;

export function setXrplLookupForTests(fn: LookupFn | null): void {
  lookupOverride = fn;
}

export function setXrplNowForTests(fn: NowFn | null): void {
  nowOverride = fn;
}

function nowMs(): number {
  return nowOverride ? nowOverride() : Date.now();
}

export function xrplCloseTimeUnix(rippleDate: number): number {
  return RIPPLE_EPOCH + rippleDate;
}

export function xrplAgeSeconds(rippleDate: number, now = nowMs()): number {
  return Math.floor(now / 1000) - xrplCloseTimeUnix(rippleDate);
}

/**
 * Look up a transaction on the configured XRPL network (mainnet by default).
 * Distinguishes "not in ledger" from "every RPC endpoint failed".
 */
export async function lookupXrplTx(txHash: string): Promise<XrplLookup> {
  if (lookupOverride) return lookupOverride(txHash);

  const outcome = await xrplRpc("tx", [{ transaction: txHash, binary: false }]);
  if (outcome.status === "ok" && outcome.result?.Account) {
    return { status: "found", tx: outcome.result };
  }
  if (outcome.status === "rpc_error" && (outcome.error === "txnNotFound" || outcome.result?.error === "txnNotFound")) {
    return { status: "not_found" };
  }
  if (outcome.status === "ok" && outcome.result?.error === "txnNotFound") {
    return { status: "not_found" };
  }
  if (outcome.status === "unavailable") return { status: "unavailable" };
  if (outcome.status === "rpc_error") return { status: "not_found" };
  return { status: "not_found" };
}

/** Receipt pages treat both missing and unreachable as "not found". */
export async function fetchXrplTx(txHash: string): Promise<XrplTxResult | null> {
  const lookup = await lookupXrplTx(txHash);
  return lookup.status === "found" ? lookup.tx : null;
}

function isNativeXrpAmount(amount: XrplTxResult["Amount"]): boolean {
  return typeof amount === "string" && /^[0-9]+$/.test(amount);
}

/**
 * Reject hashes the hosted FDC XRPPayment verifier cannot prove.
 * If XRPL RPCs are all down, returns ok so the verifier is still attempted.
 */
export async function preflightXrplPayment(txHash: string): Promise<XrplPreflightResult> {
  const lookup = await lookupXrplTx(txHash);

  if (lookup.status === "unavailable") {
    return { ok: true };
  }
  if (lookup.status === "not_found") {
    return { ok: false, code: "TX_NOT_ON_LEDGER", httpStatus: 404 };
  }

  const tx = lookup.tx;
  if (tx.TransactionType !== "Payment") {
    return {
      ok: false,
      code: "TX_NOT_PAYMENT",
      httpStatus: 400,
      transactionType: tx.TransactionType,
    };
  }
  if (!isNativeXrpAmount(tx.Amount)) {
    return { ok: false, code: "TX_NOT_NATIVE_XRP", httpStatus: 400 };
  }

  if (typeof tx.date === "number") {
    const ageSeconds = xrplAgeSeconds(tx.date);
    if (ageSeconds > FDC_XRP_PAYMENT_LUT_LIMIT_SECONDS) {
      const closedAt = new Date(xrplCloseTimeUnix(tx.date) * 1000).toISOString();
      return {
        ok: false,
        code: "TX_TOO_OLD",
        httpStatus: 400,
        ageDays: Math.round((ageSeconds / 86400) * 100) / 100,
        windowDays: FDC_XRP_PAYMENT_LUT_LIMIT_DAYS,
        closedAt,
      };
    }
  }

  return { ok: true };
}
