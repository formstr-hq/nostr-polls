import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  MenuItem,
  Snackbar,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import ExpandMoreIcon from "@mui/icons-material/ExpandMore";
import { QRCodeSVG } from "qrcode.react";
import { copyToClipboard } from "../../utils/common";
import { useAppContext } from "../../hooks/useAppContext";
import {
  DEFAULT_MINTS,
  canonicalMintUrl,
  checkMintQuote,
  createMintQuote,
  getTokenMint,
  getWalletSnapshot,
  mintFromQuote,
  receiveToken,
  sendFromWallet,
  setActiveMint,
  withdrawToLightning,
  type CashuWalletSnapshot,
  type MintQuoteInfo,
} from "../../services/cashu-wallet";
import {
  DEFAULT_ROUTSTR_URL,
  depositCashu,
  discoverNodes,
  estimateModelCost,
  findFreeModels,
  formatSats,
  getBalance,
  getInfo,
  getModelPricingSummary,
  getModels,
  isFreeChatModel,
  loadRoutstrConfig,
  loadRoutstrToken,
  modelRequestMsat,
  normalizeNodeUrl,
  refundBalance,
  saveRoutstrConfig,
  saveRoutstrToken,
  type FreeModelListing,
  type RoutstrInfo,
  type RoutstrModel,
  type RoutstrNode,
} from "../../services/routstr";

const MODEL_KEY = "pollerama:ai-model:routstr";
const PENDING_MINT_QUOTE_KEY = "pollerama:cashu-pending-mint-quote";
const CUSTOM_MINT = "__custom__";
const NODE_CACHE_TTL_MS = 5 * 60 * 1000;

let nodeDiscoveryCache: { at: number; nodes: RoutstrNode[] } | null = null;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isTextModel(model: RoutstrModel): boolean {
  const output = model.architecture?.output_modalities;
  if (Array.isArray(output)) return output.includes("text");
  const modality = model.architecture?.modality;
  if (typeof modality === "string") return modality.includes("text");
  return true;
}

function formatUsdPer1M(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

function formatSatsPer1M(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "0 sats";
  if (value < 1) return `${value.toFixed(2)} sats`;
  return `${Math.round(value).toLocaleString()} sats`;
}

function formatSatsPerParagraph(value: number | null): string {
  if (value === null) return "—";
  if (value <= 0.0011) return "1 msat";
  if (value < 0.01) return "<0.01 sats";
  if (value < 1) return `${value.toFixed(2)} sats`;
  return `${value.toFixed(1)} sats`;
}

function formatUsdPerParagraph(value: number | null): string {
  if (value === null) return "—";
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(5)}`;
  return `$${value.toFixed(4)}`;
}

function formatSatsAmount(value: number | null): string {
  if (value === null) return "—";
  if (value < 0.01) return `${value.toFixed(3)} sats`;
  if (value < 1) return `${value.toFixed(2)} sats`;
  return `${value.toFixed(1)} sats`;
}

function formatSatsPrecise(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (value === 0) return "0 sats";
  if (value < 0.001) return `${Math.round(value * 1000)} msat`;
  const text = value.toFixed(3).replace(/\.?0+$/, "");
  return `${text} sats`;
}

function pickDefaultModel(models: RoutstrModel[]): string {
  const textModels = models.filter(isTextModel);
  const preferred = [
    "glm-5.3-flash",
    "minimax-m3.1-flash",
    "mimo-v2.6-flash",
    "deepseek-v4.1-flash",
    "free",
  ];
  for (const id of preferred) {
    if (textModels.some((model) => model.id === id)) return id;
  }
  return textModels.find((model) => model.enabled !== false)?.id ?? "";
}

function SettingsCard({
  step,
  title,
  summary,
  children,
  defaultExpanded = false,
}: {
  step: string;
  title: string;
  summary: ReactNode;
  children: ReactNode;
  defaultExpanded?: boolean;
}) {
  return (
    <Accordion
      defaultExpanded={defaultExpanded}
      disableGutters
      sx={{
        mt: 2,
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 2,
        overflow: "hidden",
        "&:before": { display: "none" },
      }}
    >
      <AccordionSummary expandIcon={<ExpandMoreIcon />}>
        <Box sx={{ minWidth: 0 }}>
          <Typography variant="subtitle1" fontWeight={600}>
            {step}. {title}
          </Typography>
          <Typography variant="caption" color="text.secondary" display="block">
            {summary}
          </Typography>
        </Box>
      </AccordionSummary>
      <AccordionDetails sx={{ pt: 0 }}>{children}</AccordionDetails>
    </Accordion>
  );
}

export function RoutstrSettings() {
  const { aiSettings, setAISettings } = useAppContext();

  const [baseUrl, setBaseUrl] = useState(() => loadRoutstrConfig().baseUrl);
  const [nodeInfo, setNodeInfo] = useState<RoutstrInfo | null>(null);
  const [models, setModels] = useState<RoutstrModel[]>([]);
  const [model, setModel] = useState(
    () => localStorage.getItem(MODEL_KEY) || aiSettings.model || "",
  );
  const [nodeToken, setNodeToken] = useState<string | null>(null);
  const [nodeBalance, setNodeBalance] = useState<number | null>(null);

  const [nodes, setNodes] = useState<RoutstrNode[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [scanningFree, setScanningFree] = useState(false);
  const discoveryStarted = useRef(false);
  const [freeProgress, setFreeProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [freeListings, setFreeListings] = useState<FreeModelListing[]>([]);

  const [wallet, setWallet] = useState<CashuWalletSnapshot | null>(null);
  const [selectedMint, setSelectedMint] = useState<string>(DEFAULT_MINTS[0]);
  const [customMint, setCustomMint] = useState("");
  const [lightningAddress, setLightningAddress] = useState(
    () => localStorage.getItem("pollerama:routstr-lightning-address") || "",
  );
  const [walletLightningAddress, setWalletLightningAddress] = useState(
    () => localStorage.getItem("pollerama:cashu-lightning-address") || "",
  );
  const [walletWithdrawAmount, setWalletWithdrawAmount] = useState("1");

  const [fundAmount, setFundAmount] = useState("1");
  const [quote, setQuote] = useState<MintQuoteInfo | null>(() => {
    // A Lightning wallet usually backgrounds the browser. The tab can be
    // discarded and reloaded while the user pays, so the quote must survive
    // the page lifecycle; otherwise the paid invoice is never minted.
    try {
      const raw = localStorage.getItem(PENDING_MINT_QUOTE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as MintQuoteInfo;
      if (
        parsed &&
        typeof parsed.mintUrl === "string" &&
        typeof parsed.quoteId === "string" &&
        typeof parsed.invoice === "string" &&
        typeof parsed.amountSats === "number"
      ) {
        return parsed;
      }
    } catch {
      // Ignore corrupt storage and start fresh.
    }
    return null;
  });
  const [quoteStatus, setQuoteStatus] = useState<string | null>(null);
  const [lastCredit, setLastCredit] = useState<{
    sats: number;
    balance: number;
  } | null>(null);
  const [depositAmount, setDepositAmount] = useState("1");

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const mintOptions = useMemo(() => {
    const fromWallet = wallet?.mints ?? [];
    return Array.from(new Set([...DEFAULT_MINTS, ...fromWallet]));
  }, [wallet]);

  const effectiveMint =
    selectedMint === CUSTOM_MINT
      ? canonicalMintUrl(customMint)
      : canonicalMintUrl(selectedMint);

  const walletBalance = effectiveMint
    ? (wallet?.balances[effectiveMint] ?? 0)
    : 0;

  const selectedMintHost = useMemo(() => {
    try {
      return new URL(effectiveMint).hostname;
    } catch {
      return effectiveMint;
    }
  }, [effectiveMint]);

  const acceptedMints = useMemo(
    () => (nodeInfo?.mints ?? []).map(canonicalMintUrl),
    [nodeInfo],
  );
  const mintAccepted = effectiveMint
    ? acceptedMints.includes(effectiveMint)
    : false;

  const refreshWallet = useCallback(async () => {
    const snapshot = await getWalletSnapshot();
    setWallet(snapshot);
    return snapshot;
  }, []);

  const refreshNodeBalance = useCallback(
    async (url = baseUrl, token = nodeToken) => {
      if (!token) {
        setNodeBalance(null);
        return;
      }
      try {
        const balance = await getBalance(url, token);
        setNodeBalance(balance.balanceSats);
      } catch (err) {
        setNodeBalance(null);
        setError(errorMessage(err));
      }
    },
    [baseUrl, nodeToken],
  );

  const loadNode = useCallback(
    async (url: string) => {
      setBusy("node");
      setError(null);
      try {
        const [info, list] = await Promise.all([getInfo(url), getModels(url)]);
        setNodeInfo(info);
        setModels(list);
        setModel((current) => {
          if (current && list.some((entry) => entry.id === current)) return current;
          return pickDefaultModel(list);
        });
        setNotice(
          `Connected to ${info.name ?? "Routstr node"} (${list.length} models)`,
        );
      } catch (err) {
        setNodeInfo(null);
        setModels([]);
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [],
  );

  // Initial load: token, wallet, then node.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const config = loadRoutstrConfig();
      const token = await loadRoutstrToken();
      if (!cancelled) {
        setBaseUrl(config.baseUrl);
        setNodeToken(token);
      }
      if (token && !cancelled) {
        try {
          const balance = await getBalance(config.baseUrl, token);
          if (!cancelled) setNodeBalance(balance.balanceSats);
        } catch {
          // A dead key is not fatal; the wallet can create a new one.
        }
      }
      const snapshot = await getWalletSnapshot();
      if (!cancelled) {
        setWallet(snapshot);
        setSelectedMint(snapshot.activeMint || DEFAULT_MINTS[0]);
      }
      if (!cancelled) await loadNode(config.baseUrl);
    })();
    return () => {
      cancelled = true;
    };
  }, [loadNode]);

  // Keep the app-wide model in sync so translation works without an extra
  // "save" click, including on desktop.
  useEffect(() => {
    if (!model) return;
    const currentIsValid = models.some((entry) => entry.id === aiSettings.model);
    if (aiSettings.model === model && currentIsValid) return;
    if (!aiSettings.model || !currentIsValid) {
      setAISettings({ model });
      localStorage.setItem("ai-settings", JSON.stringify({ model }));
      localStorage.setItem(MODEL_KEY, model);
    }
  }, [model, models, aiSettings.model, setAISettings]);

  // Keep the pending invoice across reloads / discarded mobile tabs.
  useEffect(() => {
    try {
      if (quote) {
        localStorage.setItem(PENDING_MINT_QUOTE_KEY, JSON.stringify(quote));
        setFundAmount(String(quote.amountSats));
      } else {
        localStorage.removeItem(PENDING_MINT_QUOTE_KEY);
      }
    } catch {
      // Storage can be unavailable in private modes; polling still works.
    }
  }, [quote]);

  // Poll a mint quote until it is paid, then mint the proofs. Also check
  // immediately when the tab regains focus/visibility, which is what happens
  // when the user comes back from a Lightning wallet.
  useEffect(() => {
    if (!quote) return;
    const activeQuote = quote;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let minting = false;
    let checking = false;

    const schedule = (ms: number) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(poll, ms);
    };

    async function poll() {
      if (cancelled || checking) return;
      checking = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      try {
        const status = await checkMintQuote(activeQuote.mintUrl, activeQuote.quoteId);
        if (cancelled) return;
        if (status.issued) {
          setQuoteStatus("This quote was already issued.");
          setQuote(null);
          return;
        }
        if (status.paid) {
          if (minting) return;
          minting = true;
          setQuoteStatus("Paid — minting ecash…");
          try {
            const minted = activeQuote.amountSats;
            await mintFromQuote(activeQuote.mintUrl, activeQuote.quoteId, minted);
            if (cancelled) return;
            setQuoteStatus(`Minted ${minted} sats`);
            setNotice(`Added ${minted} sats to your wallet`);
            // The proofs are stored by mintFromQuote. Clear the pending quote
            // before refreshing the display so a failed refresh cannot cause a
            // second mint attempt.
            setQuote(null);
            let nextBalance = walletBalance + minted;
            try {
              const snapshot = await refreshWallet();
              nextBalance =
                snapshot.balances[canonicalMintUrl(activeQuote.mintUrl)] ??
                snapshot.totalSats;
            } catch {
              // The wallet reloads from storage next time this screen mounts.
            }
            setLastCredit({ sats: minted, balance: nextBalance });
          } catch (err) {
            if (!cancelled) {
              setQuoteStatus(`Mint failed: ${errorMessage(err)}`);
              schedule(6000);
            }
          } finally {
            minting = false;
          }
          return;
        }
        // Give a paid-but-unconfirmed invoice a grace period after the mint's
        // advertised expiry before discarding it.
        if (activeQuote.expiry && Date.now() > activeQuote.expiry * 1000 + 10 * 60 * 1000) {
          setQuoteStatus("This invoice expired. Create a new one.");
          setQuote(null);
          return;
        }
        setQuoteStatus("Waiting for payment…");
        schedule(3000);
      } catch (err) {
        if (cancelled) return;
        setQuoteStatus(`Could not check quote: ${errorMessage(err)}`);
        schedule(5000);
      } finally {
        checking = false;
      }
    }

    const checkNow = () => {
      if (cancelled) return;
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void poll();
    };

    void poll();
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", checkNow);
      window.addEventListener("focus", checkNow);
    }
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", checkNow);
        window.removeEventListener("focus", checkNow);
      }
    };
  }, [quote, refreshWallet]);

  const handleSaveNode = async () => {
    const previousUrl = loadRoutstrConfig().baseUrl.replace(/\/+$/, "");
    const config = saveRoutstrConfig({ baseUrl });
    setBaseUrl(config.baseUrl);
    if (previousUrl !== config.baseUrl) {
      // A node key is specific to the node that issued it. Do not carry it
      // across nodes; withdraw the old balance first if it matters.
      await saveRoutstrToken(null);
      setNodeToken(null);
      setNodeBalance(null);
      setNotice("Node changed — deposit again to create a key on this node.");
    }
    await loadNode(config.baseUrl);
    if (nodeToken && previousUrl === config.baseUrl) {
      await refreshNodeBalance(config.baseUrl, nodeToken);
    }
  };

  const handleSaveModel = () => {
    if (!model) return;
    setAISettings({ model });
    localStorage.setItem("ai-settings", JSON.stringify({ model }));
    localStorage.setItem(MODEL_KEY, model);
    setNotice(`Model saved: ${model}`);
  };

  const handleMintSelect = async (value: string) => {
    setSelectedMint(value);
    setQuote(null);
    setQuoteStatus(null);
    if (value !== CUSTOM_MINT) {
      try {
        await setActiveMint(value);
      } catch (err) {
        setError(errorMessage(err));
      }
    }
  };

  const handleUseCustomMint = async () => {
    if (!customMint.trim()) {
      setError("Enter a mint URL");
      return;
    }
    const canonical = canonicalMintUrl(customMint);
    setSelectedMint(canonical);
    setCustomMint("");
    try {
      await setActiveMint(canonical);
      const snapshot = await refreshWallet();
      if (!snapshot.mints.includes(canonical)) {
        setWallet({ ...snapshot, mints: [...snapshot.mints, canonical] });
      }
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const handleCreateQuote = async () => {
    setError(null);
    setNotice(null);
    const amount = Math.floor(Number(fundAmount));
    if (!effectiveMint) {
      setError("Choose a mint first");
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("Enter an amount greater than zero");
      return;
    }
    setBusy("quote");
    setQuote(null);
    setQuoteStatus(null);
    setLastCredit(null);
    try {
      const next = await createMintQuote(effectiveMint, amount);
      setQuote(next);
      setQuoteStatus("Waiting for payment…");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCopyInvoice = async () => {
    if (!quote) return;
    await copyToClipboard(quote.invoice);
    setCopied(true);
  };

  const handleDeposit = async () => {
    setError(null);
    setNotice(null);
    const amount = Math.floor(Number(depositAmount));
    if (!nodeInfo) {
      setError("Connect to a node first");
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("Enter a deposit amount greater than zero");
      return;
    }
    if (amount > walletBalance) {
      setError(`Not enough wallet balance at this mint (${walletBalance} sats)`);
      return;
    }
    if (!nodeToken && !mintAccepted) {
      setError(
        "The first deposit must use a mint this node accepts. Pick one of the node's mints (shown above), or add a small amount there first.",
      );
      return;
    }

    setBusy("deposit");
    let sentToken: string | null = null;
    try {
      const sent = await sendFromWallet(effectiveMint, amount);
      sentToken = sent.token;
      const result = await depositCashu({
        baseUrl,
        nodeToken,
        cashuToken: sent.token,
      });
      if (!nodeToken) {
        setNodeToken(result.nodeToken);
        await saveRoutstrToken(result.nodeToken);
      }
      setNodeBalance(result.balanceSats);
      if (result.changeToken) {
        try {
          const changeMint =
            getTokenMint(result.changeToken) ?? acceptedMints[0] ?? effectiveMint;
          await receiveToken(changeMint, result.changeToken);
        } catch {
          // Change is best-effort; the deposit itself succeeded.
        }
      }
      await refreshWallet();
      setNotice(
        `Deposited ${formatSatsPrecise(result.creditedSats)} to the node`,
      );
    } catch (err) {
      // Reclaim the token if the node did not redeem it. If it did, receive
      // fails and the credit is on the node; Check balance will show it.
      if (sentToken) {
        try {
          await receiveToken(effectiveMint, sentToken);
          await refreshWallet();
        } catch {
          // Already redeemed or otherwise unavailable.
        }
      }
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleWithdraw = async (method: "cashu" | "lightning" = "cashu") => {
    if (!nodeToken) return;
    if (method === "lightning" && !lightningAddress.trim()) {
      setError("Enter a Lightning address or LNURL first");
      return;
    }
    setError(null);
    setNotice(null);
    setBusy(method === "lightning" ? "withdraw-lightning" : "withdraw");
    try {
      const result = await refundBalance({
        baseUrl,
        nodeToken,
        lightningAddress:
          method === "lightning" ? lightningAddress.trim() : undefined,
      });
      if (method === "cashu") {
        if (!result.token) {
          throw new Error("The node did not return a Cashu token");
        }
        const refundMint =
          getTokenMint(result.token) ?? acceptedMints[0] ?? effectiveMint;
        await receiveToken(refundMint, result.token);
        await refreshWallet();
        setNodeBalance(0);
        setNotice(
          result.sats
            ? `Withdrew ${formatSatsPrecise(
                Number(result.sats),
              )} to your Cashu wallet`
            : "Withdrew the node balance to your Cashu wallet",
        );
      } else {
        localStorage.setItem(
          "pollerama:routstr-lightning-address",
          lightningAddress.trim(),
        );
        setNodeBalance(0);
        const gross = result.sats
          ? formatSatsPrecise(Number(result.sats))
          : "the remaining balance";
        const recipient = result.recipient ?? lightningAddress.trim();
        if (result.status && result.status !== "paid") {
          setNotice(
            `Lightning withdrawal ${result.status} for ${recipient} (${gross} gross)`,
          );
        } else {
          setNotice(
            `Lightning withdrawal sent to ${recipient} (${gross} gross; routing/mint fees may apply)`,
          );
        }
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleWalletWithdraw = async () => {
    if (!walletLightningAddress.trim()) {
      setError("Enter a Lightning address or LNURL for the wallet withdrawal");
      return;
    }
    if (!effectiveMint) {
      setError("Choose a mint first");
      return;
    }
    const amount = Math.floor(Number(walletWithdrawAmount));
    if (!Number.isFinite(amount) || amount <= 0) {
      setError("Enter an amount greater than zero");
      return;
    }
    if (amount > walletBalance) {
      setError(
        `Wallet has ${formatSats(walletBalance)}; cannot withdraw ${formatSats(
          amount,
        )}`,
      );
      return;
    }

    setError(null);
    setNotice(null);
    setBusy("wallet-withdraw");
    try {
      const result = await withdrawToLightning({
        mintUrl: effectiveMint,
        amountSats: amount,
        destination: walletLightningAddress.trim(),
      });
      localStorage.setItem(
        "pollerama:cashu-lightning-address",
        walletLightningAddress.trim(),
      );
      await refreshWallet();
      if (result.state === "PAID") {
        setNotice(
          `Sent ${formatSatsPrecise(
            result.amountSats,
          )} to ${walletLightningAddress.trim()} (mint fee reserve ${formatSatsPrecise(
            result.feeReserveSats,
          )}, change returned ${formatSatsPrecise(result.changeSats)})`,
        );
      } else {
        setNotice(
          `Lightning payment ${result.state} for ${formatSatsPrecise(
            result.amountSats,
          )}. Check the wallet balance shortly.`,
        );
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const handleCheckBalance = async () => {
    setError(null);
    await refreshNodeBalance();
  };

  const handleForgetKey = async () => {
    await saveRoutstrToken(null);
    setNodeToken(null);
    setNodeBalance(null);
    setNotice("Node key cleared. Deposit again to create a new one.");
  };

  const handleDiscover = async (force = false) => {
    if (
      !force &&
      nodeDiscoveryCache &&
      Date.now() - nodeDiscoveryCache.at < NODE_CACHE_TTL_MS
    ) {
      setNodes(nodeDiscoveryCache.nodes);
      const reachable = nodeDiscoveryCache.nodes.filter(
        (node) => !node.error,
      ).length;
      setNotice(
        `Discovered ${reachable} reachable node${
          reachable === 1 ? "" : "s"
        } (cached)`,
      );
      return;
    }
    setDiscovering(true);
    setError(null);
    try {
      const found = await discoverNodes();
      nodeDiscoveryCache = { at: Date.now(), nodes: found };
      setNodes(found);
      const reachable = found.filter((node) => !node.error).length;
      setNotice(
        `Discovered ${reachable} reachable node${
          reachable === 1 ? "" : "s"
        } (${found.length} total)`,
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setDiscovering(false);
    }
  };

  // Make discovery visible immediately instead of hiding it behind a button.
  useEffect(() => {
    if (discoveryStarted.current) return;
    discoveryStarted.current = true;
    void handleDiscover(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleScanFree = async () => {
    setScanningFree(true);
    setError(null);
    setFreeListings([]);
    setFreeProgress(null);
    try {
      const scanNodes: RoutstrNode[] =
        nodes.length > 0
          ? nodes
          : [{ baseUrl, info: nodeInfo ?? {} }];
      const found = await findFreeModels(scanNodes, (done, total) =>
        setFreeProgress({ done, total }),
      );
      setFreeListings(found);
      setNotice(
        found.length
          ? `Found ${found.length} free model listing${found.length === 1 ? "" : "s"}`
          : "No free chat models found on the scanned nodes",
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setScanningFree(false);
      setFreeProgress(null);
    }
  };

  const handleSelectNode = async (node: RoutstrNode) => {
    if (node.error) {
      setError(`${node.baseUrl}: ${node.error}`);
      return;
    }
    const nextUrl = normalizeNodeUrl(node.baseUrl);
    const currentUrl = normalizeNodeUrl(baseUrl);
    if (nextUrl === currentUrl) return;
    setBaseUrl(nextUrl);
    saveRoutstrConfig({ baseUrl: nextUrl });
    // A node key belongs to the node that issued it.
    await saveRoutstrToken(null);
    setNodeToken(null);
    setNodeBalance(null);
    await loadNode(nextUrl);
    setNotice(
      `Selected ${node.info.name ?? nextUrl}. Deposit again to create a key on this node.`,
    );
  };

  const handleUseFreeModel = async (listing: FreeModelListing) => {
    const node =
      nodes.find(
        (entry) =>
          normalizeNodeUrl(entry.baseUrl) === normalizeNodeUrl(listing.baseUrl),
      ) ?? {
        baseUrl: listing.baseUrl,
        info: {},
      };
    await handleSelectNode(node);
    setModel(listing.model.id);
    setFundAmount("1");
    setDepositAmount("1");
    setNotice(
      `${listing.model.id} is free. Routstr still charges the 1 msat minimum per request; 1 sat covers ~1,000 requests.`,
    );
  };

  const modelOptions = useMemo(
    () =>
      models
        .filter(isTextModel)
        .map((entry) => entry.id)
        .sort((a, b) => a.localeCompare(b)),
    [models],
  );

  const freeModelIds = useMemo(
    () => new Set(models.filter(isFreeChatModel).map((entry) => entry.id)),
    [models],
  );

  const selectedModel = useMemo(
    () => models.find((entry) => entry.id === model) ?? null,
    [models, model],
  );

  const selectedPricing = useMemo(
    () => (selectedModel ? getModelPricingSummary(selectedModel) : null),
    [selectedModel],
  );

  // Lay-user metric: about one paragraph in, one paragraph out.
  const paragraphEstimate = useMemo(
    () => (selectedModel ? estimateModelCost(selectedModel, 150, 200) : null),
    [selectedModel],
  );

  const pricingById = useMemo(() => {
    const map = new Map<
      string,
      {
        pricing: ReturnType<typeof getModelPricingSummary>;
        paragraph: ReturnType<typeof estimateModelCost>;
      }
    >();
    for (const entry of models) {
      map.set(entry.id, {
        pricing: getModelPricingSummary(entry),
        paragraph: estimateModelCost(entry, 150, 200),
      });
    }
    return map;
  }, [models]);

  return (
    <Box>
      {/* 1. Node */}
      <SettingsCard
        step="1"
        title="Node"
        summary={
          nodeInfo
            ? `${nodeInfo.name ?? "Node"}${
                nodeInfo.version ? ` · v${nodeInfo.version}` : ""
              }`
            : "Choose where requests are served"
        }
      >
        <TextField
          label="Selected node URL"
          fullWidth
          value={baseUrl}
          onChange={(event) => setBaseUrl(event.target.value)}
          placeholder={DEFAULT_ROUTSTR_URL}
          helperText="Selected node. Pick another from the discovered list below, or paste a node URL."
          sx={{ mt: 1 }}
        />
        <Box display="flex" gap={1} alignItems="center" mt={1}>
          <Button
            variant="outlined"
            onClick={handleSaveNode}
            disabled={busy === "node"}
          >
            {busy === "node" ? "Connecting…" : "Save & Load"}
          </Button>
          {busy === "node" && <CircularProgress size={18} />}
        </Box>

        {acceptedMints.length > 0 && (
          <Box mt={1.5}>
            <Typography variant="caption" color="text.secondary" display="block">
              Mints this node accepts directly
            </Typography>
            <Stack
              direction="row"
              spacing={0.5}
              flexWrap="wrap"
              useFlexGap
              mt={0.5}
            >
              {acceptedMints.map((mint) => (
                <Chip key={mint} size="small" label={mint} />
              ))}
            </Stack>
          </Box>
        )}

        <Accordion
          disableGutters
          elevation={0}
          defaultExpanded
          sx={{
            mt: 1.5,
            bgcolor: "transparent",
            "&:before": { display: "none" },
          }}
        >
          <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ px: 0 }}>
            <Typography variant="body2">
              {discovering
                ? "Discovering nodes…"
                : `Change node · ${nodes.filter((node) => !node.error).length} discovered`}
            </Typography>
          </AccordionSummary>
          <AccordionDetails sx={{ px: 0 }}>
            <Box display="flex" gap={1} flexWrap="wrap" alignItems="center">
              <Button
                variant="outlined"
                onClick={() => void handleDiscover(true)}
                disabled={discovering}
              >
                {discovering
                  ? "Discovering…"
                  : nodes.length > 0
                  ? "Refresh nodes"
                  : "Discover nodes"}
              </Button>
              {nodes.length > 0 && (
                <Typography variant="caption" color="text.secondary">
                  {nodes.filter((node) => !node.error).length} reachable
                </Typography>
              )}
            </Box>

            {nodes.length > 0 && (
              <Box
                mt={1}
                sx={{
                  maxHeight: 260,
                  overflowY: "auto",
                  border: "1px solid",
                  borderColor: "divider",
                  borderRadius: 1,
                }}
              >
                {nodes.filter((node) => !node.error).length === 0 ? (
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{ p: 1.5 }}
                  >
                    No nodes responded. Press “Refresh nodes” to try again.
                  </Typography>
                ) : (
                  nodes
                    .filter((node) => !node.error)
                    .map((node) => {
                      const selected =
                        normalizeNodeUrl(node.baseUrl) ===
                        normalizeNodeUrl(baseUrl);
                      return (
                        <Box
                          key={node.baseUrl}
                          display="flex"
                          alignItems="center"
                          gap={1}
                          px={1.5}
                          py={1}
                          sx={{
                            borderBottom: "1px solid",
                            borderColor: "divider",
                            "&:last-of-type": { borderBottom: 0 },
                          }}
                        >
                          <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                            <Typography variant="body2" noWrap>
                              {node.info.name ?? node.baseUrl}
                            </Typography>
                            <Typography
                              variant="caption"
                              color="text.secondary"
                              display="block"
                              noWrap
                            >
                              {node.baseUrl}
                              {node.info.version
                                ? ` · v${node.info.version}`
                                : ""}
                              {node.info.mints?.length
                                ? ` · ${node.info.mints.length} mints`
                                : ""}
                            </Typography>
                          </Box>
                          {selected ? (
                            <Chip size="small" color="primary" label="current" />
                          ) : (
                            <Button
                              size="small"
                              onClick={() => void handleSelectNode(node)}
                            >
                              Use
                            </Button>
                          )}
                        </Box>
                      );
                    })
                )}
              </Box>
            )}
          </AccordionDetails>
        </Accordion>
      </SettingsCard>

      {/* 2. Model */}
      <SettingsCard
        step="2"
        title="Model & cost"
        summary={
          model
            ? `${model}${
                paragraphEstimate
                  ? ` · ${formatSatsPerParagraph(paragraphEstimate.sats)}/para`
                  : ""
              }`
            : "Choose what runs translation and summaries"
        }
      >

        {busy === "node" ? (
          <Box display="flex" alignItems="center" gap={1} mt={2}>
            <CircularProgress size={18} />
            <Typography variant="body2">Loading models…</Typography>
          </Box>
        ) : modelOptions.length > 0 ? (
          <>
            <Autocomplete
              options={modelOptions}
              value={model || null}
              onChange={(_, value) => setModel(value ?? "")}
              renderOption={(props, option) => {
                const price = pricingById.get(option);
                return (
                  <li {...props} key={option}>
                    <Box
                      display="flex"
                      alignItems="center"
                      gap={1}
                      sx={{ width: "100%" }}
                    >
                      <Box sx={{ flexGrow: 1, minWidth: 0 }}>
                        <Typography variant="body2" noWrap>
                          {option}
                        </Typography>
                        <Typography
                          variant="caption"
                          color="text.secondary"
                          display="block"
                        >
                          {price?.pricing.free
                            ? "Free · 1 msat min"
                            : price
                            ? `${formatSatsPerParagraph(
                                price.paragraph.sats,
                              )}/para · ${formatUsdPer1M(
                                price.pricing.inputUsdPer1M,
                              )} in / ${formatUsdPer1M(
                                price.pricing.outputUsdPer1M,
                              )} out per 1M`
                            : ""}
                        </Typography>
                      </Box>
                      {freeModelIds.has(option) && (
                        <Chip size="small" color="success" label="Free" />
                      )}
                    </Box>
                  </li>
                );
              }}
              renderInput={(params) => (
                <TextField
                  {...params}
                  label="Routstr model"
                  margin="normal"
                  helperText={
                    freeModelIds.size > 0
                      ? `${freeModelIds.size} free chat model${
                          freeModelIds.size === 1 ? "" : "s"
                        } on this node`
                      : "No free chat models on this node"
                  }
                />
              )}
            />

            {freeModelIds.has(model) && (
              <Alert severity="info" sx={{ mt: 1 }}>
                This model is $0/token. The node still charges the 1 msat
                minimum per request; 1 sat covers about 1,000 calls.
                <Button
                  size="small"
                  sx={{ ml: 1 }}
                  onClick={() => {
                    setFundAmount("1");
                    setDepositAmount("1");
                  }}
                >
                  Use 1 sat
                </Button>
              </Alert>
            )}

            {selectedModel && selectedPricing && paragraphEstimate && (
              <Box
                mt={1}
                p={1.5}
                sx={{ bgcolor: "action.hover", borderRadius: 1 }}
              >
                <Typography variant="subtitle2" gutterBottom>
                  Cost estimate
                </Typography>
                <Typography variant="body2">
                  {selectedPricing.free
                    ? "Free tokens — only the 1 msat minimum per request."
                    : `≈ ${formatSatsPerParagraph(
                        paragraphEstimate.sats,
                      )} per paragraph (about 100 words in, 130 words out)`}
                </Typography>
                {paragraphEstimate.usd !== null &&
                  paragraphEstimate.usd > 0 && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      display="block"
                    >
                      ≈ {formatUsdPerParagraph(paragraphEstimate.usd)} per
                      paragraph
                    </Typography>
                  )}
                <Typography
                  variant="caption"
                  color="text.secondary"
                  display="block"
                >
                  {selectedPricing.free
                    ? "Minimum 1 msat per request"
                    : `${formatUsdPer1M(
                        selectedPricing.inputUsdPer1M,
                      )} in / ${formatUsdPer1M(
                        selectedPricing.outputUsdPer1M,
                      )} out per 1M tokens`}
                </Typography>
                {selectedPricing.inputSatsPer1M !== null &&
                  !selectedPricing.free && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      display="block"
                    >
                      {formatSatsPer1M(selectedPricing.inputSatsPer1M)} in /{" "}
                      {formatSatsPer1M(selectedPricing.outputSatsPer1M)} out per
                      1M
                    </Typography>
                  )}
                {!selectedPricing.free &&
                  paragraphEstimate.sats !== null &&
                  paragraphEstimate.sats > 0 && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      display="block"
                    >
                      ≈ {formatSatsAmount(paragraphEstimate.sats * 100)} per 100
                      paragraphs
                    </Typography>
                  )}
              </Box>
            )}

            <Box mt={1} display="flex" alignItems="center" gap={2}>
              <Button
                variant="contained"
                onClick={handleSaveModel}
                disabled={!model}
              >
                Save Model
              </Button>
              {aiSettings.model === model && model && (
                <Typography variant="body2" color="success.main">
                  Active
                </Typography>
              )}
            </Box>

            <Accordion
              disableGutters
              elevation={0}
              sx={{
                mt: 1,
                bgcolor: "transparent",
                "&:before": { display: "none" },
              }}
            >
              <AccordionSummary expandIcon={<ExpandMoreIcon />} sx={{ px: 0 }}>
                <Typography variant="body2">
                  Free models
                  {freeListings.length > 0
                    ? ` · ${freeListings.length} found`
                    : ""}
                </Typography>
              </AccordionSummary>
              <AccordionDetails sx={{ px: 0 }}>
                <Box display="flex" gap={1} flexWrap="wrap" alignItems="center">
                  <Button
                    variant="outlined"
                    onClick={handleScanFree}
                    disabled={
                      scanningFree || (!nodeInfo && nodes.length === 0)
                    }
                  >
                    {scanningFree ? "Scanning…" : "Scan all discovered nodes"}
                  </Button>
                  {freeProgress && (
                    <Typography variant="body2" color="text.secondary">
                      {freeProgress.done}/{freeProgress.total}…
                    </Typography>
                  )}
                </Box>

                {freeListings.length > 0 && (
                  <Box mt={1}>
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      display="block"
                      mb={0.5}
                    >
                      $0 token pricing still carries the 1 msat minimum per
                      request. 1 sat covers roughly 1,000 requests.
                    </Typography>
                    <Box sx={{ maxHeight: 260, overflowY: "auto" }}>
                      {freeListings.map((listing) => (
                        <Box
                          key={`${listing.baseUrl}:${listing.model.id}`}
                          display="flex"
                          alignItems="center"
                          gap={1}
                          py={0.5}
                        >
                          <Chip size="small" color="success" label="Free" />
                          <Typography variant="body2" sx={{ flexGrow: 1 }}>
                            {listing.model.id}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                            sx={{ maxWidth: 200 }}
                            noWrap
                          >
                            {listing.nodeName ?? listing.baseUrl}
                          </Typography>
                          <Typography
                            variant="caption"
                            color="text.secondary"
                          >
                            {modelRequestMsat(listing.model)} msat/req
                          </Typography>
                          <Button
                            size="small"
                            onClick={() => void handleUseFreeModel(listing)}
                          >
                            Use
                          </Button>
                        </Box>
                      ))}
                    </Box>
                  </Box>
                )}
              </AccordionDetails>
            </Accordion>
          </>
        ) : (
          <Typography variant="body2" color="text.secondary" mt={1}>
            No models loaded. Check the node URL and press “Save & Load”.
          </Typography>
        )}
      </SettingsCard>

      {/* 3. Local wallet */}
      <SettingsCard
        step="3"
        title="Your Cashu wallet"
        defaultExpanded={Boolean(quote)}
        summary={
          <Box
            component="span"
            sx={{
              display: "flex",
              alignItems: "baseline",
              gap: 0.75,
              mt: 0.25,
              flexWrap: "wrap",
            }}
          >
            <Typography
              component="span"
              sx={{
                fontSize: 20,
                fontWeight: 800,
                lineHeight: 1.1,
                color: "text.primary",
              }}
            >
              {formatSats(walletBalance)}
            </Typography>
            <Typography
              component="span"
              variant="caption"
              color={lastCredit ? "success.main" : "text.secondary"}
            >
              {lastCredit
                ? `Payment received · +${formatSats(lastCredit.sats)}`
                : "in your wallet · tap to manage"}
            </Typography>
          </Box>
        }
      >

        <Box
          mt={1.5}
          p={2}
          display="flex"
          alignItems="center"
          gap={2}
          flexWrap="wrap"
          sx={{
            borderRadius: 2,
            bgcolor: "action.hover",
            border: 1,
            borderColor: "divider",
          }}
        >
          <Box flex={1} minWidth={0}>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{
                display: "block",
                textTransform: "uppercase",
                letterSpacing: "0.08em",
                fontWeight: 700,
              }}
            >
              Your wallet balance
            </Typography>
            <Typography
              variant="h4"
              sx={{ fontWeight: 800, lineHeight: 1.1, mt: 0.25 }}
            >
              {formatSats(walletBalance)}
            </Typography>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: "block", mt: 0.5 }}
            >
              Stored on this device · {selectedMintHost || "no mint selected"}
            </Typography>
          </Box>
          <Button size="small" variant="outlined" onClick={() => void refreshWallet()}>
            Refresh
          </Button>
        </Box>

        <TextField
          select
          fullWidth
          label="Mint"
          value={selectedMint}
          onChange={(event) => void handleMintSelect(event.target.value)}
          margin="normal"
        >
          {mintOptions.map((mint) => (
            <MenuItem key={mint} value={mint}>
              {mint}
            </MenuItem>
          ))}
          <MenuItem value={CUSTOM_MINT}>Custom mint…</MenuItem>
        </TextField>

        {selectedMint === CUSTOM_MINT && (
          <Box display="flex" gap={1} alignItems="flex-start">
            <TextField
              label="Custom mint URL"
              fullWidth
              value={customMint}
              onChange={(event) => setCustomMint(event.target.value)}
              placeholder="https://mint.example.com"
              margin="normal"
            />
            <Button
              variant="outlined"
              onClick={handleUseCustomMint}
              sx={{ mt: 2 }}
            >
              Use
            </Button>
          </Box>
        )}

        <Box
          mt={2}
          display="flex"
          gap={1}
          alignItems="flex-start"
          flexWrap="wrap"
        >
          <TextField
            label="Add funds (sats)"
            type="number"
            value={fundAmount}
            onChange={(event) => setFundAmount(event.target.value)}
            sx={{ width: 180 }}
            inputProps={{ min: 1 }}
            helperText="1 sat covers ~1,000 free requests"
          />
          <Button
            variant="outlined"
            onClick={handleCreateQuote}
            disabled={busy === "quote" || !effectiveMint}
            sx={{ mt: 1 }}
          >
            {busy === "quote" ? "Creating…" : "Create invoice"}
          </Button>
        </Box>

        <Stack direction="row" spacing={0.5} mt={1}>
          {[1, 10, 50].map((value) => (
            <Chip
              key={value}
              size="small"
              label={`${value} sat${value === 1 ? "" : "s"}`}
              onClick={() => {
                setFundAmount(String(value));
                setDepositAmount(String(value));
              }}
            />
          ))}
        </Stack>

        {quote && (
          <Box mt={2} p={2} sx={{ bgcolor: "action.hover", borderRadius: 2 }}>
            <Typography variant="body2" gutterBottom>
              Pay this Lightning invoice for {quote.amountSats} sats:
            </Typography>
            <Box display="flex" justifyContent="center" my={1.5}>
              <Box
                sx={{
                  bgcolor: "#ffffff",
                  p: 2,
                  borderRadius: 1,
                  lineHeight: 0,
                  boxShadow: 1,
                }}
              >
                <QRCodeSVG
                  value={quote.invoice}
                  size={200}
                  level="M"
                  bgColor="#ffffff"
                  fgColor="#000000"
                  marginSize={2}
                />
              </Box>
            </Box>
            <TextField
              fullWidth
              multiline
              minRows={2}
              value={quote.invoice}
              InputProps={{ readOnly: true }}
              onFocus={(event) => event.target.select()}
            />
            <Box mt={1} display="flex" alignItems="center" gap={2}>
              <Button
                size="small"
                startIcon={<ContentCopyIcon />}
                onClick={handleCopyInvoice}
              >
                Copy invoice
              </Button>
              <Typography variant="body2" color="text.secondary">
                {quoteStatus}
              </Typography>
            </Box>
          </Box>
        )}

        {lastCredit && (
          <Alert
            severity="success"
            sx={{ mt: 2 }}
            onClose={() => setLastCredit(null)}
          >
            Payment received: +{formatSats(lastCredit.sats)}. Your wallet balance
            is now <strong>{formatSats(lastCredit.balance)}</strong>.
          </Alert>
        )}

        <Divider sx={{ my: 2 }} />

        <Typography variant="subtitle2" gutterBottom>
          Withdraw wallet to Lightning
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          mb={1}
        >
          Melts ecash at this mint and pays a Lightning address/LNURL. Mint fees
          are deducted; unused fee reserve comes back as change.
        </Typography>
        <TextField
          label="Lightning address / LNURL"
          fullWidth
          value={walletLightningAddress}
          onChange={(event) => setWalletLightningAddress(event.target.value)}
          placeholder="you@getalby.com"
        />
        <Box
          mt={1}
          display="flex"
          gap={1}
          alignItems="flex-start"
          flexWrap="wrap"
        >
          <TextField
            label="Amount (sats)"
            type="number"
            value={walletWithdrawAmount}
            onChange={(event) =>
              setWalletWithdrawAmount(event.target.value)
            }
            sx={{ width: 160 }}
            inputProps={{ min: 1, max: Math.floor(walletBalance) }}
            helperText="Amount + mint fee must fit in wallet"
          />
          <Button
            variant="outlined"
            onClick={() =>
              setWalletWithdrawAmount(
                String(Math.max(1, Math.floor(walletBalance * 0.97))),
              )
            }
            disabled={walletBalance <= 0}
            sx={{ mt: 1 }}
          >
            Max (est.)
          </Button>
          <Button
            variant="contained"
            onClick={() => void handleWalletWithdraw()}
            disabled={
              busy === "wallet-withdraw" ||
              !walletLightningAddress.trim() ||
              walletBalance <= 0
            }
            sx={{ mt: 1 }}
          >
            {busy === "wallet-withdraw"
              ? "Withdrawing…"
              : "Withdraw wallet to Lightning"}
          </Button>
        </Box>

        <Alert severity="warning" sx={{ mt: 2 }}>
          Cashu proofs on this device are bearer money. Keep only a small
          balance here.
        </Alert>
      </SettingsCard>

      {/* 4. Node balance */}
      <SettingsCard
        step="4"
        title="Node prepaid balance"
        summary={`${formatSatsPrecise(nodeBalance)} · spent by AI requests`}
      >

        <Box
          mt={1.5}
          display="flex"
          alignItems="center"
          gap={2}
          flexWrap="wrap"
        >
          <Typography variant="body2">
            Prepaid on node: <strong>{formatSatsPrecise(nodeBalance)}</strong>
            {nodeBalance !== null
              ? ` (${Math.round(nodeBalance * 1000).toLocaleString()} msat)`
              : ""}
          </Typography>
          <Button
            size="small"
            onClick={handleCheckBalance}
            disabled={!nodeToken}
          >
            Check balance
          </Button>
          {nodeToken && (
            <Button size="small" color="warning" onClick={handleForgetKey}>
              Forget key
            </Button>
          )}
        </Box>

        <Typography variant="subtitle2" sx={{ mt: 2 }} gutterBottom>
          Deposit from your wallet
        </Typography>
        <Box
          display="flex"
          gap={1}
          alignItems="flex-start"
          flexWrap="wrap"
        >
          <TextField
            label="Deposit (sats)"
            type="number"
            value={depositAmount}
            onChange={(event) => setDepositAmount(event.target.value)}
            sx={{ width: 160 }}
            inputProps={{ min: 1 }}
            helperText="1 sat is enough for ~1,000 free requests"
          />
          <Button
            variant="contained"
            onClick={handleDeposit}
            disabled={busy === "deposit" || !nodeInfo}
            sx={{ mt: 1 }}
          >
            {busy === "deposit" ? "Depositing…" : "Deposit to node"}
          </Button>
        </Box>
        <Stack direction="row" spacing={0.5} mt={1}>
          {[1, 10, 50].map((value) => (
            <Chip
              key={value}
              size="small"
              label={`${value} sat${value === 1 ? "" : "s"}`}
              onClick={() => {
                setFundAmount(String(value));
                setDepositAmount(String(value));
              }}
            />
          ))}
        </Stack>

        {!nodeToken && !mintAccepted && effectiveMint && (
          <Alert severity="info" sx={{ mt: 2 }}>
            The first deposit must use a mint this node accepts. Pick one of the
            node’s mints in step 1. After the node key exists, a custom mint can
            be deposited and the node will swap it (fees apply).
          </Alert>
        )}
        {nodeToken && !mintAccepted && effectiveMint && (
          <Alert severity="warning" sx={{ mt: 2 }}>
            This node does not accept this mint directly. The deposit will be
            swapped into the node’s trusted mint over Lightning and fees apply.
          </Alert>
        )}

        <Divider sx={{ my: 2 }} />

        <Typography variant="subtitle2" gutterBottom>
          Withdraw node balance
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          mb={1}
        >
          This withdraws the prepaid balance held by the node — not your local
          Cashu wallet.
        </Typography>

        <TextField
          label="Lightning address / LNURL"
          value={lightningAddress}
          onChange={(event) => setLightningAddress(event.target.value)}
          fullWidth
          placeholder="you@getalby.com"
          helperText="Used by the Lightning withdrawal button."
          sx={{ maxWidth: 420 }}
        />
        <Box
          mt={1}
          display="flex"
          gap={1}
          alignItems="flex-start"
          flexWrap="wrap"
        >
          <Button
            variant="contained"
            onClick={() => void handleWithdraw("lightning")}
            disabled={
              busy === "withdraw-lightning" ||
              !nodeToken ||
              !lightningAddress.trim()
            }
          >
            {busy === "withdraw-lightning"
              ? "Sending…"
              : "Withdraw to Lightning"}
          </Button>
          <Button
            variant="outlined"
            color="warning"
            onClick={() => void handleWithdraw("cashu")}
            disabled={busy === "withdraw" || !nodeToken}
          >
            {busy === "withdraw" ? "Withdrawing…" : "Withdraw as Cashu"}
          </Button>
        </Box>
        <Typography
          variant="caption"
          color="text.secondary"
          display="block"
          mt={1}
        >
          Lightning withdrawals may be reduced by routing/mint fees. A Cashu
          withdrawal keeps the full balance in your local wallet.
        </Typography>
      </SettingsCard>

      <Alert severity="warning" sx={{ mt: 2 }}>
        The node holds your prepaid AI balance. Withdraw it before switching
        nodes.
      </Alert>

      {error && (
        <Alert severity="error" sx={{ mt: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert severity="success" sx={{ mt: 2 }} onClose={() => setNotice(null)}>
          {notice}
        </Alert>
      )}

      <Snackbar
        open={copied}
        autoHideDuration={1500}
        onClose={() => setCopied(false)}
        message="Invoice copied"
      />
    </Box>
  );
}
