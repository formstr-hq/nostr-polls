import React from "react";
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Link,
  Typography,
} from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import SmartToyIcon from "@mui/icons-material/SmartToy";
import { useBackClose } from "../../hooks/useBackClose";

export interface AIAnalysisSource {
  title: string;
  url: string;
  snippet?: string;
}

interface AIAnalysisDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  loading?: boolean;
  loadingLabel?: string;
  error?: string | null;
  sources?: AIAnalysisSource[];
  children?: React.ReactNode;
}

/**
 * Shared result surface for the AI link reader and fact checker.
 *
 * Both features are generated text over untrusted web content, so the dialog
 * always carries a short "check the sources" disclaimer and lists the pages
 * that were actually read.
 */
const AIAnalysisDialog: React.FC<AIAnalysisDialogProps> = ({
  open,
  onClose,
  title,
  loading = false,
  loadingLabel = "Working…",
  error,
  sources,
  children,
}) => {
  useBackClose(open, onClose);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      fullWidth
      maxWidth="sm"
      PaperProps={{
        sx: { borderRadius: 3, maxHeight: "85vh" },
      }}
    >
      <DialogTitle sx={{ display: "flex", alignItems: "center", gap: 1, pr: 1 }}>
        <SmartToyIcon sx={{ color: "primary.main", flex: "none" }} />
        <Typography
          component="span"
          variant="h6"
          sx={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {title}
        </Typography>
        <IconButton onClick={onClose} size="small" aria-label="Close">
          <CloseIcon />
        </IconButton>
      </DialogTitle>

      <DialogContent dividers>
        {loading ? (
          <Box display="flex" alignItems="center" gap={1.5} py={3}>
            <CircularProgress size={22} />
            <Typography variant="body2" color="text.secondary">
              {loadingLabel}
            </Typography>
          </Box>
        ) : error ? (
          <Typography variant="body2" color="error" sx={{ py: 1 }}>
            {error}
          </Typography>
        ) : (
          children
        )}

        {!loading && !error && sources && sources.length > 0 && (
          <Box mt={2.5}>
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{
                display: "block",
                textTransform: "uppercase",
                letterSpacing: "0.08em",
                fontWeight: 700,
                mb: 0.75,
              }}
            >
              Sources read
            </Typography>
            <Box display="flex" flexDirection="column" gap={0.75}>
              {sources.map((source, index) => (
                <Box key={`${source.url}:${index}`} minWidth={0}>
                  <Link
                    href={source.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    underline="hover"
                    variant="body2"
                    sx={{ display: "block", wordBreak: "break-word" }}
                  >
                    {source.title || source.url}
                  </Link>
                  {source.snippet && (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ display: "block", mt: 0.25 }}
                    >
                      {source.snippet}
                    </Typography>
                  )}
                </Box>
              ))}
            </Box>
          </Box>
        )}

        {!loading && !error && (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ display: "block", mt: 2.5 }}
          >
            AI-generated and can be wrong. Check the sources before relying on it.
          </Typography>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};

export default AIAnalysisDialog;
