import { problem } from './http-errors.mjs';
import { first } from './storage-query.mjs';

export const temporaryDeadlineCheck = `EXISTS (
  SELECT 1 FROM temporary_passes p
  WHERE p.account_id=a.id AND p.deleted_at IS NULL AND p.revoked_at IS NULL AND p.expires_at>clock_timestamp()
)`;

const accessErrors = {
  expired: ['TEMPORARY_ACCESS_EXPIRED', '临时通行证已到期，请联系管理员。'],
  revoked: ['TEMPORARY_ACCESS_REVOKED', '临时通行证已撤销，请联系管理员。'],
  reissued: ['TEMPORARY_ACCESS_REISSUED', '临时通行证已换发，请使用新通行证。'],
  deleted: ['TEMPORARY_ACCESS_REVOKED', '临时通行证已删除，请联系管理员。'],
  session_expired: ['TEMPORARY_SESSION_EXPIRED', '登录会话已到期，请重新输入通行证。'],
};

export function temporarySessionError(reason) {
  const [code, message] = accessErrors[reason] ?? ['TEMPORARY_SESSION_ENDED', '临时登录会话已结束，请重新登录。'];
  return problem(401, message, { code });
}

export function temporaryStatus(pass, now) {
  if (pass.deleted_at) return 'deleted';
  if (pass.revoked_at) return 'revoked';
  if (+new Date(pass.expires_at ?? pass.activation_deadline) <= +now) return 'expired';
  return pass.activated_at ? 'active' : 'pending';
}

export async function assertTemporaryAccount(db, id, version) {
  const active = await first(db, `SELECT 1 FROM console_accounts a WHERE a.id=$1 AND a.credential_version=$2
    AND a.is_temporary AND a.status='active' AND ${temporaryDeadlineCheck} FOR SHARE`, [id, version]);
  if (!active) throw temporarySessionError('expired');
}

export function interviewReplySettings(settings, viewer, id) {
  if (!viewer?.temporary || !settings) return settings;
  return { ...settings, interviewAccountId: id, systemPrompt: '', webSearch: false,
    ...(Array.isArray(settings.pool) && { pool: settings.pool.map(candidate => ({ ...candidate, webSearch: false })) }) };
}
