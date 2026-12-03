import { render, screen } from "@testing-library/react";
import MailMessage from "../MailMessage";
import type { ParsedMail } from "../../../nostr/mail";

const MAIL: ParsedMail = {
  subject: "Hello from mail",
  from: { name: "Ada Lovelace", address: "ada@example.com" },
  to: [{ name: "Bob", address: "bob@example.com" }],
  body: "Hi Bob,\n\nThis is an email.\nhttps://example.com",
  attachments: [
    {
      filename: "notes.txt",
      contentType: "text/plain",
      size: 12,
      data: new TextEncoder().encode("hello world"),
    },
  ],
};

describe("MailMessage", () => {
  it("renders the subject, headers, linked body and attachments", () => {
    render(<MailMessage mail={MAIL} />);

    expect(screen.getByText("Hello from mail")).toBeInTheDocument();
    expect(screen.getByText(/Ada Lovelace/)).toBeInTheDocument();
    expect(screen.getByText(/bob@example.com/)).toBeInTheDocument();
    expect(screen.getByText(/This is an email/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "https://example.com" })).toHaveAttribute(
      "href",
      "https://example.com"
    );
    expect(screen.getByText("1 attachment")).toBeInTheDocument();
    expect(screen.getByText("notes.txt")).toBeInTheDocument();
  });
});
