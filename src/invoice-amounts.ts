/** Fixed-point invoice amounts. Never use IEEE floats for comparison. */

export const AMOUNT_SCALE = 16;
const FACTOR = 10n ** BigInt(AMOUNT_SCALE);
const XRP_DROP_FACTOR = 10n ** BigInt(AMOUNT_SCALE - 6);
export const INVOICE_MAX_DECIMALS = 6;

export class AmountError extends Error {
  constructor(message = "INVALID_AMOUNT") {
    super(message);
    this.name = "AmountError";
  }
}

export function parseToScaled(value: string): bigint {
  const s = String(value ?? "").trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new AmountError();
  const neg = s.startsWith("-");
  const raw = neg ? s.slice(1) : s;
  const [w, f = ""] = raw.split(".");
  if (w.length > 1 && w.startsWith("0")) throw new AmountError();
  let frac = f;
  let roundUp = false;
  if (frac.length > AMOUNT_SCALE) {
    if (/[1-9]/.test(frac.slice(AMOUNT_SCALE))) roundUp = true;
    frac = frac.slice(0, AMOUNT_SCALE);
  }
  const n = BigInt(w) * FACTOR + BigInt(frac.padEnd(AMOUNT_SCALE, "0")) + (roundUp ? 1n : 0n);
  return neg ? -n : n;
}

export function formatScaled(n: bigint): string {
  const neg = n < 0n;
  const abs = neg ? -n : n;
  const w = abs / FACTOR;
  const f = (abs % FACTOR).toString().padStart(AMOUNT_SCALE, "0").replace(/0+$/, "");
  const body = f ? `${w}.${f}` : w.toString();
  return neg ? `-${body}` : body;
}

export function decimalPlaces(value: string): number {
  const f = String(value).trim().split(".")[1] || "";
  return f.length;
}

export function parseInvoiceAmount(value: string): bigint {
  const s = String(value ?? "").trim();
  if (decimalPlaces(s) > INVOICE_MAX_DECIMALS) throw new AmountError();
  const n = parseToScaled(s);
  if (n <= 0n) throw new AmountError();
  return n;
}

export function dropsToScaled(drops: string): bigint {
  if (typeof drops !== "string" || !/^\d+$/.test(drops)) throw new AmountError();
  return BigInt(drops) * XRP_DROP_FACTOR;
}

export function scaledToDrops(n: bigint): string {
  if (n < 0n) throw new AmountError();
  return (n / XRP_DROP_FACTOR).toString();
}

export function minXrpScaled(): bigint {
  return dropsToScaled("1");
}

export function addScaled(a: bigint, b: bigint): bigint {
  return a + b;
}

export function remainingScaled(amount: bigint, received: bigint): bigint {
  return received >= amount ? 0n : amount - received;
}
