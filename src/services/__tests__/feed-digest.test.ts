import { vi } from "vitest";
vi.mock("../routstr", () => ({ chat: vi.fn() }));

import { chat } from "../routstr";
import { summarizeFeed, type DigestEntry } from "../feed-digest";

const mockChat = vi.mocked(chat);

function entry(index: number, content: string): DigestEntry {
  return {
    index,
    id: `${index}`.padStart(64, "0"),
    kind: 1,
    author: `Author ${index}`,
    authorPubkey: `${index}`.padStart(64, "0"),
    createdAt: Math.floor(Date.now() / 1000) - 60,
    content,
  };
}

describe("summarizeFeed", () => {
  beforeEach(() => {
    mockChat.mockReset();
  });

  it("parses a structured digest and drops invalid refs", async () => {
    mockChat.mockResolvedValue(
      JSON.stringify({
        headline: "A quiet day with one good argument",
        overview: "Two themes and a poll.",
        themes: [
          { title: "Relays", summary: "People argued about relay limits.", refs: [1, 99, 2] },
        ],
        polls: [
          { question: "Best client?", options: ["A", "B"], summary: "A is winning.", refs: [2] },
        ],
        quiet: "Someone posted a cat.",
        voices: [{ name: "Alice", note: "Kept the thread civil.", refs: [1] }],
      }),
    );

    const result = await summarizeFeed({
      model: "test-model",
      entries: [entry(1, "first"), entry(2, "second")],
    });

    expect(result.success).toBe(true);
    expect(result.data?.headline).toBe("A quiet day with one good argument");
    expect(result.data?.themes[0].refs).toEqual([1, 2]);
    expect(result.data?.polls[0].options).toEqual(["A", "B"]);
  });

  it("falls back to readable text when the model ignores JSON", async () => {
    mockChat.mockResolvedValue("The feed was mostly relay talk and a chess game.");

    const result = await summarizeFeed({
      model: "test-model",
      entries: [entry(1, "relay talk")],
    });

    expect(result.success).toBe(true);
    expect(result.data?.overview).toContain("relay talk");
    expect(result.data?.themes).toEqual([]);
  });

  it("refuses empty input and missing model", async () => {
    await expect(
      summarizeFeed({ model: "", entries: [entry(1, "x")] }),
    ).resolves.toEqual({
      success: false,
      error: "Choose an AI model in Settings first",
    });
    await expect(
      summarizeFeed({ model: "test-model", entries: [] }),
    ).resolves.toEqual({
      success: false,
      error: "There are no posts to summarise",
    });
  });
});
