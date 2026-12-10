import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { buildDefines } from "./buildInfo";

// Frontend calls ONLY the local backend (SPEC §2 — token never reaches browser).
export default defineConfig({
  plugins: [react()],
  define: buildDefines(),
  build: {
    // Increment 41: the production CSP is `font-src 'self'` / `script-src 'self'`
    // with no `data:` — never inline an asset (small font subsets would become
    // data: URIs the browser then refuses).
    assetsInlineLimit: 0,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.VITE_API_URL ?? "http://127.0.0.1:3001",
        changeOrigin: true,
      },
    },
  },
});
