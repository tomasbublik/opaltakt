import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
// Self-hosted Inter (Increment 41): the production CSP is `font-src 'self'`,
// so nothing may be fetched from a third-party origin.
import "@fontsource-variable/inter/wght.css";
import "./styles.css";

const rootEl = document.getElementById("root");
if (!rootEl) throw new Error("#root not found");

createRoot(rootEl).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
