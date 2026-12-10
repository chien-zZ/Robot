import pg from 'pg';
import { randomUUID } from 'node:crypto';

export async function openApplicationPool() {
  if (!process.env.ECHO_TEST_POSTGRES) {
    throw Error('Run this test through backend/tests/disposable_postgres.py to provision a disposable PostgreSQL cluster.');
  }
  const options = JSON.parse(process.env.ECHO_TEST_POSTGRES);
  const database = 'echo_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ ...options, max: 1 });
  try {
    await admin.query(`CREATE DATABASE ${database} TEMPLATE echo_test_template`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  const pool = new pg.Pool({ ...options, database, max: 5 });
  async function close() {
    try {
      await pool.end();
      // Let PostgreSQL finish processing the pooled clients’ disconnects.
      await admin.query(`DROP DATABASE ${database}`);
    } finally { await admin.end(); }
  }
  return { pool, close };
}

export async function applicationPool(t) {
  const { pool, close } = await openApplicationPool();
  // Servers, pollers and tracing must stop before the fixture closes the pool.
  t.after(() => { t.after(close); });
  return pool;
}
