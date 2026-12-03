import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import "./fonts/shantell.css";
import "@fontsource-variable/fredoka";
import "@fontsource-variable/comfortaa";
import "@fontsource-variable/raleway";
import App from "./App";
import ErrorBoundary from "./components/Common/ErrorBoundary";
import { bootstrapDataLayer } from "./dataLayer/bootstrap";

declare global {
  interface Window {
    /** Installed by index.html so pre-React boot failures are visible on mobile. */
    __polleramaBootError?: (detail: unknown) => void;
  }
}

// Spawn the worker relay + wire the data layer before anything renders, so the
// `dataLayer` singleton is ready for contexts that touch it during mount.
try {
  bootstrapDataLayer();
} catch (error) {
  window.__polleramaBootError?.(error);
  throw error;
}

const root = ReactDOM.createRoot(
  document.getElementById("root") as HTMLElement
);
root.render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
