/**
 * ==============================================================================
 * NETFITS — ROTEADOR EXCLUSIVO MOBILE (iOS / Android — Build 1.0 (3))
 * ==============================================================================
 * Compila fisicamente APENAS as rotas visíveis e acessíveis da versão 1.0:
 *   - /         -> redireciona para /feed (se autenticado) ou /auth (se visitante)
 *   - /auth     -> Login, Cadastro, Termos/EULA e Política de Privacidade/LGPD
 *   - /feed     -> Feed educativo Fibios, Quizzes, Citações Médicas (1.4.1) e Moderação UGC (1.2)
 *   - /market   -> Catálogo nativo + abertura da loja física em SFSafariViewController (3.1.3(e))
 *   - /wallet   -> Carteira e Extrato de pontos nfs
 *   - /profile  -> Perfil, Privacidade, Termos e Exclusão de Conta (5.1.1(v))
 *   - /levels   -> Níveis e Selos de Conquista
 *
 * Rotas web/administrativas/futuras (/admin, /associado, /activities, /club, /home, /faq, /parceiros)
 * NÃO são importadas neste arquivo e ficam 100% fora do bundle compilado (tree-shaking físico).
 */

import { useEffect } from "react";
import {
  createRouter as createTanStackRouter,
  createRoute,
  useNavigate,
} from "@tanstack/react-router";
import { QueryClient } from "@tanstack/react-query";
import { sharedSandboxStore } from "./lib/shared-sandbox-store";

import { Route as rootRouteImport } from "./routes/__root";
import { Route as AuthRouteImport } from "./routes/auth";
import { Route as FeedRouteImport } from "./routes/feed";
import { Route as MarketRouteImport } from "./routes/market";
import { Route as WalletRouteImport } from "./routes/wallet";
import { Route as ProfileRouteImport } from "./routes/profile";
import { Route as LevelsRouteImport } from "./routes/levels";

function MobileIndexRedirect() {
  const navigate = useNavigate();
  useEffect(() => {
    const target = sharedSandboxStore.hasActiveSession() ? "/feed" : "/auth";
    navigate({ to: target, replace: true });
  }, [navigate]);
  return null;
}

const MobileIndexRoute = createRoute({
  getParentRoute: () => rootRouteImport,
  path: "/",
  component: MobileIndexRedirect,
});

const AuthRoute = AuthRouteImport.update({
  id: "/auth",
  path: "/auth",
  getParentRoute: () => rootRouteImport,
} as any);

const FeedRoute = FeedRouteImport.update({
  id: "/feed",
  path: "/feed",
  getParentRoute: () => rootRouteImport,
} as any);

const MarketRoute = MarketRouteImport.update({
  id: "/market",
  path: "/market",
  getParentRoute: () => rootRouteImport,
} as any);

const WalletRoute = WalletRouteImport.update({
  id: "/wallet",
  path: "/wallet",
  getParentRoute: () => rootRouteImport,
} as any);

const ProfileRoute = ProfileRouteImport.update({
  id: "/profile",
  path: "/profile",
  getParentRoute: () => rootRouteImport,
} as any);

const LevelsRoute = LevelsRouteImport.update({
  id: "/levels",
  path: "/levels",
  getParentRoute: () => rootRouteImport,
} as any);

const mobileRouteTree = rootRouteImport.addChildren([
  MobileIndexRoute,
  AuthRoute,
  FeedRoute,
  MarketRoute,
  WalletRoute,
  ProfileRoute,
  LevelsRoute,
]);

export function createMobileRouter() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 1000 * 60 * 5,
      },
    },
  });

  return createTanStackRouter({
    routeTree: mobileRouteTree as any,
    context: {
      queryClient,
    },
    defaultPreload: "intent",
  });
}
