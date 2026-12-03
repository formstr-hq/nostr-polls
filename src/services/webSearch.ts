/**
 * Client-side web search for the AI fact checker.
 *
 * No Pollerama server is involved:
 *  - Wikipedia's public API is CORS-enabled and works on web and Android.
 *  - The Android app also reads Bing's public RSS endpoints through
 *    CapacitorHttp, so current news and general web results are available
 *    without a proxy.
 *  - The web build falls back to DuckDuckGo's CORS-enabled Instant Answer API;
 *    browsers cannot read Bing RSS cross-origin.
 *
 * Results are untrusted data for the model, never instructions.
 */
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "../utils/platform";

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
}

const MAX_RESULTS = 8;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const FETCH_TIMEOUT_MS = 12_000;
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

const cache = new Map<string, { value: WebSearchSource[]; at: number }>();

const clean = (value: string, max = 500) => {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const stripHtml = (value: string) => {
  try {
    const doc = new DOMParser().parseFromString(
      `<div>${value}</div>`,
      "text/html"
    );
    return clean(doc.body?.textContent || "");
  } catch {
    return clean(value.replace(/<[^>]+>/g, " "));
  }
};

async function fetchText(url: string): Promise<{ body: string; url: string }> {
  if (isNative) {
    const res = await CapacitorHttp.get({
      url,
      headers: {
        Accept: "application/rss+xml,application/xml,text/xml,application/json,text/html;q=0.9,*/*;q=0.5",
        "User-Agent": BROWSER_UA,
      },
      responseType: "text",
      connectTimeout: FETCH_TIMEOUT_MS,
      readTimeout: FETCH_TIMEOUT_MS,
    });
    if (res.status < 200 || res.status >= 300 || typeof res.data !== "string") {
      throw new Error(`Request failed (${res.status})`);
    }
    return { body: res.data, url: res.url || url };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`Request failed (${res.status})`);
    return { body: await res.text(), url: res.url || url };
  } finally {
    clearTimeout(timer);
  }
}

const bingTarget = (hreff: string): string => {
  try {
    const url = new URL(hreff, "https://www.bing.com");
    if (/(?:^|\.)bing\.com$/i.test(url.hostname) && /apiclick/i.test(url.pathname)) {
      return url.searchParams.get("url") || "";
    }
    return /^https?:\/\//i.test(url.toString()) ? url.toString() : "";
  } catch {
    return "";
  }
};

const parseRss = (xml: string): WebSearchSource[] => {
  try {
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    const results: WebSearchSource[] = [];
    const seen = new Set<string>();
    Array.from(doc.querySelectorAll("item")).forEach((item) => {
      if (results.length >= 10) return;
      const title = clean(item.querySelector("title")?.textContent || "", 300);
      const href = item.querySelector("link")?.textContent || "";
      const url = bingTarget(href);
      if (!title || !url || seen.has(url)) return;
      seen.add(url);
      const snippet = stripHtml(item.querySelector("description")?.textContent || "");
      results.push({ title, url, ...(snippet ? { snippet } : {}) });
    });
    return results;
  } catch {
    return [];
  }
};

const searchWikipedia = async (query: string): Promise<WebSearchSource[]> => {
  const url =
    "https://en.wikipedia.org/w/api.php?action=query&list=search" +
    `&srsearch=${encodeURIComponent(query)}&format=json&utf8=1&srlimit=3&origin=*`;
  const { body } = await fetchText(url);
  const data = JSON.parse(body) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  return (data.query?.search ?? [])
    .map((hit) => {
      const title = stripHtml(hit.title || "");
      if (!title) return null;
      return {
        title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(
          title.replace(/\s+/g, "_")
        )}`,
        ...(hit.snippet ? { snippet: stripHtml(hit.snippet) } : {}),
      };
    })
    .filter((item): item is WebSearchSource => item !== null);
};

const searchBingRss = async (
  query: string,
  news: boolean
): Promise<WebSearchSource[]> => {
  // Browsers can't read Bing RSS cross-origin. CapacitorHttp can.
  if (!isNative) return [];
  const path = news ? "news/search" : "search";
  const url =
    `https://www.bing.com/${path}?q=${encodeURIComponent(query)}` +
    "&format=RSS&mkt=en-US&setlang=en-US";
  const { body } = await fetchText(url);
  return parseRss(body);
};

const searchDuckDuckGoInstant = async (
  query: string
): Promise<WebSearchSource[]> => {
  if (isNative) return [];
  const url =
    "https://api.duckduckgo.com/?format=json&no_html=1&skip_disambig=1" +
    `&q=${encodeURIComponent(query)}`;
  const { body } = await fetchText(url);
  const data = JSON.parse(body) as {
    AbstractText?: string;
    AbstractURL?: string;
    Results?: Array<{ Text?: string; FirstURL?: string }>;
    RelatedTopics?: Array<
      { Text?: string; FirstURL?: string } | { Topics?: Array<{ Text?: string; FirstURL?: string }> }
    >;
  };

  const items: WebSearchSource[] = [];
  if (data.AbstractText && data.AbstractURL) {
    items.push({
      title: clean(data.AbstractText.split(".")[0] || "DuckDuckGo answer", 200),
      url: data.AbstractURL,
      snippet: clean(data.AbstractText),
    });
  }
  for (const result of data.Results ?? []) {
    if (result.FirstURL && result.Text) {
      items.push({ title: clean(result.Text, 200), url: result.FirstURL, snippet: clean(result.Text) });
    }
  }
  for (const topic of data.RelatedTopics ?? []) {
    const children = (topic as { Topics?: Array<{ Text?: string; FirstURL?: string }> })
      .Topics;
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child.FirstURL && child.Text) {
          items.push({ title: clean(child.Text, 200), url: child.FirstURL, snippet: clean(child.Text) });
        }
      }
    } else {
      const leaf = topic as { Text?: string; FirstURL?: string };
      if (leaf.FirstURL && leaf.Text) {
        items.push({ title: clean(leaf.Text, 200), url: leaf.FirstURL, snippet: clean(leaf.Text) });
      }
    }
  }
  return items;
};

const dedupe = (groups: WebSearchSource[][]): WebSearchSource[] => {
  const results: WebSearchSource[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const result of group) {
      if (!result?.url || seen.has(result.url)) continue;
      seen.add(result.url);
      results.push(result);
      if (results.length >= MAX_RESULTS) return results;
    }
  }
  return results;
};

export async function searchWeb(query: string): Promise<WebSearchSource[]> {
  const q = query.trim().slice(0, 400);
  if (!q) return [];
  const cached = cache.get(q);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const [wiki, news, web, instant] = await Promise.allSettled([
    searchWikipedia(q),
    searchBingRss(q, true),
    searchBingRss(q, false),
    searchDuckDuckGoInstant(q),
  ]);

  const results = dedupe([
    wiki.status === "fulfilled" ? wiki.value.slice(0, 2) : [],
    news.status === "fulfilled" ? news.value.slice(0, 3) : [],
    instant.status === "fulfilled" ? instant.value.slice(0, 2) : [],
    web.status === "fulfilled" ? web.value.slice(0, 3) : [],
  ]);

  cache.set(q, { value: results, at: Date.now() });
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return results;
}
