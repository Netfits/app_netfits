import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { passkeyService } from "./webauthn-passkeys";
import { sharedSandboxStore } from "./shared-sandbox-store";
import { authStore } from "./auth-store";
import { nativeBridge } from "./native-bridge";
import { Capacitor } from "@capacitor/core";
import { BiometricAuth } from "@aparajita/capacitor-biometric-auth";

const SESSION_UNLOCKED_KEY = "netfits_session_unlocked_v2";
const APP_EXPLICITLY_LOCKED_KEY = "netfits_app_explicitly_locked";
const APP_LAST_ACTIVITY_KEY = "netfits_last_activity_timestamp";
const INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutos sem uso (tempo seguro para evitar bloqueios intempestivos)
const CHECKOUT_INACTIVITY_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutos em checkout

class AppLockStore {
  private unlocked: boolean = true;
  private isAuthenticatingBiometrics: boolean = false;
  private lastUnlockTimestamp: number = 0;
  private lastActivityTimestamp: number = 0;
  private listeners = new Set<() => void>();

  public recordActivity() {
    this.lastActivityTimestamp = Date.now();
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(APP_LAST_ACTIVITY_KEY, String(Date.now()));
      } catch {}
    }
  }

  constructor() {
    if (typeof window !== "undefined") {
      try {
        const isWeb = !nativeBridge.isNativePlatform();
        const hostname = window.location.hostname || "";
        const isStaging =
          hostname.includes("lhr.life") ||
          hostname.includes("localhost") ||
          hostname.includes("staging") ||
          window.location.port === "3000";

        if (isWeb || isStaging) {
          // No ambiente Web desktop e staging, mantém fluido para testes e desenvolvimento
          this.unlocked = true;
          this.recordActivity();
        } else {
          // No aplicativo móvel (iOS e Android):
          const explicitlyLocked = localStorage.getItem(APP_EXPLICITLY_LOCKED_KEY) === "true";
          const lastActivityRaw = localStorage.getItem(APP_LAST_ACTIVITY_KEY);
          const lastActivity = Number(lastActivityRaw || 0);
          const now = Date.now();
          const isCheckout =
            window.location.pathname.includes("/market") ||
            (window as any).__netfits_in_checkout === true;
          const allowedTimeout = isCheckout ? CHECKOUT_INACTIVITY_TIMEOUT_MS : INACTIVITY_TIMEOUT_MS;

          // Se for primeira inicialização ou não houver registro prévio, inicializa desbloqueado
          if (!lastActivityRaw || lastActivity === 0) {
            this.unlocked = true;
            this.recordActivity();
            localStorage.setItem(SESSION_UNLOCKED_KEY, "true");
          } else if (explicitlyLocked) {
            this.unlocked = false;
          } else if (now - lastActivity > allowedTimeout) {
            // Mais de 10 minutos sem uso: bloqueia
            this.unlocked = false;
          } else {
            this.unlocked = true;
            this.recordActivity();
          }
        }
      } catch {
        this.unlocked = true;
      }

      // Ao suspender/minimizar o app, apagar a tela ou alternar abas (iOS e Android):
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          if (this.unlocked) {
            this.recordActivity();
          }
        } else {
          // Se a validação biométrica nativa estiver em andamento (ex: Face ID modal fechando),
          // NUNCA disparar bloqueio por visibilidade (o prompt nativo causa evento de visibilidade no iOS/Android)
          if (this.isAuthenticatingBiometrics) {
            return;
          }

          // Se acabou de ser desbloqueado (menos de 30s), garante atividade fresca e não bloqueia
          if (Date.now() - this.lastUnlockTimestamp < 30000) {
            this.recordActivity();
            return;
          }

          const isWeb = !nativeBridge.isNativePlatform();
          const hostname = window.location.hostname || "";
          const isStaging =
            hostname.includes("lhr.life") ||
            hostname.includes("localhost") ||
            hostname.includes("staging") ||
            window.location.port === "3000";

          if (!isWeb && !isStaging) {
            const lastActivityRaw = localStorage.getItem(APP_LAST_ACTIVITY_KEY);
            const lastActivity = Math.max(Number(lastActivityRaw || 0), this.lastActivityTimestamp);
            const now = Date.now();
            const isCheckout =
              typeof window !== "undefined" &&
              (window.location.pathname.includes("/market") ||
                (window as any).__netfits_in_checkout === true);
            const allowedTimeout = isCheckout ? CHECKOUT_INACTIVITY_TIMEOUT_MS : INACTIVITY_TIMEOUT_MS;

            // Só bloqueia se o app já estiver desbloqueado e houver atividade prévia válida que estourou o timeout
            if (this.unlocked && lastActivity > 0 && now - lastActivity > allowedTimeout) {
              this.setUnlocked(false);
            } else {
              this.recordActivity();
            }
          }
        }
      });

      // Heartbeat contínuo de inatividade a cada 15 segundos
      setInterval(() => {
        if (this.unlocked) {
          // Se biometria estiver em andamento ou se foi desbloqueado recentemente (< 30s), não bloqueia
          if (this.isAuthenticatingBiometrics || Date.now() - this.lastUnlockTimestamp < 30000) {
            return;
          }

          const isWeb = !nativeBridge.isNativePlatform();
          const hostname = window.location.hostname || "";
          const isStaging =
            hostname.includes("lhr.life") ||
            hostname.includes("localhost") ||
            hostname.includes("staging") ||
            window.location.port === "3000";

          if (!isWeb && !isStaging) {
            const lastActivityRaw = localStorage.getItem(APP_LAST_ACTIVITY_KEY);
            const lastActivity = Math.max(Number(lastActivityRaw || 0), this.lastActivityTimestamp);
            const now = Date.now();
            const isCheckout =
              typeof window !== "undefined" &&
              (window.location.pathname.includes("/market") ||
                (window as any).__netfits_in_checkout === true);
            const allowedTimeout = isCheckout ? CHECKOUT_INACTIVITY_TIMEOUT_MS : INACTIVITY_TIMEOUT_MS;

            if (lastActivity > 0 && now - lastActivity > allowedTimeout) {
              this.setUnlocked(false);
            }
          }
        }
      }, 15000);

      // Atualiza o carimbo de atividade durante qualquer interação do usuário (throttled a cada 5s)
      let lastThrottle = 0;
      const onInteraction = () => {
        if (!this.unlocked) return;
        const now = Date.now();
        if (now - lastThrottle > 5000) {
          lastThrottle = now;
          this.recordActivity();
        }
      };

      window.addEventListener("touchstart", onInteraction, { passive: true });
      window.addEventListener("mousedown", onInteraction, { passive: true });
      window.addEventListener("keydown", onInteraction, { passive: true });
      window.addEventListener("scroll", onInteraction, { passive: true });
    } else {
      this.unlocked = true;
    }
  }

  public isBiometricsAvailable(): boolean {
    if (typeof window === "undefined") return false;
    // 1. Se estiver no aplicativo móvel nativo (iOS / Android via Capacitor):
    if (nativeBridge.isNativePlatform()) {
      const cap = (window as any).Capacitor;
      if (cap && typeof cap.isPluginAvailable === "function") {
        return Boolean(cap.isPluginAvailable("BiometricAuthNative") || cap.isPluginAvailable("BiometricAuth"));
      }
      return false;
    }
    // 2. No navegador Web desktop convencional / Safari Web:
    return typeof window.PublicKeyCredential !== "undefined";
  }

  public isUnlocked(): boolean {
    return this.unlocked;
  }

  private notify() {
    this.listeners.forEach((fn) => fn());
  }

  public subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  public getSnapshot = (): boolean => {
    return this.unlocked;
  };

  public getServerSnapshot = (): boolean => {
    return true;
  };

  /**
   * Desbloqueia a sessão ativa do usuário e persiste o acesso no dispositivo
   */
  public setUnlocked(unlocked: boolean) {
    this.unlocked = unlocked;
    if (unlocked) {
      this.lastUnlockTimestamp = Date.now();
      this.lastActivityTimestamp = Date.now();
    }
    if (typeof window !== "undefined") {
      try {
        if (unlocked) {
          localStorage.removeItem(APP_EXPLICITLY_LOCKED_KEY);
          localStorage.setItem(SESSION_UNLOCKED_KEY, "true");
          this.recordActivity();
        } else {
          localStorage.setItem(APP_EXPLICITLY_LOCKED_KEY, "true");
          localStorage.removeItem(SESSION_UNLOCKED_KEY);
        }
      } catch {}
    }
    this.notify();
  }

  /**
   * Bloqueia o aplicativo por ação intencional do usuário
   */
  public lock() {
    this.setUnlocked(false);
    toast.info("🔒 Aplicativo bloqueado com segurança.");
  }

  /**
   * Ativa modo de tolerância estendida durante o checkout (ex: copiar cartão virtual no banco)
   */
  public enterCheckoutMode() {
    if (typeof window !== "undefined") {
      (window as any).__netfits_in_checkout = true;
    }
  }

  public exitCheckoutMode() {
    if (typeof window !== "undefined") {
      (window as any).__netfits_in_checkout = false;
    }
  }

  /**
   * Desbloqueia com biometria (Hardware BiometricPrompt no Android / Touch ID / Face ID no iOS)
   * Suporta allowDeviceCredential para permitir código do iPhone caso Face ID falhe.
   */
  public async unlockWithBiometrics(): Promise<{ success: boolean; error?: string }> {
    const activeUser = sharedSandboxStore.getActiveUser();
    if (!activeUser || !activeUser.id) {
      return {
        success: false,
        error: "Nenhuma sessão ativa neste aparelho. Acesse com suas credenciais.",
      };
    }

    this.isAuthenticatingBiometrics = true;
    try {
      // 1. No aplicativo móvel nativo (iOS / Android)
      if (nativeBridge.isNativePlatform()) {
        try {
          const cap = (window as any).Capacitor;
          const nativePlugin =
            cap?.Plugins?.BiometricAuthNative ||
            cap?.Plugins?.BiometricAuth ||
            BiometricAuth;

          if (!nativePlugin || typeof nativePlugin.checkBiometry !== "function") {
            return {
              success: false,
              error: "Biometria não disponível no binário deste aparelho. Desbloqueie com sua senha cadastrada.",
            };
          }

          const check = await nativePlugin.checkBiometry().catch(() => null);
          if (check && (check as any).isAvailable) {
            await nativePlugin.authenticate({
              reason: `Confirme sua digital, Face ID ou código para acessar o Netfits (${activeUser.fullName})`,
              cancelTitle: "Cancelar",
              allowDeviceCredential: true, // Permite Face ID E código do iPhone!
              iosFallbackTitle: "Digitar Código do iPhone",
            });
            this.setUnlocked(true);
            this.recordActivity();
            sharedSandboxStore.setActiveUser(activeUser.id);
            toast.success(`👋 Olá, ${activeUser.fullName}! Acesso autorizado.`);
            return { success: true };
          } else {
            return {
              success: false,
              error: "Face ID ou Touch ID não configurado no seu celular. Desbloqueie com sua senha.",
            };
          }
        } catch (pluginErr: any) {
          console.warn("[AppLock] Biometria nativa falhou ou indisponível:", pluginErr);
          const msg = String(pluginErr?.message || "").toLowerCase();
          if (msg.includes("cancel") || pluginErr?.code === "userCancel" || msg.includes("canceled")) {
            return { success: false, error: "Validação biométrica cancelada. Digite sua senha cadastrada." };
          }
          return {
            success: false,
            error: "Biometria indisponível ou não reconhecida. Digite sua senha cadastrada.",
          };
        }
      }

      // 2. No navegador web desktop / Safari Web: utiliza WebAuthn / Passkeys
      const result = await passkeyService.authenticate(activeUser.id).catch(() => ({
        success: false,
        error: "Biometria web não configurada. Digite sua senha.",
      }));
      if (result.success) {
        this.setUnlocked(true);
        this.recordActivity();
        sharedSandboxStore.setActiveUser(activeUser.id);
        toast.success(`👋 Olá, ${activeUser.fullName}! Acesso biométrico autorizado.`);
        return { success: true };
      }
      return {
        success: false,
        error: result.error || "Biometria não reconhecida. Digite sua senha.",
      };
    } catch (err: any) {
      console.warn("[AppLock] Biometria falhou:", err);
      const msg = String(err?.message || "").toLowerCase();
      if (msg.includes("cancel") || err?.code === "userCancel" || msg.includes("canceled") || msg.includes("notallowederror")) {
        return { success: false, error: "Validação biométrica cancelada pelo usuário." };
      }
      return {
        success: false,
        error: "Biometria indisponível ou não reconhecida. Digite sua senha cadastrada.",
      };
    } finally {
      // No iOS WKWebView, a animação nativa de encerramento do modal do Face ID leva ~400-600ms.
      // Mantém a flag ativa por 1500ms para absorver qualquer evento tardio de visibilitychange
      setTimeout(() => {
        this.isAuthenticatingBiometrics = false;
      }, 1500);
    }
  }

  /**
   * Desbloqueia conferindo a senha cadastrada diretamente no servidor (/api/auth/verify-unlock)
   * Zero armazenamento ou comparação de senhas no cliente.
   */
  public async unlockWithPassword(password: string): Promise<{ success: boolean; error?: string }> {
    const cleanPwd = password.trim();
    if (!cleanPwd) {
      return { success: false, error: "Digite sua senha para desbloquear." };
    }

    const activeUser = sharedSandboxStore.getActiveUser();
    if (!activeUser || !activeUser.id || activeUser.id === "usr_visitante") {
      return { success: false, error: "Nenhuma sessão ativa neste aparelho. Acesse com suas credenciais." };
    }

    try {
      const res = await fetch("/api/auth/verify-unlock", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userId: activeUser.id,
          identifier: activeUser.email || activeUser.identifier || activeUser.id,
          password: cleanPwd,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) {
        this.setUnlocked(true);
        this.recordActivity();
        if (data.user) {
          sharedSandboxStore.hydrateAuthenticatedUser(data.user);
        } else {
          sharedSandboxStore.setActiveUser(activeUser.id);
        }
        toast.success(`👋 Olá, ${activeUser.fullName}! Acesso autorizado.`);
        return { success: true };
      }

      return {
        success: false,
        error: data?.error || "Senha incorreta. Digite sua senha pessoal cadastrada.",
      };
    } catch {
      return {
        success: false,
        error: "Não foi possível validar sua senha no servidor. Verifique sua conexão.",
      };
    }
  }

  /**
   * Desbloqueio emergencial de auto-recuperação de sessão
   */
  public forceEmergencyUnlock() {
    this.setUnlocked(true);
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem(APP_EXPLICITLY_LOCKED_KEY);
        localStorage.setItem(SESSION_UNLOCKED_KEY, "true");
        this.recordActivity();
      } catch {}
    }
    toast.success("🔓 Sessão desbloqueada com sucesso.");
  }
}

export const appLockStore = new AppLockStore();

export function useAppLock(): boolean {
  return useSyncExternalStore(
    (fn) => appLockStore.subscribe(fn),
    appLockStore.getSnapshot,
    appLockStore.getServerSnapshot
  );
}
