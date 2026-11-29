import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  base: "/",
  server: {
    host: true,
    port: 3000,
  },
  preview: {
    host: true,
    port: 4173,
  },
  build: {
    outDir: "build",
    emptyOutDir: true,
    sourcemap: false,
    target: "es2020",
    chunkSizeWarningLimit: 1200,
  },
  worker: {
    format: "es",
  },
  define: {
    global: "globalThis",
    "process.env.NODE_ENV": JSON.stringify(
      mode === "development" ? "development" : "production"
    ),
  },
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  optimizeDeps: {
    esbuildOptions: { target: "es2020" },
  },
}));
