import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  Chess,
  type Move,
  type PieceSymbol,
  type Square,
} from "chess.js";
import { DeterministicGame } from "../core/types";
import { Rng, rngFromHexSeed } from "../core/prng";

export type ChessColor = "w" | "b";
export type ChessResult = "1-0" | "0-1" | "1/2-1/2";
export type ChessResultReason =
  | "checkmate"
  | "stalemate"
  | "insufficient"
  | "fifty"
  | "repetition"
  | "resignation"
  | "agreement";

/** Results a verifier can derive by replaying the signed move log. These do
 *  not need a countersignature: one player's result cert plus the moves is
 *  enough. Resignation and agreement remain mutually signed. */
export const BOARD_PROVEN_REASONS: ChessResultReason[] = [
  "checkmate",
  "stalemate",
  "insufficient",
  "fifty",
  "repetition",
];

export function isBoardProvenReason(reason: ChessResultReason): boolean {
  return BOARD_PROVEN_REASONS.includes(reason);
}

export type BotDepth = 1 | 2 | 3;

export interface BotOptions {
  /** Which colour the human plays. The engine drives the other side. */
  playerColor: ChessColor;
  /** 1 = easy, 2 = medium, 3 = hard. */
  depth: BotDepth;
}

export const DEFAULT_BOT_OPTIONS: BotOptions = {
  playerColor: "w",
  depth: 2,
};

export interface ChessMoveRecord {
  uci: string;
  san: string;
  from: Square;
  to: Square;
  promotion?: PieceSymbol;
  color: ChessColor;
}

export type ChessGameStatus =
  | { kind: "playing"; turn: ChessColor; check: boolean }
  | { kind: "checkmate"; winner: ChessColor }
  | { kind: "stalemate" }
  | { kind: "draw"; reason: "insufficient" | "fifty" | "repetition" | "agreement" }
  | { kind: "resigned"; winner: ChessColor };

export interface ChessResultInfo {
  result: ChessResult;
  reason: ChessResultReason;
  /** Only set for resignation. Colour of the player who resigned. */
  resignedBy?: ChessColor;
}

export function otherColor(color: ChessColor): ChessColor {
  return color === "w" ? "b" : "w";
}

export function colorName(color: ChessColor): string {
  return color === "w" ? "White" : "Black";
}

export function uciFromMove(move: Move): string {
  return `${move.from}${move.to}${move.promotion ?? ""}`;
}

export function parseUci(uci: string): {
  from: Square;
  to: Square;
  promotion?: PieceSymbol;
} | null {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return null;
  return {
    from: uci.slice(0, 2) as Square,
    to: uci.slice(2, 4) as Square,
    promotion: (uci[4] as PieceSymbol) || undefined,
  };
}

export function statusFromChess(chess: Chess): ChessGameStatus {
  if (chess.isCheckmate()) {
    return { kind: "checkmate", winner: otherColor(chess.turn() as ChessColor) };
  }
  if (chess.isStalemate()) return { kind: "stalemate" };
  if (chess.isInsufficientMaterial()) return { kind: "draw", reason: "insufficient" };
  if (chess.isDrawByFiftyMoves()) return { kind: "draw", reason: "fifty" };
  if (chess.isThreefoldRepetition()) return { kind: "draw", reason: "repetition" };
  return {
    kind: "playing",
    turn: chess.turn() as ChessColor,
    check: chess.isCheck(),
  };
}

/** Board-derived result, or null while the game is still in progress. */
export function resultFromChess(chess: Chess): ChessResultInfo | null {
  if (chess.isCheckmate()) {
    const winner = otherColor(chess.turn() as ChessColor);
    return {
      result: winner === "w" ? "1-0" : "0-1",
      reason: "checkmate",
    };
  }
  if (chess.isStalemate()) return { result: "1/2-1/2", reason: "stalemate" };
  if (chess.isInsufficientMaterial()) return { result: "1/2-1/2", reason: "insufficient" };
  if (chess.isDrawByFiftyMoves()) return { result: "1/2-1/2", reason: "fifty" };
  if (chess.isThreefoldRepetition()) return { result: "1/2-1/2", reason: "repetition" };
  return null;
}

export function statusToResult(status: ChessGameStatus): ChessResultInfo | null {
  switch (status.kind) {
    case "playing":
      return null;
    case "checkmate":
      return { result: status.winner === "w" ? "1-0" : "0-1", reason: "checkmate" };
    case "stalemate":
      return { result: "1/2-1/2", reason: "stalemate" };
    case "draw":
      return { result: "1/2-1/2", reason: status.reason };
    case "resigned":
      return {
        result: status.winner === "w" ? "1-0" : "0-1",
        reason: "resignation",
        resignedBy: otherColor(status.winner),
      };
  }
}

export function resultForColor(result: ChessResult, color: ChessColor): 0 | 0.5 | 1 {
  if (result === "1/2-1/2") return 0.5;
  if (result === "1-0") return color === "w" ? 1 : 0;
  return color === "b" ? 1 : 0;
}

export function winnerOfResult(result: ChessResult): ChessColor | null {
  if (result === "1-0") return "w";
  if (result === "0-1") return "b";
  return null;
}

/** All legal moves from a square, carrying their promotion options. */
export function legalMovesFrom(
  chess: Chess,
  square: Square
): Array<{ to: Square; promotion?: PieceSymbol; isCapture: boolean }> {
  return chess.moves({ square, verbose: true }).map((move) => ({
    to: move.to,
    promotion: move.promotion,
    isCapture: Boolean(move.captured),
  }));
}

/** True if `from`-`to` is a promotion that needs a piece choice. */
export function isPromotionMove(chess: Chess, from: Square, to: Square): boolean {
  const piece = chess.get(from);
  if (!piece || piece.type !== "p") return false;
  return (piece.color === "w" && to[1] === "8") || (piece.color === "b" && to[1] === "1");
}

export function moveToRecord(move: Move): ChessMoveRecord {
  return {
    uci: uciFromMove(move),
    san: move.san,
    from: move.from,
    to: move.to,
    promotion: move.promotion,
    color: move.color as ChessColor,
  };
}

export function historyRecords(chess: Chess): ChessMoveRecord[] {
  return chess.history({ verbose: true }).map(moveToRecord);
}

/** Replays UCI moves from the initial position. Returns the first bad move, if any. */
export function replayUci(
  uciMoves: string[]
): { chess: Chess; badIndex: number | null } {
  const chess = new Chess();
  for (let index = 0; index < uciMoves.length; index++) {
    const parsed = parseUci(uciMoves[index]);
    if (!parsed) return { chess, badIndex: index };
    try {
      chess.move(parsed);
    } catch {
      return { chess, badIndex: index };
    }
  }
  return { chess, badIndex: null };
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

const PIECE_VALUE: Record<PieceSymbol, number> = {
  p: 100,
  n: 320,
  b: 330,
  r: 500,
  q: 900,
  k: 0,
};

const MATE = 1_000_000;

function centreBonus(square: Square): number {
  const file = square.charCodeAt(0) - 97;
  const rank = Number(square[1]) - 1;
  const fileDistance = Math.abs(3.5 - file);
  const rankDistance = Math.abs(3.5 - rank);
  return Math.round((7 - (fileDistance + rankDistance)) * 4);
}

/** A small, deterministic evaluation: material, pawn advancement, centre
 *  control, and a mild castling bonus. Good enough for a casual opponent. */
function evaluate(chess: Chess): number {
  const board = chess.board();
  let score = 0;

  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const piece = board[row][col];
      if (!piece) continue;
      const sign = piece.color === "w" ? 1 : -1;
      let value = PIECE_VALUE[piece.type];

      if (piece.type === "p") {
        // Advance pawns, especially towards the centre.
        const rank = piece.color === "w" ? 7 - row : row;
        value += rank * 8;
        if (col >= 2 && col <= 5) value += 6;
      } else if (piece.type === "n" || piece.type === "b") {
        value += centreBonus(piece.square);
        // Nudge pieces off the back rank.
        if ((piece.color === "w" && row === 7) || (piece.color === "b" && row === 0)) {
          value -= 12;
        }
      } else if (piece.type === "r") {
        const rank = piece.color === "w" ? 7 - row : row;
        if (rank === 6) value += 15; // seventh rank
      } else if (piece.type === "q") {
        value += Math.round(centreBonus(piece.square) / 2);
      } else if (piece.type === "k") {
        // Prefer a castled / sheltered king. The king is not worth material.
        const file = piece.square.charCodeAt(0) - 97;
        if (file === 6 || file === 2) value += 30;
        if (file === 3 || file === 4) value -= 18;
      }

      score += sign * value;
    }
  }

  // Tiny mobility term keeps the bot from shuffling pieces forever.
  score += (chess.turn() === "w" ? 1 : -1) * chess.moves().length * 2;
  return score;
}

function moveScoreForOrdering(move: Move): number {
  let score = 0;
  if (move.captured) score += 10 * PIECE_VALUE[move.captured] - PIECE_VALUE[move.piece];
  if (move.promotion) score += PIECE_VALUE[move.promotion];
  if (move.san.includes("+")) score += 30;
  if (move.san.includes("#")) score += 1000;
  return score;
}

function search(chess: Chess, depth: number, alpha: number, beta: number): number {
  if (chess.isGameOver()) {
    if (chess.isCheckmate()) return -MATE;
    return 0;
  }
  if (depth <= 0) {
    const raw = evaluate(chess);
    return chess.turn() === "w" ? raw : -raw;
  }

  const moves = chess.moves({ verbose: true });
  moves.sort((a, b) => moveScoreForOrdering(b) - moveScoreForOrdering(a));

  let best = -Infinity;
  for (const move of moves) {
    chess.move(move);
    const score = -search(chess, depth - 1, -beta, -alpha);
    chess.undo();
    if (score > best) best = score;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

/** Picks a move for the side to move. The seeded RNG only shuffles equally
 *  evaluated root moves, so live play and a later replay pick identically. */
export function chooseBotMove(chess: Chess, depth: BotDepth, rng: Rng): Move | null {
  const moves = chess.moves({ verbose: true });
  if (moves.length === 0) return null;

  // Fisher-Yates with the seeded RNG: gives each game a little personality
  // without making the engine nondeterministic.
  for (let i = moves.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [moves[i], moves[j]] = [moves[j], moves[i]];
  }
  moves.sort((a, b) => moveScoreForOrdering(b) - moveScoreForOrdering(a));

  let bestMove = moves[0];
  let bestScore = -Infinity;
  for (const move of moves) {
    chess.move(move);
    const score = -search(chess, depth - 1, -Infinity, Infinity);
    chess.undo();
    if (score > bestScore) {
      bestScore = score;
      bestMove = move;
    }
  }
  return bestMove;
}

export function suggestBotDepth(seed: string): BotDepth {
  const first = seed.slice(0, 2);
  const n = parseInt(first, 16);
  if (n < 85) return 1;
  if (n < 213) return 2;
  return 3;
}

/**
 * A deterministic human-vs-computer game. The human's moves arrive through
 * `applyInput`; the bot replies immediately in the same call, so a replay of
 * the published human input log reconstructs the whole game including the
 * computer's replies.
 */
export class ChessBotEngine implements DeterministicGame<string> {
  private chess = new Chess();
  private rng!: Rng;
  private resignedBy: ChessColor | null = null;

  constructor(private options: BotOptions = DEFAULT_BOT_OPTIONS) {}

  init(seed: string): void {
    this.chess = new Chess();
    this.rng = rngFromHexSeed(seed);
    this.resignedBy = null;
    if (this.options.playerColor === "b") this.playBotMove();
  }

  get playerColor(): ChessColor {
    return this.options.playerColor;
  }

  get depth(): BotDepth {
    return this.options.depth;
  }

  get game(): Chess {
    return this.chess;
  }

  get fen(): string {
    return this.chess.fen();
  }

  get turn(): ChessColor {
    return this.chess.turn() as ChessColor;
  }

  get moves(): ChessMoveRecord[] {
    return historyRecords(this.chess);
  }

  get lastMove(): ChessMoveRecord | null {
    const moves = this.moves;
    return moves.length ? moves[moves.length - 1] : null;
  }

  get status(): ChessGameStatus {
    if (this.resignedBy) {
      return { kind: "resigned", winner: otherColor(this.resignedBy) };
    }
    return statusFromChess(this.chess);
  }

  get result(): ChessResultInfo | null {
    return statusToResult(this.status);
  }

  /** Applies a human move. Returns false for illegal moves or the wrong turn. */
  playPlayerMove(uci: string): boolean {
    if (this.resignedBy || this.chess.isGameOver()) return false;
    if (this.chess.turn() !== this.options.playerColor) return false;
    const parsed = parseUci(uci);
    if (!parsed) return false;
    try {
      this.chess.move(parsed);
      return true;
    } catch {
      return false;
    }
  }

  /** Lets the engine play one move for its own side. */
  playBotMove(): boolean {
    if (this.resignedBy || this.chess.isGameOver()) return false;
    if (this.chess.turn() === this.options.playerColor) return false;
    const move = chooseBotMove(this.chess, this.options.depth, this.rng);
    if (!move) return false;
    this.chess.move(move);
    return true;
  }

  applyInput(action: string, _t: number): void {
    if (!this.playPlayerMove(action)) return;
    if (!this.chess.isGameOver()) this.playBotMove();
  }

  tick(_dtMs: number): void {
    // Turn-based: nothing advances without an input.
  }

  getScore(): number {
    const result = this.result;
    if (!result) return 0;
    return resultForColor(result.result, this.options.playerColor);
  }

  isGameOver(): boolean {
    return Boolean(this.resignedBy) || this.chess.isGameOver();
  }

  getStateHash(): string {
    return bytesToHex(sha256(new TextEncoder().encode(this.chess.fen()))).slice(0, 16);
  }

  resign(): void {
    if (!this.isGameOver()) this.resignedBy = this.options.playerColor;
  }

  /**
   * Undo the last full human turn: the bot's reply and the human move that
   * prompted it. Does nothing before the human has moved.
   */
  undoFullTurn(): void {
    if (this.resignedBy) {
      this.resignedBy = null;
      return;
    }
    const humanMoves = this.chess
      .history({ verbose: true })
      .filter((move) => move.color === this.options.playerColor).length;
    if (humanMoves === 0) return;

    // Remove the bot's reply (if present), then the human's move.
    if (this.chess.turn() === this.options.playerColor) this.chess.undo();
    if (this.chess.turn() === this.options.playerColor) {
      // Still our turn after one undo means there was no bot reply to remove;
      // undo the human move itself.
      if (this.chess.history().length > 0) this.chess.undo();
    } else if (this.chess.history().length > 0) {
      this.chess.undo();
    }

    // If the human plays black, the engine's opening move must be restored.
    if (this.options.playerColor === "b" && this.chess.turn() === "w") {
      this.playBotMove();
    }
  }

  /** A PGN with the game's result, suitable for copy/share. */
  pgn(): string {
    const result = this.result;
    const date = new Date().toISOString().slice(0, 10);
    this.chess.setHeader("Event", "Pollerama Chess (practice)");
    this.chess.setHeader("Site", "Pollerama");
    this.chess.setHeader("Date", date);
    this.chess.setHeader("White", this.options.playerColor === "w" ? "You" : `Computer (${this.options.depth})`);
    this.chess.setHeader("Black", this.options.playerColor === "b" ? "You" : `Computer (${this.options.depth})`);
    this.chess.setHeader("Result", result?.result ?? "*");
    return this.chess.pgn();
  }
}
