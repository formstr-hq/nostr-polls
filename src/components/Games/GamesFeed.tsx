import { useSectionColorAt } from "../Shell/useSectionColor";
import React, { useEffect, useMemo, useState } from "react";
import { Box, Button, Card, CardContent, Chip, Stack, Typography } from "@mui/material";
import { useNavigate } from "react-router-dom";
import SportsEsportsIcon from "@mui/icons-material/SportsEsports";
import EmojiEventsIcon from "@mui/icons-material/EmojiEvents";
import PeopleIcon from "@mui/icons-material/People";
import { useUserContext } from "../../hooks/useUserContext";
import { getMyTodayScore, getDailySeed, todayUtcIso } from "../../games/core/scoreEvents";
import type { DeterministicGame, GameInput } from "../../games/core/types";
import type { LeaderboardVerifier } from "../../games/core/useDailyLeaderboard";
import { TetrisEngine } from "../../games/tetris/engine";
import { SudokuEngine, getSudokuPuzzle } from "../../games/sudoku/engine";
import TetrisReplay from "../../games/tetris/Replay";
import SudokuReplay from "../../games/sudoku/Replay";
import { SUDOKU_GAME_ID, hasStreak, verifySudokuStreak } from "../../games/sudoku/streak";
import { useChessRating } from "../../games/chess/elo";
import GameLeaderboardModal from "./GameLeaderboardModal";

interface GameDefinition {
  id: string;
  label: string;
  path: string;
  factory: () => DeterministicGame;
  ReplayView: React.ComponentType<{ seed: string; inputLog: GameInput[] }>;
  verifyEntry?: LeaderboardVerifier;
  scoreLabel?: string;
  scoreSuffix?: string;
}

// Module-level so the factory reference is stable across renders — the
// leaderboard hook keys off it via a ref, not a dependency, but a stable
// reference still avoids handing it a fresh closure every render for no reason.
const GAMES: GameDefinition[] = [
  {
    id: "tetris",
    label: "Tetris",
    path: "tetris",
    factory: () => new TetrisEngine(),
    ReplayView: TetrisReplay,
  },
  {
    id: "sudoku",
    label: "Sudoku",
    path: "sudoku",
    factory: () => new SudokuEngine(),
    ReplayView: SudokuReplay,
    verifyEntry: verifySudokuStreak,
    scoreLabel: "Your streak today",
    scoreSuffix: "days",
  },
];

function GameCard({
  id,
  label,
  path,
  factory,
  ReplayView,
  verifyEntry,
  scoreLabel,
  scoreSuffix,
}: GameDefinition) {
  const { user } = useUserContext();
  const navigate = useNavigate();
  const dateIso = todayUtcIso();
  const sudokuDifficulty = useMemo(
    () =>
      id === SUDOKU_GAME_ID
        ? getSudokuPuzzle(getDailySeed(id, dateIso)).difficulty
        : null,
    [id, dateIso]
  );
  const [myBest, setMyBest] = useState<number | null>(null);
  const [leaderboardOpen, setLeaderboardOpen] = useState(false);
  // Each game gets its own palette color.
  const tint = useSectionColorAt(GAMES.findIndex((g) => g.id === id) + 3);

  useEffect(() => {
    if (!user?.pubkey) return;
    let alive = true;
    getMyTodayScore(id, dateIso, user.pubkey).then((s) => {
      if (!alive) return;
      // Ignore pre-streak Sudoku events (timed scores) — they aren't valid
      // streak values and shouldn't show as a giant personal best.
      const usable =
        s && (id !== SUDOKU_GAME_ID || hasStreak(s.event)) ? s : null;
      setMyBest(usable?.score ?? null);
    });
    return () => {
      alive = false;
    };
  }, [id, dateIso, user?.pubkey]);

  return (
    <Card>
      <CardContent>
        <Stack direction="row" justifyContent="space-between" alignItems="center">
          <Box sx={{ display: "flex", alignItems: "center", gap: 1.25 }}>
            <Box sx={{ width: 40, height: 40, borderRadius: "13px", background: tint.fill, color: tint.on, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <SportsEsportsIcon />
            </Box>
            <Typography variant="h6">{label}</Typography>
            {sudokuDifficulty && (
              <Chip
                size="small"
                variant="outlined"
                label={
                  sudokuDifficulty[0].toUpperCase() + sudokuDifficulty.slice(1)
                }
              />
            )}
          </Box>
          <Stack direction="row" spacing={1}>
            <Button
              size="small"
              variant="outlined"
              startIcon={<EmojiEventsIcon />}
              onClick={() => setLeaderboardOpen(true)}
            >
              Leaderboard
            </Button>
            <Button size="small" variant="contained" onClick={() => navigate(path)}>
              Play
            </Button>
          </Stack>
        </Stack>
        <Typography variant="body2" color="text.secondary">
          {scoreLabel ?? "Your best today"}: {myBest ?? "—"}
          {myBest !== null && scoreSuffix ? ` ${scoreSuffix}` : ""}
        </Typography>
      </CardContent>

      <GameLeaderboardModal
        open={leaderboardOpen}
        onClose={() => setLeaderboardOpen(false)}
        label={label}
        gameId={id}
        dateIso={dateIso}
        gameFactory={factory}
        ReplayView={ReplayView}
        verifyEntry={verifyEntry}
        scoreSuffix={scoreSuffix}
      />
    </Card>
  );
}

function ChessGameCard() {
  const { user } = useUserContext();
  const navigate = useNavigate();
  const rating = useChessRating(user?.pubkey);
  const tint = useSectionColorAt(2);

  return (
    <Card>
      <CardContent>
        <Stack direction="row" justifyContent="space-between" alignItems="flex-start" spacing={1}>
          <Box sx={{ display: "flex", alignItems: "flex-start", gap: 1.25, minWidth: 0 }}>
            <Box
              sx={{
                width: 40,
                height: 40,
                borderRadius: "13px",
                background: tint.fill,
                color: tint.on,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 26,
                lineHeight: 1,
                flexShrink: 0,
              }}
            >
              ♞
            </Box>
            <Box sx={{ minWidth: 0 }}>
              <Stack direction="row" alignItems="center" spacing={0.75} sx={{ flexWrap: "wrap", rowGap: 0.5 }}>
                <Typography variant="h6">Chess</Typography>
                <Chip size="small" variant="outlined" label="Single & multiplayer" />
                <Chip size="small" variant="outlined" color="primary" label="Verifiable Elo" />
              </Stack>
              <Typography variant="body2" color="text.secondary">
                Play the computer or a friend. Every rated move and result is a signed
                Nostr event; Elo is recomputed from the certificate chain.
              </Typography>
              {user && (
                <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.4 }}>
                  Your {rating.chain.verified ? "verified" : "unverified"} Elo:{" "}
                  {rating.loading ? "…" : rating.chain.rating}
                  {!rating.loading ? ` · ${rating.chain.games} rated` : ""}
                </Typography>
              )}
            </Box>
          </Box>
        </Stack>
        <Stack direction="row" spacing={1} sx={{ mt: 1.25, flexWrap: "wrap", rowGap: 1 }}>
          <Button size="small" variant="contained" onClick={() => navigate("/feeds/games/chess/bot")}>
            Play vs bot
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<PeopleIcon />}
            onClick={() => navigate("/feeds/games/chess/multiplayer")}
          >
            Multiplayer
          </Button>
          <Button
            size="small"
            variant="outlined"
            startIcon={<EmojiEventsIcon />}
            onClick={() => navigate("/feeds/games/chess/ratings")}
          >
            Ratings
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
}

export default function GamesFeed() {
  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Typography variant="body2" color="text.secondary" sx={{ mb: 1.5, px: 0.5 }}>
        Daily games are replay-verified against the day's seed. Chess practice is
        recorded and shareable; rated chess uses mutually signed results and a
        WoT-gated, verifiable Elo chain.
      </Typography>
      <Stack spacing={1.25}>
        <ChessGameCard />
        {GAMES.map((g) => (
          <GameCard key={g.id} {...g} />
        ))}
      </Stack>
    </Box>
  );
}
