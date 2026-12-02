/**
 * Minimal Routstr client for Pollerama.
 *
 * Routstr is an OpenAI-compatible inference network paid with Cashu. A node
 * accepts a Cashu token as a bearer key: the first authenticated call redeems
 * the token and creates a balance keyed by the token hash, and later calls
 * spend from that balance. /v1/wallet/topup adds funds; /v1/balance/refund
 * pays the remainder back as a Cashu token (or to a Lightning address).
 *
 * The token is bearer money. It is kept in the async secret store, not in the
 * normal AI config. Never log it.
 */

import { CapacitorHttp } from "@capacitor/core";
import { isNative } from "../utils/platform";
import { getSecret, removeSecret, setSecret } from "./secret-store";

export const DEFAULT_ROUTSTR_URL = "https://ai.redsh1ft.com";
export const ROUTSTR_CONFIG_KEY = "pollerama:routstr-config";
const ROUTSTR_TOKEN_KEY = "pollerama:routstr-token";
const REQUEST_TIMEOUT_MS = 30_000;

const DISCOVERY_RELAYS = [
  "wss://nos.lol",
  "wss://relay.damus.io",
  "wss://relay.primal.net",
  "wss://nostr.mom",
  "wss://relay.nostr.band",
] as const;

// Seed nodes keep discovery useful when relays are blocked or rate-limited.
const SEED_NODES = [
  DEFAULT_ROUTSTR_URL,
  "https://routstr1.purpleprometheus.com",
  "https://routstr.cypherpunk.today",
  "https://api.nonkycai.com",
  "https://app.chatstr.ai",
  "https://llm.satsandsports.cash",
  "https://api.obekt.com",
  "https://routstr.nostrnative.com",
] as const;

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const modelCache = new Map<string, { at: number; models: RoutstrModel[] }>();

export function normalizeNodeUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export interface RoutstrConfig {
  baseUrl: string;
}

export interface RoutstrInfo {
  name?: string;
  description?: string;
  version?: string;
  mints?: string[];
  npub?: string;
  http_url?: string;
  onion_url?: string;
}

export interface RoutstrModel {
  id: string;
  name?: string;
  context_length?: number;
  pricing?: {
    prompt?: number;
    completion?: number;
    request?: number;
    image_output?: number;
    max_cost?: number;
    [key: string]: unknown;
  };
  sats_pricing?: {
    prompt?: number;
    completion?: number;
    request?: number;
    image_output?: number;
    max_cost?: number;
    [key: string]: unknown;
  };
  architecture?: {
    modality?: string;
    output_modalities?: string[];
    [key: string]: unknown;
  };
  enabled?: boolean;
}

export interface RoutstrNode {
  baseUrl: string;
  info: RoutstrInfo;
  error?: string;
  latencyMs?: number;
}

export interface FreeModelListing {
  baseUrl: string;
  nodeName?: string;
  model: RoutstrModel;
}

export interface RoutstrBalance {
  /** Balance in millisatoshis, as returned by /v1/balance/info. */
  balance: number;
  /** Convenience conversion for display. */
  balanceSats: number;
  reserved?: number;
  currency?: string;
}

function toSats(msats: unknown): number {
  const value = Number(msats);
  // Keep fractional sats: the node tracks msat balances and a "0 sats" floor
  // hides real leftover value.
  return Number.isFinite(value) ? value / 1000 : 0;
}

export interface RoutstrDepositResult {
  nodeToken: string;
  balanceSats: number;
  creditedSats: number;
  changeToken?: string;
  changeAmount?: number;
  changeUnit?: string;
}

export interface RoutstrChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface RoutstrChatParams {
  baseUrl?: string;
  token?: string | null;
  model: string;
  messages: RoutstrChatMessage[];
  maxTokens?: number;
  temperature?: number;
}

export class RoutstrError extends Error {
  status: number;
  code?: string;

  constructor(message: string, status = 0, code?: string) {
    super(message);
    this.name = "RoutstrError";
    this.status = status;
    this.code = code;
  }
}

export function loadRoutstrConfig(): RoutstrConfig {
  try {
    const raw = localStorage.getItem(ROUTSTR_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<RoutstrConfig>;
      if (parsed.baseUrl && typeof parsed.baseUrl === "string") {
        return { baseUrl: parsed.baseUrl.replace(/\/+$/, "") };
      }
    }
  } catch (error) {
    console.warn("[routstr] failed to parse config", error);
  }
  return { baseUrl: DEFAULT_ROUTSTR_URL };
}

export function saveRoutstrConfig(patch: Partial<RoutstrConfig>): RoutstrConfig {
  const next: RoutstrConfig = {
    ...loadRoutstrConfig(),
    ...patch,
  };
  next.baseUrl = next.baseUrl.trim().replace(/\/+$/, "") || DEFAULT_ROUTSTR_URL;
  localStorage.setItem(ROUTSTR_CONFIG_KEY, JSON.stringify(next));
  return next;
}

export async function loadRoutstrToken(): Promise<string | null> {
  const token = await getSecret(ROUTSTR_TOKEN_KEY);
  return token && token.trim() ? token.trim() : null;
}

export async function saveRoutstrToken(token: string | null): Promise<void> {
  if (token && token.trim()) {
    await setSecret(ROUTSTR_TOKEN_KEY, token.trim());
    return;
  }
  await removeSecret(ROUTSTR_TOKEN_KEY);
}

function parseBody(body: unknown): unknown {
  if (typeof body !== "string") return body;
  const text = body.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function errorFromBody(status: number, body: unknown): RoutstrError {
  const parsed = parseBody(body) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object") {
    return new RoutstrError(`Routstr request failed (HTTP ${status})`, status);
  }

  const detail = parsed.detail as unknown;
  const detailObject =
    detail && typeof detail === "object" ? (detail as Record<string, unknown>) : null;
  const nested =
    detailObject?.error && typeof detailObject.error === "object"
      ? (detailObject.error as Record<string, unknown>)
      : undefined;
  const topError =
    parsed.error && typeof parsed.error === "object"
      ? (parsed.error as Record<string, unknown>)
      : undefined;
  const payload = nested ?? topError ?? detailObject;

  const code =
    payload && typeof payload.code === "string"
      ? payload.code
      : typeof parsed.code === "string"
        ? parsed.code
        : undefined;
  let message: string | undefined;
  if (payload && typeof payload.message === "string") {
    message = payload.message;
  } else if (typeof detail === "string") {
    message = detail;
  } else if (payload && typeof payload.reason === "string") {
    message = payload.reason;
  }

  const required = payload?.amount_required_msat ?? parsed.amount_required_msat;
  if (!message && typeof required === "number") {
    message = `This node needs ${required} msat to serve the request`;
  }

  return new RoutstrError(
    message || `Routstr request failed (HTTP ${status})`,
    status,
    code,
  );
}

interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

async function requestJson(
  url: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const method = (options.method ?? (options.body ? "POST" : "GET")).toUpperCase();
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;

  if (isNative) {
    const response = await CapacitorHttp.request({
      url,
      method,
      headers,
      data: options.body,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    });
    const body = parseBody(response.data);
    if (response.status >= 400) throw errorFromBody(response.status, body);
    return body;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const text = await response.text();
    const body = parseBody(text);
    if (!response.ok) throw errorFromBody(response.status, body);
    return body;
  } catch (error) {
    if (error instanceof RoutstrError) throw error;
    if ((error as { name?: string })?.name === "AbortError") {
      throw new RoutstrError("Routstr request timed out");
    }
    throw new RoutstrError(
      error instanceof Error ? error.message : "Could not reach the Routstr node",
    );
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

export async function getInfo(
  baseUrl?: string,
  timeoutMs = 15_000,
): Promise<RoutstrInfo> {
  const url = normalizeNodeUrl(baseUrl ?? loadRoutstrConfig().baseUrl);
  return (await requestJson(`${url}/v1/info`, { timeoutMs })) as RoutstrInfo;
}

export async function getModels(
  baseUrl?: string,
  options?: { force?: boolean; timeoutMs?: number },
): Promise<RoutstrModel[]> {
  const url = normalizeNodeUrl(baseUrl ?? loadRoutstrConfig().baseUrl);
  const cached = modelCache.get(url);
  if (
    !options?.force &&
    cached &&
    Date.now() - cached.at < MODEL_CACHE_TTL_MS
  ) {
    return cached.models;
  }
  const body = (await requestJson(`${url}/v1/models`, {
    timeoutMs: options?.timeoutMs ?? 20_000,
  })) as { data?: RoutstrModel[]; models?: RoutstrModel[] };
  const models = body.data ?? body.models ?? [];
  modelCache.set(url, { at: Date.now(), models });
  return models;
}

/**
 * A free chat model advertises zero token prices and no per-request/per-image
 * charge. Routstr still enforces a 1 msat minimum per request in practice.
 * Models with non-standard pricing shapes (no explicit prompt/completion) are
 * not treated as free just because the fields are missing.
 */
export function isFreeChatModel(model: RoutstrModel): boolean {
  const pricing = model.pricing;
  if (!pricing) return false;
  if (pricing.prompt === undefined || pricing.completion === undefined) {
    return false;
  }
  if (Number(pricing.prompt) !== 0 || Number(pricing.completion) !== 0) {
    return false;
  }
  if (Number(pricing.image_output ?? 0) > 0) return false;
  if (Number(pricing.request ?? 0) > 0) return false;

  const output = model.architecture?.output_modalities;
  if (Array.isArray(output)) {
    if (!output.includes("text")) return false;
    if (output.includes("audio") || output.includes("image")) return false;
  }
  const modality = model.architecture?.modality;
  if (typeof modality === "string" && modality.includes("->")) {
    const after = modality.split("->")[1] ?? "";
    if (!after.includes("text")) return false;
    if (after.includes("audio") || after.includes("image")) return false;
  }
  return true;
}

/** Effective minimum request charge for a model, in millisats. */
export function modelRequestMsat(model: RoutstrModel): number {
  const sats = Number(
    model.sats_pricing?.request ?? model.pricing?.request ?? 0,
  );
  return Math.max(1, Math.round(sats * 1000));
}

export interface ModelPricingSummary {
  inputUsdPer1M: number | null;
  outputUsdPer1M: number | null;
  inputSatsPer1M: number | null;
  outputSatsPer1M: number | null;
  requestMsat: number;
  free: boolean;
}

export function getModelPricingSummary(model: RoutstrModel): ModelPricingSummary {
  const usd = model.pricing;
  const sats = model.sats_pricing;
  return {
    inputUsdPer1M:
      typeof usd?.prompt === "number" ? usd.prompt * 1_000_000 : null,
    outputUsdPer1M:
      typeof usd?.completion === "number" ? usd.completion * 1_000_000 : null,
    inputSatsPer1M:
      typeof sats?.prompt === "number" ? sats.prompt * 1_000_000 : null,
    outputSatsPer1M:
      typeof sats?.completion === "number"
        ? sats.completion * 1_000_000
        : null,
    requestMsat: modelRequestMsat(model),
    free: isFreeChatModel(model),
  };
}

/** Rough cost for a translation-sized request. */
export function estimateModelCost(
  model: RoutstrModel,
  inputTokens = 600,
  outputTokens = 400,
): { usd: number | null; sats: number | null } {
  const usd = model.pricing;
  const sats = model.sats_pricing;
  const usdEstimate =
    typeof usd?.prompt === "number" && typeof usd?.completion === "number"
      ? inputTokens * usd.prompt +
        outputTokens * usd.completion +
        Number(usd.request ?? 0)
      : null;
  let satsEstimate: number | null =
    typeof sats?.prompt === "number" && typeof sats?.completion === "number"
      ? inputTokens * sats.prompt +
        outputTokens * sats.completion +
        Number(sats.request ?? 0)
      : null;
  if (satsEstimate !== null) {
    // The node enforces a minimum per request even when the tokens are free.
    satsEstimate = Math.max(satsEstimate, modelRequestMsat(model) / 1000);
  }
  return { usd: usdEstimate, sats: satsEstimate };
}

async function queryDiscoveryRelay(
  relay: string,
  urls: Set<string>,
): Promise<void> {
  if (typeof WebSocket === "undefined") return;
  await new Promise<void>((resolve) => {
    let socket: WebSocket | null = null;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      try {
        socket?.close();
      } catch {
        // ignore
      }
      resolve();
    };
    try {
      socket = new WebSocket(relay);
    } catch {
      return finish();
    }
    const timer = setTimeout(finish, 8_000);
    socket.onopen = () => {
      try {
        socket?.send(
          JSON.stringify([
            "REQ",
            `pollerama-ai-${Math.random().toString(36).slice(2)}`,
            { kinds: [38421], limit: 500 },
          ]),
        );
      } catch {
        finish();
      }
    };
    socket.onmessage = (message) => {
      try {
        const data = JSON.parse(String(message.data));
        if (data[0] === "EVENT" && data[2]?.kind === 38421) {
          for (const tag of data[2].tags ?? []) {
            if (
              tag[0] === "u" &&
              typeof tag[1] === "string" &&
              tag[1].startsWith("https://")
            ) {
              urls.add(normalizeNodeUrl(tag[1]));
            }
          }
        }
        if (data[0] === "EOSE") {
          clearTimeout(timer);
          finish();
        }
      } catch {
        // ignore malformed relay frames
      }
    };
    socket.onerror = () => {
      clearTimeout(timer);
      finish();
    };
  });
}

/** Discover public HTTPS Routstr nodes from Nostr plus the curated seeds. */
export async function discoverNodeUrls(): Promise<string[]> {
  const urls = new Set(SEED_NODES.map(normalizeNodeUrl));
  await Promise.all(
    DISCOVERY_RELAYS.map((relay) => queryDiscoveryRelay(relay, urls)),
  );
  return Array.from(urls);
}

/** Probe discovered nodes with /v1/info and return reachable ones first. */
export async function discoverNodes(): Promise<RoutstrNode[]> {
  const urls = await discoverNodeUrls();
  const nodes: RoutstrNode[] = [];
  let cursor = 0;

  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= urls.length) return;
      const baseUrl = urls[index];
      const started = Date.now();
      try {
        const info = await getInfo(baseUrl, 8_000);
        nodes.push({ baseUrl, info, latencyMs: Date.now() - started });
      } catch (error) {
        nodes.push({
          baseUrl,
          info: {},
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(6, urls.length) }, () => worker()),
  );

  return nodes.sort((a, b) => {
    if (!!a.error !== !!b.error) return a.error ? 1 : -1;
    const aName = a.info.name ?? a.baseUrl;
    const bName = b.info.name ?? b.baseUrl;
    return aName.localeCompare(bName);
  });
}

/** Scan nodes for zero-priced chat models. */
export async function findFreeModels(
  nodes: RoutstrNode[],
  onProgress?: (done: number, total: number) => void,
): Promise<FreeModelListing[]> {
  const reachable = nodes.filter((node) => !node.error);
  const listings: FreeModelListing[] = [];
  let cursor = 0;
  let done = 0;

  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= reachable.length) return;
      const node = reachable[index];
      try {
        const models = await getModels(node.baseUrl);
        for (const model of models) {
          if (isFreeChatModel(model)) {
            listings.push({
              baseUrl: node.baseUrl,
              nodeName: node.info.name,
              model,
            });
          }
        }
      } catch {
        // A dead node should not stop the scan.
      }
      done += 1;
      onProgress?.(done, reachable.length);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(4, reachable.length) }, () => worker()),
  );

  return listings.sort((a, b) => {
    const nodeCompare = (a.nodeName ?? a.baseUrl).localeCompare(
      b.nodeName ?? b.baseUrl,
    );
    return nodeCompare || a.model.id.localeCompare(b.model.id);
  });
}

export async function chat(params: RoutstrChatParams): Promise<string> {
  const baseUrl = (params.baseUrl ?? loadRoutstrConfig().baseUrl).replace(/\/+$/, "");
  const token = params.token ?? (await loadRoutstrToken());
  if (!token) {
    throw new RoutstrError("Add funds or paste a node key before using Routstr", 401);
  }
  if (!params.model) {
    throw new RoutstrError("Choose a Routstr model first", 400);
  }

  const body = (await requestJson(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: authHeaders(token),
    body: {
      model: params.model,
      messages: params.messages,
      max_tokens: params.maxTokens ?? 1024,
      temperature: params.temperature ?? 0.2,
      stream: false,
    },
    timeoutMs: 90_000,
  })) as {
    choices?: Array<{ message?: { content?: string | null } }>;
  };

  const content = body.choices?.[0]?.message?.content;
  if (!content) {
    throw new RoutstrError("The node returned an empty response");
  }
  return content;
}

export async function getBalance(
  baseUrl?: string,
  token?: string | null,
): Promise<RoutstrBalance> {
  const url = (baseUrl ?? loadRoutstrConfig().baseUrl).replace(/\/+$/, "");
  const key = token ?? (await loadRoutstrToken());
  if (!key) throw new RoutstrError("No Routstr key yet", 401);
  const raw = (await requestJson(`${url}/v1/balance/info`, {
    headers: authHeaders(key),
  })) as { balance?: number; reserved?: number; currency?: string };
  return {
    balance: Number(raw.balance ?? 0),
    balanceSats: toSats(raw.balance),
    reserved: raw.reserved,
    currency: raw.currency,
  };
}

/**
 * Deposit a Cashu token into the node.
 *
 * First deposit: the token itself becomes the node key. Routstr redeems it on
 * the first authenticated call and tracks a balance against the token hash.
 * Later deposits: /v1/wallet/topup credits the existing key and can swap
 * foreign-mint tokens into the node's trusted mint.
 */
export async function depositCashu(params: {
  baseUrl?: string;
  nodeToken?: string | null;
  cashuToken: string;
}): Promise<RoutstrDepositResult> {
  const baseUrl = (params.baseUrl ?? loadRoutstrConfig().baseUrl).replace(/\/+$/, "");
  const cashuToken = params.cashuToken.trim();
  if (!cashuToken) throw new RoutstrError("No Cashu token to deposit", 400);

  if (!params.nodeToken) {
    // Bootstrap: the first authenticated call redeems the token and creates
    // the bearer key. /v1/balance/info is cheap and idempotent for an existing
    // key. Its balance is in millisatoshis.
    const balance = (await requestJson(`${baseUrl}/v1/balance/info`, {
      headers: authHeaders(cashuToken),
    })) as { balance?: number };
    const balanceSats = toSats(balance.balance);
    return {
      nodeToken: cashuToken,
      balanceSats,
      creditedSats: balanceSats,
    };
  }

  const response = (await requestJson(`${baseUrl}/v1/balance/topup`, {
    method: "POST",
    headers: authHeaders(params.nodeToken),
    body: { cashu_token: cashuToken },
  })) as {
    msats?: number;
    change_token?: string;
    change_amount?: number;
    change_unit?: string;
  };
  const creditedSats = Number(response.msats ?? 0) / 1000;
  let balanceSats = creditedSats;
  try {
    const balance = await getBalance(baseUrl, params.nodeToken);
    balanceSats = balance.balanceSats;
  } catch {
    // The credit succeeded; a failed balance read is not fatal.
  }
  return {
    nodeToken: params.nodeToken,
    balanceSats,
    creditedSats,
    changeToken: response.change_token,
    changeAmount: response.change_amount,
    changeUnit: response.change_unit,
  };
}

export async function refundBalance(params?: {
  baseUrl?: string;
  nodeToken?: string | null;
  lightningAddress?: string;
}): Promise<{
  token?: string;
  sats?: string;
  status?: string;
  recipient?: string;
}> {
  const baseUrl = (params?.baseUrl ?? loadRoutstrConfig().baseUrl).replace(/\/+$/, "");
  const key = params?.nodeToken ?? (await loadRoutstrToken());
  if (!key) throw new RoutstrError("No Routstr key to refund", 401);
  const lightningAddress = params?.lightningAddress?.trim();
  return (await requestJson(`${baseUrl}/v1/balance/refund`, {
    method: "POST",
    headers: authHeaders(key),
    body: lightningAddress ? { lightning_address: lightningAddress } : {},
    timeoutMs: 90_000,
  })) as {
    token?: string;
    sats?: string;
    status?: string;
    recipient?: string;
  };
}

export function formatSats(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "—";
  return `${Math.round(value).toLocaleString()} sats`;
}
