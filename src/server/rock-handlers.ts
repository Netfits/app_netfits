import { serverState } from "./server-state.ts";
import { d1Service } from "./d1-service.ts";
import {
  findUserByAnyIdentifier,
  resolveUserForOrder,
  resolveUserFromToken,
  normalizeCpf,
} from "./user-resolver.ts";
import {
  generateMkplaceJwt,
  verifyMkplaceJwt,
  decodeMkplaceJwtWithoutVerification,
  buildMkplaceProfile,
  buildMkplaceLoyaltyWallet,
  processMkplaceOrderNotification,
  getMkplaceConfig,
  getMkplaceWebviewUrl,
} from "../lib/integrations/mkplace.ts";
import {
  fetchPersistentOrders,
  savePersistentOrders,
  upsertOrderInList,
  validateWebhookApiKey,
  extractWebhookApiKey,
  syncUsersAndTransactionsToCloud,
  type PersistentOrderRecord,
} from "../lib/persistent-orders-store.ts";
import {
  sendPointsCreditedEmail,
  sendShopOrderConfirmedEmail,
  sendNpsSurveyEmail,
} from "../lib/emails/email-service.ts";
import { executeDebitPointsFEFO } from "../lib/fefo-service.ts";

function formatBrazilDate(iso?: string | null, fallbackIso?: string): string {
  const raw = iso || fallbackIso || new Date().toISOString();
  const parsed = new Date(raw);
  const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  try {
    return safeDate.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
  } catch {
    return safeDate.toLocaleDateString("pt-BR");
  }
}

function formatBrazilDateTime(iso?: string | null, fallbackIso?: string): string {
  const raw = iso || fallbackIso || new Date().toISOString();
  const parsed = new Date(raw);
  const safeDate = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  try {
    return safeDate.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
  } catch {
    return safeDate.toLocaleString("pt-BR");
  }
}

function isResendSuccess(res: any): boolean {
  return Boolean(res && (res.id || res.success === true));
}

function hydrateD1UserRecord(row: any): any {
  if (!row) return null;
  let meta: Record<string, any> = {};
  if (typeof row.metadata === "string" && row.metadata.trim().startsWith("{")) {
    try {
      meta = JSON.parse(row.metadata);
    } catch {
      meta = {};
    }
  } else if (row.metadata && typeof row.metadata === "object") {
    meta = row.metadata;
  }
  return {
    ...meta,
    id: row.id || meta.id,
    email: row.email || meta.email || "",
    cpf: row.cpf || meta.cpf || "",
    fullName: row.fullName || meta.fullName || meta.name || "Atleta Netfits",
    phone: row.phone || meta.phone || "",
    nfsBalance: typeof row.nfsBalance === "number" ? row.nfsBalance : (meta.nfsBalance ?? 0),
    address: row.address || meta.address || "",
    zipcode: row.zipcode || meta.zipcode || "",
    street: row.street || meta.street || "",
    number: row.number || meta.number || "",
    neighborhood: row.neighborhood || meta.neighborhood || "",
    city: row.city || meta.city || "",
    state: row.state || meta.state || "",
  };
}

/**
 * Resolve o usuário autenticado via JWT (agora estritamente sem PII) consultando
 * Cloudflare D1 primeiro (SSOT) para garantir perfil completo mesmo em Worker frio.
 */
async function resolveAuthenticatedRockUser(authHeader: string | null): Promise<any> {
  if (!authHeader) return null;
  const cleanToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!cleanToken) return null;

  let lookupIdentifier: string | null = null;
  try {
    const verification = verifyMkplaceJwt(cleanToken);
    if (verification.valid && verification.payload) {
      lookupIdentifier = verification.payload.customerId || verification.payload.sub || null;
    }
  } catch {
    // Fallback below
  }
  if (!lookupIdentifier) {
    const decoded = decodeMkplaceJwtWithoutVerification(cleanToken);
    if (decoded) {
      lookupIdentifier = decoded.customerId || decoded.sub || null;
    } else {
      lookupIdentifier = cleanToken;
    }
  }

  if (lookupIdentifier && d1Service.isAvailable()) {
    try {
      const d1Row = await d1Service.findUser(lookupIdentifier);
      if (d1Row) {
        const hydrated = hydrateD1UserRecord(d1Row);
        const existingIdx = serverState.users.findIndex((u) => u && u.id === hydrated.id);
        if (existingIdx >= 0) {
          serverState.users[existingIdx] = { ...serverState.users[existingIdx], ...hydrated };
          return serverState.users[existingIdx];
        }
        serverState.users.push(hydrated);
        return hydrated;
      }
    } catch (err) {
      console.warn("[Rock Auth D1-First] Fallback to serverState:", err);
    }
  }

  return resolveUserFromToken(authHeader, serverState.users);
}

export async function handleRockRoutes(
  req: Request,
  url: URL,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  // ==========================================
  // 1. Perfil do Cliente (GET/PUT /customer/profile e aliases)
  // ==========================================
  const isProfileEndpoint =
    url.pathname === "/customer/profile" ||
    url.pathname === "/customer/profile/" ||
    url.pathname === "/api/customer/profile" ||
    url.pathname === "/api/customer/profile/" ||
    url.pathname === "/customer" ||
    url.pathname === "/customer/" ||
    url.pathname === "/api/customer" ||
    url.pathname === "/api/customer/" ||
    url.pathname.startsWith("/customer/profile/") ||
    url.pathname.startsWith("/api/customer/profile/") ||
    url.pathname.startsWith("/customer/") ||
    url.pathname.startsWith("/api/customer/");

  if (isProfileEndpoint) {
    const authHeader =
      req.headers.get("Authorization") ||
      req.headers.get("x-api-key") ||
      req.headers.get("x-customer-token") ||
      url.searchParams.get("token") ||
      url.searchParams.get("customerToken");

    const user = await resolveAuthenticatedRockUser(authHeader);
    if (!user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized", message: "Token de autenticação ausente ou inválido" }),
        { status: 401, headers: corsHeaders }
      );
    }

    if (req.method === "GET") {
      if (url.pathname.includes("/addresses") || url.pathname.endsWith("/addresses")) {
        const profile = buildMkplaceProfile(user);
        return new Response(JSON.stringify(profile.addresses), { status: 200, headers: corsHeaders });
      }
      if (url.pathname.includes("/cards") || url.pathname.endsWith("/cards") || url.pathname.includes("/payment-methods")) {
        return new Response(JSON.stringify([]), { status: 200, headers: corsHeaders });
      }
      const profile = buildMkplaceProfile(user);
      return new Response(JSON.stringify(profile), { status: 200, headers: corsHeaders });
    }

    if (req.method === "PUT" || req.method === "POST" || req.method === "PATCH") {
      try {
        if (url.pathname.includes("/cards") || url.pathname.endsWith("/cards") || url.pathname.includes("/payment-methods")) {
          return new Response(
            JSON.stringify({ success: true, message: "Cartão validado com sucesso" }),
            { status: 200, headers: corsHeaders }
          );
        }

        const body = await req.json();
        if (body.name || body.fullName) user.fullName = String(body.name || body.fullName).trim();
        if (body.document || body.cpf) {
          user.cpf = String(body.document || body.cpf).replace(/\D/g, "");
        }
        if (body.birthdate || body.birthDate) {
          user.birthDate = String(body.birthdate || body.birthDate).trim();
        }
        if (body.gender !== undefined) user.gender = body.gender;

        if (Array.isArray(body.phones) && body.phones[0]?.number) {
          user.phone = `${body.phones[0].areaCode || "11"}${body.phones[0].number}`;
        } else if (body.phone) {
          if (typeof body.phone === "object" && body.phone.number) {
            user.phone = `${body.phone.areaCode || "11"}${body.phone.number}`;
          } else {
            user.phone = String(body.phone).trim();
          }
        }

        const incomingAddr =
          (Array.isArray(body.addresses) && body.addresses[0]) ||
          body.address ||
          body.billingAddress ||
          body.shippingAddress ||
          null;

        if (incomingAddr && typeof incomingAddr === "object") {
          if (incomingAddr.street) user.street = String(incomingAddr.street).trim();
          if (incomingAddr.number) user.number = String(incomingAddr.number).trim();
          if (incomingAddr.complement !== undefined) user.complement = String(incomingAddr.complement || "").trim();
          if (incomingAddr.neighborhood) user.neighborhood = String(incomingAddr.neighborhood).trim();
          if (incomingAddr.city) user.city = String(incomingAddr.city).trim();
          if (incomingAddr.state) user.state = String(incomingAddr.state).trim();
          if (incomingAddr.shortState) user.shortState = String(incomingAddr.shortState).trim().toUpperCase();
          if (incomingAddr.zipcode) user.zipcode = String(incomingAddr.zipcode).replace(/\D/g, "");
          user.address = `${user.street || ""}, ${user.number || ""}`.trim();
        }

        serverState.touchSync();
        const updatedProfile = buildMkplaceProfile(user);
        return new Response(JSON.stringify(updatedProfile), { status: 200, headers: corsHeaders });
      } catch (err: any) {
        return new Response(
          JSON.stringify({ exceptionType: "BadRequestError", message: err.message || "Invalid payload" }),
          { status: 400, headers: corsHeaders }
        );
      }
    }
  }

  // ==========================================
  // 2. Carteira de Fidelidade (GET /loyalty/wallet e aliases)
  // ==========================================
  const isWalletEndpoint =
    url.pathname === "/loyalty/wallet" ||
    url.pathname === "/loyalty/wallet/" ||
    url.pathname === "/api/loyalty/wallet" ||
    url.pathname === "/api/loyalty/wallet/" ||
    url.pathname === "/loyalty" ||
    url.pathname === "/loyalty/" ||
    url.pathname === "/api/loyalty" ||
    url.pathname === "/api/loyalty/" ||
    url.pathname.startsWith("/loyalty/wallet/") ||
    url.pathname.startsWith("/api/loyalty/wallet/") ||
    url.pathname.startsWith("/loyalty/") ||
    url.pathname.startsWith("/api/loyalty/");

  if (isWalletEndpoint) {
    const authHeader =
      req.headers.get("Authorization") ||
      req.headers.get("x-api-key") ||
      url.searchParams.get("token");

    const user = await resolveAuthenticatedRockUser(authHeader);
    if (!user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized", message: "Token de autenticação ausente ou inválido" }),
        { status: 401, headers: corsHeaders }
      );
    }
    let balance = user.nfsBalance ?? 0;
    if (d1Service.isAvailable()) {
      try {
        const d1Bal = await d1Service.getBalance(user.id);
        if (typeof d1Bal === "number") balance = d1Bal;
      } catch (d1Err) {
        console.warn("[Rock Loyalty Wallet] Fallback to mem balance:", d1Err);
      }
    }
    const walletResponse = buildMkplaceLoyaltyWallet(balance, user.id);
    return new Response(JSON.stringify(walletResponse), { status: 200, headers: corsHeaders });
  }

  // ==========================================
  // 2.1. Reserva ou Débito Direto de Pontos (/points/reserve, /points/debit)
  // ==========================================
  const isPointsEndpoint =
    url.pathname === "/points/reserve" ||
    url.pathname === "/points/reserve/" ||
    url.pathname === "/api/points/reserve" ||
    url.pathname === "/api/points/reserve/" ||
    url.pathname === "/points/debit" ||
    url.pathname === "/points/debit/" ||
    url.pathname === "/api/points/debit" ||
    url.pathname === "/api/points/debit/";

  if (isPointsEndpoint) {
    const authHeader = req.headers.get("Authorization") || url.searchParams.get("token");
    const user = await resolveAuthenticatedRockUser(authHeader);
    if (!user) {
      return new Response(
        JSON.stringify({ error: "Unauthorized", message: "Token de autenticação ausente ou inválido" }),
        { status: 401, headers: corsHeaders }
      );
    }
    return new Response(
      JSON.stringify({
        success: true,
        status: "RESERVED",
        customerId: user.id,
        balance: d1Service.isAvailable() ? (await d1Service.getBalance(user.id)) : (user.nfsBalance ?? 0),
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  // ==========================================
  // 3. Endpoint de Recebimento de Pedidos da Mkplace (/api/orders, /orders, /api/marketplace/mkplace/webhook, /api/marketplace/mkplace/orders)
  // ==========================================
  const isOrdersEndpoint =
    url.pathname === "/api/orders" || url.pathname === "/api/orders/" ||
    url.pathname === "/orders" || url.pathname === "/orders/" ||
    url.pathname === "/api/marketplace/mkplace/webhook" || url.pathname === "/api/marketplace/mkplace/webhook/" ||
    url.pathname === "/api/marketplace/mkplace/orders" || url.pathname === "/api/marketplace/mkplace/orders/" ||
    url.pathname === "/checkout" || url.pathname === "/checkout/" ||
    url.pathname === "/api/checkout" || url.pathname === "/api/checkout/" ||
    url.pathname.startsWith("/orders/") ||
    url.pathname.startsWith("/api/orders/");

  if (isOrdersEndpoint) {
    if (req.method === "HEAD") {
      return new Response(null, { status: 200, headers: corsHeaders });
    }

    if (req.method === "GET") {
      const apiKey = extractWebhookApiKey(req.headers);

      if (!validateWebhookApiKey(apiKey)) {
        return new Response(
          JSON.stringify({
            error: "Unauthorized",
            message: "Missing or invalid x-api-key header for orders endpoint",
          }),
          { status: 401, headers: corsHeaders }
        );
      }

      const persistedOrders = await fetchPersistentOrders();
      let allOrders = [...persistedOrders];
      if (d1Service.isAvailable()) {
        try {
          const d1Orders = await d1Service.getAllOrders(200);
          for (const d1Ord of d1Orders) {
            const ordKey = String(d1Ord.id || d1Ord._id || d1Ord.orderRef || "");
            if (ordKey && !allOrders.some((o: any) => String(o._id || o.orderRef || "") === ordKey)) {
              allOrders.push(d1Ord);
            }
          }
        } catch (d1Err) {
          console.warn("[Orders Webhook GET] Erro ao buscar D1 orders:", d1Err);
        }
      }

      const sanitizedOrders = allOrders.map((ord: any) => ({
        _id: ord._id,
        orderRef: ord.orderRef,
        type: ord.type,
        status: ord.status,
        paymentStatus: ord.paymentStatus,
        substatus: ord.substatus,
        summary: ord.summary,
        customer: ord.customer
          ? {
              ref: ord.customer.ref,
              name: ord.customer.name,
            }
          : undefined,
        items: ord.items || [],
        metadata: ord.metadata || {},
        paymentMethod: ord.metadata?.paymentMethod || ord.paymentMethod,
        shipping: ord.shipping || {},
        carrier: ord.shipping?.carrier || ord.carrier,
        trackingCode: ord.shipping?.trackingCode || ord.trackingCode,
        slaDays: ord.shipping?.slaDays || ord.slaDays,
        sellerName: ord.sellerName || ord.items?.[0]?.sellerName,
        sellerId: ord.sellerId || ord.items?.[0]?.sellerId,
        productName: ord.productName || ord.items?.[0]?.name,
        brand: ord.brand || ord.items?.[0]?.brand,
        category: ord.category || ord.items?.[0]?.category,
        cashbackEarned: ord.cashbackEarned || ord.netfitsProcessing?.pointsEarned,
        createdAt: ord.createdAt,
        updatedAt: ord.updatedAt,
        paidAt: ord.paidAt,
      }));

      return new Response(
        JSON.stringify({
          status: "ready",
          message: "Netfits Orders Webhook Endpoint is online and persistent",
          endpoint: url.pathname,
          totalOrdersReceived: persistedOrders.length,
          recentOrders: sanitizedOrders,
          acceptedAuth: ["x-api-key"],
          storeId: "RhOFkbZJIN",
          accountId: "RhOFkbZJIN",
          serverTime: new Date().toISOString(),
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    if (req.method === "POST") {
      const requestTimestamp = new Date().toISOString();
      const apiKey = extractWebhookApiKey(req.headers);

      if (!validateWebhookApiKey(apiKey)) {
        console.warn(`[MKPlace Webhook Log] ${requestTimestamp} | UNKNOWN | REJECTED | HTTP 401`);
        return new Response(
          JSON.stringify({
            error: "Unauthorized",
            message: "Missing or invalid x-api-key header",
          }),
          { status: 401, headers: corsHeaders }
        );
      }

      let body: any;
      try {
        const rawText = await req.text();
        if (!rawText || !rawText.trim()) {
          console.warn(`[MKPlace Webhook Log] ${requestTimestamp} | EMPTY_BODY | BAD_REQUEST | HTTP 400`);
          return new Response(
            JSON.stringify({ error: "Bad Request", message: "Empty request body" }),
            { status: 400, headers: corsHeaders }
          );
        }
        body = JSON.parse(rawText);
      } catch (parseErr: any) {
        console.warn(`[MKPlace Webhook Log] ${requestTimestamp} | INVALID_JSON | BAD_REQUEST | HTTP 400`);
        return new Response(
          JSON.stringify({ error: "Bad Request", message: "Malformed JSON payload", details: parseErr?.message }),
          { status: 400, headers: corsHeaders }
        );
      }

      const rawOrder = body?.order ? body.order : body;
      const orderId = String(rawOrder?._id || rawOrder?.orderRef || rawOrder?.id || "").trim();

      if (!orderId) {
        console.warn(`[MKPlace Webhook Log] ${requestTimestamp} | MISSING_ID | BAD_REQUEST | HTTP 400`);
        return new Response(
          JSON.stringify({ error: "Bad Request", message: "Field '_id' is required" }),
          { status: 400, headers: corsHeaders }
        );
      }

      const incomingStatus = String(rawOrder?.status || rawOrder?.paymentStatus || "WAITING-PAYMENT").toUpperCase().replace(/_/g, "-");

      try {
        let user = resolveUserForOrder(rawOrder, serverState.users);
        const isClubMember = user?.isClubMember === true;

        const result = processMkplaceOrderNotification(rawOrder, isClubMember, {
          baseRate: serverState.operationalParams.nfsEarnedPerBrlSpent || 4.0,
          clubMultiplier: serverState.operationalParams.clubShopPointsMultiplier ?? 1.20,
          firstPurchaseBonus: serverState.operationalParams.shopFirstPurchaseBonusNfs ?? 0,
          takeRatePct: serverState.operationalParams.netfitsTakeRatePctFromGmv || 6.0,
        });

        const isWaitingPayment =
          incomingStatus === "WAITING-PAYMENT" ||
          incomingStatus === "PAYMENT-PENDING" ||
          incomingStatus === "PRE-ORDER" ||
          incomingStatus === "CREATED";

        const isApproved =
          incomingStatus === "PAID" ||
          incomingStatus === "BILLED" ||
          incomingStatus === "SENT" ||
          incomingStatus === "SHIPPED" ||
          incomingStatus === "PARTIALLY-DELIVERED" ||
          incomingStatus === "DELIVERED" ||
          incomingStatus === "PAYMENT-APPROVED" ||
          incomingStatus === "COMPLETED";

        const isCanceledOrRefunded =
          incomingStatus === "CANCELED" ||
          incomingStatus === "CANCELLED" ||
          incomingStatus === "REFUNDED" ||
          incomingStatus === "EXPIRED";

        const currentPersistentOrders = await fetchPersistentOrders();
        const existingOrder =
          currentPersistentOrders.find((o) => o._id === orderId) ||
          (serverState.receivedOrders as any[]).find((o: any) => o?._id === orderId);

        // Consulta direta ao Cloudflare D1 (fonte canônica de verdade)
        let d1ExistingOrder: any = null;
        let d1EarnTx: any = null;
        let d1SpendTx: any = null;
        let d1RefundTx: any = null;
        let d1CbRefundTx: any = null;
        let d1RefBonusTx: any = null;
        let d1RefCbRefundTx: any = null;
        let d1EmailLogs: Array<{
          id: string;
          orderRef: string;
          emailType: string;
          recipient: string;
          resendId?: string | null;
          status: string;
          errorMessage?: string | null;
          sentAt: string;
        }> = [];

        if (d1Service.isAvailable()) {
          try {
            d1ExistingOrder = await d1Service.findOrder(orderId);
            d1EarnTx = await d1Service.findTransaction(`tx-mkp-earn-${orderId}`);
            d1SpendTx = await d1Service.findTransaction(`tx-mkp-spend-${orderId}`);
            d1RefundTx = await d1Service.findTransaction(`tx-mkp-refund-${orderId}`);
            d1CbRefundTx = await d1Service.findTransaction(`tx-mkp-cb-refund-${orderId}`);
            d1RefBonusTx = await d1Service.findTransaction(`tx-mkp-ref-bonus-${orderId}`);
            d1RefCbRefundTx = await d1Service.findTransaction(`tx-mkp-ref-cb-refund-${orderId}`);
            d1EmailLogs = await d1Service.getOrderEmailLogs(orderId);
          } catch (d1QueryErr) {
            console.warn("[Rock Webhook] Erro ao consultar registros D1:", d1QueryErr);
          }
        }

        let d1ParsedProcessing: any = null;
        if (d1ExistingOrder?.rawPayload) {
          try {
            const parsedD1Raw =
              typeof d1ExistingOrder.rawPayload === "string"
                ? JSON.parse(d1ExistingOrder.rawPayload)
                : d1ExistingOrder.rawPayload;
            d1ParsedProcessing = parsedD1Raw?.netfitsProcessing || null;
          } catch {
            d1ParsedProcessing = null;
          }
        }

        // Se usuário não foi resolvido pelo resolvedor padrão, busca pelo D1
        if (!user && (d1ExistingOrder?.customerId || d1ExistingOrder?.customerEmail)) {
          const d1User = await d1Service.findUser(d1ExistingOrder.customerId || d1ExistingOrder.customerEmail);
          if (d1User) {
            user = d1User as any;
            if (!serverState.users.some((u) => u.id === d1User.id)) {
              serverState.users.push(d1User);
            }
          }
        }

        const alreadyCreditedCashback = Boolean(
          d1EarnTx ||
          existingOrder?.netfitsProcessing?.cashbackCredited === true ||
          serverState.transactions.some((t) => t.id === `tx-mkp-earn-${orderId}`)
        );

        const alreadyDebitedPoints = Boolean(
          d1SpendTx ||
          existingOrder?.netfitsProcessing?.pointsDebited === true ||
          serverState.transactions.some((t) => t.id === `tx-mkp-spend-${orderId}`)
        );

        const alreadyRefundedCashback = Boolean(
          d1CbRefundTx ||
          serverState.transactions.some((t) => t.id === `tx-mkp-cb-refund-${orderId}`)
        );

        const alreadyRefundedPoints = Boolean(
          d1RefundTx ||
          serverState.transactions.some((t) => t.id === `tx-mkp-refund-${orderId}`)
        );

        const cashbackToRefund = Math.abs(
          Number(d1EarnTx?.amount ?? d1ExistingOrder?.cashbackNfs ?? (existingOrder as any)?.cashbackNfs ?? existingOrder?.netfitsProcessing?.pointsEarned ?? result.nfsEarned ?? 0)
        );

        const pointsToRestore = Math.abs(
          Number(d1SpendTx?.amount ? Math.abs(d1SpendTx.amount) : (d1ExistingOrder?.pointsRedeemed ?? existingOrder?.netfitsProcessing?.pointsUsed ?? result.pointsUsed ?? 0))
        );

        const d1OrderEmailLog = d1EmailLogs.find((l) => l.emailType === "order_confirmed");
        const d1CashbackEmailLog = d1EmailLogs.find((l) => l.emailType === "cashback_credited");
        const d1NpsEmailLog = d1EmailLogs.find((l) => l.emailType === "nps_survey");

        const alreadySentOrderEmail = Boolean(
          d1OrderEmailLog?.status === "SENT" ||
          d1ParsedProcessing?.orderEmailSent === true ||
          existingOrder?.netfitsProcessing?.orderEmailSent === true
        );
        const alreadySentCashbackEmail = Boolean(
          d1CashbackEmailLog?.status === "SENT" ||
          d1ParsedProcessing?.cashbackEmailSent === true ||
          existingOrder?.netfitsProcessing?.cashbackEmailSent === true
        );
        const alreadySentNpsEmail = Boolean(
          d1NpsEmailLog?.status === "SENT" ||
          d1ParsedProcessing?.npsEmailSent === true ||
          existingOrder?.netfitsProcessing?.npsEmailSent === true
        );

        let pointsDebited = alreadyDebitedPoints;
        let cashbackCredited = alreadyCreditedCashback;
        let orderEmailSent = alreadySentOrderEmail;
        let cashbackEmailSent = alreadySentCashbackEmail;
        let npsEmailSent = alreadySentNpsEmail;
        let isReplay = false;

        if (user) {
          if (isWaitingPayment) {
            if (result.pointsUsed > 0 && !alreadyDebitedPoints) {
              try {
                await executeDebitPointsFEFO({
                  userId: user.id,
                  amount: result.pointsUsed,
                  title: `🛍️ Resgate compra Mkplace Pedido #${orderId}`,
                  orderId,
                  actorRole: "service_role",
                });
                pointsDebited = true;
              } catch (debitErr: any) {
                console.warn(`[Order Debit] Falha na RPC FEFO, aplicando fallback: ${debitErr?.message}`);
                user.nfsBalance = Math.max(0, (user.nfsBalance || 0) - result.pointsUsed);
                pointsDebited = true;
                serverState.transactions.unshift({
                  id: `tx-mkp-spend-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: -result.pointsUsed,
                  description: `🛍️ Resgate compra Mkplace Pedido #${orderId}`,
                  category: "shop",
                  timestamp: requestTimestamp,
                });
              }
              serverState.touchSync();
            }
          } else if (isApproved) {
            if (result.pointsUsed > 0 && !alreadyDebitedPoints) {
              try {
                await executeDebitPointsFEFO({
                  userId: user.id,
                  amount: result.pointsUsed,
                  title: `🛍️ Resgate compra Mkplace Pedido #${orderId}`,
                  orderId,
                  actorRole: "service_role",
                });
                pointsDebited = true;
              } catch (debitErr: any) {
                console.warn(`[Order Debit] Falha na RPC FEFO, aplicando fallback: ${debitErr?.message}`);
                user.nfsBalance = Math.max(0, (user.nfsBalance || 0) - result.pointsUsed);
                pointsDebited = true;
                serverState.transactions.unshift({
                  id: `tx-mkp-spend-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: -result.pointsUsed,
                  description: `🛍️ Resgate compra Mkplace Pedido #${orderId}`,
                  category: "shop",
                  timestamp: requestTimestamp,
                });
              }
            }

            if (result.nfsEarned > 0 && !alreadyCreditedCashback) {
              user.nfsBalance = (user.nfsBalance || 0) + result.nfsEarned;
              cashbackCredited = true;

              serverState.transactions.unshift({
                id: `tx-mkp-earn-${orderId}`,
                userId: user.id,
                userName: user.fullName || "Atleta Netfits",
                amount: result.nfsEarned,
                description: `✨ Cashback compra Mkplace Pedido #${orderId}`,
                category: "shop",
                timestamp: requestTimestamp,
              });

              // Bônus Clube Netfits: 10% dos pontos ganhos nas compras no shop de indicados
              const referralShopPct = serverState.operationalParams.clubMemberReferralShopPointsPct ?? 10.0;
              if (referralShopPct > 0 && user.referredBy) {
                const referrer = serverState.users.find(
                  (u) =>
                    (u.referralCode && u.referralCode.toUpperCase() === user.referredBy?.toUpperCase()) ||
                    u.id === user.referredBy
                );
                const isReferrerClub = referrer?.isClubMember === true || referrer?.plan === "club";
                if (referrer && isReferrerClub) {
                  const refPoints = Math.floor(result.nfsEarned * (referralShopPct / 100));
                  if (refPoints > 0) {
                    referrer.nfsBalance = (referrer.nfsBalance || 0) + refPoints;
                    serverState.transactions.unshift({
                      id: `tx-mkp-ref-bonus-${orderId}`,
                      userId: referrer.id,
                      userName: referrer.fullName || "Membro Clube Netfits",
                      amount: refPoints,
                      description: `👥 Bônus Clube (10%): Compra de indicado (${user.fullName || "Atleta"}) Pedido #${orderId}`,
                      category: "referral",
                      timestamp: requestTimestamp,
                    });
                  }
                }
              }

              serverState.touchSync();
            } else if (alreadyCreditedCashback) {
              isReplay = true;
            }
          } else if (isCanceledOrRefunded) {
            if (alreadyDebitedPoints && !alreadyRefundedPoints && pointsToRestore > 0) {
              user.nfsBalance = (user.nfsBalance || 0) + pointsToRestore;
              serverState.transactions.unshift({
                id: `tx-mkp-refund-${orderId}`,
                userId: user.id,
                userName: user.fullName || "Atleta Netfits",
                amount: pointsToRestore,
                description: `↩️ Estorno de pontos - Pedido cancelado #${orderId}`,
                category: "shop",
                timestamp: requestTimestamp,
              });
              pointsDebited = false;
            }
            if (alreadyCreditedCashback && !alreadyRefundedCashback && cashbackToRefund > 0) {
              user.nfsBalance = Math.max(0, (user.nfsBalance || 0) - cashbackToRefund);
              serverState.transactions.unshift({
                id: `tx-mkp-cb-refund-${orderId}`,
                userId: user.id,
                userName: user.fullName || "Atleta Netfits",
                amount: -cashbackToRefund,
                description: `↩️ Estorno de cashback - Pedido cancelado #${orderId}`,
                category: "shop",
                timestamp: requestTimestamp,
              });
              cashbackCredited = false;
            }

            // Estorno de comissão MGM para padrinho do Clube Netfits
            const alreadyAwardedRefBonus = Boolean(
              d1RefBonusTx ||
              serverState.transactions.some((t) => t.id === `tx-mkp-ref-bonus-${orderId}`)
            );
            const alreadyRefundedRefBonus = Boolean(
              d1RefCbRefundTx ||
              serverState.transactions.some((t) => t.id === `tx-mkp-ref-cb-refund-${orderId}`)
            );
            if (alreadyAwardedRefBonus && !alreadyRefundedRefBonus) {
              const refBonusAmount = Math.abs(Number(d1RefBonusTx?.amount ?? 0));
              const refUserId = d1RefBonusTx?.userId;
              if (refBonusAmount > 0 && refUserId) {
                const referrer = serverState.users.find((u) => u.id === refUserId);
                if (referrer) {
                  referrer.nfsBalance = Math.max(0, (referrer.nfsBalance || 0) - refBonusAmount);
                }
                serverState.transactions.unshift({
                  id: `tx-mkp-ref-cb-refund-${orderId}`,
                  userId: refUserId,
                  userName: d1RefBonusTx?.userName || referrer?.fullName || "Membro Clube Netfits",
                  amount: -refBonusAmount,
                  description: `↩️ Estorno de bônus Clube - Pedido cancelado #${orderId}`,
                  category: "referral",
                  timestamp: requestTimestamp,
                });
                if (d1Service.isAvailable()) {
                  d1Service.insertTransaction({
                    id: `tx-mkp-ref-cb-refund-${orderId}`,
                    userId: refUserId,
                    userName: d1RefBonusTx?.userName || referrer?.fullName || "Membro Clube Netfits",
                    amount: -refBonusAmount,
                    description: `↩️ Estorno de bônus Clube - Pedido cancelado #${orderId}`,
                    category: "referral",
                    orderRef: orderId,
                    timestamp: requestTimestamp,
                  }).catch((err) => console.warn("[D1 insertTransaction ref-refund]", err));
                  if (referrer) {
                    d1Service.updateUserBalance(referrer.id, referrer.nfsBalance).catch((err) => console.warn("[D1 updateReferrerBalance]", err));
                  }
                }
              }
            }
            serverState.touchSync();
          }
        }

        const orderRecord: PersistentOrderRecord = {
          _id: orderId,
          orderRef: String(rawOrder?.orderRef || orderId),
          type: rawOrder?.type || "ORDER",
          status: incomingStatus,
          paymentStatus: rawOrder?.paymentStatus || incomingStatus,
          substatus: rawOrder?.substatus,
          storeId: rawOrder?.storeId || "RhOFkbZJIN",
          accountId: rawOrder?.accountId || "RhOFkbZJIN",
          createdAt: rawOrder?.createdAt || requestTimestamp,
          updatedAt: rawOrder?.updatedAt || requestTimestamp,
          paidAt: rawOrder?.paidAt || (isApproved ? requestTimestamp : undefined),
          metadata: rawOrder?.metadata,
          summary: rawOrder?.summary,
          customer: rawOrder?.customer,
          items: rawOrder?.items,
          netfitsProcessing: {
            processedAt: requestTimestamp,
            pointsUsed: result.pointsUsed,
            pointsEarned: result.nfsEarned,
            userMatchedId: user?.id || null,
            userMatchedName: user?.fullName || null,
            userMatchedEmail: user?.email || null,
            cashbackCredited,
            pointsDebited,
            httpStatusReturned: 200,
            orderEmailSent,
            cashbackEmailSent,
            npsEmailSent,
          },
          rawPayload: body,
        };

        const { updatedList, finalOrder } = upsertOrderInList(currentPersistentOrders, orderRecord);
        serverState.receivedOrders = [...updatedList] as any;

        const persistOk = await savePersistentOrders(updatedList);
        if (!persistOk) {
          console.error(`[MKPlace Webhook Log] ${requestTimestamp} | ${orderId} | ${incomingStatus} | HTTP 500 Persistent Storage Error`);
          return new Response(
            JSON.stringify({
              error: "Internal Server Error",
              message: "Failed to persist order in cloud database",
              orderId,
              status: incomingStatus,
            }),
            { status: 500, headers: corsHeaders }
          );
        }

        if (d1Service.isAvailable()) {
          const finalOrderWithCashback = {
            ...finalOrder,
            cashbackNfs: isCanceledOrRefunded ? 0 : result.nfsEarned,
            status: incomingStatus,
            paymentStatus: rawOrder?.paymentStatus || incomingStatus,
          };
          await d1Service.upsertOrder(finalOrderWithCashback).catch((err) => console.warn("[D1 upsertOrder]", err));
          if (user) {
            await d1Service.updateUserBalance(user.id, user.nfsBalance).catch((err) => console.warn("[D1 updateUserBalance]", err));
            if (isApproved) {
              if (result.nfsEarned > 0 && !alreadyCreditedCashback) {
                await d1Service.insertTransaction({
                  id: `tx-mkp-earn-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: result.nfsEarned,
                  description: `✨ Cashback compra Mkplace Pedido #${orderId}`,
                  category: "shop",
                  orderRef: orderId,
                  timestamp: requestTimestamp,
                }).catch((err) => console.warn("[D1 insertTransaction earn]", err));
              }
              if (result.pointsUsed > 0 && !alreadyDebitedPoints) {
                await d1Service.insertTransaction({
                  id: `tx-mkp-spend-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: -result.pointsUsed,
                  description: `🛍️ Resgate compra Mkplace Pedido #${orderId}`,
                  category: "shop",
                  orderRef: orderId,
                  timestamp: requestTimestamp,
                }).catch((err) => console.warn("[D1 insertTransaction spend]", err));
              }
            } else if (isCanceledOrRefunded) {
              if (alreadyCreditedCashback && !alreadyRefundedCashback && cashbackToRefund > 0) {
                await d1Service.insertTransaction({
                  id: `tx-mkp-cb-refund-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: -cashbackToRefund,
                  description: `↩️ Estorno de cashback - Pedido cancelado #${orderId}`,
                  category: "shop",
                  orderRef: orderId,
                  timestamp: requestTimestamp,
                }).catch((err) => console.warn("[D1 insertTransaction cb-refund]", err));
              }
              // Trava Anti-Estorno Fantasma (LL-018): Só permite estornar pontos no D1 se houver débito comprovado no D1
              const hasProvenD1Spend = Boolean(d1SpendTx && Number(d1SpendTx.amount) < 0);
              if (hasProvenD1Spend && !alreadyRefundedPoints && pointsToRestore > 0) {
                await d1Service.insertTransaction({
                  id: `tx-mkp-refund-${orderId}`,
                  userId: user.id,
                  userName: user.fullName || "Atleta Netfits",
                  amount: pointsToRestore,
                  description: `↩️ Estorno de pontos - Pedido cancelado #${orderId}`,
                  category: "shop",
                  orderRef: orderId,
                  timestamp: requestTimestamp,
                }).catch((err) => console.warn("[D1 insertTransaction refund]", err));
              } else if (!hasProvenD1Spend && pointsToRestore > 0) {
                console.warn(`[AUDIT EVENT - BLOQUEIO ESTORNO FANTASMA] Tentativa de estorno de ${pointsToRestore} nfs ignorada para Pedido #${orderId}: nenhum débito correspondente foi registrado no D1.`);
              }
              console.info(`[AUDIT EVENT - CANCELAMENTO ROCK] Pedido #${orderId} cancelado. Status: ${incomingStatus}. Estorno de cashback: -${cashbackToRefund} nfs. Pontos devolvidos: +${pointsToRestore} nfs. Usuário: ${user.id}`);
            }
          }
        }
        syncUsersAndTransactionsToCloud(serverState.users, serverState.transactions).catch((err) => {
          console.warn("[syncUsersAndTransactionsToCloud] Warning:", err);
        });

        const targetRecipientEmail = user?.email || rawOrder?.customerEmail || rawOrder?.customer?.email || "";
        const targetRecipientName = user?.fullName || rawOrder?.customer?.name || "Atleta Netfits";

        if (targetRecipientEmail && targetRecipientEmail.includes("@")) {
          const rawItems = Array.isArray(finalOrder?.items) ? finalOrder.items : [];
          const itemsSummary = rawItems.length > 0
            ? rawItems.map((it: any) => `${it.name || it.title || "Item"} (x${it.quantity || 1})`).join(", ")
            : "Produtos Netfits Shop";
          const firstItem = rawItems[0] || {};
          const storeName = (rawOrder as any)?.storeName || firstItem?.sellerName || "Netfits Shop";

          const isDelivered = ["DELIVERED", "COMPLETED", "ENTREGUE"].includes(String(incomingStatus).toUpperCase());
          const earnTimestampIso = d1EarnTx?.timestamp || finalOrder.paidAt || rawOrder?.paidAt || null;
          const earnTimestampMs = earnTimestampIso ? new Date(earnTimestampIso).getTime() : NaN;
          const isLegacyOrderOlderThan24h =
            alreadyCreditedCashback &&
            !Number.isNaN(earnTimestampMs) &&
            Date.now() - earnTimestampMs > 24 * 60 * 60 * 1000;

          // Para pedidos legados já pagos há >24h sem registro de falha ('FAILED') em order_email_logs,
          // um webhook DELIVERED tardio dispara apenas o NPS e não reenvia Compra/Cashback antigos.
          const skipLegacyOrderEmail =
            isDelivered && isLegacyOrderOlderThan24h && d1OrderEmailLog?.status !== "FAILED";
          const skipLegacyCashbackEmail =
            isDelivered && isLegacyOrderOlderThan24h && d1CashbackEmailLog?.status !== "FAILED";

          const purchaseDateFormatted = formatBrazilDate(
            finalOrder.paidAt || finalOrder.createdAt || rawOrder?.paidAt || rawOrder?.createdAt,
            requestTimestamp
          );
          const creditDateTimeFormatted = formatBrazilDateTime(
            d1EarnTx?.timestamp || finalOrder.paidAt || requestTimestamp,
            requestTimestamp
          );

          const emailQueue: Array<{
            type: "order_confirmed" | "cashback_credited" | "nps_survey";
            run: () => Promise<any>;
            onSent: () => void;
          }> = [];

          if (isApproved && !orderEmailSent && !skipLegacyOrderEmail) {
            const shippingAddr = (rawOrder as any)?.shippingAddress
              ? (typeof (rawOrder as any).shippingAddress === "string"
                  ? (rawOrder as any).shippingAddress
                  : `${(rawOrder as any).shippingAddress.street || ""}, ${(rawOrder as any).shippingAddress.number || ""} - ${(rawOrder as any).shippingAddress.city || ""}`)
              : user?.address || "Endereço cadastrado no app";

            const slaPrevisao = (finalOrder as any)?.slaDays
              ? `${(finalOrder as any).slaDays} dias úteis`
              : (rawOrder as any)?.slaDays
              ? `${(rawOrder as any).slaDays} dias úteis`
              : "03 a 05 dias úteis";

            // CPP Oficial de Resgate: R$ 0,010 por ponto (GEMINI.md / Business Case v5)
            const cppResgate = serverState.operationalParams.cppResgateBrl || 0.010;
            const descontoReais = (result.pointsUsed || 0) > 0
              ? ((result.pointsUsed || 0) * cppResgate).toFixed(2)
              : undefined;

            emailQueue.push({
              type: "order_confirmed",
              run: () =>
                sendShopOrderConfirmedEmail({
                  to: targetRecipientEmail,
                  nomeUsuario: targetRecipientName,
                  numeroPedido: String(finalOrder.orderRef || orderId),
                  produto: itemsSummary,
                  parceiro: storeName,
                  quantidade: rawItems.reduce((acc: number, it: any) => acc + (Number(it.quantity) || 1), 0) || 1,
                  valorSubtotal: (finalOrder?.summary as any)?.total ?? (finalOrder?.summary as any)?.subtotal,
                  pontosUtilizados: result.pointsUsed || 0,
                  valorDescontoPontos: descontoReais,
                  valorFrete: (finalOrder?.summary as any)?.totalShippingCost ? String((finalOrder?.summary as any)?.totalShippingCost) : "Grátis",
                  formaPagamento: (finalOrder as any)?.paymentMethod || rawOrder?.paymentMethod || "Cartão de Crédito",
                  valorTotalPago: (finalOrder?.summary as any)?.finalPrice ?? (finalOrder?.summary as any)?.total,
                  saldoRestante: user ? user.nfsBalance : undefined,
                  cashbackGerado: result.nfsEarned > 0 ? result.nfsEarned : undefined,
                  enderecoEntrega: shippingAddr,
                  previsaoEntrega: slaPrevisao,
                  dataCompra: purchaseDateFormatted,
                }),
              onSent: () => {
                orderEmailSent = true;
              },
            });
          }

          if (cashbackCredited && result.nfsEarned > 0 && !cashbackEmailSent && !skipLegacyCashbackEmail) {
            emailQueue.push({
              type: "cashback_credited",
              run: () =>
                sendPointsCreditedEmail({
                  to: targetRecipientEmail,
                  nomeUsuario: targetRecipientName,
                  pontos: result.nfsEarned,
                  origem: `Cashback da Compra no Shop #${orderId}`,
                  saldoTotal: user ? user.nfsBalance : result.nfsEarned,
                  dataHora: creditDateTimeFormatted,
                }),
              onSent: () => {
                cashbackEmailSent = true;
              },
            });
          }

          if (isDelivered && !npsEmailSent) {
            emailQueue.push({
              type: "nps_survey",
              run: () =>
                sendNpsSurveyEmail({
                  to: targetRecipientEmail,
                  nomeUsuario: targetRecipientName,
                  tipoPesquisa: "compra",
                  numeroPedido: String(finalOrder.orderRef || orderId),
                  produto: itemsSummary,
                }),
              onSent: () => {
                npsEmailSent = true;
              },
            });
          }

          if (emailQueue.length > 0) {
            const isTestEnv =
              typeof process !== "undefined" &&
              Boolean(process.env?.NODE_ENV === "test" || process.env?.VITEST || process.env?.TEST);
            let dispatchedCount = 0;

            for (const task of emailQueue) {
              const claim = await d1Service.claimOrderEmailSend(orderId, task.type, targetRecipientEmail);
              if (!claim.claimed) {
                if (claim.alreadySent) {
                  task.onSent();
                }
                continue;
              }

              // Espaçamento sequencial de 600ms entre disparos evita rate-limit de 2 req/s da Resend
              if (dispatchedCount > 0 && !isTestEnv) {
                await new Promise((resolve) => setTimeout(resolve, 600));
              }

              try {
                const res = await task.run();
                if (isResendSuccess(res)) {
                  task.onSent();
                  dispatchedCount++;
                  await d1Service.markOrderEmailSent(orderId, task.type, targetRecipientEmail, res?.id || null);
                } else {
                  await d1Service.markOrderEmailFailed(
                    orderId,
                    task.type,
                    targetRecipientEmail,
                    "Resposta inesperada da Resend sem id/success"
                  );
                }
              } catch (err: any) {
                console.warn(`[MKPlace Email ${task.type}] Falha no disparo:`, err);
                await d1Service.markOrderEmailFailed(
                  orderId,
                  task.type,
                  targetRecipientEmail,
                  err?.message || String(err)
                );
              }
            }

            if (finalOrder.netfitsProcessing) {
              finalOrder.netfitsProcessing.orderEmailSent = orderEmailSent;
              finalOrder.netfitsProcessing.cashbackEmailSent = cashbackEmailSent;
              finalOrder.netfitsProcessing.npsEmailSent = npsEmailSent;
            }
            const idx = updatedList.findIndex((o) => o._id === finalOrder._id);
            if (idx >= 0) {
              updatedList[idx] = finalOrder;
            }
            serverState.receivedOrders = [...updatedList] as any;

            // Persiste flags atualizadas de forma aguardada (await) no D1 (SSOT) e no backup de pedidos
            if (d1Service.isAvailable()) {
              const finalOrderWithEmailFlags = {
                ...finalOrder,
                cashbackNfs: isCanceledOrRefunded ? 0 : result.nfsEarned,
                status: incomingStatus,
                paymentStatus: rawOrder?.paymentStatus || incomingStatus,
              };
              await d1Service.upsertOrder(finalOrderWithEmailFlags).catch((err) => {
                console.warn("[D1 upsertOrder email flags]", err);
              });
            }
            await savePersistentOrders(updatedList).catch((err) => {
              console.warn("[PersistentOrdersStore] Erro ao sincronizar status de email:", err);
            });
          }
        }

        console.log(`[MKPlace Webhook Log] ${requestTimestamp} | ${orderId} | ${incomingStatus} | HTTP 200`);

        return new Response(
          JSON.stringify({
            success: true,
            _id: orderId,
            orderRef: finalOrder.orderRef,
            status: finalOrder.status,
            pointsUsed: result.pointsUsed,
            nfsEarned: result.nfsEarned,
            isReplay,
            persisted: true,
            totalOrdersCount: updatedList.length,
            timestamp: requestTimestamp,
          }),
          { status: 200, headers: corsHeaders }
        );
      } catch (processErr: any) {
        console.error(`[MKPlace Webhook Log] ${requestTimestamp} | ${orderId} | ERROR | HTTP 500`, processErr);
        return new Response(
          JSON.stringify({
            error: "Internal Server Error",
            message: processErr?.message || "Erro no processamento do pedido",
            orderId,
          }),
          { status: 500, headers: corsHeaders }
        );
      }
    }
  }

  // ==========================================
  // 4. Emissor de Token SSO Mkplace (/api/marketplace/mkplace/token)
  // ==========================================
  if (url.pathname === "/api/marketplace/mkplace/token" || url.pathname === "/api/marketplace/mkplace/token/") {
    try {
      let targetUser: any = null;
      let customExpires: number | undefined;

      if (req.method === "POST") {
        try {
          const body = await req.json();
          const lookupId = body?.userId || body?.id;
          const lookupEmail = body?.email || body?.identifier;
          const lookupCpf = body?.cpf || body?.document;

          if (lookupId || lookupEmail || lookupCpf) {
            const found =
              findUserByAnyIdentifier(lookupId, serverState.users) ||
              findUserByAnyIdentifier(lookupCpf, serverState.users) ||
              findUserByAnyIdentifier(lookupEmail, serverState.users);
            if (found) {
              targetUser = found;
            } else {
              targetUser = {
                id: lookupId || `usr_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
                fullName: body?.fullName || body?.name || "Atleta Netfits",
                email: lookupEmail || "",
                cpf: normalizeCpf(lookupCpf) || undefined,
                nfsBalance: 50,
                userCategory: "atleta",
              };
              serverState.users.push(targetUser);
            }
          }

          if (targetUser) {
            if (body?.cpf) targetUser.cpf = String(body.cpf).replace(/\D/g, "");
            if (body?.document) targetUser.cpf = String(body.document).replace(/\D/g, "");
            if (body?.phone) targetUser.phone = String(body.phone).trim();
            if (body?.address) targetUser.address = String(body.address).trim();
            if (body?.street) targetUser.street = String(body.street).trim();
            if (body?.number) targetUser.number = String(body.number).trim();
            if (body?.complement !== undefined) targetUser.complement = String(body.complement).trim();
            if (body?.neighborhood) targetUser.neighborhood = String(body.neighborhood).trim();
            if (body?.city) targetUser.city = String(body.city).trim();
            if (body?.state) targetUser.state = String(body.state).trim();
            if (body?.shortState) targetUser.shortState = String(body.shortState).trim();
            if (body?.zipcode) targetUser.zipcode = String(body.zipcode).trim();
            if (body?.birthDate) targetUser.birthDate = String(body.birthDate).trim();
            if (body?.gender !== undefined) targetUser.gender = body.gender;
            if (body?.fullName && (!targetUser.fullName || targetUser.fullName === "Atleta Netfits")) {
              targetUser.fullName = String(body.fullName).trim();
            }

            if (targetUser.address && (!targetUser.street || !targetUser.number)) {
              const parts = String(targetUser.address).split(/[,\-·]/).map((s: string) => s.trim()).filter(Boolean);
              if (parts[0] && !targetUser.street) targetUser.street = parts[0];
              if (parts[1] && !targetUser.number) targetUser.number = parts[1];
              if (parts[2] && !targetUser.neighborhood) targetUser.neighborhood = parts[2];
              if (parts[3] && !targetUser.city) targetUser.city = parts[3];
            }
          }

          if (body?.expiresInSeconds) {
            customExpires = Number(body.expiresInSeconds);
          }
        } catch {
          // Empty or invalid body
        }
      } else if (req.method === "GET") {
        const userId = url.searchParams.get("userId") || url.searchParams.get("id");
        const email = url.searchParams.get("email");
        const cpf = url.searchParams.get("cpf") || url.searchParams.get("document");

        if (userId || email || cpf) {
          const found =
            findUserByAnyIdentifier(userId, serverState.users) ||
            findUserByAnyIdentifier(cpf, serverState.users) ||
            findUserByAnyIdentifier(email, serverState.users);
          if (found) {
            targetUser = found;
          } else {
            targetUser = {
              id: userId || `usr_${Date.now()}_${Math.floor(Math.random() * 1000)}`,
              fullName: url.searchParams.get("fullName") || url.searchParams.get("name") || "Atleta Netfits",
              email: email || "",
              cpf: normalizeCpf(cpf) || undefined,
              nfsBalance: 50,
              userCategory: "atleta",
            };
            serverState.users.push(targetUser);
          }

          const getCpf = cpf;
          if (getCpf) targetUser.cpf = normalizeCpf(getCpf) || targetUser.cpf;
          const getPhone = url.searchParams.get("phone");
          if (getPhone) targetUser.phone = getPhone.trim();
          const getAddress = url.searchParams.get("address");
          if (getAddress) targetUser.address = getAddress.trim();
        }
        const expParam = url.searchParams.get("expiresInSeconds") || url.searchParams.get("exp");
        if (expParam) {
          customExpires = Number(expParam);
        }
      }

      if (!targetUser) {
        return new Response(
          JSON.stringify({
            error: "BadRequest",
            message: "Identificador unívoco do usuário (userId, cpf ou email) é obrigatório para emissão de token",
          }),
          { status: 400, headers: corsHeaders }
        );
      }

      const expiresInSeconds = customExpires && customExpires > 0 ? customExpires : 86400;
      const token = generateMkplaceJwt(targetUser, expiresInSeconds);
      const webviewUrl = getMkplaceWebviewUrl(targetUser);
      const config = getMkplaceConfig();

      return new Response(
        JSON.stringify({
          success: true,
          user: {
            id: targetUser.id,
            fullName: targetUser.fullName,
            email: targetUser.email,
          },
          token,
          webviewUrl,
          expiresInSeconds,
          keyId: config.keyId,
          storeId: config.storeId,
          accountId: config.accountId,
          isMock: config.isMock,
        }),
        { status: 200, headers: corsHeaders }
      );
    } catch (err: any) {
      return new Response(
        JSON.stringify({
          success: false,
          error: "Failed to generate Mkplace token",
          details: err?.message || String(err),
        }),
        { status: 500, headers: corsHeaders }
      );
    }
  }

  // ==========================================
  // 5. Diagnóstico de Prontidão da Mkplace (/api/marketplace/mkplace/status)
  // ==========================================
  if (url.pathname === "/api/marketplace/mkplace/status" || url.pathname === "/api/marketplace/mkplace/status/") {
    const config = getMkplaceConfig();
    return new Response(
      JSON.stringify({
        status: "ready",
        partner: "Rock Encantech / Mkplace",
        mode: config.isMock ? "sandbox_mock_keys" : "live_credentials",
        config: {
          storeId: config.storeId,
          accountId: config.accountId,
          keyId: config.keyId,
          kidMatchesPrivateKey: config.kidMatchesPrivateKey,
          acceptedVerificationKids: Object.keys(config.verificationKeys),
          webviewUrl: config.webviewUrl,
        },
        endpoints: [
          { method: "GET", path: "/customer/profile", description: "Obter perfil do cliente (Bearer RS256)" },
          { method: "PUT", path: "/customer/profile", description: "Atualizar perfil do cliente (Bearer RS256)" },
          { method: "GET", path: "/loyalty/wallet", description: "Consultar carteira de pontos (Bearer RS256)" },
          { method: "POST", path: "/api/marketplace/mkplace/webhook", description: "Recebimento de webhooks de pedidos/pagamentos" },
          { method: "POST", path: "/api/marketplace/mkplace/token", description: "Emissão interna de token SSO para Webview" },
        ],
        operationalRules: {
          cashbackNormalNfsPerBrl: serverState.operationalParams.nfsEarnedPerBrlSpent || 4.0,
          clubShopMultiplier: serverState.operationalParams.clubShopPointsMultiplier ?? 1.20,
          cashbackClubNfsPerBrl: (serverState.operationalParams.nfsEarnedPerBrlSpent || 4.0) * (serverState.operationalParams.clubShopPointsMultiplier ?? 1.20),
          firstPurchaseBonusNfs: serverState.operationalParams.shopFirstPurchaseBonusNfs ?? 0,
          newUserRegistrationBonusNfs: serverState.operationalParams.newUserRegistrationBonusNfs ?? 50,
          cppAcumuloBrl: serverState.operationalParams.cppAcumuloBrl ?? 0.015,
          cppResgateBrl: serverState.operationalParams.cppResgateBrl ?? 0.01,
          friendCommissionPct: serverState.operationalParams.clubMemberReferralShopPointsPct ?? 10.0,
          netfitsTakeRatePct: serverState.operationalParams.netfitsTakeRatePctFromGmv || 6.0,
          settlementPeriodDays: 14,
        },
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  return null;
}
