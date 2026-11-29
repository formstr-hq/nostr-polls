import React from "react";
import { render, screen } from "@testing-library/react";
import App from "./App";
import { vi } from "vitest";

// App assumes bootstrapDataLayer() ran at boot. The smoke test renders the
// shell directly, so give the contexts a no-op data layer.
vi.mock("@formstr/local-relay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@formstr/local-relay")>();
  const fake = new Proxy(
    {
      observe: () => ({ unobserve() {} }),
      fetchReplaceable: async () => null,
      fetchById: async () => null,
      online: async () => false,
      diagnostics: async () => ({}),
    } as Record<string, unknown>,
    {
      get(target, prop) {
        if (prop in target) return target[prop as string];
        return () => {};
      },
    }
  );
  return { ...actual, dataLayer: fake, getDataLayer: () => fake };
});

vi.mock("./hooks/useMiningWorker", () => ({
  useMiningWorker: () => ({
    minePow: vi.fn(),
    isCompleted: false,
    cancelMining: vi.fn(),
    progress: { maxDifficultyAchieved: 0, numHashes: 0 },
  }),
}));

vi.mock("nostr-signer-capacitor-plugin", () => ({
  NostrSignerPlugin: {
    getInstalledSignerApps: () => Promise.resolve({ apps: [] }),
  },
}));

test("renders the Pollerama shell", async () => {
  render(<App />);
  expect(
    await screen.findByTestId("NotificationsRoundedIcon")
  ).toBeInTheDocument();
});
