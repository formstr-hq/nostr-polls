import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  settings: new Map<string, Record<string, unknown>>(),
  events: [] as Array<Record<string, unknown>>,
}));

vi.mock("../app-settings", () => ({
  getAppSettings: (pubkey: string) => h.settings.get(pubkey) ?? {},
  loadAppSettings: async (pubkey: string) => h.settings.get(pubkey) ?? {},
  updateAppSettings: (pubkey: string, patch: Record<string, unknown>) => {
    h.settings.set(pubkey, { ...(h.settings.get(pubkey) ?? {}), ...patch });
  },
  clearAppSettings: (pubkey: string) => {
    h.settings.delete(pubkey);
  },
  queryAppSettingsEvents: vi.fn(async () => h.events),
}));

vi.mock("../../singletons/Signer/SignerManager", () => ({
  signerManager: {
    getSigner: vi.fn(),
  },
}));

import { signerManager } from "../../singletons/Signer/SignerManager";
import {
  clearReadState,
  getReadState,
  isMessageUnread,
  loadReadState,
  markAllRead,
  markReadThrough,
} from "../dm-read-state";

const PK = "a".repeat(64);

describe("DM read state", () => {
  beforeEach(() => {
    h.settings.clear();
    h.events.length = 0;
    vi.mocked(signerManager.getSigner).mockReset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    clearReadState(PK);
  });

  it("is one read-through timestamp stored in app settings", async () => {
    h.settings.set(PK, { dmReadAllTs: 100 });

    expect(await loadReadState(PK)).toEqual({ v: 2, readAllTs: 100 });
    expect(getReadState(PK)).toEqual({ v: 2, readAllTs: 100 });
    expect(isMessageUnread(PK, "a", 100)).toBe(false);
    expect(isMessageUnread(PK, "a", 101)).toBe(true);
  });

  it("mark-all writes only the single field", () => {
    markAllRead(PK, 200);

    expect(h.settings.get(PK)).toEqual({ dmReadAllTs: 200 });
    expect(getReadState(PK).readAllTs).toBe(200);
  });

  it("never moves the watermark backwards", () => {
    markReadThrough(PK, 200);
    markReadThrough(PK, 100);

    expect(getReadState(PK).readAllTs).toBe(200);
  });

  it("migrates the old dedicated dm-read-state event once", async () => {
    h.events.push({
      id: "old",
      kind: 30078,
      pubkey: PK,
      created_at: 10,
      tags: [["d", "dm-read-state"]],
      content: "cipher",
    });
    vi.mocked(signerManager.getSigner).mockResolvedValue({
      nip44Decrypt: vi.fn(async () =>
        JSON.stringify({
          lastSeen: { a: 50, b: 90 },
          markAllTs: 30,
        })
      ),
    } as never);

    expect(await loadReadState(PK)).toEqual({ v: 2, readAllTs: 90 });
    expect(h.settings.get(PK)).toEqual({ dmReadAllTs: 90 });
  });
});
