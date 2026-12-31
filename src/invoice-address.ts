import { createHash } from "crypto";

/** Ripple base58 alphabet (same 58 characters as Bitcoin, different order). */
const RIPPLE_ALPHABET = "rpshnaf39wBUDNEGHJKLM4PQRST7VWXYZ2bcdeCg65jkm8oFqi1tuvAxyz";

function sha256(buf: Buffer): Buffer {
  return createHash("sha256").update(buf).digest();
}

function decodeRippleBase58(str: string): Buffer | null {
  const bytes: number[] = [0];
  for (const ch of str) {
    const val = RIPPLE_ALPHABET.indexOf(ch);
    if (val < 0) return null;
    let carry = val;
    for (let i = 0; i < bytes.length; i++) {
      carry += bytes[i] * 58;
      bytes[i] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  for (const ch of str) {
    if (ch !== RIPPLE_ALPHABET[0]) break;
    bytes.push(0);
  }
  return Buffer.from(bytes.reverse());
}

/** Family seed (`s...`), hex secp256k1, or ED25519 seed/key material. Never stored. */
export function looksLikeSecret(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  if (s.startsWith("s")) return true;
  if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(s)) return true;
  if (/^(?:ED|ed)[0-9a-fA-F]{64}$/.test(s)) return true;
  return false;
}

export function isXAddress(value: string): boolean {
  return /^[XT][1-9A-HJ-NP-Za-km-z]{20,}$/.test(value.trim());
}

export function validateClassicAddress(
  address: string
): { ok: true; address: string } | { ok: false; code: "INVALID_ADDRESS" } {
  if (typeof address !== "string") return { ok: false, code: "INVALID_ADDRESS" };
  const s = address.trim();
  if (!s) return { ok: false, code: "INVALID_ADDRESS" };
  if (looksLikeSecret(s) || isXAddress(s)) return { ok: false, code: "INVALID_ADDRESS" };
  if (!/^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(s)) return { ok: false, code: "INVALID_ADDRESS" };
  const decoded = decodeRippleBase58(s);
  if (!decoded || decoded.length !== 25) return { ok: false, code: "INVALID_ADDRESS" };
  const payload = decoded.subarray(0, 21);
  const checksum = decoded.subarray(21);
  const expected = sha256(sha256(payload)).subarray(0, 4);
  if (!checksum.equals(expected)) return { ok: false, code: "INVALID_ADDRESS" };
  if (payload[0] !== 0x00) return { ok: false, code: "INVALID_ADDRESS" };
  return { ok: true, address: s };
}
