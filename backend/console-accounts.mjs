import { hashPassword } from './account-password.mjs';

const localPart = /^[a-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/u;
const domainLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

export function normalizeAccountEmail(value) {
  if (typeof value !== 'string') return null;
  const email = value.trim();
  if (email.length > 254 || !/^[\x21-\x7e]+$/u.test(email)) return null;
  const [local, domain, ...extra] = email.toLowerCase().split('@');
  if (!domain || extra.length || local.length > 64 || !localPart.test(local)) return null;
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every(label => domainLabel.test(label))) return null;
  return `${local}@${domain}`;
}

export function consoleAccounts(pool) {
  const first = async (sql, values) => (await pool.query(sql, values)).rows[0];
  return {
    credentials: email => first('SELECT id, email, role, credential_version, password_hash FROM console_accounts WHERE email = $1', [email]),
    account: id => first('SELECT id, email, role, credential_version FROM console_accounts WHERE id = $1', [id]),
    profile: id => first('SELECT display_name, email, avatar_version FROM console_accounts WHERE id = $1', [id]),
    setDisplayName: (id, name) => first(`
      UPDATE console_accounts SET display_name = $2 WHERE id = $1 RETURNING display_name, email, avatar_version
    `, [id, name]),
    avatar: id => first('SELECT avatar FROM console_accounts WHERE id = $1', [id]),
    setAvatar: (id, avatar) => first(`
      UPDATE console_accounts SET avatar = $2, avatar_version = gen_random_uuid()
      WHERE id = $1 RETURNING display_name, email, avatar_version
    `, [id, avatar]),
    password: id => first('SELECT password_hash, credential_version FROM console_accounts WHERE id = $1', [id]),
    updatePassword: (id, version, hash) => first(`
      UPDATE console_accounts SET password_hash = $3, credential_version = credential_version + 1
      WHERE id = $1 AND credential_version = $2 RETURNING id
    `, [id, version, hash]),
    list: async () => (await pool.query('SELECT id, email, role FROM console_accounts ORDER BY email')).rows,
    register: (email, passwordHash, displayName) => first(`
      INSERT INTO console_accounts (email, password_hash, role, email_verified_at, display_name)
      VALUES ($1, $2, 'user', now(), $3) ON CONFLICT (email) DO NOTHING RETURNING id, email, role
    `, [email, passwordHash, displayName]),
  };
}

export async function bootstrapFirstAdmin(pool, { email, password }) {
  const canonicalEmail = normalizeAccountEmail(email);
  if (!canonicalEmail) throw new TypeError('请输入有效的电子邮箱地址');
  const passwordHash = await hashPassword(password);
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query("SET LOCAL lock_timeout = '5s'");
    // Serialize bootstraps and role writes until the existence check and insert commit.
    await client.query('LOCK TABLE console_accounts IN SHARE ROW EXCLUSIVE MODE');
    const { rows } = await client.query(`
      INSERT INTO console_accounts (email, password_hash, role)
      SELECT $1, $2, 'admin'
      WHERE NOT EXISTS (SELECT 1 FROM console_accounts WHERE role = 'admin')
      ON CONFLICT (email) DO NOTHING
      RETURNING id, email, role
    `, [canonicalEmail, passwordHash]);
    await client.query('COMMIT');
    return rows[0] ?? null;
  } catch (error) {
    // Release with an error flag if this connection cannot be safely rolled back.
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
