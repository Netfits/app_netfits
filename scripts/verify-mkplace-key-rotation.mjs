#!/usr/bin/env node
/**
 * Netfits — Validador Local de Rotação de Chave JWT RS256 (Rock / Mkplace)
 *
 * Implementa localmente os Passos 1, 2 e 6 do guia oficial da Mkplace sem enviar
 * a chave privada para nenhum serviço externo e sem imprimir segredos em tela.
 *
 * Uso:
 *   node scripts/verify-mkplace-key-rotation.mjs --key <caminho/chave-nova.pem> --kid <kid-informado>
 *   node scripts/verify-mkplace-key-rotation.mjs --key <caminho/chave-nova.pem> --kid <kid-informado> --token <jwt-de-producao>
 *   node scripts/verify-mkplace-key-rotation.mjs --key <caminho/chave-nova.pem> --kid <kid-informado> --token <jwt-de-producao> --test-mkplace-api
 */

import crypto from "node:crypto";
import fs from "node:fs";

const EMPTY_SHA256_B64URL = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--key" && argv[i + 1]) args.key = argv[++i];
    else if (arg === "--kid" && argv[i + 1]) args.kid = argv[++i];
    else if (arg === "--token" && argv[i + 1]) args.token = argv[++i];
    else if (arg === "--test-mkplace-api") args.testMkplaceApi = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
  }
  return args;
}

function normalizePem(raw) {
  let key = String(raw || "").trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1);
  }
  key = key.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\r\n/g, "\n");
  const headerMatch = key.match(/(-----BEGIN[^-]+-----)/);
  const footerMatch = key.match(/(-----END[^-]+-----)/);
  if (headerMatch && footerMatch) {
    const header = headerMatch[1];
    const footer = footerMatch[1];
    const body = key.replace(header, "").replace(footer, "").replace(/\s+/g, "");
    const formattedBody = body.match(/.{1,64}/g)?.join("\n") || body;
    return `${header}\n${formattedBody}\n${footer}`;
  }
  return key;
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}

function printUsage() {
  console.log(`
Uso:
  node scripts/verify-mkplace-key-rotation.mjs --key <chave-nova.pem> --kid <kid-novo> [--token <jwt>] [--test-mkplace-api]

O que este script verifica (100% local, sem exibir a chave privada):
  1. Formato do PEM (PKCS#8 vs PKCS#1) e normalização caso esteja em linha única.
  2. Passo 2 Mkplace: calcula SHA-256 SPKI DER em base64url e compara caractere a caractere com --kid.
  3. Passo 6a Mkplace: verifica um token real (--token) ou gera um token dry-run local e checa RS256, kid, assinatura e exp (~24h).
  4. Passo 6b Mkplace (opcional com --test-mkplace-api + --token): chama GET https://api.main.mkplace.com.br/customer/v2/profile.
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.key || !args.kid) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  if (!fs.existsSync(args.key)) {
    console.error(`❌ Arquivo de chave não encontrado: ${args.key}`);
    process.exit(1);
  }

  const rawPem = fs.readFileSync(args.key, "utf8");
  const pem = normalizePem(rawPem);
  const firstLine = pem.split("\n")[0] || "(desconhecido)";
  const keyFormat = firstLine.includes("RSA PRIVATE KEY")
    ? "PKCS#1 (-----BEGIN RSA PRIVATE KEY-----)"
    : firstLine.includes("BEGIN PRIVATE KEY")
      ? "PKCS#8 (-----BEGIN PRIVATE KEY-----)"
      : `Outro (${firstLine})`;

  const publicKey = crypto.createPublicKey(pem);
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const computedKid = crypto.createHash("sha256").update(spkiDer).digest("base64url");

  console.log("========================================================================");
  console.log("🔐 NETFITS — CONFERÊNCIA DE ROTAÇÃO DE CHAVE JWT (ROCK / MKPLACE)");
  console.log("========================================================================");
  console.log(`• Formato detectado: ${keyFormat}`);
  console.log(`• kid calculado    : ${computedKid}`);
  console.log(`• kid informado    : ${args.kid}`);

  if (computedKid === EMPTY_SHA256_B64URL) {
    console.error("❌ ERRO: Hash de entrada vazia detectado — a chave PEM não foi lida corretamente.");
    process.exit(1);
  }

  const kidMatches = computedKid === args.kid;
  console.log(`\n[Passo 2] kid da chave = kid informado: ${kidMatches}`);
  if (!kidMatches) {
    console.error("❌ PAR INVÁLIDO: pare aqui e fale com a Mkplace — a chave e o kid não pertencem ao mesmo par.");
    process.exit(1);
  }

  // Passo 6a: verifica o token fornecido ou assina um token dry-run local para validar o motor criptográfico
  let tokenToCheck = args.token;
  let isDryRun = false;
  if (!tokenToCheck) {
    isDryRun = true;
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid: args.kid };
    const payload = {
      exp: now + 86400,
      iat: now,
      sub: "dry_run_check",
      typ: "Bearer",
      azp: "customer-services",
      realm_access: {
        roles: [
          "profile:roles=STORE",
          "profile:accountId=RhOFkbZJIN",
          "profile:storeId=RhOFkbZJIN",
          "profile:customerId=dry_run_check",
        ],
      },
      clientId: "customer-services",
      customerId: "dry_run_check",
      storeId: "RhOFkbZJIN",
    };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const sig = crypto.sign("RSA-SHA256", Buffer.from(signingInput), pem);
    tokenToCheck = `${signingInput}.${sig.toString("base64url")}`;
  }

  const [h, p, s] = tokenToCheck.split(".");
  if (!h || !p || !s) {
    console.error("❌ Token inválido (esperado formato header.payload.signature).");
    process.exit(1);
  }

  const cabecalho = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  const corpo = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
  const assinaturaOk = crypto.verify(
    "RSA-SHA256",
    Buffer.from(`${h}.${p}`),
    publicKey,
    Buffer.from(s, "base64url")
  );

  const algOk = cabecalho.alg === "RS256";
  const tokenKidOk = cabecalho.kid === args.kid;
  const expIso = corpo.exp ? new Date(corpo.exp * 1000).toISOString() : "ausente";

  console.log(`\n[Passo 6a — ${isDryRun ? "Dry-run local com a chave nova" : "Token real fornecido"}]`);
  console.log(`• kid da chave = kid informado : ${kidMatches}`);
  console.log(`• alg do token é RS256         : ${algOk}`);
  console.log(`• kid do token = kid novo      : ${tokenKidOk}`);
  console.log(`• assinatura confere com nova  : ${assinaturaOk}`);
  console.log(`• vence em (UTC)               : ${expIso}`);

  if (!algOk || !tokenKidOk || !assinaturaOk) {
    console.error("\n❌ Falha na validação criptográfica do Passo 6a.");
    process.exit(1);
  }

  // Passo 6b opcional: teste ponta a ponta na API da Mkplace
  if (args.testMkplaceApi) {
    if (isDryRun) {
      console.error("\n❌ Para usar --test-mkplace-api, informe um token real emitido pelo servidor via --token <jwt>.");
      process.exit(1);
    }
    console.log("\n[Passo 6b] Chamando GET https://api.main.mkplace.com.br/customer/v2/profile ...");
    const res = await fetch("https://api.main.mkplace.com.br/customer/v2/profile", {
      method: "GET",
      headers: { Authorization: `Bearer ${tokenToCheck}` },
    });
    const text = await res.text();
    console.log(`• HTTP Status: ${res.status}`);
    if (res.status === 200) {
      console.log("✅ Token aceito pela Mkplace (HTTP 200)!");
    } else {
      console.error(`❌ Mkplace rejeitou o token (HTTP ${res.status}): ${text.slice(0, 400)}`);
      process.exit(1);
    }
  }

  console.log("\n✅ CONFERÊNCIA CONCLUÍDA COM SUCESSO!");
  console.log("⚠️  SEGURANÇA: Após gravar a chave no Cloudflare Workers Secrets (MKPLACE_PRIVATE_KEY e MKPLACE_KEY_ID),");
  console.log("    apague imediatamente o arquivo .pem temporário desta máquina (Passo 3 e Passo 8 do guia Mkplace).");
}

main().catch((err) => {
  console.error("❌ Erro inesperado:", err?.message || err);
  process.exit(1);
});
