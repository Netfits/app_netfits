import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { hashPassword, isPbkdf2Hash, verifyPassword } from "../../server/password-crypto";
import { sanitizeUserForClient } from "../../server/auth-handlers";

describe("LGPD & Server-Side Auth Security Hardening", () => {
  it("1. PBKDF2-SHA256 gera hash com salt único e valida em tempo constante (case-sensitive)", async () => {
    const h1 = await hashPassword("SenhaForte@2026");
    const h2 = await hashPassword("SenhaForte@2026");

    expect(isPbkdf2Hash(h1)).toBe(true);
    expect(h1).not.toBe(h2); // Salts distintos

    const ok = await verifyPassword("SenhaForte@2026", h1);
    expect(ok.valid).toBe(true);
    expect(ok.needsUpgrade).toBe(false);

    const wrongCase = await verifyPassword("senhaforte@2026", h1);
    expect(wrongCase.valid).toBe(false);
  });

  it("2. Senhas legadas em texto plano são validadas case-sensitive e marcadas para upgrade PBKDF2", async () => {
    const okLegacy = await verifyPassword("Admin@2026", "Admin@2026");
    expect(okLegacy.valid).toBe(true);
    expect(okLegacy.needsUpgrade).toBe(true);

    const wrongLegacy = await verifyPassword("admin@2026", "Admin@2026");
    expect(wrongLegacy.valid).toBe(false);
  });

  it("3. sanitizeUserForClient remove passwordHash e tokens secretos de objeto e metadata", () => {
    const raw = {
      id: "usr_1",
      fullName: "Atleta Teste",
      email: "atleta@netfits.com.br",
      passwordHash: "pbkdf2_sha256$100000$abc$def",
      wearableToken: "secret-tok",
      wearableRefreshToken: "secret-ref",
      metadata: JSON.stringify({ passwordHash: "plaintext", city: "São Paulo" }),
    };
    const clean = sanitizeUserForClient(raw) as any;
    expect(clean.passwordHash).toBeUndefined();
    expect(clean.wearableToken).toBeUndefined();
    expect(clean.wearableRefreshToken).toBeUndefined();
    expect(clean.metadata).not.toContain("passwordHash");
    expect(clean.metadata).toContain("São Paulo");
  });

  it("4. Bundle cliente (auth-store.ts e shared-sandbox-store.ts) tem ZERO PII/senhas hardcoded e ZERO usr_apple_review", () => {
    const authStoreCode = fs.readFileSync(path.resolve(process.cwd(), "src/lib/auth-store.ts"), "utf8");
    const sandboxStoreCode = fs.readFileSync(path.resolve(process.cwd(), "src/lib/shared-sandbox-store.ts"), "utf8");
    const combined = authStoreCode + "\n" + sandboxStoreCode;

    expect(combined).not.toContain("EXISTING_DATABASE_USERS");
    expect(combined).not.toContain("INITIAL_USERS");
    expect(combined).not.toContain("passwordHash");
    expect(combined).not.toContain("usr_apple_review");
    expect(combined).not.toContain("Apple Review");
    expect(combined).not.toContain("Admin@2026");
    expect(combined).not.toContain("Kite@1972");
  });
});
