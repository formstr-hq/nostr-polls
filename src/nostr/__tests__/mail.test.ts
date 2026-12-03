import { createHash } from "node:crypto";
import {
  buildMailFrame,
  bytesToMessageString,
  decodeMailRumor,
  messageStringToBytes,
  type ParsedMail,
} from "../mail";
import type { Rumor } from "../nip17";

const SENDER = "a".repeat(64);
const RECIPIENT = "b".repeat(64);

const SIMPLE_MAIL = [
  "From: Ada Lovelace <ada@example.com>",
  "To: Bob <bob@example.com>",
  "Subject: Hello from mail",
  "MIME-Version: 1.0",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "Hi Bob,",
  "",
  "This is an email delivered over Nostr.",
].join("\r\n");

function byteString(value: string): string {
  return bytesToMessageString(new TextEncoder().encode(value));
}

function mailRumor(content = byteString(SIMPLE_MAIL), overrides: Partial<Rumor> = {}): Rumor {
  return {
    id: "mail-rumor-id",
    kind: 1301,
    pubkey: SENDER,
    created_at: 1_700_000_000,
    tags: [["p", RECIPIENT]],
    content,
    ...overrides,
  };
}

function readyMail(result: Awaited<ReturnType<typeof decodeMailRumor>>): ParsedMail {
  expect(result.status).toBe("ready");
  if (result.status !== "ready") {
    throw new Error(result.status === "invalid" ? result.reason : result.status);
  }
  return result.mail;
}

describe("mail byte-string conversion", () => {
  it("round-trips non-ASCII octets instead of re-encoding them as UTF-8", () => {
    const original = new Uint8Array([0x00, 0x41, 0xe9, 0xff]);
    const decoded = messageStringToBytes(bytesToMessageString(original));
    expect(Array.from(decoded)).toEqual(Array.from(original));
  });
});

describe("decodeMailRumor", () => {
  it("parses an RFC 2822 email into display fields", async () => {
    const mail = readyMail(await decodeMailRumor(mailRumor()));

    expect(mail.subject).toBe("Hello from mail");
    expect(mail.from).toEqual({ name: "Ada Lovelace", address: "ada@example.com" });
    expect(mail.to).toEqual([{ name: "Bob", address: "bob@example.com" }]);
    expect(mail.body).toContain("Hi Bob,");
    expect(mail.body).toContain("delivered over Nostr");
    expect(mail.attachments).toEqual([]);
  });

  it("keeps the subject and body when the message is HTML-only", async () => {
    const raw = [
      "From: ada@example.com",
      "To: bob@example.com",
      "Subject: Rich mail",
      "MIME-Version: 1.0",
      "Content-Type: text/html; charset=UTF-8",
      "",
      "<p>Hello <strong>Bob</strong></p>",
    ].join("\r\n");

    const mail = readyMail(await decodeMailRumor(mailRumor(byteString(raw))));
    expect(mail.subject).toBe("Rich mail");
    expect(mail.bodyHtml).toContain("<strong>Bob</strong>");
  });

  it("waits for every part of a chunked message, then reassembles it", async () => {
    const bytes = new TextEncoder().encode(SIMPLE_MAIL);
    const msgid = createHash("sha256").update(bytes).digest("hex");
    const split = Math.floor(bytes.length / 2);
    const slices = [bytes.slice(0, split), bytes.slice(split)];

    const chunk = (index: number): Rumor =>
      mailRumor(bytesToMessageString(slices[index]), {
        id: `chunk-${index}`,
        tags: [
          ["p", RECIPIENT],
          ["chunk", msgid, String(index).padStart(3, "0"), "002"],
          ["chunk-size", String(bytes.length)],
        ],
      });

    // Out of order: the second part alone is not renderable.
    expect((await decodeMailRumor(chunk(1))).status).toBe("pending");

    const result = await decodeMailRumor(chunk(0));
    const mail = readyMail(result);
    expect(mail.subject).toBe("Hello from mail");
    expect(mail.body).toContain("delivered over Nostr");
    if (result.status === "ready") {
      expect(result.rumor.id).toBe("chunk-0");
      expect(result.rumor.content).toBe(bytesToMessageString(bytes));
    }
  });

  it("turns Mailstr's attachments.txt share links into attachment chips", async () => {
    const links = [
      "--- Mailstr attachments ---",
      "- report.pdf: https://drive.formstr.app/#shared=abc",
      "--- End Mailstr attachments ---",
    ].join("\n");
    const raw = [
      "From: ada@example.com",
      "To: bob@example.com",
      "Subject: With a file",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      "See attached.",
      "",
      links,
      "--b",
      'Content-Type: text/plain; name="attachments.txt"',
      'Content-Disposition: attachment; filename="attachments.txt"',
      "",
      links,
      "--b--",
    ].join("\r\n");

    const mail = readyMail(await decodeMailRumor(mailRumor(byteString(raw))));
    expect(mail.body).toBe("See attached.");
    expect(mail.attachments).toHaveLength(1);
    expect(mail.attachments[0]).toMatchObject({
      filename: "report.pdf",
      url: "https://drive.formstr.app/#shared=abc",
    });
  });

  it("falls back to the raw body for a bare note carried on the mail kind", async () => {
    const mail = readyMail(await decodeMailRumor(mailRumor("just a normal note")));
    expect(mail.body).toBe("just a normal note");
    expect(mail.subject).toBe("(no subject)");
  });
});

describe("buildMailFrame", () => {
  it("blocks remote images unless the reader asks for them", () => {
    const html = '<p>Hi</p><img src="https://tracker.example/pixel.png">';
    const blocked = buildMailFrame(html, false, false);
    expect(blocked).toContain("img-src data:");
    expect(blocked).not.toContain("img-src data: https:");
    expect(blocked).not.toContain("upgrade-insecure-requests");

    const allowed = buildMailFrame(html, true, false);
    expect(allowed).toContain("img-src data: https: http:");
    expect(allowed).toContain("upgrade-insecure-requests");
  });
});
