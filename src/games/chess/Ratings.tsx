import React, { useEffect, useMemo, useState } from "react";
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
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
} from "@mui/material";
import EmojiEventsIcon from "@mui/icons-material/EmojiEvents";
import VerifiedIcon from "@mui/icons-material/Verified";
import GppBadIcon from "@mui/icons-material/GppBad";
import { nip19 } from "nostr-tools";
import { useUserContext } from "../../hooks/useUserContext";
import { useChessLeaderboard, useChessRating, type ChessLeaderboardRange } from "./elo";
import ChessPlayerChip from "./PlayerChip";
import { colorName, type ChessColor } from "./engine";

function parsePubkey(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  if (value.startsWith("npub1") || value.startsWith("nprofile1")) {
    try {
      const decoded = nip19.decode(value);
      if (decoded.type === "npub") return decoded.data;
      if (decoded.type === "nprofile") return decoded.data.pubkey;
    } catch {
      return null;
    }
  }
  return null;
}

function resultText(score: 0 | 0.5 | 1): string {
  if (score === 1) return "Win";
  if (score === 0.5) return "Draw";
  return "Loss";
}

export default function ChessRatings() {
  const { user } = useUserContext();
  const myRating = useChessRating(user?.pubkey);
  const [range, setRange] = useState<ChessLeaderboardRange>("all");
  const leaderboard = useChessLeaderboard(user?.webOfTrust, range);
  const [lookupInput, setLookupInput] = useState("");
  const [lookupPubkey, setLookupPubkey] = useState<string | null>(null);
  const lookup = useChessRating(lookupPubkey);
  const [wotOnly, setWotOnly] = useState<boolean>(() => Boolean(user?.webOfTrust?.size));

  useEffect(() => {
    if (user?.webOfTrust?.size) setWotOnly(true);
  }, [user?.webOfTrust]);

  const myMatches = useMemo(
    () => [...myRating.chain.matches].sort((a, b) => b.createdAt - a.createdAt),
    [myRating.chain.matches]
  );
  const visibleEntries = useMemo(
    () =>
      leaderboard.entries.filter(
        (entry) =>
          !wotOnly ||
          entry.chain.pubkey === user?.pubkey ||
          Boolean(user?.webOfTrust?.has(entry.chain.pubkey))
      ),
    [leaderboard.entries, wotOnly, user?.pubkey, user?.webOfTrust]
  );

  return (
    <Box sx={{ p: 1.25, pt: 1.5, overflowY: "auto", height: "100%" }}>
      <Stack spacing={1.5} sx={{ maxWidth: 820, mx: "auto" }}>
        <Box>
          <Stack direction="row" alignItems="center" spacing={1}>
            <Typography variant="h5">Chess ratings</Typography>
            <Chip size="small" label="Verifiable Elo" color="primary" variant="outlined" />
          </Stack>
          <Typography variant="body2" color="text.secondary">
            No rating server. A rating is recomputed by walking the signed result
            certificates that both players published for each match.
          </Typography>
        </Box>

        <Card>
          <CardContent>
            <Stack direction="row" alignItems="center" spacing={2}>
              <Box sx={{ flex: 1, minWidth: 0 }}>
                <Typography variant="caption" color="text.secondary">
                  {user ? "Your rating" : "Sign in to see your rating"}
                </Typography>
                <Stack direction="row" alignItems="baseline" spacing={1}>
                  {myRating.loading ? (
                    <CircularProgress size={24} />
                  ) : (
                    <Typography variant="h2" sx={{ lineHeight: 1 }}>
                      {user ? myRating.chain.rating : "—"}
                    </Typography>
                  )}
                  {user && !myRating.loading && (
                    <Chip
                      size="small"
                      icon={myRating.chain.verified ? <VerifiedIcon /> : <GppBadIcon />}
                      color={myRating.chain.verified ? "success" : "warning"}
                      label={myRating.chain.verified ? "verified" : "unverified"}
                    />
                  )}
                </Stack>
                {user && !myRating.loading && (
                  <Typography variant="body2" color="text.secondary">
                    {myRating.chain.games} rated · {myRating.chain.wins}W{" "}
                    {myRating.chain.draws}D {myRating.chain.losses}L · started at 1200
                  </Typography>
                )}
                {user && !myRating.loading && !myRating.chain.verified && (
                  <Alert severity="warning" sx={{ mt: 1 }}>
                    {myRating.chain.error ?? "Rating chain could not be verified."}
                  </Alert>
                )}
              </Box>
              <EmojiEventsIcon sx={{ fontSize: 48, opacity: 0.18 }} />
            </Stack>
          </CardContent>
        </Card>

        {user && myMatches.length > 0 && (
          <Card>
            <CardContent>
              <Typography variant="h6" gutterBottom>
                Rated matches
              </Typography>
              <Stack divider={<Divider flexItem />} spacing={0.75}>
                {myMatches.map((match) => (
                  <Stack
                    key={match.cert.event.id}
                    direction="row"
                    alignItems="center"
                    spacing={1}
                  >
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <ChessPlayerChip
                        pubkey={match.opponent}
                        label={`as ${colorName(match.color as ChessColor)}`}
                        size={24}
                      />
                    </Box>
                    <Typography variant="body2" fontWeight={700}>
                      {resultText(match.score)}
                    </Typography>
                    {match.proof === "board" && (
                      <Chip size="small" variant="outlined" label="board-proven" />
                    )}
                    {match.cert.content.key && (
                      <Chip
                        size="small"
                        color="secondary"
                        variant="outlined"
                        label="encrypted"
                      />
                    )}
                    {match.trustVerified ? (
                      <Chip
                        size="small"
                        color="success"
                        variant="outlined"
                        label={`WoT ${match.trustScore}`}
                      />
                    ) : match.cert.content.trust ? (
                      <Chip
                        size="small"
                        color="warning"
                        variant="outlined"
                        label={`WoT ${match.trustScore} (unverified)`}
                      />
                    ) : (
                      <Chip size="small" variant="outlined" label="trust 30%" />
                    )}
                    <Chip
                      size="small"
                      label={`${match.ratingDelta >= 0 ? "+" : ""}${match.ratingDelta}`}
                      color={match.ratingDelta >= 0 ? "success" : "error"}
                      variant="outlined"
                    />
                    <Typography variant="caption" color="text.secondary" sx={{ width: 58, textAlign: "right" }}>
                      {new Date(match.createdAt * 1000).toISOString().slice(0, 10)}
                    </Typography>
                  </Stack>
                ))}
              </Stack>
            </CardContent>
          </Card>
        )}

        <Card>
          <CardContent>
            <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
              <Stack direction="row" alignItems="center" spacing={0.75}>
                <Typography variant="h6">
                  {range === "all" ? "All-time" : "Recent"} verified ratings
                </Typography>
                <Chip size="small" variant="outlined" color="primary" label="WoT-weighted" />
              </Stack>
              <ToggleButtonGroup
                size="small"
                exclusive
                value={range}
                onChange={(_, value: ChessLeaderboardRange | null) => {
                  if (value) setRange(value);
                }}
              >
                <ToggleButton value="all">All-time</ToggleButton>
                <ToggleButton value="recent">90 days</ToggleButton>
              </ToggleButtonGroup>
            </Stack>
            <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5 }}>
              Verified from result certificates available on your relays; every
              player's full chain is checked, and WoT weighting filters the view.
            </Typography>
            {user && Boolean(user.webOfTrust?.size) && (
              <FormControlLabel
                sx={{ mt: 0.5 }}
                control={
                  <Switch
                    size="small"
                    checked={wotOnly}
                    onChange={(event) => setWotOnly(event.target.checked)}
                  />
                }
                label={
                  <Typography variant="body2">
                    My Web of Trust only ({user.webOfTrust?.size ?? 0} trusted)
                  </Typography>
                }
              />
            )}
            {leaderboard.loading ? (
              <Stack alignItems="center" spacing={1} sx={{ py: 4 }}>
                <CircularProgress size={22} />
                <Typography variant="body2" color="text.secondary">
                  Fetching and verifying rating chains…
                </Typography>
              </Stack>
            ) : leaderboard.error ? (
              <Alert severity="warning" sx={{ mt: 1 }}>
                {leaderboard.error}
              </Alert>
            ) : leaderboard.entries.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                No verified rated games yet. Be the first.
              </Typography>
            ) : visibleEntries.length === 0 ? (
              <Typography variant="body2" color="text.secondary" sx={{ py: 2 }}>
                No one in your Web of Trust has a verified rating yet. Turn the filter
                off to see everyone.
              </Typography>
            ) : (
              <Stack divider={<Divider flexItem />} spacing={0.75} sx={{ mt: 1 }}>
                {visibleEntries.map((entry, index) => (
                  <Stack key={entry.chain.pubkey} direction="row" alignItems="center" spacing={1}>
                    <Typography
                      variant="body2"
                      color="text.secondary"
                      sx={{ width: 22, textAlign: "right" }}
                    >
                      {index + 1}
                    </Typography>
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <ChessPlayerChip
                        pubkey={entry.chain.pubkey}
                        label={`${entry.chain.games} rated`}
                        size={26}
                      />
                    </Box>
                    <Typography variant="body2" color="text.secondary">
                      {entry.chain.wins}W {entry.chain.draws}D {entry.chain.losses}L
                    </Typography>
                    <Typography variant="body1" fontWeight={700} sx={{ width: 54, textAlign: "right" }}>
                      {entry.chain.rating}
                    </Typography>
                  </Stack>
                ))}
              </Stack>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardContent>
            <Typography variant="h6" gutterBottom>
              Look up a player
            </Typography>
            <Stack direction="row" spacing={1}>
              <TextField
                size="small"
                fullWidth
                label="npub / nprofile / hex pubkey"
                value={lookupInput}
                onChange={(event) => setLookupInput(event.target.value)}
              />
              <Button
                variant="outlined"
                onClick={() => setLookupPubkey(parsePubkey(lookupInput))}
                disabled={!parsePubkey(lookupInput)}
              >
                Check
              </Button>
            </Stack>
            {lookupPubkey && (
              <Box sx={{ mt: 1.5 }}>
                {lookup.loading ? (
                  <Stack direction="row" spacing={1} alignItems="center">
                    <CircularProgress size={16} />
                    <Typography variant="body2" color="text.secondary">
                      Verifying chain…
                    </Typography>
                  </Stack>
                ) : (
                  <Stack spacing={1}>
                    <Stack direction="row" alignItems="center" spacing={2}>
                      <ChessPlayerChip pubkey={lookupPubkey} size={34} />
                      <Typography variant="h4">{lookup.chain.rating}</Typography>
                      <Chip
                        size="small"
                        color={lookup.chain.verified ? "success" : "warning"}
                        label={lookup.chain.verified ? "verified" : "unverified"}
                      />
                    </Stack>
                    <Typography variant="body2" color="text.secondary">
                      {lookup.chain.games} rated · {lookup.chain.wins}W{" "}
                      {lookup.chain.draws}D {lookup.chain.losses}L
                    </Typography>
                    {!lookup.chain.verified && (
                      <Alert severity="warning">
                        {lookup.chain.error ?? "The rating chain is not verifiable."}
                      </Alert>
                    )}
                  </Stack>
                )}
              </Box>
            )}
          </CardContent>
        </Card>

        <Card variant="outlined">
          <CardContent>
            <Typography variant="subtitle2" gutterBottom>
              How Elo is computed
            </Typography>
            <Typography variant="body2" color="text.secondary" component="div">
              <ul style={{ margin: 0, paddingLeft: 18 }}>
                <li>Start at 1200. K = 40 for games 1–10, 20 for 11–30, then 10.</li>
                <li>
                  Expected score = 1 / (1 + 10<sup>(opponent − you) / 400</sup>). New
                  rating = old + round(K × (actual − expected)).
                </li>
                <li>
                  Each result certificate freezes both players' pre-game ratings and the
                  previous certificate id. Any client can walk the chain and recompute
                  every number.
                </li>
                <li>
                  Checkmate, stalemate, and draw-by-rule are self-proving from the
                  signed moves, so one player's result certificate is enough.
                  Resignations and agreed draws need both signatures.
                </li>
                <li>
                  Trust is client-side: games are never blocked. When calculating Elo,
                  mutual follows + 3 shared follows gets full weight; a missing or thin
                  proof uses the 30% floor. “My Web of Trust only” hides players outside
                  your WoT.
                </li>
              </ul>
            </Typography>
          </CardContent>
        </Card>
      </Stack>
    </Box>
  );
}
