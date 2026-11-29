import { dataLayer } from "@formstr/local-relay";
import type { Event } from "@formstr/local-relay";
import { collectOnce } from "../../dataLayer/collect";
import { signerManager } from "../../singletons/Signer/SignerManager";
import {
  CHESS_MIN_SHARED_FOLLOWS,
  trustFactor,
} from "./ratingMath";
import {
  type ChessChallenge,
  type ChessRatingAnchor,
  type ChessResultCert,
  type ChessResultContent,
} from "./protocol";

const KIND_CONTACTS = 3;
const CONTACT_CHUNK = 50;

export interface ContactSnapshot {
  event: Event;
  pubkey: string;
  follows: Set<string>;
}

export interface ChessTrustProof {
  white: ContactSnapshot;
  black: ContactSnapshot;
  /** Shared follows outside the two players themselves. */
  sharedFollows: number;
  /** Both players follow each other in the pinned snapshots. */
  mutual: boolean;
  /** Mutual + at least CHESS_MIN_SHARED_FOLLOWS. */
  eligible: boolean;
}

export type ChessTrustLookup = (
  gameId: string,
  content: ChessResultContent
) => ChessTrustProof | null;

/** Exact snapshot pair, so a forged certificate for the same game cannot
 *  overwrite the proof used by the honest certificate. */
export function trustKey(content: ChessResultContent): string | null {
  if (!content.contact) return null;
  return [
    content.game,
    content.contact.white,
    content.contact.black,
    content.contact.whiteCreatedAt,
    content.contact.blackCreatedAt,
  ].join("|");
}

function isPubkey(value: string | undefined): value is string {
  return Boolean(value && /^[0-9a-f]{64}$/i.test(value));
}

export function parseFollowList(event: Event): Set<string> {
  const follows = new Set<string>();
  if (event.kind !== KIND_CONTACTS) return follows;
  for (const tag of event.tags) {
    if (tag[0] === "p" && isPubkey(tag[1])) follows.add(tag[1].toLowerCase());
  }
  return follows;
}

export function trustProofFromEvents(
  whiteEvent: Event,
  blackEvent: Event,
  whitePubkey: string,
  blackPubkey: string
): ChessTrustProof | null {
  if (whiteEvent.kind !== KIND_CONTACTS || blackEvent.kind !== KIND_CONTACTS) return null;
  const white = whitePubkey.toLowerCase();
  const black = blackPubkey.toLowerCase();
  if (whiteEvent.pubkey !== white || blackEvent.pubkey !== black) return null;

  const whiteFollows = parseFollowList(whiteEvent);
  const blackFollows = parseFollowList(blackEvent);
  const mutual = whiteFollows.has(black) && blackFollows.has(white);

  let sharedFollows = 0;
  for (const pubkey of Array.from(whiteFollows)) {
    // The pair themselves don't count as independent social proof.
    if (pubkey === white || pubkey === black) continue;
    if (blackFollows.has(pubkey)) sharedFollows++;
  }

  return {
    white: { event: whiteEvent, pubkey: white, follows: whiteFollows },
    black: { event: blackEvent, pubkey: black, follows: blackFollows },
    sharedFollows,
    mutual,
    eligible: mutual && sharedFollows >= CHESS_MIN_SHARED_FOLLOWS,
  };
}

export async function fetchContactEventsByIds(ids: string[]): Promise<Map<string, Event>> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  const result = new Map<string, Event>();
  for (let index = 0; index < unique.length; index += CONTACT_CHUNK) {
    const chunk = unique.slice(index, index + CONTACT_CHUNK);
    if (chunk.length === 0) continue;
    const events = await collectOnce(
      [{ kinds: [KIND_CONTACTS], ids: chunk }],
      { timeoutMs: 8000, quietMs: 900 }
    );
    for (const event of events) {
      if (event.kind === KIND_CONTACTS && chunk.includes(event.id)) {
        result.set(event.id, event);
      }
    }
  }
  return result;
}

/** Latest kind-3 contact list for a pubkey, cache-first then network-inclusive. */
export async function fetchLatestContactEvent(pubkey: string): Promise<Event | null> {
  if (!isPubkey(pubkey)) return null;
  const cached = await dataLayer.fetchReplaceable(KIND_CONTACTS, pubkey);
  if (cached && cached.kind === KIND_CONTACTS) return cached;
  const events = await collectOnce(
    [{ kinds: [KIND_CONTACTS], authors: [pubkey], limit: 1 }],
    { timeoutMs: 8000, quietMs: 900 }
  );
  return (
    events
      .filter((event) => event.kind === KIND_CONTACTS && event.pubkey === pubkey)
      .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id))[0] ?? null
  );
}

/**
 * Builds the creator's rated anchor. It records the creator's own contact
 * snapshot; the joiner computes the trust proof from both snapshots. No
 * opponent/trust is required to start a rated game.
 */
export async function prepareChallengeAnchor(
  base: ChessRatingAnchor,
  selfPubkey: string,
  _opponentPubkey?: string
): Promise<ChessRatingAnchor> {
  // Rated play is not gated by trust. The creator records their own contact
  // snapshot; the joiner computes the trust proof from both snapshots and the
  // client applies it when calculating Elo.
  const selfEvent = await fetchLatestContactEvent(selfPubkey);
  if (!selfEvent) return base;
  return {
    ...base,
    contactEvent: selfEvent.id,
    contactCreatedAt: selfEvent.created_at,
  };
}

/**
 * Builds the joiner's rated anchor using the two contact snapshots the creator
 * pinned. Recomputes the shared-follow score and rejects a challenge whose
 * proof no longer matches.
 */
export async function prepareJoinAnchor(
  challenge: ChessChallenge,
  base: ChessRatingAnchor
): Promise<ChessRatingAnchor> {
  if (!challenge.rated) return base;
  const signer = await signerManager.getSigner();
  const joiner = await signer.getPublicKey();
  if (challenge.black && challenge.black !== joiner) {
    throw new Error("This challenge is addressed to a different player");
  }

  const creatorAnchor = challenge.anchor;
  let creatorEvent: Event | null = null;
  if (creatorAnchor?.contactEvent) {
    const events = await fetchContactEventsByIds([creatorAnchor.contactEvent]);
    creatorEvent = events.get(creatorAnchor.contactEvent) ?? null;
    if (
      creatorEvent &&
      Number.isInteger(creatorAnchor.contactCreatedAt) &&
      creatorEvent.created_at !== creatorAnchor.contactCreatedAt
    ) {
      creatorEvent = null;
    }
  }
  if (!creatorEvent) {
    creatorEvent = await fetchLatestContactEvent(challenge.white);
  }
  const joinerEvent = await fetchLatestContactEvent(joiner);

  const anchor: ChessRatingAnchor = {
    ...base,
    opponent: challenge.creator,
  };
  if (joinerEvent) {
    anchor.contactEvent = joinerEvent.id;
    anchor.contactCreatedAt = joinerEvent.created_at;
  }
  if (creatorEvent && joinerEvent) {
    const proof = trustProofFromEvents(
      creatorEvent,
      joinerEvent,
      challenge.white,
      joiner
    );
    if (proof) {
      anchor.peerContactEvent = creatorEvent.id;
      anchor.peerContactCreatedAt = creatorEvent.created_at;
      anchor.trustScore = proof.sharedFollows;
      anchor.mutual = proof.mutual;
    }
  }
  return anchor;
}

/**
 * Fetches and verifies the contact snapshots referenced by a set of result
 * certificates. Returns null for a game whose proof is missing/invalid.
 */
export async function loadTrustForCerts(
  certs: ChessResultCert[]
): Promise<Map<string, ChessTrustProof>> {
  const ids: string[] = [];
  for (const cert of certs) {
    if (!cert.content.rated || !cert.content.contact) continue;
    ids.push(cert.content.contact.white, cert.content.contact.black);
  }
  const events = await fetchContactEventsByIds(ids);
  const proofs = new Map<string, ChessTrustProof>();

  for (const cert of certs) {
    const content = cert.content;
    if (!content.rated) continue;
    if (!content.contact || !content.trust) continue;
    const whiteEvent = events.get(content.contact.white);
    const blackEvent = events.get(content.contact.black);
    if (!whiteEvent || !blackEvent) continue;
    if (
      whiteEvent.created_at !== content.contact.whiteCreatedAt ||
      blackEvent.created_at !== content.contact.blackCreatedAt
    ) {
      continue;
    }
    const proof = trustProofFromEvents(
      whiteEvent,
      blackEvent,
      content.white,
      content.black
    );
    if (!proof) continue;
    if (
      proof.sharedFollows !== content.trust.sharedFollows ||
      proof.mutual !== content.trust.mutual
    ) {
      continue;
    }
    const key = trustKey(content);
    if (key) proofs.set(key, proof);
  }
  return proofs;
}

export { CHESS_MIN_SHARED_FOLLOWS, trustFactor };
