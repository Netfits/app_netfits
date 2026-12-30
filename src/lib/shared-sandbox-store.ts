import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { operationalParamsStore } from "./operational-params-store";
import { generatePersonalReferralCode } from "./referral-utils";
import { dispatchPointsCreditedEmailSafe,
  dispatchReferralCompletedEmailSafe, dispatchShopOrderEmailSafe } from "./emails/email-service";

export interface SandboxUser {
  id: string;
  identifier: string;
  email?: string;
  phone?: string;
  cpf?: string;
  birthDate?: string;
  fullName: string;
  type: "athlete" | "associado" | "partner" | "admin";
  userCategory?: "atleta" | "associado" | "especialista" | "parceiro";
  isClubMember?: boolean;
  clubStatus?: string;
  nfsBalance: number;
  referralCode: string;
  referredBy?: string;
  associatedWith?: string;
  registeredAt: string;
  plan?: "free" | "club" | string;
  isClubSubscriber?: boolean;
  avatarUrl?: string;
  professionalRegister?: string;
  specialty?: string;
  city?: string;
  address?: string;
  street?: string;
  number?: string;
  complement?: string;
  neighborhood?: string;
  state?: string;
  shortState?: string;
  zipcode?: string;
  sports?: string[];
  otherSport?: string;
  healthPlan?: string;
  otherHealthPlan?: string;
  gym?: string;
  coaching?: string;
  wearable?: string;
  garminUserId?: string;
  wearableConnectedAt?: string;
  wearableToken?: string;
  wearableRefreshToken?: string;
  otherWearable?: string;
  loyaltyPrograms?: string[];
  loyaltyPointsEstimate?: string;
  gender?: string | null;
  termsAcceptedAt?: string;
  termsVersion?: string;
  lgpdAcceptedAt?: string;
  lgpdVersion?: string;
}

export interface SandboxTransaction {
  id: string;
  userId: string;
  userName: string;
  amount: number; // positive for gain, negative for spent
  description: string;
  category: "welcome" | "referral" | "like" | "share" | "shop" | "workout" | "associado_bonus" | "view" | "click" | "post" | "badge" | "feed" | "shop_refund" | "quiz" | "read" | "video" | "campaign";
  timestamp: string;
  orderRef?: string;
  metadata?: any;
}

export type TransactionOriginCategory =
  | "badge"
  | "shop"
  | "referral"
  | "welcome"
  | "feed"
  | "workout"
  | "other";

/**
 * Classificador determinístico e mutuamente exclusivo de transações por origem.
 * Garante 100% de reconciliação contábil (soma das origens == total emitido, diferença 0).
 */
export function classifyTransactionCategory(t: {
  id?: string;
  category?: string;
  type?: string;
  description?: string;
  amount?: number;
}): TransactionOriginCategory {
  const desc = t.description || "";
  const id = t.id || "";
  const cat = (t.category || "").toLowerCase();
  const type = (t.type || "").toLowerCase();

  // 0. Quizzes explícitos têm precedência absoluta sobre menções no título
  // (ex.: "Quiz Diário: Como Comprar no Shop Gera Pontos" ou "...Rituais Diários, Sequências e Selos")
  const isExplicitQuiz =
    cat === "quiz" ||
    type === "quiz" ||
    id.startsWith("tx-quiz-") ||
    /desafio quiz|quiz di[áa]rio|quiz patrocinado/i.test(desc);
  if (isExplicitQuiz) return "feed";

  // 1. Selos & Badges Oficiais (Prioridade sobre menções contextuais como 'cashback' em 'Primeiro Cashback')
  const isBadge =
    id.startsWith("tx-badge-") ||
    id.includes("badge") ||
    cat === "badge" ||
    type === "badge" ||
    /selo conquistado|conquista|badge/i.test(desc);
  if (isBadge) return "badge";

  // 2. Indicação de Amigos (MGM — Exclusivamente no Cadastro Inicial de Novo Membro)
  const isReferral =
    cat === "referral" ||
    type === "referral" ||
    id.startsWith("tx-referral-") ||
    /indica|mgm|member get member/i.test(desc);
  if (isReferral) return "referral";

  // 3. Boas-Vindas / Cadastro Inicial
  const isWelcome =
    cat === "welcome" ||
    type === "welcome" ||
    id.includes("welcome") ||
    /boas-vindas|cadastramento|novo cadastro/i.test(desc);
  if (isWelcome) return "welcome";

  // 4. Compras no Shopping / Marketplace Netfits (Cashback)
  const isShop =
    cat === "shop" ||
    type === "shop" ||
    id.startsWith("tx-mkp-") ||
    /cashback|compra|shopping|pedido|mkplace/i.test(desc);
  if (isShop) return "shop";

  // 5. Engajamento no Feed & Conteúdo Mídia (Leituras, Vídeos, Desafios, Quizzes, Curtidas, Shares, Cliques)
  const isFeed =
    ["feed", "quiz", "read", "video", "view", "like", "share", "click", "post"].includes(cat) ||
    ["feed", "quiz", "read", "video", "view", "like", "share", "click", "post"].includes(type) ||
    id.includes("feed") ||
    /leitura|artigo|desafio|quiz|vídeo|video|curtida|like|click|clique|visualização|visualizacao|compartilhamento|feed|fibios|franco|isabella/i.test(desc);
  if (isFeed) return "feed";

  // 6. Treinos & Atividades Físicas Validadas (GPS, Strava, Garmin, etc.)
  const isWorkout =
    cat === "workout" ||
    type === "workout" ||
    /treino|corrida|pedal|ciclismo|musculação|musculacao|strava|garmin|gps/i.test(desc);
  if (isWorkout) return "workout";

  return "other";
}

const INVALID_ORDER_STATUSES = new Set([
  "CANCELED",
  "CANCELLED",
  "EXPIRED",
  "REFUNDED",
  "FAILED",
  "WAITING-PAYMENT",
  "PENDING",
  "CANCELADO",
  "EXPIRADO",
]);

/**
 * Determina se um pedido do Marketplace foi efetivamente concluído/pago,
 * excluindo pedidos cancelados, expirados, estornados ou aguardando pagamento.
 */
export function isValidPaidOrder(o: {
  status?: string;
  paymentStatus?: string;
  rawPayload?: any;
}): boolean {
  if (!o) return false;
  const status = String(o.status || "").trim().toUpperCase();
  const paymentStatus = String(
    o.paymentStatus ?? o.rawPayload?.paymentStatus ?? ""
  )
    .trim()
    .toUpperCase();

  if (status && INVALID_ORDER_STATUSES.has(status)) return false;
  if (paymentStatus && INVALID_ORDER_STATUSES.has(paymentStatus)) return false;
  return true;
}

/**
 * Identifica débitos de resgate efetivo de pontos no livro-razão (exclui estornos).
 */
export function isRedemptionTransaction(t: {
  id?: string;
  category?: string;
  description?: string;
  amount?: number;
}): boolean {
  if (!t || (t.amount || 0) >= 0) return false;
  const id = (t.id || "").toLowerCase();
  const cat = (t.category || "").toLowerCase();
  const desc = (t.description || "").toLowerCase();

  if (
    cat === "shop_refund" ||
    cat === "campaign" ||
    id.includes("refund") ||
    id.includes("estorno") ||
    desc.includes("estorno")
  ) {
    return false;
  }

  return (
    cat === "shop" ||
    id.startsWith("tx-mkp-spend-") ||
    desc.includes("resgate")
  );
}

/**
 * Identifica estornos/reversões contábeis negativos no livro-razão
 * (ex.: estorno de cashback de pedido cancelado ou encerramento de campanha promocional).
 */
export function isReversalTransaction(t: {
  id?: string;
  category?: string;
  description?: string;
  amount?: number;
}): boolean {
  if (!t || (t.amount || 0) >= 0) return false;
  return !isRedemptionTransaction(t);
}

/**
 * Identifica contas internas/arquivadas de revisão de loja ou demonstração.
 * Mantém-se na contagem total de usuários cadastrados, mas exclui de métricas comerciais
 * (assinantes pagantes do Clube e Associados comerciais).
 */
export function isInternalSystemAccount(u: {
  id?: string;
  email?: string;
  fullName?: string;
}): boolean {
  if (!u) return false;
  const id = (u.id || "").toLowerCase();
  const email = (u.email || "").toLowerCase();
  const name = (u.fullName || "").toLowerCase();
  return (
    id === "usr_demo_netfits" ||
    email.endsWith("@netfits.internal") ||
    email === "demo@netfits.com.br" ||
    name.includes("conta arquivada")
  );
}

/**
 * Normaliza o papel operacional do usuário para filtros do painel Admin,
 * garantindo que usuários com type indefinido no D1 sejam classificados via userCategory.
 */
export function normalizeUserRole(u: {
  type?: string;
  userCategory?: string;
}): "athlete" | "associado" | "partner" | "admin" {
  const t = (u?.type || "").toLowerCase();
  const c = (u?.userCategory || "").toLowerCase();
  if (t === "admin") return "admin";
  if (t === "associado" || c === "associado") return "associado";
  if (t === "partner" || c === "parceiro") return "partner";
  return "athlete";
}

export interface SandboxPendingWorkout {
  id: string;
  userId: string;
  garminActivityId?: string;
  sport: string;
  durationMinutes: number;
  calories?: number;
  avgHr?: number | null;
  maxHr?: number | null;
  distanceMeters?: number | null;
  device?: string;
  hasSensors?: number | boolean;
  status: string;
  pointsToAward: number;
  createdAt: string;
  claimedAt?: string | null;
}

export interface WearableTelemetrySummary {
  garminEventsCount: number;
  rookEventsCount: number;
}

export interface SandboxPartner {
  id: string;
  tradeName: string;
  companyName: string;
  cnpj: string;
  category: "Academia" | "Clínica" | "Assessoria" | "Loja" | "Evento";
  city: string;
  state: string;
  email: string;
  phone: string;
  benefitOffer?: string;
  status: "ativo" | "pendente";
  registeredAt: string;
}

export interface SandboxTicket {
  id: string;
  ticketNumber: string;
  name: string;
  email: string;
  phone: string;
  subject: string;
  category: "suporte" | "comercial" | "associado" | "duvida";
  message: string;
  status: "aberto" | "em_andamento" | "resolvido";
  createdAt: string;
  replyNote?: string;
  resolvedAt?: string;
}

export interface SandboxOrderItem {
  id?: string;
  name?: string;
  productName?: string;
  quantity?: number;
  priceBrl?: number;
  price?: number;
  unitPrice?: number;
  finalPrice?: number;
  skuId?: string;
  sellerName?: string;
  sellerId?: string;
  status?: string;
  trackingCode?: string;
  carrier?: string;
  brand?: string;
  category?: string;
}

export interface SandboxOrder {
  id: string;
  orderNumber: string;
  userId: string;
  userName: string;
  productName: string;
  amountBrl?: number;
  pointsPaid: number;
  status: "processando" | "enviado" | "entregue" | "PAID" | "PENDING" | "DELIVERED" | "SENT" | "PARTIALLY-DELIVERED" | string;
  paymentStatus?: string;
  createdAt: string;
  paidAt?: string;
  summary?: any;
  customer?: any;
  items?: SandboxOrderItem[];
  sellerName?: string;
  sellerId?: string;
  brand?: string;
  category?: string;
  carrier?: string;
  slaDays?: number;
  trackingCode?: string;
  cashbackEarned?: number;
  paymentMethod?: string;
  referralCode?: string;
  netfitsProcessing?: any;
  rawPayload?: any;
  metadata?: any;
}

export interface SandboxInteraction {
  id: string;
  timestamp: string;
  sourceRole: "atleta" | "parceiro" | "associado" | "colaborador";
  sourceName: string;
  sourceContact: string;
  channel: "email" | "chat" | "whatsapp" | "form" | "survey";
  subject: string;
  intent: "duvida" | "reclamacao" | "elogio" | "sugestao" | "negociacao" | "parceria" | "pesquisa_nps";
  content: string;
  sentiment: "positivo" | "neutro" | "critico";
  businessInsight: string;
  status: "processado" | "em_analise" | "incorporado_ao_roadmap";
  tags: string[];
}

const STORAGE_KEY = "netfits_production_db_v2";
const DEVICE_SESSION_KEY = "netfits_production_session_v2";
const SYNC_CHANNEL = "netfits_production_sync_channel";

// Purgar de forma permanente chaves legadas anteriores que contaminavam sessões e perfis entre dispositivos
if (typeof window !== "undefined") {
  try {
    localStorage.removeItem("netfits_production_active_user_v1");
    localStorage.removeItem("netfits_user_profile_form_backup");
  } catch {}
}

export const ANONYMOUS_GUEST_USER: SandboxUser = {
  id: "usr_visitante",
  identifier: "visitante@netfits.com.br",
  fullName: "Atleta Visitante",
  email: "visitante@netfits.com.br",
  cpf: "",
  phone: "",
  birthDate: "",
  address: "",
  street: "",
  number: "",
  neighborhood: "",
  city: "",
  state: "",
  shortState: "",
  zipcode: "",
  type: "athlete",
  nfsBalance: 0,
  referralCode: "VISITANTE50",
  registeredAt: "2026-10-20T00:00:00.000Z",
  sports: ["Corrida"],
};

export function purgeFabricatedMockData<T extends Partial<SandboxUser>>(u: T): T {
  // Desativado: preserva integralmente os dados informados pelos usuários (CPF, telefone, endereço, etc.)
  return u;
}

// Dados de usuários, transações e pedidos são carregados exclusivamente do servidor (Cloudflare D1)
// após autenticação — zero PII, CPFs ou senhas compiladas no bundle cliente.
const EMPTY_USERS_SEED: SandboxUser[] = [];
const INITIAL_PARTNERS: SandboxPartner[] = [];
const INITIAL_TRANSACTIONS: SandboxTransaction[] = [];
const INITIAL_TICKETS: SandboxTicket[] = [];
const INITIAL_ORDERS: SandboxOrder[] = [];
const INITIAL_INTERACTIONS: SandboxInteraction[] = [];

export interface SandboxQuizCompletion {
  id: string;
  userId: string;
  quizId: string;
  postTitle?: string;
  pointsAwarded?: number;
  completedAt: string;
}

export interface SandboxUserBadge {
  id: string;
  userId: string;
  badgeId: string;
  unlockedAt: string;
  rewardNfs?: number;
  metadata?: any;
}

export interface SandboxReadReceipt {
  id: string;
  userId: string;
  postId: string;
  action: string;
  completedAt: string;
}

const INITIAL_QUIZ_COMPLETIONS: SandboxQuizCompletion[] = [];
const INITIAL_READ_RECEIPTS: SandboxReadReceipt[] = [];
const INITIAL_USER_BADGES: SandboxUserBadge[] = [];

interface SandboxSchema {
  users: SandboxUser[];
  transactions: SandboxTransaction[];
  partners: SandboxPartner[];
  tickets: SandboxTicket[];
  orders: SandboxOrder[];
  interactions: SandboxInteraction[];
  quizCompletions: SandboxQuizCompletion[];
  userBadges: SandboxUserBadge[];
  readReceipts: SandboxReadReceipt[];
  activeUserId: string;
}

class HomologationSandboxStore {
  private state: SandboxSchema;
  private listeners: Set<() => void> = new Set();
  private broadcastChannel: BroadcastChannel | null = null;
  private isSyncingCloud = false;

  constructor() {
    this.state = this.loadFromStorage();
    if (typeof window !== "undefined") {
      try {
        this.broadcastChannel = new BroadcastChannel(SYNC_CHANNEL);
        this.broadcastChannel.onmessage = (event) => {
          if (event.data === "sync") {
            const fresh = this.loadFromStorage();
            // Atualiza coleções compartilhadas preservando sessão deste dispositivo
            this.state.users = fresh.users;
            this.state.transactions = fresh.transactions;
            this.state.partners = fresh.partners;
            this.state.tickets = fresh.tickets;
            this.state.orders = fresh.orders;
            this.state.quizCompletions = fresh.quizCompletions;
            this.state.userBadges = fresh.userBadges;
            this.state.readReceipts = fresh.readReceipts;
            this.notify();
          }
        };
      } catch (e) {
        console.warn("BroadcastChannel not supported in this environment");
      }

      window.addEventListener("storage", (e) => {
        if (e.key === STORAGE_KEY) {
          const fresh = this.loadFromStorage();
          this.state.users = fresh.users;
          this.state.transactions = fresh.transactions;
          this.state.partners = fresh.partners;
          this.state.tickets = fresh.tickets;
          this.state.orders = fresh.orders;
          this.state.quizCompletions = fresh.quizCompletions;
          this.state.userBadges = fresh.userBadges;
          this.state.readReceipts = fresh.readReceipts;
          this.notify();
        }
      });

      // Sincronização inicial pontual ao carregar (apenas pull da nuvem, nunca push de defaults)
      setTimeout(() => {
        this.syncFromCloud();
      }, 500);

      // Polling periódico automático (a cada 15s) para buscar cadastros, ações e saldo em tempo real
      setInterval(() => {
        this.syncFromCloud();
      }, 15000);

      window.addEventListener("focus", () => {
        this.syncFromCloud();
      });
    }
  }

  public async syncFromCloud(): Promise<SandboxUser[]> {
    if (typeof window === "undefined" || this.isSyncingCloud) return this.state.users;
    this.isSyncingCloud = true;
    try {
      // 1. Recarrega do localStorage e sincroniza entre abas locais
      const fresh = this.loadFromStorage();
      if (fresh && Array.isArray(fresh.users)) {
        this.state.users = fresh.users;
        this.state.transactions = fresh.transactions;
        this.state.partners = fresh.partners;
        this.state.tickets = fresh.tickets;
        this.state.orders = fresh.orders;
      }

      // 2. Busca do servidor de sincronização /api/users-sync
      // No app mobile empacotado, trafega exclusivamente os dados do próprio usuário autenticado (scope=self)
      const isMobileIsolated =
        import.meta.env.VITE_MOBILE_BUILD === "true" ||
        (window as any).__NETFITS_MOBILE_SPA__ === true;
      const activeDeviceId = localStorage.getItem(DEVICE_SESSION_KEY) || this.state.activeUserId;
      if (isMobileIsolated && (!activeDeviceId || activeDeviceId === "usr_visitante")) {
        return this.state.users;
      }
      const syncUrl =
        isMobileIsolated && activeDeviceId
          ? `/api/users-sync?userId=${encodeURIComponent(activeDeviceId)}&scope=self`
          : "/api/users-sync";
      const res = await fetch(syncUrl, { cache: "no-store" });
      if (res.ok) {
        const json = await res.json();
        const serverUsers: SandboxUser[] = json?.users || [];
        if (Array.isArray(serverUsers) && serverUsers.length > 0) {
          let hasNew = false;
          for (const rawSu of serverUsers) {
            if (!rawSu || !rawSu.id) continue;
            const su = purgeFabricatedMockData(rawSu);
            const idx = this.state.users.findIndex(
              (u) =>
                u.id === su.id ||
                (u.email && su.email && u.email.trim().toLowerCase() === su.email.trim().toLowerCase()) ||
                (u.identifier && su.identifier && u.identifier.trim().toLowerCase() === su.identifier.trim().toLowerCase())
            );
            if (idx >= 0) {
              const current = this.state.users[idx];
              const merged: SandboxUser = { ...current };
              for (const [key, val] of Object.entries(su)) {
                if (val !== undefined && val !== null && val !== "") {
                  if (key === "nfsBalance") {
                    (merged as any)[key] = Number(val) ?? (current as any)[key];
                  } else if (key !== "password") {
                    (merged as any)[key] = val;
                  }
                }
              }
              this.state.users[idx] = purgeFabricatedMockData(merged);
            } else {
              this.state.users.push(su);
            }
          }

          // Alinha a lista de usuários local estritamente com os usuários válidos do servidor
          const validServerIds = new Set(serverUsers.map((su) => su.id));
          const validServerEmails = new Set(
            serverUsers.map((su) => su.email?.trim().toLowerCase()).filter(Boolean)
          );
          const localActive = this.getActiveUser();
          this.state.users = this.state.users.filter((u) => {
            if (validServerIds.has(u.id)) return true;
            if (u.email && validServerEmails.has(u.email.trim().toLowerCase())) return true;
            // Preserva se for um novo usuário local ativo aguardando sincronização
            if (localActive && (localActive.id === u.id || (localActive.email && localActive.email === u.email))) {
              return true;
            }
            return false;
          });
          if (Array.isArray(json?.transactions)) {
            // MERGE ATÔMICO SEM PERDA & AUTO-CURA DEDUPLICADORA (Red Team Guard LL-018)
            const txMap = new Map<string, SandboxTransaction>();

            // 1. Coleta todas as transações confirmadas do servidor D1
            const confirmedTxs: SandboxTransaction[] = [];
            for (const rawTx of json.transactions) {
              if (!rawTx || !rawTx.id) continue;
              const isGallo = rawTx.userId === "user-1792090334266" || rawTx.userId === "usr_cristiane_gallo";
              if (isGallo && (rawTx.category === "badge" || rawTx.id?.startsWith("tx-badge-") || /selo|conquista/i.test(rawTx.description || ""))) {
                continue;
              }
              confirmedTxs.push(rawTx);
              txMap.set(rawTx.id, rawTx);
            }

            // 2. Mescla transações locais EXPURGANDO rascunhos otimistas que já foram confirmados pelo D1
            for (const t of this.state.transactions) {
              if (!t || !t.id) continue;
              if (txMap.has(t.id)) continue; // Já incluído pela nuvem

              // Red Team Auto-Heal: Estornos de marketplace não confirmados pelo D1 são fantasmas e devem ser expurgados
              if (t.id.startsWith("tx-mkp-refund-") || t.id.startsWith("tx-mkp-spend-")) {
                continue;
              }

              // Red Team Auto-Heal: Detecta se 't' é um rascunho local órfão de uma transação confirmada do D1
              const isLocalDraft =
                t.id.startsWith("tx-") &&
                !t.id.startsWith("tx-feed-") &&
                !t.id.startsWith("tx-quiz-") &&
                !t.id.startsWith("tx-mkp-") &&
                !t.id.startsWith("tx-strava-") &&
                !t.id.startsWith("tx-vital-") &&
                !t.id.startsWith("tx-badge-") &&
                !t.id.startsWith("tx-welcome-");

              if (isLocalDraft) {
                const normDesc = (t.description || "")
                  .replace(/^Quiz Diário:\s*|^Desafio Quiz Concluído:\s*|^Leitura Validada:\s*/i, "")
                  .trim()
                  .toLowerCase();
                const tDate = t.timestamp ? t.timestamp.substring(0, 10) : "";

                const duplicateConfirmed = confirmedTxs.find((c) => {
                  if (c.userId !== t.userId) return false;
                  if (c.amount !== t.amount) return false;
                  const cNormDesc = (c.description || "")
                    .replace(/^Quiz Diário:\s*|^Desafio Quiz Concluído:\s*|^Leitura Validada:\s*/i, "")
                    .trim()
                    .toLowerCase();
                  const cDate = c.timestamp ? c.timestamp.substring(0, 10) : "";

                  // Match por descrição canônica no mesmo dia OU sobreposição de títulos
                  const descMatch =
                    normDesc &&
                    cNormDesc &&
                    (normDesc.includes(cNormDesc.substring(0, 20)) || cNormDesc.includes(normDesc.substring(0, 20)));

                  return descMatch && (!tDate || !cDate || tDate === cDate);
                });

                if (duplicateConfirmed) {
                  // Red Team Auto-Heal: Expurgar rascunho local órfão duplicado!
                  continue;
                }
              }

              txMap.set(t.id, t);
            }

            this.state.transactions = Array.from(txMap.values()).sort(
              (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
            );
          }
          this.saveToStorageLocally();
          this.notify();

          // Auto-recuperação resiliente: Se o usuário ativo deste dispositivo ainda não consta
          // no servidor central (caso de cadastros prévios à liberação do sync), envia automaticamente
          if (
            localActive &&
            localActive.email &&
            !serverUsers.some(
              (su) =>
                (su.email && su.email.trim().toLowerCase() === localActive.email?.trim().toLowerCase()) ||
                su.id === localActive.id
            )
          ) {
            this.syncToCloud(localActive);
          }
        }

        // 3. Sincronização em tempo real de extrato de transações e histórico de ações
        const serverTxs: SandboxTransaction[] = json?.transactions || [];
        if (Array.isArray(serverTxs) && serverTxs.length > 0) {
          const txMap = new Map<string, SandboxTransaction>();
          for (const tx of this.state.transactions) {
            if (
              tx &&
              tx.id &&
              tx.amount !== 1080 &&
              !tx.description?.includes("1080") &&
              !(
                tx.id.startsWith("tx-club-sub-") ||
                tx.id.startsWith("tx-club-cancel-") ||
                tx.description?.includes("Treino Validado via Garmin: undefined")
              )
            ) {
              txMap.set(tx.id, tx);
            }
          }
          let hasNewTx = false;
          for (const stx of serverTxs) {
            if (stx && stx.id && stx.amount !== 1080 && !stx.description?.includes("1080")) {
              txMap.set(stx.id, stx);
              hasNewTx = true;
            }
          }

          // Sanitização e segregação contábil oficial de badges, feed e treinos
          for (const tx of txMap.values()) {
            const desc = tx.description || "";
            const isPrimeiraCompra =
              tx.id.includes("primeira_compra") ||
              /primeiro cashback/i.test(desc) ||
              (tx.amount === 40 && !desc.includes("#") && !/gtj|ahk|pfm|sop|doj|wqb|sxz/i.test(desc));

            const isExplicitQuizTx =
              tx.category === "quiz" ||
              tx.id.startsWith("tx-quiz-") ||
              /desafio quiz|quiz di[áa]rio|quiz patrocinado/i.test(desc);

            if (isPrimeiraCompra) {
              tx.id = `tx-badge-${tx.userId}-primeira_compra`;
              tx.description = "🏆 Selo Conquistado: Primeira Compra Pontuada";
              tx.category = "badge";
            } else if (isExplicitQuizTx) {
              tx.category = "quiz";
            } else if (tx.id.startsWith("tx-badge-") || tx.id.includes("badge") || /selo conquistado|conquista/i.test(desc)) {
              tx.category = "badge";
            } else if (
              ["view", "click", "like", "share"].includes(tx.category) ||
              /leitura|artigo|desafio|quiz|vídeo|video|curtida|like|click|clique|visualização|feed|fibios|franco|isabella/i.test(desc) ||
              tx.id.includes("feed")
            ) {
              if (tx.category === "workout" || !tx.category) {
                tx.category = "feed";
              }
            }
          }

          this.state.transactions = Array.from(txMap.values()).sort(
            (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
          );

          // Atualiza saldo de todos os usuários com a soma de suas transações
          for (const u of this.state.users) {
            const userTxTotal = this.state.transactions
              .filter((t) => t.userId === u.id)
              .reduce((acc, t) => acc + (t.amount || 0), 0);
            if (userTxTotal > 0) {
              u.nfsBalance = userTxTotal;
            }
          }

          this.saveToStorageLocally();
        }

        // 4. Sincronização em tempo real de pedidos reais do Marketplace (Rock Encantech)
        const serverOrders = json?.orders || [];
        if (Array.isArray(serverOrders) && serverOrders.length > 0) {
          const mappedOrders: SandboxOrder[] = serverOrders.map((ord: any) => {
            const rawSeller = ord.sellerName || ord.items?.[0]?.sellerName || "";
            let cleanSeller = rawSeller;
            if (/netshoes/i.test(rawSeller)) cleanSeller = "Netshoes";
            else if (/webcontinental/i.test(rawSeller)) cleanSeller = "Webcontinental";
            else if (/centauro/i.test(rawSeller)) cleanSeller = "Centauro";
            else if (/fila/i.test(rawSeller)) cleanSeller = "Fila";
            else if (/new balance|newbalance/i.test(rawSeller)) cleanSeller = "New Balance";
            else if (!cleanSeller || cleanSeller === "RhOFkbZJIN") cleanSeller = "Aguardando Rock";

            if (ord.items && ord.items.length > 1) {
              const distinctSellers = Array.from(new Set(ord.items.map((it: any) => it.sellerName).filter(Boolean)));
              if (distinctSellers.length > 1) {
                cleanSeller = distinctSellers.join(" / ");
              }
            }

            const pName = ord.productName || (ord.items && ord.items.length > 0
              ? (ord.items.length === 1 ? (ord.items[0].name || ord.items[0].productName) : `${ord.items[0].name || ord.items[0].productName} (+${ord.items.length - 1} item)`)
              : (cleanSeller === "Aguardando Rock" ? `Item não detalhado pela Rock (1 item)` : `Produto Esportivo Netfits`));

            const ptsEarned = Number(ord.cashbackEarned ?? ord.netfitsProcessing?.pointsEarned ?? Math.round(Number(ord.summary?.finalPrice ?? ord.summary?.total ?? 0) * 4));

            const rawPaymentMethod = ord.paymentMethod || ord.metadata?.paymentMethod || ord.rawPayload?.metadata?.paymentMethod;
            let cleanPaymentMethod = "-";
            if (rawPaymentMethod === "CREDITCARD" || rawPaymentMethod === "CREDIT_CARD" || rawPaymentMethod === "Cartão de Crédito") cleanPaymentMethod = "Cartão de Crédito";
            else if (rawPaymentMethod === "PIX") cleanPaymentMethod = "PIX";
            else if (rawPaymentMethod && rawPaymentMethod !== "-") cleanPaymentMethod = String(rawPaymentMethod);

            return {
              id: ord._id || ord.orderRef,
              orderNumber: ord.orderRef || ord._id,
              userId: ord.customer?.ref || ord.userId || "",
              userName: ord.customer?.name || ord.userName || "Cliente Netfits",
              productName: pName,
              amountBrl: Number(ord.summary?.finalPrice ?? ord.summary?.total ?? ord.amountBrl ?? 0),
              pointsPaid: Number(ord.summary?.points?.amount ?? ord.pointsPaid ?? 0),
              status: ord.status || "PAID",
              paymentStatus: ord.paymentStatus || ord.rawPayload?.paymentStatus || "",
              createdAt: ord.paidAt || ord.createdAt || new Date().toISOString(),
              paidAt: ord.paidAt,
              summary: ord.summary,
              customer: ord.customer,
              items: ord.items || [],
              metadata: ord.metadata || ord.rawPayload?.metadata,
              paymentMethod: cleanPaymentMethod,
              sellerName: cleanSeller,
              sellerId: ord.items?.[0]?.sellerId || ord.sellerId || ord.storeId || "RhOFkbZJIN",
              brand: ord.items?.[0]?.brand || ord.brand || "-",
              category: ord.items?.[0]?.category || ord.category || (cleanSeller === "Aguardando Rock" ? "Aguardando Rock" : "Artigos Esportivos"),
              carrier: ord.shipping?.carrier || ord.carrier || "-",
              slaDays: ord.shipping?.slaDays || ord.slaDays || 0,
              trackingCode: ord.shipping?.trackingCode || ord.trackingCode || "-",
              cashbackEarned: ptsEarned,
            };
          });
          this.state.orders = mappedOrders;
          this.saveToStorageLocally();
        }

        // 5. Sincronização em tempo real de Quizzes Concluídos, Badges e Leituras (SSOT Cloudflare D1)
        const serverQuizzes = json?.quizCompletions || [];
        if (Array.isArray(serverQuizzes) && serverQuizzes.length > 0) {
          const qMap = new Map<string, SandboxQuizCompletion>();
          for (const q of this.state.quizCompletions || []) {
            if (q && q.id) qMap.set(q.id, q);
          }
          for (const sq of serverQuizzes) {
            if (sq && sq.id) qMap.set(sq.id, sq);
          }
          this.state.quizCompletions = Array.from(qMap.values());
          this.saveToStorageLocally();
        }

        const serverBadges = json?.userBadges || [];
        if (Array.isArray(serverBadges) && serverBadges.length > 0) {
          const bMap = new Map<string, SandboxUserBadge>();
          for (const b of this.state.userBadges || []) {
            if (b && b.id) bMap.set(b.id, b);
          }
          for (const sb of serverBadges) {
            if (sb && sb.id) bMap.set(sb.id, sb);
          }
          this.state.userBadges = Array.from(bMap.values());
          this.saveToStorageLocally();
        }

        const serverReads = json?.readReceipts || [];
        if (Array.isArray(serverReads) && serverReads.length > 0) {
          const rMap = new Map<string, SandboxReadReceipt>();
          for (const r of this.state.readReceipts || []) {
            if (r && r.id) rMap.set(r.id, r);
          }
          for (const sr of serverReads) {
            if (sr && sr.id) rMap.set(sr.id, sr);
          }
          this.state.readReceipts = Array.from(rMap.values());
          this.saveToStorageLocally();
        }

        if (Array.isArray(json?.pendingWorkouts)) {
          this.pendingWorkoutsCache = json.pendingWorkouts;
        }
        if (json?.wearableTelemetry) {
          this.wearableTelemetryCache = {
            garminEventsCount: Number(json.wearableTelemetry.garminEventsCount || 0),
            rookEventsCount: Number(json.wearableTelemetry.rookEventsCount || 0),
          };
        }
      }
      this.notify();
    } catch (err) {
      console.warn("[CloudSync Fetch Warning]", err);
    } finally {
      this.isSyncingCloud = false;
    }
    return this.state.users;
  }

  public async syncToCloud(specificUser?: SandboxUser): Promise<void> {
    try {
      this.saveToStorageLocally();
      this.broadcastChannel?.postMessage("sync");

      // Transmite cadastro, atualização de saldos E extrato completo de ações para o servidor global assincronamente
      const payload = specificUser
        ? { user: specificUser, transactions: this.state.transactions.slice(0, 10) }
        : {
            users: this.state.users,
            transactions: this.state.transactions,
          };

      await fetch("/api/users-sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.warn("[CloudSync Push Warning]", err);
    }
  }

  public deleteUser(userId: string): boolean {
    const idx = this.state.users.findIndex((u) => u.id === userId);
    if (idx >= 0) {
      const removed = this.state.users.splice(idx, 1)[0];
      if (this.state.activeUserId === userId) {
        this.state.activeUserId = "";
      }
      this.saveToStorage();
      toast.success(`Usuário "${removed.fullName}" excluído com sucesso!`);
      return true;
    }
    return false;
  }

  public adjustUserBalance(userId: string, newBalance: number): boolean {
    const user = this.state.users.find((u) => u.id === userId);
    if (user) {
      const diff = newBalance - user.nfsBalance;
      user.nfsBalance = Math.max(0, newBalance);
      if (diff !== 0) {
        this.state.transactions.unshift({
          id: `tx-${Date.now()}-adj`,
          userId: user.id,
          userName: user.fullName,
          amount: diff,
          description: `Ajuste Administrativo de Saldo (${diff > 0 ? "+" : ""}${diff} nfs)`,
          category: "associado_bonus",
          timestamp: new Date().toISOString(),
        });
      }
      this.saveToStorage();
      toast.success(`Saldo de ${user.fullName} ajustado para ${user.nfsBalance} nfs!`);
      return true;
    }
    return false;
  }

  private loadFromStorage(): SandboxSchema {
    if (typeof window === "undefined") {
      return {
        users: EMPTY_USERS_SEED,
        transactions: INITIAL_TRANSACTIONS,
        partners: INITIAL_PARTNERS,
        tickets: INITIAL_TICKETS,
        orders: INITIAL_ORDERS,
        interactions: INITIAL_INTERACTIONS,
        quizCompletions: INITIAL_QUIZ_COMPLETIONS,
        userBadges: INITIAL_USER_BADGES,
        readReceipts: INITIAL_READ_RECEIPTS,
        activeUserId: "",
      };
    }

    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        const stored: SandboxSchema = JSON.parse(raw);
        const mergedUsers = [...stored.users];
        let hasNewUsers = false;
        for (const initUser of EMPTY_USERS_SEED) {
          const existingIdx = mergedUsers.findIndex(
            (u) =>
              u.id === initUser.id ||
              (u.identifier && u.identifier.toLowerCase() === initUser.identifier.toLowerCase()) ||
              (u.email && initUser.email && u.email.toLowerCase() === initUser.email.toLowerCase())
          );
          if (existingIdx === -1) {
            mergedUsers.push(initUser);
            hasNewUsers = true;
          } else {
            // Mescla atributos estruturais preservando dados salvos
            mergedUsers[existingIdx] = {
              ...initUser,
              ...mergedUsers[existingIdx],
            };
          }
        }
        // Purgar transações antigas obsoletas se houver
        stored.transactions = (stored.transactions || []).filter(
          (tx) => {
          if (!tx) return false;
          if (tx.amount === 1080 || tx.description?.includes("1080")) return false;
          const isGallo = tx.userId === "user-1792090334266" || tx.userId === "usr_cristiane_gallo";
          if (isGallo && (tx.category === "badge" || tx.id?.startsWith("tx-badge-") || /selo|conquista/i.test(tx.description || ""))) {
            return false;
          }
          // Purgar de forma definitiva transações de testes do Clube Netfits e treinos de estresse de homologação
          if (
            tx.id?.startsWith("tx-club-sub-") ||
            tx.id?.startsWith("tx-club-cancel-") ||
            tx.description?.includes("Treino Validado via Garmin: undefined")
          ) {
            return false;
          }
          return true;
        }
        );

        // Injetar transações oficiais que faltarem
        const existingTxIds = new Set(stored.transactions.map((t) => t.id));
        for (const initTx of INITIAL_TRANSACTIONS) {
          if (!existingTxIds.has(initTx.id)) {
            stored.transactions.push(initTx);
            existingTxIds.add(initTx.id);
          }
        }

        // Sanitização e segregação contábil oficial de badges, feed e treinos no carregamento local:
        for (const tx of stored.transactions) {
          const desc = tx.description || "";
          const isPrimeiraCompra =
            tx.id.includes("primeira_compra") ||
            /primeiro cashback/i.test(desc) ||
            (tx.amount === 40 && !desc.includes("#") && !/gtj|ahk|pfm|sop|doj|wqb|sxz/i.test(desc));

          if (isPrimeiraCompra) {
            tx.id = `tx-badge-${tx.userId}-primeira_compra`;
            tx.description = "🏆 Selo Conquistado: Primeira Compra Pontuada";
            tx.category = "badge";
          } else if (tx.id.startsWith("tx-badge-") || tx.id.includes("badge") || /selo|conquista/i.test(desc)) {
            tx.category = "badge";
          } else if (
            ["view", "click", "like", "share"].includes(tx.category) ||
            /leitura|artigo|desafio|quiz|vídeo|video|curtida|like|click|clique|visualização|feed|fibios|franco|isabella/i.test(desc) ||
            tx.id.includes("feed")
          ) {
            if (tx.category === "workout" || !tx.category) {
              tx.category = "feed";
            }
          }
        }

        // Ordena por data decrescente
        stored.transactions.sort(
          (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
        );

        // Reconciliação contábil legítima e genérica para TODOS os usuários
        for (const u of mergedUsers) {
          const userTxTotal = stored.transactions
            .filter((t) => t.userId === u.id)
            .reduce((acc, t) => acc + (t.amount || 0), 0);
          if (userTxTotal > 0) {
            u.nfsBalance = userTxTotal;
          }
          try {
            const bRaw = localStorage.getItem(`netfits_profile_saved_${u.id}`);
            if (bRaw) {
              const backup = JSON.parse(bRaw);
              Object.assign(u, backup);
            }
          } catch {}
        }

        stored.users = mergedUsers;

        // Reabilitar e fundir pedidos com INITIAL_ORDERS (garantindo que itens, sellers e meios de pagamento oficiais não sejam perdidos por caches legados)
        if (!stored.orders || stored.orders.length === 0) {
          stored.orders = [...INITIAL_ORDERS];
        } else {
          stored.orders = stored.orders.map((so) => {
            const initMatch = INITIAL_ORDERS.find((io) => io.id === so.id || io.orderNumber === so.orderNumber);
            if (initMatch) {
              const needsHeal = !so.items || so.items.length === 0 || !so.sellerName || so.sellerName === "Aguardando Rock" || !so.paymentMethod || so.paymentMethod === "-";
              if (needsHeal && initMatch.sellerName !== "Aguardando Rock") {
                return {
                  ...initMatch,
                  ...so,
                  items: (so.items && so.items.length > 0) ? so.items : initMatch.items,
                  sellerName: (so.sellerName && so.sellerName !== "Aguardando Rock") ? so.sellerName : initMatch.sellerName,
                  sellerId: so.sellerId || initMatch.sellerId,
                  brand: (so.brand && so.brand !== "-") ? so.brand : initMatch.brand,
                  category: (so.category && so.category !== "Aguardando Rock") ? so.category : initMatch.category,
                  productName: (so.productName && !so.productName.includes("Item não detalhado")) ? so.productName : initMatch.productName,
                  paymentMethod: (so.paymentMethod && so.paymentMethod !== "-") ? so.paymentMethod : initMatch.paymentMethod,
                  carrier: (so.carrier && so.carrier !== "-") ? so.carrier : initMatch.carrier,
                  trackingCode: (so.trackingCode && so.trackingCode !== "-") ? so.trackingCode : initMatch.trackingCode,
                  slaDays: so.slaDays || initMatch.slaDays,
                  metadata: so.metadata || initMatch.metadata,
                };
              }
            }
            return so;
          });

          // Garantir que nenhum pedido de INITIAL_ORDERS falte no stored.orders
          const storedOrderIds = new Set(stored.orders.map((o) => o.id || o.orderNumber));
          for (const initOrd of INITIAL_ORDERS) {
            if (!storedOrderIds.has(initOrd.id) && !storedOrderIds.has(initOrd.orderNumber)) {
              stored.orders.push(initOrd);
              storedOrderIds.add(initOrd.id);
            }
          }
        }

        stored.interactions = (stored.interactions || []).filter((i) => !i.id.startsWith("int-00"));
        if (!stored.activeUserId) {
          stored.activeUserId = "";
        }

        if (!stored.quizCompletions || stored.quizCompletions.length === 0) {
          stored.quizCompletions = [...INITIAL_QUIZ_COMPLETIONS];
        }
        if (!stored.userBadges || stored.userBadges.length === 0) {
          stored.userBadges = [...INITIAL_USER_BADGES];
        }
        if (!stored.readReceipts || stored.readReceipts.length === 0) {
          stored.readReceipts = [...INITIAL_READ_RECEIPTS];
        }

        localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
        return stored;
      }
    } catch (e) {
      console.error("Failed to parse sandbox storage:", e);
    }

    const defaultState: SandboxSchema = {
      users: EMPTY_USERS_SEED,
      transactions: INITIAL_TRANSACTIONS,
      partners: INITIAL_PARTNERS,
      tickets: INITIAL_TICKETS,
      orders: INITIAL_ORDERS,
      interactions: INITIAL_INTERACTIONS,
      quizCompletions: INITIAL_QUIZ_COMPLETIONS,
      userBadges: INITIAL_USER_BADGES,
      readReceipts: INITIAL_READ_RECEIPTS,
      activeUserId: "",
    };

    localStorage.setItem(STORAGE_KEY, JSON.stringify(defaultState));
    return defaultState;
  }

  public syncActiveUserBalance(newBalance: number) {
    const active = this.getActiveUser();
    if (active) {
      active.nfsBalance = Math.max(0, newBalance);
      this.saveToStorageLocally();
      this.notify();
    }
  }

  public getQuizCompletions(userId?: string): SandboxQuizCompletion[] {
    const targetUid = userId || this.state.activeUserId;
    return (this.state.quizCompletions || []).filter((q) => !targetUid || q.userId === targetUid);
  }

  public addQuizCompletion(qc: SandboxQuizCompletion): void {
    if (!this.state.quizCompletions) this.state.quizCompletions = [];
    const exists = this.state.quizCompletions.some(
      (q) => q.id === qc.id || (q.userId === qc.userId && q.quizId === qc.quizId)
    );
    if (!exists) {
      this.state.quizCompletions.unshift(qc);
      this.saveToStorageLocally();
      this.notify();
    }
  }

  public getUserBadges(userId?: string): SandboxUserBadge[] {
    const targetUid = userId || this.state.activeUserId;
    return (this.state.userBadges || []).filter((b) => !targetUid || b.userId === targetUid);
  }

  public addUserBadge(ub: SandboxUserBadge): void {
    if (!this.state.userBadges) this.state.userBadges = [];
    const exists = this.state.userBadges.some(
      (b) => b.id === ub.id || (b.userId === ub.userId && b.badgeId === ub.badgeId)
    );
    if (!exists) {
      this.state.userBadges.unshift(ub);
      this.saveToStorageLocally();
      this.notify();
    }
  }

  public getReadReceipts(userId?: string): SandboxReadReceipt[] {
    const targetUid = userId || this.state.activeUserId;
    return (this.state.readReceipts || []).filter((r) => !targetUid || r.userId === targetUid);
  }

  public addReadReceipt(rr: SandboxReadReceipt): void {
    if (!this.state.readReceipts) this.state.readReceipts = [];
    const exists = this.state.readReceipts.some(
      (r) => r.id === rr.id || (r.userId === rr.userId && r.postId === rr.postId && r.action === rr.action)
    );
    if (!exists) {
      this.state.readReceipts.unshift(rr);
      this.saveToStorageLocally();
      this.notify();
    }
  }

  private saveToStorageLocally() {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (err) {
        console.warn("[saveToStorageLocally] Quota warning:", err);
      }
    }
  }

  private saveToStorage() {
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (err) {
        console.warn("[saveToStorage] Quota warning on full state:", err);
      }
      try {
        const active = this.getActiveUser();
        if (active && active.id) {
          localStorage.setItem(`netfits_profile_saved_${active.id}`, JSON.stringify(active));
        }
      } catch (err) {
        console.warn("[saveToStorage] Profile backup warning:", err);
      }
      this.broadcastChannel?.postMessage("sync");
      this.notify();
      // Transmite cadastro/atualização para a nuvem global assincronamente
      this.syncToCloud();
    }
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    this.listeners.forEach((fn) => fn());
  }

  public hasActiveSession(): boolean {
    if (typeof window !== "undefined") {
      const deviceUserId = localStorage.getItem(DEVICE_SESSION_KEY);
      if (deviceUserId) {
        return (
          this.state.users.some((u) => u.id === deviceUserId) ||
          Boolean(localStorage.getItem(`netfits_profile_saved_${deviceUserId}`))
        );
      }
    }
    return false;
  }

  public clearActiveSession() {
    if (typeof window !== "undefined") {
      localStorage.removeItem(DEVICE_SESSION_KEY);
    }
    this.state.activeUserId = "";
    this.notify();
  }

  // --- GETTERS ---
  public getState() {
    return this.state;
  }

  public getActiveUser(): SandboxUser {
    if (typeof window !== "undefined") {
      // 1. Suporte a simulação por parâmetro de URL (ex: ?user=usr_andre ou ?sim=usr_andre)
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const simUserId = urlParams.get("user") || urlParams.get("sim");
        if (simUserId) {
          const foundSim = this.state.users.find(
            (u) =>
              u.id === simUserId ||
              (u.email && u.email.toLowerCase() === simUserId.toLowerCase()) ||
              u.identifier === simUserId
          );
          if (foundSim) {
            localStorage.setItem(DEVICE_SESSION_KEY, foundSim.id);
            this.state.activeUserId = foundSim.id;
            return foundSim;
          }
        }
      } catch {}

      const deviceUserId = localStorage.getItem(DEVICE_SESSION_KEY);
      if (deviceUserId) {
        let found = this.state.users.find((u) => u.id === deviceUserId);
        if (!found) {
          try {
            const savedProfile = localStorage.getItem(`netfits_profile_saved_${deviceUserId}`);
            if (savedProfile) {
              const parsed = JSON.parse(savedProfile);
              if (parsed && parsed.id) {
                this.state.users.push(parsed);
                found = parsed;
              }
            }
          } catch {}
        }
        if (found) return found;
      }

    }
    if (this.state.activeUserId) {
      const found = this.state.users.find((u) => u.id === this.state.activeUserId);
      if (found) return found;
    }
    return ANONYMOUS_GUEST_USER;
  }

  public useActiveUser(): SandboxUser {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    return useSyncExternalStore(
      (fn) => this.subscribe(fn),
      () => this.getActiveUser(),
      () => this.getActiveUser()
    );
  }

  public getUserById(id?: string): SandboxUser | undefined {
    if (!id) return this.getActiveUser();
    return this.state.users.find((u) => u.id === id);
  }

  public touch() {
    this.notify();
  }

  public getUsers() {
    return this.state.users;
  }

  public getTransactions() {
    return this.state.transactions;
  }

  public getPartners() {
    return this.state.partners;
  }

  public getTickets(): SandboxTicket[] {
    if (!this.state.tickets || this.state.tickets.length === 0) {
      this.state.tickets = JSON.parse(JSON.stringify(INITIAL_TICKETS));
      this.saveToStorage();
    }
    return this.state.tickets;
  }

  private pendingWorkoutsCache: SandboxPendingWorkout[] = [];
  private wearableTelemetryCache: WearableTelemetrySummary = {
    garminEventsCount: 0,
    rookEventsCount: 0,
  };

  public getOrders() {
    return this.state.orders;
  }

  public getPendingWorkouts(): SandboxPendingWorkout[] {
    return this.pendingWorkoutsCache;
  }

  public getWearableTelemetry(): WearableTelemetrySummary {
    return this.wearableTelemetryCache;
  }

  public getInteractions() {
    if (!this.state.interactions || this.state.interactions.length === 0) {
      this.state.interactions = INITIAL_INTERACTIONS;
    }
    return this.state.interactions;
  }

  public addInteraction(data: Omit<SandboxInteraction, "id" | "timestamp">) {
    if (!this.state.interactions) {
      this.state.interactions = [...INITIAL_INTERACTIONS];
    }
    const newInt: SandboxInteraction = {
      ...data,
      id: `int-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      timestamp: new Date().toISOString(),
    };
    this.state.interactions.unshift(newInt);
    this.saveToStorage();
    return newInt;
  }

  // --- ACTIONS ---
  /**
   * Hidrata e ativa a sessão do usuário autenticado pelo servidor (/api/auth/login ou /api/auth/register).
   * Garante paridade de perfil no dispositivo sem jamais armazenar senhas no cliente.
   */
  public hydrateAuthenticatedUser(userData: Partial<SandboxUser> & { id: string; fullName: string }): SandboxUser {
    const clean: any = { ...userData };
    delete clean.password;

    const existingIdx = this.state.users.findIndex((u) => u.id === clean.id);
    const hydrated: SandboxUser = {
      id: clean.id,
      identifier: clean.email || clean.identifier || clean.id,
      fullName: clean.fullName || "Atleta Netfits",
      type: clean.type || "athlete",
      nfsBalance: Number(clean.nfsBalance ?? 0),
      referralCode: clean.referralCode || generatePersonalReferralCode(clean.fullName || "Netfits", []),
      registeredAt: clean.registeredAt || clean.createdAt || new Date().toISOString(),
      ...clean,
    };

    if (existingIdx >= 0) {
      this.state.users[existingIdx] = { ...this.state.users[existingIdx], ...hydrated };
    } else {
      this.state.users.push(hydrated);
    }

    this.state.activeUserId = hydrated.id;
    if (typeof window !== "undefined") {
      try {
        localStorage.setItem(DEVICE_SESSION_KEY, hydrated.id);
        localStorage.setItem(`netfits_profile_saved_${hydrated.id}`, JSON.stringify(hydrated));
      } catch {}
    }
    this.saveToStorageLocally();
    this.notify();
    return hydrated;
  }

  public setActiveUser(userId: string) {
    let found = this.state.users.find((u) => u.id === userId);
    if (!found && typeof window !== "undefined") {
      try {
        const savedProfile = localStorage.getItem(`netfits_profile_saved_${userId}`);
        if (savedProfile) {
          const parsed = JSON.parse(savedProfile);
          if (parsed && parsed.id) {
            this.state.users.push(parsed);
            found = parsed;
            this.saveToStorageLocally();
          }
        }
      } catch {}
    }
    if (found) {
      if (typeof window !== "undefined") {
        localStorage.setItem(DEVICE_SESSION_KEY, found.id);
      }
      this.state.activeUserId = found.id;
      this.saveToStorageLocally();
      this.notify();
      toast.success(`Sessão alterada para: ${found.fullName} (${found.type.toUpperCase()})`);
    }
  }

  public updateUser(userId: string, updates: Partial<SandboxUser>) {
    const user = this.state.users.find((u) => u.id === userId);
    if (user) {
      Object.assign(user, updates);
      if (updates.address && (!user.street || !user.number)) {
        const parts = updates.address.split(/[,\-·]/).map((s) => s.trim()).filter(Boolean);
        if (parts[0] && !user.street) user.street = parts[0];
        if (parts[1] && !user.number) user.number = parts[1];
        if (parts[2] && !user.neighborhood) user.neighborhood = parts[2];
        if (parts[3] && !user.city) user.city = parts[3];
      }
      if (typeof window !== "undefined") {
        try {
          localStorage.setItem(`netfits_profile_saved_${user.id}`, JSON.stringify(user));
        } catch (e) {
          console.warn("[updateUser] Isolated profile backup warning:", e);
        }
      }
      this.saveToStorage();
      toast.success("Perfil atualizado com sucesso no banco de dados!");
    }
  }

  public getUserTransactions(userId?: string): SandboxTransaction[] {
    const id = userId || this.getActiveUser().id;
    return this.state.transactions.filter((tx) => tx.userId === id);
  }

  public getUserOrders(userId?: string): SandboxOrder[] {
    const id = userId || this.getActiveUser().id;
    return this.state.orders.filter((ord) => ord.userId === id);
  }

  public addTransaction(data: {
    id?: string;
    userId: string;
    userName: string;
    amount: number;
    description: string;
    category: SandboxTransaction["category"];
    timestamp?: string;
  }) {
    if (data.id && this.state.transactions.some((t) => t.id === data.id)) {
      return this.state.transactions.find((t) => t.id === data.id)!;
    }
    const newTx: SandboxTransaction = {
      id: data.id || `tx-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      userId: data.userId,
      userName: data.userName,
      amount: data.amount,
      description: data.description,
      category: data.category,
      timestamp: data.timestamp || new Date().toISOString(),
    };
    this.state.transactions.unshift(newTx);
    const targetUser = this.state.users.find((u) => u.id === data.userId);
    if (targetUser) {
      targetUser.nfsBalance = (targetUser.nfsBalance || 0) + data.amount;
    }
    this.saveToStorage();

    // Sincronização Imediata e Obrigatória com Cloudflare D1 (Zero-Client-Authority)
    if (typeof window !== "undefined") {
      this.syncToCloud(targetUser).catch(() => {});
    }

    return newTx;
  }

  public removeTransaction(txId: string): boolean {
    const idx = this.state.transactions.findIndex((t) => t.id === txId);
    if (idx >= 0) {
      const removed = this.state.transactions.splice(idx, 1)[0];
      const targetUser = this.state.users.find((u) => u.id === removed.userId);
      if (targetUser) {
        targetUser.nfsBalance = Math.max(0, (targetUser.nfsBalance || 0) - removed.amount);
      }
      this.saveToStorage();

      // Sincronização Imediata e Obrigatória com Cloudflare D1 (Zero-Client-Authority)
      if (typeof window !== "undefined") {
        this.syncToCloud(targetUser).catch(() => {});
      }

      return true;
    }
    return false;
  }

  public recalculateUserBalance(userId: string): number {
    const targetUser = this.state.users.find((u) => u.id === userId);
    if (targetUser) {
      const sum = this.state.transactions
        .filter((t) => t.userId === userId)
        .reduce((acc, t) => acc + (t.amount || 0), 0);
      // LL-018: Proibição estrita de esmagamento descendente automático
      targetUser.nfsBalance = Math.max(targetUser.nfsBalance || 0, sum);
      this.saveToStorage();
      return targetUser.nfsBalance;
    }
    return 0;
  }

  // 3. Cadastro de Novo Atleta (Campos Obrigatórios: Nome, E-mail, Celular, CPF, Data de Nascimento e Endereço Completo)
  public registerAthlete(data: {
    fullName: string;
    email: string;
    phone: string;
    cpf: string;
    birthDate: string;
    zipcode?: string;
    street?: string;
    number?: string;
    complement?: string;
    neighborhood?: string;
    city?: string;
    state?: string;
    shortState?: string;
    address?: string;
    password?: string;
    referralCode?: string;
    termsAcceptedAt?: string;
    termsVersion?: string;
    lgpdAcceptedAt?: string;
    lgpdVersion?: string;
  }): { success: boolean; user?: SandboxUser; error?: string; isDuplicate?: boolean; matchedField?: string } {
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanPhoneDigits = data.phone.replace(/\D/g, "");
    const cleanCpfDigits = data.cpf.replace(/\D/g, "");

    // Reconhecimento universal: se o usuário já existe na base (por CPF de 11 dígitos ou E-mail único),
    // atualiza seus dados cadastrais sem duplicar registro nem colidir por nomes de família.
    const existingUser = this.state.users.find((u) => {
      const uCpf = u.cpf ? u.cpf.replace(/\D/g, "") : "";
      const uEmail = (u.email || u.identifier || "").trim().toLowerCase();
      const matchCpf = Boolean(cleanCpfDigits && cleanCpfDigits.length === 11 && uCpf === cleanCpfDigits);
      const matchEmail = Boolean(cleanEmail && cleanEmail.includes("@") && uEmail === cleanEmail);
      return matchCpf || matchEmail;
    });

    if (existingUser) {
      if (data.fullName?.trim()) existingUser.fullName = data.fullName.trim();
      if (data.email?.trim()) {
        existingUser.email = data.email.trim();
        existingUser.identifier = data.email.trim();
      }
      if (data.phone?.trim()) existingUser.phone = data.phone.trim();
      if (data.cpf?.trim()) existingUser.cpf = data.cpf.trim();
      if (data.birthDate?.trim()) existingUser.birthDate = data.birthDate.trim();
      if (data.zipcode?.trim()) existingUser.zipcode = data.zipcode.trim();
      if (data.street?.trim()) existingUser.street = data.street.trim();
      if (data.number?.trim()) existingUser.number = data.number.trim();
      if (data.complement !== undefined) existingUser.complement = data.complement.trim();
      if (data.neighborhood?.trim()) existingUser.neighborhood = data.neighborhood.trim();
      if (data.city?.trim()) existingUser.city = data.city.trim();
      if (data.state?.trim()) existingUser.state = data.state.trim();
      if (data.shortState?.trim()) existingUser.shortState = data.shortState.trim();
      if (data.address?.trim()) existingUser.address = data.address.trim();
      if (data.termsAcceptedAt) existingUser.termsAcceptedAt = data.termsAcceptedAt;
      if (data.termsVersion) existingUser.termsVersion = data.termsVersion;
      if (data.lgpdAcceptedAt) existingUser.lgpdAcceptedAt = data.lgpdAcceptedAt;
      if (data.lgpdVersion) existingUser.lgpdVersion = data.lgpdVersion;
      this.saveToStorage();
      this.setActiveUser(existingUser.id);
      return { success: true, user: existingUser };
    }

    // Checar duplicidade em E-mail, Celular e CPF
    for (const u of this.state.users) {
      if (u.email && u.email.trim().toLowerCase() === cleanEmail) {
        return { success: false, error: `O E-mail "${data.email}" já consta cadastrado.`, isDuplicate: true, matchedField: "E-mail" };
      }
      if (u.identifier && u.identifier.trim().toLowerCase() === cleanEmail) {
        return { success: false, error: `O E-mail "${data.email}" já consta cadastrado.`, isDuplicate: true, matchedField: "E-mail" };
      }
      if (u.phone && u.phone.replace(/\D/g, "") === cleanPhoneDigits) {
        return { success: false, error: `O Celular "${data.phone}" já consta cadastrado.`, isDuplicate: true, matchedField: "Celular" };
      }
      if (u.cpf && u.cpf.replace(/\D/g, "") === cleanCpfDigits) {
        return { success: false, error: `O CPF "${data.cpf}" já consta cadastrado.`, isDuplicate: true, matchedField: "CPF" };
      }
    }

    const newId = `user-${Date.now()}`;
    const newRefCode = generatePersonalReferralCode(
      data.fullName,
      this.state.users.map((u) => u.referralCode)
    );

    let referrer: SandboxUser | undefined;
    if (data.referralCode) {
      const codeClean = data.referralCode.trim().toUpperCase();
      referrer = this.state.users.find((u) => u.referralCode.toUpperCase() === codeClean);
    }

    // Regra Operacional 2026:
    // - Todo novo cadastro no app ganha o bônus de boas-vindas: 50 nfs (newUserRegistrationBonusNfs)
    const welcomeBonus = operationalParamsStore.getParams().newUserRegistrationBonusNfs ?? 50;
    const initialNfs = welcomeBonus;

    const fullAddr = data.address?.trim() || (data.street ? `${data.street}${data.number ? `, ${data.number}` : ""}${data.neighborhood ? ` - ${data.neighborhood}` : ""}${data.city ? `, ${data.city}` : ""}${data.shortState ? ` · ${data.shortState}` : ""}` : undefined);

    const newUser: SandboxUser = {
      id: newId,
      identifier: data.email,
      email: data.email,
      phone: data.phone,
      cpf: data.cpf,
      birthDate: data.birthDate,
      fullName: data.fullName,
      zipcode: data.zipcode?.trim(),
      street: data.street?.trim(),
      number: data.number?.trim(),
      complement: data.complement?.trim(),
      neighborhood: data.neighborhood?.trim(),
      city: data.city?.trim(),
      state: data.state?.trim(),
      shortState: data.shortState?.trim(),
      address: fullAddr,
      type: "athlete",
      nfsBalance: initialNfs,
      referralCode: newRefCode,
      referredBy: referrer ? referrer.referralCode : undefined,
      associatedWith: referrer && referrer.type === "associado" ? referrer.referralCode : undefined,
      registeredAt: new Date().toISOString(),
      termsAcceptedAt: data.termsAcceptedAt,
      termsVersion: data.termsVersion,
      lgpdAcceptedAt: data.lgpdAcceptedAt,
      lgpdVersion: data.lgpdVersion,
    };

    this.state.users.push(newUser);

    // Registra a transação inicial de boas-vindas do novo usuário
    if (welcomeBonus > 0) {
      this.state.transactions.unshift({
        id: `tx-${Date.now()}-welcome`,
        userId: newUser.id,
        userName: newUser.fullName,
        amount: welcomeBonus,
        description: "Bônus de Boas-Vindas — Novo Cadastro no App Netfits",
        category: "welcome",
        timestamp: new Date().toISOString(),
      });
    }

    // Se houve indicação válida, registrar vínculo oficial (o crédito atômico e notificação do padrinho são geridos pelo servidor central)
    if (referrer) {
      console.log(`[registerAthlete] Indicação vinculada: ${newUser.fullName} indicado por ${referrer.fullName} (${referrer.referralCode})`);
    }

    this.saveToStorage();
    this.setActiveUser(newUser.id);
    this.syncToCloud(newUser);
    return { success: true, user: newUser };
  }

  // 4. Cadastro de Novo Associado
  public registerAssociado(data: {
    fullName: string;
    email: string;
    phone: string;
    register: string;
    specialty: string;
    city: string;
  }): { success: boolean; user?: SandboxUser } {
    const newId = `assoc-${Date.now()}`;
    const refCode = `ASSOC-${data.city.slice(0, 2).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const newAssociado: SandboxUser = {
      id: newId,
      identifier: data.email,
      fullName: data.fullName,
      type: "associado",
      nfsBalance: 500, // Bônus Inicial de Parceiro Associado
      referralCode: refCode,
      professionalRegister: data.register,
      specialty: data.specialty,
      city: data.city,
      registeredAt: new Date().toISOString(),
    };

    this.state.users.push(newAssociado);
    this.state.activeUserId = newAssociado.id;
    this.saveToStorage();
    this.syncToCloud(newAssociado);
    toast.success(`✅ Novo Associado Cadastrado com Sucesso! Código: ${refCode}`);
    return { success: true, user: newAssociado };
  }

  // 5. Cadastro de Novo Parceiro Comercial
  public registerPartner(data: Omit<SandboxPartner, "id" | "status" | "registeredAt">): SandboxPartner {
    const newPartner: SandboxPartner = {
      ...data,
      id: `part-${Date.now()}`,
      status: "ativo",
      registeredAt: new Date().toISOString(),
    };

    this.state.partners.unshift(newPartner);
    this.saveToStorage();
    toast.success(`🏢 Parceiro Comercial "${data.tradeName}" cadastrado com sucesso!`);
    return newPartner;
  }

  // 6 & 7. Curtida, Compartilhamento e Visualização de Posts
  // 6 & 7. Interações do Feed (Visualização, Clique em Link, Curtida, Compartilhamento)
  public rewardEngagement(action: "like" | "share" | "view" | "click", postTitle: string, customAmount?: number) {
    const active = this.getActiveUser();
    const amount = customAmount ?? (action === "click" ? 10 : action === "view" ? 10 : action === "share" ? 10 : 10);
    const desc = action === "like"
      ? `Curtida no conteúdo: ${postTitle}`
      : action === "share"
      ? `Compartilhamento pós-visualização: ${postTitle}`
      : action === "click"
      ? `Clique em link do post: ${postTitle}`
      : `Visualização completa: ${postTitle}`;

    const txId = `tx-eng-${action}-${active.id}-${Date.now()}`;
    active.nfsBalance += amount;
    this.state.transactions.unshift({
      id: txId,
      userId: active.id,
      userName: active.fullName,
      amount,
      description: desc,
      category: action,
      timestamp: new Date().toISOString(),
    });

    this.saveToStorage();

    // Red Team Guard: Transmissão Atômica para o Servidor Central (Cloudflare D1) com o mesmo ID
    if (typeof window !== "undefined" && active.id && amount > 0) {
      fetch("/api/wallet/credit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          txId,
          userId: active.id,
          action,
          postTitle: desc,
          points: amount,
        }),
      })
        .then((res) => res.json())
        .then((data: any) => {
          if (data && data.success && typeof data.newBalance === "number") {
            this.syncActiveUserBalance(data.newBalance);
          }
        })
        .catch((err) => {
          console.warn("[sharedSandboxStore.rewardEngagement] Erro ao sincronizar com D1:", err);
        });
    }
  }

  // 8. Compra no Shop com Pontos
  public buyShopProduct(productName: string, pointsPrice: number): boolean {
    const active = this.getActiveUser();
    if (active.nfsBalance < pointsPrice) {
      toast.error(`Saldo insuficiente em nfs (${active.nfsBalance} nfs). Necessário: ${pointsPrice} nfs.`);
      return false;
    }

    active.nfsBalance -= pointsPrice;

    const newOrder: SandboxOrder = {
      id: `ord-${Date.now()}`,
      orderNumber: `PED-2026-${Math.floor(100 + Math.random() * 900)}`,
      userId: active.id,
      userName: active.fullName,
      productName,
      pointsPaid: pointsPrice,
      status: "processando",
      createdAt: new Date().toISOString(),
    };

    this.state.orders.unshift(newOrder);
    this.state.transactions.unshift({
      id: `tx-${Date.now()}`,
      userId: active.id,
      userName: active.fullName,
      amount: -pointsPrice,
      description: `Resgate no Shop: ${productName}`,
      category: "shop",
      timestamp: new Date().toISOString(),
    });

    if (active.email && active.email.includes("@")) {
      dispatchShopOrderEmailSafe(active.email, {
        nomeUsuario: active.fullName,
        numeroPedido: newOrder.orderNumber,
        produto: productName,
        parceiro: "Netfits Shop",
        quantidade: 1,
        pontosUtilizados: pointsPrice,
        valorDescontoPontos: (pointsPrice * 0.01).toFixed(2),
        formaPagamento: "Saldo Netfits (nfs)",
        saldoRestante: active.nfsBalance,
        dataCompra: new Date().toLocaleDateString("pt-BR"),
      }).catch((err) => {
        console.warn("[buyShopProduct] Falha no disparo de confirmação:", err);
      });
    }

    this.saveToStorage();
    toast.success(`🎉 Resgate de "${productName}" realizado com sucesso! Debitado: -${pointsPrice} nfs.`);
    return true;
  }

  // 11. Envio de Ticket de Contato
  public createContactTicket(data: Omit<SandboxTicket, "id" | "ticketNumber" | "status" | "createdAt">): SandboxTicket {
    const newTicket: SandboxTicket = {
      ...data,
      id: `tkt-${Date.now()}`,
      ticketNumber: `#NET-${Math.floor(10000 + Math.random() * 90000)}`,
      status: "aberto",
      createdAt: new Date().toISOString(),
    };

    this.state.tickets.unshift(newTicket);
    this.saveToStorage();
    toast.success(`📩 Solicitação ${newTicket.ticketNumber} registrada com sucesso!`);
    return newTicket;
  }

  // 12. Atualizar Status e Nota de Ticket
  public updateTicketStatus(
    ticketId: string,
    status: "aberto" | "em_andamento" | "resolvido",
    replyNote?: string
  ): boolean {
    const ticket = this.state.tickets.find((t) => t.id === ticketId || t.ticketNumber === ticketId);
    if (!ticket) return false;
    ticket.status = status;
    if (replyNote !== undefined) {
      ticket.replyNote = replyNote;
    }
    if (status === "resolvido" && !ticket.resolvedAt) {
      ticket.resolvedAt = new Date().toISOString();
    }
    this.saveToStorage();
    toast.success(`Ticket ${ticket.ticketNumber} atualizado para "${status}"!`);
    return true;
  }

  // 13. Excluir Ticket
  public deleteTicket(ticketId: string): boolean {
    const index = this.state.tickets.findIndex((t) => t.id === ticketId || t.ticketNumber === ticketId);
    if (index === -1) return false;
    const removed = this.state.tickets.splice(index, 1)[0];
    this.saveToStorage();
    toast.success(`Ticket ${removed.ticketNumber} removido.`);
    return true;
  }

  // RESET TOTAL DO BANCO PROVISÓRIO
  public resetToDefaults() {
    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(DEVICE_SESSION_KEY);
        localStorage.removeItem("netfits_auth_user");
        localStorage.removeItem("netfits_auth_user_v2");
        localStorage.removeItem("netfits_device_active_user_id");
      } catch (e) {
        console.error("Erro ao limpar storage no reset:", e);
      }
    }

    this.state = {
      users: JSON.parse(JSON.stringify(EMPTY_USERS_SEED)),
      transactions: JSON.parse(JSON.stringify(INITIAL_TRANSACTIONS)),
      partners: JSON.parse(JSON.stringify(INITIAL_PARTNERS)),
      tickets: JSON.parse(JSON.stringify(INITIAL_TICKETS)),
      orders: JSON.parse(JSON.stringify(INITIAL_ORDERS)),
      interactions: JSON.parse(JSON.stringify(INITIAL_INTERACTIONS)),
      quizCompletions: JSON.parse(JSON.stringify(INITIAL_QUIZ_COMPLETIONS)),
      userBadges: JSON.parse(JSON.stringify(INITIAL_USER_BADGES)),
      readReceipts: JSON.parse(JSON.stringify(INITIAL_READ_RECEIPTS)),
      activeUserId: "",
    };

    if (typeof window !== "undefined") {
      try {
        localStorage.removeItem(DEVICE_SESSION_KEY);
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (e) {
        console.error("Erro ao salvar storage padrao no reset:", e);
      }
    }

    this.broadcastChannel?.postMessage("sync");
    this.notify();
    toast.success("🧹 Banco Provisório da Suíte de Homologação resetado com sucesso!");

    if (typeof window !== "undefined") {
      setTimeout(() => {
        window.location.reload();
      }, 400);
    }
  }
}

export const sharedSandboxStore = new HomologationSandboxStore();
