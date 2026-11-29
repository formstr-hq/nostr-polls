// Resolves shareable nostr references directly from relays.
//
// Kept separate from the HTTP server so the server stays about serving and
// injecting, and so the relay/caching policy lives in one place.

import { nip19, SimplePool } from "nostr-tools";
import { useWebSocketImplementation } from "nostr-tools/pool";
import WebSocket from "ws";

// Node 22's built-in WebSocket (undici) can recurse in nostr-tools' relay
// error path and crash the gateway. Use ws instead, and never let a close()
// during the CONNECTING phase throw from a connection-timeout callback.
class SafeWebSocket extends WebSocket {
  close(code, reason) {
    if (this.readyState === WebSocket.CONNECTING) {
      // ws throws if close() is called before the handshake completes.
      // Abort the socket instead; nostr-tools only needs it gone.
      try {
        this.terminate();
      } catch {
        // already closed
      }
      return;
    }
    super.close(code, reason);
  }
}

useWebSocketImplementation(SafeWebSocket);

const pool = new SimplePool({ websocketImplementation: SafeWebSocket });

const DEFAULT_RELAYS =
  "wss://relay.formstr.app,wss://relay.damus.io,wss://relay.primal.net,wss://nos.lol,wss://relay.nostr.wirednet.jp,wss://nostr-01.yakihonne.com,wss://nostr21.com";

const relays = () =>
  (process.env.NOSTR_RELAYS ?? DEFAULT_RELAYS)
    .split(",")
    .map((relay) => relay.trim())
    .filter(Boolean);

const relayTimeoutMs = () => Number(process.env.RELAY_TIMEOUT_MS || 10000);
const cacheTtlMs = () => Number(process.env.PREVIEW_CACHE_MS || 86400000);
const cacheMax = () => Number(process.env.PREVIEW_CACHE_MAX || 5000);
const chessCacheTtlMs = () => Number(process.env.CHESS_PREVIEW_CACHE_MS || 60000);
const chessCacheMax = () => Number(process.env.CHESS_PREVIEW_CACHE_MAX || 1000);

const cache = new Map();
const inFlight = new Map();

const ADDRESSABLE_MIN = 30000;
const ADDRESSABLE_MAX = 40000;
const CHESS_CHALLENGE_KIND = 33405;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|svg)(\?[^\s]*)?$/i;
const URL_RE = /https?:\/\/[^\s]+/g;

const tagValue = (event, name) =>
  event.tags.find((tag) => tag[0] === name)?.[1];

const truncate = (value, max) => {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

const firstImageUrl = (content) =>
  (String(content).match(URL_RE) ?? []).find((url) => IMAGE_EXT.test(url));

const extractImage = (event) => {
  for (const tag of event.tags) {
    if (tag[0] !== "imeta") continue;
    const url = tag.slice(1).find((part) => part.startsWith("url "));
    if (url) return url.slice(4);
  }
  return tagValue(event, "image") ?? firstImageUrl(event.content);
};

const encodeReference = (event) => {
  const identifier = tagValue(event, "d");
  if (
    identifier !== undefined &&
    event.kind >= ADDRESSABLE_MIN &&
    event.kind < ADDRESSABLE_MAX
  ) {
    return nip19.naddrEncode({
      kind: event.kind,
      pubkey: event.pubkey,
      identifier,
    });
  }
  return nip19.neventEncode({
    id: event.id,
    kind: event.kind,
    author: event.pubkey,
  });
};

const buildPoll = (event) => {
  const endsAt = tagValue(event, "endsAt");
  return {
    question: event.content,
    type: tagValue(event, "polltype") ?? "singlechoice",
    options: event.tags
      .filter((tag) => tag[0] === "option" && tag[1] !== undefined)
      .map((tag) => ({ id: tag[1], label: tag[2] ?? tag[1] })),
    ...(endsAt !== undefined ? { endsAt: Number(endsAt) } : {}),
  };
};

export const buildPreview = (event) => {
  const preview = {
    kind: event.kind,
    id: event.id,
    author: event.pubkey,
    created_at: event.created_at,
    reference: encodeReference(event),
  };

  switch (event.kind) {
    case 1068:
      preview.title = event.content || "Poll";
      preview.content = event.content;
      preview.poll = buildPoll(event);
      break;
    case 30023:
      preview.title = tagValue(event, "title");
      preview.summary = tagValue(event, "summary");
      preview.image = tagValue(event, "image") ?? firstImageUrl(event.content);
      preview.content = event.content;
      if (tagValue(event, "published_at") !== undefined) {
        preview.published_at = Number(tagValue(event, "published_at"));
      }
      break;
    default:
      preview.title = tagValue(event, "subject");
      preview.summary = truncate(event.content, 280);
      preview.content = event.content;
      preview.image = extractImage(event);
      break;
  }

  return preview;
};

const fetchEvent = (hints, filter, timeoutMs = relayTimeoutMs()) => {
  const targets = hints && hints.length > 0 ? hints : relays();
  if (targets.length === 0) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;

    const finish = (event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sub.close();
      resolve(event);
    };

    const sub = pool.subscribeMany(targets, filter, {
      onevent: (event) => finish(event),
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
  });
};

const resolveEvent = async (identifier) => {
  let decoded;
  try {
    decoded = nip19.decode(identifier);
  } catch {
    return null;
  }

  switch (decoded.type) {
    case "naddr": {
      const { kind, pubkey, identifier: d, relays: hints } = decoded.data;
      return fetchEvent(hints, {
        kinds: [kind],
        authors: [pubkey],
        "#d": [d],
      });
    }
    case "nevent":
      return fetchEvent(decoded.data.relays, {
        ids: [decoded.data.id],
        limit: 1,
      });
    case "note":
      return fetchEvent(undefined, { ids: [decoded.data], limit: 1 });
    default:
      return null;
  }
};

/**
 * Resolve an identifier to a normalized preview. Returns null for identifiers
 * we cannot decode, or that no relay answered before the timeout.
 */
export const resolvePreview = async (identifier) => {
  const cached = cache.get(identifier);
  if (cached && cached.expiresAt > Date.now()) return cached.preview;

  const pending = inFlight.get(identifier);
  if (pending) return pending;

  const promise = resolveEvent(identifier)
    .then((event) => {
      if (!event) return null;
      const preview = buildPreview(event);
      cache.set(identifier, {
        preview,
        expiresAt: Date.now() + cacheTtlMs(),
      });
      while (cache.size > cacheMax()) {
        cache.delete(cache.keys().next().value);
      }
      return preview;
    })
    .catch(() => null)
    .finally(() => inFlight.delete(identifier));

  inFlight.set(identifier, promise);
  return promise;
};


// ---------------------------------------------------------------------------
// Chess invite previews
// ---------------------------------------------------------------------------

const chessPreviewCache = new Map();

const shortNpub = (pubkey) => {
  try {
    const npub = nip19.npubEncode(pubkey);
    return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
  } catch {
    return `${String(pubkey).slice(0, 8)}…`;
  }
};

const profileName = (event) => {
  if (!event) return "";
  try {
    const data = JSON.parse(event.content);
    return data.display_name || data.name || data.username || "";
  } catch {
    return "";
  }
};

export const buildChessPreview = (challenge, profile) => {
  const black = tagValue(challenge, "black") || "";
  const rated = tagValue(challenge, "rated") === "true";
  const encrypted = tagValue(challenge, "enc") === "true";
  const topics = challenge.tags.filter((tag) => tag[0] === "t").map((tag) => tag[1]);
  // A black-empty challenge with the open topic is public; one without it is a
  // private link. Both direct and private links should read as a challenge.
  const isOpen = !black && topics.includes("chess-open");
  const name = truncate(profileName(profile) || shortNpub(challenge.pubkey), 60);
  return {
    title: isOpen
      ? `${name} is looking for a chess opponent`
      : encrypted
      ? `${name} is challenging you to a private encrypted game of chess`
      : `${name} is challenging you to a game of chess`,
    description: isOpen
      ? `${rated ? "Rated" : "Casual"} chess on Nostr. Click to take the open seat.`
      : encrypted
      ? `${rated ? "Rated" : "Casual"} encrypted chess on Nostr. Open the link to decrypt and play.`
      : `${rated ? "Rated" : "Casual"} chess on Nostr. You play Black — accept the challenge to start.`,
    image: "",
  };
};

/**
 * Resolves a chess challenge (kind 33405) plus the creator's kind-0 profile to
 * a human preview: "Daniel is challenging you to a game of chess". The `host`
 * query parameter pins the creator, so a forged challenge with the same d-tag
 * cannot hijack a shared invite link.
 */
export const resolveChessPreview = async (gameId, host) => {
  if (!gameId) return null;
  const key = `${gameId}|${host || ""}`;
  const cached = chessPreviewCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.preview;

  const filter = host
    ? { kinds: [CHESS_CHALLENGE_KIND], authors: [host], "#d": [gameId] }
    : { kinds: [CHESS_CHALLENGE_KIND], "#d": [gameId] };
  const challenge = await fetchEvent(undefined, filter, 4500);
  if (!challenge) return null;

  const profile = await fetchEvent(
    undefined,
    { kinds: [0], authors: [challenge.pubkey], limit: 1 },
    2500
  );
  const preview = buildChessPreview(challenge, profile);

  chessPreviewCache.set(key, {
    preview,
    expiresAt: Date.now() + chessCacheTtlMs(),
  });
  while (chessPreviewCache.size > chessCacheMax()) {
    chessPreviewCache.delete(chessPreviewCache.keys().next().value);
  }
  return preview;
};
