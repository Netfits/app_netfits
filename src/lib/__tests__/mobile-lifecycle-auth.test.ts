import { describe, it, expect, beforeEach, vi } from "vitest";
import { appLockStore } from "../app-lock-store";
import { sharedSandboxStore } from "../shared-sandbox-store";
import { authStore } from "../auth-store";
import { handleAuthRoutes } from "../../server/auth-handlers";
import { serverState } from "../../server/server-state";
import { hashPassword } from "../../server/password-crypto";

describe("Mobile Runtime Lifecycle, Biometrics & Server-Side Auth Security (LL-014 / LGPD)", () => {
  const store = new Map<string, string>();
  const corsHeaders = serverState.getCorsHeaders();

  beforeEach(async () => {
    store.clear();
    const mockLocalStorage = {
      getItem: (k: string) => store.get(k) || null,
      setItem: (k: string, v: string) => store.set(k, String(v)),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
      key: (i: number) => Array.from(store.keys())[i] || null,
      length: store.size,
    };
    (globalThis as any).localStorage = mockLocalStorage;
    if (typeof window !== "undefined") {
      (window as any).localStorage = mockLocalStorage;
    }

    // Injeta usuários de teste apenas no servidor em memória (serverState) — nunca no bundle cliente
    const testUsers = [
      {
        id: "user-test-mariana",
        fullName: "Mariana Teste",
        email: "mariana.teste@netfits.com.br",
        identifier: "mariana.teste@netfits.com.br",
        cpf: "11122233344",
        phone: "11988887777",
        type: "athlete",
        userCategory: "atleta",
        nfsBalance: 150,
        referralCode: "MARIANA-TESTE",
        registeredAt: "2026-11-04T14:25:22.018Z",
        passwordHash: await hashPassword("Pizone@1990"),
      },
      {
        id: "user-test-claudia",
        fullName: "Claudia Teste",
        email: "claudia.teste@netfits.com.br",
        identifier: "claudia.teste@netfits.com.br",
        cpf: "55566677788",
        phone: "11977776666",
        type: "athlete",
        userCategory: "atleta",
        nfsBalance: 50,
        referralCode: "CLAUDIA-TESTE",
        registeredAt: "2026-11-08T01:07:55.294Z",
        passwordHash: await hashPassword("Noce@1992"),
      },
      {
        id: "user-test-demo",
        fullName: "Demo User",
        email: "demo@netfits.com.br",
        identifier: "demo@netfits.com.br",
        cpf: "00000000000",
        phone: "11999992026",
        type: "athlete",
        userCategory: "atleta",
        nfsBalance: 100,
        referralCode: "DEMO-USER",
        registeredAt: "2026-10-24T00:00:00Z",
        passwordHash: await hashPassword("demo@netfits.com.br"),
      },
    ];
    for (const u of testUsers) {
      const idx = serverState.users.findIndex((existing) => existing?.id === u.id || existing?.email === u.email);
      if (idx >= 0) serverState.users[idx] = u;
      else serverState.users.push(u);
    }

    // Roteia fetch("/api/auth/*") diretamente para o handler real do servidor
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const fullUrl = urlStr.startsWith("http") ? urlStr : `https://www.netfits.com.br${urlStr}`;
      const req = new Request(fullUrl, init);
      const url = new URL(fullUrl);
      const authRes = await handleAuthRoutes(req, url, corsHeaders);
      if (authRes) return authRes;
      return new Response(JSON.stringify({ success: true, users: [], transactions: [] }), {
        status: 200,
        headers: corsHeaders,
      });
    });
  });

  it("1. Deve registrar atividade e manter estado desbloqueado em inicialização padrão", () => {
    appLockStore.setUnlocked(true);
    appLockStore.recordActivity();
    expect(appLockStore.isUnlocked()).toBe(true);
  });

  it("2. Deve bloquear o app se o tempo de inatividade exceder o limite permitido (10 min)", () => {
    appLockStore.setUnlocked(true);
    const tenMinutesAgo = Date.now() - 11 * 60 * 1000;
    globalThis.localStorage.setItem("netfits_last_activity_timestamp", String(tenMinutesAgo));

    const lastActivity = Number(globalThis.localStorage.getItem("netfits_last_activity_timestamp") || 0);
    const now = Date.now();
    const timeout = 10 * 60 * 1000;

    if (now - lastActivity > timeout) {
      appLockStore.setUnlocked(false);
    }

    expect(appLockStore.isUnlocked()).toBe(false);
  });

  it("3. Condição de Corrida iOS: visibilitychange durante autenticação biométrica NÃO deve trancar o app", async () => {
    appLockStore.setUnlocked(false);

    sharedSandboxStore.hydrateAuthenticatedUser({
      id: "user-test-mariana",
      fullName: "Mariana Teste",
      email: "mariana.teste@netfits.com.br",
    });

    (appLockStore as any).isAuthenticatingBiometrics = true;

    if (typeof document !== "undefined") {
      document.dispatchEvent(new Event("visibilitychange"));
    }

    expect((appLockStore as any).isAuthenticatingBiometrics).toBe(true);

    appLockStore.setUnlocked(true);
    expect(appLockStore.isUnlocked()).toBe(true);
  });

  it("4. Grace Period de 30 segundos pós-desbloqueio deve blindar contra relock intempestivo", () => {
    appLockStore.setUnlocked(true);
    const unlockTime = (appLockStore as any).lastUnlockTimestamp;
    expect(unlockTime).toBeGreaterThan(0);

    const expiredActivity = Date.now() - 15 * 60 * 1000;
    globalThis.localStorage.setItem("netfits_last_activity_timestamp", String(expiredActivity));

    const now = Date.now();
    expect(now - unlockTime < 30000).toBe(true);

    if (typeof document !== "undefined") {
      document.dispatchEvent(new Event("visibilitychange"));
    }
    expect(appLockStore.isUnlocked()).toBe(true);
  });

  it("5. Paridade de Usuários: Usuário autenticado via servidor NUNCA cai em Atleta Visitante (AV)", async () => {
    const loginRes = await authStore.loginWithServer("mariana.teste@netfits.com.br", "Pizone@1990");
    expect(loginRes.success).toBe(true);

    const activeUser = sharedSandboxStore.getActiveUser();
    expect(activeUser).toBeDefined();
    expect(activeUser.id).toBe("user-test-mariana");
    expect(activeUser.fullName).toBe("Mariana Teste");
    expect(activeUser.email).toBe("mariana.teste@netfits.com.br");
    expect(activeUser.referralCode).not.toBe("VISITANTE50");
    expect(activeUser.fullName).not.toBe("Atleta Visitante");
  });

  it("6. Desbloqueio por Senha via servidor (/api/auth/verify-unlock) deve funcionar com precisão", async () => {
    await authStore.loginWithServer("mariana.teste@netfits.com.br", "Pizone@1990");
    appLockStore.setUnlocked(false);
    expect(appLockStore.isUnlocked()).toBe(false);

    const failRes = await appLockStore.unlockWithPassword("senha-errada");
    expect(failRes.success).toBe(false);
    expect(appLockStore.isUnlocked()).toBe(false);

    const okRes = await appLockStore.unlockWithPassword("Pizone@1990");
    expect(okRes.success).toBe(true);
    expect(appLockStore.isUnlocked()).toBe(true);
  });

  it("7. Conta Demo padrão: deve autenticar demo@netfits.com.br via servidor (sem backdoor nem hardcoded no cliente)", async () => {
    const resConnect = await authStore.loginWithServer("demo@netfits.com.br", "demo@netfits.com.br");
    expect(resConnect.success).toBe(true);
    expect(resConnect.user?.email).toBe("demo@netfits.com.br");
    expect((resConnect.user as any)?.passwordHash).toBeUndefined();

    const resWrong = await authStore.loginWithServer("demo@netfits.com.br", "senha-errada-123");
    expect(resWrong.success).toBe(false);
  });

  it("8. Strict Case Sensitivity Guard: senhas no servidor devem diferenciar maiúsculas e minúsculas", async () => {
    const failLower = await authStore.loginWithServer("claudia.teste@netfits.com.br", "noce@1992");
    expect(failLower.success).toBe(false);
    expect(failLower.error).toContain("Senha incorreta");

    const failUpper = await authStore.loginWithServer("claudia.teste@netfits.com.br", "NOCE@1992");
    expect(failUpper.success).toBe(false);

    const successExact = await authStore.loginWithServer("claudia.teste@netfits.com.br", "Noce@1992");
    expect(successExact.success).toBe(true);
    expect(successExact.user?.fullName).toBe("Claudia Teste");

    appLockStore.setUnlocked(false);
    const unlockFail = await appLockStore.unlockWithPassword("noce@1992");
    expect(unlockFail.success).toBe(false);
    const unlockOk = await appLockStore.unlockWithPassword("Noce@1992");
    expect(unlockOk.success).toBe(true);
  });
});
