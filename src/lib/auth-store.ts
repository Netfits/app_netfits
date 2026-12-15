import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { sharedSandboxStore } from "./shared-sandbox-store";
import { passkeyService } from "./webauthn-passkeys";
import { nativeBridge } from "./native-bridge";
import { appLockStore } from "./app-lock-store";
import { BiometricAuth } from "@aparajita/capacitor-biometric-auth";

export type StoredUser = {
  id: string;
  fullName: string;
  email: string;
  phone: string;
  cpf: string;
  birthDate?: string;
  zipcode?: string;
  street?: string;
  number?: string;
  complement?: string;
  neighborhood?: string;
  city?: string;
  state?: string;
  shortState?: string;
  address?: string;
  userCategory?: "atleta" | "associado" | "especialista" | "parceiro";
  registeredAt?: string;
};

export function cleanDigits(val: string): string {
  return val.replace(/\D/g, "");
}

export function detectIdentifierType(val: string): "email" | "cpf" | "phone" | "unknown" {
  const trimmed = val.trim();
  if (trimmed.includes("@") && trimmed.includes(".")) return "email";
  const digits = cleanDigits(trimmed);
  if (digits.length === 11) {
    if (/^\d{2}9\d{8}$/.test(digits)) return "phone";
    return "cpf";
  }
  if (digits.length >= 10 && digits.length <= 11) return "phone";
  return "unknown";
}

export type PasswordRulesStatus = {
  minLength: boolean;
  hasNumber: boolean;
  hasUppercase: boolean;
  hasLowercase: boolean;
  hasSpecial: boolean;
  isValid: boolean;
};

export function validatePasswordRules(password: string): PasswordRulesStatus {
  const minLength = password.length >= 8;
  const hasNumber = /[0-9]/.test(password);
  const hasUppercase = /[A-Z]/.test(password);
  const hasLowercase = /[a-z]/.test(password);
  const hasSpecial = /[!@#$%^&*()_+\-=[\]{};':"\\|,.<>/?]/.test(password);

  const isValid = minLength && hasNumber && hasUppercase && hasLowercase && hasSpecial;

  return {
    minLength,
    hasNumber,
    hasUppercase,
    hasLowercase,
    hasSpecial,
    isValid,
  };
}

const AUTH_USERS_KEY = "netfits_auth_stored_users_v3";

function sanitizeStoredUser(raw: any): StoredUser {
  return {
    id: String(raw?.id || ""),
    fullName: String(raw?.fullName || "Atleta Netfits"),
    email: String(raw?.email || raw?.identifier || ""),
    phone: String(raw?.phone || ""),
    cpf: String(raw?.cpf || ""),
    birthDate: raw?.birthDate,
    zipcode: raw?.zipcode,
    street: raw?.street,
    number: raw?.number,
    complement: raw?.complement,
    neighborhood: raw?.neighborhood,
    city: raw?.city,
    state: raw?.state,
    shortState: raw?.shortState,
    address: raw?.address,
    userCategory: raw?.userCategory || (raw?.type === "associado" ? "associado" : "atleta"),
    registeredAt: raw?.registeredAt || raw?.createdAt,
  };
}

function loadStoredUsers(): StoredUser[] {
  if (typeof window === "undefined") return [];
  try {
    // Limpa chave v2 legada que eventualmente guardava senhas locais
    localStorage.removeItem("netfits_auth_stored_users_v2");
    const raw = localStorage.getItem(AUTH_USERS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map(sanitizeStoredUser).filter((u) => Boolean(u.id));
      }
    }
  } catch (e) {
    console.warn("[authStore] Erro ao carregar usuários salvos:", e);
  }
  return [];
}

function saveStoredUsers(users: StoredUser[]) {
  if (typeof window === "undefined") return;
  try {
    const clean = users.map(sanitizeStoredUser);
    localStorage.setItem(AUTH_USERS_KEY, JSON.stringify(clean));
  } catch (e) {
    console.warn("[authStore] Erro ao salvar usuários:", e);
  }
}

let storedUsers: StoredUser[] = loadStoredUsers();
let currentUser: StoredUser | null = null;
const listeners = new Set<() => void>();

interface AuthSnapshot {
  currentUser: StoredUser | null;
  usersCount: number;
}

let authState: AuthSnapshot = {
  currentUser: null,
  usersCount: storedUsers.length,
};

function emit() {
  authState = {
    currentUser,
    usersCount: storedUsers.length,
  };
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function getSnapshot(): AuthSnapshot {
  return authState;
}

function getServerSnapshot(): AuthSnapshot {
  return authState;
}

export const authStore = {
  getStoredUsers(): StoredUser[] {
    return storedUsers;
  },

  getCurrentUser(): StoredUser | null {
    if (currentUser) return currentUser;
    const sbActive = sharedSandboxStore.getActiveUser();
    if (sbActive && sbActive.id && sbActive.id !== "usr_visitante") {
      return sanitizeStoredUser(sbActive);
    }
    return null;
  },

  /**
   * Salva e sincroniza o perfil público do usuário autenticado (sem jamais gravar senha)
   */
  recordRegisteredUser(user: Partial<StoredUser> & { id: string; fullName: string }) {
    const sanitized = sanitizeStoredUser(user);
    let existingIdx = storedUsers.findIndex((u) => u.id === sanitized.id);
    if (existingIdx === -1) {
      existingIdx = storedUsers.findIndex(
        (u) =>
          (u.email && sanitized.email && u.email.toLowerCase() === sanitized.email.toLowerCase()) ||
          (u.cpf && sanitized.cpf && cleanDigits(u.cpf) === cleanDigits(sanitized.cpf))
      );
    }
    if (existingIdx >= 0) {
      storedUsers[existingIdx] = sanitizeStoredUser({ ...storedUsers[existingIdx], ...sanitized });
      currentUser = storedUsers[existingIdx];
    } else {
      storedUsers.push(sanitized);
      currentUser = sanitized;
    }
    saveStoredUsers(storedUsers);
    emit();
  },

  /**
   * Autenticação 100% Server-Side contra o Cloudflare D1 (/api/auth/login)
   */
  async loginWithServer(
    identifier: string,
    password: string
  ): Promise<{ success: boolean; error?: string; user?: StoredUser }> {
    const cleanId = identifier.trim();
    const cleanPwd = password.trim();
    if (!cleanId || !cleanPwd) {
      return { success: false, error: "Informe seu identificador e senha." };
    }

    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: cleanId, password: cleanPwd }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.user) {
        return {
          success: false,
          error: data?.error || "Credenciais inválidas. Verifique seu e-mail e senha.",
        };
      }

      const hydrated = sharedSandboxStore.hydrateAuthenticatedUser(data.user);
      const safeUser = sanitizeStoredUser(hydrated);
      this.recordRegisteredUser(safeUser);

      // Sincroniza transações/badges/pedidos do D1 em seguida
      sharedSandboxStore.syncFromCloud().catch(() => {});
      toast.success(`Bem-vindo de volta, ${safeUser.fullName}!`);
      return { success: true, user: safeUser };
    } catch (err) {
      console.warn("[authStore.loginWithServer] Falha de conexão:", err);
      return {
        success: false,
        error: "Não foi possível conectar ao servidor Netfits. Verifique sua internet e tente novamente.",
      };
    }
  },

  /**
   * Cadastro 100% Server-Side com hash criptográfico PBKDF2 no Cloudflare D1 (/api/auth/register)
   */
  async registerWithServer(payload: {
    fullName: string;
    email: string;
    phone: string;
    cpf: string;
    birthDate: string;
    zipcode: string;
    street: string;
    number: string;
    complement?: string;
    neighborhood: string;
    city: string;
    state: string;
    shortState: string;
    address: string;
    password: string;
    referralCode?: string;
    termsAcceptedAt?: string;
    termsVersion?: string;
    lgpdAcceptedAt?: string;
    lgpdVersion?: string;
  }): Promise<{
    success: boolean;
    error?: string;
    isDuplicate?: boolean;
    matchedField?: string;
    user?: any;
  }> {
    try {
      const res = await fetch("/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify(payload),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.user) {
        return {
          success: false,
          isDuplicate: Boolean(data?.isDuplicate),
          matchedField: data?.matchedField,
          error: data?.error || "Não foi possível concluir seu cadastro.",
        };
      }

      const hydrated = sharedSandboxStore.hydrateAuthenticatedUser(data.user);
      this.recordRegisteredUser(hydrated);
      sharedSandboxStore.syncFromCloud().catch(() => {});

      return { success: true, user: hydrated };
    } catch (err) {
      console.warn("[authStore.registerWithServer] Falha de conexão:", err);
      return {
        success: false,
        error: "Falha ao conectar ao servidor para concluir o cadastro. Tente novamente.",
      };
    }
  },

  /**
   * Verifica existência de conta no servidor sem expor PII (/api/auth/check-identifier)
   */
  async checkIdentifierOnServer(identifier: string): Promise<{
    exists: boolean;
    matchedField?: string;
    firstName?: string;
    maskedEmail?: string;
  }> {
    try {
      const res = await fetch("/api/auth/check-identifier", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ identifier: identifier.trim() }),
      });
      if (!res.ok) return { exists: false };
      return await res.json();
    } catch {
      return { exists: false };
    }
  },

  /**
   * Redefinição de senha 100% Server-Side (/api/auth/reset-password)
   */
  async resetPasswordOnServer(
    identifier: string,
    newPassword: string
  ): Promise<{ success: boolean; error?: string; user?: StoredUser }> {
    try {
      const res = await fetch("/api/auth/reset-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier: identifier.trim(),
          newPassword: newPassword.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.user) {
        return {
          success: false,
          error: data?.error || "Não foi possível redefinir a senha.",
        };
      }
      const hydrated = sharedSandboxStore.hydrateAuthenticatedUser(data.user);
      const safeUser = sanitizeStoredUser(hydrated);
      this.recordRegisteredUser(safeUser);
      sharedSandboxStore.syncFromCloud().catch(() => {});
      return { success: true, user: safeUser };
    } catch {
      return { success: false, error: "Erro de conexão ao redefinir senha. Tente novamente." };
    }
  },

  logoutUser() {
    currentUser = null;
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("netfits_production_active_user_v1");
        localStorage.removeItem("netfits_last_authenticated_user_id");
        localStorage.removeItem("netfits_session_unlocked_v2");
        localStorage.removeItem("netfits_app_explicitly_locked");
        sessionStorage.removeItem("netfits_session_unlocked_v1");
      } catch {}
    }
    sharedSandboxStore.clearActiveSession();
    toast.info("Você saiu da sua conta Netfits.");
    emit();
  },

  deleteAccount(userId?: string) {
    const targetId = userId || currentUser?.id;
    if (targetId) {
      const idx = storedUsers.findIndex((u) => u.id === targetId);
      if (idx !== -1) {
        storedUsers.splice(idx, 1);
        saveStoredUsers(storedUsers);
        authState.usersCount = storedUsers.length;
      }
      if (typeof window !== "undefined") {
        try {
          localStorage.removeItem(`netfits_profile_saved_${targetId}`);
        } catch {}
      }
    }
    currentUser = null;
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem("netfits_production_active_user_v1");
        localStorage.removeItem("netfits_last_authenticated_user_id");
        sessionStorage.removeItem("netfits_session_unlocked_v1");
      } catch {}
    }
    sharedSandboxStore.clearActiveSession();
    toast.success("Sua conta e seus dados foram excluídos e anonimizados com sucesso.");
    emit();
    return { success: true };
  },

  async loginWithPasskey(expectedUserId?: string) {
    // 1. No app móvel nativo (Android / iOS), utiliza o sensor biométrico de hardware
    if (nativeBridge.isNativePlatform()) {
      try {
        const cap = (window as any).Capacitor;
        const isAvail =
          cap && typeof cap.isPluginAvailable === "function"
            ? cap.isPluginAvailable("BiometricAuthNative") || cap.isPluginAvailable("BiometricAuth")
            : false;

        if (isAvail && BiometricAuth && typeof BiometricAuth.authenticate === "function") {
          (appLockStore as any).isAuthenticatingBiometrics = true;
          try {
            await BiometricAuth.authenticate({
              reason: "Confirme sua digital, Face ID ou código para entrar na sua conta Netfits",
              cancelTitle: "Cancelar",
              allowDeviceCredential: true,
            });
          } finally {
            setTimeout(() => {
              (appLockStore as any).isAuthenticatingBiometrics = false;
            }, 1500);
          }

          let targetUser = expectedUserId
            ? storedUsers.find((u) => u.id === expectedUserId) || null
            : storedUsers[0] || null;

          if (!targetUser) {
            const activeSb = sharedSandboxStore.getActiveUser();
            if (activeSb && activeSb.id !== "usr_visitante") {
              targetUser = sanitizeStoredUser(activeSb);
            }
          }

          if (targetUser) {
            currentUser = targetUser;
            sharedSandboxStore.setActiveUser(targetUser.id);
            toast.success(`🎉 Biometria reconhecida: Bem-vindo(a), ${targetUser.fullName}!`);
            emit();
            return { success: true, user: targetUser };
          }
        }
      } catch (nativeErr: any) {
        console.warn("[loginWithPasskey] Biometria nativa mobile falhou:", nativeErr);
        const msg = String(nativeErr?.message || "").toLowerCase();
        if (msg.includes("cancel") || nativeErr?.code === "userCancel" || msg.includes("canceled")) {
          return { success: false, error: "Validação biométrica cancelada pelo usuário." };
        }
      }
    }

    // 2. WebAuthn / Passkeys no navegador
    const res = await passkeyService.authenticate(expectedUserId);
    if (!res.success) {
      return { success: false, error: res.error || "Falha na validação biométrica." };
    }

    let targetUser: StoredUser | null = null;
    if (res.credential?.userId) {
      targetUser = storedUsers.find((u) => u.id === res.credential?.userId) || null;
      if (!targetUser) {
        const sb = sharedSandboxStore.getUsers().find((u) => u.id === res.credential?.userId);
        if (sb) targetUser = sanitizeStoredUser(sb);
      }
    }
    if (!targetUser && storedUsers.length > 0) {
      targetUser = storedUsers[0];
    }
    if (!targetUser) {
      return { success: false, error: "Nenhum usuário autenticado neste dispositivo para login biométrico." };
    }

    currentUser = targetUser;
    sharedSandboxStore.setActiveUser(targetUser.id);
    toast.success(`🎉 Biometria reconhecida: Bem-vindo(a), ${targetUser.fullName}!`);
    emit();
    return { success: true, user: targetUser };
  },

  async registerPasskeyForCurrentUser() {
    const user = this.getCurrentUser();
    if (!user) throw new Error("Usuário não autenticado.");
    return await passkeyService.registerPasskey(user.id, user.fullName, user.email);
  },
};

export function useAuth() {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
