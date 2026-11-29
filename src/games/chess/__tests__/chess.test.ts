import { Chess } from "chess.js";
import { rngFromHexSeed } from "../../core/prng";
import {
  ChessBotEngine,
  chooseBotMove,
  parseUci,
  replayUci,
  resultFromChess,
  statusFromChess,
} from "../engine";
import {
  buildResultContent,
  isTrustedAnchor,
  parseChallenge,
  parseMove,
  parseResultCert,
  stableStringify,
  type ChessChallenge,
  type ChessJoin,
  type ChessMoveEvent,
  type ChessRatingAnchor,
  type ChessResultCert,
  type ChessResultContent,
} from "../protocol";
import {
  CHESS_MIN_SHARED_FOLLOWS,
  CHESS_START_RATING,
  computeRatingPair,
  eloDelta,
  expectedScore,
  kFactor,
  trustFactor,
} from "../ratingMath";
import { verifyGameRecord, verifyRatingChain } from "../elo";
import { trustProofFromEvents, type ChessTrustLookup } from "../trust";
import {
  decryptGameText,
  encryptGameText,
  gameKeyFromHash,
  generateGameKey,
} from "../gameCrypto";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const X = "1".repeat(64);
const Y = "2".repeat(64);
const Z = "3".repeat(64);

function event(
  id: string,
  pubkey: string,
  kind: number,
  tags: string[][],
  content = "",
  createdAt = 1
) {
  return {
    id,
    pubkey,
    kind,
    tags,
    content,
    created_at: createdAt,
    sig: "sig",
  } as unknown as import("nostr-tools").Event;
}

function cert(
  id: string,
  author: string,
  content: ChessResultContent,
  createdAt = 1
): ChessResultCert {
  return {
    event: event(id, author, 33407, [["d", content.game]], JSON.stringify(content), createdAt),
    author,
    content,
  };
}

function contact(id: string, pubkey: string, follows: string[], createdAt = 1) {
  return event(
    id,
    pubkey,
    3,
    follows.map((follow) => ["p", follow]),
    "",
    createdAt
  );
}

interface TrustedGameOptions {
  gameId?: string;
  white?: string;
  black?: string;
  whiteRating?: number;
  blackRating?: number;
  whitePrev?: string;
  blackPrev?: string;
  whiteSeq?: number;
  blackSeq?: number;
  result?: "1-0" | "0-1" | "1/2-1/2";
  reason?: ChessResultContent["reason"];
  lastMoveId?: string;
  moveCount?: number;
  sharedA?: string[];
  sharedB?: string[];
  mutual?: boolean;
  whiteContactId?: string;
  blackContactId?: string;
  createdAt?: number;
  privateLink?: boolean;
  open?: boolean;
  encryptionKey?: string;
}

function trustedGame(options: TrustedGameOptions = {}) {
  const gameId = options.gameId ?? "g1";
  const white = options.white ?? A;
  const black = options.black ?? B;
  const whiteRating = options.whiteRating ?? 1200;
  const blackRating = options.blackRating ?? 1200;
  const whiteSeq = options.whiteSeq ?? 0;
  const blackSeq = options.blackSeq ?? 0;
  const result = options.result ?? "1-0";
  const reason = options.reason ?? "checkmate";
  const sharedA = options.sharedA ?? [X, Y, Z];
  const sharedB = options.sharedB ?? [X, Y, Z];
  const mutual = options.mutual ?? true;
  const createdAt = options.createdAt ?? 1;

  const whiteContact = contact(
    options.whiteContactId ?? `cw-${gameId}`,
    white,
    [...sharedA, ...(mutual ? [black] : [])],
    createdAt
  );
  const blackContact = contact(
    options.blackContactId ?? `cb-${gameId}`,
    black,
    [...sharedB, ...(mutual ? [white] : [])],
    createdAt
  );
  const proof = trustProofFromEvents(whiteContact, blackContact, white, black)!;

  const privateLink = Boolean(options.privateLink);
  const open = Boolean(options.open);
  const anonymousOpponent = privateLink || open;
  const whiteAnchor: ChessRatingAnchor = {
    rating: whiteRating,
    prev: options.whitePrev ?? "genesis",
    seq: whiteSeq,
    contactEvent: whiteContact.id,
    contactCreatedAt: whiteContact.created_at,
    ...(anonymousOpponent
      ? {}
      : {
          peerContactEvent: blackContact.id,
          peerContactCreatedAt: blackContact.created_at,
          opponent: black,
          trustScore: proof.sharedFollows,
          mutual: proof.mutual,
        }),
  };
  const blackAnchor: ChessRatingAnchor = {
    rating: blackRating,
    prev: options.blackPrev ?? "genesis",
    seq: blackSeq,
    contactEvent: blackContact.id,
    contactCreatedAt: blackContact.created_at,
    peerContactEvent: whiteContact.id,
    peerContactCreatedAt: whiteContact.created_at,
    opponent: white,
    trustScore: proof.sharedFollows,
    mutual: proof.mutual,
  };
  if (
    !anonymousOpponent &&
    (!isTrustedAnchor(whiteAnchor) || !isTrustedAnchor(blackAnchor))
  ) {
    throw new Error("test setup: anchors are not trusted");
  }

  const challengeBlack = anonymousOpponent ? "" : black;
  const challenge: ChessChallenge = {
    event: event(`challenge-${gameId}`, white, 33405, [
      ["d", gameId],
      ["white", white],
      ["black", challengeBlack],
      ["rated", "true"],
      ["status", "open"],
      ...(open ? [["t", "chess-open"]] : []),
    ]),
    gameId,
    creator: white,
    white,
    black: challengeBlack,
    rated: true,
    open,
    private: privateLink,
    encrypted: false,
    cancelled: false,
    message: "",
    createdAt,
    anchor: whiteAnchor,
  };
  const join: ChessJoin = {
    event: event(`join-${gameId}`, black, 33406, [
      ["d", gameId],
      ["white", white],
      ["black", black],
    ]),
    gameId,
    joiner: black,
    white,
    black,
    createdAt: createdAt + 1,
    anchor: blackAnchor,
  };
  const content = buildResultContent({
    challenge,
    join,
    result,
    reason,
    lastMoveId: options.lastMoveId ?? `m-${gameId}`,
    moveCount: options.moveCount ?? 1,
    encryptionKey: options.encryptionKey,
  });

  return {
    gameId,
    white,
    black,
    challenge,
    join,
    content,
    proof,
    whiteContact,
    blackContact,
    whiteCert: cert(`cert-w-${gameId}`, white, content, createdAt + 2),
    blackCert: cert(`cert-b-${gameId}`, black, content, createdAt + 3),
  };
}

function lookupFrom(games: Array<{ gameId: string; proof: ReturnType<typeof trustedGame>["proof"] }>): ChessTrustLookup {
  const map = new Map(games.map((game) => [game.gameId, game.proof]));
  return (gameId) => map.get(gameId) ?? null;
}

function movesForFoolsMate(): ChessMoveEvent[] {
  return [
    { event: event("m1", A, 1077, [["g", "g1"], ["ply", "0"], ["move", "f2f3"]]), gameId: "g1", author: A, ply: 0, uci: "f2f3", fenBefore: "", createdAt: 3, encrypted: false },
    { event: event("m2", B, 1077, [["g", "g1"], ["ply", "1"], ["move", "e7e5"]]), gameId: "g1", author: B, ply: 1, uci: "e7e5", fenBefore: "", createdAt: 4, encrypted: false },
    { event: event("m3", A, 1077, [["g", "g1"], ["ply", "2"], ["move", "g2g4"]]), gameId: "g1", author: A, ply: 2, uci: "g2g4", fenBefore: "", createdAt: 5, encrypted: false },
    { event: event("m4", B, 1077, [["g", "g1"], ["ply", "3"], ["move", "d8h4"]]), gameId: "g1", author: B, ply: 3, uci: "d8h4", fenBefore: "", createdAt: 6, encrypted: false },
  ];
}

describe("chess rules wrapper", () => {
  test("rejects illegal moves and replays legal UCI", () => {
    expect(parseUci("e2e4")).toEqual({ from: "e2", to: "e4", promotion: undefined });
    expect(parseUci("e7e8q")).toEqual({ from: "e7", to: "e8", promotion: "q" });
    expect(parseUci("nope")).toBeNull();

    const good = replayUci(["e2e4", "e7e5", "g1f3"]);
    expect(good.badIndex).toBeNull();
    expect(good.chess.fen()).toContain(" b ");

    const bad = replayUci(["e2e4", "e7e5", "e2e4"]);
    expect(bad.badIndex).toBe(2);
  });

  test("recognises checkmate and stalemate", () => {
    const mate = new Chess();
    mate.move("f3");
    mate.move("e5");
    mate.move("g4");
    mate.move("Qh4#");
    expect(mate.isCheckmate()).toBe(true);
    expect(resultFromChess(mate)).toEqual({ result: "0-1", reason: "checkmate" });
    expect(statusFromChess(mate)).toEqual({ kind: "checkmate", winner: "b" });

    const stale = new Chess("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1");
    expect(stale.isStalemate()).toBe(true);
    expect(statusFromChess(stale)).toEqual({ kind: "stalemate" });
  });

  test("supports castling, en passant, and promotion", () => {
    const castle = new Chess("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1");
    expect(() => castle.move({ from: "e1", to: "g1" })).not.toThrow();

    const ep = new Chess("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3");
    const epMove = ep.move({ from: "e5", to: "f6" });
    expect(epMove.isEnPassant()).toBe(true);
    expect(ep.get("f5")).toBeUndefined();

    const promo = new Chess("8/P7/8/8/8/8/8/K6k w - - 0 1");
    const promotion = promo.move({ from: "a7", to: "a8", promotion: "q" });
    expect(promotion.promotion).toBe("q");
    expect(promo.get("a8")?.type).toBe("q");
  });
});

describe("chess bot", () => {
  test("same seed and position produce the same move", () => {
    const first = new Chess();
    const second = new Chess();
    const moveA = chooseBotMove(first, 2, rngFromHexSeed("bot-test-seed"));
    const moveB = chooseBotMove(second, 2, rngFromHexSeed("bot-test-seed"));
    expect(moveA?.san).toBe(moveB?.san);
  });

  test("undo returns to the human's previous turn", () => {
    const white = new ChessBotEngine({ playerColor: "w", depth: 1 });
    white.init("undo-seed");
    white.playPlayerMove("e2e4");
    white.playBotMove();
    expect(white.moves.length).toBe(2);
    white.undoFullTurn();
    expect(white.fen).toBe(new Chess().fen());
    expect(white.turn).toBe("w");
    expect(white.moves.length).toBe(0);

    const black = new ChessBotEngine({ playerColor: "b", depth: 1 });
    black.init("undo-seed");
    expect(black.turn).toBe("b");
    const openingFen = black.fen;
    const move = black.game.moves({ verbose: true })[0];
    expect(black.playPlayerMove(`${move.from}${move.to}${move.promotion ?? ""}`)).toBe(true);
    if (!black.isGameOver()) black.playBotMove();
    expect(black.moves.length).toBeGreaterThanOrEqual(2);
    black.undoFullTurn();
    expect(black.fen).toBe(openingFen);
    expect(black.turn).toBe("b");
    expect(black.moves.length).toBe(1);
  });

  test("live play and a fresh replay produce the same final position", () => {
    const seed = "bot-replay-seed";
    const live = new ChessBotEngine({ playerColor: "w", depth: 1 });
    live.init(seed);

    const humanMoves = ["e2e4", "g1f3", "f1c4", "d2d3"];
    const log: string[] = [];
    for (const move of humanMoves) {
      if (live.playPlayerMove(move)) {
        log.push(move);
        if (!live.isGameOver()) live.playBotMove();
      }
    }

    const replay = new ChessBotEngine({ playerColor: "w", depth: 1 });
    replay.init(seed);
    for (const move of log) replay.applyInput(move, 0);

    expect(replay.moves.map((move) => move.uci)).toEqual(live.moves.map((move) => move.uci));
    expect(replay.fen).toBe(live.fen);
  });
});

describe("Elo math", () => {
  test("K-factor shrinks with experience", () => {
    expect(kFactor(0)).toBe(40);
    expect(kFactor(9)).toBe(40);
    expect(kFactor(10)).toBe(20);
    expect(kFactor(29)).toBe(20);
    expect(kFactor(30)).toBe(10);
  });

  test("expected score is symmetric", () => {
    expect(expectedScore(1200, 1200)).toBeCloseTo(0.5);
    expect(expectedScore(1400, 1200) + expectedScore(1200, 1400)).toBeCloseTo(1);
  });

  test("equal players gain/lose 20 with K=40", () => expect(eloDelta(1200, 1200, 1, 0)).toBe(20));
  test("a draw between equal players changes nothing", () =>
    expect(eloDelta(1200, 1200, 0.5, 0)).toBe(0));

  test("pair computation is zero-sum for equal ratings", () => {
    const pair = computeRatingPair(1200, 1200, "1-0", 0, 0);
    expect(pair).toEqual({ whiteAfter: 1220, blackAfter: 1180 });
    expect(pair.whiteAfter + pair.blackAfter).toBe(2400);
  });

  test("trust weight scales K down for thin social proof", () => {
    expect(trustFactor(CHESS_MIN_SHARED_FOLLOWS)).toBeCloseTo(0.51);
    expect(trustFactor(10)).toBe(1);
    expect(trustFactor(20)).toBe(1);
    expect(eloDelta(1200, 1200, 1, 0, trustFactor(3))).toBe(10);
  });
});

describe("WoT trust proof", () => {
  test("mutual follows + 3 shared follows is eligible", () => {
    const white = contact("cw", A, [B, X, Y, Z]);
    const black = contact("cb", B, [A, X, Y, Z]);
    const proof = trustProofFromEvents(white, black, A, B)!;
    expect(proof.mutual).toBe(true);
    expect(proof.sharedFollows).toBe(3);
    expect(proof.eligible).toBe(true);
  });

  test("the pair themselves do not count as shared follows", () => {
    const white = contact("cw", A, [B]);
    const black = contact("cb", B, [A]);
    const proof = trustProofFromEvents(white, black, A, B)!;
    expect(proof.mutual).toBe(true);
    expect(proof.sharedFollows).toBe(0);
    expect(proof.eligible).toBe(false);
  });

  test("two shared follows is below the rated threshold", () => {
    const white = contact("cw", A, [B, X, Y]);
    const black = contact("cb", B, [A, X, Y]);
    const proof = trustProofFromEvents(white, black, A, B)!;
    expect(proof.sharedFollows).toBe(2);
    expect(proof.eligible).toBe(false);
  });

  test("no mutual follow is never eligible", () => {
    const white = contact("cw", A, [X, Y, Z]);
    const black = contact("cb", B, [X, Y, Z]);
    const proof = trustProofFromEvents(white, black, A, B)!;
    expect(proof.mutual).toBe(false);
    expect(proof.eligible).toBe(false);
  });
});

describe("encrypted games", () => {
  test("round-trips a move with the link key and rejects the wrong key", () => {
    const key = generateGameKey();
    const payload = encryptGameText(key, "e2e4");
    expect(payload).not.toContain("e2e4");
    expect(decryptGameText(key, payload)).toBe("e2e4");
    expect(() => decryptGameText(generateGameKey(), payload)).toThrow();
    expect(gameKeyFromHash(`#k=${key}`)).toBe(key);
    expect(gameKeyFromHash("#k=not-a-key")).toBeNull();
  });

  test("parses an encrypted move without leaking UCI", () => {
    const key = generateGameKey();
    const ciphertext = encryptGameText(key, "e2e4");
    const move = parseMove(
      event(
        "m1",
        A,
        1077,
        [["g", "g1"], ["ply", "0"], ["enc", "true"]],
        ciphertext
      )
    );
    expect(move?.encrypted).toBe(true);
    expect(move?.uci).toBe("");
    expect(move?.ciphertext).toBe(ciphertext);
  });

  test("rated encrypted result reveals the key; casual omits it", () => {
    const key = generateGameKey();
    const rated = trustedGame({ encryptionKey: key });
    expect(rated.content.key).toBe(key);
    expect(parseResultCert(rated.whiteCert.event)?.content.key).toBe(key);

    const casual = buildResultContent({
      challenge: { ...rated.challenge, rated: false },
      join: rated.join,
      result: "1-0",
      reason: "checkmate",
      lastMoveId: "m1",
      moveCount: 1,
    });
    expect(casual.key).toBeUndefined();
  });
});

describe("challenge modes", () => {
  const baseTags = (black: string, open: boolean): string[][] => [
    ["d", "g1"],
    ["white", A],
    ["black", black],
    ["rated", "true"],
    ["status", "open"],
    ...(open ? [["t", "chess-open"]] : []),
  ];

  test("distinguishes private link, direct, and open challenges", () => {
    const privateLink = parseChallenge(event("c1", A, 33405, baseTags("", false)));
    const direct = parseChallenge(event("c2", A, 33405, baseTags(B, false)));
    const open = parseChallenge(event("c3", A, 33405, baseTags("", true)));
    expect(privateLink?.private).toBe(true);
    expect(privateLink?.open).toBe(false);
    expect(direct?.private).toBe(false);
    expect(direct?.open).toBe(false);
    expect(open?.open).toBe(true);
    expect(open?.private).toBe(false);
  });

  test("marks an encrypted challenge", () => {
    const challenge = parseChallenge(
      event("c4", A, 33405, [...baseTags("", false), ["enc", "true"]])
    );
    expect(challenge?.encrypted).toBe(true);
  });
});

describe("result documents", () => {
  test("stable stringify is key-order independent", () => {
    expect(String(stableStringify({ b: 1, a: 2 }))).toBe(String(stableStringify({ a: 2, b: 1 })));
  });

  test("buildResultContent freezes both anchors, trust, and Elo", () => {
    const game = trustedGame();
    expect(game.content.ratings.whiteBefore).toBe(1200);
    expect(game.content.ratings.blackBefore).toBe(1200);
    expect(game.content.ratings.whiteAfter).toBe(1210);
    expect(game.content.ratings.blackAfter).toBe(1190);
    expect(game.content.prev).toEqual({ white: "genesis", black: "genesis" });
    expect(game.content.seq).toEqual({ white: 0, black: 0 });
    expect(game.content.trust).toEqual({ sharedFollows: 3, mutual: true });
    expect(game.content.contact?.white).toBe(game.whiteContact.id);
    expect(game.content.contact?.black).toBe(game.blackContact.id);
  });

  test("builds a private-link rated result from the creator snapshot + joiner proof", () => {
    const game = trustedGame({ privateLink: true });
    expect(game.challenge.black).toBe("");
    expect(game.challenge.private).toBe(true);
    expect(game.content.contact?.white).toBe(game.whiteContact.id);
    expect(game.content.contact?.black).toBe(game.blackContact.id);
    expect(game.content.trust).toEqual({ sharedFollows: 3, mutual: true });
    expect(game.content.ratings.whiteAfter).toBe(1210);
  });

  test("builds a rated result without any trust proof using the default weight", () => {
    const game = trustedGame();
    const challenge = {
      ...game.challenge,
      anchor: { rating: 1200, prev: "genesis", seq: 0 },
    };
    const join = {
      ...game.join,
      anchor: { rating: 1200, prev: "genesis", seq: 0 },
    };
    const content = buildResultContent({
      challenge,
      join,
      result: "1-0",
      reason: "checkmate",
      lastMoveId: "m1",
      moveCount: 1,
    });
    expect(content.contact).toBeUndefined();
    expect(content.trust).toBeUndefined();
    expect(content.ratings.whiteAfter).toBe(1206);
    expect(content.ratings.blackAfter).toBe(1194);

    const chain = verifyRatingChain(A, [
      cert("na1", A, content),
      cert("nb1", B, content),
    ]);
    expect(chain.verified).toBe(true);
    expect(chain.rating).toBe(1206);
    expect(chain.matches[0].trustScore).toBe(0);
    expect(chain.matches[0].trustVerified).toBe(false);
  });
});

describe("rating chain verification", () => {
  test("a fresh player is verified at 1200", () => {
    const chain = verifyRatingChain(A, []);
    expect(chain.verified).toBe(true);
    expect(chain.rating).toBe(CHESS_START_RATING);
    expect(chain.games).toBe(0);
  });

  test("verifies a mutually signed first game with a trust proof", () => {
    const game = trustedGame();
    const lookup = lookupFrom([game]);
    const chainA = verifyRatingChain(A, [game.whiteCert, game.blackCert], lookup);
    expect(chainA.verified).toBe(true);
    expect(chainA.rating).toBe(1210);
    expect(chainA.wins).toBe(1);
    expect(chainA.lastCertId).toBe("cert-w-g1");

    const chainB = verifyRatingChain(B, [game.whiteCert, game.blackCert], lookup);
    expect(chainB.verified).toBe(true);
    expect(chainB.rating).toBe(1190);
    expect(chainB.losses).toBe(1);
  });

  test("keeps the chain but marks trust unverified when the proof is not fetched", () => {
    const game = trustedGame();
    const chain = verifyRatingChain(A, [game.whiteCert, game.blackCert]);
    expect(chain.verified).toBe(true);
    expect(chain.rating).toBe(1210);
    expect(chain.matches[0].trustScore).toBe(3);
    expect(chain.matches[0].trustVerified).toBe(false);
  });

  test("rejects a missing countersignature when the board does not prove it", () => {
    const game = trustedGame();
    const chain = verifyRatingChain(A, [game.whiteCert], lookupFrom([game]));
    expect(chain.verified).toBe(false);
    expect(chain.error).toMatch(/Missing countersignature/);
  });

  test("accepts a private-link checkmate with one signature", () => {
    const game = trustedGame({ privateLink: true });
    const chain = verifyRatingChain(
      A,
      [game.whiteCert],
      lookupFrom([game]),
      (gameId) =>
        gameId === game.gameId
          ? { kind: "board", result: "1-0", reason: "checkmate" }
          : null
    );
    expect(chain.verified).toBe(true);
    expect(chain.rating).toBe(1210);
    expect(chain.matches[0].proof).toBe("board");
  });

  test("accepts a single checkmate certificate when the move log proves it", () => {
    const game = trustedGame();
    const chain = verifyRatingChain(
      A,
      [game.whiteCert],
      lookupFrom([game]),
      (gameId) =>
        gameId === game.gameId
          ? { kind: "board", result: "1-0", reason: "checkmate" }
          : null
    );
    expect(chain.verified).toBe(true);
    expect(chain.rating).toBe(1210);
    expect(chain.matches[0].proof).toBe("board");
  });

  test("does not treat a single agreed draw as board-proven", () => {
    const game = trustedGame({ result: "1/2-1/2", reason: "agreement" });
    const chain = verifyRatingChain(
      A,
      [game.whiteCert],
      lookupFrom([game]),
      (gameId) =>
        gameId === game.gameId
          ? { kind: "board", result: "1/2-1/2", reason: "agreement" }
          : null
    );
    expect(chain.verified).toBe(false);
    expect(chain.error).toMatch(/Missing countersignature/);
  });

  test("rejects tampered Elo arithmetic", () => {
    const game = trustedGame();
    const tampered = {
      ...game.content,
      ratings: { ...game.content.ratings, whiteAfter: 1300 },
    };
    const chain = verifyRatingChain(
      A,
      [cert("a1", A, tampered), cert("b1", B, tampered)],
      lookupFrom([game])
    );
    expect(chain.verified).toBe(false);
    expect(chain.error).toMatch(/Elo arithmetic/);
  });

  test("rejects a tampered trust score", () => {
    const game = trustedGame();
    const tampered = {
      ...game.content,
      trust: { sharedFollows: 10, mutual: true },
    };
    const chain = verifyRatingChain(
      A,
      [cert("a1", A, tampered), cert("b1", B, tampered)],
      lookupFrom([game])
    );
    expect(chain.verified).toBe(false);
    expect(chain.error).toMatch(/trust proof/);
  });

  test("rejects a fork in a player's chain", () => {
    const first = trustedGame({ gameId: "g1", black: B });
    const second = trustedGame({ gameId: "g2", black: C });
    const chain = verifyRatingChain(
      A,
      [first.whiteCert, first.blackCert, second.whiteCert, second.blackCert],
      lookupFrom([first, second])
    );
    expect(chain.verified).toBe(false);
    expect(chain.error).toMatch(/forks/);
  });

  test("walks a two-game chain", () => {
    const first = trustedGame({ gameId: "g1", black: B });
    const second = trustedGame({
      gameId: "g2",
      black: C,
      whiteRating: first.content.ratings.whiteAfter,
      blackRating: 1200,
      whitePrev: "cert-w-g1",
      blackPrev: "genesis",
      whiteSeq: 1,
      blackSeq: 0,
      result: "1/2-1/2",
      reason: "agreement",
    });

    const chain = verifyRatingChain(
      A,
      [first.whiteCert, first.blackCert, second.whiteCert, second.blackCert],
      lookupFrom([first, second])
    );
    expect(chain.verified).toBe(true);
    expect(chain.games).toBe(2);
    expect(chain.rating).toBe(second.content.ratings.whiteAfter);
    expect(chain.lastCertId).toBe("cert-w-g2");
  });
});

describe("full game record verification", () => {
  function gameRecord() {
    const game = trustedGame({
      gameId: "g1",
      result: "0-1",
      lastMoveId: "m4",
      moveCount: 4,
    });
    return { ...game, moves: movesForFoolsMate() };
  }

  test("accepts a legal checkmate signed by both sides", () => {
    const record = gameRecord();
    const check = verifyGameRecord({ ...record, cert: record.whiteCert });
    expect(check.ok).toBe(true);
    expect(check.boardProven).toBe(true);
    expect(check.expectedMoveCount).toBe(4);
    expect(check.lastMoveId).toBe("m4");
  });

  test("accepts a rated open challenge", () => {
    const record = trustedGame({
      open: true,
      result: "0-1",
      lastMoveId: "m4",
      moveCount: 4,
    });
    const check = verifyGameRecord({
      ...record,
      moves: movesForFoolsMate(),
      cert: record.whiteCert,
    });
    expect(check.ok).toBe(true);
    expect(check.boardProven).toBe(true);
  });

  test("rejects a move signed by the wrong colour", () => {
    const record = gameRecord();
    const moves = record.moves.map((move) =>
      move.ply === 1 ? { ...move, author: A } : move
    );
    const check = verifyGameRecord({ ...record, moves });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/wrong player/);
  });

  test("rejects a result that disagrees with the board", () => {
    const record = gameRecord();
    const content = {
      ...record.content,
      result: "1-0" as const,
      ratings: { ...record.content.ratings, whiteAfter: 1206, blackAfter: 1194 },
    };
    const check = verifyGameRecord({ ...record, cert: cert("a1", A, content) });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/disagrees with the board/);
  });

  test("rejects a result whose trust snapshot does not match the anchor", () => {
    const record = gameRecord();
    const content = {
      ...record.content,
      contact: { ...record.content.contact!, whiteCreatedAt: 999 },
    };
    const check = verifyGameRecord({ ...record, cert: cert("a1", A, content) });
    expect(check.ok).toBe(false);
    expect(check.error).toMatch(/contact timestamp/);
  });
});
