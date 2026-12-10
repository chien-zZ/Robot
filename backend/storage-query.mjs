export async function first(db, sql, params) {
  return (await db.query(sql, params)).rows[0];
}

export async function rows(db, sql, params) {
  return (await db.query(sql, params)).rows;
}

export async function withTransaction(pool, work) {
  const client = await pool.connect();
  let broken;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); }
    catch (rollback) { broken = rollback; }
    throw error;
  } finally {
    client.release(broken);
  }
}
