import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";

const transactionContext = new AsyncLocalStorage();

export function wrapSqlite(sqlite) {
  let tail = Promise.resolve();

  async function locked(operation) {
    if (transactionContext.getStore() === sqlite) return operation();
    let release;
    const previous = tail;
    tail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  return {
    prepare(sql) {
      return Object.fromEntries(["get", "all", "run"].map((method) => [
        method,
        (...args) => locked(() => sqlite.prepare(sql)[method](...args)),
      ]));
    },
    transaction(operation) {
      return locked(async () => {
        sqlite.exec("BEGIN IMMEDIATE");
        try {
          const result = await transactionContext.run(sqlite, operation);
          sqlite.exec("COMMIT");
          return result;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      });
    },
    close() {
      return locked(() => sqlite.close());
    },
  };
}

const postgresSchema = `
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY, full_name TEXT NOT NULL, email TEXT NOT NULL,
    password_hash TEXT NOT NULL, avatar_id TEXT NOT NULL DEFAULT 'avatar-1',
    email_verified_at TEXT, created_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique_ci ON users (lower(email));
  CREATE TABLE IF NOT EXISTS verification_tokens (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL, login_on_verify INTEGER NOT NULL DEFAULT 0,
    provider TEXT, provider_user_id TEXT
  );
  CREATE TABLE IF NOT EXISTS oauth_accounts (
    provider TEXT NOT NULL, provider_user_id TEXT NOT NULL,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL, PRIMARY KEY (provider, provider_user_id)
  );
  CREATE TABLE IF NOT EXISTS oauth_states (
    state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, code_verifier TEXT, expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_pending (
    token_hash TEXT PRIMARY KEY, provider_user_id TEXT NOT NULL,
    full_name TEXT NOT NULL, expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at BIGINT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS tasks (
    id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', due_date TEXT,
    completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
    criteria TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS tasks_user_due_date ON tasks(user_id, due_date, completed);
  CREATE TABLE IF NOT EXISTS grades (
    id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL, assessment TEXT NOT NULL,
    score INTEGER NOT NULL CHECK (score BETWEEN 0 AND 10000),
    max_score INTEGER NOT NULL DEFAULT 100 CHECK (max_score BETWEEN 1 AND 10000),
    criterion TEXT NOT NULL DEFAULT '', task_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS grades_user_created_at ON grades(user_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS grade_subjects (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject TEXT NOT NULL, max_score INTEGER NOT NULL CHECK (max_score BETWEEN 1 AND 10000),
    PRIMARY KEY (user_id, subject)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS grade_subjects_unique_ci ON grade_subjects (user_id, lower(subject));
  CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires_at);
  CREATE INDEX IF NOT EXISTS reset_expiry ON password_reset_tokens(expires_at);
  CREATE TABLE IF NOT EXISTS rate_limits (
    bucket_key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, expires_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS rate_limits_expiry ON rate_limits(expires_at);
`;

function postgresSql(sql, returnsId) {
  let index = 0;
  let query = sql.replace(/\bWHERE email = \?/gi, "WHERE lower(email) = lower(?)")
    .replace(/\bAND subject = \?/gi, "AND lower(subject) = lower(?)")
    .replace(/\bsubject COLLATE NOCASE\b/gi, "lower(subject)")
    .replace(/ON CONFLICT\s*\(user_id,\s*subject\)/gi, "ON CONFLICT (user_id, lower(subject))")
    .replace(/\?/g, () => `$${++index}`)
    .replace(/\bAS (dueDate|maxScore|taskId)\b/g, 'AS "$1"');
  if (/\bINSERT OR IGNORE\b/i.test(query)) {
    query = query.replace(/\bINSERT OR IGNORE\b/i, "INSERT").trimEnd();
    query += " ON CONFLICT DO NOTHING";
  }
  if (returnsId && /^\s*INSERT\s+INTO\s+(users|tasks|grades)\b/i.test(query)) {
    query += " RETURNING id";
  }
  return query;
}

export async function connectPostgres(connectionString, schema = "academicbuddy") {
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error("DATABASE_SCHEMA must be a lowercase PostgreSQL identifier.");
  }
  const url = new URL(connectionString);
  if (!["postgres:", "postgresql:"].includes(url.protocol)) {
    throw new Error("DATABASE_URL must be a PostgreSQL connection URL.");
  }
  const sslMode = url.searchParams.get("sslmode");
  if (sslMode && !["require", "verify-ca", "verify-full"].includes(sslMode)) {
    throw new Error("DATABASE_URL must require a verified TLS connection.");
  }
  url.searchParams.set("sslmode", "verify-full");
  const pool = new pg.Pool({
    connectionString: url.toString(),
    max: 2,
    connectionTimeoutMillis: 10_000,
    query_timeout: 30_000,
  });
  pool.on("error", (error) => console.error("Idle PostgreSQL connection failed:", error.message));
  const setSearchPath = `SET LOCAL search_path TO "${schema}", public`;
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(617027940)");
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(setSearchPath);
    await client.query(postgresSchema);
    await client.query("COMMIT");
  } catch (error) {
    if (client) await client.query("ROLLBACK");
    client?.release();
    await pool.end();
    throw error;
  }
  client.release();

  async function scopedQuery(sql, args) {
    const active = transactionContext.getStore();
    if (active) return active.query(sql, args);
    const connection = await pool.connect();
    try {
      await connection.query("BEGIN");
      await connection.query(setSearchPath);
      const result = await connection.query(sql, args);
      await connection.query("COMMIT");
      return result;
    } catch (error) {
      await connection.query("ROLLBACK");
      throw error;
    } finally {
      connection.release();
    }
  }
  return {
    prepare(sql) {
      async function execute(method, args) {
        const result = await scopedQuery(postgresSql(sql, method === "run"), args);
        if (method === "get") return result.rows[0];
        if (method === "all") return result.rows;
        return { changes: result.rowCount, lastInsertRowid: result.rows[0]?.id };
      }
      return Object.fromEntries(["get", "all", "run"].map((method) => [
        method, (...args) => execute(method, args),
      ]));
    },
    async transaction(operation) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(setSearchPath);
        const result = await transactionContext.run(client, operation);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
    async consumeRateLimit(bucketKey, max, windowMs) {
      const now = Date.now();
      const result = await scopedQuery(`
        INSERT INTO rate_limits (bucket_key, attempts, expires_at)
        VALUES ($1, 1, $2)
        ON CONFLICT (bucket_key) DO UPDATE SET
          attempts = CASE WHEN rate_limits.expires_at <= $3 THEN 1 ELSE rate_limits.attempts + 1 END,
          expires_at = CASE WHEN rate_limits.expires_at <= $3 THEN $2 ELSE rate_limits.expires_at END
        RETURNING attempts
      `, [bucketKey, now + windowMs, now]);
      return result.rows[0].attempts > max;
    },
    close() {
      return pool.end();
    },
  };
}
