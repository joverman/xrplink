export interface AgentError {
  error: string;
  message: string;
  suggestedAction?: string;
  docsUrl?: string;
  details?: string;
}

type ErrorEntry = Omit<AgentError, "error"> & {
  context?: (ctx: Record<string, string>) => Partial<AgentError>;
};

const catalog: Record<string, ErrorEntry> = {
  INVALID_TX_HASH: {
    message: "Expected 64 hex characters for transaction hash",
    suggestedAction:
      'Provide a valid XRP transaction hash (64 hex chars, with or without 0x prefix). Example: 388076B7245A60A13D6A764C8D0B5919F8A77E04E720C32CA1E30E9B7A291F22',
    docsUrl: "xrplink://docs/tools",
  },
  MISSING_API_KEY: {
    message: "X-API-Key header is required for this endpoint",
    suggestedAction:
      "Pass an 'X-API-Key' header with a valid API key. Sign in at /dashboard to view a masked key or regenerate it.",
    docsUrl: "xrplink://docs/config",
  },
  INVALID_API_KEY: {
    message: "API key is not valid or has been deactivated",
    suggestedAction:
      "Check that the API key is correct and active. Sign in at /dashboard to regenerate your key if it was lost or rotated.",
    docsUrl: "xrplink://docs/config",
  },
  RATE_LIMITED: {
    message: "Rate limit exceeded",
    context: (ctx) => ({
      suggestedAction: ctx.tier
        ? `Your tier (${ctx.tier}) allows ${ctx.limit || "?"} requests per minute. Wait and retry, or upgrade to a higher tier.`
        : "Wait and retry. This endpoint is rate-limited per IP and, when present, per API key or email.",
    }),
    docsUrl: "xrplink://docs/config",
  },
  SUBMIT_FAILED: {
    message: "Failed to submit attestation request to FdcHub",
    suggestedAction:
      "The verifier accepted this payment, but submitting to FdcHub failed. Check that PRIVATE_KEY_FLARE is a funded Flare mainnet wallet with enough FLR for SUBMIT_FEE_FLR (default 20 FLR).",
    docsUrl: "xrplink://docs/network",
  },
  TX_TOO_OLD: {
    message: "This XRP payment is older than the Flare FDC 14-day lookback window",
    suggestedAction:
      "Flare's XRPPayment attestation (IXRPPayment lutlimit 0x127500 = 14 days) cannot prove payments older than that. Retry with a native XRP Payment whose ledger close time is within the last 14 days.",
    docsUrl: "xrplink://docs/network",
  },
  TX_NOT_ON_LEDGER: {
    message: "No transaction with this hash was found on the XRP Ledger",
    suggestedAction:
      "Confirm the 64-character hash is a validated XRPL transaction on the same network this server uses (mainnet when FLARE_NETWORK=flare). Very new payments may need a few ledgers before they appear.",
    docsUrl: "xrplink://docs/tools",
  },
  TX_NOT_PAYMENT: {
    message: "Flare FDC XRPPayment can only attest XRPL Payment transactions",
    suggestedAction:
      "Submit a native XRP Payment hash, not Offers, TrustSet, or other transaction types.",
    docsUrl: "xrplink://docs/tools",
  },
  TX_NOT_NATIVE_XRP: {
    message: "Flare FDC XRPPayment can only attest native XRP Payments, not issued-currency (IOU) payments",
    suggestedAction:
      "Submit a Payment whose Amount is XRP drops, not an issued currency such as RLUSD.",
    docsUrl: "xrplink://docs/tools",
  },
  NOT_FOUND: {
    message: "The requested resource was not found",
    suggestedAction:
      "Verify the ID or transaction hash is correct. Attestations are stored in the 'data/' directory and persist across restarts.",
    docsUrl: "xrplink://docs/tools",
  },
  FORBIDDEN: {
    message: "You do not have permission to perform this action",
    suggestedAction:
      "This operation requires the server ADMIN_API_KEY sent as an X-Admin-Key header. Customer API keys of any tier are not accepted.",
    docsUrl: "xrplink://docs/tools",
  },
  MISSING_URL: {
    message: "A 'url' field is required in the request body",
    suggestedAction:
      "Provide a valid HTTPS URL where the webhook payload should be delivered.",
    docsUrl: "xrplink://docs/tools",
  },
  INVALID_URL: {
    message: "The provided URL is not valid",
    suggestedAction:
      "Use an HTTPS URL on a public hostname. Private, loopback, link-local, decimal, and IPv4-mapped addresses are blocked. Example: https://example.com/hooks/xrp",
    docsUrl: "xrplink://docs/tools",
  },
  WEBHOOK_LIMIT: {
    message: "Too many webhooks for this API key",
    suggestedAction: "Remove an existing webhook before registering another. Each key may register at most 10 active webhooks.",
    docsUrl: "xrplink://docs/tools",
  },
  INTERNAL_ERROR: {
    message: "An unexpected error occurred",
    suggestedAction:
      "Retry the request. If the problem persists, check the server logs for details.",
    docsUrl: "xrplink://docs/overview",
  },
  MISSING_ATTESTATION_ID: {
    message: "attestationId is required and must be an attestation this API key owns",
    suggestedAction:
      "Pass the UUID returned by POST /api/v1/verify/xrp-payment for a payment this key attested. Global (all-attestation) webhooks are not supported.",
    docsUrl: "xrplink://docs/tools",
  },
  VERIFIER_ERROR: {
    message: "The Flare verifier API rejected this attestation request",
    suggestedAction:
      "The hosted XRPPayment verifier could not prove this hash. Typical causes: the payment is older than 14 days, it is not a native XRP Payment, it is on the other XRPL network (mainnet vs testnet), or it does not yet have enough ledger confirmations. Wait a few ledgers and retry, or use a Payment from the last 14 days.",
    docsUrl: "xrplink://docs/network",
  },
  DA_LAYER_ERROR: {
    message: "The Flare DA Layer returned an error",
    suggestedAction:
      "The attestation round may not have finalized yet (wait 90-180s), or the request bytes don't match what was submitted. Check the round ID and retry.",
    docsUrl: "xrplink://docs/network",
  },
  MISSING_AUTH: {
    message: "Authorization header is required",
    suggestedAction: "Pass an 'Authorization: Bearer <token>' header. Sign up or log in at /auth/signup or /auth/login.",
    docsUrl: "",
  },
  INVALID_AUTH: {
    message: "Invalid or expired authorization token",
    suggestedAction: "Log in again at /auth/login to get a new token.",
    docsUrl: "",
  },
  AUTH_FAILED: {
    message: "Authentication failed",
    suggestedAction: "Check your credentials and try again.",
    docsUrl: "",
  },
  MISSING_EMAIL: {
    message: "Email field is required",
    suggestedAction: "Provide an email address in the request body.",
    docsUrl: "",
  },
  MISSING_PARAMS: {
    message: "Required parameters are missing",
    suggestedAction: "Check the request body for all required fields.",
    docsUrl: "",
  },
  INVALID_TIER: {
    message: "Invalid subscription tier",
    suggestedAction: "Choose 'paid' ($29/mo) or 'pro' ($99/mo).",
    docsUrl: "",
  },
  BILLING_ERROR: {
    message: "Billing service error",
    suggestedAction: "Retry the request. If the problem persists, contact support.",
    docsUrl: "",
  },
  INVOICING_DISABLED: {
    message: "Invoicing is not enabled on this server",
    suggestedAction: "Set INVOICING_ENABLED=true to turn on XRPL/RLUSD invoicing. Existing attestation APIs are unchanged.",
    docsUrl: "xrplink://docs/tools",
  },
  INVOICE_LIMIT_REACHED: {
    message: "Monthly invoice limit reached for this plan",
    suggestedAction: "Wait until the UTC calendar month resets, or upgrade to Paid ($29/mo, 250 invoices) or Pro ($99/mo, 2,000 invoices).",
    docsUrl: "xrplink://docs/tools",
  },
  INVALID_ADDRESS: {
    message: "Receiving address must be a classic XRPL r-address with a valid checksum",
    suggestedAction: "Use a public classic address (starts with r). Seeds (s...), hex keys, and X-addresses are rejected. XRPLink never stores private keys.",
    docsUrl: "xrplink://docs/tools",
  },
  ADDRESS_NOT_FOUND: {
    message: "That receiving address is not registered on this account",
    suggestedAction: "Add the address with POST /api/v1/invoices/addresses first.",
    docsUrl: "xrplink://docs/tools",
  },
  ADDRESS_NOT_ACTIVATED: {
    message: "That XRPL account is not activated on the invoice network",
    suggestedAction: "Fund the account with the network reserve so account_info succeeds, then retry.",
    docsUrl: "xrplink://docs/tools",
  },
  RLUSD_TRUSTLINE_MISSING: {
    message: "The receiving account has no RLUSD trust line to the configured issuer",
    suggestedAction: "Create an RLUSD trust line from the receiving wallet, then re-add the address.",
    docsUrl: "xrplink://docs/tools",
  },
  INVALID_AMOUNT: {
    message: "Amount must be a positive decimal string with at most 6 decimal places",
    suggestedAction: "Send amount as a string such as \"49.00\". XRP minimum is 0.000001. Do not use floats.",
    docsUrl: "xrplink://docs/tools",
  },
  INVALID_CURRENCY: {
    message: "Currency must be XRP or RLUSD",
    suggestedAction: "Create the invoice in XRP or RLUSD. Other issued currencies are not supported.",
    docsUrl: "xrplink://docs/tools",
  },
  INVALID_EXPIRY: {
    message: "Invoice expiry is out of range",
    suggestedAction: "Use expiresInHours between 1 and 2160 (90 days). Default is 168 (7 days).",
    docsUrl: "xrplink://docs/tools",
  },
  INVOICE_NOT_FOUND: {
    message: "Invoice not found",
    suggestedAction: "Check the invoice id. Other merchants' invoices are not visible.",
    docsUrl: "xrplink://docs/tools",
  },
  INVOICE_NOT_VOIDABLE: {
    message: "This invoice cannot be voided",
    suggestedAction: "Only open or partially paid invoices can be voided.",
    docsUrl: "xrplink://docs/tools",
  },
  PAYMENT_NOT_FOUND: {
    message: "Payment not found",
    suggestedAction: "Confirm the transaction hash was seen on a watched receiving address.",
    docsUrl: "xrplink://docs/tools",
  },
  PAYMENT_ALREADY_MATCHED: {
    message: "That payment is already matched to an invoice",
    suggestedAction: "Choose an unmatched payment, or inspect the existing invoice.",
    docsUrl: "xrplink://docs/tools",
  },
  ATTESTATION_NOT_SUPPORTED_FOR_RLUSD: {
    message: "Flare attestation is only available for native XRP invoice payments",
    suggestedAction: "RLUSD receipts are ledger-verified only. Attest a matched XRP payment instead.",
    docsUrl: "xrplink://docs/tools",
  },
  IDEMPOTENCY_CONFLICT: {
    message: "This Idempotency-Key was already used with a different request body",
    suggestedAction: "Reuse the same body to fetch the original invoice, or use a new Idempotency-Key.",
    docsUrl: "xrplink://docs/tools",
  },
  TAG_SPACE_EXHAUSTED: {
    message: "Could not allocate a unique destination tag",
    suggestedAction: "Retry. Tags stay reserved for 30 days after an invoice closes.",
    docsUrl: "xrplink://docs/tools",
  },
};

export function formatError(code: string, ctx?: Record<string, string>, fallbackMessage?: string): AgentError {
  const entry = catalog[code];
  if (!entry) {
    return { error: code, message: fallbackMessage || code, suggestedAction: "Retry the request or check server logs." };
  }
  const overrides = entry.context ? entry.context(ctx || {}) : {};
  return {
    error: code,
    message: entry.message,
    suggestedAction: overrides.suggestedAction || entry.suggestedAction,
    docsUrl: entry.docsUrl,
    details: ctx ? JSON.stringify(ctx) : undefined,
  };
}

export function wrapError(err: unknown, code = "INTERNAL_ERROR", ctx?: Record<string, string>): AgentError {
  const message = err instanceof Error ? err.message : String(err);
  return formatError(code, ctx, message);
}
