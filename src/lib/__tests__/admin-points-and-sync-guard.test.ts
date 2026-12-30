import { describe, it, expect, beforeEach } from "vitest";
import {
  isValidPaidOrder,
  isRedemptionTransaction,
  isReversalTransaction,
  classifyTransactionCategory,
  isInternalSystemAccount,
  normalizeUserRole,
} from "../shared-sandbox-store.ts";
import { handleSyncRoutes } from "../../server/sync-handlers.ts";
import { serverState } from "../../server/server-state.ts";

describe("Admin Points Reconciliation & Sync Balance Sovereignty Guard", () => {
  it("1. isValidPaidOrder exclui pedidos CANCELED, EXPIRED e WAITING-PAYMENT e mantém pedidos pagos/entregues", () => {
    expect(isValidPaidOrder({ status: "DELIVERED", paymentStatus: "PAID" })).toBe(true);
    expect(isValidPaidOrder({ status: "SENT", paymentStatus: "PAID" })).toBe(true);
    expect(isValidPaidOrder({ status: "PARTIALLY-DELIVERED", paymentStatus: "PAID" })).toBe(true);
    expect(isValidPaidOrder({ status: "PAID", paymentStatus: "PAID" })).toBe(true);

    // Pedidos cancelados/expirados da produção audiovisual que inflavam 30.270 nfs indevidamente
    expect(isValidPaidOrder({ status: "CANCELED", paymentStatus: "EXPIRED" })).toBe(false);
    expect(isValidPaidOrder({ status: "WAITING-PAYMENT", paymentStatus: "WAITING-PAYMENT" })).toBe(false);
    expect(isValidPaidOrder({ status: "PAID", paymentStatus: "CANCELED" })).toBe(false);
    expect(isValidPaidOrder({ status: "REFUNDED", paymentStatus: "REFUNDED" })).toBe(false);
  });

  it("2. Separa resgates efetivos de estornos contábeis no livro-razão e fecha o balde 1:1", () => {
    const txs = [
      { id: "tx-welcome-1", amount: 50, category: "welcome", description: "Bônus de Boas-Vindas" },
      { id: "tx-mkp-earn-1", amount: 1000, category: "shop", description: "Cashback compra Mkplace" },
      { id: "tx-mkp-refund-1", amount: -227, category: "shop_refund", description: "Estorno de Cashback: Pedido Cancelado" },
      { id: "tx-promo-1", amount: 10000, category: "campaign", description: "Bonificação Promocional Marketing" },
      { id: "tx-promo-1-estorno", amount: -10000, category: "campaign", description: "↩️ Estorno Bonificação Promocional Marketing" },
      { id: "tx-mkp-spend-SOP", amount: -50, category: "shop", description: "🛍️ Resgate compra Mkplace Pedido #SOP0711045469" },
      { id: "tx-mkp-spend-ZJR", amount: -189, category: "shop", description: "🛍️ Resgate compra Mkplace Pedido #ZJR0723017538" },
    ];

    const redemptions = txs.filter(isRedemptionTransaction);
    const reversals = txs.filter(isReversalTransaction);
    const positives = txs.filter((t) => t.amount > 0);

    const totalRedeemed = redemptions.reduce((acc, t) => acc + Math.abs(t.amount), 0);
    const totalReversals = reversals.reduce((acc, t) => acc + Math.abs(t.amount), 0);
    const totalNetIssued = positives.reduce((acc, t) => acc + t.amount, 0) - totalReversals;
    const finalBucket = totalNetIssued - totalRedeemed;
    const ledgerSum = txs.reduce((acc, t) => acc + t.amount, 0);

    expect(totalRedeemed).toBe(239);
    expect(totalReversals).toBe(10227);
    expect(totalNetIssued).toBe(823);
    expect(finalBucket).toBe(ledgerSum);
    expect(finalBucket).toBe(584);

    // Estratificação líquida por categoria deve zerar a campanha estornada (+10000 - 10000 = 0)
    const byCat: Record<string, number> = {};
    positives.forEach((t) => {
      const c = classifyTransactionCategory(t);
      byCat[c] = (byCat[c] || 0) + t.amount;
    });
    reversals.forEach((t) => {
      const c = classifyTransactionCategory(t);
      byCat[c] = Math.max(0, (byCat[c] || 0) - Math.abs(t.amount));
    });
    expect(byCat.other || 0).toBe(0);
    expect(byCat.shop).toBe(773);
    expect(Object.values(byCat).reduce((a, b) => a + b, 0)).toBe(totalNetIssued);
  });

  it("2b. Quizzes com palavras 'Shop', 'Comprar' ou 'Selos' no título são classificados em 'feed' (nunca 'shop' ou 'badge')", () => {
    expect(
      classifyTransactionCategory({
        id: "tx-feed-1794649604904-64",
        category: "feed",
        description: "Desafio Quiz Concluído: Quiz Diário: Como Comprar no Shop Gera Pontos: 4 netfits por R$ 1 no Extrato (Time Netfits)",
        amount: 5,
      })
    ).toBe("feed");

    expect(
      classifyTransactionCategory({
        id: "tx-quiz-user-1793578988883-quiz-cal-dia-11-habitos",
        category: "badge",
        description: "Desafio Quiz Concluído: Quiz Diário: Acompanhe sua Evolução: Rituais Diários, Sequências e Selos (Time Netfits)",
        amount: 5,
      })
    ).toBe("feed");

    // Selo oficial real continua em 'badge'
    expect(
      classifyTransactionCategory({
        id: "tx-badge-usr_carlos_formigari-primeira_compra",
        category: "badge",
        description: "🏆 Selo Conquistado: Primeiro Cashback",
        amount: 40,
      })
    ).toBe("badge");
  });

  it("2c. Identifica contas internas/arquivadas e normaliza papéis de usuários com type indefinido no D1", () => {
    expect(isInternalSystemAccount({ id: "usr_apple_review", fullName: "Conta Arquivada" })).toBe(true);
    expect(isInternalSystemAccount({ id: "usr_demo_netfits", email: "demo@netfits.com.br" })).toBe(true);
    expect(isInternalSystemAccount({ id: "usr_andre", email: "aacgallo@hotmail.com", fullName: "André Gallo" })).toBe(false);

    expect(normalizeUserRole({ type: undefined, userCategory: "atleta" })).toBe("athlete");
    expect(normalizeUserRole({ type: "admin", userCategory: "atleta" })).toBe("admin");
    expect(normalizeUserRole({ type: undefined, userCategory: "associado" })).toBe("associado");
    expect(normalizeUserRole({ type: undefined, userCategory: "parceiro" })).toBe("partner");
  });

  describe("3. POST /api/users-sync Balance Sovereignty Guard (LL-018)", () => {
    beforeEach(() => {
      serverState.users = [
        {
          id: "usr_luisa_guard",
          fullName: "Luisa Ferreira Formigari",
          email: "luisa.guard@netfits.com.br",
          nfsBalance: 115,
          referralCode: "NET-8584",
        },
      ];
      serverState.transactions = [
        {
          id: "tx-luisa-existing",
          userId: "usr_luisa_guard",
          userName: "Luisa Ferreira Formigari",
          amount: 115,
          category: "welcome",
          description: "Saldo consolidado",
          timestamp: "2026-11-01T00:00:00Z",
        },
      ];
    });

    it("Cache/localStorage antigo do cliente NUNCA deve rebaixar nfsBalance existente no servidor", async () => {
      const req = new Request("https://www.netfits.com.br/api/users-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user: {
            id: "usr_luisa_guard",
            fullName: "Luisa Ferreira Formigari",
            email: "luisa.guard@netfits.com.br",
            nfsBalance: 80, // cache antigo
          },
          transactions: [
            {
              id: "tx-luisa-existing",
              userId: "usr_luisa_guard",
              amount: 115,
              category: "welcome",
              description: "Saldo consolidado",
              timestamp: "2026-11-01T00:00:00Z",
            },
          ],
        }),
      });

      const res = await handleSyncRoutes(req, new URL(req.url), {});
      expect(res?.status).toBe(200);
      const updated = serverState.users.find((u) => u.id === "usr_luisa_guard");
      expect(updated?.nfsBalance).toBe(115);
    });

    it("Nova transação imutável enviada no POST /api/users-sync aplica delta atomicamente sobre o saldo soberano", async () => {
      const req = new Request("https://www.netfits.com.br/api/users-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          user: {
            id: "usr_luisa_guard",
            fullName: "Luisa Ferreira Formigari",
            email: "luisa.guard@netfits.com.br",
            nfsBalance: 80, // mesmo que cliente envie cache antigo
          },
          transactions: [
            {
              id: "tx-luisa-new-quiz-5",
              userId: "usr_luisa_guard",
              amount: 5,
              category: "quiz",
              description: "Quiz Diário concluído",
              timestamp: "2026-12-30T15:00:00Z",
            },
          ],
        }),
      });

      const res = await handleSyncRoutes(req, new URL(req.url), {});
      expect(res?.status).toBe(200);
      const updated = serverState.users.find((u) => u.id === "usr_luisa_guard");
      expect(updated?.nfsBalance).toBe(120); // 115 soberano + 5 da nova transação
    });
  });
});
