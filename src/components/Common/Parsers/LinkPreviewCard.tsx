import React, { useEffect, useState } from "react";
import { Box, Button, Typography } from "@mui/material";
import SmartToyIcon from "@mui/icons-material/SmartToy";
import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "../../../utils/platform";
import { isReadableLink } from "../../../utils/links";
import { useAppContext } from "../../../hooks/useAppContext";
import { aiService, type LinkSummaryResult } from "../../../services/ai-service";
import AIAnalysisDialog from "../AIAnalysisDialog";

interface LinkPreviewData {
  title: string;
  description: string;
  image: string;
  video: string;
  videoType: string;
  favicon: string;
  siteName: string;
}

// In-memory, session-scoped: previews are enrichment (the link still works
// without one), so they don't pay for localStorage quota. Capped LRU so a
// long browsing session can't grow unbounded.
const MEMORY_CACHE = new Map<string, LinkPreviewData | null>();
const MEMORY_CACHE_MAX = 500;

function getCachedPreview(url: string): LinkPreviewData | null | undefined {
  if (!MEMORY_CACHE.has(url)) return undefined;
  const data = MEMORY_CACHE.get(url);
  if (data === undefined) return undefined;
  // Refresh recency for LRU.
  MEMORY_CACHE.delete(url);
  MEMORY_CACHE.set(url, data);
  return data;
}

function setCachedPreview(url: string, data: LinkPreviewData | null) {
  if (MEMORY_CACHE.has(url)) MEMORY_CACHE.delete(url);
  MEMORY_CACHE.set(url, data);
  while (MEMORY_CACHE.size > MEMORY_CACHE_MAX) {
    const oldest = MEMORY_CACHE.keys().next().value;
    if (oldest === undefined) break;
    MEMORY_CACHE.delete(oldest);
  }
}

const FETCH_TIMEOUT_MS = 8000;

// Web: the pollerama-web gateway fetches the page server-side (browsers can't
// read cross-origin HTML). Override with VITE_LINK_PREVIEW_ENDPOINT when
// the SPA is served from somewhere else (e.g. `npm start`).
const LINK_PREVIEW_ENDPOINT =
  import.meta.env.VITE_LINK_PREVIEW_ENDPOINT || "/api/link-preview";

function faviconFor(url: string): string {
  try {
    return `https://www.google.com/s2/favicons?domain=${new URL(url).hostname}&sz=32`;
  } catch {
    return "";
  }
}

function isDirectVideo(url: string, type: string): boolean {
  return (
    /^video\//i.test(type) ||
    /\.(mp4|webm|ogv|ogg|mov|m4v)(?:[?#]|$)/i.test(url)
  );
}

function hasContent(data: LinkPreviewData | null): data is LinkPreviewData {
  return !!data && !!(data.title || data.description || data.image || data.video);
}

// Native: CapacitorHttp makes the request outside the WebView, so CORS doesn't
// apply and the page can be parsed directly — no server round trip.
async function fetchNative(url: string): Promise<LinkPreviewData | null> {
  const res = await CapacitorHttp.get({
    url,
    headers: { Accept: "text/html,application/xhtml+xml" },
    responseType: "text",
    connectTimeout: FETCH_TIMEOUT_MS,
    readTimeout: FETCH_TIMEOUT_MS,
  });
  if (res.status < 200 || res.status >= 300 || typeof res.data !== "string") {
    return null;
  }
  const doc = new DOMParser().parseFromString(res.data, "text/html");
  const getMeta = (...names: string[]): string => {
    for (const name of names) {
      const el =
        doc.querySelector(`meta[property="${name}"]`) ||
        doc.querySelector(`meta[name="${name}"]`);
      const val = el?.getAttribute("content")?.trim();
      if (val) return val;
    }
    return "";
  };
  let image = getMeta("og:image", "twitter:image");
  if (image) {
    try {
      image = new URL(image, res.url || url).toString();
    } catch {
      image = "";
    }
  }

  const videoType = getMeta(
    "og:video:type",
    "twitter:player:stream:content_type"
  );
  let video = getMeta(
    "og:video:secure_url",
    "og:video:url",
    "og:video",
    "twitter:player:stream"
  );
  if (video) {
    try {
      video = new URL(video, res.url || url).toString();
    } catch {
      video = "";
    }
  }
  if (!isDirectVideo(video, videoType)) video = "";

  return {
    title: getMeta("og:title", "twitter:title") || doc.title.trim(),
    description: getMeta("og:description", "twitter:description", "description"),
    image,
    video,
    videoType: video ? videoType : "",
    siteName: getMeta("og:site_name"),
    favicon: faviconFor(url),
  };
}

async function fetchViaGateway(url: string): Promise<LinkPreviewData | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(
      `${LINK_PREVIEW_ENDPOINT}?url=${encodeURIComponent(url)}`,
      { signal: controller.signal }
    );
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || typeof json !== "object") return null;
    return {
      title: String(json.title || ""),
      description: String(json.description || ""),
      image: String(json.image || ""),
      video: String(json.video || ""),
      videoType: String(json.videoType || ""),
      siteName: String(json.siteName || ""),
      favicon: faviconFor(url),
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchLinkPreview(url: string): Promise<LinkPreviewData | null> {
  const cached = getCachedPreview(url);
  if (cached !== undefined) return cached;

  try {
    const data = isNative ? await fetchNative(url) : await fetchViaGateway(url);
    const value = hasContent(data) ? data : null;
    setCachedPreview(url, value);
    return value;
  } catch {
    setCachedPreview(url, null);
    return null;
  }
}

interface LinkPreviewCardProps {
  url: string;
  /** DMs/private notes must never send linked content to a cloud AI. */
  privateContent?: boolean;
}

export const LinkPreviewCard: React.FC<LinkPreviewCardProps> = ({
  url,
  privateContent = false,
}) => {
  const [preview, setPreview] = useState<LinkPreviewData | null | "loading">(
    "loading"
  );
  const [videoFailed, setVideoFailed] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiResult, setAiResult] = useState<LinkSummaryResult | null>(null);
  const { aiSettings } = useAppContext();
  // Link reading needs a real page fetch. A browser can't read cross-origin
  // pages, so this action is Android-only; the web build keeps translation and
  // post summaries, which don't need to fetch another site.
  const canUseAI = Boolean(aiSettings.model) && !privateContent && isNative;

  useEffect(() => {
    let cancelled = false;
    setVideoFailed(false);
    fetchLinkPreview(url).then((data) => {
      if (!cancelled) setPreview(data);
    });
    return () => {
      cancelled = true;
    };
  }, [url]);

  if (preview === "loading") return null;

  const previewData =
    preview &&
    (preview.title || preview.description || preview.image || preview.video)
      ? preview
      : null;
  const showAI = canUseAI && isReadableLink(url);
  if (!previewData && !showAI) return null;

  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {}

  const openLink = () => {
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleSummarize = async (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    if (!aiSettings.model) return;

    setAiOpen(true);
    setAiLoading(true);
    setAiError(null);
    setAiResult(null);
    try {
      const result = await aiService.summarizeLink({
        model: aiSettings.model,
        url,
        follow: true,
      });
      if (result.success && result.data) setAiResult(result.data);
      else setAiError(result.error || "Could not summarize this link.");
    } catch {
      setAiError("Could not summarize this link.");
    } finally {
      setAiLoading(false);
    }
  };

  const showVideo = Boolean(previewData?.video) && !videoFailed;

  return (
    <>
    <Box
      role="link"
      tabIndex={0}
      aria-label={previewData?.title || url}
      onClick={openLink}
      onKeyDown={(e: React.KeyboardEvent) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openLink();
        }
      }}
      sx={{
        display: "block",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1,
        overflow: "hidden",
        my: 1,
        textDecoration: "none",
        color: "inherit",
        cursor: "pointer",
        "&:hover": { opacity: 0.92 },
        maxWidth: "100%",
      }}
    >
      {previewData ? (
        <>
          {showVideo ? (
            <Box sx={{ bgcolor: "black", lineHeight: 0 }}>
              <Box
                component="video"
                src={previewData.video}
                poster={previewData.image || undefined}
                controls
                playsInline
                preload="metadata"
                onClick={(e: React.MouseEvent) => e.stopPropagation()}
                onError={() => setVideoFailed(true)}
                sx={{
                  width: "100%",
                  maxHeight: 240,
                  display: "block",
                  bgcolor: "black",
                }}
              />
            </Box>
          ) : (
            previewData.image && (
              <Box sx={{ position: "relative", overflow: "hidden" }}>
                <Box
                  component="img"
                  src={previewData.image}
                  alt=""
                  sx={{ width: "100%", maxHeight: 200, objectFit: "cover", display: "block" }}
                  onError={(e: React.SyntheticEvent<HTMLImageElement>) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              </Box>
            )
          )}
          <Box sx={{ p: 1.5 }}>
            <Box sx={{ display: "flex", alignItems: "center", gap: 1, mb: 0.5 }}>
              {previewData.favicon && (
                <Box
                  component="img"
                  src={previewData.favicon}
                  alt=""
                  sx={{ width: 16, height: 16, flexShrink: 0 }}
                  onError={(e: React.SyntheticEvent<HTMLImageElement>) => {
                    e.currentTarget.style.display = "none";
                  }}
                />
              )}
              <Typography variant="caption" color="text.disabled">
                {previewData.siteName || hostname}
              </Typography>
            </Box>
            {previewData.title && (
              <Typography
                variant="body2"
                sx={{ fontWeight: 600, mb: 0.25, lineHeight: 1.3 }}
              >
                {previewData.title}
              </Typography>
            )}
            {previewData.description && (
              <Typography
                variant="caption"
                color="text.secondary"
                sx={{
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {previewData.description}
              </Typography>
            )}
          </Box>
        </>
      ) : (
        <Box sx={{ display: "flex", alignItems: "center", gap: 1, p: 1.5 }}>
          <SmartToyIcon sx={{ color: "primary.main", flex: "none" }} />
          <Box minWidth={0} flex={1}>
            <Typography variant="caption" color="text.secondary" display="block" noWrap>
              {hostname || "Link"}
            </Typography>
            <Typography variant="body2" noWrap title={url}>
              {url}
            </Typography>
          </Box>
          <Button
            size="small"
            variant="outlined"
            onClick={handleSummarize}
            sx={{ flex: "none" }}
          >
            Read with AI
          </Button>
        </Box>
      )}

      {previewData && showAI && (
        <Box
          component="button"
          type="button"
          onClick={handleSummarize}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 0.75,
            width: "100%",
            px: 1.5,
            py: 1,
            border: 0,
            borderTop: 1,
            borderColor: "divider",
            background: "transparent",
            color: "primary.main",
            font: "inherit",
            textAlign: "left",
            cursor: "pointer",
            "&:hover": { bgcolor: "action.hover" },
          }}
        >
          <SmartToyIcon sx={{ fontSize: 18 }} />
          <Typography variant="caption" fontWeight={700}>
            Read with AI
          </Typography>
        </Box>
      )}
    </Box>

    <AIAnalysisDialog
      open={aiOpen}
      onClose={() => setAiOpen(false)}
      title={aiResult?.title || previewData?.title || url}
      loading={aiLoading}
      loadingLabel="Reading the link and any pages it points to…"
      error={aiError}
      sources={aiResult?.pages}
    >
      {aiResult && (
        <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", lineHeight: 1.65 }}>
          {aiResult.summary}
        </Typography>
      )}
    </AIAnalysisDialog>
    </>
  );
};
