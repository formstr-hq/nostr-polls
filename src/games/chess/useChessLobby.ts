import { useEffect, useMemo, useRef, useState } from "react";
import { dataLayer } from "@formstr/local-relay";
import { collectOnce } from "../../dataLayer/collect";
import type { Event } from "@formstr/local-relay";
import { useRelayRefresh } from "../../dataLayer/hooks";
import type { ChessColor, ChessResult } from "./engine";
import {
  CHESS_OPEN_TOPIC,
  KIND_CHESS_CHALLENGE,
  KIND_CHESS_JOIN,
  KIND_CHESS_RESULT,
  type ChessChallenge,
  type ChessJoin,
  type ChessResultCert,
  parseResultCert,
  resultContentEquals,
  selectCanonicalChallenge,
  selectCanonicalJoin,
} from "./protocol";

export type LobbyGameStatus =
  | "open"
  | "pending"
  | "active"
  | "result-pending"
  | "finished"
  | "cancelled";

export interface ChessLobbyGame {
  gameId: string;
  challenge: ChessChallenge;
  join: ChessJoin | null;
  cert: ChessResultCert | null;
  opponent: string | null;
  myColor: ChessColor | null;
  isMine: boolean;
  private: boolean;
  status: LobbyGameStatus;
  result: ChessResult | null;
  rated: boolean;
  createdAt: number;
  lastActivity: number;
  /** The current user can accept this challenge right now. */
  canAccept: boolean;
}

export interface ChessLobby {
  myGames: ChessLobbyGame[];
  openGames: ChessLobbyGame[];
  loading: boolean;
}

/**
 * A compact, live lobby. It subscribes to challenges the user can see, joins,
 * and result certificates, then derives one row per game. Full move history is
 * only loaded when a game screen is opened.
 */
export function useChessLobby(pubkey?: string | null): ChessLobby {
  const [events, setEvents] = useState<Event[]>([]);
  const [loading, setLoading] = useState(true);
  const refresh = useRelayRefresh();
  const activePubkeyRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const isNewAccount = activePubkeyRef.current !== pubkey;
    activePubkeyRef.current = pubkey;
    if (isNewAccount) {
      setEvents([]);
      setLoading(true);
    }

    const filters: Parameters<typeof dataLayer.observe>[0] = [
      { kinds: [KIND_CHESS_CHALLENGE], "#t": [CHESS_OPEN_TOPIC] },
    ];
    if (pubkey) {
      filters.push(
        { kinds: [KIND_CHESS_CHALLENGE], authors: [pubkey] },
        { kinds: [KIND_CHESS_CHALLENGE], "#p": [pubkey] },
        { kinds: [KIND_CHESS_JOIN], authors: [pubkey] },
        { kinds: [KIND_CHESS_JOIN], "#p": [pubkey] },
        { kinds: [KIND_CHESS_RESULT], authors: [pubkey] },
        { kinds: [KIND_CHESS_RESULT], "#p": [pubkey] }
      );
    }

    let eoseTimer: ReturnType<typeof setTimeout> | null = null;
    const settle = () => {
      if (eoseTimer) {
        clearTimeout(eoseTimer);
        eoseTimer = null;
      }
      setLoading(false);
    };
    const handle = dataLayer.observe(filters, {
      onEvent: (event) => {
        settle();
        setEvents((previous) => {
          if (previous.some((candidate) => candidate.id === event.id)) return previous;
          return [...previous, event];
        });
      },
      onEose: () => {
        if (eoseTimer) clearTimeout(eoseTimer);
        eoseTimer = setTimeout(settle, 900);
      },
    });
    const fallback = setTimeout(settle, 5000);
    return () => {
      clearTimeout(fallback);
      if (eoseTimer) clearTimeout(eoseTimer);
      handle.unobserve();
    };
  }, [pubkey, refresh]);

  // A private-link challenge has no `p` tag for the joiner and is not in the
  // public feed. Once the user's join event arrives, fetch the challenge by its
  // d-tag so the game appears in "My games".
  useEffect(() => {
    if (!pubkey) return;
    const joinedGameIds = new Set<string>();
    const knownChallenges = new Set<string>();
    for (const event of events) {
      const gameId = event.tags.find((tag) => tag[0] === "d")?.[1];
      if (!gameId) continue;
      if (event.kind === KIND_CHESS_CHALLENGE) knownChallenges.add(gameId);
      if (event.kind !== KIND_CHESS_JOIN) continue;
      const mentionsMe = event.tags.some((tag) => tag[0] === "p" && tag[1] === pubkey);
      if (event.pubkey === pubkey || mentionsMe) joinedGameIds.add(gameId);
    }
    const missing = Array.from(joinedGameIds).filter(
      (gameId) => !knownChallenges.has(gameId)
    );
    if (missing.length === 0) return;

    let cancelled = false;
    collectOnce(
      [{ kinds: [KIND_CHESS_CHALLENGE], "#d": missing }],
      { timeoutMs: 6000, quietMs: 700 }
    ).then((fetched) => {
      if (cancelled || fetched.length === 0) return;
      setEvents((previous) => {
        const ids = new Set(previous.map((event) => event.id));
        const additions = fetched.filter((event) => !ids.has(event.id));
        return additions.length ? [...previous, ...additions] : previous;
      });
    });
    return () => {
      cancelled = true;
    };
  }, [events, pubkey]);

  return useMemo(() => {
    const challengeByGame = new Map<string, Event[]>();
    const joinByGame = new Map<string, Event[]>();
    const certsByGame = new Map<string, ChessResultCert[]>();

    for (const event of events) {
      const gameId = event.tags.find((tag) => tag[0] === "d")?.[1];
      if (!gameId) continue;
      if (event.kind === KIND_CHESS_CHALLENGE) {
        const list = challengeByGame.get(gameId) ?? [];
        list.push(event);
        challengeByGame.set(gameId, list);
      } else if (event.kind === KIND_CHESS_JOIN) {
        const list = joinByGame.get(gameId) ?? [];
        list.push(event);
        joinByGame.set(gameId, list);
      } else if (event.kind === KIND_CHESS_RESULT) {
        const cert = parseResultCert(event);
        if (!cert) continue;
        const list = certsByGame.get(gameId) ?? [];
        list.push(cert);
        certsByGame.set(gameId, list);
      }
    }

    const games: ChessLobbyGame[] = [];
    for (const [gameId, challengeEvents] of Array.from(challengeByGame.entries())) {
      const challenge = selectCanonicalChallenge(challengeEvents);
      if (!challenge) continue;
      const join = selectCanonicalJoin(joinByGame.get(gameId) ?? [], challenge);
      const certs = certsByGame.get(gameId) ?? [];

      let cert: ChessResultCert | null = null;
      if (join) {
        const whiteCert = certs.find((candidate) => candidate.author === challenge.white);
        const blackCert = certs.find((candidate) => candidate.author === join.joiner);
        if (
          whiteCert &&
          blackCert &&
          resultContentEquals(whiteCert.content, blackCert.content)
        ) {
          cert = whiteCert;
        }
      }
      if (!cert) cert = certs[0] ?? null;

      const myColor: ChessColor | null = !pubkey
        ? null
        : challenge.white === pubkey
        ? "w"
        : (join?.joiner ?? challenge.black) === pubkey
        ? "b"
        : null;
      const isMine = Boolean(pubkey && (myColor || challenge.black === pubkey));
      const opponent = !myColor
        ? null
        : myColor === "w"
        ? (join?.joiner ?? challenge.black) || null
        : challenge.white;

      let status: LobbyGameStatus;
      if (challenge.cancelled) status = "cancelled";
      else if (cert) status = "finished";
      else if (!join && challenge.black) status = "pending";
      else if (!join) status = "open";
      else if (certs.length > 0) status = "result-pending";
      else status = "active";

      const canAccept = Boolean(
        pubkey &&
          !challenge.cancelled &&
          !join &&
          challenge.creator !== pubkey &&
          (challenge.open || challenge.private || challenge.black === pubkey)
      );

      const timestamps = [
        challenge.createdAt,
        join?.createdAt ?? 0,
        ...certs.map((candidate) => candidate.event.created_at),
      ];

      games.push({
        gameId,
        challenge,
        join,
        cert,
        opponent,
        myColor,
        isMine,
        private: challenge.private,
        status,
        result: cert?.content.result ?? null,
        rated: challenge.rated,
        createdAt: challenge.createdAt,
        lastActivity: Math.max(...timestamps),
        canAccept,
      });
    }

    const myGames = games
      .filter((game) => game.isMine)
      .sort((a, b) => b.lastActivity - a.lastActivity);
    const openGames = games
      .filter(
        (game) =>
          game.challenge.open &&
          !game.join &&
          !game.challenge.cancelled &&
          (!pubkey || game.challenge.creator !== pubkey)
      )
      .sort((a, b) => b.createdAt - a.createdAt);

    return { myGames, openGames, loading };
  }, [events, loading, pubkey]);
}
