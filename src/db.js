/**
 * Postgres 18 + pgvector. In the c0mpute app the database runs in the same
 * container with PGDATA under /data, which c0mpute snapshots (encrypted, every
 * snapshot_secs) to standby holders and restores on failover; Postgres treats a
 * paused-container copy like a crash and replays its WAL. DATABASE_URL may point
 * at any other Postgres (a c0mpute db, for one).
 */
import pg from 'pg';

// Word balances are bigint; they stay far below 2^53, so return them as numbers, not strings.
pg.types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

const url = process.env.DATABASE_URL || 'postgres://ghost@127.0.0.1:5432/ghost';
export const pool = new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL || 8), idleTimeoutMillis: 30_000 });
pool.on('error', (e) => console.error('pg pool error:', e.message));

export const q = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
export const all = async (text, params) => (await pool.query(text, params)).rows;

export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export const SCHEMA = `
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS accounts (
  id text PRIMARY KEY,
  name text NOT NULL DEFAULT '',
  coinpay_sub text UNIQUE,
  words bigint NOT NULL DEFAULT 0,
  signup_ip text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS account_keys (
  key_hash text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  label text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used timestamptz
);
CREATE INDEX IF NOT EXISTS account_keys_acct ON account_keys(account_id);

-- Every change to a balance, with a reason and a reference that is unique per reason,
-- so a webhook delivered twice or a refund retried never counts twice.
CREATE TABLE IF NOT EXISTS ledger (
  id bigserial PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  delta bigint NOT NULL,
  reason text NOT NULL,
  ref text NOT NULL,
  note text NOT NULL DEFAULT '',
  at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (reason, ref)
);
CREATE INDEX IF NOT EXISTS ledger_acct ON ledger(account_id, at DESC);

CREATE TABLE IF NOT EXISTS topups (
  session_id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  pack text NOT NULL,
  cents integer NOT NULL,
  words bigint NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz
);

CREATE TABLE IF NOT EXISTS brands (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name text NOT NULL,
  url text NOT NULL DEFAULT '',
  about text NOT NULL DEFAULT '',
  audience text NOT NULL DEFAULT '',
  voice text NOT NULL DEFAULT '',
  offers text NOT NULL DEFAULT '',
  mention text NOT NULL DEFAULT 'light',
  links jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS brands_acct ON brands(account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS articles (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  brand_id text REFERENCES brands(id) ON DELETE SET NULL,
  keyword text NOT NULL,
  settings jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'queued',
  step text NOT NULL DEFAULT '',
  progress smallint NOT NULL DEFAULT 0,
  error text,
  title text NOT NULL DEFAULT '',
  slug text NOT NULL DEFAULT '',
  meta_description text NOT NULL DEFAULT '',
  outline jsonb,
  research jsonb,
  markdown text NOT NULL DEFAULT '',
  words integer NOT NULL DEFAULT 0,
  charged bigint NOT NULL DEFAULT 0,
  seo jsonb,
  model text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS articles_acct ON articles(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS articles_title_trgm ON articles USING gin ((title || ' ' || keyword) gin_trgm_ops);

CREATE TABLE IF NOT EXISTS integrations (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL,
  name text NOT NULL,
  target text NOT NULL DEFAULT '',
  secret_enc text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS publications (
  id text PRIMARY KEY,
  article_id text NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  integration_id text REFERENCES integrations(id) ON DELETE SET NULL,
  status text NOT NULL,
  remote_url text NOT NULL DEFAULT '',
  error text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS publications_article ON publications(article_id, at DESC);

CREATE TABLE IF NOT EXISTS article_images (
  id text PRIMARY KEY,
  article_id text NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  role text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  heading text,
  prompt text NOT NULL,
  alt text NOT NULL DEFAULT '',
  size text NOT NULL DEFAULT 'landscape',
  state text NOT NULL,
  current boolean NOT NULL DEFAULT true,
  job_id text,
  provider text,
  mime text,
  bytes bytea,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS article_images_article ON article_images(article_id, position);

CREATE TABLE IF NOT EXISTS kv (
  k text PRIMARY KEY,
  v text NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_pending (
  state text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  provider text NOT NULL,
  verifier text NOT NULL,
  client_id text NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  kind text NOT NULL,
  state text NOT NULL DEFAULT 'working',
  input jsonb NOT NULL DEFAULT '{}',
  result jsonb,
  error text,
  charged bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS jobs_acct ON jobs(account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chats (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  title text NOT NULL DEFAULT 'New chat',
  messages jsonb NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chats_acct ON chats(account_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS device_logins (
  device_hash text PRIMARY KEY,
  user_code text NOT NULL UNIQUE,
  label text NOT NULL DEFAULT '',
  key_plain text,
  account_id text,
  expires_at timestamptz NOT NULL,
  last_poll timestamptz
);

CREATE TABLE IF NOT EXISTS link_intents (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS search_cache (
  query text PRIMARY KEY,
  body jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);
`;

export async function migrate({ attempts = 60 } = {}) {
  for (let i = 1; ; i++) {
    try {
      await pool.query(SCHEMA);
      return;
    } catch (e) {
      if (i >= attempts) throw e;
      if (i === 1 || i % 10 === 0) console.error(`migrate attempt ${i}: ${e.message}`);
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}
