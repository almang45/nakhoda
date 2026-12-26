import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { captureTokenFromUrl } from "./auth";
import { isDesktop, isPlainClick } from "./updater";

// Before first render, so the token leaves the address bar before anything can read or log it.
captureTokenFromUrl();

// A dynamic import keeps the #63 latency probe out of the main bundle; it exists only with ?bench=1.
if (new URLSearchParams(window.location.search).get("bench") === "1") {
  import("./benchProbe").then(
    (m) => m.installBenchProbe(window),
    (err: unknown) => console.error("bench probe failed to load", err)
  );
}

// The desktop app has no back button: a link left unhandled (approval plans) must not navigate it away.
document.addEventListener("click", (e) => {
  if (!isDesktop() || e.defaultPrevented || !isPlainClick(e)) return;
  const link = e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (link instanceof HTMLAnchorElement && link.target !== "_blank" && link.origin !== window.location.origin) e.preventDefault();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
