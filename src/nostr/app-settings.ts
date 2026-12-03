/**
 * Shared Pollerama app settings, stored as one addressable NIP-78 event:
 *
 *   kind 30078, d = "pollerama-settings", content = NIP-44 ciphertext to self
 *
 * Keeping all app-wide settings in one replaceable event means adding a setting
 * never adds another event (or another per-item map). Callers patch the object;
 * publishing is debounced and always sends the full merged object.
 */
import type { Event, EventTemplate } from "nostr-tools";
import { dataLayer } from "@formstr/local-relay";
import { signerManager } from "../singletons/Signer/SignerManager";

export const APP_SETTINGS_KIND = 30078;
export const APP_SETTINGS_D_TAG = "pollerama-settings";

export interface AppSettings {
  /** DM read-through watermark, unix seconds. See nostr/dm-read-state.ts. */
  dmReadAllTs?: number;
}

const memory = new Map<string, AppSettings>();
// Accounts whose settings event exists but could not be decrypted this session.
// Publishing would overwrite settings we never read, so hold writes until a
// later load succeeds.
const blockedPublish = new Set<string>();

type PublishState = {
  settings: AppSettings;
  dirty: boolean;
  timer: number | null;
  inflight: Promise<void> | null;
};
const publish = new Map<string, PublishState>();
const DEBOUNCE_MS = 250;

export function getAppSettings(pubkey: string): AppSettings {
  return memory.get(pubkey) ?? {};
}

/** Merge a patch into the in-memory settings and schedule a debounced publish. */
export function updateAppSettings(
  pubkey: string,
  patch: Partial<AppSettings>
): void {
  const current = getAppSettings(pubkey);
  let changed = false;
  for (const key of Object.keys(patch) as Array<keyof AppSettings>) {
    if (current[key] !== patch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return;

  const next: AppSettings = { ...current, ...patch };
  memory.set(pubkey, next);
  if (!blockedPublish.has(pubkey)) schedulePublish(pubkey, next);
}

export function clearAppSettings(pubkey: string): void {
  memory.delete(pubkey);
  blockedPublish.delete(pubkey);
  const slot = publish.get(pubkey);
  if (slot) {
    if (slot.timer !== null) window.clearTimeout(slot.timer);
    publish.delete(pubkey);
  }
}

export interface AppSettingsQueryOptions {
  localOnly?: boolean;
  timeoutMs?: number;
  settleMs?: number;
}

/**
 * Resolve settings events for one pubkey and one or more `d` tags. Cache replay
 * is always first; unless `localOnly`, the worker also fetches upstream and we
 * settle shortly after the last event or at the hard deadline.
 */
export function queryAppSettingsEvents(
  pubkey: string,
  dTags: string[],
  options: AppSettingsQueryOptions = {}
): Promise<Event[]> {
  const { localOnly = false, timeoutMs = 2500, settleMs = 400 } = options;
  const byId = new Map<string, Event>();

  return new Promise((resolve) => {
    let settled = false;
    let handle: { unobserve: () => void } | null = null;
    let finishedBeforeHandle = false;
    let quiet: ReturnType<typeof setTimeout> | null = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      if (quiet) clearTimeout(quiet);
      if (handle) handle.unobserve();
      else finishedBeforeHandle = true;
      resolve(Array.from(byId.values()));
    };

    const hard = setTimeout(finish, timeoutMs);
    handle = dataLayer.observe(
      [{ kinds: [APP_SETTINGS_KIND], authors: [pubkey], "#d": dTags }],
      {
        onEvent: (event) => {
          byId.set(event.id, event);
          if (quiet) clearTimeout(quiet);
          quiet = setTimeout(finish, settleMs);
        },
        onEose: finish,
      },
      localOnly ? { localOnly: true } : undefined
    );
    if (finishedBeforeHandle) handle.unobserve();
  });
}

function newestWithDTag(events: Event[], dTag: string): Event | null {
  let newest: Event | null = null;
  for (const event of events) {
    if (!event.tags.some((t) => t[0] === "d" && t[1] === dTag)) continue;
    if (!newest || event.created_at > newest.created_at) newest = event;
  }
  return newest;
}

async function readSettingsEvent(
  event: Event,
  pubkey: string
): Promise<AppSettings | null> {
  try {
    const signer = await signerManager.getSigner();
    const plain = await signer.nip44Decrypt!(pubkey, event.content);
    const parsed: unknown = JSON.parse(plain);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as AppSettings;
  } catch {
    return null;
  }
}

/**
 * Load the current settings event. A cache-only probe runs first so a warm
 * device starts instantly; only a cold cache asks the relays. Pass
 * `network: false` for a fast local-only read (used to start DMs immediately,
 * with the network refresh reconciled in the background).
 */
export async function loadAppSettings(
  pubkey: string,
  options: { network?: boolean } = {}
): Promise<AppSettings> {
  const { network = true } = options;
  const before = memory.get(pubkey) ?? {};

  let events = await queryAppSettingsEvents(pubkey, [APP_SETTINGS_D_TAG], {
    localOnly: true,
    timeoutMs: 300,
    settleMs: 100,
  });
  if (network && events.length === 0) {
    events = await queryAppSettingsEvents(pubkey, [APP_SETTINGS_D_TAG]);
  }

  const event = newestWithDTag(events, APP_SETTINGS_D_TAG);
  if (!event) {
    memory.set(pubkey, before);
    blockedPublish.delete(pubkey);
    return before;
  }

  const settings = await readSettingsEvent(event, pubkey);
  if (!settings) {
    // Present but unreadable: keep the account read-only for settings so a
    // later patch cannot silently clobber fields we never saw.
    memory.set(pubkey, before);
    blockedPublish.add(pubkey);
    return before;
  }

  // Never let an older event pull the read watermark backwards over a local
  // change made while the fetch was in flight.
  const merged: AppSettings = { ...settings };
  if (typeof before.dmReadAllTs === "number") {
    merged.dmReadAllTs = Math.max(
      merged.dmReadAllTs ?? 0,
      before.dmReadAllTs
    );
  }
  memory.set(pubkey, merged);
  blockedPublish.delete(pubkey);
  return merged;
}

function schedulePublish(pubkey: string, settings: AppSettings): void {
  let slot = publish.get(pubkey);
  if (!slot) {
    slot = { settings, dirty: true, timer: null, inflight: null };
    publish.set(pubkey, slot);
  }
  slot.settings = settings;
  slot.dirty = true;
  if (slot.timer !== null) window.clearTimeout(slot.timer);
  slot.timer = window.setTimeout(() => {
    slot.timer = null;
    flushPublish(pubkey, slot).catch(() => {
      // Retry once after a short backoff so a transient worker hiccup
      // (hydration race) doesn't lose a settings change.
      slot.timer = window.setTimeout(() => {
        slot.timer = null;
        slot.dirty = false;
      }, 500);
    });
  }, DEBOUNCE_MS);
}

async function flushPublish(
  pubkey: string,
  slot: PublishState
): Promise<void> {
  if (slot.inflight) {
    await slot.inflight.catch(() => undefined);
    if (!slot.dirty) return;
  }
  const settings = slot.settings;
  const promise = (async () => {
    const signer = await signerManager.getSigner();
    const cipher = await signer.nip44Encrypt!(
      pubkey,
      JSON.stringify(settings)
    );
    const template: EventTemplate = {
      kind: APP_SETTINGS_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["d", APP_SETTINGS_D_TAG]],
      content: cipher,
    };
    const signed = await signer.signEvent(template);
    await dataLayer.publishEvent(signed);
  })();
  slot.inflight = promise;
  try {
    await promise;
    slot.dirty = false;
  } finally {
    slot.inflight = null;
  }
}
