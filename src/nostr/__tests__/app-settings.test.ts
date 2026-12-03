import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@formstr/local-relay", () => ({
  dataLayer: {
    observe: vi.fn(),
    publishEvent: vi.fn(async () => ({ ok: true })),
  },
}));

vi.mock("../../singletons/Signer/SignerManager", () => ({
  signerManager: {
    getSigner: vi.fn(),
  },
}));

import type { Event } from "nostr-tools";
import { dataLayer } from "@formstr/local-relay";
import { signerManager } from "../../singletons/Signer/SignerManager";
import {
  APP_SETTINGS_D_TAG,
  clearAppSettings,
  getAppSettings,
  loadAppSettings,
  updateAppSettings,
} from "../app-settings";

const PK = "a".repeat(64);

function settingsEvent(id: string, createdAt: number): Event {
  return {
    id,
    kind: 30078,
    pubkey: PK,
    created_at: createdAt,
    tags: [["d", APP_SETTINGS_D_TAG]],
    content: `cipher-${id}`,
    sig: "sig",
  };
}

/** Make the worker's observe() replay events and EOSE synchronously. */
function mockObserve(events: Event[]) {
  vi.mocked(dataLayer.observe).mockImplementation(((
    filters: Array<{ "#d"?: string[] }>,
    handlers: { onEvent: (e: Event) => void; onEose?: () => void }
  ) => {
    const wanted = filters[0]?.["#d"] ?? [];
    for (const event of events) {
      const d = event.tags.find((t) => t[0] === "d")?.[1];
      if (d && wanted.includes(d)) handlers.onEvent(event);
    }
    handlers.onEose?.();
    return {
      id: "sub",
      update: vi.fn(),
      unobserve: vi.fn(),
    };
  }) as never);
}

describe("app settings event", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(dataLayer.observe).mockReset();
    vi.mocked(dataLayer.publishEvent).mockReset();
    vi.mocked(signerManager.getSigner).mockReset();
  });

  afterEach(() => {
    clearAppSettings(PK);
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("loads the newest pollerama-settings event", async () => {
    mockObserve([settingsEvent("old", 10), settingsEvent("new", 20)]);
    vi.mocked(signerManager.getSigner).mockResolvedValue({
      nip44Decrypt: vi.fn(async (_pk: string, cipher: string) => {
        expect(cipher).toBe("cipher-new");
        return JSON.stringify({ dmReadAllTs: 123 });
      }),
    } as never);

    await expect(loadAppSettings(PK)).resolves.toEqual({ dmReadAllTs: 123 });
    expect(getAppSettings(PK)).toEqual({ dmReadAllTs: 123 });
  });

  it("merges patches and publishes the full settings object", async () => {
    const encrypt = vi.fn(async (_pk: string, plain: string) => `enc:${plain}`);
    vi.mocked(signerManager.getSigner).mockResolvedValue({
      nip44Encrypt: encrypt,
      signEvent: vi.fn(async (template) => ({ ...template, id: "signed", sig: "sig" })),
    } as never);

    updateAppSettings(PK, { dmReadAllTs: 100 });
    updateAppSettings(PK, { dmReadAllTs: 200 } as never);
    expect(getAppSettings(PK)).toEqual({ dmReadAllTs: 200 });

    await vi.advanceTimersByTimeAsync(300);

    expect(encrypt).toHaveBeenCalledTimes(1);
    expect(encrypt.mock.calls[0][1]).toBe(JSON.stringify({ dmReadAllTs: 200 }));
    expect(dataLayer.publishEvent).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a settings event it could not decrypt", async () => {
    mockObserve([settingsEvent("new", 20)]);
    vi.mocked(signerManager.getSigner).mockResolvedValue({
      nip44Decrypt: vi.fn(async () => {
        throw new Error("signer locked");
      }),
      nip44Encrypt: vi.fn(async () => "enc"),
      signEvent: vi.fn(async (template) => ({ ...template, id: "signed", sig: "sig" })),
    } as never);

    await expect(loadAppSettings(PK)).resolves.toEqual({});
    updateAppSettings(PK, { dmReadAllTs: 200 });
    await vi.advanceTimersByTimeAsync(300);

    expect(dataLayer.publishEvent).not.toHaveBeenCalled();
  });
});
