import type { Event, EventTemplate } from "nostr-tools";
import { dataLayer } from "@formstr/local-relay";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { signerManager } from "../../singletons/Signer/SignerManager";
import { NOSTR_EVENT_KINDS } from "../../constants/nostr";
import { encryptGameText } from "./gameCrypto";
import type {
  BotDepth,
  ChessColor,
  ChessResult,
  ChessResultReason,
} from "./engine";
import { resultForColor } from "./engine";
import {
  CHESS_START_RATING,
  DEFAULT_TRUST_FACTOR,
  computeRatingPair,
  trustFactor,
} from "./ratingMath";

/**
 * Chess protocol kinds.
 *
 * - Challenge / join / result / training are addressable (parameterized
 *   replaceable) so one event per author per game survives relay replacement.
 * - Moves are a normal immutable kind (NOT in the 30000-39999 range): a move
 *   list must never be collapsed by replaceable-event semantics.
 *
 * See docs/chess-feature.md for the full event schema and verification rules.
 */
export const KIND_CHESS_MOVE = 1077;
export const KIND_CHESS_CHALLENGE = 33405;
export const KIND_CHESS_JOIN = 33406;
export const KIND_CHESS_RESULT = 33407;
export const KIND_CHESS_TRAINING = 33408;

export const CHESS_GAME_VERSION = "1.0.0";
export const CHESS_TOPIC = "chess";
export const CHESS_OPEN_TOPIC = "chess-open";
/** Sentinel `prev` for a player's first rated match. */
export const GENESIS_CERT = "genesis";

export interface ChessRatingAnchor {
  /** Rating before the game. */
  rating: number;
  /** Previous result-cert event id, or GENESIS_CERT for the first game. */
  prev: string;
  /** Number of rated games already completed (0 for a debut). */
  seq: number;

  // --- WoT trust proof (required for rated games) -------------------------
  /** The player's kind-3 contact-list event id at game start. */
  contactEvent?: string;
  contactCreatedAt?: number;
  /** The opponent's kind-3 contact-list event id pinned for the proof. */
  peerContactEvent?: string;
  peerContactCreatedAt?: number;
  /** The opponent this proof is about. */
  opponent?: string;
  /** Shared follows outside the pair (the trust score). */
  trustScore?: number;
  /** True only when both players follow each other in the pinned snapshots. */
  mutual?: boolean;
}

export type TrustedRatingAnchor = ChessRatingAnchor & {
  contactEvent: string;
  contactCreatedAt: number;
  peerContactEvent: string;
  peerContactCreatedAt: number;
  opponent: string;
  trustScore: number;
  mutual: boolean;
};

export function isTrustedAnchor(
  anchor: ChessRatingAnchor | null | undefined
): anchor is TrustedRatingAnchor {
  return Boolean(
    anchor &&
      anchor.contactEvent &&
      Number.isInteger(anchor.contactCreatedAt) &&
      anchor.peerContactEvent &&
      Number.isInteger(anchor.peerContactCreatedAt) &&
      anchor.opponent &&
      Number.isInteger(anchor.trustScore) &&
      anchor.mutual === true
  );
}

export function defaultRatingAnchor(): ChessRatingAnchor {
  return { rating: CHESS_START_RATING, prev: GENESIS_CERT, seq: 0 };
}

export interface ChessChallenge {
  event: Event;
  gameId: string;
  creator: string;
  white: string;
  black: string;
  rated: boolean;
  /** Listed in the public open-challenge feed. */
  open: boolean;
  /** Not listed publicly, but shareable by link (black is not pinned). */
  private: boolean;
  /** Moves are encrypted with the key in the invite link. */
  encrypted: boolean;
  cancelled: boolean;
  message: string;
  createdAt: number;
  anchor: ChessRatingAnchor | null;
}

export interface ChessJoin {
  event: Event;
  gameId: string;
  joiner: string;
  white: string;
  black: string;
  createdAt: number;
  anchor: ChessRatingAnchor | null;
}

export interface ChessMoveEvent {
  event: Event;
  gameId: string;
  author: string;
  ply: number;
  uci: string;
  fenBefore: string;
  createdAt: number;
  encrypted: boolean;
  /** Ciphertext for encrypted games; decrypted by the client with the link key. */
  ciphertext?: string;
}

export interface ChessResultContent {
  v: 1;
  game: string;
  white: string;
  black: string;
  result: ChessResult;
  reason: ChessResultReason;
  /** Set only when `reason` is "resignation". */
  resignedBy?: ChessColor;
  /** Id of the last move event, or "" for a resignation before any move. */
  moves: string;
  moveCount: number;
  rated: boolean;
  ratings: {
    whiteBefore: number;
    blackBefore: number;
    whiteAfter: number;
    blackAfter: number;
  };
  prev: { white: string; black: string };
  seq: { white: number; black: number };
  /** Pinned kind-3 contact-list snapshots proving the WoT handshake. */
  contact?: {
    white: string;
    black: string;
    whiteCreatedAt: number;
    blackCreatedAt: number;
  };
  trust?: {
    sharedFollows: number;
    mutual: boolean;
  };
  /** Present only on a rated encrypted result: reveals the key so verifiers can
   *  decrypt and replay the moves. Casual encrypted games omit it. */
  key?: string;
}

export interface ChessResultCert {
  event: Event;
  author: string;
  content: ChessResultContent;
}

export interface ChessTrainingRecord {
  event: Event;
  author: string;
  gameId: string;
  seed: string;
  playerColor: ChessColor;
  depth: BotDepth;
  result: ChessResult;
  moves: string[];
  fen: string;
  createdAt: number;
}

const RESULT_VALUES: ChessResult[] = ["1-0", "0-1", "1/2-1/2"];
const REASON_VALUES: ChessResultReason[] = [
  "checkmate",
  "stalemate",
  "insufficient",
  "fifty",
  "repetition",
  "resignation",
  "agreement",
];

function tagValue(event: Event, name: string): string | undefined {
  return event.tags.find((tag) => tag[0] === name)?.[1];
}

function tagValues(event: Event, name: string): string[] {
  return event.tags.filter((tag) => tag[0] === name).map((tag) => tag[1]);
}

export function anchorTags(anchor: ChessRatingAnchor): string[][] {
  const tags: string[][] = [
    ["rating", String(anchor.rating)],
    ["rating_prev", anchor.prev],
    ["rating_seq", String(anchor.seq)],
  ];
  if (anchor.contactEvent) tags.push(["contact_event", anchor.contactEvent]);
  if (anchor.contactCreatedAt !== undefined) {
    tags.push(["contact_created_at", String(anchor.contactCreatedAt)]);
  }
  if (anchor.peerContactEvent) tags.push(["peer_contact_event", anchor.peerContactEvent]);
  if (anchor.peerContactCreatedAt !== undefined) {
    tags.push(["peer_contact_created_at", String(anchor.peerContactCreatedAt)]);
  }
  if (anchor.opponent) tags.push(["opponent", anchor.opponent]);
  if (anchor.trustScore !== undefined) tags.push(["trust_score", String(anchor.trustScore)]);
  if (anchor.mutual !== undefined) tags.push(["mutual", anchor.mutual ? "true" : "false"]);
  return tags;
}

export function parseAnchor(event: Event): ChessRatingAnchor | null {
  const rating = Number(tagValue(event, "rating"));
  const prev = tagValue(event, "rating_prev");
  const seq = Number(tagValue(event, "rating_seq"));
  if (!Number.isFinite(rating) || rating < 0 || rating > 5000) return null;
  if (!prev) return null;
  if (!Number.isInteger(seq) || seq < 0) return null;

  const anchor: ChessRatingAnchor = { rating, prev, seq };
  const contactEvent = tagValue(event, "contact_event");
  const contactCreatedAt = Number(tagValue(event, "contact_created_at"));
  const peerContactEvent = tagValue(event, "peer_contact_event");
  const peerContactCreatedAt = Number(tagValue(event, "peer_contact_created_at"));
  const opponent = tagValue(event, "opponent");
  const trustScore = Number(tagValue(event, "trust_score"));
  const mutualTag = tagValue(event, "mutual");

  if (contactEvent) anchor.contactEvent = contactEvent;
  if (Number.isInteger(contactCreatedAt)) anchor.contactCreatedAt = contactCreatedAt;
  if (peerContactEvent) anchor.peerContactEvent = peerContactEvent;
  if (Number.isInteger(peerContactCreatedAt)) {
    anchor.peerContactCreatedAt = peerContactCreatedAt;
  }
  if (opponent) anchor.opponent = opponent;
  if (Number.isInteger(trustScore)) anchor.trustScore = trustScore;
  if (mutualTag === "true" || mutualTag === "false") anchor.mutual = mutualTag === "true";
  return anchor;
}

export function parseChallenge(event: Event): ChessChallenge | null {
  if (event.kind !== KIND_CHESS_CHALLENGE) return null;
  const gameId = tagValue(event, "d");
  if (!gameId) return null;
  const creator = event.pubkey;
  const white = tagValue(event, "white") || creator;
  const black = tagValue(event, "black") || "";
  const status = tagValue(event, "status") || "open";
  const rated = tagValue(event, "rated") === "true";
  const topics = tagValues(event, "t");
  const cancelled = status === "cancelled";
  const isOpenTopic = topics.includes(CHESS_OPEN_TOPIC);
  return {
    event,
    gameId,
    creator,
    white,
    black,
    rated,
    open: !cancelled && !black && isOpenTopic,
    private: !cancelled && !black && !isOpenTopic,
    encrypted: tagValue(event, "enc") === "true",
    cancelled,
    message: event.content,
    createdAt: event.created_at,
    anchor: parseAnchor(event),
  };
}

export function parseJoin(event: Event): ChessJoin | null {
  if (event.kind !== KIND_CHESS_JOIN) return null;
  const gameId = tagValue(event, "d");
  if (!gameId) return null;
  const joiner = event.pubkey;
  const white = tagValue(event, "white") || "";
  const black = tagValue(event, "black") || joiner;
  return {
    event,
    gameId,
    joiner,
    white,
    black,
    createdAt: event.created_at,
    anchor: parseAnchor(event),
  };
}

export function parseMove(event: Event): ChessMoveEvent | null {
  if (event.kind !== KIND_CHESS_MOVE) return null;
  const gameId = tagValue(event, "g");
  const ply = Number(tagValue(event, "ply"));
  if (!gameId || !Number.isInteger(ply) || ply < 0) return null;
  const encrypted = tagValue(event, "enc") === "true";
  if (encrypted) {
    if (!event.content) return null;
    return {
      event,
      gameId,
      author: event.pubkey,
      ply,
      uci: "",
      fenBefore: "",
      createdAt: event.created_at,
      encrypted: true,
      ciphertext: event.content,
    };
  }
  const uci = tagValue(event, "move");
  if (!uci || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return null;
  return {
    event,
    gameId,
    author: event.pubkey,
    ply,
    uci,
    fenBefore: tagValue(event, "fen") || "",
    createdAt: event.created_at,
    encrypted: false,
  };
}

/**
 * The canonical challenge for a game id: the oldest author's newest update.
 *
 * When `hostPubkey` is supplied (shared game links carry the creator's pubkey
 * as `?host=`) only that author's events are considered. Without it, a
 * malicious third party could publish a challenge with the same `d` tag and
 * an earlier created_at and hijack the link. If the link names a host but no
 * event from that host has arrived yet, this returns null rather than falling
 * back to a possibly forged challenge.
 */
export function selectCanonicalChallenge(
  events: Event[],
  hostPubkey?: string | null
): ChessChallenge | null {
  const parsed = events
    .map(parseChallenge)
    .filter((challenge): challenge is ChessChallenge => Boolean(challenge))
    .filter((challenge) => !hostPubkey || challenge.creator === hostPubkey)
    .sort((a, b) => a.createdAt - b.createdAt || a.event.id.localeCompare(b.event.id));
  if (parsed.length === 0) return null;

  const creator = parsed[0].creator;
  const byCreator = parsed.filter((challenge) => challenge.creator === creator);
  return byCreator[byCreator.length - 1];
}

/**
 * The canonical joiner: earliest valid join. For a direct challenge only the
 * invited pubkey can join; for an open challenge the first join wins.
 */
export function selectCanonicalJoin(
  events: Event[],
  challenge: ChessChallenge
): ChessJoin | null {
  const latestByAuthor = new Map<string, ChessJoin>();
  for (const join of events
    .map(parseJoin)
    .filter((candidate): candidate is ChessJoin => Boolean(candidate))
    .filter((candidate) => candidate.gameId === challenge.gameId)
    .filter((candidate) => candidate.joiner !== challenge.creator)
    .filter((candidate) => !challenge.black || candidate.joiner === challenge.black)) {
    const current = latestByAuthor.get(join.joiner);
    if (
      !current ||
      join.createdAt > current.createdAt ||
      (join.createdAt === current.createdAt && join.event.id > current.event.id)
    ) {
      latestByAuthor.set(join.joiner, join);
    }
  }
  return (
    Array.from(latestByAuthor.values()).sort(
      (a, b) => a.createdAt - b.createdAt || a.event.id.localeCompare(b.event.id)
    )[0] ?? null
  );
}

export function parseResultCert(event: Event): ChessResultCert | null {
  if (event.kind !== KIND_CHESS_RESULT) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const value = parsed as Partial<ChessResultContent>;
  if (value.v !== 1) return null;
  if (typeof value.game !== "string" || !value.game) return null;
  if (typeof value.white !== "string" || typeof value.black !== "string") return null;
  if (value.white === value.black) return null;
  if (!RESULT_VALUES.includes(value.result as ChessResult)) return null;
  if (!REASON_VALUES.includes(value.reason as ChessResultReason)) return null;
  if (value.resignedBy !== undefined && value.resignedBy !== "w" && value.resignedBy !== "b") {
    return null;
  }
  if (typeof value.moves !== "string") return null;
  if (!Number.isInteger(value.moveCount) || (value.moveCount as number) < 0) return null;
  if (typeof value.rated !== "boolean") return null;

  const ratings = value.ratings as ChessResultContent["ratings"] | undefined;
  if (
    !ratings ||
    !Number.isInteger(ratings.whiteBefore) ||
    !Number.isInteger(ratings.blackBefore) ||
    !Number.isInteger(ratings.whiteAfter) ||
    !Number.isInteger(ratings.blackAfter)
  ) {
    return null;
  }
  const prev = value.prev as ChessResultContent["prev"] | undefined;
  if (!prev || typeof prev.white !== "string" || typeof prev.black !== "string") return null;
  const seq = value.seq as ChessResultContent["seq"] | undefined;
  if (
    !seq ||
    !Number.isInteger(seq.white) ||
    !Number.isInteger(seq.black) ||
    seq.white < 0 ||
    seq.black < 0
  ) {
    return null;
  }

  const contact = value.contact as ChessResultContent["contact"] | undefined;
  const trust = value.trust as ChessResultContent["trust"] | undefined;
  // Trust is optional: rated games can be played without a WoT proof and get
  // the default trust weight when the client computes Elo.
  if (
    contact &&
    (typeof contact.white !== "string" ||
      typeof contact.black !== "string" ||
      !Number.isInteger(contact.whiteCreatedAt) ||
      !Number.isInteger(contact.blackCreatedAt))
  ) {
    return null;
  }
  if (
    trust &&
    (!Number.isInteger(trust.sharedFollows) ||
      trust.sharedFollows < 0 ||
      typeof trust.mutual !== "boolean")
  ) {
    return null;
  }
  if (
    value.key !== undefined &&
    (typeof value.key !== "string" || !/^[0-9a-f]{64}$/i.test(value.key))
  ) {
    return null;
  }

  return {
    event,
    author: event.pubkey,
    content: {
      v: 1,
      game: value.game,
      white: value.white,
      black: value.black,
      result: value.result as ChessResult,
      reason: value.reason as ChessResultReason,
      ...(value.resignedBy ? { resignedBy: value.resignedBy } : {}),
      moves: value.moves,
      moveCount: value.moveCount as number,
      rated: value.rated,
      ratings: {
        whiteBefore: ratings.whiteBefore,
        blackBefore: ratings.blackBefore,
        whiteAfter: ratings.whiteAfter,
        blackAfter: ratings.blackAfter,
      },
      prev: { white: prev.white, black: prev.black },
      seq: { white: seq.white, black: seq.black },
      ...(contact
        ? {
            contact: {
              white: contact.white,
              black: contact.black,
              whiteCreatedAt: contact.whiteCreatedAt,
              blackCreatedAt: contact.blackCreatedAt,
            },
          }
        : {}),
      ...(trust
        ? { trust: { sharedFollows: trust.sharedFollows, mutual: trust.mutual } }
        : {}),
      ...(typeof value.key === "string" ? { key: value.key.toLowerCase() } : {}),
    },
  };
}

export interface BuildResultArgs {
  challenge: ChessChallenge;
  join: ChessJoin;
  result: ChessResult;
  reason: ChessResultReason;
  resignedBy?: ChessColor;
  lastMoveId: string;
  moveCount: number;
  /** Rated encrypted games reveal the key in the signed result; casual ones
   *  omit it so the moves stay private. */
  encryptionKey?: string;
}

/**
 * Builds the single canonical result document both players sign. The rating
 * anchors are the ones frozen when the challenge/join were published, so a
 * game in progress cannot be re-rated by another game finishing first.
 */
export function buildResultContent(args: BuildResultArgs): ChessResultContent {
  const whiteAnchor = args.challenge.anchor ?? defaultRatingAnchor();
  const blackAnchor = args.join.anchor ?? defaultRatingAnchor();

  let contact: ChessResultContent["contact"];
  let trust: ChessResultContent["trust"];
  let factor = 1;

  if (args.challenge.rated) {
    // The join's peer snapshot is the one used for the trust proof, so it
    // wins over the challenge's own snapshot when both exist.
    const whiteContactId =
      blackAnchor.peerContactEvent ?? whiteAnchor.contactEvent;
    const whiteContactCreatedAt =
      blackAnchor.peerContactCreatedAt ?? whiteAnchor.contactCreatedAt;
    const blackContactId = blackAnchor.contactEvent;
    const blackContactCreatedAt = blackAnchor.contactCreatedAt;

    if (
      whiteContactId &&
      blackContactId &&
      Number.isInteger(whiteContactCreatedAt) &&
      Number.isInteger(blackContactCreatedAt)
    ) {
      contact = {
        white: whiteContactId,
        black: blackContactId,
        whiteCreatedAt: whiteContactCreatedAt!,
        blackCreatedAt: blackContactCreatedAt!,
      };
    }

    // The joiner computes the trust proof from the two contact snapshots. It
    // is recorded when available but never blocks the rated result.
    if (
      blackAnchor.peerContactEvent !== undefined &&
      blackAnchor.peerContactEvent === whiteContactId &&
      blackAnchor.trustScore !== undefined &&
      blackAnchor.mutual !== undefined
    ) {
      trust = {
        sharedFollows: blackAnchor.trustScore,
        mutual: blackAnchor.mutual,
      };
      factor = trustFactor(trust.sharedFollows);
    } else {
      factor = DEFAULT_TRUST_FACTOR;
    }
  }

  const pair = computeRatingPair(
    whiteAnchor.rating,
    blackAnchor.rating,
    args.result,
    whiteAnchor.seq,
    blackAnchor.seq,
    factor
  );
  return {
    v: 1,
    game: args.challenge.gameId,
    white: args.challenge.white,
    black: args.join.joiner,
    result: args.result,
    reason: args.reason,
    ...(args.resignedBy ? { resignedBy: args.resignedBy } : {}),
    moves: args.lastMoveId,
    moveCount: args.moveCount,
    rated: args.challenge.rated,
    ratings: {
      whiteBefore: whiteAnchor.rating,
      blackBefore: blackAnchor.rating,
      whiteAfter: pair.whiteAfter,
      blackAfter: pair.blackAfter,
    },
    prev: { white: whiteAnchor.prev, black: blackAnchor.prev },
    seq: { white: whiteAnchor.seq, black: blackAnchor.seq },
    ...(contact ? { contact } : {}),
    ...(trust ? { trust } : {}),
    ...(args.encryptionKey ? { key: args.encryptionKey } : {}),
  };
}

/** Stable JSON for byte-for-byte comparison of two players' result documents. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort().filter((key) => record[key] !== undefined);
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function resultContentEquals(
  a: ChessResultContent,
  b: ChessResultContent
): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function newGameId(pubkey: string): string {
  let random = "";
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    random = bytesToHex(bytes);
  } else {
    random = `${Math.random()}|${Date.now()}|${Math.random()}`;
  }
  return bytesToHex(
    sha256(new TextEncoder().encode(`${pubkey}|${Date.now()}|${random}`))
  ).slice(0, 24);
}

async function signAndPublish(template: EventTemplate): Promise<Event> {
  const signer = await signerManager.getSigner();
  const signed = (await signer.signEvent(template)) as Event;
  await dataLayer.publishEvent(signed);
  return signed;
}

export interface CreateChallengeInput {
  gameId: string;
  /** Empty/undefined = private link or open challenge, depending on `open`. */
  opponent?: string;
  /** Publish to the public open-challenge feed. */
  open?: boolean;
  /** Encrypt moves with a key carried in the invite link. */
  encrypted?: boolean;
  rated: boolean;
  anchor?: ChessRatingAnchor | null;
  message?: string;
}

export async function publishChallenge(input: CreateChallengeInput): Promise<Event> {
  const signer = await signerManager.getSigner();
  const creator = await signer.getPublicKey();
  const tags: string[][] = [
    ["d", input.gameId],
    ["g", input.gameId],
    ["t", CHESS_TOPIC],
    ["game", input.gameId],
    ["white", creator],
    ["black", input.opponent ?? ""],
    ["rated", input.rated ? "true" : "false"],
    ["status", "open"],
    ["game_version", CHESS_GAME_VERSION],
    ["p", creator],
  ];
  if (input.opponent) tags.push(["p", input.opponent]);
  if (input.open) tags.push(["t", CHESS_OPEN_TOPIC]);
  if (input.encrypted) tags.push(["enc", "true"]);
  if (input.anchor) tags.push(...anchorTags(input.anchor));

  return signAndPublish({
    kind: KIND_CHESS_CHALLENGE,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: input.message ?? "",
  });
}

export async function cancelChallenge(challenge: ChessChallenge): Promise<Event> {
  const tags: string[][] = [
    ["d", challenge.gameId],
    ["g", challenge.gameId],
    ["t", CHESS_TOPIC],
    ["game", challenge.gameId],
    ["white", challenge.white],
    ["black", challenge.black],
    ["rated", challenge.rated ? "true" : "false"],
    ["status", "cancelled"],
    ["game_version", CHESS_GAME_VERSION],
    ["p", challenge.white],
  ];
  if (challenge.black) tags.push(["p", challenge.black]);
  if (challenge.anchor) tags.push(...anchorTags(challenge.anchor));

  return signAndPublish({
    kind: KIND_CHESS_CHALLENGE,
    created_at: Math.floor(Date.now() / 1000),
    tags,
    content: challenge.message,
  });
}

export async function publishJoin(
  challenge: ChessChallenge,
  anchor: ChessRatingAnchor
): Promise<Event> {
  const signer = await signerManager.getSigner();
  const joiner = await signer.getPublicKey();
  if (joiner === challenge.creator) throw new Error("You cannot join your own challenge");
  if (challenge.black && challenge.black !== joiner) {
    throw new Error("This challenge is addressed to a different player");
  }
  return signAndPublish({
    kind: KIND_CHESS_JOIN,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["d", challenge.gameId],
      ["g", challenge.gameId],
      ["t", CHESS_TOPIC],
      ["game", challenge.gameId],
      ["white", challenge.white],
      ["black", joiner],
      ["p", challenge.creator],
      ["p", joiner],
      ["rated", challenge.rated ? "true" : "false"],
      ["game_version", CHESS_GAME_VERSION],
      ...(challenge.encrypted ? [["enc", "true"]] : []),
      ...anchorTags(anchor),
    ],
    content: "",
  });
}

export async function publishMove(args: {
  gameId: string;
  ply: number;
  uci: string;
  opponent: string;
  fenBefore: string;
  encrypted?: boolean;
  encryptionKey?: string | null;
}): Promise<Event> {
  if (args.encrypted) {
    if (!args.encryptionKey) {
      throw new Error("This game is encrypted but the invite key is missing");
    }
    return signAndPublish({
      kind: KIND_CHESS_MOVE,
      created_at: Math.floor(Date.now() / 1000),
      tags: [
        ["g", args.gameId],
        ["ply", String(args.ply)],
        ["p", args.opponent],
        ["t", CHESS_TOPIC],
        ["enc", "true"],
        ["game_version", CHESS_GAME_VERSION],
      ],
      content: encryptGameText(args.encryptionKey, args.uci),
    });
  }
  return signAndPublish({
    kind: KIND_CHESS_MOVE,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["g", args.gameId],
      ["ply", String(args.ply)],
      ["move", args.uci],
      ["fen", args.fenBefore],
      ["p", args.opponent],
      ["t", CHESS_TOPIC],
      ["game_version", CHESS_GAME_VERSION],
    ],
    content: "",
  });
}

function resultTags(content: ChessResultContent): string[][] {
  const tags: string[][] = [
    ["d", content.game],
    ["g", content.game],
    ["t", CHESS_TOPIC],
    ["game", content.game],
    ["white", content.white],
    ["black", content.black],
    ["result", content.result],
    ["reason", content.reason],
    ["rated", content.rated ? "true" : "false"],
    ["move_count", String(content.moveCount)],
    ["last_move", content.moves],
    ["game_version", CHESS_GAME_VERSION],
    ["p", content.white],
    ["p", content.black],
  ];
  if (content.resignedBy) tags.push(["resigned_by", content.resignedBy]);
  return tags;
}

export async function publishResultCert(content: ChessResultContent): Promise<Event> {
  return signAndPublish({
    kind: KIND_CHESS_RESULT,
    created_at: Math.floor(Date.now() / 1000),
    tags: resultTags(content),
    content: JSON.stringify(content),
  });
}

/** Publishes a normal kind-1 note carrying a chess invite link. */
export async function publishChessInviteNote(text: string): Promise<Event> {
  return signAndPublish({
    kind: NOSTR_EVENT_KINDS.TEXT_NOTE,
    created_at: Math.floor(Date.now() / 1000),
    tags: [["t", CHESS_TOPIC]],
    content: text,
  });
}

export interface PublishTrainingInput {
  gameId: string;
  seed: string;
  playerColor: ChessColor;
  depth: BotDepth;
  result: ChessResult;
  moves: string[];
  fen: string;
}

export async function publishTrainingRecord(
  input: PublishTrainingInput
): Promise<Event> {
  const signer = await signerManager.getSigner();
  const pubkey = await signer.getPublicKey();
  const content = {
    v: 1,
    game: input.gameId,
    seed: input.seed,
    player_color: input.playerColor,
    bot_depth: input.depth,
    result: input.result,
    moves: input.moves,
    fen: input.fen,
  };
  return signAndPublish({
    kind: KIND_CHESS_TRAINING,
    created_at: Math.floor(Date.now() / 1000),
    tags: [
      ["d", input.gameId],
      ["g", input.gameId],
      ["t", CHESS_TOPIC],
      ["game", input.gameId],
      ["result", input.result],
      ["player_color", input.playerColor],
      ["bot_depth", String(input.depth)],
      ["move_count", String(input.moves.length)],
      ["game_version", CHESS_GAME_VERSION],
      ["p", pubkey],
    ],
    content: JSON.stringify(content),
  });
}

export function parseTrainingRecord(event: Event): ChessTrainingRecord | null {
  if (event.kind !== KIND_CHESS_TRAINING) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(event.content) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (value.v !== 1) return null;
  if (typeof value.game !== "string" || typeof value.seed !== "string") return null;
  if (value.player_color !== "w" && value.player_color !== "b") return null;
  if (![1, 2, 3].includes(value.bot_depth as number)) return null;
  if (!RESULT_VALUES.includes(value.result as ChessResult)) return null;
  if (!Array.isArray(value.moves) || !value.moves.every((move) => typeof move === "string")) {
    return null;
  }
  return {
    event,
    author: event.pubkey,
    gameId: value.game,
    seed: value.seed,
    playerColor: value.player_color,
    depth: value.bot_depth as BotDepth,
    result: value.result as ChessResult,
    moves: value.moves as string[],
    fen: typeof value.fen === "string" ? value.fen : "",
    createdAt: event.created_at,
  };
}

/** Result from one player's certificate. */
export function scoreForPlayer(content: ChessResultContent, pubkey: string): 0 | 0.5 | 1 {
  if (content.white === pubkey) return resultForColor(content.result, "w");
  if (content.black === pubkey) return resultForColor(content.result, "b");
  return 0;
}
