import { serverState } from "./server-state.ts";
import { d1Service } from "./d1-service.ts";
import { findUserByAnyIdentifier } from "./user-resolver.ts";
import { realTimeLedgerSentinel } from "./ledger-sentinel.ts";
import { sanitizeUserForClient } from "./auth-handlers.ts";
import { hashPassword, isPbkdf2Hash } from "./password-crypto.ts";
import { sendReferralCompletedEmail } from "../lib/emails/email-service.ts";
import {
  fetchPersistentOrders,
  syncUsersAndTransactionsToCloud,
  fetchPersistentUsersAndTransactionsFromCloud,
} from "../lib/persistent-orders-store.ts";

function purgeFabricatedMockData(u: any): any {
  return u;
}

export async function handleSyncRoutes(
  req: Request,
  url: URL,
  corsHeaders: Record<string, string>
): Promise<Response | null> {
  if (!serverState.db) {
    serverState.db = (globalThis as any).__env__?.DB || (globalThis as any).DB;
  }
  // ==========================================
  // ENDPOINTS DA TABELA DE DADOS MESTRES (OPERATIONAL PARAMS)
  // ==========================================
  if (url.pathname === "/api/operational-params" || url.pathname === "/api/operational-params/") {
    if (req.method === "POST") {
      try {
        const body = await req.json();
        serverState.operationalParams = {
          ...serverState.operationalParams,
          ...body,
        };
        serverState.lastParamsSyncTimestamp = new Date().toISOString();

        return new Response(
          JSON.stringify({
            success: true,
            params: serverState.operationalParams,
            updatedAt: serverState.lastParamsSyncTimestamp,
            source: "system_parameters_master",
          }),
          { status: 200, headers: corsHeaders }
        );
      } catch (err: any) {
        return new Response(
          JSON.stringify({ success: false, error: err?.message || "Invalid payload" }),
          { status: 400, headers: corsHeaders }
        );
      }
    }

    // GET: Retornar parâmetros mestres operacionais ativos
    return new Response(
      JSON.stringify({
        success: true,
        params: serverState.operationalParams,
        updatedAt: serverState.lastParamsSyncTimestamp,
        source: "system_parameters_master",
      }),
      { status: 200, headers: corsHeaders }
    );
  }
  // ==========================================
  // ENDPOINT ATÔMICO SERVER-AUTHORITATIVE: CRÉDITO DE PONTOS (FEED, QUIZZES, ATIVIDADES)
  // ==========================================
  if (url.pathname === "/api/wallet/credit" || url.pathname === "/api/wallet/credit/") {
    if (req.method === "POST") {
      try {
        const body = await req.json();
        const { txId, userId, action, quizId, postTitle, points } = body || {};
        if (!userId || !points || Number(points) <= 0) {
          return new Response(
            JSON.stringify({ success: false, error: "userId e points > 0 são obrigatórios." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const result = await d1Service.creditFeedReward({
          txId,
          userId,
          action: action || "quiz",
          quizId,
          postTitle: postTitle || "Atividade Netfits",
          points: Number(points),
        });

        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 409,
          headers: corsHeaders,
        });
      } catch (err: any) {
        return new Response(
          JSON.stringify({ success: false, error: err?.message || String(err) }),
          { status: 500, headers: corsHeaders }
        );
      }
    }
  }

  // ==========================================
  // ENDPOINT ATÔMICO SERVER-AUTHORITATIVE: DESBLOQUEIO DE SELOS/BADGES (SSOT D1)
  // ==========================================
  if (url.pathname === "/api/badges/unlock" || url.pathname === "/api/badges/unlock/") {
    if (req.method === "POST") {
      try {
        const body = await req.json();
        const { id, userId, badgeId, rewardNfs, metadata } = body || {};
        if (!userId || !badgeId) {
          return new Response(
            JSON.stringify({ success: false, error: "userId e badgeId são obrigatórios." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const result = await d1Service.unlockBadge({
          id,
          userId,
          badgeId,
          rewardNfs: Number(rewardNfs) || 0,
          metadata,
        });

        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 500,
          headers: corsHeaders,
        });
      } catch (err: any) {
        return new Response(
          JSON.stringify({ success: false, error: err?.message || String(err) }),
          { status: 500, headers: corsHeaders }
        );
      }
    }
  }

  // ==========================================
  // ENDPOINT ATÔMICO SERVER-AUTHORITATIVE: LEITURAS E VÍDEOS DE FEED AUDITADOS (SSOT D1)
  // ==========================================
  if (url.pathname === "/api/feed/read-receipt" || url.pathname === "/api/feed/read-receipt/") {
    if (req.method === "POST") {
      try {
        const body = await req.json();
        const { userId, postId, action, dwellTimeSeconds } = body || {};
        if (!userId || !postId) {
          return new Response(
            JSON.stringify({ success: false, error: "userId e postId são obrigatórios." }),
            { status: 400, headers: corsHeaders }
          );
        }

        const result = await d1Service.recordFeedReadReceipt({
          userId,
          postId,
          action: action || "read",
          dwellTimeSeconds: Number(dwellTimeSeconds) || 0,
        });

        return new Response(JSON.stringify(result), {
          status: result.success ? 200 : 500,
          headers: corsHeaders,
        });
      } catch (err: any) {
        return new Response(
          JSON.stringify({ success: false, error: err?.message || String(err) }),
          { status: 500, headers: corsHeaders }
        );
      }
    }
  }

  // ==========================================
  // ENDPOINTS DE SINCRONIZAÇÃO DE USUÁRIOS
  // ==========================================
  if (url.pathname === "/api/users-sync" || url.pathname === "/api/users-sync/") {
    if (req.method === "POST") {
      try {
        const body = await req.json();
        const incomingUsers = Array.isArray(body?.users)
          ? body.users
          : body?.user
          ? [body.user]
          : [];

        // 1. BLINDAGEM DISTRIBUÍDA (D1 FIRST): Recarrega o estado soberano do Cloudflare D1
        let d1Preloaded = false;
        if (d1Service.isAvailable()) {
          try {
            const d1Users = await d1Service.getAllUsers();
            if (d1Users && d1Users.length > 0) {
              const baseMap = new Map<string, any>();
              for (const u of d1Users) {
                let meta: any = {};
                if (u.metadata) {
                  try { meta = typeof u.metadata === "string" ? JSON.parse(u.metadata) : u.metadata; } catch {}
                }
                const { metadata: _nestedMeta, ...cleanMeta } = meta || {};
                // Colunas relacionais do D1 SEMPRE têm precedência sobre o JSON legado de metadata (LL-018)
                baseMap.set(u.id, {
                  ...cleanMeta,
                  ...u,
                  nfsBalance: Number(u.nfsBalance || 0),
                });
              }
              for (const u of serverState.users) {
                if (u && u.id && !baseMap.has(u.id)) {
                  baseMap.set(u.id, u);
                }
              }
              serverState.users = Array.from(baseMap.values());
              d1Preloaded = true;
            }

            const d1Txs = await d1Service.getAllTransactions(500);
            if (d1Txs && d1Txs.length > 0) {
              const baseTxMap = new Map<string, any>();
              for (const tx of d1Txs) {
                if (tx && tx.id) baseTxMap.set(tx.id, tx);
              }
              for (const tx of serverState.transactions) {
                if (tx && tx.id && !baseTxMap.has(tx.id)) {
                  baseTxMap.set(tx.id, tx);
                }
              }
              serverState.transactions = Array.from(baseTxMap.values());
            }
          } catch (d1Err) {
            console.warn("[users-sync] D1 pre-hydration warning:", d1Err);
          }
        }

        // Fallback para Gist caso D1 esteja indisponível
        if (!d1Preloaded) {
          try {
            const freshCloud = await fetchPersistentUsersAndTransactionsFromCloud();
            if (freshCloud && Array.isArray(freshCloud.users) && freshCloud.users.length > 0) {
              const baseMap = new Map<string, any>();
              for (const u of freshCloud.users) {
                if (u && u.id) baseMap.set(u.id, u);
              }
              for (const u of serverState.users) {
                if (u && u.id && !baseMap.has(u.id)) {
                  baseMap.set(u.id, u);
                }
              }
              serverState.users = Array.from(baseMap.values());

              if (Array.isArray(freshCloud.transactions) && freshCloud.transactions.length > 0) {
                const baseTxMap = new Map<string, any>();
                for (const tx of freshCloud.transactions) {
                  if (tx && tx.id) baseTxMap.set(tx.id, tx);
                }
                for (const tx of serverState.transactions) {
                  if (tx && tx.id && !baseTxMap.has(tx.id)) {
                    baseTxMap.set(tx.id, tx);
                  }
                }
                serverState.transactions = Array.from(baseTxMap.values());
              }
            }
          } catch (cloudErr) {
            console.warn("[users-sync] Aviso ao atualizar dados prévios da nuvem:", cloudErr);
          }
        }

        const userMap = new Map<string, any>();
        const existingUserIds = new Set<string>();
        const touchedUserIds = new Set<string>();
        for (const u of serverState.users) {
          if (u && u.id) {
            userMap.set(u.id, u);
            existingUserIds.add(u.id);
          }
        }
        for (const rawUser of incomingUsers) {
          if (rawUser && (rawUser.id || rawUser.email || rawUser.cpf || rawUser.fullName)) {
            const u = purgeFabricatedMockData(rawUser);
            const found =
              findUserByAnyIdentifier(u.id, serverState.users) ||
              findUserByAnyIdentifier(u.cpf || u.document, serverState.users) ||
              findUserByAnyIdentifier(u.email || u.identifier, serverState.users) ||
              findUserByAnyIdentifier(u.fullName || u.name, serverState.users);
            const targetId = found ? found.id : (u.id || `usr_${Date.now()}`);
            u.id = targetId;

            const existing = userMap.get(targetId) || found;
            const merged: any = { ...existing };
            for (const [key, val] of Object.entries(u)) {
              if (val !== undefined && val !== null && val !== "") {
                // BLINDAGEM LL-018: Cache/localStorage do cliente NUNCA pode sobrescrever diretamente
                // o nfsBalance de um usuário já existente no servidor; mutações de saldo ocorrem
                // exclusivamente via novas transações imutáveis no livro-razão.
                if (existing && key === "nfsBalance") continue;
                if (key === "passwordHash" && typeof val === "string") {
                  merged.passwordHash = isPbkdf2Hash(val) ? val : await hashPassword(val);
                } else {
                  merged[key] = val;
                }
              }
            }
            // Preserva hash existente no servidor caso o cliente novo não trafegue passwordHash
            if (!merged.passwordHash && existing?.passwordHash) {
              merged.passwordHash = existing.passwordHash;
            }
            if (u.address && (!merged.street || !merged.number || !merged.zipcode)) {
              const rawAddr = String(u.address);
              const cepMatch = rawAddr.match(/\b\d{5}-?\d{3}\b/);
              if (cepMatch && !merged.zipcode) {
                merged.zipcode = cepMatch[0].replace(/\D/g, "");
              }
              const parts = rawAddr
                .replace(/\b\d{5}-?\d{3}\b/, "")
                .split(/[,\-·]/)
                .map((s: string) => s.trim())
                .filter(Boolean);
              if (parts[0] && !merged.street) merged.street = parts[0];
              if (parts[1] && !merged.number) merged.number = parts[1];
              if (parts[2] && !merged.neighborhood) merged.neighborhood = parts[2];
              if (parts[3] && !merged.city) merged.city = parts[3];
            }
            userMap.set(targetId, purgeFabricatedMockData(merged));
            touchedUserIds.add(targetId);
          }
        }
        // Processamento e sincronização em tempo real de transações e histórico de ações
        const incomingTxs = Array.isArray(body?.transactions)
          ? body.transactions
          : body?.transaction
          ? [body.transaction]
          : [];

        const trulyNewTxs: any[] = [];
        if (incomingTxs.length > 0) {
          const txMap = new Map<string, any>();
          for (const tx of serverState.transactions) {
            if (tx && tx.id) txMap.set(tx.id, tx);
          }
          const allKnownUsers = Array.from(userMap.values());
          for (const rawTx of incomingTxs) {
            if (rawTx && rawTx.id) {
              const isNewTx = !txMap.has(rawTx.id);
              if (rawTx.userId) {
                const resolvedUser =
                  findUserByAnyIdentifier(rawTx.userId, allKnownUsers) ||
                  findUserByAnyIdentifier(rawTx.userEmail, allKnownUsers) ||
                  findUserByAnyIdentifier(rawTx.userName, allKnownUsers);
                if (resolvedUser) {
                  rawTx.userId = resolvedUser.id;
                  if (!rawTx.userName && resolvedUser.fullName) rawTx.userName = resolvedUser.fullName;
                }
              }
              if (isNewTx) {
                txMap.set(rawTx.id, rawTx);
                trulyNewTxs.push(rawTx);
                // Para usuários já existentes cujo nfsBalance do cliente foi ignorado (LL-018),
                // aplica atomicamente apenas transações genuinamente novas no servidor.
                if (rawTx.userId && existingUserIds.has(rawTx.userId)) {
                  const targetUser = userMap.get(rawTx.userId);
                  const txAmount = Number(rawTx.amount || 0);
                  if (targetUser && !isNaN(txAmount) && txAmount !== 0) {
                    targetUser.nfsBalance = Math.max(0, Number(targetUser.nfsBalance || 0) + txAmount);
                    userMap.set(rawTx.userId, targetUser);
                    touchedUserIds.add(rawTx.userId);
                  }
                }
              }
            }
          }
          serverState.transactions = Array.from(txMap.values()).sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
          );
        }

        // 2. ATOMICIDADE MGM SERVER-SIDE: Creditar o padrinho no servidor central
        const serverGeneratedTxs: any[] = [];
        for (const rawUser of incomingUsers) {
          if (rawUser && (rawUser.referredBy || rawUser.referralCodeUsed)) {
            const refCode = String(rawUser.referredBy || rawUser.referralCodeUsed).trim().toUpperCase();
            const referrer = Array.from(userMap.values()).find(
              (u: any) => u.referralCode && u.referralCode.trim().toUpperCase() === refCode
            );
            if (referrer) {
              const resolvedIncomingId = rawUser.id || "";
              const deterministicRefTxId = `tx-referral-${referrer.id}-${resolvedIncomingId || Date.now()}`;
              const needleName = String(rawUser.fullName || "").trim().toLowerCase();
              const needleEmail = String(rawUser.email || "").trim().toLowerCase();
              const alreadyCredited = serverState.transactions.some((t: any) => {
                if (t.id === deterministicRefTxId) return true;
                if (t.userId !== referrer.id || t.category !== "referral") return false;
                const descLower = String(t.description || "").toLowerCase();
                return (
                  (needleName.length > 0 && descLower.includes(needleName)) ||
                  (needleEmail.length > 0 && descLower.includes(needleEmail)) ||
                  (resolvedIncomingId.length > 0 && descLower.includes(resolvedIncomingId.toLowerCase()))
                );
              });
              if (!alreadyCredited) {
                const referralBonus = 50;
                referrer.nfsBalance = (referrer.nfsBalance || 0) + referralBonus;
                userMap.set(referrer.id, referrer);
                touchedUserIds.add(referrer.id);
                const refTx = {
                  id: deterministicRefTxId,
                  userId: referrer.id,
                  userName: referrer.fullName || "Padrinho Netfits",
                  amount: referralBonus,
                  description: `Bônus por Indicar Novo Usuário (${rawUser.fullName || "Novo Membro"}) — MGM Oficial`,
                  category: "referral",
                  timestamp: new Date().toISOString(),
                };
                serverState.transactions.unshift(refTx);
                serverGeneratedTxs.push(refTx);
                console.log(`[MGM Backend] +${referralBonus} nfs creditados para ${referrer.fullName} pela indicação de ${rawUser.fullName}`);
                if (referrer.email && referrer.email.includes("@")) {
                  sendReferralCompletedEmail({
                    to: referrer.email,
                    nomeUsuario: referrer.fullName,
                    nomeAmigoIndicado: rawUser.fullName || "Novo Atleta",
                    pontosCreditados: referralBonus,
                    saldoAtual: referrer.nfsBalance,
                    referralCode: referrer.referralCode,
                    referralLink: `https://www.netfits.com.br/cadastro?ref=${referrer.referralCode}`,
                  }).catch((emailErr: any) => console.warn("[MGM Email] Aviso ao enviar e-mail de indicação:", emailErr));
                }
              }
            }
          }
        }

        serverState.users = Array.from(userMap.values());
        serverState.touchSync();

        // 3. PERSISTÊNCIA RELACIONAL CLOUDFLARE D1 (SERVER-AUTHORITATIVE SOBERANA)
        if (d1Service.isAvailable()) {
          try {
            for (const u of serverState.users) {
              if (touchedUserIds.has(u.id)) {
                await d1Service.upsertUser(u);
              }
            }
            for (const tx of [...trulyNewTxs, ...serverGeneratedTxs]) {
              await d1Service.insertTransaction(tx);
            }
          } catch (d1WriteErr) {
            console.warn("[users-sync] D1 write warning:", d1WriteErr);
          }
        }

        const sanitizedUsersForResponse = serverState.users.map((u) => sanitizeUserForClient(u));

        // 4. PERSISTÊNCIA SECUNDÁRIA NO GIST (BACKUP ASSÍNCRONO / DR — SEM CREDENCIAIS)
        try {
          await syncUsersAndTransactionsToCloud(sanitizedUsersForResponse, serverState.transactions);
        } catch (err) {
          console.warn("[users-sync] CloudSync Warning:", err);
        }

        return new Response(
          JSON.stringify({
            success: true,
            count: sanitizedUsersForResponse.length,
            users: sanitizedUsersForResponse,
            transactions: serverState.transactions,
            transactionsCount: serverState.transactions.length,
            updatedAt: serverState.lastSyncTimestamp,
          }),
          { status: 200, headers: corsHeaders }
        );
      } catch (err) {
        return new Response(
          JSON.stringify({ success: false, error: String(err) }),
          { status: 400, headers: corsHeaders }
        );
      }
    }

    // GET: Retornar todos os usuários, extrato de transações e pedidos reais
    // PRIORIDADE ABSOLUTA: Cloudflare D1 Relacional (netfits-db)
    let d1Loaded = false;
    let persistentOrders: any[] = [];

    if (d1Service.isAvailable()) {
      try {
        const d1Users = await d1Service.getAllUsers();
        const d1Txs = await d1Service.getAllTransactions(500);
        if (d1Users && d1Users.length > 0) {
          const formattedUsers = d1Users.map((du: any) => {
            let meta: any = {};
            if (du.metadata) {
              try { meta = typeof du.metadata === "string" ? JSON.parse(du.metadata) : du.metadata; } catch {}
            }
            return {
              ...meta,
              id: du.id,
              email: du.email,
              cpf: du.cpf,
              fullName: du.fullName,
              phone: du.phone,
              nfsBalance: Number(du.nfsBalance || 0),
              clubStatus: du.clubStatus,
              clubPlanId: du.clubPlanId,
              clubSubscriptionId: du.clubSubscriptionId,
              referralCode: du.referralCode,
              referredBy: du.referredBy,
              address: du.address,
              zipcode: du.zipcode,
              street: du.street,
              number: du.number,
              neighborhood: du.neighborhood,
              city: du.city,
              state: du.state,
              createdAt: du.createdAt,
              updatedAt: du.updatedAt,
            };
          });

          serverState.users = formattedUsers;
          if (d1Txs && d1Txs.length > 0) {
            serverState.transactions = d1Txs;
          }
          d1Loaded = true;
          serverState.lastSyncTimestamp = new Date().toISOString();
        }

        const d1Orders = await d1Service.getAllOrders(200);
        if (d1Orders && d1Orders.length > 0) {
          persistentOrders = d1Orders;
        }
      } catch (d1GetErr) {
        console.warn("[GET users-sync] D1 query warning:", d1GetErr);
      }
    }

    // FALLBACK SECUNDÁRIO: Se D1 não estiver ativo, carrega do Gist
    if (!d1Loaded) {
      try {
        const cloudData = await fetchPersistentUsersAndTransactionsFromCloud();
        if (cloudData && Array.isArray(cloudData.users) && cloudData.users.length > 0) {
          const mergedUserMap = new Map<string, any>();
          for (const u of serverState.users) {
            if (u && u.id) mergedUserMap.set(u.id, u);
          }
          for (const cu of cloudData.users) {
            if (cu && cu.id) {
              const existing = mergedUserMap.get(cu.id);
              mergedUserMap.set(cu.id, existing ? { ...existing, ...cu } : cu);
            }
          }
          serverState.users = Array.from(mergedUserMap.values());

          if (cloudData.transactions && cloudData.transactions.length > 0) {
            const txMap = new Map<string, any>();
            for (const tx of serverState.transactions) {
              if (tx && tx.id) txMap.set(tx.id, tx);
            }
            for (const ctx of cloudData.transactions) {
              if (ctx && ctx.id) txMap.set(ctx.id, ctx);
            }
            serverState.transactions = Array.from(txMap.values()).sort(
              (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
            );
          }
          if (cloudData.updatedAt) {
            serverState.lastSyncTimestamp = cloudData.updatedAt;
          }
        }
      } catch (err) {
        console.warn("[GET users-sync] Cloud hydration warning:", err);
      }
    }

    if (!persistentOrders || persistentOrders.length === 0) {
      try {
        persistentOrders = await fetchPersistentOrders();
      } catch (err) {
        console.warn("[GET users-sync] Orders hydration warning:", err);
      }
    }

    const sanitizedOrders = (persistentOrders || []).map((ord: any) => ({
      _id: ord._id || ord.orderRef,
      orderRef: ord.orderRef || ord._id,
      type: ord.type || "ORDER",
      status: ord.status || "PAID",
      paymentStatus: ord.paymentStatus || "PAID",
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
      netfitsProcessing: ord.netfitsProcessing
        ? {
            pointsUsed: ord.netfitsProcessing.pointsUsed,
            pointsEarned: ord.netfitsProcessing.pointsEarned,
            cashbackCredited: ord.netfitsProcessing.cashbackCredited,
          }
        : undefined,
      createdAt: ord.createdAt,
      updatedAt: ord.updatedAt,
      paidAt: ord.paidAt,
    }));

    let serverQuizCompletions: any[] = [];
    let serverUserBadges: any[] = [];
    let serverReadReceipts: any[] = [];
    let serverPendingWorkouts: any[] = [];
    let serverWearableTelemetry = { garminEventsCount: 0, rookEventsCount: 0 };

    if (d1Service.isAvailable()) {
      try {
        serverQuizCompletions = await d1Service.getQuizCompletions();
        serverUserBadges = await d1Service.getUserBadges();
        serverReadReceipts = await d1Service.getFeedReadReceipts();
        serverPendingWorkouts = await d1Service.getAllPendingWorkouts(100);
        serverWearableTelemetry = await d1Service.getWearableTelemetryCounts();
      } catch (err) {
        console.warn("[GET users-sync] Erro ao carregar SSOT D1 (quizzes/badges/wearables):", err);
      }
    }

    const sanitizedUsers = serverState.users.map((u) => sanitizeUserForClient(u));

    // Isolamento de escopo por usuário (usado pelo app mobile: trafega apenas o usuário autenticado, sem PII de terceiros)
    const scopeUserId = url.searchParams.get("userId")?.trim();
    const isSelfScope = url.searchParams.get("scope") === "self" && Boolean(scopeUserId);

    if (isSelfScope && scopeUserId) {
      const targetUser = sanitizedUsers.find(
        (u: any) =>
          u &&
          (u.id === scopeUserId ||
            (u.email && u.email.toLowerCase() === scopeUserId.toLowerCase()))
      );
      const resolvedId = (targetUser as any)?.id || scopeUserId;
      const scopedUsers = targetUser ? [targetUser] : [];
      const scopedTxs = serverState.transactions.filter(
        (t: any) => t && (t.userId === resolvedId || t.userId === scopeUserId)
      );
      const scopedOrders = sanitizedOrders.filter(
        (o: any) =>
          o &&
          (o.customer?.ref === resolvedId ||
            o.customer?.ref === scopeUserId ||
            o.metadata?.userId === resolvedId)
      );
      const scopedQuizzes = serverQuizCompletions.filter((q: any) => q?.userId === resolvedId);
      const scopedBadges = serverUserBadges.filter((b: any) => b?.userId === resolvedId);
      const scopedReceipts = serverReadReceipts.filter((r: any) => r?.userId === resolvedId);
      const scopedWorkouts = serverPendingWorkouts.filter((w: any) => w?.userId === resolvedId);

      return new Response(
        JSON.stringify({
          success: true,
          scope: "self",
          count: scopedUsers.length,
          users: scopedUsers,
          transactions: scopedTxs,
          transactionsCount: scopedTxs.length,
          orders: scopedOrders,
          ordersCount: scopedOrders.length,
          quizCompletions: scopedQuizzes,
          userBadges: scopedBadges,
          readReceipts: scopedReceipts,
          pendingWorkouts: scopedWorkouts,
          updatedAt: serverState.lastSyncTimestamp,
        }),
        { status: 200, headers: corsHeaders }
      );
    }

    return new Response(
      JSON.stringify({
        success: true,
        count: sanitizedUsers.length,
        users: sanitizedUsers,
        transactions: serverState.transactions,
        transactionsCount: serverState.transactions.length,
        orders: sanitizedOrders,
        ordersCount: sanitizedOrders.length,
        quizCompletions: serverQuizCompletions,
        userBadges: serverUserBadges,
        readReceipts: serverReadReceipts,
        pendingWorkouts: serverPendingWorkouts,
        wearableTelemetry: serverWearableTelemetry,
        updatedAt: serverState.lastSyncTimestamp,
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  // ==========================================
  // AGENTE 20: ENDPOINT DO REAL-TIME LEDGER SENTINEL
  // ==========================================
  if (url.pathname === "/api/ledger/sentinel-check" || url.pathname === "/api/ledger/sentinel-check/") {
    const autoHeal = url.searchParams.get("autoHeal") === "true" || req.method === "POST";
    const auditResult = await realTimeLedgerSentinel.runFullAudit(autoHeal);

    return new Response(
      JSON.stringify({
        success: true,
        agent: "Real-Time Online Ledger Sentinel & Live Sync Agent (Agente 20)",
        status: auditResult.isFullyBalanced ? "HEALTHY" : "DISCREPANCY_DETECTED",
        audit: auditResult,
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  // ==========================================
  // ENDPOINTS DE EXTRATO DE TRANSAÇÕES EM TEMPO REAL
  // ==========================================
  if (url.pathname === "/api/transactions-sync" || url.pathname === "/api/transactions-sync/") {
    const filterUserId = url.searchParams.get("userId") || url.searchParams.get("id");
    let matchedUserId: string | null = null;
    if (filterUserId) {
      const found = findUserByAnyIdentifier(filterUserId, serverState.users);
      matchedUserId = found ? found.id : filterUserId;
    }
    const txs = matchedUserId
      ? serverState.transactions.filter(
          (t) => t.userId === matchedUserId || t.userId === filterUserId
        )
      : serverState.transactions;

    return new Response(
      JSON.stringify({
        success: true,
        count: txs.length,
        transactions: txs,
        updatedAt: serverState.lastSyncTimestamp,
      }),
      { status: 200, headers: corsHeaders }
    );
  }

  return null;
}
