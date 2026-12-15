/**
 * ==============================================================================
 * NETFITS — CRYPTOGRAPHIC PASSWORD MODULE (PBKDF2-SHA256 / Web Crypto API)
 * ==============================================================================
 * Compatível nativamente com Cloudflare Workers e Node.js 20+ (sem dependências externas).
 * Formato armazenado no D1: `pbkdf2_sha256$<iterations>$<saltHex>$<hashHex>`
 */

const PBKDF2_PREFIX = "pbkdf2_sha256";
const DEFAULT_ITERATIONS = 100_000;
const SALT_BYTES = 16;
const HASH_BITS = 256;

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const arr = new Uint8Array(hex.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return arr;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  return timingSafeEqualBytes(aBytes, bBytes);
}

export function isPbkdf2Hash(stored?: string | null): boolean {
  if (!stored || typeof stored !== "string") return false;
  return stored.startsWith(`${PBKDF2_PREFIX}$`);
}

async function derivePbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: salt as unknown as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    keyMaterial,
    HASH_BITS
  );
  return new Uint8Array(derivedBits);
}

export async function hashPassword(plainPassword: string, iterations = DEFAULT_ITERATIONS): Promise<string> {
  const salt = new Uint8Array(SALT_BYTES);
  crypto.getRandomValues(salt);
  const hashBytes = await derivePbkdf2(plainPassword, salt, iterations);
  return `${PBKDF2_PREFIX}$${iterations}$${bytesToHex(salt)}$${bytesToHex(hashBytes)}`;
}

export async function verifyPassword(
  plainPassword: string,
  storedValue?: string | null
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  if (!plainPassword || !storedValue || typeof storedValue !== "string") {
    return { valid: false, needsUpgrade: false };
  }

  if (isPbkdf2Hash(storedValue)) {
    const parts = storedValue.split("$");
    if (parts.length !== 4) {
      return { valid: false, needsUpgrade: false };
    }
    const iterations = Number(parts[1]);
    const salt = hexToBytes(parts[2]);
    const expectedHash = hexToBytes(parts[3]);
    if (!Number.isFinite(iterations) || iterations < 10_000 || !salt || !expectedHash) {
      return { valid: false, needsUpgrade: false };
    }
    const derived = await derivePbkdf2(plainPassword, salt, iterations);
    const valid = timingSafeEqualBytes(derived, expectedHash);
    return { valid, needsUpgrade: valid && iterations < DEFAULT_ITERATIONS };
  }

  // Compatibilidade estrita case-sensitive para contas legadas antes da migração para PBKDF2
  const validLegacy = timingSafeEqualStrings(plainPassword, storedValue);
  return { valid: validLegacy, needsUpgrade: validLegacy };
}
