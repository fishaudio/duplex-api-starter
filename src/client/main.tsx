import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
// Fish Audio type: Onest for headings and controls, Lato for descriptions, Geist Mono for code and IDs.
import "@fontsource-variable/onest";
import "@fontsource/lato/400.css";
import "@fontsource/lato/700.css";
import "@fontsource-variable/geist-mono";
import "./styles/tokens/base-v2.css";
import "./styles/tokens/semantic-v2.css";
import "./styles/fish.css";
import "./styles/app.css";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
