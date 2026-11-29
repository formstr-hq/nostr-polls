import { useEffect, useMemo, useRef, useState } from "react";
import { Chess } from "chess.js";
import { dataLayer } from "@formstr/local-relay";
import type { Event } from "@formstr/local-relay";
import { useRelayRefresh } from "../../dataLayer/hooks";
import type { ChessGameStatus, ChessResultInfo } from "./engine";
import { parseUci, resultFromChess, statusFromChess } from "./engine";
import {
  KIND_CHESS_CHALLENGE,
  KIND_CHESS_JOIN,
  KIND_CHESS_MOVE,
  KIND_CHESS_RESULT,
  type ChessChallenge,
  type ChessJoin,
  type ChessMoveEvent,
  type ChessResultCert,
  parseMove,
  parseResultCert,
  resultContentEquals,
  selectCanonicalChallenge,
  selectCanonicalJoin,
} from "./protocol";
import { verifyGameRecord } from "./elo";
import { decryptGameText } from "./gameCrypto";

export type ChessGamePhase =
  | "loading"
  | "not-found"
  | "open"
  | "pending"
  | "active"
  | "result-pending"
  | "finished"
  | "cancelled"
  | "invalid";

export interface ChessGameView {
  phase: ChessGamePhase;
  loading: boolean;
  challenge: ChessChallenge | null;
  join: ChessJoin | null;
  moves: ChessMoveEvent[];
  certs: ChessResultCert[];
  /** The mutually-signed result if both players published one. */
  agreedCert: ChessResultCert | null;
  /** Both players published result certificates, but they disagree. */
  certMismatch: boolean;
  chess: Chess | null;
  status: ChessGameStatus | null;
  result: ChessResultInfo | null;
  error: string | null;
  verificationError: string | null;
  /** Encrypted moves are still being decrypted, or the link key is missing. */
  decrypting: boolean;
  decryptionError: string | null;
  moveCount: number;
  lastMove: ChessMoveEvent | null;
}

const EMPTY: ChessGameView = {
  phase: "loading",
  loading: true,
  challenge: null,
  join: null,
  moves: [],
  certs: [],
  agreedCert: null,
  certMismatch: false,
  chess: null,
  status: null,
  result: null,
  error: null,
  verificationError: null,
  decrypting: false,
  decryptionError: null,
  moveCount: 0,
  lastMove: null,
};

/**
 * Live subscription to one chess game. The reducer is intentionally derived:
 * every event (challenge update, join, move, result certificate) is merged
 * and the game is replayed from scratch, so late-arriving or out-of-order relay
 * events can never desync the board.
 */
export function useChessGame(
  gameId: string | undefined,
  hostPubkey?: string | null,
  gameKey?: string | null
): ChessGameView {
  const [challengeEvents, setChallengeEvents] = useState<Event[]>([]);
  const [joinEvents, setJoinEvents] = useState<Event[]>([]);
  const [moveEvents, setMoveEvents] = useState<Event[]>([]);
  const [resultEvents, setResultEvents] = useState<Event[]>([]);
  const [loading, setLoading] = useState(true);
  const [decryptedMoves, setDecryptedMoves] = useState<Map<string, string>>(new Map());
  const [decrypting, setDecrypting] = useState(false);
  const [decryptionError, setDecryptionError] = useState<string | null>(null);
  const refresh = useRelayRefresh();
  const activeGameRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    const isNewGame = activeGameRef.current !== gameId;
    activeGameRef.current = gameId;
    if (isNewGame) {
      setChallengeEvents([]);
      setJoinEvents([]);
      setMoveEvents([]);
      setResultEvents([]);
      setDecryptedMoves(new Map());
      setDecryptionError(null);
      setLoading(true);
    }
    if (!gameId) {
      setLoading(false);
      return;
    }

    const merge = (setter: React.Dispatch<React.SetStateAction<Event[]>>) => (event: Event) => {
      setter((previous) => {
        if (previous.some((candidate) => candidate.id === event.id)) return previous;
        return [...previous, event];
      });
    };
    const onChallenge = merge(setChallengeEvents);
    const onJoin = merge(setJoinEvents);
    const onMove = merge(setMoveEvents);
    const onResult = merge(setResultEvents);
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const settle = () => {
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }
      setLoading(false);
    };

    const handle = dataLayer.observe(
      [
        { kinds: [KIND_CHESS_CHALLENGE], "#d": [gameId] },
        { kinds: [KIND_CHESS_JOIN], "#d": [gameId] },
        { kinds: [KIND_CHESS_MOVE], "#g": [gameId] },
        { kinds: [KIND_CHESS_RESULT], "#d": [gameId] },
      ],
      {
        onEvent: (event) => {
          settle();
          if (event.kind === KIND_CHESS_CHALLENGE) onChallenge(event);
          else if (event.kind === KIND_CHESS_JOIN) onJoin(event);
          else if (event.kind === KIND_CHESS_MOVE) onMove(event);
          else if (event.kind === KIND_CHESS_RESULT) onResult(event);
        },
        // A cold cache EOSE can land before the worker's upstream fetch. Give
        // the first relay events a short grace period so a deep link does not
        // flash "Game not found" before the challenge arrives.
        onEose: () => {
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(settle, 1200);
        },
      }
    );

    const fallback = setTimeout(settle, 5000);
    return () => {
      clearTimeout(fallback);
      if (settleTimer) clearTimeout(settleTimer);
      handle.unobserve();
    };
  }, [gameId, refresh, gameKey]);

  const encryptedGame = useMemo(
    () =>
      Boolean(
        selectCanonicalChallenge(challengeEvents, hostPubkey)?.encrypted
      ),
    [challengeEvents, hostPubkey]
  );

  const resultKey = useMemo(() => {
    const challenge = selectCanonicalChallenge(challengeEvents, hostPubkey);
    const join = challenge ? selectCanonicalJoin(joinEvents, challenge) : null;
    const participants = new Set(
      [challenge?.white, join?.joiner].filter(
        (pubkey): pubkey is string => Boolean(pubkey)
      )
    );
    for (const event of resultEvents) {
      const cert = parseResultCert(event);
      if (cert?.content.key && participants.has(cert.author)) {
        return cert.content.key;
      }
    }
    return null;
  }, [resultEvents, challengeEvents, joinEvents, hostPubkey]);

  // Decrypt encrypted moves with the link key, or with the key revealed by a
  // rated result certificate. Casual encrypted games without the link key stay
  // unreadable (by design).
  useEffect(() => {
    if (!encryptedGame) {
      setDecryptedMoves(new Map());
      setDecrypting(false);
      setDecryptionError(null);
      return;
    }
    const encrypted = moveEvents
      .map(parseMove)
      .filter(
        (move): move is ChessMoveEvent =>
          move !== null && move.encrypted
      );
    if (encrypted.length === 0) {
      setDecryptedMoves(new Map());
      setDecrypting(false);
      setDecryptionError(null);
      return;
    }
    const key = gameKey ?? resultKey;
    if (!key) {
      setDecryptedMoves(new Map());
      setDecrypting(true);
      setDecryptionError(null);
      return;
    }
    let failed = 0;
    const entries: Array<[string, string]> = [];
    for (const move of encrypted) {
      try {
        entries.push([
          move.event.id,
          decryptGameText(key, move.ciphertext ?? ""),
        ]);
      } catch {
        failed++;
      }
    }
    setDecryptedMoves(new Map(entries));
    setDecrypting(false);
    setDecryptionError(
      failed > 0
        ? `Could not decrypt ${failed} encrypted move${failed === 1 ? "" : "s"}`
        : null
    );
  }, [moveEvents, resultEvents, gameKey, resultKey, encryptedGame]);

  return useMemo(() => {
    if (!gameId) return { ...EMPTY, loading: false, phase: "not-found" };

    const challenge = selectCanonicalChallenge(challengeEvents, hostPubkey);
    if (!challenge) {
      return {
        ...EMPTY,
        loading,
        phase: loading ? "loading" : "not-found",
      };
    }
    if (challenge.cancelled) {
      return { ...EMPTY, loading, challenge, phase: "cancelled" };
    }

    const join = selectCanonicalJoin(joinEvents, challenge);
    const participants = new Set([challenge.white, ...(join ? [join.joiner] : [])]);
    const rawMoves = moveEvents
      .map(parseMove)
      .filter((move): move is ChessMoveEvent => Boolean(move))
      .filter((move) => participants.has(move.author))
      .sort((a, b) => a.ply - b.ply || a.createdAt - b.createdAt);
    const moves = rawMoves.map((move) => {
      if (!move.encrypted) return move;
      const uci = decryptedMoves.get(move.event.id);
      return uci ? { ...move, uci } : move;
    });

    const chess = new Chess();
    let error: string | null = null;
    let decryptPending = false;
    for (let index = 0; index < moves.length; index++) {
      const move = moves[index];
      if (move.ply !== index) {
        error = `Move ${index + 1} is missing or duplicated`;
        break;
      }
      const expected = index % 2 === 0 ? challenge.white : join?.joiner;
      if (!expected || move.author !== expected) {
        error = `Move ${index + 1} was signed by the wrong player`;
        break;
      }
      if (challenge.encrypted && !move.encrypted) {
        error = `Move ${index + 1} is not encrypted in an encrypted game`;
        break;
      }
      if (!challenge.encrypted && move.encrypted) {
        error = `Move ${index + 1} is unexpectedly encrypted`;
        break;
      }
      if (move.encrypted && !move.uci) {
        decryptPending = true;
        break;
      }
      const parsed = parseUci(move.uci);
      if (!parsed) {
        error = `Move ${index + 1} is malformed`;
        break;
      }
      try {
        chess.move(parsed);
      } catch {
        error = `Move ${index + 1} is illegal`;
        break;
      }
    }

    const certs = resultEvents
      .map(parseResultCert)
      .filter((cert): cert is ChessResultCert => Boolean(cert))
      .filter((cert) => participants.has(cert.author));
    const byAuthor = new Map<string, ChessResultCert>();
    for (const cert of certs) {
      const current = byAuthor.get(cert.author);
      if (!current || cert.event.created_at > current.event.created_at) {
        byAuthor.set(cert.author, cert);
      }
    }
    let agreedCert: ChessResultCert | null = null;
    if (join) {
      const whiteCert = byAuthor.get(challenge.white);
      const blackCert = byAuthor.get(join.joiner);
      if (whiteCert && blackCert && resultContentEquals(whiteCert.content, blackCert.content)) {
        agreedCert = whiteCert;
      }
    }
    const certMismatch = Boolean(join && byAuthor.size >= 2 && !agreedCert);

    const boardResult =
      error || decryptPending ? null : resultFromChess(chess);
    const status = error || decryptPending ? null : statusFromChess(chess);
    const certResult = agreedCert
      ? ({
          result: agreedCert.content.result,
          reason: agreedCert.content.reason,
          ...(agreedCert.content.resignedBy
            ? { resignedBy: agreedCert.content.resignedBy }
            : {}),
        } as ChessResultInfo)
      : null;
    // A board-proven result (checkmate/stalemate/draw by rule) always wins over
    // a lone or mismatched certificate; the latter is caught by verifyGameRecord.
    const result = boardResult ?? certResult;

    let verificationError: string | null = null;
    if (certMismatch) {
      verificationError = "The two players published different result documents, so this game cannot be rated.";
    } else if (agreedCert && join && !decryptPending) {
      const check = verifyGameRecord({ challenge, join, moves, cert: agreedCert });
      if (!check.ok) verificationError = check.error ?? "Game verification failed";
    }

    let phase: ChessGamePhase;
    if (error) phase = "invalid";
    else if (agreedCert || boardResult) phase = "finished";
    else if (certs.length > 0) phase = "result-pending";
    else if (join) phase = "active";
    else if (challenge.black) phase = "pending";
    else phase = "open";

    return {
      phase,
      loading,
      challenge,
      join,
      moves,
      certs,
      agreedCert,
      certMismatch,
      chess,
      status,
      result,
      error,
      verificationError,
      decrypting: decrypting || decryptPending,
      decryptionError,
      moveCount: moves.length,
      lastMove: moves.length ? moves[moves.length - 1] : null,
    };
  }, [
    gameId,
    hostPubkey,
    loading,
    challengeEvents,
    joinEvents,
    moveEvents,
    resultEvents,
    decryptedMoves,
    decrypting,
    decryptionError,
  ]);
}

/** Colour the given player has in this game, or null for a spectator. */
export function colorForPlayer(
  challenge: ChessChallenge | null,
  join: ChessJoin | null,
  pubkey: string | undefined
): "w" | "b" | null {
  if (!challenge || !pubkey) return null;
  if (challenge.white === pubkey) return "w";
  if ((join?.joiner ?? challenge.black) === pubkey) return "b";
  return null;
}
