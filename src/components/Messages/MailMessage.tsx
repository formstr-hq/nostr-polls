import React, { useEffect, useRef, useState } from "react";
import { Box, Button, Divider, Typography } from "@mui/material";
import MailOutlineIcon from "@mui/icons-material/MailOutline";
import AttachFileIcon from "@mui/icons-material/AttachFile";
import DownloadIcon from "@mui/icons-material/Download";
import OpenInNewIcon from "@mui/icons-material/OpenInNew";
import WarningAmberIcon from "@mui/icons-material/WarningAmber";
import { useTheme } from "@mui/material/styles";
import {
  buildMailFrame,
  hasRemoteContent,
  type MailAddress,
  type MailAttachment,
  type ParsedMail,
} from "../../nostr/mail";

function formatSize(size?: number): string {
  if (size === undefined || !Number.isFinite(size)) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10 * 1024 ? 1 : 0)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function addressLabel(address: MailAddress): string {
  if (!address.address) return address.name || "";
  return address.name ? `${address.name} <${address.address}>` : address.address;
}

/** Split plain text into safe text runs and ordinary anchors. */
function linkify(text: string): React.ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"']+)/g).map((part, index) =>
    /^https?:\/\//.test(part) ? (
      <a key={index} href={part} target="_blank" rel="noopener noreferrer">
        {part}
      </a>
    ) : (
      <React.Fragment key={index}>{part}</React.Fragment>
    )
  );
}

const HtmlMailBody: React.FC<{ html: string }> = ({ html }) => {
  const theme = useTheme();
  const dark = theme.palette.mode === "dark";
  const [allowRemote, setAllowRemote] = useState(false);
  const [height, setHeight] = useState<number | undefined>(undefined);
  const observerRef = useRef<ResizeObserver | null>(null);

  useEffect(() => () => observerRef.current?.disconnect(), []);

  // Size the frame to its content so the message scrolls with the conversation
  // instead of trapping a second scrollbar inside a fixed box.
  const fitToContent = (event: React.SyntheticEvent<HTMLIFrameElement>) => {
    const iframe = event.currentTarget;
    const doc = iframe.contentDocument;
    if (!doc) return;

    const fit = () => {
      const next = doc.documentElement.scrollHeight || doc.body?.scrollHeight || 0;
      if (next > 0) setHeight(next);
    };

    fit();
    observerRef.current?.disconnect();
    observerRef.current = new ResizeObserver(() => {
      // Defer the write out of the observer's delivery cycle; resizing
      // synchronously here is what trips the "loop completed with undelivered
      // notifications" warning.
      requestAnimationFrame(fit);
    });
    if (doc.body) observerRef.current.observe(doc.body);
  };

  const blocked = hasRemoteContent(html) && !allowRemote;

  return (
    <Box>
      {blocked && (
        <Box
          display="flex"
          alignItems="center"
          gap={1}
          mb={1}
          px={1.25}
          py={0.75}
          sx={{ border: 1, borderColor: "divider", borderRadius: 1 }}
        >
          <Typography variant="caption" color="text.secondary" sx={{ flex: 1, lineHeight: 1.4 }}>
            Images in this email are hosted elsewhere. Loading them tells the sender
            you opened it.
          </Typography>
          <Button size="small" onClick={() => setAllowRemote(true)} sx={{ flex: "none" }}>
            Load images
          </Button>
        </Box>
      )}
      <Box
        sx={{
          overflow: "hidden",
          borderRadius: 1,
          border: dark ? 1 : 0,
          borderColor: "divider",
        }}
      >
        <iframe
          key={`${allowRemote}:${dark}`}
          srcDoc={buildMailFrame(html, allowRemote, dark)}
          // Scripts stay off. Same-origin is only needed so the parent can
          // measure the document; popups let links open as ordinary pages.
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerPolicy="no-referrer"
          onLoad={fitToContent}
          scrolling="no"
          title="Email message"
          style={{
            display: "block",
            width: "100%",
            height: height ?? 160,
            border: 0,
            background: "transparent",
          }}
        />
      </Box>
    </Box>
  );
};

function downloadAttachment(attachment: MailAttachment) {
  if (attachment.data) {
    const blob = new Blob([attachment.data], { type: attachment.contentType });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = attachment.filename;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  if (attachment.url) {
    window.open(attachment.url, "_blank", "noopener,noreferrer");
  }
}

const AttachmentChip: React.FC<{ attachment: MailAttachment }> = ({ attachment }) => {
  const actionable = Boolean(attachment.data || attachment.url);
  const meta = [attachment.contentType, formatSize(attachment.size)]
    .filter(Boolean)
    .join(" · ");

  return (
    <Box
      component={actionable ? "button" : "div"}
      type={actionable ? "button" : undefined}
      onClick={actionable ? () => downloadAttachment(attachment) : undefined}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        minWidth: 0,
        maxWidth: "100%",
        px: 1.25,
        py: 0.75,
        border: 1,
        borderColor: "divider",
        borderRadius: 1.5,
        bgcolor: "action.hover",
        color: "inherit",
        font: "inherit",
        textAlign: "left",
        cursor: actionable ? "pointer" : "default",
        "&:hover": actionable ? { bgcolor: "action.selected" } : undefined,
      }}
    >
      <AttachFileIcon sx={{ fontSize: 18, color: "text.secondary", flex: "none" }} />
      <Box minWidth={0} flex={1}>
        <Typography variant="caption" component="span" display="block" noWrap fontWeight={600}>
          {attachment.filename}
        </Typography>
        {meta && (
          <Typography variant="caption" component="span" display="block" color="text.secondary" noWrap>
            {meta}
          </Typography>
        )}
      </Box>
      {actionable &&
        (attachment.data ? (
          <DownloadIcon sx={{ fontSize: 18, color: "text.secondary", flex: "none" }} />
        ) : (
          <OpenInNewIcon sx={{ fontSize: 18, color: "text.secondary", flex: "none" }} />
        ))}
    </Box>
  );
};

const MailMessage: React.FC<{ mail: ParsedMail }> = ({ mail }) => {
  const from = addressLabel(mail.from);
  const to = mail.to.map(addressLabel).filter(Boolean).join(", ");
  const cc = (mail.cc ?? []).map(addressLabel).filter(Boolean).join(", ");

  return (
    <Box sx={{ minWidth: 0 }}>
      <Box display="flex" alignItems="center" gap={0.75} mb={0.75}>
        <MailOutlineIcon sx={{ fontSize: 16, color: "primary.main" }} />
        <Typography
          variant="caption"
          sx={{
            textTransform: "uppercase",
            letterSpacing: "0.08em",
            fontWeight: 700,
            color: "text.secondary",
          }}
        >
          Email
        </Typography>
      </Box>

      <Typography
        variant="subtitle1"
        sx={{ fontWeight: 800, lineHeight: 1.25, wordBreak: "break-word" }}
      >
        {mail.subject}
      </Typography>

      <Box mt={0.75}>
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          noWrap
          title={from}
          sx={{ "& strong": { color: "text.primary" } }}
        >
          <strong>From</strong> {from || "Unknown sender"}
        </Typography>
        {to && (
          <Typography
            variant="caption"
            color="text.secondary"
            display="block"
            noWrap
            title={to}
            sx={{ "& strong": { color: "text.primary" } }}
          >
            <strong>To</strong> {to}
          </Typography>
        )}
        {cc && (
          <Typography
            variant="caption"
            color="text.secondary"
            display="block"
            noWrap
            title={cc}
            sx={{ "& strong": { color: "text.primary" } }}
          >
            <strong>Cc</strong> {cc}
          </Typography>
        )}
      </Box>

      <Divider sx={{ my: 1.25 }} />

      {mail.bodyHtml ? (
        <HtmlMailBody html={mail.bodyHtml} />
      ) : mail.body.trim() ? (
        <Box
          component="pre"
          sx={{
            m: 0,
            fontFamily: "inherit",
            fontSize: "0.85rem",
            lineHeight: 1.6,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            "& a": { color: "primary.main" },
          }}
        >
          {linkify(mail.body)}
        </Box>
      ) : (
        <Typography variant="body2" color="text.secondary" fontStyle="italic">
          This email has no content.
        </Typography>
      )}

      {mail.attachments.length > 0 && (
        <Box display="flex" flexDirection="column" gap={0.75} mt={1.25}>
          <Typography variant="caption" color="text.secondary" fontWeight={700}>
            {mail.attachments.length === 1
              ? "1 attachment"
              : `${mail.attachments.length} attachments`}
          </Typography>
          <Box display="flex" flexWrap="wrap" gap={0.75}>
            {mail.attachments.map((attachment, index) => (
              <AttachmentChip
                key={`${attachment.filename}:${index}`}
                attachment={attachment}
              />
            ))}
          </Box>
        </Box>
      )}
    </Box>
  );
};

/** Shown when a kind-1301 rumor looked like mail but could not be decoded. */
export const MailErrorNotice: React.FC<{ reason?: string }> = ({ reason }) => (
  <Box display="flex" alignItems="flex-start" gap={1}>
    <WarningAmberIcon sx={{ fontSize: 18, color: "warning.main", mt: "1px" }} />
    <Box>
      <Typography variant="body2" fontWeight={600}>
        This email could not be displayed
      </Typography>
      <Typography variant="caption" color="text.secondary" sx={{ wordBreak: "break-word" }}>
        {reason ? `The message was malformed: ${reason}` : "The message could not be parsed."}
      </Typography>
    </Box>
  </Box>
);

export default MailMessage;
