import type { ChessResult } from "./engine";

/** Every player starts here; the first rated result must anchor to it. */
export const CHESS_START_RATING = 1200;

/** Strong-trust threshold used for the client-side "WoT verified" badge and
 *  the WoT-only leaderboard. It is NOT a permission gate: games below it can
 *  still be played and rated, just with a smaller trust weight. */
export const CHESS_MIN_SHARED_FOLLOWS = 3;

/** Weight used when a game has no verifiable WoT proof. */
export const DEFAULT_TRUST_FACTOR = 0.3;

/**
 * Client-side trust weight. Trust is applied when calculating Elo, not when
 * allowing a game to start. Ten or more shared follows gets full K; a game
 * with no proof uses the 30% floor.
 */
export function trustFactor(sharedFollows: number): number {
  return Math.max(
    DEFAULT_TRUST_FACTOR,
    Math.min(1, DEFAULT_TRUST_FACTOR + 0.7 * (sharedFollows / 10))
  );
}

/**
 * Standard Elo K-factor, shrinking as a player accumulates rated games.
 * Fixed by the protocol so every verifier computes the same delta.
 */
export function kFactor(gamesPlayed: number): number {
  if (gamesPlayed < 10) return 40;
  if (gamesPlayed < 30) return 20;
  return 10;
}

export function expectedScore(selfRating: number, opponentRating: number): number {
  return 1 / (1 + Math.pow(10, (opponentRating - selfRating) / 400));
}

export function eloDelta(
  selfRating: number,
  opponentRating: number,
  score: 0 | 0.5 | 1,
  gamesPlayed: number,
  trust = 1
): number {
  return Math.round(
    kFactor(gamesPlayed) * trust * (score - expectedScore(selfRating, opponentRating))
  );
}

export interface RatingPair {
  whiteAfter: number;
  blackAfter: number;
}

/**
 * Applies one match to both players. `whiteSeq` / `blackSeq` are the number of
 * rated games each player has completed *before* this match (0 for a debut),
 * which is what selects the K-factor.
 */
export function computeRatingPair(
  whiteBefore: number,
  blackBefore: number,
  result: ChessResult,
  whiteSeq: number,
  blackSeq: number,
  trust = 1
): RatingPair {
  const whiteScore: 0 | 0.5 | 1 =
    result === "1-0" ? 1 : result === "0-1" ? 0 : 0.5;
  const blackScore: 0 | 0.5 | 1 =
    result === "0-1" ? 1 : result === "1-0" ? 0 : 0.5;

  return {
    whiteAfter:
      whiteBefore + eloDelta(whiteBefore, blackBefore, whiteScore, whiteSeq, trust),
    blackAfter:
      blackBefore + eloDelta(blackBefore, whiteBefore, blackScore, blackSeq, trust),
  };
}
