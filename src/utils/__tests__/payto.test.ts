import { Event } from "nostr-tools";
import {
  buildMoneroUri,
  buildNanoUri,
  buildPaytoTags,
  getPaytoTarget,
  getPaytoTargets,
  isValidMoneroAddress,
  isValidMoneroAddressStrict,
  isValidNanoAddress,
  type PaytoTarget,
} from "../payto";

const PUBKEY = "afc93622eb4d79c0fb75e56e0c14553f7214b0a466abeba14cb38968c6755e6a";

function makePaytoEvent(tags: string[][]): Event {
  return {
    id: "x".repeat(64),
    sig: "y".repeat(64),
    pubkey: PUBKEY,
    created_at: 1234567890,
    kind: 10133,
    content: "",
    tags,
  } as unknown as Event;
}

const MONERO_ADDR =
  "4Ai8Dc4B7ibbaKofKnfScQGB9mY7Pp3Jc5TAdph3hqrwL2JHYyXPuWnj6uUvzCgVgyzqbWNNvb2Rv1XUCLzZyv3sSMw4Xj";
const BTC_ADDR = "bc1qxq66e0t8d7ugdecwnmv58e90tpry23nc84pg9k";

describe("payto (NIP-A3) utils", () => {
  it("extracts payto targets from a kind 10133 event", () => {
    const event = makePaytoEvent([
      ["payto", "monero", MONERO_ADDR],
      ["payto", "bitcoin", BTC_ADDR],
      ["p", "someone"],
    ]);
    const targets = getPaytoTargets(event);
    expect(targets).toEqual([
      { type: "monero", address: MONERO_ADDR },
      { type: "bitcoin", address: BTC_ADDR },
    ]);
  });

  it("normalizes type casing and finds a specific target", () => {
    const event = makePaytoEvent([["payto", "Monero", MONERO_ADDR]]);
    expect(getPaytoTarget(event, "MONERO")).toEqual({
      type: "monero",
      address: MONERO_ADDR,
    });
  });

  it("returns null when the target type is absent", () => {
    const event = makePaytoEvent([["payto", "bitcoin", BTC_ADDR]]);
    expect(getPaytoTarget(event, "monero")).toBeNull();
    expect(getPaytoTargets(makePaytoEvent([]))).toEqual([]);
  });

  it("ignores malformed payto tags", () => {
    const event = makePaytoEvent([
      ["payto"],
      ["payto", "monero"],
      ["payto", "monero", ""],
    ]);
    expect(getPaytoTargets(event)).toEqual([]);
  });

  it("builds payto tags with lowercase types", () => {
    const targets: PaytoTarget[] = [
      { type: "Monero", address: MONERO_ADDR },
      { type: "bitcoin", address: BTC_ADDR },
    ];
    expect(buildPaytoTags(targets)).toEqual([
      ["payto", "monero", MONERO_ADDR],
      ["payto", "bitcoin", BTC_ADDR],
    ]);
  });

  it("drops empty targets when building tags", () => {
    expect(
      buildPaytoTags([
        { type: "", address: "x" },
        { type: "monero", address: "" },
      ])
    ).toEqual([]);
  });

  it("validates monero primary addresses", () => {
    expect(isValidMoneroAddress(MONERO_ADDR)).toBe(true);
    expect(isValidMoneroAddressStrict(MONERO_ADDR)).toBe(true);
    expect(isValidMoneroAddress("short")).toBe(false);
    expect(isValidMoneroAddressStrict("8" + "z".repeat(99))).toBe(true); // stagenet-style prefix
    expect(isValidMoneroAddressStrict("0" + "z".repeat(99))).toBe(false);
  });

  it("builds monero URIs with and without amounts", () => {
    expect(buildMoneroUri(MONERO_ADDR)).toBe(`monero:${MONERO_ADDR}`);
    expect(buildMoneroUri(MONERO_ADDR, 0.1)).toBe(
      `monero:${MONERO_ADDR}?tx_amount=0.1`
    );
    expect(buildMoneroUri(MONERO_ADDR, 0)).toBe(`monero:${MONERO_ADDR}`);
  });

  // The example address from the NIP-A3 text and the Nano genesis account.
  const NANO_ADDR =
    "nano_1dctqbmqxfppo9pswbm6kg9d4s4mbraqn8i4m7ob9gnzz91aurmuho48jx3c";
  const NANO_GENESIS =
    "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";

  it("validates nano addresses including the checksum", () => {
    expect(isValidNanoAddress(NANO_ADDR)).toBe(true);
    expect(isValidNanoAddress(NANO_GENESIS)).toBe(true);
    // Legacy xrb_ prefix encodes the same account.
    expect(isValidNanoAddress("xrb_" + NANO_GENESIS.slice(5))).toBe(true);
  });

  it("rejects nano addresses with a mistyped character", () => {
    // Last checksum character changed.
    expect(isValidNanoAddress(NANO_GENESIS.slice(0, -1) + "1")).toBe(false);
    // One public-key character changed (checksum no longer matches).
    const key = NANO_GENESIS.split("");
    key[20] = key[20] === "a" ? "b" : "a";
    expect(isValidNanoAddress(key.join(""))).toBe(false);
  });

  it("rejects malformed nano addresses", () => {
    expect(isValidNanoAddress("")).toBe(false);
    expect(isValidNanoAddress(NANO_GENESIS.slice(5))).toBe(false); // no prefix
    expect(isValidNanoAddress(NANO_GENESIS.slice(0, -1))).toBe(false); // short
    expect(isValidNanoAddress(NANO_GENESIS + "1")).toBe(false); // long
    expect(isValidNanoAddress(NANO_GENESIS.toUpperCase())).toBe(false);
    expect(isValidNanoAddress(" " + NANO_GENESIS)).toBe(false);
    // First character must be 1 or 3 (the 4 padding bits are zero).
    expect(isValidNanoAddress("nano_5" + NANO_GENESIS.slice(6))).toBe(false);
    // 0, 2, l and v are not in the Nano alphabet.
    expect(isValidNanoAddress(NANO_GENESIS.slice(0, 10) + "0" + NANO_GENESIS.slice(11))).toBe(false);
  });

  it("builds nano URIs with and without a raw amount", () => {
    expect(buildNanoUri(NANO_ADDR)).toBe(`nano:${NANO_ADDR}`);
    // 1 XNO = 10^30 raw, kept exact as a whole number.
    expect(buildNanoUri(NANO_ADDR, 10n ** 30n)).toBe(
      `nano:${NANO_ADDR}?amount=1${"0".repeat(30)}`
    );
    expect(buildNanoUri(NANO_ADDR, 0n)).toBe(`nano:${NANO_ADDR}`);
  });
});