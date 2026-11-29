import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Divider,
  FormControl,
  InputLabel,
  MenuItem,
  Select,
  Stack,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import RestartAltIcon from "@mui/icons-material/RestartAlt";
import UndoIcon from "@mui/icons-material/Undo";
import SaveIcon from "@mui/icons-material/Save";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import { bytesToHex } from "@noble/hashes/utils.js";
import { useUserContext } from "../../hooks/useUserContext";
import { useNotification } from "../../contexts/notification-context";
import { copyToClipboard } from "../../utils/common";
import ChessBoard from "./Board";
import {
  ChessBotEngine,
  colorName,
  type BotDepth,
  type ChessColor,
  type ChessMoveRecord,
} from "./engine";
import { newGameId, publishTrainingRecord } from "./protocol";

function randomSeed(): string {
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return bytesToHex(bytes);
  }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function statusText(engine: ChessBotEngine): string {
  const status = engine.status;
  const player = engine.playerColor;
  switch (status.kind) {
    case "playing":
      if (status.turn !== player) return "Computer thinking…";
      return status.check ? "Check — your move" : "Your move";
    case "checkmate":
      return status.winner === player
        ? "Checkmate — you win!"
        : "Checkmate — computer wins.";
    case "stalemate":
      return "Draw — stalemate.";
    case "draw":
      return `Draw — ${status.reason}.`;
    case "resigned":
      return "You resigned.";
  }
}

export default function ChessBotBoard() {
  const { user } = useUserContext();
  const { showNotification } = useNotification();

  const [playerColor, setPlayerColor] = useState<ChessColor>("w");
  const [depth, setDepth] = useState<BotDepth>(2);
  const [seed, setSeed] = useState(randomSeed);
  const [gameId, setGameId] = useState(() => newGameId("practice"));
  const [fen, setFen] = useState("");
  const [moves, setMoves] = useState<ChessMoveRecord[]>([]);
  const [status, setStatus] = useState<ChessBotEngine["status"] | null>(null);
  const [lastMove, setLastMove] = useState<{ from: string; to: string } | null>(null);
  const [thinking, setThinking] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  const engineRef = useRef<ChessBotEngine | null>(null);
  const botTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const initializedRef = useRef(false);

  const sync = useCallback(() => {
    const engine = engineRef.current;
    if (!engine) return;
    setFen(engine.fen);
    setMoves(engine.moves);
    setStatus(engine.status);
    setLastMove(
      engine.lastMove ? { from: engine.lastMove.from, to: engine.lastMove.to } : null
    );
  }, []);

  const startNew = useCallback(
    (nextSeed: string, color: ChessColor, nextDepth: BotDepth) => {
      if (botTimerRef.current) clearTimeout(botTimerRef.current);
      const engine = new ChessBotEngine({ playerColor: color, depth: nextDepth });
      engineRef.current = engine;
      engine.init(nextSeed);
      setSeed(nextSeed);
      setGameId(newGameId(user?.pubkey ?? "practice"));
      setSaved(false);
      setThinking(false);
      sync();
    },
    [sync, user?.pubkey]
  );

  useEffect(() => {
    if (initializedRef.current) return;
    initializedRef.current = true;
    startNew(seed, playerColor, depth);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      if (botTimerRef.current) clearTimeout(botTimerRef.current);
    },
    []
  );

  const engine = engineRef.current;

  const onMove = (uci: string) => {
    const current = engineRef.current;
    if (!current || thinking) return;
    if (!current.playPlayerMove(uci)) return;
    sync();
    if (current.isGameOver()) return;

    setThinking(true);
    botTimerRef.current = setTimeout(() => {
      current.playBotMove();
      sync();
      setThinking(false);
    }, 90);
  };

  const onUndo = () => {
    const current = engineRef.current;
    if (!current) return;
    current.undoFullTurn();
    sync();
  };

  const onResign = () => {
    const current = engineRef.current;
    if (!current || current.isGameOver()) return;
    current.resign();
    sync();
  };

  const onCopyPgn = async () => {
    const current = engineRef.current;
    if (!current) return;
    await copyToClipboard(current.pgn());
    showNotification("PGN copied", "success");
  };

  const onSaveReplay = async () => {
    const current = engineRef.current;
    const result = current?.result;
    if (!current || !result) return;
    if (!user?.pubkey) {
      showNotification("Sign in to save a replay to Nostr", "info");
      return;
    }
    setSaving(true);
    try {
      await publishTrainingRecord({
        gameId,
        seed,
        playerColor,
        depth,
        result: result.result,
        moves: current.moves.map((move) => move.uci),
        fen: current.fen,
      });
      setSaved(true);
      showNotification("Practice replay saved to Nostr", "success");
    } catch (error) {
      console.error("Failed to save chess replay", error);
      showNotification("Could not save replay", "error");
    } finally {
      setSaving(false);
    }
  };

  const pairs: Array<{ no: number; white?: string; black?: string }> = [];
  for (let index = 0; index < moves.length; index += 2) {
    pairs.push({
      no: index / 2 + 1,
      white: moves[index]?.san,
      black: moves[index + 1]?.san,
    });
  }

  const finished = Boolean(status && status.kind !== "playing");

  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={1.5} sx={{ maxWidth: 980, mx: "auto" }}>
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Box>
            <Stack direction="row" alignItems="center" spacing={1}>
              <Typography variant="h5">Chess vs computer</Typography>
              <Chip size="small" label="Unrated practice" />
            </Stack>
            <Typography variant="body2" color="text.secondary">
              Full legal chess — castling, en passant, promotion, draw rules.
              Practice games are recorded locally and can be saved to Nostr as a
              replayable event; only multiplayer games affect Elo.
            </Typography>
          </Box>
        </Stack>

        <Stack direction={{ xs: "column", md: "row" }} spacing={2} alignItems="flex-start">
          <Box sx={{ flex: 1, minWidth: 0, width: "100%" }}>
            {engine && fen && (
              <ChessBoard
                chess={engine.game}
                orientation={playerColor}
                onMove={onMove}
                disabled={thinking || finished}
                movableColor={playerColor}
                lastMove={lastMove}
              />
            )}
            <Stack
              direction="row"
              spacing={1}
              alignItems="center"
              justifyContent="center"
              sx={{ mt: 1.25, flexWrap: "wrap", rowGap: 1 }}
            >
              <Chip
                size="small"
                color={status?.kind === "playing" ? "default" : "primary"}
                label={engine ? statusText(engine) : "Loading…"}
              />
              <Typography variant="caption" color="text.secondary">
                You are {colorName(playerColor)} · depth {depth}
              </Typography>
            </Stack>
          </Box>

          <Box sx={{ width: { xs: "100%", md: 330 }, flexShrink: 0 }}>
            <Stack spacing={1.25}>
              <Stack direction="row" spacing={1}>
                <ToggleButtonGroup
                  exclusive
                  size="small"
                  value={playerColor}
                  onChange={(_, value: ChessColor | null) => {
                    if (!value || value === playerColor) return;
                    setPlayerColor(value);
                    startNew(randomSeed(), value, depth);
                  }}
                >
                  <ToggleButton value="w">Play white</ToggleButton>
                  <ToggleButton value="b">Play black</ToggleButton>
                </ToggleButtonGroup>
              </Stack>

              <FormControl size="small" fullWidth>
                <InputLabel id="bot-depth-label">Difficulty</InputLabel>
                <Select
                  labelId="bot-depth-label"
                  label="Difficulty"
                  value={depth}
                  onChange={(event) => {
                    const value = Number(event.target.value) as BotDepth;
                    setDepth(value);
                    startNew(randomSeed(), playerColor, value);
                  }}
                >
                  <MenuItem value={1}>Easy (depth 1)</MenuItem>
                  <MenuItem value={2}>Medium (depth 2)</MenuItem>
                  <MenuItem value={3}>Hard (depth 3)</MenuItem>
                </Select>
              </FormControl>

              <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
                <Button
                  size="small"
                  variant="contained"
                  startIcon={<RestartAltIcon />}
                  onClick={() => startNew(randomSeed(), playerColor, depth)}
                >
                  New game
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<UndoIcon />}
                  onClick={onUndo}
                  disabled={thinking || moves.length === 0}
                >
                  Undo
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  color="warning"
                  onClick={onResign}
                  disabled={thinking || finished}
                >
                  Resign
                </Button>
              </Stack>

              <Divider />

              <Typography variant="subtitle2">Moves</Typography>
              <Box
                sx={{
                  maxHeight: 220,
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

              <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap", rowGap: 1 }}>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<ContentCopyIcon />}
                  onClick={onCopyPgn}
                >
                  Copy PGN
                </Button>
                <Button
                  size="small"
                  variant="outlined"
                  startIcon={<SaveIcon />}
                  onClick={onSaveReplay}
                  disabled={!finished || saved || saving}
                >
                  {saved ? "Saved to Nostr" : "Save replay"}
                </Button>
              </Stack>
            </Stack>
          </Box>
        </Stack>
      </Stack>
    </Box>
  );
}
