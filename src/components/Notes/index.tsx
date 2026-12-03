import {
  Avatar,
  Card,
  CardContent,
  CardHeader,
  Typography,
  Button,
  Menu,
  Snackbar,
  MenuItem,
  IconButton,
  DialogTitle,
  Dialog,
  DialogContent,
  DialogActions,
  Collapse,
  Box,
  CircularProgress,
  TextField,
  Chip,
} from "@mui/material";
import EditIcon from "@mui/icons-material/Edit";
import { Event, EventTemplate, nip19 } from "nostr-tools";
import { TextWithImages } from "../Common/Parsers/TextWithImages";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAppContext } from "../../hooks/useAppContext";
import { DEFAULT_IMAGE_URL } from "../../utils/constants";
import { openProfileTab, signEvent } from "../../nostr";
import { copyToClipboard, calculateTimeAgo } from "../../utils/common";
import { getAppBaseUrl, isNative } from "../../utils/platform";
import { PrepareNote } from "./PrepareNote";
import { NaddrHandlers } from "../Common/Parsers/NaddrHandlers";
import { FeedbackMenu } from "../FeedbackMenu";
import { SlabContext, slabSx, useInsideSlab } from "../Common/SlabContext";
import { alpha, useTheme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import { useResizeObserver } from "../../hooks/useResizeObserver";
import MoreVertIcon from "@mui/icons-material/MoreVert";
import SummarizeIcon from "@mui/icons-material/Summarize";
import TranslateIcon from "@mui/icons-material/Translate";
import FactCheckOutlinedIcon from "@mui/icons-material/FactCheckOutlined";
import CellTowerIcon from "@mui/icons-material/CellTower";
import { publishDeletion } from "../../utils/deletion";
import { usePublishDiagnostic } from "../../hooks/usePublishDiagnostic";
import RateEventModal from "../../components/Ratings/RateEventModal";
import { useUserContext } from "../../hooks/useUserContext";
import { useListContext } from "../../hooks/useListContext";
import { dataLayer } from "@formstr/local-relay";
import { useRelays } from "../../hooks/useRelays";
import { useNotification } from "../../contexts/notification-context";
import { useModeration } from "../../contexts/moderation-context";
import VisibilityOffIcon from "@mui/icons-material/VisibilityOff";
import { NOTIFICATION_MESSAGES } from "../../constants/notifications";
import { aiService, type FactCheckResult } from "../../services/ai-service";
import AIAnalysisDialog from "../Common/AIAnalysisDialog";
import {
  getCachedTranslation,
  setCachedTranslation,
} from "../../utils/translation-cache";
import { useReports } from "../../hooks/useReports";
import { ReportDialog } from "../Report/ReportDialog";
import { ReportReason } from "../../contexts/reports-context";
import FlagIcon from "@mui/icons-material/Flag";
import OverlappingAvatars from "../Common/OverlappingAvatars";
import { Nip05Badge } from "../Common/Nip05Badge";
import { RelaySourceModal } from "../Common/RelaySourceModal";
import { ClientChip } from "../Common/ClientChip";
import { PublishDiagnosticModal } from "../Common/PublishDiagnosticModal";
import { useEventRelays } from "../../hooks/useEventRelays";

const factCheckLabel = (verdict: FactCheckResult["verdict"]): string => {
  switch (verdict) {
    case "supported":
      return "Likely true";
    case "contradicted":
      return "Likely false";
    case "mixed":
      return "Mixed / needs context";
    case "unverified":
      return "Unverified";
    default:
      return "Unclear";
  }
};

const factCheckColor = (
  verdict: FactCheckResult["verdict"]
): "success" | "error" | "warning" | "default" => {
  switch (verdict) {
    case "supported":
      return "success";
    case "contradicted":
      return "error";
    case "mixed":
      return "warning";
    default:
      return "default";
  }
};

function formatTimeRemaining(expTs: number): string | null {
  const secs = expTs - Math.floor(Date.now() / 1000);
  if (secs <= 0) return null;
  if (secs < 3600) return `${Math.ceil(secs / 60)}m`;
  if (secs < 86400) return `${Math.ceil(secs / 3600)}h`;
  return `${Math.ceil(secs / 86400)}d`;
}

interface NotesProps {
  event: Event;
  extras?: React.ReactNode;
  hidden?: boolean;
  showReason?: React.ReactNode;
  /**
   * Render a read-only preview: no reaction/repost/comment row, no overflow
   * menu, no follow button. Used by the quote composer, where the quoted note
   * should read as content rather than as another interactive card.
   */
  hideActions?: boolean;
}

export const Notes: React.FC<NotesProps> = ({
  event,
  extras,
  hidden = false,
  showReason,
  hideActions = false,
}) => {
  const navigate = useNavigate();
  const { profiles, fetchUserProfileThrottled, aiSettings, editsMap, editsHistoryMap, fetchEditsThrottled, addEventToMap } = useAppContext();
  let { user, requestLogin } = useUserContext();
  let { relays } = useRelays();
  let { followPubkey, unfollowContact, pendingFollows } = useListContext();
  // NIP-22 comments (kind 1111) scope their root with an uppercase "E" tag and
  // carry no lowercase "e" for a top-level comment, so fall back to "E" to keep
  // the referenced root (e.g. the poll being commented on) rendered inline.
  const replyingTo =
    event.tags.findLast((t) => t[0] === "e")?.[1] ||
    event.tags.findLast((t) => t[0] === "E")?.[1] ||
    null;
  const isValidHex = (s: string | null) => s && s.length === 64 && /^[0-9a-f]+$/i.test(s);
  const replyingToNevent = replyingTo && isValidHex(replyingTo)
    ? nip19.neventEncode({ id: replyingTo })
    : null;
  const referencedEventId =
    event.tags.find((t) => t[0] === "e")?.[1] ||
    event.tags.find((t) => t[0] === "E")?.[1] ||
    null;
  const referencedEventNevent = referencedEventId && isValidHex(referencedEventId)
    ? nip19.neventEncode({ id: referencedEventId })
    : null;
  // Addressable root reference — NIP-22 uppercase "A" (or NIP-10-style lowercase
  // "a"): "kind:pubkey:identifier". Rendered inline via NaddrHandlers, which
  // already displays articles (30023), music, and an NIP-89 fallback for any
  // other addressable kind.
  const referencedAddr =
    event.tags.find((t) => t[0] === "a")?.[1] ||
    event.tags.find((t) => t[0] === "A")?.[1] ||
    null;
  const referencedNaddr = (() => {
    if (!referencedAddr) return null;
    const [kindStr, pubkey, ...idParts] = referencedAddr.split(":");
    const kind = Number(kindStr);
    if (!Number.isFinite(kind) || !isValidHex(pubkey)) return null;
    try {
      return nip19.naddrEncode({ kind, pubkey, identifier: idParts.join(":") });
    } catch {
      return null;
    }
  })();

  const contentRef = useRef<HTMLDivElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);
  const [isExpanded, setIsExpanded] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<null | HTMLElement>(null);
  const [snackbarOpen, setSnackbarOpen] = useState(false);

  const [parentModalOpen, setParentModalOpen] = useState(false);
  const [parentEventId, setParentEventId] = useState<string | null>(null);
  const [showContactListWarning, setShowContactListWarning] = useState(false);
  const [pendingFollowKey, setPendingFollowKey] = useState<string | null>(null);
  const { showNotification } = useNotification();

  const { reportEvent, reportUser, isReportedByMe, getWoTReporters, wotReportThreshold, requestUserReportCheck } = useReports();
  const { isMuted, mutePubkey, unmutePubkey } = useModeration();
  const [reportPostDialogOpen, setReportPostDialogOpen] = useState(false);
  const [reportUserDialogOpen, setReportUserDialogOpen] = useState(false);
  const [showReportedAnyway, setShowReportedAnyway] = useState(false);

  const [deleted, setDeleted] = useState(false);

  // Edit state
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [editHistoryOpen, setEditHistoryOpen] = useState(false);
  const [editContent, setEditContent] = useState("");
  const [isPublishingEdit, setIsPublishingEdit] = useState(false);

  // Relay source
  const eventRelays = useEventRelays(event.id);
  const [relayModalOpen, setRelayModalOpen] = useState(false);

  // Broadcast state
  const [isBroadcasting, setIsBroadcasting] = useState(false);
  const { result: broadcastResult, open: diagnosticOpen, setOpen: setDiagnosticOpen, title: diagnosticTitle, openModal: openDiagnostic, retry } = usePublishDiagnostic();

  const handlePublishEdit = async () => {
    if (!user || isPublishingEdit) return;
    setIsPublishingEdit(true);
    try {
      const newEvent: EventTemplate = {
        kind: 1010,
        created_at: Math.floor(Date.now() / 1000),
        tags: [["e", event.id]],
        content: editContent,
      };
      const signed = await signEvent(newEvent);
      // Add to runtime immediately so editsMap reflects the change without waiting for the throttler
      addEventToMap(signed);
      setEditDialogOpen(false);
      const res = await dataLayer.publishEvent(signed);
      openDiagnostic(signed, res, "Edit publish results");
    } catch {
      showNotification("Failed to publish edit", "error");
    } finally {
      setIsPublishingEdit(false);
    }
  };

  const handleBroadcast = async () => {
    if (isBroadcasting) return;
    setIsBroadcasting(true);
    try {
      const res = await dataLayer.publishEvent(event);
      openDiagnostic(event, res, "Broadcast relay results");
    } catch {
      openDiagnostic(event, { ok: false, accepted: 0, total: relays.length, relayResults: [] }, "Broadcast relay results");
    } finally {
      setIsBroadcasting(false);
    }
  };

  // Summarization state
  const [summary, setSummary] = useState<string | null>(null);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [showSummary, setShowSummary] = useState(false);

  // Translation state (manual action from the note menu)
  const [translation, setTranslation] = useState<string | null>(null);
  const [translatedFrom, setTranslatedFrom] = useState<string | null>(null);
  const [isTranslating, setIsTranslating] = useState(false);
  const [showTranslation, setShowTranslation] = useState(false);

  // Fact-check state (manual AI action from the note menu)
  const [factCheckOpen, setFactCheckOpen] = useState(false);
  const [factCheckLoading, setFactCheckLoading] = useState(false);
  const [factCheck, setFactCheck] = useState<FactCheckResult | null>(null);
  const [factCheckError, setFactCheckError] = useState<string | null>(null);

  const latestEdit = editsMap?.get(event.id);
  const displayContent = latestEdit ? latestEdit.content : event.content;
  const isEdited = !!latestEdit;
  // Check if post is long enough to warrant summarization (500+ chars)
  const isLongPost = displayContent.length > 500;

  const addToContacts = async () => {
    if (!user) {
      requestLogin();
      return;
    }

    const pubkeyToAdd = event.pubkey;
    const result = await followPubkey(pubkeyToAdd);
    if (result === "no-contact-list") {
      setPendingFollowKey(pubkeyToAdd);
      setShowContactListWarning(true);
    }
  };

  const copyNoteUrl = async () => {
    const nevent = nip19.neventEncode({
      id: event.id,
      relays,
      kind: event.kind,
    });
    try {
      await copyToClipboard(
        `${getAppBaseUrl()}/note/${nevent}`
      );
      showNotification(NOTIFICATION_MESSAGES.EVENT_COPIED, "success");
    } catch (error) {
      console.error("Failed to copy event:", error);
      showNotification(NOTIFICATION_MESSAGES.EVENT_COPY_FAILED, "error");
    }
  };


  const handleCloseMenu = () => {
    setMenuAnchor(null);
  };

  const handleCopyNevent = () => {
    const nevent = nip19.neventEncode({ id: event.id });
    copyToClipboard(nevent).then(() => {
      setSnackbarOpen(true);
    });
    handleCloseMenu();
  };

  const handleCopyNpub = async () => {
    const npub = nip19.npubEncode(event.pubkey);
    try {
      await copyToClipboard(npub);
      showNotification(NOTIFICATION_MESSAGES.NPUB_COPIED, "success");
    } catch (error) {
      console.error("Failed to copy npub:", error);
      showNotification(NOTIFICATION_MESSAGES.COPY_FAILED, "error");
    }
    handleCloseMenu();
  };

  const handleCloseSnackbar = () => {
    setSnackbarOpen(false);
  };

  const handleSummarize = async () => {
    if (!aiSettings.model) {
      showNotification("Please configure AI settings first", "warning");
      return;
    }

    // If already have summary, just toggle display
    if (summary) {
      setShowSummary(!showSummary);
      handleCloseMenu();
      return;
    }

    setIsSummarizing(true);
    handleCloseMenu();

    try {
      const result = await aiService.summarizePost({
        model: aiSettings.model,
        text: displayContent,
      });

      if (result.success && result.data) {
        setSummary(result.data.summary);
        setShowSummary(true);
      } else {
        showNotification(result.error || "Failed to summarize", "error");
      }
    } catch (error) {
      console.error("Summarization error:", error);
      showNotification("Failed to summarize post", "error");
    } finally {
      setIsSummarizing(false);
    }
  };

  const handleTranslate = async () => {
    if (!aiSettings.model) {
      showNotification("Please configure AI settings first", "warning");
      return;
    }

    // If a translation is already loaded, just toggle it.
    if (translation) {
      setShowTranslation(!showTranslation);
      handleCloseMenu();
      return;
    }

    if (!displayContent.trim()) {
      showNotification("Nothing to translate", "warning");
      handleCloseMenu();
      return;
    }

    const targetLang = (navigator.language || "en").slice(0, 2).toLowerCase();
    const cached = getCachedTranslation(displayContent, targetLang);
    if (cached) {
      setTranslation(cached);
      setTranslatedFrom(null);
      setShowTranslation(true);
      handleCloseMenu();
      return;
    }

    setIsTranslating(true);
    handleCloseMenu();

    try {
      const result = await aiService.translateText({
        model: aiSettings.model,
        text: displayContent,
        targetLang,
      });

      if (result.success && result.data) {
        if (!result.data.needsTranslation) {
          showNotification("This note is already in your language", "info");
          return;
        }
        const translated = result.data.translation?.trim();
        if (!translated) {
          showNotification("Translation came back empty", "error");
          return;
        }
        setTranslation(translated);
        setTranslatedFrom(result.data.detectedLang || null);
        setShowTranslation(true);
        setCachedTranslation(displayContent, targetLang, translated);
      } else {
        showNotification(result.error || "Failed to translate", "error");
      }
    } catch (error) {
      console.error("Translation error:", error);
      showNotification("Failed to translate note", "error");
    } finally {
      setIsTranslating(false);
    }
  };

  const handleFactCheck = async () => {
    if (!isNative) {
      showNotification("Fact checking is available in the Android app", "info");
      return;
    }
    if (!aiSettings.model) {
      showNotification("Please configure AI settings first", "warning");
      return;
    }
    if (!displayContent.trim()) {
      showNotification("Nothing to fact check", "warning");
      handleCloseMenu();
      return;
    }

    setFactCheckOpen(true);
    setFactCheckLoading(true);
    setFactCheckError(null);
    setFactCheck(null);
    handleCloseMenu();
    try {
      const result = await aiService.factCheckClaim({
        model: aiSettings.model,
        claim: displayContent,
      });
      if (result.success && result.data) setFactCheck(result.data);
      else setFactCheckError(result.error || "Fact check failed.");
    } catch {
      setFactCheckError("Fact check failed.");
    } finally {
      setFactCheckLoading(false);
    }
  };

  const handleDelete = async () => {
    handleCloseMenu();
    try {
      const { event: deletionEvent, result } = await publishDeletion([event.id], [event.kind]);
      setDeleted(true);
      openDiagnostic(deletionEvent, result, "Delete relay results");
    } catch {
      showNotification("Failed to delete note", "error");
    }
  };

  const handleReportPost = async (reason: ReportReason, content: string) => {
    await reportEvent(event.id, event.pubkey, reason, content);
    showNotification("Post reported", "success");
  };

  const handleReportUser = async (reason: ReportReason, content: string) => {
    await reportUser(event.pubkey, reason, content);
    showNotification("User reported", "success");
  };

  // Ensure WoT user-level reports are fetched for this author
  useEffect(() => {
    requestUserReportCheck([event.pubkey]);
  }, [event.pubkey]); // eslint-disable-line react-hooks/exhaustive-deps

  const wotEventReporters = getWoTReporters(event.id);
  const wotAuthorReporters = getWoTReporters(event.pubkey);
  // Merge: someone who reported the author is effectively reporting all their posts
  const wotReporters = new Set([
    ...Array.from(wotEventReporters),
    ...Array.from(wotAuthorReporters),
  ]);
  const hiddenByReport =
    !showReportedAnyway &&
    (isReportedByMe(event.id) ||
      isReportedByMe(event.pubkey) ||
      (wotReportThreshold > 0 && wotReporters.size >= wotReportThreshold));

  const theme = useTheme();
  const isSmall = useMediaQuery(theme.breakpoints.down("sm"));
  const isMedium = useMediaQuery(theme.breakpoints.between("sm", "md"));
  const maxContentHeight = isSmall ? 400 : isMedium ? 500 : 600;
  const insideSlab = useInsideSlab();
  const fadeTo = insideSlab ? theme.palette.cb.inner : theme.palette.cb.slab;
  const subtleGradient = `linear-gradient(
    to bottom,
    ${alpha(fadeTo, 0)},
    ${fadeTo} 85%
  )`;

  const checkOverflow = () => {
    const el = contentRef.current;
    if (el) {
      setIsOverflowing(el.scrollHeight > el.clientHeight);
    }
  };

  useEffect(() => {
    if (!profiles?.has(event.pubkey)) {
      fetchUserProfileThrottled(event.pubkey);
    }
    fetchEditsThrottled(event.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [event.pubkey]);

  useResizeObserver(contentRef, checkOverflow);

  const timeAgo = calculateTimeAgo(event.created_at);
  const expirationTs = event.tags.find((t) => t[0] === "expiration")?.[1];
  const expiresIn = expirationTs ? formatTimeRemaining(Number(expirationTs)) : null;

  if (deleted && !diagnosticOpen) return null;

  return (
    <>
      {hiddenByReport ? (
        <Card
          variant="outlined"
          sx={{ m: 1, p: 1.5, border: "1px dashed #e57373" }}
        >
          <Box display="flex" alignItems="center" gap={1} flexWrap="wrap">
            <Typography variant="body2" color="text.secondary">
              Content hidden — reported by
            </Typography>
            <OverlappingAvatars
              ids={
                isReportedByMe(event.id) && wotReporters.size === 0
                  ? [user!.pubkey]
                  : isReportedByMe(event.id)
                  ? [user!.pubkey, ...Array.from(wotReporters)]
                  : Array.from(wotReporters)
              }
              maxAvatars={5}
            />
            <Button
              size="small"
              sx={{ ml: "auto" }}
              onClick={() => setShowReportedAnyway(true)}
            >
              Show anyway
            </Button>
          </Box>
        </Card>
      ) : hidden ? (
        <Card
          variant="outlined"
          sx={{
            m: 1,
            p: 2,
            border: "1px dashed #aaa",
          }}
        >
          {showReason || (
            <Typography variant="body2">
              This note has been marked as off-topic or muted.
            </Typography>
          )}
        </Card>
      ) : (
        <Card
          elevation={0}
          className="poll-response-form"
          sx={{
            // Color Block slab (or an inner surface when embedded in another item).
            ...slabSx(insideSlab),
            opacity: hidden ? 0.5 : 1,
            pointerEvents: "auto",
          }}
        >
          {!hideActions && referencedEventId && (
            <Button
              variant="text"
              size="small"
              sx={{ ml: 2, mt: 1 }}
              onClick={() => {
                setParentEventId(referencedEventNevent);
                setParentModalOpen(true);
              }}
            >
              View Parent
            </Button>
          )}

          <CardHeader
            avatar={
              <Avatar
                src={profiles?.get(event.pubkey)?.picture || DEFAULT_IMAGE_URL}
                onClick={() => openProfileTab(nip19.npubEncode(event.pubkey), navigate)}
                sx={{ cursor: "pointer" }}
              />
            }
            title={
              <Box
                onClick={() => openProfileTab(nip19.npubEncode(event.pubkey), navigate)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openProfileTab(nip19.npubEncode(event.pubkey), navigate);
                  }
                }}
                role="button"
                tabIndex={0}
                sx={{
                  minWidth: 0,
                  cursor: "pointer",
                  "&:hover .profile-name": { textDecoration: "underline" },
                }}
              >
                <Typography className="profile-name" sx={{ fontWeight: 700, fontSize: 15 }}>
                  {profiles?.get(event.pubkey)?.name ||
                    profiles?.get(event.pubkey)?.username ||
                    profiles?.get(event.pubkey)?.nip05 ||
                    (() => {
                      const npub = nip19.npubEncode(event.pubkey);
                      return npub.slice(0, 6) + "…" + npub.slice(-4);
                    })()}
                </Typography>
                <Nip05Badge
                  nip05={profiles?.get(event.pubkey)?.nip05}
                  pubkey={event.pubkey}
                />
              </Box>
            }
            action={
              hideActions ? undefined : (
              <Box sx={{ display: "flex", alignItems: "center" }}>
                {user && !user.follows?.includes(event.pubkey) && (
                  <Button
                    size="small"
                    onClick={addToContacts}
                    disabled={pendingFollows.has(event.pubkey)}
                    startIcon={
                      pendingFollows.has(event.pubkey) ? (
                        <CircularProgress size={14} color="inherit" />
                      ) : undefined
                    }
                  >
                    {pendingFollows.has(event.pubkey) ? "Following…" : "Follow"}
                  </Button>
                )}
                <IconButton onClick={(e) => setMenuAnchor(e.currentTarget)}>
                  <MoreVertIcon />
                </IconButton>
              </Box>
              )
            }
            subheader={
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.75 }}>
                <span>{timeAgo}</span>
                {isEdited && (
                  <Chip
                    label="Edited"
                    size="small"
                    variant="outlined"
                    onClick={(e) => { e.stopPropagation(); setEditHistoryOpen(true); }}
                    sx={{ height: 18, fontSize: "0.7rem", cursor: "pointer" }}
                  />
                )}
                {expiresIn && (
                  <Chip
                    label={`⏳ ${expiresIn}`}
                    size="small"
                    color="warning"
                    variant="outlined"
                    sx={{ height: 18, fontSize: "0.7rem" }}
                  />
                )}
              </Box>
            }
            sx={{ m: 0, pl: 2, pt: 1 }}
          />

          <Menu
            anchorEl={menuAnchor}
            open={Boolean(menuAnchor)}
            onClose={handleCloseMenu}
          >
            {isLongPost && aiSettings.model && (
              <MenuItem onClick={handleSummarize} disabled={isSummarizing}>
                <SummarizeIcon fontSize="small" sx={{ mr: 1 }} />
                {isSummarizing
                  ? "Summarizing..."
                  : summary
                  ? (showSummary ? "Hide Summary" : "Show Summary")
                  : "Summarize"}
              </MenuItem>
            )}
            {aiSettings.model && isNative && (
              <MenuItem onClick={handleFactCheck} disabled={factCheckLoading}>
                <FactCheckOutlinedIcon fontSize="small" sx={{ mr: 1 }} />
                {factCheckLoading ? "Fact checking..." : "Fact check post"}
              </MenuItem>
            )}
            {aiSettings.model && (
              <MenuItem onClick={handleTranslate} disabled={isTranslating}>
                <TranslateIcon fontSize="small" sx={{ mr: 1 }} />
                {isTranslating
                  ? "Translating..."
                  : translation
                  ? (showTranslation ? "Hide Translation" : "Show Translation")
                  : "Translate"}
              </MenuItem>
            )}
            <MenuItem
              onClick={handleBroadcast}
              disabled={isBroadcasting}
              sx={{ gap: 1 }}
            >
              {isBroadcasting ? (
                <CircularProgress size={16} />
              ) : (
                <CellTowerIcon fontSize="small" sx={broadcastResult ? { color: broadcastResult.accepted > 0 ? "success.main" : "error.main" } : {}} />
              )}
              {isBroadcasting
                ? "Broadcasting…"
                : broadcastResult
                ? `Broadcasted: ${broadcastResult.accepted} / ${broadcastResult.total} relays`
                : "Broadcast"}
            </MenuItem>
            {broadcastResult && (
              <MenuItem onClick={() => setDiagnosticOpen(true)} sx={{ gap: 1, fontSize: "0.8rem", color: "text.secondary" }}>
                View relay details
              </MenuItem>
            )}
            {eventRelays.length > 0 && (
              <MenuItem onClick={() => { setRelayModalOpen(true); handleCloseMenu(); }} sx={{ gap: 1 }}>
                <CellTowerIcon fontSize="small" />
                Found on {eventRelays.length} relay{eventRelays.length !== 1 ? 's' : ''}
              </MenuItem>
            )}
            <MenuItem onClick={handleCopyNevent}>Copy Event Id</MenuItem>
            <MenuItem onClick={copyNoteUrl}>Copy Link</MenuItem>
            <MenuItem onClick={handleCopyNpub}>Copy Author npub</MenuItem>
            {user && user.pubkey === event.pubkey && (
              <MenuItem
                onClick={() => {
                  setEditContent(displayContent);
                  setEditDialogOpen(true);
                  handleCloseMenu();
                }}
                sx={{ gap: 1 }}
              >
                <EditIcon fontSize="small" />
                Edit
              </MenuItem>
            )}
            {user && user.pubkey === event.pubkey && (
              <MenuItem onClick={handleDelete} sx={{ color: "error.main", gap: 1 }}>
                Delete note
              </MenuItem>
            )}
            {user && (
              <MenuItem
                onClick={() => {
                  handleCloseMenu();
                  setReportPostDialogOpen(true);
                }}
                sx={{ color: "error.main" }}
              >
                <FlagIcon fontSize="small" sx={{ mr: 1 }} />
                Report post
              </MenuItem>
            )}
            {user && (
              <MenuItem
                onClick={() => {
                  handleCloseMenu();
                  setReportUserDialogOpen(true);
                }}
                sx={{ color: "error.main" }}
              >
                <FlagIcon fontSize="small" sx={{ mr: 1 }} />
                Report user
              </MenuItem>
            )}
            {user && user.pubkey !== event.pubkey && (
              <MenuItem
                onClick={() => {
                  handleCloseMenu();
                  if (isMuted(event.pubkey)) unmutePubkey(event.pubkey);
                  else mutePubkey(event.pubkey);
                }}
              >
                <VisibilityOffIcon fontSize="small" sx={{ mr: 1 }} />
                {isMuted(event.pubkey) ? "Unmute user" : "Mute user"}
              </MenuItem>
            )}
            {extras}
            {user && user.follows?.includes(event.pubkey) && (
              <MenuItem onClick={() => { unfollowContact(event.pubkey); handleCloseMenu(); }}>
                Unfollow
              </MenuItem>
            )}
          </Menu>

          <Snackbar
            open={snackbarOpen}
            autoHideDuration={2000}
            onClose={handleCloseSnackbar}
            message="Copied nevent to clipboard"
          />

          {/* AI Summary */}
          {isSummarizing && (
            <Box display="flex" alignItems="center" gap={1} sx={{ ml: 2, mt: 1, mb: 1 }}>
              <CircularProgress size={16} />
              <Typography variant="caption" color="text.secondary">
                Generating summary...
              </Typography>
            </Box>
          )}

          <Collapse in={showSummary && !isSummarizing}>
            <Box
              sx={{
                ml: 2,
                mr: 2,
                mt: 1,
                mb: 1,
                p: 2,
                bgcolor: "action.hover",
                borderRadius: 1,
                borderLeft: 3,
                borderColor: "primary.main",
              }}
            >
              <Box display="flex" alignItems="center" gap={1} mb={1}>
                <SummarizeIcon fontSize="small" color="primary" />
                <Typography variant="subtitle2" fontWeight="bold">
                  AI Summary
                </Typography>
              </Box>
              <Typography variant="body2">{summary}</Typography>
            </Box>
          </Collapse>

          {/* AI Translation */}
          {isTranslating && (
            <Box display="flex" alignItems="center" gap={1} sx={{ ml: 2, mt: 1, mb: 1 }}>
              <CircularProgress size={16} />
              <Typography variant="caption" color="text.secondary">
                Translating...
              </Typography>
            </Box>
          )}

          <Collapse in={showTranslation && !isTranslating}>
            <Box
              sx={{
                ml: 2,
                mr: 2,
                mt: 1,
                mb: 1,
                p: 2,
                bgcolor: "action.hover",
                borderRadius: 1,
                borderLeft: 3,
                borderColor: "secondary.main",
              }}
            >
              <Box display="flex" alignItems="center" gap={1} mb={1}>
                <TranslateIcon fontSize="small" color="secondary" />
                <Typography variant="subtitle2" fontWeight="bold">
                  Translation
                </Typography>
                {translatedFrom && (
                  <Typography variant="caption" color="text.secondary">
                    from {translatedFrom}
                  </Typography>
                )}
              </Box>
              <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>
                {translation}
              </Typography>
            </Box>
          </Collapse>

          <Card
            elevation={0}
            sx={{
              position: "relative",
              overflow: "hidden",
              border: 0,
              borderRadius: 0,
              bgcolor: "transparent",
              boxShadow: "none",
            }}
          >
            <CardContent
              ref={contentRef}
              sx={{
                position: "relative",
                overflow: isExpanded ? "visible" : "hidden",
                maxHeight: isExpanded ? "none" : maxContentHeight,
                transition: "max-height 0.3s ease",
                p: 2,
              }}
            >
              <SlabContext.Provider value={true}>
              <TextWithImages content={displayContent} tags={event.tags} />

              {replyingToNevent ? (
                <div style={{ borderRadius: "2px", borderColor: "grey" }}>
                  <PrepareNote neventId={replyingToNevent} />
                </div>
              ) : null}

              {referencedNaddr ? (
                <div style={{ borderRadius: "2px", borderColor: "grey" }}>
                  <NaddrHandlers encoded={referencedNaddr} />
                </div>
              ) : null}

              </SlabContext.Provider>
              <ClientChip tags={event.tags} />

              {!isExpanded && isOverflowing && (
                <div
                  style={{
                    position: "absolute",
                    bottom: 0,
                    left: 0,
                    width: "100%",
                    height: "60px",
                    background: subtleGradient,
                    display: "flex",
                    justifyContent: "center",
                    alignItems: "flex-end",
                    pointerEvents: "none",
                  }}
                >
                  <div
                    style={{
                      backdropFilter: "blur(6px)",
                      paddingBottom: 8,
                      pointerEvents: "auto",
                    }}
                  >
                    <Button
                      variant="contained"
                      size="small"
                      onClick={() => setIsExpanded(true)}
                    >
                      See more
                    </Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>

          {!hideActions && <FeedbackMenu event={event} />}
        </Card>
      )}

      <RateEventModal
        open={parentModalOpen}
        onClose={() => {
          setParentModalOpen(false);
          setParentEventId(null);
        }}
        initialEventId={parentEventId}
      />
      <Dialog
        open={showContactListWarning}
        onClose={() => setShowContactListWarning(false)}
      >
        <DialogTitle>Warning</DialogTitle>
        <DialogContent>
          <Typography>
            We couldn’t find your existing contact list. If you continue, your
            follow list will only contain this person.
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setShowContactListWarning(false)}>
            Cancel
          </Button>
          <Button
            onClick={() => {
              if (pendingFollowKey) {
                followPubkey(pendingFollowKey, { allowEmptyContactList: true });
              }
              setShowContactListWarning(false);
              setPendingFollowKey(null);
            }}
            color="primary"
            variant="contained"
          >
            Continue Anyway
          </Button>
        </DialogActions>
      </Dialog>

      <ReportDialog
        open={reportPostDialogOpen}
        onClose={() => setReportPostDialogOpen(false)}
        onSubmit={handleReportPost}
        title="Report post"
      />
      <ReportDialog
        open={reportUserDialogOpen}
        onClose={() => setReportUserDialogOpen(false)}
        onSubmit={handleReportUser}
        title="Report user"
      />
      {broadcastResult && (
        <PublishDiagnosticModal
          open={diagnosticOpen}
          onClose={() => setDiagnosticOpen(false)}
          title={diagnosticTitle}
          entries={broadcastResult.relayResults}
          onRetry={retry}
        />
      )}
      <RelaySourceModal
        open={relayModalOpen}
        onClose={() => setRelayModalOpen(false)}
        relays={eventRelays}
      />

      <Dialog open={editHistoryOpen} onClose={() => setEditHistoryOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Edit history</DialogTitle>
        <DialogContent dividers sx={{ p: 0 }}>
          {(editsHistoryMap?.get(event.id) || []).map((edit, i) => (
            <Box key={edit.id} sx={{ px: 2, py: 1.5, borderBottom: 1, borderColor: "divider" }}>
              <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.5 }}>
                {i === 0 ? "Latest · " : ""}{calculateTimeAgo(edit.created_at)}
              </Typography>
              <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{edit.content}</Typography>
            </Box>
          ))}
          <Box sx={{ px: 2, py: 1.5 }}>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mb: 0.5 }}>
              Original · {calculateTimeAgo(event.created_at)}
            </Typography>
            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap" }}>{event.content}</Typography>
          </Box>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditHistoryOpen(false)}>Close</Button>
        </DialogActions>
      </Dialog>

      <AIAnalysisDialog
        open={factCheckOpen}
        onClose={() => setFactCheckOpen(false)}
        title="Fact check"
        loading={factCheckLoading}
        loadingLabel="Searching the web and reading the top sources…"
        error={factCheckError}
        sources={factCheck?.sources}
      >
        {factCheck && (
          <Box>
            <Box display="flex" alignItems="center" gap={1} mb={1.5} flexWrap="wrap">
              <Chip
                size="small"
                label={factCheckLabel(factCheck.verdict)}
                color={factCheckColor(factCheck.verdict)}
              />
              <Typography variant="caption" color="text.secondary">
                Based on {factCheck.sources.length} web source
                {factCheck.sources.length === 1 ? "" : "s"}
              </Typography>
            </Box>
            <Typography variant="body2" sx={{ whiteSpace: "pre-wrap", lineHeight: 1.65 }}>
              {factCheck.explanation}
            </Typography>
            <Typography variant="caption" color="text.secondary" sx={{ display: "block", mt: 2 }}>
              Claim checked: “{factCheck.claim}”
            </Typography>
          </Box>
        )}
      </AIAnalysisDialog>

      <Dialog open={editDialogOpen} onClose={() => setEditDialogOpen(false)} maxWidth="sm" fullWidth>
        <DialogTitle>Edit note</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            multiline
            fullWidth
            minRows={4}
            maxRows={12}
            value={editContent}
            onChange={(e) => setEditContent(e.target.value)}
            sx={{ mt: 1 }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditDialogOpen(false)} disabled={isPublishingEdit}>Cancel</Button>
          <Button
            variant="contained"
            disabled={isPublishingEdit || editContent.trim() === displayContent.trim()}
            onClick={handlePublishEdit}
          >
            {isPublishingEdit ? <CircularProgress size={18} color="inherit" /> : "Publish"}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
};
