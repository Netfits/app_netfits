/**
 * ==============================================================================
 * NETFITS D1 DATABASE SERVICE (Cloudflare D1 Relational Engine)
 * ==============================================================================
 * Provedor oficial de persistência relacional ACID para Users, Ledger, Quizzes e Pedidos.
 * Em conformidade estrita com GEMINI.md (Regras 1, 2, 3 e 8 - LL-011).
 */

import { serverState } from "./server-state.ts";

export interface D1UserRecord {
  id: string;
  email: string | null;
  cpf: string | null;
  fullName: string;
  phone: string | null;
  nfsBalance: number;
  clubStatus: string;
  clubPlanId?: string | null;
  clubSubscriptionId?: string | null;
  referralCode?: string | null;
  referredBy?: string | null;
  address?: string | null;
  zipcode?: string | null;
  street?: string | null;
  number?: string | null;
  neighborhood?: string | null;
  city?: string | null;
  state?: string | null;
  createdAt: string;
  updatedAt: string;
  metadata?: string | null;
}

export class D1Service {
  private get db(): any {
    const database =
      serverState.db ||
      (globalThis as any).__env__?.DB ||
      (globalThis as any).DB ||
      (process.env as any)?.DB;
    if (database && !serverState.db) {
      serverState.db = database;
    }
    return database;
  }

  public isAvailable(): boolean {
    return Boolean(this.db && typeof this.db.prepare === "function");
  }

  /**
   * Localiza usuário por ID, E-mail ou CPF no Cloudflare D1
   */
  public async findUser(identifier?: string | null): Promise<D1UserRecord | null> {
    if (!identifier) return null;
    const clean = String(identifier).trim();
    if (!clean) return null;

    if (this.isAvailable()) {
      try {
        const cleanDigits = clean.replace(/\D/g, "");
        const query = `
          SELECT * FROM users 
          WHERE id = ? 
             OR LOWER(email) = LOWER(?) 
             OR (cpf IS NOT NULL AND (cpf = ? OR replace(replace(replace(cpf, '.', ''), '-', ''), '/', '') = ?))
          LIMIT 1
        `;
        const res = await this.db.prepare(query).bind(clean, clean, clean, cleanDigits).first();
        if (res) return res as D1UserRecord;
      } catch (err) {
        console.warn("[D1Service.findUser] Erro ao consultar D1:", err);
      }
    }

    // Fallback gracioso para a memória (serverState) se D1 indisponível
    const found = serverState.users.find((u) => {
      if (!u) return false;
      const cleanDigits = clean.replace(/\D/g, "");
      const uCpfDigits = (u.cpf || u.document || "").replace(/\D/g, "");
      return (
        u.id === clean ||
        (u.email && u.email.toLowerCase() === clean.toLowerCase()) ||
        (cleanDigits && uCpfDigits && cleanDigits === uCpfDigits)
      );
    });
    return found ? (found as D1UserRecord) : null;
  }

  /**
   * Retorna todos os usuários gravados no D1
   */
  public async getAllUsers(): Promise<D1UserRecord[]> {
    if (!this.isAvailable()) return [];
    try {
      const res = await this.db.prepare("SELECT * FROM users ORDER BY createdAt DESC").all();
      return (res?.results || []) as D1UserRecord[];
    } catch (err) {
      console.warn("[D1Service.getAllUsers] Erro:", err);
      return [];
    }
  }

  /**
   * Retorna as últimas transações do Ledger D1
   */
  public async getAllTransactions(limit = 100): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      const res = await this.db.prepare("SELECT * FROM transactions ORDER BY timestamp DESC LIMIT ?").bind(limit).all();
      return res?.results || [];
    } catch (err) {
      console.warn("[D1Service.getAllTransactions] Erro:", err);
      return [];
    }
  }

  /**
   * Consulta saldo oficial em tempo real para o checkout da Rock Encantech
   */
  public async getBalance(identifier: string): Promise<number> {
    const user = await this.findUser(identifier);
    return user ? Number(user.nfsBalance || 0) : 0;
  }

  /**
   * Atualiza o saldo atômico de um usuário no D1
   */
  public async updateUserBalance(userId: string, newBalance: number): Promise<void> {
    if (!this.isAvailable()) return;
    try {
      const now = new Date().toISOString();
      await this.db
        .prepare("UPDATE users SET nfsBalance = ?, updatedAt = ? WHERE id = ?")
        .bind(newBalance, now, userId)
        .run();
    } catch (err) {
      console.warn("[D1Service.updateUserBalance] Erro:", err);
    }
  }

  /**
   * Insere ou atualiza um usuário no D1
   */
  public async upsertUser(u: any): Promise<void> {
    if (!this.isAvailable() || !u || !u.id) return;
    try {
      const now = new Date().toISOString();
      const query = `
        INSERT INTO users (
          id, email, cpf, fullName, phone, nfsBalance, clubStatus, clubPlanId, 
          clubSubscriptionId, referralCode, referredBy, address, zipcode, street, 
          number, neighborhood, city, state, createdAt, updatedAt, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          email = COALESCE(excluded.email, users.email),
          cpf = COALESCE(excluded.cpf, users.cpf),
          fullName = COALESCE(excluded.fullName, users.fullName),
          phone = COALESCE(excluded.phone, users.phone),
          nfsBalance = excluded.nfsBalance,
          clubStatus = COALESCE(excluded.clubStatus, users.clubStatus),
          clubPlanId = COALESCE(excluded.clubPlanId, users.clubPlanId),
          clubSubscriptionId = COALESCE(excluded.clubSubscriptionId, users.clubSubscriptionId),
          referralCode = COALESCE(excluded.referralCode, users.referralCode),
          referredBy = COALESCE(excluded.referredBy, users.referredBy),
          address = COALESCE(excluded.address, users.address),
          zipcode = COALESCE(excluded.zipcode, users.zipcode),
          street = COALESCE(excluded.street, users.street),
          number = COALESCE(excluded.number, users.number),
          neighborhood = COALESCE(excluded.neighborhood, users.neighborhood),
          city = COALESCE(excluded.city, users.city),
          state = COALESCE(excluded.state, users.state),
          updatedAt = excluded.updatedAt,
          metadata = excluded.metadata
      `;
      await this.db
        .prepare(query)
        .bind(
          u.id,
          u.email || null,
          u.cpf || u.document || null,
          u.fullName || u.name || "Usuário Netfits",
          u.phone || null,
          Number(u.nfsBalance || 0),
          u.clubStatus || "inactive",
          u.clubPlanId || null,
          u.clubSubscriptionId || null,
          u.referralCode || null,
          u.referredBy || null,
          u.address || null,
          u.zipcode || u.cep || null,
          u.street || null,
          u.number || null,
          u.neighborhood || u.bairro || null,
          u.city || null,
          u.state || u.uf || null,
          u.createdAt || now,
          now,
          JSON.stringify(u)
        )
        .run();
    } catch (err) {
      console.warn("[D1Service.upsertUser] Erro:", err);
    }
  }

  /**
   * Insere uma transação contábil no Ledger D1
   */
  public async insertTransaction(tx: {
    id: string;
    userId: string;
    userName?: string;
    amount: number;
    description: string;
    category: string;
    timestamp?: string;
    orderRef?: string;
  }): Promise<void> {
    if (!this.isAvailable()) return;
    try {
      const now = tx.timestamp || new Date().toISOString();
      await this.db
        .prepare(
          "INSERT INTO transactions (id, userId, userName, amount, description, category, timestamp, orderRef) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING"
        )
        .bind(tx.id, tx.userId, tx.userName || null, tx.amount, tx.description, tx.category, now, tx.orderRef || null)
        .run();
    } catch (err) {
      console.warn("[D1Service.insertTransaction] Erro:", err);
    }
  }

  /**
   * Registra um treino detectado da Garmin pendente de validação pelo atleta
   */
  public async insertPendingWorkout(w: {
    id: string;
    userId: string;
    garminActivityId?: string | null;
    sport: string;
    durationMinutes: number;
    calories?: number | null;
    avgHr?: number | null;
    maxHr?: number | null;
    distanceMeters?: number | null;
    device?: string | null;
    hasSensors?: boolean;
    pointsToAward?: number;
    rawPayload?: any;
  }): Promise<boolean> {
    if (!this.isAvailable()) return false;
    try {
      const now = new Date().toISOString();
      const raw = typeof w.rawPayload === "string" ? w.rawPayload : JSON.stringify(w.rawPayload || {});
      await this.db
        .prepare(
          `INSERT OR IGNORE INTO pending_workouts (
            id, userId, garminActivityId, sport, durationMinutes, calories, avgHr, maxHr, distanceMeters, device, hasSensors, status, pointsToAward, createdAt, rawPayload
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_CLAIM', ?, ?, ?)`
        )
        .bind(
          w.id,
          w.userId,
          w.garminActivityId || null,
          w.sport,
          w.durationMinutes,
          w.calories || 0,
          w.avgHr || null,
          w.maxHr || null,
          w.distanceMeters || null,
          w.device || "Garmin Connect",
          w.hasSensors !== false ? 1 : 0,
          w.pointsToAward || 20,
          now,
          raw
        )
        .run();
      return true;
    } catch (err) {
      console.warn("[D1Service.insertPendingWorkout] Erro:", err);
      return false;
    }
  }

  /**
   * Obtém os treinos pendentes de validação de um usuário
   */
  public async getPendingWorkouts(userId: string): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      const res = await this.db
        .prepare("SELECT * FROM pending_workouts WHERE userId = ? AND status = 'PENDING_CLAIM' ORDER BY createdAt DESC LIMIT 10")
        .bind(userId)
        .all();
      return res?.results || [];
    } catch (err) {
      console.warn("[D1Service.getPendingWorkouts] Erro:", err);
      return [];
    }
  }

  /**
   * Valida e resgata o treino no Clube Netfits (Ritual Atômico: +20 nfs no Ledger e no Saldo)
   */
  public async claimPendingWorkout(params: {
    workoutId: string;
    userId: string;
    userName?: string;
  }): Promise<{ success: boolean; newBalance: number; pointsAwarded: number; message: string; workout?: any }> {
    const { workoutId, userId, userName } = params;
    const now = new Date().toISOString();

    if (!this.isAvailable()) {
      return { success: false, newBalance: 0, pointsAwarded: 0, message: "Banco D1 indisponível" };
    }

    try {
      const workout = await this.db
        .prepare("SELECT * FROM pending_workouts WHERE id = ? AND userId = ? LIMIT 1")
        .bind(workoutId, userId)
        .first();

      if (!workout) {
        return { success: false, newBalance: await this.getBalance(userId), pointsAwarded: 0, message: "Treino não localizado." };
      }

      if (workout.status === "CLAIMED") {
        return {
          success: false,
          newBalance: await this.getBalance(userId),
          pointsAwarded: 0,
          message: "Este treino já foi validado e creditado anteriormente.",
        };
      }

      const pointsToAward = workout.pointsToAward || 20;

      // Execução transacional atômica por partidas dobradas (LL-013)
      const txId = `tx_garmin_${Date.now()}_${Math.random().toString(36).substring(7)}`;
      const desc = `Treino Garmin Validado no Clube: ${workout.sport} (+${pointsToAward} nfs)`;

      await this.db.batch([
        // 1. Marca treino como CLAIMED
        this.db
          .prepare("UPDATE pending_workouts SET status = 'CLAIMED', claimedAt = ? WHERE id = ?")
          .bind(now, workoutId),

        // 2. Insere no Ledger oficial
        this.db
          .prepare(
            "INSERT INTO transactions (id, userId, userName, amount, description, category, timestamp, orderRef) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
          )
          .bind(txId, userId, userName || "Atleta Netfits", pointsToAward, desc, "CLUB_WORKOUT_VALIDATED", now, workoutId),

        // 3. Incrementa saldo do usuário
        this.db
          .prepare("UPDATE users SET nfsBalance = nfsBalance + ?, updatedAt = ? WHERE id = ?")
          .bind(pointsToAward, now, userId),
      ]);

      const updatedBalance = await this.getBalance(userId);

      return {
        success: true,
        newBalance: updatedBalance,
        pointsAwarded: pointsToAward,
        message: `Parabéns! Treino validado com sucesso (+${pointsToAward} nfs no Clube Netfits)!`,
        workout: { ...workout, status: "CLAIMED", claimedAt: now },
      };
    } catch (err: any) {
      console.warn("[D1Service.claimPendingWorkout] Erro:", err);
      return {
        success: false,
        newBalance: await this.getBalance(userId),
        pointsAwarded: 0,
        message: "Falha ao validar treino: " + err?.message,
      };
    }
  }

  /**
   * Credita pontuação atômica de Quizzes ou Interações de Feed com trava de idempotência
   */
  public async creditFeedReward(params: {
    txId?: string;
    userId: string;
    action: "quiz" | "read" | "share" | "like";
    quizId?: string;
    postTitle: string;
    points: number;
  }): Promise<{ success: boolean; txId?: string; newBalance: number; alreadyCompleted: boolean; message: string }> {
    const { txId, userId, action, quizId, postTitle, points } = params;
    const now = new Date().toISOString();

    if (this.isAvailable()) {
      try {
        const finalTxId = txId || `tx-feed-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

        // Red Team Guard 1: Idempotência de Transação por ID
        const existingTx = await this.db
          .prepare("SELECT id FROM transactions WHERE id = ? LIMIT 1")
          .bind(finalTxId)
          .first();

        if (existingTx) {
          const currentBal = await this.getBalance(userId);
          return {
            success: true,
            txId: finalTxId,
            newBalance: currentBal,
            alreadyCompleted: true,
            message: "Transação já registrada anteriormente.",
          };
        }

        // Red Team Guard 2: Idempotência por Quiz
        if (action === "quiz" && quizId) {
          const existing = await this.db
            .prepare("SELECT id FROM quiz_completions WHERE userId = ? AND quizId = ? LIMIT 1")
            .bind(userId, quizId)
            .first();

          if (existing) {
            const currentBal = await this.getBalance(userId);
            return {
              success: false,
              txId: finalTxId,
              newBalance: currentBal,
              alreadyCompleted: true,
              message: "Desafio/Quiz já pontuado anteriormente por este usuário.",
            };
          }
        }

        // 2. Transação atômica em batch no D1
        const quizCompId = `qc-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
        const description =
          action === "quiz"
            ? `Desafio Quiz Concluído: ${postTitle}`
            : action === "share"
            ? `Compartilhamento de Conteúdo: ${postTitle}`
            : action === "like"
            ? `Curtida em Conteúdo: ${postTitle}`
            : `Leitura Validada: ${postTitle}`;

        const batchStatements = [];

        // Atualiza saldo na tabela users
        batchStatements.push(
          this.db
            .prepare("UPDATE users SET nfsBalance = nfsBalance + ?, updatedAt = ? WHERE id = ?")
            .bind(points, now, userId)
        );

        // Registra transação no extrato com categoria independente e INSERT OR IGNORE (Red Team Guard)
        batchStatements.push(
          this.db
            .prepare(
              "INSERT OR IGNORE INTO transactions (id, userId, amount, description, category, timestamp) VALUES (?, ?, ?, ?, ?, ?)"
            )
            .bind(finalTxId, userId, points, description, action, now)
        );

        // Se for quiz, registra conclusão na tabela de quizzes com INSERT OR IGNORE
        if (action === "quiz" && quizId) {
          batchStatements.push(
            this.db
              .prepare(
                "INSERT OR IGNORE INTO quiz_completions (id, userId, quizId, postTitle, pointsAwarded, completedAt) VALUES (?, ?, ?, ?, ?, ?)"
              )
              .bind(quizCompId, userId, quizId, postTitle, points, now)
          );
        }

        await this.db.batch(batchStatements);

        // Busca saldo atualizado
        const updatedUser = await this.findUser(userId);
        const newBal = updatedUser ? Number(updatedUser.nfsBalance) : points;

        // Atualiza também o cache de memória do servidor para consistência
        const memUser = serverState.users.find((u) => u.id === userId);
        if (memUser) {
          memUser.nfsBalance = newBal;
        }

        return {
          success: true,
          newBalance: newBal,
          alreadyCompleted: false,
          message: `Pontuação creditada com sucesso (+${points} nfs).`,
        };
      } catch (err) {
        console.error("[D1Service.creditFeedReward] Erro na transação D1:", err);
      }
    }

    // Fallback para memória se D1 estiver inativo
    const user = serverState.users.find((u) => u.id === userId);
    if (user) {
      user.nfsBalance = (user.nfsBalance || 0) + points;
      serverState.transactions.unshift({
        id: `tx-feed-${Date.now()}`,
        userId: user.id,
        userName: user.fullName,
        amount: points,
        description: `Desafio Feed: ${postTitle}`,
        category: "feed",
        timestamp: now,
      });
      return {
        success: true,
        newBalance: user.nfsBalance,
        alreadyCompleted: false,
        message: "Pontuação creditada na memória.",
      };
    }

    return { success: false, newBalance: 0, alreadyCompleted: false, message: "Usuário não encontrado." };
  }

  /**
   * Salva ou atualiza pedido da Rock Encantech no D1
   */
  public async upsertOrder(order: any): Promise<void> {
    if (!this.isAvailable() || !order) return;
    try {
      const orderRef = order.orderRef || order._id;
      const now = new Date().toISOString();
      const query = `
        INSERT INTO orders (
          id, orderRef, type, status, paymentStatus, storeId, customerId, 
          customerCpf, customerEmail, customerName, totalBrl, finalPrice, 
          pointsDiscountBrl, pointsRedeemed, cashbackNfs, rawPayload, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          type = COALESCE(excluded.type, orders.type),
          status = COALESCE(excluded.status, orders.status),
          paymentStatus = COALESCE(excluded.paymentStatus, orders.paymentStatus),
          storeId = COALESCE(excluded.storeId, orders.storeId),
          customerId = COALESCE(excluded.customerId, orders.customerId),
          customerCpf = COALESCE(excluded.customerCpf, orders.customerCpf),
          customerEmail = COALESCE(excluded.customerEmail, orders.customerEmail),
          customerName = COALESCE(excluded.customerName, orders.customerName),
          totalBrl = CASE WHEN excluded.totalBrl > 0 THEN excluded.totalBrl ELSE orders.totalBrl END,
          finalPrice = CASE WHEN excluded.finalPrice > 0 THEN excluded.finalPrice ELSE orders.finalPrice END,
          pointsDiscountBrl = CASE WHEN excluded.pointsDiscountBrl > 0 THEN excluded.pointsDiscountBrl ELSE orders.pointsDiscountBrl END,
          pointsRedeemed = CASE WHEN excluded.pointsRedeemed > 0 THEN excluded.pointsRedeemed ELSE orders.pointsRedeemed END,
          cashbackNfs = CASE WHEN excluded.cashbackNfs > 0 THEN excluded.cashbackNfs ELSE orders.cashbackNfs END,
          rawPayload = COALESCE(excluded.rawPayload, orders.rawPayload),
          updatedAt = excluded.updatedAt
      `;
      await this.db
        .prepare(query)
        .bind(
          orderRef,
          orderRef,
          order.type || "ORDER",
          order.status || "CONFIRMED",
          order.paymentStatus || "PAID",
          order.storeId || null,
          order.customer?.ref || order.customerId || null,
          order.customer?.document || order.customerCpf || null,
          order.customer?.email || order.customerEmail || null,
          order.customer?.name || order.customerName || null,
          Number(order.summary?.total || order.totalBrl || 0),
          Number(order.summary?.finalPrice || order.finalPrice || 0),
          Number(order.summary?.points?.currencyAmount || 0),
          Number(order.summary?.points?.amount || 0),
          Number(order.cashbackNfs || 0),
          JSON.stringify(order),
          order.createdAt || now,
          now
        )
        .run();
    } catch (err) {
      console.warn("[D1Service.upsertOrder] Erro ao salvar pedido no D1:", err);
    }
  }

  /**
   * Localiza um pedido por ID ou orderRef no D1
   */
  public async findOrder(orderRef: string): Promise<any | null> {
    if (!this.isAvailable() || !orderRef) return null;
    try {
      const clean = String(orderRef).trim();
      const res = await this.db
        .prepare("SELECT * FROM orders WHERE id = ? OR orderRef = ? LIMIT 1")
        .bind(clean, clean)
        .first();
      return res || null;
    } catch (err) {
      console.warn("[D1Service.findOrder] Erro:", err);
      return null;
    }
  }

  /**
   * Atualiza status de um pedido no D1
   */
  public async updateOrderStatus(orderRef: string, status: string, paymentStatus?: string): Promise<void> {
    if (!this.isAvailable() || !orderRef) return;
    try {
      const clean = String(orderRef).trim();
      const now = new Date().toISOString();
      await this.db
        .prepare("UPDATE orders SET status = ?, paymentStatus = ?, updatedAt = ? WHERE id = ? OR orderRef = ?")
        .bind(status, paymentStatus || status, now, clean, clean)
        .run();
    } catch (err) {
      console.warn("[D1Service.updateOrderStatus] Erro:", err);
    }
  }

  /**
   * Busca uma transacao especifica por ID no D1
   */
  public async findTransaction(txId: string): Promise<any | null> {
    if (!this.isAvailable() || !txId) return null;
    try {
      const res = await this.db
        .prepare("SELECT * FROM transactions WHERE id = ? LIMIT 1")
        .bind(txId)
        .first();
      return res || null;
    } catch (err) {
      console.warn("[D1Service.findTransaction] Erro:", err);
      return null;
    }
  }

  /**
   * Retorna todas as transacoes associadas a um pedido no D1
   */
  public async findOrderTransactions(orderRef: string): Promise<any[]> {
    if (!this.isAvailable() || !orderRef) return [];
    try {
      const clean = String(orderRef).trim();
      const res = await this.db
        .prepare("SELECT * FROM transactions WHERE orderRef = ? OR id LIKE ? ORDER BY timestamp ASC")
        .bind(clean, `%${clean}%`)
        .all();
      return (res?.results || []) as any[];
    } catch (err) {
      console.warn("[D1Service.findOrderTransactions] Erro:", err);
      return [];
    }
  }
  /**
   * Retorna os pedidos registrados no D1
   */
  public async getAllOrders(limit = 100): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      const res = await this.db
        .prepare("SELECT * FROM orders ORDER BY createdAt DESC LIMIT ?")
        .bind(limit)
        .all();
      return (res?.results || []).map((row: any) => {
        if (row.rawPayload) {
          try {
            return JSON.parse(row.rawPayload);
          } catch {}
        }
        return row;
      });
    } catch (err) {
      console.warn("[D1Service.getAllOrders] Erro:", err);
      return [];
    }
  }

  /**
   * Busca todas as conclusões de quizzes de um usuário no D1 (SSOT)
   */
  public async getQuizCompletions(userId?: string): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      if (userId) {
        const res = await this.db
          .prepare("SELECT * FROM quiz_completions WHERE userId = ? ORDER BY completedAt DESC")
          .bind(userId)
          .all();
        return res?.results || [];
      } else {
        const res = await this.db
          .prepare("SELECT * FROM quiz_completions ORDER BY completedAt DESC LIMIT 500")
          .all();
        return res?.results || [];
      }
    } catch (err) {
      console.warn("[D1Service.getQuizCompletions] Erro:", err);
      return [];
    }
  }

  /**
   * Busca todos os selos/conquistas desbloqueados no D1 (SSOT)
   */
  public async getUserBadges(userId?: string): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      if (userId) {
        const res = await this.db
          .prepare("SELECT * FROM user_badges WHERE userId = ? ORDER BY unlockedAt DESC")
          .bind(userId)
          .all();
        return res?.results || [];
      } else {
        const res = await this.db
          .prepare("SELECT * FROM user_badges ORDER BY unlockedAt DESC LIMIT 500")
          .all();
        return res?.results || [];
      }
    } catch (err) {
      console.warn("[D1Service.getUserBadges] Erro:", err);
      return [];
    }
  }

  /**
   * Desbloqueia e persiste um selo/conquista no D1 de forma atômica
   */
  public async unlockBadge(params: {
    id?: string;
    userId: string;
    badgeId: string;
    rewardNfs?: number;
    metadata?: any;
  }): Promise<{ success: boolean; newBalance?: number; alreadyUnlocked?: boolean }> {
    const { id, userId, badgeId, rewardNfs = 0, metadata } = params;
    const finalId = id || `bdg-${userId}-${badgeId}`;
    const now = new Date().toISOString();

    if (this.isAvailable()) {
      try {
        // Trava de idempotência
        const existing = await this.db
          .prepare("SELECT id FROM user_badges WHERE userId = ? AND badgeId = ? LIMIT 1")
          .bind(userId, badgeId)
          .first();

        if (existing) {
          const currentBal = await this.getBalance(userId);
          return { success: true, newBalance: currentBal, alreadyUnlocked: true };
        }

        const batchStatements = [];

        // Insere selo
        const metaStr = typeof metadata === "string" ? metadata : JSON.stringify(metadata || {});
        batchStatements.push(
          this.db
            .prepare(
              "INSERT OR IGNORE INTO user_badges (id, userId, badgeId, unlockedAt, rewardNfs, metadata) VALUES (?, ?, ?, ?, ?, ?)"
            )
            .bind(finalId, userId, badgeId, now, rewardNfs, metaStr)
        );

        // Se houver recompensa em pontos, credita no extrato e saldo
        if (rewardNfs > 0) {
          const txId = `tx-badge-${userId}-${badgeId}`;
          batchStatements.push(
            this.db
              .prepare("UPDATE users SET nfsBalance = nfsBalance + ?, updatedAt = ? WHERE id = ?")
              .bind(rewardNfs, now, userId)
          );
          batchStatements.push(
            this.db
              .prepare(
                "INSERT OR IGNORE INTO transactions (id, userId, amount, description, category, timestamp) VALUES (?, ?, ?, ?, 'badge', ?)"
              )
              .bind(txId, userId, rewardNfs, `Selo Conquistado: ${badgeId}`, now)
          );
        }

        await this.db.batch(batchStatements);
        const updatedBal = await this.getBalance(userId);
        return { success: true, newBalance: updatedBal, alreadyUnlocked: false };
      } catch (err) {
        console.error("[D1Service.unlockBadge] Erro:", err);
      }
    }

    return { success: true, alreadyUnlocked: false };
  }

  /**
   * Busca leituras e visualizações auditadas do Feed no D1
   */
  public async getFeedReadReceipts(userId?: string): Promise<any[]> {
    if (!this.isAvailable()) return [];
    try {
      if (userId) {
        const res = await this.db
          .prepare("SELECT * FROM feed_read_receipts WHERE userId = ? ORDER BY completedAt DESC")
          .bind(userId)
          .all();
        return res?.results || [];
      } else {
        const res = await this.db
          .prepare("SELECT * FROM feed_read_receipts ORDER BY completedAt DESC LIMIT 500")
          .all();
        return res?.results || [];
      }
    } catch (err) {
      console.warn("[D1Service.getFeedReadReceipts] Erro:", err);
      return [];
    }
  }

  /**
   * Registra leitura ou visualização auditada no Feed no D1
   */
  public async recordFeedReadReceipt(params: {
    userId: string;
    postId: string;
    action?: string;
    dwellTimeSeconds?: number;
  }): Promise<{ success: boolean }> {
    const { userId, postId, action = "read", dwellTimeSeconds = 0 } = params;
    const id = `rc-${userId}-${postId}-${action}`;
    const now = new Date().toISOString();

    if (this.isAvailable()) {
      try {
        await this.db
          .prepare(
            "INSERT INTO feed_read_receipts (id, userId, postId, action, dwellTimeSeconds, completedAt) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(userId, postId, action) DO UPDATE SET dwellTimeSeconds = MAX(feed_read_receipts.dwellTimeSeconds, excluded.dwellTimeSeconds), completedAt = excluded.completedAt"
          )
          .bind(id, userId, postId, action, dwellTimeSeconds, now)
          .run();
        return { success: true };
      } catch (err) {
        console.warn("[D1Service.recordFeedReadReceipt] Erro:", err);
      }
    }
    return { success: true };
  }
}

export const d1Service = new D1Service();
