import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { App } from "./App";
import { captureTokenFromUrl } from "./auth";

// Before first render, so the token leaves the address bar before anything can read or log it.
captureTokenFromUrl();

// Any link left unhandled (approval plans, future markdown) must not navigate the app away: there is no back button.
document.addEventListener("click", (e) => {
  const link = !e.defaultPrevented && e.target instanceof Element ? e.target.closest("a[href]") : null;
  if (link instanceof HTMLAnchorElement && link.target !== "_blank" && link.origin !== window.location.origin) e.preventDefault();
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
