import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { createMobileRouter } from "./mobile-router";
import "./styles.css";

const API_ORIGIN = "https://www.netfits.com.br";
const API_PREFIXES = [
  "/api/",
  "/loyalty",
  "/points/",
  "/orders",
  "/customer",
  "/checkout",
];

// Marca a execução como SPA empacotada localmente no binário nativo (Capacitor iOS/Android)
(window as any).__NETFITS_MOBILE_SPA__ = true;

// Roteia chamadas relativas de API (/api/*) para o backend oficial da Netfits em nuvem,
// mantendo 100% da interface e do código-fonte empacotados localmente no binário iOS/Android.
if (typeof window !== "undefined" && typeof window.fetch === "function") {
  const originalFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (typeof input === "string") {
      if (API_PREFIXES.some((prefix) => input.startsWith(prefix))) {
        return originalFetch(`${API_ORIGIN}${input}`, init);
      }
    } else if (input instanceof URL) {
      if (
        (input.origin === window.location.origin || input.hostname === "localhost") &&
        API_PREFIXES.some((prefix) => input.pathname.startsWith(prefix))
      ) {
        return originalFetch(`${API_ORIGIN}${input.pathname}${input.search}`, init);
      }
    } else if (typeof Request !== "undefined" && input instanceof Request) {
      try {
        const reqUrl = new URL(input.url);
        if (
          (reqUrl.origin === window.location.origin || reqUrl.hostname === "localhost") &&
          API_PREFIXES.some((prefix) => reqUrl.pathname.startsWith(prefix))
        ) {
          const rewritten = new Request(`${API_ORIGIN}${reqUrl.pathname}${reqUrl.search}`, input);
          return originalFetch(rewritten, init);
        }
      } catch {
        // Mantém requisição original se não for URL parseável
      }
    }
    return originalFetch(input, init);
  };
}

const router = createMobileRouter();

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  );
}
