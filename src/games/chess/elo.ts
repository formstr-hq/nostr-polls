import { Chess } from "chess.js";
import { useCallback, useEffect, useState } from "react";
import { collectOnce } from "../../dataLayer/collect";
import type { Event } from "@formstr/local-relay";
import type { ChessColor, ChessResult, ChessResultReason } from "./engine";
import { isBoardProvenReason, parseUci, resultForColor, resultFromChess } from "./engine";
import {
  CHESS_MIN_SHARED_FOLLOWS,
  CHESS_START_RATING,
  DEFAULT_TRUST_FACTOR,
  computeRatingPair,
  eloDelta,
  trustFactor,
} from "./ratingMath";
import {
  GENESIS_CERT,
  KIND_CHESS_CHALLENGE,
  KIND_CHESS_JOIN,
  KIND_CHESS_MOVE,
  KIND_CHESS_RESULT,
  type ChessChallenge,
  type ChessJoin,
  type ChessMoveEvent,
  type ChessRatingAnchor,
  type ChessResultCert,
  type ChessResultContent,
  defaultRatingAnchor,
  parseMove,
  parseResultCert,
  resultContentEquals,
  selectCanonicalChallenge,
  selectCanonicalJoin,
} from "./protocol";
import { loadTrustForCerts, trustKey, type ChessTrustLookup } from "./trust";
import { decryptGameText } from "./gameCrypto";

export type ChessGameProof = {
  kind: "board";
  result: ChessResult;
  reason: ChessResultReason;
};

export type ChessGameProofLookup = (
  gameId: string,
  content: ChessResultContent
) => ChessGameProof | null;

export interface VerifiedMatch {
  gameId: string;
  cert: ChessResultCert;
  opponent: string;
  /** "mutual" = both players signed the same result; "board" = replaying the
   *  signed moves forced the result, so one signature is enough. */
  proof: "mutual" | "board";
  /** Shared follows used for the trust weight (0 when no proof exists). */
  trustScore: number;
  /** True only when the WoT proof was fetched and met the strong-trust bar. */
  trustVerified: boolean;
  color: ChessColor;
  result: ChessResult;
  score: 0 | 0.5 | 1;
  ratingBefore: number;
  opponentRatingBefore: number;
  ratingAfter: number;
  ratingDelta: number;
  seq: number;
  createdAt: number;
}

export interface ChessRatingChain {
  pubkey: string;
  rating: number;
  /** Completed rated matches in the verified chain. */
  games: number;
  wins: number;
  draws: number;
  losses: number;
  /** Last result-cert event id, or GENESIS_CERT. */
  lastCertId: string;
  /** Number of completed rated games (= games), used by the next anchor. */
  seq: number;
  verified: boolean;
  error?: string;
  matches: VerifiedMatch[];
}

function emptyChain(pubkey: string): ChessRatingChain {
  return {
    pubkey,
    rating: CHESS_START_RATING,
    games: 0,
    wins: 0,
    draws: 0,
    losses: 0,
    lastCertId: GENESIS_CERT,
    seq: 0,
    verified: true,
    matches: [],
  };
}

function authorSide(content: ChessResultContent, pubkey: string): ChessColor | null {
  if (content.white === pubkey) return "w";
  if (content.black === pubkey) return "b";
  return null;
}

function opponentOf(content: ChessResultContent, pubkey: string): string | null {
  if (content.white === pubkey) return content.black;
  if (content.black === pubkey) return content.white;
  return null;
}

function certDTag(cert: ChessResultCert): string | null {
  return cert.event.tags.find((tag) => tag[0] === "d")?.[1] ?? null;
}

/**
 * Recomputes a player's Elo from their signed result certificates. The chain
 * is linear: each certificate names the previous certificate id and rating,
 * and both players must have published an identical result document. A
 * missing countersignature, fork, illegal rating arithmetic, or a result that
 * disagrees with the board makes the chain unverified.
 */
function isNewerCert(candidate: ChessResultCert, current: ChessResultCert): boolean {
  return (
    candidate.event.created_at > current.event.created_at ||
    (candidate.event.created_at === current.event.created_at &&
      candidate.event.id > current.event.id)
  );
}

export function verifyRatingChain(
  pubkey: string,
  allCerts: ChessResultCert[],
  trustForGame?: ChessTrustLookup,
  gameProofFor?: ChessGameProofLookup
): ChessRatingChain {
  // Relays can briefly serve two versions of an addressable event. Keep the
  // newest certificate per (author, game) so an old replacement cannot look
  // like a fork in an otherwise linear chain.
  const ownByGame = new Map<string, ChessResultCert>();
  for (const cert of allCerts) {
    if (cert.author !== pubkey || !cert.content.rated) continue;
    if (!authorSide(cert.content, pubkey)) continue;
    const current = ownByGame.get(cert.content.game);
    if (!current || isNewerCert(cert, current)) ownByGame.set(cert.content.game, cert);
  }
  const own = Array.from(ownByGame.values());
  if (own.length === 0) return emptyChain(pubkey);

  const chain = emptyChain(pubkey);
  const byGame = new Map<string, Map<string, ChessResultCert>>();
  for (const cert of allCerts) {
    if (!cert.content.rated) continue;
    if (cert.author !== cert.content.white && cert.author !== cert.content.black) continue;
    const authors = byGame.get(cert.content.game) ?? new Map<string, ChessResultCert>();
    const current = authors.get(cert.author);
    if (!current || isNewerCert(cert, current)) authors.set(cert.author, cert);
    byGame.set(cert.content.game, authors);
  }

  const slots = new Map<string, ChessResultCert[]>();
  for (const cert of own) {
    const side = authorSide(cert.content, pubkey)!;
    const key = `${cert.content.prev[side === "w" ? "white" : "black"]}|${
      cert.content.seq[side === "w" ? "white" : "black"]
    }`;
    const list = slots.get(key) ?? [];
    list.push(cert);
    slots.set(key, list);
  }

  let currentId = GENESIS_CERT;
  let currentRating = CHESS_START_RATING;
  let seq = 0;
  const visited = new Set<string>();

  while (true) {
    const candidates = slots.get(`${currentId}|${seq}`) ?? [];
    if (candidates.length === 0) break;
    if (candidates.length > 1) {
      chain.verified = false;
      chain.error = "Rating chain forks at game " + candidates[0].content.game;
      return chain;
    }
    const cert = candidates[0];
    if (visited.has(cert.event.id)) {
      chain.verified = false;
      chain.error = "Rating chain contains a cycle";
      return chain;
    }
    visited.add(cert.event.id);

    const side = authorSide(cert.content, pubkey)!;
    const opponent = opponentOf(cert.content, pubkey);
    const beforeKey = side === "w" ? "whiteBefore" : "blackBefore";
    const afterKey = side === "w" ? "whiteAfter" : "blackAfter";
    const oppBeforeKey = side === "w" ? "blackBefore" : "whiteBefore";
    const oppAfterKey = side === "w" ? "blackAfter" : "whiteAfter";
    const sideWord = side === "w" ? "white" : "black";

    if (!opponent) {
      chain.verified = false;
      chain.error = "Result certificate is not about this player";
      return chain;
    }
    if (cert.content.prev[sideWord] !== currentId) {
      chain.verified = false;
      chain.error = "Result certificate points at the wrong previous game";
      return chain;
    }
    if (cert.content.seq[sideWord] !== seq) {
      chain.verified = false;
      chain.error = "Result certificate has the wrong sequence number";
      return chain;
    }
    if (certDTag(cert) !== cert.content.game) {
      chain.verified = false;
      chain.error = "Result certificate d-tag does not match its game";
      return chain;
    }

    const before = cert.content.ratings[beforeKey];
    const after = cert.content.ratings[afterKey];
    const oppBefore = cert.content.ratings[oppBeforeKey];
    const oppAfter = cert.content.ratings[oppAfterKey];
    if (before !== currentRating) {
      chain.verified = false;
      chain.error = "Result certificate rating does not match the previous rating";
      return chain;
    }
    // Trust is optional. It influences the Elo weight; it does not gate the
    // game. A verified proof gives the shared-follow weight; a missing proof
    // falls back to the 30% default. A proof that is present but contradicts
    // the fetched snapshots is still a hard error (it is a lying certificate).
    let factor = DEFAULT_TRUST_FACTOR;
    let trustScore = 0;
    let trustVerified = false;
    if (cert.content.contact && cert.content.trust) {
      const trust = trustForGame?.(cert.content.game, cert.content) ?? null;
      if (trust) {
        if (
          trust.white.event.id !== cert.content.contact.white ||
          trust.black.event.id !== cert.content.contact.black ||
          trust.white.event.created_at !== cert.content.contact.whiteCreatedAt ||
          trust.black.event.created_at !== cert.content.contact.blackCreatedAt ||
          trust.white.event.pubkey !== cert.content.white ||
          trust.black.event.pubkey !== cert.content.black
        ) {
          chain.verified = false;
          chain.error = `The WoT contact snapshots do not match the result for game ${cert.content.game}`;
          return chain;
        }
        const mutual =
          trust.white.follows.has(cert.content.black) &&
          trust.black.follows.has(cert.content.white);
        let sharedFollows = 0;
        for (const followed of Array.from(trust.white.follows)) {
          if (followed === cert.content.white || followed === cert.content.black) continue;
          if (trust.black.follows.has(followed)) sharedFollows++;
        }
        if (
          trust.sharedFollows !== sharedFollows ||
          trust.mutual !== mutual ||
          cert.content.trust.sharedFollows !== sharedFollows ||
          cert.content.trust.mutual !== mutual
        ) {
          chain.verified = false;
          chain.error = `The WoT trust proof does not match the result for game ${cert.content.game}`;
          return chain;
        }
        trustScore = sharedFollows;
        factor = trustFactor(sharedFollows);
        trustVerified = mutual && sharedFollows >= CHESS_MIN_SHARED_FOLLOWS;
      } else {
        // Snapshots unavailable right now; use the claimed weight but do not
        // present the strong-trust badge.
        trustScore = cert.content.trust.sharedFollows;
        factor = trustFactor(trustScore);
        trustVerified = false;
      }
    }

    const opponentCert = byGame.get(cert.content.game)?.get(opponent);
    let resultProof: "mutual" | "board";
    if (opponentCert) {
      if (!resultContentEquals(cert.content, opponentCert.content)) {
        chain.verified = false;
        chain.error = `The two result certificates disagree for game ${cert.content.game}`;
        return chain;
      }
      resultProof = "mutual";
    } else {
      // A board-proven result (checkmate/stalemate/draw by rule) needs only one
      // signature: the move log itself proves the outcome. The proof callback
      // is only populated after replaying the game, and the reason must be one
      // of the rules-derivable reasons.
      const boardProof = gameProofFor?.(cert.content.game, cert.content) ?? null;
      if (
        boardProof?.kind !== "board" ||
        !isBoardProvenReason(boardProof.reason) ||
        boardProof.result !== cert.content.result ||
        boardProof.reason !== cert.content.reason
      ) {
        chain.verified = false;
        chain.error = `Missing countersignature for game ${cert.content.game}`;
        return chain;
      }
      resultProof = "board";
    }

    const score = resultForColor(cert.content.result, side);
    const oppScore = resultForColor(cert.content.result, side === "w" ? "b" : "w");
    const oppSeq =
      cert.content.seq[side === "w" ? "black" : "white"];
    const expectedAfter = before + eloDelta(before, oppBefore, score, seq, factor);
    const expectedOppAfter =
      oppBefore + eloDelta(oppBefore, before, oppScore, oppSeq, factor);
    if (after !== expectedAfter || oppAfter !== expectedOppAfter) {
      chain.verified = false;
      chain.error = `Elo arithmetic does not check out for game ${cert.content.game}`;
      return chain;
    }

    chain.matches.push({
      gameId: cert.content.game,
      cert,
      opponent,
      proof: resultProof,
      trustScore,
      trustVerified,
      color: side,
      result: cert.content.result,
      score,
      ratingBefore: before,
      opponentRatingBefore: oppBefore,
      ratingAfter: after,
      ratingDelta: after - before,
      seq,
      createdAt: cert.event.created_at,
    });

    currentId = cert.event.id;
    currentRating = after;
    seq++;
  }

  if (visited.size !== own.length) {
    chain.verified = false;
    chain.error = "Rating chain has orphaned or forked matches";
    return chain;
  }

  chain.rating = currentRating;
  chain.games = seq;
  chain.seq = seq;
  chain.lastCertId = currentId;
  chain.wins = chain.matches.filter((match) => match.score === 1).length;
  chain.draws = chain.matches.filter((match) => match.score === 0.5).length;
  chain.losses = chain.matches.filter((match) => match.score === 0).length;
  return chain;
}

export function anchorFromChain(chain: ChessRatingChain): ChessRatingAnchor {
  return {
    rating: chain.rating,
    prev: chain.lastCertId,
    seq: chain.seq,
  };
}

/** A player's verified current rating, fetched from their result certificates. */
export function useChessRating(pubkey?: string | null): {
  chain: ChessRatingChain;
  loading: boolean;
  reload: () => void;
} {
  const [chain, setChain] = useState<ChessRatingChain>(() =>
    emptyChain(pubkey ?? "")
  );
  const [loading, setLoading] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    if (!pubkey) {
      setChain(emptyChain(""));
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);

    const load = async () => {
      const ownEvents = await collectOnce(
        [{ kinds: [KIND_CHESS_RESULT], authors: [pubkey] }],
        { timeoutMs: 8000, quietMs: 900 }
      );
      const certs = ownEvents
        .map(parseResultCert)
        .filter((cert): cert is ChessResultCert => cert !== null && cert.content.rated);

      const gameIds = Array.from(new Set(certs.map((cert) => cert.content.game)));
      const counterEvents: Event[] = [];
      for (let index = 0; index < gameIds.length; index += 50) {
        const chunk = gameIds.slice(index, index + 50);
        if (chunk.length === 0) continue;
        const events = await collectOnce(
          [{ kinds: [KIND_CHESS_RESULT], "#d": chunk }],
          { timeoutMs: 8000, quietMs: 900 }
        );
        counterEvents.push(...events);
      }
      if (cancelled) return;

      const byId = new Map<string, ChessResultCert>();
      for (const cert of certs) byId.set(cert.event.id, cert);
      for (const event of counterEvents) {
        const cert = parseResultCert(event);
        if (cert && cert.content.rated) byId.set(cert.event.id, cert);
      }
      const allCerts = Array.from(byId.values());
      const [trust, boardProofs] = await Promise.all([
        loadTrustForCerts(allCerts),
        loadBoardProofs(allCerts),
      ]);
      if (cancelled) return;
      setChain(
        verifyRatingChain(
          pubkey,
          allCerts,
          (_gameId, content) => {
            const key = trustKey(content);
            return key ? trust.get(key) ?? null : null;
          },
          (gameId) => boardProofs.get(gameId) ?? null
        )
      );
      setLoading(false);
    };

    void load().catch((error) => {
      if (cancelled) return;
      setChain({
        ...emptyChain(pubkey),
        verified: false,
        error: error instanceof Error ? error.message : "Failed to load rating",
      });
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [pubkey, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);
  return { chain, loading, reload };
}

export interface ChessLeaderboardEntry {
  chain: ChessRatingChain;
}

export interface ChessLeaderboard {
  entries: ChessLeaderboardEntry[];
  loading: boolean;
  error?: string;
}

const LEADERBOARD_WINDOW_DAYS = 90;
const LEADERBOARD_MAX_PLAYERS = 24;
const LEADERBOARD_ALL_CERTS = 1000;
const LEADERBOARD_RECENT_CERTS = 400;

export type ChessLeaderboardRange = "all" | "recent";

/**
 * Verified ratings. In "all" mode it discovers players from the all-time
 * result-certificate set the worker can serve (bounded by the per-request
 * limit), then fetches each player's full certificate history — Elo is a
 * chain, so starting mid-history would be incomplete — and every
 * countersignature/trust snapshot involved. "recent" limits discovery to the
 * last 90 days.
 */
export function useChessLeaderboard(
  wot?: Set<string> | null,
  range: ChessLeaderboardRange = "all"
): ChessLeaderboard {
  const [entries, setEntries] = useState<ChessLeaderboardEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [version] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);

    const load = async () => {
      const since = Math.floor(Date.now() / 1000) - LEADERBOARD_WINDOW_DAYS * 86_400;
      const recent = await collectOnce(
        [
          range === "all"
            ? { kinds: [KIND_CHESS_RESULT], limit: LEADERBOARD_ALL_CERTS }
            : { kinds: [KIND_CHESS_RESULT], since, limit: LEADERBOARD_RECENT_CERTS },
        ],
        {
          timeoutMs: range === "all" ? 15_000 : 12_000,
          quietMs: range === "all" ? 1500 : 1200,
        }
      );
      const recentCerts = recent
        .map(parseResultCert)
        .filter((cert): cert is ChessResultCert => cert !== null && cert.content.rated);

      const counts = new Map<string, number>();
      for (const cert of recentCerts) {
        counts.set(cert.author, (counts.get(cert.author) ?? 0) + 1);
      }
      const authors = Array.from(counts.entries())
        .filter(([pubkey]) => Boolean(pubkey))
        .sort((a, b) => {
          const aTrusted = wot?.has(a[0]) ? 1 : 0;
          const bTrusted = wot?.has(b[0]) ? 1 : 0;
          return bTrusted - aTrusted || b[1] - a[1];
        })
        .slice(0, LEADERBOARD_MAX_PLAYERS)
        .map(([pubkey]) => pubkey);

      const histories = await Promise.all(
        authors.map((author) =>
          collectOnce([{ kinds: [KIND_CHESS_RESULT], authors: [author] }], {
            timeoutMs: 8000,
            quietMs: 900,
          })
        )
      );
      if (cancelled) return;

      const certMap = new Map<string, ChessResultCert>();
      for (const cert of recentCerts) certMap.set(cert.event.id, cert);
      for (const events of histories) {
        for (const event of events) {
          const cert = parseResultCert(event);
          if (cert && cert.content.rated) certMap.set(cert.event.id, cert);
        }
      }

      const gameIds = Array.from(
        new Set(Array.from(certMap.values()).map((cert) => cert.content.game))
      );
      for (let index = 0; index < gameIds.length; index += 50) {
        const chunk = gameIds.slice(index, index + 50);
        if (chunk.length === 0) continue;
        const events = await collectOnce(
          [{ kinds: [KIND_CHESS_RESULT], "#d": chunk }],
          { timeoutMs: 8000, quietMs: 900 }
        );
        for (const event of events) {
          const cert = parseResultCert(event);
          if (cert && cert.content.rated) certMap.set(cert.event.id, cert);
        }
      }
      if (cancelled) return;

      const all = Array.from(certMap.values());
      const [trust, boardProofs] = await Promise.all([
        loadTrustForCerts(all),
        loadBoardProofs(all),
      ]);
      if (cancelled) return;
      const lookup: ChessTrustLookup = (_gameId, content) => {
        const key = trustKey(content);
        return key ? trust.get(key) ?? null : null;
      };
      const gameProofLookup = (gameId: string) => boardProofs.get(gameId) ?? null;
      const verified = authors
        .map((pubkey) => verifyRatingChain(pubkey, all, lookup, gameProofLookup))
        .filter((chain) => chain.verified && chain.games > 0)
        .sort(
          (a, b) =>
            b.rating - a.rating || b.games - a.games || a.pubkey.localeCompare(b.pubkey)
        )
        .slice(0, 25)
        .map((chain) => ({ chain }));

      setEntries(verified);
      setLoading(false);
    };

    void load().catch((loadError) => {
      if (cancelled) return;
      setError(loadError instanceof Error ? loadError.message : "Failed to load ratings");
      setLoading(false);
    });

    return () => {
      cancelled = true;
    };
  }, [version, wot, range]);

  return { entries, loading, error };
}

export interface GameRecordCheck {
  ok: boolean;
  error?: string;
  chess?: Chess;
  expectedMoveCount: number;
  lastMoveId: string;
  /** True when the replay reached checkmate/stalemate/a rule-based draw. */
  boardProven?: boolean;
}

/**
 * Independently checks a finished game: move authorship, legality, the board's
 * final result, and (when rated) that the result document's frozen rating
 * anchors match the challenge/join events.
 */
export function verifyGameRecord(args: {
  challenge: ChessChallenge;
  join: ChessJoin | null;
  moves: ChessMoveEvent[];
  cert?: ChessResultCert | null;
}): GameRecordCheck {
  const { challenge, join, moves, cert } = args;
  if (!join) {
    return { ok: false, error: "Game has no accepted opponent", expectedMoveCount: 0, lastMoveId: "" };
  }
  if (join.joiner === challenge.white) {
    return { ok: false, error: "A player cannot play both sides", expectedMoveCount: 0, lastMoveId: "" };
  }

  const sorted = [...moves].sort((a, b) => a.ply - b.ply);
  const chess = new Chess();
  for (let index = 0; index < sorted.length; index++) {
    const move = sorted[index];
    if (move.ply !== index) {
      return {
        ok: false,
        error: `Move ${index + 1} has the wrong ply number`,
        expectedMoveCount: sorted.length,
        lastMoveId: sorted[sorted.length - 1]?.event.id ?? "",
      };
    }
    const expectedAuthor = index % 2 === 0 ? challenge.white : join.joiner;
    if (move.author !== expectedAuthor) {
      return {
        ok: false,
        error: `Move ${index + 1} was signed by the wrong player`,
        expectedMoveCount: sorted.length,
        lastMoveId: sorted[sorted.length - 1]?.event.id ?? "",
      };
    }
    const parsed = parseUci(move.uci);
    if (!parsed) {
      return {
        ok: false,
        error: `Move ${index + 1} is not a valid UCI move`,
        expectedMoveCount: sorted.length,
        lastMoveId: sorted[sorted.length - 1]?.event.id ?? "",
      };
    }
    try {
      chess.move(parsed);
    } catch {
      return {
        ok: false,
        error: `Move ${index + 1} is illegal`,
        expectedMoveCount: sorted.length,
        lastMoveId: sorted[sorted.length - 1]?.event.id ?? "",
      };
    }
  }

  const expectedMoveCount = sorted.length;
  const lastMoveId = sorted[sorted.length - 1]?.event.id ?? "";
  const boardResult = resultFromChess(chess);

  if (cert) {
    const content = cert.content;
    if (content.game !== challenge.gameId) {
      return { ok: false, error: "Result certificate is for a different game", expectedMoveCount, lastMoveId };
    }
    if (content.white !== challenge.white || content.black !== join.joiner) {
      return { ok: false, error: "Result certificate names the wrong players", expectedMoveCount, lastMoveId };
    }
    if (content.rated !== challenge.rated) {
      return {
        ok: false,
        error: "Result certificate cannot change whether the game was rated",
        expectedMoveCount,
        lastMoveId,
      };
    }
    if (content.moveCount !== expectedMoveCount || content.moves !== lastMoveId) {
      return { ok: false, error: "Result certificate does not match the recorded move log", expectedMoveCount, lastMoveId };
    }

    if (boardResult) {
      if (content.result !== boardResult.result || content.reason !== boardResult.reason) {
        return {
          ok: false,
          error: "Result certificate disagrees with the board",
          expectedMoveCount,
          lastMoveId,
        };
      }
    } else if (isBoardProvenReason(content.reason)) {
      return {
        ok: false,
        error: "Result certificate claims the board ended, but it did not",
        expectedMoveCount,
        lastMoveId,
      };
    } else if (content.reason === "resignation") {
      if (!content.resignedBy) {
        return { ok: false, error: "Resignation result is missing who resigned", expectedMoveCount, lastMoveId };
      }
      const loser = content.resignedBy;
      const winner = loser === "w" ? "b" : "w";
      if (content.result !== (winner === "w" ? "1-0" : "0-1")) {
        return { ok: false, error: "Resignation result names the wrong winner", expectedMoveCount, lastMoveId };
      }
    } else if (content.reason === "agreement") {
      if (content.result !== "1/2-1/2") {
        return { ok: false, error: "Agreed draw must be a draw", expectedMoveCount, lastMoveId };
      }
    }

    if (content.rated) {
      const whiteAnchor = challenge.anchor ?? defaultRatingAnchor();
      const blackAnchor = join.anchor ?? defaultRatingAnchor();
      if (
        whiteAnchor.rating !== content.ratings.whiteBefore ||
        blackAnchor.rating !== content.ratings.blackBefore ||
        whiteAnchor.prev !== content.prev.white ||
        blackAnchor.prev !== content.prev.black ||
        whiteAnchor.seq !== content.seq.white ||
        blackAnchor.seq !== content.seq.black
      ) {
        return {
          ok: false,
          error: "Result certificate does not use the rating anchors frozen at the start of the game",
          expectedMoveCount,
          lastMoveId,
        };
      }

      if (content.contact) {
        const joinPeer = join.anchor?.peerContactEvent;
        const challengeContact = challenge.anchor?.contactEvent;
        const expectedWhite = joinPeer ?? challengeContact;
        if (expectedWhite && content.contact.white !== expectedWhite) {
          return {
            ok: false,
            error: "Result certificate's white contact snapshot does not match the game anchors",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (join.anchor?.contactEvent && content.contact.black !== join.anchor.contactEvent) {
          return {
            ok: false,
            error: "Result certificate's black contact snapshot does not match the join anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (
          joinPeer &&
          join.anchor?.peerContactCreatedAt !== undefined &&
          content.contact.white === joinPeer &&
          content.contact.whiteCreatedAt !== join.anchor.peerContactCreatedAt
        ) {
          return {
            ok: false,
            error: "Result certificate's white contact timestamp does not match the join anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (
          !joinPeer &&
          challengeContact &&
          challenge.anchor?.contactCreatedAt !== undefined &&
          content.contact.white === challengeContact &&
          content.contact.whiteCreatedAt !== challenge.anchor.contactCreatedAt
        ) {
          return {
            ok: false,
            error: "Result certificate's white contact timestamp does not match the challenge anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (
          join.anchor?.contactEvent &&
          join.anchor?.contactCreatedAt !== undefined &&
          content.contact.blackCreatedAt !== join.anchor.contactCreatedAt
        ) {
          return {
            ok: false,
            error: "Result certificate's black contact timestamp does not match the join anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
      }

      if (content.trust) {
        if (
          join.anchor?.trustScore !== undefined &&
          content.trust.sharedFollows !== join.anchor.trustScore
        ) {
          return {
            ok: false,
            error: "Result certificate's trust score does not match the join anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (
          join.anchor?.mutual !== undefined &&
          content.trust.mutual !== join.anchor.mutual
        ) {
          return {
            ok: false,
            error: "Result certificate's mutual-follow flag does not match the join anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
        if (
          challenge.anchor?.trustScore !== undefined &&
          content.trust.sharedFollows !== challenge.anchor.trustScore
        ) {
          return {
            ok: false,
            error: "Result certificate's trust score does not match the challenge anchor",
            expectedMoveCount,
            lastMoveId,
          };
        }
      }

      const pair = computeRatingPair(
        content.ratings.whiteBefore,
        content.ratings.blackBefore,
        content.result,
        content.seq.white,
        content.seq.black,
        trustFactor(content.trust?.sharedFollows ?? 0)
      );
      if (
        pair.whiteAfter !== content.ratings.whiteAfter ||
        pair.blackAfter !== content.ratings.blackAfter
      ) {
        return { ok: false, error: "Result certificate has invalid Elo arithmetic", expectedMoveCount, lastMoveId };
      }
    }
  }

  return {
    ok: true,
    chess,
    expectedMoveCount,
    lastMoveId,
    boardProven: Boolean(boardResult),
  };
}


function eventTag(event: Event, name: string): string | undefined {
  return event.tags.find((tag) => tag[0] === name)?.[1];
}

/**
 * Replays the signed games that currently have only one result certificate and
 * returns a board proof for each one whose moves force the claimed result
 * (checkmate/stalemate/draw by rule). A player's certificate for such a game is
 * self-proving and does not need the opponent to countersign.
 */
export async function loadBoardProofs(
  certs: ChessResultCert[]
): Promise<Map<string, ChessGameProof>> {
  const byGame = new Map<string, ChessResultCert[]>();
  for (const cert of certs) {
    if (!cert.content.rated) continue;
    const list = byGame.get(cert.content.game) ?? [];
    list.push(cert);
    byGame.set(cert.content.game, list);
  }

  const singles = Array.from(byGame.entries())
    .filter(([, list]) => list.length === 1)
    .map(([gameId, list]) => ({ gameId, cert: list[0] }));
  if (singles.length === 0) return new Map();

  const challenges = new Map<string, Event[]>();
  const joins = new Map<string, Event[]>();
  const moveEvents = new Map<string, Event[]>();
  const append = (map: Map<string, Event[]>, key: string, event: Event) => {
    const list = map.get(key) ?? [];
    list.push(event);
    map.set(key, list);
  };

  const gameIds = singles.map((single) => single.gameId);
  for (let index = 0; index < gameIds.length; index += 50) {
    const chunk = gameIds.slice(index, index + 50);
    const [challengeBatch, joinBatch, moveBatch] = await Promise.all([
      collectOnce([{ kinds: [KIND_CHESS_CHALLENGE], "#d": chunk }], {
        timeoutMs: 8000,
        quietMs: 900,
      }),
      collectOnce([{ kinds: [KIND_CHESS_JOIN], "#d": chunk }], {
        timeoutMs: 8000,
        quietMs: 900,
      }),
      collectOnce([{ kinds: [KIND_CHESS_MOVE], "#g": chunk }], {
        timeoutMs: 8000,
        quietMs: 900,
      }),
    ]);
    for (const event of challengeBatch) {
      const gameId = eventTag(event, "d");
      if (gameId) append(challenges, gameId, event);
    }
    for (const event of joinBatch) {
      const gameId = eventTag(event, "d");
      if (gameId) append(joins, gameId, event);
    }
    for (const event of moveBatch) {
      const gameId = eventTag(event, "g");
      if (gameId) append(moveEvents, gameId, event);
    }
  }

  const proofs = new Map<string, ChessGameProof>();
  for (const single of singles) {
    // The challenge creator is White. Pin to that author so a third party
    // cannot poison the replay with a forged challenge carrying the same d-tag.
    const challengeEvents = (challenges.get(single.gameId) ?? []).filter(
      (event) => event.pubkey === single.cert.content.white
    );
    const challenge = selectCanonicalChallenge(challengeEvents);
    if (!challenge) continue;
    const join = selectCanonicalJoin(joins.get(single.gameId) ?? [], challenge);
    if (!join) continue;
    const rawMoves = (moveEvents.get(single.gameId) ?? [])
      .map(parseMove)
      .filter(
        (move): move is ChessMoveEvent =>
          move !== null && move.gameId === single.gameId
      )
      .sort((a, b) => a.ply - b.ply || a.createdAt - b.createdAt);
    const key = single.cert.content.key;
    let decryptFailed = false;
    const moves = rawMoves
      .map((move) => {
        if (!move.encrypted) return move;
        if (!key) {
          decryptFailed = true;
          return null;
        }
        try {
          return {
            ...move,
            uci: decryptGameText(key, move.ciphertext ?? ""),
          };
        } catch {
          decryptFailed = true;
          return null;
        }
      })
      .filter((move): move is ChessMoveEvent => move !== null);
    if (decryptFailed) continue;
    const check = verifyGameRecord({
      challenge,
      join,
      moves,
      cert: single.cert,
    });
    if (!check.ok || !check.boardProven) continue;
    proofs.set(single.gameId, {
      kind: "board",
      result: single.cert.content.result,
      reason: single.cert.content.reason,
    });
  }
  return proofs;
}
