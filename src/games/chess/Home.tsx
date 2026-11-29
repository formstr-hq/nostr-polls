import React from "react";
import {
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Stack,
  Typography,
} from "@mui/material";
import SmartToyIcon from "@mui/icons-material/SmartToy";
import PeopleIcon from "@mui/icons-material/People";
import EmojiEventsIcon from "@mui/icons-material/EmojiEvents";
import VerifiedIcon from "@mui/icons-material/Verified";
import { useNavigate } from "react-router-dom";
import { useUserContext } from "../../hooks/useUserContext";
import { useChessRating } from "./elo";

const CARDS = [
  {
    title: "Play the computer",
    body: "Full legal chess against a deterministic bot. Choose colour and difficulty. Unrated, recorded, and shareable as PGN or a replayable Nostr event.",
    path: "/feeds/games/chess/bot",
    icon: <SmartToyIcon />,
    cta: "Play vs bot",
  },
  {
    title: "Play a friend",
    body: "Create an open or direct challenge. Every move is a signed Nostr event. Rated games update a verifiable Elo chain when both players countersign the result.",
    path: "/feeds/games/chess/multiplayer",
    icon: <PeopleIcon />,
    cta: "Multiplayer lobby",
  },
  {
    title: "Ratings",
    body: "Your Elo is not stored in a database. It is recomputed by replaying the signed result certificates and checking both players' arithmetic.",
    path: "/feeds/games/chess/ratings",
    icon: <EmojiEventsIcon />,
    cta: "View ratings",
  },
];

export default function ChessHome() {
  const navigate = useNavigate();
  const { user } = useUserContext();
  const rating = useChessRating(user?.pubkey);

  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={1.5} sx={{ maxWidth: 760, mx: "auto" }}>
        <Box>
          <Stack direction="row" alignItems="center" spacing={1}>
            <Typography variant="h4">Chess</Typography>
            <Chip size="small" color="primary" variant="outlined" label="Nostr-native" />
          </Stack>
          <Typography variant="body2" color="text.secondary">
            Single-player practice plus rated multiplayer. Moves and results are public,
            signed events; Elo is a chain anyone can re-verify.
          </Typography>
        </Box>

        {user && (
          <Card>
            <CardContent>
              <Stack direction="row" alignItems="center" spacing={2}>
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography variant="caption" color="text.secondary">
                    Verified Elo
                  </Typography>
                  <Stack direction="row" alignItems="baseline" spacing={1}>
                    {rating.loading ? (
                      <CircularProgress size={22} />
                    ) : (
                      <Typography variant="h3" sx={{ lineHeight: 1 }}>
                        {rating.chain.rating}
                      </Typography>
                    )}
                    {!rating.loading && (
                      <Chip
                        size="small"
                        icon={<VerifiedIcon />}
                        color={rating.chain.verified ? "success" : "warning"}
                        label={rating.chain.verified ? "chain verified" : "unverified"}
                      />
                    )}
                  </Stack>
                  {!rating.loading && (
                    <Typography variant="body2" color="text.secondary">
                      {rating.chain.games} rated games
                    </Typography>
                  )}
                </Box>
                <Button variant="outlined" onClick={() => navigate("/feeds/games/chess/ratings")}>
                  Leaderboard
                </Button>
              </Stack>
            </CardContent>
          </Card>
        )}

        <Stack spacing={1.25}>
          {CARDS.map((card) => (
            <Card key={card.title}>
              <CardContent>
                <Stack direction="row" spacing={1.5} alignItems="flex-start">
                  <Box
                    sx={{
                      width: 44,
                      height: 44,
                      borderRadius: "14px",
                      bgcolor: "action.selected",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    {card.icon}
                  </Box>
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography variant="h6">{card.title}</Typography>
                    <Typography variant="body2" color="text.secondary">
                      {card.body}
                    </Typography>
                  </Box>
                  <Button variant="contained" size="small" onClick={() => navigate(card.path)}>
                    {card.cta}
                  </Button>
                </Stack>
              </CardContent>
            </Card>
          ))}
        </Stack>

        <Typography variant="caption" color="text.secondary">
          Chess rules by chess.js. Rated protocol: kinds 33405–33408 plus immutable move
          events (kind 1077). See docs/chess-feature.md.
        </Typography>
      </Stack>
    </Box>
  );
}
