import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export async function createStore(dataDir) {
  const postgres = Boolean(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === 'production' && !postgres) throw new Error('Production requires DATABASE_URL.');
  let query;
  let close;
  let migrate;
  if (postgres) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: Number(process.env.DB_POOL_SIZE || 20),
      connectionTimeoutMillis: 3000,
      idleTimeoutMillis: 30000,
      statement_timeout: 5000
    });
    pool.on('error', () => console.error('Database pool connection failed.'));
    const convert = sql => { let n = 0; return sql.replace(/\?/g, () => '$' + (++n)); };
    query = (sql, values = []) => pool.query(convert(sql), values);
    close = () => pool.end();
    migrate = async statements => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(721846203)');
        for (const sql of statements) await client.query(sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    };
  } else {
    const { DatabaseSync } = await import('node:sqlite');
    mkdirSync(dataDir, { recursive: true });
    const db = new DatabaseSync(join(dataDir, 'researchpilot.sqlite'));
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    query = async (sql, values = []) => {
      const statement = db.prepare(sql);
      if (/^\s*(SELECT|INSERT[\s\S]*RETURNING)/i.test(sql)) return { rows: statement.all(...values), rowCount: 0 };
      const result = statement.run(...values);
      return { rows: [], rowCount: Number(result.changes) };
    };
    close = async () => db.close();
    migrate = async statements => {
      for (const sql of statements) db.exec(sql);
      const columns = table => new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(row => row.name));
      for (const [table, additions] of Object.entries({
        users: { role: "TEXT NOT NULL DEFAULT 'user'", created_at: 'BIGINT NOT NULL DEFAULT 0', mfa_secret: 'TEXT', mfa_counter: 'BIGINT NOT NULL DEFAULT -1', email_verified: 'INTEGER NOT NULL DEFAULT 0' },
        sessions: { mfa: 'INTEGER NOT NULL DEFAULT 0', password_stamp: "TEXT NOT NULL DEFAULT ''" },
        saved: { created_at: 'BIGINT NOT NULL DEFAULT 0' },
        notes: { created_at: 'BIGINT NOT NULL DEFAULT 0' }
      })) {
        const existing = columns(table);
        for (const [name, definition] of Object.entries(additions)) {
          if (!existing.has(name)) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + definition);
        }
      }
    };
  }
  const id = postgres ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const statements = [
    'CREATE TABLE IF NOT EXISTS users (id ' + id + ', email TEXT UNIQUE NOT NULL, password TEXT NOT NULL, memory_enabled INTEGER NOT NULL DEFAULT 1, role TEXT NOT NULL DEFAULT \'user\', created_at BIGINT NOT NULL DEFAULT 0, mfa_secret TEXT, mfa_counter BIGINT NOT NULL DEFAULT -1, email_verified INTEGER NOT NULL DEFAULT 0)',
    "CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires BIGINT NOT NULL, mfa INTEGER NOT NULL DEFAULT 0, password_stamp TEXT NOT NULL DEFAULT '')",
    'CREATE TABLE IF NOT EXISTS resets (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires BIGINT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS verifications (token TEXT PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires BIGINT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS saved (user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, paper_id TEXT NOT NULL, entry TEXT NOT NULL, created_at BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (user_id, paper_id))',
    'CREATE TABLE IF NOT EXISTS notes (user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, id TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL, created_at BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (user_id, id))',
    'CREATE TABLE IF NOT EXISTS admin_audit (id ' + id + ', admin_id BIGINT NOT NULL, action TEXT NOT NULL, created_at BIGINT NOT NULL)',
    'CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires)',
    'CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)',
    'CREATE INDEX IF NOT EXISTS resets_expiry ON resets(expires)'
  ];
  if (postgres) {
    for (const [table, column, definition] of [
      ['users', 'role', "TEXT NOT NULL DEFAULT 'user'"], ['users', 'created_at', 'BIGINT NOT NULL DEFAULT 0'],
      ['users', 'mfa_secret', 'TEXT'], ['users', 'mfa_counter', 'BIGINT NOT NULL DEFAULT -1'], ['users', 'email_verified', 'INTEGER NOT NULL DEFAULT 0'],
      ['sessions', 'mfa', 'INTEGER NOT NULL DEFAULT 0'], ['sessions', 'password_stamp', "TEXT NOT NULL DEFAULT ''"], ['saved', 'created_at', 'BIGINT NOT NULL DEFAULT 0'],
      ['notes', 'created_at', 'BIGINT NOT NULL DEFAULT 0']
    ]) statements.push('ALTER TABLE ' + table + ' ADD COLUMN IF NOT EXISTS ' + column + ' ' + definition);
  }
  await migrate(statements);
  return {
    one: async (sql, values) => (await query(sql, values)).rows[0],
    all: async (sql, values) => (await query(sql, values)).rows,
    run: async (sql, values) => ({ changes: (await query(sql, values)).rowCount }),
    close
  };
}
