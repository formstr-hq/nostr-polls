import type { Address, Attachment, Email as ParsedMimeEmail } from "postal-mime";
import type { Rumor } from "./nip17";

/**
 * Mailstr delivers email over the same NIP-59 gift-wrap transport as NIP-17
 * DMs, but the inner rumor is kind 1301 and its content is a raw RFC 2822
 * message (a "byte string": every UTF-16 code unit is one octet of the
 * original message). NIP-17 DMs are kind 14. The two therefore share a
 * conversation stream and have to be rendered differently here.
 *
 * The wire format is defined in nail's `nostr-bridge/src/protocol`; this module
 * ports only the reading half: chunk reassembly, RFC 2822 parsing and the
 * small amount of header/attachment shaping the DM view needs.
 */
export const KIND_MAIL = 1301;

const CHUNK_TAG = "chunk";
const CHUNK_SIZE_TAG = "chunk-size";

// Mailstr writes a plain-text attachment list into a real `attachments.txt`
// part so non-Mailstr mail clients can still see that files exist. Readers
// turn that list back into chips and remove the literal block from the body.
const ATTACHMENT_LINKS_START = "--- Mailstr attachments ---";
const ATTACHMENT_LINKS_END = "--- End Mailstr attachments ---";
const ATTACHMENTS_TXT_FILENAME = "attachments.txt";
const ATTACHMENT_LINKS_HTML_START = "<!-- mailstr-attachments-start -->";
const ATTACHMENT_LINKS_HTML_END = "<!-- mailstr-attachments-end -->";
const SHARE_URL = /https?:\/\/\S+#shared=\S+/;

export interface MailAddress {
  name?: string;
  address: string;
}

export interface MailAttachment {
  filename: string;
  contentType: string;
  size?: number;
  /** Inline MIME part — the bytes travelled inside the message itself. */
  data?: Uint8Array;
  /** Attachment hosted outside the message (Blossom/drive share link). */
  url?: string;
}

export interface ParsedMail {
  subject: string;
  /** The claimed RFC 2822 From header. Never treat this as the verified sender. */
  from: MailAddress;
  to: MailAddress[];
  cc?: MailAddress[];
  body: string;
  bodyHtml?: string;
  attachments: MailAttachment[];
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
}

/** Why a mail rumor could not be turned into a displayable message. */
export interface MailDecodeFailure {
  reason: string;
}

export type MailDecodeResult =
  | { status: "ready"; mail: ParsedMail; rumor: Rumor }
  /** A chunk is waiting for its siblings; nothing should be rendered yet. */
  | { status: "pending" }
  | { status: "invalid"; reason: string };

/** Each octet of `bytes` becomes one UTF-16 code unit (0-255) of the result. */
export function bytesToMessageString(bytes: Uint8Array): string {
  let result = "";
  for (let offset = 0; offset < bytes.length; offset += 0x2000) {
    result += String.fromCharCode(...bytes.subarray(offset, offset + 0x2000));
  }
  return result;
}

/** Inverse of `bytesToMessageString`. */
export function messageStringToBytes(content: string): Uint8Array {
  const bytes = new Uint8Array(content.length);
  for (let i = 0; i < content.length; i++) bytes[i] = content.charCodeAt(i) & 0xff;
  return bytes;
}

interface ChunkMeta {
  msgid: string;
  index: number;
  total: number;
  totalBytes: number;
}

function readChunkMeta(tags: string[][]): ChunkMeta | null {
  const tag = tags.find((t) => t[0] === CHUNK_TAG);
  if (!tag || tag.length < 4) return null;

  const index = Number(tag[2]);
  const total = Number(tag[3]);
  if (!Number.isInteger(index) || !Number.isInteger(total)) return null;
  if (index < 0 || total <= 0 || index >= total) return null;

  const sizeTag = tags.find((t) => t[0] === CHUNK_SIZE_TAG);
  const totalBytes = sizeTag ? Number(sizeTag[1]) : Number.NaN;
  if (!Number.isInteger(totalBytes) || totalBytes < 0) return null;

  return { msgid: tag[1], index, total, totalBytes };
}

interface PendingChunks {
  /** Chunk 0 when it has arrived, otherwise the first part we saw. */
  head: Rumor;
  parts: Map<number, string>;
  total: number;
  totalBytes: number;
  updatedAt: number;
}

// Large bodies are split across gift wraps because NIP-44 caps one plaintext
// at 64 KiB. Reassembly is in-memory only: relays replay every wrap on reload,
// so the message rebuilds itself without persisting partial ciphertext.
const pendingChunks = new Map<string, PendingChunks>();
const MAX_PENDING_MESSAGES = 20;
const PENDING_TTL_SECONDS = 10 * 60;

function prunePending(now: number) {
  for (const [msgid, entry] of pendingChunks) {
    if (now - entry.updatedAt > PENDING_TTL_SECONDS) pendingChunks.delete(msgid);
  }
  while (pendingChunks.size > MAX_PENDING_MESSAGES) {
    const oldest = Array.from(pendingChunks.entries()).sort(
      (a, b) => a[1].updatedAt - b[1].updatedAt
    )[0];
    if (!oldest) break;
    pendingChunks.delete(oldest[0]);
  }
}

async function sha256Hex(bytes: Uint8Array): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  try {
    const copy = new Uint8Array(bytes.length);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    // A digest failure is not evidence that the mail is broken. Reassembly
    // already checked the declared byte length; leave the hash as a best-effort
    // integrity check rather than making the message unreadable.
    return null;
  }
}

type AssembleResult =
  | { status: "not-chunk" }
  | { status: "pending" }
  | { status: "ready"; rumor: Rumor }
  | { status: "invalid"; reason: string };

/** Rebuild a chunked mail rumor, or report that it is still arriving. */
async function assembleMailRumor(rumor: Rumor): Promise<AssembleResult> {
  const meta = readChunkMeta(rumor.tags);
  if (!meta) return { status: "not-chunk" };

  const now = Math.floor(Date.now() / 1000);
  prunePending(now);

  let entry = pendingChunks.get(meta.msgid);
  if (!entry) {
    entry = {
      head: rumor,
      parts: new Map(),
      total: meta.total,
      totalBytes: meta.totalBytes,
      updatedAt: now,
    };
    pendingChunks.set(meta.msgid, entry);
  }

  // The sender can (maliciously or accidentally) put inconsistent counts on
  // different parts. Treat a conflict as broken rather than concatenating a
  // partial message with holes.
  if (entry.total !== meta.total || entry.totalBytes !== meta.totalBytes) {
    pendingChunks.delete(meta.msgid);
    return { status: "invalid", reason: "chunk metadata conflict" };
  }

  entry.parts.set(meta.index, rumor.content);
  entry.updatedAt = now;
  if (meta.index === 0) entry.head = rumor;

  if (entry.parts.size < entry.total) return { status: "pending" };

  const pieces: string[] = [];
  for (let i = 0; i < entry.total; i++) {
    const part = entry.parts.get(i);
    if (part === undefined) return { status: "pending" };
    pieces.push(part);
  }

  const raw = pieces.join("");
  const bytes = messageStringToBytes(raw);
  if (bytes.length !== entry.totalBytes) {
    pendingChunks.delete(meta.msgid);
    return { status: "invalid", reason: "chunk size mismatch" };
  }

  // The msgid is SHA-256 of the whole raw message. Verify when Web Crypto is
  // available (it is on the web and in the Capacitor WebView); an unavailable
  // digest must not make otherwise valid mail unreadable.
  const digest = await sha256Hex(bytes);
  if (digest && digest !== meta.msgid) {
    pendingChunks.delete(meta.msgid);
    return { status: "invalid", reason: "chunk hash mismatch" };
  }

  pendingChunks.delete(meta.msgid);
  return {
    status: "ready",
    // Keep chunk 0's identity (timestamp, pubkey, id) for the assembled message.
    rumor: {
      ...entry.head,
      content: raw,
      tags: entry.head.tags.filter(
        (t) => t[0] !== CHUNK_TAG && t[0] !== CHUNK_SIZE_TAG
      ),
    },
  };
}

function addressOf(value: Address | undefined): MailAddress | null {
  if (!value) return null;
  if (value.address !== undefined) {
    return {
      ...(value.name ? { name: value.name } : {}),
      address: value.address,
    };
  }
  // A group has no single address. Surface the first member, if any.
  return value.group.length ? addressOf(value.group[0]) : null;
}

function addressesOf(values: Address[] | undefined): MailAddress[] {
  return (values ?? []).flatMap((value) => {
    const address = addressOf(value);
    return address ? [address] : [];
  });
}

function contentBytes(content: Attachment["content"]): Uint8Array {
  if (typeof content === "string") return new TextEncoder().encode(content);
  return new Uint8Array(
    content instanceof Uint8Array ? content : new Uint8Array(content)
  );
}

function inlineAttachments(parsed: Attachment[] | undefined): MailAttachment[] {
  return (parsed ?? []).map((attachment) => {
    const data = contentBytes(attachment.content);
    return {
      filename: attachment.filename || "attachment",
      contentType: attachment.mimeType || "application/octet-stream",
      size: data.byteLength,
      data,
    };
  });
}

/**
 * NIP-92 `imeta` tags for files too large to inline. These are attached to the
 * mail rumor by Mailstr; we only need enough to show a chip and link out.
 */
function hostedAttachments(tags: string[][]): MailAttachment[] {
  return tags
    .filter((tag) => tag[0] === "imeta")
    .flatMap((tag) => {
      const fields: Record<string, string> = {};
      for (const entry of tag.slice(1)) {
        const space = entry.indexOf(" ");
        if (space !== -1) fields[entry.slice(0, space)] = entry.slice(space + 1);
      }
      if (!fields.url) return [];
      const size = fields.size !== undefined ? Number(fields.size) : undefined;
      return [
        {
          filename: fields.filename || "attachment",
          contentType: fields.m || "application/octet-stream",
          ...(size !== undefined && Number.isFinite(size) ? { size } : {}),
          url: fields.url,
        },
      ];
    });
}

function dedupeAttachments(attachments: MailAttachment[]): MailAttachment[] {
  const seen = new Set<string>();
  return attachments.filter((attachment) => {
    const key = attachment.url ?? `${attachment.filename}:${attachment.size ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The synthetic `attachments.txt` part is a link list, not a real file. */
function isAttachmentLinksFile(attachment: Attachment): boolean {
  if ((attachment.filename ?? "").toLowerCase() === ATTACHMENTS_TXT_FILENAME) {
    return true;
  }
  if (!(attachment.mimeType ?? "").startsWith("text/")) return false;
  const text =
    typeof attachment.content === "string"
      ? attachment.content
      : new TextDecoder().decode(contentBytes(attachment.content));
  return text.includes(ATTACHMENT_LINKS_START);
}

/**
 * Pull Mailstr's share-link block out of the text body and turn each entry
 * into an attachment chip. A block without valid links is left untouched: the
 * markers may be ordinary text someone typed.
 */
function parseAttachmentLinks(text: string): {
  body: string;
  attachments: MailAttachment[];
} {
  const start = text.indexOf(ATTACHMENT_LINKS_START);
  const end = text.indexOf(ATTACHMENT_LINKS_END, start);
  if (start === -1 || end === -1) return { body: text, attachments: [] };

  const block = text.slice(start + ATTACHMENT_LINKS_START.length, end);
  const attachments: MailAttachment[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = SHARE_URL.exec(line);
    if (!match) continue;
    const url = match[0];
    const filename = line
      .slice(0, match.index)
      .replace(/^[-*]\s*/, "")
      .replace(/:\s*$/, "")
      .trim();
    if (!filename) continue;
    try {
      if (new URL(url).protocol !== "https:") continue;
    } catch {
      continue;
    }
    attachments.push({
      filename,
      contentType: "application/octet-stream",
      url,
    });
  }

  if (!attachments.length) return { body: text, attachments: [] };

  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + ATTACHMENT_LINKS_END.length).trimStart();
  return {
    body: `${before}${after ? `\n\n${after}` : ""}`.trimEnd(),
    attachments,
  };
}

/** Remove the HTML copy of the share-link block, when one was included. */
function stripAttachmentLinksHtml(html: string | undefined): string | undefined {
  if (!html) return html;
  const start = html.indexOf(ATTACHMENT_LINKS_HTML_START);
  const end = html.indexOf(ATTACHMENT_LINKS_HTML_END, start);
  if (start === -1 || end === -1) return html;
  return (
    html.slice(0, start) + html.slice(end + ATTACHMENT_LINKS_HTML_END.length)
  ).trim();
}

async function parseRfc2822(raw: Uint8Array): Promise<ParsedMimeEmail> {
  // Dynamic import keeps the MIME parser out of the initial bundle; mail is
  // only parsed when a DM actually contains a kind-1301 message.
  const { default: PostalMime } = await import("postal-mime");
  return new PostalMime().parse(raw);
}

/**
 * Turn one mail rumor into the fields the DM view renders.
 *
 * Reassembly is handled first because a chunk alone is not a valid RFC 2822
 * message. Parsing failures are reported rather than thrown so a malformed
 * message never takes the whole DM stream down.
 */
export async function decodeMailRumor(rumor: Rumor): Promise<MailDecodeResult> {
  const assembled = await assembleMailRumor(rumor);
  if (assembled.status === "pending") return { status: "pending" };
  if (assembled.status === "invalid") {
    return { status: "invalid", reason: assembled.reason };
  }

  const source = assembled.status === "ready" ? assembled.rumor : rumor;
  const rawBytes = messageStringToBytes(source.content);

  try {
    const parsed = await parseRfc2822(rawBytes);
    // A kind-1301 rumor that was never framed as mail (e.g. a plain note) parses
    // to almost nothing. Fall back to showing the decoded content instead of an
    // empty card.
    const looksLikeMail = Boolean(
      parsed.subject ||
        parsed.from?.address ||
        parsed.to?.length ||
        parsed.html
    );
    const rawBody = new TextDecoder().decode(rawBytes);
    const parsedAttachments = looksLikeMail
      ? (parsed.attachments ?? []).filter((a) => !isAttachmentLinksFile(a))
      : [];
    const linked = looksLikeMail
      ? parseAttachmentLinks(parsed.text ?? "")
      : { body: rawBody, attachments: [] as MailAttachment[] };
    const body = looksLikeMail ? linked.body : rawBody;
    const bodyHtml = looksLikeMail
      ? stripAttachmentLinksHtml(parsed.html)
      : undefined;
    const attachments = dedupeAttachments([
      ...inlineAttachments(parsedAttachments),
      ...hostedAttachments(source.tags),
      ...linked.attachments,
    ]);

    return {
      status: "ready",
      rumor: source,
      mail: {
        subject: parsed.subject?.trim() || "(no subject)",
        from: addressOf(parsed.from) ?? { address: "" },
        to: addressesOf(parsed.to),
        ...(addressesOf(parsed.cc).length
          ? { cc: addressesOf(parsed.cc) }
          : {}),
        body,
        ...(bodyHtml ? { bodyHtml } : {}),
        attachments,
        ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
        ...(parsed.inReplyTo ? { inReplyTo: parsed.inReplyTo } : {}),
        ...(parsed.references
          ? { references: parsed.references.split(/\s+/).filter(Boolean) }
          : {}),
      },
    };
  } catch (error) {
    return {
      status: "invalid",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/** True when HTML mail asks the network for remote resources (tracking pixels). */
export function hasRemoteContent(html: string): boolean {
  return /<img[^>]+src=["']?https?:/i.test(html);
}

/**
 * Sandboxed source document for an HTML email.
 *
 * Remote content is blocked by default so opening a message does not report
 * back to the sender. The frame never runs scripts. In dark mode the mail is
 * painted on a white sheet because HTML mail is authored for a light surface
 * and its inline colors would otherwise disappear against the dark UI.
 */
export function buildMailFrame(
  html: string,
  allowRemote: boolean,
  dark: boolean
): string {
  const imgSrc = allowRemote ? "img-src data: https: http:" : "img-src data:";
  const upgrade = allowRemote ? "; upgrade-insecure-requests" : "";
  const policy = `default-src 'none'; ${imgSrc}; style-src 'unsafe-inline'; font-src data:${upgrade}`;
  const foreground = dark ? "#111111" : "#0b0b0c";
  const surface = dark ? "#ffffff" : "transparent";
  const padding = dark ? "14px 16px" : "0";
  const radius = dark ? "border-radius:8px;" : "";

  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="referrer" content="no-referrer"><base target="_blank"><style>
    html{color-scheme:light}
    body{margin:0;padding:${padding};font:13.5px/1.65 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:${foreground};background:${surface};word-break:break-word;${radius}}
    img{max-width:100%;height:auto}
    a{color:#1a56db}
  </style></head><body>${html}</body></html>`;
}
