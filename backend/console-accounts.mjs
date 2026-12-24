import { hashPassword } from './account-password.mjs';
import { accountManagement, withAccountWriteLock } from './account-management.mjs';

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
    ...accountManagement(pool),
    credentials: email => first(`SELECT id,credential_version,password_hash FROM console_accounts WHERE email=$1 AND NOT is_temporary`, [email]),
    account: id => first(`
      SELECT id,email,role,status,credential_version,must_change_password,is_temporary FROM console_accounts WHERE id=$1
    `, [id]),
    recordLogin: (id, version, matches) => first(`
      WITH checked AS (
        SELECT id, email, role, credential_version, must_change_password,
          ($3::boolean AND status = 'active' AND credential_version = $2) AS accepted
        FROM console_accounts WHERE id = $1 AND NOT is_temporary FOR UPDATE
      ), recorded AS (
        INSERT INTO console_account_events (account_id, kind)
        SELECT id, CASE WHEN accepted THEN 'login_success' ELSE 'login_failed' END FROM checked
        RETURNING account_id
      )
      SELECT id, email, role, credential_version, must_change_password
      FROM checked JOIN recorded ON checked.id = recorded.account_id WHERE accepted
    `, [id, version, matches]),
    profile: id => first('SELECT display_name, email, avatar_version FROM console_accounts WHERE id = $1', [id]),
    setDisplayName: (id, name) => first(`
      UPDATE console_accounts SET display_name = $2 WHERE id = $1 RETURNING display_name, email, avatar_version
    `, [id, name]),
    avatar: id => first('SELECT avatar FROM console_accounts WHERE id = $1', [id]),
    setAvatar: (id, avatar) => first(`
      UPDATE console_accounts SET avatar = $2, avatar_version = gen_random_uuid()
      WHERE id = $1 RETURNING display_name, email, avatar_version
    `, [id, avatar]),
    password: id => first(`SELECT password_hash,credential_version,must_change_password FROM console_accounts
      WHERE id=$1 AND NOT is_temporary`, [id]),
    updatePassword: (id, version, hash) => first(`
      UPDATE console_accounts
      SET password_hash = $3, credential_version = credential_version + 1, must_change_password = false
      WHERE id = $1 AND credential_version = $2 AND status = 'active' AND NOT is_temporary RETURNING credential_version
    `, [id, version, hash]),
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
  return withAccountWriteLock(pool, async client => {
    const { rows } = await client.query(`
      INSERT INTO console_accounts (email, password_hash, role)
      SELECT $1, $2, 'admin'
      WHERE NOT EXISTS (SELECT 1 FROM console_accounts WHERE role = 'admin')
      ON CONFLICT (email) DO NOTHING
      RETURNING id, email, role
    `, [canonicalEmail, passwordHash]);
    return rows[0] ?? null;
  });
}
