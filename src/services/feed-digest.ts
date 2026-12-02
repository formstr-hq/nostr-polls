/**
 * Feed digest — summarise the last N hours of the reader's following feed.
 *
 * Selection happens on the client (the local relay already has the feed). The
 * model gets a bounded, numbered corpus, never the whole store. Output is a
 * small structured document so the UI can render it with Pollerama components
 * instead of trusting model-written HTML.
 */

import { chat } from "./routstr";

export interface DigestEntry {
  index: number;
  id: string;
  kind: number;
  author: string;
  authorPubkey: string;
  createdAt: number;
  content: string;
  options?: string[];
}

export interface FeedDigestTheme {
  title: string;
  summary: string;
  refs: number[];
}

export interface FeedDigestPoll {
  question: string;
  options: string[];
  summary: string;
  refs: number[];
}

export interface FeedDigestVoice {
  name: string;
  note: string;
  refs: number[];
}

export interface FeedDigest {
  headline: string;
  overview: string;
  themes: FeedDigestTheme[];
  polls: FeedDigestPoll[];
  quiet?: string | null;
  voices: FeedDigestVoice[];
}

export interface FeedDigestResult {
  success: boolean;
  data?: FeedDigest;
  error?: string;
}

const MAX_ENTRIES = 120;
const MAX_CONTENT_CHARS = 420;
const MAX_OUTPUT_TOKENS = 1800;

const SYSTEM_PROMPT = `You are the editor of "My Feed", a concise private digest of one reader's Nostr feed for the last 24 hours.

You receive numbered public posts from accounts the reader follows. Write a short, specific digest — not a generic AI summary. Prefer concrete names, arguments, jokes, polls and disagreements over vague themes.

Return ONLY a JSON object with this shape, no markdown and no extra text:
{
  "headline": "a short, specific headline for the day",
  "overview": "2-3 sentences on what the day felt like",
  "themes": [{"title": "theme", "summary": "2-4 sentences", "refs": [1, 2]}],
  "polls": [{"question": "poll question", "options": ["..."], "summary": "what the replies seem to say, if known", "refs": [3]}],
  "quiet": "one sentence on anything quiet, funny or human, or null",
  "voices": [{"name": "person", "note": "why they stood out", "refs": [4]}]
}

Rules:
- Use only the numbered posts. Never invent facts, quotes or authors.
- "refs" must be numbers from the corpus, and every theme/poll/voice needs at least one.
- 3-6 themes, 0-4 polls, 0-3 voices.
- Do not repeat the same post across every section.
- Be warm but dry; no hype, no filler.
- If the feed was quiet, say so instead of padding.`;

function cleanRefs(value: unknown, max: number): number[] {
  if (!Array.isArray(value)) return [];
  return Array.from(
    new Set(
      value
        .map((entry) => Number(entry))
        .filter(
          (entry) => Number.isInteger(entry) && entry >= 1 && entry <= max,
        ),
    ),
  ).slice(0, 8);
}

function cleanString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function parseDigest(raw: string, entryCount: number): FeedDigest {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("no JSON object");
    const parsed = JSON.parse(match[0]) as Record<string, unknown>;

    const themes = Array.isArray(parsed.themes)
      ? parsed.themes
          .slice(0, 6)
          .map((item) => {
            const theme = item as Record<string, unknown>;
            return {
              title: cleanString(theme.title, "Untitled theme"),
              summary: cleanString(theme.summary),
              refs: cleanRefs(theme.refs, entryCount),
            };
          })
          .filter((theme) => theme.summary)
      : [];

    const polls = Array.isArray(parsed.polls)
      ? parsed.polls
          .slice(0, 4)
          .map((item) => {
            const poll = item as Record<string, unknown>;
            return {
              question: cleanString(poll.question, "Poll"),
              options: Array.isArray(poll.options)
                ? poll.options.map((option) => String(option)).slice(0, 12)
                : [],
              summary: cleanString(poll.summary),
              refs: cleanRefs(poll.refs, entryCount),
            };
          })
          .filter((poll) => poll.summary)
      : [];

    const voices = Array.isArray(parsed.voices)
      ? parsed.voices
          .slice(0, 3)
          .map((item) => {
            const voice = item as Record<string, unknown>;
            return {
              name: cleanString(voice.name, "Someone"),
              note: cleanString(voice.note),
              refs: cleanRefs(voice.refs, entryCount),
            };
          })
          .filter((voice) => voice.note)
      : [];

    return {
      headline: cleanString(parsed.headline, "Your feed, last 24 hours"),
      overview: cleanString(parsed.overview, "Here is what the people you follow were talking about."),
      themes,
      polls,
      quiet: typeof parsed.quiet === "string" ? parsed.quiet.trim() : null,
      voices,
    };
  } catch {
    // Providers that ignore the JSON instruction still produce something
    // readable. Show it as the overview rather than failing the feature.
    return {
      headline: "Your feed, last 24 hours",
      overview: raw.trim().slice(0, 2400),
      themes: [],
      polls: [],
      quiet: null,
      voices: [],
    };
  }
}

export async function summarizeFeed(params: {
  model: string;
  entries: DigestEntry[];
  windowLabel?: string;
}): Promise<FeedDigestResult> {
  if (!params.model) {
    return { success: false, error: "Choose an AI model in Settings first" };
  }
  const entries = params.entries.slice(0, MAX_ENTRIES);
  if (entries.length === 0) {
    return { success: false, error: "There are no posts to summarise" };
  }

  const corpus = entries
    .map((entry) => {
      const ageMinutes = Math.max(
        0,
        Math.round((Date.now() / 1000 - entry.createdAt) / 60),
      );
      const age = ageMinutes < 60
        ? `${ageMinutes}m ago`
        : `${Math.round(ageMinutes / 60)}h ago`;
      const kindLabel =
        entry.kind === 1068 ? "poll" : entry.kind === 30023 ? "article" : "note";
      const options = entry.options?.length
        ? `\nOptions: ${entry.options.join(" | ")}`
        : "";
      return `[${entry.index}] ${age} · ${entry.author} · ${kindLabel}\n${entry.content}${options}`;
    })
    .join("\n\n");

  try {
    const raw = await chat({
      model: params.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: `Feed window: ${params.windowLabel ?? "last 24 hours"}\nPosts: ${entries.length}\n\n${corpus}`,
        },
      ],
      maxTokens: MAX_OUTPUT_TOKENS,
      temperature: 0.4,
    });
    return { success: true, data: parseDigest(raw, entries.length) };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export { MAX_CONTENT_CHARS, MAX_ENTRIES };
