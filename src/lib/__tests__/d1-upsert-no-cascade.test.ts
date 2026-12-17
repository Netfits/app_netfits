import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { d1Service } from "../../server/d1-service.ts";
import { serverState } from "../../server/server-state.ts";

/**
 * Adaptador mínimo compatível com a interface D1Database sobre node:sqlite (DatabaseSync)
 * com PRAGMA foreign_keys = ON — reproduzindo fielmente o comportamento do Cloudflare D1.
 */
function createD1SqliteAdapter(sqliteDb: DatabaseSync) {
  return {
    prepare(sql: string) {
      const stmt = sqliteDb.prepare(sql);
      let boundArgs: any[] = [];
      return {
        bind(...args: any[]) {
          boundArgs = args;
          return this;
        },
        async run() {
          const info = stmt.run(...boundArgs);
          return { success: true, meta: { changes: Number(info.changes ?? 0) } };
        },
        async first() {
          return stmt.get(...boundArgs) ?? null;
        },
        async all() {
          return { results: stmt.all(...boundArgs) };
        },
      };
    },
    async batch(statements: Array<{ run: () => Promise<any> }>) {
      const results = [];
      for (const s of statements) {
        results.push(await s.run());
      }
      return results;
    },
  };
}

describe("P0 Ledger Guard (LL-012 / LL-013 / LL-018): Proibição de INSERT OR REPLACE & Proteção contra ON DELETE CASCADE", () => {
  const rootDir = process.cwd();
  let sqliteDb: DatabaseSync;
  let previousDb: any;

  beforeEach(() => {
    previousDb = serverState.db;
    sqliteDb = new DatabaseSync(":memory:");
    sqliteDb.exec("PRAGMA foreign_keys = ON;");

    const schemaSql = fs.readFileSync(path.resolve(rootDir, "d1", "schema.sql"), "utf-8");
    sqliteDb.exec(schemaSql);

    serverState.db = createD1SqliteAdapter(sqliteDb);
  });

  afterEach(() => {
    serverState.db = previousDb;
    sqliteDb.close();
  });

  it("1. Guarda Estática: d1-service.ts NÃO pode conter SQL executável com INSERT OR REPLACE", () => {
    const code = fs.readFileSync(path.resolve(rootDir, "src", "server", "d1-service.ts"), "utf-8");
    // Remove comentários de bloco e linha antes de validar SQL executável
    const withoutComments = code
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");

    expect(withoutComments).not.toMatch(/INSERT\s+OR\s+REPLACE/i);
    expect(withoutComments).toContain("ON CONFLICT(id) DO UPDATE SET");
    expect(withoutComments).toContain("ON CONFLICT(id) DO NOTHING");
  });

  it("2. Runtime SQLite (PRAGMA foreign_keys = ON): upsertUser() repetido NUNCA deve acionar ON DELETE CASCADE em transactions, quizzes, badges, receipts ou workouts", async () => {
    // 1. Cria usuário inicial
    await d1Service.upsertUser({
      id: "usr_carlos_cascade_test",
      email: "carlos.cascade@netfits.com.br",
      fullName: "Carlos Rodrigo Formigari",
      nfsBalance: 1206,
      clubStatus: "inactive",
      referralCode: "CARLOS-TEST",
      createdAt: "2026-10-01T10:00:00.000Z",
    });

    // 2. Popula todas as 5 tabelas filhas com FOREIGN KEY ... ON DELETE CASCADE
    await d1Service.insertTransaction({
      id: "tx-hist-1",
      userId: "usr_carlos_cascade_test",
      userName: "Carlos Rodrigo Formigari",
      amount: 507,
      description: "Histórico consolidado",
      category: "welcome",
      timestamp: "2026-11-01T10:00:00.000Z",
    });
    await d1Service.insertTransaction({
      id: "tx-mkp-1",
      userId: "usr_carlos_cascade_test",
      userName: "Carlos Rodrigo Formigari",
      amount: 699,
      description: "Cashback compra #MTS0816353229",
      category: "shop",
      timestamp: "2026-11-08T16:35:00.000Z",
      orderRef: "MTS0816353229",
    });

    sqliteDb.prepare(
      "INSERT INTO quiz_completions (id, userId, quizId, postTitle, pointsAwarded, completedAt) VALUES (?, ?, ?, ?, ?, ?)"
    ).run("qc-1", "usr_carlos_cascade_test", "quiz-sono", "Sono Regenerador", 5, "2026-11-08T12:00:00.000Z");

    sqliteDb.prepare(
      "INSERT INTO user_badges (id, userId, badgeId, unlockedAt, rewardNfs) VALUES (?, ?, ?, ?, ?)"
    ).run("ub-1", "usr_carlos_cascade_test", "badge-welcome", "2026-11-01T10:00:00.000Z", 50);

    await d1Service.recordFeedReadReceipt({
      userId: "usr_carlos_cascade_test",
      postId: "post-fibios-1",
      action: "read",
      dwellTimeSeconds: 45,
    });

    await d1Service.insertPendingWorkout({
      id: "pw-1",
      userId: "usr_carlos_cascade_test",
      garminActivityId: "garmin-999",
      sport: "running",
      durationMinutes: 42,
      calories: 480,
    });

    // 3. Executa múltiplos upsertUser (simulando /api/users-sync em produção)
    await d1Service.upsertUser({
      id: "usr_carlos_cascade_test",
      email: "carlos.cascade@netfits.com.br",
      fullName: "Carlos Rodrigo Formigari",
      nfsBalance: 4470,
      clubStatus: "active",
      clubPlanId: "clube-mensal",
      referralCode: "CARLOS-TEST",
      createdAt: "2026-12-10T00:00:00.000Z", // não deve sobrescrever o createdAt original
    });

    // 4. Verifica integridade absoluta das 5 tabelas filhas e preservação de createdAt
    const txCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM transactions WHERE userId = ?").get("usr_carlos_cascade_test") as any).c;
    const txSum = (sqliteDb.prepare("SELECT SUM(amount) AS s FROM transactions WHERE userId = ?").get("usr_carlos_cascade_test") as any).s;
    const quizCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM quiz_completions WHERE userId = ?").get("usr_carlos_cascade_test") as any).c;
    const badgeCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM user_badges WHERE userId = ?").get("usr_carlos_cascade_test") as any).c;
    const receiptCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM feed_read_receipts WHERE userId = ?").get("usr_carlos_cascade_test") as any).c;
    const workoutCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM pending_workouts WHERE userId = ?").get("usr_carlos_cascade_test") as any).c;
    const updatedUser = sqliteDb.prepare("SELECT nfsBalance, clubStatus, createdAt FROM users WHERE id = ?").get("usr_carlos_cascade_test") as any;

    expect(txCount).toBe(2);
    expect(txSum).toBe(1206);
    expect(quizCount).toBe(1);
    expect(badgeCount).toBe(1);
    expect(receiptCount).toBe(1);
    expect(workoutCount).toBe(1);
    expect(updatedUser.nfsBalance).toBe(4470);
    expect(updatedUser.clubStatus).toBe("active");
    expect(updatedUser.createdAt).toBe("2026-10-01T10:00:00.000Z");
  });

  it("3. Imutabilidade do Ledger (LL-018): insertTransaction() com mesmo ID deve ser idempotente (DO NOTHING) sem alterar valor original", async () => {
    await d1Service.upsertUser({
      id: "usr_immut_test",
      email: "immut@netfits.com.br",
      fullName: "Atleta Imutável",
      nfsBalance: 50,
    });

    await d1Service.insertTransaction({
      id: "tx-unique-1",
      userId: "usr_immut_test",
      amount: 50,
      description: "Bônus de Cadastro",
      category: "welcome",
    });

    // Tenta reinserir o mesmo ID com valor adulterado
    await d1Service.insertTransaction({
      id: "tx-unique-1",
      userId: "usr_immut_test",
      amount: 9999,
      description: "Sobrescrita Indevida",
      category: "welcome",
    });

    const row = sqliteDb.prepare("SELECT amount, description FROM transactions WHERE id = ?").get("tx-unique-1") as any;
    expect(row.amount).toBe(50);
    expect(row.description).toBe("Bônus de Cadastro");
  });

  it("4. Proteção Monetária de Pedidos: upsertOrder() com webhook apenas de status (totalBrl=0) deve preservar totalBrl, finalPrice e cashbackNfs", async () => {
    await d1Service.upsertOrder({
      orderRef: "WPB0820204733",
      status: "PAID",
      paymentStatus: "PAID",
      customerName: "André Gallo",
      totalBrl: 161.52,
      finalPrice: 161.52,
      cashbackNfs: 646,
    });

    // Webhook posterior apenas alterando status para DELIVERED sem valores financeiros
    await d1Service.upsertOrder({
      orderRef: "WPB0820204733",
      status: "DELIVERED",
      paymentStatus: "PAID",
      totalBrl: 0,
      finalPrice: 0,
      cashbackNfs: 0,
    });

    const row = sqliteDb.prepare("SELECT status, totalBrl, finalPrice, cashbackNfs FROM orders WHERE id = ?").get("WPB0820204733") as any;
    expect(row.status).toBe("DELIVERED");
    expect(row.totalBrl).toBe(161.52);
    expect(row.finalPrice).toBe(161.52);
    expect(row.cashbackNfs).toBe(646);
  });

  it("5. Blindagem no Motor SQLite/D1 (BEFORE DELETE Triggers): tentativa legada de INSERT OR REPLACE ou DELETE em users/transactions DEVE ser abortada preservando 100% do ledger", async () => {
    await d1Service.upsertUser({
      id: "usr_trigger_guard_test",
      email: "trigger@netfits.com.br",
      fullName: "Atleta Blindado",
      nfsBalance: 500,
    });

    await d1Service.insertTransaction({
      id: "tx-trigger-1",
      userId: "usr_trigger_guard_test",
      amount: 500,
      description: "Cashback Protegido por Trigger",
      category: "shop",
    });

    // Simula um Worker/Preview antigo tentando executar INSERT OR REPLACE INTO users (que acionaria DELETE + ON DELETE CASCADE)
    // O trigger BEFORE DELETE em transactions intercepta o cascade no próprio motor SQLite/D1 e aborta toda a operação!
    expect(() => {
      sqliteDb
        .prepare(
          "INSERT OR REPLACE INTO users (id, email, fullName, nfsBalance, clubStatus, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)"
        )
        .run("usr_trigger_guard_test", "trigger@netfits.com.br", "Atleta Sobrescrito", 500, "inactive", "2026-12-17T00:00:00Z", "2026-12-17T00:00:00Z");
    }).toThrow(/VETO LL-018|VETO LL-012\/LL-018/);

    // Simula tentativa direta de DELETE em users e em transactions
    expect(() => {
      sqliteDb.prepare("DELETE FROM users WHERE id = ?").run("usr_trigger_guard_test");
    }).toThrow(/VETO LL-012\/LL-018/);

    expect(() => {
      sqliteDb.prepare("DELETE FROM transactions WHERE id = ?").run("tx-trigger-1");
    }).toThrow(/VETO LL-018/);

    // Prova real: 100% do usuário (nome original intacto) e das transações sobreviveram intactos
    const survivingUser = sqliteDb.prepare("SELECT fullName FROM users WHERE id = ?").get("usr_trigger_guard_test") as any;
    const txCount = (sqliteDb.prepare("SELECT COUNT(*) AS c FROM transactions WHERE userId = ?").get("usr_trigger_guard_test") as any).c;
    const txSum = (sqliteDb.prepare("SELECT SUM(amount) AS s FROM transactions WHERE userId = ?").get("usr_trigger_guard_test") as any).s;
    expect(survivingUser.fullName).toBe("Atleta Blindado");
    expect(txCount).toBe(1);
    expect(txSum).toBe(500);
  });
});
