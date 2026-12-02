import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import AutoAwesomeIcon from "@mui/icons-material/AutoAwesome";
import { nip19 } from "nostr-tools";
import { useNavigate } from "react-router-dom";
import { useEvents } from "../../dataLayer/hooks";
import { useUserContext } from "../../hooks/useUserContext";
import { useAppContext } from "../../hooks/useAppContext";
import {
  MAX_CONTENT_CHARS,
  summarizeFeed,
  type DigestEntry,
  type FeedDigest,
} from "../../services/feed-digest";

const WINDOW_SECONDS = 24 * 60 * 60;
const MAX_ENTRIES = 120;

function cleanContent(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, MAX_CONTENT_CHARS);
}

function shortNpub(pubkey: string): string {
  try {
    return `${nip19.npubEncode(pubkey).slice(0, 10)}…`;
  } catch {
    return `${pubkey.slice(0, 8)}…`;
  }
}

function SourceRefs({
  refs,
  entries,
  onOpen,
}: {
  refs: number[];
  entries: DigestEntry[];
  onOpen: (entry: DigestEntry) => void;
}) {
  if (refs.length === 0) return null;
  return (
    <Stack
      direction="row"
      spacing={0.5}
      flexWrap="wrap"
      useFlexGap
      sx={{ mt: 1, alignItems: "center" }}
    >
      <Typography variant="caption" color="text.secondary">
        Sources:
      </Typography>
      {refs.map((ref) => {
        const entry = entries.find((item) => item.index === ref);
        if (!entry) return null;
        return (
          <Chip
            key={ref}
            size="small"
            label={`[${ref}] ${entry.author}`}
            onClick={() => onOpen(entry)}
          />
        );
      })}
    </Stack>
  );
}

const DigestFeed: React.FC = () => {
  const navigate = useNavigate();
  const { user, requestLogin } = useUserContext();
  const { aiSettings, profiles, fetchUserProfileThrottled } = useAppContext();
  const { items, loading, newCount, showNew } = useEvents({
    kinds: [1, 1068, 30023],
    scope: { type: "following" },
    includeNonRoots: false,
  });

  const [windowStart] = useState(
    () => Math.floor(Date.now() / 1000) - WINDOW_SECONDS,
  );
  const requestedProfiles = useRef<Set<string>>(new Set());
  const [digest, setDigest] = useState<FeedDigest | null>(null);
  const [summaryEntries, setSummaryEntries] = useState<DigestEntry[] | null>(
    null,
  );
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [generatedAt, setGeneratedAt] = useState<number | null>(null);

  const recent = useMemo(
    () => items.filter((event) => event.created_at >= windowStart),
    [items, windowStart],
  );

  // The digest wants the newest posts too; the feed hook otherwise holds them
  // behind a "+N new" buffer until the reader asks. Reveal them here.
  useEffect(() => {
    if (newCount > 0) showNew();
  }, [newCount, showNew]);

  // Fetch names for the authors we may cite. The data layer throttles these.
  useEffect(() => {
    const seen = new Set<string>();
    for (const event of recent) {
      if (seen.has(event.pubkey)) continue;
      seen.add(event.pubkey);
      if (
        !profiles.get(event.pubkey) &&
        !requestedProfiles.current.has(event.pubkey)
      ) {
        requestedProfiles.current.add(event.pubkey);
        fetchUserProfileThrottled(event.pubkey);
      }
    }
  }, [recent, profiles, fetchUserProfileThrottled]);

  const entries = useMemo<DigestEntry[]>(() => {
    const perAuthor = new Map<string, number>();
    const sorted = [...recent].sort((a, b) => b.created_at - a.created_at);
    const out: DigestEntry[] = [];
    for (const event of sorted) {
      if (out.length >= MAX_ENTRIES) break;
      const count = perAuthor.get(event.pubkey) ?? 0;
      if (count >= 3) continue;
      const content = cleanContent(event.content);
      if (!content) continue;
      const profile = profiles.get(event.pubkey) as
        | { name?: string; display_name?: string }
        | undefined;
      const author =
        profile?.name?.trim() ||
        profile?.display_name?.trim() ||
        shortNpub(event.pubkey);
      const options =
        event.kind === 1068
          ? event.tags
              .filter((tag) => tag[0] === "option" && tag[2])
              .map((tag) => tag[2])
          : undefined;
      const title =
        event.kind === 30023
          ? event.tags.find((tag) => tag[0] === "title")?.[1]
          : undefined;
      perAuthor.set(event.pubkey, count + 1);
      out.push({
        index: out.length + 1,
        id: event.id,
        kind: event.kind,
        author,
        authorPubkey: event.pubkey,
        createdAt: event.created_at,
        content: title ? `Article: ${title}\n${content}` : content,
        options,
      });
    }
    return out;
  }, [recent, profiles]);

  const peopleCount = useMemo(
    () => new Set(recent.map((event) => event.pubkey)).size,
    [recent],
  );

  const openEntry = (entry: DigestEntry) => {
    try {
      const nevent = nip19.neventEncode({
        id: entry.id,
        kind: entry.kind,
        author: entry.authorPubkey,
      });
      navigate(`/note/${nevent}`);
    } catch {
      navigate(`/note/${entry.id}`);
    }
  };

  const handleGenerate = async () => {
    if (!aiSettings.model) {
      setError("Choose an AI model in Settings first.");
      return;
    }
    if (entries.length === 0) {
      setError("There are no posts from the last 24 hours to summarise.");
      return;
    }
    setGenerating(true);
    setError(null);
    try {
      const result = await summarizeFeed({
        model: aiSettings.model,
        entries,
        windowLabel: "last 24 hours",
      });
      if (!result.success || !result.data) {
        setError(result.error || "The summary failed.");
        return;
      }
      setDigest(result.data);
      setSummaryEntries(entries);
      setGeneratedAt(Date.now());
    } finally {
      setGenerating(false);
    }
  };

  const digestEntries = summaryEntries ?? entries;

  if (!user) {
    return (
      <Box sx={{ p: 3, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
        <AutoAwesomeIcon color="primary" sx={{ fontSize: 40 }} />
        <Typography variant="h6" textAlign="center">
          Log in to summarise your feed
        </Typography>
        <Typography variant="body2" color="text.secondary" textAlign="center">
          The digest reads public posts from people you follow. It never touches
          your private messages.
        </Typography>
        <Button variant="contained" onClick={requestLogin}>
          Log in
        </Button>
      </Box>
    );
  }

  return (
    <Box
      sx={{
        height: "100%",
        overflowY: "auto",
        px: { xs: 1.5, sm: 2 },
        py: 2,
        pb: 14,
      }}
    >
      <Paper variant="outlined" sx={{ p: 2, borderRadius: 2 }}>
        <Box display="flex" alignItems="flex-start" gap={1}>
          <AutoAwesomeIcon color="primary" />
          <Box sx={{ minWidth: 0, flexGrow: 1 }}>
            <Typography variant="h6" fontWeight={700}>
              My Feed, last 24 hours
            </Typography>
            <Typography variant="body2" color="text.secondary">
              What the people you follow were talking about since{" "}
              {new Date(windowStart * 1000).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
              .
            </Typography>
          </Box>
        </Box>

        <Stack
          direction="row"
          spacing={1}
          flexWrap="wrap"
          useFlexGap
          sx={{ mt: 1.5, alignItems: "center" }}
        >
          <Chip size="small" label={`${recent.length} posts`} />
          <Chip size="small" label={`${peopleCount} people`} />
          <Chip
            size="small"
            variant="outlined"
            label={`${entries.length} included`}
          />
          <Box sx={{ flexGrow: 1 }} />
          <Button
            variant="contained"
            startIcon={
              generating ? <CircularProgress size={16} color="inherit" /> : <AutoAwesomeIcon />
            }
            onClick={() => void handleGenerate()}
            disabled={loading || generating || entries.length === 0}
          >
            {generating
              ? "Reading your feed…"
              : digest
              ? "Regenerate"
              : "Summarise 24 hours"}
          </Button>
        </Stack>

        {!aiSettings.model && (
          <Alert
            severity="info"
            sx={{ mt: 1.5 }}
            action={
              <Button color="inherit" size="small" onClick={() => navigate("/settings")}>
                Settings
              </Button>
            }
          >
            Choose a model in AI Settings before generating a digest.
          </Alert>
        )}

        {error && (
          <Alert severity="error" sx={{ mt: 1.5 }} onClose={() => setError(null)}>
            {error}
          </Alert>
        )}

        {loading && (
          <Box display="flex" alignItems="center" gap={1} sx={{ mt: 2 }}>
            <CircularProgress size={18} />
            <Typography variant="body2" color="text.secondary">
              Loading the last 24 hours…
            </Typography>
          </Box>
        )}

        {!loading && recent.length === 0 && (
          <Box sx={{ mt: 2 }}>
            <Typography variant="body2" color="text.secondary">
              {user.follows?.length
                ? "Nothing from people you follow in the last 24 hours."
                : "Follow some people to build a feed first."}
            </Typography>
          </Box>
        )}

        {generating && (
          <Box display="flex" alignItems="center" gap={1} sx={{ mt: 2 }}>
            <CircularProgress size={18} />
            <Typography variant="body2" color="text.secondary">
              Asking your Routstr model to read {entries.length} posts…
            </Typography>
          </Box>
        )}
      </Paper>

      {digest && !generating && (
        <Paper variant="outlined" sx={{ p: 2.5, mt: 2, borderRadius: 2 }}>
          <Typography variant="h5" fontWeight={800} gutterBottom>
            {digest.headline}
          </Typography>
          <Typography variant="body1" color="text.secondary" paragraph>
            {digest.overview}
          </Typography>

          {digest.themes.length > 0 && (
            <>
              <Divider sx={{ my: 2 }} />
              <Stack spacing={2}>
                {digest.themes.map((theme, index) => (
                  <Box key={`${theme.title}-${index}`}>
                    <Typography variant="subtitle1" fontWeight={700}>
                      {theme.title}
                    </Typography>
                    <Typography variant="body2" sx={{ mt: 0.25 }}>
                      {theme.summary}
                    </Typography>
                    <SourceRefs
                      refs={theme.refs}
                      entries={digestEntries}
                      onOpen={openEntry}
                    />
                  </Box>
                ))}
              </Stack>
            </>
          )}

          {digest.polls.length > 0 && (
            <>
              <Divider sx={{ my: 2 }} />
              <Typography variant="subtitle1" fontWeight={700} gutterBottom>
                Polls
              </Typography>
              <Stack spacing={2}>
                {digest.polls.map((poll, index) => (
                  <Box key={`${poll.question}-${index}`}>
                    <Typography variant="body1" fontWeight={600}>
                      {poll.question}
                    </Typography>
                    {poll.options.length > 0 && (
                      <Stack
                        direction="row"
                        spacing={0.5}
                        flexWrap="wrap"
                        useFlexGap
                        sx={{ mt: 0.75 }}
                      >
                        {poll.options.map((option) => (
                          <Chip key={option} size="small" label={option} />
                        ))}
                      </Stack>
                    )}
                    <Typography variant="body2" sx={{ mt: 0.75 }}>
                      {poll.summary}
                    </Typography>
                    <SourceRefs
                      refs={poll.refs}
                      entries={digestEntries}
                      onOpen={openEntry}
                    />
                  </Box>
                ))}
              </Stack>
            </>
          )}

          {digest.quiet && (
            <>
              <Divider sx={{ my: 2 }} />
              <Typography variant="body2" color="text.secondary" fontStyle="italic">
                {digest.quiet}
              </Typography>
            </>
          )}

          {digest.voices.length > 0 && (
            <>
              <Divider sx={{ my: 2 }} />
              <Typography variant="subtitle1" fontWeight={700} gutterBottom>
                Voices
              </Typography>
              <Stack spacing={1.5}>
                {digest.voices.map((voice, index) => (
                  <Box key={`${voice.name}-${index}`}>
                    <Typography variant="body2">
                      <strong>{voice.name}</strong> — {voice.note}
                    </Typography>
                    <SourceRefs
                      refs={voice.refs}
                      entries={digestEntries}
                      onOpen={openEntry}
                    />
                  </Box>
                ))}
              </Stack>
            </>
          )}

          <Typography
            variant="caption"
            color="text.secondary"
            display="block"
            sx={{ mt: 2.5 }}
          >
            {generatedAt
              ? `Generated ${new Date(generatedAt).toLocaleTimeString([], {
                  hour: "2-digit",
                  minute: "2-digit",
                })}. `
              : ""}
            Only public posts from people you follow are sent to your Routstr
            node. Private messages are never included.
          </Typography>
        </Paper>
      )}
    </Box>
  );
};

export default DigestFeed;
