import { Box, Typography } from "@mui/material";
import { RoutstrSettings } from "./RoutstrSettings";

export const AISettings: React.FC = () => {
  return (
    <Box p={2} sx={{ bgcolor: "background.paper", color: "text.primary" }}>
      <Typography variant="h6" gutterBottom>
        AI Settings
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Translation, summaries, link reading and fact checks use Routstr, an
        OpenAI-compatible network paid with Cashu. Public note text and the
        pages behind links you choose to read are sent to the selected node;
        private messages are excluded.
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Fund your Cashu wallet with Lightning, deposit a small balance to a
        node, then run AI. Leftover node balance can be withdrawn.
      </Typography>
      <Typography variant="body2" color="text.secondary" gutterBottom>
        Link reading and fact checking fetch sources directly on the device and
        are available in the Android app. Translation and post summaries also
        work in the browser.
      </Typography>
      <RoutstrSettings />
    </Box>
  );
};
