import React, { useMemo, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Divider,
  FormControlLabel,
  Stack,
  Switch,
  Tab,
  Tabs,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import EmojiEventsIcon from "@mui/icons-material/EmojiEvents";
import { useNavigate } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { useUserContext } from "../../hooks/useUserContext";
import { useNotification } from "../../contexts/notification-context";
import {
  anchorFromChain,
  useChessRating,
} from "./elo";
import {
  defaultRatingAnchor,
  newGameId,
  publishChallenge,
  publishJoin,
} from "./protocol";
import {
  prepareChallengeAnchor,
  prepareJoinAnchor,
} from "./trust";
import { colorName, type ChessResult } from "./engine";
import { useChessLobby, type ChessLobbyGame } from "./useChessLobby";
import { generateGameKey, loadChessGameKey, saveChessGameKey } from "./gameCrypto";
import ChessPlayerChip from "./PlayerChip";

type ChallengeMode = "private" | "direct" | "open";

function parseOpponent(input: string): string {
  const value = input.trim();
  if (!value) return "";
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith("npub1") || value.startsWith("nprofile1")) {
    const decoded = nip19.decode(value);
    if (decoded.type === "npub") return decoded.data;
    if (decoded.type === "nprofile") return decoded.data.pubkey;
  }
  throw new Error("Enter a valid npub / nprofile / hex pubkey");
}

function resultText(result: ChessResult | null, myColor: "w" | "b" | null): string {
  if (!result) return "";
  if (result === "1/2-1/2") return "Draw";
  const winner = result === "1-0" ? "w" : "b";
  if (!myColor) return winner === "w" ? "White wins" : "Black wins";
  return winner === myColor ? "You won" : "You lost";
}

function statusChip(game: ChessLobbyGame) {
  switch (game.status) {
    case "open":
      return game.private ? (
        <Chip size="small" color="info" label="Private invite" />
      ) : (
        <Chip size="small" color="info" label="Open" />
      );
    case "pending":
      return <Chip size="small" color="warning" label="Waiting to accept" />;
    case "active":
      return <Chip size="small" color="success" label="In progress" />;
    case "result-pending":
      return <Chip size="small" color="warning" label="Result pending" />;
    case "finished":
      return (
        <Chip
          size="small"
          color="default"
          label={resultText(game.result, game.myColor) || "Finished"}
        />
      );
    case "cancelled":
      return <Chip size="small" label="Cancelled" />;
  }
}

function LobbyGameRow({
  game,
  onOpen,
  onAccept,
  accepting,
}: {
  game: ChessLobbyGame;
  onOpen: () => void;
  onAccept?: () => void;
  accepting?: boolean;
}) {
  const opponent = game.opponent;
  return (
    <Card variant="outlined">
      <CardContent sx={{ py: 1.25, "&:last-child": { pb: 1.25 } }}>
        <Stack direction="row" alignItems="center" spacing={1.25}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            {opponent ? (
              <ChessPlayerChip
                pubkey={opponent}
                label={game.myColor ? `You are ${colorName(game.myColor)}` : undefined}
              />
            ) : (
              <Typography variant="body2" color="text.secondary">
                Waiting for an opponent
              </Typography>
            )}
          </Box>
          <Stack direction="row" spacing={0.75} alignItems="center" sx={{ flexWrap: "wrap", justifyContent: "flex-end" }}>
            <Chip size="small" variant="outlined" label={game.rated ? "Rated" : "Casual"} />
            {game.challenge.encrypted && (
              <Chip size="small" color="secondary" variant="outlined" label="Encrypted" />
            )}
            {game.rated && game.join?.anchor?.trustScore !== undefined && (
              <Chip
                size="small"
                color="primary"
                variant="outlined"
                label={`WoT ${game.join.anchor.trustScore}`}
              />
            )}
            {statusChip(game)}
          </Stack>
        </Stack>
        <Stack direction="row" justifyContent="flex-end" spacing={1} sx={{ mt: 1 }}>
          {onAccept && game.canAccept && (
            <Button size="small" variant="contained" onClick={onAccept} disabled={accepting}>
              {accepting ? "Accepting…" : "Accept"}
            </Button>
          )}
          <Button size="small" variant="outlined" onClick={onOpen}>
            Open game
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function ChessLobby() {
  const navigate = useNavigate();
  const { user, requestLogin } = useUserContext();
  const { showNotification } = useNotification();
  const lobby = useChessLobby(user?.pubkey);
  const myRating = useChessRating(user?.pubkey);

  const [tab, setTab] = useState(0);
  const [mode, setMode] = useState<ChallengeMode>("private");
  const [opponentInput, setOpponentInput] = useState("");
  const [rated, setRated] = useState(true);
  const [encrypted, setEncrypted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);

  const anchor = useMemo(() => anchorFromChain(myRating.chain), [myRating.chain]);
  const myRatedGameIds = useMemo(
    () => new Set(myRating.chain.matches.map((match) => match.gameId)),
    [myRating.chain.matches]
  );
  const parsedOpponent = useMemo(() => {
    try {
      return parseOpponent(opponentInput) || null;
    } catch {
      return null;
    }
  }, [opponentInput]);
  const hasActiveRatedGame = lobby.myGames.some(
    (game) =>
      game.rated &&
      (game.status === "active" ||
        (game.status === "result-pending" && !myRatedGameIds.has(game.gameId)))
  );
  const ratedBlocked = !myRating.chain.verified || myRating.loading || hasActiveRatedGame;

  const openGame = (gameId: string, host?: string, key?: string | null) =>
    navigate(
      `/feeds/games/chess/game/${encodeURIComponent(gameId)}${
        host ? `?host=${encodeURIComponent(host)}` : ""
      }${key ? `#k=${key}` : ""}`
    );

  const create = async () => {
    if (!user?.pubkey) {
      requestLogin();
      return;
    }
    let opponent = "";
    if (mode === "direct") {
      try {
        opponent = parseOpponent(opponentInput);
      } catch (error) {
        showNotification(error instanceof Error ? error.message : "Invalid opponent", "error");
        return;
      }
      if (!opponent) {
        showNotification("Enter your friend's npub, or use a private invite link", "warning");
        return;
      }
    }

    const isOpen = mode === "open";
    const isRated = rated;
    const isEncrypted = mode !== "open" && encrypted;
    if (isRated && ratedBlocked) {
      showNotification(
        hasActiveRatedGame
          ? "Finish your active rated game first"
          : "Your rating chain is loading or unverified",
        "warning"
      );
      return;
    }

    setCreating(true);
    try {
      const ratedAnchor = isRated
        ? await prepareChallengeAnchor(anchor, user.pubkey)
        : null;
      const gameId = newGameId(user.pubkey);
      const encryptionKey = isEncrypted ? generateGameKey() : null;
      await publishChallenge({
        gameId,
        opponent: opponent || undefined,
        open: isOpen,
        rated: isRated,
        encrypted: isEncrypted,
        anchor: ratedAnchor,
      });
      if (encryptionKey) saveChessGameKey(gameId, encryptionKey);
      showNotification(
        isOpen
          ? "Open challenge published"
          : isEncrypted
          ? mode === "direct"
            ? "Encrypted challenge sent"
            : "Encrypted private invite created"
          : mode === "direct"
          ? "Challenge sent"
          : "Private invite created",
        "success"
      );
      openGame(gameId, user.pubkey, encryptionKey);
    } catch (error) {
      console.error("Failed to create chess challenge", error);
      showNotification("Could not create the challenge", "error");
    } finally {
      setCreating(false);
    }
  };

  const accept = async (game: ChessLobbyGame) => {
    if (!user?.pubkey) {
      requestLogin();
      return;
    }
    if (game.challenge.encrypted && !loadChessGameKey(game.gameId)) {
      showNotification(
        "Open the encrypted invite link to accept this game; the link contains the decryption key",
        "warning"
      );
      return;
    }
    if (game.rated && ratedBlocked) {
      showNotification(
        hasActiveRatedGame
          ? "Finish your active rated game first"
          : "Your rating chain is not verified yet",
        "warning"
      );
      return;
    }
    setAcceptingId(game.gameId);
    try {
      const joinAnchor = game.rated
        ? await prepareJoinAnchor(game.challenge, anchor)
        : defaultRatingAnchor();
      await publishJoin(game.challenge, joinAnchor);
      showNotification("Challenge accepted", "success");
      openGame(game.gameId, game.challenge.creator);
    } catch (error) {
      console.error("Failed to join chess challenge", error);
      showNotification(error instanceof Error ? error.message : "Could not join", "error");
    } finally {
      setAcceptingId(null);
    }
  };

  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={1.5} sx={{ maxWidth: 760, mx: "auto" }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Box>
            <Typography variant="h5">Chess multiplayer</Typography>
            <Typography variant="body2" color="text.secondary">
              Every move is a signed Nostr event. Checkmates and rule-based draws are
              self-proving; resignations/agreed draws are countersigned. Elo is
              recomputed from the chain, with client-side WoT weighting.
            </Typography>
          </Box>
          <Button
            size="small"
            variant="outlined"
            startIcon={<EmojiEventsIcon />}
            onClick={() => navigate("/feeds/games/chess/ratings")}
          >
            Ratings
          </Button>
        </Stack>

        <Card>
          <CardContent>
            <Stack direction="row" alignItems="center" spacing={2}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="caption" color="text.secondary">
                  Your verifiable Elo
                </Typography>
                <Stack direction="row" alignItems="baseline" spacing={1}>
                  {myRating.loading ? (
                    <CircularProgress size={22} />
                  ) : (
                    <Typography variant="h3" sx={{ lineHeight: 1 }}>
                      {user ? myRating.chain.rating : "—"}
                    </Typography>
                  )}
                  {user && !myRating.loading && (
                    <Chip
                      size="small"
                      color={myRating.chain.verified ? "success" : "warning"}
                      label={myRating.chain.verified ? "chain verified" : "unverified"}
                    />
                  )}
                </Stack>
                {user && !myRating.loading && (
                  <Typography variant="body2" color="text.secondary">
                    {myRating.chain.games} rated · {myRating.chain.wins}W{" "}
                    {myRating.chain.draws}D {myRating.chain.losses}L
                  </Typography>
                )}
              </Box>
              {!user && (
                <Button variant="contained" onClick={requestLogin}>
                  Sign in
                </Button>
              )}
            </Stack>
            {user && !myRating.loading && !myRating.chain.verified && (
              <Alert severity="warning" sx={{ mt: 1 }}>
                {myRating.chain.error ?? "Your rating chain could not be verified."} Rated
                games are disabled until the chain is clean.
              </Alert>
            )}
          </CardContent>
        </Card>

        <Box sx={{ mx: 0.5, p: 0.5, borderRadius: "14px", bgcolor: "action.hover" }}>
          <Tabs
            value={tab}
            onChange={(_, value) => setTab(value)}
            variant="fullWidth"
            TabIndicatorProps={{ sx: { display: "none" } }}
            sx={{
              minHeight: 36,
              "& .MuiTab-root": {
                minHeight: 36,
                borderRadius: "11px",
                fontWeight: 700,
                fontSize: 13,
                color: "text.secondary",
              },
              "& .MuiTab-root.Mui-selected": {
                bgcolor: "text.primary",
                color: "background.default",
              },
            }}
          >
            <Tab label={`My games${lobby.myGames.length ? ` (${lobby.myGames.length})` : ""}`} />
            <Tab label={`Open${lobby.openGames.length ? ` (${lobby.openGames.length})` : ""}`} />
            <Tab label="New game" />
          </Tabs>
        </Box>

        {tab === 0 && (
          <Stack spacing={1}>
            {lobby.loading && lobby.myGames.length === 0 ? (
              <Stack alignItems="center" spacing={1} sx={{ py: 4 }}>
                <CircularProgress size={22} />
                <Typography variant="body2" color="text.secondary">
                  Loading your games…
                </Typography>
              </Stack>
            ) : lobby.myGames.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ p: 2 }}>
                No games yet. Create a challenge or accept an open one.
              </Typography>
            ) : (
              lobby.myGames.map((game) => (
                <LobbyGameRow
                  key={game.gameId}
                  game={game}
                  onOpen={() => openGame(game.gameId, game.challenge.creator)}
                  onAccept={
                    game.canAccept
                      ? () => accept(game)
                      : undefined
                  }
                  accepting={acceptingId === game.gameId}
                />
              ))
            )}
          </Stack>
        )}

        {tab === 1 && (
          <Stack spacing={1}>
            {lobby.openGames.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ p: 2 }}>
                No open challenges right now. Publish one from the New game tab.
              </Typography>
            ) : (
              lobby.openGames.map((game) => (
                <Box key={game.gameId}>
                  <LobbyGameRow
                    game={game}
                    onOpen={() => openGame(game.gameId, game.challenge.creator)}
                    onAccept={() => accept(game)}
                    accepting={acceptingId === game.gameId}
                  />
                </Box>
              ))
            )}
          </Stack>
        )}

        {tab === 2 && (
          <Card>
            <CardContent>
              <Stack spacing={1.5}>
                <Typography variant="h6">Start a game</Typography>
                <ToggleButtonGroup
                  exclusive
                  size="small"
                  value={mode}
                  onChange={(_, value: ChallengeMode | null) => {
                    if (!value) return;
                    setMode(value);
                    if (value === "open") setEncrypted(false);
                  }}
                  sx={{ flexWrap: "wrap" }}
                >
                  <ToggleButton value="private">Private link</ToggleButton>
                  <ToggleButton value="direct">Direct to npub</ToggleButton>
                  <ToggleButton value="open">Open challenge</ToggleButton>
                </ToggleButtonGroup>
                <Typography variant="body2" color="text.secondary">
                  {mode === "private" &&
                    "Create a private invite link. It is not listed publicly — share it with your friend and whoever has the link can accept. You play White."}
                  {mode === "direct" &&
                    "Only the friend you name can accept. You play White."}
                  {mode === "open" &&
                    "Listed in the public open-challenge feed. Anyone can accept — rated or casual. You play White."}
                </Typography>
                {mode === "direct" && (
                  <TextField
                    size="small"
                    label="Friend's npub"
                    value={opponentInput}
                    onChange={(event) => setOpponentInput(event.target.value)}
                    placeholder="npub1… or 64-char hex"
                    helperText="Required for a direct challenge. Use Private link if you would rather share a link."
                    fullWidth
                  />
                )}
                <FormControlLabel
                  control={
                    <Switch
                      checked={rated}
                      onChange={(event) => setRated(event.target.checked)}
                    />
                  }
                  label="Rated (counts toward Elo)"
                />
                {rated && ratedBlocked && (
                  <Alert severity="info">
                    {hasActiveRatedGame
                      ? "You already have an active rated game. Finish it first so your rating chain stays linear."
                      : "Your rating chain is still loading or unverified. You can play this one as a casual game."}
                  </Alert>
                )}
                {mode !== "open" && (
                  <FormControlLabel
                    control={
                      <Switch
                        checked={encrypted}
                        onChange={(event) => setEncrypted(event.target.checked)}
                      />
                    }
                    label="Encrypt moves (key in the invite link)"
                  />
                )}
                {rated && (
                  <Alert severity="info">
                    Trust is applied by the client when calculating Elo, not as a
                    permission gate. You can play anyone; shared follows only change how
                    much the result moves your rating.
                  </Alert>
                )}
                {mode !== "open" && encrypted && (
                  <Alert severity={rated ? "info" : "success"}>
                    {rated
                      ? "Moves are encrypted during play. Signing the rated result reveals the key so verifiers can replay the game."
                      : "Moves stay encrypted. Only people with the invite link can read them; the public result still records who won. This game is casual."}
                  </Alert>
                )}
                <Button
                  variant="contained"
                  startIcon={<AddIcon />}
                  onClick={create}
                  disabled={
                    creating ||
                    (rated && ratedBlocked) ||
                    (mode === "direct" && !parsedOpponent)
                  }
                  sx={{ alignSelf: "flex-start" }}
                >
                  {creating
                    ? "Creating…"
                    : mode === "private"
                    ? encrypted
                      ? "Create encrypted invite"
                      : "Create private invite"
                    : mode === "direct"
                    ? encrypted
                      ? "Send encrypted challenge"
                      : "Send challenge"
                    : rated
                    ? "Publish open rated challenge"
                    : "Publish open casual"}
                </Button>
              </Stack>
            </CardContent>
          </Card>
        )}

        <Divider />
        <Box>
          <Typography variant="subtitle2" gutterBottom>
            How the rating is verifiable
          </Typography>
          <Typography variant="body2" color="text.secondary" component="div">
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              <li>Moves are individual signed events; anyone can replay them into a board.</li>
              <li>
                Checkmate, stalemate, and draw-by-rule are self-proving from the signed
                moves, so one player's result certificate is enough. Resignations and
                agreed draws need both players to sign.
              </li>
              <li>
                Each certificate links to the player's previous certificate and the exact
                pre-game Elo. Recompute the chain yourself — no server holds the rating.
              </li>
              <li>
                Trust is client-side: games are never blocked. When calculating Elo,
                mutual follows + 3 shared follows gets full weight; a missing/thin proof
                uses the 30% floor. “My Web of Trust only” hides players outside your WoT.
              </li>
              <li>
                Starting Elo is 1200. K is 40 for the first 10 rated games, 20 through 29,
                then 10, scaled by the trust weight (30%–100%).
              </li>
            </ul>
          </Typography>
        </Box>
      </Stack>
    </Box>
  );
}
