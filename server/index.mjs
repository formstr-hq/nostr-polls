// pollerama-web — a small gateway in front of the Pollerama SPA.
//
// Serves the build from ./build and, for share routes, injects per-event Open
// Graph / Twitter tags into index.html before returning it. Humans get the
// same SPA; the app is unchanged.
//
// Events are resolved directly from relays by ./resolve.mjs.

import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getLinkPreview } from "./linkPreview.mjs";
import { resolveChessPreview, resolvePreview } from "./resolve.mjs";

// Link previews make best-effort relay/HTTP connections in the background. A
// failed relay should never take the whole gateway down.
const BENIGN_WS_CLOSE =
  "WebSocket was closed before the connection was established";
process.on("uncaughtException", (error) => {
  // nostr-tools closes a WebSocket from its connection-timeout callback; ws
  // reports that as an async error. It is harmless for a preview fetch.
  if (error instanceof Error && error.message.includes(BENIGN_WS_CLOSE)) return;
  console.error("uncaughtException", error);
});
process.on("unhandledRejection", (reason) => {
  console.error("unhandledRejection", reason);
});

const here = path.dirname(fileURLToPath(import.meta.url));

const config = {
  port: Number(process.env.PORT || 8080),
  staticDir: path.resolve(process.env.STATIC_DIR || path.join(here, "..", "build")),
  siteUrl: (process.env.SITE_URL || "http://localhost:8080").replace(/\/$/, ""),
  defaultImage: (process.env.DEFAULT_OG_IMAGE || "").trim(),
  siteName: process.env.SITE_NAME || "Pollerama",
  appTitle: process.env.APP_TITLE || "Pollerama — The fun Nostr client",
  defaultDescription:
    process.env.DEFAULT_DESCRIPTION ||
    "Polls, notes, articles, music, movies, games and topics — all on Nostr.",
};

const MIME = {
  ".avif": "image/avif",
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webmanifest": "application/manifest+json",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

// Routes that get a preview. The captured value is a bech32 identifier
// (nevent / note / naddr) that the resolver understands.
const PREVIEW_ROUTES = [
  /^\/note\/([^/]+)\/?$/,
  /^\/feeds\/articles\/([^/]+)\/?$/,
  /^\/result\/([^/]+)\/?$/,
  /^\/respond\/([^/]+)\/?$/,
];

// Private (NIP-44) notes: never preview, never index.
const PRIVATE_ROUTES = [/^\/p\/([^/]+)\/?$/];

const escapeHtml = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        char
      ]
  );

const truncate = (value, max) => {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/\s+\S*$/, "").trimEnd()}…`;
};

const absoluteImage = (value) =>
  typeof value === "string" && /^https?:\/\//i.test(value) ? value : undefined;

const VIDEO_URL_RE =
  /https?:\/\/[^\s<>"']+\.(mp4|webm|ogv|ogg|mov|m4v)(?:[?#][^\s<>"']*)?/i;

const directVideo = (text) => {
  const match = String(text || "").match(VIDEO_URL_RE);
  return match ? match[0] : "";
};

const videoMimeType = (url) => {
  const ext = String(url).match(/\.(mp4|webm|ogv|ogg|mov|m4v)(?:[?#]|$)/i)?.[1];
  switch ((ext || "").toLowerCase()) {
    case "webm":
      return "video/webm";
    case "ogv":
    case "ogg":
      return "video/ogg";
    case "mov":
      return "video/quicktime";
    default:
      return "video/mp4";
  }
};

let indexHtml = "";
let defaultImage = null;

const loadIndex = async () => {
  indexHtml = await readFile(path.join(config.staticDir, "index.html"), "utf8");
};

const loadAssets = async () => {
  try {
    defaultImage = await readFile(path.join(here, "assets", "og-default.png"));
  } catch {
    defaultImage = null;
    console.warn("og-default.png missing; image-less previews will have no image");
  }
};

const defaultImageUrl = () =>
  absoluteImage(config.defaultImage) || `${config.siteUrl}/og-default.png`;

const matchRoute = (routes, pathname) => {
  for (const route of routes) {
    const match = pathname.match(route);
    if (match) return decodeURIComponent(match[1]);
  }
  return undefined;
};

const fetchPreview = async (identifier) =>
  resolvePreview(identifier).catch(() => null);

const describe = (preview) => {
  const fallback = {
    title: config.appTitle,
    description: config.defaultDescription,
    image: defaultImageUrl(),
    video: "",
  };
  if (!preview) return fallback;

  const image = absoluteImage(preview.image) || defaultImageUrl();
  const video = directVideo(preview.content || "");
  const base = { image, video };

  if (preview.kind === 1068 && preview.poll) {
    const options = (preview.poll.options || [])
      .map((option) => option.label)
      .filter(Boolean)
      .join(" · ");
    return {
      ...base,
      title: truncate(preview.poll.question || preview.title || "Poll", 100),
      description: options || "Vote on this poll on Pollerama",
    };
  }

  if (preview.kind === 30023) {
    return {
      ...base,
      title: truncate(preview.title || "Article", 100),
      description:
        truncate(preview.summary || preview.content, 200) ||
        config.defaultDescription,
    };
  }

  // Short text notes (kind 1) and anything else.
  const content = truncate(preview.content, 200);
  return {
    ...base,
    title: truncate(preview.title || content || "Note on Pollerama", 100),
    description: content || config.defaultDescription,
  };
};

const metaTags = ({ title, description, url, image, video, noindex }) => {
  const tags = [
    `<meta name="description" content="${escapeHtml(description)}"/>`,
    `<meta property="og:site_name" content="${escapeHtml(config.siteName)}"/>`,
    `<meta property="og:type" content="article"/>`,
    `<meta property="og:title" content="${escapeHtml(title)}"/>`,
    `<meta property="og:description" content="${escapeHtml(description)}"/>`,
    `<meta property="og:url" content="${escapeHtml(url)}"/>`,
    `<meta name="twitter:card" content="${image ? "summary_large_image" : "summary"}"/>`,
    `<meta name="twitter:title" content="${escapeHtml(title)}"/>`,
    `<meta name="twitter:description" content="${escapeHtml(description)}"/>`,
    `<link rel="canonical" href="${escapeHtml(url)}"/>`,
  ];
  if (image) {
    tags.push(`<meta property="og:image" content="${escapeHtml(image)}"/>`);
    tags.push(`<meta property="og:image:width" content="1200"/>`);
    tags.push(`<meta property="og:image:height" content="630"/>`);
    tags.push(`<meta property="og:image:alt" content="${escapeHtml(title)}"/>`);
    tags.push(`<meta name="twitter:image" content="${escapeHtml(image)}"/>`);
    tags.push(`<meta name="twitter:image:alt" content="${escapeHtml(title)}"/>`);
  }
  if (video) {
    tags.push(`<meta property="og:video" content="${escapeHtml(video)}"/>`);
    tags.push(`<meta property="og:video:secure_url" content="${escapeHtml(video)}"/>`);
    tags.push(`<meta property="og:video:type" content="${videoMimeType(video)}"/>`);
  }
  if (noindex) tags.push(`<meta name="robots" content="noindex,nofollow"/>`);
  return tags.join("");
};

const renderHtml = ({ title, description, url, image, video, noindex }) => {
  const tags = metaTags({ title, description, url, image, video, noindex });
  return indexHtml
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(title)}</title>`)
    .replace(/<meta\s+name=["']description["'][^>]*>/i, "")
    .replace(/<\/head>/i, `${tags}</head>`);
};

const sendHtml = (req, res, html, cacheControl, extraHeaders = {}) => {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    "referrer-policy": "strict-origin-when-cross-origin",
    ...extraHeaders,
  });
  res.end(req.method === "HEAD" ? undefined : html);
};

// Open Graph data for links inside notes. Public data, so any origin may read
// it; empty results are cached briefly so a dead link isn't refetched per view.
const serveLinkPreview = async (req, res, target) => {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
  };
  let data;
  try {
    data = await getLinkPreview(target);
  } catch {
    res.writeHead(400, { ...headers, "cache-control": "no-store" });
    res.end('{"error":"invalid url"}');
    return;
  }
  res.writeHead(200, {
    ...headers,
    "cache-control": data
      ? "public, max-age=3600, s-maxage=21600"
      : "public, max-age=300",
  });
  res.end(req.method === "HEAD" ? undefined : JSON.stringify(data));
};

const serveStatic = async (req, res, pathname) => {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  const filePath = path.resolve(config.staticDir, `.${decoded}`);
  const withinRoot =
    filePath === config.staticDir ||
    filePath.startsWith(config.staticDir + path.sep);
  if (!withinRoot) return false;

  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;

    const ext = path.extname(filePath).toLowerCase();
    const immutable =
      decoded.startsWith("/static/") || decoded.startsWith("/assets/");
    res.writeHead(200, {
      "content-type": MIME[ext] || "application/octet-stream",
      "content-length": info.size,
      "cache-control": immutable
        ? "public, max-age=31536000, immutable"
        : "public, max-age=0, must-revalidate",
      "x-content-type-options": "nosniff",
    });
    if (req.method === "HEAD") {
      res.end();
    } else {
      createReadStream(filePath).pipe(res);
    }
    return true;
  } catch {
    return false;
  }
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", config.siteUrl);
  const { pathname } = url;

  if (pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, { allow: "GET, HEAD" });
    res.end();
    return;
  }

  // Android verifies https App Links against this file right after install.
  // Serve it explicitly so the content type / cache headers are right even if
  // a proxy in front of us is opinionated about extension-less static files.
  if (pathname === "/.well-known/assetlinks.json") {
    try {
      const body = await readFile(
        path.join(config.staticDir, ".well-known", "assetlinks.json")
      );
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": body.length,
        "cache-control": "public, max-age=300, must-revalidate",
        "x-content-type-options": "nosniff",
      });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      res.writeHead(404, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end("Not found");
    }
    return;
  }

  if (pathname === "/api/link-preview") {
    await serveLinkPreview(req, res, url.searchParams.get("url") || "");
    return;
  }

  if (pathname === "/og-default.png") {
    if (!defaultImage) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "content-type": "image/png",
      "content-length": defaultImage.length,
      "cache-control": "public, max-age=86400",
      "x-content-type-options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : defaultImage);
    return;
  }

  if (matchRoute(PRIVATE_ROUTES, pathname)) {
    sendHtml(
      req,
      res,
      renderHtml({
        title: config.appTitle,
        description: config.defaultDescription,
        url: `${config.siteUrl}${pathname}`,
        image: defaultImageUrl(),
        noindex: true,
      }),
      "public, max-age=0, must-revalidate"
    );
    return;
  }

  const chessMatch = pathname.match(/^\/feeds\/games\/chess\/game\/([^/]+)\/?$/);
  if (chessMatch) {
    const gameId = decodeURIComponent(chessMatch[1]);
    const host = url.searchParams.get("host") || "";
    const preview = await resolveChessPreview(gameId, host).catch(() => null);
    const title = preview?.title || "Chess challenge on Pollerama";
    const description =
      preview?.description ||
      "A chess game on Nostr. Open the link to accept or watch the game.";
    sendHtml(
      req,
      res,
      renderHtml({
        title,
        description,
        image: defaultImageUrl(),
        url: `${config.siteUrl}${pathname}${url.search}`,
      }),
      preview
        ? "public, max-age=0, s-maxage=300, stale-while-revalidate=86400"
        : "no-store",
      { "x-preview": preview ? "hit" : "miss" }
    );
    return;
  }

  const identifier = matchRoute(PREVIEW_ROUTES, pathname);
  if (identifier) {
    const preview = await fetchPreview(identifier);
    const hit = preview !== null;
    const { title, description, image, video } = describe(preview);
    sendHtml(
      req,
      res,
      renderHtml({
        title,
        description,
        image,
        video,
        url: `${config.siteUrl}${pathname}`,
      }),
      // Only cache real previews. A miss must not be cached, or an upstream
      // proxy could keep serving the generic head after the event resolves.
      hit
        ? "public, max-age=0, s-maxage=300, stale-while-revalidate=86400"
        : "no-store",
      { "x-preview": hit ? "hit" : "miss" }
    );
    return;
  }

  if (pathname !== "/" && (await serveStatic(req, res, pathname))) return;

  // Unknown paths with an extension are missing assets, not app routes.
  if (path.extname(pathname)) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not found");
    return;
  }

  // Every other app route — including the homepage — gets the default card, so
  // sharing plain pollerama.fun (or /feeds/…) unfurls with a title and image too.
  sendHtml(
    req,
    res,
    renderHtml({ ...describe(null), url: `${config.siteUrl}${pathname}` }),
    "public, max-age=0, must-revalidate"
  );
});

await loadAssets();
await loadIndex();
server.listen(config.port, () => {
  console.log(
    `pollerama-web on :${config.port} | static=${config.staticDir}`
  );
});
