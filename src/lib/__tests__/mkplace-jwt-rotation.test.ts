import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeKidFromPublicKey,
  derivePublicKeyAndKidFromPrivateKey,
  formatPemKey,
  generateMkplaceJwt,
  getMkplaceConfig,
  LEGACY_STAGING_KEY_ID,
  verifyMkplaceJwt,
} from "../integrations/mkplace";

const RETIRED_PROD_KEY_ID = "PUQ4cwt2n3Czt4aiW-DaXHttZIYebVUmhJVfZK1zgDw";

const ENV_KEYS = [
  "MKPLACE_PRIVATE_KEY",
  "MKPLACE_PUBLIC_KEY",
  "MKPLACE_KEY_ID",
  "MKPLACE_JWT_KID",
  "MKPLACE_PREVIOUS_PUBLIC_KEY",
  "MKPLACE_PREVIOUS_KEY_ID",
  "MKPLACE_DISABLE_LEGACY_PROD_KEY",
] as const;

const originalEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
for (const k of ENV_KEYS) {
  originalEnv[k] = process.env[k];
}

function resetMkplaceEnv() {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = originalEnv[k];
    }
  }
}

function generateTestRsaKeyPair(privateFormat: "pkcs8" | "pkcs1" = "pkcs8") {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: privateFormat, format: "pem" },
  });
  const der = crypto.createPublicKey(publicKey).export({ type: "spki", format: "der" });
  const expectedKid = crypto.createHash("sha256").update(der).digest("base64url");
  return { privateKey, publicKey, expectedKid };
}

const TEST_USER = {
  id: "usr_test_rotation",
  fullName: "Atleta Teste Rotacao",
  email: "rotacao@netfits.com.br",
  cpf: "12345678901",
  phone: "11999998888",
};

describe("Mkplace JWT RS256 Key Rotation & Zero-Downtime Coexistence", () => {
  afterEach(() => {
    resetMkplaceEnv();
  });

  it("derives exact Mkplace SHA-256 SPKI base64url kid for both PKCS#8 and PKCS#1 private keys", () => {
    const pkcs8 = generateTestRsaKeyPair("pkcs8");
    const pkcs1 = generateTestRsaKeyPair("pkcs1");

    const derived8 = derivePublicKeyAndKidFromPrivateKey(pkcs8.privateKey);
    const derived1 = derivePublicKeyAndKidFromPrivateKey(pkcs1.privateKey);

    expect(derived8).not.toBeNull();
    expect(derived8!.kid).toBe(pkcs8.expectedKid);
    expect(computeKidFromPublicKey(pkcs8.publicKey)).toBe(pkcs8.expectedKid);

    expect(derived1).not.toBeNull();
    expect(derived1!.kid).toBe(pkcs1.expectedKid);
    expect(computeKidFromPublicKey(pkcs1.publicKey)).toBe(pkcs1.expectedKid);
  });

  it("normalizes single-line PKCS#1 and PKCS#8 PEM keys without losing header type", () => {
    const pkcs1 = generateTestRsaKeyPair("pkcs1");
    const singleLine = pkcs1.privateKey.replace(/\r?\n/g, " ");
    const normalized = formatPemKey(singleLine);

    expect(normalized.startsWith("-----BEGIN RSA PRIVATE KEY-----\n")).toBe(true);
    expect(normalized.endsWith("\n-----END RSA PRIVATE KEY-----")).toBe(true);

    const derived = derivePublicKeyAndKidFromPrivateKey(normalized);
    expect(derived?.kid).toBe(pkcs1.expectedKid);
  });

  it("automatically uses the new derived kid when MKPLACE_PRIVATE_KEY rotates (never falls back to staging kid)", () => {
    const rotated = generateTestRsaKeyPair("pkcs8");
    process.env.MKPLACE_PRIVATE_KEY = rotated.privateKey;
    delete process.env.MKPLACE_KEY_ID;
    delete process.env.MKPLACE_JWT_KID;

    const cfg = getMkplaceConfig();
    expect(cfg.isMock).toBe(false);
    expect(cfg.keyId).toBe(rotated.expectedKid);
    expect(cfg.keyId).not.toBe(LEGACY_STAGING_KEY_ID);
    expect(cfg.kidMatchesPrivateKey).toBe(true);

    const token = generateMkplaceJwt(TEST_USER);
    const [headerB64] = token.split(".");
    const header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
    expect(header.alg).toBe("RS256");
    expect(header.typ).toBe("JWT");
    expect(header.kid).toBe(rotated.expectedKid);

    const verified = verifyMkplaceJwt(token);
    expect(verified.valid).toBe(true);
    expect(verified.keyId).toBe(rotated.expectedKid);
    expect(verified.payload?.customerId).toBe(TEST_USER.id);
  });

  it("flags kidMatchesPrivateKey=false if MKPLACE_KEY_ID does not match MKPLACE_PRIVATE_KEY", () => {
    const keyA = generateTestRsaKeyPair("pkcs8");
    const keyB = generateTestRsaKeyPair("pkcs8");
    process.env.MKPLACE_PRIVATE_KEY = keyA.privateKey;
    process.env.MKPLACE_KEY_ID = keyB.expectedKid;

    const cfg = getMkplaceConfig();
    expect(cfg.keyId).toBe(keyB.expectedKid);
    expect(cfg.kidMatchesPrivateKey).toBe(false);
  });

  it("accepts BOTH old and new tokens selected by header kid during coexistence window (Step 5)", () => {
    const oldPair = generateTestRsaKeyPair("pkcs8");
    const newPair = generateTestRsaKeyPair("pkcs1");

    // 1. Token emitted BEFORE cutover with the old key
    process.env.MKPLACE_PRIVATE_KEY = oldPair.privateKey;
    process.env.MKPLACE_KEY_ID = oldPair.expectedKid;
    const oldToken = generateMkplaceJwt(TEST_USER);

    // 2. Cutover to NEW key while keeping old public key registered for coexistence
    process.env.MKPLACE_PRIVATE_KEY = newPair.privateKey;
    process.env.MKPLACE_KEY_ID = newPair.expectedKid;
    process.env.MKPLACE_PREVIOUS_PUBLIC_KEY = oldPair.publicKey;
    process.env.MKPLACE_PREVIOUS_KEY_ID = oldPair.expectedKid;

    const newToken = generateMkplaceJwt(TEST_USER);

    const verifyNew = verifyMkplaceJwt(newToken);
    const verifyOld = verifyMkplaceJwt(oldToken);

    expect(verifyNew.valid).toBe(true);
    expect(verifyNew.keyId).toBe(newPair.expectedKid);
    expect(verifyOld.valid).toBe(true);
    expect(verifyOld.keyId).toBe(oldPair.expectedKid);

    // 3. After Mkplace shuts down old key (Step 8): removing previous key rejects old tokens
    delete process.env.MKPLACE_PREVIOUS_PUBLIC_KEY;
    delete process.env.MKPLACE_PREVIOUS_KEY_ID;
    process.env.MKPLACE_DISABLE_LEGACY_PROD_KEY = "true";

    const verifyOldAfterShutdown = verifyMkplaceJwt(oldToken);
    expect(verifyOldAfterShutdown.valid).toBe(false);
    expect(verifyOldAfterShutdown.error).toContain("No credentials found for the provided 'kid' value");

    const verifyNewAfterShutdown = verifyMkplaceJwt(newToken);
    expect(verifyNewAfterShutdown.valid).toBe(true);
  });

  it("rejects the retired 2026 production kid after Step 8 shutdown cleanup", () => {
    const newPair = generateTestRsaKeyPair("pkcs8");
    process.env.MKPLACE_PRIVATE_KEY = newPair.privateKey;
    process.env.MKPLACE_KEY_ID = newPair.expectedKid;

    const cfg = getMkplaceConfig();
    expect(Object.keys(cfg.verificationKeys)).toEqual([newPair.expectedKid]);
    expect(cfg.verificationKeys[RETIRED_PROD_KEY_ID]).toBeUndefined();

    // Token forged with retired kid must be rejected
    const fakeHeader = Buffer.from(
      JSON.stringify({ alg: "RS256", typ: "JWT", kid: RETIRED_PROD_KEY_ID })
    ).toString("base64url");
    const fakePayload = Buffer.from(JSON.stringify({ sub: "usr_andre", exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    const res = verifyMkplaceJwt(`${fakeHeader}.${fakePayload}.AAAA`);
    expect(res.valid).toBe(false);
    expect(res.error).toContain("No credentials found for the provided 'kid' value");
  });

  it("rejects tampered signatures and non-RS256 algorithm headers", () => {
    const pair = generateTestRsaKeyPair("pkcs8");
    process.env.MKPLACE_PRIVATE_KEY = pair.privateKey;
    process.env.MKPLACE_KEY_ID = pair.expectedKid;

    const validToken = generateMkplaceJwt(TEST_USER);
    const [h, p, s] = validToken.split(".");
    const tamperedSig = `${h}.${p}.${s.slice(0, -4)}AAAA`;
    expect(verifyMkplaceJwt(tamperedSig).valid).toBe(false);

    const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT", kid: pair.expectedKid })).toString("base64url");
    const noneToken = `${noneHeader}.${p}.${s}`;
    const noneRes = verifyMkplaceJwt(noneToken);
    expect(noneRes.valid).toBe(false);
    expect(noneRes.error).toContain("RS256");
  });

  it("emits strictly PII-free JWT payload matching Mkplace allowlist (no name, email, cpf, document, phone)", () => {
    const pair = generateTestRsaKeyPair("pkcs8");
    process.env.MKPLACE_PRIVATE_KEY = pair.privateKey;
    process.env.MKPLACE_KEY_ID = pair.expectedKid;

    const token = generateMkplaceJwt(TEST_USER);
    const [, payloadB64] = token.split(".");
    const rawPayloadJson = Buffer.from(payloadB64, "base64url").toString("utf8");
    const payload = JSON.parse(rawPayloadJson);

    // Exact 9 allowed keys requested by Rock/Mkplace (18/12/2026)
    expect(Object.keys(payload).sort()).toEqual([
      "azp",
      "clientId",
      "customerId",
      "exp",
      "iat",
      "realm_access",
      "storeId",
      "sub",
      "typ",
    ]);

    expect(payload.sub).toBe(TEST_USER.id);
    expect(payload.customerId).toBe(TEST_USER.id);
    expect(payload.typ).toBe("Bearer");
    expect(payload.azp).toBe("customer-services");
    expect(payload.clientId).toBe("customer-services");
    expect(payload.storeId).toBe("RhOFkbZJIN");
    expect(payload.realm_access).toEqual({
      roles: [
        "profile:roles=STORE",
        "profile:accountId=RhOFkbZJIN",
        "profile:storeId=RhOFkbZJIN",
        `profile:customerId=${TEST_USER.id}`,
      ],
    });
    expect(payload.exp - payload.iat).toBe(86400);

    // Zero PII fields and zero PII values anywhere in the encoded payload
    for (const forbidden of [
      "name",
      "preferred_username",
      "email",
      "document",
      "cpf",
      "phone",
      "scope",
      "email_verified",
    ]) {
      expect(payload[forbidden]).toBeUndefined();
    }
    expect(rawPayloadJson).not.toContain(TEST_USER.fullName);
    expect(rawPayloadJson).not.toContain(TEST_USER.email);
    expect(rawPayloadJson).not.toContain(TEST_USER.cpf);
    expect(rawPayloadJson).not.toContain(TEST_USER.phone);
  });
});
