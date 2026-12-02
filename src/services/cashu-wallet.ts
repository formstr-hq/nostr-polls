/**
 * Cashu wallet for the Pollerama AI wallet.
 *
 * The wallet is intentionally small: it holds proofs at one or more mints,
 * creates mint quotes (Lightning invoice -> ecash), sends a token to the
 * selected Routstr node, and receives refunds/change back.
 *
 * Proofs and tokens are bearer money. They are persisted through the async
 * secret store (Capacitor Preferences on native, localStorage on web), never
 * logged, and should be considered app-private rather than hardware-secured
 * for now.
 */

import { CapacitorHttp } from "@capacitor/core";
import { bech32 } from "@scure/base";
import {
  Mint,
  MintOperationError,
  NetworkError,
  Wallet,
  getDecodedToken,
  getEncodedToken,
  normalizeMintUrl,
  type MintQuoteBolt11Response,
  type MintQuoteState,
  type Proof,
  type ProofLike,
  type RequestFn,
  type RequestOptions,
} from "@cashu/cashu-ts";
import { isNative } from "../utils/platform";
import { getSecret, setSecret } from "./secret-store";

export const DEFAULT_MINTS = [
  "https://mint.minibits.cash/Bitcoin",
  "https://mint.cubabitcoin.org",
  "https://mint.mountainlake.io",
] as const;

const WALLET_KEY = "pollerama:cashu-wallet";
const UNIT = "sat";
const REQUEST_TIMEOUT_MS = 20_000;

export interface MintQuoteInfo {
  mintUrl: string;
  quoteId: string;
  invoice: string;
  amountSats: number;
  expiry: number | null;
}

export interface MintQuoteStatus {
  state: MintQuoteState;
  paid: boolean;
  issued: boolean;
}

export interface LightningWithdrawalResult {
  amountSats: number;
  feeReserveSats: number;
  changeSats: number;
  state: string;
  preimage?: string | null;
}

export interface CashuWalletSnapshot {
  activeMint: string;
  mints: string[];
  balances: Record<string, number>;
  totalSats: number;
}

type StoredProof = ProofLike;

interface StoredWallet {
  activeMint: string;
  proofs: Record<string, StoredProof[]>;
}

let cachedState: StoredWallet | null = null;
const walletCache = new Map<string, Promise<Wallet>>();

export function canonicalMintUrl(mintUrl: string): string {
  try {
    return normalizeMintUrl(mintUrl);
  } catch {
    return mintUrl.trim().replace(/\/+$/, "");
  }
}

function amountOf(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value);
  if (typeof value === "bigint") return Number(value);
  if (value && typeof (value as { toNumber?: () => number }).toNumber === "function") {
    return (value as { toNumber: () => number }).toNumber();
  }
  return Number(value);
}

function proofAmount(proof: StoredProof): number {
  return amountOf(proof.amount);
}

function sumProofs(proofs: StoredProof[]): number {
  return proofs.reduce((total, proof) => total + proofAmount(proof), 0);
}

function toStoredProofs(proofs: Proof[]): StoredProof[] {
  // JSON round-trip turns Amount instances into their canonical string form.
  return JSON.parse(JSON.stringify(proofs)) as StoredProof[];
}

function normalizeStoredWallet(raw: unknown): StoredWallet {
  const fallback: StoredWallet = {
    activeMint: DEFAULT_MINTS[0],
    proofs: {},
  };
  if (!raw || typeof raw !== "object") return fallback;

  const candidate = raw as {
    activeMint?: unknown;
    proofs?: unknown;
  };
  const proofs: Record<string, StoredProof[]> = {};
  if (candidate.proofs && typeof candidate.proofs === "object") {
    for (const [mintUrl, value] of Object.entries(
      candidate.proofs as Record<string, unknown>,
    )) {
      if (!Array.isArray(value)) continue;
      proofs[canonicalMintUrl(mintUrl)] = value as StoredProof[];
    }
  }
  const activeMint =
    typeof candidate.activeMint === "string" && candidate.activeMint
      ? canonicalMintUrl(candidate.activeMint)
      : DEFAULT_MINTS[0];
  if (!proofs[activeMint]) proofs[activeMint] = [];
  return { activeMint, proofs };
}

async function loadState(): Promise<StoredWallet> {
  if (cachedState) return cachedState;
  const raw = await getSecret(WALLET_KEY);
  if (raw) {
    try {
      cachedState = normalizeStoredWallet(JSON.parse(raw));
      return cachedState;
    } catch (error) {
      console.warn("[cashu-wallet] failed to parse stored wallet", error);
    }
  }
  cachedState = normalizeStoredWallet(null);
  return cachedState;
}

async function persistState(state: StoredWallet): Promise<void> {
  cachedState = state;
  await setSecret(WALLET_KEY, JSON.stringify(state));
}

function mintHttpError(status: number, data: unknown): Error {
  if (data && typeof data === "object") {
    const body = data as { code?: unknown; detail?: unknown };
    const code = Number(body.code);
    if (Number.isFinite(code) && typeof body.detail === "string") {
      return new MintOperationError(code, body.detail);
    }
  }
  return new NetworkError(`Mint returned HTTP ${status}`);
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * cashu-ts request bodies can contain Amount instances and bigint amounts.
 * JSON.stringify cannot serialize bigint, and CapacitorHttp would choke on it
 * too. Amounts in this wallet are sats, well inside Number.MAX_SAFE_INTEGER.
 */
function normalizeJson(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(normalizeJson);
  if (value && typeof value === "object") {
    const maybeAmount = value as {
      toBigInt?: () => bigint;
      toJSON?: () => unknown;
    };
    if (typeof maybeAmount.toBigInt === "function") {
      return Number(maybeAmount.toBigInt());
    }
    if (typeof maybeAmount.toJSON === "function") {
      return normalizeJson(maybeAmount.toJSON());
    }
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = normalizeJson(entry);
    }
    return output;
  }
  return value;
}

/**
 * cashu-ts normally uses fetch. On native, fetch is still subject to WebView
 * CORS, so route every mint call through CapacitorHttp instead. We replicate
 * the library's URL joining rule (strip slashes, join with "/") so mints with
 * a path prefix such as /Bitcoin keep working.
 */
function makeRequestFn(mintUrl: string): RequestFn {
  return async <T,>(args: RequestOptions): Promise<T> => {
    const rawEndpoint = args.endpoint;
    // cashu-ts passes a full URL (mintUrl + path) in `endpoint`. Accept a
    // bare path too, so this stays correct if the library changes its join.
    const url = /^https?:\/\//i.test(rawEndpoint)
      ? rawEndpoint
      : `${mintUrl.replace(/\/+$/, "")}/${rawEndpoint.replace(/^\/+/, "")}`;
    const method = (args.method ?? (args.requestBody ? "POST" : "GET")).toUpperCase();
    const headers: Record<string, string> = { ...(args.headers ?? {}) };
    if (args.requestBody) headers["Content-Type"] = "application/json";
    const normalizedBody = args.requestBody
      ? normalizeJson(args.requestBody)
      : undefined;
    const body =
      normalizedBody !== undefined ? JSON.stringify(normalizedBody) : undefined;
    const timeout =
      args.requestTimeout && Number.isFinite(args.requestTimeout)
        ? args.requestTimeout
        : REQUEST_TIMEOUT_MS;

    if (isNative) {
      const response = await CapacitorHttp.request({
        url,
        method,
        headers,
        data: normalizedBody,
        connectTimeout: timeout,
        readTimeout: timeout,
      });
      const data =
        typeof response.data === "string" ? safeJson(response.data) : response.data;
      if (response.status >= 400) {
        throw mintHttpError(response.status, data);
      }
      return data as T;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(url, {
        method,
        headers,
        body,
        signal: controller.signal,
      });
      const text = await response.text();
      const data = text ? safeJson(text) : null;
      if (!response.ok) throw mintHttpError(response.status, data);
      return data as T;
    } catch (error) {
      if (error instanceof MintOperationError || error instanceof NetworkError) {
        throw error;
      }
      if ((error as { name?: string })?.name === "AbortError") {
        throw new NetworkError("Mint request timed out");
      }
      throw new NetworkError("Mint request failed", { cause: error });
    } finally {
      clearTimeout(timer);
    }
  };
}

async function getWallet(mintUrl: string): Promise<Wallet> {
  const key = canonicalMintUrl(mintUrl);
  let pending = walletCache.get(key);
  if (!pending) {
    pending = (async () => {
      const mint = new Mint(key, { customRequest: makeRequestFn(key) });
      const wallet = new Wallet(mint, {
        unit: UNIT,
        secretsPolicy: "random",
      });
      await wallet.loadMint();
      return wallet;
    })();
    walletCache.set(key, pending);
    pending.catch(() => walletCache.delete(key));
  }
  return pending;
}

async function proofsFor(mintUrl: string, state?: StoredWallet): Promise<StoredProof[]> {
  const walletState = state ?? (await loadState());
  return walletState.proofs[canonicalMintUrl(mintUrl)] ?? [];
}

async function setProofsFor(mintUrl: string, proofs: StoredProof[]): Promise<void> {
  const state = await loadState();
  state.proofs[canonicalMintUrl(mintUrl)] = proofs;
  await persistState(state);
}

async function addProofs(mintUrl: string, proofs: Proof[]): Promise<void> {
  const state = await loadState();
  const key = canonicalMintUrl(mintUrl);
  state.proofs[key] = [...(state.proofs[key] ?? []), ...toStoredProofs(proofs)];
  await persistState(state);
}

export async function getWalletSnapshot(): Promise<CashuWalletSnapshot> {
  const state = await loadState();
  const mints = Array.from(
    new Set([...DEFAULT_MINTS, ...Object.keys(state.proofs), state.activeMint]),
  );
  const balances: Record<string, number> = {};
  let totalSats = 0;
  for (const mint of mints) {
    const balance = sumProofs(state.proofs[mint] ?? []);
    balances[mint] = balance;
    totalSats += balance;
  }
  return {
    activeMint: state.activeMint,
    mints,
    balances,
    totalSats,
  };
}

export async function setActiveMint(mintUrl: string): Promise<void> {
  const state = await loadState();
  const key = canonicalMintUrl(mintUrl);
  state.activeMint = key;
  if (!state.proofs[key]) state.proofs[key] = [];
  await persistState(state);
}

export async function getBalance(mintUrl?: string): Promise<number> {
  const state = await loadState();
  const key = canonicalMintUrl(mintUrl ?? state.activeMint);
  return sumProofs(state.proofs[key] ?? []);
}

export async function createMintQuote(
  mintUrl: string,
  amountSats: number,
): Promise<MintQuoteInfo> {
  if (!Number.isFinite(amountSats) || amountSats <= 0) {
    throw new Error("Enter an amount greater than zero");
  }
  const key = canonicalMintUrl(mintUrl);
  const wallet = await getWallet(key);
  const quote = await wallet.createMintQuoteBolt11(Math.floor(amountSats));
  return {
    mintUrl: key,
    quoteId: quote.quote,
    invoice: quote.request,
    amountSats: amountOf(quote.amount),
    expiry: quote.expiry ?? null,
  };
}

export async function checkMintQuote(
  mintUrl: string,
  quoteId: string,
): Promise<MintQuoteStatus> {
  const wallet = await getWallet(mintUrl);
  const quote: MintQuoteBolt11Response = await wallet.checkMintQuoteBolt11(quoteId);
  return {
    state: quote.state,
    paid: quote.state === "PAID" || quote.state === "ISSUED",
    issued: quote.state === "ISSUED",
  };
}

export async function mintFromQuote(
  mintUrl: string,
  quoteId: string,
  amountSats: number,
): Promise<Proof[]> {
  const key = canonicalMintUrl(mintUrl);
  const wallet = await getWallet(key);
  const proofs = await wallet.mintProofsBolt11(Math.floor(amountSats), quoteId);
  await addProofs(key, proofs);
  return proofs;
}

/**
 * Select proofs and create a token for `amountSats`. The returned token can be
 * sent to a Routstr node. The wallet immediately persists the change ("keep")
 * proofs; if the token is never redeemed, call receiveToken(token) to reclaim
 * it.
 */
export async function sendFromWallet(
  mintUrl: string,
  amountSats: number,
): Promise<{ token: string; amountSats: number }> {
  const key = canonicalMintUrl(mintUrl);
  const state = await loadState();
  const available = sumProofs(state.proofs[key] ?? []);
  if (available < amountSats) {
    throw new Error(
      `Not enough balance at this mint: ${available} sats available, ${amountSats} needed`,
    );
  }

  const wallet = await getWallet(key);
  const result = await wallet.send(Math.floor(amountSats), state.proofs[key] ?? []);
  if (!result.send.length) {
    throw new Error("The mint could not build a token for that amount");
  }

  // Persist change before returning; the send proofs leave the wallet here.
  state.proofs[key] = toStoredProofs(result.keep);
  await persistState(state);

  return {
    token: getEncodedToken({ mint: key, proofs: result.send, unit: UNIT }),
    amountSats: sumProofs(toStoredProofs(result.send)),
  };
}

/**
 * Receive a token into the local wallet. Used for refunds and for reclaiming a
 * deposit token that the node did not redeem.
 */
export async function receiveToken(mintUrl: string, token: string): Promise<Proof[]> {
  const key = canonicalMintUrl(mintUrl);
  const wallet = await getWallet(key);
  const proofs = await wallet.receive(token);
  await addProofs(key, proofs);
  return proofs;
}

/** Read the mint URL from an encoded Cashu token without redeeming it. */
export function getTokenMint(token: string): string | null {
  try {
    const decoded = getDecodedToken(token, []);
    return decoded.mint ? canonicalMintUrl(decoded.mint) : null;
  } catch {
    return null;
  }
}

/** Receive a token at the mint named inside the token (e.g. a node refund). */
export async function receiveTokenAuto(token: string): Promise<Proof[]> {
  const mint = getTokenMint(token);
  if (!mint) throw new Error("Could not read the mint from this Cashu token");
  return receiveToken(mint, token);
}

async function fetchJson<T>(url: string, timeoutMs = 15_000): Promise<T> {
  const headers = { Accept: "application/json" };
  if (isNative) {
    const response = await CapacitorHttp.request({
      url,
      method: "GET",
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    const data =
      typeof response.data === "string" ? safeJson(response.data) : response.data;
    if (response.status >= 400) {
      throw new Error(`LNURL request failed (HTTP ${response.status})`);
    }
    return data as T;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { headers, signal: controller.signal });
    const text = await response.text();
    const data = text ? safeJson(text) : null;
    if (!response.ok) {
      throw new Error(`LNURL request failed (HTTP ${response.status})`);
    }
    return data as T;
  } catch (error) {
    if ((error as { name?: string })?.name === "AbortError") {
      throw new Error("LNURL request timed out");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function lnurlEndpoint(destination: string): string {
  const input = destination.trim().replace(/^lightning:/i, "");
  if (!input) throw new Error("Enter a Lightning address or LNURL");

  if (/^lnurl1/i.test(input)) {
    const encoded = input.toLowerCase() as `${string}1${string}`;
    const { prefix, words } = bech32.decode(encoded, 2000);
    if (prefix !== "lnurl") throw new Error("Invalid LNURL");
    const bytes = new Uint8Array(bech32.fromWords(words));
    return new TextDecoder().decode(bytes);
  }

  if (/^https?:\/\//i.test(input)) return input;

  if (input.includes("@")) {
    const [user, domain] = input.split("@");
    if (!user || !domain) throw new Error("Invalid Lightning address");
    return `https://${domain}/.well-known/lnurlp/${encodeURIComponent(user)}`;
  }

  throw new Error(
    "Enter a Lightning address (you@domain), LNURL, or LNURL endpoint",
  );
}

async function resolveLightningInvoice(
  destination: string,
  amountSats: number,
): Promise<string> {
  const endpoint = lnurlEndpoint(destination);
  const info = await fetchJson<{
    tag?: string;
    callback?: string;
    minSendable?: number;
    maxSendable?: number;
  }>(endpoint);

  if (info.tag !== "payRequest" || !info.callback) {
    throw new Error("This is not a Lightning pay endpoint");
  }

  const amountMsat = Math.round(amountSats * 1000);
  const min = Number(info.minSendable ?? 0);
  const max = Number(info.maxSendable ?? Number.MAX_SAFE_INTEGER);
  if (amountMsat < min || amountMsat > max) {
    throw new Error(
      `Amount must be between ${Math.ceil(min / 1000)} and ${Math.floor(
        max / 1000,
      )} sats`,
    );
  }

  const callback = new URL(info.callback);
  callback.searchParams.set("amount", String(amountMsat));
  const pay = await fetchJson<{
    pr?: string;
    status?: string;
    reason?: string;
  }>(callback.toString());

  if (!pay.pr) {
    throw new Error(pay.reason || "LNURL server did not return an invoice");
  }
  return pay.pr;
}

/**
 * Melt wallet ecash to a Lightning address/LNURL. The mint pays the invoice
 * and returns any unused fee reserve as change proofs, which are added back to
 * the wallet.
 */
export async function withdrawToLightning(params: {
  mintUrl: string;
  amountSats: number;
  destination: string;
}): Promise<LightningWithdrawalResult> {
  const amountSats = Math.floor(params.amountSats);
  if (!Number.isFinite(amountSats) || amountSats <= 0) {
    throw new Error("Enter an amount greater than zero");
  }

  const key = canonicalMintUrl(params.mintUrl);
  const state = await loadState();
  const proofs = state.proofs[key] ?? [];
  if (proofs.length === 0) {
    throw new Error("Your wallet has no balance at this mint");
  }

  const wallet = await getWallet(key);
  const invoice = await resolveLightningInvoice(params.destination, amountSats);
  const quote = await wallet.createMeltQuoteBolt11(invoice);
  const quoteAmount = amountOf(quote.amount);
  const feeReserve = amountOf(quote.fee_reserve);
  const required = quoteAmount + feeReserve;

  const sorted = [...proofs].sort(
    (a, b) => proofAmount(b) - proofAmount(a),
  );
  const selected: StoredProof[] = [];
  let total = 0;
  let inputFees = 0;
  for (const proof of sorted) {
    selected.push(proof);
    total += proofAmount(proof);
    inputFees = amountOf(wallet.getFeesForProofs(selected));
    if (total - inputFees >= required) break;
  }
  if (total - inputFees < required) {
    throw new Error(
      `Not enough balance: need ${
        required + inputFees
      } sats (amount + fees), wallet has ${total} sats`,
    );
  }

  const melt = await wallet.meltProofsBolt11(quote, selected);
  const meltState = melt.quote?.state ?? quote.state;
  if (meltState === "UNPAID") {
    throw new Error(
      "The mint did not pay the invoice. No proofs were spent; try again.",
    );
  }

  const selectedSecrets = new Set(selected.map((proof) => proof.secret));
  const remaining = proofs.filter(
    (proof) => !selectedSecrets.has(proof.secret),
  );
  const change = melt.change ?? [];
  state.proofs[key] = [...remaining, ...toStoredProofs(change)];
  await persistState(state);

  return {
    amountSats: quoteAmount,
    feeReserveSats: feeReserve,
    changeSats: sumProofs(toStoredProofs(change)),
    state: meltState,
    preimage: melt.quote?.payment_preimage ?? quote.payment_preimage ?? null,
  };
}

/** Clear the in-memory caches. Intended for tests and sign-out flows. */
export function resetWalletCache(): void {
  cachedState = null;
  walletCache.clear();
}
