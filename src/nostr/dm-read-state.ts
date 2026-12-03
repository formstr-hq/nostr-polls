/**
 * DM read state, now a field inside the shared `pollerama-settings` event
 * (kind 30078, d = "pollerama-settings", NIP-44 encrypted to self).
 *
 * The state is one account-wide read-through timestamp:
 *
 *   dmReadAllTs — every message at or before this unix-second timestamp is read
 *
 * Mark all read is O(1): advance the timestamp. There is no per-conversation
 * map, so the persisted event never grows with conversations.
 *
 * Trade-off: this is a global watermark. Reading a conversation advances the
 * same timestamp, so older messages in other conversations also become read.
 * Per-conversation unread state would require conversation-keyed state, which
 * this model deliberately avoids.
 */
import type { Event } from "nostr-tools";
import { signerManager } from "../singletons/Signer/SignerManager";
import {
  clearAppSettings,
  getAppSettings,
  loadAppSettings,
  queryAppSettingsEvents,
  updateAppSettings,
} from "./app-settings";

const STATE_VERSION = 2;
const LEGACY_D_TAG = "dm-read-state";

// Legacy plaintext keys an older build wrote; purged lazily on migration.
const LEGACY_LAST_SEEN_PREFIX = "dm_lastseen_";
const LEGACY_MARK_ALL_PREFIX = "dm_markall_";

export type ReadState = {
  v: number;
  /** Global read-through watermark, unix seconds. */
  readAllTs: number;
};

export function getReadState(pubkey: string): ReadState {
  return {
    v: STATE_VERSION,
    readAllTs: getAppSettings(pubkey).dmReadAllTs ?? 0,
  };
}

export function getReadThrough(pubkey: string): number {
  return getReadState(pubkey).readAllTs;
}

/** All timestamps are in Nostr "created_at" seconds (unix). */
export function isMessageUnread(
  pubkey: string,
  _conversationId: string,
  timestampSec: number
): boolean {
  return timestampSec > getReadThrough(pubkey);
}

/**
 * Move the single read-through watermark forward. Messages newer than
 * `timestampSec` stay unread; everything older is read globally.
 */
export function markReadThrough(pubkey: string, timestampSec: number): void {
  const ts = Math.max(0, Math.floor(timestampSec));
  if (ts <= getReadThrough(pubkey)) return;
  updateAppSettings(pubkey, { dmReadAllTs: ts });
}

/** Mark everything read through `timestampSec`. One timestamp, no history. */
export function markAllRead(pubkey: string, timestampSec: number): void {
  markReadThrough(pubkey, timestampSec);
}

/** Read + drop the old plaintext localStorage watermarks. */
function drainLegacyLocalStorage(pubkey: string): number {
  let readAllTs = 0;
  try {
    const markAllRaw = localStorage.getItem(LEGACY_MARK_ALL_PREFIX + pubkey);
    if (markAllRaw) {
      readAllTs = Math.max(readAllTs, parseInt(markAllRaw, 10) || 0);
      localStorage.removeItem(LEGACY_MARK_ALL_PREFIX + pubkey);
    }
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(LEGACY_LAST_SEEN_PREFIX)) continue;
      const ts = parseInt(localStorage.getItem(key) || "0", 10);
      readAllTs = Math.max(readAllTs, ts || 0);
      toRemove.push(key);
    }
    toRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // ignore storage hiccups
  }
  return readAllTs;
}

/** Read the old dedicated kind-30078 `dm-read-state` event, if it exists. */
async function loadLegacyEventReadThrough(
  pubkey: string,
  network: boolean
): Promise<number> {
  const events = await queryAppSettingsEvents(pubkey, [LEGACY_D_TAG], {
    localOnly: !network,
    timeoutMs: network ? 2000 : 300,
    settleMs: network ? 300 : 100,
  });

  let newest: Event | null = null;
  for (const event of events) {
    if (!newest || event.created_at > newest.created_at) newest = event;
  }
  if (!newest) return 0;

  try {
    const signer = await signerManager.getSigner();
    const plain = await signer.nip44Decrypt!(pubkey, newest.content);
    const parsed = JSON.parse(plain) as {
      readAllTs?: number;
      markAllTs?: number;
      lastSeen?: Record<string, number>;
    };
    if (typeof parsed.readAllTs === "number") {
      return Math.max(0, parsed.readAllTs);
    }
    // v1 shape: fold the latest point read anywhere into the global watermark.
    let readAllTs = parsed.markAllTs ?? 0;
    for (const ts of Object.values(parsed.lastSeen ?? {})) {
      if (typeof ts === "number" && Number.isFinite(ts)) {
        readAllTs = Math.max(readAllTs, ts);
      }
    }
    return readAllTs;
  } catch {
    return 0;
  }
}

/**
 * Hydrate the DM read watermark from the shared settings event. If settings
 * don't carry one yet, migrate the old dedicated event / localStorage keys
 * once, then write the value into `pollerama-settings`.
 */
export async function loadReadState(
  pubkey: string,
  options: { network?: boolean } = {}
): Promise<ReadState> {
  const { network = true } = options;
  const settings = await loadAppSettings(pubkey, { network });
  const stored = settings.dmReadAllTs;
  const current = typeof stored === "number" ? stored : 0;

  const localLegacy = drainLegacyLocalStorage(pubkey);
  // Only probe the old dedicated event when the settings event has no value;
  // once migrated, this stays a single settings read.
  const legacy =
    typeof stored === "number"
      ? localLegacy
      : Math.max(
          localLegacy,
          await loadLegacyEventReadThrough(pubkey, network)
        );

  if (legacy > current) {
    updateAppSettings(pubkey, { dmReadAllTs: legacy });
    return { v: STATE_VERSION, readAllTs: legacy };
  }
  return { v: STATE_VERSION, readAllTs: current };
}

export function clearReadState(pubkey: string): void {
  clearAppSettings(pubkey);
}
