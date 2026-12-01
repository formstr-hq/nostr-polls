import React from "react";
import {
  Avatar,
  Badge,
  Box,
  ButtonBase,
  Chip,
  Divider,
  ListItemAvatar,
  ListItemText,
  Menu,
  MenuItem,
  Tooltip,
  Typography,
} from "@mui/material";
import { useUserContext } from "../../hooks/useUserContext";
import { useAppContext } from "../../hooks/useAppContext";
import { ColorSchemeToggle } from "../ColorScheme";
import { styled } from "@mui/system";
import { ContactsModal } from "./ContactsModal";
import { signerManager } from "../../singletons/Signer/SignerManager";
import { WarningAmber, Check, PersonAdd } from "@mui/icons-material";
import { ViewKeysModal } from "../User/ViewKeysModal";
import { useNavigate } from "react-router-dom";
import { nip19 } from "nostr-tools";
import { useRelayHealth } from "../../contexts/RelayHealthContext";
import WifiIcon from "@mui/icons-material/Wifi";

const ListItem = styled("li")(() => ({
  padding: "0 16px",
}));

function shortNpub(pubkey: string): string {
  const npub = nip19.npubEncode(pubkey);
  return `${npub.slice(0, 10)}...${npub.slice(-4)}`;
}

interface UserMenuProps {
  /** "rail": avatar + name row for the desktop sidebar; `compact` drops the name. */
  variant?: "avatar" | "rail";
  compact?: boolean;
}

export const UserMenu: React.FC<UserMenuProps> = ({ variant = "avatar", compact = false }) => {
  const [anchorEl, setAnchorEl] = React.useState<null | HTMLElement>(null);
  const [showKeysModal, setShowKeysModal] = React.useState(false);
  const [showContactsModal, setShowContactsModal] = React.useState(false);
  const { user, accounts, switchAccount, removeAccount, requestLogin } =
    useUserContext();
  const { profiles, fetchUserProfileThrottled } = useAppContext();
  const navigate = useNavigate();
  const { connected, total, gossipConnected, gossipTotal } = useRelayHealth();

  // Fetch fresh profile data from relays for all stored accounts so the
  // header avatar stays up-to-date even when the localStorage cache is stale.
  React.useEffect(() => {
    for (const account of accounts) {
      fetchUserProfileThrottled(account.pubkey);
    }
  }, [accounts]); // eslint-disable-line react-hooks/exhaustive-deps

  // Prefer live relay-fetched profile over cached localStorage data
  const liveProfile = user?.pubkey ? profiles.get(user.pubkey) : undefined;
  const profilePicture = liveProfile?.picture || user?.picture;
  const profileName = liveProfile?.name || user?.name;

  const handleLogOut = async () => {
    setAnchorEl(null);
    await signerManager.logout();
  };

  const handleProfileClick = () => {
    if (user?.pubkey) {
      const npub = nip19.npubEncode(user.pubkey);
      navigate(`/profile/${npub}`);
      setAnchorEl(null);
    }
  };

  const handleContactsClick = () => {
    setShowContactsModal(true);
    setAnchorEl(null);
  };

  const handleSwitchAccount = async (pubkey: string) => {
    setAnchorEl(null);
    await switchAccount(pubkey);
  };

  const handleAddAccount = () => {
    setAnchorEl(null);
    requestLogin();
  };

  const rail = variant === "rail";

  return (
    <div>
      <Tooltip
        placement={rail ? "right" : undefined}
        title={
          user?.pubkey
            ? `${shortNpub(user.pubkey)}${user?.privateKey ? " · Guest key stored insecurely in browser" : ""}`
            : ""
        }
      >
        <Badge
          color="warning"
          variant="standard"
          invisible={!user?.privateKey}
          overlap="circular"
          anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
          badgeContent={<WarningAmber fontSize="small" />}
        >
          {rail ? (
            <ButtonBase
              onClick={(e) => setAnchorEl(e.currentTarget)}
              aria-label="Account menu"
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 1.25,
                p: 0.5,
                borderRadius: "16px",
                fontFamily: "inherit",
                textAlign: "left",
                color: "inherit",
                minWidth: 0,
              }}
            >
              <Avatar src={profilePicture} sx={{ width: 36, height: 36 }}>
                {!profilePicture && (profileName?.[0] ?? "?")}
              </Avatar>
              {!compact && (
                <Box sx={{ minWidth: 0, lineHeight: 1.25 }}>
                  <Box sx={{ fontWeight: 800, fontSize: 14, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                    {user ? profileName || "Anonymous" : "Log in"}
                  </Box>
                  {user && (
                    <Box sx={{ fontSize: 12, opacity: 0.6, whiteSpace: "nowrap" }}>
                      {shortNpub(user.pubkey)}
                    </Box>
                  )}
                </Box>
              )}
            </ButtonBase>
          ) : (
          <Avatar
            src={profilePicture}
            onClick={(e) => setAnchorEl(e.currentTarget)}
            sx={{
              cursor: "pointer",
              width: 40,
              height: 40,
              // Ring in the block's text color so the avatar pops off the block.
              boxShadow: "0 0 0 2.5px currentColor",
            }}
          >
            {!profilePicture && (profileName?.[0] ?? "?")}
          </Avatar>
          )}
        </Badge>
      </Tooltip>

      <Menu
        anchorEl={anchorEl}
        open={Boolean(anchorEl)}
        onClose={() => setAnchorEl(null)}
      >
        {/* Relay health */}
        <ListItem key="relay-health">
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, py: 0.5 }}>
            <WifiIcon
              fontSize="small"
              color={
                connected === total && total > 0
                  ? "success"
                  : connected > 0
                  ? "warning"
                  : "error"
              }
            />
            <Box>
              <Tooltip title={`Own relays: ${connected}/${total} connected`}>
                <Chip
                  size="small"
                  label={total > 0 ? `${connected}/${total} own` : "no relays"}
                  color={
                    connected === total && total > 0
                      ? "success"
                      : connected > 0
                      ? "warning"
                      : "error"
                  }
                  variant="outlined"
                  sx={{ mr: 0.5 }}
                />
              </Tooltip>
              {gossipTotal > 0 && (
                <Tooltip
                  title={`Gossip relays: ${gossipConnected}/${gossipTotal} active`}
                >
                  <Chip
                    size="small"
                    label={`${gossipConnected}/${gossipTotal} gossip`}
                    color={gossipConnected > 0 ? "info" : "default"}
                    variant="outlined"
                  />
                </Tooltip>
              )}
            </Box>
          </Box>
        </ListItem>

        <Divider />

        {user ? (
          <>
            {/* Account switcher — one row per stored account */}
            {accounts.map((account) => {
              const isActive = account.pubkey === user.pubkey;
              const liveAccProfile = profiles.get(account.pubkey);
              const accPicture = liveAccProfile?.picture || account.userData?.picture;
              const accName = liveAccProfile?.name || account.userData?.name;
              const displayName = accName || shortNpub(account.pubkey);
              return (
                <MenuItem
                  key={account.pubkey}
                  onClick={() =>
                    isActive ? undefined : handleSwitchAccount(account.pubkey)
                  }
                  sx={{
                    gap: 1,
                    opacity: isActive ? 1 : 0.75,
                    cursor: isActive ? "default" : "pointer",
                  }}
                >
                  <ListItemAvatar sx={{ minWidth: 36 }}>
                    <Avatar
                      src={accPicture}
                      sx={{ width: 28, height: 28, fontSize: "0.8rem" }}
                    >
                      {!accPicture && (accName?.[0] ?? "?")}
                    </Avatar>
                  </ListItemAvatar>
                  <ListItemText
                    primary={
                      <Typography variant="body2" fontWeight={isActive ? 700 : 400}>
                        {displayName}
                      </Typography>
                    }
                    secondary={
                      <Typography
                        variant="caption"
                        color={account.loginMethod === "ncryptsec" ? "warning.main" : "text.secondary"}
                        sx={{ fontFamily: "monospace", fontSize: "0.65rem" }}
                      >
                        {shortNpub(account.pubkey)}
                      </Typography>
                    }
                  />
                  {isActive && (
                    <Check fontSize="small" sx={{ color: "primary.main", ml: 1 }} />
                  )}
                </MenuItem>
              );
            })}

            {/* Add account */}
            <MenuItem onClick={handleAddAccount} sx={{ gap: 1 }}>
              <ListItemAvatar sx={{ minWidth: 36 }}>
                <Avatar sx={{ width: 28, height: 28, bgcolor: "action.hover" }}>
                  <PersonAdd sx={{ fontSize: 16, color: "text.secondary" }} />
                </Avatar>
              </ListItemAvatar>
              <ListItemText
                primary={
                  <Typography variant="body2" color="text.secondary">
                    Add account
                  </Typography>
                }
              />
            </MenuItem>

            <Divider />

            {/* Active account actions */}
            <MenuItem onClick={handleProfileClick}>Profile</MenuItem>
            <MenuItem onClick={handleContactsClick}>Contacts</MenuItem>
            <MenuItem
              onClick={() => {
                if (user?.privateKey) {
                  setShowKeysModal(true);
                } else {
                  // Local ncryptsec accounts can export their key from the
                  // Keys & backup settings section after re-entering their
                  // passphrase.
                  navigate("/settings?section=keys");
                }
                setAnchorEl(null);
              }}
            >
              View Keys
            </MenuItem>
            <MenuItem
              onClick={() => {
                navigate("/settings");
                setAnchorEl(null);
              }}
            >
              Settings
            </MenuItem>
            <MenuItem onClick={handleLogOut}>Log Out</MenuItem>

            <ListItem key="color-scheme">
              <ColorSchemeToggle compact />
            </ListItem>

            {user?.privateKey && (
              <MenuItem
                onClick={async () => {
                  const confirmed = window.confirm(
                    "Are you sure you want to delete your keys? This action is irreversible.",
                  );
                  if (confirmed) {
                    setAnchorEl(null);
                    await removeAccount(user.pubkey);
                  }
                }}
                style={{ color: "red" }}
              >
                Delete Keys
              </MenuItem>
            )}
          </>
        ) : (
          <>
            <MenuItem
              onClick={() => {
                setAnchorEl(null);
                requestLogin();
              }}
            >
              Log In
            </MenuItem>
            <ListItem key="color-scheme">
              <ColorSchemeToggle compact />
            </ListItem>
          </>
        )}
      </Menu>

      <ViewKeysModal
        open={showKeysModal}
        onClose={() => setShowKeysModal(false)}
        pubkey={user?.pubkey || ""}
        privkey={user?.privateKey || ""}
      />
      <ContactsModal
        open={showContactsModal}
        onClose={() => setShowContactsModal(false)}
      />
    </div>
  );
};
