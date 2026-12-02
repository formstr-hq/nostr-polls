import { Box, Typography } from "@mui/material";
import { RoutstrSettings } from "./RoutstrSettings";

export const AISettings: React.FC = () => {
  return (
    <Box p={2} sx={{ bgcolor: "background.paper", color: "text.primary" }}>
      <Typography variant="h6" gutterBottom>
        AI Settings
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Translation and summaries use Routstr, an OpenAI-compatible network
        paid with Cashu. Note text is sent to the selected node; private
        messages are excluded.
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Fund your Cashu wallet with Lightning, deposit a small balance to a
        node, then run AI. Leftover node balance can be withdrawn.
      </Typography>
      <RoutstrSettings />
    </Box>
  );
};
