import { afterEach, describe, expect, it, vi } from "vitest";
import { readLink } from "../linkReader";

const page = (title: string, body: string, links = "") =>
  `<!doctype html><html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>${body}</p>${links}</article></body></html>`;

const response = (body: string, contentType = "text/html") =>
  ({
    ok: true,
    status: 200,
    url: "",
    headers: { get: () => contentType },
    text: async () => body,
  }) as unknown as Response;

describe("linkReader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extracts the article title and readable text", async () => {
    const body = "A long enough article body. ".repeat(20);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        response(
          page(
            "Test article",
            body,
            '<a href="/second">A second article page</a>'
          )
        )
      )
    );

    const result = await readLink("https://example.test/post", { follow: false });

    expect(result.title).toBe("Test article");
    expect(result.text).toContain("A long enough article body.");
    expect(result.pages).toHaveLength(1);
    expect(result.links.some((link) => link.url === "https://example.test/second")).toBe(
      true
    );
  });

  it("follows same-site content links when asked", async () => {
    const body = "A long enough article body. ".repeat(20);
    const fetchMock = vi.fn(async (url: string) =>
      String(url).endsWith("/second")
        ? response(page("Second page", body))
        : response(
            page(
              "First page",
              body,
              '<a href="/second">A second article page</a>'
            )
          )
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await readLink("https://example.test/first", { follow: true });

    expect(result.pages.map((item) => item.title)).toEqual([
      "First page",
      "Second page",
    ]);
  });

  it("reports cross-origin blocking honestly instead of using a proxy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );

    await expect(
      readLink("https://blocked.example/page", { follow: false })
    ).rejects.toThrow(/blocks reading/i);
  });

  it("does not fetch static media or binary files", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      readLink("https://example.test/clip.mp4", { follow: false })
    ).rejects.toThrow(/media or binary/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
