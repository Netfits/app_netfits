import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { handleRockRoutes } from "../../server/rock-handlers.ts";
import { serverState } from "../../server/server-state.ts";
import { setRuntimeResendApiKey } from "../emails/email-service.ts";

/**
 * Mock fiel do Cloudflare D1 em memória para validar idempotência SSOT de pedidos e e-mails
 * sem jamais tocar na nuvem de produção (LL-018).
 */
function createMockD1Database() {
  const orders = new Map<string, any>();
  const transactions = new Map<string, any>();
  const emailLogs = new Map<string, any>();
  const users = new Map<string, any>();

  return {
    _tables: { orders, transactions, emailLogs, users },
    prepare(sql: string) {
      let bindings: any[] = [];
      const stmt = {
        bind(...args: any[]) {
          bindings = args;
          return stmt;
        },
        async first() {
          const normalized = sql.replace(/\s+/g, " ").trim().toUpperCase();
          if (normalized.startsWith("SELECT * FROM ORDERS WHERE ID = ?")) {
            return orders.get(String(bindings[0])) || null;
          }
          if (normalized.startsWith("SELECT * FROM TRANSACTIONS WHERE ID = ?")) {
            return transactions.get(String(bindings[0])) || null;
          }
          if (normalized.startsWith("SELECT STATUS, SENTAT FROM ORDER_EMAIL_LOGS")) {
            return emailLogs.get(`${bindings[0]}::${bindings[1]}`) || null;
          }
          if (normalized.startsWith("SELECT * FROM USERS")) {
            return users.get(String(bindings[0])) || null;
          }
          return null;
        },
        async all() {
          const normalized = sql.replace(/\s+/g, " ").trim().toUpperCase();
          if (normalized.startsWith("SELECT * FROM ORDER_EMAIL_LOGS WHERE ORDERREF = ?")) {
            const ref = String(bindings[0]);
            const results = Array.from(emailLogs.values()).filter((r) => r.orderRef === ref);
            return { results };
          }
          return { results: [] };
        },
        async run() {
          const normalized = sql.replace(/\s+/g, " ").trim().toUpperCase();
          if (normalized.startsWith("CREATE TABLE")) {
            return { success: true, meta: { changes: 0 } };
          }
          if (normalized.startsWith("INSERT INTO ORDERS")) {
            const [
              id,
              orderRef,
              type,
              status,
              paymentStatus,
              storeId,
              customerId,
              customerCpf,
              customerEmail,
              customerName,
              totalBrl,
              finalPrice,
              pointsDiscountBrl,
              pointsRedeemed,
              cashbackNfs,
              rawPayload,
              createdAt,
              updatedAt,
            ] = bindings;
            orders.set(String(id), {
              id,
              orderRef,
              type,
              status,
              paymentStatus,
              storeId,
              customerId,
              customerCpf,
              customerEmail,
              customerName,
              totalBrl,
              finalPrice,
              pointsDiscountBrl,
              pointsRedeemed,
              cashbackNfs,
              rawPayload,
              createdAt,
              updatedAt,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith("INSERT INTO TRANSACTIONS")) {
            const [id, userId, userName, amount, description, category, timestamp, orderRef] = bindings;
            if (!transactions.has(String(id))) {
              transactions.set(String(id), {
                id,
                userId,
                userName,
                amount,
                description,
                category,
                timestamp,
                orderRef,
              });
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (normalized.startsWith("UPDATE USERS SET NFSBALANCE")) {
            const [balance, updatedAt, id] = bindings;
            const u = users.get(String(id)) || { id };
            u.nfsBalance = balance;
            u.updatedAt = updatedAt;
            users.set(String(id), u);
            return { success: true, meta: { changes: 1 } };
          }
          if (
            normalized.startsWith("INSERT INTO ORDER_EMAIL_LOGS") &&
            normalized.includes("ON CONFLICT(ORDERREF, EMAILTYPE) DO NOTHING")
          ) {
            const [id, orderRef, emailType, recipient, sentAt] = bindings;
            const key = `${orderRef}::${emailType}`;
            if (emailLogs.has(key)) {
              return { success: true, meta: { changes: 0 } };
            }
            emailLogs.set(key, {
              id,
              orderRef,
              emailType,
              recipient,
              status: "SENDING",
              resendId: null,
              errorMessage: null,
              sentAt,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (normalized.startsWith("UPDATE ORDER_EMAIL_LOGS SET STATUS = 'SENDING'")) {
            const [recipient, sentAt, orderRef, emailType] = bindings;
            const key = `${orderRef}::${emailType}`;
            const existing = emailLogs.get(key);
            if (!existing || existing.status === "SENT") {
              return { success: true, meta: { changes: 0 } };
            }
            emailLogs.set(key, {
              ...existing,
              recipient,
              status: "SENDING",
              errorMessage: null,
              sentAt,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (
            normalized.startsWith("INSERT INTO ORDER_EMAIL_LOGS") &&
            normalized.includes("VALUES (?, ?, ?, ?, ?, 'SENT'")
          ) {
            const [id, orderRef, emailType, recipient, resendId, sentAt] = bindings;
            const key = `${orderRef}::${emailType}`;
            emailLogs.set(key, {
              id,
              orderRef,
              emailType,
              recipient,
              resendId,
              status: "SENT",
              errorMessage: null,
              sentAt,
            });
            return { success: true, meta: { changes: 1 } };
          }
          if (
            normalized.startsWith("INSERT INTO ORDER_EMAIL_LOGS") &&
            normalized.includes("VALUES (?, ?, ?, ?, 'FAILED'")
          ) {
            const [id, orderRef, emailType, recipient, errorMessage, sentAt] = bindings;
            const key = `${orderRef}::${emailType}`;
            const existing = emailLogs.get(key);
            if (existing?.status === "SENT") {
              return { success: true, meta: { changes: 0 } };
            }
            emailLogs.set(key, {
              id,
              orderRef,
              emailType,
              recipient,
              resendId: existing?.resendId || null,
              status: "FAILED",
              errorMessage,
              sentAt,
            });
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        },
      };
      return stmt;
    },
  };
}

describe("Rock Webhook — Idempotência SSOT de E-mails no Cloudflare D1 (Red Team Guard)", () => {
  const TEST_API_KEY = "sec_nfs_mkplace_default_2026";
  const TEST_USER_ID = "usr_email_idemp_test";
  let mockDb: ReturnType<typeof createMockD1Database>;
  let sentEmails: Array<{ to: string[]; subject: string; html: string }>;
  let fetchSpy: any;

  beforeEach(() => {
    mockDb = createMockD1Database();
    serverState.db = mockDb;
    setRuntimeResendApiKey("re_test_mock_key_never_real");

    serverState.users = [
      {
        id: TEST_USER_ID,
        fullName: "André Teste Idempotência",
        email: "andre.idemp@netfits.com.br",
        cpf: "12345678901",
        nfsBalance: 1000,
        isClubMember: false,
      },
    ];
    serverState.transactions = [];
    serverState.receivedOrders = [];

    sentEmails = [];
    fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url || "";
      if (url.includes("api.resend.com/emails")) {
        const body = JSON.parse(String(init?.body || "{}"));
        sentEmails.push({ to: body.to, subject: body.subject, html: body.html });
        // Resend API real retorna APENAS { id: "re_..." }, SEM propriedade .success
        return new Response(JSON.stringify({ id: `re_mock_${sentEmails.length}` }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("api.github.com/gists")) {
        return new Response(
          JSON.stringify({ files: { "netfits_orders.json": { content: JSON.stringify({ orders: [] }) } } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
  });

  afterEach(() => {
    fetchSpy?.mockRestore();
    serverState.db = null;
  });

  function buildOrderRequest(orderId: string, status: string, extra?: Record<string, any>) {
    const payload = {
      _id: orderId,
      orderRef: orderId,
      type: "ORDER",
      status,
      paymentStatus: status === "WAITING-PAYMENT" ? "WAITING-PAYMENT" : "PAID",
      createdAt: "2026-12-08T20:20:10.906Z",
      paidAt: "2026-12-08T20:20:30.600Z",
      updatedAt: extra?.updatedAt || "2026-12-08T20:20:30.600Z",
      customer: {
        ref: TEST_USER_ID,
        name: "André Teste Idempotência",
        email: "andre.idemp@netfits.com.br",
        document: "12345678901",
      },
      summary: {
        total: 161.52,
        finalPrice: 161.52,
      },
      items: [
        {
          id: "item-whey",
          name: "Whey Protein Concentrado Max Titanium 900g",
          sellerName: "Magalu",
          finalPrice: 161.52,
          quantity: 1,
        },
      ],
      ...extra,
    };

    return new Request("https://www.netfits.com.br/api/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": TEST_API_KEY,
      },
      body: JSON.stringify(payload),
    });
  }

  it("1. PAID deve enviar Compra + Pontos com data real (08/12/2026) e gravar flags true no D1 mesmo sem res.success da Resend", async () => {
    const orderId = "ORD-EMAIL-FLOW-001";
    const req = buildOrderRequest(orderId, "PAID");
    const res = await handleRockRoutes(req, new URL(req.url), serverState.getCorsHeaders());

    expect(res?.status).toBe(200);
    expect(sentEmails).toHaveLength(2);
    expect(sentEmails[0].subject).toContain("Pedido Confirmado");
    expect(sentEmails[0].html).toContain("08/12/2026");
    expect(sentEmails[1].subject).toContain("+646 nfs");
    expect(sentEmails[1].html).toContain("08/12/2026");

    // Verifica persistência SSOT em order_email_logs no D1
    expect(mockDb._tables.emailLogs.get(`${orderId}::order_confirmed`)?.status).toBe("SENT");
    expect(mockDb._tables.emailLogs.get(`${orderId}::order_confirmed`)?.resendId).toBe("re_mock_1");
    expect(mockDb._tables.emailLogs.get(`${orderId}::cashback_credited`)?.status).toBe("SENT");
    expect(mockDb._tables.emailLogs.get(`${orderId}::cashback_credited`)?.resendId).toBe("re_mock_2");

    // Verifica persistência atualizada na tabela orders do D1
    const d1Order = mockDb._tables.orders.get(orderId);
    const parsedRaw = JSON.parse(d1Order.rawPayload);
    expect(parsedRaw.netfitsProcessing.orderEmailSent).toBe(true);
    expect(parsedRaw.netfitsProcessing.cashbackEmailSent).toBe(true);
    expect(parsedRaw.netfitsProcessing.npsEmailSent).toBe(false);
  });

  it("2. DELIVERED dias depois NÃO reenvia Compra nem Pontos — envia APENAS NPS; replay de DELIVERED envia ZERO e-mails", async () => {
    const orderId = "ORD-EMAIL-FLOW-002";

    // Passo A: PAID em 08/12
    const reqPaid = buildOrderRequest(orderId, "PAID");
    await handleRockRoutes(reqPaid, new URL(reqPaid.url), serverState.getCorsHeaders());
    expect(sentEmails).toHaveLength(2);

    // Simula novo Cloudflare Isolate sem memória local (apenas D1 SSOT)
    serverState.receivedOrders = [];

    // Passo B: DELIVERED em 16/12
    const reqDelivered = buildOrderRequest(orderId, "DELIVERED", {
      updatedAt: "2026-12-16T20:05:11.786Z",
    });
    const resDel = await handleRockRoutes(reqDelivered, new URL(reqDelivered.url), serverState.getCorsHeaders());
    expect(resDel?.status).toBe(200);

    // Apenas +1 e-mail (NPS) deve ter sido disparado
    expect(sentEmails).toHaveLength(3);
    expect(sentEmails[2].subject).toContain("Como foi sua experiência");
    expect(mockDb._tables.emailLogs.get(`${orderId}::nps_survey`)?.status).toBe("SENT");

    // Passo C: Replay do webhook DELIVERED deve disparar ZERO novos e-mails
    const reqReplay = buildOrderRequest(orderId, "DELIVERED", {
      updatedAt: "2026-12-16T20:10:00.000Z",
    });
    await handleRockRoutes(reqReplay, new URL(reqReplay.url), serverState.getCorsHeaders());
    expect(sentEmails).toHaveLength(3);
  });

  it("3. Resiliência contra HTTP 429 da Resend: retry automático sucede; falha definitiva grava FAILED e permite retentativa legítima", async () => {
    const orderId = "ORD-EMAIL-429-003";
    let resendCalls = 0;

    fetchSpy.mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url || "";
      if (url.includes("api.resend.com/emails")) {
        resendCalls++;
        const body = JSON.parse(String(init?.body || "{}"));
        // 1º e-mail (Compra): 429 na 1ª tentativa, 200 na 2ª tentativa (retry interno)
        if (body.subject.includes("Pedido Confirmado") && resendCalls === 1) {
          return new Response(JSON.stringify({ message: "Too many requests" }), {
            status: 429,
            headers: { "retry-after": "1" },
          });
        }
        // 2º e-mail (Pontos): falha persistente 500 durante o PAID
        if (body.subject.includes("+646 nfs") && resendCalls <= 4) {
          return new Response(JSON.stringify({ message: "Upstream error" }), { status: 500 });
        }
        sentEmails.push({ to: body.to, subject: body.subject, html: body.html });
        return new Response(JSON.stringify({ id: `re_retry_${resendCalls}` }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: { "netfits_orders.json": { content: JSON.stringify({ orders: [] }) } } }), {
        status: 200,
      });
    });

    const reqPaid = buildOrderRequest(orderId, "PAID");
    await handleRockRoutes(reqPaid, new URL(reqPaid.url), serverState.getCorsHeaders());

    // Compra conseguiu no retry interno; Cashback ficou FAILED no D1
    expect(mockDb._tables.emailLogs.get(`${orderId}::order_confirmed`)?.status).toBe("SENT");
    expect(mockDb._tables.emailLogs.get(`${orderId}::cashback_credited`)?.status).toBe("FAILED");
    expect(sentEmails).toHaveLength(1);

    // No webhook seguinte (DELIVERED), Compra NÃO é reenviada, Cashback FAILED É retentado + NPS é enviado
    const reqDelivered = buildOrderRequest(orderId, "DELIVERED", {
      updatedAt: "2026-12-16T20:05:11.786Z",
    });
    await handleRockRoutes(reqDelivered, new URL(reqDelivered.url), serverState.getCorsHeaders());

    expect(mockDb._tables.emailLogs.get(`${orderId}::cashback_credited`)?.status).toBe("SENT");
    expect(mockDb._tables.emailLogs.get(`${orderId}::nps_survey`)?.status).toBe("SENT");
    expect(sentEmails).toHaveLength(3);
    expect(sentEmails.filter((e) => e.subject.includes("Pedido Confirmado"))).toHaveLength(1);
  });

  it("4. Pedido legado (>24h já creditado sem registro FAILED no D1) ao receber DELIVERED dispara APENAS NPS", async () => {
    const orderId = "ORD-LEGACY-004";
    // Pré-popula transação de cashback de 8 dias atrás no D1 (como ocorreu com WPB0820204733)
    mockDb._tables.transactions.set(`tx-mkp-earn-${orderId}`, {
      id: `tx-mkp-earn-${orderId}`,
      userId: TEST_USER_ID,
      userName: "André Teste Idempotência",
      amount: 646,
      description: `✨ Cashback compra Mkplace Pedido #${orderId}`,
      category: "shop",
      timestamp: "2026-12-08T20:20:30.774Z",
      orderRef: orderId,
    });

    const reqDelivered = buildOrderRequest(orderId, "DELIVERED", {
      updatedAt: "2026-12-16T20:05:11.786Z",
    });
    const res = await handleRockRoutes(reqDelivered, new URL(reqDelivered.url), serverState.getCorsHeaders());
    expect(res?.status).toBe(200);

    // Apenas o NPS deve ser enviado — NÃO deve disparar Compra nem Pontos de 8 dias atrás
    expect(sentEmails).toHaveLength(1);
    expect(sentEmails[0].subject).toContain("Como foi sua experiência");
  });
});
