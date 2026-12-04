import { readFileSync } from "node:fs";
import { Pool } from "pg";
import { createLogger } from "./logger.js";

const SUPABASE_CA_PEM = readFileSync(
  new URL("../certs/supabase-prod-ca-2021.pem", import.meta.url),
  "utf8",
);
const logger = createLogger();

export class DatabaseNotConfiguredError extends Error {
  constructor() {
    super(
      "Postgres is not configured. Set DATABASE_URL or one of the Vercel Postgres connection variables.",
    );
    this.name = "DatabaseNotConfiguredError";
  }
}

// Arbitrary 64-bit constant used as a Postgres advisory-lock key. Cold starts
// across multiple instances will serialize on this lock so concurrent DDL
// (during a deploy) can't deadlock on AccessExclusiveLock contention.
const SCHEMA_LOCK_KEY = 7283749274n;
const APPLICATION_TABLE_NAMES = Object.freeze([
  "users",
  "sessions",
  "password_reset_tokens",
  "bug_reports",
  "admin_audit_log",
]);
const SAFE_IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

const globalStore = globalThis.__bugReporterDbStore ?? {
  pool: null,
  connectionUrl: "",
  schemaReady: null,
};

globalThis.__bugReporterDbStore = globalStore;

export function getPool(config) {
  const connectionUrl = config.database.url;

  if (!connectionUrl) {
    throw new DatabaseNotConfiguredError();
  }

  if (!globalStore.pool || globalStore.connectionUrl !== connectionUrl) {
    globalStore.connectionUrl = connectionUrl;
    globalStore.schemaReady = null;
    const options = createPoolOptions(connectionUrl, config.database);
    globalStore.pool = new Pool(options);
    if (options.ssl?.rejectUnauthorized === false) {
      logger.warn(
        "Postgres TLS certificate verification is disabled by DATABASE_SSL_REJECT_UNAUTHORIZED=false. Use this emergency opt-out only temporarily.",
      );
    }
  }

  return globalStore.pool;
}

export function createPoolOptions(connectionUrl, databaseConfig = {}) {
  if (!shouldUseSsl(connectionUrl)) {
    return {
      connectionString: connectionUrl,
      max: 5,
    };
  }

  const ssl = {
    rejectUnauthorized: databaseConfig.sslRejectUnauthorized !== false,
  };

  if (databaseConfig.sslCa) {
    ssl.ca = databaseConfig.sslCa;
  } else if (isSupabaseHost(connectionUrl)) {
    ssl.ca = SUPABASE_CA_PEM;
  }

  return {
    connectionString: normalizeConnectionUrl(connectionUrl),
    max: 5,
    ssl,
  };
}

export async function ensureDatabase(config) {
  const pool = getPool(config);

  if (!globalStore.schemaReady) {
    // If schema init fails (transient DB error during cold start, ALTER
    // contention during a deploy, etc.) we MUST clear the cached promise so
    // the next request can retry. Otherwise every subsequent call would await
    // the same rejected promise and 500 forever.
    const inflight = initializeSchema(pool).catch((error) => {
      if (globalStore.schemaReady === inflight) {
        globalStore.schemaReady = null;
      }
      throw error;
    });
    globalStore.schemaReady = inflight;
  }

  await globalStore.schemaReady;
  return pool;
}

export async function query(config, text, values = []) {
  const pool = await ensureDatabase(config);
  return pool.query(text, values);
}

export async function withTransaction(config, work) {
  const pool = await ensureDatabase(config);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      if (error instanceof Error) {
        error.rollbackError = rollbackError;
      }
    }

    throw error;
  } finally {
    client.release();
  }
}

export async function cleanupExpiredSessions(config) {
  const result = await query(
    config,
    `
      DELETE FROM sessions
      WHERE expires_at < NOW()
    `,
  );
  return { deleted: result.rowCount ?? 0 };
}

export async function cleanupUsedResetTokens(config, { olderThanMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  const result = await query(
    config,
    `
      DELETE FROM password_reset_tokens
      WHERE expires_at < NOW()
         OR (used_at IS NOT NULL AND used_at < NOW() - ($1 || ' milliseconds')::interval)
    `,
    [String(olderThanMs)],
  );
  return { deleted: result.rowCount ?? 0 };
}

async function initializeSchema(pool) {
  const client = await pool.connect();

  try {
    // Serialize DDL across concurrent processes (e.g. multiple Vercel cold
    // starts during a deploy). The lock auto-releases when the session ends,
    // but we release explicitly in the success path so the connection is
    // reusable from the pool.
    await client.query("SELECT pg_advisory_lock($1)", [SCHEMA_LOCK_KEY.toString()]);

    try {
      await runMigrations(client);
    } finally {
      await client.query("SELECT pg_advisory_unlock($1)", [SCHEMA_LOCK_KEY.toString()]);
    }
  } finally {
    client.release();
  }
}

async function runMigrations(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'user';
  `);

  await client.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMPTZ;
  `);

  await client.query(`
    ALTER TABLE users
    ADD COLUMN IF NOT EXISTS disabled_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      ip_address TEXT NOT NULL DEFAULT '',
      user_agent TEXT NOT NULL DEFAULT ''
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    );
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS bug_reports (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reporter_email TEXT NOT NULL,
      reporter_name TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL,
      category TEXT NOT NULL,
      severity TEXT NOT NULL,
      affected_url TEXT NOT NULL DEFAULT '',
      happened TEXT NOT NULL,
      reproduce_steps TEXT NOT NULL,
      expected_behavior TEXT NOT NULL DEFAULT '',
      extra_details TEXT NOT NULL DEFAULT '',
      client_context JSONB NOT NULL DEFAULT '{}'::jsonb,
      source TEXT NOT NULL DEFAULT 'beta-bug-report-form',
      user_agent TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    ALTER TABLE bug_reports
    ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;
  `);

  await client.query(`
    ALTER TABLE bug_reports
    ADD COLUMN IF NOT EXISTS resolved_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS sessions_token_hash_idx ON sessions(token_hash);
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS sessions_expires_at_idx ON sessions(expires_at);
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS password_reset_tokens_token_hash_idx
    ON password_reset_tokens(token_hash);
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS bug_reports_user_created_idx
    ON bug_reports(user_id, created_at DESC);
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS bug_reports_resolved_created_idx
    ON bug_reports(resolved_at, created_at DESC);
  `);

  await client.query(`
    CREATE TABLE IF NOT EXISTS admin_audit_log (
      id TEXT PRIMARY KEY,
      admin_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      admin_email TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL,
      target_id TEXT,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await client.query(`
    CREATE INDEX IF NOT EXISTS admin_audit_log_created_idx
    ON admin_audit_log(created_at DESC);
  `);

  for (const statement of buildEnableRowLevelSecurityStatements()) {
    await client.query(statement);
  }
}

export function buildEnableRowLevelSecurityStatements(tableNames = APPLICATION_TABLE_NAMES) {
  return tableNames.map(
    (tableName) =>
      `ALTER TABLE ${quoteQualifiedTableName("public", tableName)} ENABLE ROW LEVEL SECURITY;`,
  );
}

function quoteQualifiedTableName(schemaName, tableName) {
  return `${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)}`;
}

function quoteIdentifier(identifier) {
  if (!SAFE_IDENTIFIER_PATTERN.test(identifier)) {
    throw new Error(`Unsafe SQL identifier: ${identifier}`);
  }

  return `"${identifier}"`;
}

function shouldUseSsl(connectionUrl) {
  return !["localhost", "127.0.0.1"].includes(getConnectionHostname(connectionUrl));
}

function isSupabaseHost(connectionUrl) {
  const hostname = getConnectionHostname(connectionUrl);
  return hostname.endsWith(".supabase.com") || hostname.endsWith(".supabase.co");
}

function getConnectionHostname(connectionUrl) {
  try {
    const parsed = new URL(connectionUrl);
    // Match pg's last host query value and URL hostname fallback for TLS/CA selection.
    const hostname = parsed.searchParams.getAll("host").at(-1) ||
      parsed.hostname.replace(/^\[(.+)\]$/, "$1");
    return hostname.toLowerCase();
  } catch {
    return "";
  }
}

function normalizeConnectionUrl(connectionUrl) {
  if (!shouldUseSsl(connectionUrl)) {
    return connectionUrl;
  }

  try {
    const parsed = new URL(connectionUrl);

    // pg gives URL TLS settings precedence over the explicit ssl object.
    // Keep certificate verification and CA selection under application control.
    for (const name of ["sslmode", "ssl", "sslcert", "sslkey", "sslrootcert", "sslnegotiation"]) {
      parsed.searchParams.delete(name);
    }

    return parsed.toString();
  } catch {
    return connectionUrl;
  }
}
