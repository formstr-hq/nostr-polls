import { describe, expect, it } from "vitest";
import { isReadableLink } from "../links";

describe("isReadableLink", () => {
  it("allows article-like pages", () => {
    expect(isReadableLink("https://example.com/article")).toBe(true);
    expect(isReadableLink("https://example.com/2026/12/post.html")).toBe(true);
    expect(isReadableLink("https://example.com/")).toBe(true);
  });

  it("rejects static media and binary files", () => {
    for (const url of [
      "https://example.com/clip.mp4",
      "https://example.com/audio.mp3",
      "https://example.com/photo.JPG",
      "https://example.com/poster.png",
      "https://example.com/paper.pdf",
      "https://example.com/build.zip",
      "https://example.com/app.apk",
    ]) {
      expect(isReadableLink(url)).toBe(false);
    }
  });

  it("rejects non-http links and malformed URLs", () => {
    expect(isReadableLink("mailto:test@example.com")).toBe(false);
    expect(isReadableLink("not a url")).toBe(false);
  });
});
