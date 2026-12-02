import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { vi } from "vitest";

const navigate = vi.fn();
vi.mock("react-router-dom", () => ({
  useNavigate: () => navigate,
}));

vi.mock("../../hooks/useUserContext", () => ({
  useUserContext: () => ({
    user: {
      pubkey: "b".repeat(64),
      follows: ["c".repeat(64)],
    },
    requestLogin: vi.fn(),
  }),
}));

vi.mock("../../hooks/useAppContext", () => ({
  useAppContext: () => ({
    aiSettings: { model: "test-model" },
    profiles: new Map(),
    fetchUserProfileThrottled: vi.fn(),
  }),
}));

vi.mock("../../dataLayer/hooks", () => ({
  useEvents: () => ({
    items: [
      {
        id: "a".repeat(64),
        pubkey: "c".repeat(64),
        created_at: Math.floor(Date.now() / 1000) - 3600,
        kind: 1,
        tags: [],
        content: "Hello from the feed",
        sig: "s".repeat(128),
      },
    ],
    loading: false,
    newCount: 0,
    showNew: vi.fn(),
  }),
}));

vi.mock("../../services/feed-digest", async () => {
  const actual = await vi.importActual<typeof import("../../services/feed-digest")>(
    "../../services/feed-digest",
  );
  return {
    ...actual,
    summarizeFeed: vi.fn(),
  };
});

import { summarizeFeed } from "../../services/feed-digest";
import DigestFeed from "./DigestFeed";

const mockSummarizeFeed = vi.mocked(summarizeFeed);

describe("DigestFeed", () => {
  beforeEach(() => {
    mockSummarizeFeed.mockResolvedValue({
      success: true,
      data: {
        headline: "A good day on the feed",
        overview: "One note, one thought.",
        themes: [
          { title: "A theme", summary: "Something happened.", refs: [1] },
        ],
        polls: [],
        quiet: null,
        voices: [],
      },
    });
  });

  it("renders the 24h digest after generating", async () => {
    render(<DigestFeed />);

    expect(screen.getByText("My Feed, last 24 hours")).toBeInTheDocument();
    expect(screen.getByText("1 posts")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Summarise 24 hours/i }));

    await waitFor(() =>
      expect(screen.getByText("A good day on the feed")).toBeInTheDocument(),
    );
    expect(screen.getByText("A theme")).toBeInTheDocument();
    expect(screen.getByText("Something happened.")).toBeInTheDocument();
  });
});
