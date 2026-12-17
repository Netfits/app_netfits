-- ==============================================================================
-- NETFITS CLOUDFLARE D1 RELATIONAL DATABASE SCHEMA (netfits-db)
-- Versão 1.0 - Em conformidade estrita com GEMINI.md e Manifesto Netfits 3.0
-- ==============================================================================

-- 1. TABELA DE USUÁRIOS
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE,
  cpf TEXT,
  fullName TEXT,
  phone TEXT,
  nfsBalance INTEGER NOT NULL DEFAULT 0,
  clubStatus TEXT NOT NULL DEFAULT 'inactive',
  clubPlanId TEXT,
  clubSubscriptionId TEXT,
  referralCode TEXT UNIQUE,
  referredBy TEXT,
  address TEXT,
  zipcode TEXT,
  street TEXT,
  number TEXT,
  neighborhood TEXT,
  city TEXT,
  state TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_users_cpf ON users(cpf);
CREATE INDEX IF NOT EXISTS idx_users_referralCode ON users(referralCode);

-- 2. TABELA DE TRANSAÇÕES (LEDGER CONTÁBIL DE PARTIDAS DOBRADAS)
CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  userName TEXT,
  amount INTEGER NOT NULL,
  description TEXT NOT NULL,
  category TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  orderRef TEXT,
  metadata TEXT,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transactions_userId ON transactions(userId);
CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_orderRef ON transactions(orderRef);

-- 3. TABELA DE QUIZZES & AÇÕES DO FEED (IDEMPOTÊNCIA CONTRA PONTUAÇÃO DUPLA)
CREATE TABLE IF NOT EXISTS quiz_completions (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  quizId TEXT NOT NULL,
  postTitle TEXT,
  pointsAwarded INTEGER NOT NULL DEFAULT 5,
  completedAt TEXT NOT NULL,
  metadata TEXT,
  UNIQUE(userId, quizId),
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_quiz_completions_user ON quiz_completions(userId);

-- 4. TABELA DE PEDIDOS DA LOJA ROCK ENCANTECH
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  orderRef TEXT UNIQUE NOT NULL,
  type TEXT DEFAULT 'ORDER',
  status TEXT NOT NULL,
  paymentStatus TEXT NOT NULL,
  storeId TEXT,
  customerId TEXT,
  customerCpf TEXT,
  customerEmail TEXT,
  customerName TEXT,
  totalBrl REAL DEFAULT 0,
  finalPrice REAL DEFAULT 0,
  pointsDiscountBrl REAL DEFAULT 0,
  pointsRedeemed INTEGER DEFAULT 0,
  cashbackNfs INTEGER DEFAULT 0,
  rawPayload TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_orderRef ON orders(orderRef);
CREATE INDEX IF NOT EXISTS idx_orders_customerEmail ON orders(customerEmail);

-- 5. TABELA DE TREINOS PENDENTES DE VALIDAÇÃO (CLUBE NETFITS / GARMIN / WEARABLES)
CREATE TABLE IF NOT EXISTS pending_workouts (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  garminActivityId TEXT UNIQUE,
  sport TEXT NOT NULL,
  durationMinutes INTEGER NOT NULL,
  calories INTEGER DEFAULT 0,
  avgHr INTEGER,
  maxHr INTEGER,
  distanceMeters REAL,
  device TEXT,
  hasSensors INTEGER DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'PENDING_CLAIM',
  pointsToAward INTEGER NOT NULL DEFAULT 20,
  createdAt TEXT NOT NULL,
  claimedAt TEXT,
  rawPayload TEXT,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_pending_workouts_user ON pending_workouts(userId, status);

-- 6. TABELA DE PARÂMETROS OPERACIONAIS E GOVERNANÇA
CREATE TABLE IF NOT EXISTS operational_params (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

-- 7. TABELA DE SELOS & CONQUISTAS DO USUÁRIO (BADGES PERSISTIDOS NA NUVEM - SSOT D1)
CREATE TABLE IF NOT EXISTS user_badges (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  badgeId TEXT NOT NULL,
  unlockedAt TEXT NOT NULL,
  rewardNfs INTEGER NOT NULL DEFAULT 0,
  metadata TEXT,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(userId, badgeId)
);

CREATE INDEX IF NOT EXISTS idx_user_badges_user ON user_badges(userId);

-- 8. TABELA DE LEITURAS E VÍDEOS DE CONTEÚDO AUDITADOS (FEED READ RECEIPTS - SSOT D1)
CREATE TABLE IF NOT EXISTS feed_read_receipts (
  id TEXT PRIMARY KEY,
  userId TEXT NOT NULL,
  postId TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'read',
  dwellTimeSeconds INTEGER NOT NULL DEFAULT 0,
  completedAt TEXT NOT NULL,
  FOREIGN KEY (userId) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE(userId, postId, action)
);

CREATE INDEX IF NOT EXISTS idx_feed_read_receipts_user ON feed_read_receipts(userId);

-- 9. TABELA DE AUDITORIA E INGESTÃO DE WEBHOOKS ROOK CONNECT (PHYSICAL / SLEEP / BODY)
CREATE TABLE IF NOT EXISTS rook_webhook_events (
  id TEXT PRIMARY KEY,
  receivedAt TEXT NOT NULL,
  rookUserId TEXT,
  resolvedUserId TEXT,
  clientUuid TEXT,
  dataStructure TEXT NOT NULL,
  pillar TEXT NOT NULL,
  dataSource TEXT,
  documentVersion TEXT,
  isTest INTEGER NOT NULL DEFAULT 0,
  hmacStatus TEXT NOT NULL DEFAULT 'missing',
  summaryJson TEXT,
  rawPayload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rook_events_received ON rook_webhook_events(receivedAt DESC);
CREATE INDEX IF NOT EXISTS idx_rook_events_user ON rook_webhook_events(rookUserId, resolvedUserId);
CREATE INDEX IF NOT EXISTS idx_rook_events_pillar ON rook_webhook_events(pillar);

-- 10. TABELA DE AUDITORIA E INGESTÃO DE WEBHOOKS GARMIN CONNECT (PUSH / PING / PULL)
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

-- 11. TABELA DE AUDITORIA E IDEMPOTÊNCIA DE E-MAILS TRANSACIONAIS DE PEDIDOS (SSOT D1)
CREATE TABLE IF NOT EXISTS order_email_logs (
  id TEXT PRIMARY KEY,
  orderRef TEXT NOT NULL,
  emailType TEXT NOT NULL,
  recipient TEXT NOT NULL,
  resendId TEXT,
  status TEXT NOT NULL DEFAULT 'SENDING',
  errorMessage TEXT,
  sentAt TEXT NOT NULL,
  UNIQUE(orderRef, emailType)
);

CREATE INDEX IF NOT EXISTS idx_order_email_logs_order ON order_email_logs(orderRef);

-- ==============================================================================
-- 12. BLINDAGEM ESTRUTURAL ANTI-CASCADE & IMUTABILIDADE DO LEDGER (LL-012 / LL-013 / LL-018)
-- ==============================================================================
-- Bloqueia diretamente no motor SQLite/D1 qualquer DELETE ou INSERT OR REPLACE em users
-- ou transactions — inclusive se disparado por deploys legados, staging ou preview URLs.
CREATE TRIGGER IF NOT EXISTS guard_users_no_delete_ll012
BEFORE DELETE ON users
BEGIN
  SELECT RAISE(ABORT, 'VETO LL-012/LL-018: DELETE ou INSERT OR REPLACE em users e proibido no D1. Use INSERT ... ON CONFLICT(id) DO UPDATE.');
END;

CREATE TRIGGER IF NOT EXISTS guard_transactions_immutable_no_delete_ll018
BEFORE DELETE ON transactions
BEGIN
  SELECT RAISE(ABORT, 'VETO LL-018: O livro-razao (transactions) e imutavel (append-only). Proibido DELETE ou INSERT OR REPLACE; registre transacao de estorno.');
END;




