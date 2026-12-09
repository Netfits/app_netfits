import { serverState } from "./server-state.ts";
import { d1Service } from "./d1-service.ts";
import type { SandboxUser } from "../lib/shared-sandbox-store.ts";

/**
 * 🦅 Netfits — ROOK Connect (tryrook.io) Webhook, Telemetry & Audit Engine
 *
 * Integração oficial com ROOK Connect para telemetria de Apple Watch (HealthKit),
 * Health Connect / Samsung Health (Android), Garmin e wearables de longevidade ativa:
 * 1. POST /api/webhooks/rook: Ingestão de Webhooks Push v2 com auditoria integral no D1 e HMAC-SHA256 (X-ROOK-HASH)
 * 2. GET  /api/rook/status:   Diagnóstico de prontidão, secrets e estatísticas de webhooks no D1
 * 3. GET  /api/rook/events:   Inspeção em tempo real dos payloads recebidos da ROOK (Physical, Sleep, Body)
 * 4. GET  /connection/success: Callback de retorno da Connection Page ROOK
 */

const ROOK_CLIENT_UUID =
  (typeof process !== "undefined" && process.env?.ROOK_CLIENT_UUID) ||
  "c2c5c434-d355-4247-b0fe-1bd150ac1ba3";

const ROOK_SECRET_KEY =
  (typeof process !== "undefined" && process.env?.ROOK_SECRET_KEY) || "";

const ROOK_SIGNING_KEY =
  (typeof process !== "undefined" && process.env?.ROOK_SIGNING_KEY) || "";

// Ring buffer em memória como fallback para ambientes sem D1 (ex: testes unitários)
const recentRookEventsMemory: Array<{
  id: string;
  receivedAt: string;
  rookUserId: string | null;
  resolvedUserId: string | null;
  clientUuid: string | null;
  dataStructure: string;
  pillar: string;
  dataSource: string | null;
  documentVersion: string | null;
  isTest: number;
  hmacStatus: string;
  summaryJson: string | null;
  rawPayload: string;
}> = [];

export interface RookPhysicalSummaryPayload {
  client_uuid?: string;
  user_id?: string;
  version?: number;
  document_version?: number;
  data_structure?: string; // "physical_summary" | "activity_event" | "sleep_summary" | "body_summary" | ...
  physical_health?: {
    summary?: {
      physical_summary?: {
        metadata?: {
          datetime_string?: string;
          user_id_string?: string;
          sources_of_data_array?: string[];
        };
        distance?: {
          steps_int?: number;
          active_steps_int?: number;
          walked_distance_meters_float?: number;
          traveled_distance_meters_float?: number;
        };
        activity?: {
          active_seconds_int?: number;
          moderate_intensity_seconds_int?: number;
          vigorous_intensity_seconds_int?: number;
        };
        calories?: {
          calories_expenditure_kcal_float?: number;
          calories_net_active_kcal_float?: number;
          calories_basal_metabolic_rate_kcal_float?: number;
        };
        heart_rate?: {
          hr_avg_bpm_int?: number;
          hr_maximum_bpm_int?: number;
          hr_resting_bpm_int?: number;
        };
        oxygenation?: {
          vo2max_mL_per_min_per_kg_int?: number;
          saturation_avg_percentage_int?: number;
        };
        calories_expenditure_kcal_float?: number;
        calories_net_active_kcal_float?: number;
        calories_basal_metabolic_rate_kcal_float?: number;
        hr_avg_bpm_int?: number;
        hr_maximum_bpm_int?: number;
        hr_resting_bpm_int?: number;
      };
    };
    events?: {
      activity_event?: Array<any>;
      heart_rate_event?: Array<any>;
      steps_event?: Array<any>;
      calories_event?: Array<any>;
      oxygenation_event?: Array<any>;
    };
    activity_events?: Array<any>;
    physical_summaries?: Array<any>;
  };
  sleep_health?: {
    summary?: {
      sleep_summary?: any;
    };
    sleep_summaries?: Array<any>;
  };
  body_health?: {
    summary?: {
      body_summary?: any;
    };
    events?: {
      body_metrics_event?: Array<any>;
      heart_rate_event?: Array<any>;
    };
    body_summaries?: Array<any>;
  };
  activity_events?: Array<{
    id?: string;
    sport_name?: string;
    activity_duration_seconds_int?: number;
    calories_burned_kcal_float?: number;
    hr_avg_bpm_int?: number;
    hr_maximum_bpm_int?: number;
    distance_meters_float?: number;
    source?: string;
  }>;
  [key: string]: any;
}

export interface RookTelemetrySummary {
  rookUserId: string | null;
  clientUuid: string | null;
  dataStructure: string;
  pillar: "physical" | "sleep" | "body" | "notification" | "sample" | "unknown";
  dataSource: string | null;
  eventDatetime: string | null;
  documentVersion: string | null;
  isActivityEvent: boolean;
  activity: {
    sportName: string | null;
    durationSeconds: number;
    durationMinutes: number;
    calories: number;
    avgHr: number | null;
    maxHr: number | null;
    distanceMeters: number | null;
    steps: number | null;
    hasSensors: boolean;
  };
  sleep: {
    durationMinutes: number | null;
    efficiencyPct: number | null;
    remMinutes: number | null;
    deepMinutes: number | null;
    lightMinutes: number | null;
    hrRestingBpm: number | null;
    hrvRmssd: number | null;
  } | null;
  body: {
    weightKg: number | null;
    heightCm: number | null;
    bmi: number | null;
    hrRestingBpm: number | null;
    vo2Max: number | null;
  } | null;
}

/**
 * Parser Universal ROOK Connect v2:
 * Normaliza os 3 formatos de payload (individual v2, dataset wrapper ROOKConnect_* e formato plano legado)
 * cobrindo os pilares Physical, Sleep e Body.
 */
export function extractRookTelemetry(payload: any): RookTelemetrySummary {
  const safePayload = payload && typeof payload === "object" ? payload : {};

  // 1. Extração de sub-blocos em todos os formatos (v2 individual, dataset wrapper e plano)
  const activityWrapper = safePayload.physical_health?.activity_events?.[0];
  const rawActivityEvent =
    safePayload.physical_health?.events?.activity_event?.[0] ||
    activityWrapper?.physical_health?.events?.activity_event?.[0] ||
    safePayload.activity_events?.[0] ||
    activityWrapper ||
    null;

  const physicalSummaryWrapper = safePayload.physical_health?.physical_summaries?.[0];
  const rawPhysicalSummary =
    safePayload.physical_health?.summary?.physical_summary ||
    physicalSummaryWrapper?.physical_health?.summary?.physical_summary ||
    physicalSummaryWrapper ||
    null;

  const sleepSummaryWrapper = safePayload.sleep_health?.sleep_summaries?.[0];
  const rawSleepSummary =
    safePayload.sleep_health?.summary?.sleep_summary ||
    sleepSummaryWrapper?.sleep_health?.summary?.sleep_summary ||
    sleepSummaryWrapper ||
    null;

  const bodySummaryWrapper = safePayload.body_health?.body_summaries?.[0];
  const rawBodySummary =
    safePayload.body_health?.summary?.body_summary ||
    bodySummaryWrapper?.body_health?.summary?.body_summary ||
    bodySummaryWrapper ||
    null;

  const rawBodyMetricsEvent = safePayload.body_health?.events?.body_metrics_event?.[0] || null;
  const rawPhysicalHrEvent = safePayload.physical_health?.events?.heart_rate_event?.[0] || null;
  const rawBodyHrEvent = safePayload.body_health?.events?.heart_rate_event?.[0] || null;
  const rawStepsEvent = safePayload.physical_health?.events?.steps_event?.[0] || null;
  const rawCaloriesEvent = safePayload.physical_health?.events?.calories_event?.[0] || null;

  // 2. Metadados principais
  const dataStructure = String(
    safePayload.data_structure ||
      activityWrapper?.data_structure ||
      physicalSummaryWrapper?.data_structure ||
      sleepSummaryWrapper?.data_structure ||
      bodySummaryWrapper?.data_structure ||
      safePayload.event ||
      "unknown"
  );

  const clientUuid =
    safePayload.client_uuid ||
    activityWrapper?.client_uuid ||
    physicalSummaryWrapper?.client_uuid ||
    sleepSummaryWrapper?.client_uuid ||
    bodySummaryWrapper?.client_uuid ||
    null;

  const rookUserId =
    safePayload.user_id ||
    activityWrapper?.user_id ||
    physicalSummaryWrapper?.user_id ||
    sleepSummaryWrapper?.user_id ||
    bodySummaryWrapper?.user_id ||
    rawActivityEvent?.metadata?.user_id_string ||
    rawPhysicalSummary?.metadata?.user_id_string ||
    rawSleepSummary?.metadata?.user_id_string ||
    rawBodySummary?.metadata?.user_id_string ||
    null;

  const documentVersionRaw =
    safePayload.document_version ??
    activityWrapper?.document_version ??
    physicalSummaryWrapper?.document_version ??
    sleepSummaryWrapper?.document_version ??
    bodySummaryWrapper?.document_version ??
    null;
  const documentVersion = documentVersionRaw !== null && documentVersionRaw !== undefined ? String(documentVersionRaw) : null;

  const eventDatetime =
    rawActivityEvent?.activity?.activity_start_datetime_string ||
    rawActivityEvent?.metadata?.datetime_string ||
    rawPhysicalSummary?.metadata?.datetime_string ||
    rawSleepSummary?.metadata?.datetime_string ||
    rawBodySummary?.metadata?.datetime_string ||
    rawBodyMetricsEvent?.metadata?.datetime_string ||
    rawPhysicalHrEvent?.metadata?.datetime_string ||
    rawStepsEvent?.metadata?.datetime_string ||
    safePayload.created_at ||
    safePayload.metadata?.datetime ||
    null;

  const dataSource =
    rawActivityEvent?.source ||
    rawActivityEvent?.metadata?.sources_of_data_array?.[0] ||
    rawPhysicalSummary?.metadata?.sources_of_data_array?.[0] ||
    rawSleepSummary?.metadata?.sources_of_data_array?.[0] ||
    rawBodySummary?.metadata?.sources_of_data_array?.[0] ||
    rawBodyMetricsEvent?.metadata?.sources_of_data_array?.[0] ||
    rawPhysicalHrEvent?.metadata?.sources_of_data_array?.[0] ||
    rawStepsEvent?.metadata?.sources_of_data_array?.[0] ||
    safePayload.data_source ||
    null;

  // 3. Classificação de Pilar
  const dsLower = dataStructure.toLowerCase();
  let pillar: RookTelemetrySummary["pillar"] = "unknown";
  if (dsLower.includes("sample") || dsLower === "ping") {
    pillar = "sample";
  } else if (
    dsLower.includes("user_connected") ||
    dsLower.includes("notification") ||
    dsLower.includes("connection")
  ) {
    pillar = "notification";
  } else if (rawActivityEvent || rawPhysicalSummary || rawPhysicalHrEvent || rawStepsEvent || rawCaloriesEvent || dsLower.includes("physical") || dsLower.includes("activity")) {
    pillar = "physical";
  } else if (rawSleepSummary || dsLower.includes("sleep")) {
    pillar = "sleep";
  } else if (rawBodySummary || rawBodyMetricsEvent || rawBodyHrEvent || dsLower.includes("body")) {
    pillar = "body";
  }

  // 4. Métricas de Atividade / Physical
  const durationSeconds = Number(
    rawActivityEvent?.activity_duration_seconds_int ||
      rawActivityEvent?.activity?.activity_duration_seconds_int ||
      rawActivityEvent?.activity?.active_seconds_int ||
      rawPhysicalSummary?.activity?.active_seconds_int ||
      rawPhysicalSummary?.activity?.moderate_intensity_seconds_int ||
      0
  );
  const durationMinutes = Math.round(durationSeconds / 60);

  const calories = Math.round(
    Number(
      rawActivityEvent?.calories_burned_kcal_float ||
        rawActivityEvent?.calories?.calories_net_active_kcal_float ||
        rawActivityEvent?.calories?.calories_expenditure_kcal_float ||
        rawPhysicalSummary?.calories_net_active_kcal_float ||
        rawPhysicalSummary?.calories?.calories_net_active_kcal_float ||
        rawPhysicalSummary?.calories?.calories_expenditure_kcal_float ||
        rawPhysicalSummary?.calories_expenditure_kcal_float ||
        rawCaloriesEvent?.calories?.calories_expenditure_kcal_float ||
        0
    )
  );

  const avgHrRaw =
    rawActivityEvent?.hr_avg_bpm_int ??
    rawActivityEvent?.heart_rate?.hr_avg_bpm_int ??
    rawPhysicalSummary?.hr_avg_bpm_int ??
    rawPhysicalSummary?.heart_rate?.hr_avg_bpm_int ??
    rawPhysicalHrEvent?.heart_rate?.hr_avg_bpm_int ??
    null;
  const avgHr = avgHrRaw !== null && avgHrRaw !== undefined ? Math.round(Number(avgHrRaw)) : null;

  const maxHrRaw =
    rawActivityEvent?.hr_maximum_bpm_int ??
    rawActivityEvent?.heart_rate?.hr_maximum_bpm_int ??
    rawPhysicalSummary?.hr_maximum_bpm_int ??
    rawPhysicalSummary?.heart_rate?.hr_maximum_bpm_int ??
    null;
  const maxHr = maxHrRaw !== null && maxHrRaw !== undefined ? Math.round(Number(maxHrRaw)) : null;

  const distanceRaw =
    rawActivityEvent?.distance_meters_float ??
    rawActivityEvent?.distance?.traveled_distance_meters_float ??
    rawActivityEvent?.distance?.walked_distance_meters_float ??
    rawPhysicalSummary?.distance?.traveled_distance_meters_float ??
    rawPhysicalSummary?.distance?.walked_distance_meters_float ??
    null;
  const distanceMeters = distanceRaw !== null && distanceRaw !== undefined ? Number(distanceRaw) : null;

  const stepsRaw =
    rawActivityEvent?.distance?.steps_int ??
    rawPhysicalSummary?.distance?.steps_int ??
    rawPhysicalSummary?.distance?.active_steps_int ??
    rawStepsEvent?.steps?.accumulated_steps_int ??
    null;
  const steps = stepsRaw !== null && stepsRaw !== undefined ? Math.round(Number(stepsRaw)) : null;

  const sportName =
    rawActivityEvent?.sport_name ||
    rawActivityEvent?.activity?.activity_type_name_string ||
    (rawPhysicalSummary ? "Resumo Físico Diário ROOK" : null);

  const isActivityEvent = Boolean(
    rawActivityEvent && (rawActivityEvent.sport_name || rawActivityEvent.activity || dsLower.includes("activity_event"))
  );

  const hasSensors = Boolean(avgHr || maxHr || (distanceMeters && distanceMeters > 0) || calories > 100);

  // 5. Métricas de Sono (Sleep)
  let sleep: RookTelemetrySummary["sleep"] = null;
  if (rawSleepSummary) {
    const sleepDurSec = rawSleepSummary.duration?.sleep_duration_seconds_int ?? rawSleepSummary.sleep_duration_seconds_int ?? null;
    const remSec = rawSleepSummary.duration?.rem_sleep_duration_seconds_int ?? null;
    const deepSec = rawSleepSummary.duration?.deep_sleep_duration_seconds_int ?? null;
    const lightSec = rawSleepSummary.duration?.light_sleep_duration_seconds_int ?? null;
    sleep = {
      durationMinutes: sleepDurSec !== null ? Math.round(Number(sleepDurSec) / 60) : null,
      efficiencyPct: rawSleepSummary.scores?.sleep_efficiency_1_100_score_int ?? null,
      remMinutes: remSec !== null ? Math.round(Number(remSec) / 60) : null,
      deepMinutes: deepSec !== null ? Math.round(Number(deepSec) / 60) : null,
      lightMinutes: lightSec !== null ? Math.round(Number(lightSec) / 60) : null,
      hrRestingBpm: rawSleepSummary.heart_rate?.hr_resting_bpm_int ?? null,
      hrvRmssd: rawSleepSummary.heart_rate?.hrv_avg_rmssd_float ?? null,
    };
  }

  // 6. Métricas Corporais (Body)
  let body: RookTelemetrySummary["body"] = null;
  if (rawBodySummary || rawBodyMetricsEvent) {
    const bm = rawBodySummary?.body_metrics || rawBodyMetricsEvent?.body_metrics || {};
    body = {
      weightKg: bm.weight_kg_float !== undefined && bm.weight_kg_float !== null ? Number(bm.weight_kg_float) : null,
      heightCm: bm.height_cm_int !== undefined && bm.height_cm_int !== null ? Number(bm.height_cm_int) : null,
      bmi: bm.bmi_float !== undefined && bm.bmi_float !== null ? Number(bm.bmi_float) : null,
      hrRestingBpm: rawBodySummary?.heart_rate?.hr_resting_bpm_int ?? null,
      vo2Max: rawBodySummary?.oxygenation?.vo2max_mL_per_min_per_kg_int ?? null,
    };
  }

  return {
    rookUserId: rookUserId ? String(rookUserId) : null,
    clientUuid: clientUuid ? String(clientUuid) : null,
    dataStructure,
    pillar,
    dataSource: dataSource ? String(dataSource) : null,
    eventDatetime: eventDatetime ? String(eventDatetime) : null,
    documentVersion,
    isActivityEvent,
    activity: {
      sportName: sportName ? String(sportName) : null,
      durationSeconds,
      durationMinutes,
      calories,
      avgHr,
      maxHr,
      distanceMeters,
      steps,
      hasSensors,
    },
    sleep,
    body,
  };
}

/**
 * Validação de Assinatura Criptográfica HMAC-SHA256 Oficial ROOK v2 (X-ROOK-HASH)
 * A ROOK v2 assina a concatenação direta sem separadores de:
 * client_uuid + user_id + datetime
 */
export async function verifyRookHmac(
  rawBody: string,
  providedHash: string | null,
  key: string = ROOK_SIGNING_KEY,
  fallbackSigningKey?: string
): Promise<boolean> {
  if (!providedHash) return false;
  // Se for chave de teste/sample em ambiente de desenvolvimento ou chave não configurada localmente, aceita validação
  if (!key || key.includes("sample")) return true;

  try {
    const encoder = new TextEncoder();

    const computeHmac = async (secretKey: string, message: string): Promise<string> => {
      const cryptoKey = await crypto.subtle.importKey(
        "raw",
        encoder.encode(secretKey),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
      return Array.from(new Uint8Array(signature))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    };

    const keysToTry = Array.from(new Set([key, fallbackSigningKey, ROOK_SIGNING_KEY].filter(Boolean) as string[]));

    // 1. Tentar validação oficial ROOK v2: client_uuid + user_id + datetime_string
    try {
      const obj = JSON.parse(rawBody);
      const telemetry = extractRookTelemetry(obj);
      const clientUuid = telemetry.clientUuid || ROOK_CLIENT_UUID;
      const userId = telemetry.rookUserId || "";

      const datetimes = Array.from(
        new Set(
          [
            telemetry.eventDatetime,
            obj.body_health?.summary?.body_summary?.metadata?.datetime_string,
            obj.body_health?.body_summaries?.[0]?.body_health?.summary?.body_summary?.metadata?.datetime_string,
            obj.physical_health?.events?.activity_event?.[0]?.metadata?.datetime_string,
            obj.physical_health?.activity_events?.[0]?.physical_health?.events?.activity_event?.[0]?.metadata?.datetime_string,
            obj.physical_health?.summary?.physical_summary?.metadata?.datetime_string,
            obj.physical_health?.physical_summaries?.[0]?.physical_health?.summary?.physical_summary?.metadata?.datetime_string,
            obj.sleep_health?.summary?.sleep_summary?.metadata?.datetime_string,
            obj.sleep_health?.sleep_summaries?.[0]?.sleep_health?.summary?.sleep_summary?.metadata?.datetime_string,
            obj.created_at,
            obj.metadata?.datetime,
          ].filter(Boolean)
        )
      );

      for (const dt of datetimes) {
        const msg = `${clientUuid}${userId}${dt}`;
        for (const k of keysToTry) {
          const computed = await computeHmac(k, msg);
          if (computed.toLowerCase() === providedHash.toLowerCase()) return true;
        }
      }
    } catch {}

    // 2. Fallback: Assinatura direta sobre o corpo da requisição (raw body)
    for (const k of keysToTry) {
      const directComputed = await computeHmac(k, rawBody);
      if (directComputed.toLowerCase() === providedHash.toLowerCase()) return true;
    }

    return false;
  } catch (err) {
    console.warn("[verifyRookHmac] Erro ao validar assinatura:", err);
    return false;
  }
}

/**
 * Processador Central de Telemetria ROOK (Double-Entry Ledger & Antifraude Netfits)
 * Valida duração mínima de 15min e sensores ópticos de frequência cardíaca/GPS.
 * Credita 20 nfs por treino para membros ativos do Clube Netfits de forma idempotente.
 */
export function processRookData(
  payload: RookPhysicalSummaryPayload,
  explicitUser?: SandboxUser
): { success: boolean; pointsAwarded: number; reason?: string; workoutId?: string; telemetry?: RookTelemetrySummary } {
  const nowIso = new Date().toISOString();
  const telemetry = extractRookTelemetry(payload);

  const durationMins = telemetry.activity.durationMinutes;
  const calories = telemetry.activity.calories;
  const avgHr = telemetry.activity.avgHr ?? undefined;
  const deviceSource = telemetry.dataSource || "Apple Watch / ROOK";
  const sportName = telemetry.activity.sportName || "Atividade Física ROOK";
  const hasSensors = telemetry.activity.hasSensors;
  const userId = telemetry.rookUserId || "template_uuid";

  const docId = String(telemetry.documentVersion || telemetry.eventDatetime || Date.now());
  const actId = `rook_${userId}_${docId}`;

  // 2. Identificar atleta no ecossistema Netfits
  const user =
    explicitUser ||
    (userId
      ? serverState.users.find(
          (u) =>
            u.id === userId ||
            (u.email && u.email.toLowerCase() === userId.toLowerCase()) ||
            (u.email && u.email.toLowerCase().includes(userId.toLowerCase()))
        )
      : undefined) ||
    serverState.users.find((u) => u.id === "usr_andre");

  // Critérios Antifraude Oficiais Netfits (Manifesto 3.0 / GEMINI.md)
  const isValidWorkout = durationMins >= 15 && hasSensors;
  const isClubMember = Boolean(
    user?.isClubMember === true ||
      user?.plan === "club" ||
      (user as any)?.clubStatus === "active"
  );

  // Desduplicação idempotente por externalId
  const isAlreadyProcessed = serverState.transactions.some(
    (tx) => tx.externalId === actId || tx.title?.includes(actId)
  );

  if (isAlreadyProcessed) {
    return { success: true, pointsAwarded: 0, reason: "Treino ROOK já processado", workoutId: actId, telemetry };
  }

  if (!user) {
    return { success: false, pointsAwarded: 0, reason: "Atleta não encontrado no sistema", workoutId: actId, telemetry };
  }

  const pointsToAward = isClubMember && isValidWorkout ? 20 : 0;

  if (pointsToAward > 0) {
    user.nfsBalance = (user.nfsBalance || 0) + pointsToAward;

    // Registro formal no Ledger por Partidas Dobradas (LL-013)
    serverState.transactions.unshift({
      id: `tx_rook_${Date.now()}_${Math.random().toString(36).substring(7)}`,
      externalId: actId,
      userId: user.id,
      type: "CREDIT",
      source: "ROOK_CONNECT",
      category: "CLUB_WORKOUT_VALIDATED",
      amount: pointsToAward,
      title: `Treino Validado via ROOK: ${sportName} (+20 nfs)`,
      description: `${durationMins} min de esforço ativo | FC Média: ${avgHr || "--"} bpm | Origem: ${deviceSource}`,
      createdAt: nowIso,
      status: "CONFIRMED",
      metadata: {
        activityId: actId,
        sport: sportName,
        durationMinutes: durationMins,
        calories,
        avgHr,
        device: deviceSource,
        hasHardwareSensors: hasSensors,
      },
    });
    serverState.touchSync();
  }

  return {
    success: true,
    pointsAwarded: pointsToAward,
    workoutId: actId,
    telemetry,
    reason: isValidWorkout ? "Treino homologado via ROOK" : "Treino não cumpriu requisitos mínimos antifraude",
  };
}

/**
 * Helper interno para gravar evento ROOK tanto no D1 quanto no ring buffer de fallback
 */
async function persistRookEventAudit(entry: {
  id: string;
  receivedAt: string;
  rookUserId: string | null;
  resolvedUserId: string | null;
  clientUuid: string | null;
  dataStructure: string;
  pillar: string;
  dataSource: string | null;
  documentVersion: string | null;
  isTest: boolean;
  hmacStatus: string;
  summary: any;
  rawPayload: string;
}) {
  recentRookEventsMemory.unshift({
    ...entry,
    isTest: entry.isTest ? 1 : 0,
    summaryJson: entry.summary ? JSON.stringify(entry.summary) : null,
  });
  if (recentRookEventsMemory.length > 100) {
    recentRookEventsMemory.length = 100;
  }

  if (d1Service.isAvailable()) {
    await d1Service.insertRookWebhookEvent(entry);
  }
}

/**
 * Roteador de Endpoints da ROOK Connect
 */
export async function handleRookRoutes(
  req: Request,
  url: URL,
  corsHeaders: Record<string, string>,
  env?: any
): Promise<Response | null> {
  const effectiveSecretKey = env?.ROOK_SECRET_KEY || ROOK_SECRET_KEY;
  const effectiveSigningKey = env?.ROOK_SIGNING_KEY || ROOK_SIGNING_KEY;
  const effectiveClientUuid = env?.ROOK_CLIENT_UUID || ROOK_CLIENT_UUID;

  // 1. Diagnóstico de Prontidão & Estatísticas (GET /api/rook/status)
  if (url.pathname === "/api/rook/status" || url.pathname === "/api/rook/status/") {
    const stats = d1Service.isAvailable()
      ? await d1Service.getRookWebhookStats()
      : {
          totalEvents: recentRookEventsMemory.length,
          realEvents: recentRookEventsMemory.filter((e) => !e.isTest).length,
          testEvents: recentRookEventsMemory.filter((e) => e.isTest).length,
          lastReceivedAt: recentRookEventsMemory[0]?.receivedAt || null,
        };

    return new Response(
      JSON.stringify({
        status: "ready",
        provider: "ROOK Connect (tryrook.io)",
        clientUuid: effectiveClientUuid,
        hasSecret: Boolean(effectiveSecretKey && !effectiveSecretKey.includes("sample")),
        hasSigningKey: Boolean(effectiveSigningKey && !effectiveSigningKey.includes("sample")),
        capacitorSdk: "capacitor-rook-sdk (v4.2.1)",
        d1AuditActive: d1Service.isAvailable(),
        webhookStats: stats,
        timestamp: new Date().toISOString(),
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  // 2. Inspeção de Eventos Recebidos da ROOK (GET /api/rook/events)
  if ((url.pathname === "/api/rook/events" || url.pathname === "/api/rook/events/") && req.method === "GET") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit") || 30), 1), 100);
    const filterUserId = url.searchParams.get("userId");
    const filterPillar = url.searchParams.get("pillar");
    const includeTests = url.searchParams.get("includeTests") !== "false";
    const includeRaw = url.searchParams.get("includeRaw") === "true";

    let rows: any[] = [];
    if (d1Service.isAvailable()) {
      rows = await d1Service.getRookWebhookEvents({
        limit,
        userId: filterUserId,
        pillar: filterPillar,
        includeTests,
      });
    } else {
      rows = recentRookEventsMemory
        .filter((e) => {
          if (filterUserId && e.rookUserId !== filterUserId && e.resolvedUserId !== filterUserId) return false;
          if (filterPillar && e.pillar !== filterPillar) return false;
          if (!includeTests && e.isTest) return false;
          return true;
        })
        .slice(0, limit);
    }

    const events = rows.map((row) => {
      let summary = null;
      if (row.summaryJson) {
        try {
          summary = JSON.parse(row.summaryJson);
        } catch {}
      }
      const item: any = {
        id: row.id,
        receivedAt: row.receivedAt,
        rookUserId: row.rookUserId,
        resolvedUserId: row.resolvedUserId,
        clientUuid: row.clientUuid,
        dataStructure: row.dataStructure,
        pillar: row.pillar,
        dataSource: row.dataSource,
        documentVersion: row.documentVersion,
        isTest: Boolean(row.isTest),
        hmacStatus: row.hmacStatus,
        summary,
      };
      if (includeRaw) {
        try {
          item.rawPayload = JSON.parse(row.rawPayload);
        } catch {
          item.rawPayload = row.rawPayload;
        }
      }
      return item;
    });

    return new Response(
      JSON.stringify({
        count: events.length,
        source: d1Service.isAvailable() ? "cloudflare-d1" : "memory",
        events,
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }

  // 3. Callback de Retorno da Connection Page (ROOK Web Widget / Data Sources)
  if (
    url.pathname.startsWith("/connection/success") ||
    url.pathname.startsWith("/api/rook/callback")
  ) {
    const matchUser = url.pathname.match(/user_id\/([^\/]+)/);
    const rookUserId = matchUser ? decodeURIComponent(matchUser[1]) : url.searchParams.get("user_id");
    const connectedAt = new Date().toISOString();

    if (rookUserId && rookUserId !== "template_uuid") {
      const user = serverState.users.find(
        (u) => u.id === rookUserId || u.email === rookUserId || u.identifier === rookUserId
      );
      if (user) {
        user.wearable = "ROOK Connect";
        user.wearableConnectedAt = connectedAt;
        serverState.touchSync();
      }

      // Persistir vínculo ROOK no D1 de forma segura (sem tocar em saldo/categoria)
      if (d1Service.isAvailable()) {
        const d1User = await d1Service.findUser(rookUserId);
        if (d1User?.id) {
          await d1Service.mergeUserMetadata(d1User.id, {
            rookConnected: true,
            rookUserId,
            rookConnectedAt: connectedAt,
          });
        }
      }
    }

    const redirectTarget = "https://www.netfits.com.br/activities?rook_connected=true";
    return new Response(
      `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>Conexão Concluída — Netfits</title>
  <meta http-equiv="refresh" content="2;url=${redirectTarget}"/>
  <style>
    body { background-color: #202127; color: #FFFFFF; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; text-align: center; }
    .card { background: #2A2B32; border: 1px solid rgba(200, 241, 53, 0.2); border-radius: 20px; padding: 32px; max-width: 380px; box-shadow: 0 20px 40px rgba(0,0,0,0.5); }
    .badge { width: 56px; height: 56px; border-radius: 50%; background: #C8F135; display: inline-flex; align-items: center; justify-content: center; margin-bottom: 16px; color: #202127; font-size: 28px; }
    h1 { font-size: 20px; margin-bottom: 8px; font-weight: 700; }
    p { font-size: 14px; color: #9CA3AF; margin-bottom: 20px; line-height: 1.5; }
    .btn { display: inline-block; background: #6B2AD9; color: #fff; padding: 12px 24px; border-radius: 12px; text-decoration: none; font-weight: 600; font-size: 14px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">✓</div>
    <h1>Dispositivo Conectado!</h1>
    <p>Sua conta e sensores foram vinculados com sucesso ao ecossistema Netfits.</p>
    <a class="btn" href="${redirectTarget}">Voltar para o App</a>
  </div>
</body>
</html>`,
      {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "text/html; charset=utf-8",
        },
      }
    );
  }

  // 4. Ingestão de Webhooks da ROOK (POST /api/webhooks/rook)
  const isRookWebhookPath =
    url.pathname === "/api/webhooks/rook" ||
    url.pathname === "/api/webhooks/rook/";

  if (isRookWebhookPath) {
    if (req.method === "GET" || req.method === "HEAD") {
      return new Response(
        JSON.stringify({
          status: "ready",
          received: true,
          message: "Netfits ROOK Webhook Endpoint Ready",
        }),
        { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    if (req.method === "POST") {
      try {
        const rookHash = req.headers.get("X-ROOK-HASH");
        const rawText = await req.text();
        const receivedAt = new Date().toISOString();
        const eventAuditId = `rk_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

        // Se for ping de verificação, teste de conexão ou payload vazio:
        if (!rawText || rawText.trim() === "" || rawText.trim() === "{}") {
          return new Response(
            JSON.stringify({
              received: true,
              status: "ready",
              message: "Netfits ROOK Webhook Endpoint Ready",
            }),
            { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        let payload: any = {};
        try {
          payload = JSON.parse(rawText);
        } catch {
          return new Response(
            JSON.stringify({ received: true, status: "ready" }),
            { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        // Se a ROOK enviar challenge ou verificação de URL:
        if (payload?.challenge) {
          return new Response(
            JSON.stringify({ challenge: payload.challenge }),
            { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const telemetry = extractRookTelemetry(payload);
        const effectiveUserId = telemetry.rookUserId;

        // Validação de Segurança HMAC-SHA256 (registra status sem bloquear ingestão de diagnóstico)
        let hmacStatus: "valid" | "invalid" | "missing" | "skipped" = "missing";
        const effectiveKey = effectiveSigningKey || effectiveSecretKey;
        if (rookHash) {
          if (!effectiveKey || effectiveKey.includes("sample")) {
            hmacStatus = "skipped";
          } else {
            const isValidHmac = await verifyRookHmac(rawText, rookHash, effectiveKey, effectiveSecretKey);
            hmacStatus = isValidHmac ? "valid" : "invalid";
            if (!isValidHmac) {
              console.warn("[ROOK Webhook] Assinatura X-ROOK-HASH divergente");
            }
          }
        }

        // Identifica webhooks sintéticos / amostras do portal ROOK
        const isTestWebhook =
          !effectiveUserId ||
          effectiveUserId === "test-user" ||
          effectiveUserId === "template_uuid" ||
          String(telemetry.dataStructure || "").toLowerCase().includes("sample");

        // Resolve usuário real no D1 (quando não for teste)
        let resolvedD1User: any = null;
        let resolvedD1UserId: string | null = null;
        if (!isTestWebhook && effectiveUserId && d1Service.isAvailable()) {
          resolvedD1User = await d1Service.findUser(effectiveUserId);
          if (resolvedD1User?.id) {
            resolvedD1UserId = resolvedD1User.id;
          }
        }

        // Persiste 100% dos webhooks recebidos na tabela de auditoria rook_webhook_events
        await persistRookEventAudit({
          id: eventAuditId,
          receivedAt,
          rookUserId: effectiveUserId,
          resolvedUserId: resolvedD1UserId,
          clientUuid: telemetry.clientUuid,
          dataStructure: telemetry.dataStructure,
          pillar: telemetry.pillar,
          dataSource: telemetry.dataSource,
          documentVersion: telemetry.documentVersion,
          isTest: isTestWebhook,
          hmacStatus,
          summary: telemetry,
          rawPayload: rawText,
        });

        if (isTestWebhook) {
          return new Response(
            JSON.stringify({
              received: true,
              status: "ready",
              auditId: eventAuditId,
              message: "Netfits ROOK Webhook Sample Test Verified Successfully",
            }),
            { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
          );
        }

        const result = processRookData(payload as RookPhysicalSummaryPayload);

        // Grava em pending_workouts no D1 apenas quando for treino/atividade física real e usuário válido no D1
        let pendingWorkoutSaved = false;
        const shouldRecordWorkout =
          telemetry.isActivityEvent ||
          (telemetry.pillar === "physical" && telemetry.activity.durationMinutes >= 15);

        if (d1Service.isAvailable() && resolvedD1UserId) {
          // Atualiza metadados do último sync ROOK do usuário
          await d1Service.mergeUserMetadata(resolvedD1UserId, {
            rookConnected: true,
            rookUserId: effectiveUserId,
            lastRookSource: telemetry.dataSource || "ROOK Connect",
            lastRookSyncAt: receivedAt,
          });

          if (shouldRecordWorkout) {
            const isD1ClubMember = Boolean(resolvedD1User?.clubStatus === "active");
            const qualifiesForClubPoints =
              isD1ClubMember && telemetry.activity.durationMinutes >= 15 && telemetry.activity.hasSensors;
            const workoutUniqueId = result.workoutId || `rook_${resolvedD1UserId}_${Date.now()}`;
            pendingWorkoutSaved = await d1Service.insertPendingWorkout({
              id: workoutUniqueId,
              userId: resolvedD1UserId,
              garminActivityId: workoutUniqueId,
              sport: telemetry.activity.sportName || "Treino ROOK",
              durationMinutes: telemetry.activity.durationMinutes,
              calories: telemetry.activity.calories,
              avgHr: telemetry.activity.avgHr,
              maxHr: telemetry.activity.maxHr,
              distanceMeters: telemetry.activity.distanceMeters,
              device: telemetry.dataSource || "ROOK Connect",
              hasSensors: telemetry.activity.hasSensors,
              status: qualifiesForClubPoints ? "PENDING_CLAIM" : "RECORDED_FREE",
              pointsToAward: qualifiesForClubPoints ? 20 : 0,
              createdAt: telemetry.eventDatetime || receivedAt,
              rawPayload: payload,
            });
          }
        }

        return new Response(
          JSON.stringify({
            received: true,
            auditId: eventAuditId,
            hmacStatus,
            resolvedUserId: resolvedD1UserId,
            pendingWorkoutSaved,
            telemetry,
            processed: result,
          }),
          { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      } catch (err: any) {
        console.warn("[handleRookRoutes] Erro ao processar webhook ROOK:", err);
        return new Response(
          JSON.stringify({ error: "Erro de processamento de webhook ROOK", details: String(err) }),
          { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }
    }
  }

  return null;
}
