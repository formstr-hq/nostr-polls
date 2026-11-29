import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  bytesToHex,
  bytesToUtf8,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from "@noble/ciphers/utils.js";

const KEY_BYTES = 32;
const NONCE_BYTES = 24;
const KEY_STORAGE_PREFIX = "pollerama:chess-key:";

/** A 32-byte hex key. It lives in the invite link fragment, never in a relay
 *  event (except in a rated result, where deliberate disclosure is the point). */
export function generateGameKey(): string {
  return bytesToHex(randomBytes(KEY_BYTES));
}

function parseKey(key: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(key)) throw new Error("Invalid chess game key");
  return hexToBytes(key);
}

export function encryptGameText(key: string, text: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = xchacha20poly1305(parseKey(key), nonce).encrypt(
    utf8ToBytes(text)
  );
  return `${bytesToHex(nonce)}.${bytesToHex(cipher)}`;
}

export function decryptGameText(key: string, payload: string): string {
  const [nonceHex, cipherHex] = payload.split(".");
  if (!nonceHex || !cipherHex) throw new Error("Malformed encrypted game payload");
  const nonce = hexToBytes(nonceHex);
  if (nonce.length !== NONCE_BYTES) throw new Error("Malformed encrypted game nonce");
  const plain = xchacha20poly1305(parseKey(key), nonce).decrypt(
    hexToBytes(cipherHex)
  );
  return bytesToUtf8(plain);
}

/** Parses `#k=<hex>` (also `#key=<hex>`) from a URL hash. */
export function gameKeyFromHash(hash: string): string | null {
  const raw = hash.replace(/^#/, "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const key = params.get("k") ?? params.get("key");
  return key && /^[0-9a-f]{64}$/i.test(key) ? key.toLowerCase() : null;
}

export function saveChessGameKey(gameId: string, key: string): void {
  try {
    localStorage.setItem(`${KEY_STORAGE_PREFIX}${gameId}`, key);
  } catch {
    // best-effort; the link still carries the key
  }
}

export function loadChessGameKey(gameId: string): string | null {
  try {
    return localStorage.getItem(`${KEY_STORAGE_PREFIX}${gameId}`);
  } catch {
    return null;
  }
}
