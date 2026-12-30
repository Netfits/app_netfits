import { Activity, Watch, Coins, Radio, CheckCircle2 } from "lucide-react";
import { KpiCard } from "./admin-ui";
import { useOperationalParams } from "@/lib/operational-params-store";
import type { SandboxPendingWorkout, WearableTelemetrySummary } from "@/lib/shared-sandbox-store";

interface AdminActivitiesTabProps {
  isReal: boolean;
  realWorkoutCount: number;
  realWorkoutPoints: number;
  realPendingWorkouts?: SandboxPendingWorkout[];
  realConnectedWearablesCount?: number;
  realWearableTelemetry?: WearableTelemetrySummary;
  realUsersCount: number;
  pf: number;
  shortLabel: string;
}

export function AdminActivitiesTab({
  isReal,
  realWorkoutCount,
  realWorkoutPoints,
  realPendingWorkouts = [],
  realConnectedWearablesCount = 0,
  realWearableTelemetry = { garminEventsCount: 0, rookEventsCount: 0 },
  realUsersCount,
  pf,
  shortLabel,
}: AdminActivitiesTabProps) {
  const operationalParams = useOperationalParams();
  const totalSyncedWorkouts = realPendingWorkouts.length;
  const totalWebhookEvents =
    (realWearableTelemetry?.garminEventsCount || 0) +
    (realWearableTelemetry?.rookEventsCount || 0);
  const totalTrackedSessions = Math.max(realWorkoutCount, totalSyncedWorkouts);

  return (
    <div className="space-y-6">
      <div className="bg-zinc-900 border border-zinc-800 rounded-2xl p-4 shadow-lg flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 mb-1 flex-wrap">
            <span className="text-[9px] font-extrabold uppercase tracking-wider text-lime-400">
              Telemetria Oficial de Wearables — Garmin Developer Program &amp; ROOK Connect SDK
            </span>
            <span className="text-[9px] font-extrabold uppercase tracking-wider bg-lime-400/15 text-lime-300 border border-lime-400/30 px-2 py-0.5 rounded-full flex items-center gap-1">
              <CheckCircle2 className="size-3 text-lime-400" />
              Em Produção • Clube Netfits
            </span>
          </div>
          <h3 className="text-sm font-bold text-white">
            Métricas de Engajamento Físico, Wearables Conectados &amp; Pontuação por Treino
          </h3>
        </div>
        <span className="text-xs font-mono text-lime-400 bg-lime-400/10 px-3 py-1 rounded-full border border-lime-400/20 font-bold">
          +{operationalParams.nfsPerWorkout || 20} nfs / treino validado (Clube)
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 w-full">
        <KpiCard
          title="Treinos Registrados (D1)"
          value={isReal ? totalTrackedSessions.toLocaleString("pt-BR") : Math.round(84500 * pf).toLocaleString("pt-BR")}
          change={isReal ? `${totalSyncedWorkouts} Garmin + ${realWorkoutCount} pontuado(s)` : "+24.8%"}
          positive={true}
          icon={Activity}
          subtext={isReal ? "Sessões sincronizadas no banco oficial" : "Presenças & registros"}
          periodBadge={isReal ? "Banco Oficial" : shortLabel}
        />
        <KpiCard
          title="Wearables Conectados"
          value={isReal ? realConnectedWearablesCount.toLocaleString("pt-BR") : Math.round(48200 * pf).toLocaleString("pt-BR")}
          change={isReal ? `De ${realUsersCount} atletas na base` : "+18.5%"}
          positive={true}
          icon={Watch}
          subtext={isReal ? "Garmin Connect / Apple Watch / Android" : "Sensores ativos"}
          periodBadge={isReal ? "Banco Oficial" : shortLabel}
        />
        <KpiCard
          title="Pontos Emitidos via Treino"
          value={isReal ? `${realWorkoutPoints.toLocaleString("pt-BR")} nfs` : `${Math.round(4225000 * pf).toLocaleString("pt-BR")} nfs`}
          change={isReal ? `${realWorkoutCount} crédito(s) no livro-razão` : "+24.8%"}
          positive={true}
          icon={Coins}
          subtext={isReal ? "Exclusivo assinantes do Clube (20 nfs)" : "4.2M nfs distribuídos"}
          periodBadge={isReal ? "Banco Oficial" : shortLabel}
        />
        <KpiCard
          title="Eventos Webhook Recebidos"
          value={isReal ? totalWebhookEvents.toLocaleString("pt-BR") : Math.round(312000 * pf).toLocaleString("pt-BR")}
          change={isReal ? `Garmin: ${realWearableTelemetry.garminEventsCount} • ROOK: ${realWearableTelemetry.rookEventsCount}` : "+31.2%"}
          positive={true}
          icon={Radio}
          subtext={isReal ? "Telemetria auditada no Cloudflare D1" : "Sincronizações automáticas"}
          periodBadge={isReal ? "Banco Oficial" : shortLabel}
        />
      </div>

      {isReal && (
        <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6 shadow-xl space-y-4">
          <div className="flex items-center justify-between flex-wrap gap-2 border-b border-zinc-800 pb-3">
            <div>
              <h4 className="font-bold text-sm text-white">Sessões Sincronizadas no Cloudflare D1 (`pending_workouts`)</h4>
              <p className="text-xs text-zinc-400">Treinos recebidos via webhook oficial Garmin Health API / ROOK Connect SDK</p>
            </div>
            <span className="text-xs font-mono text-lime-400 bg-lime-400/10 px-3 py-1 rounded-full border border-lime-400/20 font-bold">
              {realPendingWorkouts.length} sessão(ões) no D1
            </span>
          </div>

          {realPendingWorkouts.length === 0 ? (
            <div className="p-6 text-center bg-zinc-950/60 rounded-2xl border border-dashed border-zinc-800 space-y-2">
              <Activity className="size-8 text-zinc-600 mx-auto" />
              <h5 className="text-sm font-bold text-white">Nenhuma sessão na fila de treinos sincronizados</h5>
              <p className="text-xs text-zinc-400 max-w-md mx-auto">
                Assim que novos treinos chegarem via Garmin Cloud OAuth 2.0 ou ROOK Connect SDK, aparecerão auditados aqui.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-zinc-300 min-w-[640px]">
                <thead className="bg-zinc-950 text-zinc-400 uppercase font-bold text-[10px] tracking-wider border-b border-zinc-800">
                  <tr>
                    <th className="py-3 px-4">Data / Hora</th>
                    <th className="py-3 px-4">Modalidade</th>
                    <th className="py-3 px-4">Dispositivo</th>
                    <th className="py-3 px-4 text-right">Duração / FC</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4 text-right">Pontos</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800 font-medium">
                  {realPendingWorkouts.map((w) => (
                    <tr key={w.id} className="hover:bg-zinc-800/40 transition">
                      <td className="py-3 px-4 font-mono text-[11px] text-zinc-400">
                        {new Date(w.createdAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}
                      </td>
                      <td className="py-3 px-4 font-bold text-white">{w.sport}</td>
                      <td className="py-3 px-4 text-zinc-300">{w.device || "Sensor Conectado"}</td>
                      <td className="py-3 px-4 text-right font-mono text-zinc-300">
                        {w.durationMinutes} min{w.avgHr ? ` • ${w.avgHr} bpm` : ""}
                      </td>
                      <td className="py-3 px-4 text-center">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          w.status === "CLAIMED"
                            ? "bg-lime-400/15 text-lime-400 border-lime-400/30"
                            : w.status === "RECORDED_FREE"
                            ? "bg-purple-500/15 text-purple-300 border-purple-500/30"
                            : "bg-amber-500/15 text-amber-300 border-amber-500/30"
                        }`}>
                          {w.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-lime-400">
                        +{w.pointsToAward || 0} nfs
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <div className="bg-zinc-900 border border-zinc-800 rounded-3xl p-6 shadow-xl space-y-4">
        <h4 className="font-bold text-sm text-white">Arquitetura Oficial de Telemetria &amp; Evolução (Manifesto 3.0)</h4>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs text-zinc-300">
          <div className="bg-zinc-950 p-4 rounded-2xl border border-lime-500/30 space-y-2">
            <p className="font-bold text-lime-400">Em Produção (Ativo)</p>
            <p className="text-zinc-400">Conexão direta oficial com <b>Garmin Developer Program (Cloud OAuth 2.0 / Webhooks)</b> e <b>ROOK Connect SDK (Apple HealthKit &amp; Health Connect)</b> para validação antifraude de treinos.</p>
          </div>
          <div className="bg-zinc-950 p-4 rounded-2xl border border-purple-500/30 space-y-2">
            <p className="font-bold text-purple-300">Expansão de Serviços</p>
            <p className="text-zinc-400">Integração com assessorias esportivas credenciadas, academias parceiras e consultas especializadas da rede de saúde preventiva.</p>
          </div>
          <div className="bg-zinc-950 p-4 rounded-2xl border border-zinc-800 space-y-2">
            <p className="font-bold text-amber-400">Ecossistema B2B Longevidade</p>
            <p className="text-zinc-400">Parcerias corporativas B2B com desafios de constância e marketplace ampliado de serviços de medicina do estilo de vida (Fibios).</p>
          </div>
        </div>
      </div>
    </div>
  );
}
