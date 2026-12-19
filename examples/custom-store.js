/**
 * Writing your own Store on the shop's database (here: PostgreSQL with `pg`).
 * Table: CREATE TABLE s360_state (k VARCHAR(191) PRIMARY KEY, v BIGINT NOT NULL);
 */

export class PgStore {
  /** @param {import('pg').Pool} pool */
  constructor(pool) {
    this.pool = pool;
  }

  async get(key) {
    const { rows } = await this.pool.query('SELECT v FROM s360_state WHERE k = $1', [key]);
    return rows.length ? Number(rows[0].v) : null;
  }

  async set(key, value) {
    await this.pool.query(
      'INSERT INTO s360_state (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v',
      [key, value],
    );
  }

  /** Mutual exclusion across processes: a transaction-scoped advisory lock. */
  async lock(key, fn) {
    const conn = await this.pool.connect();
    try {
      await conn.query('BEGIN');
      await conn.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
      try {
        return await fn();
      } finally {
        await conn.query('COMMIT');
      }
    } finally {
      conn.release();
    }
  }

  // A database can expire rows: keep event ids for 7 days (delete older ones in a daily job).
  async seen(eventId) {
    const { rows } = await this.pool.query('SELECT 1 FROM s360_state WHERE k = $1', [eventId]);
    return rows.length > 0;
  }

  async markSeen(eventId) {
    await this.set(eventId, Math.floor(Date.now() / 1000));
  }
}
