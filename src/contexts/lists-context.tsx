import {
  ReactNode,
  createContext,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Event, EventTemplate, Filter } from "nostr-tools";
import { parseContacts, getATagFromEvent, defaultRelays } from "../nostr";
import { useUserContext } from "../hooks/useUserContext";
import { useAppContext } from "../hooks/useAppContext";
import { User } from "./user-context";
import { dataLayer } from "@formstr/local-relay";
import { collectOnce } from "../dataLayer/collect";
import { useRelayHydrated, useRelayRefresh } from "../dataLayer/hooks";
import { readCachedContacts, writeCachedContacts } from "../nostr/contactsCache";
import { signerManager } from "../singletons/Signer/SignerManager";
import {
  getWotCache,
  putWotCache,
  clearWotCacheTime,
  isWotCacheFresh,
  WotCacheRecord,
} from "../utils/wotCache";

// Legacy localStorage keys for the WoT cache. The cache now lives in IndexedDB
// (see ../utils/wotCache) because the serialized index + union can exceed the
// ~5MB localStorage quota; these are read once to migrate, then deleted.
const WOT_STORAGE_KEY_PREFIX = `pollerama:webOfTrust`;
const WOT_TTL = 5 * 24 * 60 * 60 * 1000; // 5 days in milliseconds

// Opt-in second-hop WoT expansion ("Expand to 2 degrees" in Network settings):
// when on, after the normal computation a second round of kind-3 fetches runs
// for the friends-of-friends the first round revealed. At 2 degrees the union
// reaches 100k+ pubkeys, so this is opt-in and the second hop is chunk-capped.
const WOT_TWO_DEGREE_KEY = "pollerama:wotTwoDegrees";
const WOT_TWO_DEGREE_CHUNK = 400; // authors per relay filter (relay-safe cap)
const WOT_TWO_DEGREE_MAX_SOURCES = 2000; // hard cap on hop-2 fetch authors

// First hop: commit no later than this even if events keep dribbling in. The
// relay layer's own EOSE deadline is ~8s, so this leaves a little room for slow
// relays without holding the computation open indefinitely.
const WOT_FIRST_HOP_HARD_CAP_MS = 15000;

// A first-hop run is "settled" only if we saw contact lists for at least this
// fraction of the user's follows. Below that the run is treated as partial:
// its union still seeds/raises the live network (never shrink) but it is not
// persisted as a complete cache result, so the next launch retries instead of
// serving a contact-list-sized network for the whole TTL. Kept low because a
// follow without a kind-3 can never contribute a source, and we can't know
// which follows those are up front.
const WOT_SOURCE_SETTLE_RATIO = 0.25;

// The web-of-trust "network index" maps every reachable pubkey to the subset of
// the user's own follows that follow them. It powers the "followed by … you
// follow" row on profiles, the per-pubkey trust score, and follow suggestions.
// Persisted in a compact, index-referenced form (each source referenced by
// integer) to keep the cached blob small even on large follow graphs. The
// compact form is produced in `src/utils/wot-worker.ts`; only the inverse
// (rebuilding the in-memory Map) is needed on the main thread.
type SerializedNetworkIndex = { follows: string[]; edges: Record<string, number[]> };

// A follow recommendation: a 2nd-degree pubkey the user doesn't follow yet, with
// its trust score (how many of the user's follows follow them). Computed in the
// worker at commit and cached alongside the union/index.
export type WotRecommendation = { pubkey: string; score: number };

function deserializeNetworkIndex(json: string): Map<string, Set<string>> {
  const parsed = JSON.parse(json) as SerializedNetworkIndex;
  const map = new Map<string, Set<string>>();
  for (const target in parsed.edges) {
    const sources = parsed.edges[target]
      .map((i) => parsed.follows[i])
      .filter((pk): pk is string => Boolean(pk));
    map.set(target, new Set(sources));
  }
  return map;
}

// Read a pre-IndexedDB WoT cache out of localStorage (if any) and delete those
// keys to reclaim quota. Returns the migrated record, or null if there was
// nothing usable. Always removes the legacy keys — freeing the (often multi-MB)
// space is the whole point, even when the contents are stale or unparseable.
function migrateLegacyWotCache(pubkey: string): WotCacheRecord | null {
  const unionKey = `${WOT_STORAGE_KEY_PREFIX}${pubkey}`;
  const timeKey = `${unionKey}_time`;
  const indexKey = `${unionKey}_index`;
  const recsKey = `${unionKey}_recs`;

  let record: WotCacheRecord | null = null;
  try {
    const rawUnion = localStorage.getItem(unionKey);
    const rawTime = localStorage.getItem(timeKey);
    if (rawUnion && rawTime) {
      const union = JSON.parse(rawUnion);
      let recommendations: WotRecommendation[] = [];
      try {
        const rawRecs = localStorage.getItem(recsKey);
        recommendations = rawRecs ? JSON.parse(rawRecs) : [];
      } catch {
        recommendations = [];
      }
      if (Array.isArray(union)) {
        record = {
          pubkey,
          union,
          serializedIndex: localStorage.getItem(indexKey) ?? "",
          recommendations,
          time: Number(rawTime) || 0,
        };
      }
    }
  } catch {
    record = null;
  }

  try {
    localStorage.removeItem(unionKey);
    localStorage.removeItem(timeKey);
    localStorage.removeItem(indexKey);
    localStorage.removeItem(recsKey);
  } catch {
    // best-effort cleanup
  }

  return record;
}

// Ref for a bookmarkable event, in NIP-51 shape: addressable kinds (d-tagged,
// parameterized-replaceable range) use the canonical "kind:pubkey:identifier"
// a-ref, everything else (notes, polls, …) uses the bare event id — which the
// list stores as an `e` tag. Other NIP-51 clients resolve both forms.
export function eventRefOf(event: Event) {
  if (event.kind >= 30000 && event.kind < 40000 && event.tags.some((t) => t[0] === "d")) {
    return `${event.kind}:${event.pubkey}:${event.tags.find((t) => t[0] === "d")![1]}`;
  }
  return event.id;
}

// Refs written by earlier versions of this client always used a-tags of the
// form `kind:pubkey:<event-id>` — but only for non-addressable kinds; for
// addressable kinds the third segment was always the real d-identifier, so
// those a-refs were already canonical and must be preserved as-is.
const HEX64 = /^[0-9a-f]{64}$/i;
const LEGACY_A_REF = /^(\d+):[0-9a-f]{64}:([0-9a-f]{64})$/i;

// Legacy plain-event a-refs collapse to their event id (stored as `e` going
// forward); addressable-kind a-refs and anything unrecognized pass through.
export const normalizeBookmarkRef = (ref: string): string => {
  const m = ref.match(LEGACY_A_REF);
  if (!m) return ref;
  const kind = Number(m[1]);
  // Parameterized-replaceable range: the third segment is a real identifier.
  if (kind >= 30000 && kind < 40000) return ref;
  return m[2];
};

export interface FollowPackInput {
  identifier?: string;
  title: string;
  description: string;
  image?: string;
  members: string[];
  /** The pack being edited, so tags this app doesn't manage are preserved. */
  base?: Event;
}

interface ListContextInterface {
  lists: Map<string, Event> | undefined;
  selectedList: string | undefined;
  handleListSelected: (id: string | null) => void;
  fetchLatestContactList(): Promise<Event | null>;
  // Follow a pubkey: builds/signs/publishes the updated kind-3 AND commits it to
  // the durable contacts cache + in-memory follows (the step ad-hoc call sites
  // skipped, which left the list stale on the next launch). Resolves to
  // "no-contact-list" when the user has no existing contact list and
  // `allowEmptyContactList` wasn't set, so the caller can confirm first.
  followPubkey(
    pubkeyToAdd: string,
    opts?: { allowEmptyContactList?: boolean },
  ): Promise<"ok" | "no-contact-list">;
  unfollowContact(pubkeyToRemove: string): Promise<void>;
  // Pubkeys with an in-flight follow/unfollow, for optimistic UI indicators.
  pendingFollows: Set<string>;
  myTopics: Set<string> | undefined;
  addTopicToMyTopics: (topic: string) => Promise<void>;
  removeTopicFromMyTopics: (topic: string) => Promise<void>;
  bookmarkedPackKeys: Set<string>;
  bookmarkFollowPack: (packEvent: Event) => Promise<void>;
  unbookmarkFollowPack: (packEvent: Event) => Promise<void>;
  // NIP-51 bookmarks of arbitrary events (notes, polls, articles, …), stored
  // as public `e` tags (plain events) and canonical `a` refs (addressable
  // kinds) on the kind-10003 event.
  bookmarkedEventRefs: Set<string>;
  bookmarkEvent: (event: Event) => Promise<void>;
  unbookmarkEvent: (event: Event) => Promise<void>;
  fetchAndHydratePacks: (adrefs: string[]) => void;
  // Create or update one of the user's own follow packs (kind 39089). Pass the
  // existing `identifier` to replace a pack in place; omit it to create one.
  publishFollowPack: (pack: FollowPackInput) => Promise<Event>;
  // Request deletion of one of the user's packs (NIP-09, by id and address).
  deleteFollowPack: (packEvent: Event) => Promise<void>;
  // Which of the user's own follows follow `pubkey` (the "followed by" set).
  getNetworkFollowers: (pubkey: string) => string[];
  // Trust score for a pubkey: how many of the user's follows follow them (0 if
  // not in the network). Synchronous read off the in-memory network index.
  getTrustScore: (pubkey: string) => number;
  // Returns the given pubkeys sorted by descending trust score (stable for ties).
  // For ranking small batches — feed authors, search hits, reply/zap lists.
  rankByTrust: (pubkeys: string[]) => string[];
  // Top follow suggestions (2nd-degree pubkeys, strongest trust first), already
  // filtered against the user's current follows. Precomputed by the worker.
  getFollowRecommendations: (limit?: number) => WotRecommendation[];
  // Web-of-trust computation status, surfaced in the Network settings panel.
  isFetchingWoT: boolean;
  wotProfileCount: number;
  wotLastComputed: number | null; // ms epoch of the last successful compute
  recomputeWebOfTrust: () => void; // force a fresh fetch, bypassing the cache
  // Opt-in 2-degree expansion (Network settings). When on, the computation
  // chains a second hop of contact-list fetches (friends-of-friends' lists).
  wotTwoDegrees: boolean;
  setWotTwoDegrees: (on: boolean) => void;
}

export const ListContext = createContext<ListContextInterface | null>(null);

export function ListProvider({ children }: { children: ReactNode }) {
  const [lists, setLists] = useState<Map<string, Event> | undefined>();
  const [selectedList, setSelectedList] = useState<string | undefined>();
  const [bookmarkedPackKeys, setBookmarkedPackKeys] = useState<Set<string>>(new Set());
  const [bookmarkedEventRefs, setBookmarkedEventRefs] = useState<Set<string>>(new Set());
  const [pendingFollows, setPendingFollows] = useState<Set<string>>(new Set());
  const [bookmarks10003, setBookmarks10003] = useState<Event | null>(null);
  const [myTopics, setMyTopics] = useState<Set<string> | undefined>();
  const [myTopicsEvent, setMyTopicsEvent] = useState<
    Event | null | undefined
  >();
  const { user, setUser, requestLogin } = useUserContext();
  const { profiles, fetchUserProfileThrottled } = useAppContext();
  // Bumps once the worker hydrates its store (or restarts). The contact list
  // (kind 3) is fetched via a standing observe that EOSEs before hydration and,
  // because bulkLoad suppresses emits, never receives the hydrated list — leaving
  // `follows` empty so following/network feeds (home, notes) show nothing while
  // author-less feeds (polls, DMs, notifications) keep working. Re-running the
  // fetch effect on this signal re-observes against the populated store.
  const relayRefresh = useRelayRefresh();
  // Wait for the worker's cache before the one-shot list/contact/bookmark reads,
  // so they resolve against the populated store on the first pass.
  const hydrated = useRelayHydrated();
  const wotInFlightRef = useRef(false);
  const wotAttemptedRef = useRef(false);
  // Dedicated worker that does the heavy kind-3 aggregation + serialization off
  // the UI thread. Lazily spawned per fetch and terminated on commit/teardown.
  const wotWorkerRef = useRef<Worker | null>(null);
  // Standing interest in the user's own contact list (kind 3). Kept open so the
  // worker's upstream fetch can stream it in after the local EOSE.
  const contactHandleRef = useRef<{ unobserve: () => void } | null>(null);
  // Standing interest in the user's own packs and packs they're listed in.
  const packsHandleRef = useRef<{ unobserve: () => void } | null>(null);
  // pubkey -> set of the user's follows who follow them. Lives in a ref (large,
  // mutated incrementally); `wotIndexVersion` bumps to notify consumers.
  const networkIndexRef = useRef<Map<string, Set<string>>>(new Map());
  const [wotIndexVersion, setWotIndexVersion] = useState(0);
  // WoT computation status, surfaced (non-blocking) in the Network settings
  // panel. The aggregation itself runs in a worker, so we no longer block the UI.
  const [isFetchingWoT, setIsFetchingWoT] = useState(false);
  const [wotProfileCount, setWotProfileCount] = useState(0);
  const [wotLastComputed, setWotLastComputed] = useState<number | null>(null);
  // Opt-in 2-degree expansion (localStorage-backed, like the other toggles).
  const [wotTwoDegrees, setWotTwoDegreesState] = useState<boolean>(
    () => localStorage.getItem(WOT_TWO_DEGREE_KEY) === "1"
  );

  const setWotTwoDegrees = useCallback((on: boolean) => {
    setWotTwoDegreesState(on);
    try {
      localStorage.setItem(WOT_TWO_DEGREE_KEY, on ? "1" : "0");
    } catch {
      // best-effort
    }
    if (on) {
      // Expanding (not shrinking): bust the cache timestamp so the next
      // computation gains the second hop. Shrinking back to 1 degree keeps
      // the existing union — the seed-union rule means it can only grow.
      void clearWotCacheTime(user?.pubkey ?? "");
      wotAttemptedRef.current = false;
    }
  }, [user?.pubkey]);
  // Cached follow suggestions (worker-computed, persisted). Lives in a ref since
  // it's only read on demand via getFollowRecommendations, not rendered directly.
  const recommendationsRef = useRef<WotRecommendation[]>([]);
  // Largest web-of-trust union ever held for this account. Recomputes must
  // never persist or display a smaller union: the first pass commits *before*
  // the (optional) 2-degree hop, so a sparse 1-degree result used to demote a
  // 40k network to the ~1-degree union — and being written to the cache it
  // becomes the *seed* of the next run, which only grows relative to that
  // seed. That is exactly the "shrinks to my contact list every few days" bug.
  const wotBestUnionRef = useRef<string[]>([]);
  const prevPubkeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const prev = prevPubkeyRef.current;
    const next = user?.pubkey;
    if (prev !== undefined && prev !== next) {
      setLists(undefined);
      setMyTopics(undefined);
      setMyTopicsEvent(undefined);
      setBookmarkedPackKeys(new Set());
      setBookmarkedEventRefs(new Set());
      setBookmarks10003(null);
      contactHandleRef.current?.unobserve();
      contactHandleRef.current = null;
      packsHandleRef.current?.unobserve();
      packsHandleRef.current = null;
      wotWorkerRef.current?.terminate();
      wotWorkerRef.current = null;
      wotInFlightRef.current = false;
      wotAttemptedRef.current = false;
      networkIndexRef.current = new Map();
      recommendationsRef.current = [];
      wotBestUnionRef.current = [];
      setWotIndexVersion((v) => v + 1);
      setIsFetchingWoT(false);
      setWotProfileCount(0);
      setWotLastComputed(null);
    }
    prevPubkeyRef.current = next;
  }, [user?.pubkey]);

  // Tear down the WoT worker if the provider unmounts mid-computation, and the
  // standing packs interest with it.
  useEffect(() => {
    return () => {
      wotWorkerRef.current?.terminate();
      wotWorkerRef.current = null;
      packsHandleRef.current?.unobserve();
      packsHandleRef.current = null;
    };
  }, []);

  // Instant contact-list availability. The moment a user is present, hydrate
  // `follows` from the persistent cache — before, and independent of, the worker.
  // This is the load-bearing list for every following/network feed, so it must
  // never wait on worker hydration timing or IndexedDB surviving. We also re-seed
  // the worker store with the raw kind-3 so author-scoped reads + outbox routing
  // have it even if IndexedDB was evicted. The standing kind-3 observe still
  // revalidates with anything newer (stale-while-revalidate).
  useEffect(() => {
    const pubkey = user?.pubkey;
    if (!pubkey) return;
    const cached = readCachedContacts(pubkey);
    if (!cached) return;
    try {
      dataLayer.addEvent(cached.event);
    } catch {
      // best-effort: ingestion failing just means we rely on the relay copy
    }
    setUser((prev) => {
      if (!prev || prev.pubkey !== pubkey) return prev;
      if (prev.follows && prev.follows.length > 0) return prev; // network already won
      return { ...prev, follows: cached.follows } as User;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.pubkey]);

  const fetchLatestContactList = (): Promise<Event | null> => {
    if (!user) {
      requestLogin();
      return Promise.resolve(null);
    }

    return new Promise((resolve) => {
      let filter = {
        kinds: [3],
        authors: [user.pubkey],
        limit: 1,
      };
      let latestEvent: Event | null = null;
      const handle = dataLayer.observe([filter], {
        onEvent(event: Event) {
          // Keep track of the most recent event
          if (!latestEvent || event.created_at > latestEvent.created_at) {
            latestEvent = event;
          }
        },
      });
      setTimeout(() => {
        handle.unobserve();
        resolve(latestEvent);
      }, 2000);
    });
  };

  const handleListEvent = (event: Event) => {
    setLists((prevMap) => {
      let a_tag = getATagFromEvent(event);
      // Replaceable lists: a late replay of an older version must not clobber a
      // newer one (e.g. right after the user edits their own pack).
      const existing = prevMap?.get(a_tag);
      if (existing && existing.created_at > event.created_at) return prevMap;
      const newMap = new Map(prevMap);
      newMap.set(a_tag, event);
      return newMap;
    });
  };

  const handleListSelected = (id: string | null) => {
    if (!id) {
      setSelectedList(undefined);
      return;
    }
    if (!lists?.has(id)) throw Error("List not found");
    setSelectedList(id);
  };

  const handleContactListEvent = async (event: Event) => {
    if (event.pubkey !== user?.pubkey) return;

    // Newness is decided against the persistent cache, not just the in-memory map,
    // so an in-memory reset (account switch, remount) can't make us re-accept a
    // stale list. Only act on a genuinely newer contact list.
    const cached = readCachedContacts(event.pubkey);
    if (cached && event.created_at <= cached.event.created_at) return;

    const follows = Array.from(await parseContacts(event));

    // Persist aggressively so following/network feeds always have the list on the
    // next launch — independent of the worker store / IndexedDB, the gap that made
    // the empty-feed bug recur.
    writeCachedContacts(event.pubkey, { event, follows });

    setUser((prevUser) =>
      prevUser && prevUser.pubkey === event.pubkey
        ? ({ ...prevUser, follows } as User)
        : prevUser,
    );

    const a_tag = `${event.kind}:${event.pubkey}`;
    setLists((prevMap) => {
      const newMap = new Map(prevMap);
      newMap.set(a_tag, event);
      return newMap;
    });
  };

  const fetchContacts = () => {
    if (!user || !user.pubkey) return;
    // Keep ONE standing interest open. Under the dataLayer contract the local
    // EOSE fires before the worker's upstream fetch returns, so the contact list
    // (kind 3) arrives later via onEvent — we must NOT unobserve on EOSE or we
    // tear the interest down before the worker delivers it.
    contactHandleRef.current?.unobserve();
    let contactListFilter = {
      kinds: [3],
      authors: [user.pubkey],
    };
    contactHandleRef.current = dataLayer.observe([contactListFilter], {
      onEvent: (event: Event) => {
        handleContactListEvent(event);
      },
    });
  };

  const fetchLists = () => {
    // Packs I created + packs I'm listed in, as a standing interest: results
    // keep streaming in however slowly relays answer (a one-shot read settled
    // after a short quiet gap and could miss them), and edits — ours from
    // another device, or someone adding us to a pack — arrive live.
    // handleListEvent keeps only the newest version of each pack.
    // The app's default relays are passed as hints: packs made in Pollerama
    // were published there, which often isn't in the user's NIP-65 list, so an
    // outbox-only lookup can miss the user's own packs entirely.
    packsHandleRef.current?.unobserve();
    packsHandleRef.current = dataLayer.observe(
      [
        { kinds: [39089], limit: 100, authors: [user!.pubkey] },
        { kinds: [39089], limit: 100, "#p": [user!.pubkey] },
      ],
      { onEvent: handleListEvent },
      { relays: defaultRelays },
    );
  };

  const fetchAndHydratePacks = (adrefs: string[]) => {
    adrefs.forEach((adref) => {
      const parts = adref.split(":");
      const pubkey = parts[1];
      const identifier = parts.slice(2).join(":");
      if (!pubkey) return;
      collectOnce([
        { kinds: [39089], authors: [pubkey], "#d": [identifier], limit: 1 },
      ]).then((evts) => evts.forEach(handleListEvent));
    });
  };

  const publishFollowPack = async (pack: FollowPackInput): Promise<Event> => {
    const identifier = pack.identifier || Math.random().toString(36).slice(2, 12);
    const managed = new Set(["d", "title", "description", "image", "p"]);
    const kept = (pack.base?.tags ?? []).filter((t) => !managed.has(t[0]));
    const members = Array.from(new Set(pack.members));
    const tags: string[][] = [
      ["d", identifier],
      ["title", pack.title.trim()],
      ...(pack.description.trim() ? [["description", pack.description.trim()]] : []),
      ...(pack.image?.trim() ? [["image", pack.image.trim()]] : []),
      ...kept,
      ...members.map((pk) => ["p", pk]),
    ];
    const signer = await signerManager.getSigner();
    const signed = await signer.signEvent({
      kind: 39089,
      // Strictly newer than the version being replaced so relays keep this one.
      created_at: Math.max(Math.floor(Date.now() / 1000), (pack.base?.created_at ?? 0) + 1),
      tags,
      content: "",
    });
    dataLayer.addEvent(signed);
    handleListEvent(signed);
    await dataLayer.publishEvent(signed);
    return signed;
  };

  const deleteFollowPack = async (packEvent: Event): Promise<void> => {
    const aTag = getATagFromEvent(packEvent);
    const signer = await signerManager.getSigner();
    const signed = await signer.signEvent({
      kind: 5,
      created_at: Math.floor(Date.now() / 1000),
      tags: [["e", packEvent.id], ["a", aTag], ["k", "39089"]],
      content: "",
    });
    dataLayer.addEvent(signed);
    setLists((prev) => {
      if (!prev?.has(aTag)) return prev;
      const next = new Map(prev);
      next.delete(aTag);
      return next;
    });
    await dataLayer.publishEvent(signed);
  };

  const processBookmarksEvent = async (event: Event) => {
    let adrefs: string[] = [];
    const eventRefs: string[] = [];

    // Decrypt private tags from content (NIP-44 encrypted to self)
    if (event.content) {
      try {
        const signer = await signerManager.getSigner();
        const pubkey = await signer.getPublicKey();
        const decrypted = await signer.nip44Decrypt!(pubkey, event.content);
        const privateTags: string[][] = JSON.parse(decrypted);
        if (Array.isArray(privateTags)) {
          adrefs.push(
            ...privateTags
              .filter((t) => Array.isArray(t) && t[0] === "a" && t[1]?.startsWith("39089:"))
              .map((t) => t[1])
          );
        }
      } catch {
        // Fall through to public tags
      }
    }

    // Also read any unencrypted public tags. Current format: `e` tags for
    // plain events, canonical a-refs for addressable kinds. Legacy refs
    // (`kind:pubkey:<event-id>` a-tags from earlier builds) normalize to
    // their event id; foreign NIP-51 addressable a-refs pass through.
    const aTags = event.tags.filter((t) => (t[0] === "a" || t[0] === "e") && t[1]);
    const publicAdrefs = aTags.filter((t) => t[0] === "a" && t[1].startsWith("39089:")).map((t) => t[1]);
    eventRefs.push(
      ...aTags
        .filter((t) => t[0] === "a" && !t[1].startsWith("39089:"))
        .map((t) => normalizeBookmarkRef(t[1])),
    );
    eventRefs.push(...aTags.filter((t) => t[0] === "e").map((t) => t[1]));
    const allAdrefs = Array.from(new Set([...adrefs, ...publicAdrefs]));
    const allEventRefs = Array.from(new Set(eventRefs));

    setBookmarkedPackKeys(new Set(allAdrefs));
    setBookmarkedEventRefs(new Set(allEventRefs));
    fetchAndHydratePacks(allAdrefs);
  };

  const fetchBookmarks = () => {
    if (!user) return;
    collectOnce([{ kinds: [10003], authors: [user.pubkey], limit: 1 }]).then((evts) => {
      for (const event of evts) {
        setBookmarks10003((prev) => {
          if (!prev || event.created_at > prev.created_at) {
            processBookmarksEvent(event);
            return event;
          }
          return prev;
        });
      }
    });
  };

  // The latest kind-10003, with a durable fallback — mirroring followPubkey's
  // contact-list handling. If the in-memory copy is missing/stale (a fetch that
  // raced a network error resolves empty, and the account-reset effect also
  // clears it) we must still build on top of the real list, never on top of
  // nothing.
  const fetchLatestBookmarks = async (): Promise<Event | null> => {
    if (!user) return null;
    const evts = await collectOnce([
      { kinds: [10003], authors: [user.pubkey], limit: 1 },
    ]);
    if (evts.length > 0) {
      return evts.sort((a, b) => b.created_at - a.created_at)[0];
    }
    try {
      const raw = localStorage.getItem(`pollerama:bookmarks:${user.pubkey}`);
      if (!raw) return null;
      return JSON.parse(raw) as Event;
    } catch {
      return null;
    }
  };

  // Re-merge a fresher list with the current sets, then apply a delta. Reads
  // BOTH ref spellings we may find on disk: the current format (e-tags for
  // plain events, a-refs for addressable kinds) and legacy a-refs
  // (`kind:pubkey:<event-id>` written by earlier versions), which normalize to
  // plain event ids here — so the migration to NIP-51 tags happens on the next
  // publish without losing anything.
  interface BookmarkDelta {
    addRefs?: string[];
    removeRefs?: string[];
    addPacks?: string[];
    removePacks?: string[];
  }

  const mergeBookmarks = async (
    existing: Event | null,
    delta: BookmarkDelta = {},
  ): Promise<{ packAdrefs: string[]; eventRefs: string[] }> => {
    let existingPacks: string[] = [];
    if (existing?.content) {
      try {
        const signer = await signerManager.getSigner();
        const decrypted = await signer.nip44Decrypt!(user!.pubkey, existing.content);
        const privateTags: string[][] = JSON.parse(decrypted);
        if (Array.isArray(privateTags)) {
          existingPacks = privateTags
            .filter((t) => Array.isArray(t) && t[0] === "a" && t[1]?.startsWith("39089:"))
            .map((t) => t[1]);
        }
      } catch {
        // Fall back to public tags below
      }
    }
    const aTags = (existing?.tags ?? []).filter((t) => (t[0] === "a" || t[0] === "e") && t[1]);
    existingPacks = Array.from(
      new Set([
        ...existingPacks,
        ...aTags.filter((t) => t[0] === "a" && t[1].startsWith("39089:")).map((t) => t[1]),
      ]),
    );
    const existingRefs = Array.from(
      new Set([
        // Legacy event a-refs normalize to their event id; foreign addressable
        // a-refs (and anything unrecognized) pass through untouched.
        ...aTags
          .filter((t) => t[0] === "a" && !t[1].startsWith("39089:"))
          .map((t) => normalizeBookmarkRef(t[1])),
        // Plain-event bookmarks, ours (current format) and other NIP-51 clients'.
        ...aTags.filter((t) => t[0] === "e").map((t) => t[1]),
      ]),
    );
    let packAdrefs = Array.from(new Set([...existingPacks, ...(delta.addPacks ?? [])]));
    let eventRefs = Array.from(new Set([...existingRefs, ...(delta.addRefs ?? [])]));
    if (delta.removePacks?.length) packAdrefs = packAdrefs.filter((p) => !delta.removePacks!.includes(p));
    if (delta.removeRefs?.length) eventRefs = eventRefs.filter((r) => !delta.removeRefs!.includes(r));
    return { packAdrefs, eventRefs };
  };

  // Every kind-10003 publication runs through this queue: each mutation
  // re-fetches the freshest list and applies its delta, so rapid toggles or
  // racing pack/event updates can never interleave read-modify-write cycles
  // and drop each other's changes.
  const bookmarkMutationQueue = useRef<Promise<unknown>>(Promise.resolve());
  const enqueueBookmarkMutation = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const next = bookmarkMutationQueue.current.then(fn, fn);
      bookmarkMutationQueue.current = next.catch(() => undefined);
      return next;
    },
    [],
  );

  const buildAndPublishBookmarks = async (
    delta: BookmarkDelta = {},
  ): Promise<{ signed: Event; refs: string[]; packs: string[] }> => {
    // Never build on top of nothing when we know a real list exists: the
    // initial fetch can resolve empty after a network error (or the account-
    // reset effect clears the state), and a lone bookmark would then clobber
    // it. Re-fetch the latest first and merge — the codebase's existing
    // followPubkey contacts-list pattern.
    const latest = await fetchLatestBookmarks();
    const fresh = latest ?? bookmarks10003;
    const merged = await mergeBookmarks(fresh, delta);

    const signer = await signerManager.getSigner();
    const pubkey = await signer.getPublicKey();
    const privateTags = merged.packAdrefs.map((a) => ["a", a]);
    const encrypted = await signer.nip44Encrypt!(pubkey, JSON.stringify(privateTags));

    // NIP-51 tag spelling: plain events go out as `e` tags, addressable kinds
    // as canonical a-refs. Tags that are neither of ours (d, title, … on
    // curated sets) are carried over untouched.
    const otherTags = (fresh?.tags ?? []).filter((t) => t[0] !== "a" && t[0] !== "e");
    const refTags = merged.eventRefs.map((r) => (HEX64.test(r) ? ["e", r] : ["a", r]));

    // Skip the publish entirely when the delta changes nothing — a redundant
    // toggle would otherwise bump created_at and re-broadcast the same list.
    // (`before` is the merged state with an empty delta, i.e. the normalized
    // current list; identical lengths + sets ⇒ nothing to write.)
    const before = await mergeBookmarks(fresh);
    const same =
      before.eventRefs.length === merged.eventRefs.length &&
      before.packAdrefs.length === merged.packAdrefs.length;
    if (same && fresh) {
      return { signed: fresh, refs: merged.eventRefs, packs: merged.packAdrefs };
    }

    // Strictly newer than both wall-clock and any known existing list, so the
    // published event wins over the older one on relay ordering.
    const baseTs = Math.max(latest?.created_at ?? 0, bookmarks10003?.created_at ?? 0);
    const template: EventTemplate = {
      kind: 10003,
      created_at: Math.max(Math.floor(Date.now() / 1000), baseTs + 1),
      tags: [...otherTags, ...refTags],
      content: encrypted,
    };
    const signed = await signer.signEvent(template);
    // Durable copy so a write made while the store is empty has something to
    // fall back on.
    try {
      if (user) {
        localStorage.setItem(
          `pollerama:bookmarks:${user.pubkey}`,
          JSON.stringify(signed),
        );
      }
    } catch {
      // best-effort persistence
    }
    await dataLayer.publishEvent(signed);
    return { signed, refs: merged.eventRefs, packs: merged.packAdrefs };
  };

  // All four mutations run through enqueueBookmarkMutation so concurrent calls
  // serialize; each one's merge re-reads the freshest list, so nothing is lost.
  const bookmarkFollowPack = (packEvent: Event): Promise<void> => {
    const identifier = packEvent.tags.find((t) => t[0] === "d")?.[1] || "";
    const adref = `39089:${packEvent.pubkey}:${identifier}`;
    if (!adref || adref === "39089:") return Promise.resolve();
    return enqueueBookmarkMutation(async () => {
      const { signed, packs } = await buildAndPublishBookmarks({ addPacks: [adref] });
      setBookmarks10003(signed);
      setBookmarkedPackKeys(new Set(packs));
      handleListEvent(packEvent);
    });
  };

  const unbookmarkFollowPack = (packEvent: Event): Promise<void> => {
    const identifier = packEvent.tags.find((t) => t[0] === "d")?.[1] || "";
    const adref = `39089:${packEvent.pubkey}:${identifier}`;
    return enqueueBookmarkMutation(async () => {
      const { signed, packs } = await buildAndPublishBookmarks({ removePacks: [adref] });
      setBookmarks10003(signed);
      setBookmarkedPackKeys(new Set(packs));
    });
  };

  const bookmarkEvent = (event: Event): Promise<void> => {
    const ref = eventRefOf(event);
    return enqueueBookmarkMutation(async () => {
      const { signed, refs } = await buildAndPublishBookmarks({ addRefs: [ref] });
      setBookmarks10003(signed);
      setBookmarkedEventRefs(new Set(refs));
      if (event.kind === 39089) handleListEvent(event);
    });
  };

  const unbookmarkEvent = (event: Event): Promise<void> => {
    const ref = eventRefOf(event);
    return enqueueBookmarkMutation(async () => {
      const { signed, refs } = await buildAndPublishBookmarks({ removeRefs: [ref] });
      setBookmarks10003(signed);
      setBookmarkedEventRefs(new Set(refs));
    });
  };

  // ── 2-degree expansion helpers (opt-in; see WOT_TWO_DEGREE_KEY) ──────────

  /** Rank the worker's 2nd-degree candidates for the hop-2 fetch: strongest
   * trust first, capped. Recommendations already exclude own follows + self,
   * so every source here is genuinely new (their lists were never fetched). */
  const rankByTrustForHop2 = (
    recommendations: WotRecommendation[],
    ownFollows: string[],
    cap: number
  ): string[] => {
    const followed = new Set(ownFollows);
    return recommendations
      .filter((r) => !followed.has(r.pubkey))
      .slice(0, cap)
      .map((r) => r.pubkey);
  };

  /** Fetch kind-3 of `sources` in relay-safe chunks, aggregate through a fresh
   * worker pass seeded with `seedUnion`, and hand the enlarged result to
   * `onDone`. Quality over quantity: sources are pre-sorted best-first, and
   * later chunks are dropped if the quiet-window between chunks is exceeded —
   * the cap bounds worst-case network work. A capped hop is reported as such
   * so its result is stored as provisional and retried, rather than trusted as
   * the final network for the full TTL. */
  const fetchSecondHop = (
    accountPubkey: string,
    sources: string[],
    seedUnion: string[],
    onDone: (result: {
      union: string[];
      serializedIndex: string;
      recommendations: WotRecommendation[];
      size: number;
      // True if the whole-hop hard cap fired, i.e. later chunks were dropped
      // and the result may be partial.
      capped: boolean;
    }) => void
  ) => {
    const chunks: string[][] = [];
    for (let i = 0; i < sources.length; i += WOT_TWO_DEGREE_CHUNK) {
      chunks.push(sources.slice(i, i + WOT_TWO_DEGREE_CHUNK));
    }

    const worker = new Worker(new URL("../utils/wot-worker.ts", import.meta.url), {
      type: "module",
    });
    wotWorkerRef.current = worker;
    worker.postMessage({
      type: "init",
      seedUnion,
      // Own follows join the "excluded from recs" set for hop 2 (their lists
      // were already ingested; keep their edges out of the fresh index).
      follows: user?.follows ?? [],
      self: accountPubkey,
    });

    let committed = false;
    let capped = false;
    let quietTimer: ReturnType<typeof setTimeout> | null = null;

    const commit = () => {
      if (committed) return;
      committed = true;
      if (quietTimer) clearTimeout(quietTimer);
      clearTimeout(hardTimer);
      handle.unobserve();
      worker.postMessage({ type: "commit" });
    };

    worker.onmessage = (e: MessageEvent) => {
      const msg = e.data;
      if (msg.type === "progress") {
        setWotProfileCount(msg.size);
        return;
      }
      if (msg.type !== "result") return;
      worker.terminate();
      if (wotWorkerRef.current === worker) wotWorkerRef.current = null;
      onDone({
        union: msg.union as string[],
        serializedIndex: msg.serializedIndex as string,
        recommendations: (msg.recommendations ?? []) as WotRecommendation[],
        size: msg.size as number,
        capped,
      });
    };

    // Chunked observe: re-declare the filter with the next author chunk after
    // each quiet period, so one standing interest covers all chunks without
    // a per-chunk EOSE race. The hard timer bounds the whole hop.
    let chunkIdx = 0;
    const declareNextChunk = () => {
      if (chunkIdx >= chunks.length) return;
      const chunk = chunks[chunkIdx++];
      const filter: Filter = { kinds: [3], authors: chunk };
      if (typeof handle.update === "function") {
        handle.update([filter]);
      }
    };

    let handle: { unobserve: () => void; update?: (filters: Filter[]) => void };
    handle = dataLayer.observe(
      [{ kinds: [3], authors: chunks[0] }],
      {
        onEvent: (event: Event) => {
          worker.postMessage({
            type: "event",
            pubkey: event.pubkey,
            tags: event.tags,
          });
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(() => {
            // Stream quiet: send the next chunk if any, else commit.
            if (chunkIdx < chunks.length) {
              declareNextChunk();
              // Give the next chunk its own quiet window (reset by onEvent).
              quietTimer = setTimeout(commit, 4000);
            } else {
              commit();
            }
          }, 1500);
        },
      }
    );

    // Whole-hop hard cap: 45s covers 5 chunks (2000 authors) at ~8s each.
    const hardTimer = setTimeout(() => {
      capped = true;
      commit();
    }, 45000);
  };

  /** Second-hop completion bookkeeping: clear the in-flight flags exactly
   * like the first pass does. */
  const setWotInFlightDone = () => {
    wotInFlightRef.current = false;
    setIsFetchingWoT(false);
  };

  /** Fold in a freshly computed WoT result. The union set obeys a strict
   * never-shrink rule: a result smaller than the largest union already held
   * for this account means a sparse or partial fetch (slow relays, a dropped
   * or interrupted hop-2 chunk, the hard cap firing mid-stream) and must
   * neither replace the live network nor become the cache's seed again.
   *
   * `complete` records whether the run actually finished (all/settled first-hop
   * sources + any configured 2-degree hop). A provisional result is still
   * applied when it is at least as large as the previous best, but it is stored
   * with `complete: false` so the next launch recomputes instead of trusting a
   * partial network for the full 5-day TTL. */
  const applyWotResult = (
    accountPubkey: string,
    union: string[],
    serializedIndex: string,
    recommendations: WotRecommendation[],
    complete: boolean,
  ) => {
    if (union.length === 0) return;
    const best = wotBestUnionRef.current.length;
    if (union.length < best) {
      // Keep the larger existing union/index live and in the cache, and retry
      // on the next recompute rather than baking the sparse result in as the
      // new baseline seed.
      return;
    }

    const nextIndex = deserializeNetworkIndex(serializedIndex);
    // A provisional run can have a good union (seeded from cache) but very few
    // edges. Don't wipe a richer index with it; a completed run is authoritative.
    if (complete || nextIndex.size >= networkIndexRef.current.size) {
      networkIndexRef.current = nextIndex;
      recommendationsRef.current = recommendations;
      setWotIndexVersion((v) => v + 1);
    }

    wotBestUnionRef.current = union;
    setWotProfileCount(union.length);
    const now = Date.now();
    void putWotCache({
      pubkey: accountPubkey,
      union,
      serializedIndex,
      recommendations,
      time: now,
      complete,
    });
    setWotLastComputed(now);
    setUser((prev) =>
      prev ? ({ ...prev, webOfTrust: new Set(union) } as User) : null,
    );
  };

  const subscribeToContacts = (force = false) => {
    if (!user || !user.follows?.length) return;
    // Guard against concurrent subscriptions: webOfTrust isn't set on `user`
    // until EOSE, so the triggering effect could otherwise fire again mid-fetch.
    if (wotInFlightRef.current) return;
    wotAttemptedRef.current = true;
    // Claim the in-flight slot synchronously, before the async cache read below,
    // so the triggering effect can't re-enter during the await.
    wotInFlightRef.current = true;

    const pubkey = user.pubkey;
    const follows = user.follows;
    const seedFromUser = user.webOfTrust ? Array.from(user.webOfTrust) : [];

    // Background fetch: pull kind-3 lists from every follow and build both the
    // union set and the inverted "network index". The aggregation + serialization
    // run in a dedicated worker (see src/utils/wot-worker.ts) — doing it inline
    // used to loop every `p` tag of up to 500 lists on the UI thread and hang it.
    // The main thread here only forwards raw events and persists the result.
    const startFetch = (seedUnion: string[]) => {
      setWotProfileCount(0);
      setIsFetchingWoT(true); // Drives the non-blocking progress in Network settings.

      // No `limit`: kind-3 is replaceable (one per author), but the data layer
      // applies `limit` to the *whole* result across all authors. With 500 it
      // silently truncated a 900-follow list to the 500 newest contact lists,
      // which is exactly how a first hop ends up looking contact-list-sized.
      const filter: Filter = { kinds: [3], authors: follows };

      const worker = new Worker(new URL("../utils/wot-worker.ts", import.meta.url), {
      type: "module",
    });
      wotWorkerRef.current = worker;
      // Seed the union with whatever we already have so a sparse fetch can only
      // ever add to the web of trust, never shrink it (e.g. a backfill that comes
      // back with fewer contact lists must not wipe a good cached union). `follows`
      // + `self` let the worker exclude already-followed/own pubkeys from the
      // follow-recommendation list it builds at commit.
      worker.postMessage({
        type: "init",
        seedUnion: Array.from(new Set<string>(seedUnion)),
        follows,
        self: pubkey,
      });

      // Under the dataLayer contract the local EOSE fires before the worker's
      // upstream fetch returns the contact lists, so we can't commit on EOSE
      // (that would persist an empty/stale union and tear down the fetch). Instead
      // we keep the interest open and ask the worker to commit once the stream
      // goes quiet, with a hard cap so the computation can never hang.
      let committed = false;
      // True when the hard cap fired rather than the stream settling. A capped
      // run is partial by definition and must not become the trusted baseline.
      let hardCapped = false;
      let quietTimer: ReturnType<typeof setTimeout> | null = null;

      const commit = () => {
        if (committed) return;
        committed = true;
        if (quietTimer) clearTimeout(quietTimer);
        clearTimeout(hardTimer);
        handle.unobserve();
        // The worker replies with the finished union + serialized index; everything
        // heavy (Set/Map building, JSON stringify) already happened off-thread.
        worker.postMessage({ type: "commit" });
      };

      worker.onmessage = (e: MessageEvent) => {
        const msg = e.data;
        if (msg.type === "progress") {
          setWotProfileCount(msg.size);
          return;
        }
        if (msg.type !== "result") return;

        worker.terminate();
        if (wotWorkerRef.current === worker) wotWorkerRef.current = null;
        wotInFlightRef.current = false;
        setIsFetchingWoT(false);

        const union: string[] = msg.union;
        const recommendations: WotRecommendation[] = msg.recommendations ?? [];
        const sourceCount: number = msg.sourceCount ?? 0;
        // A first hop is settled only if it wasn't cut off by the hard cap and
        // we saw contact lists for a meaningful share of the user's follows.
        // Otherwise its union still raises the live network (never-shrink) but
        // it is stored as provisional so the next launch retries the fetch.
        const settledSources =
          sourceCount >= Math.ceil(follows.length * WOT_SOURCE_SETTLE_RATIO);
        const firstHopComplete = !hardCapped && settledSources;

        // ── opt-in second hop ────────────────────────────────────────────
        // "Expand to 2 degrees": fetch the kind-3 contact lists of the
        // friends-of-friends this round revealed (top-trust first, chunked
        // to relay-safe author lists, hard-capped), feed the results into a
        // fresh worker pass, and commit the enlarged union with the same
        // grow-only seed rule. The user's own follows' lists were already
        // fetched by the first pass; hop-2 only adds new sources.
        const hop2Sources =
          wotTwoDegrees && union.length > 0
            ? rankByTrustForHop2(
                recommendations,
                follows,
                WOT_TWO_DEGREE_MAX_SOURCES
              )
            : [];
        const hop2WillRun = hop2Sources.length > 0;

        // Apply under the never-shrink rule (see applyWotResult): this pass
        // commits *before* the optional 2-degree hop, so a sparse 1-degree
        // result must not demote the network already live. It is only marked
        // complete when no hop is pending.
        applyWotResult(
          pubkey,
          union,
          msg.serializedIndex,
          recommendations,
          firstHopComplete && !hop2WillRun
        );

        if (hop2WillRun) {
          // Own the in-flight flag for the hop so a manual recompute can't
          // double-spawn workers mid-expansion.
          wotInFlightRef.current = true;
          setIsFetchingWoT(true);
          // Seed from the *best* union, not just this (possibly sparse) pass:
          // otherwise a partial first hop re-seeds the expansion below the
          // network we already hold and the hop has to climb back to it.
          const hop2Seed =
            union.length >= wotBestUnionRef.current.length
              ? union
              : wotBestUnionRef.current;
          fetchSecondHop(pubkey, hop2Sources, hop2Seed, (hop2Result) => {
            setWotInFlightDone();
            // Same never-shrink rule: a partially-delivered hop-2 that didn't
            // re-grow the union past what we've already held must not demote
            // it (that previously baked the shrunken union in as the seed).
            // The final record is only complete if the first hop settled too.
            applyWotResult(
              pubkey,
              hop2Result.union,
              hop2Result.serializedIndex,
              hop2Result.recommendations,
              firstHopComplete && !hop2Result.capped
            );
          });
        }
      };

      const handle = dataLayer.observe([filter], {
        onEvent: (event: Event) => {
          // Forward to the worker; it owns the union/index aggregation. We keep
          // main-thread work to a single postMessage per event.
          worker.postMessage({
            type: "event",
            pubkey: event.pubkey,
            tags: event.tags,
          });
          // Commit ~1.5s after the stream goes quiet.
          if (quietTimer) clearTimeout(quietTimer);
          quietTimer = setTimeout(commit, 1500);
        },
      });

      // Hard cap: commit no later than this even if events keep dribbling in.
      // The relay layer EOSEs around 8s; 15s leaves room for slow relays while
      // still bounding the computation. A run that hits this cap is partial.
      const hardTimer = setTimeout(() => {
        hardCapped = true;
        commit();
      }, WOT_FIRST_HOP_HARD_CAP_MS);
    };

    // Read the cache (IndexedDB, async), migrating any legacy localStorage copy
    // on first run, then either hydrate from it or kick off the worker fetch.
    void (async () => {
      let cached = await getWotCache(pubkey);
      if (!cached) {
        const migrated = migrateLegacyWotCache(pubkey);
        if (migrated) {
          cached = migrated;
          void putWotCache(migrated);
        }
      }

      if (cached?.time) setWotLastComputed(cached.time);

      // Seed the never-shrink tracker from whatever we already hold — the
      // cached union or the in-memory network, whichever is larger (a silent
      // cache write can leave the two diverged).
      const held = cached && Array.isArray(cached.union) ? cached.union : [];
      const candidate =
        held.length >= seedFromUser.length ? held : seedFromUser;
      if (candidate.length > wotBestUnionRef.current.length) {
        wotBestUnionRef.current = candidate;
      }

      // Transitional: caches written before the `complete` flag existed were
      // trusted forever within the TTL, including ones a sparse first hop had
      // shrunk to roughly the contact-list size. With 2-degree expansion on, a
      // union that is not even larger than the follow list is almost certainly
      // such a partial result — recompute it now instead of waiting out the TTL.
      const legacyPartialCache =
        wotTwoDegrees &&
        follows.length >= 100 &&
        !!cached &&
        cached.complete === undefined &&
        cached.union.length <= follows.length;

      // Only trust a non-empty, *complete* cache within TTL. An empty array is
      // never a valid result, and `complete: false` marks a partial run (a
      // provisional 1-degree pass, a hard-capped fetch) that must retry rather
      // than sit shrunken for the whole 5 days. `force` (manual recompute /
      // turning on 2-degree expansion) skips this check entirely so the caller
      // can't be defeated by the TTL-clearing write landing late.
      const cacheValid =
        !legacyPartialCache &&
        isWotCacheFresh(cached, WOT_TTL, Date.now(), force);

      if (cacheValid) {
        // The union set powers the "in your wider network" check — restore it now.
        setUser((prev: User | null) =>
          prev ? { ...prev, webOfTrust: new Set(cached!.union) } : null,
        );
        setWotProfileCount(cached!.union.length);

        if (cached!.serializedIndex) {
          try {
            networkIndexRef.current = deserializeNetworkIndex(cached!.serializedIndex);
            // Restore cached follow suggestions if present. Absent for users whose
            // cache predates this feature — they'll populate on the next compute.
            recommendationsRef.current = cached!.recommendations ?? [];
            setWotIndexVersion((v) => v + 1);
            wotInFlightRef.current = false;
            return; // Fully hydrated from cache — no network needed.
          } catch {
            // Corrupt index — fall through and rebuild it.
          }
        }
        // Existing flat-list user (cached union but no index): silently backfill
        // the index below. The union is already live, so this isn't user-visible.
      }

      // Seed the worker run with whichever already-hold union is larger so a
      // recompute always grows from our best known network.
      startFetch(candidate);
    })();
  };

  // Manual refresh from the Network settings panel. `force` bypasses the
  // cache-validity check directly; clearing the TTL first and then reading was
  // racy (the async clear could land after the read, so the "recompute" just
  // re-hydrated the old result). The union is still read from the cache and
  // used as the seed, so a recompute can only grow it.
  const recomputeWebOfTrust = () => {
    if (!user?.pubkey || wotInFlightRef.current) return;
    wotAttemptedRef.current = false;
    subscribeToContacts(true);
  };

  // The "Expand to 2 degrees" switch promises to trigger a compute. The setter
  // only persists the flag (+ busts the TTL); run the actual recompute here
  // when it flips on. Turning it off does nothing: the hop only ever added
  // pubkeys, and the seed rule means shrinking back keeps them.
  const prevWotTwoDegreesRef = useRef(wotTwoDegrees);
  useEffect(() => {
    const wasOn = prevWotTwoDegreesRef.current;
    prevWotTwoDegreesRef.current = wotTwoDegrees;
    if (!wotTwoDegrees || wasOn) return;
    if (!user?.follows?.length || wotInFlightRef.current) return;
    wotAttemptedRef.current = false;
    subscribeToContacts(true);
    // `subscribeToContacts` is recreated every render on purpose; this effect
    // should only fire when the switch changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wotTwoDegrees]);

  const getNetworkFollowers = useCallback(
    (pk: string): string[] => {
      const sources = networkIndexRef.current.get(pk);
      return sources ? Array.from(sources) : [];
    },
    // Recreated whenever the index changes so consumers depending on this
    // function (in effect/memo deps) recompute once it's ready.
    [wotIndexVersion], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const getTrustScore = useCallback(
    (pk: string): number => networkIndexRef.current.get(pk)?.size ?? 0,
    [wotIndexVersion], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const rankByTrust = useCallback(
    (pubkeys: string[]): string[] => {
      const idx = networkIndexRef.current;
      // Stable sort by descending score; ties keep their original order.
      return pubkeys
        .map((pk, i) => ({ pk, i, score: idx.get(pk)?.size ?? 0 }))
        .sort((a, b) => b.score - a.score || a.i - b.i)
        .map((e) => e.pk);
    },
    [wotIndexVersion], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const getFollowRecommendations = useCallback(
    (limit?: number): WotRecommendation[] => {
      // Re-filter against the current follow list so anyone followed since the
      // last compute drops off without waiting for a recompute. (Already-sorted.)
      const followed = new Set(user?.follows ?? []);
      const recs = recommendationsRef.current.filter((r) => !followed.has(r.pubkey));
      return limit != null ? recs.slice(0, limit) : recs;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [wotIndexVersion, user?.follows],
  );

  const fetchMyTopics = async () => {
    if (!user) return;

    const signer = signerManager.getSigner().catch(() => null);
    if (!signer) return;

    const evts = await collectOnce([
      { kinds: [10015], authors: [user.pubkey], limit: 1 },
    ]);
    if (evts.length === 0) {
      if (!myTopicsEvent) setMyTopicsEvent(null);
      return;
    }
    for (const event of evts) {
      if (myTopicsEvent && event.created_at <= myTopicsEvent.created_at) continue;
      setMyTopicsEvent(event);
      processMyTopicsFromEvent(event);
    }
  };

  const processMyTopicsFromEvent = async (event: Event) => {
    const topics = new Set<string>();

    // Parse "t" tags from the event
    event.tags.forEach((tag) => {
      if (tag[0] === "t" && tag[1]) {
        topics.add(tag[1]);
      }
    });
    // Decrypt and parse content if available
    if (event.content) {
      try {
        const signer = await signerManager.getSigner();
        if (!signer) return;
        const decrypted = await signer.nip44Decrypt!(
          user!.pubkey,
          event.content,
        );
        const contentTags = JSON.parse(decrypted);
        if (Array.isArray(contentTags)) {
          contentTags.forEach((tag: any) => {
            if (Array.isArray(tag) && tag[0] === "t" && tag[1]) {
              topics.add(tag[1]);
            }
          });
        }
      } catch (e) {
        console.error("Failed to decrypt topics content:", e);
      }
    }

    setMyTopics(topics);
  };

  useEffect(() => {
    if (!user) return;
    // Wait for the worker's cache so these one-shot reads resolve on the first
    // pass instead of EOSE-ing cold and retrying after hydration.
    if (!hydrated) return;
    if (user) {
      if (!packsHandleRef.current) fetchLists();
      // Always keep a standing kind-3 subscription open to revalidate the
      // contact list against relays — NOT just when follows is empty. Cached
      // follows (seeded from localStorage on login) make `user.follows`
      // non-empty, so gating on emptiness meant a stale cache was never
      // refreshed and stayed stale forever (button stuck on "Follow").
      // `fetchContacts` is idempotent (unobserves the prior handle first) and
      // `handleContactListEvent` only commits genuinely newer lists, so this is
      // safe to (re)run; the ref guard keeps it to one subscription per account.
      if (!contactHandleRef.current) fetchContacts();
      if (!wotAttemptedRef.current && (!user.webOfTrust || user.webOfTrust.size === 0))
        subscribeToContacts();
      if (!myTopics) fetchMyTopics();
      if (bookmarkedPackKeys.size === 0 && !bookmarks10003) fetchBookmarks();
    }
    // `relayRefresh` re-runs these one-shot fetches after the worker hydrates, so
    // a kind-3/list/bookmark read that EOSE'd on a cold store retries against the
    // populated one — the guards above keep it to only what's still missing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lists, myTopics, user, hydrated, relayRefresh]);

  // Warm profile cache with followed pubkeys
  useEffect(() => {
    if (!user?.follows?.length) return;
    for (const pubkey of user.follows) {
      if (!profiles.has(pubkey)) {
        fetchUserProfileThrottled(pubkey);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.follows]);

  // Read the latest kind-10015 (interests). collectOnce keeps the interest open
  // across the worker's upstream fetch — committing on the instant local EOSE
  // would read an empty list and wipe the user's existing topics on write.
  const fetchLatestInterests = async (pubkey: string): Promise<Event | null> => {
    const evts = await collectOnce([
      { kinds: [10015], authors: [pubkey], limit: 1 },
    ]);
    return evts.sort((a, b) => b.created_at - a.created_at)[0] ?? null;
  };

  const addTopicToMyTopics = async (topic: string): Promise<void> => {
    const signer = await signerManager.getSigner();
    if (!signer) throw Error("No signer available");

    const pubkey = await signer.getPublicKey();
    const existingEvent = await fetchLatestInterests(pubkey);
    const tags = existingEvent?.tags ?? [];

    // Already present — nothing to do.
    if (tags.some((tag) => tag[0] === "t" && tag[1] === topic)) return;

    const eventTemplate: EventTemplate = {
      kind: 10015,
      created_at: Math.floor(Date.now() / 1000),
      tags: [...tags, ["t", topic]],
      content: existingEvent?.content ?? "",
    };

    const signed = await signer.signEvent(eventTemplate);
    await dataLayer.publishEvent(signed);
    processMyTopicsFromEvent(signed);
    fetchMyTopics();
  };

  const removeTopicFromMyTopics = async (topic: string): Promise<void> => {
    const signer = await signerManager.getSigner();
    if (!signer) throw Error("No signer available");

    const pubkey = await signer.getPublicKey();
    const existingEvent = await fetchLatestInterests(pubkey);
    const oldTags = existingEvent?.tags ?? [];
    const newTags = oldTags.filter(
      (tag) => !(tag[0] === "t" && tag[1] === topic),
    );

    // Nothing changed — topic wasn't there.
    if (newTags.length === oldTags.length) return;

    const eventTemplate: EventTemplate = {
      kind: 10015,
      created_at: Math.floor(Date.now() / 1000),
      tags: newTags,
      content: existingEvent?.content ?? "",
    };

    const signed = await signer.signEvent(eventTemplate);
    await dataLayer.publishEvent(signed);
    processMyTopicsFromEvent(signed);
    fetchMyTopics();
  };

  const addPendingFollow = (pk: string) =>
    setPendingFollows((s) => new Set(s).add(pk));
  const removePendingFollow = (pk: string) =>
    setPendingFollows((s) => {
      const next = new Set(s);
      next.delete(pk);
      return next;
    });

  // Strictly newer than both wall-clock and the fetched list, so a same-second
  // second follow can't tie the newness gate and get dropped.
  const nextContactListTimestamp = (contactEvent: Event | null) =>
    Math.max(
      Math.floor(Date.now() / 1000),
      (contactEvent?.created_at ?? 0) + 1,
    );

  const followPubkey = async (
    pubkeyToAdd: string,
    opts?: { allowEmptyContactList?: boolean },
  ): Promise<"ok" | "no-contact-list"> => {
    if (!user) {
      requestLogin();
      return "ok";
    }

    // Never risk publishing a single-follow kind-3 that clobbers a real list we
    // just failed to fetch in time: every feed is powered by the contact list, so
    // a lost list means dead feeds at next startup. Fall back to the durable cache
    // before treating this as a genuinely empty list.
    const contactEvent =
      (await fetchLatestContactList()) ??
      readCachedContacts(user.pubkey)?.event ??
      null;
    if (!contactEvent && !opts?.allowEmptyContactList) {
      return "no-contact-list";
    }

    const existingTags = contactEvent?.tags || [];
    const pTags = existingTags.filter(([t]) => t === "p").map(([, pk]) => pk);
    if (pTags.includes(pubkeyToAdd)) {
      // Already following per the authoritative fetched list, but the UI's
      // `user.follows`/cache may be stale (e.g. followed from another client),
      // which leaves the button stuck on "Follow" and every click a silent
      // no-op. Reconcile UI + cache so the button flips to "Following".
      if (contactEvent) await handleContactListEvent(contactEvent);
      return "ok";
    }

    addPendingFollow(pubkeyToAdd);
    try {
      const newEvent: EventTemplate = {
        kind: 3,
        created_at: nextContactListTimestamp(contactEvent),
        tags: [...existingTags, ["p", pubkeyToAdd]],
        content: contactEvent?.content || "",
      };
      const signer = await signerManager.getSigner();
      const signed = await signer.signEvent(newEvent);
      await dataLayer.publishEvent(signed);
      // Commit to the durable localStorage cache + in-memory follows + lists map
      // via the same path a network-received list takes. This is what the ad-hoc
      // write sites skipped, leaving the cache stale on the next launch.
      await handleContactListEvent(signed);
    } finally {
      removePendingFollow(pubkeyToAdd);
    }
    return "ok";
  };

  const unfollowContact = async (pubkeyToRemove: string): Promise<void> => {
    if (!user) return;
    addPendingFollow(pubkeyToRemove);
    try {
      const contactEvent = await fetchLatestContactList();
      const existingTags = contactEvent?.tags || [];
      const updatedTags = existingTags.filter(
        ([t, pk]) => !(t === "p" && pk === pubkeyToRemove),
      );
      const newEvent: EventTemplate = {
        kind: 3,
        created_at: nextContactListTimestamp(contactEvent),
        tags: updatedTags,
        content: contactEvent?.content || "",
      };
      const signer = await signerManager.getSigner();
      const signed = await signer.signEvent(newEvent);
      await dataLayer.publishEvent(signed);
      // Same durable commit as follow — without this the removal never reaches
      // the localStorage cache and reappears on next launch.
      await handleContactListEvent(signed);
    } finally {
      removePendingFollow(pubkeyToRemove);
    }
  };

  return (
    <ListContext.Provider
      value={{
        lists,
        selectedList,
        handleListSelected,
        fetchLatestContactList,
        followPubkey,
        unfollowContact,
        pendingFollows,
        myTopics,
        addTopicToMyTopics,
        removeTopicFromMyTopics,
        bookmarkedPackKeys,
        bookmarkFollowPack,
        unbookmarkFollowPack,
        bookmarkedEventRefs,
        bookmarkEvent,
        unbookmarkEvent,
        fetchAndHydratePacks,
        publishFollowPack,
        deleteFollowPack,
        getNetworkFollowers,
        getTrustScore,
        rankByTrust,
        getFollowRecommendations,
        isFetchingWoT,
        wotProfileCount,
        wotLastComputed,
        recomputeWebOfTrust,
        wotTwoDegrees,
        setWotTwoDegrees,
      }}
    >
      {children}
    </ListContext.Provider>
  );
}
