export type InvoiceStatus = "open" | "partially_paid" | "paid" | "overpaid" | "expired" | "void";
export type InvoiceCurrency = "XRP" | "RLUSD";
export type InvoiceNetwork = "mainnet" | "testnet";
export type InvoiceCreatedVia = "api" | "mcp" | "dashboard";
export type PaymentMatchType = "tag" | "manual" | "unmatched";
export type UnmatchedReason =
  | "no_tag"
  | "unknown_tag"
  | "wrong_currency"
  | "wrong_issuer"
  | "invoice_void"
  | "after_tag_release"
  | "zero_amount";

export type InvoiceEventType =
  | "invoice.created"
  | "invoice.partially_paid"
  | "invoice.paid"
  | "invoice.overpaid"
  | "invoice.expired"
  | "invoice.late_payment"
  | "invoice.voided"
  | "invoice.payment_attached"
  | "webhook.test";

export interface ReceivingAddress {
  address: string;
  network: InvoiceNetwork;
  label?: string;
  rlusdTrustline: boolean;
  requireDestTag: boolean;
  watchFromLedger: number;
  lastScannedLedger: number;
  lastScannedHash?: string;
  addedAt: string;
}

export interface InvoiceAccount {
  ownerId: string;
  displayName?: string;
  addresses: ReceivingAddress[];
  webhookUrl?: string;
  webhookSecret?: string;
  webhookSecretPrev?: string;
  webhookSecretPrevExpiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Invoice {
  id: string;
  publicId: string;
  ownerId: string;
  network: InvoiceNetwork;
  receivingAddress: string;
  destinationTag: number;
  currency: InvoiceCurrency;
  issuer: string | null;
  amount: string;
  amountDrops: string | null;
  description?: string;
  customerRef?: string;
  metadata?: Record<string, string>;
  status: InvoiceStatus;
  receivedAmount: string;
  overpaidAmount: string;
  hasLatePayment: boolean;
  expiresAt: string;
  paidAt?: string;
  voidedAt?: string;
  createdAt: string;
  updatedAt: string;
  createdVia: InvoiceCreatedVia;
  idempotencyKey?: string;
  idempotencyBodyHash?: string;
}

export interface InvoicePayment {
  id: string;
  network: InvoiceNetwork;
  txHash: string;
  ledgerIndex: number;
  closeTime: string;
  fromAddress: string;
  toAddress: string;
  destinationTag: number | null;
  currency: string;
  issuer: string | null;
  deliveredAmount: string;
  partialPaymentFlag: boolean;
  invoiceId: string | null;
  matchType: PaymentMatchType;
  unmatchedReason?: UnmatchedReason;
  late: boolean;
  attestationId?: string;
  recordedAt: string;
}

export interface InvoiceEvent {
  id: string;
  ownerId: string;
  invoiceId: string;
  type: InvoiceEventType;
  previousStatus: InvoiceStatus | null;
  status: InvoiceStatus;
  paymentTxHash?: string;
  createdAt: string;
}

export interface InvoiceWebhookDelivery {
  id: string;
  eventId: string;
  ownerId: string;
  url: string;
  attempts: number;
  nextAttemptAt: string;
  status: "pending" | "delivered" | "failed";
  lastStatusCode?: number;
  lastError?: string;
  deliveredAt?: string;
}

export interface InvoicePublicPayment {
  txHash: string;
  deliveredAmount: string;
  currency: string;
  issuer?: string | null;
  fromAddress: string;
  closeTime: string;
  late: boolean;
  explorerUrl: string;
  attestationId?: string;
}

export interface InvoiceResponse {
  id: string;
  status: InvoiceStatus;
  network: InvoiceNetwork;
  currency: InvoiceCurrency;
  issuer: string | null;
  amount: string;
  receivedAmount: string;
  remainingAmount: string;
  overpaidAmount: string;
  receivingAddress: string;
  destinationTag: number;
  paymentUrl: string;
  receiptUrl: string;
  expiresAt: string;
  hasLatePayment: boolean;
  customerRef?: string;
  description?: string;
  metadata?: Record<string, string>;
  payments: InvoicePublicPayment[];
  createdAt: string;
  paidAt?: string;
  publicId: string;
}

export const TAG_MIN = 1;
export const TAG_MAX = 4_294_967_295;
export const LSF_REQUIRE_DEST_TAG = 0x00020000;
