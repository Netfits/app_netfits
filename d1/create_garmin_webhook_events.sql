-- ==============================================================================
-- NETFITS D1 MIGRATION: TABELA DE LOG & AUDITORIA DE WEBHOOKS GARMIN CONNECT
-- Estritamente aditiva e não-destrutiva (LL-012 / GEMINI.md)
-- ==============================================================================

CREATE TABLE IF NOT EXISTS garmin_webhook_events (
  id TEXT PRIMARY KEY,
  receivedAt TEXT NOT NULL,
  eventType TEXT NOT NULL,
  garminUserId TEXT,
  resolvedUserId TEXT,
  activitiesCount INTEGER NOT NULL DEFAULT 0,
  summaryJson TEXT,
  rawPayload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_garmin_events_received ON garmin_webhook_events(receivedAt DESC);
CREATE INDEX IF NOT EXISTS idx_garmin_events_user ON garmin_webhook_events(garminUserId, resolvedUserId);
