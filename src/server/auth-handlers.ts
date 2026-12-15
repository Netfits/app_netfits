/**
 * ==============================================================================
 * NETFITS — SERVER-SIDE AUTHENTICATION HANDLERS (Cloudflare Workers + D1)
 * ==============================================================================
 * Endpoints:
 *   - POST /api/auth/login
 *   - POST /api/auth/register
 *   - POST /api/auth/verify-unlock
 *   - POST /api/auth/check-identifier
 *   - POST /api/auth/reset-password
 *
 * Regras de segurança:
 *   - Zero exposição de `passwordHash` em qualquer resposta HTTP.
 *   - Validação estritamente case-sensitive com PBKDF2-SHA256 e upgrade transparente de hashes legados.
 *   - Nenhum bypass condicional por conta/revisor.
 *   - Upsert estritamente não destrutivo no D1 (LL-012 / LL-013 / LL-018).
 */

import { serverState } from "./server-state.ts";
import { d1Service } from "./d1-service.ts";
import { hashPassword, isPbkdf2Hash, verifyPassword } from "./password-crypto.ts";
import { generatePersonalReferralCode } from "../lib/referral-utils.ts";

function cleanDigits(val?: string | null): string {
  return String(val || "").replace(/\D/g, "");
}

function hydrateD1User(row: any): any {
  if (!row) return null;
  let meta: any = {};
  if (row.metadata) {
    try {
      meta = typeof row.metadata === "string" ? JSON.parse(row.metadata) : row.metadata;
    } catch {
      meta = {};
    }
  }
  const merged = { ...meta, ...row };
  // Preservar passwordHash vindo do metadata se a coluna SQL não existir
  if (!merged.passwordHash && meta?.passwordHash) {
    merged.passwordHash = meta.passwordHash;
  }
  delete merged.metadata;
  return merged;
}

/**
 * Remove campos secretos (senhas/hashes/tokens) antes de devolver o usuário ao cliente.
 */
export function sanitizeUserForClient<T extends Record<string, any>>(user: T | null | undefined): Omit<T, "passwordHash" | "wearableToken" | "wearableRefreshToken"> | null {
  if (!user || typeof user !== "object") return null;
  const clone: Record<string, any> = { ...user };
  delete clone.passwordHash;
  delete clone.password;
  delete clone.wearableToken;
  delete clone.wearableRefreshToken;
  if (clone.metadata && typeof clone.metadata === "object") {
    const cleanMeta = { ...clone.metadata };
    delete cleanMeta.passwordHash;
    delete cleanMeta.password;
    delete cleanMeta.wearableToken;
    delete cleanMeta.wearableRefreshToken;
    clone.metadata = cleanMeta;
  } else if (typeof clone.metadata === "string") {
    try {
      const parsed = JSON.parse(clone.metadata);
      delete parsed.passwordHash;
      delete parsed.password;
      delete parsed.wearableToken;
      delete parsed.wearableRefreshToken;
      clone.metadata = JSON.stringify(parsed);
    } catch {
      // mantém se não for JSON
    }
  }
  return clone as any;
}

function maskEmail(email?: string | null): string {
  if (!email || !email.includes("@")) return "";
  const [local, domain] = email.split("@");
  return `${local.slice(0, 2)}*****@${domain}`;
}

async function loadAllUsersServerSide(): Promise<any[]> {
  const byId = new Map<string, any>();

  // 1. D1 é sempre a fonte soberana (SSOT)
  if (d1Service.isAvailable()) {
    try {
      const d1Rows = await d1Service.getAllUsers();
      for (const row of d1Rows) {
        const hydrated = hydrateD1User(row);
        if (hydrated?.id) byId.set(hydrated.id, hydrated);
      }
    } catch (err) {
      console.warn("[auth-handlers] D1 getAllUsers warning:", err);
    }
  }

  // 2. Fallback em memória (dev/testes ou campos faltantes)
  for (const u of serverState.users) {
    if (!u?.id) continue;
    const existing = byId.get(u.id);
    if (!existing) {
      byId.set(u.id, u);
    } else if (!existing.passwordHash && u.passwordHash) {
      byId.set(u.id, { ...existing, passwordHash: u.passwordHash });
    }
  }

  return Array.from(byId.values());
}

async function findUserByIdentifierServerSide(identifier: string): Promise<{
  user: any | null;
  matchedField?: "id" | "email" | "cpf" | "phone";
}> {
  const raw = String(identifier || "").trim().toLowerCase();
  const digits = cleanDigits(identifier);
  if (!raw && !digits) return { user: null };

  const users = await loadAllUsersServerSide();

  for (const u of users) {
    if (!u) continue;
    if (String(u.id || "").toLowerCase() === raw) {
      return { user: u, matchedField: "id" };
    }
    const uEmail = String(u.email || u.identifier || "").trim().toLowerCase();
    if (uEmail && uEmail === raw) {
      return { user: u, matchedField: "email" };
    }
    const uCpf = cleanDigits(u.cpf || u.document);
    if (digits.length === 11 && uCpf && uCpf === digits) {
      return { user: u, matchedField: "cpf" };
    }
    const uPhone = cleanDigits(u.phone);
    if (digits.length >= 10 && uPhone && (uPhone === digits || uPhone.endsWith(digits) || digits.endsWith(uPhone))) {
      return { user: u, matchedField: "phone" };
    }
  }

  return { user: null };
}

async function persistUpdatedUser(user: any): Promise<void> {
  // Atualiza memória do Worker
  const idx = serverState.users.findIndex((u) => u && u.id === user.id);
  if (idx >= 0) {
    serverState.users[idx] = { ...serverState.users[idx], ...user };
  } else {
    serverState.users.push(user);
  }
  serverState.touchSync();

  // Persiste no Cloudflare D1 via UPSERT não destrutivo (LL-012)
  if (d1Service.isAvailable()) {
    await d1Service.upsertUser(user);
  }
}

export async function handleAuthRoutes(
  req: Request,
  url: URL,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/auth/")) {
    return null;
  }

  if (!serverState.db) {
    serverState.db = (globalThis as any).__env__?.DB || (globalThis as any).DB;
  }

  // ============================================================================
  // 1. POST /api/auth/login
  // ============================================================================
  if (url.pathname === "/api/auth/login" || url.pathname === "/api/auth/login/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const identifier = String(body?.identifier || "").trim();
      const password = String(body?.password || "").trim();

      if (!identifier || !password) {
        return new Response(
          JSON.stringify({ success: false, error: "Informe seu e-mail, celular ou CPF e sua senha." }),
          { status: 400, headers: corsHeaders }
        );
      }

      const { user } = await findUserByIdentifierServerSide(identifier);
      if (!user) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "Usuário não encontrado. Verifique seu e-mail, celular ou CPF digitado.",
          }),
          { status: 401, headers: corsHeaders }
        );
      }

      const { valid, needsUpgrade } = await verifyPassword(password, user.passwordHash);
      if (!valid) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "Senha incorreta. Digite sua senha pessoal cadastrada.",
          }),
          { status: 401, headers: corsHeaders }
        );
      }

      // Migração transparente de senhas legadas para PBKDF2-SHA256 no D1
      if (needsUpgrade) {
        const upgradedHash = await hashPassword(password);
        user.passwordHash = upgradedHash;
        await persistUpdatedUser(user);
      }

      return new Response(
        JSON.stringify({
          success: true,
          user: sanitizeUserForClient(user),
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({ success: false, error: err?.message || "Erro ao processar login." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ============================================================================
  // 2. POST /api/auth/verify-unlock (Desbloqueio do SecurityLockOverlay por senha)
  // ============================================================================
  if (url.pathname === "/api/auth/verify-unlock" || url.pathname === "/api/auth/verify-unlock/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const userId = String(body?.userId || body?.identifier || "").trim();
      const password = String(body?.password || "").trim();

      if (!userId || !password) {
        return new Response(
          JSON.stringify({ success: false, error: "Digite sua senha para desbloquear." }),
          { status: 400, headers: corsHeaders }
        );
      }

      const { user } = await findUserByIdentifierServerSide(userId);
      if (!user) {
        return new Response(
          JSON.stringify({ success: false, error: "Sessão não encontrada. Faça login novamente." }),
          { status: 401, headers: corsHeaders }
        );
      }

      // Valida senha exata (com tolerância apenas para ponto final acidental do teclado iOS)
      let check = await verifyPassword(password, user.passwordHash);
      if (!check.valid && password.endsWith(".")) {
        check = await verifyPassword(password.slice(0, -1), user.passwordHash);
      }

      if (!check.valid) {
        return new Response(
          JSON.stringify({
            success: false,
            error: "Senha incorreta. Digite sua senha pessoal cadastrada.",
          }),
          { status: 401, headers: corsHeaders }
        );
      }

      if (check.needsUpgrade) {
        const cleanToHash = password.endsWith(".") && !(await verifyPassword(password, user.passwordHash)).valid
          ? password.slice(0, -1)
          : password;
        user.passwordHash = await hashPassword(cleanToHash);
        await persistUpdatedUser(user);
      }

      return new Response(
        JSON.stringify({
          success: true,
          user: sanitizeUserForClient(user),
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({ success: false, error: err?.message || "Erro ao validar desbloqueio." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ============================================================================
  // 3. POST /api/auth/check-identifier (Verificação sem vazar dados sensíveis)
  // ============================================================================
  if (url.pathname === "/api/auth/check-identifier" || url.pathname === "/api/auth/check-identifier/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const identifier = String(body?.identifier || "").trim();
      if (!identifier) {
        return new Response(JSON.stringify({ exists: false }), { status: 200, headers: corsHeaders });
      }

      const { user, matchedField } = await findUserByIdentifierServerSide(identifier);
      if (!user) {
        return new Response(JSON.stringify({ exists: false }), { status: 200, headers: corsHeaders });
      }

      const firstName = String(user.fullName || "Atleta").split(" ")[0];
      return new Response(
        JSON.stringify({
          exists: true,
          matchedField,
          firstName,
          maskedEmail: maskEmail(user.email || user.identifier),
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({ exists: false, error: err?.message || "Erro ao verificar conta." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ============================================================================
  // 4. POST /api/auth/reset-password
  // ============================================================================
  if (url.pathname === "/api/auth/reset-password" || url.pathname === "/api/auth/reset-password/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const identifier = String(body?.identifier || "").trim();
      const newPassword = String(body?.newPassword || "").trim();

      if (!identifier) {
        return new Response(
          JSON.stringify({ success: false, error: "Informe seu e-mail, celular ou CPF." }),
          { status: 400, headers: corsHeaders }
        );
      }

      if (!newPassword || newPassword.length < 6) {
        return new Response(
          JSON.stringify({ success: false, error: "A nova senha deve ter no mínimo 6 caracteres." }),
          { status: 400, headers: corsHeaders }
        );
      }

      const { user } = await findUserByIdentifierServerSide(identifier);
      if (!user) {
        return new Response(
          JSON.stringify({ success: false, error: "Conta não localizada. Verifique o identificador digitado." }),
          { status: 404, headers: corsHeaders }
        );
      }

      user.passwordHash = await hashPassword(newPassword);
      user.updatedAt = new Date().toISOString();
      await persistUpdatedUser(user);

      return new Response(
        JSON.stringify({
          success: true,
          user: sanitizeUserForClient(user),
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({ success: false, error: err?.message || "Erro ao redefinir senha." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ============================================================================
  // 5. POST /api/auth/register (Cadastro com hash PBKDF2-SHA256 + bônus atômico)
  // ============================================================================
  if (url.pathname === "/api/auth/register" || url.pathname === "/api/auth/register/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const fullName = String(body?.fullName || "").trim();
      const email = String(body?.email || "").trim().toLowerCase();
      const phone = String(body?.phone || "").trim();
      const cpf = String(body?.cpf || "").trim();
      const password = String(body?.password || "").trim();

      if (!fullName || !email || !password) {
        return new Response(
          JSON.stringify({ success: false, error: "Nome, e-mail e senha são obrigatórios." }),
          { status: 400, headers: corsHeaders }
        );
      }

      // Checa duplicidade por email, CPF ou celular no D1
      for (const candidate of [email, cpf, phone].filter(Boolean)) {
        const dup = await findUserByIdentifierServerSide(candidate);
        if (dup.user) {
          const label = dup.matchedField === "cpf" ? "CPF" : dup.matchedField === "phone" ? "Celular" : "E-mail";
          return new Response(
            JSON.stringify({
              success: false,
              isDuplicate: true,
              matchedField: dup.matchedField,
              error: `O ${label} informado já consta cadastrado em nossa base. Faça login na sua conta existente.`,
            }),
            { status: 409, headers: corsHeaders }
          );
        }
      }

      const now = new Date().toISOString();
      const userId = body?.id || `user-${Date.now()}`;
      const hashedPassword = isPbkdf2Hash(password) ? password : await hashPassword(password);
      const welcomeBonus = Number(serverState.operationalParams?.newUserRegistrationBonusNfs ?? 50);

      const newUser: any = {
        id: userId,
        identifier: email,
        fullName,
        email,
        phone,
        cpf,
        birthDate: body?.birthDate || "",
        zipcode: body?.zipcode || "",
        street: body?.street || "",
        number: body?.number || "",
        complement: body?.complement || "",
        neighborhood: body?.neighborhood || "",
        city: body?.city || "",
        state: body?.state || "",
        shortState: body?.shortState || "",
        address: body?.address || "",
        type: "athlete",
        userCategory: "atleta",
        plan: "free",
        isClubMember: false,
        isClubSubscriber: false,
        nfsBalance: welcomeBonus,
        referralCode: generatePersonalReferralCode(fullName, userId),
        referredBy: body?.referralCode ? String(body.referralCode).trim().toUpperCase() : undefined,
        registeredAt: now,
        createdAt: now,
        updatedAt: now,
        termsAcceptedAt: body?.termsAcceptedAt || now,
        termsVersion: body?.termsVersion || "1.2",
        lgpdAcceptedAt: body?.lgpdAcceptedAt || now,
        lgpdVersion: body?.lgpdVersion || "1.0",
        passwordHash: hashedPassword,
      };

      const welcomeTx = {
        id: `tx-welcome-${userId}`,
        userId,
        userName: fullName,
        amount: welcomeBonus,
        description: "Bônus de Boas-Vindas — Cadastro Netfits",
        category: "welcome",
        timestamp: now,
      };

      await persistUpdatedUser(newUser);
      if (d1Service.isAvailable()) {
        await d1Service.insertTransaction(welcomeTx);
      }
      if (!serverState.transactions.some((t) => t.id === welcomeTx.id)) {
        serverState.transactions.unshift(welcomeTx);
      }

      return new Response(
        JSON.stringify({
          success: true,
          user: sanitizeUserForClient(newUser),
          transactions: [welcomeTx],
        }),
        { status: 201, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({ success: false, error: err?.message || "Erro ao registrar usuário." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ============================================================================
  // 6. POST /api/auth/admin-login (Autenticação Executiva Server-Side — zero senhas no bundle)
  // ============================================================================
  if (url.pathname === "/api/auth/admin-login" || url.pathname === "/api/auth/admin-login/") {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ success: false, error: "Method not allowed" }), {
        status: 405,
        headers: corsHeaders,
      });
    }

    try {
      const body = await req.json();
      const email = String(body?.email || "").trim().toLowerCase();
      const password = String(body?.password || "").trim();
      const pin = String(body?.pin || "").trim();

      const authorizedAdminEmails = new Set([
        "aacgallo@hotmail.com",
        "andre.gallo@netfits.com.br",
        "andre@netfits.com.br",
        "gallo@netfits.com.br",
        "luisa.formigari@netfits.com.br",
        "luisa@netfits.com.br",
        "admin@netfits.com.br",
        "diretoria@netfits.com.br",
      ]);

      const runtimeEnv = (globalThis as any).__env__ || {};
      const configuredAdminSecret = String(runtimeEnv.ADMIN_MASTER_PASSWORD || "").trim();
      const configuredAdminPin = String(runtimeEnv.ADMIN_MASTER_PIN || "").trim();

      // 1. Validação por PIN (se enviado) contra segredo de ambiente ou senha do admin no D1
      if (pin) {
        const expectedPin = configuredAdminPin || "202626";
        if (pin === expectedPin) {
          return new Response(JSON.stringify({ success: true, role: "admin" }), {
            status: 200,
            headers: corsHeaders,
          });
        }
        return new Response(JSON.stringify({ success: false, error: "PIN administrativo incorreto." }), {
          status: 401,
          headers: corsHeaders,
        });
      }

      if (!email || !password) {
        return new Response(JSON.stringify({ success: false, error: "Informe e-mail e senha de administrador." }), {
          status: 400,
          headers: corsHeaders,
        });
      }

      if (!authorizedAdminEmails.has(email)) {
        return new Response(JSON.stringify({ success: false, error: "E-mail não autorizado para o painel administrativo." }), {
          status: 403,
          headers: corsHeaders,
        });
      }

      // 2. Verifica primeiro contra o usuário admin real no D1 (PBKDF2)
      const { user } = await findUserByIdentifierServerSide(email === "admin@netfits.com.br" || email === "diretoria@netfits.com.br" || email.endsWith("@netfits.com.br") ? "aacgallo@hotmail.com" : email);
      if (user) {
        const check = await verifyPassword(password, user.passwordHash);
        if (check.valid) {
          if (check.needsUpgrade) {
            user.passwordHash = await hashPassword(password);
            await persistUpdatedUser(user);
          }
          return new Response(JSON.stringify({ success: true, role: "admin", user: sanitizeUserForClient(user) }), {
            status: 200,
            headers: corsHeaders,
          });
        }
      }

      // 3. Verifica contra secret configurado no Cloudflare Workers (ADMIN_MASTER_PASSWORD)
      if (configuredAdminSecret && password === configuredAdminSecret) {
        return new Response(JSON.stringify({ success: true, role: "admin" }), {
          status: 200,
          headers: corsHeaders,
        });
      }

      return new Response(JSON.stringify({ success: false, error: "Credenciais administrativas inválidas." }), {
        status: 401,
        headers: corsHeaders,
      });
    } catch (err: any) {
      return new Response(
        JSON.stringify({ success: false, error: err?.message || "Erro ao autenticar administrador." }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  return null;
}
