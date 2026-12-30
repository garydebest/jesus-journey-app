// Movement facilitators, training and monthly payouts. Created in ensureBootstrapped (server/storage.ts).
// Bank details are never stored here: Gary keeps each payee in Wise, and only Wise's reference number is saved.
const TABLES = ["movement_facilitators", "movement_trainings", "payout_orientations", "payout_payees", "payout_batches", "payout_invoices", "payout_items", "payout_emails", "payout_referrals", "weekly_done"];
export const payoutTablesSql = `
CREATE TABLE IF NOT EXISTS movement_facilitators (
  admin_id TEXT NOT NULL, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE,
  trained_at TIMESTAMPTZ NOT NULL DEFAULT now(), confidentiality_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (admin_id, movement_id)
);
CREATE TABLE IF NOT EXISTS movement_trainings (
  id TEXT PRIMARY KEY, movement_id TEXT NOT NULL REFERENCES movements(id) ON DELETE CASCADE, people INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, checkout_session_id TEXT UNIQUE, paid_at TIMESTAMPTZ, held_on TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payout_orientations (
  wave_id TEXT PRIMARY KEY REFERENCES survey_waves(id) ON DELETE CASCADE, admin_id TEXT
);
CREATE TABLE IF NOT EXISTS payout_payees (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('facilitator', 'movement')), ref_id TEXT NOT NULL,
  gst_number TEXT, wise_recipient_id TEXT, wise_recipient_label TEXT, wise_currency TEXT, UNIQUE (kind, ref_id)
);
CREATE TABLE IF NOT EXISTS payout_batches (
  id TEXT PRIMARY KEY, wise_id TEXT, status TEXT NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'ready')), created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payout_invoices (
  id TEXT PRIMARY KEY, payee_id TEXT NOT NULL REFERENCES payout_payees(id), month TEXT NOT NULL, number TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'batched', 'paid')), payee_name TEXT NOT NULL, currency TEXT NOT NULL,
  gst_number TEXT, gst_cents INTEGER NOT NULL DEFAULT 0, confirmed_at TIMESTAMPTZ, batch_id TEXT REFERENCES payout_batches(id),
  attempt INTEGER NOT NULL DEFAULT 1, wise_transfer_id TEXT, paid_at TIMESTAMPTZ, paid_method TEXT, paid_cad_cents INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (payee_id, month)
);
CREATE TABLE IF NOT EXISTS payout_items (
  wave_id TEXT PRIMARY KEY, payee_id TEXT NOT NULL REFERENCES payout_payees(id), admin_id TEXT NOT NULL, church_name TEXT NOT NULL,
  amount_cents INTEGER NOT NULL, currency TEXT NOT NULL, earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  held_reason TEXT, removed_at TIMESTAMPTZ, invoice_id TEXT REFERENCES payout_invoices(id)
);
CREATE TABLE IF NOT EXISTS payout_emails (
  idempotency_key TEXT PRIMARY KEY, recipient TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS payout_referrals (
  church_id TEXT PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE, admin_id TEXT NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS weekly_done (
  item_key TEXT PRIMARY KEY, church_id TEXT REFERENCES churches(id) ON DELETE CASCADE, admin_id TEXT, done_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payout_items_invoice_idx ON payout_items (invoice_id);
${TABLES.map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;`).join("\n")}
`;
