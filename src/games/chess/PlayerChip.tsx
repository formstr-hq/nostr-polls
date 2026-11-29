import React, { useEffect } from "react";
import { Avatar, Box, Typography } from "@mui/material";
import { nip19 } from "nostr-tools";
import { useAppContext } from "../../hooks/useAppContext";
import { openProfileTab } from "../../nostr";
import { useNavigate } from "react-router-dom";

export function shortNpub(pubkey: string): string {
  try {
    const npub = nip19.npubEncode(pubkey);
    return `${npub.slice(0, 10)}…${npub.slice(-4)}`;
  } catch {
    return `${pubkey.slice(0, 8)}…`;
  }
}

export default function ChessPlayerChip({
  pubkey,
  rating,
  label,
  size = 28,
}: {
  pubkey: string;
  rating?: number | null;
  label?: string;
  size?: number;
}) {
  const { profiles, fetchUserProfileThrottled } = useAppContext();
  const navigate = useNavigate();
  const profile = profiles?.get(pubkey);

  useEffect(() => {
    if (pubkey && !profile) fetchUserProfileThrottled(pubkey);
  }, [pubkey, profile, fetchUserProfileThrottled]);

  const npub = (() => {
    try {
      return nip19.npubEncode(pubkey) as `npub1${string}`;
    } catch {
      return null;
    }
  })();
  const name = profile?.name || profile?.username || shortNpub(pubkey);

  return (
    <Box
      onClick={() => npub && openProfileTab(npub, navigate)}
      sx={{
        display: "flex",
        alignItems: "center",
        gap: 1,
        minWidth: 0,
        cursor: npub ? "pointer" : "default",
        "&:hover .chess-player-name": { textDecoration: "underline" },
      }}
    >
      <Avatar src={profile?.picture} alt={name} sx={{ width: size, height: size }} />
      <Box sx={{ minWidth: 0 }}>
        <Typography
          className="chess-player-name"
          variant="body2"
          noWrap
          sx={{ fontWeight: 600, lineHeight: 1.2 }}
        >
          {name}
        </Typography>
        <Typography variant="caption" color="text.secondary" noWrap component="div">
          {label ? `${label} · ` : ""}
          {rating !== null && rating !== undefined ? `${rating}` : shortNpub(pubkey)}
        </Typography>
      </Box>
    </Box>
  );
}
