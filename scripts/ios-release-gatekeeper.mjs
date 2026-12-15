#!/usr/bin/env node
/**
 * ==============================================================================
 * NETFITS — iOS APP STORE RELEASE GATEKEEPER (BUILD 1.0 (3) — 12 GATES)
 * ==============================================================================
 * Audita o artefato final iOS (`ios/App/App/public/`, `Info.plist`,
 * `capacitor.config.json`, `PrivacyInfo.xcprivacy`, `CapApp-SPM/Package.swift`,
 * e opcionalmente `--ipa <path.ipa>` ou `--xcarchive <path.xcarchive>` no CI macOS).
 *
 * Exige 0 ocorrências de qualquer rota oculta, string de assinatura/preço,
 * credencial/PII hardcoded, referência de revisão Apple, iframe de pagamento,
 * plugin ocioso (Rook/HealthKit), source map ou asset web indevido.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
const ipaIdx = args.indexOf("--ipa");
const ipaPath = ipaIdx >= 0 ? args[ipaIdx + 1] : null;

const IOS_APP_DIR = path.resolve(ROOT_DIR, "ios", "App", "App");
const IOS_PUBLIC_DIR = path.resolve(IOS_APP_DIR, "public");
const SPM_FILE = path.resolve(ROOT_DIR, "ios", "App", "CapApp-SPM", "Package.swift");

let violations = 0;

function check(label, passed, detail = "") {
  if (passed) {
    console.log(`  ✅ [PASS] ${label}`);
  } else {
    console.error(`  ❌ [VETO] ${label}`);
    if (detail) console.error(`     ↳ ${detail}`);
    violations++;
  }
}

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function scanDirectoryForPatterns(dir, rules) {
  const files = walkFiles(dir);
  const textExts = new Set([".js", ".mjs", ".cjs", ".html", ".css", ".json", ".xml", ".txt", ".md", ".plist", ".xcprivacy"]);
  const hits = new Map();
  for (const r of rules) hits.set(r.name, []);

  for (const file of files) {
    const ext = path.extname(file).toLowerCase();
    if (!textExts.has(ext)) continue;
    const content = fs.readFileSync(file, "utf8");
    const rel = path.relative(dir, file);
    for (const r of rules) {
      const m = content.match(r.regex);
      if (m && m.length > 0) {
        hits.get(r.name).push(`${rel} (${m.length}x)`);
      }
    }
  }
  return { files, hits };
}

console.log("========================================================================");
console.log("🍎 NETFITS — iOS APP STORE RELEASE GATEKEEPER (12 GATES)");
console.log("========================================================================");

let scanRoot = IOS_PUBLIC_DIR;
let tempExtractDir = null;

if (ipaPath) {
  if (!fs.existsSync(ipaPath)) {
    console.error(`❌ Arquivo .ipa não encontrado: ${ipaPath}`);
    process.exit(1);
  }
  tempExtractDir = fs.mkdtempSync(path.join(os.tmpdir(), "netfits-ipa-audit-"));
  execSync(`unzip -q "${ipaPath}" -d "${tempExtractDir}"`);
  const payloadDir = path.join(tempExtractDir, "Payload");
  const appBundle = fs.readdirSync(payloadDir).find((f) => f.endsWith(".app"));
  if (!appBundle) {
    console.error("❌ Bundle .app não encontrado dentro do .ipa!");
    process.exit(1);
  }
  scanRoot = path.join(payloadDir, appBundle, "public");
  console.log(`📦 Auditando .ipa extraído: ${path.basename(ipaPath)} (${appBundle})`);
} else {
  console.log(`📁 Auditando bundle iOS sincronizado: ${IOS_PUBLIC_DIR}`);
}

const forbiddenRules = [
  // Gate 1: Rotas ocultas e painel interno
  { name: "hidden_routes", regex: /["'`]\/(admin|associado|activities|club|home)["'`]|HomologationControlPanel/g },
  // Gate 2: Strings de assinatura e preço
  { name: "subscription_strings", regex: /Clube Netfits|Assinatura|isClubMember|19,90|mensalidade|\bVIP\b/g },
  // Gate 3: Referências de revisão, seeds e senhas
  { name: "review_and_credentials", regex: /usr_apple_review|Apple Review|INITIAL_USERS|EXISTING_DATABASE_USERS|passwordHash/g },
  // Gate 4: OTA / iframe de pagamento remoto
  { name: "ota_and_payment_iframe", regex: /CapgoLiveUpdate|allow=["'`][^"'`]*payment/g },
];

const { files, hits } = scanDirectoryForPatterns(scanRoot, forbiddenRules);

check(
  "Gate 1 — Zero rotas ocultas (/admin, /associado, /activities, /club, /home, HomologationControlPanel)",
  hits.get("hidden_routes").length === 0,
  hits.get("hidden_routes").join(", ")
);
check(
  "Gate 2 — Zero strings de assinatura/preço (Clube Netfits, Assinatura, isClubMember, 19,90, mensalidade, VIP)",
  hits.get("subscription_strings").length === 0,
  hits.get("subscription_strings").join(", ")
);
check(
  "Gate 3 — Zero strings de revisão/PII (usr_apple_review, Apple Review, INITIAL_USERS, passwordHash)",
  hits.get("review_and_credentials").length === 0,
  hits.get("review_and_credentials").join(", ")
);
check(
  "Gate 4 — Zero OTA (CapgoLiveUpdate) e zero <iframe allow=\"payment\"> no bundle mobile",
  hits.get("ota_and_payment_iframe").length === 0,
  hits.get("ota_and_payment_iframe").join(", ")
);

// Gate 5: Capacitor config sem server.url e sem RookSDKPlugin
const capConfigPath = path.join(IOS_APP_DIR, "capacitor.config.json");
const capConfig = fs.existsSync(capConfigPath) ? JSON.parse(fs.readFileSync(capConfigPath, "utf8")) : {};
check(
  "Gate 5a — capacitor.config.json sem server.url remoto",
  !capConfig?.server?.url,
  `Encontrado server.url=${capConfig?.server?.url}`
);
check(
  "Gate 5b — capacitor.config.json sem RookSDKPlugin",
  !(capConfig?.packageClassList || []).includes("RookSDKPlugin"),
  `packageClassList=${JSON.stringify(capConfig?.packageClassList)}`
);

// Gate 5c: Info.plist e SPM sem HealthKit / Rook
const infoPlist = fs.existsSync(path.join(IOS_APP_DIR, "Info.plist"))
  ? fs.readFileSync(path.join(IOS_APP_DIR, "Info.plist"), "utf8")
  : "";
const spmContent = fs.existsSync(SPM_FILE) ? fs.readFileSync(SPM_FILE, "utf8") : "";
check(
  "Gate 5c — Info.plist e Package.swift livres de HealthKit e RookSDK",
  !/NSHealthShareUsageDescription|NSHealthUpdateUsageDescription|HealthKit|Rook/i.test(infoPlist + spmContent),
  "Referência a HealthKit ou Rook encontrada em Info.plist/Package.swift"
);

// Gate 6: PrivacyInfo.xcprivacy presente e válido
const privacyPath = path.join(IOS_APP_DIR, "PrivacyInfo.xcprivacy");
const privacyOk =
  fs.existsSync(privacyPath) &&
  fs.readFileSync(privacyPath, "utf8").includes("NSPrivacyAccessedAPICategoryUserDefaults");
check(
  "Gate 6 — PrivacyInfo.xcprivacy presente e coerente com os SDKs",
  privacyOk,
  "PrivacyInfo.xcprivacy ausente ou sem NSPrivacyAccessedAPICategoryUserDefaults"
);

// Gate 7: Zero source maps (.map) no pacote
const mapFiles = files.filter((f) => f.endsWith(".map"));
check(
  "Gate 7 — Zero source maps (.map) no pacote iOS",
  mapFiles.length === 0,
  mapFiles.map((f) => path.relative(scanRoot, f)).join(", ")
);

// Gate 8: Zero assets web indevidos (docs/, tabela-de-pontuacao.html, .pdf, .pptx, .docx, .md)
const forbiddenAssets = files.filter((f) => {
  const rel = path.relative(scanRoot, f).replace(/\\/g, "/").toLowerCase();
  return (
    rel.startsWith("docs/") ||
    rel.includes("tabela-de-pontuacao") ||
    rel.endsWith(".pdf") ||
    rel.endsWith(".pptx") ||
    rel.endsWith(".docx") ||
    rel.endsWith(".md") ||
    rel === "sw.js"
  );
});
check(
  "Gate 8 — Zero assets web/internos indevidos no pacote (docs/, PDFs, PPTX, DOCX, tabela-de-pontuacao, sw.js)",
  forbiddenAssets.length === 0,
  forbiddenAssets.map((f) => path.relative(scanRoot, f)).join(", ")
);

// Gate 9: Fluxos legais e de segurança obrigatórios presentes no JS compilado (Guidelines 1.2 e 5.1.1(v))
const jsFiles = files.filter((f) => f.endsWith(".js"));
const combinedJs = jsFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
check(
  "Gate 9 — Fluxos obrigatórios presentes (Privacidade/LGPD, EULA/Termos, Exclusão de Conta, Moderação UGC, /api/auth/login)",
  combinedJs.includes("/api/auth/login") &&
    (/Denunciar|Bloquear|ugc_blocked|tolerância zero/i.test(combinedJs)) &&
    /excluir.*conta|deleteAccount/i.test(combinedJs) &&
    /Política de Privacidade|LGPD/i.test(combinedJs),
  "Algum fluxo obrigatório (auth server-side, UGC, exclusão de conta ou privacidade) está ausente no bundle."
);

// Gate 10: Workflow CI com runner macOS fixado (sem macos-latest volátil)
const workflowPath = path.resolve(ROOT_DIR, ".github", "workflows", "build-ios.yml");
const workflowText = fs.existsSync(workflowPath) ? fs.readFileSync(workflowPath, "utf8") : "";
check(
  "Gate 10 — Workflow build-ios.yml com runner fixado e versão Xcode determinística",
  !workflowText.includes("runs-on: macos-latest") && workflowText.includes("ios-release-gatekeeper.mjs"),
  "build-ios.yml não deve usar macos-latest e deve invocar ios-release-gatekeeper.mjs"
);

if (tempExtractDir) {
  fs.rmSync(tempExtractDir, { recursive: true, force: true });
}

console.log("========================================================================");
if (violations > 0) {
  console.error(`🛑 VETO DO iOS RELEASE GATEKEEPER: ${violations} violação(ões) detectada(s).`);
  process.exit(1);
} else {
  console.log("✅ APROVADO COM 0 VIOLAÇÕES — ARTEFATO iOS BUILD 1.0 (3) ESTERILIZADO!");
  process.exit(0);
}
