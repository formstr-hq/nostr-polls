/**
 * Client-side link reader for the AI "what's in this link?" feature.
 *
 * No Pollerama server is involved. The Android app fetches pages with
 * CapacitorHttp (outside the WebView, so CORS does not apply). The web build
 * uses fetch directly; pages that block cross-origin reads fail honestly rather
 * than being sent through a third-party proxy.
 *
 * The reader extracts article text and same-site links and follows a few of
 * those links, so an article split across pages can still be summarised.
 */
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "../utils/platform";
import { isReadableLink } from "../utils/links";

const FETCH_TIMEOUT_MS = 12_000;
const MAX_TEXT_PER_PAGE = 9000;
const MAX_FOLLOW_PAGES = 3;
const CACHE_TTL_MS = 15 * 60 * 1000;
const CACHE_MAX = 200;

export interface ReadLinkPage {
  url: string;
  title: string;
  text: string;
}

export interface ReadLinkResult {
  url: string;
  title: string;
  text: string;
  links: Array<{ url: string; text: string; internal: boolean }>;
  pages: ReadLinkPage[];
}

interface FetchedPage {
  url: string;
  title: string;
  text: string;
  links: Array<{ url: string; text: string; internal: boolean }>;
}

const cache = new Map<string, { value: ReadLinkResult; at: number }>();

const clean = (value: string, max = 300) => {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const cleanText = (value: string) => {
  const text = value
    .replace(/[ \t]+/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return text.length > MAX_TEXT_PER_PAGE
    ? `${text.slice(0, MAX_TEXT_PER_PAGE).trimEnd()}…`
    : text;
};

async function fetchPage(url: string): Promise<{ body: string; url: string; contentType: string }> {
  if (isNative) {
    const res = await CapacitorHttp.get({
      url,
      headers: {
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
        "Accept-Language": "en-US,en;q=0.9,*;q=0.5",
      },
      responseType: "text",
      connectTimeout: FETCH_TIMEOUT_MS,
      readTimeout: FETCH_TIMEOUT_MS,
    });
    if (
      res.status < 200 ||
      res.status >= 300 ||
      typeof res.data !== "string"
    ) {
      throw new Error(`Could not fetch this page (${res.status})`);
    }
    return {
      body: res.data,
      url: res.url || url,
      contentType: String(res.headers?.["content-type"] || res.headers?.["Content-Type"] || ""),
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1",
      },
    });
    if (!res.ok) throw new Error(`Could not fetch this page (${res.status})`);
    return {
      body: await res.text(),
      url: res.url || url,
      contentType: res.headers.get("content-type") || "",
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("The page took too long to load.");
    }
    throw new Error(
      "This site blocks reading from another origin. Open it in the Android app to use AI reading."
    );
  } finally {
    clearTimeout(timer);
  }
}

const extractLinks = (
  doc: Document,
  pageUrl: string
): Array<{ url: string; text: string; internal: boolean }> => {
  const links: Array<{ url: string; text: string; internal: boolean }> = [];
  const seen = new Set<string>();
  let host = "";
  try {
    host = new URL(pageUrl).hostname;
  } catch {
    return links;
  }

  doc.querySelectorAll("a[href]").forEach((anchor) => {
    if (links.length >= 80) return;
    const raw = anchor.getAttribute("href") || "";
    let url: string;
    try {
      url = new URL(raw, pageUrl).toString();
    } catch {
      return;
    }
    if (!/^https?:/i.test(url) || seen.has(url)) return;
    const text = clean(anchor.textContent || "", 160);
    if (!text || text.length < 4) return;
    if (
      /^(home|menu|login|log in|sign in|sign up|register|subscribe|share|privacy|terms|contact|about|cookie|accept|next|previous|back|more|read more|main page|contents|current events|random article|about wikipedia|contact us|donate|help|learn to edit|community portal|recent changes|upload file|special pages|create account|personal tools)$/i.test(
        text
      )
    ) {
      return;
    }
    seen.add(url);
    let internal = false;
    try {
      internal = new URL(url).hostname === host;
    } catch {
      // keep external
    }
    links.push({ url, text, internal });
  });
  return links;
};

const parseHtml = (html: string, pageUrl: string): FetchedPage => {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const title =
    clean(
      doc
        .querySelector('meta[property="og:title"], meta[name="twitter:title"]')
        ?.getAttribute("content") || ""
    ) || clean(doc.title || "") || pageUrl;

  const root =
    doc.querySelector("article") ||
    doc.querySelector("main") ||
    doc.body ||
    doc.documentElement;
  const clone = root.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll(
      "script,style,noscript,svg,nav,header,footer,aside,form,button,iframe,canvas"
    )
    .forEach((node) => node.remove());
  clone.querySelectorAll("br").forEach((node) => node.replaceWith("\n"));
  clone
    .querySelectorAll(
      "p,div,li,h1,h2,h3,h4,h5,h6,section,article,tr,blockquote,pre,table"
    )
    .forEach((node) => node.append("\n"));

  return {
    url: pageUrl,
    title,
    text: cleanText(clone.textContent || ""),
    links: extractLinks(doc, pageUrl),
  };
};

const readOne = async (url: string): Promise<FetchedPage | null> => {
  const page = await fetchPage(url);
  const isPlainText =
    /^text\//i.test(page.contentType) && !/html/i.test(page.contentType);
  if (isPlainText) {
    const text = cleanText(page.body);
    if (text.length < 60) return null;
    return {
      url: page.url,
      title: (() => {
        try {
          return new URL(page.url).hostname;
        } catch {
          return page.url;
        }
      })(),
      text,
      links: [],
    };
  }
  const parsed = parseHtml(page.body, page.url);
  if (parsed.text.length < 60) return null;
  return parsed;
};

const followCandidates = (links: FetchedPage["links"], pageUrl: string) => {
  let base: URL;
  try {
    base = new URL(pageUrl);
  } catch {
    return [];
  }
  return links
    .filter((link) => link.internal)
    .filter((link) => {
      try {
        const url = new URL(link.url);
        if (url.hostname !== base.hostname) return false;
        if (url.hash && url.pathname === base.pathname) return false;
        if (!isReadableLink(link.url)) return false;
        const last = decodeURIComponent(url.pathname.split("/").pop() || "");
        if (
          /^Main_Page$/i.test(last) ||
          /^(Wikipedia|Portal|Help|Special|Category|File|Talk|Template|Module|Draft):/i.test(
            last
          )
        ) {
          return false;
        }
        if (
          /\/w\/index\.php$/i.test(url.pathname) ||
          /[?&](?:returnto|title=Special|action=)/i.test(url.search)
        ) {
          return false;
        }
        return url.pathname !== base.pathname || url.search !== base.search;
      } catch {
        return false;
      }
    })
    .sort((a, b) => b.text.length - a.text.length)
    .slice(0, MAX_FOLLOW_PAGES);
};

export async function readLink(
  url: string,
  options: { follow?: boolean } = {}
): Promise<ReadLinkResult> {
  if (!isReadableLink(url)) {
    throw new Error("That link is a media or binary file, not a readable page.");
  }
  const follow = options.follow !== false;
  const key = `${follow ? "follow" : "one"}:${url}`;
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const main = await readOne(url);
  if (!main) throw new Error("That link has no readable article text.");

  const pages = [main];
  if (follow) {
    const candidates = followCandidates(main.links, main.url);
    const results = await Promise.allSettled(
      candidates.map((candidate) => readOne(candidate.url))
    );
    for (const result of results) {
      if (result.status === "fulfilled" && result.value) pages.push(result.value);
    }
  }

  const value: ReadLinkResult = {
    url: main.url,
    title: main.title,
    text: main.text,
    links: main.links.slice(0, 20),
    pages: pages.map((page) => ({
      url: page.url,
      title: page.title,
      text: page.text,
    })),
  };
  cache.set(key, { value, at: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return value;
}
