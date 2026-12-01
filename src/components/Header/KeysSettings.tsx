import React, { useState } from "react";
import {
  Alert,
  Box,
  Button,
  IconButton,
  InputAdornment,
  Stack,
  TextField,
  Typography,
} from "@mui/material";
import Visibility from "@mui/icons-material/Visibility";
import VisibilityOff from "@mui/icons-material/VisibilityOff";
import ContentCopyIcon from "@mui/icons-material/ContentCopy";
import LockOutlinedIcon from "@mui/icons-material/LockOutlined";
import { nip19 } from "nostr-tools";
import { useUserContext } from "../../hooks/useUserContext";
import {
  signerManager,
  type ExportableKeys,
  type LoginMethod,
} from "../../singletons/Signer/SignerManager";
import { useNotification } from "../../contexts/notification-context";
import { copyToClipboard } from "../../utils/common";

const METHOD_LABELS: Record<LoginMethod, string> = {
  extension: "browser extension (NIP-07)",
  nip46: "remote signer (NIP-46)",
  android: "Android signer app (NIP-55)",
  "nip55-web": "Android signer app (NIP-55 web)",
  ncryptsec: "encrypted local key (NIP-49)",
};

/**
 * One read-only key row with copy-to-clipboard. `masked` blurs the value
 * until the user explicitly reveals it (used for the raw nsec).
 */
const KeyRow: React.FC<{
  label: string;
  value: string;
  masked?: boolean;
  onToggleMask?: () => void;
}> = ({ label, value, masked = false, onToggleMask }) => {
  const { showNotification } = useNotification();

  const handleCopy = async () => {
    try {
      await copyToClipboard(value);
      showNotification(`${label} copied to clipboard`);
    } catch (e) {
      console.error("Failed to copy key:", e);
      showNotification(`Could not copy ${label}`, "error");
    }
  };

  return (
    <Box>
      <Typography variant="subtitle2" gutterBottom>
        {label}
      </Typography>
      <Box
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 0.5,
          px: 2,
          py: 1,
          borderRadius: 1,
          bgcolor: "action.hover",
        }}
      >
        <Typography
          component="div"
          sx={{
            flex: 1,
            minWidth: 0,
            fontFamily: "monospace",
            fontSize: "0.8rem",
            lineHeight: 1.5,
            wordBreak: "break-all",
            userSelect: "all",
            opacity: masked ? 0.6 : 1,
          }}
        >
          {masked ? "•".repeat(52) : value}
        </Typography>
        {onToggleMask && (
          <IconButton
            size="small"
            onClick={onToggleMask}
            aria-label={masked ? `Show ${label}` : `Hide ${label}`}
          >
            {masked ? (
              <Visibility fontSize="small" />
            ) : (
              <VisibilityOff fontSize="small" />
            )}
          </IconButton>
        )}
        <IconButton
          size="small"
          onClick={handleCopy}
          aria-label={`Copy ${label}`}
        >
          <ContentCopyIcon fontSize="small" />
        </IconButton>
      </Box>
    </Box>
  );
};

export const KeysSettings: React.FC = () => {
  const { user, accounts } = useUserContext();
  const [passphrase, setPassphrase] = useState("");
  const [showPassphrase, setShowPassphrase] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keys, setKeys] = useState<ExportableKeys | null>(null);
  const [revealNsec, setRevealNsec] = useState(false);

  const account = accounts.find((a) => a.pubkey === user?.pubkey);
  const loginMethod = account?.loginMethod;
  const canExport = loginMethod === "ncryptsec";

  let npub = account?.npub ?? "";
  if (!npub && user?.pubkey) {
    try {
      npub = nip19.npubEncode(user.pubkey);
    } catch {
      npub = user.pubkey;
    }
  }

  // Wipe decrypted material when switching accounts or leaving the section.
  const resetSecrets = () => {
    setPassphrase("");
    setShowPassphrase(false);
    setError(null);
    setKeys(null);
    setRevealNsec(false);
  };

  React.useEffect(() => {
    resetSecrets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.pubkey]);

  if (!user) {
    return (
      <Alert severity="info">
        Sign in to view your keys and export a backup.
      </Alert>
    );
  }

  const handleUnlock = async () => {
    if (!passphrase || unlocking) return;
    setUnlocking(true);
    setError(null);
    try {
      const exported = await signerManager.exportKeys(passphrase);
      setKeys(exported);
      setPassphrase("");
      setShowPassphrase(false);
      setRevealNsec(false);
    } catch (e) {
      console.error("Failed to export keys:", e);
      setError(
        e instanceof Error ? e.message : "Could not export your keys.",
      );
    } finally {
      setUnlocking(false);
    }
  };

  const methodLabel = loginMethod ? METHOD_LABELS[loginMethod] : null;

  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: 2.5 }}>
      <Box>
        <Typography variant="body2" color="text.secondary">
          {methodLabel
            ? `Signed in with ${methodLabel}.`
            : "This account is stored on this device."}
        </Typography>
      </Box>

      {keys ? (
        <>
          <Alert severity="warning">
            Anyone with your private key can post as you and cannot be locked
            out. Never paste it into a website, chat, or screenshot it.
          </Alert>

          <KeyRow label="Public key (npub)" value={keys.npub} />

          {keys.ncryptsec && (
            <KeyRow
              label="Encrypted private key (ncryptsec)"
              value={keys.ncryptsec}
            />
          )}

          <KeyRow
            label="Private key (nsec)"
            value={keys.nsec}
            masked={!revealNsec}
            onToggleMask={() => setRevealNsec((v) => !v)}
          />

          <Box>
            <Button
              variant="outlined"
              startIcon={<LockOutlinedIcon />}
              onClick={resetSecrets}
            >
              Hide keys
            </Button>
          </Box>
        </>
      ) : canExport ? (
        <>
          <Alert severity="warning">
            Your private key is encrypted with your passphrase. Enter it
            below to decrypt and reveal your nsec — it never leaves this
            device.
          </Alert>

          <Stack spacing={1.5} sx={{ maxWidth: 420 }}>
            {error && <Alert severity="error">{error}</Alert>}

            <TextField
              label="Passphrase"
              type={showPassphrase ? "text" : "password"}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleUnlock();
              }}
              autoFocus
              fullWidth
              disabled={unlocking}
              helperText="Used locally to decrypt your ncryptsec. It is never sent anywhere."
              InputProps={{
                endAdornment: (
                  <InputAdornment position="end">
                    <IconButton
                      onClick={() => setShowPassphrase((v) => !v)}
                      edge="end"
                      aria-label={
                        showPassphrase ? "Hide passphrase" : "Show passphrase"
                      }
                    >
                      {showPassphrase ? <VisibilityOff /> : <Visibility />}
                    </IconButton>
                  </InputAdornment>
                ),
              }}
            />

            <Box>
              <Button
                variant="contained"
                onClick={handleUnlock}
                disabled={!passphrase || unlocking}
              >
                {unlocking ? "Decrypting…" : "Unlock & show keys"}
              </Button>
            </Box>
          </Stack>
        </>
      ) : (
        <>
          <Alert severity="info">
            <Typography variant="body2">
              This account signs through{" "}
              <strong>{methodLabel ?? "an external signer"}</strong>. Its
              private key never reaches Pollerama, so there is no nsec or
              ncryptsec to export here.
            </Typography>
            <Typography variant="body2" sx={{ mt: 1 }}>
              Back up the key inside that signer or extension instead.
            </Typography>
          </Alert>

          <KeyRow label="Public key (npub)" value={npub} />
        </>
      )}
    </Box>
  );
};
