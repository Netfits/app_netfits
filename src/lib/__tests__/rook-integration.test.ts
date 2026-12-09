import { describe, it, expect, beforeEach } from "vitest";
import {
  processRookData,
  handleRookRoutes,
  verifyRookHmac,
  extractRookTelemetry,
  type RookPhysicalSummaryPayload,
} from "../../server/rook-handlers";
import { serverState } from "../../server/server-state";
import type { SandboxUser } from "../shared-sandbox-store";

describe("🦅 ROOK Connect Integration & Telemetry Tests", () => {
  let athleteUser: SandboxUser;

  beforeEach(() => {
    athleteUser = {
      id: "usr_athlete_rook_test",
      fullName: "Atleta ROOK Teste",
      email: "rook@netfits.com.br",
      identifier: "rook@netfits.com.br",
      type: "athlete",
      userCategory: "atleta",
      isClubMember: true,
      plan: "club",
      wearable: "Apple Watch (ROOK)",
      wearableToken: "rook_token_123",
      nfsBalance: 150,
      referralCode: "ROOK10",
      registeredAt: "2026-11-01T00:00:00Z",
    };

    const idx = serverState.users.findIndex((u) => u.id === athleteUser.id);
    if (idx >= 0) {
      serverState.users[idx] = athleteUser;
    } else {
      serverState.users.push(athleteUser);
    }

    serverState.transactions = serverState.transactions.filter(
      (tx) => !tx.userId?.includes("usr_athlete_rook_test")
    );
  });

  it("deve responder 200 no diagnóstico de status da ROOK", async () => {
    const req = new Request("https://www.netfits.com.br/api/rook/status", { method: "GET" });
    const url = new URL(req.url);
    const res = await handleRookRoutes(req, url, serverState.getCorsHeaders());

    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const data = await res!.json();
    expect(data.provider).toBe("ROOK Connect (tryrook.io)");
    expect(data.status).toBe("ready");
    expect(data.capacitorSdk).toContain("capacitor-rook-sdk");
  });

  it("deve responder 200 com sucesso no handshake/ping do portal ROOK (sem header de autorização)", async () => {
    const req = new Request("https://www.netfits.com.br/api/webhooks/rook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "ping", timestamp: Date.now() }),
    });
    const url = new URL(req.url);
    const res = await handleRookRoutes(req, url, serverState.getCorsHeaders());

    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const data = await res!.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe("ready");
  });

  it("deve responder 200 com sucesso no envio de amostra do portal ROOK (Whoop dataset sample com template_uuid)", async () => {
    const whoopSample = {
      data_structure: "ROOKConnect_Whoop_dataset",
      version: 2,
      created_at: "2025-11-14T01:12:29.733343Z",
      physical_health: {
        activity_events: [
          {
            version: 2,
            data_structure: "activity_event",
            client_uuid: "template_uuid",
            user_id: "template_uuid",
            document_version: 1,
            auto_detected: false,
          },
        ],
      },
    };

    const req = new Request("https://www.netfits.com.br/api/webhooks/rook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(whoopSample),
    });
    const url = new URL(req.url);
    const res = await handleRookRoutes(req, url, serverState.getCorsHeaders());

    expect(res).not.toBeNull();
    expect(res!.status).toBe(200);
    const data = await res!.json();
    expect(data.received).toBe(true);
    expect(data.status).toBe("ready");
  });

  it("deve validar assinatura HMAC-SHA256 para requisições seguras", async () => {
    const rawBody = JSON.stringify({ test: "data" });
    const isValid = await verifyRookHmac(rawBody, "any_hash", "rook_secret_key_sample");
    expect(isValid).toBe(true);
  });

  it("deve processar webhook de physical_summary válido (Apple Watch com 45min e FC), creditando 20 nfs no ledger", async () => {
    const initialBalance = athleteUser.nfsBalance || 0;
    const payload: RookPhysicalSummaryPayload = {
      user_id: athleteUser.id,
      client_uuid: "test_client",
      version: 2,
      document_version: 1001,
      data_structure: "physical_summary",
      physical_health: {
        summary: {
          physical_summary: {
            metadata: {
              sources_of_data_array: ["Apple Health - Apple Watch Series 9"],
            },
            activity: {
              active_seconds_int: 2700, // 45 minutos
            },
            distance: {
              walked_distance_meters_float: 5400,
              steps_int: 7200,
            },
            calories_net_active_kcal_float: 420,
            hr_avg_bpm_int: 146,
            hr_maximum_bpm_int: 172,
          },
        },
      },
    };

    const result = processRookData(payload, athleteUser);
    expect(result.success).toBe(true);
    expect(result.pointsAwarded).toBe(20);
    expect(athleteUser.nfsBalance).toBe(initialBalance + 20);

    const tx = serverState.transactions.find((t) => t.externalId?.includes("rook_usr_athlete_rook_test_1001"));
    expect(tx).toBeDefined();
    expect(tx?.amount).toBe(20);
    expect(tx?.source).toBe("ROOK_CONNECT");
    expect(tx?.description).toContain("45 min");
    expect(tx?.description).toContain("146 bpm");
  });

  it("deve barrar treinos com duração inferior a 15 minutos (motor antifraude)", () => {
    const initialBalance = athleteUser.nfsBalance || 0;
    const payload: RookPhysicalSummaryPayload = {
      user_id: athleteUser.id,
      document_version: 1002,
      data_structure: "physical_summary",
      physical_health: {
        summary: {
          physical_summary: {
            activity: {
              active_seconds_int: 300, // Apenas 5 minutos
            },
            hr_avg_bpm_int: 110,
          },
        },
      },
    };

    const result = processRookData(payload, athleteUser);
    expect(result.success).toBe(true);
    expect(result.pointsAwarded).toBe(0);
    expect(athleteUser.nfsBalance).toBe(initialBalance);
  });

  it("não deve creditar em duplicidade para o mesmo document_version (idempotência)", () => {
    const payload: RookPhysicalSummaryPayload = {
      user_id: athleteUser.id,
      document_version: 1003,
      physical_health: {
        summary: {
          physical_summary: {
            activity: { active_seconds_int: 1800 },
            hr_avg_bpm_int: 140,
          },
        },
      },
    };

    const res1 = processRookData(payload, athleteUser);
    expect(res1.pointsAwarded).toBe(20);

    const res2 = processRookData(payload, athleteUser);
    expect(res2.pointsAwarded).toBe(0);
    expect(res2.reason).toContain("já processado");
  });

  it("deve extrair corretamente payload ROOK v2 de atividade Samsung Health / Health Connect", () => {
    const samsungActivityPayload = {
      version: 2,
      data_structure: "activity_event",
      client_uuid: "c2c5c434-d355-4247-b0fe-1bd150ac1ba3",
      user_id: "usr_andre",
      document_version: 20261203,
      physical_health: {
        events: {
          activity_event: [
            {
              metadata: {
                datetime_string: "2026-12-03T11:30:00.000000Z",
                user_id_string: "usr_andre",
                sources_of_data_array: ["Health Connect - Samsung Health"],
              },
              activity: {
                activity_start_datetime_string: "2026-12-03T11:30:00.000000Z",
                activity_duration_seconds_int: 2100, // 35 min
                activity_type_name_string: "Running",
              },
              calories: {
                calories_net_active_kcal_float: 385.4,
              },
              heart_rate: {
                hr_avg_bpm_int: 148,
                hr_maximum_bpm_int: 171,
              },
              distance: {
                traveled_distance_meters_float: 5820.5,
                steps_int: 5400,
              },
            },
          ],
        },
      },
    };

    const telemetry = extractRookTelemetry(samsungActivityPayload);
    expect(telemetry.pillar).toBe("physical");
    expect(telemetry.isActivityEvent).toBe(true);
    expect(telemetry.rookUserId).toBe("usr_andre");
    expect(telemetry.dataSource).toBe("Health Connect - Samsung Health");
    expect(telemetry.activity.sportName).toBe("Running");
    expect(telemetry.activity.durationMinutes).toBe(35);
    expect(telemetry.activity.calories).toBe(385);
    expect(telemetry.activity.avgHr).toBe(148);
    expect(telemetry.activity.maxHr).toBe(171);
    expect(telemetry.activity.distanceMeters).toBe(5820.5);
    expect(telemetry.activity.hasSensors).toBe(true);
  });

  it("deve extrair corretamente pilares Sleep Summary e Body Summary ROOK v2", () => {
    const sleepPayload = {
      version: 2,
      data_structure: "sleep_summary",
      client_uuid: "c2c5c434-d355-4247-b0fe-1bd150ac1ba3",
      user_id: "usr_andre",
      sleep_health: {
        summary: {
          sleep_summary: {
            metadata: {
              datetime_string: "2026-12-03T07:00:00Z",
              sources_of_data_array: ["Samsung Health"],
            },
            duration: {
              sleep_duration_seconds_int: 27000, // 450 min (7h30)
              rem_sleep_duration_seconds_int: 5400, // 90 min
              deep_sleep_duration_seconds_int: 4800, // 80 min
              light_sleep_duration_seconds_int: 16800, // 280 min
            },
            scores: {
              sleep_efficiency_1_100_score_int: 91,
            },
            heart_rate: {
              hr_resting_bpm_int: 54,
              hrv_avg_rmssd_float: 62.5,
            },
          },
        },
      },
    };

    const sleepTelemetry = extractRookTelemetry(sleepPayload);
    expect(sleepTelemetry.pillar).toBe("sleep");
    expect(sleepTelemetry.sleep?.durationMinutes).toBe(450);
    expect(sleepTelemetry.sleep?.efficiencyPct).toBe(91);
    expect(sleepTelemetry.sleep?.remMinutes).toBe(90);
    expect(sleepTelemetry.sleep?.deepMinutes).toBe(80);
    expect(sleepTelemetry.sleep?.hrRestingBpm).toBe(54);

    const bodyPayload = {
      version: 2,
      data_structure: "body_summary",
      user_id: "usr_andre",
      body_health: {
        summary: {
          body_summary: {
            metadata: {
              datetime_string: "2026-12-03T08:00:00Z",
              sources_of_data_array: ["Samsung Health"],
            },
            body_metrics: {
              weight_kg_float: 78.4,
              height_cm_int: 178,
              bmi_float: 24.7,
            },
            heart_rate: {
              hr_resting_bpm_int: 55,
            },
          },
        },
      },
    };

    const bodyTelemetry = extractRookTelemetry(bodyPayload);
    expect(bodyTelemetry.pillar).toBe("body");
    expect(bodyTelemetry.body?.weightKg).toBe(78.4);
    expect(bodyTelemetry.body?.bmi).toBe(24.7);
    expect(bodyTelemetry.body?.hrRestingBpm).toBe(55);
  });

  it("deve registrar webhook recebido e expor auditoria via GET /api/rook/events", async () => {
    const postReq = new Request("https://www.netfits.com.br/api/webhooks/rook", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        version: 2,
        data_structure: "sleep_summary",
        client_uuid: "c2c5c434-d355-4247-b0fe-1bd150ac1ba3",
        user_id: athleteUser.id,
        sleep_health: {
          summary: {
            sleep_summary: {
              metadata: {
                datetime_string: "2026-12-03T07:00:00Z",
                sources_of_data_array: ["Samsung Health"],
              },
              duration: { sleep_duration_seconds_int: 25200 },
              scores: { sleep_efficiency_1_100_score_int: 88 },
            },
          },
        },
      }),
    });

    const postRes = await handleRookRoutes(postReq, new URL(postReq.url), serverState.getCorsHeaders());
    expect(postRes?.status).toBe(200);
    const postBody = await postRes!.json();
    expect(postBody.received).toBe(true);
    expect(postBody.auditId).toBeDefined();

    const getReq = new Request(
      `https://www.netfits.com.br/api/rook/events?userId=${athleteUser.id}&pillar=sleep&includeRaw=true`,
      { method: "GET" }
    );
    const getRes = await handleRookRoutes(getReq, new URL(getReq.url), serverState.getCorsHeaders());
    expect(getRes?.status).toBe(200);
    const getBody = await getRes!.json();
    expect(getBody.count).toBeGreaterThanOrEqual(1);
    expect(getBody.events[0].pillar).toBe("sleep");
    expect(getBody.events[0].dataSource).toBe("Samsung Health");
    expect(getBody.events[0].summary.sleep.durationMinutes).toBe(420);
    expect(getBody.events[0].rawPayload).toBeDefined();
  });

  it("deve processar treino Samsung/ROOK de usuário Free com 0 nfs sem bypass por userId", () => {
    const freeUser: SandboxUser = {
      id: "usr_andre",
      fullName: "André Gallo",
      email: "aacgallo@hotmail.com",
      identifier: "aacgallo@hotmail.com",
      type: "athlete",
      userCategory: "atleta",
      isClubMember: false,
      plan: "free",
      wearable: "Samsung Galaxy (ROOK)",
      nfsBalance: 1505,
      referralCode: "GALLO-NETFITS",
      registeredAt: "2026-10-05T00:00:00Z",
    };

    const samsungPayload: RookPhysicalSummaryPayload = {
      user_id: "usr_andre",
      document_version: 20261209,
      data_structure: "activity_event",
      physical_health: {
        events: {
          activity_event: [
            {
              metadata: {
                datetime_string: "2026-12-09T18:00:00Z",
                sources_of_data_array: ["Health Connect - Samsung Health"],
              },
              activity: {
                activity_duration_seconds_int: 2400, // 40 min
                activity_type_name_string: "Running",
              },
              heart_rate: { hr_avg_bpm_int: 149 },
              calories: { calories_net_active_kcal_float: 410 },
            },
          ],
        },
      },
    };

    const res = processRookData(samsungPayload, freeUser);
    expect(res.success).toBe(true);
    expect(res.pointsAwarded).toBe(0);
    expect(freeUser.nfsBalance).toBe(1505);
  });
});
