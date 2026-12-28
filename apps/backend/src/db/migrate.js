const pool = require('./pool');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id          TEXT PRIMARY KEY,
  name        TEXT        NOT NULL,
  sku         TEXT UNIQUE NOT NULL,
  category    TEXT        NOT NULL,
  price       NUMERIC(8,2) NOT NULL,
  barcode     TEXT,
  organic     BOOLEAN     DEFAULT false,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS inventory (
  id           TEXT PRIMARY KEY,
  product_id   TEXT REFERENCES products(id) ON DELETE CASCADE,
  quantity     INTEGER      NOT NULL DEFAULT 0,
  min_quantity INTEGER      NOT NULL DEFAULT 0,
  location     TEXT         NOT NULL,
  expiry_date  TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ  DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS orders (
  id         TEXT PRIMARY KEY,
  total      NUMERIC(8,2) NOT NULL,
  status     TEXT         NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ  DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS order_items (
  id           SERIAL PRIMARY KEY,
  order_id     TEXT REFERENCES orders(id) ON DELETE CASCADE,
  inventory_id TEXT,
  product_id   TEXT REFERENCES products(id),
  quantity     INTEGER      NOT NULL,
  unit_price   NUMERIC(8,2),
  line_total   NUMERIC(8,2)
);

CREATE INDEX IF NOT EXISTS idx_inventory_product ON inventory(product_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_orders_created    ON orders(created_at DESC);

-- ── Bookkeeping ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS expense_categories (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  account_code TEXT NOT NULL,
  tax_deductible BOOLEAN DEFAULT true,
  itc_eligible   BOOLEAN DEFAULT true  -- input tax credit eligible
);

CREATE TABLE IF NOT EXISTS expenses (
  id           TEXT PRIMARY KEY,
  category_id  TEXT REFERENCES expense_categories(id),
  description  TEXT NOT NULL,
  amount       NUMERIC(8,2) NOT NULL,
  tps_paid     NUMERIC(8,2) DEFAULT 0,   -- GST paid on this expense (ITC)
  tvq_paid     NUMERIC(8,2) DEFAULT 0,   -- QST paid on this expense (ITR)
  vendor       TEXT,
  reference    TEXT,                      -- invoice # or cheque #
  date         DATE NOT NULL,
  source       TEXT DEFAULT 'manual',     -- manual | bank_feed | invoice
  created_at   TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tax_periods (
  id           TEXT PRIMARY KEY,
  period_start DATE NOT NULL,
  period_end   DATE NOT NULL,
  filing_due   DATE NOT NULL,
  status       TEXT DEFAULT 'open',       -- open | filed | paid
  tps_collected  NUMERIC(10,2) DEFAULT 0,
  tvq_collected  NUMERIC(10,2) DEFAULT 0,
  tps_itc        NUMERIC(10,2) DEFAULT 0, -- input tax credits
  tvq_itr        NUMERIC(10,2) DEFAULT 0, -- input tax refunds
  tps_net        NUMERIC(10,2) DEFAULT 0,
  tvq_net        NUMERIC(10,2) DEFAULT 0,
  filed_at     TIMESTAMPTZ,
  notes        TEXT
);

CREATE INDEX IF NOT EXISTS idx_expenses_date     ON expenses(date DESC);
CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses(category_id);

-- ── App settings (runtime config, overrides env vars) ────────────────────────

CREATE TABLE IF NOT EXISTS app_settings (
  key        TEXT PRIMARY KEY,
  value      TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- ── Multi-tenancy ─────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS tenants (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  plan       TEXT NOT NULL DEFAULT 'starter',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email         TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin',
  created_at    TIMESTAMPTZ DEFAULT NOW()
);

-- Add tenant_id to all data tables (nullable first for safe migration)
ALTER TABLE products          ADD COLUMN IF NOT EXISTS tenant_id TEXT REFERENCES tenants(id);
ALTER TABLE inventory         ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE orders            ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE order_items       ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE expenses          ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE expense_categories ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE tax_periods        ADD COLUMN IF NOT EXISTS tenant_id TEXT;
ALTER TABLE app_settings       ADD COLUMN IF NOT EXISTS tenant_id TEXT;

-- Seed default tenant for existing data (idempotent)
INSERT INTO tenants (id, name) VALUES ('tenant_default', 'KaleMart24')
ON CONFLICT (id) DO NOTHING;

-- Backfill existing rows
UPDATE products           SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE inventory          SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE orders             SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE order_items        SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE expenses           SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE expense_categories SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE tax_periods         SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;
UPDATE app_settings        SET tenant_id = 'tenant_default' WHERE tenant_id IS NULL;

-- Set NOT NULL (safe after backfill)
DO $$ BEGIN ALTER TABLE products          ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE inventory         ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE orders            ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE order_items       ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE expenses          ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE expense_categories ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE tax_periods        ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE app_settings       ALTER COLUMN tenant_id SET NOT NULL; EXCEPTION WHEN others THEN NULL; END $$;

-- Migrate app_settings primary key from (key) to (tenant_id, key)
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'app_settings'::regclass AND contype = 'p' AND array_length(conkey, 1) = 2
  ) THEN
    ALTER TABLE app_settings DROP CONSTRAINT IF EXISTS app_settings_pkey;
    ALTER TABLE app_settings ADD PRIMARY KEY (tenant_id, key);
  END IF;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS idx_products_tenant    ON products(tenant_id);
CREATE INDEX IF NOT EXISTS idx_inventory_tenant   ON inventory(tenant_id);
CREATE INDEX IF NOT EXISTS idx_orders_tenant      ON orders(tenant_id);
CREATE INDEX IF NOT EXISTS idx_expenses_tenant    ON expenses(tenant_id);
CREATE INDEX IF NOT EXISTS idx_tax_periods_tenant ON tax_periods(tenant_id);
CREATE INDEX IF NOT EXISTS idx_app_settings_tenant ON app_settings(tenant_id);
CREATE INDEX IF NOT EXISTS idx_expense_cats_tenant ON expense_categories(tenant_id);

-- Non-superuser app role so RLS is enforced (superusers bypass RLS even with FORCE)
DO $$ BEGIN
  CREATE ROLE kalemart_app WITH NOLOGIN NOSUPERUSER NOBYPASSRLS;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

GRANT USAGE ON SCHEMA public TO kalemart_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO kalemart_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kalemart_app;

-- Enable Row Level Security
ALTER TABLE products           ENABLE ROW LEVEL SECURITY;
ALTER TABLE inventory          ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders             ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items        ENABLE ROW LEVEL SECURITY;
ALTER TABLE expenses           ENABLE ROW LEVEL SECURITY;
ALTER TABLE expense_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE tax_periods        ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_settings       ENABLE ROW LEVEL SECURITY;

-- FORCE applies RLS even to the table owner
ALTER TABLE products           FORCE ROW LEVEL SECURITY;
ALTER TABLE inventory          FORCE ROW LEVEL SECURITY;
ALTER TABLE orders             FORCE ROW LEVEL SECURITY;
ALTER TABLE order_items        FORCE ROW LEVEL SECURITY;
ALTER TABLE expenses           FORCE ROW LEVEL SECURITY;
ALTER TABLE expense_categories FORCE ROW LEVEL SECURITY;
ALTER TABLE tax_periods        FORCE ROW LEVEL SECURITY;
ALTER TABLE app_settings       FORCE ROW LEVEL SECURITY;

-- RLS policies: no tenant context → zero rows (safe by default)
DROP POLICY IF EXISTS tenant_isolation ON products;
DROP POLICY IF EXISTS tenant_isolation ON inventory;
DROP POLICY IF EXISTS tenant_isolation ON orders;
DROP POLICY IF EXISTS tenant_isolation ON order_items;
DROP POLICY IF EXISTS tenant_isolation ON expenses;
DROP POLICY IF EXISTS tenant_isolation ON expense_categories;
DROP POLICY IF EXISTS tenant_isolation ON tax_periods;
DROP POLICY IF EXISTS tenant_isolation ON app_settings;

CREATE POLICY tenant_isolation ON products
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON inventory
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON orders
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON order_items
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON expenses
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON expense_categories
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON tax_periods
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
CREATE POLICY tenant_isolation ON app_settings
  USING (tenant_id = current_setting('app.current_tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));

-- ── Suppliers & purchasing ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS suppliers (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  category         TEXT,
  stage            TEXT NOT NULL DEFAULT 'onboarding', -- onboarding | active | on_hold | inactive
  waiting_on       TEXT NOT NULL DEFAULT 'me',         -- me | supplier | none
  next_step        TEXT,
  order_method     TEXT NOT NULL DEFAULT 'email',      -- email | portal | phone | none
  order_email      TEXT,
  order_cc         TEXT,
  portal_url       TEXT,
  phone            TEXT,
  contacts         JSONB NOT NULL DEFAULT '[]',        -- [{name, role, email, phone}]
  min_order_amount NUMERIC(10,2),
  min_order_unit   TEXT,                               -- CAD | cases | units
  min_order_note   TEXT,
  lead_days        INTEGER,                            -- business days from order to delivery
  cutoff_time      TEXT,                               -- HH:MM local, orders after this count as next day
  delivery_weekdays INTEGER[],                         -- 0=Sun … 6=Sat; empty = any business day
  order_note       TEXT,
  payment_terms    TEXT,
  accepts_card     BOOLEAN,
  account_number   TEXT,
  gst_number       TEXT,
  qst_number       TEXT,
  via_supplier_id  TEXT REFERENCES suppliers(id) ON DELETE SET NULL, -- bought through a distributor
  forms            JSONB NOT NULL DEFAULT '{}',        -- {new_account, credit, pad, void_cheque}: todo|sent|done|n/a
  notes            TEXT,
  sort_order       INTEGER NOT NULL DEFAULT 999,
  created_at       TIMESTAMPTZ DEFAULT NOW(),
  updated_at       TIMESTAMPTZ DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_suppliers_tenant_name ON suppliers(tenant_id, lower(name));

CREATE TABLE IF NOT EXISTS supplier_log (
  id          SERIAL PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  text        TEXT NOT NULL,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_supplier_log_supplier ON supplier_log(supplier_id, created_at DESC);

-- Supplier–item catalog: who sells each product, in what case pack, at what cost
CREATE TABLE IF NOT EXISTS product_suppliers (
  tenant_id    TEXT NOT NULL,
  product_id   TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  supplier_id  TEXT NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  supplier_sku TEXT,
  case_pack    INTEGER NOT NULL DEFAULT 1,
  case_cost    NUMERIC(10,2),
  is_primary   BOOLEAN NOT NULL DEFAULT true,
  updated_at   TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (product_id, supplier_id)
);
CREATE INDEX IF NOT EXISTS idx_product_suppliers_supplier ON product_suppliers(supplier_id);

CREATE TABLE IF NOT EXISTS purchase_orders (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  po_number     TEXT NOT NULL,
  supplier_id   TEXT NOT NULL REFERENCES suppliers(id),
  status        TEXT NOT NULL DEFAULT 'draft', -- draft | sent | to_place | received | closed | cancelled
  expected_date DATE,
  sent_at       TIMESTAMPTZ,
  sent_via      TEXT,                          -- email | portal | phone | log
  sent_to       TEXT,
  message_id    TEXT,
  note          TEXT,
  received_at   TIMESTAMPTZ,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tenant_id, po_number)
);
CREATE INDEX IF NOT EXISTS idx_purchase_orders_supplier ON purchase_orders(supplier_id, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id            SERIAL PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  po_id         TEXT NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  product_id    TEXT REFERENCES products(id) ON DELETE SET NULL,
  supplier_sku  TEXT,
  description   TEXT NOT NULL,
  qty           INTEGER NOT NULL,              -- in cases
  case_pack     INTEGER NOT NULL DEFAULT 1,
  unit_cost     NUMERIC(10,2) NOT NULL DEFAULT 0, -- per case
  received_qty  INTEGER,
  damaged_qty   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_po_lines_po ON purchase_order_lines(po_id);

CREATE TABLE IF NOT EXISTS supplier_invoices (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  supplier_id  TEXT NOT NULL REFERENCES suppliers(id),
  po_id        TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
  invoice_no   TEXT NOT NULL,
  invoice_date DATE NOT NULL,
  subtotal     NUMERIC(10,2) NOT NULL,
  gst          NUMERIC(10,2) NOT NULL DEFAULT 0,
  qst          NUMERIC(10,2) NOT NULL DEFAULT 0,
  due_date     DATE,
  status       TEXT NOT NULL DEFAULT 'to_check', -- to_check | matched | disputed | paid
  note         TEXT,
  created_at   TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tenant_id, supplier_id, invoice_no)
);

CREATE TABLE IF NOT EXISTS supplier_claims (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  supplier_id TEXT NOT NULL REFERENCES suppliers(id),
  po_id       TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
  type        TEXT NOT NULL,
  amount      NUMERIC(10,2),
  status      TEXT NOT NULL DEFAULT 'open', -- open | sent | credited | closed
  description TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW()
);

-- ── Purchasing automation ─────────────────────────────────────────────────────

ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS order_weekdays INTEGER[];          -- days the app drafts an order (0=Sun)
ALTER TABLE suppliers ADD COLUMN IF NOT EXISTS auto_send BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS auto_drafted      BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS draft_expires_at  TIMESTAMPTZ;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS confirmation      TEXT;        -- pending | confirmed | needs_attention
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS confirmation_note TEXT;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS last_reply_at     TIMESTAMPTZ;
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS followup_sent_at  TIMESTAMPTZ;

ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS source            TEXT NOT NULL DEFAULT 'manual'; -- manual | email
ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS source_message_id TEXT;
ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS pdf_name          TEXT;
ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS pdf               BYTEA;
ALTER TABLE supplier_invoices ADD COLUMN IF NOT EXISTS extracted         JSONB;

-- Every supplier email the mailbox sync looked at, so nothing is processed twice
CREATE TABLE IF NOT EXISTS mail_messages (
  id          SERIAL PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  message_id  TEXT NOT NULL,
  supplier_id TEXT REFERENCES suppliers(id) ON DELETE SET NULL,
  po_id       TEXT REFERENCES purchase_orders(id) ON DELETE SET NULL,
  invoice_id  TEXT REFERENCES supplier_invoices(id) ON DELETE SET NULL,
  from_addr   TEXT,
  subject     TEXT,
  received_at TIMESTAMPTZ,
  kind        TEXT NOT NULL,              -- order_reply | invoice | ignored | error
  summary     TEXT,
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tenant_id, message_id)
);
ALTER TABLE mail_messages ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 1; -- retries after errors

-- One-tap "Approve all" links emailed with the morning draft summary
CREATE TABLE IF NOT EXISTS approval_requests (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  po_ids     TEXT[] NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- The store's Gmail, connected with "Sign in with Google" (refresh token encrypted at rest)
CREATE TABLE IF NOT EXISTS mail_accounts (
  tenant_id         TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  email             TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'connected', -- connected | reconnect
  last_error        TEXT,
  connected_at      TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS mail_thread_id TEXT; -- Gmail thread of the order email

GRANT SELECT, INSERT, UPDATE, DELETE ON suppliers, supplier_log, product_suppliers, purchase_orders,
  purchase_order_lines, supplier_invoices, supplier_claims, mail_messages, approval_requests, mail_accounts TO kalemart_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kalemart_app;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['suppliers','supplier_log','product_suppliers','purchase_orders',
                           'purchase_order_lines','supplier_invoices','supplier_claims',
                           'mail_messages','approval_requests','mail_accounts'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format($p$CREATE POLICY tenant_isolation ON %I
      USING (tenant_id = current_setting('app.current_tenant_id', true))
      WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true))$p$, t);
  END LOOP;
END $$;
`;

async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7438291650)');
    await client.query(SCHEMA);
    console.log(JSON.stringify({ event: 'db_migrate', status: 'ok' }));
  } finally {
    await client.query('SELECT pg_advisory_unlock(7438291650)').catch(() => {});
    client.release();
  }
}

module.exports = { migrate };
