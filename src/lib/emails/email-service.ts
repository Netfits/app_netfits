/**
 * Serviço de E-mails Transacionais Netfits
 * Envio via API Oficial Resend (https://resend.com)
 * Domínio validado com SPF/DKIM: netfits.com.br
 * 100% DINÂMICO: Alimentado por dados do banco e parâmetros operacionais.
 */

import {
  renderWelcomeEmail,
  renderPasswordResetEmail,
  renderPointsCreditedEmail,
  renderShopOrderEmail,
  renderNpsEmail,
  renderClubSubscriptionEmail,
  renderReferralCompletedEmail,
  type WelcomeEmailData,
  type PasswordResetEmailData,
  type PointsCreditedEmailData,
  type ShopOrderEmailData,
  type NpsEmailData,
  type ClubSubscriptionEmailData,
  type ReferralCompletedEmailData,
} from "./templates.ts";

let runtimeResendApiKey = "";

/**
 * Injeta em runtime a chave secreta vinda do Cloudflare Workers (env.RESEND_API_KEY),
 * garantindo que nenhuma API key jamais seja gravada no código-fonte ou no Git.
 */
export function setRuntimeResendApiKey(key?: string): void {
  if (key && typeof key === "string" && key.trim()) {
    runtimeResendApiKey = key.trim();
  }
}

export function getResendApiKey(): string {
  if (runtimeResendApiKey) {
    return runtimeResendApiKey;
  }
  if (typeof globalThis !== "undefined" && (globalThis as any).__env__?.RESEND_API_KEY) {
    return String((globalThis as any).__env__.RESEND_API_KEY);
  }
  if (typeof process !== "undefined" && process.env?.RESEND_API_KEY) {
    return process.env.RESEND_API_KEY;
  }
  if (typeof import.meta !== "undefined" && (import.meta as any).env?.VITE_RESEND_API_KEY) {
    return (import.meta as any).env.VITE_RESEND_API_KEY;
  }
  return "";
}

export const RESEND_API_KEY = getResendApiKey();

export interface SendEmailPayload {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
  reply_to?: string | string[];
  apiKey?: string;
}

function htmlToPlainText(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&bull;/g, "•")
    .replace(/&rarr;/g, "->")
    .replace(/&larr;/g, "<-")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export async function sendViaResend(options: SendEmailPayload) {
  const key = options.apiKey || getResendApiKey();
  if (!key) {
    throw new Error("Chave RESEND_API_KEY não configurada nos secrets do Cloudflare Workers.");
  }

  const payload: Record<string, any> = {
    from: options.from || "Netfits <boasvindas@netfits.com.br>",
    to: Array.isArray(options.to) ? options.to : [options.to],
    subject: options.subject,
    html: options.html,
    text: options.text || htmlToPlainText(options.html),
    reply_to: options.reply_to || "contato@netfits.com.br",
  };

  const isTestEnv =
    typeof process !== "undefined" &&
    Boolean(process.env?.NODE_ENV === "test" || process.env?.VITEST || process.env?.TEST);
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });

    const data = await response.json().catch(() => ({}));
    if (response.ok) {
      return {
        ...data,
        id: data?.id || null,
        success: true,
      };
    }

    const isRetryable = response.status === 429 || response.status >= 500;
    if (isRetryable && attempt < maxAttempts) {
      const retryAfterSec = Number(response.headers?.get?.("retry-after") || 0);
      const waitMs = isTestEnv
        ? 10
        : retryAfterSec > 0 && retryAfterSec <= 5
        ? retryAfterSec * 1000
        : 650;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      continue;
    }

    throw new Error(`Erro Resend (${response.status}): ${JSON.stringify(data)}`);
  }

  throw new Error("Erro Resend: tentativas esgotadas.");
}

/**
 * 1. E-mail de Boas-Vindas Oficial (Dinâmico com dados do Usuário)
 */
export async function sendWelcomeEmail(params: WelcomeEmailData & { to: string }) {
  const html = renderWelcomeEmail(params);
  const bonus = params.bonusCadastroNfs ?? 50;

  return sendViaResend({
    to: params.to,
    subject: `Bem-vindo à Netfits! Seus +${bonus} nfs bônus já estão liberados 🚀`,
    html,
    from: "Netfits <boasvindas@netfits.com.br>",
  });
}

/**
 * 2. E-mail de Redefinição de Senha & Segurança
 */
export async function sendPasswordResetEmail(params: PasswordResetEmailData & { to: string }) {
  const html = renderPasswordResetEmail(params);

  return sendViaResend({
    to: params.to,
    subject: "Recuperação de Acesso - Netfits 🔒",
    html,
    from: "Netfits Segurança <seguranca@netfits.com.br>",
  });
}

/**
 * 3. E-mail de Pontos Creditados (+X nfs com Lote e Validade FEFO)
 */
export async function sendPointsCreditedEmail(params: PointsCreditedEmailData & { to: string }) {
  const html = renderPointsCreditedEmail(params);

  return sendViaResend({
    to: params.to,
    subject: `Boa notícia! Você acabou de receber +${params.pontos} nfs na Netfits 🎯`,
    html,
    from: "Netfits Carteira <extrato@netfits.com.br>",
  });
}

/**
 * 4. E-mail de Pedido Confirmado no Shop (Com Demonstrativo Financeiro Completo)
 */
export async function sendShopOrderConfirmedEmail(params: ShopOrderEmailData & { to: string }) {
  const html = renderShopOrderEmail(params);

  return sendViaResend({
    to: params.to,
    subject: `Pedido Confirmado! Sua compra no Netfits Shop foi aprovada (${params.numeroPedido}) 🛍️`,
    html,
    from: "Netfits Shop <pedidos@netfits.com.br>",
  });
}

/**
 * 5. E-mail de Pesquisa de Satisfação & Avaliação NPS
 */
export async function sendNpsSurveyEmail(params: NpsEmailData & { to: string }) {
  const html = renderNpsEmail(params);

  return sendViaResend({
    to: params.to,
    subject: `Como foi sua experiência na Netfits, ${params.nomeUsuario || "Atleta"}? ⭐`,
    html,
    from: "Netfits Feedback <experiencia@netfits.com.br>",
  });
}

/**
 * 6. E-mail de Assinatura do Clube Netfits (NOVO)
 */
export async function sendClubSubscriptionEmail(params: ClubSubscriptionEmailData & { to: string }) {
  const html = renderClubSubscriptionEmail(params);

  return sendViaResend({
    to: params.to,
    subject: `Assinatura Confirmada! Bem-vindo ao Clube Netfits (+${params.pontosAdesao ?? 250} nfs) 👑`,
    html,
    from: "Netfits Clube <clube@netfits.com.br>",
  });
}

/**
 * 7. E-mail de Indicação Concluída (MGM) (NOVO)
 */
export async function sendReferralCompletedEmail(params: ReferralCompletedEmailData & { to: string }) {
  const html = renderReferralCompletedEmail(params);

  return sendViaResend({
    to: params.to,
    subject: `Seu amigo ${params.nomeAmigoIndicado} entrou na Netfits! +${params.pontosCreditados ?? 50} nfs na sua carteira 🎉`,
    html,
    from: "Netfits Tribo <tribo@netfits.com.br>",
  });
}

/**
 * Dispatcher assíncrono à prova de falhas para o App Mobile / Web (Cadastro)
 */
export async function dispatchWelcomeEmailSafe(
  to: string,
  nomeUsuario: string,
  extraParams?: Partial<WelcomeEmailData>
) {
  if (!to || !to.includes("@")) return null;
  const payload: WelcomeEmailData & { to: string } = {
    to,
    nomeUsuario,
    ...extraParams,
  };

  try {
    const res = await fetch("/api/email/welcome", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchWelcomeEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendWelcomeEmail(payload);
  } catch (err) {
    console.error("[dispatchWelcomeEmailSafe] Falha no disparo do e-mail de boas-vindas:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Recuperação de Senha
 */
export async function dispatchPasswordResetEmailSafe(
  to: string,
  nomeUsuario: string,
  maskedEmail: string,
  resetLink: string
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/reset-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, nomeUsuario, maskedEmail, resetLink }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchPasswordResetEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendPasswordResetEmail({ to, nomeUsuario, maskedEmail, resetLink });
  } catch (err) {
    console.error("[dispatchPasswordResetEmailSafe] Falha no disparo de redefinição de senha:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Pontos Creditados (+X nfs)
 */
export async function dispatchPointsCreditedEmailSafe(
  to: string,
  params: PointsCreditedEmailData
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/points-credited", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, ...params }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchPointsCreditedEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendPointsCreditedEmail({ to, ...params });
  } catch (err) {
    console.error("[dispatchPointsCreditedEmailSafe] Falha no disparo de pontos creditados:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Confirmação de Pedido do Shop
 */
export async function dispatchShopOrderEmailSafe(
  to: string,
  params: ShopOrderEmailData
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/order-confirmed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, ...params }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchShopOrderEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendShopOrderConfirmedEmail({ to, ...params });
  } catch (err) {
    console.error("[dispatchShopOrderEmailSafe] Falha no disparo de confirmação de pedido:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Pesquisa de Satisfação NPS
 */
export async function dispatchNpsEmailSafe(
  to: string,
  params: NpsEmailData
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/nps-survey", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, ...params }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchNpsEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendNpsSurveyEmail({ to, ...params });
  } catch (err) {
    console.error("[dispatchNpsEmailSafe] Falha no disparo de pesquisa NPS:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Assinatura do Clube Netfits
 */
export async function dispatchClubSubscriptionEmailSafe(
  to: string,
  params: ClubSubscriptionEmailData
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/club-subscription", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, ...params }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchClubSubscriptionEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendClubSubscriptionEmail({ to, ...params });
  } catch (err) {
    console.error("[dispatchClubSubscriptionEmailSafe] Falha no disparo de e-mail do clube:", err);
    return null;
  }
}

/**
 * Dispatcher assíncrono à prova de falhas para Indicação Concluída (MGM)
 */
export async function dispatchReferralCompletedEmailSafe(
  to: string,
  params: ReferralCompletedEmailData
) {
  if (!to || !to.includes("@")) return null;
  try {
    const res = await fetch("/api/email/referral-completed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, ...params }),
    });
    if (res.ok) return await res.json();
  } catch (err) {
    console.warn("[dispatchReferralCompletedEmailSafe] Backend fetch falhou, tentando envio direto Resend:", err);
  }

  try {
    return await sendReferralCompletedEmail({ to, ...params });
  } catch (err) {
    console.error("[dispatchReferralCompletedEmailSafe] Falha no disparo de indicação concluída:", err);
    return null;
  }
}
