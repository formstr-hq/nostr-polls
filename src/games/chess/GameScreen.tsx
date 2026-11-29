import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import ShareIcon from "@mui/icons-material/Share";
import VerifiedIcon from "@mui/icons-material/Verified";
import GppBadIcon from "@mui/icons-material/GppBad";
import FlagIcon from "@mui/icons-material/Flag";
import SendIcon from "@mui/icons-material/Send";
import HandshakeIcon from "@mui/icons-material/Handshake";
import SwapHorizIcon from "@mui/icons-material/SwapHoriz";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Chess } from "chess.js";
import { useUserContext } from "../../hooks/useUserContext";
import { useNotification } from "../../contexts/notification-context";
import { copyToClipboard } from "../../utils/common";
import { getAppBaseUrl } from "../../utils/platform";
import {
  anchorFromChain,
  useChessRating,
  useChessLobby,
  verifyGameRecord,
} from ".";
import ChessBoard from "./Board";
import { colorForPlayer, useChessGame } from "./useChessGame";
import ChessPlayerChip from "./PlayerChip";
import {
  buildResultContent,
  cancelChallenge,
  defaultRatingAnchor,
  newGameId,
  publishChallenge,
  publishChessInviteNote,
  publishJoin,
  publishMove,
  publishResultCert,
  resultContentEquals,
} from "./protocol";
import { prepareChallengeAnchor, prepareJoinAnchor } from "./trust";
import {
  gameKeyFromHash,
  loadChessGameKey,
  saveChessGameKey,
} from "./gameCrypto";
import {
  colorName,
  isBoardProvenReason,
  parseUci,
  type ChessColor,
  type ChessResultInfo,
} from "./engine";
import type { ChessRatingChain } from "./elo";

function resultLabel(
  result: ChessResultInfo | null,
  myColor: ChessColor | null
): string {
  if (!result) return "";
  if (result.result === "1/2-1/2") return "Draw";
  const winner: ChessColor = result.result === "1-0" ? "w" : "b";
  if (myColor) return winner === myColor ? "You won" : "You lost";
  return winner === "w" ? "White won" : "Black won";
}

function RatingLine({
  chain,
  loading,
  color,
}: {
  chain: ChessRatingChain;
  loading: boolean;
  color: ChessColor;
}) {
  return (
    <Stack direction="row" spacing={0.75} alignItems="center">
      <Typography variant="caption" color="text.secondary">
        {colorName(color)}
      </Typography>
      {loading ? (
        <CircularProgress size={12} />
      ) : (
        <Typography variant="caption" fontWeight={700}>
          {chain.rating}
        </Typography>
      )}
      {!loading && chain.games > 0 && (
        <Typography variant="caption" color="text.secondary">
          ({chain.games})
        </Typography>
      )}
    </Stack>
  );
}

export default function ChessGameScreen() {
  const { gameId } = useParams<{ gameId: string }>();
  const [searchParams] = useSearchParams();
  const routeLocation = useLocation();
  const hostPubkey = searchParams.get("host");
  const hashKey = gameKeyFromHash(routeLocation.hash);
  const storedKey = gameId ? loadChessGameKey(gameId) : null;
  const gameKey = hashKey ?? storedKey;
  const navigate = useNavigate();
  const { user, requestLogin } = useUserContext();
  const { showNotification } = useNotification();
  const view = useChessGame(gameId, hostPubkey, gameKey);
  const lobby = useChessLobby(user?.pubkey);

  useEffect(() => {
    if (gameId && gameKey) saveChessGameKey(gameId, gameKey);
  }, [gameId, gameKey]);

  const whiteRating = useChessRating(view.challenge?.white);
  const blackRating = useChessRating(view.join?.joiner ?? view.challenge?.black);
  const viewerRating = useChessRating(user?.pubkey);
  const whiteReload = whiteRating.reload;
  const blackReload = blackRating.reload;
  const viewerReload = viewerRating.reload;
  const myColor = colorForPlayer(view.challenge, view.join, user?.pubkey);
  const opponent = myColor === "w"
    ? view.join?.joiner ?? view.challenge?.black ?? null
    : view.challenge?.white ?? null;

  const [pendingMove, setPendingMove] = useState(false);
  const [signing, setSigning] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [postingInvite, setPostingInvite] = useState(false);
  const [verifyOpen, setVerifyOpen] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const autoSignedRef = useRef(false);

  const myRatedGameIds = useMemo(
    () => new Set(viewerRating.chain.matches.map((match) => match.gameId)),
    [viewerRating.chain.matches]
  );
  const hasActiveRatedElsewhere = lobby.myGames.some(
    (game) =>
      game.rated &&
      game.gameId !== gameId &&
      (game.status === "active" ||
        (game.status === "result-pending" && !myRatedGameIds.has(game.gameId)))
  );

  const lastMoveSquares = useMemo(() => {
    if (!view.lastMove) return null;
    const parsed = parseUci(view.lastMove.uci);
    return parsed ? { from: parsed.from, to: parsed.to } : null;
  }, [view.lastMove]);

  const inviteUrl = useMemo(() => {
    if (!gameId || !view.challenge) return "";
    const base = `${getAppBaseUrl()}/feeds/games/chess/game/${encodeURIComponent(
      gameId
    )}?host=${encodeURIComponent(view.challenge.creator)}`;
    return view.challenge.encrypted && gameKey ? `${base}#k=${gameKey}` : base;
  }, [gameId, view.challenge, gameKey]);

  const publishSignedResult = useCallback(
    async (info: ChessResultInfo): Promise<boolean> => {
      if (!view.challenge || !view.join) return false;
      if (view.challenge.encrypted && view.challenge.rated && !gameKey) {
        setActionError(
          "This rated encrypted game needs its invite key to reveal the move log. Open the original invite link."
        );
        return false;
      }
      setSigning(true);
      setActionError(null);
      try {
        const content = buildResultContent({
          challenge: view.challenge,
          join: view.join,
          result: info.result,
          reason: info.reason,
          resignedBy: info.resignedBy,
          lastMoveId: view.lastMove?.event.id ?? "",
          moveCount: view.moveCount,
          encryptionKey:
            view.challenge.encrypted && view.challenge.rated
              ? gameKey ?? undefined
              : undefined,
        });
        await publishResultCert(content);
        whiteReload();
        blackReload();
        showNotification(
          info.reason === "resignation"
            ? "Resignation signed — waiting for your opponent to countersign"
            : info.reason === "agreement"
            ? "Draw offer signed — waiting for your opponent to countersign"
            : "Result signed to Nostr",
          "success"
        );
        return true;
      } catch (error) {
        console.error("Failed to sign chess result", error);
        setActionError(error instanceof Error ? error.message : "Could not sign result");
        return false;
      } finally {
        setSigning(false);
      }
    },
    [view.challenge, view.join, view.lastMove, view.moveCount, whiteReload, blackReload, gameKey, showNotification]
  );

  // Checkmate/stalemate/draw by the rules is self-proving, so each participant
  // can safely countersign it automatically. Resignations and agreed draws are
  // deliberately not auto-signed: they need an explicit click.
  useEffect(() => {
    if (autoSignedRef.current) return;
    if (!user?.pubkey || !myColor || !view.challenge || !view.join) return;
    if (view.error || !view.status) return;
    if (view.status.kind === "playing" || view.status.kind === "resigned") return;
    if (view.certs.some((cert) => cert.author === user.pubkey)) return;
    if (!view.result) return;
    if (view.challenge.encrypted && view.challenge.rated && !gameKey) return;
    autoSignedRef.current = true;
    void publishSignedResult(view.result).then((ok) => {
      if (!ok) autoSignedRef.current = false;
    });
  }, [
    user?.pubkey,
    myColor,
    view.certs,
    view.error,
    view.result,
    view.status,
    view.challenge,
    view.join,
    gameKey,
    publishSignedResult,
  ]);

  const handleMove = async (uci: string) => {
    if (!view.challenge || !view.join || !myColor || !view.chess) return;
    if (view.phase !== "active" || !view.status || view.status.kind !== "playing") return;
    if (view.status.turn !== myColor) return;
    if (pendingMove) return;

    const trial = new Chess(view.chess.fen());
    const parsed = parseUci(uci);
    if (!parsed) return;
    try {
      trial.move(parsed);
    } catch {
      return;
    }

    const opponentPubkey = myColor === "w" ? view.join.joiner : view.challenge.white;
    setPendingMove(true);
    setActionError(null);
    try {
      await publishMove({
        gameId: view.challenge.gameId,
        ply: view.moveCount,
        uci,
        opponent: opponentPubkey,
        fenBefore: view.chess.fen(),
        encrypted: view.challenge.encrypted,
        encryptionKey: gameKey,
      });
    } catch (error) {
      console.error("Failed to publish chess move", error);
      setActionError(error instanceof Error ? error.message : "Could not publish move");
    } finally {
      setPendingMove(false);
    }
  };

  const handleAccept = async () => {
    if (!view.challenge) return;
    if (!user?.pubkey) {
      requestLogin();
      return;
    }
    if (view.challenge.encrypted && !gameKey) {
      showNotification(
        "Open the original invite link (with the key) to accept this encrypted game",
        "warning"
      );
      return;
    }
    if (view.challenge.rated && hasActiveRatedElsewhere) {
      showNotification("Finish your active rated game first", "warning");
      return;
    }
    if (
      view.challenge.rated &&
      (viewerRating.loading || !viewerRating.chain.verified)
    ) {
      showNotification("Your rating chain is not verified yet", "warning");
      return;
    }
    setAccepting(true);
    try {
      const joinAnchor = view.challenge.rated
        ? await prepareJoinAnchor(
            view.challenge,
            anchorFromChain(viewerRating.chain)
          )
        : defaultRatingAnchor();
      await publishJoin(view.challenge, joinAnchor);
      showNotification("Challenge accepted", "success");
      viewerReload();
      whiteReload();
      blackReload();
    } catch (error) {
      console.error("Failed to accept challenge", error);
      setActionError(error instanceof Error ? error.message : "Could not accept");
    } finally {
      setAccepting(false);
    }
  };

  const handleCancel = async () => {
    if (!view.challenge) return;
    try {
      await cancelChallenge(view.challenge);
      showNotification("Challenge cancelled", "success");
    } catch (error) {
      console.error("Failed to cancel challenge", error);
      setActionError(error instanceof Error ? error.message : "Could not cancel");
    }
  };

  const handleCountersign = async () => {
    if (!view.challenge || !view.join || !user?.pubkey) return;
    const proposed = view.certs
      .filter((cert) => cert.author !== user.pubkey)
      .sort((a, b) => b.event.created_at - a.event.created_at)[0];
    if (!proposed) return;

    const expected = buildResultContent({
      challenge: view.challenge,
      join: view.join,
      result: proposed.content.result,
      reason: proposed.content.reason,
      resignedBy: proposed.content.resignedBy,
      lastMoveId: view.lastMove?.event.id ?? "",
      moveCount: view.moveCount,
      encryptionKey:
        view.challenge.encrypted && view.challenge.rated
          ? gameKey ?? undefined
          : undefined,
    });
    if (!resultContentEquals(expected, proposed.content)) {
      setActionError(
        "That proposal does not match the rating anchors frozen when this game started. Ask your opponent to sign again."
      );
      return;
    }
    await publishSignedResult({
      result: proposed.content.result,
      reason: proposed.content.reason,
      resignedBy: proposed.content.resignedBy,
    });
  };

  const handleResign = async () => {
    if (!myColor) return;
    const winner: ChessColor = myColor === "w" ? "b" : "w";
    await publishSignedResult({
      result: winner === "w" ? "1-0" : "0-1",
      reason: "resignation",
      resignedBy: myColor,
    });
  };

  const handleDraw = async () => {
    await publishSignedResult({ result: "1/2-1/2", reason: "agreement" });
  };

  const handleShare = async () => {
    if (!inviteUrl) return;
    await copyToClipboard(inviteUrl);
    showNotification(
      view.challenge?.encrypted
        ? "Invite link copied — share it privately; it contains the decryption key"
        : "Invite link copied",
      "success"
    );
  };

  const handlePostInvite = async () => {
    if (!inviteUrl || !view.challenge) return;
    if (view.challenge.encrypted) {
      showNotification(
        "Encrypted invites must be shared privately so the key stays out of public notes",
        "info"
      );
      return;
    }
    setPostingInvite(true);
    try {
      const text = view.challenge.black
        ? `I'm challenging you to a game of chess on Pollerama ♞ — accept here: ${inviteUrl}`
        : `Looking for a chess opponent on Pollerama ♞ — take the open seat: ${inviteUrl}`;
      await publishChessInviteNote(text);
      showNotification("Invite posted to Nostr", "success");
    } catch (error) {
      console.error("Failed to post chess invite", error);
      showNotification("Could not post the invite", "error");
    } finally {
      setPostingInvite(false);
    }
  };

  const handleRematch = async () => {
    if (!user?.pubkey || !view.challenge || !opponent) return;
    if (
      view.challenge.rated &&
      (viewerRating.loading || !viewerRating.chain.verified)
    ) {
      showNotification("Your rating chain is not verified", "warning");
      return;
    }
    const boardProven = Boolean(view.result && isBoardProvenReason(view.result.reason));
    const mySigned = view.certs.some((cert) => cert.author === user.pubkey);
    if (view.challenge.rated && !view.agreedCert && !(boardProven && mySigned)) {
      showNotification(
        "Sign the result first; resignations and agreed draws also need the opponent's countersignature",
        "warning"
      );
      return;
    }
    try {
      const nextId = newGameId(user.pubkey);
      const rematchAnchor = view.challenge.rated
        ? await prepareChallengeAnchor(
            anchorFromChain(viewerRating.chain),
            user.pubkey
          )
        : null;
      await publishChallenge({
        gameId: nextId,
        opponent,
        rated: view.challenge.rated,
        anchor: rematchAnchor,
      });
      navigate(
        `/feeds/games/chess/game/${encodeURIComponent(nextId)}?host=${encodeURIComponent(
          user.pubkey
        )}`
      );
    } catch (error) {
      console.error("Failed to create rematch", error);
      showNotification("Could not create rematch", "error");
    }
  };

  if (view.loading && view.phase === "loading") {
    return (
      <Stack alignItems="center" justifyContent="center" spacing={1} sx={{ height: "100%" }}>
        <CircularProgress size={26} />
        <Typography variant="body2" color="text.secondary">
          Loading game…
        </Typography>
      </Stack>
    );
  }

  if (view.phase === "not-found" || !view.challenge) {
    return (
      <Stack alignItems="center" spacing={1.5} sx={{ p: 3 }}>
        <Typography variant="h6">Game not found</Typography>
        <Typography variant="body2" color="text.secondary">
          It may not have synced from your relays yet.
        </Typography>
        <Button variant="outlined" onClick={() => navigate("/feeds/games/chess/multiplayer")}>
          Back to lobby
        </Button>
      </Stack>
    );
  }

  const challenge = view.challenge;
  const join = view.join;
  const myTurn =
    view.phase === "active" &&
    view.status?.kind === "playing" &&
    myColor !== null &&
    view.status.turn === myColor;
  const canMove =
    myTurn &&
    !pendingMove &&
    !view.decrypting &&
    (!challenge.encrypted || Boolean(gameKey));
  const finished = view.phase === "finished";
  const selfProving = Boolean(view.result && isBoardProvenReason(view.result.reason));
  const canAcceptChallenge = Boolean(
    challenge.open ||
      challenge.private ||
      (user?.pubkey && challenge.black === user.pubkey)
  );
  const latestCertByAuthor = new Map<string, (typeof view.certs)[number]>();
  for (const cert of view.certs) {
    const current = latestCertByAuthor.get(cert.author);
    if (
      !current ||
      cert.event.created_at > current.event.created_at ||
      (cert.event.created_at === current.event.created_at && cert.event.id > current.event.id)
    ) {
      latestCertByAuthor.set(cert.author, cert);
    }
  }
  const myCert = user?.pubkey ? latestCertByAuthor.get(user.pubkey) : undefined;
  const certMatchesResult = Boolean(
    myCert &&
      view.result &&
      myCert.content.result === view.result.result &&
      myCert.content.reason === view.result.reason
  );
  const ratingCert =
    view.agreedCert ?? (selfProving && certMatchesResult ? myCert : undefined);
  const proposedByOpponent = user?.pubkey
    ? Array.from(latestCertByAuthor.values()).find((cert) => cert.author !== user.pubkey)
    : undefined;

  const pairs: Array<{ no: number; white?: string; black?: string }> = [];
  if (view.chess) {
    const history = view.chess.history();
    for (let index = 0; index < history.length; index += 2) {
      pairs.push({ no: index / 2 + 1, white: history[index], black: history[index + 1] });
    }
  }

  const statusColor =
    view.phase === "finished"
      ? "default"
      : view.phase === "active"
      ? "success"
      : view.phase === "result-pending"
      ? "warning"
      : "info";

  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={1.5} sx={{ maxWidth: 1000, mx: "auto" }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Box sx={{ minWidth: 0 }}>
            <Stack direction="row" alignItems="center" spacing={1} sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
              <Typography variant="h5">Chess</Typography>
              <Chip size="small" variant="outlined" label={challenge.rated ? "Rated" : "Casual"} />
              {challenge.encrypted && (
                <Chip
                  size="small"
                  variant="outlined"
                  color="secondary"
                  label={challenge.rated ? "Encrypted · reveals on result" : "Encrypted"}
                />
              )}
              {challenge.rated &&
                (view.join?.anchor?.trustScore ?? challenge.anchor?.trustScore) !==
                  undefined && (
                  <Chip
                    size="small"
                    color="primary"
                    variant="outlined"
                    label={`WoT ${view.join?.anchor?.trustScore ?? challenge.anchor?.trustScore}`}
                  />
                )}
              <Chip
                size="small"
                color={statusColor}
                label={
                  view.phase === "open"
                    ? "Open challenge"
                    : view.phase === "pending"
                    ? "Waiting to accept"
                    : view.phase === "active"
                    ? myTurn
                      ? "Your move"
                      : "Opponent's move"
                    : view.phase === "result-pending"
                    ? "Result needs co-sign"
                    : view.phase === "finished"
                    ? resultLabel(view.result, myColor) || "Finished"
                    : view.phase === "cancelled"
                    ? "Cancelled"
                    : "Invalid game"
                }
              />
              {view.phase === "invalid" && <Chip size="small" color="error" label="Move log invalid" />}
            </Stack>
            <Typography variant="caption" color="text.secondary">
              {challenge.gameId}
            </Typography>
          </Box>
          <IconButton onClick={handleShare} aria-label="Copy game link">
            <ShareIcon fontSize="small" />
          </IconButton>
        </Stack>

        <Stack
          direction={{ xs: "column", lg: "row" }}
          spacing={2}
          alignItems="flex-start"
        >
          <Box sx={{ flex: 1, minWidth: 0, width: "100%" }}>
            {(view.decrypting || view.decryptionError) && (
              <Alert
                severity={view.decryptionError ? "error" : "info"}
                sx={{ mb: 1 }}
              >
                {view.decryptionError
                  ? view.decryptionError
                  : challenge.encrypted && !gameKey && !view.agreedCert
                  ? "This is an encrypted game. Open the original invite link (it contains the key) to decrypt the moves."
                  : "Decrypting encrypted moves…"}
              </Alert>
            )}
            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mb: 0.75 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <ChessPlayerChip
                  pubkey={challenge.white}
                  label={`White${challenge.white === user?.pubkey ? " (you)" : ""}`}
                  rating={whiteRating.loading ? null : whiteRating.chain.rating}
                />
              </Box>
              <RatingLine chain={whiteRating.chain} loading={whiteRating.loading} color="w" />
            </Stack>

            {view.chess && (
              <ChessBoard
                chess={view.chess}
                orientation={myColor ?? "w"}
                onMove={canMove ? handleMove : undefined}
                disabled={!canMove}
                movableColor={myColor}
                lastMove={lastMoveSquares}
              />
            )}

            <Stack direction="row" justifyContent="space-between" alignItems="center" sx={{ mt: 0.75 }}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                {join ? (
                  <ChessPlayerChip
                    pubkey={join.joiner}
                    label={`Black${join.joiner === user?.pubkey ? " (you)" : ""}`}
                    rating={blackRating.loading ? null : blackRating.chain.rating}
                  />
                ) : (
                  <Typography variant="body2" color="text.secondary">
                    Black — waiting for an opponent
                  </Typography>
                )}
              </Box>
              <RatingLine chain={blackRating.chain} loading={blackRating.loading} color="b" />
            </Stack>
          </Box>

          <Box sx={{ width: { xs: "100%", lg: 340 }, flexShrink: 0 }}>
            <Stack spacing={1.25}>
              {view.error && <Alert severity="error">{view.error}</Alert>}
              {actionError && <Alert severity="error">{actionError}</Alert>}

              {view.phase === "open" && challenge.creator === user?.pubkey && (
                <Alert severity="info">
                  Your open challenge is live. Share the link or wait for someone to
                  accept.
                </Alert>
              )}

              {(view.phase === "open" || view.phase === "pending") &&
                canAcceptChallenge &&
                user?.pubkey !== challenge.creator && (
                  <Card>
                    <CardContent>
                      <Typography variant="subtitle1" fontWeight={700}>
                        {challenge.black === user?.pubkey
                          ? "You have been challenged"
                          : challenge.private
                          ? "Private chess invite"
                          : "Open challenge"}
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        {challenge.private
                          ? "You were invited by link. You play Black."
                          : challenge.rated
                          ? "This is a rated game and will update both players' Elo when it finishes."
                          : "This is a casual game. No Elo changes."}
                      </Typography>
                      {challenge.message && (
                        <Typography variant="body2" sx={{ mt: 0.75, fontStyle: "italic" }}>
                          “{challenge.message}”
                        </Typography>
                      )}
                      {challenge.encrypted && !gameKey && (
                        <Alert severity="warning" sx={{ mt: 1 }}>
                          This game is encrypted. Open the invite link that contains the
                          key to accept it.
                        </Alert>
                      )}
                      {challenge.rated && hasActiveRatedElsewhere && (
                        <Alert severity="warning" sx={{ mt: 1 }}>
                          Finish your other rated game first.
                        </Alert>
                      )}
                      {!user?.pubkey ? (
                        <Button sx={{ mt: 1 }} variant="contained" onClick={requestLogin}>
                          Sign in to accept
                        </Button>
                      ) : (
                        <Button
                          sx={{ mt: 1 }}
                          variant="contained"
                          onClick={handleAccept}
                          disabled={
                            accepting ||
                            (challenge.encrypted && !gameKey) ||
                            (challenge.rated &&
                              (hasActiveRatedElsewhere ||
                                viewerRating.loading ||
                                !viewerRating.chain.verified))
                          }
                        >
                          {accepting ? "Accepting…" : "Accept challenge"}
                        </Button>
                      )}
                    </CardContent>
                  </Card>
                )}

              {view.phase === "open" && challenge.creator === user?.pubkey && (
                <Button variant="outlined" color="warning" onClick={handleCancel}>
                  Cancel challenge
                </Button>
              )}

              {challenge.creator === user?.pubkey &&
                (view.phase === "open" || view.phase === "pending") && (
                  <Card>
                    <CardContent>
                      <Typography variant="subtitle2" gutterBottom>
                        Invite via link
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        {challenge.encrypted
                          ? "This link contains the decryption key. Share it privately — anyone with the link can read the game."
                          : challenge.open
                          ? "Share this link. It unfurls with your profile name as an open chess invitation."
                          : "Share this link. It unfurls with your profile name — for example “Daniel is challenging you to a game of chess”."}
                      </Typography>
                      <TextField
                        size="small"
                        fullWidth
                        value={inviteUrl}
                        sx={{ mt: 1 }}
                        InputProps={{ readOnly: true }}
                        onFocus={(event) => event.currentTarget.select()}
                      />
                      <Stack direction="row" spacing={1} sx={{ mt: 1, flexWrap: "wrap", rowGap: 1 }}>
                        <Button
                          size="small"
                          variant="outlined"
                          startIcon={<ShareIcon />}
                          onClick={handleShare}
                        >
                          Copy link
                        </Button>
                        <Button
                          size="small"
                          variant="contained"
                          startIcon={<SendIcon />}
                          onClick={handlePostInvite}
                          disabled={postingInvite || challenge.encrypted}
                        >
                          {postingInvite ? "Posting…" : "Post invite"}
                        </Button>
                      </Stack>
                      {challenge.encrypted && (
                        <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 1 }}>
                          Posting the invite publicly would publish the key. Use “Copy link”
                          and send it privately.
                        </Typography>
                      )}
                    </CardContent>
                  </Card>
                )}

              {view.phase === "active" && myColor && (
                <Card>
                  <CardContent>
                    <Typography variant="subtitle2" gutterBottom>
                      {myTurn ? "Your turn" : "Waiting for opponent"}
                    </Typography>
                    <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
                      <Button
                        size="small"
                        variant="outlined"
                        color="warning"
                        startIcon={<FlagIcon />}
                        onClick={handleResign}
                        disabled={signing}
                      >
                        Resign
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<HandshakeIcon />}
                        onClick={handleDraw}
                        disabled={signing}
                      >
                        Offer draw
                      </Button>
                    </Stack>
                  </CardContent>
                </Card>
              )}

              {view.phase === "result-pending" && (
                <Card>
                  <CardContent>
                    <Typography variant="subtitle2" gutterBottom>
                      Result pending countersignature
                    </Typography>
                    {view.certMismatch ? (
                      <>
                        <Alert severity="error">
                          The two players signed different result documents. This game
                          cannot be rated. You can still replay the moves above.
                        </Alert>
                        {myColor && user?.pubkey && (
                          <Button
                            sx={{ mt: 1 }}
                            variant="contained"
                            onClick={handleCountersign}
                            disabled={signing}
                          >
                            {signing ? "Signing…" : "Replace my certificate with the canonical result"}
                          </Button>
                        )}
                      </>
                    ) : !user?.pubkey || !myColor ? (
                      <Typography variant="body2" color="text.secondary">
                        The players are countersigning the result.
                      </Typography>
                    ) : proposedByOpponent && !myCert ? (
                      <>
                        <Typography variant="body2" color="text.secondary">
                          Your opponent proposes:{" "}
                          <strong>{resultLabel({
                            result: proposedByOpponent.content.result,
                            reason: proposedByOpponent.content.reason,
                            resignedBy: proposedByOpponent.content.resignedBy,
                          }, myColor) || proposedByOpponent.content.result}</strong>
                          {proposedByOpponent.content.reason === "agreement"
                            ? " (draw agreement)"
                            : proposedByOpponent.content.reason === "resignation"
                            ? " (resignation)"
                            : ""}
                        </Typography>
                        <Button
                          sx={{ mt: 1 }}
                          variant="contained"
                          onClick={handleCountersign}
                          disabled={signing}
                        >
                          {signing ? "Signing…" : "Accept and countersign"}
                        </Button>
                      </>
                    ) : (
                      <Typography variant="body2" color="text.secondary">
                        Your signed result is waiting for the other player to countersign.
                        {myCert
                          ? " You can close this screen; the event is on Nostr."
                          : ""}
                      </Typography>
                    )}
                  </CardContent>
                </Card>
              )}

              {finished && (
                <Card>
                  <CardContent>
                    <Stack direction="row" alignItems="center" spacing={1}>
                      {view.verificationError ? (
                        <GppBadIcon color="error" />
                      ) : (
                        <VerifiedIcon color="success" />
                      )}
                      <Box>
                        <Typography variant="h6" sx={{ lineHeight: 1.2 }}>
                          {resultLabel(view.result, myColor) || "Game over"}
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          {view.result?.reason}
                          {view.agreedCert
                            ? view.verificationError
                              ? ` · verification failed: ${view.verificationError}`
                              : " · result countersigned and verified"
                            : selfProving
                            ? " · board-proven — one signature is enough"
                            : " · waiting for both signatures"}
                        </Typography>
                      </Box>
                    </Stack>

                    {ratingCert && myColor && (
                      <Typography variant="body2" sx={{ mt: 1 }}>
                        Rating:{" "}
                        {myColor === "w"
                          ? ratingCert.content.ratings.whiteBefore
                          : ratingCert.content.ratings.blackBefore}{" "}
                        →{" "}
                        <strong>
                          {myColor === "w"
                            ? ratingCert.content.ratings.whiteAfter
                            : ratingCert.content.ratings.blackAfter}
                        </strong>
                      </Typography>
                    )}

                    {myColor &&
                      view.result &&
                      !view.agreedCert &&
                      !(selfProving && certMatchesResult) && (
                      <Button
                        size="small"
                        variant="contained"
                        sx={{ mt: 1, mr: 1 }}
                        onClick={() => publishSignedResult(view.result!)}
                        disabled={
                          signing ||
                          view.decrypting ||
                          (view.challenge.encrypted &&
                            view.challenge.rated &&
                            !gameKey)
                        }
                      >
                        {signing ? "Signing…" : "Sign result"}
                      </Button>
                    )}
                    <Stack direction="row" spacing={1} sx={{ mt: 1, flexWrap: "wrap", rowGap: 1 }}>
                      <Button
                        size="small"
                        variant="outlined"
                        onClick={() => setVerifyOpen(true)}
                        disabled={view.decrypting}
                      >
                        Verify game
                      </Button>
                      {user?.pubkey && myColor && opponent && (
                        <Button
                          size="small"
                          variant="contained"
                          startIcon={<SwapHorizIcon />}
                          onClick={handleRematch}
                          disabled={Boolean(view.challenge.rated && viewerRating.loading)}
                        >
                          Rematch
                        </Button>
                      )}
                    </Stack>
                  </CardContent>
                </Card>
              )}

              {view.phase === "cancelled" && (
                <Alert severity="info">This challenge was cancelled.</Alert>
              )}

              <Divider />
              <Typography variant="subtitle2">Moves</Typography>
              <Box
                sx={{
                  maxHeight: 260,
                  overflowY: "auto",
                  borderRadius: "10px",
                  bgcolor: "action.hover",
                  px: 1,
                  py: 0.5,
                  fontFamily: "monospace",
                  fontSize: 13,
                }}
              >
                {pairs.length === 0 ? (
                  <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                    No moves yet.
                  </Typography>
                ) : (
                  pairs.map((pair) => (
                    <Box
                      key={pair.no}
                      sx={{ display: "grid", gridTemplateColumns: "34px 1fr 1fr", gap: 0.5, py: 0.15 }}
                    >
                      <span style={{ opacity: 0.6 }}>{pair.no}.</span>
                      <span>{pair.white ?? ""}</span>
                      <span>{pair.black ?? ""}</span>
                    </Box>
                  ))
                )}
              </Box>
            </Stack>
          </Box>
        </Stack>
      </Stack>

      <Dialog open={verifyOpen} onClose={() => setVerifyOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          Game verification
          <IconButton size="small" onClick={() => setVerifyOpen(false)} aria-label="Close">
            <CloseIcon fontSize="small" />
          </IconButton>
        </DialogTitle>
        <DialogContent>
          <VerifySummary view={view} cert={myCert ?? view.agreedCert} />
        </DialogContent>
      </Dialog>
    </Box>
  );
}

function VerifySummary({
  view,
  cert,
}: {
  view: ReturnType<typeof useChessGame>;
  cert: (typeof view.certs)[number] | null | undefined;
}) {
  const check = useMemo(() => {
    if (!view.challenge || !view.join) return null;
    return verifyGameRecord({
      challenge: view.challenge,
      join: view.join,
      moves: view.moves,
      cert: cert ?? null,
    });
  }, [view.challenge, view.join, view.moves, cert]);

  if (!check) {
    return (
      <Typography variant="body2" color="text.secondary">
        The game has not been accepted yet.
      </Typography>
    );
  }

  return (
    <Stack spacing={1}>
      <Stack direction="row" spacing={1} alignItems="center">
        {check.ok ? <VerifiedIcon color="success" /> : <GppBadIcon color="error" />}
        <Typography variant="subtitle1">
          {check.ok ? "Move log and result are consistent" : "Verification failed"}
        </Typography>
      </Stack>
      {check.error && <Alert severity="error">{check.error}</Alert>}
      <Typography variant="body2" color="text.secondary">
        Replayed {check.expectedMoveCount} move{check.expectedMoveCount === 1 ? "" : "s"} from
        the initial position. Each move must be legal, signed by the player whose turn it
        was, and consistent with the final result.
      </Typography>
      {cert ? (
        <>
          <Typography variant="body2" color="text.secondary">
            {check.boardProven
              ? "The move log forces this result, so one player's signature is enough."
              : "A resignation or agreed draw needs both players' signatures."}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            Elo arithmetic matches the frozen pre-game ratings and anchors.
          </Typography>
          {cert.content.trust && (
            <Typography variant="body2" color="text.secondary">
              WoT proof: {cert.content.trust.sharedFollows} shared follows,
              mutual follows {cert.content.trust.mutual ? "yes" : "no"}.
            </Typography>
          )}
        </>
      ) : (
        <Alert severity="info">
          {check.boardProven
            ? "The move log proves the result. Sign it to rate the game."
            : "The move log is valid. Sign the result to rate it."}
        </Alert>
      )}
    </Stack>
  );
}
