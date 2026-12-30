// Movement tables. Created with the other tables in ensureBootstrapped (server/storage.ts).
// `running_total` holds counts only (see report-engine/movement_total.py). It is never
// sent to a browser and is cleared once the cycle's report is saved or its setup fee refunded.
const TABLES = ["movements", "movement_cycles", "movement_churches", "movement_surveys", "movement_sessions", "movement_tokens", "movement_emails"];
export const movementTablesSql = `
CREATE TABLE IF NOT EXISTS movements (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, country TEXT NOT NULL, region TEXT NOT NULL, currency TEXT NOT NULL,
  leader_name TEXT NOT NULL, leader_email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  expected_churches INTEGER NOT NULL, code TEXT UNIQUE, facilitator_id TEXT, stripe_customer_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS movement_cycles (
  id TEXT PRIMARY KEY, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, number INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_payment', starts_on TEXT NOT NULL, ends_on TEXT NOT NULL, extended BOOLEAN NOT NULL DEFAULT false,
  setup_cents INTEGER NOT NULL, currency TEXT NOT NULL, checkout_session_id TEXT, paid_at TIMESTAMPTZ, payment_method TEXT,
  running_total JSONB, finished_count INTEGER NOT NULL DEFAULT 0, respondent_total INTEGER NOT NULL DEFAULT 0, church_count INTEGER, balance_cents INTEGER, invoice_id TEXT, invoice_url TEXT, balance_paid_at TIMESTAMPTZ,
  report_path TEXT, review_path TEXT, facilitator_path TEXT, themes_path TEXT,
  ended_at TIMESTAMPTZ, released_at TIMESTAMPTZ, debrief_booked_at TEXT, debrief_completed_at TIMESTAMPTZ,
  refund_id TEXT, refunded_cents INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (movement_id, number)
);
CREATE TABLE IF NOT EXISTS movement_churches (
  church_id TEXT PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
  movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, status TEXT NOT NULL,
  confirm_hash TEXT UNIQUE, confirm_expires_at TIMESTAMPTZ, connected_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS movement_surveys (
  wave_id TEXT PRIMARY KEY REFERENCES survey_waves(id) ON DELETE CASCADE,
  church_id TEXT NOT NULL REFERENCES churches(id) ON DELETE CASCADE, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  cycle_id TEXT REFERENCES movement_cycles(id) ON DELETE CASCADE, respondent_count INTEGER, added_at TIMESTAMPTZ,
  UNIQUE (cycle_id, church_id)
);
CREATE TABLE IF NOT EXISTS movement_sessions (
  token_hash TEXT PRIMARY KEY, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS movement_tokens (
  token_hash TEXT PRIMARY KEY, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS movement_emails (
  idempotency_key TEXT PRIMARY KEY, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS movement_churches_movement_idx ON movement_churches (movement_id);
CREATE INDEX IF NOT EXISTS movement_surveys_movement_idx ON movement_surveys (movement_id);
${TABLES.map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join("\n")}
`;
