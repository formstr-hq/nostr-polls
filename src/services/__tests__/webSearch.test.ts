import { afterEach, describe, expect, it, vi } from "vitest";
import { searchWeb } from "../webSearch";

const jsonResponse = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    url: "",
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(body),
  }) as unknown as Response;

describe("webSearch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("combines Wikipedia and DuckDuckGo results and dedupes URLs", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (String(url).includes("wikipedia.org")) {
          return jsonResponse({
            query: {
              search: [
                {
                  title: "Bitcoin in El Salvador",
                  snippet: "El Salvador adopted bitcoin as legal tender.",
                },
              ],
            },
          });
        }
        if (String(url).includes("duckduckgo.com")) {
          return jsonResponse({
            AbstractText: "",
            AbstractURL: "",
            Results: [
              {
                Text: "Bitcoin Law",
                FirstURL: "https://en.wikipedia.org/wiki/Bitcoin_Law",
              },
            ],
            RelatedTopics: [],
          });
        }
        throw new Error("unexpected fetch");
      })
    );

    const results = await searchWeb("client-side search test query");

    expect(results.map((result) => result.url)).toEqual([
      "https://en.wikipedia.org/wiki/Bitcoin_in_El_Salvador",
      "https://en.wikipedia.org/wiki/Bitcoin_Law",
    ]);
    expect(results[0].snippet).toContain("legal tender");
  });
});
