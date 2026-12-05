import { Event } from "nostr-tools";
import { blake2b } from "@noble/hashes/blake2.js";
import { dataLayer } from "@formstr/local-relay";
import { collectOnce } from "../dataLayer/collect";

// ── NIP-A3: payto: Payment Targets ─────────────────────────────────────────────
// Payment targets live in a replaceable kind 10133 event as tags:
//   ["payto", "<type>", "<address>"]
// e.g. ["payto", "monero", "4..."]

export const PAYTO_EVENT_KIND = 10133;

/** Payment target types commonly used (per NIP-A3), always lowercase. */
export const PAYTO_TYPES = [
  "bip352",
  "bip353",
  "bitcoin",
  "cashme",
  "ethereum",
  "lightning",
  "litecoin",
  "monero",
  "nano",
  "paypal",
  "revolut",
  "solana",
  "venmo",
  "zcash",
] as const;

export type PaytoType = (typeof PAYTO_TYPES)[number];

export type PaytoTarget = {
  type: string;
  address: string;
};

/** Extract all payto targets from a kind 10133 event's tags. */
export function getPaytoTargets(event: Event): PaytoTarget[] {
  const targets: PaytoTarget[] = [];
  for (const tag of event.tags) {
    if (
      tag[0] === "payto" &&
      typeof tag[1] === "string" &&
      tag[1] &&
      typeof tag[2] === "string" &&
      tag[2]
    ) {
      targets.push({ type: tag[1].toLowerCase(), address: tag[2] });
    }
  }
  return targets;
}

/** Get the first payto target of the given type from an event (or null). */
export function getPaytoTarget(event: Event, type: string): PaytoTarget | null {
  const lowered = type.toLowerCase();
  return getPaytoTargets(event).find((t) => t.type === lowered) || null;
}

/** Build payto tags for a kind 10133 event from the given targets. */
export function buildPaytoTags(targets: PaytoTarget[]): string[][] {
  return targets
    .filter((t) => t.type && t.address)
    .map((t) => ["payto", t.type.toLowerCase(), t.address]);
}

/**
 * Fetch a pubkey's kind 10133 payto targets event (replaceable).
 *
 * The worker routes author-scoped reads via the outbox model: it reads the
 * author's NIP-65 list (kind 10002) from ITS cache and queries their write
 * relays — but nothing ever fetches other authors' 10002s (enrichment only
 * covers kind 0). For authors whose relay list isn't cached, the 10133 read
 * silently falls back to the user's own relays and misses the event.
 *
 * So: first warm the author's kind 10002 over the network (declared via a
 * short-lived interest; collectOnce resolves on stream-quiet), THEN fetch the
 * 10133. Results are memoized per pubkey so this happens once per author.
 * Callers that need a fresh read (profile editor) pass forceRefetch to retry.
 *
 * The warm step is skipped for the user's OWN pubkey, and a self miss falls
 * back to an AUTHOR-LESS read: the worker routes author-less filters to the
 * user's own relays, where self-published events actually landed (publish
 * targets are write ∪ user relays, and write relays may have rejected the
 * publish — an outright rejection creates no retry debt). Author-scoped reads
 * for self would instead be pinned to the NIP-65 write relays only and miss.
 */
const paytoEventCache = new Map<string, Event | null>();
const paytoEventCacheAt = new Map<string, number>();
const paytoEventInflight = new Map<string, Promise<Event | null>>();
// Pubkeys we've already network-probed — a miss won't retry until restart.
const paytoProbed = new Set<string>();
// The signed-in user's pubkey, registered by UserProvider at session start.
let ownPubkey: string | null = null;
/** How long a memoized miss blocks re-probing (a republish should show up). */
const MISS_TTL_MS = 30_000;

export function registerPaytoOwnPubkey(pubkey: string | null): void {
  ownPubkey = pubkey;
}

async function warmAuthorRelayList(pubkey: string): Promise<void> {
  if (pubkey === ownPubkey) return; // self-read races both legs instead
  try {
    await collectOnce([{ kinds: [10002], authors: [pubkey], limit: 1 }], {
      timeoutMs: 4000,
      quietMs: 600,
    });
  } catch {
    // best-effort: fall back to the user's own relays for the 10133 read
  }
}

/**
 * Self path: the author-scoped leg (outbox-routed to NIP-65 write relays) and
 * the author-less leg (routed to our own relays) race CONCURRENTLY. Serial
 * fallback gave the first leg the full timeout budget; on a cold socket both
 * legs can miss individually while together they'd win — and a first-open
 * miss made the editor look broken until a second open (store replay).
 */
function fetchSelfPaytoEvent(pubkey: string): Promise<Event | null> {
  const scoped = collectOnce(
    [{ kinds: [PAYTO_EVENT_KIND], authors: [pubkey], limit: 1 }],
    { timeoutMs: 6000, quietMs: 700 }
  )
    .then((evts) => evts[0] ?? null)
    .catch(() => null);
  const authorless = collectOnce(
    [{ kinds: [PAYTO_EVENT_KIND], limit: 1 }],
    { timeoutMs: 6000, quietMs: 700 }
  )
    .then((evts) => evts.find((e) => e.pubkey === pubkey) ?? null)
    .catch(() => null);
  return Promise.all([scoped, authorless]).then(([a, b]) => a ?? b ?? null);
}

export async function fetchPaytoEvent(
  pubkey: string,
  options?: { forceRefetch?: boolean }
): Promise<Event | null> {
  const forceRefetch = options?.forceRefetch ?? false;
  const cached = paytoEventCache.get(pubkey) ?? null;
  if (forceRefetch) {
    // Only a memoized MISS (or no entry) needs dropping so the editor retries.
    // A positive hit stays authoritative: discarding it here meant a good
    // value seeded by the zap path could be lost to a failed refresh, making
    // the first editor open show empty until a second open re-read the store.
    if (!cached) {
      paytoEventCache.delete(pubkey);
      paytoEventCacheAt.delete(pubkey);
      paytoProbed.delete(pubkey);
    }
  } else if (paytoEventCache.has(pubkey)) {
    // Memoized misses expire so a republish becomes visible; hits stick.
    const cachedAt = paytoEventCacheAt.get(pubkey) ?? 0;
    const isMiss = cached === null;
    if (!isMiss || Date.now() - cachedAt < MISS_TTL_MS) {
      return cached;
    }
    paytoEventCache.delete(pubkey);
    paytoEventCacheAt.delete(pubkey);
    paytoProbed.delete(pubkey);
  }
  if (!forceRefetch && paytoEventInflight.has(pubkey)) {
    return paytoEventInflight.get(pubkey)!;
  }
  const promise = (async () => {
    try {
      // Cache-only probe first: if the author's relay list or 10133 is already
      // in the store, the worker can route the 10133 read immediately.
      let event = await dataLayer.fetchReplaceable(PAYTO_EVENT_KIND, pubkey);
      if (!event && !paytoProbed.has(pubkey)) {
        paytoProbed.add(pubkey);
        event =
          pubkey === ownPubkey
            ? await fetchSelfPaytoEvent(pubkey)
            : await (async () => {
                await warmAuthorRelayList(pubkey);
                const [fetched] = await collectOnce(
                  [{ kinds: [PAYTO_EVENT_KIND], authors: [pubkey], limit: 1 }],
                  { timeoutMs: 5000, quietMs: 700 }
                );
                return fetched || null;
              })();
      }
      // A failed refresh must never lose an already-known target.
      if (!event && cached) event = cached;
      paytoEventCache.set(pubkey, event);
      paytoEventCacheAt.set(pubkey, Date.now());
      return event;
    } catch {
      if (cached) {
        paytoEventCache.set(pubkey, cached);
        paytoEventCacheAt.set(pubkey, Date.now());
        return cached;
      }
      paytoEventCache.set(pubkey, null);
      paytoEventCacheAt.set(pubkey, Date.now());
      return null;
    } finally {
      paytoEventInflight.delete(pubkey);
    }
  })();
  paytoEventInflight.set(pubkey, promise);
  return promise;
}

/**
 * Cache-buster for the fetch memo — after publishing a new 10133 the caller
 * can seed the cache with the signed event (or clear it) so the next read
 * reflects the update immediately.
 */
export function invalidatePaytoCache(pubkey: string, event?: Event | null) {
  if (event === undefined) {
    paytoEventCache.delete(pubkey);
    paytoEventCacheAt.delete(pubkey);
  } else {
    paytoEventCache.set(pubkey, event);
    paytoEventCacheAt.set(pubkey, Date.now());
  }
}

/** Fetch a pubkey's payto targets, or an empty array when none published. */
export async function fetchPaytoTargets(pubkey: string): Promise<PaytoTarget[]> {
  const event = await fetchPaytoEvent(pubkey);
  return event ? getPaytoTargets(event) : [];
}

/** Fetch a pubkey's payto target of a specific type (or null). */
export async function fetchPaytoTarget(
  pubkey: string,
  type: string
): Promise<PaytoTarget | null> {
  const event = await fetchPaytoEvent(pubkey);
  return event ? getPaytoTarget(event, type) : null;
}

/**
 * Basic validation for on-chain Monero addresses (mainnet/stagenet/testnet,
 * primary and integrated). No length/prefix guarantee is made for other types.
 */
export function isValidMoneroAddress(address: string): boolean {
  return /^[0-9A-Za-z]{90,130}$/.test(address);
}

/** Standard Monero address prefixes for stricter validation. */
const MONERO_PREFIXES = ["4", "8", "B", "A", "5", "7", "9", "F", "2", "3", "6"];

export function isValidMoneroAddressStrict(address: string): boolean {
  return (
    isValidMoneroAddress(address) && MONERO_PREFIXES.includes(address[0])
  );
}

/** Monero payment URI: monero:<address>[?tx_amount=<amount>] */
export function buildMoneroUri(address: string, amountXmr?: number): string {
  let uri = `monero:${address}`;
  if (amountXmr && amountXmr > 0) {
    uri += `?tx_amount=${amountXmr}`;
  }
  return uri;
}

/** Nano's base32 alphabet (no 0, 2, l or v). */
const NANO_ALPHABET = "13456789abcdefghijkmnopqrstuwxyz";
const NANO_ADDRESS_RE = /^(?:nano|xrb)_([13][13456789abcdefghijkmnopqrstuwxyz]{59})$/;

/**
 * Decode Nano base32 into `byteLength` bytes. Any leading bits beyond
 * byteLength * 8 are padding (NANO_ADDRESS_RE already forces them to zero
 * for the 52-character public key part).
 */
function nanoBase32ToBytes(chars: string, byteLength: number): Uint8Array {
  const out = new Uint8Array(byteLength);
  let skip = chars.length * 5 - byteLength * 8;
  let value = 0;
  let bits = 0;
  let index = 0;
  for (const c of chars) {
    const v = NANO_ALPHABET.indexOf(c);
    for (let b = 4; b >= 0; b--) {
      if (skip > 0) {
        skip--;
        continue;
      }
      value = (value << 1) | ((v >> b) & 1);
      bits++;
      if (bits === 8) {
        out[index++] = value;
        value = 0;
        bits = 0;
      }
    }
  }
  return out;
}

/**
 * Validate a Nano account address (nano_ or legacy xrb_ prefix), including
 * its 40-bit checksum: the last 8 characters must be the byte-reversed
 * 5-byte BLAKE2b digest of the 32-byte public key. A single mistyped
 * character fails here instead of producing a payable QR code.
 */
export function isValidNanoAddress(address: string): boolean {
  const match = NANO_ADDRESS_RE.exec(address);
  if (!match) return false;
  const body = match[1];
  const publicKey = nanoBase32ToBytes(body.slice(0, 52), 32);
  const checksum = nanoBase32ToBytes(body.slice(52), 5);
  const digest = blake2b(publicKey, { dkLen: 5 }).reverse();
  return digest.every((byte, i) => byte === checksum[i]);
}

/**
 * Nano payment URI: nano:<address>[?amount=<raw>]. The amount, when given,
 * is in raw (1 XNO = 10^30 raw) as a whole number, never a float.
 */
export function buildNanoUri(address: string, amountRaw?: bigint): string {
  let uri = `nano:${address}`;
  if (amountRaw !== undefined && amountRaw > 0n) {
    uri += `?amount=${amountRaw.toString()}`;
  }
  return uri;
}